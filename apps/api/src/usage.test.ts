import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { sampleUsage } from './services/usage.js';

const agent = new FakeAgent();
const mailer = new LogMailer();
let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
let env: any;
const drain = async () => { for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer, pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel'); // 5120 MB disk
  const c = await call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  env = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body.environment;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('ressources', () => {
  it('échantillonne CPU, mémoire et disque avec les limites du forfait', async () => {
    await sampleUsage(ctx, new Date());
    const u = (await call('GET', `/api/environments/${env.id}/usage`)).body;
    expect(u.current.cpu_pct).toBeGreaterThan(0);
    expect(u.current.mem_mb).toBeGreaterThan(0);
    expect(u.limits).toEqual({ cpu_pct: 50, mem_mb: 512, disk_mb: 5120 });
    expect((await call('GET', '/api/usage/top')).body[0].site).toBe('Blog');
  });

  it("un site arrêté ne consomme ni CPU ni mémoire (le disque reste)", async () => {
    await call('POST', `/api/environments/${env.id}/actions/stop`); await drain();
    await sampleUsage(ctx, new Date(Date.now() + 5 * 60_000));
    const u = (await call('GET', `/api/environments/${env.id}/usage`)).body;
    expect(u.current).toMatchObject({ cpu_pct: 0, mem_mb: 0 });
    expect(u.current.disk_mb).toBeGreaterThan(0);
    expect(u.history).toHaveLength(2);
  });

  it('prévient une fois par jour au-delà de 90 % du disque', async () => {
    agent.diskOverride.set(env.slug, 4800);
    const t = Date.now() + 10 * 60_000;
    await sampleUsage(ctx, new Date(t));
    await sampleUsage(ctx, new Date(t + 5 * 60_000));
    await flushOutbox(ctx.db, mailer);
    expect(mailer.sent.filter((m) => m.subject.startsWith('Espace disque presque plein'))).toHaveLength(1);
    await sampleUsage(ctx, new Date(t + 25 * 3600_000));
    await flushOutbox(ctx.db, mailer);
    expect(mailer.sent.filter((m) => m.subject.startsWith('Espace disque presque plein'))).toHaveLength(2);
  });
});
