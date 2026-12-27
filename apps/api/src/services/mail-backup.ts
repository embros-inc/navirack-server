/**
 * Backups of the hosted mailboxes, apart from those of the sites and of the panel, but on the same destinations and
 * under the same general switch.
 *
 * For each mailbox the panel keeps a compressed copy on disk (mail-work/backups/<archive>/, one file per message, named
 * after its content), brought up to date over IMAP: only new messages are read. The agent then makes a snapshot of that
 * folder, so every backup is complete by itself while only the new messages are stored again. An index of the messages
 * (mail_backup_items) says in which backups each one is: a message is found without opening any backup.
 *
 * A restore only adds: messages already in the mailbox are skipped, nothing is replaced or deleted. A deleted mailbox
 * keeps its backups for a while (deletedKeepDays) and can be created again as it was, password included.
 *
 * The work runs as mail jobs, one at a time (services/mailjobs.ts).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { decodeWords, parseHeaderBlock } from '../lib/mailformat.js';
import { messageKey, type FolderInfo, type MailboxSession, type MessageMeta } from '../lib/mailstore.js';
import { hoursSchema } from '../lib/scan-schedule.js';
import { buildSieve } from '../lib/sieve.js';
import { getBackupPolicy } from './backup-policy.js';
import { forgetByTarget, localRotationSchema, rotationKeeps, storedOn } from './backups.js';
import { Cancelled, existingKeys, mailWorkDir, mapFolder, sanitizeName, type JobCtx } from './mailjobs.js';

// ---------------------------------------------------------------- policy
export const MAIL_BACKUP_POLICY_KEY = 'mail-backup-policy';
export const mailBackupPolicySchema = z.object({
  enabled: z.boolean(),
  /** Hours (UTC) of the customers that set none of their own. */
  hours: hoursSchema,
  /** null: the default destination. */
  targetId: z.number().int().positive().nullable(),
  /** The latest backup of each of the last days, weeks and months. */
  rotation: localRotationSchema,
  /** Days during which a deleted mailbox can still be brought back. */
  deletedKeepDays: z.number().int().min(1).max(365),
  /** Customers may choose their own hours, or no backup. */
  clientsMayChange: z.boolean(),
}).strict();
export type MailBackupPolicy = z.infer<typeof mailBackupPolicySchema>;
export const MAIL_BACKUP_DEFAULTS: MailBackupPolicy = {
  enabled: true, hours: [3], targetId: null, rotation: { daily: 14, weekly: 4, monthly: 3 }, deletedKeepDays: 30, clientsMayChange: false,
};
/** Days a backup asked by hand is kept (the latest backup of a mailbox never expires). */
export const MANUAL_KEEP_DAYS = 30;
/** Free disk space left alone when the copy of a mailbox grows. */
const DISK_RESERVE = 512 * 1048576;

export async function getMailBackupPolicy(db: Queryable): Promise<MailBackupPolicy> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [MAIL_BACKUP_POLICY_KEY])).rows[0]?.value;
  try {
    const r = raw ? mailBackupPolicySchema.safeParse({ ...MAIL_BACKUP_DEFAULTS, ...JSON.parse(raw) }) : null;
    if (r?.success) return r.data;
  } catch { /* unreadable: defaults */ }
  return { ...MAIL_BACKUP_DEFAULTS };
}

export async function saveMailBackupPolicy(db: Queryable, change: unknown): Promise<MailBackupPolicy> {
  const r = mailBackupPolicySchema.safeParse({ ...(await getMailBackupPolicy(db)), ...(change as object ?? {}) });
  if (!r.success) throw new HttpError(422, t('Invalid data'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  if (r.data.targetId && !(await db.query(`SELECT 1 FROM backup_targets WHERE id=$1`, [r.data.targetId])).rows.length) throw new HttpError(422, t('Unknown backup destination'));
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [MAIL_BACKUP_POLICY_KEY, JSON.stringify(r.data)]);
  if (!r.data.enabled) await cancelWaitingMailBackups(db);
  return r.data;
}

/** Hours at which a customer's mailboxes are saved: none when switched off for them. */
export const mailHoursOf = (c: { mail_backup_off: boolean; mail_backup_hours: number[] | null }, p: MailBackupPolicy) =>
  c.mail_backup_off ? [] : c.mail_backup_hours?.length ? c.mail_backup_hours : p.hours;

/** Takes the scheduled backups that have not started out of the queue (all of them, or those of one customer). */
export async function cancelWaitingMailBackups(db: Queryable, clientId: number | null = null): Promise<number> {
  const ids = (await db.query(
    `UPDATE mail_jobs SET status='cancelled', finished_at=now()
      WHERE kind='backup' AND status='queued' AND created_by IS NULL AND ($1::int IS NULL OR client_id=$1::int) RETURNING (options->>'backup_id')::int AS id`, [clientId])).rows.map((r: any) => r.id as number);
  if (ids.length) await db.query(`DELETE FROM mail_backups WHERE id = ANY($1::int[]) AND status='queued'`, [ids]);
  return ids.length;
}

// ---------------------------------------------------------------- queueing
/** The archive of a mailbox, made at its first backup. A mailbox created again under the same customer takes its archive back. */
async function archiveOf(q: Queryable, m: { id: number; client_id: number; address: string }): Promise<number> {
  const mine = (await q.query(`SELECT id FROM mail_archives WHERE mailbox_id=$1`, [m.id])).rows[0];
  if (mine) return mine.id;
  const former = (await q.query(`SELECT id FROM mail_archives WHERE client_id=$1 AND address=$2 AND mailbox_id IS NULL ORDER BY id DESC LIMIT 1`, [m.client_id, m.address])).rows[0];
  if (former) { await q.query(`UPDATE mail_archives SET mailbox_id=$2, deleted_at=NULL WHERE id=$1`, [former.id, m.id]); return former.id; }
  return (await q.query(`INSERT INTO mail_archives (client_id, mailbox_id, address) VALUES ($1,$2,$3) ON CONFLICT (mailbox_id) DO UPDATE SET address=EXCLUDED.address RETURNING id`, [m.client_id, m.id, m.address])).rows[0].id;
}

/** Destination of new backups: the one chosen, else the default one (null: the server's own repository). */
async function destination(q: Queryable, p: MailBackupPolicy): Promise<number | null> {
  return (await q.query(`SELECT id FROM backup_targets WHERE id=$1 OR is_default ORDER BY (id IS NOT DISTINCT FROM $1::int) DESC LIMIT 1`, [p.targetId])).rows[0]?.id ?? null;
}

/** Queues the backup of a mailbox; null when one is already waiting or running. */
export async function queueMailBackup(ctx: Ctx, m: { id: number; client_id: number; address: string }, by: number | null, now = new Date()): Promise<{ backupId: number; jobId: number } | null> {
  const policy = await getMailBackupPolicy(ctx.db);
  return ctx.db.tx(async (q) => {
    if ((await q.query(`SELECT 1 FROM mail_jobs WHERE mailbox_id=$1 AND kind='backup' AND status IN ('queued','running')`, [m.id])).rows.length) return null;
    const archive = await archiveOf(q, m);
    const b = (await q.query(`INSERT INTO mail_backups (archive_id, kind, target_id, created_by, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [archive, by ? 'manual' : 'scheduled', await destination(q, policy), by, now.toISOString()])).rows[0];
    const j = (await q.query(`INSERT INTO mail_jobs (mailbox_id, client_id, kind, options, created_by) VALUES ($1,$2,'backup',$3,$4) RETURNING id`,
      [m.id, m.client_id, JSON.stringify({ backup_id: b.id }), by])).rows[0];
    return { backupId: b.id as number, jobId: j.id as number };
  });
}

/** Every mailbox of a customer; those already waiting or running are left out. */
export async function backupClientMailboxes(ctx: Ctx, clientId: number, by: number): Promise<number[]> {
  const ids: number[] = [];
  for (const m of (await ctx.db.query(`SELECT m.id, m.address, d.client_id FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id WHERE d.client_id=$1 ORDER BY m.address`, [clientId])).rows) {
    const b = await queueMailBackup(ctx, m, by);
    if (b) ids.push(b.backupId);
  }
  return ids;
}

/** Scheduled backups due this hour: one per mailbox and per hour, for active customers. */
export async function scheduleMailBackups(ctx: Ctx, now: Date): Promise<number> {
  const policy = await getMailBackupPolicy(ctx.db);
  if (!policy.enabled || !(await getBackupPolicy(ctx.db, now)).enabled) return 0;
  const hourStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  const rows = (await ctx.db.query(
    `SELECT m.id, m.address, d.client_id, c.mail_backup_off, c.mail_backup_hours
       FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id JOIN clients c ON c.id=d.client_id
      WHERE c.status='active' AND NOT EXISTS (SELECT 1 FROM mail_archives a JOIN mail_backups b ON b.archive_id=a.id
                                               WHERE a.mailbox_id=m.id AND b.kind='scheduled' AND b.created_at >= $1)
      ORDER BY m.id`, [hourStart.toISOString()])).rows;
  let n = 0;
  for (const m of rows) if (mailHoursOf(m, policy).includes(now.getUTCHours()) && await queueMailBackup(ctx, m, null, now)) n++;
  return n;
}

// ---------------------------------------------------------------- the copy kept on disk
const HASH = /^[0-9a-f]{64}$/;
export const archiveDir = (id: number) => join(mailWorkDir(), 'backups', String(id));
const messagePath = (root: string, hash: string) => join(root, 'messages', hash.slice(0, 2), `${hash}.eml.gz`);

async function copiedHashes(root: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const d of await readdir(join(root, 'messages')).catch(() => [] as string[])) {
    for (const f of await readdir(join(root, 'messages', d))) if (f.endsWith('.eml.gz') && HASH.test(f.slice(0, -7))) out.add(f.slice(0, -7));
  }
  return out;
}

const HEAD_BYTES = 256 * 1024;
/** Writes one message into the copy, compressed, and returns what the index keeps of it. */
async function copyMessage(root: string, source: NodeJS.ReadableStream) {
  const tmp = join(root, 'incoming.tmp');
  const sha = createHash('sha256');
  const head: Buffer[] = [];
  let size = 0;
  const tap = new Transform({
    transform(c: Buffer, _e, cb) { if (size < HEAD_BYTES) head.push(c); size += c.length; sha.update(c); cb(null, c); },
  });
  await pipeline(source, tap, createGzip({ level: 6 }), createWriteStream(tmp, { mode: 0o600 }));
  const hash = sha.digest('hex');
  const path = messagePath(root, hash);
  await mkdir(join(root, 'messages', hash.slice(0, 2)), { recursive: true });
  await rename(tmp, path);
  const start = Buffer.concat(head).subarray(0, HEAD_BYTES);
  const ends = [start.indexOf('\r\n\r\n'), start.indexOf('\n\n')].filter((i) => i >= 0);
  const h = parseHeaderBlock(start.subarray(0, ends.length ? Math.min(...ends) : start.length).toString('latin1'));
  const text = (v: string | undefined, max: number) => sanitizeName(decodeWords(Buffer.from(v ?? '', 'latin1').toString('utf8'))).slice(0, max);
  return { hash, size, subject: text(h.subject, 300), sender: text(h.from, 200), recipients: text(h.to, 300), attachments: /^multipart\/mixed/i.test(h['content-type'] ?? '') };
}

/** Reads a message of the copy (or of a restored backup), checking that it is the one asked for. */
export async function readCopy(root: string, hash: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  const gunzip = createGunzip();
  gunzip.on('data', (c: Buffer) => parts.push(c));
  await pipeline(createReadStream(messagePath(root, hash)), gunzip);
  const raw = Buffer.concat(parts);
  if (createHash('sha256').update(raw).digest('hex') !== hash) throw new Error(t('damaged message in the backup'));
  return raw;
}

async function needDisk(bytes: number) {
  const s = await statfs(mailWorkDir()).catch(() => null);
  if (!s) return;
  const free = s.bavail * s.bsize;
  if (free < bytes + DISK_RESERVE) throw new Error(t('not enough free disk: {need} MB needed, {free} MB free', { need: Math.ceil((bytes + DISK_RESERVE) / 1048576), free: Math.floor(free / 1048576) }));
}

/** Keeps the job alive during a long call to the agent (a silent job is queued again after five minutes). */
export async function whileAlive<T>(jc: JobCtx, p: Promise<T>): Promise<T> {
  const timer = setInterval(() => { void jc.ctx.db.query(`UPDATE mail_jobs SET heartbeat_at=now() WHERE id=$1`, [jc.job.id]).catch(() => undefined); }, 30_000);
  try { return await p; } finally { clearInterval(timer); }
}

/** Waiting for a mail server that restarts: between two tries, and in all. */
export const MAIL_WAIT = { everyMs: 2000, totalMs: 5 * 60_000 };

class MailServerDown extends Error {}

/** Tries until it works. The health check alone does not tell: a server that starts answers it before IMAP is open. */
async function whenServerAnswers<T>(jc: JobCtx, attempt: () => Promise<T>, totalMs = MAIL_WAIT.totalMs): Promise<T> {
  const step = jc.progress.step;
  for (const until = Date.now() + totalMs; ;) {
    if ((await jc.ctx.mailServer.ping()).ok) {
      try {
        const r = await attempt();
        jc.progress.step = step;
        return r;
      } catch { /* not open yet */ }
    }
    if (Date.now() > until) throw new MailServerDown(t('The mail server does not answer'));
    jc.progress.step = 'wait';
    await jc.tick();
    await new Promise((r) => setTimeout(r, MAIL_WAIT.everyMs));
  }
}

export const isFull = (e: unknown) => /quota|over limit/i.test(imapReason(e));

/**
 * The connection to a mailbox during a job. The mail server may restart in the middle: what failed is then tried once
 * more on a new connection, as soon as the server answers again. Without this, every message left would count as unread.
 */
export class MailboxLink {
  private session: MailboxSession | null = null;
  constructor(private jc: JobCtx, private address: string) {}

  /** again: true on the second try, when the first one may have done its work before the connection dropped. */
  async run<T>(work: (session: MailboxSession, again: boolean) => Promise<T>): Promise<T> {
    try {
      return await work(await this.open(), false);
    } catch (e) {
      if (e instanceof Cancelled || isFull(e) || (e as NodeJS.ErrnoException).code === 'ENOSPC') throw e;
      await this.close();
      return await work(await whenServerAnswers(this.jc, () => this.open()), true);
    }
  }
  async open() { return (this.session ??= await this.jc.ctx.mailServer.openMailbox(this.address)); }
  async close() { const s = this.session; this.session = null; await s?.close().catch(() => undefined); }
}

// ---------------------------------------------------------------- backup job
export async function runMailBackup(jc: JobCtx) {
  const { ctx, job, mailbox, progress } = jc;
  const { db } = ctx;
  const b = (await db.query(`UPDATE mail_backups SET status='running' WHERE id=$1 AND status IN ('queued','running') RETURNING *`, [job.options?.backup_id ?? 0])).rows[0];
  if (!b) throw new Error(t('Backup not found'));
  try {
    const settings = await settingsOf(db, mailbox.id);
    await db.query(`UPDATE mail_archives SET address=$2, settings=$3 WHERE id=$1`, [b.archive_id, mailbox.address, JSON.stringify(settings)]);
    const root = archiveDir(b.archive_id);
    await mkdir(join(root, 'messages'), { recursive: true });
    const link = new MailboxLink(jc, mailbox.address);
    let done;
    try { done = await syncCopy(jc, link, b, root); } finally { await link.close(); }
    await writeManifest(db, b.archive_id, root, { address: mailbox.address, backup: b.id, folders: done.folders, name: settings.display_name, quota_mb: settings.quota_mb });
    progress.step = 'store';
    await jc.tick(true);
    const snap = await whileAlive(jc, ctx.agent.mailBackup(b.archive_id, mailbox.address, await storedOn(ctx, b.target_id)));
    const messages = done.folders.reduce((n, f) => n + f.messages, 0), bytes = done.folders.reduce((n, f) => n + f.bytes, 0);
    await db.query(`UPDATE mail_backups SET status='succeeded', snapshot_ref=$2, folders=$3, messages=$4, size_bytes=$5, added_bytes=$6, unread=$7, error=NULL, finished_at=now() WHERE id=$1`,
      [b.id, snap.snapshotRef, JSON.stringify(done.folders), messages, bytes, snap.addedBytes ?? null, done.unread]);
    await db.query(`UPDATE mail_backup_items SET restored_at=NULL WHERE archive_id=$1 AND restored_at IS NOT NULL`, [b.archive_id]);
    return { backup_id: b.id, messages, new_messages: done.added, bytes, unread: done.unread };
  } catch (e) {
    await db.query(`UPDATE mail_backups SET status='failed', error=$2, finished_at=now() WHERE id=$1`, [b.id, String((e as Error).message).slice(0, 500)]);
    if (b.kind === 'scheduled' && !(e instanceof Cancelled)) {
      const { mailTeam } = await import('./mail.js');
      await mailTeam(db, 'backup.failed', { env: mailbox.address, error: String((e as Error).message).slice(0, 500) }).catch(() => undefined);
    }
    throw e;
  }
}

export interface ArchivedFolder extends FolderInfo { messages: number; bytes: number }

const storedId = (messageId: string | null) => (messageId ? sanitizeName(messageId).slice(0, 500) : null);
const identity = (messageId: string | null, date: Date | string) => `${storedId(messageId)}|${Math.floor(new Date(date).getTime() / 1000)}`;

/**
 * Brings the copy and the index of a mailbox up to date. An entry of the index is changed only in ways that stay true if
 * the backup then fails: its first and last backups are compared with the successful ones only.
 */
async function syncCopy(jc: JobCtx, link: MailboxLink, b: any, root: string) {
  const { ctx: { db }, progress } = jc;
  const previous: number = (await db.query(`SELECT COALESCE(max(id), 0)::int AS id FROM mail_backups WHERE archive_id=$1 AND status IN ('succeeded','expired') AND id < $2`, [b.archive_id, b.id])).rows[0].id;
  const known = new Map<string, { id: number; hash: string; size: number; flags: string; same?: string }>();
  for (const i of (await db.query(`SELECT id, folder, uid, uid_validity, hash, size_bytes, flags, message_id, received_at FROM mail_backup_items WHERE archive_id=$1 AND last_backup IS NULL`, [b.archive_id])).rows) {
    known.set(`${i.folder}\n${i.uid_validity}\n${i.uid}`, { id: Number(i.id), hash: i.hash, size: Number(i.size_bytes), flags: JSON.stringify(i.flags), same: identity(i.message_id, i.received_at) });
  }
  const copied = await copiedHashes(root);

  // What the mailbox holds now, before reading any message: the disk space needed is known first.
  const folders: ArchivedFolder[] = [];
  const todo: { folder: ArchivedFolder; validity: string; m: MessageMeta; known?: number }[] = [];
  let toRead = 0;
  for (const f of await link.run((s) => s.listFolders())) {
    const folder: ArchivedFolder = { path: f.path, delimiter: f.delimiter, ...(f.specialUse ? { specialUse: f.specialUse } : {}), messages: 0, bytes: 0 };
    folders.push(folder);
    const { validity, list } = await link.run(async (s) => {
      const list: MessageMeta[] = [];
      const validity = await s.uidValidity(f.path);
      for await (const m of s.listMessages(f.path)) { list.push(m); await jc.tick(); }
      return { validity, list };
    });
    for (const m of list) {
      const key = `${f.path}\n${validity}\n${m.uid}`;
      // A mailbox deleted then created again may give the same numbers to other messages.
      const k = known.get(key)?.same === identity(m.messageId, m.internalDate) ? known.get(key) : undefined;
      if (k) known.delete(key);
      const flags = JSON.stringify([...m.flags].filter((x) => x !== '\\Recent').sort());
      if (k && copied.has(k.hash)) {
        folder.messages++; folder.bytes += k.size;
        if (k.flags !== flags) await db.query(`UPDATE mail_backup_items SET flags=$2 WHERE id=$1`, [k.id, flags]);
      } else { todo.push({ folder, validity, m, known: k?.id }); toRead += m.size; }
      await jc.tick();
    }
  }
  await needDisk(toRead);
  progress.folders_total = folders.length;
  progress.messages_total = todo.length;

  let added = 0, unread = 0;
  for (const { folder, validity, m, known: id } of todo) {
    progress.folder = folder.path;
    try {
      const c = await link.run(async (s) => copyMessage(root, await s.fetchRaw(folder.path, m.uid)));
      copied.add(c.hash);
      if (id) await db.query(`UPDATE mail_backup_items SET hash=$2, size_bytes=$3 WHERE id=$1`, [id, c.hash, c.size]);
      else {
        await db.query(
          `INSERT INTO mail_backup_items (archive_id, folder, uid, uid_validity, hash, size_bytes, flags, received_at, message_id, subject, sender, recipients, attachments, first_backup)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [b.archive_id, folder.path, m.uid, validity, c.hash, c.size, JSON.stringify([...m.flags].filter((x) => x !== '\\Recent').sort()), m.internalDate.toISOString(),
            storedId(m.messageId), c.subject, c.sender, c.recipients, c.attachments, b.id]);
      }
      folder.messages++; folder.bytes += c.size;
      added++;
      progress.messages = added;
      progress.bytes = Number(progress.bytes) + c.size;
    } catch (e) {
      // Server still down after the wait: a backup that lacks messages must not pass for a good one.
      if (e instanceof Cancelled || e instanceof MailServerDown || (e as NodeJS.ErrnoException).code === 'ENOSPC') throw e;
      // Deleted by its owner in the meantime, or refused by the server: said in the report, tried again next time.
      unread++;
      jc.error({ folder: folder.path, message: `uid ${m.uid}`, error: (e as Error).message });
      if (id) known.set(`unread ${id}`, { id, hash: '', size: 0, flags: '' });
      if (unread >= 50 && !added) throw e;
    }
    await jc.tick();
  }
  // Gone from the mailbox: last seen in the previous backup; never saved when it came after that one.
  const gone = [...known.values()].map((k) => k.id);
  if (gone.length) {
    await db.query(`DELETE FROM mail_backup_items WHERE id = ANY($1::bigint[]) AND first_backup > $2`, [gone, previous]);
    await db.query(`UPDATE mail_backup_items SET last_backup=$2 WHERE id = ANY($1::bigint[])`, [gone, previous]);
  }
  // The copy holds exactly what the mailbox holds.
  const live = new Set((await db.query(`SELECT DISTINCT hash FROM mail_backup_items WHERE archive_id=$1 AND last_backup IS NULL`, [b.archive_id])).rows.map((r: any) => r.hash as string));
  for (const h of copied) if (!live.has(h)) await rm(messagePath(root, h), { force: true });
  await jc.tick(true);
  return { folders, added, unread };
}

/** manifest.json: with the message files, a backup can be read without the panel. */
async function writeManifest(db: Queryable, archiveId: number, root: string, head: Record<string, unknown>) {
  const tmp = join(root, 'manifest.tmp');
  const out = createWriteStream(tmp, { mode: 0o600 });
  await pipeline(async function* () {
    yield `${JSON.stringify({ format: 'navirack-mail-backup/1', ...head }).slice(0, -1)},"messages":[`;
    let after = 0, first = true;
    for (;;) {
      const rows = (await db.query(`SELECT id, folder, hash, flags, received_at FROM mail_backup_items WHERE archive_id=$1 AND last_backup IS NULL AND id > $2 ORDER BY id LIMIT 2000`, [archiveId, after])).rows;
      if (!rows.length) break;
      after = Number(rows[rows.length - 1].id);
      yield rows.map((r: any) => { const s = `${first ? '' : ','}\n${JSON.stringify({ folder: r.folder, file: r.hash, flags: r.flags, date: new Date(r.received_at).toISOString() })}`; first = false; return s; }).join('');
    }
    yield ']}\n';
  }, out);
  await rename(tmp, join(root, 'manifest.json'));
}

// ---------------------------------------------------------------- restore job
export interface RestoreOptions {
  archive_id: number;
  /** The backup the messages are taken from; with `items`, each one comes from the latest backup that has it. */
  backup_id: number | null;
  items?: number[];
  folder?: string;
  /** Into their own folders, or all together under one new folder of this name. */
  under?: string;
  /** Started by the rebuild of a lost server: waits for the mail server to be ready. */
  rebuild?: boolean;
}

/** Messages of a restore, with the snapshot each one is read from. */
async function wantedMessages(db: Queryable, o: RestoreOptions) {
  const rows = o.items?.length
    ? (await db.query(
      `SELECT i.*, b.id AS backup_id FROM mail_backup_items i
         JOIN LATERAL (SELECT id FROM mail_backups b WHERE b.archive_id=i.archive_id AND b.status='succeeded' AND b.id >= i.first_backup AND (i.last_backup IS NULL OR b.id <= i.last_backup)
                        ORDER BY id DESC LIMIT 1) b ON true
        WHERE i.archive_id=$1 AND i.id = ANY($2::bigint[]) ORDER BY i.received_at, i.id`, [o.archive_id, o.items])).rows
    : (await db.query(
      `SELECT i.*, $2::int AS backup_id FROM mail_backup_items i
        WHERE i.archive_id=$1 AND i.first_backup <= $2::int AND (i.last_backup IS NULL OR i.last_backup >= $2::int) AND ($3::text IS NULL OR i.folder=$3) ORDER BY i.received_at, i.id`,
      [o.archive_id, o.backup_id, o.folder ?? null])).rows;
  return rows as any[];
}

const keyOf = (i: any) => messageKey({ messageId: i.message_id, size: Number(i.size_bytes), internalDate: new Date(i.received_at) });

export async function runMailRestore(jc: JobCtx) {
  const { ctx, job, mailbox, progress } = jc;
  const { db } = ctx;
  const o = job.options as RestoreOptions;
  const wanted = await wantedMessages(db, o);
  const backups = new Map<number, any>((await db.query(`SELECT * FROM mail_backups WHERE archive_id=$1 AND status='succeeded'`, [o.archive_id])).rows.map((b: any) => [b.id, b]));
  if (o.backup_id && !backups.has(o.backup_id)) throw new Error(t('This backup no longer exists'));
  progress.messages_total = wanted.length;

  // Every folder ever seen in these backups, with its role (Sent, Trash…) to find the matching one in the mailbox.
  const roles = new Map<string, FolderInfo>();
  for (const b of [...backups.values()].sort((x, y) => x.id - y.id)) for (const f of b.folders as ArchivedFolder[]) roles.set(f.path, f);

  const perFolder = new Map<string, { folder: string; to: string; copied: number; skipped: number }>();
  const link = new MailboxLink(jc, mailbox.address);
  // A server being rebuilt installs its mail server at the same time.
  if (o.rebuild) await whenServerAnswers(jc, () => link.open(), 30 * 60_000);
  const fetched = new Map<number, string>();
  const there: string[] = [];
  try {
    const existing = await link.run((s) => s.listFolders());
    const delimiter = existing[0]?.delimiter || '/';
    const byFolder = new Map<string, any[]>();
    for (const i of wanted) byFolder.set(i.folder, [...(byFolder.get(i.folder) ?? []), i]);
    // The empty folders of a whole mailbox come back too.
    if (!o.items && !o.folder && !o.under && o.backup_id) for (const f of backups.get(o.backup_id).folders as ArchivedFolder[]) if (!byFolder.has(f.path)) byFolder.set(f.path, []);
    progress.folders_total = byFolder.size;

    // Messages already there are left out first: a backup is only read for what is really missing.
    const plan: { to: string; stat: { folder: string; to: string; copied: number; skipped: number }; items: any[] }[] = [];
    for (const [path, items] of byFolder) {
      const src = roles.get(path) ?? { path, delimiter };
      const own = mapFolder(src, existing);
      const to = o.under ? [o.under.split(delimiter).join('-'), ...(src.delimiter ? path.split(src.delimiter) : [path])].join(delimiter) : own;
      if (!existing.some((f) => f.path === to)) { await link.run((s) => s.ensureFolder(to)); existing.push({ path: to, delimiter }); }
      const stat = { folder: path, to, copied: 0, skipped: 0 };
      perFolder.set(path, stat);
      const keys = items.length ? await link.run((s) => existingKeys(s, to)) : new Set<string>();
      const missing = items.filter((i) => {
        const key = keyOf(i);
        if (!keys.has(key)) { keys.add(key); return true; }
        there.push(i.hash); stat.skipped++; progress.skipped = Number(progress.skipped) + 1;
        return false;
      });
      plan.push({ to, stat, items: missing });
      await jc.tick();
    }

    const local = await copiedHashes(archiveDir(o.archive_id));
    const remote = new Map<number, Set<string>>();
    for (const p of plan) for (const i of p.items) if (!local.has(i.hash)) remote.set(i.backup_id, (remote.get(i.backup_id) ?? new Set()).add(i.hash));
    for (const [backupId, hashes] of remote) {
      progress.step = 'fetch';
      await jc.tick(true);
      const b = backups.get(backupId);
      const r = await whileAlive(jc, ctx.agent.mailRestore(b.snapshot_ref, [...hashes], await storedOn(ctx, b.target_id)));
      if (!/^restore-[A-Za-z0-9]+(\/mailbox)?$/.test(r.dir)) throw new Error('unexpected folder');
      fetched.set(backupId, join(mailWorkDir(), r.dir));
    }
    progress.step = 'copy';
    let failing = 0;
    for (const p of plan) {
      progress.folder = p.to;
      for (const i of p.items) {
        try {
          const raw = await readCopy(local.has(i.hash) ? archiveDir(o.archive_id) : fetched.get(i.backup_id)!, i.hash);
          await link.run(async (s, again) => {
            if (again) {
              await s.ensureFolder(p.to);
              if ((await existingKeys(s, p.to)).has(keyOf(i))) return;
            }
            await s.append(p.to, raw, (i.flags as string[]).filter((f) => f !== '\\Deleted' && f !== '\\Recent'), new Date(i.received_at));
          });
          failing = 0;
          there.push(i.hash); p.stat.copied++;
          progress.messages = Number(progress.messages) + 1;
          progress.bytes = Number(progress.bytes) + raw.length;
        } catch (e) {
          if (e instanceof Cancelled || e instanceof MailServerDown) throw e;
          const msg = imapReason(e);
          if (isFull(e)) throw new Error(t('The mailbox is full: {n} message(s) restored. Give it more room, then start the restore again: it goes on where it stopped.', { n: String(progress.messages) }));
          jc.error({ folder: p.stat.folder, message: i.subject || `#${i.id}`, error: msg });
          if (++failing >= 20) throw new Error(t('No message could be restored: {error}', { error: msg }));
        }
        await jc.tick();
      }
      progress.folders_done = Number(progress.folders_done) + 1;
    }
    if (Number(progress.errors) && !Number(progress.messages) && !Number(progress.skipped)) throw new Error(t('No message could be restored: {error}', { error: jc.errors[0]?.error ?? '' }));
  } finally {
    await link.close();
    await db.query(`UPDATE mail_backup_items SET restored_at=now() WHERE archive_id=(SELECT id FROM mail_archives WHERE id=$1 AND mailbox_id=$2) AND last_backup IS NOT NULL AND hash = ANY($3::text[])`, [o.archive_id, mailbox.id, there]);
    for (const dir of fetched.values()) await rm(dir.replace(/\/mailbox$/, ''), { recursive: true, force: true });
  }
  return { folders: [...perFolder.values()], messages: progress.messages, skipped: progress.skipped, bytes: progress.bytes };
}

const imapReason = (e: any): string => String(e?.responseText || e?.message || e);

// ---------------------------------------------------------------- deleted mailboxes
interface MailboxSettings {
  display_name: string; password_hash: string; quota_mb: number; active: boolean;
  autoresponder: unknown; filters: unknown; antispam: unknown; rules: boolean; aliases: string[];
}
async function settingsOf(db: Queryable, mailboxId: number): Promise<MailboxSettings> {
  const m = (await db.query(`SELECT * FROM mailboxes WHERE id=$1`, [mailboxId])).rows[0];
  const aliases = (await db.query(`SELECT address FROM mail_aliases WHERE mailbox_ids=ARRAY[$1::int] ORDER BY address`, [mailboxId])).rows.map((r: any) => r.address);
  return { display_name: m.display_name, password_hash: m.password_hash, quota_mb: m.quota_mb, active: m.active,
    autoresponder: m.autoresponder, filters: m.filters, antispam: m.antispam, rules: !!m.sieve_updated_at, aliases };
}

/** Creates a deleted mailbox again as it was at its last backup (its own aliases included), within the customer's plan. */
export async function recreateMailbox(ctx: Ctx, archive: any): Promise<{ id: number; address: string; client_id: number }> {
  const s = archive.settings as MailboxSettings;
  const domain = String(archive.address).split('@')[1];
  const m = await ctx.db.tx(async (q) => {
    const d = (await q.query(`SELECT id FROM mail_domains WHERE client_id=$1 AND domain=$2`, [archive.client_id, domain])).rows[0];
    if (!d) throw new HttpError(409, t('Add the mail domain {domain} again first', { domain }));
    if (!s.password_hash) throw new HttpError(409, t('This mailbox was never saved completely'));
    const taken = async (address: string) => (await q.query(`SELECT 1 FROM mailboxes WHERE address=$1 UNION ALL SELECT 1 FROM mail_aliases WHERE address=$1`, [address])).rows.length > 0;
    if (await taken(archive.address)) throw new HttpError(409, t('{address} already exists', { address: archive.address }));
    // One at a time per customer: two requests cannot both take the last place of the plan.
    const plan = (await q.query(`SELECT p.mailboxes_max, p.mailbox_quota_mb FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1 FOR UPDATE OF c`, [archive.client_id])).rows[0];
    const used = (await q.query(`SELECT count(*)::int AS n FROM mailboxes m JOIN mail_domains x ON x.id=m.domain_id WHERE x.client_id=$1`, [archive.client_id])).rows[0].n;
    if (used >= plan.mailboxes_max) throw new HttpError(422, t('The plan allows {mailboxes_max} mailboxes; they are all in use.', { mailboxes_max: plan.mailboxes_max }));
    const row = (await q.query(
      `INSERT INTO mailboxes (domain_id, address, display_name, password_hash, quota_mb, active, autoresponder, filters, antispam) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [d.id, archive.address, s.display_name ?? '', s.password_hash, Math.min(s.quota_mb, plan.mailbox_quota_mb), s.active !== false,
        s.autoresponder ? JSON.stringify(s.autoresponder) : null, JSON.stringify(s.filters ?? []), s.antispam ? JSON.stringify(s.antispam) : null])).rows[0];
    for (const address of s.aliases ?? []) if (address.endsWith(`@${domain}`) && !(await taken(address))) await q.query(`INSERT INTO mail_aliases (domain_id, address, mailbox_ids) VALUES ($1,$2,$3)`, [d.id, address, [row.id]]);
    await q.query(`UPDATE mail_archives SET mailbox_id=$2, deleted_at=NULL WHERE id=$1`, [archive.id, row.id]);
    return row;
  });
  await ctx.mailServer.accountsChanged();
  await ctx.mailServer.setQuota(m.address, m.quota_mb);
  if (s.rules) {
    await ctx.mailServer.setSieve(m.address, buildSieve(m));
    await ctx.db.query(`UPDATE mailboxes SET sieve_updated_at=now() WHERE id=$1`, [m.id]);
  }
  return { id: m.id, address: m.address, client_id: archive.client_id };
}

// ---------------------------------------------------------------- retention
/** Removes the snapshots of the expired mail backups from their destinations. Returns the errors of those that refused. */
export async function forgetExpiredMail(ctx: Ctx, byHand = false): Promise<string[]> {
  const rows = (await ctx.db.query(`SELECT id, snapshot_ref, target_id FROM mail_backups WHERE status='expired' AND snapshot_ref IS NOT NULL ${byHand ? 'AND deleted_at IS NOT NULL' : ''} ORDER BY id LIMIT 500`)).rows;
  return forgetByTarget(ctx, rows, (b) => [b.snapshot_ref], (ids) => ctx.db.query(`UPDATE mail_backups SET snapshot_ref=NULL WHERE id = ANY($1::int[])`, [ids]));
}

/** Index of the messages that only these backups, now expired, still had. */
export async function dropIndexOf(db: Queryable, backupIds: number[]) {
  if (!backupIds.length) return;
  await db.query(`DELETE FROM mail_backup_items i WHERE archive_id IN (SELECT archive_id FROM mail_backups WHERE id = ANY($1::int[])) AND last_backup IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM mail_backups b WHERE b.archive_id=i.archive_id AND b.status='succeeded' AND b.id BETWEEN i.first_backup AND i.last_backup)`, [backupIds]);
}

/** The mail copies that the policy of the moment no longer keeps at `now`, among the archives (`a`) that match `where`. */
export async function outlivedMail(q: Queryable, now: Date, where = 'true'): Promise<number[]> {
  const policy = await getMailBackupPolicy(q);
  const list = (await q.query(
    `SELECT b.id, b.archive_id, b.kind, b.created_at,
            a.mailbox_id IS NULL AND COALESCE(a.deleted_at, now()) < $1::timestamptz - make_interval(days => $2::int) AS past
       FROM mail_backups b JOIN mail_archives a ON a.id=b.archive_id WHERE b.status='succeeded' AND ${where} ORDER BY b.id`, [now.toISOString(), policy.deletedKeepDays])).rows;
  const byArchive = new Map<number, any[]>();
  for (const b of list) { const all = byArchive.get(b.archive_id); if (all) all.push(b); else byArchive.set(b.archive_id, [b]); }
  const manualLimit = now.getTime() - MANUAL_KEEP_DAYS * 86400_000;
  const drop: number[] = [];
  for (const all of byArchive.values()) {
    if (all[0].past) { drop.push(...all.map((b) => b.id as number)); continue; }
    const kept = rotationKeeps(all.filter((b) => b.kind === 'scheduled'), policy.rotation);
    kept.add(all[all.length - 1].id);
    for (const b of all) if (!kept.has(b.id) && (b.kind === 'scheduled' || new Date(b.created_at).getTime() < manualLimit)) drop.push(b.id);
  }
  return drop;
}

/**
 * Hourly: backups past the rotation are forgotten on their destination, with the index of the messages only they had. The
 * latest successful backup of a mailbox stays. A deleted mailbox goes with all its backups after deletedKeepDays. An
 * archive being restored is left alone.
 */
export async function applyMailRetention(ctx: Ctx, now: Date) {
  const { db } = ctx;
  await db.query(`UPDATE mail_archives SET deleted_at=$1 WHERE mailbox_id IS NULL AND deleted_at IS NULL`, [now.toISOString()]);
  // Their job is gone with the mailbox, or was cancelled.
  await db.query(`UPDATE mail_backups b SET status='failed', finished_at=now(), error=COALESCE(error, $1)
                   WHERE status IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM mail_jobs j WHERE j.kind='backup' AND j.status IN ('queued','running') AND (j.options->>'backup_id')::int=b.id)`, [t('cancelled')]);
  const busy = `(SELECT (options->>'archive_id')::int FROM mail_jobs WHERE kind='restore' AND status IN ('queued','running'))`;

  const drop = await outlivedMail(db, now, `NOT (a.id IN ${busy})`);
  if (drop.length) await db.query(`UPDATE mail_backups SET status='expired' WHERE id = ANY($1::int[])`, [drop]);

  await forgetExpiredMail(ctx); // a destination unreachable or busy: at the next run
  await dropIndexOf(db, drop);
  // Old rows that hold nothing any more, and archives with nothing left to bring back.
  await db.query(`DELETE FROM mail_backups b WHERE snapshot_ref IS NULL AND status IN ('failed','expired') AND created_at < $1::timestamptz - interval '30 days'
                    AND EXISTS (SELECT 1 FROM mail_backups x WHERE x.archive_id=b.archive_id AND x.id > b.id AND x.status='succeeded')`, [now.toISOString()]);
  await db.query(`DELETE FROM mail_archives a WHERE mailbox_id IS NULL AND NOT EXISTS (SELECT 1 FROM mail_backups b WHERE b.archive_id=a.id AND (b.snapshot_ref IS NOT NULL OR b.status IN ('queued','running')))`);
  // The copy on disk is only useful to a mailbox that exists.
  const alive = new Set((await db.query(`SELECT id FROM mail_archives WHERE mailbox_id IS NOT NULL`)).rows.map((r: any) => String(r.id)));
  for (const d of await readdir(join(mailWorkDir(), 'backups')).catch(() => [] as string[])) if (/^\d+$/.test(d) && !alive.has(d)) await rm(join(mailWorkDir(), 'backups', d), { recursive: true, force: true });
}

// ---------------------------------------------------------------- reports and rebuild
/** Mailboxes that should be saved and were not for two days (the daily report of the team). */
export async function staleMailboxes(db: Queryable, now: Date): Promise<string[]> {
  if (!(await getMailBackupPolicy(db)).enabled) return [];
  return (await db.query(
    `SELECT m.address FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id JOIN clients c ON c.id=d.client_id
      WHERE c.status='active' AND NOT c.mail_backup_off AND m.created_at < $1::timestamptz - interval '48 hours'
        AND NOT EXISTS (SELECT 1 FROM mail_archives a JOIN mail_backups b ON b.archive_id=a.id WHERE a.mailbox_id=m.id AND b.status='succeeded' AND b.finished_at > $1::timestamptz - interval '48 hours')
      ORDER BY m.address`, [now.toISOString()])).rows.map((r: any) => r.address as string);
}

/** Lost server rebuilt: every mailbox gets its messages back from its newest backup, one kept off the server first. */
export async function queueMailRebuild(db: Queryable): Promise<number> {
  await db.query(`UPDATE mail_jobs SET status='cancelled', secret_enc=NULL, finished_at=now() WHERE status IN ('queued','running')`);
  await db.query(`UPDATE mail_backups SET status='failed', finished_at=now(), error=$1 WHERE status IN ('queued','running')`, [t('Interrupted (server restart).')]);
  const rows = (await db.query(
    `SELECT DISTINCT ON (a.id) a.id AS archive_id, a.mailbox_id, a.client_id, b.id AS backup_id
       FROM mail_archives a JOIN mail_backups b ON b.archive_id=a.id LEFT JOIN backup_targets g ON g.id=b.target_id
      WHERE a.mailbox_id IS NOT NULL AND a.client_id IS NOT NULL AND b.status='succeeded' AND b.snapshot_ref IS NOT NULL
      ORDER BY a.id, (g.id IS NOT NULL AND g.provider <> 'local') DESC, b.id DESC`)).rows;
  for (const r of rows) {
    await db.query(`INSERT INTO mail_jobs (mailbox_id, client_id, kind, options) VALUES ($1,$2,'restore',$3)`,
      [r.mailbox_id, r.client_id, JSON.stringify({ archive_id: r.archive_id, backup_id: r.backup_id, rebuild: true } satisfies RestoreOptions)]);
  }
  return rows.length;
}
