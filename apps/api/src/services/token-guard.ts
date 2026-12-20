/**
 * Limits on personal API tokens (and so on AI agents, which use them through the MCP server):
 * - a rate limit per token: requests per minute, and changes (anything but GET/HEAD) per hour;
 * - a circuit breaker: a token refused too often (403/404) within 5 minutes is suspended, its owner warned.
 *   A confused or hijacked agent that probes resources it may not touch stops at once.
 *
 * Counters live in the panel's memory (one process serves the API): a restart resets them, which only ever
 * makes the limits more lenient for a few minutes.
 */
import { randomBytes } from 'node:crypto';
import type { Queryable } from '../db/index.js';
import { audit } from '../lib/core.js';
import { queueMail } from './mail.js';
import { t } from '../lib/i18n.js';

/** Marks the MCP server's own calls back into the API: they are counted once, by the MCP server. */
export const MCP_INTERNAL_HEADER = 'x-navirack-mcp-internal';
export const MCP_INTERNAL_SECRET = randomBytes(24).toString('base64url');
/** Calls made by an applied deployment plan (routes/ai-deploy.ts): the plan was shown and signed, so the few steps it
 *  runs (a private database for the new site) pass at its level. A per-process secret: no client can send it. */
export const AI_PLAN_HEADER = 'x-navirack-ai-plan';
export const AI_PLAN_SECRET = randomBytes(24).toString('base64url');
/** Routes an AI access reaches only from inside the plan routes (create a planned service, read its state without secrets). */
export const AI_PLAN_ROUTES = new Set(['POST /api/services', 'GET /api/services/:id']);

export const FAILURE_WINDOW_MS = 5 * 60_000;

export interface TokenLimits { readsPerMinute: number; writesPerHour: number; failuresMax: number }
export type Take = { ok: true } | { ok: false; retryAfter: number; message: string };

export class TokenGuard {
  private reads = new Map<number, number[]>();
  private writes = new Map<number, number[]>();
  private failures = new Map<number, number[]>();
  constructor(private limits: TokenLimits) {}

  /** Keeps the timestamps of the window, newest last; returns them. */
  private window(map: Map<number, number[]>, id: number, ms: number, now: number) {
    const list = (map.get(id) ?? []).filter((t) => t > now - ms);
    map.set(id, list);
    return list;
  }

  /** Counts one request of the token; refuses it beyond the limits (nothing is counted then). */
  take(tokenId: number, write: boolean, now = Date.now()): Take {
    const r = this.window(this.reads, tokenId, 60_000, now);
    if (r.length >= this.limits.readsPerMinute) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((r[0] + 60_000 - now) / 1000)), message: t('Too many requests for this token ({readsPerMinute} per minute): try again in a moment', { readsPerMinute: this.limits.readsPerMinute }) };
    }
    if (write) {
      const w = this.window(this.writes, tokenId, 3_600_000, now);
      if (w.length >= this.limits.writesPerHour) {
        return { ok: false, retryAfter: Math.max(1, Math.ceil((w[0] + 3_600_000 - now) / 1000)), message: t('Too many changes for this token ({writesPerHour} per hour): try again later', { writesPerHour: this.limits.writesPerHour }) };
      }
      w.push(now);
    }
    r.push(now);
    return { ok: true };
  }

  /** Records a refusal; true when the token has just reached the limit and must be suspended. */
  failure(tokenId: number, now = Date.now()): boolean {
    const f = this.window(this.failures, tokenId, FAILURE_WINDOW_MS, now);
    f.push(now);
    if (f.length >= this.limits.failuresMax) {
      this.failures.delete(tokenId);
      return true;
    }
    return false;
  }

  private daily = new Map<number, { day: string; n: number }>();
  /** Counts one action against a daily budget (UTC day); false once the budget is spent. */
  spend(tokenId: number, budget: number, now = Date.now()): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    const d = this.daily.get(tokenId);
    const cur = d && d.day === day ? d : { day, n: 0 };
    if (cur.n >= budget) return false;
    cur.n++;
    this.daily.set(tokenId, cur);
    return true;
  }

  /** Actions already counted today against the daily budget. */
  spent(tokenId: number, now = Date.now()): number {
    const d = this.daily.get(tokenId);
    return d && d.day === new Date(now).toISOString().slice(0, 10) ? d.n : 0;
  }

  forget(tokenId: number) {
    this.daily.delete(tokenId);
    this.reads.delete(tokenId);
    this.writes.delete(tokenId);
    this.failures.delete(tokenId);
  }
}

/** Suspends a token after a burst of refusals: it stops working until its owner reactivates it from the panel. */
export async function suspendToken(q: Queryable, tokenId: number, failures: number, ip: string | null) {
  const reason = t('{failures} refusals in less than {value} minutes', { failures, value: FAILURE_WINDOW_MS / 60_000 });
  const { rows } = await q.query(
    `UPDATE api_tokens t SET suspended_at=now(), suspended_reason=$2 FROM users u
      WHERE t.id=$1 AND u.id=t.user_id AND t.suspended_at IS NULL RETURNING t.name, u.id AS user_id, u.email, u.name AS user_name, u.client_id`,
    [tokenId, reason]);
  const tok = rows[0];
  if (!tok) return;
  await audit(q, { actorId: tok.user_id, clientId: tok.client_id, ip, action: 'token.suspended', details: { name: tok.name, reason } });
  await queueMail(q, tok.email, 'security.token_suspended', { name: tok.user_name, token: tok.name, reason, ip });
}
