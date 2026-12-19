import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { isLocalHost } from './lib/git-source.js';

// Intrusion probes of the 2.0 campaign on what dev-env added since the release (schemas 43-50): Git and registry
// accesses, deploy commands, HA switch, software catalogue, and Git addresses that point the server at itself.
let app: any, ctx: any;
const ids = { a: 0, b: 0 };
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
const admin = actor(), alpha = actor(), beta = actor(), anon = actor();
let credA: any, regA: any, envA: any;

beforeAll(async () => {
  const agent = new FakeAgent();
  agent.gitKeys['git.alpha.ci'] = ['git.alpha.ci ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO'];
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Business');
  for (const [who, name, email, key] of [[alpha, 'Alpha', 'a@alpha.test', 'a'], [beta, 'Beta', 'b@beta.test', 'b']] as const) {
    const c = await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } });
    await who.login(email, c.body.initialPassword);
    (ids as any)[key] = c.body.client.id;
  }
  credA = (await alpha.call('POST', '/api/git-credentials', { name: 'Alpha', kind: 'ssh_key', repo: 'git@git.alpha.ci:alpha/app.git' })).body;
  regA = (await alpha.call('POST', '/api/registry-credentials', { name: 'Alpha', host: 'ghcr.io', username: 'alpha', password: 'secret-pass' })).body;
  envA = (await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'App A', runtime_pack: 'node', mode: 'git', git_repo: 'git@git.alpha.ci:alpha/app.git', git_credential_id: credA.id })).body.environment;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('2.0 intrusion probes', () => {
  it('fixtures are in place', () => {
    expect(credA.id).toBeTruthy(); expect(regA.id).toBeTruthy(); expect(envA.id).toBeTruthy();
  });

  it('anonymous requests to the new routes are refused', async () => {
    for (const [m, u] of [['GET', '/api/git-credentials'], ['GET', '/api/registry-credentials'], ['GET', '/api/forge-connections'], ['GET', '/api/software'], ['GET', '/api/settings/ha'], ['PUT', '/api/settings/ha'], ['POST', '/api/software/check']]) {
      expect([401, 403], `${m} ${u}`).toContain((await anon.call(m, u, {})).status);
    }
  });

  it('a customer cannot list, delete or use another customer\'s Git and registry accesses', async () => {
    expect((await beta.call('GET', `/api/git-credentials?client_id=${ids.a}`)).status).toBe(404);
    expect((await beta.call('GET', `/api/registry-credentials?client_id=${ids.a}`)).status).toBe(404);
    expect((await beta.call('GET', '/api/registry-credentials')).body).toEqual([]);
    expect([403, 404]).toContain((await beta.call('DELETE', `/api/git-credentials/${credA.id}`)).status);
    expect([403, 404]).toContain((await beta.call('DELETE', `/api/registry-credentials/${regA.id}`)).status);
    const steal = await beta.call('POST', '/api/sites', { client_id: ids.b, name: 'Steal', runtime_pack: 'node', mode: 'git', git_repo: 'git@git.alpha.ci:alpha/app.git', git_credential_id: credA.id });
    expect([403, 404, 422]).toContain(steal.status);
    const img = await beta.call('POST', '/api/sites', { client_id: ids.b, name: 'Img', runtime_pack: 'static', mode: 'git', git_repo: 'https://github.com/b/b.git', build_mode: 'image', source_image: 'ghcr.io/alpha/private:1', registry_credential_id: regA.id });
    expect([403, 404, 422]).toContain(img.status);
  });

  it('a customer cannot change another customer\'s deploy commands or credentials on their environment', async () => {
    for (const body of [{ release_command: 'curl evil' }, { post_deploy_command: 'id' }, { git_credential_id: credA.id }, { registry_credential_id: regA.id }]) {
      expect([403, 404]).toContain((await beta.call('PATCH', `/api/environments/${envA.id}`, body)).status);
    }
  });

  it('secrets never come back from the API', async () => {
    const list = JSON.stringify((await alpha.call('GET', '/api/registry-credentials')).body) + JSON.stringify((await alpha.call('GET', '/api/git-credentials')).body);
    expect(list).not.toContain('secret-pass');
    expect(list).not.toContain('PRIVATE KEY');
    expect(list).not.toMatch(/secret_enc|token_enc/);
  });

  it('only the super-administrator turns HA on; customers cannot declare software', async () => {
    expect([403, 404]).toContain((await alpha.call('PUT', '/api/settings/ha', { enabled: true })).status);
    expect([403, 404]).toContain((await alpha.call('POST', '/api/software', { server_id: 1, definition: 'x' })).status);
  });

  it('a customer cannot point the server at itself or its private network through a Git address', async () => {
    for (const repo of ['git@127.0.0.1:x/y.git', 'ssh://git@10.0.0.5:2222/x.git', 'https://169.254.169.254/latest/meta-data.git', 'https://[::1]/x.git', 'git@gitea.internal:x/y.git', 'https://192.168.1.10:3000/x/y.git']) {
      expect((await alpha.call('POST', '/api/git-credentials', { name: 'L', kind: repo.startsWith('https') ? 'https_token' : 'ssh_key', repo, token: repo.startsWith('https') ? 'abcdefgh' : undefined })).status, repo).toBe(422);
      expect((await alpha.call('POST', '/api/sites', { client_id: ids.a, name: `L ${repo.length}`, runtime_pack: 'node', mode: 'git', git_repo: repo })).status, repo).toBe(422);
    }
    expect((await alpha.call('PATCH', `/api/environments/${envA.id}`, { git_repo: 'git@172.17.0.1:x/y.git' })).status).toBe(422);
    // Staff may use a Git server of their own network.
    expect((await admin.call('POST', '/api/sites', { client_id: ids.a, name: 'LAN', runtime_pack: 'node', mode: 'git', git_repo: 'https://192.168.1.10/team/app.git' })).status).toBe(200);
  });

  it('a signed-in session cannot be used to guess the password (password change, turning 2FA off)', async () => {
    const c = await admin.call('POST', '/api/clients', { name: 'Gamma', plan_id: (await admin.call('GET', '/api/plans')).body[0].id, owner: { name: 'Gamma', email: 'g@gamma.test' } });
    const g = actor(); await g.login('g@gamma.test', c.body.initialPassword);
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await g.call('POST', '/api/me/password', { current: `guess-${i}`, next: 'Another-long-password-1' })).status);
    expect(codes.slice(0, 10).every((s) => s === 422)).toBe(true);
    expect(codes.slice(10).every((s) => s === 429)).toBe(true);
    expect((await g.call('POST', '/api/me/2fa/disable', { password: c.body.initialPassword })).status).toBe(429);
    // A parallel burst stays within the limit too.
    const d = actor(); const c2 = await admin.call('POST', '/api/clients', { name: 'Delta', plan_id: (await admin.call('GET', '/api/plans')).body[0].id, owner: { name: 'Delta', email: 'd@delta.test' } });
    await d.login('d@delta.test', c2.body.initialPassword);
    const burst = await Promise.all(Array.from({ length: 25 }, (_, i) => d.call('POST', '/api/me/password', { current: `burst-${i}`, next: 'Another-long-password-1' }).then((r) => r.status)));
    expect(burst.filter((s) => s === 422).length).toBeLessThanOrEqual(10);
  });

  it('isLocalHost', () => {
    for (const h of ['localhost', 'a.localhost', '127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '[::1]', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'gitea', 'git.internal', 'nas.local']) expect(isLocalHost(h), h).toBe(true);
    for (const h of ['github.com', 'git.agence.ci', '8.8.8.8', '172.32.0.1', '2001:db8::1']) expect(isLocalHost(h), h).toBe(false);
  });
});
