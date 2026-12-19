/** Resource usage per environment (with plan limits and 24 h history) and top consumers for staff. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, requireStaff } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { insertSample, TRAFFIC_SQL } from '../services/usage.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerUsage(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  // Current reading, plan limits and history: 24 h from the samples (traffic per sample), 7 or 30 days from the
  // hourly averages and peaks. `containers` is the detail of the last reading (site, workers, databases).
  app.get('/api/environments/:id/usage', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const { range } = z.object({ range: z.enum(['24h', '7d', '30d']).default('24h') }).parse(req.query);
    // No recent sample (new site, scheduler not run yet): take a live reading now.
    const recent = (await db.query(`SELECT 1 FROM usage_samples WHERE environment_id=$1 AND at > now() - interval '5 minutes'`, [env.id])).rows.length;
    if (!recent && env.orchestrator_ref) {
      try {
        await insertSample(ctx, env.id, new Date(), env.status === 'running', await ctx.agent.usage(env.slug));
      } catch { /* agent unreachable: show what we have */ }
    }
    const last = (await db.query(
      `SELECT at, cpu_pct, mem_mb, disk_mb, containers FROM usage_samples WHERE environment_id=$1 ORDER BY at DESC LIMIT 1`, [env.id])).rows[0] ?? null;
    let history;
    if (range === '24h') {
      history = (await db.query(
        `SELECT at, cpu_pct, mem_mb, disk_mb, round(rx::numeric, 1)::float AS net_rx_mb, round(tx::numeric, 1)::float AS net_tx_mb FROM (
           SELECT at, cpu_pct, mem_mb, disk_mb, ${TRAFFIC_SQL('net_rx_mb')} AS rx, ${TRAFFIC_SQL('net_tx_mb')} AS tx
             FROM usage_samples WHERE environment_id=$1 AND at > now() - interval '24 hours' - interval '10 minutes'
           WINDOW w AS (ORDER BY at)) x
          WHERE at > now() - interval '24 hours' ORDER BY at`, [env.id])).rows;
    } else {
      history = (await db.query(
        `SELECT hour AS at, round(cpu_avg::numeric, 1)::float AS cpu_pct, round(cpu_max::numeric, 1)::float AS cpu_max, mem_avg AS mem_mb, mem_max, disk_max AS disk_mb,
                round(net_rx_mb::numeric, 1)::float AS net_rx_mb, round(net_tx_mb::numeric, 1)::float AS net_tx_mb
           FROM usage_samples_hourly WHERE environment_id=$1 AND hour > now() - ($2 || ' days')::interval ORDER BY hour`, [env.id, range === '30d' ? '30' : '7'])).rows;
    }
    const traffic = history.reduce((s: { rx: number; tx: number }, h: any) => ({ rx: s.rx + (h.net_rx_mb ?? 0), tx: s.tx + (h.net_tx_mb ?? 0) }), { rx: 0, tx: 0 });
    return {
      range,
      current: last ? { at: last.at, cpu_pct: last.cpu_pct, mem_mb: last.mem_mb, disk_mb: last.disk_mb } : null,
      containers: last?.containers ?? [],
      limits: { cpu_pct: Math.round(Number(env.cpu_limit) * 100), mem_mb: env.memory_mb, disk_mb: env.disk_mb },
      traffic: { rx_mb: Math.round(traffic.rx * 10) / 10, tx_mb: Math.round(traffic.tx * 10) / 10 },
      history,
    };
  });

  app.get('/api/usage/top', async (req) => {
    requireStaff(me(req));
    return (await db.query(
      `SELECT DISTINCT ON (u.environment_id) u.environment_id, u.cpu_pct, u.mem_mb, u.disk_mb, u.at, e.name AS environment, e.status, s.name AS site, c.name AS client, c.private,
              p.memory_mb, p.disk_mb AS disk_limit
         FROM usage_samples u JOIN environments e ON e.id=u.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id
        WHERE u.at > now() - interval '1 hour'
        ORDER BY u.environment_id, u.at DESC`)).rows
      .sort((x: any, y: any) => y.mem_mb - x.mem_mb || y.cpu_pct - x.cpu_pct).slice(0, 10)
      // A private customer's load still counts on the server, but without naming its sites.
      .map((r: any) => (r.private ? { ...r, environment_id: null, environment: null, site: null } : r));
  });
}
