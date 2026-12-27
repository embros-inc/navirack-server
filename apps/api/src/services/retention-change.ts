/**
 * Changes of the settings that decide how long backups are kept (docs/adr/0031). One that keeps every stored copy is saved
 * at once. One that would erase some asks for the proof of a deletion by hand (routes/backup-deletions.ts): otherwise a
 * stolen session would empty the backups by keeping one of each. The hourly retention itself asks nobody.
 */
import { z } from 'zod';
import type { Actor } from '../app-context.js';
import { envFor, isStaff, notPrivateSql, requireSuperadmin } from '../app-context.js';
import type { Db, Queryable } from '../db/index.js';
import { auditChanges } from '../lib/audit-diff.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { hoursSchema } from '../lib/scan-schedule.js';
import { copyLines, type DeletionItems } from './backup-deletion.js';
import { backupMode, cancelWaiting, getBackupPolicy, hoursOf } from './backup-policy.js';
import { getLocalRotation, outlivedBackups, saveLocalRotation } from './backups.js';
import { getMailBackupPolicy, outlivedMail, saveMailBackupPolicy } from './mail-backup.js';
import { outlivedPanels, panelBackupSchema, setPanelBackupSchedule } from './panel-backup.js';

/** The form as it was sent: checked by the function that saves it. */
export const retentionChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('site'), environmentId: z.number().int().positive(), settings: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ kind: z.enum(['rotation', 'mail', 'panel']), settings: z.record(z.string(), z.unknown()) }).strict(),
]);
export type RetentionChange = z.infer<typeof retentionChangeSchema>;

/**
 * Settings counted in days (deleted mailboxes, panel) erase copies as these get older: what would go within this many days
 * counts as erased by the change, or keeping a day less than the age of the copies would do it without a word.
 */
export const AHEAD_DAYS = 7;

/** Highest number of copies a site can ask to keep. */
const KEEP_MAX = 500;

const who = (a: Actor) => ({ actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip });

/** When a site is saved, for how long and where, as its page shows it. */
export async function siteSchedule(q: Queryable, env: any, a: Actor) {
  const plan = (await q.query(`SELECT p.backups_per_day_max, p.backup_retention_days FROM sites s JOIN clients c ON c.id=s.client_id JOIN plans p ON p.id=c.plan_id WHERE s.id=$1`, [env.site_id])).rows[0];
  const target = (await q.query(env.backup_target_id ? `SELECT provider FROM backup_targets WHERE id=$1` : `SELECT provider FROM backup_targets WHERE is_default LIMIT 1`,
    env.backup_target_id ? [env.backup_target_id] : [])).rows[0];
  const storage = !target || target.provider === 'local' ? 'local' : 'external';
  const policy = await getBackupPolicy(q);
  const max = isStaff(a) ? 24 : plan.backups_per_day_max;
  return { mode: backupMode(env), hours: hoursOf(env, policy, plan.backups_per_day_max), platform_hours: policy.hours.slice(0, plan.backups_per_day_max),
    may_disable: isStaff(a) || policy.clientsMayDisable, platform_enabled: policy.enabled, platform_resume_at: policy.resumeAt,
    keep_last: env.backup_keep_last, target_id: isStaff(a) ? env.backup_target_id : undefined,
    max_per_day: max, retention_days: plan.backup_retention_days,
    storage, rotation: storage === 'local' ? await getLocalRotation(q) : null };
}

async function saveSiteSchedule(q: Queryable, a: Actor, environmentId: number, settings: unknown) {
  const env = await envFor(q, a, environmentId, 'backups.restore');
  const cur = await siteSchedule(q, env, a);
  const b = z.object({
    // Left out by callers written before the switch: their hours are the site's own.
    mode: z.enum(['default', 'custom', 'off']).default('custom'),
    hours: hoursSchema.optional(),
    keep_last: z.number().int().min(1).max(KEEP_MAX).nullable(),
    target_id: z.number().int().positive().nullable().optional(),
  }).parse(settings);
  if (b.mode === 'custom' && !b.hours) throw new HttpError(422, t('Choose at least one hour'));
  if (b.mode === 'custom' && b.hours!.length > cur.max_per_day) throw new HttpError(422, t('Your plan allows at most {max_per_day} backup(s) per day', { max_per_day: cur.max_per_day }));
  if (b.mode === 'off' && cur.mode !== 'off' && !cur.may_disable) throw new HttpError(403, t('Your host does not let you switch the automatic backups off'));
  if (b.target_id !== undefined && !isStaff(a)) throw new HttpError(403, t('Only the team chooses the backup destination'));
  if (b.target_id && !(await q.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [b.target_id])).rows.length) throw notFound('Destination');
  // Switched off, a site keeps the hours it had for the day its backups come back.
  const next = b.mode === 'off' ? { backup_off: true, backup_hours: env.backup_hours ?? null, backup_hour: env.backup_hour }
    : { backup_off: false, backup_hours: b.mode === 'custom' ? b.hours! : null, backup_hour: b.mode === 'custom' ? env.backup_hour : 2 };
  await q.query(`UPDATE environments SET backup_hours=$2, backup_keep_last=$3, backup_target_id = CASE WHEN $4::boolean THEN $5::int ELSE backup_target_id END, backup_off=$6, backup_hour=$7 WHERE id=$1`,
    [env.id, next.backup_hours, b.keep_last, b.target_id !== undefined, b.target_id ?? null, next.backup_off, next.backup_hour]);
  if (b.mode === 'off') await cancelWaiting(q, env.id);
  const target_id = b.target_id === undefined ? env.backup_target_id : b.target_id;
  const after = await siteSchedule(q, { ...env, ...next, backup_keep_last: b.keep_last, backup_target_id: target_id }, a);
  await audit(q, { ...who(a), clientId: env.client_id, environmentId: env.id, action: 'backup.schedule_updated', details: { mode: after.mode, hours: after.hours, keep_last: b.keep_last,
    ...auditChanges({ mode: cur.mode, hours: cur.hours, keep_last: cur.keep_last, target_id: env.backup_target_id }, { mode: after.mode, hours: after.hours, keep_last: b.keep_last, target_id }) } });
  return after;
}

/** Saves the settings and writes them in the audit log. The answer is that of the settings page. */
async function save(q: Queryable, a: Actor, c: RetentionChange) {
  if (c.kind === 'site') return saveSiteSchedule(q, a, c.environmentId, c.settings);
  requireSuperadmin(a);
  if (c.kind === 'rotation') {
    const before = await getLocalRotation(q);
    const rotation = await saveLocalRotation(q, c.settings);
    await audit(q, { ...who(a), action: 'backup.rotation_updated', details: { ...rotation, ...auditChanges(before, rotation) } });
    return { rotation };
  }
  if (c.kind === 'mail') {
    const before = await getMailBackupPolicy(q);
    const policy = await saveMailBackupPolicy(q, c.settings);
    await audit(q, { ...who(a), action: 'mail.backup_policy_updated', details: { ...policy, ...auditChanges(before, policy) } });
    return { policy };
  }
  const schedule = panelBackupSchema.parse(c.settings);
  if (schedule.targetId && !(await q.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [schedule.targetId])).rows.length) throw notFound(t('Backup destination'));
  await setPanelBackupSchedule(q, schedule);
  await audit(q, { ...who(a), action: 'backup.panel_schedule_changed', details: schedule });
  return { schedule };
}

/**
 * Saves the settings in the caller's transaction, and says which stored copies they erase although those of before kept
 * them. The caller confirms or rolls back.
 */
export async function changeRetention(q: Queryable, a: Actor, c: RetentionChange) {
  // One change at a time: two of them, harmless apart, could erase copies together.
  await q.query(`SELECT pg_advisory_xact_lock(hashtext('backup-deletion'))`);
  // The same moments before and after: a copy that ages meanwhile is not a loss.
  const now = new Date(), ahead = new Date(now.getTime() + AHEAD_DAYS * 86400_000);
  const outlived = async () => (c.kind === 'mail' ? [await outlivedMail(q, now), await outlivedMail(q, ahead)]
    : c.kind === 'panel' ? [await outlivedPanels(q, now), await outlivedPanels(q, ahead)].map((l) => l.map((p) => p.id))
      : [await outlivedBackups(q, now, c.kind === 'site' ? c.environmentId : null)]).map((l) => new Set(l));
  const deletedDays = async () => (c.kind === 'mail' ? (await getMailBackupPolicy(q)).deletedKeepDays : 0);

  const before = await outlived(), daysBefore = await deletedDays();
  const saved = await save(q, a, c);
  const lost = new Set<number>(), daysAfter = await deletedDays();
  (await outlived()).forEach((after, i) => { for (const id of after) if (!before[i].has(id)) lost.add(id); });
  const of = async (sql: string) => (lost.size ? (await q.query(sql, [[...lost]])).rows.map((r: any) => r.id as number) : []);
  // A copy without files is no loss.
  const erased: DeletionItems = {
    sites: c.kind === 'site' || c.kind === 'rotation' ? await of(`SELECT id FROM backups WHERE id = ANY($1::int[]) AND snapshot_ref IS NOT NULL ORDER BY id`) : [],
    mail: c.kind === 'mail' ? await of(`SELECT id FROM mail_backups WHERE id = ANY($1::int[]) AND snapshot_ref IS NOT NULL ORDER BY id`) : [],
    platform: c.kind === 'panel' ? await of(`SELECT id FROM platform_backups WHERE id = ANY($1::int[]) AND panel_ref IS NOT NULL AND deleted_at IS NULL ORDER BY id`) : [],
  };
  // Nothing goes yet, but deleting the mailboxes next would take all their copies along within days.
  const exposed = daysAfter < daysBefore && daysAfter < AHEAD_DAYS
    && (await q.query(`SELECT 1 FROM mail_backups b JOIN mail_archives a ON a.id=b.archive_id WHERE a.mailbox_id IS NOT NULL AND b.status='succeeded' AND b.snapshot_ref IS NOT NULL LIMIT 1`)).rows.length > 0;
  const count = erased.sites.length + erased.mail.length + erased.platform.length;
  const notes = exposed ? [t('Mailboxes deleted from now on: their backups will be kept {n} day(s) only', { n: daysAfter })] : [];
  return { saved, erased, count, notes, proof: count > 0 || exposed };
}

/** Saves settings that erase no stored copy; refuses the others, which are confirmed as a deletion. */
export async function saveRetention(db: Db, a: Actor, c: RetentionChange) {
  return db.tx(async (q) => {
    const { saved, erased, count, proof } = await changeRetention(q, a, c);
    if (!proof) return saved;
    if (a.role === 'superadmin' && !a.token && !a.service) throw new HttpError(409, t('This setting would erase backups already stored: confirm it from the panel'), { erases: count });
    if (c.kind !== 'site') throw new HttpError(409, t('This setting would erase backups already stored: the platform administrator has to confirm it in the panel'));
    // The number that keeps them all, so that the person is not stuck.
    const least = (await q.query(`SELECT count(*)::int AS n FROM backups WHERE environment_id=$1 AND kind='scheduled' AND status='succeeded' AND id >= $2`, [c.environmentId, erased.sites[0]])).rows[0].n as number;
    throw new HttpError(409, least > KEEP_MAX ? t('This setting would erase {n} backup(s) already stored, which only the platform administrator can do.', { n: count })
      : t('This setting would erase {n} backup(s) already stored, which only the platform administrator can do. Keep at least the last {least} backups.', { n: count, least }));
  });
}

class Undo extends Error {}

/** What the settings would erase, for the person who confirms. Nothing is saved. */
export async function planRetention(db: Db, a: Actor, c: RetentionChange) {
  let plan = null as { erased: DeletionItems; count: number; lines: string[]; last: string[] } | null;
  await db.tx(async (q) => {
    const { erased, count, notes, proof } = await changeRetention(q, a, c);
    const { lines, last } = await describe(q, erased);
    if (proof) plan = { erased, count, lines: [...notes, ...lines], last };
    throw new Undo();
  }).catch((e) => { if (!(e instanceof Undo)) throw e; });
  if (!plan) throw new HttpError(409, t('This setting no longer erases any backup: save it again'));
  return plan;
}

/** One line per site or mailbox, and the deleted mailboxes left without any copy (a site and the panel always keep their latest one). */
export async function describe(q: Queryable, x: DeletionItems): Promise<{ lines: string[]; last: string[] }> {
  // The team does not see what a private customer has.
  const sites = (await q.query(
    `SELECT b.created_at, c.private, s.name || ' › ' || e.name AS name FROM backups b JOIN environments e ON e.id=b.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
      WHERE b.id = ANY($1::int[]) ORDER BY b.id`, [x.sites])).rows;
  const mail = (await q.query(
    `SELECT m.created_at, a.address AS name, NOT (${notPrivateSql('a.client_id')}) AS private, a.id AS archive,
            NOT EXISTS (SELECT 1 FROM mail_backups o WHERE o.archive_id=a.id AND o.status='succeeded' AND o.snapshot_ref IS NOT NULL AND NOT (o.id = ANY($1::int[]))) AS last
       FROM mail_backups m JOIN mail_archives a ON a.id=m.archive_id WHERE m.id = ANY($1::int[]) ORDER BY m.id`, [x.mail])).rows;
  const panels = (await q.query(`SELECT created_at FROM platform_backups WHERE id = ANY($1::int[]) ORDER BY id`, [x.platform])).rows;
  const hidden = (r: any, label: string) => (r.private ? { ...r, name: label } : r);
  const boxes = mail.map((m: any) => hidden(m, t('Mailboxes of private customers')));
  return {
    lines: copyLines([...panels.map((p: any) => ({ ...p, name: t('Panel') })), ...sites.map((s: any) => hidden(s, t('Sites of private customers'))), ...boxes]),
    last: [...new Map(boxes.filter((m: any) => m.last).map((m: any) => [m.private ? 0 : m.archive, m.name as string])).values()] as string[],
  };
}
