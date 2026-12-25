/**
 * One-time links to choose one's own password: the first administrator after the installation, and invited users.
 * Only the SHA-256 of the token is stored; the token travels in the URL fragment (#…), so it never reaches a proxy
 * or server log. A link works once, expires (24 h by default), and a new link replaces the unused ones.
 */
import { randomBytes } from 'node:crypto';
import type { Queryable } from '../db/index.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { assertStrongPassword, hashPassword } from './auth.js';
import { closeFirstSetup } from './first-setup.js';
import { t } from '../lib/i18n.js';

export type PasswordLinkPurpose = 'setup' | 'invitation' | 'reset';
export const PASSWORD_LINK_PATH = '/set-password';

export async function createPasswordLink(q: Queryable, publicUrl: string, userId: number, purpose: PasswordLinkPurpose, hours = 24) {
  const token = randomBytes(32).toString('base64url');
  await q.query(`DELETE FROM password_links WHERE user_id=$1 AND used_at IS NULL`, [userId]);
  await q.query(`INSERT INTO password_links (user_id, token_hash, purpose, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval)`,
    [userId, sha256(token), purpose, String(hours)]);
  return { token, url: `${publicUrl.replace(/\/+$/, '')}${PASSWORD_LINK_PATH}#${token}` };
}

async function findLink(q: Queryable, token: string) {
  const row = (await q.query(`SELECT l.id, l.purpose, l.expires_at, u.id AS user_id, u.email, u.name, u.client_id
    FROM password_links l JOIN users u ON u.id = l.user_id
    WHERE l.token_hash=$1 AND l.used_at IS NULL AND l.expires_at > now() AND NOT u.disabled AND NOT u.is_service`, [sha256(token)])).rows[0];
  if (!row) throw new HttpError(410, t('This link is no longer valid: it was already used or it expired. Ask for a new one.'));
  return row;
}

/** What the page shows before the password is chosen. */
export async function describePasswordLink(q: Queryable, token: string) {
  const l = await findLink(q, token);
  return { email: l.email as string, name: l.name as string, purpose: l.purpose as PasswordLinkPurpose, expires_at: l.expires_at };
}

/** Sets the password, uses up the link and closes the other sessions of the account. Returns the user. */
export async function usePasswordLink(q: Queryable, token: string, password: string, ip: string | null) {
  assertStrongPassword(password);
  const l = await findLink(q, token);
  const used = await q.query(`UPDATE password_links SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING id`, [l.id]);
  if (!used.rows.length) throw new HttpError(410, t('This link is no longer valid: it was already used or it expired. Ask for a new one.'));
  await q.query(`UPDATE users SET password_hash=$2 WHERE id=$1`, [l.user_id, await hashPassword(password)]);
  await q.query(`DELETE FROM password_links WHERE user_id=$1 AND used_at IS NULL`, [l.user_id]);
  await q.query(`DELETE FROM sessions WHERE user_id=$1`, [l.user_id]);
  await closeFirstSetup(q, l.user_id);
  await audit(q, { actorId: l.user_id, clientId: l.client_id, action: 'auth.password_set', details: { email: l.email, via: l.purpose }, ip });
  return { id: l.user_id as number, email: l.email as string };
}
