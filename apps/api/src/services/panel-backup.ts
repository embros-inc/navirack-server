/**
 * Scheduled panel backups: every night (by default at 05:00 UTC, after the sites) the panel's database and secrets go
 * to a backup destination, ideally off this server (S3 or compatible), so that a lost server is rebuilt with
 * `navirack restore-platform --kit <recovery kit>`. The panel is also saved again after a round of site backups: only
 * a copy made later knows them, and the sites of a lost server are restored from the backups the panel knows.
 * Scheduled backups older than the retention are forgotten here, on their destination too.
 */
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { t } from '../lib/i18n.js';
import { getBackupPolicy } from './backup-policy.js';
import { forgetByTarget } from './backups.js';
import { nudgeWorker } from './operations.js';

export const PANEL_BACKUP_KEY = 'panel-backup-schedule';
export const panelBackupSchema = z.object({
  enabled: z.boolean().default(true),
  hour: z.number().int().min(0).max(23).default(5),
  // null: the default destination.
  targetId: z.number().int().positive().nullable().default(null),
  keepDays: z.number().int().min(1).max(365).default(30),
}).strict();
export type PanelBackupSchedule = z.infer<typeof panelBackupSchema>;

export async function getPanelBackupSchedule(db: Queryable): Promise<PanelBackupSchedule> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [PANEL_BACKUP_KEY])).rows[0]?.value;
  try { return panelBackupSchema.parse(raw ? JSON.parse(raw) : {}); } catch { return panelBackupSchema.parse({}); }
}

export async function setPanelBackupSchedule(db: Queryable, s: PanelBackupSchedule) {
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [PANEL_BACKUP_KEY, JSON.stringify(s)]);
}

/**
 * Queues a panel backup when one is due, and returns its id. Due: at the chosen hour, once; at any hour when the last one is more than a day old (the panel was stopped at that hour); an hour after
 * the last one when sites were saved since, once their round is over.
 */
export async function schedulePanelBackup(ctx: Ctx, now: Date): Promise<number | null> {
  const s = await getPanelBackupSchedule(ctx.db);
  if (!s.enabled || !(await getBackupPolicy(ctx.db, now)).enabled) return null;
  if ((await ctx.db.query(`SELECT 1 FROM platform_backups WHERE status IN ('queued','running') LIMIT 1`)).rows.length) return null;
  const last = (await ctx.db.query(`SELECT max(created_at) AS at FROM platform_backups WHERE scheduled`)).rows[0].at;
  const age = last ? now.getTime() - new Date(last).getTime() : Infinity;
  const hour = 3600_000;
  const nightly = now.getUTCHours() === s.hour ? age > now.getTime() % hour : last != null && age > 25 * hour;
  if (!nightly) {
    if (!last || age < hour) return null;
    const newer = (await ctx.db.query(
      // Copies deleted by hand count too: a server rebuilt from an older copy of the panel would look for them.
      `SELECT EXISTS (SELECT 1 FROM backups WHERE (status='succeeded' AND finished_at > $1) OR deleted_at > $1) OR EXISTS (SELECT 1 FROM mail_backups WHERE deleted_at > $1) AS yes,
              EXISTS (SELECT 1 FROM backups WHERE status IN ('queued','running')) AS busy`, [last])).rows[0];
    if (!newer.yes || newer.busy) return null;
  }
  // A destination that was deleted falls back to the default one.
  const target = (s.targetId && (await ctx.db.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [s.targetId])).rows.length ? s.targetId : null)
    ?? (await ctx.db.query(`SELECT id FROM backup_targets WHERE is_default`)).rows[0]?.id ?? null;
  // Together: a set without its operation is closed as interrupted (finalizePlatformBackups).
  const p = await ctx.db.tx(async (q) => {
    const row = (await q.query(`INSERT INTO platform_backups (note, target_id, scope, scheduled, created_at) VALUES ($1,$2,'panel',true,$3) RETURNING id`,
      [t('Backup of the panel (scheduled)'), target, now.toISOString()])).rows[0];
    await q.query(`INSERT INTO operations (environment_id, kind, payload) VALUES (NULL,'platform-backup',$1)`, [JSON.stringify({ platformBackupId: row.id })]);
    return row;
  });
  nudgeWorker();
  return p.id;
}

/** The panel's database and its secrets are two snapshots, recorded together (« db+secrets »). */
export const panelRefs = (ref: string | null) => String(ref ?? '').split('+').filter(Boolean);

/** The nightly panel backups that the settings of the moment no longer keep at `now`, the oldest first. */
export async function outlivedPanels(q: Queryable, now: Date): Promise<{ id: number; panel_ref: string | null; target_id: number | null }[]> {
  const s = await getPanelBackupSchedule(q);
  return (await q.query(
    `SELECT id, panel_ref, target_id FROM platform_backups p
      WHERE scheduled AND scope='panel' AND status NOT IN ('queued','running')
        AND id <> COALESCE((SELECT max(id) FROM platform_backups WHERE scope='panel' AND status='succeeded' AND deleted_at IS NULL), 0)
        AND (created_at < $1::timestamptz - make_interval(days => $2::int)
          OR (created_at < $1::timestamptz - interval '2 days' AND EXISTS (
                SELECT 1 FROM platform_backups x WHERE x.scheduled AND x.scope='panel' AND x.status='succeeded' AND x.deleted_at IS NULL AND x.id > p.id
                   AND (x.created_at AT TIME ZONE 'UTC')::date = (p.created_at AT TIME ZONE 'UTC')::date)))
      ORDER BY id`, [now.toISOString(), s.keepDays])).rows;
}

/**
 * Forgets the scheduled panel backups past the retention, and keeps a single one per day after two days. The latest
 * successful one always stays. A row goes only once its snapshots are gone from the destination.
 */
export async function purgePanelBackups(ctx: Ctx, now: Date) {
  const rows = (await outlivedPanels(ctx.db, now)).slice(0, 200);
  await forgetByTarget(ctx, rows, (r) => panelRefs(r.panel_ref), (ids) => ctx.db.query(`DELETE FROM platform_backups WHERE id = ANY($1)`, [ids]));
  await forgetDeletedPanels(ctx); // those deleted by hand while their destination was out of reach
}

/** Removes the panel copies deleted by hand from their destinations; their rows stay (schedulePanelBackup counts from them). */
export async function forgetDeletedPanels(ctx: Ctx): Promise<string[]> {
  const rows = (await ctx.db.query(`SELECT id, panel_ref, target_id FROM platform_backups WHERE deleted_at IS NOT NULL AND panel_ref IS NOT NULL ORDER BY id LIMIT 200`)).rows;
  return forgetByTarget(ctx, rows, (r) => panelRefs(r.panel_ref), (ids) => ctx.db.query(`UPDATE platform_backups SET panel_ref=NULL WHERE id = ANY($1)`, [ids]));
}
