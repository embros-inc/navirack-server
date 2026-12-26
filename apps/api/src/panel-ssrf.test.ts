import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { egressSchema, setEgressPolicy, setHostResolver } from './lib/egress.js';

// Addresses the agent fetches for a customer (git clone, ssh-keyscan, archive download) are checked by name too: a
// public-looking name that resolves to the server or its private network is refused, as an address written as is.
let app: any, ctx: any, clientId = 0, envId = 0;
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
const admin = actor(), owner = actor();
const DNS: Record<string, string[]> = { 'git.rebind.example': ['10.0.0.9'], 'git.mixed.example': ['93.184.215.14', '127.0.0.1'], 'git.public.example': ['93.184.215.14'], 'files.rebind.example': ['169.254.169.254'] };

beforeAll(async () => {
  setHostResolver(async (h) => (DNS[h] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Business');
  const c = await admin.call('POST', '/api/clients', { name: 'Kono', plan_id: plan.id, owner: { name: 'Kono', email: 'k@kono.test' } });
  clientId = c.body.client.id;
  await owner.login('k@kono.test', c.body.initialPassword);
  envId = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
});
afterAll(async () => { setHostResolver(null); setEgressPolicy(egressSchema.parse({})); await app?.close(); await ctx?.db.close(); });

describe('customer Git and archive addresses resolved by name', () => {
  it('refuses a Git host whose name resolves to a private or local address, for sites and Git accesses', async () => {
    for (const repo of ['https://git.rebind.example/a/b.git', 'git@git.rebind.example:a/b.git', 'https://git.mixed.example/a/b.git']) {
      const r = await owner.call('POST', '/api/sites', { client_id: clientId, name: `R${repo.length}`, runtime_pack: 'node', mode: 'git', git_repo: repo });
      expect(r.status, repo).toBe(422);
      expect(r.body.error, repo).toMatch(/privé/);
    }
    for (const r of [await owner.call('PATCH', `/api/environments/${envId}`, { git_repo: 'https://git.rebind.example/a/b.git' }),
      await owner.call('POST', '/api/git-credentials', { name: 'R', kind: 'ssh_key', repo: 'git@git.rebind.example:a/b.git' })]) {
      expect(r.status).toBe(422);
      expect(r.body.error).toMatch(/privé/);
    }
    expect((await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Pub', runtime_pack: 'node', mode: 'git', git_repo: 'https://git.public.example/a/b.git' })).status).toBe(200);
    // A name that does not resolve now passes (the agent checks again when it connects).
    expect((await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Later', runtime_pack: 'node', mode: 'git', git_repo: 'https://git.unknown.example/a/b.git' })).status).toBe(200);
  });

  it('the team may use its own network; a network the platform allows is open to customers', async () => {
    expect((await admin.call('POST', '/api/sites', { client_id: clientId, name: 'LAN', runtime_pack: 'node', mode: 'git', git_repo: 'https://git.rebind.example/t/app.git' })).status).toBe(200);
    setEgressPolicy(egressSchema.parse({ allowNetworks: ['10.0.0.0/24'] }));
    expect((await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Allowed', runtime_pack: 'node', mode: 'git', git_repo: 'https://git.rebind.example/a/b.git' })).status).toBe(200);
    setEgressPolicy(egressSchema.parse({}));
  });

  it('refuses an archive link whose host resolves to a private address', async () => {
    const r = await owner.call('POST', `/api/environments/${envId}/import`, { source: 'https://files.rebind.example/site.tar.gz', confirm: 'production' });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/privée/);
    const ok = await owner.call('POST', `/api/environments/${envId}/import`, { source: 'https://git.public.example/site.tar.gz', confirm: 'production' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });
});
