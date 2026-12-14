import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { schedulerTick } from './services/automation.js';
import { saveResources } from './lib/resources.js';
import { describeCron, minIntervalMinutes, nextRun, parseCron } from './lib/cron.js';

const agent = new FakeAgent();
const mailer = new LogMailer();
let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
let envId: number, envSlug: string;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer, pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  // The scheduler queues an automatic backup that waits while the host is busy (real load of the machine running
  // the tests). On a loaded CI runner it would hold this site's queue and the stop action behind it.
  await saveResources(ctx.db, { deferWhenBusy: false });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  const c = await call('POST', '/api/clients', { name: 'Agence', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@agence.test' } });
  const s = await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  envId = s.body.environment.id; envSlug = s.body.environment.slug;
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  await call('PATCH', `/api/environments/${envId}/variables`, { set: { API_TOKEN: 'tok-tres-secret' } });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('expressions cron', () => {
  it('computes the next run', () => {
    const t = new Date('2026-11-28T10:07:30Z');
    expect(nextRun('*/15 * * * *', t).toISOString()).toBe('2026-11-28T10:15:00.000Z');
    expect(nextRun('0 3 * * *', t).toISOString()).toBe('2026-11-29T03:00:00.000Z');
    expect(nextRun('30 8 * * 1', t).toISOString()).toBe('2026-11-30T08:30:00.000Z'); // Monday
    expect(nextRun('0 0 1 * *', t).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(nextRun('0 12 * * 7', t).toISOString()).toBe('2026-11-29T12:00:00.000Z'); // 7 = Sunday
    expect(nextRun('0 9 1-7 * 1', t).toISOString()).toBe('2026-11-30T09:00:00.000Z'); // dom OR dow
  });
  it('rejects invalid expressions and measures the minimum interval', () => {
    expect(() => parseCron('* * *')).toThrow();
    expect(() => parseCron('61 * * * *')).toThrow(/minute/);
    expect(() => parseCron('*/0 * * * *')).toThrow();
    expect(minIntervalMinutes('*/5 * * * *')).toBe(5);
    expect(minIntervalMinutes('0,2 * * * *')).toBe(2);
    expect(minIntervalMinutes('0 3 * * *')).toBe(1440);
    expect(describeCron('*/10 * * * *')).toBe('Toutes les 10 minutes');
    expect(describeCron('15 3 * * *')).toBe('Chaque jour à 03 h 15 (UTC)');
  });
});

describe('cron jobs', () => {
  let jobId: number;
  it('creates a job with schedule checks', async () => {
    expect((await call('POST', `/api/environments/${envId}/cron`, { name: 'Trop', schedule: '* * * * *', command: 'php wp-cron.php' })).status).toBe(422);
    expect((await call('POST', `/api/environments/${envId}/cron`, { name: 'Faux', schedule: 'tous les jours', command: 'x' })).status).toBe(422);
    const r = await call('POST', `/api/environments/${envId}/cron`, { name: 'WP-Cron', schedule: '*/15 * * * *', command: 'php wp-cron.php && echo tok-tres-secret' });
    expect(r.status).toBe(200);
    expect(r.body.description).toBe('Toutes les 15 minutes');
    expect(r.body.next_run_at).toBeTruthy();
    jobId = r.body.id;
  });

  it("runs at the scheduled time through the scheduler, masks secrets, never overlaps", async () => {
    const due = new Date(Date.now() + 16 * 60_000);
    await schedulerTick(ctx, due, { awaitCron: true });
    const runs = (await call('GET', `/api/cron/${jobId}/runs`)).body;
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('succeeded');
    expect(runs[0].output).not.toContain('tok-tres-secret');
    expect(agent.execs.at(-1)).toEqual({ env: envSlug, command: 'php wp-cron.php && echo tok-tres-secret' });
    const job = (await call('GET', `/api/environments/${envId}/cron`)).body.jobs[0];
    expect(new Date(job.next_run_at).getTime()).toBeGreaterThan(due.getTime());
    // simulated overlap: a run still in progress makes the next one "skipped"
    await ctx.db.query(`INSERT INTO cron_runs (job_id, status) VALUES ($1,'running')`, [jobId]);
    const skipped = (await call('POST', `/api/cron/${jobId}/run`)).body;
    expect(skipped.status).toBe('skipped');
    await ctx.db.query(`DELETE FROM cron_runs WHERE job_id=$1 AND status='running'`, [jobId]);
  });

  it('skips the run when the site is stopped', async () => {
    await call('POST', `/api/environments/${envId}/actions/stop`);
    for (let i = 0; i < 10 && (await workOnce(ctx)) > 0; i++);
    expect((await call('POST', `/api/cron/${jobId}/run`)).body.status).toBe('skipped');
    await call('POST', `/api/environments/${envId}/actions/start`);
    for (let i = 0; i < 10 && (await workOnce(ctx)) > 0; i++);
  });

  it('warns the owner only once when a job starts failing', async () => {
    const r = await call('POST', `/api/environments/${envId}/cron`, { name: 'Export', schedule: '0 2 * * *', command: 'php export.php || exit 1' });
    const before = mailer.sent.length;
    await call('POST', `/api/cron/${r.body.id}/run`);
    await call('POST', `/api/cron/${r.body.id}/run`);
    await flushOutbox(ctx.db, mailer);
    const alerts = mailer.sent.slice(before).filter((m: any) => m.subject.includes('Export'));
    expect(alerts).toHaveLength(1);
    const list = (await call('GET', `/api/environments/${envId}/cron`)).body.jobs;
    expect(list.find((j: any) => j.name === 'Export').failures).toBe(2);
  });

  it('edits, disables, deletes; audited', async () => {
    const u = await call('PUT', `/api/cron/${jobId}`, { name: 'WP-Cron', schedule: '0 * * * *', command: 'php wp-cron.php', enabled: false });
    expect(u.body.enabled).toBe(false);
    expect(u.body.description).toBe('Toutes les heures');
    // Only this job's runs: the daily "Export" job of the previous test is due too when the test runs around 01:00 UTC.
    const runs = () => agent.execs.filter((e: { command: string }) => e.command.includes('wp-cron.php')).length;
    const count = runs();
    await schedulerTick(ctx, new Date(Date.now() + 3 * 3600_000), { awaitCron: true });
    expect(runs()).toBe(count); // disabled: not run
    expect((await call('DELETE', `/api/cron/${jobId}`)).status).toBe(200);
    const audit = (await call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['cron.created', 'cron.updated', 'cron.deleted', 'cron.run']));
  });
});
