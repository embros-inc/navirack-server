/**
 * Stored backups, and their deletion by hand (platform owner only). Three steps: the copies are named, the person proves
 * who they are (code sent by e-mail, or second factor when no mail arrives), then types the word. The proof is worth this
 * list only, for 15 minutes; an open session alone, an API token or an AI agent can never delete a backup.
 * Settings that would keep fewer copies than what is stored are confirmed the same way (services/retention-change.ts).
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { checkSecondFactor, reserveAttempt } from '../services/auth.js';
import { listStored, markDeleted, planDeletion, type DeletionItems, type DeletionPlan } from '../services/backup-deletion.js';
import { AHEAD_DAYS, changeRetention, describe, planRetention, retentionChangeSchema, type RetentionChange } from '../services/retention-change.js';
import { queueMail, teamRecipients } from '../services/mail.js';
import { canSendMail, RelayMailer } from '../services/mail-relay.js';
import { nudgeWorker } from '../services/operations.js';
import { rpFor } from '../services/passkeys.js';

export const DELETION = { ttlMinutes: 15, maxAttempts: 5, codesPerHour: 10, maxItems: 500, settleHours: 24 };
export const DELETE_WORD = 'SUPPRIMER';
/** What a request holds: copies to delete, or settings with the copies they erase. */
type Asked = DeletionItems & { retention?: RetentionChange };

const id = z.coerce.number().int().positive();
const ids = z.array(z.number().int().positive()).max(DELETION.maxItems).default([]).transform((x) => [...new Set(x)]);

const ENVS = `SELECT b.environment_id, s.client_id, array_agg(b.id ORDER BY b.id) AS ids FROM backups b JOIN environments e ON e.id=b.environment_id JOIN sites s ON s.id=e.site_id
  WHERE b.id = ANY($1::int[]) GROUP BY 1, 2 ORDER BY 1`;
const envs = (r: { rows: any[] }) => r.rows as { environment_id: number; client_id: number; ids: number[] }[];

/** The platform owner, in a session of their own. */
function owner(req: FastifyRequest): Actor {
  const a = req.actor;
  if (!a) throw new HttpError(401, t('Not signed in'));
  requireSuperadmin(a);
  if (a.token || a.service || a.impersonatorId) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
  return a;
}

export function registerBackupDeletions(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const codeHash = (request: number, userId: number, code: string) => createHmac('sha256', ctx.cfg.appKey).update(`backup-deletion:${request}:${userId}:${code}`).digest();
  /** False when the panel's mail has no way out: a code would never arrive. */
  const canMail = async () => !(ctx.mailer instanceof RelayMailer) || await canSendMail(db, ctx.cfg);
  /**
   * What an open session can set up without any proof does not count for a day: a stolen one could otherwise invite an
   * administrator, add a passkey or send the mail elsewhere, and confirm with that.
   */
  const since = `now() - interval '${DELETION.settleHours} hours'`;
  const some = async (sql: string, args: unknown[]) => (await db.query(`${sql} LIMIT 1`, args)).rows.length > 0;
  const newOwner = (a: Actor) => some(`SELECT 1 FROM users WHERE id=$1 AND owner_since > ${since}`, [a.id]);
  const newFactor = (a: Actor, factor: 'totp' | 'passkey', credential: unknown) => factor === 'passkey'
    ? some(`SELECT 1 FROM passkeys WHERE user_id=$1 AND credential_id=$2 AND created_at > ${since}`, [a.id, String(credential ?? '')])
    : some(`SELECT 1 FROM audit_events WHERE actor_id=$1 AND action='auth.totp_enabled' AND at > ${since}`, [a.id]);
  /**
   * Why a code sent by e-mail would prove nothing: the address or the way out changed today, or this panel itself holds the
   * mailbox or the DNS of its domain, or did until today (the session is then enough to have its mail).
   */
  const mailDoubt = async (a: Actor): Promise<'changed' | 'hosted' | null> => {
    const labels = a.email.toLowerCase().split('@').pop()!.split('.');
    const names = labels.map((_, i) => labels.slice(i).join('.'));
    if (await some(`SELECT 1 FROM mail_domains WHERE lower(domain)=$1 UNION ALL SELECT 1 FROM dns_zones WHERE lower(name) = ANY($2::text[])`, [names[0], names])) return 'hosted';
    if (await some(`SELECT 1 FROM released_domains WHERE name = ANY($1::text[]) AND released_at > ${since}`, [names])) return 'changed';
    return await some(`SELECT 1 FROM audit_events WHERE at > ${since} AND (action IN ('settings.mail_updated','settings.mail_direct','settings.mail_removed') OR (action='user.email_changed' AND actor_id=$1))`, [a.id]) ? 'changed' : null;
  };
  const sureMail = async (a: Actor) => {
    const why = await mailDoubt(a);
    if (why === 'hosted') throw new HttpError(409, t('The domain of your address is declared in this panel: a code sent there proves nothing. Confirm with your two-factor authentication'));
    if (why) throw new HttpError(409, t('Your address, or the way the panel sends its e-mails, changed less than {n} hours ago: confirm with your two-factor authentication, or wait', { n: DELETION.settleHours }));
  };
  const settledOwner = async (a: Actor) => {
    if (await newOwner(a)) throw new HttpError(409, t('You have been an administrator for less than {n} hours: wait, or ask another administrator', { n: DELETION.settleHours }));
  };
  const open = `id=$1 AND user_id=$2 AND confirmed_at IS NULL AND created_at > now() - interval '${DELETION.ttlMinutes} minutes'`;
  const request = async (a: Actor, rid: number) => {
    const r = (await db.query(`SELECT * FROM backup_deletions WHERE ${open}`, [rid, a.id])).rows[0];
    if (!r) throw new HttpError(410, t('This request has expired: choose the backups again'));
    return r as { id: number; items: Asked; code_hash: string | null; attempts: number };
  };
  const total = (p: DeletionItems) => p.sites.length + p.mail.length + p.platform.length;
  /** What confirming does, at this moment: the copies that go, one line each, and what is left without any. */
  const planOf = async (a: Actor, x: Asked): Promise<Pick<DeletionPlan, 'lines' | 'last'> & { items: Asked; count: number }> => {
    if (!x.retention) { const p = await planDeletion(db, x); return { ...p, items: x, count: total(p) }; }
    const p = await planRetention(db, a, x.retention);
    return { ...p, items: { ...p.erased, retention: x.retention } };
  };
  /** A copy made since the list was shown can push out one that was not on it. */
  const sameCopies = (shown: DeletionItems, now: DeletionItems) => {
    for (const k of ['sites', 'mail', 'platform'] as const) {
      const known = new Set(shown[k]);
      if (now[k].some((x) => !known.has(x))) throw new HttpError(409, t('The backups to erase have changed since this list was shown: start again'));
    }
  };
  const mailList = (x: Asked, lines: string[]) => (x.retention ? `${t('Shorter retention: these backups go within the hour, or in the next {n} days.', { n: AHEAD_DAYS })}\n${listed(lines)}` : listed(lines));
  const listed = (lines: string[]) => (lines.length > 30 ? [...lines.slice(0, 30), t('… and {n} more', { n: lines.length - 30 })] : lines).map((l) => `- ${l}`).join('\n');

  app.get('/api/stored-backups', async (req) => {
    const a = req.actor;
    if (!a) throw new HttpError(401, t('Not signed in'));
    requireSuperadmin(a);
    const f = z.object({
      type: z.enum(['site', 'mail', 'platform']).optional(),
      /** 0: this server's own disk, without a declared destination. */
      target: z.coerce.number().int().min(0).optional(),
      q: z.string().trim().max(200).optional(), before: z.iso.datetime({ offset: true }).optional(),
      offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    }).parse(req.query);
    return { page: 100, ...(await listStored(db, { ...f, limit: 100 })) };
  });

  app.post('/api/backup-deletions', async (req) => {
    const a = owner(req);
    const { retention, ...copies } = z.object({ sites: ids, mail: ids, platform: ids, retention: retentionChangeSchema.optional() }).strict().parse(req.body ?? {});
    if (retention && total(copies)) throw new HttpError(422, t('Invalid data'));
    await settledOwner(a);
    const plan = await planOf(a, { ...copies, retention });
    const r = await db.tx(async (q) => {
      // One request at a time: a code asked for an earlier list is worth nothing any more.
      await q.query(`DELETE FROM backup_deletions WHERE confirmed_at IS NULL AND (user_id=$1 OR created_at < now() - interval '1 day')`, [a.id]);
      return (await q.query(`INSERT INTO backup_deletions (user_id, items) VALUES ($1,$2) RETURNING id`, [a.id, JSON.stringify(plan.items)])).rows[0];
    });
    const doubt = await mailDoubt(a);
    return { id: r.id as number, count: plan.count, lines: plan.lines, last: plan.last, can_mail: !doubt && await canMail(), mail_doubt: doubt, email: a.email, second_factor: !!a.mfa, minutes: DELETION.ttlMinutes };
  });

  app.post('/api/backup-deletions/:id/code', async (req) => {
    const a = owner(req);
    const r = await request(a, id.parse((req.params as any).id));
    if (!(await canMail())) throw new HttpError(409, t('The panel cannot send e-mail yet: confirm with your two-factor authentication'));
    await sureMail(a);
    if (r.attempts >= DELETION.maxAttempts) throw new HttpError(422, t('Too many wrong codes: choose the backups again'));
    await reserveAttempt(db, [{ kind: 'backup_delete_code', key: String(a.id), max: DELETION.codesPerHour }], 3600, t('Too many codes requested: try again later'));
    const plan = await planOf(a, r.items);
    sameCopies(r.items, plan.items);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await db.tx(async (q) => {
      // Asking for another code does not give more guesses.
      await q.query(`UPDATE backup_deletions SET code_hash=$2, code_sent_at=now() WHERE id=$1`, [r.id, codeHash(r.id, a.id, code).toString('hex')]);
      await queueMail(q, a.email, 'account.backup_delete_code', { name: a.name, code, count: plan.count, list: mailList(r.items, plan.lines) });
      await audit(q, { actorId: a.id, ip: a.ip, action: 'backup.deletion_code_sent', details: { request: r.id, count: plan.count } });
    });
    nudgeWorker(); // someone is waiting for this e-mail
    return { email: a.email };
  });

  app.post('/api/backup-deletions/:id/confirm', async (req) => {
    const a = owner(req);
    const b = z.object({
      word: z.string().max(40).optional(), accept_last: z.boolean().default(false),
      email_code: z.string().max(20).optional(), code: z.string().max(12).optional(), passkey: z.any().optional(),
    }).strict().parse(req.body ?? {});
    await settledOwner(a);
    const r = await request(a, id.parse((req.params as any).id));
    if (b.word !== DELETE_WORD) throw new HttpError(422, t('Type {word} to confirm', { word: DELETE_WORD }));
    const before = await planOf(a, r.items);
    sameCopies(r.items, before.items);
    const needLast = (last: string[]) => { if (last.length && !b.accept_last) throw new HttpError(409, t('No backup will be left for: {list}. Tick the box to accept it.', { list: last.slice(0, 20).join(', ') })); };
    needLast(before.last);

    let proof: 'email' | 'totp' | 'passkey';
    if (b.email_code !== undefined) {
      await sureMail(a); // also a code asked for before the change: it may have left by the new way
      // One guess taken atomically, so parallel ones cannot exceed the limit.
      const p = (await db.query(`UPDATE backup_deletions SET attempts=attempts+1 WHERE ${open} AND code_hash IS NOT NULL AND attempts < $3 RETURNING code_hash`, [r.id, a.id, DELETION.maxAttempts])).rows[0];
      if (!p) throw new HttpError(422, t('This code has expired: choose the backups again'));
      if (!timingSafeEqual(Buffer.from(p.code_hash, 'hex'), codeHash(r.id, a.id, b.email_code.replace(/\s/g, '')))) {
        await audit(db, { actorId: a.id, ip: a.ip, action: 'backup.deletion_refused', details: { request: r.id, proof: 'email' } });
        throw new HttpError(422, t('Wrong code: check the last e-mail received'));
      }
      proof = 'email';
    } else {
      const user = (await db.query(`SELECT * FROM users WHERE id=$1`, [a.id])).rows[0];
      const attempt = b.code || b.passkey ? await reserveAttempt(db, [{ kind: 'backup_delete_factor', key: String(a.id), max: DELETION.maxAttempts }], 15 * 60, t('Too many attempts: try again in a few minutes')) : null;
      // 422, not 401: a missing factor is not a lost session.
      const factor = await checkSecondFactor(db, rpFor(ctx.cfg), user, { code: b.code, passkey: b.passkey }, req.ip)
        .catch((e) => { throw e instanceof HttpError && e.status === 401 ? new HttpError(422, e.message, e.details) : e; });
      if (factor && await newFactor(a, factor, (b.passkey as { id?: unknown } | undefined)?.id)) {
        await audit(db, { actorId: a.id, ip: a.ip, action: 'backup.deletion_refused', details: { request: r.id, proof: factor, recent: true } });
        throw new HttpError(409, t('This two-factor authentication was added less than {n} hours ago: confirm another way, or wait', { n: DELETION.settleHours }));
      }
      if (!factor) throw new HttpError(409, t('Add a passkey or two-factor authentication to your profile first, or confirm by e-mail'));
      await attempt?.release();
      proof = factor;
    }

    const plan = await db.tx(async (q) => {
      // Used once, even by two requests at the same time.
      if (!(await q.query(`UPDATE backup_deletions SET confirmed_at=now(), code_hash=NULL WHERE ${open} RETURNING id`, [r.id, a.id])).rows.length) throw new HttpError(410, t('This request has expired: choose the backups again'));
      const change = r.items.retention;
      let done: DeletionPlan;
      if (change) {
        // Saved here; the hourly retention then erases the copies.
        const { erased } = await changeRetention(q, a, change);
        sameCopies(r.items, erased);
        done = { ...erased, ...(await describe(q, erased)) };
      } else done = await markDeleted(q, r.items);
      needLast(done.last);
      if (!change) await q.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'backup-delete',$1,$2)`, [JSON.stringify({ deletionId: r.id }), a.id]);
      await audit(q, { actorId: a.id, ip: a.ip, action: 'backup.deletion_confirmed', details: { request: r.id, proof, ...(change && { retention: change.kind }), sites: done.sites, mail: done.mail, platform: done.platform, without_backup: done.last.length } });
      // In the journal of each site too.
      if (!change) for (const e of envs(await q.query(ENVS, [done.sites]))) await audit(q, { actorId: a.id, ip: a.ip, clientId: e.client_id, environmentId: e.environment_id, action: 'backup.deleted', details: { request: r.id, backups: e.ids } });
      const news = { by: a.name, count: total(done), ip: a.ip ?? '?', list: mailList(r.items, done.lines), link: `${ctx.cfg.publicUrl.replace(/\/$/, '')}/audit` };
      // Also whoever was put out of the team today: removing them first would otherwise keep it quiet.
      const out = (await q.query(`SELECT DISTINCT details->>'email' AS email FROM audit_events WHERE action IN ('team.member_updated','team.member_removed') AND at > ${since} AND details->>'email' IS NOT NULL`)).rows.map((x: any) => x.email as string);
      for (const to of new Set([...await teamRecipients(q), ...out])) await queueMail(q, to, 'security.backups_deleted', news);
      return done;
    });
    for (const e of envs(await db.query(ENVS, [plan.sites]))) {
      ctx.bus.publish({ type: 'backup.updated', clientId: e.client_id, environmentId: e.environment_id, data: { deleted: true } });
    }
    setTimeout(nudgeWorker, 50);
    return { deleted: total(plan) };
  });

  app.delete('/api/backup-deletions/:id', async (req) => {
    const a = owner(req);
    if (!(await db.query(`DELETE FROM backup_deletions WHERE id=$1 AND user_id=$2 AND confirmed_at IS NULL RETURNING id`, [id.parse((req.params as any).id), a.id])).rows.length) throw notFound();
    return { ok: true };
  });
}
