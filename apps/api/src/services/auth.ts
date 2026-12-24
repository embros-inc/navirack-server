import { hash, verify } from '@node-rs/argon2';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { Queryable } from '../db/index.js';
import type { Actor } from '../app-context.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { verifyTotp } from './automation.js';
import { ipAllowed } from '../lib/ai-policy.js';
import { queueMail } from './mail.js';
import { secondFactorOptions, verifyPasskey, type RelyingParty } from './passkeys.js';
import { t } from '../lib/i18n.js';

export const SESSION_COOKIE = 'navirack_session';
/** Session cookie set before the rename to Navirack: still read, so that nobody is signed out by the update. */
export const LEGACY_SESSION_COOKIE = 'gsm_session';
export const sessionCookie = (cookies: Record<string, string | undefined>) => cookies[SESSION_COOKIE] ?? cookies[LEGACY_SESSION_COOKIE];

export const hashPassword = (p: string) => hash(p, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = async (h: string | null | undefined, p: string) => {
  if (!h) return false;
  try { return await verify(h, p); } catch { return false; }
};

export function assertStrongPassword(p: string) {
  if (p.length < 12) throw new HttpError(422, t('The password must hold at least 12 characters'));
}

export async function createSession(q: Queryable, userId: number, ip: string | null, ttlHours: number, impersonatorId: number | null = null,
  support?: { reason: string; readOnly: boolean }) {
  const token = randomBytes(32).toString('base64url');
  await q.query(`INSERT INTO sessions (token_hash, user_id, impersonator_id, ip, expires_at, impersonation_reason, impersonation_read_only)
                 VALUES ($1,$2,$3,$4, now() + ($5 || ' hours')::interval, $6, $7)`,
    [sha256(token), userId, impersonatorId, ip, String(ttlHours), impersonatorId ? support?.reason ?? null : null, !!(impersonatorId && support?.readOnly)]);
  return token;
}

/** Second factor given with a first factor (password or e-mail code): a TOTP code or a passkey assertion. */
export interface SecondFactor { code?: string; passkey?: AuthenticationResponseJSON }

const passkeyCount = async (q: Queryable, userId: number) =>
  Number((await q.query(`SELECT count(*)::int AS n FROM passkeys WHERE user_id=$1`, [userId])).rows[0].n);

/**
 * Checks the second factor of a user whose first factor is verified. A user with TOTP or at least one passkey
 * must give a TOTP code or a passkey. Otherwise throws 401 with the accepted factors (and passkey options).
 * Returns the factor used, or null when the user has none.
 */
export async function checkSecondFactor(q: Queryable, rp: RelyingParty, user: any, f: SecondFactor, ip: string | null): Promise<'totp' | 'passkey' | null> {
  const passkeys = await passkeyCount(q, user.id);
  if (!user.totp_confirmed && !passkeys) return null;
  const details = async () => ({ secondFactor: true, totp: !!user.totp_confirmed, passkey: passkeys > 0,
    ...(passkeys ? { passkeyOptions: await secondFactorOptions(q, rp, user.id) } : {}) });
  if (f.passkey) {
    if (!passkeys) throw new HttpError(401, t('No passkey on this account'), await details());
    await verifyPasskey(q, rp, f.passkey, 'second_factor', ip, user.id);
    return 'passkey';
  }
  if (f.code && user.totp_confirmed) {
    const step = verifyTotp(user.totp_secret, f.code.replace(/\s/g, ''), Date.now(), user.totp_last_step);
    if (step == null) {
      await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.totp_failed', ip });
      throw new HttpError(401, t('Invalid two-factor code'), await details());
    }
    await q.query(`UPDATE users SET totp_last_step=$2 WHERE id=$1`, [user.id, step]);
    return 'totp';
  }
  throw new HttpError(401, user.totp_confirmed ? t('Two-factor code required') : t('Passkey required'), await details());
}

/** Failed sign-ins (password or second factor) allowed in LOGIN_LIMIT.windowSeconds, per address and per account. */
export const LOGIN_LIMIT = { perIp: 20, perAccount: 10, windowSeconds: 900 };

/**
 * Reserves one guess against limits before the secret is checked, so that a burst of parallel requests cannot all see
 * an empty counter (each one is ranked by its reservation). Throws 429 past a limit. The caller keeps the reservation
 * when the guess fails and releases it when it succeeds or did not count.
 */
export async function reserveAttempt(q: Queryable, limits: { kind: string; key: string; max: number }[], windowSeconds: number, message = t('Too many failed sign-ins: try again in a few minutes'), details?: Record<string, unknown>) {
  const ids: number[] = [];
  const release = async () => { if (ids.length) await q.query(`DELETE FROM auth_throttle WHERE id = ANY($1::bigint[])`, [ids]); };
  for (const l of limits) {
    // The lock orders the ids like the commits: a reservation always sees the ones ranked before it, however close.
    const id = Number((await q.query(`INSERT INTO auth_throttle (kind, key) SELECT $1, $2 FROM (SELECT pg_advisory_xact_lock(hashtextextended($3, 0))) held RETURNING id`,
      [l.kind, l.key, `throttle:${l.kind}:${l.key}`])).rows[0].id);
    ids.push(id);
    const rank = Number((await q.query(`SELECT count(*)::int AS n FROM auth_throttle WHERE kind=$1 AND key=$2 AND id <= $3 AND at > now() - ($4 || ' seconds')::interval`,
      [l.kind, l.key, id, String(windowSeconds)])).rows[0].n);
    if (rank > l.max) { await release(); throw new HttpError(429, message, details); }
  }
  return { release };
}

export async function login(q: Queryable, rp: RelyingParty, email: string, password: string, ip: string | null, ttlHours: number, factor: SecondFactor = {}) {
  // One guess reserved before any check: a password, then a 6-digit second factor, cannot be tried endlessly, even in
  // parallel bursts. A failure keeps its reservation; a success releases it and clears the account's failures.
  const accountKey = sha256(`login:${email.trim().toLowerCase()}`);
  await purgeThrottle(q);
  const attempt = await reserveAttempt(q, [
    { kind: 'login_fail_ip', key: ip ?? 'unknown', max: LOGIN_LIMIT.perIp },
    { kind: 'login_fail_account', key: accountKey, max: LOGIN_LIMIT.perAccount },
  ], LOGIN_LIMIT.windowSeconds);
  const user = (await q.query(`SELECT * FROM users WHERE lower(email)=lower($1)`, [email])).rows[0];
  const ok = user && !user.disabled && !user.is_service && (await verifyPassword(user.password_hash, password));
  if (!ok) {
    await audit(q, { actorId: user?.id ?? null, clientId: user?.client_id ?? null, action: 'auth.login_failed', details: { email }, ip });
    throw new HttpError(401, 'Identifiants invalides');
  }
  let second: Awaited<ReturnType<typeof checkSecondFactor>>;
  try { second = await checkSecondFactor(q, rp, user, factor, ip); }
  catch (e) {
    // A wrong code counts; the first answer asking for the second factor (no code sent yet) does not.
    if (!factor.code && !factor.passkey) await attempt.release();
    throw e;
  }
  await attempt.release();
  await q.query(`DELETE FROM auth_throttle WHERE kind='login_fail_account' AND key=$1`, [accountKey]);
  await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.login', details: { email, method: 'password', totp: second === 'totp', ...(second === 'passkey' ? { passkey: true } : {}) }, ip });
  return { token: await createSession(q, user.id, ip, ttlHours), user };
}

// ---------------------------------------------------------------- sign-in throttling
const purgeThrottle = (q: Queryable) => q.query(`DELETE FROM auth_throttle WHERE at < now() - interval '1 day'`);
async function overLimit(q: Queryable, kind: string, key: string, max: number, windowSeconds: number) {
  const n = Number((await q.query(`SELECT count(*)::int AS n FROM auth_throttle WHERE kind=$1 AND key=$2 AND at > now() - ($3 || ' seconds')::interval`,
    [kind, key, String(windowSeconds)])).rows[0].n);
  return n >= max;
}

/** Per-IP limit of unauthenticated sign-in requests (passkey challenges and the like). */
export async function throttleIp(q: Queryable, kind: string, ip: string | null, max: number, windowSeconds: number) {
  await reserveAttempt(q, [{ kind, key: ip ?? 'unknown', max }], windowSeconds, t('Too many attempts from this address: try again in a few minutes'));
}

// ---------------------------------------------------------------- sign-in by e-mail code
export const EMAIL_CODE = { ttlMinutes: 10, maxAttempts: 5, resendSeconds: 60, perAddressHour: 10, perIp: 10, perIpWindowSeconds: 900, failuresPerIp: 30 };

const codeHash = (key: Buffer, userId: number, code: string) => createHmac('sha256', key).update(`login-code:${userId}:${code}`).digest();
const addressKey = (email: string) => sha256(`addr:${email.trim().toLowerCase()}`);

/**
 * Sends a 6-digit sign-in code to an active, non-service user. The answer never says whether the address
 * exists: unknown addresses go through the same limits and get the same response.
 */
export async function requestEmailCode(q: Queryable, appKey: Buffer, email: string, ip: string | null) {
  const ipKey = ip ?? 'unknown';
  const addr = addressKey(email);
  await purgeThrottle(q);
  // Reserved before anything is sent: of a burst of parallel requests, only the first one sends a code. A refused request
  // gives its reservations back.
  const byIp = await reserveAttempt(q, [{ kind: 'email_code_ip', key: ipKey, max: EMAIL_CODE.perIp }], EMAIL_CODE.perIpWindowSeconds,
    t('Too many requests from this address: try again in a few minutes'));
  try {
    const byAddress = await reserveAttempt(q, [{ kind: 'email_code_addr', key: addr, max: 1 }], EMAIL_CODE.resendSeconds,
      t('A code was just requested: wait a minute before asking for another one'), { retryAfter: EMAIL_CODE.resendSeconds });
    if (await overLimit(q, 'email_code_addr', addr, EMAIL_CODE.perAddressHour + 1, 3600)) {
      await byAddress.release();
      throw new HttpError(429, t('Too many codes requested for this address: try again later'));
    }
  } catch (e) { await byIp.release(); throw e; }
  const user = (await q.query(`SELECT * FROM users WHERE lower(email)=lower($1) AND NOT disabled AND NOT is_service`, [email.trim()])).rows[0];
  if (!user) {
    await audit(q, { action: 'auth.email_code_unknown', details: { email }, ip });
    return;
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  // A new code replaces the previous ones.
  await q.query(`DELETE FROM login_codes WHERE user_id=$1 AND used_at IS NULL`, [user.id]);
  await q.query(`INSERT INTO login_codes (user_id, code_hash, ip) VALUES ($1,$2,$3)`, [user.id, codeHash(appKey, user.id, code).toString('hex'), ip]);
  await queueMail(q, user.email, 'account.login_code', { name: user.name, code });
  await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.email_code_sent', details: { email: user.email }, ip });
}

/**
 * Signs in with an e-mail code (then the second factor when the user has one). Each check, right or wrong,
 * uses one of the code's 5 attempts; the code is consumed only when the whole sign-in succeeds.
 */
export async function loginWithEmailCode(q: Queryable, rp: RelyingParty, email: string, code: string, ip: string | null, ttlHours: number, factor: SecondFactor = {}) {
  const ipKey = ip ?? 'unknown';
  const attempt = await reserveAttempt(q, [{ kind: 'email_code_fail_ip', key: ipKey, max: EMAIL_CODE.failuresPerIp }], EMAIL_CODE.perIpWindowSeconds,
    t('Too many attempts from this address: try again in a few minutes')); // kept by a wrong code, given back otherwise
  const user = (await q.query(`SELECT * FROM users WHERE lower(email)=lower($1) AND NOT disabled AND NOT is_service`, [email.trim()])).rows[0];
  const fail = async (details: Record<string, unknown>): Promise<never> => {
    await audit(q, { actorId: user?.id ?? null, clientId: user?.client_id ?? null, action: 'auth.email_code_failed', details: { email, ...details }, ip });
    throw new HttpError(401, t('Invalid or expired code'));
  };
  const digits = code.replace(/\s/g, '');
  if (!user) return fail({ reason: 'unknown' });
  if (!/^\d{6}$/.test(digits)) return fail({ reason: 'format' });
  // Reserve one attempt on the current code, atomically (parallel guesses cannot exceed the limit).
  const row = (await q.query(
    `UPDATE login_codes SET attempts=attempts+1
      WHERE id=(SELECT id FROM login_codes WHERE user_id=$1 AND used_at IS NULL ORDER BY id DESC LIMIT 1)
        AND attempts < $2 AND created_at > now() - ($3 || ' minutes')::interval RETURNING id, code_hash, attempts`,
    [user.id, EMAIL_CODE.maxAttempts, String(EMAIL_CODE.ttlMinutes)])).rows[0];
  if (!row) return fail({ reason: 'expired' });
  if (!timingSafeEqual(Buffer.from(row.code_hash, 'hex'), codeHash(rp.appKey, user.id, digits))) {
    return fail({ reason: 'mismatch', attempts: row.attempts, invalidated: row.attempts >= EMAIL_CODE.maxAttempts });
  }
  await attempt.release();
  const second = await checkSecondFactor(q, rp, user, factor, ip);
  if (!(await q.query(`UPDATE login_codes SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING id`, [row.id])).rows.length) return fail({ reason: 'used' });
  await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.email_code_succeeded', details: { email: user.email }, ip });
  await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.login', details: { email: user.email, method: 'email_code', totp: second === 'totp', ...(second === 'passkey' ? { passkey: true } : {}) }, ip });
  return { token: await createSession(q, user.id, ip, ttlHours), user };
}

/** Signs in with a passkey alone (discoverable credential, user verification required). */
export async function loginWithPasskey(q: Queryable, rp: RelyingParty, response: AuthenticationResponseJSON, ip: string | null, ttlHours: number) {
  const { user, passkey } = await verifyPasskey(q, rp, response, 'login', ip);
  await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.login', details: { email: user.email, method: 'passkey', passkey: passkey.name }, ip });
  return { token: await createSession(q, user.id, ip, ttlHours), user };
}

export async function actorFromToken(q: Queryable, token: string | undefined, ip: string | null): Promise<Actor | null> {
  if (!token) return null;
  const { rows } = await q.query(
    `SELECT u.*, s.impersonator_id, s.impersonation_reason, s.impersonation_read_only, s.space, EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id=u.id) AS has_passkey FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.expires_at > now() AND NOT u.disabled`, [sha256(token)]);
  const u = rows[0];
  if (!u) return null;
  const base = { id: u.id, email: u.email, name: u.name, impersonatorId: u.impersonator_id, ip, totp: !!u.totp_confirmed, mfa: !!u.totp_confirmed || !!u.has_passkey,
    mailAccess: !!u.mail_access,
    ...(u.impersonator_id ? { impersonation: { reason: u.impersonation_reason ?? '', readOnly: !!u.impersonation_read_only } } : {}) };
  // A customer's user who is also in the hosting team works on one side at a time (never the team side « signed in as »).
  if (u.staff_role && !u.impersonator_id && u.space !== 'client') {
    return { ...base, role: u.staff_role, clientId: null, clientRole: null, spaces: { staff: u.staff_role, clientId: u.client_id } };
  }
  return { ...base, role: u.role, clientId: u.client_id, clientRole: u.client_role, ...(u.staff_role && !u.impersonator_id ? { spaces: { staff: u.staff_role, clientId: u.client_id } } : {}) };
}

/** Absolute lifetime of a panel session: sliding renewal never keeps one alive past this, so a stolen cookie ages out. */
export const SESSION_MAX_HOURS = 7 * 24;

/**
 * Sliding expiry: a session in use is pushed back to a full lifetime once half of it has passed, so that someone working
 * in the panel is never signed out mid-task. Renewal never goes past the absolute lifetime counted from sign-in, and an
 * impersonation session keeps its own short lifetime (it is never renewed). Returns true when it was renewed (the cookie
 * must then be set again).
 */
export async function renewSession(q: Queryable, token: string, ttlHours: number) {
  const maxHours = String(Math.max(SESSION_MAX_HOURS, ttlHours));
  const r = await q.query(`UPDATE sessions SET expires_at = LEAST(now() + ($2 || ' hours')::interval, created_at + ($3 || ' hours')::interval)
    WHERE token_hash=$1 AND impersonator_id IS NULL AND expires_at > now() AND expires_at < now() + ($2 || ' hours')::interval / 2
      AND created_at + ($3 || ' hours')::interval > expires_at RETURNING 1`, [sha256(token), String(ttlHours), maxHours]);
  return r.rows.length > 0;
}

export async function destroySession(q: Queryable, token: string) {
  await q.query(`DELETE FROM sessions WHERE token_hash=$1`, [sha256(token)]);
}

export const API_TOKEN_PREFIX = 'nvk_pat_';
/** Personal tokens made before the rename to Navirack keep working until they are revoked. */
export const LEGACY_API_TOKEN_PREFIX = 'gsm_';
/** AI accesses: a distinct prefix, so that secret scanners recognise one that leaks into a repository. */
export const AI_TOKEN_PREFIX = 'nvk_ai_';

/** Resolves a personal API token or an AI access. Last use is recorded at most once a minute to keep writes rare. */
export async function actorFromApiToken(q: Queryable, token: string, ip: string | null): Promise<Actor | null> {
  const ai = token.startsWith(AI_TOKEN_PREFIX);
  if (!ai && !token.startsWith(API_TOKEN_PREFIX) && !token.startsWith(LEGACY_API_TOKEN_PREFIX)) return null;
  const { rows } = await q.query(
    `SELECT u.*, t.id AS token_id, t.name AS token_name, t.kind, t.read_only, t.last_used_at, t.suspended_at, t.max_level, t.permissions, t.client_ids, t.site_ids,
            t.non_production, t.allowed_ips, t.daily_budget, t.seen_ips, t.oauth_client_id, (t.tainted_until > now()) AS tainted,
            EXISTS (SELECT 1 FROM passkeys p WHERE p.user_id=u.id) AS has_passkey FROM api_tokens t JOIN users u ON u.id=t.user_id
      WHERE t.token_hash=$1 AND (t.expires_at IS NULL OR t.expires_at > now()) AND (t.access_expires_at IS NULL OR t.access_expires_at > now()) AND NOT u.disabled`, [sha256(token)]);
  const u = rows[0];
  // A token's kind must match its prefix: a personal token cannot pass for an AI access, nor the reverse.
  if (!u || (u.kind === 'ai') !== ai) return null;
  if (u.suspended_at) throw new HttpError(403, t('This token is suspended after a series of refused accesses: its owner can reactivate it from the “API tokens” page'), { suspended: true });
  if (ai && !ipAllowed(ip, u.allowed_ips ?? [])) {
    await audit(q, { actorId: u.id, clientId: u.client_id, ip, action: 'ai.ip_refused', details: { access: u.token_name, token: u.token_id } });
    throw new HttpError(403, t('This AI access is not allowed from this IP address'));
  }
  // Assistants connected through OAuth call from their provider's servers, whose addresses change all the time: no alert for them.
  if (ai && ip && !u.oauth_client_id && !(u.seen_ips ?? []).includes(ip)) {
    // First use from a new address: the owner is told (not on the very first use of the access).
    await q.query(`UPDATE api_tokens SET seen_ips = (array_append(seen_ips, $2::text))[greatest(1, cardinality(seen_ips) - 18):] WHERE id=$1`, [u.token_id, ip]);
    if ((u.seen_ips ?? []).length) {
      await audit(q, { actorId: u.id, clientId: u.client_id, ip, action: 'ai.new_ip', details: { access: u.token_name, token: u.token_id } });
      await queueMail(q, u.email, 'security.ai_new_ip', { name: u.name, access: u.token_name, ip });
    }
  }
  if (!u.last_used_at || Date.now() - new Date(u.last_used_at).getTime() > 60_000) {
    await q.query(`UPDATE api_tokens SET last_used_at=now(), last_used_ip=$2 WHERE id=$1`, [u.token_id, ip]);
  }
  return { id: u.id, email: u.email, name: u.name, role: u.role, clientId: u.client_id, clientRole: u.client_role, impersonatorId: null, ip, mailAccess: !!u.mail_access,
    totp: !!u.totp_confirmed, mfa: !!u.totp_confirmed || !!u.has_passkey, service: !!u.is_service,
    token: { id: u.token_id, readOnly: u.read_only, ...(ai ? { ai: { maxLevel: u.max_level ?? 0, permissions: u.permissions ?? [], clientIds: u.client_ids ?? [],
      siteIds: u.site_ids ?? [], nonProduction: !!u.non_production, dailyBudget: u.daily_budget ?? 20, name: u.token_name, tainted: !!u.tainted } } : {}) } };
}
