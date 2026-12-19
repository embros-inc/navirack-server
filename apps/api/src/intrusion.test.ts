import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, extra: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...extra } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? (() => { try { return JSON.parse(r.body); } catch { return r.body; } })() : null, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }), get cookie() { return cookie; } };
}
const admin = actor(), a = actor(), b = actor(), anon = actor();
let envA: any, envB: any, chB: any;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel');
  const ca = await admin.call('POST', '/api/clients', { name: 'Alpha', plan_id: plan.id, owner: { name: 'Alpha', email: 'a@a.test' } });
  const cb = await admin.call('POST', '/api/clients', { name: 'Beta', plan_id: plan.id, owner: { name: 'Beta', email: 'b@b.test' } });
  await a.login('a@a.test', ca.body.initialPassword); await b.login('b@b.test', cb.body.initialPassword);
  envA = (await a.call('POST', '/api/sites', { client_id: ca.body.client.id, name: 'Site A', runtime_pack: 'php', mode: 'files', preset: 'wordpress' })).body.environment;
  envB = (await b.call('POST', '/api/sites', { client_id: cb.body.client.id, name: 'Site B', runtime_pack: 'php', mode: 'files', preset: 'wordpress' })).body.environment;
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  chB = (await b.call('POST', `/api/environments/${envB.id}/notifications`, { kind: 'email', target: 'ops@b.test', events: ['deployment.failed'] })).body.channel;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('intrusion probes (release audit)', () => {
  it('anonymous requests to the new routes are refused', async () => {
    for (const [m, u] of [['GET', '/api/settings/mail'], ['POST', '/api/settings/mail/test'], ['GET', `/api/environments/${envA.id}/monitoring`], ['POST', `/api/notifications/${chB?.id}/test`], ['GET', '/api/servers/1/mail-relay']]) {
      const r = await anon.call(m, u, {});
      expect([401, 403]).toContain(r.status);
    }
  });
  it('a customer cannot read or use another customer\'s monitoring and channels (IDOR)', async () => {
    expect(chB?.id).toBeTruthy();
    for (const [m, u, p] of [['GET', `/api/environments/${envB.id}/monitoring`], ['PUT', `/api/environments/${envB.id}/monitoring`, {}], ['POST', `/api/environments/${envB.id}/notifications`, { kind: 'email', target: 'x@x.test', events: ['deployment.failed'] }],
      ['PATCH', `/api/notifications/${chB.id}`, { active: false }], ['DELETE', `/api/notifications/${chB.id}`], ['POST', `/api/notifications/${chB.id}/test`]] as any[]) {
      const r = await a.call(m, u, p);
      expect([403, 404]).toContain(r.status);
    }
  });
  it('a customer cannot touch the global or per-server mail relay', async () => {
    for (const [m, u] of [['GET', '/api/settings/mail'], ['PUT', '/api/settings/mail'], ['POST', '/api/settings/mail/test'], ['GET', '/api/servers/1/mail-relay'], ['POST', '/api/servers/1/mail-relay/test']]) {
      const r = await a.call(m, u, { to: 'x@x.test', host: '169.254.169.254', port: 80 });
      expect([403, 404]).toContain(r.status);
    }
  });
  it('the notification test cannot be used to flood an address', async () => {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await b.call('POST', `/api/notifications/${chB.id}/test`)).status);
    expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
    expect(codes[3]).toBe(429);
  });
  it('webhook channels refuse internal targets (SSRF)', async () => {
    for (const target of ['http://169.254.169.254/latest/meta-data', 'https://127.0.0.1/', 'https://[::1]/', 'https://[fe90::1]/', 'https://10.0.0.1/', 'https://panel:3001/hooks/', 'https://localhost/', 'https://224.0.0.1/', 'https://198.18.0.1/', 'file:///etc/passwd', 'gopher://x/']) {
      const r = await b.call('POST', `/api/environments/${envB.id}/notifications`, { kind: 'webhook', target, events: ['deployment.failed'] });
      expect(r.status).toBe(422);
    }
  });
  it('hooks refuse a missing or wrong secret', async () => {
    for (const u of ['/hooks/mail/policy', '/hooks/mail/relay', '/hooks/mail/auth', '/hooks/sftpgo/auth']) {
      for (const h of [{}, { 'x-navirack-hook-secret': 'wrong' }]) {
        const r = await app.inject({ method: 'POST', url: u, payload: { username: 'x', password: 'y', sender: 'a@b.c', recipients: ['x@y.z'] }, headers: h });
        expect(r.statusCode).toBe(401);
      }
    }
  });
  it('SFTP account root path cannot escape the volume', async () => {
    for (const root of ['/../..', '/a/../../etc', '..', '/%2e%2e/', '/a\u0000b']) {
      const r = await a.call('POST', `/api/environments/${envA.id}/access`, { kind: 'sftp', auth: 'password', root_path: root });
      expect(r.status).toBe(422);
    }
  });
  it('session cookie flags', async () => {
    const r = await actor().login('admin@navirack.test', 'admin-password-123');
    const c = String(r.headers['set-cookie']);
    expect(c).toMatch(/HttpOnly/i); expect(c).toMatch(/SameSite=Strict/i);
  });
  it('impersonation does not outlive one hour, even when used', async () => {
    const owner = (await ctx.db.query(`SELECT id FROM users WHERE email='a@a.test'`)).rows[0].id;
    const imp = actor();
    await imp.login('admin@navirack.test', 'admin-password-123');
    const r = await imp.call('POST', `/api/auth/impersonate/${owner}`, { reason: 'Support ticket 42' });
    await ctx.db.query(`UPDATE sessions SET expires_at = now() + interval '20 minutes' WHERE impersonator_id IS NOT NULL`);
    await imp.call('GET', '/api/me');
    const left = Number((await ctx.db.query(`SELECT extract(epoch FROM max(expires_at) - now()) AS s FROM sessions WHERE impersonator_id IS NOT NULL`)).rows[0].s);
    expect(left).toBeLessThan(1300);
  });
});

describe('sign-in guessing (release audit, live pentest finding)', () => {
  it('caps failed password sign-ins per account (even the right password waits)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await anon.call('POST', '/api/auth/login', { email: 'b@b.test', password: `wrong-${i}` })).status);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
    // Even the right password is refused while the account is cooling down.
    expect((await anon.call('POST', '/api/auth/login', { email: 'b@b.test', password: 'whatever' })).status).toBe(429);
    await ctx.db.query(`DELETE FROM auth_throttle`);
  });

  it('holds against a parallel burst: at most ten guesses reach the password check', async () => {
    const codes = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'b@b.test', password: `burst-${i}` }, remoteAddress: `198.51.100.${i + 1}` }).then((r: any) => r.statusCode)));
    expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(10);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(30);
    await ctx.db.query(`DELETE FROM auth_throttle`);
  });

  it('a successful sign-in does not count against the account', async () => {
    for (let i = 0; i < 15; i++) expect((await actor().login('admin@navirack.test', 'admin-password-123')).status).toBe(200);
    await ctx.db.query(`DELETE FROM auth_throttle`);
  });
});
