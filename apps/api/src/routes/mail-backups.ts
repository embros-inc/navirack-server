/**
 * Backups of the mailboxes: what is saved, back up now, search and restore (messages, folder, mailbox, whole customer),
 * settings of the platform and of each customer. Same access as the mailboxes themselves: staff (private customers
 * excepted), the owner of the customer account, and its members in charge of the e-mail.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, isStaff, requireStaff, requireSuperadmin } from '../app-context.js';
import { auditChanges } from '../lib/audit-diff.js';
import { audit, forbidden, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { hoursSchema } from '../lib/scan-schedule.js';
import { getBackupPolicy } from '../services/backup-policy.js';
import { cancelWaitingMailBackups, getMailBackupPolicy, MAIL_BACKUP_DEFAULTS, mailHoursOf, queueMailBackup, recreateMailbox, saveMailBackupPolicy, type RestoreOptions } from '../services/mail-backup.js';
import { nudgeWorker } from '../services/operations.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const pid = (req: FastifyRequest) => id.parse((req.params as { id: string }).id);
const PAGE = 50;
/** The message was no longer in the mailbox at the latest backup, and was not put back since. */
const MISSING = `(i.restored_at IS NULL AND NOT EXISTS (SELECT 1 FROM mail_backup_items l WHERE l.archive_id=i.archive_id AND l.hash=i.hash AND l.last_backup IS NULL))`;
/** The message is in backup $n (a parameter number). */
const inBackup = (n: number) => `i.first_backup <= $${n}::int AND (i.last_backup IS NULL OR i.last_backup >= $${n}::int)`;

export function registerMailBackups(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const canManage = async (a: Actor, clientId: number | null) => {
    if (clientId === null) throw notFound();
    if (isStaff(a)) { await assertNotPrivateForStaff(db, a, clientId); return; }
    if (a.clientId !== clientId) throw notFound();
    if (a.clientRole !== 'owner' && !a.mailAccess) throw forbidden();
  };
  const archiveFor = async (a: Actor, archiveId: number) => {
    const r = (await db.query(`SELECT r.*, c.status AS client_status, c.name AS client FROM mail_archives r LEFT JOIN clients c ON c.id=r.client_id WHERE r.id=$1`, [archiveId])).rows[0];
    if (!r) throw notFound(t('Mailbox'));
    await canManage(a, r.client_id);
    return r;
  };
  const clientFor = async (a: Actor, clientId: number) => {
    await canManage(a, clientId);
    const c = (await db.query(`SELECT c.id, c.name, c.status, c.mail_backup_off, c.mail_backup_hours, p.backups_per_day_max FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [clientId])).rows[0];
    if (!c) throw notFound('Client');
    return c;
  };
  const who = (a: Actor) => ({ actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip });
  const wake = () => setTimeout(nudgeWorker, 50);
  const activeOnly = (status: string) => { if (status !== 'active') throw new HttpError(423, 'Client suspendu'); };

  // ---------------------------------------------------------------- what is saved
  /** Mailboxes (existing ones, and deleted ones that can still be brought back) with their latest backup and current work. */
  app.get('/api/mail/backups', async (req) => {
    const a = me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query);
    if (!isStaff(a) && a.clientRole !== 'owner' && !a.mailAccess) throw forbidden();
    const clientId = isStaff(a) ? q.client_id ?? null : a.clientId;
    if (clientId) await canManage(a, clientId);
    const rows = (await db.query(
      `WITH boxes AS (
         SELECT m.id AS mailbox_id, r.id AS archive_id, m.address, d.client_id, NULL::timestamptz AS deleted_at, m.active
           FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id LEFT JOIN mail_archives r ON r.mailbox_id=m.id
         UNION ALL
         SELECT NULL, r.id, r.address, r.client_id, COALESCE(r.deleted_at, now()), false FROM mail_archives r
          WHERE r.mailbox_id IS NULL AND EXISTS (SELECT 1 FROM mail_backups b WHERE b.archive_id=r.id AND b.status='succeeded'))
       SELECT x.*, c.name AS client, c.status AS client_status, k.count AS backups, ok.finished_at AS last_ok_at, ok.messages, ok.size_bytes, l.status AS last_status, l.error AS last_error, l.created_at AS last_at,
              j.id AS job_id, j.kind AS job_kind, j.status AS job_status, j.progress AS job_progress
         FROM boxes x JOIN clients c ON c.id=x.client_id
         LEFT JOIN LATERAL (SELECT count(*)::int AS count FROM mail_backups b WHERE b.archive_id=x.archive_id AND b.status='succeeded') k ON true
         LEFT JOIN LATERAL (SELECT finished_at, messages, size_bytes FROM mail_backups b WHERE b.archive_id=x.archive_id AND b.status='succeeded' ORDER BY id DESC LIMIT 1) ok ON true
         LEFT JOIN LATERAL (SELECT status, error, created_at FROM mail_backups b WHERE b.archive_id=x.archive_id AND b.status <> 'expired' ORDER BY id DESC LIMIT 1) l ON true
         LEFT JOIN LATERAL (SELECT id, kind, status, progress FROM mail_jobs j WHERE j.mailbox_id=x.mailbox_id AND j.kind IN ('backup','restore') AND j.status IN ('queued','running') ORDER BY (j.status='running') DESC, (j.kind='restore') DESC, id LIMIT 1) j ON true
        WHERE ($1::int IS NULL OR x.client_id=$1) AND NOT ($2::boolean AND c.private)
        ORDER BY c.name, x.client_id, (x.deleted_at IS NOT NULL), x.address`, [clientId, isStaff(a)])).rows;
    const policy = await getMailBackupPolicy(db);
    return {
      policy: { enabled: policy.enabled && (await getBackupPolicy(db)).enabled, hours: policy.hours, deletedKeepDays: policy.deletedKeepDays },
      mailboxes: rows.map(({ job_id, job_kind, job_status, job_progress, size_bytes, ...r }: any) => ({
        ...r, size_bytes: size_bytes === null ? null : Number(size_bytes), job: job_id ? { id: job_id, kind: job_kind, status: job_status, progress: job_progress } : null })),
    };
  });

  app.get('/api/mail/archives/:id', async (req) => {
    const r = await archiveFor(me(req), pid(req));
    const policy = await getMailBackupPolicy(db);
    const backups = (await db.query(
      `SELECT b.id, b.kind, b.status, b.messages, b.size_bytes, b.added_bytes, b.unread, b.error, b.created_at, b.finished_at, b.folders, u.name AS by, g.name AS destination
         FROM mail_backups b LEFT JOIN users u ON u.id=b.created_by LEFT JOIN backup_targets g ON g.id=b.target_id
        WHERE b.archive_id=$1 AND b.status <> 'expired' ORDER BY b.id DESC LIMIT 200`, [r.id])).rows;
    const jobs = r.mailbox_id ? (await db.query(
      `SELECT j.id, j.kind, j.status, j.progress, j.report, j.error, j.created_at, j.finished_at, u.name AS by FROM mail_jobs j LEFT JOIN users u ON u.id=j.created_by
        WHERE j.mailbox_id=$1 AND (j.kind='restore' OR (j.kind='backup' AND j.status IN ('queued','running'))) ORDER BY j.id DESC LIMIT 10`, [r.mailbox_id])).rows : [];
    const targets = (await db.query(`SELECT m.id, m.address FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE d.client_id=$1 ORDER BY m.address`, [r.client_id])).rows;
    return {
      id: r.id, address: r.address, client_id: r.client_id, client: r.client, mailbox_id: r.mailbox_id, deleted_at: r.mailbox_id ? null : r.deleted_at ?? new Date(),
      deleted_until: r.mailbox_id ? null : new Date(new Date(r.deleted_at ?? Date.now()).getTime() + policy.deletedKeepDays * 86400_000),
      backups: backups.map((b: any) => ({ ...b, size_bytes: Number(b.size_bytes), added_bytes: b.added_bytes === null ? null : Number(b.added_bytes) })), jobs, targets,
    };
  });

  /** Messages of one backup, or of all of them: by folder, by text (subject, sender, recipients), only those no longer in the mailbox. */
  app.get('/api/mail/archives/:id/messages', async (req) => {
    const r = await archiveFor(me(req), pid(req));
    const q = z.object({
      backup_id: id.optional(), folder: z.string().max(500).optional(), q: z.string().trim().max(200).optional(),
      missing: z.enum(['0', '1']).default('0'), offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    }).parse(req.query);
    if (q.backup_id && !(await db.query(`SELECT 1 FROM mail_backups WHERE id=$1 AND archive_id=$2 AND status='succeeded'`, [q.backup_id, r.id])).rows.length) throw notFound(t('Backup'));
    const like = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
    const where = `i.archive_id=$1 AND ($2::int IS NULL OR (${inBackup(2)})) AND ($3::text IS NULL OR i.folder=$3)
      AND ($4::text IS NULL OR i.subject ILIKE $4 OR i.sender ILIKE $4 OR i.recipients ILIKE $4)
      AND (NOT $5::boolean OR ${MISSING})
      AND EXISTS (SELECT 1 FROM mail_backups b WHERE b.archive_id=i.archive_id AND b.status='succeeded' AND b.id >= i.first_backup AND (i.last_backup IS NULL OR b.id <= i.last_backup))`;
    const args = [r.id, q.backup_id ?? null, q.folder ?? null, like, q.missing === '1'];
    const total = (await db.query(`SELECT count(*)::int AS n FROM mail_backup_items i WHERE ${where}`, args)).rows[0].n;
    const messages = (await db.query(
      `SELECT i.id, i.folder, i.subject, i.sender, i.recipients, i.size_bytes, i.flags, i.received_at, i.attachments,
              ${MISSING} AS missing
         FROM mail_backup_items i WHERE ${where} ORDER BY i.received_at DESC, i.id DESC LIMIT ${PAGE} OFFSET $6`, [...args, q.offset])).rows;
    return { total, page: PAGE, messages: messages.map((m: any) => ({ ...m, id: Number(m.id), size_bytes: Number(m.size_bytes), seen: m.flags.includes('\\Seen'), flags: undefined })) };
  });

  // ---------------------------------------------------------------- back up now
  /** One mailbox, or every mailbox of a customer. */
  app.post('/api/mail/backups', async (req) => {
    const a = me(req);
    const b = z.union([z.object({ mailbox_id: id }).strict(), z.object({ client_id: id }).strict()]).parse(req.body);
    const boxes = (await db.query(
      `SELECT m.id, m.address, d.client_id, c.status FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id JOIN clients c ON c.id=d.client_id WHERE ${'mailbox_id' in b ? 'm.id' : 'd.client_id'}=$1 ORDER BY m.address`,
      ['mailbox_id' in b ? b.mailbox_id : b.client_id])).rows;
    if ('client_id' in b) await canManage(a, b.client_id); else if (!boxes.length) throw notFound(t('Mailbox'));
    if (!boxes.length) throw new HttpError(422, t('This customer has no mailbox'));
    await canManage(a, boxes[0].client_id);
    activeOnly(boxes[0].status);
    let queued = 0;
    for (const m of boxes) if (await queueMailBackup(ctx, m, a.id)) queued++;
    if (!queued) throw new HttpError(409, t('A backup is already waiting or running'));
    await audit(db, { ...who(a), clientId: boxes[0].client_id, action: 'mail.backup_requested', details: { mailboxes: queued, ...(boxes.length === 1 ? { address: boxes[0].address } : {}) } });
    wake();
    return { queued };
  });

  // ---------------------------------------------------------------- restore
  const into = z.object({
    /** original: each message in its own folder; separate: all of them under one new folder. */
    into: z.enum(['original', 'separate']).default('original'),
  });
  const under = () => t('Restored {date}', { date: new Date().toISOString().slice(0, 10) });
  const queueRestore = async (a: Actor, box: { id: number; client_id: number }, o: RestoreOptions) =>
    (await db.query(`INSERT INTO mail_jobs (mailbox_id, client_id, kind, options, created_by) VALUES ($1,$2,'restore',$3,$4) RETURNING id`, [box.id, box.client_id, JSON.stringify(o), a.id])).rows[0].id as number;
  const notRestoring = async (archiveId: number) => {
    if ((await db.query(`SELECT 1 FROM mail_jobs WHERE kind='restore' AND status IN ('queued','running') AND (options->>'archive_id')::int=$1`, [archiveId])).rows.length) throw new HttpError(409, t('A restore of this mailbox is already waiting or running'));
  };

  /** Chosen messages, a folder, or a whole mailbox. A deleted mailbox is created again first (or its messages go to another one). */
  app.post('/api/mail/archives/:id/restore', async (req) => {
    const a = me(req);
    const r = await archiveFor(a, pid(req));
    const b = into.extend({
      backup_id: id.optional(), items: z.array(id).min(1).max(5000).optional(), folder: z.string().min(1).max(500).optional(),
      target_mailbox_id: id.optional(),
    }).strict().parse(req.body ?? {});
    activeOnly(r.client_status);
    if (!b.items && !b.backup_id) throw new HttpError(422, t('Choose a backup or messages'));
    if (b.backup_id && !(await db.query(`SELECT 1 FROM mail_backups WHERE id=$1 AND archive_id=$2 AND status='succeeded' AND snapshot_ref IS NOT NULL`, [b.backup_id, r.id])).rows.length) throw notFound(t('Backup'));
    if (b.items) {
      const n = (await db.query(`SELECT count(*)::int AS n FROM mail_backup_items WHERE archive_id=$1 AND id = ANY($2::bigint[])`, [r.id, b.items])).rows[0].n;
      if (n !== new Set(b.items).size) throw new HttpError(422, t('Some of these messages are no longer in the backups: reload the list'));
    }
    await notRestoring(r.id);
    let box: { id: number; client_id: number; address: string } | undefined;
    let recreated = false;
    if (b.target_mailbox_id) {
      box = (await db.query(`SELECT m.id, m.address, d.client_id FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE m.id=$1 AND d.client_id=$2`, [b.target_mailbox_id, r.client_id])).rows[0];
      if (!box) throw new HttpError(422, t('Choose a mailbox of the same customer'));
    } else if (r.mailbox_id) box = { id: r.mailbox_id, client_id: r.client_id, address: r.address };
    else { box = await recreateMailbox(ctx, r); recreated = true; }
    const job = await queueRestore(a, box, { archive_id: r.id, backup_id: b.items ? null : b.backup_id!, ...(b.items ? { items: b.items } : {}), ...(b.folder ? { folder: b.folder } : {}), ...(b.into === 'separate' ? { under: under() } : {}) });
    await audit(db, { ...who(a), clientId: r.client_id, action: 'mail.restore_requested', details: { address: r.address, ...(box.address !== r.address ? { into: box.address } : {}), job_id: job, recreated, ...(b.items ? { messages: b.items.length } : { backup_id: b.backup_id, folder: b.folder ?? null }) } });
    wake();
    return { job_id: job, address: box.address, recreated };
  });

  /** Every mailbox of a customer, as it was at a date (now: the latest backups). Deleted mailboxes come back too when asked. */
  app.post('/api/mail/clients/:id/restore', async (req) => {
    const a = me(req);
    const c = await clientFor(a, pid(req));
    const b = into.extend({ at: z.iso.datetime({ offset: true }).optional(), deleted: z.boolean().default(false) }).strict().parse(req.body ?? {});
    activeOnly(c.status);
    const rows = (await db.query(
      `SELECT DISTINCT ON (r.id) r.*, b.id AS backup_id FROM mail_archives r JOIN mail_backups b ON b.archive_id=r.id
        WHERE r.client_id=$1 AND b.status='succeeded' AND b.snapshot_ref IS NOT NULL AND ($2::timestamptz IS NULL OR b.finished_at <= $2::timestamptz) AND ($3::boolean OR r.mailbox_id IS NOT NULL)
        ORDER BY r.id, b.id DESC`, [c.id, b.at ?? null, b.deleted])).rows;
    if (!rows.length) throw new HttpError(422, t('No backup of this customer\'s mailboxes at that date'));
    const started: string[] = [], refused: { address: string; reason: string }[] = [];
    for (const r of rows) {
      try {
        await notRestoring(r.id);
        const box = r.mailbox_id ? { id: r.mailbox_id, client_id: r.client_id } : await recreateMailbox(ctx, r);
        await queueRestore(a, box, { archive_id: r.id, backup_id: r.backup_id, ...(b.into === 'separate' ? { under: under() } : {}) });
        started.push(r.address);
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        refused.push({ address: r.address, reason: e.message });
      }
    }
    if (!started.length) throw new HttpError(409, refused[0].reason, refused);
    await audit(db, { ...who(a), clientId: c.id, action: 'mail.restore_requested', details: { mailboxes: started, at: b.at ?? null } });
    wake();
    return { started, refused };
  });

  // ---------------------------------------------------------------- settings
  app.get('/api/mail/backup-policy', async (req) => {
    requireStaff(me(req));
    const s = (await db.query(
      `SELECT (SELECT count(*)::int FROM mailboxes) AS mailboxes,
              (SELECT count(*)::int FROM mail_backups WHERE status='succeeded') AS backups,
              (SELECT max(finished_at) FROM mail_backups WHERE status='succeeded') AS last_ok_at,
              (SELECT count(*)::int FROM mail_backups WHERE status='failed' AND created_at > now() - interval '24 hours') AS failed_24h`)).rows[0];
    return { policy: await getMailBackupPolicy(db), defaults: MAIL_BACKUP_DEFAULTS, general: (await getBackupPolicy(db)).enabled, stats: s,
      targets: (await db.query(`SELECT id, name, provider, is_default FROM backup_targets ORDER BY id`)).rows };
  });
  app.put('/api/mail/backup-policy', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const before = await getMailBackupPolicy(db);
    const policy = await saveMailBackupPolicy(db, req.body ?? {});
    await audit(db, { ...who(a), action: 'mail.backup_policy_updated', details: { ...policy, ...auditChanges(before, policy) } });
    return { policy };
  });

  const clientSettings = async (a: Actor, c: any) => {
    const policy = await getMailBackupPolicy(db);
    return {
      mode: c.mail_backup_off ? 'off' : c.mail_backup_hours?.length ? 'custom' : 'default', hours: mailHoursOf(c, policy), default_hours: policy.hours,
      per_day_max: c.backups_per_day_max, may_change: isStaff(a) || policy.clientsMayChange,
      active: policy.enabled && (await getBackupPolicy(db)).enabled,
    };
  };
  app.get('/api/mail/clients/:id/backup-settings', async (req) => {
    const a = me(req);
    return clientSettings(a, await clientFor(a, pid(req)));
  });
  app.put('/api/mail/clients/:id/backup-settings', async (req) => {
    const a = me(req);
    const c = await clientFor(a, pid(req));
    const b = z.discriminatedUnion('mode', [z.object({ mode: z.literal('default') }), z.object({ mode: z.literal('off') }), z.object({ mode: z.literal('custom'), hours: hoursSchema })]).parse(req.body);
    const policy = await getMailBackupPolicy(db);
    if (!isStaff(a) && !policy.clientsMayChange) throw new HttpError(403, t('Your host manages the hours of these backups'));
    if (b.mode === 'custom' && !isStaff(a) && b.hours.length > c.backups_per_day_max) throw new HttpError(422, t('Your plan allows {n} backup(s) a day', { n: c.backups_per_day_max }));
    const next = (await db.query(`UPDATE clients SET mail_backup_off=$2, mail_backup_hours=$3 WHERE id=$1 RETURNING mail_backup_off, mail_backup_hours`, [c.id, b.mode === 'off', b.mode === 'custom' ? b.hours : null])).rows[0];
    if (b.mode === 'off') await cancelWaitingMailBackups(db, c.id);
    await audit(db, { ...who(a), clientId: c.id, action: 'mail.backup_settings_updated', details: { mode: b.mode, ...(b.mode === 'custom' ? { hours: b.hours } : {}) } });
    return clientSettings(a, { ...c, ...next });
  });
}
