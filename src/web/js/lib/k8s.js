// lib/k8s.js — Traduction d'une requête Kubernetes en Check OpenFGA, à
// l'identique du webhook openfga-k8s-authz (internal/authz/translate.go) :
// même correspondance verbe/ressource → permission, même objet vérifié,
// mêmes tuples contextuels (rattachements, appartenance aux groupes) et
// mêmes alternatives par sélecteur de labels.
//
// Deux générations de modèle :
//   v1  l'objet vérifié est namespace:<ns> ou cluster:<nom> ;
//   v2  (types resource et object) l'objet le plus précis :
//       object:<ns>/<groupe>/<ressource>/<nom>, sinon resource:<ns>/<groupe>/<ressource>.

export const CAN_READ = 'can_read';
export const CAN_READ_SECRETS = 'can_read_secrets';
export const CAN_WRITE = 'can_write';
export const CAN_EXEC = 'can_exec';
export const CAN_ADMIN = 'can_admin';

const READ = new Set(['get', 'list', 'watch']);
const WRITE = new Set(['create', 'update', 'patch', 'delete', 'deletecollection']);
const RBAC_KINDS = new Set(['roles', 'rolebindings', 'clusterroles', 'clusterrolebindings']);
const EXEC_SUBRESOURCES = new Set(['exec', 'attach', 'portforward', 'proxy', 'ephemeralcontainers']);
const VALID_ID = /^[^\s:#]{1,200}$/;
// OpenFGA accepte 100 tuples contextuels ; trois sont réservés aux liens
// object → resource → namespace → cluster.
const MAX_GROUPS = 97;
const MAX_SELECTOR_CHECKS = 8;
// Portée des ressources cluster-wide dans resource: et object:.
export const CLUSTER_SCOPE = '_cluster';

export const VERBS = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete', 'deletecollection', 'bind', 'escalate', 'impersonate'];

/** Le modèle du store a-t-il la forme attendue par le webhook ? */
export function isKubernetesModel(model) {
  const types = new Map((model?.types || []).map(t => [t.name, new Set((t.relations || []).map(r => r.name))]));
  const perms = [CAN_READ, CAN_READ_SECRETS, CAN_WRITE, CAN_EXEC, CAN_ADMIN];
  return ['namespace', 'cluster'].every(t => types.has(t) && perms.every(p => types.get(t).has(p))) &&
    types.get('namespace').has('cluster') && types.has('user');
}

/** Le modèle connaît-il l'objet le plus précis (resource, object) et les sélecteurs ? */
export function modelFeatures(model) {
  const names = new Set((model?.types || []).map(t => t.name));
  return {
    precise: names.has('resource') && names.has('object'),
    selectors: names.has('object_selector'),
  };
}

/**
 * Permission et portée d'une requête : [relation, 'request'|'cluster'],
 * relation vide si le webhook n'a jamais d'avis (impersonate, approve…).
 */
export function relationFor(a) {
  const verb = a.verb;
  const read = READ.has(verb);
  const write = WRITE.has(verb);
  const core = !a.group;
  const rbac = a.group === 'rbac.authorization.k8s.io' && RBAC_KINDS.has(a.resource);
  const sub = a.subresource || '';

  if (core && a.resource === 'namespaces' && !sub) {
    if (read && a.name) return [CAN_READ, 'request'];
    if (read) return [CAN_READ, 'cluster'];
    if (write) return [CAN_ADMIN, 'cluster'];
    return ['', 'request'];
  }
  if (core && a.resource === 'nodes' && sub === 'proxy') return [CAN_ADMIN, 'cluster'];
  // Comme le switch Go : un cas reconnu dont la condition interne échoue
  // passe directement aux règles générales, sans tester les cas suivants.
  if (core && a.resource === 'pods' && EXEC_SUBRESOURCES.has(sub)) {
    if (read || write) return [CAN_EXEC, 'request'];
  } else if (core && a.resource === 'services' && sub === 'proxy') {
    if (read || write) return [CAN_EXEC, 'request'];
  } else if (core && a.resource === 'serviceaccounts' && sub === 'token') {
    if (write) return [CAN_ADMIN, 'request'];
  } else if (rbac && (verb === 'bind' || verb === 'escalate')) {
    return [CAN_ADMIN, 'request'];
  } else if (rbac && write) {
    return [CAN_ADMIN, 'request'];
  } else if (core && a.resource === 'secrets' && read) {
    return [CAN_READ_SECRETS, 'request'];
  }

  if (read) return [CAN_READ, 'request'];
  if (write && !a.namespace) return [CAN_ADMIN, 'request'];
  if (write) return [CAN_WRITE, 'request'];
  return ['', 'request'];
}

/**
 * Traduit une requête en Check. Entrée : { user, groups[], verb, resource,
 * subresource, group (API), namespace, name, cluster, selector }, utilisateur
 * et groupes sans préfixe. features : modelFeatures(model).
 * Sortie : { check, selectors } (selectors : alternatives pour un list ou un
 * watch filtré par label, chacune accordée si tous ses Check le sont) ou
 * { reason } quand le webhook ne donne pas d'avis.
 */
export function translate(req, features = {}) {
  const name = (req.user || '').trim();
  if (!VALID_ID.test(name)) return { reason: 'nom d\'utilisateur inutilisable comme identifiant OpenFGA' };
  if (!req.resource) return { reason: 'requête hors ressource (ex. /healthz) : le webhook ne donne pas d\'avis' };
  const [relation, scope] = relationFor(req);
  if (!relation) return { reason: `verbe « ${req.verb} » sur ${resourceName(req)} : jamais accordé par OpenFGA` };

  const user = `user:${name}`;
  const cluster = (req.cluster || '').trim() || 'default';
  const namespace = scope === 'cluster' ? '' : (req.namespace || '').trim();
  if (namespace && !VALID_ID.test(namespace)) return { reason: 'namespace inutilisable comme identifiant OpenFGA' };

  const groups = [];
  for (const g of req.groups || []) {
    if (groups.length === MAX_GROUPS) break;
    const id = groupID(g);
    if (id) groups.push({ user, relation: 'member', object: `group:${id}` });
  }

  const [object, links] = features.precise ? preciseTarget(req, namespace, cluster) : namespaceTarget(namespace, cluster);
  const check = { user, relation, object, contextual: [...links, ...groups] };
  const selectors = features.selectors && relation === CAN_READ && (req.verb === 'list' || req.verb === 'watch')
    ? selectorChecks(user, groups, parseSelector(req.selector))
    : [];
  return { check, selectors };
}

function namespaceTarget(namespace, cluster) {
  if (!namespace) return [`cluster:${cluster}`, []];
  const ns = `namespace:${namespace}`;
  return [ns, [{ user: `cluster:${cluster}`, relation: 'cluster', object: ns }]];
}

function preciseTarget(req, namespace, cluster) {
  const clusterRef = `cluster:${cluster}`;
  if (!req.group && req.resource === 'namespaces' && !req.subresource && namespace) {
    const ns = `namespace:${namespace}`;
    return [ns, [{ user: clusterRef, relation: 'cluster', object: ns }]];
  }
  const scope = namespace || CLUSTER_SCOPE;
  const group = req.group || 'core';
  const resource = `resource:${scope}/${group}/${req.resource}`;
  const links = namespace
    ? [{ user: `namespace:${namespace}`, relation: 'namespace', object: resource },
       { user: clusterRef, relation: 'cluster', object: `namespace:${namespace}` }]
    : [{ user: clusterRef, relation: 'cluster', object: resource }];
  const name = (req.name || '').trim();
  const id = `${scope}/${group}/${req.resource}/${name}`;
  if (!name || !VALID_ID.test(id)) return [resource, links];
  const object = `object:${id}`;
  return [object, [{ user: resource, relation: 'resource', object }, ...links]];
}

/**
 * "team=billing, tier in (web,api)" → [{ key, values }] (critères « in »
 * seulement : ceux que le webhook sait accorder).
 */
export function parseSelector(text) {
  const out = [];
  const src = String(text || '');
  const re = /([^\s,=!()]+)\s*(?:==?\s*([^\s,()]+)|\s+in\s*\(([^)]*)\))/gi;
  for (const m of src.matchAll(re)) {
    const values = m[2] !== undefined ? [m[2]] : m[3].split(',').map(v => v.trim()).filter(Boolean);
    if (values.length) out.push({ key: m[1], values });
  }
  return out;
}

function selectorChecks(user, groups, requirements) {
  const out = [];
  let budget = MAX_SELECTOR_CHECKS;
  for (const { key, values } of requirements) {
    if (values.length > budget) continue;
    const ids = values.map(v => `${key}=${v}`);
    if (!ids.every(id => VALID_ID.test(id))) continue;
    out.push(ids.map(id => ({ user, relation: CAN_READ, object: `object_selector:${id}`, contextual: groups })));
    budget -= ids.length;
  }
  return out;
}

/**
 * Identifiant d'un groupe, comme le webhook, ou '' si inutilisable :
 * "authentik Admins" → "authentik_Admins" ; groupe natif
 * "system:authenticated" → "system/authenticated".
 */
export function groupID(group) {
  const g = String(group).trim();
  const id = g.startsWith('system:') ? g.replaceAll(':', '/') : g.split(/\s+/).filter(Boolean).join('_');
  return VALID_ID.test(id) ? id : '';
}

export function resourceName(a) {
  const base = a.group ? `${a.resource}.${a.group}` : a.resource;
  return a.subresource ? `${base}/${a.subresource}` : base;
}

/** Commande kubectl équivalente, avec les préfixes OIDC de l'apiserver. */
export function kubectlCommand(req, prefix = 'oidc:') {
  const resource = req.group ? `${req.resource}.${req.group}` : req.resource;
  const target = req.name ? `${resource}/${req.name}` : resource;
  // can-i ne transmet pas de sélecteur : on montre la vraie requête.
  const selector = (req.verb === 'list' || req.verb === 'watch') && (req.selector || '').trim();
  const parts = selector
    ? ['kubectl get', target, `-l '${selector}'`, ...(req.verb === 'watch' ? ['--watch'] : [])]
    : ['kubectl auth can-i', req.verb, target];
  if (req.subresource && !selector) parts.push(`--subresource=${req.subresource}`);
  // Sans namespace, une ressource cluster-wide : -A évite que can-i envoie le namespace courant.
  parts.push(req.namespace ? `-n ${req.namespace}` : '-A');
  parts.push(`--as=${prefix}${req.user}`);
  for (const g of req.groups || []) {
    const v = `${prefix}${String(g).trim()}`;
    parts.push(/\s/.test(v) ? `--as-group='${v}'` : `--as-group=${v}`);
  }
  return parts.join(' ');
}
