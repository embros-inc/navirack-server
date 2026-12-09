/** Personal API tokens: created and revoked from a panel session only, shown once, stored hashed. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { API_TOKEN_PREFIX } from '../services/auth.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const MAX_TOKENS = 20;

export function registerTokens(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  app.get('/api/me/tokens', async (req) => {
    const a = me(req);
    return (await db.query(`SELECT id, name, prefix, read_only, expires_at, last_used_at, last_used_ip, created_at, suspended_at, suspended_reason,
                                   (expires_at IS NOT NULL AND expires_at <= now()) AS expired
                              FROM api_tokens WHERE user_id=$1 AND kind='personal' ORDER BY created_at DESC`, [a.id])).rows;
  });
  app.post('/api/me/tokens', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, 'Impossible de créer un jeton en se faisant passer pour un autre utilisateur');
    const body = z.object({ name: z.string().trim().min(2).max(60), read_only: z.boolean().default(true), expires_days: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]).default(90) }).parse(req.body);
    // A token that may change things always expires: a forgotten one cannot act forever.
    if (!body.read_only && body.expires_days === null) throw new HttpError(422, 'Un jeton qui autorise les modifications doit avoir une durée de validité (1 an au plus)');
    const n = (await db.query(`SELECT count(*)::int AS n FROM api_tokens WHERE user_id=$1 AND kind='personal'`, [a.id])).rows[0].n;
    if (n >= MAX_TOKENS) throw new HttpError(422, `Limite de ${MAX_TOKENS} jetons atteinte : révoquez-en un d'abord`);
    const token = API_TOKEN_PREFIX + randomBytes(24).toString('base64url');
    const { rows } = await db.query(
      `INSERT INTO api_tokens (user_id, name, token_hash, prefix, read_only, expires_at)
       VALUES ($1,$2,$3,$4,$5, CASE WHEN $6::int IS NULL THEN NULL ELSE now() + ($6::int || ' days')::interval END)
       RETURNING id, name, prefix, read_only, expires_at, created_at`,
      [a.id, body.name, sha256(token), token.slice(0, 10), body.read_only, body.expires_days]);
    await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'token.create', details: { name: body.name, read_only: body.read_only, expires_days: body.expires_days } });
    return { ...rows[0], token };
  });
  // Reactivates a token suspended by the circuit breaker (services/token-guard.ts). Panel session only, like
  // everything under /api/me/tokens (routes/api.ts refuses API tokens there).
  app.post('/api/me/tokens/:id/resume', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, 'Impossible de réactiver un jeton en se faisant passer pour un autre utilisateur');
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const { rows } = await db.query(`UPDATE api_tokens SET suspended_at=NULL, suspended_reason=NULL WHERE id=$1 AND user_id=$2 AND suspended_at IS NOT NULL RETURNING name`, [id, a.id]);
    if (!rows[0]) throw new HttpError(404, 'Jeton introuvable ou non suspendu');
    ctx.tokenGuard.forget(id);
    await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'token.resume', details: { name: rows[0].name } });
    return { ok: true };
  });
  app.delete('/api/me/tokens/:id', async (req) => {
    const a = me(req);
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const { rows } = await db.query(`DELETE FROM api_tokens WHERE id=$1 AND user_id=$2 RETURNING name`, [id, a.id]);
    if (!rows[0]) throw new HttpError(404, 'Jeton introuvable');
    ctx.tokenGuard.forget(id);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: a.clientId, action: 'token.revoke', details: { name: rows[0].name } });
    return { ok: true };
  });
}
