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
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  clientId = (await call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } })).body.client.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('installation d\'application en un clic', () => {
  it('WordPress : mot de passe montré une fois, installé après le premier déploiement avec la base du site, jamais conservé en clair', async () => {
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
    expect(inst.spec.db.name).toMatch(/^gsm_/);
    expect(inst.spec.tablePrefix).toMatch(/^wp[0-9a-f]{6}_$/);
    expect(r.body.app.table_prefix).toBe(inst.spec.tablePrefix);
    expect(JSON.stringify((await ctx.db.query(`SELECT payload FROM operations WHERE kind='app-install'`)).rows[0].payload)).not.toContain('password_enc');
    const env = (await call('GET', `/api/environments/${r.body.environment.id}`)).body;
    expect(env.wordpress).toBe(true);
    expect((await call('GET', `/api/audit?action=app.installed`)).status).toBe(200);
  });
  it('refus : identifiant « admin », technologie non PHP, mode Git', async () => {
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Deux', runtime_pack: 'php', mode: 'files', app: { ...wp, admin_user: 'Admin' } })).status).toBe(422);
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Deux bis', runtime_pack: 'php', mode: 'files', app: { ...wp, admin_user: 'Administrator' } })).status).toBe(422);
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Trois', runtime_pack: 'node', mode: 'files', app: wp })).status).toBe(422);
    expect((await call('POST', '/api/sites', { client_id: clientId, name: 'Quatre', runtime_pack: 'php', mode: 'git', git_repo: 'https://github.com/x/y.git', app: wp })).status).toBe(422);
  });
});
