import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { imageRegistry, normalizeRegistryHost } from './lib/image-ref.js';

// Private container registries (schema 48): per-client or team credentials for the images a build pulls.
describe('registry hosts', () => {
  it('reads the registry of an image like Docker does', () => {
    expect(imageRegistry('nginx:1.29')).toBe('docker.io');
    expect(imageRegistry('agence/app:2')).toBe('docker.io');
    expect(imageRegistry('ghcr.io/agence/app:2')).toBe('ghcr.io');
    expect(imageRegistry('registry.agence.ci:5000/app')).toBe('registry.agence.ci:5000');
    expect(imageRegistry('localhost/app')).toBe('localhost');
  });
  it('normalises what users type, refuses paths and options', () => {
    expect(normalizeRegistryHost('https://GHCR.io/')).toBe('ghcr.io');
    expect(normalizeRegistryHost('https://index.docker.io/v1/')).toBe('docker.io');
    expect(normalizeRegistryHost('registry.agence.ci:5000')).toBe('registry.agence.ci:5000');
    for (const bad of ['ghcr.io/team', '-x.io', 'a b', 'ghcr.io?x=1']) expect(normalizeRegistryHost(bad), bad).toBeNull();
  });
});

let app: any, ctx: any, orch: FakeOrchestrator;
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
const specOf = (slug: string) => [...orch.deployments.values()].map((d) => d.spec).filter((s) => s?.environmentSlug === slug).at(-1);

beforeAll(async () => {
  orch = new FakeOrchestrator();
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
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

describe('registry accesses', () => {
  let ghcr: any;
  it('a client stores an access: the password is never returned nor kept in clear', async () => {
    const r = await alpha.call('POST', '/api/registry-credentials', { name: 'GitHub', host: 'https://ghcr.io', username: 'alpha-bot', password: 'ghp_registry_secret_123' });
    expect(r.status).toBe(200);
    ghcr = r.body;
    expect(ghcr).toMatchObject({ host: 'ghcr.io', username: 'alpha-bot', client_id: ids.a });
    expect(JSON.stringify(ghcr)).not.toContain('ghp_registry_secret_123');
    const raw = (await ctx.db.query(`SELECT secret_enc FROM registry_credentials WHERE id=$1`, [ghcr.id])).rows[0].secret_enc;
    expect(raw).not.toContain('ghp_registry_secret_123');
    expect((await alpha.call('GET', '/api/registry-credentials')).body.map((x: any) => x.id)).toEqual([ghcr.id]);
    expect((await beta.call('GET', '/api/registry-credentials')).body).toEqual([]);
    const audit = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='registry_credential.created'`)).rows;
    expect(JSON.stringify(audit)).not.toContain('ghp_registry_secret_123');
  });

  it('refuses bad addresses and credentials that could break the Docker configuration', async () => {
    expect((await alpha.call('POST', '/api/registry-credentials', { name: 'x', host: 'ghcr.io/team', username: 'u', password: 'p' })).status).toBe(422);
    expect((await alpha.call('POST', '/api/registry-credentials', { name: 'x', host: 'ghcr.io', username: 'a:b', password: 'p' })).status).toBe(422);
    expect((await alpha.call('POST', '/api/registry-credentials', { name: 'x', host: 'ghcr.io', username: 'u', password: 'p\nq' })).status).toBe(422);
  });

  it('a private image pulls with the access, which goes to the build only', async () => {
    const r = await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Erp', runtime_pack: 'node', mode: 'files', build_mode: 'image', source_image: 'ghcr.io/alpha/erp:3.2.0', app_port: 8069, registry_credential_id: ghcr.id });
    expect(r.status).toBe(200);
    await drain();
    expect(specOf(r.body.environment.slug)?.registries).toEqual([{ host: 'ghcr.io', username: 'alpha-bot', password: 'ghp_registry_secret_123' }]);
    const logs = (await ctx.db.query(`SELECT line FROM deployment_logs`)).rows.map((x: any) => x.line).join('\n');
    expect(logs).not.toContain('ghp_registry_secret_123');
    expect((await alpha.call('DELETE', `/api/registry-credentials/${ghcr.id}`)).status).toBe(409);
  });

  it('an access is checked against the image registry, the owner and the build mode', async () => {
    const base = { client_id: ids.a, runtime_pack: 'node', mode: 'files', build_mode: 'image', app_port: 3000, registry_credential_id: ghcr.id };
    expect((await alpha.call('POST', '/api/sites', { ...base, name: 'Hub', source_image: 'alpha/app:1' })).status).toBe(422);
    expect((await beta.call('POST', '/api/sites', { ...base, client_id: ids.b, name: 'Steal', source_image: 'ghcr.io/alpha/erp:3.2.0' })).status).toBe(404);
    expect((await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Static', runtime_pack: 'static', mode: 'files', registry_credential_id: ghcr.id })).status).toBe(422);
  });

  it('team accesses stay with the team: a client cannot pull with them', async () => {
    const team = (await admin.call('POST', '/api/registry-credentials', { name: 'Interne', host: 'registry.navirack.test', username: 'ops', password: 'team-secret-456' })).body;
    expect(team.client_id).toBeNull();
    expect((await alpha.call('POST', '/api/sites', { client_id: ids.a, name: 'Sneak', runtime_pack: 'node', mode: 'files', build_mode: 'image', source_image: 'registry.navirack.test/base:1', app_port: 80, registry_credential_id: team.id })).status).toBe(404);
    expect((await alpha.call('DELETE', `/api/registry-credentials/${team.id}`)).status).toBe(404);
    const site = await admin.call('POST', '/api/sites', { client_id: ids.a, name: 'Managed', runtime_pack: 'node', mode: 'files', build_mode: 'image', source_image: 'registry.navirack.test/base:1', app_port: 80, registry_credential_id: team.id });
    expect(site.status).toBe(200);
    expect((await admin.call('DELETE', `/api/registry-credentials/${team.id}`)).status).toBe(409);
  });

  it('changing the image keeps the access consistent', async () => {
    const env = (await alpha.call('GET', '/api/sites')).body.find((s: any) => s.name === 'Erp');
    const envId = (await alpha.call('GET', `/api/sites/${env.id}`)).body.environments[0].id;
    expect((await alpha.call('PATCH', `/api/environments/${envId}`, { source_image: 'ghcr.io/alpha/erp:3.3.0' })).status).toBe(200);
    expect((await alpha.call('PATCH', `/api/environments/${envId}`, { source_image: 'alpha/erp:3.3.0' })).status).toBe(422);
    expect((await alpha.call('PATCH', `/api/environments/${envId}`, { registry_credential_id: null, source_image: 'alpha/erp:3.3.0' })).status).toBe(200);
  });
});
