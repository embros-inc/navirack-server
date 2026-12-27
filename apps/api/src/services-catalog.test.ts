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

  it('reads a command as arguments, « $$ » as a dollar, and answers at once to a hostile file', async () => {
    const r = await importCompose(`
services:
  a:
    image: x:1
    user: "0"
    command: server --name "my shop" '$$HOME'
    extra_hosts: ["a:1.2.3.4"]
`);
    expect(r.template.containers[0].command).toEqual(['server', '--name', 'my shop', '$HOME']);
    expect(r.warnings.length).toBe(2);
    const started = Date.now();
    for (const bomb of ['${A:-'.repeat(60_000), '$' + 'A'.repeat(300_000), 'SERVICE_FQDN_'.repeat(20_000)]) {
      try { await importCompose(`services:\n  a:\n    image: x:1\n    environment:\n      X: "${bomb}"\n`); } catch { /* refused is fine */ }
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses a short template that would grow without end', () => {
    const tpl: any = { containers: [{ name: 'a', image: 'x:1', env: { X: '{{V}}'.repeat(1500) } }], variables: [{ key: 'V', label: 'V' }] };
    expect(() => buildSpec(tpl, { V: 'x'.repeat(2000) }, null, [])).toThrow();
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
let clientId: number, otherId: number, planId: number, envId: number, envSlug: string;
async function setPlan(p: Record<string, unknown>) {
  const { id: _i, clients: _c, max_sites_used: _m, created_at: _d, ...body } = (await admin.call('GET', '/api/plans')).body.find((x: any) => x.id === planId);
  const r = await admin.call('PUT', `/api/plans/${planId}`, { ...body, cpu_limit: Number(body.cpu_limit), services_cpu: Number(body.services_cpu), ...p });
  expect(r.status).toBe(200);
}
/** Nobody works on the queue here: what waits is dropped. */
const idle = (env: number) => ctx.db.query(`UPDATE operations SET status='cancelled' WHERE environment_id=$1 AND status='queued'`, [env]);
const deployments = async (env: number) => (await ctx.db.query(`SELECT count(*)::int AS n FROM deployments WHERE environment_id=$1`, [env])).rows[0].n as number;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  planId = plan.id;
  // Off in the plans until the team turns it on.
  expect(plan.disabled_features).toContain('services');
  await setPlan({ disabled_features: [], services_max: 100, services_cpu: 100, services_memory_mb: 100_000, max_sites: 50 });
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  clientId = c.body.client.id;
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@autre.test' } });
  otherId = o.body.client.id;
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
    // Nobody sees it until the team names the accounts.
    expect((await other.call('GET', `/api/services/${r.body.id}`)).status).toBe(404);
    expect((await other.call('GET', '/api/services')).body.services).toEqual([]);
    expect((await owner.call('GET', `/api/environments/${envId}/resources`)).body.available.some((x: any) => x.id === r.body.id)).toBe(false);
    expect((await admin.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: envId, redeploy: false })).status).toBe(422);
    expect((await owner.call('PUT', `/api/services/${r.body.id}/clients`, { client_ids: [clientId] })).status).toBe(404);
    expect((await admin.call('PUT', `/api/services/${r.body.id}/clients`, { client_ids: [clientId, otherId] })).body.client_ids).toEqual([clientId, otherId]);
    const seen = (await other.call('GET', `/api/services/${r.body.id}`)).body;
    expect(seen.shared_clients).toBeUndefined();
    expect((await other.call('GET', `/api/services/${r.body.id}/job`)).status).toBe(403);
    expect((await other.call('PUT', `/api/services/${r.body.id}/clients`, { client_ids: [otherId] })).status).toBe(403);
    expect(seen.can_manage).toBe(false);
    expect(seen.secrets).toEqual([]);
    expect((await other.call('POST', `/api/services/${r.body.id}/actions`, { action: 'stop' })).status).toBe(403);
    expect((await owner.call('GET', `/api/environments/${envId}/resources`)).body.available.some((x: any) => x.id === r.body.id)).toBe(true);
    const c = await owner.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: envId, redeploy: false });
    expect(c.status).toBe(200);
    // Another client sees the service but not the first client's connection.
    expect((await other.call('GET', `/api/services/${r.body.id}`)).body.connections).toEqual([]);
    expect((await admin.call('GET', `/api/services/${r.body.id}`)).body.connections.length).toBe(1);
    // An account still connected cannot be taken off.
    expect((await admin.call('PUT', `/api/services/${r.body.id}/clients`, { client_ids: [] })).status).toBe(409);
  });

  it('never gives two customers the same password', async () => {
    const r = await admin.call('POST', '/api/services', { catalog_id: 'postgresql', scope: 'server', client_ids: [clientId, otherId] });
    await waitRunning(admin, r.body.id);
    const s = await other.call('POST', '/api/sites', { client_id: otherId, name: 'Ailleurs', runtime_pack: 'php', mode: 'files' });
    expect((await owner.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: envId, redeploy: false })).status).toBe(200);
    const second = await other.call('POST', `/api/services/${r.body.id}/connections`, { environment_id: s.body.environment.id, redeploy: false });
    expect(second.status).toBe(409);
    expect((await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [s.body.environment.id])).rows[0].env_vars.POSTGRESQL_DATABASE_URL).toBeUndefined();
  });

  it('keeps a customer within the plan, never the team; an unplanned customer keeps what is there', async () => {
    const mine = async () => (await owner.call('GET', '/api/services')).body.services.filter((x: any) => x.client_id === clientId);
    const n = (await mine()).length;
    const tryOne = () => owner.call('POST', '/api/services', { catalog_id: 'valkey' });
    await setPlan({ services_max: n });
    expect((await tryOne()).body.error).toContain(String(n));
    await setPlan({ services_max: 100, services_memory_mb: 64 });
    expect((await tryOne()).status).toBe(409);
    await setPlan({ services_memory_mb: 100_000, services_cpu: 0.1 });
    expect((await tryOne()).status).toBe(409);
    await setPlan({ services_cpu: 100, services_disk_mb: 256 });
    const one = (await mine())[0];
    agent.svcDisk.set(one.slug, 300);
    await ctx.servicesDisk();
    expect((await owner.call('GET', `/api/services/${one.id}`)).body.disk_mb).toBe(300);
    expect((await tryOne()).status).toBe(409);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template='services.disk_quota'`)).rows[0].n).toBeGreaterThan(0);
    await setPlan({ disabled_features: ['services'], services_disk_mb: 10_240 });
    expect((await tryOne()).status).toBe(403);
    expect((await owner.call('POST', '/api/services/import/image', { image: 'nginx:1.29.4' })).status).toBe(403);
    expect((await owner.call('GET', '/api/service-catalog')).body).toMatchObject({ planned: false });
    expect((await mine()).length).toBe(n);
    const byTeam = await admin.call('POST', '/api/services', { catalog_id: 'valkey', client_id: clientId });
    expect(byTeam.status).toBe(200);
    await waitRunning(admin, byTeam.body.id);
    await setPlan({ disabled_features: [] });
  });

  it('a burst of requests cannot go past the plan', async () => {
    const n = (await ctx.db.query(`SELECT count(*)::int AS n FROM service_instances WHERE client_id=$1 AND status <> 'removed'`, [clientId])).rows[0].n;
    await setPlan({ services_max: n + 1 });
    const r = await Promise.all(Array.from({ length: 6 }, (_, i) => owner.call('POST', '/api/services', { catalog_id: 'valkey', name: `Burst ${i}` })));
    expect(r.filter((x) => x.status === 200).length).toBe(1);
    expect(r.filter((x) => x.status === 409).length).toBe(5);
    await waitRunning(owner, r.find((x) => x.status === 200)!.body.id);
    await setPlan({ services_max: 100 });
  });

  it('keeps an address until its containers no longer answer on it', async () => {
    const take = (domain: string) => other.call('POST', '/api/services', { catalog_id: 'mailpit', domain });
    const sid = (await owner.call('POST', '/api/services', { catalog_id: 'mailpit', name: 'Inbox', domain: 'inbox.atelier.test' })).body.id;
    const { slug } = await waitRunning(owner, sid);
    const served = () => agent.services.get(slug)!.spec.web!.domains;
    expect((await owner.call('POST', `/api/services/${sid}/actions`, { action: 'stop' })).status).toBe(200);
    expect((await owner.call('PUT', `/api/services/${sid}/domain`, { domain: 'new.atelier.test' })).status).toBe(200);
    expect((await take('inbox.atelier.test')).status).toBe(409);
    // Started: its containers are created again with the new address, and only then is the former one free.
    expect((await owner.call('POST', `/api/services/${sid}/actions`, { action: 'start' })).status).toBe(200);
    expect((await take('inbox.atelier.test')).status).toBe(409);
    await waitRunning(owner, sid);
    expect(served()).toEqual(['new.atelier.test']);
    // A change that fails: the containers may still answer on the former address, or already on the new one.
    agent.failNextSvcApply = true;
    expect((await owner.call('PUT', `/api/services/${sid}/domain`, { domain: 'third.atelier.test' })).status).toBe(200);
    expect((await owner.call('PUT', `/api/services/${sid}/domain`, { domain: 'fourth.atelier.test' })).status).toBe(409);
    expect((await waitRunning(owner, sid)).status).toBe('failed');
    for (const d of ['new.atelier.test', 'third.atelier.test']) expect((await take(d)).status).toBe(409);
    expect((await owner.call('POST', `/api/services/${sid}/actions`, { action: 'start' })).status).toBe(200);
    expect((await waitRunning(owner, sid)).status).toBe('running');
    const taken = await take('inbox.atelier.test');
    expect(taken.status).toBe(200);
    await waitRunning(other, taken.body.id);
    expect((await take('third.atelier.test')).status).toBe(409);
  });

  it('one change of a service at a time: the containers and the record always agree on the address', async () => {
    const sid = (await owner.call('POST', '/api/services', { catalog_id: 'mailpit', name: 'Twice', domain: 'zero.atelier.test' })).body.id;
    const { slug } = await waitRunning(owner, sid);
    const real = agent.engineSvcApply.bind(agent);
    // The first one to reach the server is slowed down there.
    let first = true;
    agent.engineSvcApply = async (s, spec) => { if (first) { first = false; await new Promise((r) => setTimeout(r, 100)); } return real(s, spec); };
    try {
      const r = await Promise.all(['one', 'two', 'three'].map((d) => owner.call('PUT', `/api/services/${sid}/domain`, { domain: `${d}.atelier.test` })));
      expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409]);
      const done = await waitRunning(owner, sid);
      expect(agent.services.get(slug)!.spec.web!.domains).toEqual([done.domain]);
      // Refused by the server: everything is as before, and can be tried again.
      agent.engineSvcApply = async () => { throw new Error('unreachable'); };
      expect((await owner.call('PUT', `/api/services/${sid}/domain`, { domain: 'four.atelier.test' })).status).toBe(502);
      expect((await owner.call('GET', `/api/services/${sid}`)).body).toMatchObject({ status: 'running', domain: done.domain });
    } finally { agent.engineSvcApply = real; }
    expect((await owner.call('POST', `/api/services/${sid}/actions`, { action: 'stop' })).status).toBe(200);
    const starts = await Promise.all([1, 2].map(() => owner.call('POST', `/api/services/${sid}/actions`, { action: 'start' })));
    expect(starts.map((x) => x.status)).toContain(200);
    expect((await waitRunning(owner, sid)).status).toBe('running');
    // The server was rebuilt: it does not know that installation any more.
    await ctx.db.query(`UPDATE service_instances SET status='deploying', last_job='j0-gone' WHERE id=$1`, [sid]);
    expect((await waitRunning(owner, sid)).status).toBe('failed');
  });

  it('never leaves containers without a record: removal during a change, answer lost by the server, site disconnected meanwhile', async () => {
    const real = agent.engineSvcApply.bind(agent), action = agent.engineSvcAction.bind(agent);
    const row = async (name: string) => (await ctx.db.query(`SELECT * FROM service_instances WHERE name=$1`, [name])).rows[0];
    try {
      // Removed while a change of address is on its way to the server.
      const sid = (await owner.call('POST', '/api/services', { catalog_id: 'mailpit', name: 'Racing', scope: 'client' })).body.id;
      await waitRunning(owner, sid);
      agent.engineSvcApply = async (s, spec) => { await new Promise((r) => setTimeout(r, 80)); return real(s, spec); };
      const change = owner.call('PUT', `/api/services/${sid}/domain`, { domain: 'racing.atelier.test' });
      await new Promise((r) => setTimeout(r, 40));
      expect((await owner.call('DELETE', `/api/services/${sid}`, { confirm: 'Racing' })).status).toBe(409);
      expect((await change).status).toBe(200);
      agent.engineSvcApply = real;
      // A site cannot leave while the containers are being created again with the list read before.
      expect((await owner.call('POST', `/api/services/${sid}/connections`, { environment_id: envId })).status).toBe(409);
      await waitRunning(owner, sid);
      expect((await owner.call('POST', `/api/services/${sid}/connections`, { environment_id: envId })).status).toBe(200);
      const cid = (await owner.call('GET', `/api/services/${sid}`)).body.connections[0].id;
      expect((await owner.call('POST', `/api/services/${sid}/actions`, { action: 'redeploy' })).status).toBe(200);
      expect((await owner.call('DELETE', `/api/services/${sid}/connections/${cid}`)).status).toBe(409);
      await waitRunning(owner, sid);
      expect((await owner.call('DELETE', `/api/services/${sid}/connections/${cid}`)).status).toBe(200);
      expect((await owner.call('GET', `/api/services/${sid}`)).body.status).toBe('running');
      // A removal the server refuses can be tried again.
      agent.engineSvcAction = async () => { throw new Error('volume in use'); };
      expect((await owner.call('DELETE', `/api/services/${sid}`, { confirm: 'Racing' })).status).toBe(502);
      expect((await row('Racing')).status).toBe('failed');
      agent.engineSvcAction = action;
      expect((await owner.call('DELETE', `/api/services/${sid}`, { confirm: 'Racing' })).status).toBe(200);

      // The server took the installation, its answer was lost.
      const purged: string[] = [];
      agent.engineSvcApply = async (s, spec) => { await real(s, spec); throw new Error('timeout'); };
      agent.engineSvcAction = async (s, x) => { if (x === 'purge') purged.push(s); return action(s, x); };
      expect((await owner.call('POST', '/api/services', { catalog_id: 'mailpit', name: 'Lost', domain: 'lost.atelier.test' })).status).toBe(502);
      expect(purged.length).toBe(1);
      expect(await row('Lost')).toBeUndefined();
      agent.engineSvcAction = async () => { throw new Error('timeout'); };
      expect((await owner.call('POST', '/api/services', { catalog_id: 'mailpit', name: 'Lost', domain: 'lost.atelier.test' })).status).toBe(502);
      expect((await row('Lost')).status).toBe('failed');
      agent.engineSvcApply = real; agent.engineSvcAction = action;
      expect((await other.call('POST', '/api/services', { catalog_id: 'mailpit', domain: 'lost.atelier.test' })).status).toBe(409);
      expect((await owner.call('DELETE', `/api/services/${(await row('Lost')).id}`, { confirm: 'Lost' })).status).toBe(200);
    } finally { agent.engineSvcApply = real; agent.engineSvcAction = action; }
  });

  it('a variable changed by hand stays when the service is disconnected', async () => {
    const r = await owner.call('POST', '/api/services', { catalog_id: 'valkey', name: 'Mine', connect_environment_id: envId });
    const key = r.body.connection.variables.find((k: string) => k.endsWith('REDIS_HOST'));
    await waitRunning(owner, r.body.id);
    await ctx.db.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`, [envId, JSON.stringify({ [key]: 'redis.elsewhere.test' })]);
    expect((await owner.call('DELETE', `/api/services/${r.body.id}`, { confirm: 'Mine' })).status).toBe(200);
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    expect(vars[key]).toBe('redis.elsewhere.test');
    for (const k of r.body.connection.variables) if (k !== key) expect(vars[k]).toBeUndefined();
    await ctx.db.query(`UPDATE environments SET env_vars = env_vars - $2::text WHERE id=$1`, [envId, key]);
  });

  it('redeploys the site once the service runs, without anyone looking', async () => {
    const before = await deployments(envId);
    const r = await owner.call('POST', '/api/services', { catalog_id: 'valkey', name: 'Late', connect_environment_id: envId });
    expect(r.status).toBe(200);
    expect(await deployments(envId)).toBe(before);
    for (let i = 0; i < 6; i++) await ctx.servicesTick();
    expect(await deployments(envId)).toBe(before + 1);
    await ctx.servicesTick();
    expect(await deployments(envId)).toBe(before + 1);
    expect((await owner.call('DELETE', `/api/services/${r.body.id}`, { confirm: 'Late' })).status).toBe(200);
  });

  it('leaves nothing behind when the server refuses the installation', async () => {
    const real = agent.engineSvcApply.bind(agent);
    agent.engineSvcApply = async () => { throw new Error('unknown method engineSvcApply'); };
    try {
      const vars = JSON.stringify((await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars);
      const r = await owner.call('POST', '/api/services', { catalog_id: 'meilisearch', name: 'Refused', connect_environment_id: envId });
      expect(r.status).toBe(502);
      expect(r.body.error).not.toMatch(/unknown method/);
      expect(JSON.stringify((await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars)).toBe(vars);
      expect((await ctx.db.query(`SELECT 1 FROM service_instances WHERE name='Refused'`)).rows).toEqual([]);
    } finally { agent.engineSvcApply = real; }
  });

  it('stops the services of a suspended customer and starts them again with it, not those already off', async () => {
    const list = async () => Object.fromEntries((await ctx.db.query(`SELECT slug, status FROM service_instances WHERE client_id=$1`, [clientId])).rows.map((x: any) => [x.slug, x.status]));
    const running = Object.entries(await list()).filter(([, s]) => s === 'running').map(([k]) => k);
    const off = running.pop()!;
    const offId = (await ctx.db.query(`SELECT id FROM service_instances WHERE slug=$1`, [off])).rows[0].id;
    expect((await owner.call('POST', `/api/services/${offId}/actions`, { action: 'stop' })).status).toBe(200);
    expect(running.length).toBeGreaterThan(0);
    // One marked as failed may still have its containers running.
    await ctx.db.query(`UPDATE service_instances SET status='failed' WHERE slug=$1`, [running[0]]);
    expect((await admin.call('POST', `/api/clients/${clientId}/status`, { status: 'suspended', reason: 'unpaid' })).status).toBe(200);
    await ctx.servicesTick();
    for (const s of running) expect(agent.services.get(s)!.state).toBe('exited');
    const id0 = (await ctx.db.query(`SELECT id FROM service_instances WHERE slug=$1`, [running[0]])).rows[0].id;
    expect((await admin.call('POST', `/api/services/${id0}/actions`, { action: 'start' })).status).toBe(409);
    expect((await admin.call('POST', `/api/clients/${clientId}/status`, { status: 'active', reason: 'paid' })).status).toBe(200);
    for (let i = 0; i < 6; i++) await ctx.servicesTick();
    for (const s of running) expect(agent.services.get(s)!.state).toBe('running');
    expect(agent.services.get(off)!.state).toBe('exited');
  });

  it('a site that changes customer takes its private services, never the shared ones', async () => {
    const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Moving', runtime_pack: 'php', mode: 'files' });
    const env = s.body.environment.id;
    const own = await owner.call('POST', '/api/services', { catalog_id: 'valkey', name: 'Follows', connect_environment_id: env });
    await waitRunning(owner, own.body.id);
    const shared = await owner.call('POST', '/api/services', { catalog_id: 'mailpit', scope: 'client', name: 'Stays' });
    await waitRunning(owner, shared.body.id);
    const c = await owner.call('POST', `/api/services/${shared.body.id}/connections`, { environment_id: env, redeploy: false });
    await idle(env);
    const move = () => admin.call('POST', `/api/sites/${s.body.site.id}/transfer`, { client_id: otherId, confirm: 'Moving' });
    const refused = await move();
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('Stays');
    const cid = (await owner.call('GET', `/api/services/${shared.body.id}`)).body.connections[0].id;
    expect(c.status).toBe(200);
    expect((await owner.call('DELETE', `/api/services/${shared.body.id}/connections/${cid}`)).status).toBe(200);
    await idle(env);
    expect((await move()).status).toBe(200);
    expect((await owner.call('GET', `/api/services/${own.body.id}`)).status).toBe(404);
    expect((await other.call('GET', `/api/services/${own.body.id}`)).body).toMatchObject({ can_manage: true });
  });

  it('a collaborator sees the services of the sites they may open, nothing else', async () => {
    const inv = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Collab', email: 'collab@atelier.test', client_role: 'collaborator' });
    expect(inv.status).toBe(200);
    const u = (await ctx.db.query(`SELECT id FROM users WHERE email='collab@atelier.test'`)).rows[0].id;
    const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Granted', runtime_pack: 'php', mode: 'files' });
    await ctx.db.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,'["view"]')`, [u, s.body.site.id]);
    const own = await owner.call('POST', '/api/services', { catalog_id: 'valkey', name: 'Visible', connect_environment_id: s.body.environment.id });
    await waitRunning(owner, own.body.id);
    const collab = actor();
    expect((await collab.login('collab@atelier.test', inv.body.initialPassword)).status).toBe(200);
    expect((await collab.call('GET', '/api/services')).body.services.map((x: any) => x.name)).toEqual(['Visible']);
    const hidden = (await ctx.db.query(`SELECT id FROM service_instances WHERE client_id=$1 AND id<>$2 AND scope='client' LIMIT 1`, [clientId, own.body.id])).rows[0].id;
    expect((await collab.call('GET', `/api/services/${hidden}`)).status).toBe(404);
    expect((await collab.call('GET', '/api/services/targets')).status).toBe(403);
    expect((await collab.call('GET', `/api/environments/${s.body.environment.id}/resources`)).body.available).toEqual([]);
    expect((await collab.call('GET', `/api/services/${own.body.id}`)).body.secrets).toEqual([]);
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

  it('lets phpMyAdmin load the theme from the panel: its own policy refuses other addresses', async () => {
    const entry = (await loadCatalog()).entries.find((e) => e.id === 'phpmyadmin')!;
    const app = buildSpec(templateOf(entry), {}, 'db.atelier.test', [], 'https://panel.example.com/').containers[0];
    expect(app.env!.NAVIRACK_PANEL_URL).toBe('https://panel.example.com');
    expect(Buffer.from(app.env!.PMA_USER_CONFIG_BASE64, 'base64').toString()).toContain("$cfg['CSPAllow'] = (string) getenv('NAVIRACK_PANEL_URL');");
  });
});
