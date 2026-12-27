/**
 * Backups deleted by hand (docs/adr/0030): the copies of the sites, of the mailboxes and of the panel, on any destination.
 *
 * A request names the exact copies. Once confirmed (routes/backup-deletions.ts), they leave the lists at once and can no
 * longer be restored; the operation `backup-delete` then removes them from their destinations. One out of reach is
 * tried again with the hourly retention.
 */
import type { Ctx } from '../app-context.js';
import { notPrivateSql } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { forgetExpired } from './backups.js';
import { dropIndexOf, forgetExpiredMail } from './mail-backup.js';
import { forgetDeletedPanels } from './panel-backup.js';

export interface DeletionItems { sites: number[]; mail: number[]; platform: number[] }
export type StoredType = 'site' | 'mail' | 'platform';

/** Why a copy cannot go now (NULL: it can). Written for `b` (backups), `m` (mail_backups) and `p` (platform_backups). */
const SITE_HELD = `CASE
  WHEN EXISTS (SELECT 1 FROM operations o WHERE o.status IN ('queued','running') AND b.id IN ((o.payload->>'backupId')::int, (o.payload->>'safetyBackupId')::int)) THEN 'in_use'
  WHEN EXISTS (SELECT 1 FROM restores r WHERE r.safety_backup_id=b.id AND r.status IN ('to_decide','reverting')) THEN 'way_back'
  WHEN EXISTS (SELECT 1 FROM platform_backups x WHERE x.id=b.platform_backup_id AND x.status IN ('queued','running')) THEN 'in_use' END`;
const MAIL_HELD = `CASE WHEN EXISTS (SELECT 1 FROM mail_jobs j WHERE j.kind='restore' AND j.status IN ('queued','running') AND (j.options->>'archive_id')::int=m.archive_id) THEN 'in_use' END`;
const PLATFORM_HELD = `(SELECT max(h.held) FROM (SELECT ${SITE_HELD} AS held FROM backups b WHERE b.platform_backup_id=p.id AND b.status='succeeded') h)`;

const SITE_STORED = `b.status='succeeded' AND b.snapshot_ref IS NOT NULL`;
const MAIL_STORED = `m.status='succeeded' AND m.snapshot_ref IS NOT NULL`;
const PLATFORM_STORED = `p.deleted_at IS NULL AND p.status NOT IN ('queued','running')
  AND (p.panel_ref IS NOT NULL OR EXISTS (SELECT 1 FROM backups b WHERE b.platform_backup_id=p.id AND ${SITE_STORED}))`;

/**
 * Every copy that can be deleted, as one list. Those of private customers stay out of the team's sight; a platform
 * backup is one line, for the panel and the sites saved with it (which are also listed on their own).
 */
const STORED = `
  SELECT 'site' AS type, b.id, s.name || ' › ' || e.name AS name, c.name AS client, b.kind, b.note, b.created_at, b.size_bytes, b.added_bytes, b.target_id, NULL::int AS sites, ${SITE_HELD} AS held
    FROM backups b JOIN environments e ON e.id=b.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
   WHERE ${SITE_STORED} AND NOT c.private
  UNION ALL
  SELECT 'mail', m.id, a.address, c.name, m.kind, NULL, m.created_at, m.size_bytes, m.added_bytes, m.target_id, NULL, ${MAIL_HELD}
    FROM mail_backups m JOIN mail_archives a ON a.id=m.archive_id LEFT JOIN clients c ON c.id=a.client_id
   WHERE ${MAIL_STORED} AND ${notPrivateSql('a.client_id')}
  UNION ALL
  SELECT 'platform', p.id, '', NULL, p.scope, p.note, p.created_at,
         COALESCE(p.panel_bytes, 0) + (SELECT COALESCE(sum(b.size_bytes), 0) FROM backups b WHERE b.platform_backup_id=p.id AND ${SITE_STORED})::bigint, NULL, p.target_id,
         (SELECT count(*)::int FROM backups b WHERE b.platform_backup_id=p.id AND ${SITE_STORED}), ${PLATFORM_HELD}
    FROM platform_backups p WHERE ${PLATFORM_STORED}`;

export interface StoredFilter { type?: StoredType; target?: number; q?: string; before?: string; offset: number; limit: number }

export async function listStored(db: Queryable, f: StoredFilter) {
  const like = f.q ? `%${f.q.replace(/[\\%_]/g, '\\$&')}%` : null;
  const where = `($1::text IS NULL OR x.type=$1) AND ($2::int IS NULL OR COALESCE(x.target_id, 0)=$2) AND ($3::text IS NULL OR x.name ILIKE $3 OR x.client ILIKE $3)
    AND ($4::timestamptz IS NULL OR x.created_at < $4)`;
  const args = [f.type ?? null, f.target ?? null, like, f.before ?? null];
  const total = (await db.query(`SELECT count(*)::int AS n FROM (${STORED}) x WHERE ${where}`, args)).rows[0].n as number;
  const rows = (await db.query(
    `SELECT x.*, g.name AS destination FROM (${STORED}) x LEFT JOIN backup_targets g ON g.id=x.target_id WHERE ${where}
      ORDER BY x.created_at DESC, x.type, x.id DESC LIMIT $5 OFFSET $6`, [...args, f.limit, f.offset])).rows;
  return { total, backups: rows.map(({ target_id: _t, ...r }: any) => ({ ...r, size_bytes: r.size_bytes === null ? null : Number(r.size_bytes), added_bytes: r.added_bytes === null ? null : Number(r.added_bytes) })) };
}

export interface DeletionPlan {
  /** What goes, the site copies of the platform backups included. */
  sites: number[]; mail: number[]; platform: number[];
  /** One line per site, mailbox or platform backup, for the person who confirms. */
  lines: string[];
  /** Sites and mailboxes (and the panel) left without any full copy to rely on (one that failed its restore test is not). */
  last: string[];
}

const day = (d: string | Date) => new Date(d).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';

/** One line for each name, with the dates of its copies (given from the oldest to the newest). */
export function copyLines(copies: { name: string; created_at: string | Date }[]): string[] {
  const groups = new Map<string, { created_at: string | Date }[]>();
  for (const b of copies) { const list = groups.get(b.name); if (list) list.push(b); else groups.set(b.name, [b]); }
  return [...groups].map(([name, list]) => `${name} : ${list.length <= 3 ? list.map((b) => day(b.created_at)).join(', ') : t('{n} backups, from {from} to {to}', { n: list.length, from: day(list[0].created_at), to: day(list[list.length - 1].created_at) })}`);
}

/** Checks the copies asked for and says what their deletion means. Refused as a whole when one is unknown, gone or in use. */
export async function planDeletion(q: Queryable, items: DeletionItems): Promise<DeletionPlan> {
  const sites = (await q.query(
    `SELECT b.id, b.environment_id, b.created_at, s.name || ' › ' || e.name AS name, c.private, b.id = ANY($1::int[]) AS asked, ${SITE_HELD} AS held
       FROM backups b JOIN environments e ON e.id=b.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
      WHERE ${SITE_STORED} AND ((b.id = ANY($1::int[]) AND NOT c.private) OR b.platform_backup_id = ANY($2::int[])) ORDER BY b.id`, [items.sites, items.platform])).rows;
  const mail = (await q.query(
    `SELECT m.id, m.archive_id, m.created_at, a.address AS name, ${MAIL_HELD} AS held FROM mail_backups m JOIN mail_archives a ON a.id=m.archive_id
      WHERE m.id = ANY($1::int[]) AND ${MAIL_STORED} AND ${notPrivateSql('a.client_id')} ORDER BY m.id`, [items.mail])).rows;
  const platform = (await q.query(`SELECT p.id, p.scope, p.created_at FROM platform_backups p WHERE p.id = ANY($1::int[]) AND ${PLATFORM_STORED} ORDER BY p.id`, [items.platform])).rows;
  const asked = new Set(items.sites).size + new Set(items.mail).size + new Set(items.platform).size;
  if (!asked) throw new HttpError(422, t('Choose at least one backup'));
  if (sites.filter((b: any) => b.asked).length + mail.length + platform.length !== asked) throw new HttpError(409, t('Some of these backups no longer exist: reload the list'));
  const held = [...sites, ...mail].filter((b: any) => b.held);
  if (held.length) {
    throw new HttpError(409, held.some((b: any) => b.held === 'way_back')
      ? t('One of these backups is the way back of a restore that is still to confirm: keep or undo that restore first')
      : t('One of these backups is in use (backup, restore or test in progress): try again once it is done'));
  }

  const lines = platform.map((p: any) => (p.scope === 'panel' ? t('Panel') : t('Whole platform ({n} site(s) and the panel)', { n: sites.filter((b: any) => !b.asked).length })) + ` : ${day(p.created_at)}`);
  lines.push(...copyLines([...sites.filter((x: any) => x.asked), ...mail]));

  const ids = sites.map((b: any) => b.id as number), mailIds = mail.map((b: any) => b.id as number), platformIds = platform.map((p: any) => p.id as number);
  // A private customer's site is told without its name: the team does not see what this customer has.
  const last = (await q.query(
    `SELECT DISTINCT e.id, s.name || ' › ' || e.name AS name, c.private FROM backups d JOIN environments e ON e.id=d.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
      WHERE d.id = ANY($1::int[]) AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.environment_id=e.id AND ${SITE_STORED} AND b.kind NOT IN ('evidence','pre-change') AND b.verify_status IS DISTINCT FROM 'failed' AND NOT (b.id = ANY($1::int[]))) ORDER BY e.id`, [ids])).rows
    .map((r: any) => (r.private ? t('A site of a private customer') : r.name) as string);
  last.push(...(await q.query(
    `SELECT DISTINCT a.id, a.address FROM mail_backups d JOIN mail_archives a ON a.id=d.archive_id
      WHERE d.id = ANY($1::int[]) AND NOT EXISTS (SELECT 1 FROM mail_backups m WHERE m.archive_id=a.id AND ${MAIL_STORED} AND NOT (m.id = ANY($1::int[]))) ORDER BY a.id`, [mailIds])).rows.map((r: any) => r.address as string));
  if (platformIds.length && !(await q.query(`SELECT 1 FROM platform_backups WHERE panel_ref IS NOT NULL AND deleted_at IS NULL AND status IN ('succeeded','partial') AND NOT (id = ANY($1::int[])) LIMIT 1`, [platformIds])).rows.length) last.unshift(t('Panel'));
  return { sites: ids, mail: mailIds, platform: platformIds, lines, last };
}

/**
 * Takes the copies out of every list, in the caller's transaction. The rows are locked and planned again there: one that
 * a restore took meanwhile refuses the whole deletion.
 */
export async function markDeleted(q: Queryable, items: DeletionItems): Promise<DeletionPlan> {
  // One deletion at a time: two of them, each leaving the copy that the other takes, would leave nothing without a word.
  await q.query(`SELECT pg_advisory_xact_lock(hashtext('backup-deletion'))`);
  await q.query(`SELECT id FROM platform_backups WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [items.platform]);
  await q.query(`SELECT id FROM backups WHERE id = ANY($1::int[]) OR platform_backup_id = ANY($2::int[]) ORDER BY id FOR UPDATE`, [items.sites, items.platform]);
  await q.query(`SELECT id FROM mail_backups WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [items.mail]);
  const plan = await planDeletion(q, items);
  await q.query(`UPDATE backups SET status='expired', deleted_at=now() WHERE id = ANY($1::int[])`, [plan.sites]);
  await q.query(`UPDATE mail_backups SET status='expired', deleted_at=now() WHERE id = ANY($1::int[])`, [plan.mail]);
  await q.query(`UPDATE platform_backups SET deleted_at=now() WHERE id = ANY($1::int[])`, [plan.platform]);
  await dropIndexOf(q, plan.mail);
  return plan;
}

const LEFT = `SELECT (SELECT count(*) FROM backups WHERE status='expired' AND deleted_at IS NOT NULL AND snapshot_ref IS NOT NULL)
  + (SELECT count(*) FROM mail_backups WHERE status='expired' AND deleted_at IS NOT NULL AND snapshot_ref IS NOT NULL)
  + (SELECT count(*) FROM platform_backups WHERE deleted_at IS NOT NULL AND panel_ref IS NOT NULL) AS n`;

/** Operation `backup-delete`: removes the deleted copies from their destinations, a batch at a time. */
export async function eraseDeleted(ctx: Ctx): Promise<void> {
  for (let left = Infinity; ;) {
    const errors = [...await forgetDeletedPanels(ctx), ...await forgetExpired(ctx, true), ...await forgetExpiredMail(ctx, true)];
    if (errors.length) throw new Error(t('The backups are deleted from Navirack, but their files could not be erased yet: {error}. Tried again every hour.', { error: [...new Set(errors)].join(' ; ').slice(0, 500) }));
    const n = Number((await ctx.db.query(LEFT)).rows[0].n);
    if (!n || n >= left) return; // what is left is being read, and goes with the retention
    left = n;
  }
}
