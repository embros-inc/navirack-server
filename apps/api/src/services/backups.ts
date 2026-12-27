/**
 * Backup destinations, schedules, retention, keep-or-revert restores and platform-wide backups.
 * Heavy work (restic, dumps, compression) runs on the host through the agent; the panel only records results.
 */
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { decryptSecret, HttpError } from '../lib/core.js';
import { repositoryOf, type TargetSpec } from '../lib/backup-targets.js';
import { t } from '../lib/i18n.js';
import { PRIMARY_SERVER_JOIN } from '../lib/placement.js';
import { getBackupPolicy, hoursOf } from './backup-policy.js';
import { z } from 'zod';

/** Days during which a restore can be reverted before it is kept automatically. */
export const DECIDE_DAYS = 7;

export async function targetSpec(ctx: Ctx, targetId: number | null | undefined): Promise<TargetSpec | null> {
  const d = (await ctx.db.query(
    targetId ? `SELECT * FROM backup_targets WHERE id=$1` : `SELECT * FROM backup_targets WHERE is_default LIMIT 1`, targetId ? [targetId] : [])).rows[0];
  if (!d) return null; // agent's built-in local repository
  return {
    id: d.id, provider: d.provider, repository: repositoryOf(d), repoPassword: decryptSecret(ctx.cfg.appKey, d.repo_password_enc),
    accessKey: d.access_key ?? undefined, secretKey: d.secret_enc ? decryptSecret(ctx.cfg.appKey, d.secret_enc) : undefined, region: d.region ?? undefined,
  };
}

/**
 * Destination a finished backup was written to. No destination recorded means the agent's own repository on this
 * server, even when external storage became the default since.
 */
export const storedOn = (ctx: Ctx, targetId: number | null | undefined): Promise<TargetSpec | null> =>
  targetId ? targetSpec(ctx, targetId) : Promise.resolve(null);

/** Spreads n backups evenly over the day starting at `first`. */
export const spread = (n: number, first = 2) => [...new Set(Array.from({ length: n }, (_, i) => (first + Math.round((i * 24) / n)) % 24))].sort((a, b) => a - b);

/** Scheduled backups due this hour (one per environment per hour slot), unless they are switched off (everywhere or for the site). */
export async function scheduleBackups(ctx: Ctx, now: Date, enqueue: (q: Queryable, envId: number, kind: any, payload: any, by: number | null) => Promise<unknown>) {
  const policy = await getBackupPolicy(ctx.db, now);
  if (!policy.enabled) return 0;
  const hourStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  const { rows } = await ctx.db.query(
    `SELECT e.id, e.backup_target_id, e.backup_hours, e.backup_hour, p.backups_per_day_max
       FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id
      WHERE c.status='active' AND e.orchestrator_ref IS NOT NULL AND NOT e.backup_off AND COALESCE(e.moved->>'state','') NOT IN ('closing','relay')
        AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.environment_id=e.id AND b.kind='scheduled' AND b.created_at >= $1)`, [hourStart.toISOString()]);
  const due = rows.filter((e: any) => hoursOf(e, policy, e.backups_per_day_max).includes(now.getUTCHours()));
  for (const r of due) {
    const b = (await ctx.db.query(`INSERT INTO backups (environment_id, kind, note, target_id, created_at) VALUES ($1,'scheduled','Sauvegarde programmée',$2,$3) RETURNING id`, [r.id, r.backup_target_id, now.toISOString()])).rows[0];
    await enqueue(ctx.db, r.id, 'backup', { backupId: b.id }, null);
  }
  return due.length;
}

/**
 * Rotation of the backups kept on the server's own disk (no external storage, or a "Server disk" destination):
 * the latest backup of each of the last `daily` days, of the last `weekly` weeks and of the last `monthly` months,
 * like restic's keep-daily/weekly/monthly. The newest backup is always kept. Set on the Backups page.
 */
export const LOCAL_ROTATION_KEY = 'local-backup-rotation';
export const localRotationSchema = z.object({
  daily: z.number().int().min(1).max(90),
  weekly: z.number().int().min(0).max(52),
  monthly: z.number().int().min(0).max(36),
});
export type LocalRotation = z.infer<typeof localRotationSchema>;
export const LOCAL_ROTATION_DEFAULTS: LocalRotation = { daily: 7, weekly: 4, monthly: 3 };

/** Whether an administrator saved a rotation: until then, the plan's number of days is a minimum (applyRetention). */
export async function localRotationChosen(db: Queryable): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM navirack_meta WHERE key=$1`, [LOCAL_ROTATION_KEY])).rows.length > 0;
}

export async function getLocalRotation(db: Queryable): Promise<LocalRotation> {
  try {
    const v = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [LOCAL_ROTATION_KEY])).rows[0]?.value;
    const r = v ? localRotationSchema.safeParse({ ...LOCAL_ROTATION_DEFAULTS, ...JSON.parse(v) }) : null;
    if (r?.success) return r.data;
  } catch { /* unreadable: defaults */ }
  return { ...LOCAL_ROTATION_DEFAULTS };
}

export async function saveLocalRotation(db: Queryable, change: unknown): Promise<LocalRotation> {
  const r = localRotationSchema.safeParse(change);
  if (!r.success) throw new HttpError(422, t('Invalid data'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [LOCAL_ROTATION_KEY, JSON.stringify(r.data)]);
  return r.data;
}

const isoWeek = (d: Date) => {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = x.getUTCDay() || 7;
  x.setUTCDate(x.getUTCDate() + 4 - day);
  const y = x.getUTCFullYear();
  return `${y}-W${Math.ceil(((x.getTime() - Date.UTC(y, 0, 1)) / 86400_000 + 1) / 7)}`;
};

/** Ids to keep among one environment's backups (any order), by the rotation rules. */
export function rotationKeeps(list: { id: number; created_at: Date | string }[], r: LocalRotation): Set<number> {
  const sorted = [...list].map((b) => ({ id: b.id, at: new Date(b.created_at) })).sort((a, b) => b.at.getTime() - a.at.getTime() || b.id - a.id);
  const keep = new Set<number>();
  if (sorted[0]) keep.add(sorted[0].id);
  const rule = (n: number, bucket: (d: Date) => string) => {
    const seen = new Set<string>();
    for (const b of sorted) {
      if (seen.size >= n) break;
      const k = bucket(b.at);
      if (seen.has(k)) continue;
      seen.add(k);
      keep.add(b.id);
    }
  };
  rule(r.daily, (d) => d.toISOString().slice(0, 10));
  rule(r.weekly, isoWeek);
  rule(r.monthly, (d) => d.toISOString().slice(0, 7));
  return keep;
}

/** Scheduled backups stored on the server's disk, ruled by the rotation (environments that set no count of their own). */
const LOCAL_SCHEDULED = `b.kind='scheduled' AND (b.target_id IS NULL OR b.target_id IN (SELECT id FROM backup_targets WHERE provider='local'))
  AND b.environment_id IN (SELECT id FROM environments WHERE backup_keep_last IS NULL)`;

/** A backup that an operation reads or is about to read (restore, restore drill) stays until it is done. */
export const NOT_READ = `id NOT IN (SELECT (o.payload->>'backupId')::int FROM operations o WHERE o.status IN ('queued','running') AND o.payload->>'backupId' IS NOT NULL)`;

/** Removes the snapshots of the expired site backups (`byHand`: only those deleted by hand) from their destinations. Returns the errors of those that refused. */
export async function forgetExpired(ctx: Ctx, byHand = false): Promise<string[]> {
  const expired = (await ctx.db.query(
    // 500 at a time for each place: those waiting for a server switched off do not hold the others.
    `SELECT * FROM (SELECT x.*, row_number() OVER (PARTITION BY x.target_id, x.server_id ORDER BY x.id) AS n FROM (
       SELECT b.id, b.snapshot_ref, b.target_id, (SELECT s.id FROM environments e ${PRIMARY_SERVER_JOIN} WHERE e.id=b.environment_id) AS server_id
       FROM backups b WHERE b.status='expired' AND b.snapshot_ref IS NOT NULL ${byHand ? 'AND b.deleted_at IS NOT NULL' : ''} AND ${NOT_READ}) x) y WHERE n <= 500 ORDER BY id`)).rows;
  return forgetByTarget(ctx, expired, (b) => [b.snapshot_ref], (ids) => ctx.db.query(`UPDATE backups SET snapshot_ref=NULL WHERE id = ANY($1)`, [ids]));
}

/** One pass per destination and server: each one is cleaned once for all its snapshots, and one that fails (a server switched off) does not stop the others. */
export async function forgetByTarget(ctx: Ctx, rows: any[], refs: (row: any) => string[], done: (ids: number[]) => Promise<unknown>): Promise<string[]> {
  const groups = new Map<string, any[]>();
  for (const b of rows) { const key = `${b.target_id}:${b.server_id}`; groups.set(key, [...(groups.get(key) ?? []), b]); }
  const errors: string[] = [];
  for (const list of groups.values()) {
    const target = list[0].target_id as number | null;
    try {
      const all = list.flatMap(refs);
      if (all.length) await ctx.agent.forget(all, await storedOn(ctx, target));
      await done(list.map((b) => b.id));
    } catch (e) { errors.push(String((e as Error).message)); }
  }
  return errors;
}

/** Safety backups of a restore that is still to decide. */
const WAY_BACK = `SELECT safety_backup_id FROM restores WHERE status IN ('to_decide','reverting') AND safety_backup_id IS NOT NULL`;

/**
 * The site copies that the settings of the moment no longer keep at `now`. One that is being read, or is the way back of a
 * restore, is among them: it only waits (applyRetention). Those of every site, or of one.
 */
export async function outlivedBackups(q: Queryable, now: Date, environmentId: number | null = null): Promise<number[]> {
  const env = `($1::int IS NULL OR environment_id=$1::int)`;
  // Full backups first: a safety backup taken before a security fix holds the files only.
  const newest = `ORDER BY environment_id, (kind <> 'pre-change') DESC, id DESC`;
  const keep = (await q.query(
    `(SELECT DISTINCT ON (environment_id) id FROM backups WHERE ${env} AND status='succeeded' AND kind <> 'evidence' ${newest})
     UNION (SELECT DISTINCT ON (environment_id) id FROM backups WHERE ${env} AND status='succeeded' AND kind <> 'evidence' AND verify_status IS DISTINCT FROM 'failed' ${newest})`, [environmentId])).rows.map((b: any) => b.id as number);
  const drop = (await q.query(
    `SELECT id FROM (SELECT b.id, e.backup_keep_last AS k, row_number() OVER (PARTITION BY b.environment_id ORDER BY b.id DESC) AS rn
                       FROM backups b JOIN environments e ON e.id=b.environment_id
                      WHERE ${env} AND b.kind='scheduled' AND b.status='succeeded' AND e.backup_keep_last IS NOT NULL) x WHERE rn > k AND NOT (id = ANY($2::int[]))
     UNION
     SELECT id FROM backups WHERE ${env} AND status='succeeded' AND kind NOT IN ('evidence') AND retain_until < $3
        AND NOT (kind='scheduled' AND environment_id IN (SELECT id FROM environments WHERE backup_keep_last IS NOT NULL))
        AND id NOT IN (SELECT b.id FROM backups b WHERE ${LOCAL_SCHEDULED})
        AND NOT (id = ANY($2::int[]))`, [environmentId, keep, now.toISOString()])).rows.map((b: any) => b.id as number);
  // Rotation on the server's disk.
  const rotation = await getLocalRotation(q);
  const chosen = await localRotationChosen(q);
  const local = (await q.query(`SELECT b.id, b.environment_id, b.created_at, b.retain_until FROM backups b WHERE ${env} AND b.status='succeeded' AND ${LOCAL_SCHEDULED}`, [environmentId])).rows;
  const byEnv = new Map<number, any[]>();
  for (const b of local) { const list = byEnv.get(b.environment_id); if (list) list.push(b); else byEnv.set(b.environment_id, [b]); }
  const safe = new Set(keep);
  for (const list of byEnv.values()) {
    const kept = rotationKeeps(list, rotation);
    for (const b of list) if ((chosen || (b.retain_until && new Date(b.retain_until) < now)) && !kept.has(b.id) && !safe.has(b.id)) drop.push(b.id);
  }
  return drop;
}

/**
 * Retention: keeps the N latest scheduled backups when the environment sets a count, otherwise the plan's
 * number of days, or the rotation for those stored on the server's disk (as long as nobody saved a rotation, a backup
 * still within the plan's number of days stays, whatever the default rotation says); safety backups of a restore that is still to decide are kept. Expired snapshots are
 * forgotten on their destination so the space is really freed. The latest successful backup of a site never
 * expires, nor the latest one that did not fail its restore test: when the new ones fail, or stop (customer suspended,
 * backups switched off), it is the only way back.
 */
export async function applyRetention(ctx: Ctx, now: Date) {
  await ctx.db.query(`UPDATE backups SET status='expired' WHERE id = ANY($1::int[]) AND status='succeeded'
    AND id NOT IN (${WAY_BACK}) AND ${NOT_READ}`, [await outlivedBackups(ctx.db, now)]);
  await forgetExpired(ctx); // a destination out of reach: at the next run
  // Restores nobody decided on are kept after the deadline.
  await ctx.db.query(`UPDATE restores SET status='kept', decided_at=now() WHERE status='to_decide' AND decide_before < $1`, [now.toISOString()]);
}

/**
 * Platform backups: once every site of a set is done, queues its last step, the panel (runPlatformBackup). A set whose
 * operation was cut short (restart) goes on at that step, or is closed as failed when it had not started.
 */
export async function finalizePlatformBackups(ctx: Ctx) {
  const open = (await ctx.db.query(
    `SELECT p.id, p.status, p.scope, p.created_by FROM platform_backups p
      WHERE p.status IN ('queued','running')
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.kind='platform-backup' AND o.status IN ('queued','running') AND (o.payload->>'platformBackupId')::int = p.id)
        AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.platform_backup_id=p.id AND b.status IN ('queued','running'))`)).rows;
  for (const p of open) {
    if (p.status === 'queued' || p.scope === 'panel') {
      await ctx.db.query(`UPDATE platform_backups SET status='failed', finished_at=now(), error=$2 WHERE id=$1`, [p.id, t('Interrupted (server restart).')]);
      continue;
    }
    await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'platform-backup',$1,$2)`, [JSON.stringify({ platformBackupId: p.id }), p.created_by]);
    (await import('./operations.js')).nudgeWorker();
  }
}

/**
 * Once a day, tells the team what is no longer saved although it should be: sites and mailboxes without a successful backup
 * for two days, and the panel. One mail for all of them; a failure is also mailed to the customer when it happens.
 */
export async function reportStaleBackups(ctx: Ctx, now: Date): Promise<string[]> {
  if (!(await getBackupPolicy(ctx.db, now)).enabled) return [];
  const late = (await ctx.db.query(
    `SELECT e.slug FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
      WHERE c.status='active' AND e.orchestrator_ref IS NOT NULL AND NOT e.backup_off AND COALESCE(e.moved->>'state','') NOT IN ('closing','relay') AND e.created_at < $1::timestamptz - interval '48 hours'
        AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.environment_id=e.id AND b.status='succeeded' AND b.kind <> 'evidence' AND b.finished_at > $1::timestamptz - interval '48 hours')
      ORDER BY e.slug`, [now.toISOString()])).rows.map((r: any) => r.slug as string);
  const { getPanelBackupSchedule } = await import('./panel-backup.js');
  if ((await getPanelBackupSchedule(ctx.db)).enabled) {
    const p = (await ctx.db.query(
      `SELECT (SELECT min(created_at) FROM platform_backups) < $1::timestamptz - interval '48 hours' AS old,
              EXISTS (SELECT 1 FROM platform_backups WHERE panel_ref IS NOT NULL AND deleted_at IS NULL AND finished_at > $1::timestamptz - interval '48 hours') AS fresh`, [now.toISOString()])).rows[0];
    if (p.old && !p.fresh) late.unshift(t('Panel'));
  }
  late.push(...await (await import('./mail-backup.js')).staleMailboxes(ctx.db, now));
  if (late.length) {
    const { mailTeam } = await import('./mail.js');
    await mailTeam(ctx.db, 'backup.stale', { count: late.length, list: late.slice(0, 50).join('\n'), link: `${ctx.cfg.publicUrl}/backups` });
  }
  return late;
}
