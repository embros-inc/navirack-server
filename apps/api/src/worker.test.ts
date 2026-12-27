/**
 * The background worker: a long operation (build, backup) must hold neither the e-mails (sign-in codes expire after
 * 10 minutes), nor the scheduler (cron jobs, uptime), nor the other customers' operations.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { enqueue, startWorker } from './services/operations.js';

let app: any, ctx: any, mailer: LogMailer, agent: FakeAgent, stop: (() => Promise<unknown>) | null = null;
const until = async (what: () => Promise<boolean> | boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await what()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};
const status = async (id: number) => (await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [id])).rows[0].status;
/** n environments of one site, already online. Without the nightly backups: one queued between two steps would hold the next. */
const envs = async (n: number): Promise<number[]> => {
  const client = (await ctx.db.query(`INSERT INTO clients (name, slug, plan_id) VALUES ('Koné','kone',(SELECT min(id) FROM plans)) RETURNING id`)).rows[0].id;
  const site = (await ctx.db.query(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) VALUES ($1,'Vitrine','vitrine','static','files') RETURNING id`, [client])).rows[0].id;
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    ids.push((await ctx.db.query(`INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant, status, orchestrator_ref, backup_off) VALUES ($1,$2,$3,'1.28','nginx','running',$3,TRUE) RETURNING id`, [site, `env${i}`, `kone-vitrine-env${i}`])).rows[0].id);
  }
  return ids;
};
/** Asked by someone: automatic heavy operations are put off while the machine running the tests is busy. */
const person = async (): Promise<number> => (await ctx.db.query(`SELECT min(id) AS id FROM users`)).rows[0].id;
const gate = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

beforeEach(async () => {
  mailer = new LogMailer(); agent = new FakeAgent();
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer, pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await ctx.db.query(`UPDATE operations SET status='cancelled' WHERE status IN ('queued','running')`);
});
afterEach(async () => { await stop?.(); stop = null; await app.close(); await ctx.db.close(); });
const start = () => { stop = startWorker(ctx, { intervalMs: 20, idleMaxMs: 40, deliveryMs: 20, tickMs: 50 }); };

describe('background worker', () => {
  it('sends e-mails and runs the scheduler while an operation is in progress', async () => {
    const [a] = await envs(1);
    const g = gate();
    ctx.orch.restart = async () => { await g.wait; };
    const op = await enqueue(ctx.db, a, 'restart', {}, null);
    start();
    expect(await until(async () => await status(op.id) === 'running')).toBe(true);
    await ctx.db.query(`DELETE FROM scheduler_runs`);
    await ctx.db.query(`INSERT INTO mail_outbox (to_address, template, subject, body) VALUES ('client@client.test','test','Code','123456')`);
    expect(await until(() => mailer.sent.some((m) => m.to === 'client@client.test'))).toBe(true);
    expect(await until(async () => (await ctx.db.query(`SELECT 1 FROM scheduler_runs WHERE job='uptime'`)).rows.length > 0)).toBe(true);
    expect(await status(op.id)).toBe('running');
    g.open();
    expect(await until(async () => await status(op.id) === 'succeeded')).toBe(true);
  });

  it('restarts a site while the backup of another one is in progress, never two operations of the same one', async () => {
    const [a, b] = await envs(2);
    const g = gate();
    const backup = agent.backup.bind(agent);
    agent.backup = (async (...args: Parameters<typeof backup>) => { await g.wait; return backup(...args); }) as typeof agent.backup;
    const row = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, status) VALUES ($1,'manual','queued') RETURNING id`, [a])).rows[0];
    const save = await enqueue(ctx.db, a, 'backup', { backupId: row.id }, await person());
    start();
    expect(await until(async () => await status(save.id) === 'running')).toBe(true);
    const other = await enqueue(ctx.db, b, 'restart', {}, null), same = await enqueue(ctx.db, a, 'restart', {}, null);
    expect(await until(async () => await status(other.id) === 'succeeded')).toBe(true);
    expect([await status(save.id), await status(same.id)]).toEqual(['running', 'queued']);
    g.open();
    expect(await until(async () => await status(same.id) === 'succeeded')).toBe(true);
  });

  it('restarts a site while another one is being built', async () => {
    const [a, b] = await envs(2);
    const g = gate();
    ctx.orch.deploy = async () => { await g.wait; throw new Error('stopped by the test'); };
    const { createDeployment } = await import('./services/operations.js');
    const dep = await createDeployment(ctx, a, { trigger: 'manual', authorId: null });
    start();
    const running = async () => (await ctx.db.query(`SELECT status FROM deployments WHERE id=$1`, [dep.id])).rows[0].status === 'running';
    expect(await until(running)).toBe(true);
    const op = await enqueue(ctx.db, b, 'restart', {}, null);
    expect(await until(async () => await status(op.id) === 'succeeded')).toBe(true);
    expect(await running()).toBe(true);
    g.open();
  });

  it('never changes a site while it is being copied to another one', async () => {
    const [a, b] = await envs(2);
    await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES ($1,'sync',$2,$3)`, [b, JSON.stringify({ fromId: a, files: true, database: false }), await person()]);
    const g = gate();
    agent.syncEnvironment = async () => { await g.wait; };
    // Recovery closes what was left running: the copy is claimed by the worker itself.
    start();
    await until(async () => (await ctx.db.query(`SELECT 1 FROM operations WHERE kind='sync' AND status='running'`)).rows.length > 0, 1_000);
    const running = (await ctx.db.query(`SELECT 1 FROM operations WHERE kind='sync' AND status='running'`)).rows.length > 0;
    expect(running).toBe(true);
    const op = await enqueue(ctx.db, a, 'restart', {}, null);
    await new Promise((r) => setTimeout(r, 200));
    expect(await status(op.id)).toBe('queued');
    g.open();
    expect(await until(async () => await status(op.id) === 'succeeded')).toBe(true);
  });

  it('does not start a copy read before its source got busy', async () => {
    const [a, b, x] = await envs(3);
    const first = gate(), busy = gate();
    // One heavy operation holds the lane; the copy of a to b has been read along with it.
    const row = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, status) VALUES ($1,'manual','queued') RETURNING id`, [x])).rows[0];
    const backup = agent.backup.bind(agent);
    agent.backup = (async (...args: Parameters<typeof backup>) => { if (args[0] === 'kone-vitrine-env2') await first.wait; return backup(...args); }) as typeof agent.backup;
    const save = await enqueue(ctx.db, x, 'backup', { backupId: row.id }, await person());
    const copy = await enqueue(ctx.db, b, 'sync', { fromId: a, files: true, database: false }, await person());
    let copiedWhileBusy = false, restarting = false;
    ctx.orch.restart = async () => { restarting = true; await busy.wait; restarting = false; };
    agent.syncEnvironment = async () => { copiedWhileBusy ||= restarting; };
    start();
    expect(await until(async () => await status(save.id) === 'running')).toBe(true);
    const op = await enqueue(ctx.db, a, 'restart', {}, null);
    expect(await until(() => restarting)).toBe(true);
    first.open();
    expect(await until(async () => await status(save.id) === 'succeeded')).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(await status(copy.id)).toBe('queued');
    busy.open();
    expect(await until(async () => await status(copy.id) === 'succeeded')).toBe(true);
    expect([await status(op.id), copiedWhileBusy]).toEqual(['succeeded', false]);
  });

  it('a purge waiting for the destination holds neither uptime checks nor a second purge', async () => {
    const [a] = await envs(1);
    const g = gate();
    let calls = 0;
    agent.forget = async () => { calls++; await g.wait; };
    await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref) VALUES ($1,'manual','expired','abc123')`, [a]);
    const background = new Map<string, Promise<unknown>>();
    const { schedulerTick } = await import('./services/automation.js');
    const now = Date.now();
    await schedulerTick(ctx, new Date(now), { background });
    const later = await schedulerTick(ctx, new Date(now + 61 * 60_000), { background });
    expect(later).toContain('uptime');
    expect(await until(() => calls > 0)).toBe(true);
    expect(calls).toBe(1);
    g.open();
    await Promise.all(background.values());
    expect(background.size).toBe(0);
  });

  it('never expires a backup that a restore is about to read', async () => {
    const [a] = await envs(1);
    const { applyRetention } = await import('./services/backups.js');
    const add = async () => (await ctx.db.query(`INSERT INTO backups (environment_id, kind, status, snapshot_ref, retain_until) VALUES ($1,'manual','succeeded','ref' || floor(random()*1e6), now() - interval '1 day') RETURNING id`, [a])).rows[0].id;
    const [old, chosen] = [await add(), await add()];
    await add(); // the latest one always stays
    const op = await enqueue(ctx.db, a, 'restore', { backupId: chosen }, null);
    const statusOf = async (id: number) => (await ctx.db.query(`SELECT status FROM backups WHERE id=$1`, [id])).rows[0].status;
    await applyRetention(ctx, new Date());
    expect([await statusOf(old), await statusOf(chosen)]).toEqual(['expired', 'succeeded']);
    await ctx.db.query(`UPDATE operations SET status='succeeded' WHERE id=$1`, [op.id]);
    await applyRetention(ctx, new Date());
    expect(await statusOf(chosen)).toBe('expired');
  });

  it('stops only once the operation in progress has finished', async () => {
    const [a] = await envs(1);
    const g = gate();
    ctx.orch.restart = async () => { await g.wait; };
    const op = await enqueue(ctx.db, a, 'restart', {}, null);
    start();
    expect(await until(async () => await status(op.id) === 'running')).toBe(true);
    let ended = false;
    const end = stop!().then(() => { ended = true; }); stop = null;
    await new Promise((r) => setTimeout(r, 100));
    expect(ended).toBe(false);
    g.open(); await end;
    expect(await status(op.id)).toBe('succeeded');
  });
});
