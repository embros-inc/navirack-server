import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { getResources, RESOURCE_DEFAULTS, sanitizeResources } from './lib/resources.js';
import { schedulerTick } from './services/automation.js';
import { enqueue, workOnce } from './services/operations.js';

let app: any, ctx: any;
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
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('resource settings', () => {
  it('falls back to the default for every missing or out-of-bounds value', () => {
    expect(sanitizeResources(null)).toEqual(RESOURCE_DEFAULTS);
    const s = sanitizeResources({ uptimeMin: 15, heavyConcurrency: 999, workerIntervalMs: 'fast', workerIdleMaxMs: 500 });
    expect(s.uptimeMin).toBe(15);
    expect(s.heavyConcurrency).toBe(RESOURCE_DEFAULTS.heavyConcurrency);
    expect(s.workerIntervalMs).toBe(1000);
    expect(s.workerIdleMaxMs).toBe(RESOURCE_DEFAULTS.workerIdleMaxMs);
  });

  it('the owner reads and changes them; clients cannot; bad values are refused with the field named', async () => {
    const r = await admin.call('GET', '/api/server/resources');
    expect(r.status).toBe(200);
    expect(r.body.settings).toEqual(RESOURCE_DEFAULTS);
    expect((await owner.call('GET', '/api/server/resources')).status).toBe(403);
    expect((await owner.call('PUT', '/api/server/resources', { uptimeMin: 10 })).status).toBe(403);

    const bad = await admin.call('PUT', '/api/server/resources', { uptimeMin: -1, nope: 1 });
    expect(bad.status).toBe(422);
    expect(bad.body.details.map((d: any) => d.path).sort()).toEqual(['nope', 'uptimeMin']);

    const ok = await admin.call('PUT', '/api/server/resources', { uptimeMin: 15, heavyConcurrency: 2, deferWhenBusy: false });
    expect(ok.status).toBe(200);
    expect(ok.body.settings).toMatchObject({ uptimeMin: 15, heavyConcurrency: 2, deferWhenBusy: false, hostSampleMin: 1 });
    expect(await getResources(ctx.db)).toMatchObject({ uptimeMin: 15, heavyConcurrency: 2 });
    const audit = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='server.resources_updated'`)).rows;
    expect(audit).toHaveLength(1);
    const { changes, ...changed } = audit[0].details;
    expect(changed).toEqual({ uptimeMin: 15, heavyConcurrency: 2, deferWhenBusy: false });
    expect(changes.map((c: any) => c.path)).toEqual(['deferWhenBusy', 'heavyConcurrency', 'uptimeMin']);
    expect(changes.find((c: any) => c.path === 'uptimeMin').after).toBe(15);
  });

  it('the scheduler follows the configured intervals', async () => {
    await admin.call('PUT', '/api/server/resources', { uptimeMin: 30, hostSampleMin: 10 });
    const t0 = new Date('2026-12-12T10:00:00Z');
    expect(await schedulerTick(ctx, t0)).toEqual(expect.arrayContaining(['uptime', 'host-sample']));
    const ran = await schedulerTick(ctx, new Date(t0.getTime() + 6 * 60_000));
    // The uptime job is looked at every minute; each environment is then checked at its own interval
    // (uptimeMin by default, see monitoring.test.ts).
    expect(ran).toContain('uptime');
    expect(ran).not.toContain('host-sample');
    expect(await schedulerTick(ctx, new Date(t0.getTime() + 11 * 60_000))).toContain('host-sample');
    expect(await schedulerTick(ctx, new Date(t0.getTime() + 31 * 60_000))).toContain('uptime');
  });

  it('heavy jobs start only within the configured number at once', async () => {
    const mk = async (name: string) => (await owner.call('POST', '/api/sites', { client_id: (await owner.call('GET', '/api/me')).body.clientId, name, runtime_pack: 'php', mode: 'files' })).body.environment.id;
    const [e1, e2] = [await mk('Alpha'), await mk('Beta')];
    await ctx.db.query(`DELETE FROM operations`);
    const busy = await enqueue(ctx.db, e1, 'backup' as any, {}, 1);
    await ctx.db.query(`UPDATE operations SET status='running' WHERE id=$1`, [busy.id]);
    const next = await enqueue(ctx.db, e2, 'backup' as any, {}, 1);
    await admin.call('PUT', '/api/server/resources', { heavyConcurrency: 1 });
    await workOnce(ctx);
    expect((await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [next.id])).rows[0].status).toBe('queued');
    await admin.call('PUT', '/api/server/resources', { heavyConcurrency: 2 });
    await workOnce(ctx);
    expect((await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [next.id])).rows[0].status).not.toBe('queued');
  });
});
