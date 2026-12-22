/**
 * One's own profile: display name and e-mail address. The address opens the account and receives its codes, so a
 * change needs the password (or a two-factor code) and then the code sent to the new address; the previous one is told.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { auditChanges } from '../lib/audit-diff.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { verifyTotp } from '../services/automation.js';
import { LOGIN_LIMIT, reserveAttempt, sessionCookie, verifyPassword } from '../services/auth.js';
import { queueMail } from '../services/mail.js';
import { nudgeWorker } from '../services/operations.js';
import { RelayMailer, resolveRelay } from '../services/mail-relay.js';

export const EMAIL_CHANGE = { ttlMinutes: 15, maxAttempts: 5, perUserHour: 5 };

/** The signed-in person, in a session of their own: neither « signed in as » nor an API token. */
const self = (req: FastifyRequest): Actor => {
  const a = req.actor;
  if (!a) throw new HttpError(401, t('Not signed in'));
  if (a.impersonatorId) throw new HttpError(403, t('Not possible while signed in “as” someone else'));
  if (a.token || a.service) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
  return a;
};

export function registerProfile(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const codeHash = (userId: number, email: string, code: string) => createHmac('sha256', ctx.cfg.appKey).update(`email-change:${userId}:${email}:${code}`).digest();
  /** False when the panel has no SMTP relay: a code would never arrive. */
  const canMail = async () => !(ctx.mailer instanceof RelayMailer) || !!(await resolveRelay(db, ctx.cfg)).relay;

  async function assertFree(q: Queryable, email: string, userId: number) {
    if ((await q.query(`SELECT 1 FROM users WHERE lower(email)=lower($1) AND id<>$2`, [email, userId])).rows.length) throw new HttpError(409, t('Address already in use'));
  }

  /** Password or two-factor code of the account, with the same limit as signing in. */
  async function reauthenticate(a: Actor, f: { password?: string; code?: string }) {
    const u = (await db.query(`SELECT password_hash, totp_secret, totp_confirmed, totp_last_step FROM users WHERE id=$1`, [a.id])).rows[0];
    const attempt = await reserveAttempt(db, [{ kind: 'reauth_user', key: String(a.id), max: LOGIN_LIMIT.perAccount }], LOGIN_LIMIT.windowSeconds,
      t('Too many attempts: try again in a few minutes'));
    if (f.code && u.totp_confirmed) {
      const step = verifyTotp(u.totp_secret, f.code.replace(/\s/g, ''), Date.now(), u.totp_last_step);
      if (step == null) throw new HttpError(422, t('Invalid two-factor code'));
      await db.query(`UPDATE users SET totp_last_step=$2 WHERE id=$1`, [a.id, step]);
    } else if (!(await verifyPassword(u.password_hash, f.password ?? ''))) throw new HttpError(422, t('Incorrect current password'));
    await attempt.release();
  }

  /** Applies the change: everything sent to the previous address stops working, and that address is told. */
  async function apply(q: Queryable, req: FastifyRequest, a: Actor, email: string, verified: boolean) {
    await assertFree(q, email, a.id);
    await queueMail(q, a.email, 'account.email_changed', { name: a.name, email });
    await q.query(`UPDATE users SET email=$2 WHERE id=$1`, [a.id, email]);
    await q.query(`DELETE FROM email_changes WHERE user_id=$1`, [a.id]);
    await q.query(`DELETE FROM login_codes WHERE user_id=$1 AND used_at IS NULL`, [a.id]);
    await q.query(`DELETE FROM password_links WHERE user_id=$1 AND used_at IS NULL`, [a.id]);
    // Like a new password: every other session signs in again.
    const token = String(sessionCookie(req.cookies as Record<string, string | undefined>) ?? '');
    await q.query(`DELETE FROM sessions WHERE user_id=$1 AND impersonator_id IS NULL AND token_hash <> $2`, [a.id, sha256(token)]);
    await audit(q, { actorId: a.id, clientId: a.clientId, ip: a.ip, action: 'user.email_changed', details: { verified, ...auditChanges({ email: a.email }, { email }) } });
  }

  app.get('/api/me/profile', async (req) => {
    const a = self(req);
    const p = (await db.query(`SELECT new_email, created_at + ($2 || ' minutes')::interval AS expires_at FROM email_changes
      WHERE user_id=$1 AND attempts < $3 AND created_at > now() - ($2 || ' minutes')::interval`, [a.id, String(EMAIL_CHANGE.ttlMinutes), EMAIL_CHANGE.maxAttempts])).rows[0];
    return { name: a.name, email: a.email, pending_email: p ?? null, can_mail: await canMail() };
  });

  app.patch('/api/me/profile', async (req) => {
    const a = self(req);
    const b = z.object({ name: z.string().trim().min(2).max(80) }).parse(req.body);
    if (b.name !== a.name) {
      await db.query(`UPDATE users SET name=$2 WHERE id=$1`, [a.id, b.name]);
      await audit(db, { actorId: a.id, clientId: a.clientId, ip: a.ip, action: 'user.profile_updated', details: { ...auditChanges({ name: a.name }, b) } });
    }
    return { name: b.name };
  });

  app.post('/api/me/email', async (req) => {
    const a = self(req);
    const b = z.object({ email: z.string().trim().toLowerCase().email().max(200), password: z.string().max(200).optional(), code: z.string().max(20).optional() }).parse(req.body);
    if (b.email === a.email.toLowerCase()) throw new HttpError(422, t('This is already your address'));
    await reauthenticate(a, b);
    await assertFree(db, b.email, a.id);
    if (!(await canMail())) {
      // A fresh panel without a relay cannot send a code: its team may still leave the installation's address.
      if (!isStaff(a)) throw new HttpError(409, t('The panel cannot send e-mail yet: ask your host to change your address'));
      await db.tx((q) => apply(q, req, a, b.email, false));
      return { email: b.email, confirm: false };
    }
    await reserveAttempt(db, [{ kind: 'email_change_user', key: String(a.id), max: EMAIL_CHANGE.perUserHour }], 3600, t('Too many codes requested: try again later'));
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await db.tx(async (q) => {
      await q.query(`INSERT INTO email_changes (user_id, new_email, code_hash) VALUES ($1,$2,$3)
        ON CONFLICT (user_id) DO UPDATE SET new_email=EXCLUDED.new_email, code_hash=EXCLUDED.code_hash, attempts=0, created_at=now()`, [a.id, b.email, codeHash(a.id, b.email, code).toString('hex')]);
      await queueMail(q, b.email, 'account.email_change_code', { name: a.name, code }, { clientId: a.clientId });
      await audit(q, { actorId: a.id, clientId: a.clientId, ip: a.ip, action: 'user.email_change_requested', details: { to: b.email } });
    });
    nudgeWorker(); // someone is waiting for this e-mail
    return { email: b.email, confirm: true };
  });

  app.post('/api/me/email/confirm', async (req) => {
    const a = self(req);
    const b = z.object({ code: z.string().max(20) }).parse(req.body);
    // One attempt taken atomically, so parallel guesses cannot exceed the limit.
    const p = (await db.query(`UPDATE email_changes SET attempts=attempts+1 WHERE user_id=$1 AND attempts < $2 AND created_at > now() - ($3 || ' minutes')::interval
      RETURNING new_email, code_hash`, [a.id, EMAIL_CHANGE.maxAttempts, String(EMAIL_CHANGE.ttlMinutes)])).rows[0];
    if (!p) throw new HttpError(422, t('This code has expired: ask for a new one'));
    if (!timingSafeEqual(Buffer.from(p.code_hash, 'hex'), codeHash(a.id, p.new_email, b.code.replace(/\s/g, '')))) {
      await audit(db, { actorId: a.id, clientId: a.clientId, ip: a.ip, action: 'user.email_change_failed', details: { to: p.new_email } });
      throw new HttpError(422, t('Wrong code: check the last e-mail received'));
    }
    await db.tx((q) => apply(q, req, a, p.new_email, true));
    return { email: p.new_email };
  });

  app.delete('/api/me/email', async (req) => {
    const a = self(req);
    const p = (await db.query(`DELETE FROM email_changes WHERE user_id=$1 RETURNING new_email`, [a.id])).rows[0];
    if (p) await audit(db, { actorId: a.id, clientId: a.clientId, ip: a.ip, action: 'user.email_change_cancelled', details: { to: p.new_email } });
    return { ok: true };
  });
}
