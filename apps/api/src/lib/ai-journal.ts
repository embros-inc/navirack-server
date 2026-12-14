/**
 * Chained journal of AI activity (table ai_journal). Every audit event of an AI agent (ai.*, mcp.*) is also written here,
 * chained per user: hash = HMAC(app key, previous hash + the entry). Removing, reordering or altering an entry breaks
 * every hash after it, and without the app key the chain cannot be recomputed. prev_id is unique per user, so two
 * writers cannot fork the chain: the loser of a race reads the new head and tries again.
 */
import { createHmac } from 'node:crypto';
import type { Queryable } from '../db/index.js';

let key: Buffer = Buffer.from('ai-journal-unconfigured');
export function configureAiJournal(appKey: Buffer) { key = appKey; }

export interface JournalEntry { at: string; action: string; environment_id: number | null; details: unknown; ip: string | null }

/** Canonical text of an entry: keys sorted at every level, so the hash does not depend on how JSONB reorders them. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
const seal = (prevHash: string, e: JournalEntry) =>
  createHmac('sha256', key).update(`${prevHash}\n${canonical({ at: e.at, action: e.action, environment_id: e.environment_id, details: e.details, ip: e.ip })}`).digest('hex');

export const isAiAction = (action: string) => action.startsWith('ai.') || action.startsWith('mcp.');

export async function appendAiJournal(q: Queryable, userId: number, e: Omit<JournalEntry, 'at'>): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const head = (await q.query(`SELECT id, hash FROM ai_journal WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, [userId])).rows[0];
    const entry: JournalEntry = { ...e, at: new Date().toISOString() };
    const { rows } = await q.query(
      `INSERT INTO ai_journal (user_id, prev_id, at, action, environment_id, details, ip, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (user_id, prev_id) DO NOTHING RETURNING id`,
      [userId, head ? Number(head.id) : 0, entry.at, entry.action, entry.environment_id, JSON.stringify(entry.details ?? {}), entry.ip, seal(head?.hash ?? '', entry)]);
    if (rows.length) return;
  }
  throw new Error('ai journal: too many concurrent writers');
}

/**
 * Checks a user's whole chain, oldest first. Returns where it breaks: the first entry whose link or hash does not hold.
 */
export async function verifyAiJournal(q: Queryable, userId: number): Promise<{ ok: boolean; entries: number; brokenAt: number | null }> {
  const { rows } = await q.query(`SELECT id, prev_id, at, action, environment_id, details, ip, hash FROM ai_journal WHERE user_id=$1 ORDER BY id`, [userId]);
  let prevId = 0, prevHash = '';
  for (const r of rows) {
    const at = r.at instanceof Date ? r.at.toISOString() : new Date(r.at).toISOString();
    if (Number(r.prev_id) !== prevId || seal(prevHash, { at, action: r.action, environment_id: r.environment_id, details: r.details, ip: r.ip }) !== r.hash) {
      return { ok: false, entries: rows.length, brokenAt: Number(r.id) };
    }
    prevId = Number(r.id); prevHash = r.hash;
  }
  return { ok: true, entries: rows.length, brokenAt: null };
}
