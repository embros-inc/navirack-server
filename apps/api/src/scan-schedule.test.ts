import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { effectiveScanHours, scheduleScans } from './lib/scan-schedule.js';
import { applyRetention, rotationKeeps } from './services/backups.js';

const agent = new FakeAgent();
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
const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); };
let envA: number, envB: number;
const scanOps = async () => (await ctx.db.query(`SELECT payload FROM operations WHERE kind='scan-server' ORDER BY id`)).rows.map((r: any) => r.payload.envIds);

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  await owner.login('awa@kone.ci', c.body.initialPassword);
  envA = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  envB = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('scheduled antivirus scans', () => {
  it('the platform keeps at least one scan a day; only the owner changes it', async () => {
    expect((await admin.call('GET', '/api/security/scan-schedule')).body).toMatchObject({ hours: [3], clientsMayDisable: true });
    expect((await admin.call('PUT', '/api/security/scan-schedule', { hours: [], clientsMayDisable: true })).status).toBe(422);
    expect((await owner.call('PUT', '/api/security/scan-schedule', { hours: [1], clientsMayDisable: true })).status).toBe(403);
    expect((await admin.call('PUT', '/api/security/scan-schedule', { hours: [15, 3, 3], clientsMayDisable: true })).body).toMatchObject({ hours: [3, 15] });
  });

  it('a site follows the platform, sets its own hours (never none) or switches its scan off', async () => {
    expect((await owner.call('GET', `/api/environments/${envA}/scan-schedule`)).body).toMatchObject({ mode: 'default', effective_hours: [3, 15], may_disable: true });
    expect((await owner.call('PUT', `/api/environments/${envA}/scan-schedule`, { mode: 'custom', hours: [] })).status).toBe(422);
    expect((await owner.call('PUT', `/api/environments/${envA}/scan-schedule`, { mode: 'custom', hours: [22] })).body).toMatchObject({ mode: 'custom', effective_hours: [22] });
    expect((await owner.call('PUT', `/api/environments/${envB}/scan-schedule`, { mode: 'off' })).body).toMatchObject({ mode: 'off', effective_hours: null });
    expect(effectiveScanHours({ scan_mode: 'custom', scan_hours: [] }, { hours: [3], clientsMayDisable: true })).toEqual([3]);
  });

  it('queues one server-wide run per hour for the sites due, without retrying a failed run every tick', async () => {
    await ctx.db.query(`DELETE FROM operations WHERE kind='scan-server'`);
    expect(await scheduleScans(ctx.db, new Date(Date.UTC(2026, 11, 16, 3, 1)))).toBe(0); // A has its own hour, B is off
    expect(await scheduleScans(ctx.db, new Date(Date.UTC(2026, 11, 16, 22, 1)))).toBe(1);
    expect(await scanOps()).toEqual([[envA]]);
    await ctx.db.query(`UPDATE operations SET status='failed' WHERE kind='scan-server'`);
    expect(await scheduleScans(ctx.db, new Date(Date.UTC(2026, 11, 16, 22, 40)))).toBe(0);
    expect(await scheduleScans(ctx.db, new Date(Date.UTC(2026, 11, 17, 22, 0)))).toBe(1);
  });

  it('when clients may no longer switch it off, every site is scanned again', async () => {
    const r = await admin.call('PUT', '/api/security/scan-schedule', { hours: [3], clientsMayDisable: false });
    expect(r.body.reenabled).toBe(1);
    expect((await owner.call('GET', `/api/environments/${envB}/scan-schedule`)).body).toMatchObject({ mode: 'default', effective_hours: [3], may_disable: false });
    expect((await owner.call('PUT', `/api/environments/${envB}/scan-schedule`, { mode: 'off' })).status).toBe(403);
    expect((await admin.call('PUT', `/api/environments/${envB}/scan-schedule`, { mode: 'off' })).status).toBe(200);
  });
});

describe('local backups rotation', () => {
  it('keeps the latest of each day, week and month', () => {
    const list = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, created_at: new Date(Date.UTC(2026, 11, 16, 2) - (119 - i) * 86400_000) }));
    const keep = rotationKeeps(list, { daily: 7, weekly: 4, monthly: 3 });
    expect([...keep].length).toBeLessThanOrEqual(14);
    for (let id = 114; id <= 120; id++) expect(keep.has(id)).toBe(true);
    expect(keep.has(1)).toBe(false);
    expect(rotationKeeps(list.slice(0, 1), { daily: 1, weekly: 0, monthly: 0 })).toEqual(new Set([1]));
  });

  it('without a rotation chosen by an administrator, never removes a backup the plan still keeps', async () => {
    await ctx.db.query(`DELETE FROM backups WHERE environment_id=$1`, [envA]);
    for (let d = 1; d <= 60; d++) {
      await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, created_at, retain_until) VALUES ($1,'scheduled','succeeded',$2, now() - make_interval(days => $3::int), now() - make_interval(days => $3::int) + interval '30 days')`,
        [envA, `old-${d}`, d]);
    }
    await applyRetention(ctx, new Date());
    const left = (await ctx.db.query(`SELECT count(*) FILTER (WHERE retain_until > now())::int AS due, count(*)::int AS n FROM backups WHERE environment_id=$1 AND status='succeeded'`, [envA])).rows[0];
    expect(left.due).toBe(29);
    expect(left.n).toBeGreaterThanOrEqual(29);
    expect(left.n).toBeLessThan(40); // older ones follow the rotation
    await ctx.db.query(`DELETE FROM backups WHERE environment_id=$1`, [envA]);
  });

  it('applies on the server disk when no external storage is set, configurable by the owner', async () => {
    expect((await admin.call('GET', '/api/backup-rotation')).body).toMatchObject({ rotation: { daily: 7, weekly: 4, monthly: 3 }, default_storage: 'local' });
    expect((await admin.call('PUT', '/api/backup-rotation', { daily: 0, weekly: 0, monthly: 0 })).status).toBe(422);
    expect((await owner.call('PUT', '/api/backup-rotation', { daily: 2, weekly: 0, monthly: 0 })).status).toBe(403);
    expect((await admin.call('PUT', '/api/backup-rotation', { daily: 2, weekly: 0, monthly: 0 })).status).toBe(200);
    expect((await owner.call('GET', `/api/environments/${envA}/backup-settings`)).body).toMatchObject({ storage: 'local', rotation: { daily: 2 } });
    for (let d = 0; d < 5; d++) {
      await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, created_at, retain_until) VALUES ($1,'scheduled','succeeded',$2,$3, now() + interval '30 days')`,
        [envA, `snap-${d}`, new Date(Date.UTC(2026, 11, 10 + d, 2)).toISOString()]);
    }
    await applyRetention(ctx, new Date());
    const rows = (await ctx.db.query(`SELECT status FROM backups WHERE environment_id=$1 AND kind='scheduled' ORDER BY created_at`, [envA])).rows;
    expect(rows.map((r: any) => r.status)).toEqual(['expired', 'expired', 'expired', 'succeeded', 'succeeded']);
  });
});
