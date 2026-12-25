/**
 * First connection to a new panel. The installer creates the first administrator with a password nobody knows and prints
 * an installation code (alone, and inside a link). As long as the setup is open, the panel shows its first-run assistant
 * instead of the sign-in page: the code, then the person's name, address and password, then the second factor.
 *
 * A new panel is on the Internet within minutes, so the page alone gives nothing: without the code, only shown to who ran
 * the installation, a stranger who finds it first cannot take it. Only the SHA-256 of the code is stored (navirack_meta).
 * The code has no expiry (about 59 random bits, attempts limited per address): it dies when it is used, when another
 * one is made, or when the account gets its password some other way.
 */
import { randomInt } from 'node:crypto';
import type { Db, Queryable } from '../db/index.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { assertStrongPassword, hashPassword } from './auth.js';
import { t } from '../lib/i18n.js';

const KEY = 'first_setup';
export const SETUP_PATH = '/setup';
// No 0/O, 1/I/L: the code is read on a terminal and may be typed by hand.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const LENGTH = 12;

interface Pending { user_id: number; code_hash: string; /** The installer made the address up: the person gives their own. */ placeholder?: boolean }

export const normalizeSetupCode = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, '');

async function pending(q: Queryable, lock = false): Promise<Pending | null> {
  const row = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1${lock ? ' FOR UPDATE' : ''}`, [KEY])).rows[0];
  if (!row) return null;
  try { return JSON.parse(row.value) as Pending; } catch { return null; }
}

export const firstSetupPending = async (q: Queryable) => !!(await pending(q));

/** Opens the setup for this administrator, or replaces its code. Returns the code, readable in groups of four. */
export async function openFirstSetup(q: Queryable, userId: number, placeholder = false): Promise<string> {
  const code = Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const value: Pending = { user_id: userId, code_hash: sha256(code), placeholder };
  await q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [KEY, JSON.stringify(value)]);
  return code.replace(/(.{4})(?=.)/g, '$1-');
}

/** A lost code: a new one, only while the setup is still open. */
export async function renewFirstSetup(q: Queryable): Promise<string | null> {
  const p = await pending(q);
  return p ? openFirstSetup(q, p.user_id, p.placeholder) : null;
}

/** The account got its password another way (one-time link): the assistant has nothing left to do. */
export async function closeFirstSetup(q: Queryable, userId: number) {
  await q.query(`DELETE FROM navirack_meta WHERE key=$1 AND value::jsonb->>'user_id' = $2`, [KEY, String(userId)]);
}

async function accountFor(q: Queryable, code: string, lock = false) {
  const p = await pending(q, lock);
  if (!p) throw new HttpError(410, t('This panel is already set up: sign in.'));
  if (sha256(normalizeSetupCode(code)) !== p.code_hash) throw new HttpError(401, t('Wrong installation code. Copy it from the end of the installation output.'));
  const u = (await q.query(`SELECT id, email, name FROM users WHERE id=$1 AND NOT disabled`, [p.user_id])).rows[0];
  if (!u) throw new HttpError(410, t('This panel is already set up: sign in.'));
  return { p, u };
}

/** What the assistant shows once the code is right. */
export async function describeFirstSetup(q: Queryable, code: string) {
  const { p, u } = await accountFor(q, code);
  return { email: p.placeholder ? '' : u.email as string };
}

export async function completeFirstSetup(db: Db, code: string, b: { name: string; email: string; password: string }, ip: string | null) {
  assertStrongPassword(b.password);
  const passwordHash = await hashPassword(b.password);
  return db.tx(async (q) => {
    // The row is locked: of two people holding the code, only the first one gets the account.
    const { u } = await accountFor(q, code, true);
    if ((await q.query(`SELECT 1 FROM users WHERE lower(email)=lower($1) AND id<>$2`, [b.email, u.id])).rows.length) throw new HttpError(409, t('This address is already used by another account'));
    await q.query(`UPDATE users SET name=$2, email=$3, password_hash=$4 WHERE id=$1`, [u.id, b.name, b.email, passwordHash]);
    await q.query(`DELETE FROM navirack_meta WHERE key=$1`, [KEY]);
    await q.query(`DELETE FROM password_links WHERE user_id=$1 AND used_at IS NULL`, [u.id]);
    await q.query(`DELETE FROM sessions WHERE user_id=$1`, [u.id]);
    await audit(q, { actorId: u.id, action: 'auth.first_setup', details: { email: b.email }, ip });
    return { id: u.id as number };
  });
}
