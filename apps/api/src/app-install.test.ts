import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const agent = new FakeAgent();
let app: any, ctx: any, clientId: number;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
const wp = { kind: 'wordpress', title: 'Boulangerie Kouadio', admin_email: 'awa@kouadio.ci', admin_user: 'awa.k' };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  clientId = (await call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } })).body.client.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('one-click app install', () => {
  it('WordPress: password shown once, installed after the first deployment with the site\'s database, never kept in clear', async () => {
    const r = await call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files', app: wp });
    expect(r.status).toBe(200);
    expect(r.body.app).toMatchObject({ kind: 'wordpress', admin_user: 'awa.k' });
    expect(r.body.app.admin_password).toHaveLength(20);
    const raw = JSON.stringify((await ctx.db.query(`SELECT payload FROM operations WHERE kind='app-install'`)).rows);
    expect(raw).not.toContain(r.body.app.admin_password);
    await drain();
    const kinds = (await ctx.db.query(`SELECT kind, status FROM operations WHERE environment_id=$1 ORDER BY id`, [r.body.environment.id])).rows;
    expect(kinds.findIndex((k: any) => k.kind === 'deploy')).toBeLessThan(kinds.findIndex((k: any) => k.kind === 'app-install'));
    expect(kinds.find((k: any) => k.kind === 'app-install').status).toBe('succeeded');
    const inst = agent.installs[0];
    expect(inst.spec).toMatchObject({ title: 'Boulangerie Kouadio', adminUser: 'awa.k', adminPassword: r.body.app.admin_password, locale: 'fr_FR' });
    expect(inst.spec.db.name).toMatch(/^navirack_/);
    expect(inst.spec.tablePrefix).toMatch(/^wp[0-9a-f]{6}_$/);
    expect(r.body.app.table_prefix).toBe(inst.spec.tablePrefix);
    expect(JSON.stringify((await ctx.db.query(`SELECT payload FROM operations WHERE kind='app-install'`)).rows[0].payload)).not.toContain('password_enc');
    const env = (await call('GET', `/api/environments/${r.body.environment.id}`)).body;
    expect(env.wordpress).toBe(true);
    expect((await call('GET', `/api/audit?action=app.installed`)).status).toBe(200);
  });
  it('existing environment: listed as a candidate, safety backup first, then gone from candidates; refused twice', async () => {
    const s = (await call('POST', '/api/sites', { client_id: clientId, name: 'Existant', runtime_pack: 'php', mode: 'files' })).body;
    await drain();
    const envId = s.environment.id;
    const cands = (await call('GET', '/api/wordpress/candidates')).body;
    expect(cands.map((c: any) => c.id)).toContain(envId);
    expect(cands.find((c: any) => c.id === envId)).toMatchObject({ site: 'Existant', environment: 'production', installing: false });
    const r = await call('POST', `/api/environments/${envId}/wordpress/install`, { title: 'Mon site', admin_email: 'awa@kouadio.ci', admin_user: 'awa.k2', locale: 'fr_FR' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: 'wordpress', admin_user: 'awa.k2' });
    expect(r.body.admin_password).toHaveLength(20);
    expect((await call('POST', `/api/environments/${envId}/wordpress/install`, { title: 'Mon site', admin_email: 'awa@kouadio.ci', admin_user: 'awa.k3' })).status).toBe(409);
    expect((await call('GET', '/api/wordpress/candidates')).body.find((c: any) => c.id === envId).installing).toBe(true);
    await drain();
    const ops = (await ctx.db.query(`SELECT kind, status FROM operations WHERE environment_id=$1 AND kind='app-install'`, [envId])).rows;
    expect(ops).toEqual([{ kind: 'app-install', status: 'succeeded' }]);
    const bk = (await ctx.db.query(`SELECT kind, note FROM backups WHERE environment_id=$1 AND kind='pre-change'`, [envId])).rows;
    expect(bk).toHaveLength(1);
    expect((await call('GET', '/api/wordpress/candidates')).body.map((c: any) => c.id)).not.toContain(envId);
    expect((await call('POST', `/api/environments/${envId}/wordpress/install`, { title: 'Mon site', admin_email: 'awa@kouadio.ci', admin_user: 'awa.k4' })).status).toBe(409);
    expect((await call('POST', `/api/environments/${envId}/wordpress/install`, { title: 'Mon site', admin_email: 'awa@kouadio.ci', admin_user: 'admin' })).status).toBe(422);
  });
  it('existing environment: not offered for a non-PHP site', async () => {
    const s = (await call('POST', '/api/sites', { client_id: clientId, name: 'Appli Node', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/x/y.git' })).body;
    expect((await call('GET', '/api/wordpress/candidates')).body.map((c: any) => c.id)).not.toContain(s.environment.id);
    expect((await call('POST', `/api/environments/${s.environment.id}/wordpress/install`, { title: 'X site', admin_email: 'awa@kouadio.ci', admin_user: 'awa.k5' })).status).toBe(422);
  });
  it('rejected: "admin" login, non-PHP stack, Git mode', async () => {
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Deux', runtime_pack: 'php', mode: 'files', app: { ...wp, admin_user: 'Admin' } })).status).toBe(422);
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Deux bis', runtime_pack: 'php', mode: 'files', app: { ...wp, admin_user: 'Administrator' } })).status).toBe(422);
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Trois', runtime_pack: 'node', mode: 'files', app: wp })).status).toBe(422);
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Quatre', runtime_pack: 'php', mode: 'git', git_repo: 'https://github.com/x/y.git', app: wp })).status).toBe(422);
    // An address in clear would only fail at the first deploy: refused when typed.
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'En clair', runtime_pack: 'node', mode: 'git', git_repo: 'http://github.com/x/y.git' })).status).toBe(422);
  });
});
