/**
 * Scheduled tasks. Runs are independent from the operations queue (a long task never blocks a deploy),
 * never overlap for the same job, are skipped while the site is stopped, and their output is masked
 * (variables never appear) and truncated. Owners are e-mailed when a job starts failing.
 */
import type { Ctx } from '../app-context.js';
import { maskSecrets } from '../lib/core.js';
import { nextRun } from '../lib/cron.js';
import { primaryServerId } from '../lib/placement.js';
import { envRecipients, queueMail } from './mail.js';
import { t } from '../lib/i18n.js';

export const MAX_OUTPUT = 16 * 1024;
export const KEEP_RUNS = 30;

export async function runJob(ctx: Ctx, jobId: number, trigger: 'schedule' | 'manual', now = new Date()) {
  const { db } = ctx;
  const job = (await db.query(
    `SELECT j.*, e.slug AS env_slug, e.status AS env_status, e.env_vars, e.id AS env_id, s.client_id, s.name AS site_name, e.name AS env_name
       FROM cron_jobs j JOIN environments e ON e.id=j.environment_id JOIN sites s ON s.id=e.site_id WHERE j.id=$1`, [jobId])).rows[0];
  if (!job) return null;
  if (trigger === 'schedule') await db.query(`UPDATE cron_jobs SET next_run_at=$2 WHERE id=$1`, [job.id, nextRun(job.schedule, now).toISOString()]);
  const skip = async (why: string) => (await db.query(
    `INSERT INTO cron_runs (job_id, trigger, status, output, finished_at) VALUES ($1,$2,'skipped',$3,now()) RETURNING *`, [job.id, trigger, why])).rows[0];
  if (job.env_status !== 'running') {
    const why: Record<string, string> = { deploying: t('Deploy in progress'), provisioning: t('Site being created'), stopped: t('Site stopped'), sleeping: 'Site en veille', suspended: 'Site suspendu', error: 'Site en erreur' };
    return skip(t('{value}: run skipped.', { value: why[job.env_status] ?? 'Site indisponible' }));
  }
  // Runs on the environment's primary server only (the agent router sends exec there); recorded for the history.
  const serverId = await primaryServerId(db, job.env_id);
  let run;
  try {
    run = (await db.query(`INSERT INTO cron_runs (job_id, trigger, server_id) VALUES ($1,$2,$3) RETURNING *`, [job.id, trigger, serverId])).rows[0];
  } catch {
    return skip(t('Previous run still in progress: no overlap.'));
  }
  ctx.bus.publish({ type: 'environment.updated', clientId: job.client_id, environmentId: job.env_id, data: { cron: job.id } });
  let exitCode: number, output: string;
  try {
    ({ exitCode, output } = await ctx.agent.exec(job.env_slug, job.command, job.timeout_s));
  } catch (e) {
    exitCode = -1; output = t('Cannot run: {value}', { value: (e as Error).message });
  }
  const secrets = Object.values(job.env_vars ?? {}).map(String).filter((s) => s.length >= 4);
  output = maskSecrets(output, secrets);
  if (output.length > MAX_OUTPUT) output = `${output.slice(0, MAX_OUTPUT)}\n… (sortie tronquée)`;
  const ok = exitCode === 0;
  await db.query(`UPDATE cron_runs SET status=$2, exit_code=$3, output=$4, finished_at=now() WHERE id=$1`, [run.id, ok ? 'succeeded' : 'failed', exitCode, output]);
  const failures = ok ? 0 : job.failures + 1;
  await db.query(`UPDATE cron_jobs SET last_status=$2, failures=$3 WHERE id=$1`, [job.id, ok ? 'succeeded' : 'failed', failures]);
  // Alert once when a job starts failing, not on every run.
  if (!ok && failures === 1) {
    for (const to of await envRecipients(db, job.client_id)) {
      await queueMail(db, to, 'cron.failed', { site: job.site_name, environment: job.env_name, job: job.name, exitCode });
    }
  }
  await db.query(`DELETE FROM cron_runs WHERE job_id=$1 AND id NOT IN (SELECT id FROM cron_runs WHERE job_id=$1 ORDER BY id DESC LIMIT ${KEEP_RUNS})`, [job.id]);
  ctx.bus.publish({ type: 'environment.updated', clientId: job.client_id, environmentId: job.env_id, data: { cron: job.id } });
  return (await db.query(`SELECT * FROM cron_runs WHERE id=$1`, [run.id])).rows[0];
}

/** Called by the scheduler. Due jobs start in the background; their completion is not awaited. */
export async function runDueJobs(ctx: Ctx, now = new Date(), opts: { await?: boolean } = {}) {
  // A run left "running" by a crash is closed once its timeout has long passed.
  await ctx.db.query(`UPDATE cron_runs r SET status='failed', output=COALESCE(output,'') || $2, finished_at=now()
                        FROM cron_jobs j WHERE j.id=r.job_id AND r.status='running' AND r.started_at < $1::timestamptz - make_interval(secs => j.timeout_s + 120)`, [now.toISOString(), t('Interrupted (server restart).')]);
  const candidates = (await ctx.db.query(
    `SELECT j.id, j.schedule, j.next_run_at FROM cron_jobs j JOIN environments e ON e.id=j.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
      WHERE j.enabled AND j.next_run_at <= $1 AND c.status='active' AND COALESCE(e.moved->>'state','') NOT IN ('closing','relay') ORDER BY j.next_run_at LIMIT 50`, [now.toISOString()])).rows;
  // Each due job is claimed by moving its next run forward only if nobody did it first: when several panel
  // processes share the database, a job still runs once.
  const due: { id: number }[] = [];
  for (const j of candidates) {
    const won = await ctx.db.query(`UPDATE cron_jobs SET next_run_at=$3 WHERE id=$1 AND next_run_at=$2 RETURNING id`,
      [j.id, j.next_run_at, nextRun(j.schedule, now).toISOString()]);
    if (won.rows.length) due.push(j);
  }
  const runs = due.map((j: { id: number }) => runJob(ctx, j.id, 'schedule', now).catch(() => null));
  if (opts.await) await Promise.all(runs);
  return due.length;
}
