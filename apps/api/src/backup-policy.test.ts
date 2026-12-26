import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { enqueue, workOnce } from './services/operations.js';
import { applyRetention, scheduleBackups } from './services/backups.js';
import { getBackupPolicy } from './services/backup-policy.js';
import { schedulePanelBackup } from './services/panel-backup.js';
import { scheduleDrills, scheduleIntegrity } from './services/backup-verify.js';
import { applyCommand } from './services/cloud-link.js';
import { buildCloudReport } from './services/cloud-report.js';
import { securityAdvice } from './services/security-advisor.js';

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
const at = (day: number, hour: number) => new Date(Date.UTC(2031, 0, day, hour, 5));
const put = (body: unknown) => admin.call('PUT', '/api/backup-policy', body);
let envA: number, envB: number, planMax: number;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  planMax = plan.backups_per_day_max;
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  await owner.login('awa@kone.ci', c.body.initialPassword);
  envA = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  envB = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('general switch of the automatic backups', () => {
  it('is on by default, readable by the team and changed by the platform owner only', async () => {
    expect((await admin.call('GET', '/api/backup-policy')).body).toMatchObject({ enabled: true, resumeAt: null, hours: [2], clientsMayDisable: false, environments: { total: 2, default: 2, custom: 0, off: 0 } });
    expect((await owner.call('GET', '/api/backup-policy')).status).toBe(403);
    expect((await owner.call('PUT', '/api/backup-policy', { enabled: false })).status).toBe(403);
    expect((await put({ hours: [] })).status).toBe(422);
    expect((await put({ enabled: false, resumeAt: '2020-01-01T00:00:00Z' })).status).toBe(422);
  });

  it('sites without hours of their own follow the platform hours, within their plan', async () => {
    expect((await put({ hours: [14, 5] })).body.policy.hours).toEqual([5, 14]);
    expect(await scheduleBackups(ctx, at(1, 2), enqueue)).toBe(0);
    expect(await scheduleBackups(ctx, at(1, 5), enqueue)).toBe(2);
    expect(await scheduleBackups(ctx, at(1, 5), enqueue)).toBe(0);
    await drain();
    await put({ hours: Array.from({ length: 24 }, (_, h) => h) });
    expect((await owner.call('GET', `/api/environments/${envA}/backup-settings`)).body.hours).toHaveLength(planMax);
    await put({ hours: [5] });
  });

  it('off: no scheduled backup, panel backup, restore test or integrity check starts; what waits is cancelled', async () => {
    expect(await scheduleBackups(ctx, at(2, 5), enqueue)).toBe(2); // still waiting in the queue
    const r = await put({ enabled: false });
    expect(r.body).toMatchObject({ policy: { enabled: false, resumeAt: null }, cancelled: 2 });
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM backups WHERE status='queued'`)).rows[0].n).toBe(0);
    await drain();
    expect(await scheduleBackups(ctx, at(3, 5), enqueue)).toBe(0);
    expect(await schedulePanelBackup(ctx, at(3, 2))).toBeNull();
    expect(await scheduleDrills(ctx, at(3, 4))).toBe(0);
    expect(await scheduleIntegrity(ctx)).toBe(0);
    expect((await securityAdvice(ctx)).checks.find((c) => c.id === 'backups-automatic')?.status).toBe('fail');
    expect((await buildCloudReport(ctx)).backups).toMatchObject({ automatic: false, resume_at: null });
    expect((await owner.call('GET', `/api/environments/${envA}/backup-settings`)).body.platform_enabled).toBe(false);
  });

  it('off: a backup by hand still works, and the latest backup of each site never expires', async () => {
    const before = (await ctx.db.query(`SELECT max(id) AS id FROM backups WHERE environment_id=$1`, [envB])).rows[0].id;
    const b = await owner.call('POST', `/api/environments/${envA}/backups`, {});
    expect(b.status).toBe(200);
    await drain();
    await ctx.db.query(`UPDATE backups SET retain_until='2031-01-05', target_id=NULL, kind='manual' WHERE status='succeeded'`);
    await applyRetention(ctx, at(20, 1));
    const left = (await ctx.db.query(`SELECT id FROM backups WHERE status='succeeded' ORDER BY id`)).rows.map((x: any) => x.id);
    expect(left).toEqual([before, b.body.id]);
    // Nor once they are on again: it goes only when a newer one replaces it.
    await put({ enabled: true });
    await applyRetention(ctx, at(20, 2));
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM backups WHERE status='succeeded'`)).rows[0].n).toBe(2);
  });

  it('off until a date: everything comes back by itself', async () => {
    await put({ enabled: false, resumeAt: '2031-02-02T00:00:00Z' });
    expect(await scheduleBackups(ctx, new Date('2031-02-01T05:05:00Z'), enqueue)).toBe(0);
    expect(await getBackupPolicy(ctx.db, new Date('2031-02-02T00:00:00Z'))).toMatchObject({ enabled: true, resumeAt: null });
    expect(await scheduleBackups(ctx, new Date('2031-02-02T05:05:00Z'), enqueue)).toBe(2);
    await put({ enabled: true });
    await drain();
    const log = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'backup.automatic%' ORDER BY id`)).rows.map((x: any) => x.action);
    expect(log).toEqual(['backup.automatic_off', 'backup.automatic_on', 'backup.automatic_off', 'backup.automatic_on']);
  });

  it('Navirack Cloud can switch it too', async () => {
    const order = (payload: any) => applyCommand(ctx, { id: 1, kind: 'backups', payload, created_at: '' });
    expect(await order({ enabled: false })).toMatchObject({ ok: true });
    expect((await getBackupPolicy(ctx.db)).enabled).toBe(false);
    expect(await order({})).toMatchObject({ ok: false });
    expect(await order({ enabled: true })).toMatchObject({ ok: true });
    expect((await getBackupPolicy(ctx.db)).enabled).toBe(true);
  });
});

describe('automatic backups of one site', () => {
  const url = () => `/api/environments/${envA}/backup-settings`;
  it('the team switches them off, a customer only when the host allows it', async () => {
    expect((await owner.call('PUT', url(), { mode: 'off', keep_last: null })).status).toBe(403);
    await put({ clientsMayDisable: true });
    expect((await owner.call('PUT', url(), { mode: 'custom', hours: [9], keep_last: null })).body).toMatchObject({ mode: 'custom', hours: [9] });
    expect((await owner.call('PUT', url(), { mode: 'off', keep_last: null })).body).toMatchObject({ mode: 'off', hours: [9], may_disable: true });
    expect(await scheduleBackups(ctx, new Date('2031-03-01T09:05:00Z'), enqueue)).toBe(0);
    expect(await scheduleBackups(ctx, new Date('2031-03-01T05:05:00Z'), enqueue)).toBe(1); // the other site
    expect((await admin.call('GET', '/api/backup-policy')).body.environments).toMatchObject({ off: 1, default: 1 });
    expect((await owner.call('PUT', url(), { mode: 'default', keep_last: null })).body).toMatchObject({ mode: 'default', hours: [5] });
  });
  it('callers written before the switch keep working: hours alone are the site\'s own', async () => {
    expect((await owner.call('PUT', url(), { hours: [3], keep_last: 5 })).body).toMatchObject({ mode: 'custom', hours: [3], keep_last: 5 });
    expect((await owner.call('PUT', url(), { keep_last: null })).status).toBe(422);
  });
});
