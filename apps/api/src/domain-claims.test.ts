import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

// The shared proxy routes a request to the longest matching rule: a customer must never claim the panel's address,
// nor a domain another customer's site serves (lib/domain-claims.ts).
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: (() => { try { return JSON.parse(r.body); } catch { return r.body; } })() };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), alpha = actor(), beta = actor();
const ids = { alpha: 0, beta: 0, envA: 0, envB: 0 };

beforeAll(async () => {
  process.env.MAIL_HOSTNAME = 'mail.navirack.test';
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false, publicUrl: 'https://panel.navirack.test' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  for (const [who, name, email, key] of [[alpha, 'Alpha', 'ama@alpha.test', 'alpha'], [beta, 'Beta', 'ben@beta.test', 'beta']] as const) {
    const c = (await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } })).body;
    (ids as any)[key] = c.client.id;
    await who.login(email, c.initialPassword);
  }
  const a = (await alpha.call('POST', '/api/sites', { client_id: ids.alpha, name: 'Shop', runtime_pack: 'php', mode: 'files', domain: 'shop.alpha-client.com' })).body;
  ids.envA = a.environment.id;
  const b = (await beta.call('POST', '/api/sites', { client_id: ids.beta, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body;
  ids.envB = b.environment.id;
});
afterAll(async () => { delete process.env.MAIL_HOSTNAME; await app?.close(); await ctx?.db.close(); });

describe('domain claims on the shared proxy', () => {
  it('nobody puts the panel\'s or the mail server\'s address on a site, whatever the case or the other domains with it', async () => {
    const long = `${'a'.repeat(60)}.beta-client.com`;
    for (const domains of [['panel.navirack.test'], ['PANEL.navirack.test.', long], ['webmail.mail.navirack.test'], ['mail.navirack.test']]) {
      expect((await beta.call('PUT', `/api/environments/${ids.envB}/domains`, { domains, redeploy: false })).status, domains.join(',')).toBe(422);
    }
    expect((await beta.call('POST', '/api/sites', { client_id: ids.beta, name: 'Phish', runtime_pack: 'php', mode: 'files', domain: 'Panel.Navirack.test' })).status).toBe(422);
  });

  it('a new site cannot take a domain another customer\'s site already serves, in any case', async () => {
    for (const domain of ['shop.alpha-client.com', 'SHOP.Alpha-Client.com']) {
      expect((await beta.call('POST', '/api/sites', { client_id: ids.beta, name: `Copy ${domain[0]}`, runtime_pack: 'php', mode: 'files', domain })).status, domain).toBe(409);
    }
    expect((await beta.call('PUT', `/api/environments/${ids.envB}/domains`, { domains: ['Shop.alpha-client.com'], redeploy: false })).status).toBe(409);
  });

  it('a customer still sets their own domains', async () => {
    expect((await beta.call('PUT', `/api/environments/${ids.envB}/domains`, { domains: ['blog.beta-client.com', 'www.beta-client.com'], redeploy: false })).status).toBe(200);
  });
});
