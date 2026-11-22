// test_k8s_v2.mjs — Page Accès sur le modèle v2 du webhook Kubernetes
// (tests/dsl/fixtures/kubernetes.fga) : le simulateur kubectl vérifie
// l'objet le plus précis, les sélecteurs de labels et les accès temporaires
// comme le webhook ; « Droits d'un sujet » préremplit les groupes observés
// (seen_member).
import fs from 'node:fs';
import { transformer } from '@openfga/syntax-transformer';
import { launchBrowser, newPage, openStore, report } from './_helpers.mjs';

const OPENFGA_URL = process.env.OPENFGA_URL || 'http://localhost:8080';
const api = (path, body) => fetch(`${OPENFGA_URL}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then(async r => { if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`); return r.json(); });

const name = `k8s-v2-${Date.now()}`;
const store = await api('/stores', { name });
const dsl = fs.readFileSync(new URL('./dsl/fixtures/kubernetes.fga', import.meta.url), 'utf8');
await api(`/stores/${store.id}/authorization-models`, transformer.transformDSLToJSONObject(dsl));
const until = when => ({ name: 'not_expired', context: { expires_at: new Date(Date.now() + when).toISOString().replace(/\.\d+Z$/, 'Z') } });
await api(`/stores/${store.id}/write`, { writes: { tuple_keys: [
  { user: 'cluster:prod', relation: 'cluster', object: 'namespace:billing' },
  { user: 'group:k8s_ro#member', relation: 'viewer', object: 'cluster:prod' },
  { user: 'user:dan', relation: 'editor', object: 'resource:billing/apps/deployments' },
  { user: 'user:fay', relation: 'viewer', object: 'object_selector:team=billing' },
  { user: 'user:gus', relation: 'editor', object: 'namespace:billing', condition: until(-3600e3) },
  { user: 'user:hal', relation: 'editor', object: 'namespace:billing', condition: until(3600e3) },
  { user: 'auth_way:oidc', relation: 'auth_way', object: 'user:alice' },
  { user: 'user:alice', relation: 'seen_member', object: 'group:k8s_ro' },
  { user: 'user:alice', relation: 'seen_member', object: 'group:system/authenticated' },
] } });

const browser = await launchBrowser();
const { page, issues } = await newPage(browser);
let pass = true;
try {
  await openStore(page, name, 'home');
  await page.click('.home-tile[data-tile="access"]:not([data-access-tab])');
  await page.click('#access-tabs [data-access-tab="kubectl"]');
  await page.waitForSelector('#access-form [name="selector"]');
  pass &= report('Champ Sélecteur proposé (modèle v2)', true);

  const simulate = async (label, fields, want) => {
    for (const [k, v] of Object.entries({ groups: '', subresource: '', namespace: '', name: '', selector: '', ...fields })) {
      const el = page.locator(`#access-form [name="${k}"]`);
      if (k === 'verb') await el.selectOption(v); else await el.fill(v);
    }
    await page.evaluate(() => { document.getElementById('access-results').innerHTML = ''; });
    await page.click('#access-form button[type="submit"]');
    const verdict = await page.waitForSelector('#access-results .access-verdict');
    const got = (await verdict.getAttribute('class')).includes('allowed');
    const question = (await page.textContent('#access-results .access-question').catch(() => '')).replace(/\s+/g, ' ').trim();
    pass &= report(label, got === want, `${got ? 'autorisé' : 'refusé'} — ${question.slice(0, 120)}`);
  };

  await simulate('Type de ressource : patch d\'un deployment', { user: 'dan', verb: 'patch', resource: 'deployments.apps', namespace: 'billing', name: 'web' }, true);
  await simulate('Type de ressource : pas les pods', { user: 'dan', verb: 'get', resource: 'pods', namespace: 'billing' }, false);
  await simulate('Sélecteur : list pods -l team=billing', { user: 'fay', verb: 'list', resource: 'pods', selector: 'team=billing' }, true);
  await simulate('Sélecteur : sans filtre, refusé', { user: 'fay', verb: 'list', resource: 'pods' }, false);
  await simulate('Accès temporaire valide', { user: 'hal', verb: 'delete', resource: 'pods', namespace: 'billing' }, true);
  await simulate('Accès temporaire expiré', { user: 'gus', verb: 'delete', resource: 'pods', namespace: 'billing' }, false);
  await simulate('Groupe : viewer du cluster', { user: 'zoe', groups: 'k8s_ro', verb: 'list', resource: 'pods', namespace: 'billing' }, true);
  const command = await page.textContent('#access-results .access-command code');
  pass &= report('Commande kubectl équivalente', command.includes('--as-group=oidc:k8s_ro'), command);

  // Droits d'un sujet : groupes observés préremplis.
  await page.click('#access-tabs [data-access-tab="subject"]');
  await page.fill('#access-form [name="id"]', 'alice');
  await page.dispatchEvent('#access-form [name="id"]', 'change');
  const groups = await page.inputValue('#access-form [name="groups"]');
  pass &= report('Groupes observés préremplis', groups === 'k8s_ro, system/authenticated', groups);
  const ids = await page.$$eval('#access-subject-ids option', o => o.map(x => x.value));
  pass &= report('Utilisateur inventorié proposé', ids.includes('alice'), ids.join(', '));
  await page.click('#access-form button[type="submit"]');
  await page.waitForFunction(() => /prod/.test(document.getElementById('access-results')?.textContent || ''), null, { timeout: 15000 });
  pass &= report('Droits via le groupe observé', true);
} finally {
  await fetch(`${OPENFGA_URL}/stores/${store.id}`, { method: 'DELETE' });
}

const errors = issues.filter(i => !/favicon/i.test(i));
pass &= report('Aucune erreur JS', errors.length === 0, errors.slice(0, 2).join(' | '));
await browser.close();
console.log(`\n=== K8S V2: ${pass ? 'PASS' : 'FAIL'} ===`);
process.exit(pass ? 0 : 1);
