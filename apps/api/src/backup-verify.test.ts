import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { scheduleDrills, scheduleIntegrity } from './services/backup-verify.js';

const agent = new FakeAgent();
let app: any, ctx: any, envId = 0, otherEnv = 0;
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
const admin = actor(), owner = actor(), other = actor();
const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); };
const backupNow = async (who: any, env: number) => { const id = (await who.call('POST', `/api/environments/${env}/backups`, {})).body.id; await drain(); return id as number; };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  for (const [n, e, who] of [['Kouadio', 'awa@kouadio.ci', owner], ['Bamba', 'moussa@bamba.ci', other]] as const) {
    const c = await admin.call('POST', '/api/clients', { name: n, plan_id: plan.id, owner: { name: n, email: e } });
    await who.login(e, c.body.initialPassword);
    const id = (await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
    if (n === 'Kouadio') envId = id; else otherEnv = id;
  }
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('incremental backups', () => {
  it('records what each backup really stored: the first one in full, the next ones only the changes', async () => {
    const first = await backupNow(owner, envId);
    const second = await backupNow(owner, envId);
    const rows = (await ctx.db.query(`SELECT id, size_bytes, added_bytes FROM backups WHERE id = ANY($1) ORDER BY id`, [[first, second]])).rows;
    expect(Number(rows[0].added_bytes)).toBeGreaterThan(Number(rows[1].added_bytes));
    expect(Number(rows[1].added_bytes)).toBeLessThan(Number(rows[1].size_bytes) / 10);
  });
});

describe('restore drills', () => {
  it('on demand: restored aside, result kept on the backup and in the journal; another client cannot', async () => {
    const id = await backupNow(owner, envId);
    expect((await other.call('POST', `/api/backups/${id}/verify`)).status).toBe(404);
    const r = await owner.call('POST', `/api/backups/${id}/verify`);
    expect(r.status).toBe(200);
    expect((await owner.call('POST', `/api/backups/${id}/verify`)).status).toBe(409); // one at a time per site
    await drain();
    const b = (await ctx.db.query(`SELECT verify_status, verified_at, verify_detail FROM backups WHERE id=$1`, [id])).rows[0];
    expect(b.verify_status).toBe('ok');
    expect(b.verify_detail.files).toBeGreaterThan(0);
    expect(agent.verified.at(-1)?.ref).toBeTruthy();
    const list = (await owner.call('GET', `/api/environments/${envId}/backups`)).body;
    expect(list.find((x: any) => x.id === id).verify_status).toBe('ok');
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='backup.verified' AND environment_id=$1`, [envId])).rows.length).toBe(1);
  });
  it('a failed drill is marked, journaled for the site and mailed to the team', async () => {
    const id = await backupNow(owner, envId);
    agent.failVerify = 'database dump is incomplete (no end marker)';
    await owner.call('POST', `/api/backups/${id}/verify`);
    await drain();
    const b = (await ctx.db.query(`SELECT verify_status, verify_detail FROM backups WHERE id=$1`, [id])).rows[0];
    expect(b).toMatchObject({ verify_status: 'failed', verify_detail: { error: 'database dump is incomplete (no end marker)' } });
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='backup.verify_failed' AND environment_id=$1`, [envId])).rows.length).toBe(1);
    expect((await ctx.db.query(`SELECT 1 FROM mail_outbox WHERE to_address='admin@navirack.test' AND template='backup.failed'`)).rows.length).toBeGreaterThan(0);
    const page = (await admin.call('GET', '/api/backup-verify')).body;
    expect(page.failures.map((f: any) => f.id)).toContain(id);
  });
  it('nightly: only at the chosen hour, latest backup of each site, those never verified first, at most perNight', async () => {
    await backupNow(other, otherEnv);
    const settings = (await admin.call('PUT', '/api/backup-verify', { hour: 3, perNight: 1 })).body.settings;
    expect(settings).toMatchObject({ hour: 3, perNight: 1, enabled: true });
    expect(await scheduleDrills(ctx, new Date('2030-01-01T02:00:00Z'))).toBe(0);
    expect(await scheduleDrills(ctx, new Date('2030-01-01T03:10:00Z'))).toBe(1);
    const op = (await ctx.db.query(`SELECT environment_id, payload FROM operations WHERE kind='backup-verify' AND status='queued'`)).rows;
    expect(op).toHaveLength(1);
    expect(op[0].environment_id).toBe(otherEnv); // never verified: first
    const latest = (await ctx.db.query(`SELECT max(id) AS id FROM backups WHERE environment_id=$1 AND status='succeeded'`, [otherEnv])).rows[0].id;
    expect(op[0].payload.backupId).toBe(latest);
    await drain();
    expect(await scheduleDrills(ctx, new Date('2030-01-01T03:20:00Z'))).toBe(1); // the other site now
    await drain();
    await admin.call('PUT', '/api/backup-verify', { enabled: false });
    expect(await scheduleDrills(ctx, new Date('2030-01-02T03:10:00Z'))).toBe(0);
    await admin.call('PUT', '/api/backup-verify', { enabled: true, perNight: 20 });
  });
  it('settings: staff read, only the owner changes them, bad values refused', async () => {
    expect((await owner.call('GET', '/api/backup-verify')).status).toBe(403);
    expect((await owner.call('PUT', '/api/backup-verify', { hour: 2 })).status).toBe(403);
    expect((await admin.call('PUT', '/api/backup-verify', { hour: 24 })).status).toBe(422);
    expect((await admin.call('PUT', '/api/backup-verify', { integritySubset: 101 })).status).toBe(422);
  });
});

describe('integrity of the destinations', () => {
  it('checks every destination and the built-in repository; a damaged one is reported', async () => {
    const r = await admin.call('POST', '/api/backup-verify/integrity');
    expect(r.status).toBe(200);
    await drain();
    expect(agent.repoChecks.at(-1)).toMatchObject({ subset: 5 });
    expect((await admin.call('GET', '/api/backup-verify')).body.builtin_integrity).toMatchObject({ ok: true });
    agent.failRepoCheck = true;
    expect(await scheduleIntegrity(ctx)).toBe(1);
    await drain();
    expect((await admin.call('GET', '/api/backup-verify')).body.builtin_integrity).toMatchObject({ ok: false });
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='backup.integrity_failed'`)).rows.length).toBe(1);
    agent.failRepoCheck = false;
    expect((await owner.call('POST', '/api/backup-verify/integrity')).status).toBe(403);
  });
});
