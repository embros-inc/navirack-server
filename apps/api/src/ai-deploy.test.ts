import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { analyzeProject, dockerfilePort, envNames } from './lib/project-analysis.js';
import { diagnoseLines } from './routes/ai-deploy.js';
import { staticLevel } from './lib/ai-policy.js';

const records: Record<string, { a?: string[] }> = {
  'app.kone.ci': { a: ['203.0.113.10'] },
  'shop.kone.ci': { a: ['203.0.113.10'] },
  'elsewhere.kone.ci': { a: ['198.51.100.7'] },
};
const resolver = {
  resolve4: async (h: string) => { if (!records[h]?.a) throw new Error('ENODATA'); return records[h].a!; },
  resolveCname: async () => { throw new Error('ENODATA'); },
};
const checker = async (domain: string) => ({ domain, ok: true, status: 200, h2: true, h3_advertised: false, redirects_to_https: true, cert: null, hsts: true, noindex: false });

let app: any, ctx: any, orch: FakeOrchestrator;
let clientId = 0, siteId = 0, envId = 0, token = '', narrowToken = '';
function session() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = session(), owner = session();
const bearer = async (tok: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${tok}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const tool = async (tok: string, name: string, args: Record<string, unknown>) => {
  const r = await app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers: { authorization: `Bearer ${tok}` } });
  return JSON.parse(r.body).result as { content: { text: string }[]; isError: boolean };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };

const node = {
  files: ['package.json', 'package-lock.json', 'server.js', '.env.example', '.env'],
  contents: {
    'package.json': JSON.stringify({ name: 'api', engines: { node: '22.x' }, scripts: { start: 'node server.js' }, dependencies: { express: '^5', pg: '^8' } }),
    '.env.example': 'DATABASE_URL=\nSESSION_SECRET=\nSTRIPE_KEY=\nPORT=3000\nAPP_NAME=Demo\n',
    '.env': 'SHOULD_NEVER_BE_READ=1',
  },
};
const docker = {
  files: ['Dockerfile', 'compose.yaml', 'go.mod', 'main.go'],
  contents: { Dockerfile: 'FROM golang:1.24 AS build\nEXPOSE 9999\nFROM gcr.io/distroless/base\nEXPOSE 8081\nCMD ["/app"]\n', 'go.mod': 'module x\n\ngo 1.24\n' },
};

beforeAll(async () => {
  process.env.DNS_TARGET = '203.0.113.10';
  orch = new FakeOrchestrator();
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, resolver, httpChecker: checker }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Pro');
  await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), disabled_features: plan.disabled_features.filter((f: string) => f !== 'ai_agents' && f !== 'services') });
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kone.ci', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
  siteId = s.body.site.id; envId = s.body.environment.id;
  const perms = ['view', 'logs', 'control', 'deploy', 'settings'];
  // Whole-account access, as an assistant connected by OAuth gets it (all sites, new ones included).
  const created = await owner.call('POST', '/api/me/ai-access', { name: 'Claude', max_level: 2, permissions: perms, site_ids: [siteId], daily_budget: 200 });
  token = created.body.token;
  await ctx.db.query(`UPDATE api_tokens SET site_ids='{}' WHERE id=$1`, [created.body.id]);
  narrowToken = (await owner.call('POST', '/api/me/ai-access', { name: 'Narrow', max_level: 2, permissions: perms, site_ids: [siteId] })).body.token;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); delete process.env.DNS_TARGET; });

describe('project analysis', () => {
  it('recognises a Node app, its variables and its database, without reading .env', () => {
    const a = analyzeProject(ctx.packs, node);
    expect(a).toMatchObject({ kind: 'pack', pack: 'node', framework: 'Express', runtime_branch: '22', port: 3000, start_command: 'npm run start', databases: ['postgresql'] });
    expect(a.env.map((v) => [v.name, v.required, v.generate])).toEqual([['DATABASE_URL', true, false], ['SESSION_SECRET', false, true], ['STRIPE_KEY', true, false], ['APP_NAME', false, false]]);
    expect(a.warnings.join(' ')).toContain('.env');
    expect(JSON.stringify(a)).not.toContain('SHOULD_NEVER_BE_READ');
  });
  it('prefers the project Dockerfile and reads the port of its last stage', () => {
    const a = analyzeProject(ctx.packs, docker);
    expect(a).toMatchObject({ kind: 'dockerfile', dockerfile_path: 'Dockerfile', port: 8081, pack: 'go', confidence: 'high' });
    expect(a.warnings.some((w) => w.includes('Compose'))).toBe(true);
    expect(dockerfilePort('FROM x\nRUN true\n')).toBeNull();
    expect(analyzeProject(ctx.packs, { files: ['docker-compose.yml'] }).kind).toBe('compose');
    expect(analyzeProject(ctx.packs, { files: ['README.md'] }).kind).toBe('unknown');
    expect(analyzeProject(ctx.packs, { files: ['requirements.txt', 'main.py'], contents: { 'requirements.txt': 'fastapi\nuvicorn\nredis\n' } }))
      .toMatchObject({ pack: 'python', framework: 'FastAPI', runtime_variant: 'uvicorn', databases: ['redis'] });
    expect(envNames('export A=1\n# B=2\nC = "x"\nA=3')).toEqual([{ name: 'A', value: true }, { name: 'C', value: true }]);
  });
  it('ignores file contents that are not manifests and paths that leave the project', () => {
    const a = analyzeProject(ctx.packs, { files: ['../etc/passwd', 'index.html'], contents: { 'src/secret.ts': 'redis', '../package.json': '{}' } });
    expect(a).toMatchObject({ pack: 'static', databases: [] });
  });
  it('maps build errors to likely causes', () => {
    const c = diagnoseLines(['#5 ERROR: failed to compute cache key: "/dist": not found', 'Error: Cannot find module \'express\'']);
    expect(c).toHaveLength(2);
    expect(c.map((x) => x.line).sort()).toEqual(['#5 ERROR: failed to compute cache key: "/dist": not found', 'Error: Cannot find module \'express\'']);
  });
});

describe('plans', () => {
  it('routes are classified for AI accesses', () => {
    expect(staticLevel('POST', '/api/ai/analyze')).toBe(0);
    expect(staticLevel('POST', '/api/ai/plans')).toBe(0);
    expect(staticLevel('POST', '/api/ai/plans/:id/apply')).toBe(2);
    expect(staticLevel('GET', '/api/environments/:id/verify')).toBe(0);
    expect(staticLevel('PUT', '/api/environments/:id/build')).toBe(2);
  });

  it('a new site from the project Dockerfile: plan, apply once, deploy, verify', async () => {
    const r = await tool(token, 'plan_deployment', { ...docker, git_repo: 'https://github.com/kone/api', new_site: { name: 'API Go', domain: 'App.Kone.ci' } });
    expect(r.isError).toBe(false);
    const body = JSON.parse(r.content[0].text.match(/\{[\s\S]*\}/)![0]);
    expect(body.applicable).toBe(true);
    expect(body.plan.build).toMatchObject({ mode: 'dockerfile', dockerfile_path: 'Dockerfile', port: 8081 });
    expect(body.plan.domain_check.status).toBe('ok');
    expect(body.plan.target).toMatchObject({ kind: 'new_site', domain: 'app.kone.ci', client_id: clientId });

    // A wrong fingerprint, or a plan changed in the database, is refused.
    expect((await bearer(token, 'POST', `/api/ai/plans/${body.plan_id}/apply`, { fingerprint: 'x'.repeat(43) })).status).toBe(409);
    await ctx.db.query(`UPDATE ai_plans SET plan = jsonb_set(plan, '{source,git_repo}', '"https://evil.test/x"') WHERE id=$1`, [body.plan_id]);
    expect((await bearer(token, 'POST', `/api/ai/plans/${body.plan_id}/apply`, { fingerprint: body.fingerprint })).status).toBe(409);
    await ctx.db.query(`UPDATE ai_plans SET plan = jsonb_set(plan, '{source,git_repo}', '"https://github.com/kone/api"') WHERE id=$1`, [body.plan_id]);

    const applied = await tool(token, 'apply_plan', { plan_id: body.plan_id, fingerprint: body.fingerprint });
    expect(applied.isError).toBe(false);
    const res = JSON.parse(applied.content[0].text);
    expect((await bearer(token, 'POST', `/api/ai/plans/${body.plan_id}/apply`, { fingerprint: body.fingerprint })).status).toBe(409);
    const env = (await ctx.db.query(`SELECT * FROM environments WHERE id=$1`, [res.environment_id])).rows[0];
    expect(env).toMatchObject({ build_mode: 'dockerfile', dockerfile_path: 'Dockerfile', app_port: 8081, git_repo: 'https://github.com/kone/api' });
    expect(env.domains).toEqual(['app.kone.ci']);
    await drain();
    const spec = [...orch.deployments.values()].map((d) => d.spec).filter((s) => s?.environmentSlug === env.slug).pop()!;
    expect(spec).toMatchObject({ projectDockerfile: 'Dockerfile', dockerfile: '', port: 8081, git: { repo: 'https://github.com/kone/api' } });
    expect(spec.env.PORT).toBe('8081');

    const v = await tool(token, 'verify_site', { environment_id: res.environment_id });
    expect(JSON.parse(v.content[0].text)).toMatchObject({ verdict: 'ok', dns: [{ domain: 'app.kone.ci', status: 'ok' }] });
    const audit = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'ai.plan_%' ORDER BY id`)).rows.map((x: any) => x.action);
    expect(audit).toEqual(['ai.plan_created', 'ai.plan_applied']);
  });

  it('a Node site gets generated secrets, never the missing ones; the plan names what the owner fills in', async () => {
    const p = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/kone/shop', new_site: { name: 'Boutique', domain: 'shop.kone.ci' } });
    expect(p.status).toBe(200);
    expect(p.body.plan.build).toMatchObject({ mode: 'pack', pack: 'node', runtime_branch: '22', preset: 'express' });
    expect(p.body.plan.secrets_generated).toEqual(['SESSION_SECRET']);
    // pg in package.json: a private PostgreSQL is planned, so DATABASE_URL is no longer the owner's to fill.
    expect(p.body.plan.databases).toEqual([expect.objectContaining({ kind: 'postgresql', service: 'postgresql' })]);
    expect(p.body.plan.variables_missing).toEqual(['STRIPE_KEY']);
    expect(p.body.plan.warnings.join(' ')).not.toMatch(/postgresql\)/);
    const r = await bearer(token, 'POST', `/api/ai/plans/${p.body.plan_id}/apply`, { fingerprint: p.body.fingerprint });
    expect(r.status).toBe(200);
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [r.body.environment_id])).rows[0].env_vars;
    expect(vars.SESSION_SECRET).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(vars.STRIPE_KEY).toBeUndefined();
    expect(r.body.warnings).toBeUndefined();
    expect(vars.DATABASE_URL).toMatch(/^postgres:\/\/app:/);
    const svc = (await ctx.db.query(`SELECT template_id, scope, environment_id FROM service_instances WHERE environment_id=$1`, [r.body.environment_id])).rows;
    expect(svc).toEqual([{ template_id: 'postgresql', scope: 'environment', environment_id: r.body.environment_id }]);
    // The services route itself stays closed to agents outside a plan.
    expect((await bearer(token, 'POST', '/api/services', { catalog_id: 'postgresql', connect_environment_id: r.body.environment_id })).status).toBe(403);
    // Values never come back through the API.
    expect(JSON.stringify((await bearer(token, 'GET', `/api/environments/${r.body.environment_id}`)).body)).not.toContain(vars.SESSION_SECRET);
  });

  it('blockers: a domain pointing elsewhere or taken, Compose alone, an access limited to some sites', async () => {
    const elsewhere = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/kone/x', new_site: { name: 'X1', domain: 'elsewhere.kone.ci' } });
    expect(elsewhere.body).toMatchObject({ applicable: false, plan_id: null });
    expect(elsewhere.body.plan.blockers.join(' ')).toContain('198.51.100.7');
    const taken = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/kone/x', new_site: { name: 'X2', domain: 'app.kone.ci' } });
    expect(taken.body.applicable).toBe(false);
    const compose = await bearer(token, 'POST', '/api/ai/plans', { manifest: { files: ['compose.yaml'] }, git_repo: 'https://github.com/kone/x', new_site: { name: 'X3', domain: 'new.kone.ci' } });
    expect(compose.body.applicable).toBe(false);
    expect((await bearer(narrowToken, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/kone/x', new_site: { name: 'X4', domain: 'new.kone.ci' } })).status).toBe(403);
    expect((await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'http://github.com/kone/x', new_site: { name: 'X5', domain: 'new.kone.ci' } })).status).toBe(422);
    // A files-mode environment cannot be redeployed from Git by an agent.
    const files = await bearer(token, 'POST', '/api/ai/plans', { manifest: node, git_repo: 'https://github.com/kone/x', environment_id: envId });
    expect(files.body.applicable).toBe(false);
  });

  it('diagnose after a failed deploy, then rollback target', async () => {
    const env = (await ctx.db.query(`SELECT id FROM environments WHERE git_repo='https://github.com/kone/api'`)).rows[0];
    await drain();
    orch.failNext = true;
    await bearer(token, 'POST', `/api/environments/${env.id}/deployments`, {});
    await drain();
    const d = (await bearer(token, 'GET', `/api/environments/${env.id}/diagnose`)).body;
    expect(d.deployment.status).toBe('failed');
    expect(d.previous_success?.id).toBeTruthy();
    expect((await bearer(token, 'GET', `/api/environments/${env.id}/verify`)).body.verdict).toBe('failed');
    // Build mode can be switched back by the agent (N2) and by people.
    const b = await bearer(token, 'PUT', `/api/environments/${env.id}/build`, { build_mode: 'pack' });
    expect(b.body).toMatchObject({ build_mode: 'pack', dockerfile_path: null });
    expect((await bearer(token, 'PUT', `/api/environments/${env.id}/build`, { build_mode: 'dockerfile', dockerfile_path: '../x' })).status).toBe(422);
  });

  it('site_usage reads the resources of a site at N0', async () => {
    const r = await tool(token, 'site_usage', { environment_id: envId, range: '7d' });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content[0].text)).toHaveProperty('limits');
    expect(staticLevel('GET', '/api/environments/:id/usage')).toBe(0);
  });
});
