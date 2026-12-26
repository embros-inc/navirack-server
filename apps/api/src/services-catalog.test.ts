import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { buildSpec, connectionVariables, loadCatalog, parseManifest, resolveVariables, templateOf } from './lib/service-catalog.js';
import { importCompose, importImage } from './lib/compose-import.js';
import { setCatalogHiddenResolver } from './lib/catalog-policy.js';

describe('service catalogue', () => {
  it('reads every manifest without error, with pinned images and secrets generated', async () => {
    const { entries, errors } = await loadCatalog();
    expect(errors).toEqual([]);
    expect(entries.length).toBeGreaterThanOrEqual(28);
    for (const e of entries) {
      for (const c of e.containers) expect(c.image, `${e.id}/${c.name}`).toMatch(/:[A-Za-z0-9._-]+$/);
      expect(e.containers.some((c) => /latest$/.test(c.image)), e.id).toBe(false);
      // Every secret-looking value is a placeholder, never a literal in the manifest.
      for (const c of e.containers) for (const [k, v] of Object.entries(c.env ?? {})) if (/PASSWORD|SECRET|_KEY$/.test(k) && !/_(DISABLED|ENABLED)$/.test(k) && v) expect(v, `${e.id} ${k}`).toMatch(/\{\{/);
    }
    const n8n = entries.find((e) => e.id === 'n8n')!;
    expect(n8n.resale).toBe(false);
  });

  it('renders a manifest into the agent specification and the site variables', async () => {
    const pg = (await loadCatalog()).entries.find((e) => e.id === 'postgresql')!;
    const vals = resolveVariables(pg, {});
    expect(vals.PASSWORD).toHaveLength(32);
    expect(resolveVariables(pg, {}, vals).PASSWORD).toBe(vals.PASSWORD);
    const spec = buildSpec(pg, vals, null, [{ envSlug: 'blog-prod', alias: 'postgresql' }]);
    expect(spec.containers[0].env.POSTGRES_PASSWORD).toBe(vals.PASSWORD);
    expect(spec.web).toBeNull();
    expect(spec.connections).toEqual([{ envSlug: 'blog-prod', alias: 'postgresql', container: 'db' }]);
    expect(connectionVariables(pg, vals, null, 'postgresql', 'x').DATABASE_URL).toBe(`postgres://app:${vals.PASSWORD}@postgresql:5432/app`);
  });
});

describe('import', () => {
  it('turns an image into a template, warning about a missing version', () => {
    const r = importImage({ image: 'ghost', port: 2368, volumePath: '/var/lib/ghost/content' });
    expect(r.template.web).toEqual({ container: 'ghost', port: 2368, domain: 'optional' });
    expect(r.template.containers[0].volumes).toEqual([{ name: 'data', path: '/var/lib/ghost/content' }]);
    expect(r.warnings.length).toBe(1);
  });

  it('converts a Coolify template: magic variables, bind mounts, dependency order', async () => {
    const r = await importCompose(`
services:
  app:
    image: ghcr.io/example/app:1.2.0
    environment:
      - SERVICE_FQDN_APP_3000
      - APP_URL=\${SERVICE_URL_APP}
      - DB_PASSWORD=\${SERVICE_PASSWORD_DB}
      - TITLE=\${TITLE:-Mon appli}
    volumes:
      - ./data:/data
    depends_on: [db]
  db:
    image: postgres:17.12-alpine
    environment:
      POSTGRES_PASSWORD: \${SERVICE_PASSWORD_DB}
`);
    expect(r.template.containers.map((c) => c.name)).toEqual(['db', 'app']);
    expect(r.template.web).toMatchObject({ container: 'app', port: 3000 });
    const keys = (r.template.variables ?? []).map((v) => v.key);
    expect(keys).toContain('PASSWORD_DB');
    expect(r.template.containers[1].env!.APP_URL).toBe('{{url}}');
    expect(r.template.containers[0].env!.POSTGRES_PASSWORD).toBe('{{PASSWORD_DB}}');
    expect(r.template.containers[1].volumes![0].path).toBe('/data');
    expect(r.warnings.join(' ')).toMatch(/\.\/data/);
  });

  it('refuses what would give away the server', async () => {
    await expect(importCompose('services:\n  a:\n    image: x:1\n    privileged: true\n')).rejects.toThrow(/privil/i);
    await expect(importCompose('services:\n  a:\n    image: x:1\n    network_mode: host\n')).rejects.toThrow(/hôte|host/);
    await expect(importCompose('services:\n  a:\n    image: x:1\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]\n')).rejects.toThrow(/Docker/);
    await expect(importCompose('services:\n  a:\n    build: .\n')).rejects.toThrow(/Dockerfile/);
  });
});

const agent = new FakeAgent();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body && String(r.headers['content-type'] ?? '').includes('json') ? JSON.parse(r.body) : r.body };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), other = actor();
let clientId: number, envId: number, envSlug: string;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  await ctx.db.query(`UPDATE plans SET max_sites=10 WHERE id=$1`, [plan.id]); // room for every service of this file
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  clientId = c.body.client.id;
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@autre.test' } });
  await other.login('kofi@autre.test', o.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files' });
  envId = s.body.environment.id;
  envSlug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
  agent.engine.set(envSlug, { state: 'running' });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

async function waitRunning(who: ReturnType<typeof actor>, sid: number) {
  for (let i = 0; i < 10; i++) { const r = await who.call('GET', `/api/services/${sid}`); if (r.body.status !== 'deploying') return r.body; }
  throw new Error('still deploying');
}

describe('services from the panel', () => {
  let sid: number;

  it('lists the catalogue to a client', async () => {
    const r = await owner.call('GET', '/api/service-catalog');
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
    expect(r.body.services.find((s: any) => s.id === 'postgresql')).toMatchObject({ category: 'database', memory_mb: 256 });
  });

  it('installs a catalogue service for the owner, secrets encrypted and shown only to managers', async () => {
    const r = await owner.call('POST', '/api/services', { catalog_id: 'postgresql' });
    expect(r.status).toBe(200);
    sid = r.body.id;
    expect(r.body.slug).toMatch(/^svc-postgresql-[0-9a-f]{6}$/);
    const row = (await ctx.db.query(`SELECT values_enc FROM service_instances WHERE id=$1`, [sid])).rows[0];
    expect(row.values_enc).not.toMatch(/PASSWORD/);
    const done = await waitRunning(owner, sid);
    expect(done.status).toBe('running');
    expect(done.runtime).toEqual([{ name: 'db', state: 'running', restarts: 0 }]);
    expect(agent.services.get(r.body.slug)!.spec.containers[0].image).toBe('postgres:17.12-alpine');
  });

  it('hides it from another client', async () => {
    expect((await other.call('GET', `/api/services/${sid}`)).status).toBe(404);
    expect((await other.call('GET', '/api/services')).body.services).toEqual([]);
  });

  it('connects it to a site over the private network and injects the variables', async () => {
    // The PHP site already has the platform's DB_* variables: the service's ones get its kind as prefix.
    const r = await owner.call('POST', `/api/services/${sid}/connections`, { environment_id: envId, redeploy: false });
    expect(r.body).toMatchObject({ alias: 'postgresql' });
    expect(r.body.variables).toContain('POSTGRESQL_DATABASE_URL');
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    expect(vars.POSTGRESQL_DATABASE_URL).toMatch(/^postgres:\/\/app:.+@postgresql:5432\/app$/);
    const slug = (await ctx.db.query(`SELECT slug FROM service_instances WHERE id=$1`, [sid])).rows[0].slug;
    expect([...agent.svcConnections.get(slug)!]).toContain(`${envSlug}:db:postgresql`);
    // A second one falls back to its own name; an explicit prefix that is taken is refused.
    const s2 = await owner.call('POST', '/api/services', { catalog_id: 'postgresql', name: 'Analytique' });
    await waitRunning(owner, s2.body.id);
    expect((await owner.call('POST', `/api/services/${s2.body.id}/connections`, { environment_id: envId, prefix: 'postgresql', redeploy: false })).status).toBe(409);
    const p = await owner.call('POST', `/api/services/${s2.body.id}/connections`, { environment_id: envId, redeploy: false });
    expect(p.status).toBe(200);
    expect(p.body.alias).toBe('postgresql-2');
    expect(p.body.variables).toContain('ANALYTIQUE_DATABASE_URL');
  });

  it('refuses to remove a service a site still uses, then removes it after disconnecting', async () => {
    const detail = (await owner.call('GET', `/api/services/${sid}`)).body;
    expect((await owner.call('DELETE', `/api/services/${sid}`, { confirm: detail.name })).status).toBe(409);
    const cid = detail.connections[0].id;
    expect((await owner.call('DELETE', `/api/services/${sid}/connections/${cid}`)).status).toBe(200);
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    expect(vars.POSTGRESQL_DATABASE_URL).toBeUndefined();
    expect(vars.DB_HOST).toBeDefined();
    expect((await owner.call('DELETE', `/api/services/${sid}`, { confirm: 'non' })).status).toBe(422);
    expect((await owner.call('DELETE', `/api/services/${sid}`, { confirm: detail.name })).status).toBe(200);
    expect(agent.services.has(detail.slug)).toBe(false);
  });

  it('installs an imported compose file with a domain, and refuses a taken domain', async () => {
    const draft = await owner.call('POST', '/api/services/import/compose', { compose: 'services:\n  web:\n    image: louislam/uptime-kuma:2.5.13\n    ports: ["3001:3001"]\n    volumes: ["kuma:/app/data"]\n' });
    expect(draft.status).toBe(200);
    expect(draft.body.template.web).toMatchObject({ container: 'web', port: 3001 });
    const r = await owner.call('POST', '/api/services', { source: 'compose', template: draft.body.template, name: 'Statut', domain: 'https://statut.atelier.test/' });
    expect(r.status).toBe(200);
    const done = await waitRunning(owner, r.body.id);
    expect(done.domain).toBe('statut.atelier.test');
    expect(agent.services.get(done.slug)!.spec.web).toEqual({ container: 'web', port: 3001, domains: ['statut.atelier.test'] });
    expect((await owner.call('POST', '/api/services', { catalog_id: 'uptime-kuma', domain: 'statut.atelier.test' })).status).toBe(409);
    expect((await owner.call('POST', '/api/services', { catalog_id: 'postgresql', domain: 'pg.atelier.test' })).status).toBe(422);
  });

  it('reports a failed installation with the error line', async () => {
    agent.failNextSvcApply = true;
    const r = await owner.call('POST', '/api/services', { catalog_id: 'valkey' });
    const done = await waitRunning(owner, r.body.id);
    expect(done.status).toBe('failed');
    expect(done.last_error).toMatch(/ERR/);
    expect((await owner.call('POST', `/api/services/${r.body.id}/actions`, { action: 'redeploy' })).status).toBe(200);
    expect((await waitRunning(owner, r.body.id)).status).toBe('running');
  });

  it('refuses a template that escapes the sandbox', async () => {
    const bad = { containers: [{ name: 'x', image: 'alpine:3.20', volumes: [{ name: 'root', path: '/' }] }] };
    expect((await owner.call('POST', '/api/services', { source: 'image', template: bad })).status).toBe(422);
  });

  it('adds a service from a site: private to it, connected at once, removed with its variables', async () => {
    const r = await owner.call('POST', '/api/services', { catalog_id: 'valkey', connect_environment_id: envId });
    expect(r.status).toBe(200);
    expect(r.body.scope).toBe('environment');
    expect(r.body.connection.variables.length).toBeGreaterThan(0);
    await waitRunning(owner, r.body.id);
    expect(agent.services.get(r.body.slug)!.spec.connections).toEqual([{ envSlug, alias: 'valkey', container: expect.any(String) }]);
    const res = (await owner.call('GET', `/api/environments/${envId}/resources`)).body;
    expect(res.attached.find((x: any) => x.id === r.body.id)).toMatchObject({ scope: 'environment', here: { alias: 'valkey' } });
    // Another site of the same client cannot use it until it is shared.
    const s2 = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Blog', runtime_pack: 'php', mode: 'files' });
    const env2 = s2.body.environment.id;
    expect((await owner.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: env2, redeploy: false })).status).toBe(422);
    expect((await owner.call('GET', `/api/environments/${env2}/resources`)).body.available.some((x: any) => x.id === r.body.id)).toBe(false);
    expect((await owner.call('PUT', `/api/services/${r.body.id}/scope`, { scope: 'client' })).status).toBe(200);
    expect((await owner.call('GET', `/api/environments/${env2}/resources`)).body.available.some((x: any) => x.id === r.body.id)).toBe(true);
    expect((await owner.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: env2, redeploy: false })).status).toBe(200);
    // Back to private needs exactly one site.
    expect((await owner.call('PUT', `/api/services/${r.body.id}/scope`, { scope: 'environment' })).status).toBe(409);
    expect((await owner.call('PUT', `/api/services/${r.body.id}/scope`, { scope: 'server' })).status).toBe(403);
  });

  it('removes a private service together with its site variables', async () => {
    const r = await owner.call('POST', '/api/services', { catalog_id: 'meilisearch', connect_environment_id: envId });
    const done = await waitRunning(owner, r.body.id);
    const keys = r.body.connection.variables as string[];
    let vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    for (const k of keys) expect(vars[k]).toBeDefined();
    expect((await owner.call('DELETE', `/api/services/${r.body.id}`, { confirm: done.name })).status).toBe(200);
    vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    for (const k of keys) expect(vars[k]).toBeUndefined();
  });

  it('refuses to delete a site that still has a private service, and unplugs the shared ones when it goes', async () => {
    const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Closing', runtime_pack: 'php', mode: 'files' });
    const env = s.body.environment.id;
    const own = await owner.call('POST', '/api/services', { catalog_id: 'valkey', name: 'Own cache', connect_environment_id: env });
    expect(own.status).toBe(200);
    await waitRunning(owner, own.body.id);
    const shared = await owner.call('POST', '/api/services', { catalog_id: 'mailpit', scope: 'client', name: 'Shared tool' });
    await waitRunning(owner, shared.body.id);
    expect((await owner.call('POST', `/api/services/${shared.body.id}/connections`, { environment_id: env, redeploy: false })).status).toBe(200);
    const settled = async () => { for (let i = 0; i < 100; i++) { if (!(await ctx.db.query(`SELECT 1 FROM deployments WHERE environment_id=$1 AND status IN ('queued','running')`, [env])).rows.length) return; await new Promise((r) => setTimeout(r, 50)); } };
    await settled();
    const refused = await owner.call('DELETE', `/api/sites/${s.body.site.id}`, { confirm: 'Closing' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('Own cache');
    expect((await owner.call('DELETE', `/api/services/${own.body.id}`, { confirm: 'Own cache' })).status).toBe(200);
    await settled();
    expect((await owner.call('DELETE', `/api/sites/${s.body.site.id}`, { confirm: 'Closing' })).status).toBe(200);
    // The shared service stays, no longer attached to the site that went.
    expect(agent.services.get(shared.body.slug)!.spec.connections ?? []).toEqual([]);
    expect((await owner.call('GET', `/api/services/${shared.body.id}`)).body.connections).toEqual([]);
  });

  it('lets only the team open a service to the whole server; clients connect to it without seeing its secrets', async () => {
    expect((await owner.call('POST', '/api/services', { catalog_id: 'clamav', scope: 'server' })).status).toBe(403);
    const r = await admin.call('POST', '/api/services', { catalog_id: 'mailpit', scope: 'server' });
    expect(r.status).toBe(200);
    await waitRunning(admin, r.body.id);
    const seen = (await other.call('GET', `/api/services/${r.body.id}`)).body;
    expect(seen.can_manage).toBe(false);
    expect(seen.secrets).toEqual([]);
    expect((await other.call('POST', `/api/services/${r.body.id}/actions`, { action: 'stop' })).status).toBe(403);
    expect((await owner.call('GET', `/api/environments/${envId}/resources`)).body.available.some((x: any) => x.id === r.body.id)).toBe(true);
    const c = await owner.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: envId, redeploy: false });
    expect(c.status).toBe(200);
    // Another client sees the service but not the first client's connection.
    expect((await other.call('GET', `/api/services/${r.body.id}`)).body.connections).toEqual([]);
    expect((await admin.call('GET', `/api/services/${r.body.id}`)).body.connections.length).toBe(1);
  });
});

describe('application sheets and licences (plan 2.0, lane 2C, lot 4)', () => {
  it('has the 50 applications of wave 1, with a sheet for the new ones', async () => {
    const { entries, errors } = await loadCatalog();
    expect(errors).toEqual([]);
    expect(entries.length).toBeGreaterThanOrEqual(50);
    const pg = entries.find((e) => e.id === 'pgadmin')!;
    expect(pg.ask).toEqual(['ADMIN_EMAIL']);
    expect(pg.details).toBeTruthy();
    // Sheet fields never reach what is installed.
    expect(templateOf(pg)).not.toHaveProperty('details');
    expect(templateOf(pg)).not.toHaveProperty('ask');
  });

  it('refuses to ask for a generated variable', () => {
    expect(() => parseManifest({ navirack: 1, id: 'x', name: 'X', category: 'other', description: 'x', ask: ['PW'],
      variables: [{ key: 'PW', generate: 'password' }], containers: [{ name: 'app', image: 'nginx:1.29.4' }] })).toThrow(/generated/);
  });

  it('a licence that forbids resale keeps the application for the team, until the superadmin confirms its own licence', async () => {
    const list = async (who: ReturnType<typeof actor>) => (await who.call('GET', '/api/service-catalog')).body.services as any[];
    expect((await list(owner)).find((s) => s.id === 'n8n')).toMatchObject({ resale: false, installable: false });
    expect((await list(admin)).find((s) => s.id === 'n8n')).toMatchObject({ installable: true, offered: false, hidden: false });
    const refused = await owner.call('POST', '/api/services', { catalog_id: 'n8n', domain: 'auto.atelier.test' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/licen/i);
    // Only the superadmin sets the policy.
    expect((await owner.call('PUT', '/api/settings/catalog-policy', { hidden: [], offered: ['n8n'] })).status).toBe(403);
    const set = await admin.call('PUT', '/api/settings/catalog-policy', { hidden: ['ghost', 'nope'], offered: ['n8n'] });
    expect(set.status).toBe(200);
    expect(set.body.hidden).toEqual(['ghost']);
    expect(set.body.offered.n8n.by).toBeGreaterThan(0);
    expect((await list(owner)).find((s) => s.id === 'n8n').installable).toBe(true);
    // A hidden application disappears for customers and cannot be installed by them; the team still sees it.
    expect((await list(owner)).some((s) => s.id === 'ghost')).toBe(false);
    expect((await owner.call('POST', '/api/services', { catalog_id: 'ghost', domain: 'blog.atelier.test' })).status).toBe(404);
    expect((await list(admin)).find((s) => s.id === 'ghost').hidden).toBe(true);
    const log = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='settings.catalog_policy' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(JSON.stringify(log.details)).toContain('ghost');
    await admin.call('PUT', '/api/settings/catalog-policy', { hidden: [], offered: [] });
  });

  it('stays within the plan: the feature, and the memory and processors of all the services together', async () => {
    const plan = (await ctx.db.query(`SELECT p.* FROM plans p JOIN clients c ON c.plan_id=p.id WHERE c.id=$1`, [clientId])).rows[0];
    const image = (memory_mb: number, cpu: number) => ({ source: 'image', name: 'Gros', template: { containers: [{ name: 'app', image: 'nginx:1', memory_mb, cpu }] } });
    const big = await owner.call('POST', '/api/services', image(65536, 0.1));
    expect(big.status).toBe(409);
    expect(big.body.error).toMatch(/mémoire/);
    const cpu = await owner.call('POST', '/api/services', image(16, 64));
    expect(cpu.status).toBe(409);
    expect(cpu.body.error).toMatch(/processeurs/);
    // The team is not held to it.
    const staff = await admin.call('POST', '/api/services', { ...image(65536, 0.1), client_id: clientId });
    expect(staff.status).toBe(200);
    await ctx.db.query(`DELETE FROM service_instances WHERE id=$1`, [staff.body.id ?? staff.body.service?.id]);
    await ctx.db.query(`UPDATE plans SET disabled_features = array_append(disabled_features, 'services') WHERE id=$1`, [plan.id]);
    const off = await owner.call('POST', '/api/services', image(16, 0.1));
    expect(off.status).toBe(403);
    expect(off.body.feature ?? off.body.details?.feature).toBe('services');
    await ctx.db.query(`UPDATE plans SET disabled_features=$2 WHERE id=$1`, [plan.id, plan.disabled_features]);
  });

  it('a module can hide applications from one customer (its reseller\'s choice), never from the team', async () => {
    const list = async (who: ReturnType<typeof actor>) => (await who.call('GET', '/api/service-catalog')).body.services as any[];
    setCatalogHiddenResolver(async (_q, cid) => (cid === clientId ? ['ghost', 'wordpress'] : null));
    try {
      expect((await list(owner)).some((s) => s.id === 'ghost' || s.id === 'wordpress')).toBe(false);
      expect((await owner.call('POST', '/api/services', { catalog_id: 'ghost', domain: 'blog.atelier.test' })).status).toBe(404);
      expect((await list(other)).some((s) => s.id === 'ghost')).toBe(true);
      expect((await list(admin)).find((s) => s.id === 'ghost').hidden).toBe(false);
      // A failing resolver hides nothing more (the platform's policy still applies).
      setCatalogHiddenResolver(async () => { throw new Error('down'); });
      expect((await list(owner)).some((s) => s.id === 'ghost')).toBe(true);
    } finally { setCatalogHiddenResolver(null); }
  });

  it('serves only the screenshots of a catalogue folder', async () => {
    expect((await owner.call('GET', '/api/service-catalog/n8n/screenshots/..%2F..%2Fservice.yaml')).status).toBeGreaterThanOrEqual(400);
    expect((await owner.call('GET', '/api/service-catalog/n8n/screenshots/9.webp')).status).toBeGreaterThanOrEqual(400);
  });
});

describe('database tools from the catalogue dressed in the theme', () => {
  it('serves the theme stylesheet without a session, for the two tools only', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/catalog-theme/adminer.css' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/css');
    expect(r.body).toContain('--nv-');
    expect((await app.inject({ method: 'GET', url: '/api/catalog-theme/phpmyadmin.css' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/catalog-theme/..%2Fsecrets.css' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/catalog-theme/navirack-font/..%2F..%2Fetc%2Fpasswd' })).statusCode).toBe(404);
  });

  it('gives the tools the panel address to load it from', async () => {
    const entry = (await loadCatalog()).entries.find((e) => e.id === 'adminer')!;
    const spec = buildSpec(templateOf(entry), {}, 'db.atelier.test', [], 'https://panel.example.com/');
    expect(spec.containers[0].command.join(' ')).toContain('https://panel.example.com');
    expect(spec.containers[0].command.join(' ')).not.toContain('{{panel}}');
  });
});
