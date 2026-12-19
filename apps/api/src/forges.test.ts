import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { apiBase, isRepoFullName, normalizeForgeUrl, type ForgeFetch } from './lib/forges.js';
import { parsePush } from './services/automation.js';

// Forge connections (schema 49): GitHub, GitLab, Gitea/Forgejo, Bitbucket through a token, against a fake forge.
describe('forge addresses', () => {
  it('keeps https addresses without credentials, finds the API root', () => {
    expect(normalizeForgeUrl('https://Git.Agence.ci/')).toBe('https://git.agence.ci');
    expect(normalizeForgeUrl('https://agence.ci/gitlab/')).toBe('https://agence.ci/gitlab');
    for (const bad of ['http://git.agence.ci', 'https://u:p@git.agence.ci', 'https://git.agence.ci/?x=1', 'nope']) expect(normalizeForgeUrl(bad), bad).toBeNull();
    expect(apiBase('github', 'https://github.com')).toBe('https://api.github.com');
    expect(apiBase('gitlab', 'https://agence.ci/gitlab')).toBe('https://agence.ci/gitlab/api/v4');
    expect(apiBase('gitea', 'https://codeberg.org')).toBe('https://codeberg.org/api/v1');
    expect(isRepoFullName('lagune/boutique')).toBe(true);
    expect(isRepoFullName('group/sub/project')).toBe(true);
    for (const bad of ['boutique', '../x', 'a/..', 'a/b?c', 'a b/c']) expect(isRepoFullName(bad), bad).toBe(false);
  });
  it('reads Bitbucket pushes signed with the webhook secret', () => {
    const body = Buffer.from(JSON.stringify({ push: { changes: [{ new: { type: 'branch', name: 'main', target: { hash: 'abc123', message: 'Fix cart\nmore', author: { raw: 'Awa <a@x>' } } } }] } }));
    const sig = 'sha256=' + createHmac('sha256', 's3cret').update(body).digest('hex');
    expect(parsePush({ 'x-event-key': 'repo:push', 'x-hub-signature': sig }, body, 's3cret')).toMatchObject({ provider: 'bitbucket', branch: 'main', sha: 'abc123', message: 'Fix cart' });
    expect(parsePush({ 'x-event-key': 'repo:push', 'x-hub-signature': 'sha256=00' }, body, 's3cret')).toBeNull();
  });
});

/** A fake GitHub: one account, two repositories; records every call. */
const calls: { method: string; url: string; headers: Record<string, string>; body: any }[] = [];
const fakeForge: ForgeFetch = async (url, init) => {
  calls.push({ method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
  const res = (status: number, data: unknown) => ({ ok: status < 300, status, json: async () => data });
  const auth = init.headers.authorization ?? init.headers['private-token'];
  if (!auth || auth.includes('bad-token')) return res(401, { message: 'Bad credentials' });
  if (url === 'https://api.github.com/user') return res(200, { login: 'lagune-dev' });
  if (url.startsWith('https://api.github.com/user/repos')) return res(200, [
    { full_name: 'lagune/boutique', private: true, default_branch: 'main', ssh_url: 'git@github.com:lagune/boutique.git', clone_url: 'https://github.com/lagune/boutique.git' },
    { full_name: 'lagune/docs', private: false, default_branch: 'trunk', ssh_url: 'git@github.com:lagune/docs.git', clone_url: 'https://github.com/lagune/docs.git' },
  ]);
  if (url === 'https://api.github.com/repos/lagune/boutique/keys' && init.method === 'POST') return res(201, { id: 1 });
  if (url === 'https://api.github.com/repos/lagune/boutique/hooks' && init.method === 'POST') return res(201, { id: 2 });
  if (url === 'https://gitlab.com/api/v4/user') return res(200, { username: 'awa' });
  return res(404, {});
};

let app: any, ctx: any;
const ids = { a: 0, b: 0 };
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
const admin = actor(), alpha = actor(), beta = actor();

beforeAll(async () => {
  const agent = new FakeAgent();
  // GitHub's published ed25519 key, so the pinned fingerprint check passes.
  agent.gitKeys['github.com'] = ['github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'];
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0, forgeFetch: fakeForge }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.features?.git !== false) ?? (await admin.call('GET', '/api/plans')).body.at(-1);
  for (const [who, name, email, key] of [[alpha, 'Alpha', 'a@alpha.test', 'a'], [beta, 'Beta', 'b@beta.test', 'b']] as const) {
    const c = await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } });
    await who.login(email, c.body.initialPassword);
    (ids as any)[key] = c.body.client.id;
  }
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('forge connections', () => {
  let gh: any;
  it('connecting checks the token on the forge and never returns it', async () => {
    expect((await alpha.call('POST', '/api/forge-connections', { provider: 'github', token: 'ghp_bad-token-123' })).status).toBe(422);
    const r = await alpha.call('POST', '/api/forge-connections', { provider: 'github', token: 'ghp_good_token_123' });
    expect(r.status).toBe(200);
    gh = r.body;
    expect(gh).toMatchObject({ provider: 'github', url: 'https://github.com', account: 'lagune-dev', client_id: ids.a });
    expect(JSON.stringify(gh)).not.toContain('ghp_good_token_123');
    expect(calls.at(-1)?.headers.authorization).toBe('Bearer ghp_good_token_123');
    expect((await beta.call('GET', '/api/forge-connections')).body).toEqual([]);
    expect((await alpha.call('POST', '/api/forge-connections', { provider: 'gitea', token: 'tok_12345678' })).status).toBe(422);
    expect((await alpha.call('POST', '/api/forge-connections', { provider: 'gitlab', url: 'http://gitlab.agence.ci', token: 'glpat-12345678' })).status).toBe(422);
  });

  it('lists the repositories, only for the connection owner', async () => {
    const r = await alpha.call('GET', `/api/forge-connections/${gh.id}/repos?q=bout`);
    expect(r.status).toBe(200);
    expect(r.body.repos.map((x: any) => x.full_name)).toEqual(['lagune/boutique']);
    expect((await beta.call('GET', `/api/forge-connections/${gh.id}/repos`)).status).toBe(404);
  });

  it('prepares a repository: deploy key generated, checked host keys, read-only key added on the forge', async () => {
    expect((await beta.call('POST', `/api/forge-connections/${gh.id}/prepare`, { full_name: 'lagune/boutique', client_id: ids.b })).status).toBe(404);
    const r = await alpha.call('POST', `/api/forge-connections/${gh.id}/prepare`, { full_name: 'lagune/boutique', client_id: ids.a });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ git_repo: 'git@github.com:lagune/boutique.git', git_branch: 'main', forge_repo: 'lagune/boutique', private: true });
    const key = calls.find((c) => c.url.endsWith('/repos/lagune/boutique/keys'));
    expect(key?.body).toMatchObject({ read_only: true });
    expect(key?.body.key).toMatch(/^ssh-ed25519 /);
    const cred = (await alpha.call('GET', '/api/git-credentials')).body.find((c: any) => c.id === r.body.git_credential_id);
    expect(cred).toMatchObject({ kind: 'ssh_key', host: 'github.com', pinned: true, client_id: ids.a });

    const site = await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Boutique', runtime_pack: 'node', mode: 'git', git_repo: r.body.git_repo, git_branch: r.body.git_branch,
      git_credential_id: r.body.git_credential_id, forge_connection_id: gh.id, forge_repo: r.body.forge_repo });
    expect(site.status).toBe(200);
    expect(site.body.webhook_warning).toBeUndefined();
    const hook = calls.find((c) => c.url.endsWith('/repos/lagune/boutique/hooks'));
    const env = (await ctx.db.query(`SELECT slug, webhook_secret FROM environments WHERE id=$1`, [site.body.environment.id])).rows[0];
    expect(hook?.body).toMatchObject({ events: ['push'], config: { url: expect.stringMatching(new RegExp(`/hooks/git/${env.slug}$`)), content_type: 'json', secret: env.webhook_secret } });
  });

  it('a forge refusal on the webhook is reported, the site stays', async () => {
    const r = await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Docs', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/lagune/docs.git', forge_connection_id: gh.id, forge_repo: 'lagune/docs' });
    expect(r.status).toBe(200);
    expect(r.body.webhook_warning).toMatch(/introuvable|not found/i);
  });

  it('a client cannot use another client\'s or the team\'s connection', async () => {
    expect((await beta.call('POST', '/api/sites', { client_id: ids.b, name: 'Steal', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/lagune/docs.git', forge_connection_id: gh.id, forge_repo: 'lagune/docs' })).status).toBe(404);
    const team = (await admin.call('POST', '/api/forge-connections', { provider: 'gitlab', token: 'glpat-team-12345' })).body;
    expect(team).toMatchObject({ client_id: null, account: 'awa' });
    expect((await alpha.call('GET', `/api/forge-connections/${team.id}/repos`)).status).toBe(404);
    expect((await alpha.call('DELETE', `/api/forge-connections/${team.id}`)).status).toBe(404);
  });

  it('removing a connection keeps the sites (they deploy with their own key)', async () => {
    expect((await alpha.call('DELETE', `/api/forge-connections/${gh.id}`)).status).toBe(200);
    const env = (await ctx.db.query(`SELECT forge_connection_id, git_credential_id FROM environments WHERE forge_repo='lagune/boutique'`)).rows[0];
    expect(env.forge_connection_id).toBeNull();
    expect(env.git_credential_id).not.toBeNull();
  });
});
