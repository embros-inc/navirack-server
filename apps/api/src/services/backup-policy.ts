/**
 * Platform-wide policy of the automatic backups (superadmin, Backups page): the general switch, the hours of the
 * sites that set none of their own, and whether customers may switch the backups of their sites off.
 *
 * Switched off, nothing starts by itself any more: scheduled backups of the sites, backups of the mailboxes, nightly backup of the panel,
 * restore tests and integrity checks. Backups asked by hand still work, and so do the safety backups taken before a
 * restore, an update or a version change (they are what makes the way back possible). `resumeAt` brings everything
 * back by itself. Backups already made stay, and the latest one of each site never expires meanwhile (applyRetention).
 * Settings: navirack_meta `backup-policy`; one site: environments.backup_off.
 */
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { HttpError } from '../lib/core.js';
import { hoursSchema } from '../lib/scan-schedule.js';
import { t } from '../lib/i18n.js';

export const BACKUP_POLICY_KEY = 'backup-policy';
export const backupPolicySchema = z.object({
  enabled: z.boolean(),
  /** Switched off until this date; null: until someone switches it on again. */
  resumeAt: z.iso.datetime({ offset: true }).nullable(),
  /** Hours (UTC) of the sites that keep the platform schedule. */
  hours: hoursSchema,
  clientsMayDisable: z.boolean(),
}).strict();
export type BackupPolicy = z.infer<typeof backupPolicySchema>;
export const BACKUP_POLICY_DEFAULTS: BackupPolicy = { enabled: true, resumeAt: null, hours: [2], clientsMayDisable: false };

/** The policy as it applies at `now`: a pause whose date has passed is over. */
export async function getBackupPolicy(db: Queryable, now = new Date()): Promise<BackupPolicy> {
  let p: BackupPolicy = { ...BACKUP_POLICY_DEFAULTS };
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [BACKUP_POLICY_KEY])).rows[0]?.value;
  try {
    const r = raw ? backupPolicySchema.safeParse({ ...BACKUP_POLICY_DEFAULTS, ...JSON.parse(raw) }) : null;
    if (r?.success) p = r.data;
  } catch { /* unreadable: backups stay on */ }
  if (p.enabled || (p.resumeAt && new Date(p.resumeAt) <= now)) return { ...p, enabled: true, resumeAt: null };
  return p;
}

/**
 * Saves a change of the policy. Switching off also takes the automatic work still waiting out of the queue (what is
 * already running ends normally).
 */
export async function saveBackupPolicy(db: Queryable, change: unknown, now = new Date()): Promise<{ policy: BackupPolicy; cancelled: number }> {
  const before = await getBackupPolicy(db, now);
  const r = backupPolicySchema.safeParse({ ...before, ...(change as object ?? {}) });
  if (!r.success) throw new HttpError(422, t('Invalid data'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  const policy = r.data.enabled ? { ...r.data, resumeAt: null } : r.data;
  if (policy.resumeAt && new Date(policy.resumeAt) <= now) throw new HttpError(422, t('The date of the restart must be in the future'));
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [BACKUP_POLICY_KEY, JSON.stringify(policy)]);
  return { policy, cancelled: policy.enabled ? 0 : await cancelWaiting(db) };
}

/** Takes the automatic backups and checks that have not started out of the queue (all of them, or those of one site). */
export async function cancelWaiting(db: Queryable, envId: number | null = null): Promise<number> {
  const sites = (await db.query(
    `UPDATE operations o SET status='cancelled', finished_at=now()
       FROM backups b
      WHERE o.kind='backup' AND o.status='queued' AND b.id=(o.payload->>'backupId')::int AND b.kind='scheduled'
        AND ($1::int IS NULL OR o.environment_id=$1::int) RETURNING b.id`, [envId])).rows.map((x: any) => x.id as number);
  if (sites.length) await db.query(`DELETE FROM backups WHERE id = ANY($1) AND status='queued'`, [sites]);
  if (envId !== null) return sites.length;
  const checks = (await db.query(
    `UPDATE operations SET status='cancelled', finished_at=now()
      WHERE status='queued' AND requested_by IS NULL AND (kind='backup-integrity' OR (kind='backup-verify' AND payload->>'automatic'='true')) RETURNING id`)).rows.length;
  const { cancelWaitingMailBackups } = await import('./mail-backup.js');
  const mail = await cancelWaitingMailBackups(db);
  const panel = (await db.query(
    `UPDATE operations o SET status='cancelled', finished_at=now()
       FROM platform_backups p
      WHERE o.kind='platform-backup' AND o.status='queued' AND p.id=(o.payload->>'platformBackupId')::int AND p.scheduled RETURNING p.id`)).rows.map((x: any) => x.id as number);
  if (panel.length) await db.query(`DELETE FROM platform_backups WHERE id = ANY($1) AND status='queued'`, [panel]);
  return sites.length + checks + mail + panel.length;
}

export type BackupMode = 'default' | 'custom' | 'off';
type EnvSchedule = { backup_hours?: number[] | null; backup_hour?: number | null; backup_off?: boolean | null };

/** Follows the platform hours, has its own, or is switched off. */
export const backupMode = (env: EnvSchedule): BackupMode =>
  env.backup_off ? 'off' : env.backup_hours?.length || (env.backup_hour != null && env.backup_hour !== 2) ? 'custom' : 'default';

/** Hours (UTC) of an environment, whatever the switches say. The platform hours never go over the plan's daily maximum. */
export function hoursOf(env: EnvSchedule, policy: BackupPolicy, maxPerDay = 24): number[] {
  if (env.backup_hours?.length) return env.backup_hours;
  if (env.backup_hour != null && env.backup_hour !== 2) return [env.backup_hour];
  return policy.hours.slice(0, Math.max(1, maxPerDay));
}
