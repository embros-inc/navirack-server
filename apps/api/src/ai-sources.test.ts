import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import type { ForgeFetch } from './lib/forges.js';

// AI plans from every source of 2.0: private Git (access of the customer), forge repository, ready-made image (private
// registry), Dockerfile written by the agent. The agent only ever handles ids: accesses are created in the panel.
const records: Record<string, string[]> = { 'shop.alpha.test': ['203.0.113.10'], 'img.alpha.test': ['203.0.113.10'], 'inline.alpha.test': ['203.0.113.10'], 'forge.alpha.test': ['203.0.113.10'], 'board.alpha.test': ['203.0.113.10'], 'blog.alpha.test': ['203.0.113.10'] };
const resolver = {
  resolve4: async (h: string) => { if (!records[h]) throw new Error('ENODATA'); return records[h]; },
  resolveCname: async () => { throw new Error('ENODATA'); },
};
const forgeCalls: { method: string; url: string }[] = [];
const fakeForge: ForgeFetch = async (url, init) => {
  forgeCalls.push({ method: init.method, url });
  const res = (status: number, data: unknown) => ({ ok: status < 300, status, json: async () => data });
  if (url === 'https://api.github.com/user') return res(200, { login: 'alpha-dev' });
  if (url.startsWith('https://api.github.com/user/repos')) return res(200, [
    { full_name: 'alpha/boutique', private: true, default_branch: 'main', ssh_url: 'git@github.com:alpha/boutique.git', clone_url: 'https://github.com/alpha/boutique.git' },
  ]);
  if (url === 'https://api.github.com/repos/alpha/boutique/keys' && init.method === 'POST') return res(201, { id: 1 });
  if (url === 'https://api.github.com/repos/alpha/boutique/hooks' && init.method === 'POST') return res(201, { id: 2 });
  return res(404, {});
};

let app: any, ctx: any;
let alphaId = 0, betaId = 0, token = '', betaToken = '';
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
const bearer = async (tok: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${tok}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const tool = async (tok: string, name: string, args: Record<string, unknown>) => {
  const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers: { authorization: `Bearer ${tok}` } });
  return JSON.parse(r.body).result as { content: { text: string }[]; isError: boolean };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
const node = { files: ['package.json', 'package-lock.json', 'server.js'], contents: { 'package.json': JSON.stringify({ name: 'shop', engines: { node: '22.x' }, scripts: { start: 'node server.js' } }) } };
const ids = { git: 0, registry: 0, forge: 0, betaGit: 0 };

beforeAll(async () => {
  process.env.DNS_TARGET = '203.0.113.10';
  const agent = new FakeAgent();
  agent.gitKeys['github.com'] = ['github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'];
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0, resolver, forgeFetch: fakeForge,
    httpChecker: async (domain: string) => ({ domain, ok: true, status: 200, h2: true, h3_advertised: false, redirects_to_https: true, cert: null, hsts: true, noindex: false }) }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Pro');
  await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), disabled_features: plan.disabled_features.filter((f: string) => f !== 'ai_agents' && f !== 'services') });
  const perms = ['view', 'logs', 'control', 'deploy', 'settings'];
  for (const [who, name, email] of [[alpha, 'Alpha', 'a@alpha.test'], [beta, 'Beta', 'b@beta.test']] as const) {
    const c = await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } });
    await who.login(email, c.body.initialPassword);
    if (name === 'Alpha') alphaId = c.body.client.id; else betaId = c.body.client.id;
    const s = await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'First', runtime_pack: 'php', mode: 'files' });
    const created = await who.call('POST', '/api/me/ai-access', { name: 'Claude', max_level: 2, permissions: perms, site_ids: [s.body.site.id], daily_budget: 200 });
    await ctx.db.query(`UPDATE api_tokens SET site_ids='{}' WHERE id=$1`, [created.body.id]);
    if (name === 'Alpha') token = created.body.token; else betaToken = created.body.token;
  }
  ids.git = (await alpha.call('POST', '/api/git-credentials', { name: 'Shop', kind: 'https_token', repo: 'https://github.com/alpha/shop.git', token: 'ghp_abcdefghijkl' })).body.id;
  ids.registry = (await alpha.call('POST', '/api/registry-credentials', { name: 'GHCR', host: 'https://ghcr.io', username: 'alpha-bot', password: 'ghp_registry_secret_123' })).body.id;
  ids.forge = (await alpha.call('POST', '/api/forge-connections', { provider: 'github', token: 'ghp_good_token_123' })).body.id;
  ids.betaGit = (await beta.call('POST', '/api/git-credentials', { name: 'Beta', kind: 'https_token', repo: 'https://github.com/beta/x.git', token: 'ghp_betabetabeta' })).body.id;
  await drain();
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); delete process.env.DNS_TARGET; });

describe('AI plans from every source', () => {
  it('lists the accesses of the customer by id, with no secret', async () => {
    const r = await bearer(token, 'GET', '/api/ai/sources');
    expect(r.status).toBe(200);
    expect(r.body.git_credentials).toEqual([expect.objectContaining({ id: ids.git, kind: 'https_token', host: 'github.com' })]);
    expect(r.body.registry_credentials.map((x: any) => x.id)).toEqual([ids.registry]);
    expect(r.body.forge_connections).toEqual([expect.objectContaining({ id: ids.forge, provider: 'github', account: 'alpha-dev' })]);
    expect(JSON.stringify(r.body)).not.toMatch(/ghp_/);
    const other = await bearer(betaToken, 'GET', '/api/ai/sources');
    expect(other.body.git_credentials.map((x: any) => x.id)).toEqual([ids.betaGit]);
    expect(other.body.forge_connections).toEqual([]);
    const viaTool = await tool(token, 'list_sources', {});
    expect(viaTool.isError).toBe(false);
    expect(viaTool.content[0].text).toContain('alpha-dev');
  });

  it('plans and applies a private repository with the Git access of the customer', async () => {
    const r = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/alpha/shop.git', git_credential_id: ids.git, new_site: { name: 'Shop', domain: 'shop.alpha.test' } });
    expect(r.status).toBe(200);
    expect(r.body.applicable).toBe(true);
    expect(r.body.plan.source).toMatchObject({ kind: 'git', git_repo: 'https://github.com/alpha/shop.git', git_branch: 'main', git_credential_id: ids.git });
    const done = await bearer(token, 'POST', `/api/ai/plans/${r.body.plan_id}/apply`, { fingerprint: r.body.fingerprint });
    expect(done.status).toBe(200);
    const env = (await ctx.db.query(`SELECT git_repo, git_credential_id FROM environments WHERE id=$1`, [done.body.environment_id])).rows[0];
    expect(env).toEqual({ git_repo: 'https://github.com/alpha/shop.git', git_credential_id: ids.git });
  });

  it('refuses another customer\'s access, and an SSH address without one', async () => {
    const stolen = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/beta/x.git', git_credential_id: ids.betaGit, new_site: { name: 'Stolen', domain: 'shop.alpha.test' } });
    expect(stolen.status).toBe(404);
    const ssh = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'git@github.com:alpha/other.git', new_site: { name: 'Other', domain: 'img.alpha.test' } });
    expect(ssh.body.applicable).toBe(false);
    expect(ssh.body.plan.blockers.join(' ')).toMatch(/SSH address needs a Git access|adresse SSH demande un accès Git/);
    const two = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/alpha/shop.git', image: 'nginx:1.27', new_site: { name: 'Two', domain: 'img.alpha.test' } });
    expect(two.status).toBe(422);
    expect(JSON.stringify(two.body)).toMatch(/one source|une seule source/);
  });

  it('runs a ready-made image from a private registry, then redeploys a new tag', async () => {
    const noPort = await bearer(token, 'POST', '/api/ai/plans', { image: 'ghcr.io/alpha/app:1.0', new_site: { name: 'Img', domain: 'img.alpha.test' } });
    expect(noPort.body.plan.blockers.join(' ')).toMatch(/port the image listens on|port sur lequel l'image écoute/);
    const r = await tool(token, 'plan_deployment', { image: 'ghcr.io/alpha/app:1.0', registry_credential_id: ids.registry, new_site: { name: 'Img', domain: 'img.alpha.test' }, overrides: { app_port: 8080 } });
    expect(r.isError).toBe(false);
    const planned = JSON.parse(r.content[0].text.match(/\{[\s\S]*\}/)![0]);
    expect(planned.plan.build).toMatchObject({ mode: 'image', port: 8080 });
    const done = await bearer(token, 'POST', `/api/ai/plans/${planned.plan_id}/apply`, { fingerprint: planned.fingerprint });
    expect(done.status).toBe(200);
    const env = (await ctx.db.query(`SELECT e.id, s.mode, e.build_mode, e.source_image, e.registry_credential_id, e.app_port FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [done.body.environment_id])).rows[0];
    expect(env).toMatchObject({ mode: 'files', build_mode: 'image', source_image: 'ghcr.io/alpha/app:1.0', registry_credential_id: ids.registry, app_port: 8080 });
    await drain();

    const again = await bearer(token, 'POST', '/api/ai/plans', { image: 'ghcr.io/alpha/app:1.1', environment_id: env.id, overrides: { app_port: 8080 } });
    expect(again.body.applicable).toBe(true);
    expect(again.body.plan.source.registry_credential_id).toBe(ids.registry);
    const redeployed = await bearer(token, 'POST', `/api/ai/plans/${again.body.plan_id}/apply`, { fingerprint: again.body.fingerprint });
    expect(redeployed.status).toBe(200);
    expect((await ctx.db.query(`SELECT source_image FROM environments WHERE id=$1`, [env.id])).rows[0].source_image).toBe('ghcr.io/alpha/app:1.1');
    // A Git plan cannot turn this environment into something else.
    const other = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/alpha/shop.git', environment_id: env.id });
    expect(other.body.plan.blockers.join(' ')).toMatch(/built another way|construit autrement/);
  });

  it('builds a Dockerfile written by the agent, port taken from EXPOSE', async () => {
    const dockerfile = 'FROM nginx:1.27-alpine\nCOPY <<EOF /usr/share/nginx/html/index.html\nHello\nEOF\nEXPOSE 80\n';
    const r = await bearer(token, 'POST', '/api/ai/plans', { inline_dockerfile: dockerfile, new_site: { name: 'Inline', domain: 'inline.alpha.test' } });
    expect(r.body.applicable).toBe(true);
    expect(r.body.plan.build).toMatchObject({ mode: 'inline', pack: 'static', port: 80 });
    expect(r.body.plan.steps.join(' ')).toMatch(/Dockerfile (given|fourni) \(6 (lines|lignes)\)/);
    const done = await bearer(token, 'POST', `/api/ai/plans/${r.body.plan_id}/apply`, { fingerprint: r.body.fingerprint });
    expect(done.status).toBe(200);
    const env = (await ctx.db.query(`SELECT build_mode, inline_dockerfile, git_repo FROM environments WHERE id=$1`, [done.body.environment_id])).rows[0];
    expect(env).toEqual({ build_mode: 'inline', inline_dockerfile: dockerfile, git_repo: null });
  });

  it('deploys a repository of a connected forge: deploy key and webhook added only at apply', async () => {
    const repos = await tool(token, 'list_forge_repos', { connection_id: ids.forge, q: 'boutique' });
    expect(repos.content[0].text).toContain('alpha/boutique');
    forgeCalls.length = 0;
    const r = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, forge: { connection_id: ids.forge, repo: 'alpha/boutique' }, new_site: { name: 'Boutique', domain: 'forge.alpha.test' } });
    expect(r.body.applicable).toBe(true);
    expect(r.body.plan.source).toMatchObject({ kind: 'forge', git_branch: 'main', forge: { connection_id: ids.forge, repo: 'alpha/boutique', provider: 'github' } });
    expect(forgeCalls.filter((c) => c.method === 'POST')).toEqual([]);
    const done = await bearer(token, 'POST', `/api/ai/plans/${r.body.plan_id}/apply`, { fingerprint: r.body.fingerprint });
    expect(done.status).toBe(200);
    expect(forgeCalls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual(['https://api.github.com/repos/alpha/boutique/keys', 'https://api.github.com/repos/alpha/boutique/hooks']);
    const env = (await ctx.db.query(`SELECT git_repo, git_credential_id, forge_repo FROM environments WHERE id=$1`, [done.body.environment_id])).rows[0];
    expect(env).toMatchObject({ git_repo: 'git@github.com:alpha/boutique.git', forge_repo: 'alpha/boutique' });
    expect(env.git_credential_id).toBeGreaterThan(0);
    // Another customer cannot plan with this connection.
    const stolen = await bearer(betaToken, 'POST', '/api/ai/plans', { manifest: node, forge: { connection_id: ids.forge, repo: 'alpha/boutique' }, new_site: { name: 'Steal', domain: 'forge.alpha.test' } });
    expect(stolen.status).toBe(404);
  });

  it('runs a compose file of images as a service of the customer, its state readable without secrets', async () => {
    const compose = [
      'services:',
      '  app:',
      '    image: ghcr.io/alpha/board:2.1',
      '    ports: ["3000:3000"]',
      '    environment:',
      '      DATABASE_URL: postgres://board:${SERVICE_PASSWORD_DB}@db:5432/board',
      '    depends_on: [db]',
      '  db:',
      '    image: postgres:17',
      '    environment:',
      '      POSTGRES_PASSWORD: ${SERVICE_PASSWORD_DB}',
    ].join('\n');
    const r = await bearer(token, 'POST', '/api/ai/plans', { compose, new_site: { name: 'Board', domain: 'board.alpha.test' } });
    expect(r.status).toBe(200);
    expect(r.body.plan.blockers).toEqual([]);
    expect(r.body.plan.build).toMatchObject({ mode: 'compose', port: 3000 });
    expect(r.body.plan.databases).toEqual([]);
    const done = await bearer(token, 'POST', `/api/ai/plans/${r.body.plan_id}/apply`, { fingerprint: r.body.fingerprint });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ url: 'https://board.alpha.test' });
    const row = (await ctx.db.query(`SELECT client_id, source, domain, scope FROM service_instances WHERE id=$1`, [done.body.service_id])).rows[0];
    expect(row).toEqual({ client_id: alphaId, source: 'compose', domain: 'board.alpha.test', scope: 'client' });
    const st = await tool(token, 'service_status', { service_id: done.body.service_id });
    expect(st.isError).toBe(false);
    expect(st.content[0].text).toContain('ghcr.io/alpha/board:2.1');
    expect(st.content[0].text).not.toMatch(/variables|POSTGRES_PASSWORD/);
    // Only services made by the caller's own plans; the services route itself stays out of reach.
    expect((await bearer(betaToken, 'GET', `/api/ai/services/${done.body.service_id}`)).status).toBe(404);
    expect((await bearer(token, 'GET', `/api/services/${done.body.service_id}`)).status).toBe(403);
  });

  it('refuses a compose file that builds from source, or one aimed at an existing environment', async () => {
    const r = await bearer(token, 'POST', '/api/ai/plans', { compose: 'services:\n  web:\n    build: .\n    ports: ["80:80"]\n', new_site: { name: 'Built', domain: 'board.alpha.test' } });
    expect(r.body.applicable).toBe(false);
    expect(r.body.plan.blockers.join(' ')).toMatch(/Dockerfile/);
    const envId = (await ctx.db.query(`SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1 ORDER BY e.id LIMIT 1`, [alphaId])).rows[0].id;
    const e = await bearer(token, 'POST', '/api/ai/plans', { compose: 'services:\n  web:\n    image: nginx:1.27\n    ports: ["80:80"]\n', environment_id: envId });
    expect(e.body.plan.blockers.join(' ')).toMatch(/new_site|nouveau site/);
  });

  it('imports a ZIP of a PHP site after the first deploy; other technologies are told to use Git', async () => {
    // service_status read container output just before: production changes now need an approval (contamination).
    const tainted = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/alpha/shop.git', git_credential_id: ids.git, new_site: { name: 'Taint', domain: 'blog.alpha.test' } });
    expect((await bearer(token, 'POST', `/api/ai/plans/${tainted.body.plan_id}/apply`, { fingerprint: tainted.body.fingerprint })).body.details).toMatchObject({ reason: 'tainted' });
    await ctx.db.query(`UPDATE api_tokens SET tainted_until=NULL`);
    const wp = { files: ['index.php', 'wp-config-sample.php', 'wp-includes/version.php'] };
    const r = await bearer(token, 'POST', '/api/ai/plans', { manifest: wp, archive_url: 'https://files.alpha.test/blog.zip?sig=abc', new_site: { name: 'Blog', domain: 'blog.alpha.test' } });
    expect(r.status).toBe(200);
    expect(r.body.plan.blockers).toEqual([]);
    expect(r.body.plan.build.pack).toBe('php');
    expect(r.body.plan.steps.join(' ')).not.toContain('sig=abc');
    const done = await bearer(token, 'POST', `/api/ai/plans/${r.body.plan_id}/apply`, { fingerprint: r.body.fingerprint });
    expect(done.status).toBe(200);
    const imp = (await ctx.db.query(`SELECT source, status FROM site_imports WHERE environment_id=$1`, [done.body.environment_id])).rows;
    expect(imp).toEqual([{ source: 'https://files.alpha.test/blog.zip?…', status: 'queued' }]);
    const nodeZip = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, archive_url: 'https://files.alpha.test/api.zip', new_site: { name: 'Api', domain: 'img.alpha.test' } });
    expect(nodeZip.body.plan.blockers.join(' ')).toMatch(/Git/);
    expect((await bearer(token, 'POST', '/api/ai/plans', { manifest: wp, archive_url: 'https://files.alpha.test/blog.exe', new_site: { name: 'Exe', domain: 'img.alpha.test' } })).status).toBe(422);
  });
});
