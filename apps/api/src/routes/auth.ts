/**
 * Sign-in methods besides the password: one-time code sent by e-mail, passkeys (WebAuthn);
 * and the management of one's own passkeys from the profile page.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { createSession, loginWithEmailCode, loginWithPasskey, requestEmailCode, throttleIp, EMAIL_CODE } from '../services/auth.js';
import { brandingFor } from '../services/branding.js';
import { queueMail } from '../services/mail.js';
import { loginOptions, registerPasskey, registrationOptions, rpFor as rpOf } from '../services/passkeys.js';
import { setCookie } from './api.js';
import { describePasswordLink, usePasswordLink } from '../services/password-links.js';
import { completeFirstSetup, describeFirstSetup, firstSetupPending } from '../services/first-setup.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
// WebAuthn JSON objects are checked by the verification library itself; only their outer shape is checked here.
const credentialJson = z.object({ id: z.string().min(1).max(1024), rawId: z.string().max(1024), type: z.string(), response: z.record(z.string(), z.any()) }).passthrough();

const rpFor = (ctx: Ctx, name?: string) => rpOf(ctx.cfg, name);

export function registerAuth(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  // Public: which sign-in methods the login page offers. Passkeys only work on the panel's own origin.
  app.get('/api/auth/methods', async () => ({
    password: ctx.cfg.authPassword, emailCode: ctx.cfg.authEmailCode, passkey: true, passkeyOrigin: rpFor(ctx).origin,
  }));

  // ---------------------------------------------------------------- e-mail code
  const requireEmailCode = () => { if (!ctx.cfg.authEmailCode) throw new HttpError(403, t('E-mail code sign-in is turned off')); };

  app.post('/api/auth/email-code', async (req) => {
    requireEmailCode();
    const b = z.object({ email: z.string().trim().email().max(254) }).parse(req.body);
    await requestEmailCode(db, ctx.cfg.appKey, b.email, req.ip);
    // Same answer whether or not the address has an account.
    return { ok: true, expiresInMinutes: EMAIL_CODE.ttlMinutes, resendAfterSeconds: EMAIL_CODE.resendSeconds };
  });

  app.post('/api/auth/email-code/verify', async (req, reply) => {
    requireEmailCode();
    const b = z.object({ email: z.string().trim().email().max(254), code: z.string().max(20), totp: z.string().max(20).optional(), passkey: credentialJson.optional() }).parse(req.body);
    const { token, user } = await loginWithEmailCode(db, rpFor(ctx), b.email, b.code, req.ip, ctx.cfg.sessionTtlHours, { code: b.totp, passkey: b.passkey as any });
    setCookie(reply, token, ctx.cfg.sessionTtlHours);
    return { id: user.id, name: user.name, role: user.role };
  });

  // ---------------------------------------------------------------- one-time link to choose one's password
  // Public. The link proves access to the installer's output or to the invited address. It does not sign in: the
  // person then signs in with the new password and the second factor, if the account has one.
  const linkToken = z.string().min(20).max(200);
  app.post('/api/auth/password-link/check', async (req) => {
    await throttleIp(db, 'password_link_ip', req.ip, 30, 900);
    const b = z.object({ token: linkToken }).parse(req.body);
    return describePasswordLink(db, b.token);
  });

  app.post('/api/auth/password-link', async (req) => {
    await throttleIp(db, 'password_link_ip', req.ip, 30, 900);
    const b = z.object({ token: linkToken, password: z.string().max(200) }).parse(req.body);
    const u = await usePasswordLink(db, b.token, b.password, req.ip);
    return { ok: true, email: u.email };
  });

  // ---------------------------------------------------------------- first connection to a new panel
  // Public, and useless without the installation code (services/first-setup.ts). Wrong codes count against the address.
  const setupCode = z.string().max(64);
  app.get('/api/auth/setup', async () => ({ pending: await firstSetupPending(db) }));

  app.post('/api/auth/setup/check', async (req) => {
    await throttleIp(db, 'first_setup_ip', req.ip, 20, 900);
    const b = z.object({ code: setupCode }).parse(req.body);
    return describeFirstSetup(db, b.code);
  });

  app.post('/api/auth/setup', async (req, reply) => {
    await throttleIp(db, 'first_setup_ip', req.ip, 20, 900);
    const b = z.object({ code: setupCode, name: z.string().trim().min(1).max(120), email: z.string().trim().email().max(254), password: z.string().max(200) }).parse(req.body);
    const u = await completeFirstSetup(db, b.code, b, req.ip);
    // Signed in at once: the assistant goes on with the second factor, the only thing this session may do until then.
    setCookie(reply, await createSession(db, u.id, req.ip, ctx.cfg.sessionTtlHours), ctx.cfg.sessionTtlHours);
    return { ok: true };
  });

  // ---------------------------------------------------------------- passkey sign-in
  app.post('/api/auth/passkey/options', async (req) => {
    await throttleIp(db, 'passkey_options_ip', req.ip, 60, 900);
    return loginOptions(db, rpFor(ctx));
  });

  app.post('/api/auth/passkey/verify', async (req, reply) => {
    const b = z.object({ response: credentialJson }).parse(req.body);
    const { token, user } = await loginWithPasskey(db, rpFor(ctx), b.response as any, req.ip, ctx.cfg.sessionTtlHours);
    setCookie(reply, token, ctx.cfg.sessionTtlHours);
    return { id: user.id, name: user.name, role: user.role };
  });

  // ---------------------------------------------------------------- own passkeys
  const ownSession = (a: Actor) => {
    if (a.impersonatorId) throw new HttpError(403, t('Not possible while signed in “as” someone else'));
    if (a.token || a.service) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
  };

  app.get('/api/me/passkeys', async (req) => {
    const a = me(req);
    return (await db.query(`SELECT id, name, device_type, backed_up, created_at, last_used_at FROM passkeys WHERE user_id=$1 ORDER BY id`, [a.id])).rows;
  });

  app.post('/api/me/passkeys/register/options', async (req) => {
    const a = me(req); ownSession(a);
    const brand = await brandingFor(db, a.clientId, req.headers.host);
    return registrationOptions(db, rpFor(ctx, brand.product_name), { id: a.id, email: a.email, name: a.name });
  });

  app.post('/api/me/passkeys/register/verify', async (req) => {
    const a = me(req); ownSession(a);
    const b = z.object({ name: z.string().trim().max(60).default(''), response: credentialJson }).parse(req.body);
    const pk = await registerPasskey(db, rpFor(ctx), a.id, b.name, b.response as any);
    await audit(db, { actorId: a.id, clientId: a.clientId, action: 'auth.passkey_added', details: { passkey: pk.name }, ip: req.ip });
    await queueMail(db, a.email, 'account.passkey_added', { name: a.name, passkey: pk.name, ip: req.ip });
    return pk;
  });

  app.patch('/api/me/passkeys/:id', async (req) => {
    const a = me(req); ownSession(a);
    const b = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
    const r = (await db.query(`UPDATE passkeys SET name=$3 WHERE id=$1 AND user_id=$2 RETURNING id, name, device_type, backed_up, created_at, last_used_at`, [id.parse((req.params as any).id), a.id, b.name])).rows[0];
    if (!r) throw notFound(t('Passkey'));
    return r;
  });

  app.delete('/api/me/passkeys/:id', async (req) => {
    const a = me(req); ownSession(a);
    const pid = id.parse((req.params as any).id);
    const pk = (await db.query(`SELECT id, name FROM passkeys WHERE id=$1 AND user_id=$2`, [pid, a.id])).rows[0];
    if (!pk) throw notFound(t('Passkey'));
    // Staff must keep a second factor: the last passkey of a member without TOTP cannot be removed.
    if (ctx.cfg.requireStaff2fa && isStaff(a) && !a.totp) {
      const n = Number((await db.query(`SELECT count(*)::int AS n FROM passkeys WHERE user_id=$1`, [a.id])).rows[0].n);
      if (n <= 1) throw new HttpError(422, t('Last second factor: turn on two-factor authentication by code or add another key before deleting this one'));
    }
    await db.query(`DELETE FROM passkeys WHERE id=$1`, [pk.id]);
    await audit(db, { actorId: a.id, clientId: a.clientId, action: 'auth.passkey_removed', details: { passkey: pk.name }, ip: req.ip });
    return { ok: true };
  });
}
