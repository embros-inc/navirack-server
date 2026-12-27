/**
 * Server monitoring with no extra process: the panel samples the host every minute from the kernel figures
 * Node exposes (processor time, load, memory are host-wide even inside a container), keeps minute detail
 * 48 hours and hourly averages/peaks 90 days. SSH events and daily compressed archives come from the agent.
 */
import os from 'node:os';
import { readFile, statfs } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Ctx } from '../app-context.js';
import { queueMail } from './mail.js';
import { t } from '../lib/i18n.js';
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';

let prevCpu: { idle: number; total: number } | null = null;
function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { idle += c.times.idle; total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle; }
  return { idle, total };
}
/** Processor use since the previous call (0–100). */
export function cpuPercent() {
  const cur = cpuTimes();
  const prev = prevCpu; prevCpu = cur;
  if (!prev || cur.total <= prev.total) return 0;
  return Math.round((1 - (cur.idle - prev.idle) / (cur.total - prev.total)) * 1000) / 10;
}

export interface HostSample { cpu_pct: number; load1: number; mem_used_mb: number; mem_total_mb: number; disk_used_gb: number | null; disk_total_gb: number | null; panel_rss_mb: number }
export async function readHost(): Promise<HostSample> {
  if (!prevCpu) { cpuPercent(); await new Promise((r) => setTimeout(r, 500)); } // first reading: short reference window
  let disk_used_gb: number | null = null, disk_total_gb: number | null = null;
  try {
    const s = await statfs(process.env.NAVIRACK_DATA_PATH ?? '/');
    disk_total_gb = Math.round((s.blocks * s.bsize) / 1e8) / 10;
    disk_used_gb = Math.round(((s.blocks - s.bavail) * s.bsize) / 1e8) / 10;
  } catch { /* unavailable */ }
  const total = os.totalmem(), free = os.freemem();
  return { cpu_pct: cpuPercent(), load1: Math.round(os.loadavg()[0] * 100) / 100, mem_used_mb: Math.round((total - free) / 1048576), mem_total_mb: Math.round(total / 1048576),
    disk_used_gb, disk_total_gb, panel_rss_mb: Math.round(process.memoryUsage().rss / 1048576) };
}

export interface LoadNow { cpu_pct: number; load: number; mem_pct: number }
/** Processes running or waiting for the disk at this instant, the panel's own reading left out. */
async function activeProcesses(): Promise<number> {
  const stat = await readFile('/proc/stat', 'utf8').catch(() => '');
  const n = (key: string) => Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(stat)?.[1] ?? NaN);
  const active = n('procs_running') - 1 + n('procs_blocked');
  return Number.isFinite(active) ? Math.max(0, active) : os.loadavg()[0];
}
/**
 * The server over the next seconds only. The minute's sample and the kernel's load average still hold work that has just
 * ended; this holds none of it. Kept apart from the samples: their window is not shortened. Null when
 * cut short.
 */
export async function readLoadNow(signal?: AbortSignal, seconds = 10): Promise<LoadNow | null> {
  const from = cpuTimes();
  let active = 0;
  for (let i = 0; i < seconds; i++) {
    await sleep(1000, undefined, { signal }).catch(() => undefined);
    if (signal?.aborted) return null;
    active += await activeProcesses();
  }
  const to = cpuTimes(), total = to.total - from.total;
  return { cpu_pct: total > 0 ? 100 * (1 - (to.idle - from.idle) / total) : 0, load: active / seconds, mem_pct: 100 * (1 - os.freemem() / os.totalmem()) };
}

export async function recordSample(ctx: Ctx, at: Date, s: HostSample) {
  await ctx.db.query(`INSERT INTO host_samples (at, cpu_pct, load1, mem_used_mb, mem_total_mb, disk_used_gb, disk_total_gb, panel_rss_mb)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (at) DO NOTHING`,
    [at.toISOString(), s.cpu_pct, s.load1, s.mem_used_mb, s.mem_total_mb, s.disk_used_gb, s.disk_total_gb, s.panel_rss_mb]);
}

const staffEmails = async (ctx: Ctx) => (await ctx.db.query(`SELECT email FROM users WHERE (role IN ('superadmin','technician') OR staff_role IS NOT NULL) AND NOT disabled`)).rows.map((r: any) => r.email as string);

/** Health thresholds of the server, set by the platform owner (navirack_meta `health-thresholds`). */
export const healthSchema = z.object({
  cpuPct: z.number().int().min(50).max(100).default(90),
  cpuMinutes: z.number().int().min(2).max(60).default(10),
  memPct: z.number().int().min(50).max(99).default(92),
  diskPct: z.number().int().min(50).max(99).default(85),
  loadPerCpu: z.number().min(0.5).max(20).default(2),
  // Alert when the disk trend of the last 7 days says it will be full within this many days (0 = never).
  diskForecastDays: z.number().int().min(0).max(90).default(7),
  // Also send a message when a problem is over.
  notifyRecovery: z.boolean().default(true),
});
export type HealthThresholds = z.infer<typeof healthSchema>;
export const HEALTH_KEY = 'health-thresholds';

export async function getHealthThresholds(db: Queryable): Promise<HealthThresholds> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [HEALTH_KEY])).rows[0]?.value;
  let obj: Record<string, unknown> = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { /* default */ }
  // Every valid stored value is kept, each invalid one falls back to its default.
  const out: Record<string, unknown> = {};
  for (const [k, field] of Object.entries(healthSchema.shape)) {
    const r = (field as z.ZodTypeAny).safeParse(obj[k]);
    out[k] = r.success ? r.data : (field as z.ZodTypeAny).parse(undefined);
  }
  return out as HealthThresholds;
}

/**
 * Days until the disk is full, from a least-squares line through the hourly disk figures of the last 7 days.
 * null when the trend is flat or falling, or with less than 24 hours of figures.
 */
export function diskForecastDays(points: { t: number; used: number }[], total: number): number | null {
  if (points.length < 24 || !(total > 0)) return null;
  const n = points.length;
  const mx = points.reduce((s, p) => s + p.t, 0) / n, my = points.reduce((s, p) => s + p.used, 0) / n;
  let num = 0, den = 0;
  for (const p of points) { num += (p.t - mx) * (p.used - my); den += (p.t - mx) ** 2; }
  if (den === 0) return null;
  const perMs = num / den;
  if (perMs <= 0) return null;
  const last = points[n - 1];
  const days = (total - last.used) / perMs / 86400_000;
  return Math.max(0, Math.round(days * 10) / 10);
}

export interface HealthCheck { kind: 'cpu' | 'load' | 'memory' | 'disk' | 'disk-forecast'; status: 'ok' | 'alert' | 'unknown'; value: number | null; threshold: number; text: string }

/** The server's health now, against the thresholds. */
export async function healthChecks(ctx: Ctx, now: Date, th?: HealthThresholds): Promise<HealthCheck[]> {
  th ??= await getHealthThresholds(ctx.db);
  const r = (await ctx.db.query(`SELECT avg(cpu_pct) AS cpu, avg(load1) AS load, count(*)::int AS n FROM host_samples WHERE at > $1`, [new Date(now.getTime() - th.cpuMinutes * 60_000).toISOString()])).rows[0];
  const last = (await ctx.db.query(`SELECT * FROM host_samples WHERE at > $1 ORDER BY at DESC LIMIT 1`, [new Date(now.getTime() - 10 * 60_000).toISOString()])).rows[0];
  const unknown = (kind: HealthCheck['kind'], threshold: number): HealthCheck => ({ kind, status: 'unknown', value: null, threshold, text: t('No recent measurement') });
  if (!last) return [unknown('cpu', th.cpuPct), unknown('load', th.loadPerCpu), unknown('memory', th.memPct), unknown('disk', th.diskPct)];
  const checks: HealthCheck[] = [];
  // Processor: the average over the window, once most of its minutes were measured.
  const cpu = Math.round(Number(r.cpu) * 10) / 10;
  checks.push(r.n >= Math.max(2, Math.floor(th.cpuMinutes * 0.8))
    ? { kind: 'cpu', status: cpu >= th.cpuPct ? 'alert' : 'ok', value: cpu, threshold: th.cpuPct, text: t('CPU at {value} % on average for {minutes} minutes.', { value: Math.round(cpu), minutes: th.cpuMinutes }) }
    : unknown('cpu', th.cpuPct));
  const cpus = os.cpus().length || 1;
  // The load too: a backup or a build raises it for a few minutes, which is no reason to write to the team.
  const load1 = Math.round(Number(r.load ?? last.load1) * 100) / 100;
  const load = Math.round((load1 / cpus) * 100) / 100;
  checks.push(r.n >= Math.max(2, Math.floor(th.cpuMinutes * 0.8))
    ? { kind: 'load', status: load >= th.loadPerCpu ? 'alert' : 'ok', value: load, threshold: th.loadPerCpu, text: t('Load {value} per processor ({load1} for {cpus} processors).', { value: load, load1, cpus }) }
    : unknown('load', th.loadPerCpu));
  const mem = Math.round((1000 * last.mem_used_mb) / Math.max(1, last.mem_total_mb)) / 10;
  checks.push({ kind: 'memory', status: mem >= th.memPct ? 'alert' : 'ok', value: mem, threshold: th.memPct, text: t('Memory used: {mem_used_mb} MB of {mem_total_mb} MB.', { mem_used_mb: last.mem_used_mb, mem_total_mb: last.mem_total_mb }) });
  if (last.disk_total_gb) {
    const disk = Math.round((1000 * last.disk_used_gb) / last.disk_total_gb) / 10;
    checks.push({ kind: 'disk', status: disk >= th.diskPct ? 'alert' : 'ok', value: disk, threshold: th.diskPct,
      text: t('Disk {value} % full ({disk_used_gb} GB of {disk_total_gb} GB).', { value: Math.round(disk), disk_used_gb: last.disk_used_gb, disk_total_gb: last.disk_total_gb }) });
    if (th.diskForecastDays > 0) {
      const pts = (await ctx.db.query(`SELECT hour, disk_used_gb FROM host_samples_hourly WHERE hour > $1 AND disk_used_gb IS NOT NULL ORDER BY hour`,
        [new Date(now.getTime() - 7 * 86400_000).toISOString()])).rows.map((p: any) => ({ t: new Date(p.hour).getTime(), used: Number(p.disk_used_gb) }));
      const days = diskForecastDays(pts, Number(last.disk_total_gb));
      checks.push({ kind: 'disk-forecast', status: days == null ? (pts.length < 24 ? 'unknown' : 'ok') : days <= th.diskForecastDays ? 'alert' : 'ok', value: days, threshold: th.diskForecastDays,
        text: days == null ? t('The disk is not filling up.') : t('At the pace of the last 7 days, the disk will be full in {days} days.', { days }) });
    }
  } else checks.push(unknown('disk', th.diskPct));
  return checks;
}

/**
 * Alerts the team when a check passes its threshold (at most once per kind every 6 hours while it lasts) and,
 * if asked, once when it is back to normal. A value going back and forth around its threshold counts as the same problem:
 * nothing more is sent before those 6 hours. Open problems are kept in navirack_meta `health-open`.
 */
export async function resourceAlerts(ctx: Ctx, now: Date) {
  const th = await getHealthThresholds(ctx.db);
  const checks = await healthChecks(ctx, now, th);
  const openRaw = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='health-open'`)).rows[0]?.value;
  let open: Record<string, string> = {};
  try { open = openRaw ? JSON.parse(openRaw) : {}; } catch { /* reset */ }
  const sent: string[] = [];
  for (const c of checks) {
    if (c.status === 'alert') {
      const key = `server-alert:${c.kind}`;
      const prev = (await ctx.db.query(`SELECT last_run FROM scheduler_runs WHERE job=$1`, [key])).rows[0];
      if (prev && now.getTime() - new Date(prev.last_run).getTime() < 6 * 3600_000) continue;
      await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=$2`, [key, now.toISOString()]);
      open[c.kind] ??= now.toISOString();
      for (const to of await staffEmails(ctx)) await queueMail(ctx.db, to, 'server.alert', { kind: c.kind, text: c.text });
      await audit(ctx.db, { action: 'server.health_alert', details: { kind: c.kind, value: c.value, threshold: c.threshold } });
      sent.push(c.kind);
    } else if (c.status === 'ok' && open[c.kind]) {
      const since = open[c.kind];
      delete open[c.kind];
      if (th.notifyRecovery) for (const to of await staffEmails(ctx)) await queueMail(ctx.db, to, 'server.recovered', { kind: c.kind, text: c.text, since });
      sent.push(`${c.kind}:recovered`);
    }
  }
  await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ('health-open',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify(open)]);
  return sent;
}

/** Hourly averages/peaks for finished hours, then pruning (minute detail 48 h, hourly 90 days). */
export async function rollupHost(ctx: Ctx, now: Date) {
  await ctx.db.query(
    `INSERT INTO host_samples_hourly (hour, cpu_avg, cpu_max, load_max, mem_used_avg, mem_used_max, mem_total_mb, disk_used_gb, disk_total_gb, panel_rss_max)
     SELECT date_trunc('hour', at), avg(cpu_pct), max(cpu_pct), max(load1), avg(mem_used_mb)::int, max(mem_used_mb), max(mem_total_mb), max(disk_used_gb), max(disk_total_gb), max(panel_rss_mb)
       FROM host_samples WHERE at < date_trunc('hour', $1::timestamptz) GROUP BY 1
     ON CONFLICT (hour) DO NOTHING`, [now.toISOString()]);
  await ctx.db.query(`DELETE FROM host_samples WHERE at < $1`, [new Date(now.getTime() - 48 * 3600_000).toISOString()]);
  await ctx.db.query(`DELETE FROM host_samples_hourly WHERE hour < $1`, [new Date(now.getTime() - 90 * 86400_000).toISOString()]);
}

/** SSH events from the agent: daily counters per address, each successful login kept, alert on a new address. */
export async function ingestHostAuth(ctx: Ctx, now: Date) {
  const cur = (await ctx.db.query(`SELECT last_run FROM scheduler_runs WHERE job='cursor:host-auth'`)).rows[0];
  const since = cur ? new Date(cur.last_run) : new Date(now.getTime() - 3600_000);
  const events = await ctx.agent.hostAuthEvents(since).catch(() => null);
  if (!events) return 0;
  const { getBanSettings, recordFailure } = await import('./ip-bans.js');
  const oldest = now.getTime() - (await getBanSettings(ctx.db))['host-ssh'].windowMin * 60_000;
  // An unknown user with a password makes two lines, "Invalid user" then "Failed password": one attempt.
  const refused = new Set(events.filter((e) => e.kind === 'failure').map((e) => `${e.ip} ${e.user}`));
  for (const e of events) {
    const day = e.at.slice(0, 10);
    await ctx.db.query(
      `INSERT INTO host_access_daily (day, ip, kind, count, users, first_at, last_at) VALUES ($1,$2,$3,1,ARRAY[$4::text],$5,$5)
       ON CONFLICT (day, ip, kind) DO UPDATE SET count = host_access_daily.count + 1, last_at = GREATEST(host_access_daily.last_at, EXCLUDED.last_at),
         users = CASE WHEN $4 = ANY(host_access_daily.users) OR cardinality(host_access_daily.users) >= 5 THEN host_access_daily.users ELSE host_access_daily.users || $4::text END`,
      [day, e.ip, e.kind, e.user.slice(0, 64), e.at]);
    // Failed SSH logins to the host count towards banning the address (services/ip-bans.ts), unless they are old: read
    // after a long stop, they are not failures of this minute.
    if ((e.kind === 'failure' || (e.kind === 'invalid_user' && !refused.has(`${e.ip} ${e.user}`))) && new Date(e.at).getTime() >= oldest) {
      await recordFailure(ctx.db, 'host-ssh', e.ip, 1, e.user.slice(0, 64));
    }
    if (e.kind === 'success') {
      const seen = (await ctx.db.query(`SELECT 1 FROM host_logins WHERE ip=$1 LIMIT 1`, [e.ip])).rows.length > 0;
      const first = (await ctx.db.query(`SELECT 1 FROM host_logins LIMIT 1`)).rows.length === 0;
      await ctx.db.query(`INSERT INTO host_logins (at, username, ip, method, new_ip) VALUES ($1,$2,$3,$4,$5)`, [e.at, e.user, e.ip, e.method ?? null, !seen && !first]);
      if (!seen && !first) for (const to of await staffEmails(ctx)) await queueMail(ctx.db, to, 'security.host_login', { user: e.user, ip: e.ip, at: e.at, method: e.method ?? '' });
    }
  }
  await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ('cursor:host-auth',$1) ON CONFLICT (job) DO UPDATE SET last_run=$1`, [now.toISOString()]);
  return events.length;
}

/** Previous day's logs compressed by the agent; archives and SSH counters kept `retentionDays` (default 365). */
export async function archiveYesterday(ctx: Ctx, now: Date, retentionDays = Number(process.env.LOG_ARCHIVE_DAYS ?? 365)) {
  const day = new Date(now.getTime() - 86400_000).toISOString().slice(0, 10);
  if ((await ctx.db.query(`SELECT 1 FROM log_archives WHERE day=$1 LIMIT 1`, [day])).rows.length) return [];
  const written = await ctx.agent.archiveLogs(day);
  for (const a of written) {
    await ctx.db.query(`INSERT INTO log_archives (day, name, original_bytes, compressed_bytes, sha256) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (day, name) DO NOTHING`,
      [day, a.name, a.originalBytes, a.compressedBytes, a.sha256]);
  }
  const limit = new Date(now.getTime() - retentionDays * 86400_000).toISOString().slice(0, 10);
  const old = (await ctx.db.query(`SELECT id, day::text AS day, name FROM log_archives WHERE day < $1 AND deleted_at IS NULL`, [limit])).rows;
  if (old.length) {
    await ctx.agent.deleteArchives(old.map((o: any) => ({ day: o.day, name: o.name })));
    await ctx.db.query(`UPDATE log_archives SET deleted_at=now() WHERE id = ANY($1)`, [old.map((o: any) => o.id)]);
  }
  await ctx.db.query(`DELETE FROM host_access_daily WHERE day < $1`, [limit]);
  await ctx.db.query(`DELETE FROM host_logins WHERE at < $1`, [limit]);
  return written;
}
