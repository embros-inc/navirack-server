/**
 * Human approval of sensitive actions (N3) asked by AI agents, and secret values asked by agents.
 *
 * Approval: when an AI access allowed up to N3 calls an N3 route (or an N2 production change after reading third-party
 * text), the request is held: the API answers 428 with a link to the panel. The owner opens it in a session of their
 * own, sees exactly what will be done, and approves with a passkey or a TOTP code (never by an e-mail link, never while
 * acting as someone else). The agent then repeats the very same request: it passes once, within 10 minutes. The
 * approval is bound to the access and to the request's fingerprint (method, path and body), so a changed request
 * needs a new approval.
 *
 * Secrets: an agent asks for variable names; the owner types the values in the environment's Variables tab. The agent
 * only ever learns which names are filled.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { envFor, type Actor, type Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, HttpError, maskSecrets } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { canonical } from '../lib/ai-journal.js';
import { checkSecondFactor } from '../services/auth.js';
import { rpFor } from '../services/passkeys.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
export const APPROVAL_PENDING_MIN = 15;
export const APPROVAL_VALID_MIN = 10;
export const TAINT_MIN = 30;
const VAR_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** Fingerprint of a request: what an approval allows, and nothing else. */
export function requestFingerprint(method: string, url: string, body: unknown): string {
  return createHash('sha256').update(`${method.toUpperCase()} ${url}\n${canonical(body ?? null)}`).digest('hex');
}

/** Body shown to the owner: secret-looking values masked, long strings cut. */
function displayBody(body: unknown): unknown {
  if (body == null || typeof body !== 'object') return body ?? null;
  const text = maskSecrets(JSON.stringify(body));
  try { return JSON.parse(text.length > 8000 ? '{}' : text); } catch { return { masked: true }; }
}

export type ApprovalCheck = { ok: true; approvalId: number } | { ok: false; approvalId: number; url: string; created: boolean };

/**
 * Lets an approved request through once, or holds it: finds or creates the pending approval for this exact request.
 */
export async function checkApproval(db: Queryable, publicUrl: string, req: FastifyRequest, reason: 'level' | 'tainted'): Promise<ApprovalCheck> {
  const a = req.actor!;
  const fp = requestFingerprint(req.method, req.url, req.body);
  const used = (await db.query(
    `UPDATE ai_approvals SET status='used', used_at=now()
      WHERE id = (SELECT id FROM ai_approvals WHERE token_id=$1 AND fingerprint=$2 AND status='approved' AND expires_at > now() ORDER BY id LIMIT 1)
        AND status='approved' RETURNING id`, [a.token!.id, fp])).rows[0];
  if (used) return { ok: true, approvalId: used.id };
  const link = (n: number) => `${publicUrl.replace(/\/$/, '')}/ai-approvals/${n}`;
  const pending = (await db.query(`SELECT id FROM ai_approvals WHERE token_id=$1 AND fingerprint=$2 AND status='pending' AND expires_at > now() ORDER BY id DESC LIMIT 1`, [a.token!.id, fp])).rows[0];
  if (pending) return { ok: false, approvalId: pending.id, url: link(pending.id), created: false };
  // A handful of open requests per access at most: an agent cannot flood its owner.
  const open = (await db.query(`SELECT count(*)::int AS n FROM ai_approvals WHERE token_id=$1 AND status='pending' AND expires_at > now()`, [a.token!.id])).rows[0].n;
  if (open >= 5) throw new HttpError(429, t('Five approvals of this AI access are already waiting: answer them in the panel first'));
  const params = (req.params ?? {}) as Record<string, string>;
  const route = req.routeOptions?.url ?? null;
  const envId = route?.startsWith('/api/environments/:id') && Number(params.id) ? Number(params.id) : null;
  const env = envId ? (await db.query(`SELECT e.id, e.name, s.name AS site FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [envId])).rows[0] : null;
  const row = (await db.query(
    `INSERT INTO ai_approvals (user_id, token_id, fingerprint, method, path, route, environment_id, summary, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(mins => $9)) RETURNING id`,
    [a.id, a.token!.id, fp, req.method, req.url.slice(0, 500), route, env?.id ?? null,
      JSON.stringify({ access: a.token!.ai?.name ?? null, reason, environment: env ? `${env.site} · ${env.name}` : null, body: displayBody(req.body) }), APPROVAL_PENDING_MIN])).rows[0];
  await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, environmentId: env?.id ?? null, action: 'ai.approval_requested',
    details: { approval: row.id, access: a.token!.ai?.name ?? null, token: a.token!.id, method: req.method, route, reason } });
  return { ok: false, approvalId: row.id, url: link(row.id), created: true };
}

/** Marks an access as having read third-party text (MCP untrusted content), at most one write every few minutes. */
export async function taint(db: Queryable, tokenId: number) {
  await db.query(`UPDATE api_tokens SET tainted_until = now() + make_interval(mins => $2)
                   WHERE id=$1 AND (tainted_until IS NULL OR tainted_until < now() + make_interval(mins => $2 - 5))`, [tokenId, TAINT_MIN]);
}

export function registerAiApprovals(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const view = `a.id, a.method, a.path, a.route, a.environment_id, a.summary, a.status, a.factor, a.decided_at, a.used_at, a.expires_at, a.created_at,
                (a.status='pending' AND a.expires_at <= now()) AS expired, t.name AS access`;
  const own = async (a: Actor, approvalId: number) => {
    const row = (await db.query(`SELECT ${view} FROM ai_approvals a JOIN api_tokens t ON t.id=a.token_id WHERE a.id=$1 AND a.user_id=$2`, [approvalId, a.id])).rows[0];
    if (!row) throw new HttpError(404, t('Approval not found'));
    return row;
  };
  /** Only the owner, in a session of their own: never a token, never while acting as someone else. */
  const human = (req: FastifyRequest) => {
    const a = me(req);
    if (a.token || a.service) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    if (a.impersonatorId) throw new HttpError(403, t('Only the account holder can approve an action of their AI agents'));
    return a;
  };

  app.get('/api/me/ai-approvals', async (req) => {
    const a = human(req);
    return (await db.query(`SELECT ${view} FROM ai_approvals a JOIN api_tokens t ON t.id=a.token_id WHERE a.user_id=$1 ORDER BY a.id DESC LIMIT 50`, [a.id])).rows;
  });

  app.get('/api/ai-approvals/:id', async (req) => own(human(req), id.parse((req.params as any).id)));

  app.post('/api/ai-approvals/:id/approve', async (req) => {
    const a = human(req);
    const row = await own(a, id.parse((req.params as any).id));
    if (row.status !== 'pending' || row.expired) throw new HttpError(409, t('This request is no longer waiting'));
    const b = z.object({ code: z.string().max(12).optional(), passkey: z.any().optional() }).parse(req.body ?? {});
    const user = (await db.query(`SELECT * FROM users WHERE id=$1`, [a.id])).rows[0];
    // A missing or wrong factor is not a lost session: 422 (not 401) keeps the page from asking to sign in again.
    const factor = await checkSecondFactor(db, rpFor(ctx.cfg), user, { code: b.code, passkey: b.passkey }, req.ip)
      .catch((e) => { throw e instanceof HttpError && e.status === 401 ? new HttpError(422, e.message, e.details) : e; });
    if (!factor) throw new HttpError(409, t('Add a passkey or two-factor authentication to your profile to approve AI actions'));
    const done = (await db.query(`UPDATE ai_approvals SET status='approved', factor=$2, decided_at=now(), expires_at=now() + make_interval(mins => $3)
                                   WHERE id=$1 AND status='pending' RETURNING id`, [row.id, factor, APPROVAL_VALID_MIN])).rows[0];
    if (!done) throw new HttpError(409, t('This request is no longer waiting'));
    await audit(db, { actorId: a.id, ip: req.ip, clientId: a.clientId, environmentId: row.environment_id, action: 'ai.approval_granted', details: { approval: row.id, factor, route: row.route } });
    return { ok: true, valid_minutes: APPROVAL_VALID_MIN };
  });

  app.post('/api/ai-approvals/:id/deny', async (req) => {
    const a = human(req);
    const row = await own(a, id.parse((req.params as any).id));
    if (row.status !== 'pending') throw new HttpError(409, t('This request is no longer waiting'));
    await db.query(`UPDATE ai_approvals SET status='denied', decided_at=now() WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, ip: req.ip, clientId: a.clientId, environmentId: row.environment_id, action: 'ai.approval_denied', details: { approval: row.id, route: row.route } });
    return { ok: true };
  });

  // ---------------------------------------------------------------- secrets typed by the owner
  app.post('/api/environments/:id/secret-requests', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'view');
    const b = z.object({ names: z.array(z.string().regex(VAR_NAME)).min(1).max(30), note: z.string().max(300).optional() }).parse(req.body);
    const names = [...new Set(b.names)];
    const row = (await db.query(`INSERT INTO ai_secret_requests (user_id, token_id, environment_id, names, note, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days') RETURNING id`,
      [a.id, a.token?.id ?? null, env.id, names, b.note ?? null])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'ai.secrets_requested', details: { request: row.id, names } });
    return { request_id: row.id, url: `${ctx.cfg.publicUrl.replace(/\/$/, '')}/environments/${env.id}/variables?request=${row.id}`,
      next: t('Give this link to the user: they type the values in the panel. Then call secret_request_status.') };
  });

  app.get('/api/secret-requests/:id', async (req) => {
    const a = me(req);
    const row = (await db.query(`SELECT * FROM ai_secret_requests WHERE id=$1 AND user_id=$2`, [id.parse((req.params as any).id), a.id])).rows[0];
    if (!row) throw new HttpError(404, t('Request not found'));
    const env = await envFor(db, a, row.environment_id, 'view');
    const present = Object.keys(env.env_vars ?? {});
    const filled = row.names.filter((n: string) => present.includes(n));
    return { request_id: row.id, environment_id: env.id, names: row.names, note: row.note, filled, missing: row.names.filter((n: string) => !filled.includes(n)),
      expired: new Date(row.expires_at).getTime() < Date.now() };
  });
}
