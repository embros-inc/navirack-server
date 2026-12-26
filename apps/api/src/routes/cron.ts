/** Scheduled tasks API: list, create, edit, enable/disable, run now, delete, run history. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { describeCron, minIntervalMinutes, nextRun, parseCron } from '../lib/cron.js';
import { runJob } from '../services/cron.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
export const MAX_JOBS = 20;
export const MIN_INTERVAL_MIN = 5;

export const jobBody = z.object({
  name: z.string().trim().min(2).max(80),
  schedule: z.string().trim().max(100),
  command: z.string().trim().min(1).max(2000).refine((c) => !/[\0\r]/.test(c), t('Forbidden characters')),
  enabled: z.boolean().default(true),
  timeout_s: z.number().int().min(10).max(3600).default(300),
});

export function checkSchedule(expr: string) {
  try { parseCron(expr); } catch (e) { throw new HttpError(422, `Planification invalide : ${(e as Error).message}`, { schedule: (e as Error).message }); }
  if (minIntervalMinutes(expr) < MIN_INTERVAL_MIN) throw new HttpError(422, t('Minimum interval: {MIN_INTERVAL_MIN} minutes (shared hosting)', { MIN_INTERVAL_MIN }), { schedule: t('every {MIN_INTERVAL_MIN} minutes at most', { MIN_INTERVAL_MIN }) });
}

const view = (j: any) => ({ ...j, description: describeCron(j.schedule) });

export function registerCron(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const log = (a: Actor, env: any, action: string, details: Record<string, unknown>, ip: string) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip, clientId: env.client_id, environmentId: env.id, action: `cron.${action}`, details });

  async function jobFor(a: Actor, jobId: number, perm: 'view' | 'settings' | 'logs') {
    const job = (await db.query(`SELECT * FROM cron_jobs WHERE id=$1`, [jobId])).rows[0];
    if (!job) throw notFound(t('Task'));
    const env = await envFor(db, a, job.environment_id, perm);
    return { job, env };
  }

  app.get('/api/environments/:id/cron', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const jobs = (await db.query(
      `SELECT j.*, (SELECT row_to_json(r) FROM (SELECT id, status, exit_code, started_at, finished_at, trigger FROM cron_runs WHERE job_id=j.id ORDER BY id DESC LIMIT 1) r) AS last_run
         FROM cron_jobs j WHERE j.environment_id=$1 ORDER BY j.id`, [env.id])).rows;
    return { jobs: jobs.map(view), max: MAX_JOBS, minInterval: MIN_INTERVAL_MIN };
  });

  app.post('/api/environments/:id/cron', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = jobBody.parse(req.body);
    checkSchedule(b.schedule);
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM cron_jobs WHERE environment_id=$1`, [env.id])).rows[0].n);
    if (n >= MAX_JOBS) throw new HttpError(422, t('{MAX_JOBS} tasks at most per environment', { MAX_JOBS }));
    const job = (await db.query(
      `INSERT INTO cron_jobs (environment_id, name, schedule, command, enabled, timeout_s, next_run_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [env.id, b.name, b.schedule, b.command, b.enabled, b.timeout_s, nextRun(b.schedule, new Date()).toISOString(), a.id])).rows[0];
    await log(a, env, 'created', { name: b.name, schedule: b.schedule }, req.ip);
    return view(job);
  });

  app.put('/api/cron/:id', async (req) => {
    const a = me(req);
    const { job, env } = await jobFor(a, id.parse((req.params as { id: string }).id), 'settings');
    const b = jobBody.parse(req.body);
    checkSchedule(b.schedule);
    const r = (await db.query(
      `UPDATE cron_jobs SET name=$2, schedule=$3, command=$4, enabled=$5, timeout_s=$6, next_run_at=$7, failures=CASE WHEN $5 THEN failures ELSE 0 END WHERE id=$1 RETURNING *`,
      [job.id, b.name, b.schedule, b.command, b.enabled, b.timeout_s, nextRun(b.schedule, new Date()).toISOString()])).rows[0];
    await log(a, env, 'updated', { name: b.name, schedule: b.schedule, enabled: b.enabled }, req.ip);
    return view(r);
  });

  app.post('/api/cron/:id/run', async (req) => {
    const a = me(req);
    const { job, env } = await jobFor(a, id.parse((req.params as { id: string }).id), 'settings');
    await log(a, env, 'run', { name: job.name }, req.ip);
    const run = await runJob(ctx, job.id, 'manual');
    return run;
  });

  app.delete('/api/cron/:id', async (req) => {
    const a = me(req);
    const { job, env } = await jobFor(a, id.parse((req.params as { id: string }).id), 'settings');
    await db.query(`DELETE FROM cron_jobs WHERE id=$1`, [job.id]);
    await log(a, env, 'deleted', { name: job.name }, req.ip);
    return { ok: true };
  });

  app.get('/api/cron/:id/runs', async (req) => {
    const a = me(req);
    const { job } = await jobFor(a, id.parse((req.params as { id: string }).id), 'logs');
    return (await db.query(`SELECT * FROM cron_runs WHERE job_id=$1 ORDER BY id DESC LIMIT 30`, [job.id])).rows;
  });
}
