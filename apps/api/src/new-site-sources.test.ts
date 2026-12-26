import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { parseRepoAddress, repoOnPublicForge, type ForgeFetch } from './lib/forges.js';

// New site in two questions: the repository is analysed before the site exists, and a migration imports an archive
// right after the first deploy.
describe('repository addresses', () => {
  it('reads https, ssh and scp-like clone addresses', () => {
    expect(parseRepoAddress('https://github.com/lagune/vitrine.git')).toEqual({ host: 'github.com', path: 'lagune/vitrine' });
    expect(parseRepoAddress('git@GitLab.com:groupe/sous/projet.git')).toEqual({ host: 'gitlab.com', path: 'groupe/sous/projet' });
    expect(parseRepoAddress('ssh://git@codeberg.org/awa/blog.git')).toEqual({ host: 'codeberg.org', path: 'awa/blog' });
    for (const bad of ['http://github.com/a/b', 'https://github.com/a', 'https://u:p@github.com/a/b', 'https://github.com/a/../b', 'nope']) expect(parseRepoAddress(bad), bad).toBeNull();
    expect(repoOnPublicForge('https://github.com/lagune/vitrine')?.access).toEqual({ provider: 'github', url: 'https://github.com', token: '' });
    expect(repoOnPublicForge('https://git.agence.ci/lagune/vitrine')).toBeNull();
  });
});

const b64 = (s: string) => Buffer.from(s).toString('base64');
const calls: { url: string; headers: Record<string, string> }[] = [];
const fakeForge: ForgeFetch = async (url, init) => {
  calls.push({ url, headers: init.headers });
  const res = (status: number, data: unknown) => ({ ok: status < 300, status, json: async () => data });
  // Public GitHub repository, read without a token.
  if (url === 'https://api.github.com/repos/lagune/vitrine/git/trees/main?recursive=1') return res(200, { tree: [
    { path: 'package.json', type: 'blob' }, { path: 'src', type: 'tree' }, { path: 'src/index.js', type: 'blob' }, { path: 'navirack-software.yaml', type: 'blob' }, { path: '.env.example', type: 'blob' },
  ] });
  if (url === 'https://api.github.com/repos/lagune/vitrine/contents/package.json?ref=main') return res(200, { encoding: 'base64', size: 80, content: b64(JSON.stringify({ name: 'vitrine', dependencies: { express: '^5', pg: '^8' }, scripts: { start: 'node src/index.js' } })) });
  if (url === 'https://api.github.com/repos/lagune/vitrine/contents/navirack-software.yaml?ref=main') return res(200, { encoding: 'base64', size: 60, content: b64('requires:\n  software:\n    node: ">=1.0.0"\n  disk: 1G\n') });
  if (url === 'https://api.github.com/repos/lagune/vitrine/contents/.env.example?ref=main') return res(200, { encoding: 'base64', size: 30, content: b64('APP_SECRET=\nSTRIPE_KEY=\n') });
  if (url.startsWith('https://api.github.com/repos/lagune/absent/')) return res(404, {});
  // Private GitLab project, through a connection (token in private-token).
  if (url === 'https://gitlab.com/api/v4/user') return res(200, { username: 'awa' });
  if (url.startsWith('https://gitlab.com/api/v4/projects/lagune%2Fapi/repository/tree?ref=main&recursive=true&per_page=100&page=1')) {
    if (init.headers['private-token'] !== 'glpat-good-token') return res(401, {});
    return res(200, [{ path: 'Dockerfile', type: 'blob' }, { path: 'app', type: 'tree' }]);
  }
  if (url === 'https://gitlab.com/api/v4/projects/lagune%2Fapi/repository/files/Dockerfile?ref=main') return res(200, { encoding: 'base64', size: 40, content: b64('FROM python:3.13-slim\nEXPOSE 8000\n') });
  return res(404, {});
};

let app: any, ctx: any, clientId = 0;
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
const admin = actor(), owner = actor();

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, forgeFetch: fakeForge }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plans = (await admin.call('GET', '/api/plans')).body;
  const plan = plans.find((p: any) => p.features?.git !== false) ?? plans.at(-1);
  const c = await admin.call('POST', '/api/clients', { name: 'Lagune', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@lagune.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@lagune.ci', c.body.initialPassword);
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

describe('repository analysis', () => {
  it('reads a public GitHub repository without a token and proposes the stack, variables and database', async () => {
    const r = await owner.call('POST', '/api/repo-analysis', { git_repo: 'https://github.com/lagune/vitrine.git', git_branch: 'main' });
    expect(r.status).toBe(200);
    expect(r.body.source).toMatchObject({ provider: 'github', repository: 'lagune/vitrine', branch: 'main' });
    expect(r.body.analysis).toMatchObject({ kind: 'pack', pack: 'node' });
    expect(r.body.analysis.databases).toContain('postgresql');
    expect(r.body.analysis.env.map((v: any) => v.name)).toEqual(expect.arrayContaining(['APP_SECRET', 'STRIPE_KEY']));
    // The contract in navirack-software.yaml is checked against what the server offers.
    expect(r.body.checks.map((c: any) => c.subject)).toEqual(expect.arrayContaining(['node', 'disk']));
    const gh = calls.filter((c) => c.url.startsWith('https://api.github.com/'));
    expect(gh.length).toBeGreaterThan(0);
    expect(gh.every((c) => !c.headers.authorization)).toBe(true);
  });

  it('refuses unknown hosts without a connection, bad branches, and reports unreadable repositories', async () => {
    expect((await owner.call('POST', '/api/repo-analysis', { git_repo: 'https://git.agence.ci/lagune/vitrine.git' })).status).toBe(422);
    expect((await owner.call('POST', '/api/repo-analysis', { git_repo: 'https://github.com/lagune/vitrine.git', git_branch: '../main' })).status).toBe(422);
    expect((await owner.call('POST', '/api/repo-analysis', { git_repo: 'https://github.com/lagune/vitrine.git', git_branch: '--upload-pack=x' })).status).toBe(422);
    const absent = await owner.call('POST', '/api/repo-analysis', { git_repo: 'https://github.com/lagune/absent' });
    expect(absent.status).toBe(422);
    expect(absent.body.error).toContain('Dépôt illisible');
  });

  it('reads a private repository through the owner\'s forge connection, never another customer\'s', async () => {
    const conn = await owner.call('POST', '/api/forge-connections', { provider: 'gitlab', token: 'glpat-good-token' });
    expect(conn.status).toBe(200);
    const r = await owner.call('POST', '/api/repo-analysis', { forge_connection_id: conn.body.id, forge_repo: 'lagune/api', git_branch: 'main' });
    expect(r.status).toBe(200);
    expect(r.body.analysis).toMatchObject({ kind: 'dockerfile', dockerfile_path: 'Dockerfile', port: 8000 });
    expect(r.body.checks).toBeNull();
    const other = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: (await admin.call('GET', '/api/plans')).body.at(-1).id, owner: { name: 'Kofi', email: 'kofi@autre.ci' } });
    const kofi = actor();
    await kofi.login('kofi@autre.ci', other.body.initialPassword);
    expect((await kofi.call('POST', '/api/repo-analysis', { forge_connection_id: conn.body.id, forge_repo: 'lagune/api' })).status).toBe(404);
  });
});

describe('migration at creation', () => {
  it('imports the archive right after the first deploy', async () => {
    const r = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Ancien site', runtime_pack: 'php', mode: 'files', import_source: 'https://sauvegardes.example.com/backup-awa.tar.gz?sig=secret' });
    expect(r.status).toBe(200);
    expect(r.body.import).toMatchObject({ status: 'queued', source: 'https://sauvegardes.example.com/backup-awa.tar.gz?…' });
    const ops = (await ctx.db.query(`SELECT kind, payload FROM operations WHERE environment_id=$1 ORDER BY id`, [r.body.environment.id])).rows;
    expect(ops.map((o: any) => o.kind)).toEqual(['deploy', 'import']);
    // The link (a credential when presigned) is stored encrypted only.
    expect(JSON.stringify(ops)).not.toContain('sig=secret');
  });

  it('refuses a migration into a site that cannot take it, or from a private address', async () => {
    const base = { client_id: clientId, mode: 'files', import_source: 'https://sauvegardes.example.com/site.zip' };
    expect((await owner.call('POST', '/api/sites', { ...base, name: 'Node migre', runtime_pack: 'node' })).status).toBe(422);
    expect((await owner.call('POST', '/api/sites', { ...base, name: 'Exe migre', runtime_pack: 'php', import_source: 'https://sauvegardes.example.com/site.exe' })).status).toBe(422);
    expect((await owner.call('POST', '/api/sites', { ...base, name: 'Local migre', runtime_pack: 'static', import_source: 'https://127.0.0.1/site.zip' })).status).toBe(422);
    expect((await owner.call('POST', '/api/sites', { ...base, name: 'Creds migre', runtime_pack: 'static', import_source: 'https://u:p@sauvegardes.example.com/site.zip' })).status).toBe(422);
    // Nothing was created by the refused requests.
    const names = (await owner.call('GET', '/api/sites')).body.map((s: any) => s.name);
    expect(names).not.toContain('Node migre');
    expect(names).not.toContain('Local migre');
  });
});
