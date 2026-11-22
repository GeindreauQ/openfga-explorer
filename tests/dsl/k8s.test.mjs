// tests/dsl/k8s.test.mjs — La traduction kubectl → Check du simulateur doit
// rester identique à celle du webhook openfga-k8s-authz
// (internal/authz/translate_test.go, mêmes cas).

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { translate, kubectlCommand, isKubernetesModel, groupID, modelFeatures, parseSelector } from '../../src/web/js/lib/k8s.js';
import { parseDSL } from '../../src/web/js/models/dsl.js';

const req = (verb, namespace, resource, subresource = '') => {
  let group = '';
  if (resource === 'deployments') group = 'apps';
  if (resource === 'rolebindings' || resource === 'clusterroles') group = 'rbac.authorization.k8s.io';
  return {
    user: 'alice', groups: ['viewers'], cluster: 'prod', verb, namespace, resource, subresource, group,
    name: resource === 'namespaces' ? namespace : '',
  };
};

describe('translate, modèle v1 (cas du webhook)', () => {
  const cases = [
    ['read in a namespace', req('list', 'billing', 'pods'), 'can_read', 'namespace:billing'],
    ['read across namespaces', req('list', '', 'pods'), 'can_read', 'cluster:prod'],
    ['logs are read', req('get', 'billing', 'pods', 'log'), 'can_read', 'namespace:billing'],
    ['secrets', req('get', 'billing', 'secrets'), 'can_read_secrets', 'namespace:billing'],
    ['write', req('patch', 'billing', 'deployments'), 'can_write', 'namespace:billing'],
    ['scale is a write', req('update', 'billing', 'deployments', 'scale'), 'can_write', 'namespace:billing'],
    ['exec', req('create', 'billing', 'pods', 'exec'), 'can_exec', 'namespace:billing'],
    ['port-forward', req('create', 'billing', 'pods', 'portforward'), 'can_exec', 'namespace:billing'],
    ['service proxy', req('get', 'billing', 'services', 'proxy'), 'can_exec', 'namespace:billing'],
    ['service account token', req('create', 'billing', 'serviceaccounts', 'token'), 'can_admin', 'namespace:billing'],
    ['rbac write', req('create', 'billing', 'rolebindings'), 'can_admin', 'namespace:billing'],
    ['rbac bind', req('bind', 'billing', 'clusterroles'), 'can_admin', 'namespace:billing'],
    ['rbac read', req('list', 'billing', 'rolebindings'), 'can_read', 'namespace:billing'],
    ['cluster-wide write', req('delete', '', 'nodes'), 'can_admin', 'cluster:prod'],
    ['kubelet proxy', req('get', '', 'nodes', 'proxy'), 'can_admin', 'cluster:prod'],
    ['one namespace', req('get', 'billing', 'namespaces'), 'can_read', 'namespace:billing'],
    ['namespace list', req('list', '', 'namespaces'), 'can_read', 'cluster:prod'],
    ['namespace delete', req('delete', 'billing', 'namespaces'), 'can_admin', 'cluster:prod'],
  ];
  for (const [name, r, relation, object] of cases) {
    it(name, () => {
      const { check, reason } = translate(r);
      expect(reason).toBeUndefined();
      expect([check.relation, check.object]).toEqual([relation, object]);
    });
  }

  it('contextual tuples: cluster link and groups, blanks replaced', () => {
    const r = { ...req('get', 'billing', 'pods'), groups: ['authentik Admins', 'viewers', 'bad#group'] };
    expect(translate(r).check.contextual).toEqual([
      { user: 'cluster:prod', relation: 'cluster', object: 'namespace:billing' },
      { user: 'user:alice', relation: 'member', object: 'group:authentik_Admins' },
      { user: 'user:alice', relation: 'member', object: 'group:viewers' },
    ]);
    expect(translate(req('list', '', 'pods')).check.contextual).toEqual([
      { user: 'user:alice', relation: 'member', object: 'group:viewers' },
    ]);
  });

  it('no opinion: non-resource, impersonate, invalid user', () => {
    expect(translate({ ...req('get', '', ''), resource: '' }).reason).toBeTruthy();
    expect(translate({ user: 'alice', verb: 'impersonate', resource: 'users' }).reason).toBeTruthy();
    expect(translate({ ...req('get', 'billing', 'pods'), user: 'a b' }).reason).toBeTruthy();
    expect(groupID('bad#group')).toBe('');
  });

  it('kubectl command with OIDC prefixes', () => {
    const r = { ...req('create', 'billing', 'pods', 'exec'), groups: ['authentik Admins'] };
    expect(kubectlCommand(r)).toBe("kubectl auth can-i create pods --subresource=exec -n billing --as=oidc:alice --as-group='oidc:authentik Admins'");
  });

  it('recognizes the webhook model', () => {
    const model = parseDSL(fs.readFileSync(new URL('./fixtures/kubernetes.fga', import.meta.url), 'utf8'));
    expect(isKubernetesModel(model)).toBe(true);
    expect(isKubernetesModel({ types: [{ name: 'user', relations: [] }] })).toBe(false);
  });
});

describe('translate, modèle v2 (objet le plus précis)', () => {
  const v2 = { precise: true, selectors: true };
  const named = (verb, namespace, resource, name, subresource = '') => ({ ...req(verb, namespace, resource, subresource), name });
  const cases = [
    ['read in a namespace', req('list', 'billing', 'pods'), 'can_read', 'resource:billing/core/pods'],
    ['read across namespaces', req('list', '', 'pods'), 'can_read', 'resource:_cluster/core/pods'],
    ['secrets', req('get', 'billing', 'secrets'), 'can_read_secrets', 'resource:billing/core/secrets'],
    ['named secret', named('get', 'billing', 'secrets', 'db-readonly'), 'can_read_secrets', 'object:billing/core/secrets/db-readonly'],
    ['scale', named('update', 'billing', 'deployments', 'web', 'scale'), 'can_write', 'object:billing/apps/deployments/web'],
    ['exec', named('create', 'billing', 'pods', 'web-0', 'exec'), 'can_exec', 'object:billing/core/pods/web-0'],
    ['rbac write', req('create', 'billing', 'rolebindings'), 'can_admin', 'resource:billing/rbac.authorization.k8s.io/rolebindings'],
    ['cluster-wide write', req('delete', '', 'nodes'), 'can_admin', 'resource:_cluster/core/nodes'],
    ['one namespace', req('get', 'billing', 'namespaces'), 'can_read', 'namespace:billing'],
    ['namespace delete', req('delete', 'billing', 'namespaces'), 'can_admin', 'object:_cluster/core/namespaces/billing'],
    ['name not an id', named('get', 'billing', 'pods', 'system:x'), 'can_read', 'resource:billing/core/pods'],
  ];
  for (const [name, r, relation, object] of cases) {
    it(name, () => {
      const { check, reason } = translate(r, v2);
      expect(reason).toBeUndefined();
      expect([check.relation, check.object]).toEqual([relation, object]);
    });
  }

  it('links and groups as contextual tuples, native groups included', () => {
    const r = { ...named('get', 'billing', 'secrets', 'db'), groups: ['viewers', 'system:authenticated'] };
    expect(translate(r, v2).check.contextual).toEqual([
      { user: 'resource:billing/core/secrets', relation: 'resource', object: 'object:billing/core/secrets/db' },
      { user: 'namespace:billing', relation: 'namespace', object: 'resource:billing/core/secrets' },
      { user: 'cluster:prod', relation: 'cluster', object: 'namespace:billing' },
      { user: 'user:alice', relation: 'member', object: 'group:viewers' },
      { user: 'user:alice', relation: 'member', object: 'group:system/authenticated' },
    ]);
    expect(groupID('system:serviceaccounts:cvat')).toBe('system/serviceaccounts/cvat');
  });

  it('label selector alternatives on list and watch only, never secrets', () => {
    expect(parseSelector("team=billing, tier in (web, api), env!=prod")).toEqual([
      { key: 'team', values: ['billing'] }, { key: 'tier', values: ['web', 'api'] },
    ]);
    const objects = r => translate(r, v2).selectors.map(alt => alt.map(c => c.object));
    const list = { ...req('list', '', 'pods'), selector: 'team=billing, tier in (web,api)' };
    expect(objects(list)).toEqual([['object_selector:team=billing'], ['object_selector:tier=web', 'object_selector:tier=api']]);
    expect(objects({ ...list, verb: 'get' })).toEqual([]);
    expect(objects({ ...list, resource: 'secrets' })).toEqual([]);
    expect(translate(list, {}).selectors).toEqual([]);
  });

  it('detects the model generation', () => {
    const model = parseDSL(fs.readFileSync(new URL('./fixtures/kubernetes.fga', import.meta.url), 'utf8'));
    expect(modelFeatures(model)).toEqual({ precise: true, selectors: true });
    expect(modelFeatures({ types: [{ name: 'namespace' }] })).toEqual({ precise: false, selectors: false });
  });

  it('kubectl command for a label selector and a cluster-wide resource', () => {
    expect(kubectlCommand({ ...req('list', '', 'pods'), groups: [], selector: 'team=billing' }))
      .toBe("kubectl get pods -l 'team=billing' -A --as=oidc:alice");
    expect(kubectlCommand({ ...req('list', '', 'nodes'), groups: [] })).toBe('kubectl auth can-i list nodes -A --as=oidc:alice');
  });
});
