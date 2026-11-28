import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import type { Queryable } from '../db/index.js';
import type { Actor } from '../app-context.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { verifyTotp } from './automation.js';

export const SESSION_COOKIE = 'gsm_session';

export const hashPassword = (p: string) => hash(p, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = async (h: string | null | undefined, p: string) => {
  if (!h) return false;
  try { return await verify(h, p); } catch { return false; }
};

export function assertStrongPassword(p: string) {
  if (p.length < 12) throw new HttpError(422, 'Le mot de passe doit contenir au moins 12 caractères');
}

export async function createSession(q: Queryable, userId: number, ip: string | null, ttlHours: number, impersonatorId: number | null = null) {
  const token = randomBytes(32).toString('base64url');
  await q.query(`INSERT INTO sessions (token_hash, user_id, impersonator_id, ip, expires_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' hours')::interval)`,
    [sha256(token), userId, impersonatorId, ip, String(ttlHours)]);
  return token;
}

export async function login(q: Queryable, email: string, password: string, ip: string | null, ttlHours: number, code?: string) {
  const user = (await q.query(`SELECT * FROM users WHERE lower(email)=lower($1)`, [email])).rows[0];
  const ok = user && !user.disabled && (await verifyPassword(user.password_hash, password));
  if (!ok) {
    await audit(q, { actorId: user?.id ?? null, clientId: user?.client_id ?? null, action: 'auth.login_failed', details: { email }, ip });
    throw new HttpError(401, 'Identifiants invalides');
  }
  if (user.totp_confirmed) {
    if (!code) throw new HttpError(401, 'Code de double authentification requis', { totp: true });
    const step = verifyTotp(user.totp_secret, code, Date.now(), user.totp_last_step);
    if (step == null) {
      await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.totp_failed', ip });
      throw new HttpError(401, 'Code de double authentification invalide', { totp: true });
    }
    await q.query(`UPDATE users SET totp_last_step=$2 WHERE id=$1`, [user.id, step]);
  }
  await audit(q, { actorId: user.id, clientId: user.client_id, action: 'auth.login', details: { email, totp: !!user.totp_confirmed }, ip });
  return { token: await createSession(q, user.id, ip, ttlHours), user };
}

export async function actorFromToken(q: Queryable, token: string | undefined, ip: string | null): Promise<Actor | null> {
  if (!token) return null;
  const { rows } = await q.query(
    `SELECT u.*, s.impersonator_id FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.expires_at > now() AND NOT u.disabled`, [sha256(token)]);
  const u = rows[0];
  if (!u) return null;
  return { id: u.id, email: u.email, name: u.name, role: u.role, clientId: u.client_id, clientRole: u.client_role, impersonatorId: u.impersonator_id, ip, totp: !!u.totp_confirmed };
}

export async function destroySession(q: Queryable, token: string) {
  await q.query(`DELETE FROM sessions WHERE token_hash=$1`, [sha256(token)]);
}
