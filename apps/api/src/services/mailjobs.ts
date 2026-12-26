/**
 * Background mail jobs: mailbox export (ZIP of .eml + mbox + manifest, optional attachments ZIP) and import
 * (remote IMAP server, or an uploaded .zip of .eml / .mbox file). Rules that keep hosted sites unaffected:
 * one mail job at a time for the mail server, one message at a time on disk (never a mailbox in memory),
 * light compression, a short pause between messages, and nothing runs when there is no job.
 * Backups and restores of the mailboxes run here too (services/mail-backup.ts).
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rm, stat, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { Ctx } from '../app-context.js';
import { audit, decryptSecret } from '../lib/core.js';
import { headerValue, ImapMailboxSession, messageIdOf, messageKey, type FolderInfo, type ImapSpec, type MailboxSession } from '../lib/mailstore.js';
import { appendToMbox, decodeWords, extractAttachments, folderToPath, pathToFolder, readHeaders, safeSegment, splitMbox } from '../lib/mailformat.js';
import { t } from '../lib/i18n.js';

export const MAIL_LIMITS = {
  /** Largest single message copied (bigger ones are reported and skipped). */
  messageBytes: Number(process.env.MAIL_MAX_MESSAGE_MB ?? 64) * 1048576,
  /** Largest uploaded import file. */
  uploadBytes: Number(process.env.MAIL_IMPORT_MAX_MB ?? 2048) * 1048576,
  /** Pause between two messages, to leave the disk and CPU to the sites. */
  pauseMs: Number(process.env.MAIL_JOB_PAUSE_MS ?? 5),
  downloadHours: 24,
  maxErrors: 100,
};
export const mailWorkDir = () => process.env.MAIL_WORK_DIR ?? join(tmpdir(), 'navirack-mail');

const sleep = (ms: number) => new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : setImmediate(r)));
const ZIP_OPTS = { compress: true, compressionLevel: 1 } as const;

/** The job was cancelled by someone. */
export class Cancelled extends Error {}

export interface JobCtx {
  ctx: Ctx; job: any; mailbox: { id: number; address: string };
  progress: Record<string, unknown>; errors: { folder?: string; message?: string; error: string }[];
  tick(force?: boolean): Promise<void>;
  error(e: { folder?: string; message?: string; error: string }): void;
}

let busy = false;
/**
 * Runs the next queued mail job if none is running: what people asked for first, then the scheduled backups.
 * Returns 1 if a job ran. Tests await it; the worker does not.
 */
export async function runMailJobsOnce(ctx: Ctx): Promise<number> {
  if (busy) return 0;
  busy = true;
  try {
    await sweepMailFiles(ctx);
    // The job of a panel that stopped: without this, it would hold every other one until the next restart.
    await requeueStaleMailJobs(ctx);
    let job: any;
    try {
      job = (await ctx.db.query(
        `UPDATE mail_jobs SET status='running', started_at=COALESCE(started_at, now()), heartbeat_at=now()
          WHERE id = (SELECT id FROM mail_jobs WHERE status='queued' ORDER BY (kind IN ('backup','move') AND created_by IS NULL), id LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM mail_jobs WHERE status='running') RETURNING *`)).rows[0];
    } catch { return 0; } // another worker took it (unique index on the running job)
    if (!job) return 0;
    await runJob(ctx, job);
    return 1;
  } finally { busy = false; }
}

/** Called by the operations worker loop: never awaited there, so site operations are not delayed. */
export function kickMailJobs(ctx: Ctx) { if (!busy) void runMailJobsOnce(ctx).then(async (ran) => { if (ran) (await import('./operations.js')).nudgeWorker(); }).catch((e) => console.error('mail job error', (e as Error).message)); }

/** A job left "running" by a stopped process is queued again (imports resume, skipping what is already copied). */
export async function requeueStaleMailJobs(ctx: Ctx, olderThanSeconds = 300) {
  await ctx.db.query(`UPDATE mail_jobs SET status='queued' WHERE status='running' AND heartbeat_at < now() - ($1 || ' seconds')::interval`, [String(olderThanSeconds)]);
}

/** Deletes export files past their 24 hours (or already downloaded) from disk. */
export async function sweepMailFiles(ctx: Ctx) {
  const rows = (await ctx.db.query(`SELECT id, path FROM mail_export_files WHERE deleted_at IS NULL AND NOT downloading AND (expires_at < now() OR downloaded_at IS NOT NULL)`)).rows;
  for (const r of rows) {
    await rm(r.path, { force: true });
    await ctx.db.query(`UPDATE mail_export_files SET deleted_at=now() WHERE id=$1`, [r.id]);
  }
  // Files whose rows are gone (mailbox deleted) or abandoned uploads: removed by age, at most every 10 minutes.
  if (Date.now() - lastDiskSweep < 600_000) return;
  lastDiskSweep = Date.now();
  // Messages of a backup left by a restore that was cut short.
  for (const n of await readdir(mailWorkDir()).catch(() => [] as string[])) {
    const st = n.startsWith('restore-') ? await stat(join(mailWorkDir(), n)).catch(() => null) : null;
    if (st && Date.now() - st.mtimeMs > 48 * 3600_000) await rm(join(mailWorkDir(), n), { recursive: true, force: true });
  }
  for (const [sub, hours] of [['exports', MAIL_LIMITS.downloadHours + 1], ['uploads', 7 * 24]] as const) {
    const dir = join(mailWorkDir(), sub);
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const n of names) {
      const st = await stat(join(dir, n)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > hours * 3600_000) await rm(join(dir, n), { force: true });
    }
  }
}
let lastDiskSweep = 0;

const AUDIT_NAME: Record<string, string> = { export: 'export', backup: 'backup', restore: 'restore' };

async function runJob(ctx: Ctx, job: any) {
  const mailbox = (await ctx.db.query(`SELECT id, address FROM mailboxes WHERE id=$1`, [job.mailbox_id])).rows[0];
  const errors: JobCtx['errors'] = [];
  const progress: Record<string, unknown> = { ...(job.progress ?? {}), folders_total: 0, folders_done: 0, messages: 0, bytes: 0, skipped: 0, errors: 0 };
  let last = 0;
  const jc: JobCtx = {
    ctx, job, mailbox, progress, errors,
    async tick(force = false) {
      const now = Date.now();
      if (!force && now - last < 1000) return;
      last = now;
      const r = (await ctx.db.query(`UPDATE mail_jobs SET progress=$2, heartbeat_at=now() WHERE id=$1 RETURNING status`, [job.id, JSON.stringify(progress)])).rows[0];
      // Started again meanwhile, or its mailbox deleted: the row is gone.
      if (!r || r.status === 'cancelled') throw new Cancelled(t('cancelled'));
    },
    error(e) { progress.errors = Number(progress.errors) + 1; if (errors.length < MAIL_LIMITS.maxErrors) errors.push({ ...e, error: e.error.slice(0, 300) }); },
  };
  const dir = join(mailWorkDir(), `job-${job.id}`);
  let status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded', error: string | null = null, report: Record<string, unknown> = {};
  try {
    if (!mailbox) throw new Error(t('mailbox deleted'));
    await mkdir(dir, { recursive: true });
    if (job.kind === 'export') report = await runExport(jc, dir);
    else if (job.kind === 'import_imap') report = await runImapImport(jc);
    else if (job.kind === 'backup') report = await (await import('./mail-backup.js')).runMailBackup(jc);
    else if (job.kind === 'move') report = await (await import('./server-move-mail.js')).runMailMove(jc);
    else if (job.kind === 'restore') report = await (await import('./mail-backup.js')).runMailRestore(jc);
    else report = await runFileImport(jc, dir);
  } catch (e) {
    status = e instanceof Cancelled ? 'cancelled' : 'failed';
    error = e instanceof Cancelled ? null : sanitizeError(e as Error, job, ctx.cfg.appKey);
  } finally {
    // The secret is wiped whatever the outcome; work files are removed (only finished exports are kept).
    await ctx.db.query(`UPDATE mail_jobs SET status=$2, error=$3, report=$4, progress=$5, secret_enc=NULL, finished_at=now()
                         WHERE id=$1 AND status IN ('running','cancelled')`,
      [job.id, status, error, JSON.stringify({ ...report, errors }), JSON.stringify(progress)]);
    await rm(dir, { recursive: true, force: true });
  }
  if (job.kind === 'move') {
    await (await import('./server-move-mail.js')).afterMailJob(ctx, job);
    if (!job.created_by && !progress.messages) return; // the hourly look that found nothing
  }
  await audit(ctx.db, { actorId: job.created_by, clientId: job.client_id, action: `mail.${AUDIT_NAME[job.kind] ?? 'import'}_${status}`,
    details: { address: mailbox?.address ?? null, job_id: job.id, messages: progress.messages, errors: progress.errors, ...(error ? { error } : {}) } });
}

/** Error text without any secret (the IMAP password can appear in library messages in theory). */
function sanitizeError(e: Error, job: any, key: Buffer): string {
  let msg = String(e.message || e).slice(0, 500);
  if (job.secret_enc) { try { const pw = decryptSecret(key, job.secret_enc); if (pw) msg = msg.split(pw).join('••••'); } catch { /* unreadable secret */ } }
  return msg;
}

/** Header text safe to store and show: no control character. */
export const sanitizeName = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

async function streamToFile(s: Readable, path: string, max: number): Promise<number> {
  let n = 0;
  s.on('data', (c: Buffer) => { n += c.length; if (n > max) s.destroy(new Error(t('message over {value} MB', { value: Math.round(max / 1048576) }))); });
  await pipeline(s, createWriteStream(path));
  return n;
}

// ---------------------------------------------------------------- export
async function runExport(jc: JobCtx, dir: string) {
  const { ctx, job, mailbox, progress } = jc;
  const yazl = await import('yazl');
  const stamp = new Date().toISOString().slice(0, 10);
  const base = `${safeSegment(mailbox.address)}-${stamp}`;
  const outDir = join(mailWorkDir(), 'exports');
  await mkdir(outDir, { recursive: true });
  const token = randomBytes(8).toString('hex');
  const mailZipPath = join(outDir, `${job.id}-${token}-mail.zip`);
  const attZipPath = join(outDir, `${job.id}-${token}-attachments.zip`);
  const withAttachments = !!job.options?.attachments;

  const zip = new yazl.ZipFile();
  const zipDone = pipeline(zip.outputStream as unknown as Readable, createWriteStream(mailZipPath));
  const azip = withAttachments ? new yazl.ZipFile() : null;
  const azipDone = azip ? pipeline(azip.outputStream as unknown as Readable, createWriteStream(attZipPath)) : null;
  /** Adds a file and waits until the archive has consumed it (one temporary file at a time). */
  const addAndWait = (z: InstanceType<typeof yazl.ZipFile>, path: string, name: string, mtime: Date, compress = true) => new Promise<void>((resolve, reject) => {
    const rs = createReadStream(path);
    rs.on('close', resolve); rs.on('error', reject);
    z.addReadStream(rs, name, compress ? { ...ZIP_OPTS, mtime } : { compress: false, mtime });
  });

  const session = await ctx.mailServer.openMailbox(mailbox.address);
  const manifest: { format: string; address: string; exported_at: string; folders: { folder: string; path: string; special_use: string | null; messages: number; bytes: number; mbox: string }[]; attachments?: { files: number; duplicates: number; bytes: number } } =
    { format: 'navirack-mail-export/1', address: mailbox.address, exported_at: new Date().toISOString(), folders: [] };
  const seenHashes = new Set<string>();
  const att = { files: 0, duplicates: 0, bytes: 0 };
  const usedNames = new Set<string>();
  try {
    const folders = await session.listFolders();
    progress.folders_total = folders.length;
    for (const f of folders) {
      const rel = folderToPath(f.path, f.delimiter);
      progress.folder = f.path;
      const mboxPath = join(dir, 'folder.mbox');
      const mbox = await open(mboxPath, 'w');
      let count = 0, bytes = 0;
      try {
        for await (const m of session.listMessages(f.path)) {
          const tmp = join(dir, 'msg.eml');
          try {
            const size = await streamToFile(await session.fetchRaw(f.path, m.uid), tmp, MAIL_LIMITS.messageBytes);
            count++; bytes += size;
            const name = `mail/${rel}/${String(count).padStart(6, '0')}.eml`;
            await appendToMbox(mbox, tmp, m.internalDate);
            if (azip) await exportAttachments(jc, tmp, dir, rel, m.internalDate, azip, addAndWait, seenHashes, att, usedNames);
            await addAndWait(zip, tmp, name, m.internalDate);
            progress.messages = Number(progress.messages) + 1;
            progress.bytes = Number(progress.bytes) + size;
          } catch (e) {
            if (e instanceof Cancelled) throw e;
            jc.error({ folder: f.path, message: `uid ${m.uid}`, error: (e as Error).message });
          } finally { await rm(tmp, { force: true }); }
          await jc.tick();
          await sleep(MAIL_LIMITS.pauseMs);
        }
      } finally { await mbox.close(); }
      const mboxName = `mbox/${rel}.mbox`;
      await addAndWait(zip, mboxPath, mboxName, new Date());
      await rm(mboxPath, { force: true });
      manifest.folders.push({ folder: f.path, path: rel, special_use: f.specialUse ?? null, messages: count, bytes, mbox: mboxName });
      progress.folders_done = Number(progress.folders_done) + 1;
      await jc.tick(true);
    }
  } finally { await session.close(); }
  if (azip) manifest.attachments = att;
  zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), 'manifest.json', ZIP_OPTS);
  zip.end(); await zipDone;
  if (azip) { azip.end(); await azipDone; }

  const files: { kind: string; filename: string; path: string }[] = [{ kind: 'mail', filename: `${base}.zip`, path: mailZipPath }];
  if (azip) files.push({ kind: 'attachments', filename: `${base}-pieces-jointes.zip`, path: attZipPath });
  const out = [];
  for (const f of files) {
    const size = (await stat(f.path)).size;
    const r = (await ctx.db.query(`INSERT INTO mail_export_files (job_id, kind, filename, path, size_bytes, expires_at) VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' hours')::interval) RETURNING id, kind, filename, size_bytes, expires_at`,
      [job.id, f.kind, f.filename, f.path, size, String(MAIL_LIMITS.downloadHours)])).rows[0];
    out.push(r);
  }
  return { folders: manifest.folders.map((f) => ({ folder: f.folder, messages: f.messages, bytes: f.bytes })), messages: progress.messages, bytes: progress.bytes, attachments: azip ? att : undefined, files: out.map((f) => ({ id: f.id, kind: f.kind, size: Number(f.size_bytes) })) };
}

async function exportAttachments(jc: JobCtx, eml: string, dir: string, rel: string, date: Date, azip: any,
  addAndWait: (z: any, path: string, name: string, mtime: Date, compress?: boolean) => Promise<void>,
  seen: Set<string>, att: { files: number; duplicates: number; bytes: number }, usedNames: Set<string>) {
  const h = await readHeaders(eml);
  const subject = safeSegment(decodeWords(h.subject ?? '').trim() || 'sans-objet', 60);
  const day = date.toISOString().slice(0, 10);
  await extractAttachments(eml, join(dir, 'att'), async (a) => {
    try {
      if (seen.has(a.sha256)) { att.duplicates++; return; }
      seen.add(a.sha256);
      let name = `attachments/${rel}/${day}-${subject}-${safeSegment(a.filename, 100)}`;
      for (let i = 2; usedNames.has(name); i++) name = name.replace(/(\.[^./]*)?$/, (ext) => `-${i}${ext ?? ''}`);
      usedNames.add(name);
      // Usual attachment types are already compressed: stored as is (less CPU).
      await addAndWait(azip, a.tmpPath, name, date, !/^(image\/(jpeg|png|gif|webp)|application\/(zip|pdf|gzip|x-7z|vnd\.openxmlformats)|video\/|audio\/)/.test(a.contentType));
      att.files++; att.bytes += a.size;
    } finally { await rm(a.tmpPath, { force: true }); }
  }).catch((e) => jc.error({ folder: rel, error: t('attachments: {value}', { value: (e as Error).message }) }));
}

// ---------------------------------------------------------------- import (common)
/** Target folder for a source folder: same special use when the target has one, else the same path. */
export function mapFolder(src: FolderInfo, target: FolderInfo[]): string {
  if (src.path.toUpperCase() === 'INBOX') return 'INBOX';
  if (src.specialUse && src.specialUse !== '\\Inbox') {
    const t = target.find((x) => x.specialUse === src.specialUse);
    if (t) return t.path;
  }
  const parts = src.delimiter ? src.path.split(src.delimiter) : [src.path];
  const delim = target[0]?.delimiter || '/';
  return parts.map((p) => p.replace(/[\u0000-\u001f\u007f*%]/g, '_')).join(delim);
}

/** Keys of the messages already in a target folder (running an import or a restore again skips them). */
export async function existingKeys(t: MailboxSession, folder: string): Promise<Set<string>> {
  const s = new Set<string>();
  for await (const m of t.listMessages(folder)) s.add(messageKey(m));
  return s;
}

/** Copies one raw message unless already present; returns false when skipped. */
export async function importOne(jc: Pick<JobCtx, 'progress'>, target: MailboxSession, folder: string, keys: Set<string>, raw: Buffer, flags: string[], date?: Date) {
  if (!date) { const d = new Date(headerValue(raw, 'Date') ?? ''); date = Number.isNaN(d.getTime()) ? undefined : d; }
  const key = messageKey({ messageId: messageIdOf(raw), size: raw.length, internalDate: date });
  if (keys.has(key)) { jc.progress.skipped = Number(jc.progress.skipped) + 1; return false; }
  await target.append(folder, raw, flags, date);
  keys.add(key);
  jc.progress.messages = Number(jc.progress.messages) + 1;
  jc.progress.bytes = Number(jc.progress.bytes) + raw.length;
  return true;
}

export async function readAll(s: Readable, max: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let n = 0;
  for await (const c of s) { n += (c as Buffer).length; if (n > max) { s.destroy(); throw new Error(t('message over {value} MB', { value: Math.round(max / 1048576) })); } chunks.push(c as Buffer); }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------- import from IMAP
async function runImapImport(jc: JobCtx) {
  const { ctx, job, mailbox, progress } = jc;
  if (!job.secret_enc) throw new Error(t('credentials missing (import already finished)'));
  const o = job.options as { host: string; ip?: string; port: number; tls: boolean; login: string; folders?: string[] };
  const spec: ImapSpec = { host: o.ip ?? o.host, servername: o.host, port: o.port, tls: o.tls, login: o.login, password: decryptSecret(ctx.cfg.appKey, job.secret_enc) };
  const connect = ctx.mailImport?.connect ?? ImapMailboxSession.connect;
  let source: MailboxSession;
  try { source = await connect(spec); } catch (e) { throw new Error(t('cannot connect to the source server: {value}', { value: String((e as Error).message ?? e).split(spec.password).join('••••') })); }
  spec.password = '';
  const target = await ctx.mailServer.openMailbox(mailbox.address);
  const done: string[] = Array.isArray(job.progress?.done_folders) ? job.progress.done_folders : [];
  const perFolder: { folder: string; to: string; copied: number; skipped: number }[] = [];
  try {
    const srcFolders = (await source.listFolders()).filter((f) => !o.folders?.length || o.folders.includes(f.path));
    const tgtFolders = await target.listFolders();
    progress.folders_total = srcFolders.length;
    progress.done_folders = done;
    for (const f of srcFolders) {
      const to = mapFolder(f, tgtFolders);
      progress.folder = f.path;
      if (!tgtFolders.some((t) => t.path === to)) { await target.ensureFolder(to); tgtFolders.push({ path: to, delimiter: tgtFolders[0]?.delimiter ?? '/' }); }
      const keys = await existingKeys(target, to);
      const stat0 = { folder: f.path, to, copied: 0, skipped: 0 };
      for await (const m of source.listMessages(f.path)) {
        // Cheap check before downloading: same Message-ID and size already there.
        if (m.messageId && keys.has(messageKey(m))) { progress.skipped = Number(progress.skipped) + 1; stat0.skipped++; await jc.tick(); continue; }
        if (m.size > MAIL_LIMITS.messageBytes) { jc.error({ folder: f.path, message: `uid ${m.uid}`, error: t('{value} MB message skipped (limit {value2} MB)', { value: Math.round(m.size / 1048576), value2: Math.round(MAIL_LIMITS.messageBytes / 1048576) }) }); continue; }
        try {
          const raw = await readAll(await source.fetchRaw(f.path, m.uid), MAIL_LIMITS.messageBytes);
          if (await importOne(jc, target, to, keys, raw, m.flags, m.internalDate)) stat0.copied++; else stat0.skipped++;
        } catch (e) {
          jc.error({ folder: f.path, message: `uid ${m.uid}`, error: (e as Error).message });
        }
        await jc.tick();
        await sleep(MAIL_LIMITS.pauseMs);
      }
      perFolder.push(stat0);
      if (!done.includes(f.path)) done.push(f.path);
      progress.folders_done = Number(progress.folders_done) + 1;
      await jc.tick(true);
    }
  } finally { await source.close(); await target.close(); }
  return { source: `${o.host}:${o.port}`, folders: perFolder, messages: progress.messages, skipped: progress.skipped, bytes: progress.bytes };
}

// ---------------------------------------------------------------- import from a file (.zip of .eml, .mbox)
async function runFileImport(jc: JobCtx, dir: string) {
  const { ctx, job, mailbox, progress } = jc;
  const o = job.options as { file: string; filename: string; format: 'zip' | 'mbox'; folder?: string; environment_id?: number; site_path?: string };
  let file = o.file;
  if (o.site_path && o.environment_id) {
    // File dropped by SFTP into a site: copied from the site through the host agent (size checked at request).
    const env = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [o.environment_id])).rows[0];
    if (!env) throw new Error(t('environment deleted'));
    file = join(dir, 'source');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(file, await ctx.agent.fsRead(env.slug, o.site_path));
  }
  const target = await ctx.mailServer.openMailbox(mailbox.address);
  const perFolder = new Map<string, { folder: string; copied: number; skipped: number }>();
  const keysByFolder = new Map<string, Set<string>>();
  const tgtFolders = await target.listFolders();
  const prepare = async (folder: string) => {
    let keys = keysByFolder.get(folder);
    if (!keys) {
      if (!tgtFolders.some((t) => t.path === folder)) { await target.ensureFolder(folder); tgtFolders.push({ path: folder, delimiter: '/' }); }
      keys = await existingKeys(target, folder);
      keysByFolder.set(folder, keys);
      perFolder.set(folder, { folder, copied: 0, skipped: 0 });
      progress.folders_total = perFolder.size;
    }
    return keys;
  };
  const one = async (folder: string, raw: Buffer, what: string) => {
    progress.folder = folder;
    try {
      const keys = await prepare(folder);
      const st = perFolder.get(folder)!;
      if (await importOne(jc, target, folder, keys, raw, ['\\Seen'])) st.copied++; else st.skipped++;
    } catch (e) { jc.error({ folder, message: what, error: (e as Error).message }); }
    await jc.tick();
    await sleep(MAIL_LIMITS.pauseMs);
  };
  try {
    if (o.format === 'mbox') {
      const folder = pathToFolder(o.folder ?? 'Import');
      let n = 0;
      for await (const m of splitMbox(createReadStream(file), MAIL_LIMITS.messageBytes)) {
        n++;
        if ('tooLarge' in m) { jc.error({ folder, message: `n° ${n}`, error: t('message too large, skipped') }); continue; }
        await one(folder, m.raw, `n° ${n}`);
      }
    } else {
      await eachZipEml(file, async (entryPath, read) => {
        // An archive produced by the panel: "mail/<folder>/<n>.eml" (its mbox/ copies are ignored).
        const p = entryPath.replace(/^mail\//, '');
        const slash = p.lastIndexOf('/');
        const folder = o.folder ? pathToFolder(o.folder) : pathToFolder(slash > 0 ? p.slice(0, slash) : 'INBOX');
        try { await one(folder, await read(), entryPath); } catch (e) { jc.error({ folder, message: entryPath, error: (e as Error).message }); }
      });
    }
  } finally {
    await target.close();
    if (!o.site_path) await unlink(o.file).catch(() => undefined);
  }
  progress.folders_done = perFolder.size;
  return { source: o.filename, folders: [...perFolder.values()], messages: progress.messages, skipped: progress.skipped, bytes: progress.bytes };
}

/** Walks the .eml entries of a ZIP, one at a time (entries read lazily, each bounded in size). */
async function eachZipEml(path: string, fn: (name: string, read: () => Promise<Buffer>) => Promise<void>) {
  const yauzl = await import('yauzl');
  const zip = await new Promise<import('yauzl').ZipFile>((res, rej) => yauzl.open(path, { lazyEntries: true, autoClose: true, strictFileNames: false, validateEntrySizes: true }, (e, z) => (e || !z ? rej(e ?? new Error('ZIP illisible')) : res(z))));
  await new Promise<void>((resolve, reject) => {
    zip.on('error', reject);
    zip.on('end', resolve);
    zip.on('entry', (entry: import('yauzl').Entry) => {
      const name = entry.fileName.replace(/\\/g, '/');
      if (name.endsWith('/') || !/\.eml$/i.test(name) || name.startsWith('__MACOSX/') || name.split('/').includes('..')) { zip.readEntry(); return; }
      const read = () => new Promise<Buffer>((res, rej) => {
        if (entry.uncompressedSize > MAIL_LIMITS.messageBytes) return rej(new Error(t('message too large, skipped')));
        zip.openReadStream(entry, (e, s) => { if (e || !s) return rej(e ?? new Error(t('unreadable entry'))); readAll(s, MAIL_LIMITS.messageBytes).then(res, rej); });
      });
      fn(name, read).then(() => zip.readEntry(), reject);
    });
    zip.readEntry();
  });
}

/** Stores an upload stream into the work directory, refusing more than the limit. */
export async function saveUpload(stream: Readable, ext: string): Promise<{ path: string; size: number }> {
  const dir = join(mailWorkDir(), 'uploads');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${randomBytes(12).toString('hex')}.${ext}`);
  let size = 0;
  stream.on('data', (c: Buffer) => { size += c.length; if (size > MAIL_LIMITS.uploadBytes) stream.destroy(new Error('too-large')); });
  try { await pipeline(stream, createWriteStream(path, { mode: 0o600 })); }
  catch (e) { await rm(path, { force: true }); throw e; }
  return { path, size };
}
