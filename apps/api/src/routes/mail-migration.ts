/**
 * Moving mail from cPanel (services/mail-migration.ts): send a backup in pieces or link the cPanel account, look at
 * what was found, choose the customer of each domain and its mailboxes, start. For the team only: one cPanel account
 * usually holds the mail of several customers.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createWriteStream } from 'node:fs';
import { open, rm, stat, truncate } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, requireStaff } from '../app-context.js';
import { audit, encryptSecret, HttpError, notFound } from '../lib/core.js';
import { CpanelClient, type CpanelAccess } from '../lib/cpanel-api.js';
import type { Analysis } from '../lib/cpanel-archive.js';
import { assertMailDomainFree } from '../services/mail-domains.js';
import { freeBytes, MIGRATION_LIMITS, newArchivePath, type PlanDomain } from '../services/mail-migration.js';
import { nudgeWorker } from '../services/operations.js';
import { t } from '../lib/i18n.js';

const id = z.coerce.number().int().positive();
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const gb = (n: number) => +(n / 1024 ** 3).toFixed(1);

/** Never the secret, never the path of the archive. */
function publicMigration(m: any) {
  const { before: _b, asked_at: _a, ...progress } = m.progress ?? {};
  return {
    id: m.id, source: m.source, label: m.label, status: m.status, phase: m.phase, size_bytes: Number(m.size_bytes), received: Number(m.options?.received ?? 0),
    analysis: m.analysis, plan: m.plan, progress, report: m.report, error: m.error, archive: !!m.file, created_at: m.created_at, finished_at: m.finished_at,
  };
}

export function registerMailMigration(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const staff = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); requireStaff(req.actor); return req.actor; };
  const load = async (req: FastifyRequest) => {
    const m = (await db.query(`SELECT * FROM mail_migrations WHERE id=$1`, [id.parse((req.params as { id: string }).id)])).rows[0];
    if (!m) throw notFound(t('Migration'));
    return m;
  };
  const log = (a: Actor, action: string, details: Record<string, unknown>) => audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: `mail.${action}`, details });

  app.get('/api/mail/migrations', async (req) => {
    staff(req);
    return (await db.query(`SELECT * FROM mail_migrations ORDER BY id DESC LIMIT 30`)).rows.map((m: any) => { const { analysis: _a, plan: _p, report: _r, ...x } = publicMigration(m); return x; });
  });
  app.get('/api/mail/migrations/:id', async (req) => { staff(req); return publicMigration(await load(req)); });

  // ---------------------------------------------------------------- a backup sent by hand, in pieces
  app.post('/api/mail/migrations/upload', async (req) => {
    const a = staff(req);
    const b = z.object({ filename: z.string().trim().min(1).max(200), size: z.number().int().positive() }).parse(req.body);
    if (!/\.(tar\.gz|tgz|tar)$/i.test(b.filename)) throw new HttpError(422, t('Expected file: the cPanel backup, in .tar.gz'));
    if (b.size > MIGRATION_LIMITS.archiveBytes) throw new HttpError(413, t('Backup over {value} GB', { value: gb(MIGRATION_LIMITS.archiveBytes) }));
    const free = await freeBytes();
    if (free - b.size < MIGRATION_LIMITS.keepFreeBytes) throw new HttpError(422, t('Not enough free disk space on this server: {free} GB free, the backup takes {size} GB', { free: gb(free), size: gb(b.size) }));
    const file = await newArchivePath();
    await (await open(file, 'w', 0o600)).close();
    const m = (await db.query(`INSERT INTO mail_migrations (source, label, status, phase, options, file, size_bytes, created_by) VALUES ('upload',$1,'uploading','analyse','{"received":0}',$2,$3,$4) RETURNING *`,
      [b.filename, file, b.size, a.id])).rows[0];
    await log(a, 'migration_created', { migration_id: m.id, source: 'upload', filename: b.filename, size: b.size });
    return { ...publicMigration(m), chunk_bytes: MIGRATION_LIMITS.chunkBytes };
  });

  const receiving = new Set<number>();
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
    scope.put('/api/mail/migrations/:id/chunk', async (req) => {
      staff(req);
      const m = await load(req);
      const { offset } = z.object({ offset: z.coerce.number().int().min(0) }).parse(req.query);
      if (m.status !== 'uploading' || !m.file) throw new HttpError(409, t('This upload is already finished'));
      const body = req.body as Readable | undefined;
      if (!body || typeof body.pipe !== 'function') throw new HttpError(415, t('Send the file as application/octet-stream'));
      if (receiving.has(m.id)) throw new HttpError(409, t('A piece of this file is already being received'));
      receiving.add(m.id);
      try {
        const had = Number(m.options?.received ?? 0);
        if (offset !== had) throw new HttpError(409, t('Wrong position in the file'), { received: String(had) });
        const max = Math.min(MIGRATION_LIMITS.chunkBytes, Number(m.size_bytes) - had);
        if (Number(req.headers['content-length'] ?? 0) > max) { body.resume(); throw new HttpError(413, t('Piece too large')); }
        await truncate(m.file, had); // what a cut piece may have left
        let n = 0;
        const bound = new Transform({ transform(c: Buffer, _e, cb) { n += c.length; if (n > max) cb(new Error('too-large')); else cb(null, c); } });
        try { await pipeline(body, bound, createWriteStream(m.file, { flags: 'r+', start: had })); }
        catch (e) { throw (e as Error).message === 'too-large' ? new HttpError(413, t('Piece too large')) : e; }
        const received = had + n, complete = received === Number(m.size_bytes);
        await db.query(`UPDATE mail_migrations SET options = options || jsonb_build_object('received', $2::bigint), heartbeat_at=now(), status=CASE WHEN $3::boolean THEN 'queued' ELSE status END WHERE id=$1 AND status='uploading'`, [m.id, received, complete]);
        if (complete) setTimeout(nudgeWorker, 50);
        return { received, complete };
      } finally { receiving.delete(m.id); }
    });
  });

  // ---------------------------------------------------------------- the cPanel account itself
  app.post('/api/mail/migrations/cpanel', async (req) => {
    const a = staff(req);
    const b = z.object({
      host: z.string().trim().toLowerCase().transform((h) => h.replace(/^https?:\/\//, '').replace(/[:/].*$/, '')).pipe(z.string().regex(HOST, t('Invalid server name'))),
      user: z.string().trim().regex(/^[A-Za-z0-9_.-]{1,64}$/, t('Invalid cPanel user name')),
      auth: z.enum(['token', 'password']),
      secret: z.string().trim().min(1).max(500),
    }).parse(req.body);
    const access: CpanelAccess = b;
    let mailboxes: number;
    try { mailboxes = await new CpanelClient(access, ctx.mailImport?.cpanelFetch).countMailboxes(); }
    catch (e) { throw new HttpError(422, String((e as Error).message).split(b.secret).join('••••')); }
    const m = (await db.query(`INSERT INTO mail_migrations (source, label, status, phase, options, secret_enc, created_by) VALUES ('cpanel',$1,'queued','fetch',$2,$3,$4) RETURNING *`,
      [`${b.user} · ${b.host}`, JSON.stringify({ host: b.host, user: b.user, mailboxes }), encryptSecret(ctx.cfg.appKey, JSON.stringify(access)), a.id])).rows[0];
    await log(a, 'migration_created', { migration_id: m.id, source: 'cpanel', host: b.host, user: b.user });
    setTimeout(nudgeWorker, 50);
    return publicMigration(m);
  });

  // ---------------------------------------------------------------- choices, then start
  app.post('/api/mail/migrations/:id/start', async (req) => {
    const a = staff(req);
    const m = await load(req);
    const b = z.object({ domains: z.array(z.object({
      domain: z.string().max(253), client_id: z.number().int().positive(), mailboxes: z.array(z.string().max(64)).max(2000),
      forwarders: z.boolean().default(true), catch_all: z.boolean().default(false),
    })).min(1).max(500) }).parse(req.body);
    if (!m.analysis || !['ready', 'done', 'failed', 'cancelled'].includes(m.status)) throw new HttpError(409, t('This migration cannot start now'));
    if (!m.file || !(await stat(m.file).catch(() => null))) throw new HttpError(410, t('The archive is no longer on this server: send it again'));
    const analysis = m.analysis as Analysis;
    const perClient = new Map<number, { add: number; name: string; plan: any }>();
    const seen = new Set<string>();
    let bytes = 0;
    for (const d of b.domains) {
      const found = analysis.domains.find((x) => x.domain === d.domain);
      if (!found || seen.has(d.domain)) throw new HttpError(422, t('Unknown domain in this archive: {domain}', { domain: d.domain }));
      seen.add(d.domain);
      await assertNotPrivateForStaff(db, a, d.client_id);
      let c = perClient.get(d.client_id);
      if (!c) {
        const row = (await db.query(`SELECT c.name, c.status, p.mailboxes_max, p.mailbox_quota_mb, p.name AS plan_name, p.disabled_features,
                                            (SELECT count(*)::int FROM mailboxes m JOIN mail_domains x ON x.id=m.domain_id WHERE x.client_id=c.id) AS used
                                       FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [d.client_id])).rows[0];
        if (!row) throw notFound(t('Customer'));
        if (row.status !== 'active') throw new HttpError(423, t('Customer suspended: {name}', { name: row.name }));
        if ((row.disabled_features ?? []).includes('mailboxes')) throw new HttpError(422, t('The plan of {name} does not include mailboxes', { name: row.name }));
        perClient.set(d.client_id, (c = { add: 0, name: row.name, plan: row }));
      }
      const dom = (await db.query(`SELECT client_id FROM mail_domains WHERE domain=$1`, [d.domain])).rows[0];
      if (dom && dom.client_id !== d.client_id) throw new HttpError(409, t('{domain} already belongs to another customer', { domain: d.domain }));
      if (!dom) await assertMailDomainFree(ctx, d.client_id, d.domain);
      for (const user of new Set(d.mailboxes)) {
        const box = found.mailboxes.find((x) => x.user === user);
        const address = `${user}@${d.domain}`;
        if (!box) throw new HttpError(422, t('Unknown mailbox in this archive: {address}', { address }));
        if (box.mdbox) throw new HttpError(422, t('{address} uses a storage format (mdbox) that cannot be read from a backup: import it over IMAP from its “Manage” window', { address }));
        bytes += box.bytes;
        if (box.bytes / 1048576 > c.plan.mailbox_quota_mb) {
          throw new HttpError(422, t('{address} holds {size} GB, the plan {plan} allows {max} GB per mailbox: raise the plan first', { address, size: gb(box.bytes), plan: c.plan.plan_name, max: +(c.plan.mailbox_quota_mb / 1024).toFixed(1) }));
        }
        if (!(await db.query(`SELECT 1 FROM mailboxes WHERE address=$1`, [address])).rows.length) c.add++;
      }
    }
    for (const c of perClient.values()) {
      if (c.plan.used + c.add > c.plan.mailboxes_max) throw new HttpError(422, t('{name}: the plan {plan} allows {max} mailboxes, this makes {total}. Raise the plan first.', { name: c.name, plan: c.plan.plan_name, max: c.plan.mailboxes_max, total: c.plan.used + c.add }));
    }
    const free = await freeBytes();
    if (free - bytes < MIGRATION_LIMITS.keepFreeBytes) throw new HttpError(422, t('Not enough free disk space on this server: {free} GB free, the mail takes {size} GB', { free: gb(free), size: gb(bytes) }));
    const domains: PlanDomain[] = b.domains.map((d) => ({ ...d, mailboxes: [...new Set(d.mailboxes)] }));
    const r = (await db.query(`UPDATE mail_migrations SET status='queued', phase='import', plan=$2, report=NULL, error=NULL, progress='{}', finished_at=NULL WHERE id=$1 AND status=$3 RETURNING *`, [m.id, JSON.stringify({ domains }), m.status])).rows[0];
    if (!r) throw new HttpError(409, t('This migration cannot start now'));
    await log(a, 'migration_started', { migration_id: m.id, domains: domains.map((d) => d.domain), mailboxes: domains.reduce((n, d) => n + d.mailboxes.length, 0) });
    setTimeout(nudgeWorker, 50);
    return publicMigration(r);
  });

  app.post('/api/mail/migrations/:id/cancel', async (req) => {
    const a = staff(req);
    const m = await load(req);
    const r = (await db.query(`UPDATE mail_migrations SET status='cancelled', finished_at=now() WHERE id=$1 AND status IN ('uploading','queued','running') RETURNING id`, [m.id])).rows[0];
    if (!r) throw new HttpError(409, t('This task is already finished'));
    // Before the import there is nothing to resume: the file and the access go at once (a running step does it itself).
    if (m.phase !== 'import' && m.status !== 'running') {
      if (m.file) await rm(m.file, { force: true });
      await db.query(`UPDATE mail_migrations SET file=NULL, secret_enc=NULL WHERE id=$1`, [m.id]);
    }
    await log(a, 'migration_cancelled', { migration_id: m.id });
    return { ok: true };
  });

  /** Deletes the backup and the password hashes read from it; the mailboxes already moved stay. */
  app.delete('/api/mail/migrations/:id', async (req) => {
    const a = staff(req);
    const m = await load(req);
    if (['queued', 'running'].includes(m.status)) throw new HttpError(409, t('Cancel this migration first'));
    if (m.file) await rm(m.file, { force: true });
    await db.query(`DELETE FROM mail_migrations WHERE id=$1`, [m.id]);
    await log(a, 'migration_deleted', { migration_id: m.id, label: m.label });
    return { ok: true };
  });
}
