/**
 * Server monitoring with no extra process: the panel samples the host every minute from the kernel figures
 * Node exposes (processor time, load, memory are host-wide even inside a container), keeps minute detail
 * 48 hours and hourly averages/peaks 90 days. SSH events and daily compressed archives come from the agent.
 */
import os from 'node:os';
import { statfs } from 'node:fs/promises';
import type { Ctx } from '../app-context.js';
import { queueMail } from './mail.js';
import { t } from '../lib/i18n.js';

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

export async function recordSample(ctx: Ctx, at: Date, s: HostSample) {
  await ctx.db.query(`INSERT INTO host_samples (at, cpu_pct, load1, mem_used_mb, mem_total_mb, disk_used_gb, disk_total_gb, panel_rss_mb)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (at) DO NOTHING`,
    [at.toISOString(), s.cpu_pct, s.load1, s.mem_used_mb, s.mem_total_mb, s.disk_used_gb, s.disk_total_gb, s.panel_rss_mb]);
}

const staffEmails = async (ctx: Ctx) => (await ctx.db.query(`SELECT email FROM users WHERE (role IN ('superadmin','technician') OR staff_role IS NOT NULL) AND NOT disabled`)).rows.map((r: any) => r.email as string);

/** Alerts on sustained processor use, memory or disk pressure; at most one per kind every 6 hours. */
export async function resourceAlerts(ctx: Ctx, now: Date) {
  const r = (await ctx.db.query(`SELECT avg(cpu_pct) AS cpu, count(*)::int AS n, max(at) AS last FROM host_samples WHERE at > $1`, [new Date(now.getTime() - 10 * 60_000).toISOString()])).rows[0];
  const last = (await ctx.db.query(`SELECT * FROM host_samples ORDER BY at DESC LIMIT 1`)).rows[0];
  if (!last) return [];
  const alerts: { kind: string; text: string }[] = [];
  if (r.n >= 8 && Number(r.cpu) >= 90) alerts.push({ kind: 'cpu', text: t('CPU at {value} % on average for 10 minutes.', { value: Math.round(Number(r.cpu)) }) });
  if (last.mem_used_mb / last.mem_total_mb >= 0.92) alerts.push({ kind: 'memory', text: t('Memory used: {mem_used_mb} MB of {mem_total_mb} MB.', { mem_used_mb: last.mem_used_mb, mem_total_mb: last.mem_total_mb }) });
  if (last.disk_total_gb && last.disk_used_gb / last.disk_total_gb >= 0.85) alerts.push({ kind: 'disk', text: t('Disk {value} % full ({disk_used_gb} GB of {disk_total_gb} GB).', { value: Math.round((100 * last.disk_used_gb) / last.disk_total_gb), disk_used_gb: last.disk_used_gb, disk_total_gb: last.disk_total_gb }) });
  const sent: string[] = [];
  for (const a of alerts) {
    const key = `server-alert:${a.kind}`;
    const prev = (await ctx.db.query(`SELECT last_run FROM scheduler_runs WHERE job=$1`, [key])).rows[0];
    if (prev && now.getTime() - new Date(prev.last_run).getTime() < 6 * 3600_000) continue;
    await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=$2`, [key, now.toISOString()]);
    for (const to of await staffEmails(ctx)) await queueMail(ctx.db, to, 'server.alert', { kind: a.kind, text: a.text });
    sent.push(a.kind);
  }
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
  for (const e of events) {
    const day = e.at.slice(0, 10);
    await ctx.db.query(
      `INSERT INTO host_access_daily (day, ip, kind, count, users, first_at, last_at) VALUES ($1,$2,$3,1,ARRAY[$4::text],$5,$5)
       ON CONFLICT (day, ip, kind) DO UPDATE SET count = host_access_daily.count + 1, last_at = GREATEST(host_access_daily.last_at, EXCLUDED.last_at),
         users = CASE WHEN $4 = ANY(host_access_daily.users) OR cardinality(host_access_daily.users) >= 5 THEN host_access_daily.users ELSE host_access_daily.users || $4::text END`,
      [day, e.ip, e.kind, e.user.slice(0, 64), e.at]);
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
