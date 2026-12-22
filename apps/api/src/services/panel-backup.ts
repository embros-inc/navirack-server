/**
 * Scheduled panel backups: every night (by default at 02:00 UTC) the panel's database and secrets go to a backup
 * destination, ideally off this server (S3 or compatible), so that a lost server is rebuilt with
 * `navirack restore-platform --kit <recovery kit>`. Sites keep their own schedules; a backup of everything stays a
 * manual action on the Backups page. Rows of scheduled panel backups older than the retention are forgotten here
 * (restic keeps each piece of data once: the nightly dumps cost little on the destination).
 */
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { getBackupPolicy } from './backup-policy.js';
import { nudgeWorker } from './operations.js';

export const PANEL_BACKUP_KEY = 'panel-backup-schedule';
export const panelBackupSchema = z.object({
  enabled: z.boolean().default(true),
  hour: z.number().int().min(0).max(23).default(2),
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

/** Queues tonight's panel backup when its hour has come and none ran in the last 20 hours. Returns its id. */
export async function schedulePanelBackup(ctx: Ctx, now: Date): Promise<number | null> {
  const s = await getPanelBackupSchedule(ctx.db);
  if (!s.enabled || now.getUTCHours() !== s.hour || !(await getBackupPolicy(ctx.db, now)).enabled) return null;
  const recent = (await ctx.db.query(
    `SELECT 1 FROM platform_backups WHERE status IN ('queued','running') OR (scheduled AND created_at > $1::timestamptz - interval '20 hours') LIMIT 1`, [now.toISOString()])).rows.length;
  if (recent) return null;
  // A destination that was deleted falls back to the default one.
  const target = (s.targetId && (await ctx.db.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [s.targetId])).rows.length ? s.targetId : null)
    ?? (await ctx.db.query(`SELECT id FROM backup_targets WHERE is_default`)).rows[0]?.id ?? null;
  const p = (await ctx.db.query(`INSERT INTO platform_backups (note, target_id, scope, scheduled) VALUES ($1,$2,'panel',true) RETURNING id`,
    ['Sauvegarde du panneau (planifiée)', target])).rows[0];
  await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES (NULL,'platform-backup',$1)`, [JSON.stringify({ platformBackupId: p.id })]);
  nudgeWorker();
  return p.id;
}

/** Scheduled panel backups older than the retention are forgotten (the latest successful one always stays). */
export async function purgePanelBackups(db: Queryable, now: Date) {
  const s = await getPanelBackupSchedule(db);
  await db.query(
    `DELETE FROM platform_backups WHERE scheduled AND scope='panel' AND created_at < $1::timestamptz - make_interval(days => $2::int)
        AND id <> COALESCE((SELECT max(id) FROM platform_backups WHERE scope='panel' AND status='succeeded'), 0)`, [now.toISOString(), s.keepDays]);
}
