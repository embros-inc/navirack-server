import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAgent } from './agent.js';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { endExpiredMaintenance } from './services/maintenance.js';
import { FakeOrchestrator } from './orchestrator.js';

const agent = new FakeAgent();
let app: any, ctx: any, envId = 0, envSlug = '';
function actor(appRef: () => any) {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await appRef().inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(() => app), owner = actor(() => app), other = actor(() => app);
const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); };
const lastRoutes = () => agent.routeChanges.filter((r) => r.envSlug === envSlug).at(-1);

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', orchestrator: 'native' }, agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  for (const [n, e, who] of [['Kouadio', 'awa@kouadio.ci', owner], ['Bamba', 'moussa@bamba.ci', other]] as const) {
    const c = await admin.call('POST', '/api/clients', { name: n, plan_id: plan.id, owner: { name: n, email: e } });
    await who.login(e, c.body.initialPassword);
    if (n === 'Kouadio') envId = (await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  }
  envSlug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
  await drain();
  await owner.call('PUT', `/api/environments/${envId}/domains`, { domains: ['vitrine.ci'] });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('maintenance mode served by the proxy', () => {
  it('turns on at once: the engine gets the page and the allowed addresses (own address added on request)', async () => {
    const r = await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: true, title: 'Mise à jour', message: 'Retour à 14 h.', allow_ips: ['203.0.113.7'], allow_me: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ enabled: true, active: true, title: 'Mise à jour' });
    expect(r.body.allow_ips).toContain('203.0.113.7');
    expect(r.body.allow_ips.length).toBe(2); // + the caller's address
    expect(lastRoutes()?.middlewares.maintenance).toMatchObject({ title: 'Mise à jour', message: 'Retour à 14 h.', allow: expect.arrayContaining(['203.0.113.7']) });
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='environment.maintenance_on' AND environment_id=$1`, [envId])).rows.length).toBe(1);
  });
  it('the general web-rules form keeps the maintenance as it is', async () => {
    await owner.call('PUT', `/api/environments/${envId}/web-rules`, { rules: { hsts: true } });
    expect(lastRoutes()?.middlewares.maintenance?.title).toBe('Mise à jour');
    expect((await owner.call('GET', `/api/environments/${envId}/maintenance`)).body.enabled).toBe(true);
  });
  it('refuses bad addresses, a past end, another client, and an engine that cannot apply it live', async () => {
    expect((await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: true, allow_ips: ['1.2.3.4`) || Host(`x'] })).status).toBe(422);
    expect((await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: true, until: '2020-01-01T00:00:00Z' })).status).toBe(422);
    expect((await other.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: false })).status).toBe(404);
    const orig = agent.engineRoutes.bind(agent);
    agent.engineRoutes = async () => ({ applied: false, reason: 'proxy' });
    const r = await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: false });
    agent.engineRoutes = orig;
    expect(r.status).toBe(409);
    expect((await owner.call('GET', `/api/environments/${envId}/maintenance`)).body.enabled).toBe(true); // nothing saved
  });
  it('ends by itself at the end time: the proxy serves the site again', async () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: true, message: 'Bientôt', until });
    expect(await endExpiredMaintenance(ctx, new Date())).toBe(0);
    expect(await endExpiredMaintenance(ctx, new Date(Date.now() + 2 * 3600_000))).toBe(1);
    expect(lastRoutes()?.middlewares.maintenance).toBeUndefined();
    const view = (await owner.call('GET', `/api/environments/${envId}/maintenance`)).body;
    expect(view).toMatchObject({ enabled: false, active: false, until: null });
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='environment.maintenance_ended'`)).rows.length).toBe(1);
  });
  it('off on request; the next deployment carries the state too', async () => {
    await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: true });
    await owner.call('POST', `/api/environments/${envId}/deployments`, {});
    await drain();
    expect(agent.engine.get(envSlug)?.spec?.middlewares.maintenance).toBeTruthy();
    const off = await owner.call('PUT', `/api/environments/${envId}/maintenance`, { enabled: false });
    expect(off.body.active).toBe(false);
    expect(lastRoutes()?.middlewares.maintenance).toBeUndefined();
  });
});

describe('maintenance with an engine without live routes', () => {
  it('is refused with a clear reason', async () => {
    const r2 = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 });
    try {
      await seed(r2.ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
      const a2 = actor(() => r2.app);
      await a2.login('admin@navirack.test', 'admin-password-123');
      const plan = (await a2.call('GET', '/api/plans')).body[0];
      const c = await a2.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
      const e = (await a2.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Site', runtime_pack: 'php', mode: 'files' })).body.environment.id;
      for (let i = 0; i < 40 && (await workOnce(r2.ctx)) > 0; i++);
      const r = await a2.call('PUT', `/api/environments/${e}/maintenance`, { enabled: true });
      expect(r.status).toBe(409);
      expect((await a2.call('GET', `/api/environments/${e}/maintenance`)).body.supported).toBe(false);
    } finally { await r2.app.close(); await r2.ctx.db.close(); }
  });
});
