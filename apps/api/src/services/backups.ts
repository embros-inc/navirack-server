/**
 * Backup destinations, schedules, retention, keep-or-revert restores and platform-wide backups.
 * Heavy work (restic, dumps, compression) runs on the host through the agent; the panel only records results.
 */
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { decryptSecret } from '../lib/core.js';
import { repositoryOf, type TargetSpec } from '../lib/backup-targets.js';

/** Days during which a restore can be reverted before it is kept automatically. */
export const DECIDE_DAYS = 7;

export async function targetSpec(ctx: Ctx, targetId: number | null | undefined): Promise<TargetSpec | null> {
  const t = (await ctx.db.query(
    targetId ? `SELECT * FROM backup_targets WHERE id=$1` : `SELECT * FROM backup_targets WHERE is_default LIMIT 1`, targetId ? [targetId] : [])).rows[0];
  if (!t) return null; // agent's built-in local repository
  return {
    id: t.id, provider: t.provider, repository: repositoryOf(t), repoPassword: decryptSecret(ctx.cfg.appKey, t.repo_password_enc),
    accessKey: t.access_key ?? undefined, secretKey: t.secret_enc ? decryptSecret(ctx.cfg.appKey, t.secret_enc) : undefined, region: t.region ?? undefined,
  };
}

/** Hours (UTC) at which an environment is backed up: explicit list, or the single legacy hour. */
export const hoursOf = (env: { backup_hours?: number[] | null; backup_hour: number }) => env.backup_hours?.length ? env.backup_hours : [env.backup_hour];

/** Spreads n backups evenly over the day starting at `first`. */
export const spread = (n: number, first = 2) => [...new Set(Array.from({ length: n }, (_, i) => (first + Math.round((i * 24) / n)) % 24))].sort((a, b) => a - b);

/** Scheduled backups due this hour (one per environment per hour slot). */
export async function scheduleBackups(ctx: Ctx, now: Date, enqueue: (q: Queryable, envId: number, kind: any, payload: any, by: number | null) => Promise<unknown>) {
  const hourStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  const { rows } = await ctx.db.query(
    `SELECT e.id, e.backup_target_id FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
      WHERE c.status='active' AND e.orchestrator_ref IS NOT NULL
        AND $1 = ANY(COALESCE(NULLIF(e.backup_hours, '{}'), ARRAY[e.backup_hour]))
        AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.environment_id=e.id AND b.kind='scheduled' AND b.created_at >= $2)`,
    [now.getUTCHours(), hourStart.toISOString()]);
  for (const r of rows) {
    const b = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, target_id, created_at) VALUES ($1,'scheduled','Sauvegarde programmée',$2,$3) RETURNING id`, [r.id, r.backup_target_id, now.toISOString()])).rows[0];
    await enqueue(ctx.db, r.id, 'backup', { backupId: b.id }, null);
  }
  return rows.length;
}

/**
 * Retention: keeps the N latest scheduled backups when the environment sets a count, otherwise the plan's
 * number of days; safety backups of a restore that is still to decide are kept. Expired snapshots are
 * forgotten on their destination so the space is really freed.
 */
export async function applyRetention(ctx: Ctx, now: Date) {
  await ctx.db.query(
    `UPDATE backups SET status='expired' WHERE id IN (
       SELECT id FROM (SELECT b.id, e.backup_keep_last AS k, row_number() OVER (PARTITION BY b.environment_id ORDER BY b.id DESC) AS rn
                         FROM backups b JOIN environments e ON e.id=b.environment_id
                        WHERE b.kind='scheduled' AND b.status='succeeded' AND e.backup_keep_last IS NOT NULL) x WHERE rn > k)`);
  await ctx.db.query(
    `UPDATE backups SET status='expired' WHERE status='succeeded' AND kind NOT IN ('evidence') AND retain_until < $1
       AND id NOT IN (SELECT safety_backup_id FROM restores WHERE status IN ('to_decide','reverting') AND safety_backup_id IS NOT NULL)
       AND NOT (kind='scheduled' AND environment_id IN (SELECT id FROM environments WHERE backup_keep_last IS NOT NULL))`, [now.toISOString()]);
  const expired = (await ctx.db.query(`SELECT id, snapshot_ref, target_id FROM backups WHERE status='expired' AND snapshot_ref IS NOT NULL LIMIT 500`)).rows;
  const byTarget = new Map<number | null, any[]>();
  for (const b of expired) byTarget.set(b.target_id, [...(byTarget.get(b.target_id) ?? []), b]);
  for (const [tid, list] of byTarget) {
    try {
      await ctx.agent.forget(list.map((b) => b.snapshot_ref), await targetSpec(ctx, tid));
      await ctx.db.query(`UPDATE backups SET snapshot_ref=NULL WHERE id = ANY($1)`, [list.map((b) => b.id)]);
    } catch { /* destination unreachable: retried at the next run */ }
  }
  // Restores nobody decided on are kept after the deadline.
  await ctx.db.query(`UPDATE restores SET status='kept', decided_at=now() WHERE status='to_decide' AND decide_before < $1`, [now.toISOString()]);
}

/** Platform backups finish when every site backup of the set has finished. */
export async function finalizePlatformBackups(ctx: Ctx) {
  const open = (await ctx.db.query(`SELECT * FROM platform_backups WHERE status='running'`)).rows;
  for (const p of open) {
    const c = (await ctx.db.query(`SELECT count(*) FILTER (WHERE status IN ('queued','running'))::int AS pending, count(*) FILTER (WHERE status='failed')::int AS failed,
                                          count(*)::int AS total FROM backups WHERE platform_backup_id=$1`, [p.id])).rows[0];
    if (c.pending > 0) continue;
    const status = c.failed === 0 ? 'succeeded' : c.failed === c.total ? 'failed' : 'partial';
    await ctx.db.query(`UPDATE platform_backups SET status=$2, finished_at=now(), error=CASE WHEN $3::int > 0 THEN $3::int || ' site(s) en échec' END WHERE id=$1`, [p.id, status, c.failed]);
  }
}
