import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workOnce } from './services/operations.js';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { checkHostKeys, displayAddress, parseGitAddress, withToken } from './lib/git-source.js';
import { decryptSecret } from './lib/core.js';

// Private Git repositories (schema 46): deploy keys over SSH, tokens over HTTPS, owned by a client or the team.
describe('git addresses', () => {
  it('reads HTTPS and SSH addresses, refuses anything that could reach a command line', () => {
    expect(parseGitAddress('https://github.com/agence/boutique.git')).toEqual({ protocol: 'https', host: 'github.com', port: 443, path: 'agence/boutique.git' });
    expect(parseGitAddress('git@gitlab.com:agence/sous-groupe/boutique.git')).toEqual({ protocol: 'ssh', host: 'gitlab.com', port: 22, path: 'agence/sous-groupe/boutique.git' });
    expect(parseGitAddress('https://dev.azure.com/agence/Mon%20projet/_git/site')?.path).toBe('agence/Mon%20projet/_git/site');
    expect(parseGitAddress('https://github.com/a/b%2e%2e/c')).toBeNull();
    expect(parseGitAddress('ssh://git@git.agence.ci:2222/boutique.git')).toEqual({ protocol: 'ssh', host: 'git.agence.ci', port: 2222, path: 'boutique.git' });
    for (const bad of ['--upload-pack=touch /tmp/x', 'file:///etc/passwd', 'http://github.com/a/b', 'git@github.com:../../etc', 'https://github.com/a/b?x=1', 'ext::sh -c id', 'git@localhost:a/b', 'https://github.com/a b']) {
      expect(parseGitAddress(bad), bad).toBeNull();
    }
  });
  it('puts a token in an HTTPS address for one fetch, with the user name each forge expects', () => {
    expect(withToken('https://github.com/a/b.git', 'ghp_secret123')).toBe('https://x-access-token:ghp_secret123@github.com/a/b.git');
    expect(withToken('https://gitlab.com/a/b.git', 'glpat-x')).toBe('https://oauth2:glpat-x@gitlab.com/a/b.git');
    expect(withToken('https://bitbucket.org/a/b.git', 'tok/en')).toBe('https://x-token-auth:tok%2Fen@bitbucket.org/a/b.git');
    expect(withToken('https://git.agence.ci/a/b.git', 'abc', 'deploy')).toBe('https://deploy:abc@git.agence.ci/a/b.git');
    expect(() => withToken('git@github.com:a/b.git', 'x')).toThrow();
    expect(displayAddress('https://x-access-token:ghp_secret123@github.com/a/b.git')).toBe('https://github.com/a/b.git');
  });
  it('checks the host keys of the big forges against their published fingerprints', () => {
    // Bitbucket's published ed25519 key (https://bitbucket.org/site/ssh).
    const bitbucket = 'bitbucket.org ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO';
    expect(checkHostKeys('bitbucket.org', 22, ['# comment', bitbucket])).toMatchObject({ pinned: true, knownHosts: bitbucket });
    const forged = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO';
    expect(() => checkHostKeys('github.com', 22, [forged])).toThrow(/ne correspond pas/);
    // Other hosts: trusted on first use, keys kept with their port label.
    const own = checkHostKeys('git.agence.ci', 2222, ['[git.agence.ci]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO', 'evil.example ssh-ed25519 AAAA']);
    expect(own).toMatchObject({ pinned: false, fingerprints: ['SHA256:ybgmFkzwOSotHTHLJgHO0QN8L0xErw6vd0VhFA9m3SM'] });
    expect(own.knownHosts).not.toContain('evil');
    expect(() => checkHostKeys('git.agence.ci', 22, ['garbage'])).toThrow();
  });
});

let app: any, ctx: any, orch: FakeOrchestrator, agent: FakeAgent;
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
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  orch = new FakeOrchestrator(); agent = new FakeAgent();
  agent.gitKeys['bitbucket.org'] = ['bitbucket.org ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO'];
  agent.gitKeys['github.com'] = ['github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIazEu89wgQZ4bqs3d63QSMzYVa0MuJ2e2gKTKqu+UUO']; // not GitHub's key
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  for (const [who, name, email, key] of [[alpha, 'Alpha', 'a@alpha.test', 'a'], [beta, 'Beta', 'b@beta.test', 'b']] as const) {
    const c = await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } });
    await who.login(email, c.body.initialPassword);
    (ids as any)[key] = c.body.client.id;
  }
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('git accesses', () => {
  let deployKey: any, token: any;

  it('a deploy key is generated here, with the host keys read once and checked', async () => {
    const r = await alpha.call('POST', '/api/git-credentials', { name: 'Boutique', kind: 'ssh_key', repo: 'git@bitbucket.org:alpha/boutique.git' });
    expect(r.status).toBe(200);
    deployKey = r.body;
    expect(deployKey).toMatchObject({ kind: 'ssh_key', host: 'bitbucket.org', port: 22, pinned: true, client_id: ids.a });
    expect(deployKey.public_key).toMatch(/^ssh-ed25519 /);
    expect(JSON.stringify(deployKey)).not.toMatch(/PRIVATE|secret_enc|known_hosts/);
    // A host showing another key than the one it publishes is refused.
    const mitm = await alpha.call('POST', '/api/git-credentials', { name: 'X', kind: 'ssh_key', repo: 'git@github.com:alpha/x.git' });
    expect(mitm.status).toBe(422);
    expect(mitm.body.error).toMatch(/ne correspond pas/);
  });

  it('a token is stored encrypted and never shown again', async () => {
    const r = await alpha.call('POST', '/api/git-credentials', { name: 'GitHub', kind: 'https_token', repo: 'https://github.com/alpha/api.git', token: 'ghp_abcdefghijkl' });
    expect(r.status).toBe(200);
    token = r.body;
    expect(JSON.stringify(token)).not.toContain('ghp_');
    const row = (await ctx.db.query(`SELECT secret_enc FROM git_credentials WHERE id=$1`, [token.id])).rows[0];
    expect(row.secret_enc).not.toContain('ghp_');
    expect(decryptSecret(ctx.cfg.appKey, row.secret_enc)).toBe('ghp_abcdefghijkl');
    expect((await alpha.call('POST', '/api/git-credentials', { name: 'T', kind: 'https_token', repo: 'git@github.com:a/b.git', token: 'abcdefgh' })).status).toBe(422);
    expect((await alpha.call('POST', '/api/git-credentials', { name: 'T', kind: 'ssh_key', repo: 'https://github.com/a/b.git' })).status).toBe(422);
  });

  it('each client sees and uses only their own accesses', async () => {
    expect((await alpha.call('GET', '/api/git-credentials')).body.map((c: any) => c.name).sort()).toEqual(['Boutique', 'GitHub']);
    expect((await beta.call('GET', '/api/git-credentials')).body).toEqual([]);
    expect((await beta.call('GET', `/api/git-credentials?client_id=${ids.a}`)).status).toBe(404);
    const stolen = await beta.call('POST', '/api/sites', { client_id: ids.b, name: 'Vol', runtime_pack: 'php', mode: 'git', git_repo: 'git@bitbucket.org:alpha/boutique.git', git_credential_id: deployKey.id });
    expect(stolen.status).toBe(404);
    expect((await beta.call('DELETE', `/api/git-credentials/${deployKey.id}`)).status).toBe(404);
  });

  it('a site deploys a private repository with its deploy key or its token', async () => {
    const s = await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Boutique', runtime_pack: 'php', mode: 'git', git_repo: 'git@bitbucket.org:alpha/boutique.git', git_credential_id: deployKey.id });
    expect(s.status).toBe(200);
    expect(s.body.environment.git_credential_id).toBe(deployKey.id);
    await drain();
    const spec = [...orch.deployments.values()].map((d) => d.spec).find((x) => x?.git?.repo === 'git@bitbucket.org:alpha/boutique.git');
    expect(spec?.git).toMatchObject({ ref: 'main', knownHosts: expect.stringContaining('bitbucket.org ssh-ed25519') });
    expect(spec?.git?.sshKey).toMatch(/BEGIN OPENSSH PRIVATE KEY/);
    // The secret never reaches the deployment log or the API.
    const env = (await alpha.call('GET', `/api/environments/${s.body.environment.id}`)).body;
    expect(JSON.stringify(env)).not.toMatch(/PRIVATE KEY/);

    const api = await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Api', runtime_pack: 'php', mode: 'git', git_repo: 'https://github.com/alpha/api.git', git_credential_id: token.id });
    expect(api.status).toBe(200);
    await drain();
    const tokenSpec = [...orch.deployments.values()].map((d) => d.spec).find((x) => x?.git?.repo.includes('github.com/alpha/api'));
    expect(tokenSpec?.git?.repo).toBe('https://x-access-token:ghp_abcdefghijkl@github.com/alpha/api.git');
    const logs = (await ctx.db.query(`SELECT string_agg(line, ' ') AS m FROM deployment_logs`)).rows[0]?.m ?? '';
    expect(logs).not.toContain('ghp_');
  });

  it('an access must fit the repository: same host, SSH for a key, HTTPS for a token', async () => {
    const env = (await ctx.db.query(`SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.name='Boutique'`)).rows[0];
    expect((await alpha.call('PATCH', `/api/environments/${env.id}`, { git_repo: 'git@gitlab.com:alpha/boutique.git' })).status).toBe(422);
    expect((await alpha.call('PATCH', `/api/environments/${env.id}`, { git_credential_id: token.id })).status).toBe(422);
    expect((await alpha.call('PATCH', `/api/environments/${env.id}`, { git_repo: 'https://gitlab.com/alpha/boutique.git', git_credential_id: null })).status).toBe(200);
  });

  it('an access in use cannot be removed; team accesses are for staff only', async () => {
    expect((await alpha.call('DELETE', `/api/git-credentials/${token.id}`)).status).toBe(409);
    expect((await alpha.call('DELETE', `/api/git-credentials/${deployKey.id}`)).status).toBe(200);
    const team = await admin.call('POST', '/api/git-credentials', { name: 'Équipe', kind: 'https_token', client_id: null, repo: 'https://github.com/navirack/x.git', token: 'ghp_teamtoken01' });
    expect(team.body.client_id).toBeNull();
    expect((await alpha.call('GET', '/api/git-credentials')).body.map((c: any) => c.name)).not.toContain('Équipe');
    expect((await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Team', runtime_pack: 'php', mode: 'git', git_repo: 'https://github.com/navirack/x.git', git_credential_id: team.body.id })).status).toBe(404);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'git_credential.%'`)).rows[0].n).toBeGreaterThanOrEqual(4);
  });
});
