/** Resource usage sampling, disk quota alerts and queries for the screens. */
import type { Ctx } from '../app-context.js';
import type { EnvUsage } from '../agent.js';
import { audit } from '../lib/core.js';
import { envRecipients, queueMail } from './mail.js';

export const DISK_ALERT_PCT = 90;

/** Stores one reading of an environment. A stopped site records no processor, memory or traffic. */
export async function insertSample(ctx: Ctx, envId: number, at: Date, running: boolean, u: EnvUsage) {
  const containers = running && u.containers?.length
    ? u.containers.slice(0, 20).map((c) => ({ name: String(c.name).slice(0, 128), role: String(c.role).slice(0, 32), cpu_pct: c.cpuPct, mem_mb: Math.round(c.memMb), net_rx_mb: c.netRxMb, net_tx_mb: c.netTxMb }))
    : null;
  await ctx.db.query(
    `INSERT INTO usage_samples (environment_id, at, cpu_pct, mem_mb, disk_mb, net_rx_mb, net_tx_mb, containers) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [envId, at.toISOString(), running ? u.cpuPct : 0, running ? Math.round(u.memMb) : 0, Math.round(u.diskMb),
      running ? (u.netRxMb ?? null) : null, running ? (u.netTxMb ?? null) : null, containers ? JSON.stringify(containers) : null]);
}

/**
 * Traffic between consecutive samples. Docker's counters start again from zero when a container is recreated
 * (deploy, restart): a drop means a new container, whose whole counter is the traffic since then.
 */
export const TRAFFIC_SQL = (col: 'net_rx_mb' | 'net_tx_mb') =>
  `CASE WHEN ${col} IS NULL THEN 0 WHEN lag(${col}) OVER w IS NULL OR ${col} < lag(${col}) OVER w THEN CASE WHEN lag(at) OVER w IS NULL THEN 0 ELSE ${col} END ELSE ${col} - lag(${col}) OVER w END`;

/** Hourly averages and peaks of the finished hours (traffic summed), then pruning: samples 7 days, hours 35 days. */
export async function rollupUsage(ctx: Ctx, now = new Date()) {
  await ctx.db.query(
    `INSERT INTO usage_samples_hourly (environment_id, hour, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, net_rx_mb, net_tx_mb)
     SELECT environment_id, date_trunc('hour', at), avg(cpu_pct), max(cpu_pct), avg(mem_mb)::int, max(mem_mb), max(disk_mb), sum(rx), sum(tx)
       FROM (SELECT environment_id, at, cpu_pct, mem_mb, disk_mb, ${TRAFFIC_SQL('net_rx_mb')} AS rx, ${TRAFFIC_SQL('net_tx_mb')} AS tx
               FROM usage_samples WINDOW w AS (PARTITION BY environment_id ORDER BY at)) x
      WHERE at < date_trunc('hour', $1::timestamptz)
      GROUP BY 1, 2
     ON CONFLICT (environment_id, hour) DO NOTHING`, [now.toISOString()]);
  await ctx.db.query(`DELETE FROM usage_samples_hourly WHERE hour < $1::timestamptz - interval '35 days'`, [now.toISOString()]);
}

export async function sampleUsage(ctx: Ctx, now = new Date()) {
  const envs = (await ctx.db.query(
    `SELECT e.id, e.slug, e.name, e.status, s.client_id, s.name AS site_name, p.disk_mb
       FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id
      WHERE e.orchestrator_ref IS NOT NULL`)).rows;
  for (const e of envs) {
    let u;
    try { u = await ctx.agent.usage(e.slug); } catch { continue; }
    const running = e.status === 'running';
    // A stopped or sleeping site uses no CPU or memory: that is the point of stopping it.
    await insertSample(ctx, e.id, now, running, u);
    const pct = Math.round((u.diskMb / e.disk_mb) * 100);
    if (pct >= DISK_ALERT_PCT) {
      // At most one alert per environment per day.
      const key = `disk-alert:${e.id}`;
      const last = (await ctx.db.query(`SELECT last_run FROM scheduler_runs WHERE job=$1`, [key])).rows[0];
      if (!last || now.getTime() - new Date(last.last_run).getTime() > 24 * 3600_000) {
        await ctx.db.query(`INSERT INTO scheduler_runs (job, last_run) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET last_run=EXCLUDED.last_run`, [key, now.toISOString()]);
        for (const to of await envRecipients(ctx.db, e.client_id)) await queueMail(ctx.db, to, 'site.disk_quota', { site: e.site_name, environment: e.name, used: Math.round(u.diskMb), limit: e.disk_mb, pct });
        await audit(ctx.db, { clientId: e.client_id, environmentId: e.id, action: 'usage.disk_alert', details: { usedMb: Math.round(u.diskMb), limitMb: e.disk_mb } });
      }
    }
  }
  await ctx.db.query(`DELETE FROM usage_samples WHERE at < $1::timestamptz - interval '7 days'`, [now.toISOString()]);
  return envs.length;
}
