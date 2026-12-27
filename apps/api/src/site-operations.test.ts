import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { nudgeWorker, startWorker, workOnce } from './services/operations.js';
import { hashPassword } from './services/auth.js';
import { insertSample, rollupUsage } from './services/usage.js';
import { scheduleDockerCleanups } from './services/docker-cleanup.js';
import { diskForecastDays, recordSample, resourceAlerts, rollupHost } from './services/monitoring.js';

// Running sites (plan 2.0, lane 2B, lot 1): per-site metrics, builds per server, Docker cleanup, health monitor.
const agent = new FakeAgent();
let app: any, ctx: any, clientId = 0;
const jar = () => {
  let cookie = '';
  return async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
};
const call = jar();
const tech = jar();
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
const localServer = async () => (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id as number;
const mails = async (tpl: string) => (await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template=$1`, [tpl])).rows[0].n;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  await ctx.db.query(`UPDATE plans SET max_sites=50 WHERE id=$1`, [plan.id]);
  clientId = (await call('POST', '/api/clients', { name: 'Lagune', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@lagune.ci' } })).body.client.id;
  await ctx.db.query(`INSERT INTO users (email, name, role, password_hash) VALUES ('tech@navirack.test','Tech','technician',$1)`, [await hashPassword('tech-password-123')]);
  expect((await tech('POST', '/api/auth/login', { email: 'tech@navirack.test', password: 'tech-password-123' })).status).toBe(200);
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

async function newSite(name: string) {
  const r = await call('POST', '/api/sites', { client_id: clientId, name, runtime_pack: 'php', mode: 'files' });
  expect(r.status).toBe(200);
  await drain();
  return r.body.environment as { id: number; slug: string };
}

describe('per-site metrics', () => {
  it('records the containers and the traffic between samples, a restarted container included', async () => {
    const env = await newSite('Mesures');
    await ctx.db.query(`DELETE FROM usage_samples WHERE environment_id=$1`, [env.id]);
    const base = Date.now() - 16 * 60_000;
    const c = [{ name: 'mesures-app', role: 'app', cpuPct: 5, memMb: 100, netRxMb: 0, netTxMb: 0, blockReadMb: 0, blockWriteMb: 0 }];
    // Counters 10 → 25 → 40, then the container is recreated (counter back to 3).
    for (const [i, rx] of [[0, 10], [1, 25], [2, 40], [3, 3]] as const) {
      await insertSample(ctx, env.id, new Date(base + i * 5 * 60_000), true, { cpuPct: 5, memMb: 100, diskMb: 200, netRxMb: rx, netTxMb: rx * 2, containers: c });
    }
    const r = await call('GET', `/api/environments/${env.id}/usage`);
    expect(r.status).toBe(200);
    expect(r.body.history.map((h: any) => h.net_rx_mb)).toEqual([0, 15, 15, 3]);
    expect(r.body.traffic).toEqual({ rx_mb: 33, tx_mb: 66 });
    expect(r.body.containers).toEqual([{ name: 'mesures-app', role: 'app', cpu_pct: 5, mem_mb: 100, net_rx_mb: 0, net_tx_mb: 0 }]);
    expect(r.body.limits.mem_mb).toBeGreaterThan(0);
  });

  it('a stopped site records no traffic and no containers', async () => {
    const env = await newSite('Arret');
    await insertSample(ctx, env.id, new Date(Date.now() - 60_000), false, { cpuPct: 50, memMb: 300, diskMb: 10, netRxMb: 99, netTxMb: 99, containers: [] });
    const row = (await ctx.db.query(`SELECT cpu_pct, mem_mb, net_rx_mb, containers FROM usage_samples WHERE environment_id=$1 ORDER BY at DESC LIMIT 1`, [env.id])).rows[0];
    expect(row).toEqual({ cpu_pct: 0, mem_mb: 0, net_rx_mb: null, containers: null });
  });

  it('hourly averages, peaks and summed traffic feed the 7-day and 30-day views', async () => {
    const env = await newSite('Heures');
    await ctx.db.query(`DELETE FROM usage_samples WHERE environment_id=$1`, [env.id]);
    const now = new Date();
    const h0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()) - 3 * 3600_000;
    for (let m = 0; m < 120; m += 10) {
      await insertSample(ctx, env.id, new Date(h0 + m * 60_000), true, { cpuPct: m < 60 ? 10 : 30, memMb: 100 + m, diskMb: 500, netRxMb: m, netTxMb: 0 });
    }
    await rollupUsage(ctx, now);
    await rollupUsage(ctx, now); // idempotent
    const hours = (await ctx.db.query(`SELECT cpu_avg, cpu_max, mem_max, net_rx_mb FROM usage_samples_hourly WHERE environment_id=$1 ORDER BY hour`, [env.id])).rows;
    expect(hours).toHaveLength(2);
    expect(hours[0]).toMatchObject({ cpu_avg: 10, cpu_max: 10, mem_max: 150, net_rx_mb: 50 });
    expect(hours[1]).toMatchObject({ cpu_avg: 30, net_rx_mb: 60 });
    const week = await call('GET', `/api/environments/${env.id}/usage?range=7d`);
    expect(week.body.range).toBe('7d');
    expect(week.body.history).toHaveLength(2);
    expect(week.body.history[1]).toMatchObject({ cpu_pct: 30, cpu_max: 30, net_rx_mb: 60 });
    expect((await call('GET', `/api/environments/${env.id}/usage?range=1y`)).status).toBe(422);
    // Old hours are pruned after 35 days.
    await ctx.db.query(`INSERT INTO usage_samples_hourly (environment_id, hour, cpu_avg, cpu_max, mem_avg, mem_max, disk_max) VALUES ($1, now() - interval '40 days', 1, 1, 1, 1, 1)`, [env.id]);
    await rollupUsage(ctx, now);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM usage_samples_hourly WHERE environment_id=$1 AND hour < now() - interval '35 days'`, [env.id])).rows[0].n).toBe(0);
  });

  it('the live reading stores the agent figures when no recent sample exists', async () => {
    const env = await newSite('Direct');
    await ctx.db.query(`DELETE FROM usage_samples WHERE environment_id=$1`, [env.id]);
    const r = await call('GET', `/api/environments/${env.id}/usage`);
    expect(r.body.current).not.toBeNull();
    expect(r.body.containers[0]).toMatchObject({ role: 'app', name: `${env.slug}-app` });
  });
});

describe('builds per server', () => {
  it('a server runs at most its number of builds at once; the others wait in order', async () => {
    const sv = await localServer();
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, { build_concurrency: 1 })).status).toBe(200);
    const a = await newSite('Build A');
    const b = await newSite('Build B');
    // A build of A is running (inserted as the worker would leave it).
    const running = (await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, status, started_at) VALUES ($1,'deploy','{}','running',now()) RETURNING id`, [a.id])).rows[0].id;
    expect((await call('POST', `/api/environments/${b.id}/deployments`, {})).status).toBe(200);
    await drain();
    const queued = (await ctx.db.query(`SELECT status FROM operations WHERE environment_id=$1 AND kind='deploy' ORDER BY id DESC LIMIT 1`, [b.id])).rows[0];
    expect(queued.status).toBe('queued');
    const up = await call('GET', `/api/servers/${sv}/upkeep`);
    expect(up.body.builds).toEqual({ running: 1, queued: 1 });
    // A second slot lets it start.
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, { build_concurrency: 2 })).status).toBe(200);
    await drain();
    const done = (await ctx.db.query(`SELECT status FROM operations WHERE environment_id=$1 AND kind='deploy' ORDER BY id DESC LIMIT 1`, [b.id])).rows[0];
    expect(done.status).toBe('succeeded');
    await ctx.db.query(`UPDATE operations SET status='succeeded', finished_at=now() WHERE id=$1`, [running]);
  });

  it('settings are bounded, strict, and reserved to the platform owner', async () => {
    const sv = await localServer();
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, { build_concurrency: 0 })).status).toBe(422);
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, { build_timeout_min: 1000 })).status).toBe(422);
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, { 'name=name, is_local': true })).status).toBe(422);
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, {})).status).toBe(400);
    expect((await tech('GET', `/api/servers/${sv}/upkeep`)).status).toBe(200);
    expect((await tech('PUT', `/api/servers/${sv}/upkeep`, { build_concurrency: 4 })).status).toBe(403);
    expect((await call('PUT', `/api/servers/${sv}/upkeep`, { build_timeout_min: 45 })).status).toBe(200);
    const s = (await call('GET', `/api/servers/${sv}/upkeep`)).body.settings;
    expect(s).toMatchObject({ build_concurrency: 2, build_timeout_min: 45 });
  });
});

describe('Docker cleanup', () => {
  it('the hourly check queues one cleanup per server and the agent only cleans above the threshold', async () => {
    const sv = await localServer();
    agent.dockerDiskPct = 60;
    expect(await scheduleDockerCleanups(ctx)).toEqual([sv]);
    expect(await scheduleDockerCleanups(ctx)).toEqual([]); // already queued
    await drain();
    let up = (await call('GET', `/api/servers/${sv}/upkeep`)).body;
    expect(up.last_cleanup).toMatchObject({ skipped: true, diskPctBefore: 60, manual: false });
    expect(agent.cleanups.at(-1)).toEqual({ minDiskPct: 80, buildCacheHours: 72 });
    agent.dockerDiskPct = 88;
    await scheduleDockerCleanups(ctx);
    await drain();
    up = (await call('GET', `/api/servers/${sv}/upkeep`)).body;
    expect(up.last_cleanup).toMatchObject({ skipped: false, diskPctBefore: 88, diskPctAfter: 78, reclaimedMb: 1024 });
    expect(up.cleanups[0].status).toBe('succeeded');
    const logged = (await ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='server.docker_cleanup'`)).rows[0].n;
    expect(logged).toBe(1);
  });

  it('a cleanup asked from the page runs whatever the disk; one at a time; owner only', async () => {
    const sv = await localServer();
    agent.dockerDiskPct = 20;
    expect((await tech('POST', `/api/servers/${sv}/docker-cleanup`, {})).status).toBe(403);
    expect((await call('POST', `/api/servers/${sv}/docker-cleanup`, {})).status).toBe(200);
    expect((await call('POST', `/api/servers/${sv}/docker-cleanup`, {})).status).toBe(409);
    await drain();
    expect(agent.cleanups.at(-1)?.minDiskPct).toBe(0);
    expect((await call('GET', `/api/servers/${sv}/upkeep`)).body.last_cleanup).toMatchObject({ skipped: false, manual: true });
  });

  it('put off while the server is busy, it says so, holds nothing else, and starts when asked for', async () => {
    const sv = await localServer();
    const busy = { cpu_pct: 20, load1: 0.1, mem_used_mb: 7800, mem_total_mb: 8000, disk_used_gb: 10, disk_total_gb: 100, panel_rss_mb: 80 };
    await ctx.db.query(`DELETE FROM host_samples`);
    await recordSample(ctx, new Date(), busy);
    ctx.loadNow = async () => ({ cpu_pct: 20, load: 0.1, mem_pct: 97 }); // still busy when read again: earlier tests have just run heavy work
    await scheduleDockerCleanups(ctx);
    await drain();
    const mine = async () => (await call('GET', '/api/activity')).body.active.find((i: any) => i.kind === 'docker-cleanup');
    const w = await mine();
    expect(w.status).toBe('queued');
    expect(new Date(w.busy_until).getTime() - new Date(w.created_at).getTime()).toBe(2 * 3600_000);
    // Asked by a person after it: does not wait behind it.
    const other = (await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'scan-server','{}',(SELECT min(id) FROM users)) RETURNING id`)).rows[0].id;
    await drain();
    expect((await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [other])).rows[0].status).not.toBe('queued');
    expect((await mine()).status).toBe('queued');
    // Two hours after it was queued, never later, whatever the load.
    await ctx.db.query(`UPDATE operations SET created_at = now() - interval '119 minutes', not_before = NULL WHERE kind='docker-cleanup' AND status='queued'`);
    await drain();
    expect((await ctx.db.query(`SELECT not_before <= created_at + interval '2 hours' AS ok FROM operations WHERE kind='docker-cleanup' AND status='queued'`)).rows[0].ok).toBe(true);
    expect((await call('POST', `/api/servers/${sv}/docker-cleanup`, {})).status).toBe(200);
    await drain();
    expect(await mine()).toBeUndefined();
    expect((await call('GET', `/api/servers/${sv}/upkeep`)).body.last_cleanup).toMatchObject({ skipped: false, manual: true });
    await ctx.db.query(`DELETE FROM host_samples`);
    delete ctx.loadNow;
  });

  it('Navirack\'s own work is not taken for sites that need the machine; sites that do still put it off', async () => {
    const sv = await localServer();
    const own = async (kind: string, status: string, started: string, finished: string | null) => (await ctx.db.query(
      `INSERT INTO operations (environment_id, kind, payload, status, started_at, finished_at) VALUES (NULL,$1,'{}',$2, now() - $3::interval, now() - $4::interval) RETURNING id`, [kind, status, started, finished])).rows[0].id;
    const quiet = { cpu_pct: 12, load: 0.2, mem_pct: 40 };
    let reads = 0;
    const attempt = async (now: typeof quiet) => {
      reads = 0;
      ctx.loadNow = async () => { reads++; return now; };
      await ctx.db.query(`DELETE FROM operations WHERE kind='docker-cleanup'`);
      await scheduleDockerCleanups(ctx);
      await workOnce(ctx);
      const o = (await ctx.db.query(`SELECT status, round(extract(epoch FROM not_before - now()) / 60)::int AS wait FROM operations WHERE kind='docker-cleanup'`)).rows[0];
      return [o.status, o.wait];
    };
    await ctx.db.query(`DELETE FROM host_samples`);
    await ctx.db.query(`DELETE FROM operations`);
    await recordSample(ctx, new Date(), { cpu_pct: 99, load1: 200, mem_used_mb: 4000, mem_total_mb: 8000, disk_used_gb: 10, disk_total_gb: 100, panel_rss_mb: 80 });
    // Nothing of ours in what was measured: the sites are busy, no second look.
    expect([await attempt(quiet), reads]).toEqual([['queued', 5], 0]);
    // The sample's minute, one minute between samples, two more for the load average.
    await ctx.db.query(`UPDATE host_samples SET at = date_trunc('minute', now()) - interval '1 minute'`);
    const at = (await ctx.db.query(`SELECT extract(epoch FROM now() - at) AS s FROM host_samples`)).rows[0].s;
    await own('scan-server', 'succeeded', '40 minutes', `${Number(at) + 200} seconds`);
    expect([await attempt(quiet), reads]).toEqual([['queued', 5], 0]);
    const inside = await own('restore', 'succeeded', '40 minutes', `${Number(at) + 160} seconds`);
    expect([await attempt(quiet), reads]).toEqual([['succeeded', null], 1]);
    await ctx.db.query(`DELETE FROM operations WHERE id=$1 OR kind='docker-cleanup'`, [inside]);
    // An antivirus scan that has just ended explains the figures: the server is read again, and decides.
    const scan = await own('scan-server', 'succeeded', '40 minutes', '30 seconds');
    expect([await attempt(quiet), reads]).toEqual([['succeeded', null], 1]);
    for (const loaded of [{ ...quiet, cpu_pct: 97 }, { ...quiet, load: 500 }, { ...quiet, mem_pct: 96 }]) expect([await attempt(loaded), reads]).toEqual([['queued', 5], 1]);
    // Several jobs waiting: one reading while nothing runs, a new one after each job run.
    const both = async (...answers: (typeof quiet)[]) => {
      reads = 0;
      ctx.loadNow = async () => answers[Math.min(reads++, answers.length - 1)];
      await ctx.db.query(`DELETE FROM operations WHERE kind='docker-cleanup'`);
      await scheduleDockerCleanups(ctx);
      await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload) SELECT environment_id, kind, payload FROM operations WHERE kind='docker-cleanup'`);
      await ctx.db.query(`UPDATE operations SET not_before = now() - interval '1 second' WHERE kind='docker-cleanup'`);
      await workOnce(ctx);
      return [reads, (await ctx.db.query(`SELECT status FROM operations WHERE kind='docker-cleanup' ORDER BY id`)).rows.map((o: any) => o.status)];
    };
    expect(await both({ ...quiet, cpu_pct: 97 })).toEqual([1, ['queued', 'queued']]);
    expect(await both(quiet, { ...quiet, cpu_pct: 97 })).toEqual([2, ['succeeded', 'queued']]);
    // Asked for by hand and ready to start: no reading before it. Nothing starts once stopped.
    reads = 0;
    await ctx.db.query(`DELETE FROM operations WHERE kind='docker-cleanup'`);
    await scheduleDockerCleanups(ctx);
    await ctx.db.query(`UPDATE operations SET not_before = now() - interval '1 second' WHERE kind='docker-cleanup'`);
    const asked = (await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'scan-server','{}',(SELECT min(id) FROM users)) RETURNING id`)).rows[0].id;
    const askedStatus = async () => (await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [asked])).rows[0].status;
    expect([await workOnce(ctx, 'heavy', () => true), await askedStatus()]).toEqual([0, 'queued']);
    await workOnce(ctx);
    expect([reads, await askedStatus()]).not.toContain('queued');
    expect(reads).toBe(0);
    await ctx.db.query(`DELETE FROM operations WHERE id=$1`, [asked]);
    // A build that starts during the reading is ours too.
    ctx.loadNow = async () => { await own('deploy', 'running', '1 second', null); return { ...quiet, cpu_pct: 97 }; };
    await ctx.db.query(`DELETE FROM operations WHERE kind='docker-cleanup'`);
    await scheduleDockerCleanups(ctx);
    await ctx.db.query(`UPDATE operations SET not_before = now() - interval '1 second' WHERE kind='docker-cleanup'`);
    await workOnce(ctx);
    expect((await ctx.db.query(`SELECT round(extract(epoch FROM not_before - now()) / 60)::int AS wait FROM operations WHERE kind='docker-cleanup'`)).rows[0].wait).toBe(1);
    await ctx.db.query(`DELETE FROM operations WHERE kind='deploy' OR id=$1`, [scan]);
    // A build under way: looked at again sooner, never started on top of it.
    const build = await own('deploy', 'running', '2 minutes', null);
    await ctx.db.query(`UPDATE operations SET environment_id=(SELECT min(id) FROM environments) WHERE id=$1`, [build]);
    expect([await attempt(quiet), reads]).toEqual([['queued', 1], 0]);
    // Another heavy operation under way: still one at a time, whatever the load.
    await ctx.db.query(`DELETE FROM operations WHERE id=$1`, [build]);
    const site = (await ctx.db.query(`SELECT min(id) AS id FROM environments`)).rows[0].id;
    await ctx.db.query(`UPDATE operations SET environment_id=$2 WHERE id=$1`, [await own('backup', 'running', '1 minute', null), site]);
    expect([await attempt(quiet), reads]).toEqual([['queued', null], 0]);
    await ctx.db.query(`DELETE FROM operations`);
    await ctx.db.query(`DELETE FROM host_samples`);
    delete ctx.loadNow;
  });

  it('work asked for by hand does not wait behind the reading of the server; a stop cuts it short', async () => {
    await ctx.db.query(`DELETE FROM operations`);
    await ctx.db.query(`DELETE FROM host_samples`);
    await recordSample(ctx, new Date(), { cpu_pct: 99, load1: 200, mem_used_mb: 4000, mem_total_mb: 8000, disk_used_gb: 10, disk_total_gb: 100, panel_rss_mb: 80 });
    await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, status, started_at, finished_at) VALUES (NULL,'scan-server','{}','succeeded', now() - interval '5 minutes', now())`);
    let begun = 0;
    ctx.loadNow = (signal: AbortSignal) => { begun++; return new Promise((r) => signal.addEventListener('abort', () => r(null))); };
    const until = async (ok: () => Promise<boolean> | boolean) => { for (let i = 0; i < 60 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50)); expect(await ok()).toBe(true); };
    const status = async (id: number) => (await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [id])).rows[0].status;
    const add = async (kind: string, by: string) => (await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,$1,'{}',${by}) RETURNING id`, [kind])).rows[0].id;
    const stop = startWorker(ctx, { intervalMs: 30_000, idleMaxMs: 30_000, tickMs: 600_000, deliveryMs: 600_000 });
    let waiting = 0;
    try {
      await new Promise((r) => setTimeout(r, 1500)); // the scheduler's first turn queues work and wakes the lanes too
      await ctx.db.query(`UPDATE operations SET status='cancelled' WHERE status='queued'`);
      begun = 0;
      waiting = await add('backup-integrity', 'NULL');
      nudgeWorker();
      await until(() => begun === 1);
      const asked = await add('scan-server', '(SELECT min(id) FROM users)');
      nudgeWorker();
      await until(async () => !['queued', 'running'].includes(await status(asked)));
      expect(await status(waiting)).toBe('queued');
      await ctx.db.query(`UPDATE operations SET not_before = now() WHERE id=$1`, [waiting]);
      nudgeWorker();
      await until(() => begun === 2);
    } finally { await stop(); }
    expect(await status(waiting)).toBe('queued');
    await ctx.db.query(`DELETE FROM operations`);
    await ctx.db.query(`DELETE FROM host_samples`);
    delete ctx.loadNow;
  });

  it('work put off once holds nothing after its pause either, except a WordPress update before what replaces the site', async () => {
    const site = (await call('POST', '/api/sites', { client_id: clientId, name: 'Put off', runtime_pack: 'php', mode: 'files' })).body.environment.id;
    await drain();
    const add = async (env: number | null, kind: string, more = 'NULL') => (await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, not_before) VALUES ($1,$2,'{}',${more}) RETURNING id`, [env, kind])).rows[0].id;
    const status = async (id: number) => (await ctx.db.query(`SELECT status FROM operations WHERE id=$1`, [id])).rows[0].status;
    // The only heavy place is taken, and the pause of the backup is over.
    const scan = await add(null, 'scan-server'); await ctx.db.query(`UPDATE operations SET status='running' WHERE id=$1`, [scan]);
    const backup = await add(site, 'backup', `now() - interval '1 minute'`);
    const restart = await add(site, 'restart');
    await workOnce(ctx);
    expect([await status(backup), await status(restart)]).toEqual(['queued', expect.not.stringMatching('queued')]);
    await ctx.db.query(`DELETE FROM operations WHERE id=$1`, [backup]);
    const update = await add(site, 'wp-update', `now() + interval '5 minutes'`);
    const restore = await add(site, 'restore');
    const again = await add(site, 'restart');
    await workOnce(ctx);
    expect([await status(update), await status(restore), await status(again)]).toEqual(['queued', 'queued', 'queued']);
    await ctx.db.query(`DELETE FROM operations WHERE id = ANY($1)`, [[restore]]);
    await workOnce(ctx);
    expect([await status(update), await status(again)]).toEqual(['queued', expect.not.stringMatching('queued')]);
    await ctx.db.query(`DELETE FROM operations WHERE id = ANY($1)`, [[scan, update]]);
  });

  it('“Clean now” is honoured when the worker had already read the automatic cleanup', async () => {
    const sv = await localServer();
    await scheduleDockerCleanups(ctx);
    const tx = ctx.db.tx;
    ctx.db.tx = async (fn: any) => { ctx.db.tx = tx; expect((await call('POST', `/api/servers/${sv}/docker-cleanup`, {})).status).toBe(200); return tx.call(ctx.db, fn); };
    agent.dockerDiskPct = 20;
    await workOnce(ctx);
    ctx.db.tx = tx;
    expect((await call('GET', `/api/servers/${sv}/upkeep`)).body.last_cleanup).toMatchObject({ skipped: false, manual: true });
  });

  it('a server that turned cleanup off is left alone', async () => {
    const sv = await localServer();
    await call('PUT', `/api/servers/${sv}/upkeep`, { cleanup_enabled: false });
    expect(await scheduleDockerCleanups(ctx)).toEqual([]);
    await call('PUT', `/api/servers/${sv}/upkeep`, { cleanup_enabled: true });
  });
});

describe('orphan volumes', () => {
  it('lists the volumes, marks as orphan only those of an unknown environment, removes one on typed confirmation', async () => {
    const sv = await localServer();
    const env = (await ctx.db.query(`SELECT slug FROM environments LIMIT 1`)).rows[0];
    agent.dockerVolumeList = [
      { name: 'navirack_vol_gone', env: 'gone-prod', role: '', inUse: false, created: '' },
      { name: `navirack_vol_${env.slug}`, env: env.slug, role: '', inUse: true, created: '' },
      { name: 'navirack_vol_mounted', env: 'ghost', role: '', inUse: true, created: '' },
      { name: 'navirack_svc_x', env: '', role: '', inUse: false, created: '' },
    ];
    const list = (await call('GET', `/api/servers/${sv}/volumes`)).body;
    expect(list.available).toBe(true);
    expect(list.volumes.filter((v: any) => v.orphan).map((v: any) => v.name)).toEqual(['navirack_vol_gone']);
    expect((await tech('DELETE', `/api/servers/${sv}/volumes/navirack_vol_gone`, { confirm: 'navirack_vol_gone' })).status).toBe(403);
    expect((await call('DELETE', `/api/servers/${sv}/volumes/navirack_vol_gone`, { confirm: 'oui' })).status).toBe(400);
    expect((await call('DELETE', `/api/servers/${sv}/volumes/navirack_vol_${env.slug}`, { confirm: `navirack_vol_${env.slug}` })).status).toBe(409);
    expect((await call('DELETE', `/api/servers/${sv}/volumes/navirack_svc_x`, { confirm: 'navirack_svc_x' })).status).toBe(409);
    expect((await call('DELETE', `/api/servers/${sv}/volumes/..%2Fetc`, { confirm: '../etc' })).status).toBe(422);
    expect((await call('DELETE', `/api/servers/${sv}/volumes/navirack_vol_gone`, { confirm: 'navirack_vol_gone' })).status).toBe(200);
    expect(agent.dockerVolumeList.map((v) => v.name)).not.toContain('navirack_vol_gone');
  });
});

describe('health monitor', () => {
  it('forecasts the day the disk is full from the last 7 days', () => {
    const h = 3600_000;
    const rising = Array.from({ length: 48 }, (_, i) => ({ t: i * h, used: 50 + i * 0.5 })); // +12 GB a day
    expect(diskForecastDays(rising, 100)).toBeCloseTo((100 - 73.5) / 12, 1);
    expect(diskForecastDays(rising.map((p) => ({ ...p, used: 50 })), 100)).toBeNull();
    expect(diskForecastDays(rising.slice(0, 10), 100)).toBeNull(); // under 24 h of figures
    expect(diskForecastDays(rising.map((p, i) => ({ ...p, used: 80 - i * 0.1 })), 100)).toBeNull();
  });

  it('thresholds are kept per key, bounded and owner-only', async () => {
    const before = (await call('GET', '/api/server/health')).body.thresholds;
    expect(before).toMatchObject({ cpuPct: 90, memPct: 92, diskPct: 85, diskForecastDays: 7 });
    expect((await tech('PUT', '/api/server/health', { diskPct: 70 })).status).toBe(403);
    expect((await call('PUT', '/api/server/health', { diskPct: 20 })).status).toBe(422);
    expect((await call('PUT', '/api/server/health', { unknown: 1 })).status).toBe(422);
    const r = await call('PUT', '/api/server/health', { diskPct: 70 });
    expect(r.body.thresholds).toEqual({ ...before, diskPct: 70 });
    expect((await call('PUT', '/api/server/health', { memPct: 95 })).body.thresholds).toEqual({ ...before, diskPct: 70, memPct: 95 });
  });

  it('alerts above a threshold, once every 6 hours, then says when it is over', async () => {
    const now = new Date();
    const at = (m: number) => new Date(Math.floor((now.getTime() - m * 60_000) / 60_000) * 60_000);
    const s = (o: any) => ({ cpu_pct: 10, load1: 0.1, mem_used_mb: 1000, mem_total_mb: 4000, disk_used_gb: 75, disk_total_gb: 100, panel_rss_mb: 80, ...o });
    for (let m = 9; m >= 0; m--) await recordSample(ctx, at(m), s({}));
    expect(await resourceAlerts(ctx, now)).toEqual(['disk']); // 75 % ≥ 70 % set above
    expect(await resourceAlerts(ctx, new Date(now.getTime() + 60_000))).toEqual([]);
    const health = (await call('GET', '/api/server/health')).body.checks;
    expect(health.find((c: any) => c.kind === 'disk')).toMatchObject({ status: 'alert', value: 75, threshold: 70 });
    await call('PUT', '/api/server/health', { diskPct: 85 });
    expect(await resourceAlerts(ctx, new Date(now.getTime() + 120_000))).toEqual(['disk:recovered']);
    expect(await mails('server.recovered')).toBe(2); // one per team member
    expect(await resourceAlerts(ctx, new Date(now.getTime() + 180_000))).toEqual([]);
    // Back and forth around the threshold: nothing more before the 6 hours, then again.
    for (let i = 4; i < 9; i++) {
      await call('PUT', '/api/server/health', { diskPct: i % 2 ? 85 : 70 });
      expect(await resourceAlerts(ctx, new Date(now.getTime() + i * 60_000))).toEqual([]);
    }
    await ctx.db.query(`UPDATE scheduler_runs SET last_run=now() - interval '7 hours' WHERE job='server-alert:disk'`);
    expect(await resourceAlerts(ctx, now)).toEqual(['disk']);
    await call('PUT', '/api/server/health', { diskPct: 85 });
    expect(await resourceAlerts(ctx, now)).toEqual(['disk:recovered']);
  });

  it('alerts when the disk trend says it will be full soon', async () => {
    const now = new Date();
    await ctx.db.query(`DELETE FROM host_samples_hourly`);
    for (let i = 72; i >= 1; i--) {
      await ctx.db.query(`INSERT INTO host_samples_hourly (hour, cpu_avg, cpu_max, load_max, mem_used_avg, mem_used_max, mem_total_mb, disk_used_gb, disk_total_gb, panel_rss_max)
        VALUES (date_trunc('hour', now()) - ($1 || ' hours')::interval, 5, 5, 0.1, 1000, 1000, 4000, $2, 100, 80)`, [String(i), 60 + (72 - i) * 0.2]);
    }
    await recordSample(ctx, new Date(Math.floor(now.getTime() / 60_000) * 60_000), { cpu_pct: 5, load1: 0.1, mem_used_mb: 1000, mem_total_mb: 4000, disk_used_gb: 74.4, disk_total_gb: 100, panel_rss_mb: 80 });
    const sent = await resourceAlerts(ctx, now);
    expect(sent).toContain('disk-forecast'); // +4.8 GB a day, 25.8 GB left: about 5 days
    const f = (await call('GET', '/api/server/health')).body.checks.find((c: any) => c.kind === 'disk-forecast');
    expect(f.value).toBeGreaterThan(4);
    expect(f.value).toBeLessThan(7);
  });

  it('the hourly rollup still runs with per-site rollups', async () => {
    await rollupHost(ctx, new Date());
    await rollupUsage(ctx, new Date());
  });
});

describe('Disk space', () => {
  it('nothing is measured until asked; the analysis names what takes the room, whose it is, and what can go', async () => {
    const sv = await localServer();
    const env = await newSite('Disque');
    const other = await newSite('Secret');
    const hidden = (await call('POST', '/api/clients', { name: 'Discret', plan_id: (await call('GET', '/api/plans')).body[0].id })).body.client.id;
    await ctx.db.query(`UPDATE clients SET private=true WHERE id=$1`, [hidden]);
    await ctx.db.query(`UPDATE sites SET client_id=$2 WHERE id=(SELECT site_id FROM environments WHERE id=$1)`, [other.id, hidden]);
    agent.disk.volumes = [
      { type: 'volume', owner: 'navirack', name: `navirack_vol_${env.slug}`, env: env.slug, bytes: 3e9, disk: '/', inUse: true },
      { type: 'volume', owner: 'navirack', name: `navirack_vol_${other.slug}`, env: other.slug, bytes: 2e9, disk: '/', inUse: true },
      { type: 'volume', owner: 'navirack', name: 'navirack_vol_gone', env: 'gone', bytes: 1e9, disk: '/', inUse: false },
      { type: 'volume', owner: 'coolify', name: 'coolify-db', bytes: 5e8, disk: '/', inUse: true },
      ...Array.from({ length: 15 }, (_, i) => ({ type: 'volume' as const, owner: 'navirack' as const, name: `v${i}`, env: `v${i}`, bytes: 1e6, disk: '/', inUse: true })),
    ];
    let d = (await call('GET', `/api/servers/${sv}/disk`)).body;
    expect(d).toMatchObject({ report: null, analysis: null, cleanable: [], error: null });
    expect(d.disks[0]).toMatchObject({ path: '/', used: 28e9 });
    expect((await tech('GET', `/api/servers/${sv}/disk`)).status).toBe(200);
    expect((await tech('POST', `/api/servers/${sv}/disk/analysis`)).status).toBe(403);
    expect((await call('POST', `/api/servers/${sv}/disk/analysis`)).status).toBe(200);
    expect((await call('POST', `/api/servers/${sv}/disk/analysis`)).status).toBe(409);
    expect((await call('GET', '/api/activity')).body.active.find((i: any) => i.kind === 'disk-analysis').target).toBe(String(sv));
    await drain();
    d = (await call('GET', `/api/servers/${sv}/disk`)).body;
    expect(d.analysis.status).toBe('succeeded');
    const g = Object.fromEntries(d.report.groups.map((x: any) => [x.key, x]));
    expect(d.report.groups.reduce((n: number, x: any) => n + x.bytes, 0)).toBe(28e9); // every used byte is in one group
    expect(g.sites.items[0]).toMatchObject({ label: expect.stringContaining('Disque'), href: `/environments/${env.id}` });
    expect(g.sites.more).toEqual({ count: 6, bytes: 6e6 });
    expect(g.others.bytes).toBe(1.7e9);
    expect(d.report.leftover).toBe(1e9); // the volume of a deleted site, for the owner to decide
    expect(g.backups.bytes).toBe(5.1e9);
    const text = JSON.stringify(d);
    expect(text).not.toContain('Secret');
    expect(text).not.toContain(other.slug);
    // Made before the current names: no label says whose it is, only its name.
    agent.disk.volumes = [{ type: 'volume', owner: 'navirack', name: `gsm-old-${other.slug}`, bytes: 2e9, disk: '/', inUse: true }];
    await call('POST', `/api/servers/${sv}/disk/analysis`);
    await drain();
    expect(JSON.stringify((await call('GET', `/api/servers/${sv}/disk`)).body)).not.toContain(other.slug);
    // An answer that makes no sense is refused, and the last good one stays on the page.
    agent.disk.volumes = [{ type: 'volume', name: { x: 1 }, bytes: 'many' } as any];
    await call('POST', `/api/servers/${sv}/disk/analysis`);
    await drain();
    const after = await call('GET', `/api/servers/${sv}/disk`);
    expect([after.status, after.body.analysis.status, !!after.body.report]).toEqual([200, 'failed', true]);
    const key = `disk-usage:${sv}`, kept = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [key])).rows[0].value;
    await ctx.db.query(`UPDATE navirack_meta SET value='{"at":"x","parts":{}}' WHERE key=$1`, [key]);
    expect((await call('GET', `/api/servers/${sv}/disk`)).body.report).toBeNull();
    await ctx.db.query(`UPDATE navirack_meta SET value=$2 WHERE key=$1`, [key, kept]);
    expect(d.cleanable.map((c: any) => c.key)).toEqual(['build-cache', 'packages']);
  });

  it('cleaning is for the platform owner, takes known kinds only, and refreshes the figures', async () => {
    const sv = await localServer();
    expect((await tech('POST', `/api/servers/${sv}/disk/clean`, { items: ['packages'] })).status).toBe(403);
    expect((await call('POST', `/api/servers/${sv}/disk/clean`, { items: [] })).status).toBe(422);
    expect((await call('POST', `/api/servers/${sv}/disk/clean`, { items: ['volumes'] })).status).toBe(422);
    expect((await call('POST', `/api/servers/${sv}/disk/clean`, { items: ['build-cache'] })).status).toBe(200);
    await drain();
    expect(agent.diskCleaned).toEqual([['build-cache']]);
    const d = (await call('GET', `/api/servers/${sv}/disk`)).body;
    expect(d.clean).toMatchObject({ status: 'succeeded', result: { freed: 6.1e9, failed: {} } });
    expect(d.cleanable.map((c: any) => c.key)).toEqual(['packages']);
    const log = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='server.disk_cleaned'`)).rows;
    expect(log).toHaveLength(1);
  });
});
