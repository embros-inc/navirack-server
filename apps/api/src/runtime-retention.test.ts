import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { applyCatalogOverrides } from './services/automation.js';
import { branchViews } from './packs.js';

let app: any, ctx: any;
const session = () => {
  let cookie = '';
  return {
    async call(method: string, url: string, payload?: unknown) {
      const r = await app.inject({ method, url, payload, headers: { cookie } });
      const set = r.headers['set-cookie'];
      if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
      return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
    },
  };
};
const admin = session();
const owner = session();
let envId = 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  expect((await admin.call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' })).status).toBe(200);
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  const clientId = c.body.id ?? c.body.client?.id;
  await ctx.db.query(`UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE email='admin@navirack.test') WHERE email='awa@kone.ci'`);
  expect((await owner.call('POST', '/api/auth/login', { email: 'awa@kone.ci', password: 'admin-password-123' })).status).toBe(200);
  envId = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files', runtime_branch: '8.4' })).body.environment.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('a runtime version in use is never removed', () => {
  it('the catalogue shows staff how many environments use each version', async () => {
    const php = (await admin.call('GET', '/api/catalog')).body.find((p: any) => p.id === 'php');
    expect(php.branches.find((b: any) => b.branch === '8.4').inUse).toBe(1);
    expect(php.branches.find((b: any) => b.branch === '8.6').inUse).toBe(0);
  });

  it('a version dropped from the pack stays while a site uses it, as end of life', async () => {
    const pack = ctx.packs.get('php');
    pack.branches = pack.branches.filter((b: any) => b.branch !== '8.4');
    await applyCatalogOverrides(ctx);
    const view = branchViews(pack).find((b) => b.branch === '8.4');
    expect(view?.status).toBe('eol');
    expect(view?.retired).toBe(true);
    // The client still sees it, and can change variant without changing version.
    const php = (await owner.call('GET', '/api/catalog')).body.find((p: any) => p.id === 'php');
    expect(php.branches.some((b: any) => b.branch === '8.4')).toBe(true);
    const env = (await owner.call('GET', `/api/environments/${envId}`)).body;
    expect(env.runtime?.branch).toBe('8.4');
    const keep = await owner.call('PUT', `/api/environments/${envId}/runtime`, { branch: '8.4', variant: 'fpm', policy: 'track' });
    expect(keep.status).toBe(200);
    // Moving to another end-of-life version still needs an administrator.
    pack.branches.push({ branch: '7.4', retired: true });
    expect((await owner.call('PUT', `/api/environments/${envId}/runtime`, { branch: '7.4', variant: 'fpm', policy: 'track' })).status).toBe(422);
  });

  it('a version nobody uses is not kept artificially', async () => {
    const pack = ctx.packs.get('php');
    pack.branches = pack.branches.filter((b: any) => b.branch !== '7.4');
    await applyCatalogOverrides(ctx);
    expect(pack.branches.some((b: any) => b.branch === '7.4')).toBe(false);
  });
});
