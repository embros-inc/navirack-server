/** Resource usage sampling, disk quota alerts and queries for the screens. */
import type { Ctx } from '../app-context.js';
import { audit } from '../lib/core.js';
import { envRecipients, queueMail } from './mail.js';

export const DISK_ALERT_PCT = 90;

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
    await ctx.db.query(`INSERT INTO usage_samples (environment_id, at, cpu_pct, mem_mb, disk_mb) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [e.id, now.toISOString(), running ? u.cpuPct : 0, running ? Math.round(u.memMb) : 0, Math.round(u.diskMb)]);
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
