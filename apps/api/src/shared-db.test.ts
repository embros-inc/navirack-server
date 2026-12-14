/**
 * Several panel processes sharing one database (the cloud): every background job must run once.
 * Two schedulers, outboxes and cron runners race on the same rows here; only one of each may win.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { schedulerTick } from './services/automation.js';
import { runDueJobs } from './services/cron.js';

let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const queue = (to: string) => ctx.db.query(`INSERT INTO mail_outbox (to_address, template, subject, body) VALUES ($1,'test','Hello','Body')`, [to]);
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('background work shared by several processes', () => {
  it('a periodic job is claimed by a single scheduler', async () => {
    const now = new Date('2026-12-12T12:00:00Z');
    const [a, b] = await Promise.all([schedulerTick(ctx, now), schedulerTick(ctx, now)]);
    for (const job of ['uptime', 'usage', 'host-sample', 'reconcile']) {
      expect([a.includes(job), b.includes(job)].filter(Boolean)).toHaveLength(1);
    }
    // Not due again before its interval, due again after it.
    expect(await schedulerTick(ctx, new Date(now.getTime() + 30_000))).not.toContain('uptime');
    expect(await schedulerTick(ctx, new Date(now.getTime() + 5 * 60_000))).toContain('uptime');
  });

  it('each queued mail is sent once even when two outboxes flush together', async () => {
    await ctx.db.query(`DELETE FROM mail_outbox`);
    for (let i = 0; i < 6; i++) await queue(`user${i}@client.test`);
    const m1 = new LogMailer(), m2 = new LogMailer();
    await Promise.all([flushOutbox(ctx.db, m1, 20), flushOutbox(ctx.db, m2, 20)]);
    const sent = [...m1.sent, ...m2.sent].map((m) => m.to).sort();
    expect(sent).toEqual([0, 1, 2, 3, 4, 5].map((i) => `user${i}@client.test`).sort());
    const rows = (await ctx.db.query(`SELECT status, locked_until FROM mail_outbox`)).rows;
    expect(rows.every((r: any) => r.status === 'sent' && r.locked_until === null)).toBe(true);
  });

  it('a mail held by another process is skipped until its lease ends', async () => {
    await ctx.db.query(`DELETE FROM mail_outbox`);
    await queue('held@client.test');
    await ctx.db.query(`UPDATE mail_outbox SET locked_until = now() + interval '1 minute'`);
    const m = new LogMailer();
    expect(await flushOutbox(ctx.db, m, 20)).toBe(0);
    await ctx.db.query(`UPDATE mail_outbox SET locked_until = now() - interval '1 second'`);
    expect(await flushOutbox(ctx.db, m, 20)).toBe(1);
    expect(m.sent.map((x) => x.to)).toEqual(['held@client.test']);
  });

  it('a due cron job is started by a single runner', async () => {
    const plan = (await call('GET', '/api/plans')).body[0];
    const c = await call('POST', '/api/clients', { name: 'Cron', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@cron.test' } });
    const site = await call('POST', '/api/sites', { client_id: c.body.client?.id ?? c.body.id, name: 'Cron', runtime_pack: 'php', mode: 'files' });
    const envId = site.body.environment.id;
    await ctx.db.query(`UPDATE environments SET status='running' WHERE id=$1`, [envId]);
    const job = await call('POST', `/api/environments/${envId}/cron`, { name: 'Purge', schedule: '*/5 * * * *', command: 'php purge.php' });
    expect(job.status).toBe(200);
    await ctx.db.query(`UPDATE cron_jobs SET next_run_at='2026-12-12T11:55:00Z'`);
    const now = new Date('2026-12-12T12:00:00Z');
    const [a, b] = await Promise.all([runDueJobs(ctx, now, { await: true }), runDueJobs(ctx, now, { await: true })]);
    expect(a + b).toBe(1);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM cron_runs`)).rows[0].n).toBe(1);
    expect((await ctx.db.query(`SELECT next_run_at FROM cron_jobs`)).rows[0].next_run_at.toISOString()).toBe('2026-12-12T12:05:00.000Z');
  });
});
