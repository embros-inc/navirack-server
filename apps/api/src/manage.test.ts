import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

let app: any, ctx: any;
const orch = new FakeOrchestrator();
const agent = new FakeAgent();
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }), reset: () => { cookie = ''; } };
}
const admin = actor(), owner = actor(), owner2 = actor(), collab = actor(), stranger = actor();
let clientId: number, siteId: number, prodId: number, collabId: number, ownerPw: string, plans: any[];
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  plans = (await admin.call('GET', '/api/plans')).body;
  const pro = plans.find((p) => p.name === 'Pro');
  const c = await admin.call('POST', '/api/clients', { name: 'Imprimerie', plan_id: pro.id, owner: { name: 'Ama', email: 'ama@imp.test' } });
  clientId = c.body.client.id; ownerPw = c.body.initialPassword;
  const o = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: pro.id, owner: { name: 'Kofi', email: 'kofi@autre.test' } });
  await owner.login('ama@imp.test', ownerPw);
  await stranger.login('kofi@autre.test', o.body.initialPassword);
  const col = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@imp.test', client_role: 'collaborator' });
  collabId = col.body.id;
  await collab.login('yao@imp.test', col.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Catalogue', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  siteId = s.body.site.id; prodId = s.body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('équipe et comptes', () => {
  it('le dialogue des droits part des droits existants', async () => {
    await owner.call('PUT', `/api/sites/${siteId}/permissions/${collabId}`, { permissions: ['view', 'files'] });
    const perms = (await owner.call('GET', `/api/clients/${clientId}/permissions`)).body;
    expect(perms).toEqual([{ user_id: collabId, site_id: siteId, permissions: ['view', 'files'] }]);
    expect((await collab.call('GET', `/api/clients/${clientId}/permissions`)).status).toBe(403);
    const seen = (await collab.call('GET', `/api/environments/${prodId}`)).body;
    expect([...seen.can].sort()).toEqual(['files', 'view']);
    expect(seen.canDelete).toBe(false);
    expect((await owner.call('GET', `/api/environments/${prodId}`)).body.can).toContain('backups.restore');
    expect((await stranger.call('GET', `/api/clients/${clientId}/permissions`)).status).toBe(404);
  });

  it('réinitialise le mot de passe d\'un membre et coupe ses sessions', async () => {
    const r = await owner.call('POST', `/api/clients/${clientId}/users/${collabId}/reset-password`);
    expect(r.status).toBe(200);
    expect((await collab.call('GET', '/api/me')).status).toBe(401);
    expect((await collab.login('yao@imp.test', r.body.initialPassword)).status).toBe(200);
    expect((await owner.call('POST', `/api/clients/${clientId}/users/${(await owner.call('GET', '/api/me')).body.id}/reset-password`)).status).toBe(422);
  });

  it('change son propre mot de passe : vérifie l\'actuel, garde la session courante, coupe les autres', async () => {
    await owner2.login('ama@imp.test', ownerPw);
    expect((await owner.call('POST', '/api/me/password', { current: 'faux', next: 'nouveau-mot-de-passe-1' })).status).toBe(422);
    expect((await owner.call('POST', '/api/me/password', { current: ownerPw, next: 'court' })).status).toBe(422);
    expect((await owner.call('POST', '/api/me/password', { current: ownerPw, next: 'nouveau-mot-de-passe-1' })).status).toBe(200);
    expect((await owner.call('GET', '/api/me')).status).toBe(200);
    expect((await owner2.call('GET', '/api/me')).status).toBe(401);
    owner.reset();
    expect((await owner.login('ama@imp.test', 'nouveau-mot-de-passe-1')).status).toBe(200);
  });

  it('retire un collaborateur, jamais le dernier propriétaire', async () => {
    const meId = (await owner.call('GET', '/api/me')).body.id;
    expect((await owner.call('DELETE', `/api/clients/${clientId}/users/${meId}`)).status).toBe(422);
    expect((await admin.call('DELETE', `/api/clients/${clientId}/users/${meId}`)).status).toBe(422);
    expect((await stranger.call('DELETE', `/api/clients/${clientId}/users/${collabId}`)).status).toBe(404);
    expect((await owner.call('DELETE', `/api/clients/${clientId}/users/${collabId}`)).status).toBe(200);
    expect((await collab.call('GET', '/api/me')).status).toBe(401);
    const journal = (await admin.call('GET', '/api/audit')).body;
    expect(journal.some((e: any) => e.action === 'user.removed')).toBe(true);
  });

  it('change le forfait seulement si le nombre de sites le permet', async () => {
    const blog = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Blog', runtime_pack: 'static', mode: 'files' })).body;
    expect(blog.site?.id).toBeTruthy();
    const tiny = (await admin.call('POST', '/api/plans', { name: 'Mini', max_sites: 1, cpu_limit: 0.25, memory_mb: 256, disk_mb: 1024, php_memory_max: '128M', backup_retention_days: 3 })).body;
    expect(tiny.id).toBeTruthy();
    expect((await admin.call('PATCH', `/api/clients/${clientId}`, { plan_id: tiny.id })).status).toBe(422);
    const biz = plans.find((p) => p.name === 'Business');
    expect((await admin.call('PATCH', `/api/clients/${clientId}`, { plan_id: biz.id })).body.plan_id).toBe(biz.id);
    expect((await owner.call('PATCH', `/api/clients/${clientId}`, { plan_id: tiny.id })).status).toBe(403);
  });
});

describe('forfaits', () => {
  it('modifie un forfait sans passer sous l\'usage réel ; réservé au super-administrateur', async () => {
    const pro = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Business');
    expect(pro.clients).toBeGreaterThanOrEqual(1);
    const body = { name: 'Business', max_sites: 1, cpu_limit: 2, memory_mb: 2048, disk_mb: 51200, php_memory_max: '1G', backup_retention_days: 30, allow_sleep: false, mail_per_hour: 1000, mail_per_day: 5000 };
    expect((await admin.call('PUT', `/api/plans/${pro.id}`, body)).status).toBe(422);
    expect((await admin.call('PUT', `/api/plans/${pro.id}`, { ...body, max_sites: 40, mail_per_day: 10 })).status).toBe(422);
    const ok = await admin.call('PUT', `/api/plans/${pro.id}`, { ...body, max_sites: 40, mail_per_hour: 2000, mail_per_day: 8000 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ max_sites: 40, mail_per_hour: 2000 });
    expect((await admin.call('POST', '/api/plans', { ...body, max_sites: 40 })).status).toBe(409);
    expect((await owner.call('PUT', `/api/plans/${pro.id}`, body)).status).toBe(403);
  });
});

describe('noms uniques', () => {
  it('deux environnements aux noms longs proches ne se télescopent pas (slug, compte SFTP)', async () => {
    const c = await admin.call('POST', '/api/clients', { name: 'Boulangerie Pâtisserie Kouadio et Fils', plan_id: plans.find((p) => p.name === 'Pro').id, owner: { name: 'Awa', email: 'awa@bpk.test' } });
    const s = await admin.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Site vitrine principal de la boutique', runtime_pack: 'php', mode: 'files' });
    expect(s.status).toBe(200);
    const pre = await admin.call('POST', `/api/sites/${s.body.site.id}/environments`, { name: 'production2', clone_from: s.body.environment.id });
    expect(pre.status).toBe(200);
    const pre2 = await admin.call('POST', `/api/sites/${s.body.site.id}/environments`, { name: 'preprod', clone_from: s.body.environment.id });
    expect(pre2.status).toBe(200);
    expect(new Set([s.body.environment.slug, pre.body.slug, pre2.body.slug]).size).toBe(3);
    expect(pre2.body.slug.endsWith('-preprod')).toBe(true);
    const accounts = await Promise.all([s.body.environment.id, pre.body.id, pre2.body.id].map(async (id) => (await admin.call('GET', `/api/environments/${id}/access`)).body.accounts[0].username));
    expect(new Set(accounts).size).toBe(3);
    expect(accounts.every((u: string) => u.length <= 32)).toBe(true);
    // extra accounts: no collision after a deletion
    const envId = pre2.body.id;
    const a1 = await admin.call('POST', `/api/environments/${envId}/access`, { kind: 'sftp' });
    const a2 = await admin.call('POST', `/api/environments/${envId}/access`, { kind: 'sftp' });
    await admin.call('DELETE', `/api/access/${a1.body.account.id}`);
    const a3 = await admin.call('POST', `/api/environments/${envId}/access`, { kind: 'sftp' });
    expect(a3.status).toBe(200);
    expect(a3.body.account.username).not.toBe(a2.body.account.username);
  });
});

describe('copie entre environnements', () => {
  it('copie la préproduction vers la production : sauvegarde de sécurité, remplacement des URL, confirmation exigée', async () => {
    const pre = (await owner.call('POST', `/api/sites/${siteId}/environments`, { name: 'recette', clone_from: prodId })).body;
    await drain();
    await owner.call('PUT', `/api/environments/${prodId}/domains`, { domains: ['catalogue.exemple.ci'], redeploy: false });
    await owner.call('PUT', `/api/environments/${pre.id}/domains`, { domains: ['recette.catalogue.exemple.ci'], redeploy: false });
    expect((await owner.call('POST', `/api/environments/${prodId}/sync`, { from: pre.id, files: true, database: true })).status).toBe(422);
    expect((await owner.call('POST', `/api/environments/${prodId}/sync`, { from: pre.id, files: false, database: false, confirm: 'production' })).status).toBe(422);
    expect((await stranger.call('POST', `/api/environments/${prodId}/sync`, { from: pre.id, files: true, database: true, confirm: 'production' })).status).toBe(404);
    await agent.fsWrite(pre.slug, '/nouveau.html', Buffer.from('<h1>v2</h1>'));
    const r = await owner.call('POST', `/api/environments/${prodId}/sync`, { from: pre.id, files: true, database: true, confirm: 'production' });
    expect(r.status).toBe(200);
    await drain();
    const prodSlug = (await owner.call('GET', `/api/environments/${prodId}`)).body.slug;
    expect((await agent.fsRead(prodSlug, '/nouveau.html')).toString()).toContain('v2');
    expect(agent.replacements.at(-1)).toEqual({ env: prodSlug, from: 'https://recette.catalogue.exemple.ci', to: 'https://catalogue.exemple.ci' });
    const backups = (await owner.call('GET', `/api/environments/${prodId}/backups`)).body;
    expect(backups[0].note).toMatch(/Avant copie depuis « recette »/);
    // production → recette needs no typed confirmation
    expect((await owner.call('POST', `/api/environments/${pre.id}/sync`, { from: prodId, files: true, database: false })).status).toBe(200);
    await drain();
    await owner.call('DELETE', `/api/environments/${pre.id}`, { confirm: 'recette' });
  });

  it('restaure la destination si le site ne répond plus après la copie', async () => {
    const pre = (await owner.call('POST', `/api/sites/${siteId}/environments`, { name: 'essai', clone_from: prodId })).body;
    await drain();
    agent.failHealth = true;
    await owner.call('POST', `/api/environments/${prodId}/sync`, { from: pre.id, files: true, database: true, confirm: 'production' });
    await drain();
    agent.failHealth = false;
    const ops = (await owner.call('GET', `/api/environments/${prodId}/operations`)).body;
    expect(ops[0]).toMatchObject({ kind: 'sync', status: 'failed' });
    expect(ops[0].error).toMatch(/état précédent restauré/);
    const audit = (await admin.call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(audit).toContain('environment.sync_rolled_back');
    await owner.call('DELETE', `/api/environments/${pre.id}`, { confirm: 'essai' });
  });
});

describe('suppression', () => {
  it('supprime un environnement après une sauvegarde finale, avec confirmation par le nom', async () => {
    const staging = (await owner.call('POST', `/api/sites/${siteId}/environments`, { name: 'preprod', clone_from: prodId })).body;
    await drain();
    const ref = (await owner.call('GET', `/api/environments/${staging.id}`)).body.orchestrator_ref;
    expect((await owner.call('DELETE', `/api/environments/${staging.id}`, { confirm: 'mauvais' })).status).toBe(422);
    const before = agent.snapshots.size;
    const r = await owner.call('DELETE', `/api/environments/${staging.id}`, { confirm: 'preprod' });
    expect(r.status).toBe(200);
    expect(r.body.finalSnapshot).toBeTruthy();
    expect(agent.snapshots.size).toBe(before + 1);
    if (ref) expect(orch.resources.has(ref)).toBe(false);
    expect((await owner.call('GET', `/api/environments/${staging.id}`)).status).toBe(404);
    expect((await owner.call('DELETE', `/api/environments/${prodId}`, { confirm: 'production' })).status).toBe(422);
  });

  it('annule la suppression si la sauvegarde finale échoue', async () => {
    agent.failNextBackup = true;
    expect((await owner.call('DELETE', `/api/sites/${siteId}`, { confirm: 'Catalogue' })).status).toBe(409);
    expect((await owner.call('GET', `/api/sites/${siteId}`)).status).toBe(200);
  });

  it('supprime le site entier ; un autre client ne peut pas', async () => {
    expect((await stranger.call('DELETE', `/api/sites/${siteId}`, { confirm: 'Catalogue' })).status).toBe(404);
    const r = await owner.call('DELETE', `/api/sites/${siteId}`, { confirm: 'Catalogue' });
    expect(r.status).toBe(200);
    expect(r.body.finalSnapshots).toHaveLength(1);
    expect((await owner.call('GET', `/api/sites/${siteId}`)).status).toBe(404);
  });
});
