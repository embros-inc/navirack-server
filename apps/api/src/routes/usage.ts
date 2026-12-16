/** Resource usage per environment (with plan limits and 24 h history) and top consumers for staff. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, requireStaff } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerUsage(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/environments/:id/usage', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    // No recent sample (new site, scheduler not run yet): take a live reading now.
    const recent = (await db.query(`SELECT 1 FROM usage_samples WHERE environment_id=$1 AND at > now() - interval '5 minutes'`, [env.id])).rows.length;
    if (!recent && env.orchestrator_ref) {
      try {
        const u = await ctx.agent.usage(env.slug);
        const running = env.status === 'running';
        await db.query(`INSERT INTO usage_samples (environment_id, cpu_pct, mem_mb, disk_mb) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [env.id, running ? u.cpuPct : 0, running ? Math.round(u.memMb) : 0, Math.round(u.diskMb)]);
      } catch { /* agent unreachable: show what we have */ }
    }
    const history = (await db.query(
      `SELECT at, cpu_pct, mem_mb, disk_mb FROM usage_samples WHERE environment_id=$1 AND at > now() - interval '24 hours' ORDER BY at`, [env.id])).rows;
    return {
      current: history.at(-1) ?? null,
      limits: { cpu_pct: Math.round(Number(env.cpu_limit) * 100), mem_mb: env.memory_mb, disk_mb: env.disk_mb },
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
