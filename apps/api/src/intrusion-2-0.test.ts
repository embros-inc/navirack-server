import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { gitAddressHost, isLocalHost } from './lib/local-host.js';

// Intrusion probes of the 2.0 test campaign that also hold for the release: password guesses from a signed-in session,
// and Git addresses that point the server at itself or its private network.
let app: any, ctx: any;
const ids = { a: 0 };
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
const admin = actor(), alpha = actor();
let envA: any, planId = 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  planId = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Business').id;
  const c = await admin.call('POST', '/api/clients', { name: 'Alpha', plan_id: planId, owner: { name: 'Alpha', email: 'a@alpha.test' } });
  await alpha.login('a@alpha.test', c.body.initialPassword);
  ids.a = c.body.client.id;
  envA = (await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'App A', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/alpha/app.git' })).body.environment;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('2.0 campaign probes', () => {
  it('a signed-in session cannot be used to guess the password (password change, turning 2FA off)', async () => {
    const c = await admin.call('POST', '/api/clients', { name: 'Gamma', plan_id: planId, owner: { name: 'Gamma', email: 'g@gamma.test' } });
    const g = actor(); await g.login('g@gamma.test', c.body.initialPassword);
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await g.call('POST', '/api/me/password', { current: `guess-${i}`, next: 'Another-long-password-1' })).status);
    expect(codes.slice(0, 10).every((s) => s === 422)).toBe(true);
    expect(codes.slice(10).every((s) => s === 429)).toBe(true);
    expect((await g.call('POST', '/api/me/2fa/disable', { password: c.body.initialPassword })).status).toBe(429);
    const d = actor(); const c2 = await admin.call('POST', '/api/clients', { name: 'Delta', plan_id: planId, owner: { name: 'Delta', email: 'd@delta.test' } });
    await d.login('d@delta.test', c2.body.initialPassword);
    const burst = await Promise.all(Array.from({ length: 25 }, (_, i) => d.call('POST', '/api/me/password', { current: `burst-${i}`, next: 'Another-long-password-1' }).then((r) => r.status)));
    expect(burst.filter((s) => s === 422).length).toBeLessThanOrEqual(10);
  });

  it('a customer cannot point the server at itself or its private network through a Git address', async () => {
    expect(envA?.id).toBeTruthy();
    for (const repo of ['https://127.0.0.1/x/y.git', 'http://169.254.169.254/latest/meta-data', 'https://[::1]/x.git', 'https://gitea.internal/x/y.git', 'https://192.168.1.10:3000/x/y.git', 'git@10.0.0.5:x/y.git']) {
      const r = await alpha.call('POST', '/api/sites', { client_id: ids.a, name: `L ${repo.length}`, runtime_pack: 'node', mode: 'git', git_repo: repo });
      expect([422], repo).toContain(r.status);
    }
    expect((await alpha.call('PATCH', `/api/environments/${envA.id}`, { git_repo: 'https://172.17.0.1/x/y.git' })).status).toBe(422);
    expect((await admin.call('POST', '/api/sites', { client_id: ids.a, name: 'LAN', runtime_pack: 'node', mode: 'git', git_repo: 'https://192.168.1.10/team/app.git' })).status).toBe(200);
  });

  it('isLocalHost / gitAddressHost', () => {
    for (const h of ['localhost', 'a.localhost', '127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '[::1]', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'gitea', 'git.internal', 'nas.local']) expect(isLocalHost(h), h).toBe(true);
    for (const h of ['github.com', 'git.agence.ci', '8.8.8.8', '172.32.0.1', '2001:db8::1']) expect(isLocalHost(h), h).toBe(false);
    expect(gitAddressHost('git@GitLab.com:a/b.git')).toBe('gitlab.com');
    expect(gitAddressHost('https://github.com/a/b.git')).toBe('github.com');
    expect(gitAddressHost('not an address')).toBeNull();
  });
});
