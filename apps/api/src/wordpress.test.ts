import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { refreshInventory } from './services/security.js';
import { autoUpdateWordpress } from './routes/wordpress.js';

const agent = new FakeAgent();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor();
let env: any;
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
const inv = () => agent.inventory.get(env.slug)!;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  env = s.body.environment;
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@atelier.test', client_role: 'collaborator' });
  await owner.call('PUT', `/api/sites/${s.body.site.id}/permissions/${col.body.id}`, { permissions: ['view'] });
  await collab.login('yao@atelier.test', col.body.initialPassword);
  await drain();
  agent.inventory.set(env.slug, [
    { type: 'core', slug: 'wordpress', version: '6.8.1', active: true },
    { type: 'plugin', slug: 'woocommerce', version: '9.1.0', active: true },
    { type: 'plugin', slug: 'contact-form-7', version: '5.9', active: true },
    { type: 'theme', slug: 'astra', version: '4.6.0', active: true },
  ] as any);
  agent.latest.set('core:wordpress', '6.8.3'); agent.latest.set('plugin:woocommerce', '10.0.0'); agent.latest.set('plugin:contact-form-7', '5.9.2');
  await refreshInventory(ctx, env);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('WordPress toolkit', () => {
  it('wp-config.php: lists, changes in one batch, refuses what Navirack manages, hides secrets', async () => {
    const url = `/api/environments/${env.id}/wordpress/config`;
    expect((await collab.call('GET', url)).status).toBe(403);
    const l = (await owner.call('GET', url)).body.entries;
    expect(l.find((e: any) => e.name === 'DB_PASSWORD')).toMatchObject({ value: null, secret: true, locked: true });
    expect(l.find((e: any) => e.name === 'WP_DEBUG')).toMatchObject({ value: false, type: 'constant' });
    const r = await owner.call('PUT', url, { changes: [
      { name: 'WP_DEBUG', value: { kind: 'bool', value: true } },
      { name: 'WP_MEMORY_LIMIT', value: { kind: 'text', value: '256M' } },
      { name: 'WP_POST_REVISIONS', value: { kind: 'number', value: 10 } },
      { name: 'STRIPE_SECRET', value: { kind: 'text', value: 'sk_live_x' } },
      { name: 'ERRORS', value: { kind: 'php', value: 'E_ALL & ~E_DEPRECATED' } },
    ] });
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.entries.map((e: any) => [e.name, e]));
    expect(by.WP_DEBUG.value).toBe(true);
    expect(by.WP_MEMORY_LIMIT.value).toBe('256M');
    expect(by.WP_POST_REVISIONS.value).toBe(10);
    expect(by.STRIPE_SECRET).toMatchObject({ value: null, secret: true });
    for (const bad of [
      { name: 'DB_HOST', value: { kind: 'text', value: 'x' } },
      { name: 'table_prefix', type: 'variable', value: { kind: 'text', value: 'x_' } },
      { name: 'X', value: { kind: 'php', value: "system('id')" } },
      { name: '9X', value: { kind: 'text', value: 'x' } },
    ]) expect((await owner.call('PUT', url, { changes: [bad] })).status).toBe(422);
    expect((await owner.call('PUT', url, { changes: [{ name: 'WP_DEBUG', remove: true }] })).body.entries.some((e: any) => e.name === 'WP_DEBUG')).toBe(false);
    expect((await owner.call('POST', `${url}/shuffle-salts`)).status).toBe(200);
    expect(agent.saltShuffles).toContain(env.slug);
    const journal = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='wordpress.config_changed' ORDER BY id`)).rows;
    expect(JSON.stringify(journal)).not.toContain('sk_live_x');
  });

  it('inventory and available updates', async () => {
    // The page itself answers without WP-CLI; what WP-CLI reads comes from /live, then sits in a short cache.
    const calls = { n: 0 };
    const orig = agent.wpAvailableUpdates.bind(agent);
    agent.wpAvailableUpdates = async (slug: string) => { calls.n++; return orig(slug); };
    const w = (await owner.call('GET', `/api/environments/${env.id}/wordpress`)).body;
    expect(w).toMatchObject({ installed: true, autoUpdate: 'none', live: null });
    expect(calls.n).toBe(0);
    const l = (await owner.call('GET', `/api/environments/${env.id}/wordpress/live`)).body;
    expect(l.updates.map((u: any) => u.slug).sort()).toEqual(['contact-form-7', 'woocommerce', 'wordpress']);
    expect(l.admins).toEqual([{ login: 'admin', email: `admin@${env.slug}.test` }]);
    await owner.call('GET', `/api/environments/${env.id}/wordpress/live`);
    expect(calls.n).toBe(1);
    expect((await owner.call('GET', `/api/environments/${env.id}/wordpress`)).body.live.updates).toHaveLength(3);
    await owner.call('GET', `/api/environments/${env.id}/wordpress/live?fresh=1`);
    expect(calls.n).toBe(2);
    agent.wpAvailableUpdates = orig;
  });

  it('updates an item after a backup; a collaborator without permission cannot', async () => {
    expect((await collab.call('POST', `/api/environments/${env.id}/wordpress/update`, {})).status).toBe(403);
    await owner.call('POST', `/api/environments/${env.id}/wordpress/update`, { items: [{ type: 'plugin', slug: 'contact-form-7' }] });
    await drain();
    expect(inv().find((c) => c.slug === 'contact-form-7')!.version).toBe('5.9.2');
    expect(inv().find((c) => c.slug === 'woocommerce')!.version).toBe('9.1.0');
    const b = (await owner.call('GET', `/api/environments/${env.id}/backups`)).body[0];
    expect(b.note).toContain('Avant mise à jour WordPress (1');
  });

  it('restores everything if the site stops answering after the update', async () => {
    agent.failHealth = true;
    await owner.call('POST', `/api/environments/${env.id}/wordpress/update`, {});
    await drain();
    agent.failHealth = false;
    const op = (await owner.call('GET', `/api/environments/${env.id}/operations`)).body[0];
    expect(op).toMatchObject({ kind: 'wp-update', status: 'failed' });
    expect(op.error).toContain('état précédent restauré');
  });

  it('one plugin that cannot be updated neither blocks nor undoes the others', async () => {
    const orig = agent.wpUpdate.bind(agent);
    const before = structuredClone(inv());
    agent.wpUpdate = async (slug, type, name, version) => { if (name === 'woocommerce') throw new Error('download failed'); return orig(slug, type, name, version); };
    const restored = agent.restoredRefs.length;
    await owner.call('POST', `/api/environments/${env.id}/wordpress/update`, {});
    await drain();
    agent.wpUpdate = orig;
    const op = (await owner.call('GET', `/api/environments/${env.id}/operations`)).body[0];
    expect(op.status).toBe('failed');
    expect(op.error).toContain('Non mis à jour, laissés tels quels : plugin:woocommerce (download failed)');
    expect(agent.restoredRefs.length).toBe(restored);
    expect(inv().find((c) => c.type === 'core')!.version).not.toBe(before.find((c) => c.type === 'core')!.version);
    agent.inventory.set(env.slug, before);
  });

  it('"minor only" automatic update: 6.8.1 → 6.8.3 yes, WooCommerce 9 → 10 no', async () => {
    expect((await owner.call('PUT', `/api/environments/${env.id}/wordpress/auto-update`, { policy: 'minor' })).status).toBe(200);
    expect(await autoUpdateWordpress(ctx)).toBe(1);
    expect(await autoUpdateWordpress(ctx)).toBe(0); // already queued: not twice
    await drain();
    expect(inv().find((c) => c.slug === 'wordpress')!.version).toBe('6.8.3');
    expect(inv().find((c) => c.slug === 'woocommerce')!.version).toBe('9.1.0');
  });

  it('automatic updates run at the environment\'s own hour, once a day', async () => {
    const r = await owner.call('PUT', `/api/environments/${env.id}/wordpress/auto-update`, { hour: 22 });
    expect(r.body).toMatchObject({ autoUpdate: 'minor', autoUpdateHour: 22 });
    expect((await collab.call('PUT', `/api/environments/${env.id}/wordpress/auto-update`, { hour: 3 })).status).toBe(403);
    expect(await autoUpdateWordpress(ctx, new Date('2030-01-01T04:10:00Z'), 4)).toBe(0); // the server's hour is not this one's
    expect(await autoUpdateWordpress(ctx, new Date('2030-01-01T22:05:00Z'), 4)).toBe(1);
    await drain();
    expect(await autoUpdateWordpress(ctx, new Date('2030-01-01T22:20:00Z'), 4)).toBe(0); // already done today
    expect(await autoUpdateWordpress(ctx, new Date('2030-01-02T22:05:00Z'), 4)).toBe(1);
    await drain();
    expect((await owner.call('GET', `/api/environments/${env.id}/wordpress`)).body).toMatchObject({ autoUpdateHour: 22, defaultHour: 4 });
  });

  it('maintenance, plugin disabled, administrator password (shown once, never stored)', async () => {
    expect((await owner.call('POST', `/api/environments/${env.id}/wordpress/maintenance`, { on: true })).body.maintenance).toBe(true);
    await owner.call('POST', `/api/environments/${env.id}/wordpress/plugins/woocommerce`, { active: false });
    expect(inv().find((c) => c.slug === 'woocommerce')!.active).toBe(false);
    expect((await owner.call('POST', `/api/environments/${env.id}/wordpress/plugins/inexistant`, { active: false })).status).toBe(404);
    const r = await owner.call('POST', `/api/environments/${env.id}/wordpress/admin-password`, { login: 'admin' });
    expect(r.body.password).toHaveLength(20);
    expect(agent.passwords.get(`${env.slug}:admin`)).toBe(r.body.password);
    expect((await owner.call('POST', `/api/environments/${env.id}/wordpress/admin-password`, { login: 'pirate' })).status).toBe(404);
    const audit = JSON.stringify((await admin.call('GET', '/api/audit')).body);
    expect(audit).not.toContain(r.body.password);
  });

  it('overview of WordPress sites and fleet-wide update (staff)', async () => {
    const fleet = (await admin.call('GET', '/api/wordpress')).body;
    expect(fleet[0]).toMatchObject({ site: 'Blog', core: '6.8.3', updates: 1 });
    expect((await owner.call('POST', '/api/wordpress/update-all')).status).toBe(403);
    expect((await admin.call('POST', '/api/wordpress/update-all')).body.queued).toBe(1);
    await drain();
    expect(inv().find((c) => c.slug === 'woocommerce')!.version).toBe('10.0.0');
  });
});
