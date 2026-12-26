import { CLOUDFLARE_RANGES } from './lib/client-ip.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { buildArtifacts, defaults, planBounds, validateSettings, type PlanLimits } from './packs.js';

let app: any, ctx: any, base = '', admin = '', owner = '', localId = 0;
async function login(email: string, password: string) {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie')!]).map((c) => c.split(';')[0]).join('; ');
}
const api = async (cookie: string, method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), origin: base }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  admin = await login('admin@navirack.test', 'admin-password-123');
  const plan = (await api(admin, 'GET', '/api/plans')).body[0];
  const c = await api(admin, 'POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  owner = await login('awa@kone.ci', c.body.initialPassword);
  localId = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('capacity of a server', () => {
  it('is read by staff, never by customers', async () => {
    expect((await api(owner, 'GET', `/api/servers/${localId}/capacity`)).status).toBe(403);
    expect((await api(owner, 'PUT', `/api/servers/${localId}/capacity`, {})).status).toBe(403);
    const r = await api(admin, 'GET', `/api/servers/${localId}/capacity`);
    expect(r.status).toBe(200);
    expect(r.body.values).toEqual(r.body.auto);
  });

  it('the owner sets a value, then goes back to automatic; the change is recorded', async () => {
    const r = await api(admin, 'PUT', `/api/servers/${localId}/capacity`, { proxyMemoryMb: 4096, addressConns: -1, trustedAddresses: ['203.0.113.0/24'] });
    expect(r.status).toBe(200);
    expect(r.body.values).toMatchObject({ proxyMemoryMb: 4096, addressConns: -1, dbMemoryMb: 2048 });
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='server.capacity_updated'`)).rows[0].n).toBe(1);
    expect((await api(admin, 'PUT', `/api/servers/${localId}/capacity`, {})).body.values.proxyMemoryMb).toBe(2048);
  });

  it('refuses what the server cannot give, in the reader\'s language, and unknown keys', async () => {
    const r = await api(admin, 'PUT', `/api/servers/${localId}/capacity`, { proxyMemoryMb: 99999 });
    expect(r.status).toBe(422);
    expect(r.body.error).toContain('8192');
    expect((await api(admin, 'PUT', `/api/servers/${localId}/capacity`, { trustedAddresses: ['1.2.3.4; drop'] })).status).toBe(422);
    expect((await api(admin, 'PUT', `/api/servers/${localId}/capacity`, { whatever: 1 })).status).toBe(422);
  });
});

describe('page cache of WordPress', () => {
  const plan = { cpu_limit: 1, memory_mb: 1024, php_memory_max: '512M' } as PlanLimits;
  const php = () => ctx.packs.get('php')!;
  const site = (variant: string, settings = {}) => buildArtifacts(php(), plan, { runtime_branch: '8.4', runtime_variant: variant, version_policy: 'auto_patch', settings, env_vars: {} } as any);
  it('is off unless chosen, and on for a new WordPress site', () => {
    expect(defaults(php(), plan)['wordpress.page_cache']).toBe(false);
    expect(php().presets!.wordpress!.settings['wordpress.page_cache']).toBe(true);
    for (const v of ['apache', 'fpm', 'ols']) expect(site(v).dockerfile).not.toContain('page_cache');
  });
  it('comes with its script in the same image', () => {
    for (const v of ['apache', 'fpm', 'ols']) {
      const a = site(v, { 'wordpress.page_cache': true, 'wordpress.page_cache_minutes': 30 });
      expect(a.dockerfile).toContain('navirack.page_cache_minutes = 30\\n');
      expect(a.dockerfile.indexOf('COPY navirack/')).toBeLessThan(a.dockerfile.indexOf('auto_prepend_file'));
      expect(a.files!.find((f) => f.path === 'navirack/prepend/page-cache.php')!.content).toContain('final class NavirackPageCache');
    }
  });
});

describe("the visitor's address behind Cloudflare", () => {
  it('is worked out in every PHP image, from the same ranges as the panel', () => {
    const php = ctx.packs.get('php')!;
    for (const v of ['apache', 'fpm', 'ols']) {
      const a = buildArtifacts(php, { cpu_limit: 1, memory_mb: 1024, php_memory_max: '512M' } as PlanLimits, { runtime_branch: '8.4', runtime_variant: v, version_policy: 'auto_patch', settings: {}, env_vars: {} } as any);
      expect(a.dockerfile).toContain('auto_prepend_file = /usr/local/navirack/prepend/prepend.php\\n');
      const src = a.files!.find((f) => f.path === 'navirack/prepend/prepend.php')!.content;
      expect([...src.matchAll(/'([0-9a-f.:]+\/\d+)'/g)].map((m) => m[1])).toEqual(CLOUDFLARE_RANGES);
    }
  });
});

describe("Navirack's own services", () => {
  it('may be given more memory, never less than they need', async () => {
    const r = await api(admin, 'PUT', `/api/servers/${localId}/capacity`, { services: { mail: 2048 } });
    expect(r.body.services.find((x: any) => x.key === 'mail')).toMatchObject({ valueMb: 2048, autoMb: 1024 });
    expect((await api(admin, 'PUT', `/api/servers/${localId}/capacity`, { services: { mail: 100 } })).status).toBe(422);
    expect((await api(admin, 'PUT', `/api/servers/${localId}/capacity`, {})).body.services.find((x: any) => x.key === 'mail').valueMb).toBe(1024);
  });
});

describe('processes of a PHP site follow its plan', () => {
  const plan = (cpu_limit: number, memory_mb: number) => ({ cpu_limit, memory_mb, php_memory_max: '256M' }) as PlanLimits;
  const php = () => ctx.packs.get('php')!;
  const site = (p: PlanLimits, variant: string, settings = {}) => buildArtifacts(php(), p, { runtime_branch: '8.4', runtime_variant: variant, version_policy: 'auto_patch', settings, env_vars: {} } as any);

  it('memory decides the number of PHP processes, without a fixed maximum', () => {
    expect(defaults(php(), plan(0.5, 512))['runtime.workers']).toBe(8);
    expect(defaults(php(), plan(16, 65536))['runtime.workers']).toBe(1024);
    expect(planBounds(plan(0.5, 128)).php_workers).toBe(2);
    expect(validateSettings(php(), plan(16, 65536), 'technician', { 'runtime.workers': 3000 })).toEqual({ 'runtime.workers': 3000 });
    expect(() => validateSettings(php(), plan(0.5, 512), 'technician', { 'runtime.workers': 64 })).toThrow();
  });

  it('each web server gets it', () => {
    const file = (a: any, name: string) => a.files.find((f: any) => f.path.endsWith(name)).content as string;
    expect(site(plan(0.5, 512), 'apache').dockerfile).toContain('MaxRequestWorkers 20\\n');
    expect(site(plan(8, 16384), 'apache').dockerfile).toContain('ServerLimit 640\\nMaxRequestWorkers 640\\n');
    const fpm = site(plan(4, 8192), 'fpm');
    expect(file(fpm, 'zz-navirack.conf')).toContain('pm.max_children = 128');
    expect(file(fpm, 'nginx.conf')).toContain('worker_processes 4;');
    expect(file(site(plan(4, 8192), 'ols'), 'httpd_config.conf')).toContain('PHP_LSAPI_CHILDREN=128');
    // A value kept from a larger plan is capped by the present one.
    expect(file(site(plan(0.5, 512), 'fpm', { 'runtime.workers': 500 }), 'zz-navirack.conf')).toContain('pm.max_children = 32');
    // PHP-FPM does not start with more spare processes than processes (smallest plan).
    expect(file(site(plan(0.25, 128), 'fpm'), 'zz-navirack.conf')).toMatch(/max_children = 2\n[\s\S]*max_spare_servers = 2\n/);
    for (const v of ['apache', 'fpm', 'ols']) { const a = site(plan(1, 1024), v); expect(a.dockerfile + (a.files ?? []).map((f: any) => f.content).join('')).not.toContain('{{'); }
  });
});
