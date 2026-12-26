/** Site logs (access, errors, application) and uptime history. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { HttpError, maskSecrets } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { getResources } from '../lib/resources.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export function registerObservability(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/environments/:id/logs', async (req, reply) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'logs');
    const q = z.object({ kind: z.enum(['access', 'error', 'app']).default('error'), lines: z.coerce.number().int().min(10).max(2000).default(300),
      q: z.string().max(200).optional(), download: z.coerce.boolean().optional() }).parse(req.query);
    let lines = await ctx.agent.logs(env.slug, q.kind, q.lines).catch((e) => { throw new HttpError(502, `Logs indisponibles : ${(e as Error).message}`); });
    const secrets = Object.values(env.env_vars ?? {}).map(String).filter((s) => s.length >= 6);
    lines = lines.map((l) => maskSecrets(l, secrets));
    if (q.q) { const needle = q.q.toLowerCase(); lines = lines.filter((l) => l.toLowerCase().includes(needle)); }
    if (q.download) {
      return reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${env.slug}-${q.kind}.log"`).send(lines.join('\n') + '\n');
    }
    return { kind: q.kind, lines };
  });

  // On-demand HTTP/TLS diagnostic of the environment's public domains.
  app.get('/api/environments/:id/http-check', async (req) => {
    const a = me(req);
    const env = await envFor(ctx.db, a, z.coerce.number().int().positive().parse((req.params as any).id), 'view');
    const { defaultHttpChecker, publicDomains } = await import('../services/httpcheck.js');
    const domains = publicDomains(env.domains ?? []);
    return { checked_at: new Date().toISOString(), results: await Promise.all(domains.map((d) => (ctx.httpChecker ?? defaultHttpChecker)(d))) };
  });

  app.get('/api/environments/:id/uptime', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const interval_min = env.uptime_interval_min ?? (await getResources(db)).uptimeMin;
    // Each check stands for the time until the next one, two intervals at most: failures are looked at more often than
    // successes, and a pause in the monitoring counts for nothing.
    const stats = async (interval: string) => (await db.query(
      `SELECT sum(secs) AS n, sum(secs) FILTER (WHERE ok) AS up, round(avg(ms) FILTER (WHERE ok))::int AS avg_ms,
              round(avg(dns_ms) FILTER (WHERE ok))::int AS dns, round(avg(connect_ms) FILTER (WHERE ok))::int AS connect,
              round(avg(tls_ms) FILTER (WHERE ok))::int AS tls, round(avg(wait_ms) FILTER (WHERE ok))::int AS wait
         FROM (SELECT *, GREATEST(1, LEAST($3::int * 120, extract(epoch FROM COALESCE(lead(at) OVER (ORDER BY at), at + make_interval(secs => 60)) - at)))::float8 AS secs
                 FROM uptime_checks WHERE environment_id=$1 AND at > now() - $2::interval) x`, [env.id, interval, interval_min || 1440])).rows[0];
    const [d1, d7] = [await stats('24 hours'), await stats('7 days')];
    const pct = (s: any) => (s.n ? Math.round(((s.up ?? 0) / s.n) * 10000) / 100 : null);
    const history = (await db.query(`SELECT at, ok, status, ms, error FROM uptime_checks WHERE environment_id=$1 AND at > now() - interval '24 hours' ORDER BY at`, [env.id])).rows;
    const incidents = (await db.query(`SELECT at, error FROM uptime_checks WHERE environment_id=$1 AND NOT ok ORDER BY at DESC LIMIT 10`, [env.id])).rows;
    const steps = d1.wait == null ? null : { dns: d1.dns, connect: d1.connect, tls: d1.tls, wait: d1.wait };
    return { state: env.uptime_state, uptime24h: pct(d1), uptime7d: pct(d7), avg_ms: d1.avg_ms, steps, last: history.at(-1) ?? null, history, incidents, interval_min };
  });

  app.get('/api/uptime/down', async (req) => {
    const a = me(req);
    return (await db.query(
      `SELECT e.id, e.name AS environment, s.name AS site, c.name AS client, e.domains
         FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
        WHERE e.uptime_state='down' AND (($1::boolean AND NOT c.private) OR (s.client_id=$2 AND ($3::boolean OR EXISTS (SELECT 1 FROM site_permissions p WHERE p.site_id=s.id AND p.user_id=$4))))
        ORDER BY s.name`, [isStaff(a), a.clientId, a.clientRole === 'owner', a.id])).rows;
  });
}
