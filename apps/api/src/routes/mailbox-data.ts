/**
 * Mailbox data and rules: export (ZIP download, 24 h, single use), import (remote IMAP server or file),
 * autoresponder, filters and antispam (one Sieve script managed by the panel). Staff manage every mailbox,
 * a client owner the mailboxes of his client. Heavy work runs as background mail jobs (services/mailjobs.ts).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { promises as dnsp } from 'node:dns';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, envFor, isStaff } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { antispamSchema, autoresponderSchema, buildSieve, filtersSchema } from '../lib/sieve.js';
import { MAIL_LIMITS, saveUpload } from '../services/mailjobs.js';
import { nudgeWorker } from '../services/operations.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Addresses an import must not reach (the panel's own network): loopback, private, link-local, CGNAT, ULA. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff');
}

/** What a job looks like to the interface (never a secret, never a server path). */
function publicJob(j: any, files: any[]) {
  const { file: _f, ip: _ip, site_path, ...options } = j.options ?? {};
  return {
    id: j.id, kind: j.kind, status: j.status, options: { ...options, ...(site_path ? { site_path } : {}) }, progress: j.progress ?? {}, report: j.report, error: j.error,
    created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at,
    files: files.filter((f) => f.job_id === j.id).map((f) => ({ id: f.id, kind: f.kind, filename: f.filename, size_bytes: Number(f.size_bytes), expires_at: f.expires_at })),
  };
}

export function registerMailboxData(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const canManage = async (a: Actor, clientId: number) => {
    if (isStaff(a)) { await assertNotPrivateForStaff(db, a, clientId); return; }
    if (a.clientId !== clientId) throw notFound();
    if (a.clientRole !== 'owner') throw forbidden();
  };
  async function mailboxFor(a: Actor, mailboxId: number) {
    const m = (await db.query(`SELECT m.*, d.client_id, d.domain, c.status AS client_status FROM mailboxes m JOIN mail_domains d ON d.id=m.domain_id JOIN clients c ON c.id=d.client_id WHERE m.id=$1`, [mailboxId])).rows[0];
    if (!m) throw notFound(t('Mailbox'));
    await canManage(a, m.client_id);
    return m;
  }
  const log = (a: Actor, clientId: number, action: string, details: Record<string, unknown>) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId, action: `mail.${action}`, details });

  async function jobsOf(mailboxId: number) {
    const jobs = (await db.query(`SELECT * FROM mail_jobs WHERE mailbox_id=$1 ORDER BY id DESC LIMIT 20`, [mailboxId])).rows;
    const files = jobs.length ? (await db.query(`SELECT * FROM mail_export_files WHERE job_id = ANY($1::int[]) AND deleted_at IS NULL AND downloaded_at IS NULL AND expires_at > now()`, [jobs.map((j: any) => j.id)])).rows : [];
    return jobs.map((j: any) => publicJob(j, files));
  }
  async function assertNoActiveJob(mailboxId: number) {
    if ((await db.query(`SELECT 1 FROM mail_jobs WHERE mailbox_id=$1 AND status IN ('queued','running')`, [mailboxId])).rows.length)
      throw new HttpError(409, t('An export or import is already running for this mailbox'));
  }
  async function createJob(a: Actor, m: any, kind: string, options: Record<string, unknown>, secretEnc: string | null) {
    const j = (await db.query(`INSERT INTO mail_jobs (mailbox_id, client_id, kind, options, secret_enc, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [m.id, m.client_id, kind, JSON.stringify(options), secretEnc, a.id])).rows[0];
    setTimeout(nudgeWorker, 50); // wakes the background worker, which starts mail jobs
    return publicJob(j, []);
  }

  // ---------------------------------------------------------------- overview
  app.get('/api/mailboxes/:id/tools', async (req) => {
    const m = await mailboxFor(me(req), id.parse((req.params as any).id));
    return {
      id: m.id, address: m.address,
      autoresponder: m.autoresponder ?? { enabled: false, subject: '', body: '', start_date: null, end_date: null },
      filters: m.filters ?? [], antispam: m.antispam ?? { threshold: null, allow: [], deny: [], deny_action: 'junk' },
      sieve_updated_at: m.sieve_updated_at, jobs: await jobsOf(m.id),
      limits: { upload_mb: Math.round(MAIL_LIMITS.uploadBytes / 1048576), message_mb: Math.round(MAIL_LIMITS.messageBytes / 1048576), download_hours: MAIL_LIMITS.downloadHours },
    };
  });
  app.get('/api/mailboxes/:id/jobs', async (req) => {
    const m = await mailboxFor(me(req), id.parse((req.params as any).id));
    return jobsOf(m.id);
  });

  // ---------------------------------------------------------------- Sieve: autoresponder, filters, antispam
  async function saveRules(a: Actor, m: any, patch: { autoresponder?: unknown; filters?: unknown; antispam?: unknown }, action: string, details: Record<string, unknown>) {
    const next = { autoresponder: m.autoresponder, filters: m.filters ?? [], antispam: m.antispam, ...patch } as any;
    const script = buildSieve(next);
    try { await ctx.mailServer.setSieve(m.address, script); }
    catch (e) { throw new HttpError(502, t('The mail server did not accept the rules: {value}', { value: (e as Error).message })); }
    await db.query(`UPDATE mailboxes SET autoresponder=$2, filters=$3, antispam=$4, sieve_updated_at=now() WHERE id=$1`,
      [m.id, next.autoresponder ? JSON.stringify(next.autoresponder) : null, JSON.stringify(next.filters ?? []), next.antispam ? JSON.stringify(next.antispam) : null]);
    await log(a, m.client_id, action, { address: m.address, ...details });
    return { ok: true, active: !!script };
  }
  app.put('/api/mailboxes/:id/autoresponder', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as any).id));
    const b = autoresponderSchema.parse(req.body);
    return saveRules(a, m, { autoresponder: b }, 'autoresponder_updated', { enabled: b.enabled, start_date: b.start_date, end_date: b.end_date });
  });
  app.put('/api/mailboxes/:id/filters', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as any).id));
    const b = z.object({ filters: filtersSchema }).parse(req.body);
    return saveRules(a, m, { filters: b.filters }, 'filters_updated', { count: b.filters.length });
  });
  app.put('/api/mailboxes/:id/antispam', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as any).id));
    const b = antispamSchema.parse(req.body);
    return saveRules(a, m, { antispam: b }, 'antispam_updated', { threshold: b.threshold, allow: b.allow.length, deny: b.deny.length, deny_action: b.deny_action });
  });

  // ---------------------------------------------------------------- export
  app.post('/api/mailboxes/:id/exports', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as any).id));
    const b = z.object({ attachments: z.boolean().default(false) }).parse(req.body ?? {});
    await assertNoActiveJob(m.id);
    const job = await createJob(a, m, 'export', { attachments: b.attachments }, null);
    await log(a, m.client_id, 'export_requested', { address: m.address, job_id: job.id, attachments: b.attachments });
    return job;
  });

  app.get('/api/mail/export-files/:id/download', async (req, reply) => {
    const a = me(req);
    const f = (await db.query(`SELECT f.*, j.client_id, j.mailbox_id, m.address FROM mail_export_files f JOIN mail_jobs j ON j.id=f.job_id JOIN mailboxes m ON m.id=j.mailbox_id WHERE f.id=$1`,
      [id.parse((req.params as any).id)])).rows[0];
    if (!f) throw notFound('Fichier');
    await canManage(a, f.client_id);
    // Claimed atomically: a second request (or a concurrent one) finds nothing.
    const claimed = (await db.query(`UPDATE mail_export_files SET downloading=true WHERE id=$1 AND NOT downloading AND downloaded_at IS NULL AND deleted_at IS NULL AND expires_at > now() RETURNING id`, [f.id])).rows[0];
    if (!claimed) throw new HttpError(404, t('Link expired or already used: start a new export'));
    let stream: Readable;
    try { stream = createReadStream(f.path); await new Promise<void>((res, rej) => { stream.once('open', () => res()); stream.once('error', rej); }); }
    catch { await db.query(`UPDATE mail_export_files SET downloading=false, deleted_at=now() WHERE id=$1`, [f.id]); throw new HttpError(404, t('File not found: start a new export')); }
    await log(a, f.client_id, 'export_downloaded', { address: f.address, file_id: f.id, kind: f.kind, size_bytes: Number(f.size_bytes) });
    let finished = false;
    reply.raw.once('finish', () => {
      finished = true;
      void db.query(`UPDATE mail_export_files SET downloading=false, downloaded_at=now(), deleted_at=now() WHERE id=$1`, [f.id]).then(() => rm(f.path, { force: true })).catch(() => undefined);
    });
    reply.raw.once('close', () => { if (!finished) void db.query(`UPDATE mail_export_files SET downloading=false WHERE id=$1 AND downloaded_at IS NULL`, [f.id]).catch(() => undefined); });
    return reply.header('content-type', 'application/zip').header('content-length', String(f.size_bytes)).header('cache-control', 'no-store')
      .header('content-disposition', `attachment; filename="${String(f.filename).replace(/[^A-Za-z0-9._@-]/g, '_')}"`).send(stream);
  });

  // ---------------------------------------------------------------- import from an IMAP server
  app.post('/api/mailboxes/:id/imports/imap', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as any).id));
    const b = z.object({
      host: z.string().trim().toLowerCase().regex(HOST, t('Invalid server name')),
      port: z.number().int().refine((p) => p === 143 || p === 993 || (p >= 1024 && p <= 65535), t('IMAP port: 993 (TLS), 143 (STARTTLS) or above 1023')),
      tls: z.boolean(),
      login: z.string().trim().min(1).max(254),
      password: z.string().min(1).max(500),
      folders: z.array(z.string().max(250)).max(500).optional(),
    }).parse(req.body);
    if (m.client_status !== 'active') throw new HttpError(423, 'Client suspendu');
    await assertNoActiveJob(m.id);
    // The connection goes to the address checked here (no DNS change between check and connection).
    const lookup = ctx.mailImport?.lookup ?? (async (h: string) => (await dnsp.lookup(h, { all: true })).map((x) => x.address));
    let ips: string[];
    try { ips = isIP(b.host) ? [b.host] : await lookup(b.host); } catch { throw new HttpError(422, `Serveur ${b.host} introuvable (DNS)`); }
    if (!ips.length) throw new HttpError(422, `Serveur ${b.host} introuvable (DNS)`);
    if (process.env.MAIL_IMPORT_ALLOW_PRIVATE !== '1' && ips.some(isPrivateAddress)) throw new HttpError(422, t('This server is on a private network: import refused'));
    const job = await createJob(a, m, 'import_imap', { host: b.host, ip: ips[0], port: b.port, tls: b.tls, login: b.login, ...(b.folders?.length ? { folders: b.folders } : {}) },
      encryptSecret(ctx.cfg.appKey, b.password));
    await log(a, m.client_id, 'import_requested', { address: m.address, job_id: job.id, source: 'imap', host: b.host, port: b.port });
    return job;
  });

  // ---------------------------------------------------------------- import from a file
  const formatOf = (name: string) => (/\.zip$/i.test(name) ? 'zip' : /\.(mbox|mbx)$/i.test(name) ? 'mbox' : null);
  const folderParam = z.string().trim().max(120).optional();

  app.register(async (scope) => {
    // The upload is streamed to disk (never held in memory); the size limit is enforced while it arrives.
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    scope.post('/api/mailboxes/:id/imports/file', async (req) => {
      const a = me(req);
      const m = await mailboxFor(a, id.parse((req.params as any).id));
      const qy = z.object({ filename: z.string().trim().min(1).max(200), folder: folderParam }).parse(req.query);
      const format = formatOf(qy.filename);
      if (!format) throw new HttpError(422, t('Expected file: .zip of .eml files, or .mbox'));
      if (Number(req.headers['content-length'] ?? 0) > MAIL_LIMITS.uploadBytes) throw new HttpError(413, t('File over {value} MB: drop it into a site over SFTP', { value: Math.round(MAIL_LIMITS.uploadBytes / 1048576) }));
      if (m.client_status !== 'active') throw new HttpError(423, 'Client suspendu');
      await assertNoActiveJob(m.id);
      const body = req.body as Readable | undefined;
      if (!body || typeof (body as any).pipe !== 'function') throw new HttpError(415, t('Send the file as application/octet-stream'));
      let saved: { path: string; size: number };
      try { saved = await saveUpload(body, format); }
      catch (e) { throw (e as Error).message === 'too-large' ? new HttpError(413, t('File over {value} MB', { value: Math.round(MAIL_LIMITS.uploadBytes / 1048576) })) : e; }
      if (!saved.size) { await rm(saved.path, { force: true }); throw new HttpError(422, 'Fichier vide'); }
      const job = await createJob(a, m, 'import_file', { file: saved.path, filename: qy.filename, format, size: saved.size, ...(qy.folder ? { folder: qy.folder } : {}) }, null);
      await log(a, m.client_id, 'import_requested', { address: m.address, job_id: job.id, source: 'file', filename: qy.filename, size: saved.size });
      return job;
    });
  });

  /** A file dropped by SFTP into a site of the same client (read through the host agent, so size-limited). */
  app.post('/api/mailboxes/:id/imports/site', async (req) => {
    const a = me(req);
    const m = await mailboxFor(a, id.parse((req.params as any).id));
    const b = z.object({ environment_id: z.number().int().positive(), path: z.string().trim().min(2).max(1000), folder: folderParam }).parse(req.body);
    if (!b.path.startsWith('/') || b.path.includes('\0') || /(^|\/)\.\.(\/|$)/.test(b.path)) throw new HttpError(422, t('Invalid path in the site (starting with /)'));
    const format = formatOf(b.path);
    if (!format) throw new HttpError(422, t('Expected file: .zip of .eml files, or .mbox'));
    const env = await envFor(db, a, b.environment_id, 'files');
    if (env.client_id !== m.client_id) throw notFound('Environnement');
    const st = await ctx.agent.fsStat(env.slug, b.path).catch(() => null);
    if (!st || st.type !== 'file') throw new HttpError(422, t('File not found in the site'));
    const max = Number(process.env.MAIL_SITE_FILE_MAX_MB ?? 64) * 1048576;
    if (st.size > max) throw new HttpError(413, t('File over {value} MB: use the direct upload from this page', { value: Math.round(max / 1048576) }));
    await assertNoActiveJob(m.id);
    const job = await createJob(a, m, 'import_file', { environment_id: env.id, site_path: b.path, filename: b.path.split('/').pop(), format, size: st.size, ...(b.folder ? { folder: b.folder } : {}) }, null);
    await log(a, m.client_id, 'import_requested', { address: m.address, job_id: job.id, source: 'site', path: b.path, size: st.size });
    return job;
  });

  app.post('/api/mail/jobs/:id/cancel', async (req) => {
    const a = me(req);
    const j = (await db.query(`SELECT * FROM mail_jobs WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!j) throw notFound(t('Task'));
    await canManage(a, j.client_id);
    const r = (await db.query(`UPDATE mail_jobs SET status='cancelled', secret_enc=NULL, finished_at=COALESCE(finished_at, now()) WHERE id=$1 AND status IN ('queued','running') RETURNING id`, [j.id])).rows[0];
    if (!r) throw new HttpError(409, t('This task is already finished'));
    if (j.status === 'queued' && j.options?.file) await rm(j.options.file, { force: true });
    await log(a, j.client_id, 'job_cancelled', { job_id: j.id, kind: j.kind });
    return { ok: true };
  });
}
