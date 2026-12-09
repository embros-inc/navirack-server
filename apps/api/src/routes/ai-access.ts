/**
 * AI accesses: personal tokens made for an AI agent (prefix nvk_ai_), narrowed to a risk level (lib/ai-policy.ts),
 * permissions, clients and sites, production or not, IP addresses, a lifetime and a daily budget of actions.
 * Created, listed and revoked from a panel session only (routes/api.ts refuses tokens on /api/me/ai-access).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { isStaff, PERMISSIONS, type Actor, type Ctx } from '../app-context.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { MAX_GRANTABLE_LEVEL, validIpEntry } from '../lib/ai-policy.js';
import { AI_TOKEN_PREFIX } from '../services/auth.js';
import { t } from '../lib/i18n.js';

/** Permissions an agent may be given. SSH, database tools and access management stay human. */
export const AI_PERMISSIONS = PERMISSIONS.filter((p) => !['ssh', 'database', 'access.manage'].includes(p));
const MAX_ACCESSES = 10;
const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

export function registerAiAccess(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const view = `id, name, prefix, max_level, permissions, client_ids, site_ids, non_production, allowed_ips, daily_budget, expires_at,
                last_used_at, last_used_ip, suspended_at, suspended_reason, created_at, (expires_at <= now()) AS expired`;

  app.get('/api/me/ai-access', async (req) => {
    const a = me(req);
    return { accesses: (await db.query(`SELECT ${view} FROM api_tokens WHERE user_id=$1 AND kind='ai' ORDER BY created_at DESC`, [a.id])).rows,
      permissions: AI_PERMISSIONS, maxLevel: MAX_GRANTABLE_LEVEL, staff: isStaff(a), maxDays: isStaff(a) ? 30 : 90 };
  });

  app.post('/api/me/ai-access', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, t('Cannot create an AI access while acting as another user'));
    if (a.service) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    const b = z.object({
      name: z.string().trim().min(2).max(60),
      max_level: z.number().int().min(0).max(MAX_GRANTABLE_LEVEL).default(0),
      permissions: z.array(z.enum(AI_PERMISSIONS as [string, ...string[]])).min(1).max(AI_PERMISSIONS.length).default(['view', 'logs']),
      client_ids: z.array(z.number().int().positive()).max(200).default([]),
      site_ids: z.array(z.number().int().positive()).max(500).default([]),
      non_production: z.boolean().default(false),
      allowed_ips: z.array(z.string().trim().max(50).refine(validIpEntry, 'Adresse IP ou plage IPv4 (ex. 203.0.113.0/24) invalide')).max(20).default([]),
      daily_budget: z.number().int().min(1).max(200).default(20),
      expires_days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
    }).parse(req.body);
    const staff = isStaff(a);
    if (staff && b.expires_days > 30) throw new HttpError(422, t('For the team, an AI access lasts 30 days at most'));
    const n = (await db.query(`SELECT count(*)::int AS n FROM api_tokens WHERE user_id=$1 AND kind='ai'`, [a.id])).rows[0].n;
    if (n >= MAX_ACCESSES) throw new HttpError(422, t('Limit of {max} AI accesses reached: revoke one first', { max: MAX_ACCESSES }));
    let clientIds = [...new Set(b.client_ids)], siteIds = [...new Set(b.site_ids)];
    if (staff) {
      // The team never gives an agent write access to the whole platform: it names the clients.
      if (b.max_level >= 1 && !clientIds.length) throw new HttpError(422, t('A team AI access that can act must name the clients concerned'));
      if (clientIds.length) {
        const found = (await db.query(`SELECT id FROM clients WHERE id = ANY($1::int[])`, [clientIds])).rows.length;
        if (found !== clientIds.length) throw new HttpError(422, 'Client inconnu');
      }
      if (siteIds.length) {
        const rows = (await db.query(`SELECT id, client_id FROM sites WHERE id = ANY($1::int[])`, [siteIds])).rows;
        if (rows.length !== siteIds.length || (clientIds.length && rows.some((r: any) => !clientIds.includes(r.client_id)))) throw new HttpError(422, 'Site inconnu ou hors des clients choisis');
        if (!clientIds.length) clientIds = [...new Set(rows.map((r: any) => r.client_id as number))];
      }
    } else {
      if (!a.clientId) throw new HttpError(403, t('Access refused'));
      clientIds = [a.clientId];
      if (!siteIds.length) throw new HttpError(422, 'Choisissez au moins un site');
      const rows = (await db.query(
        `SELECT s.id FROM sites s WHERE s.id = ANY($1::int[]) AND s.client_id=$2
           AND ($3 OR EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id=s.id AND sp.user_id=$4))`,
        [siteIds, a.clientId, a.clientRole === 'owner', a.id])).rows;
      if (rows.length !== siteIds.length) throw new HttpError(422, 'Site inconnu ou hors de vos droits');
    }
    const token = AI_TOKEN_PREFIX + randomBytes(24).toString('base64url');
    const row = (await db.query(
      `INSERT INTO api_tokens (user_id, name, token_hash, prefix, read_only, expires_at, kind, max_level, permissions, client_ids, site_ids, non_production, allowed_ips, daily_budget)
       VALUES ($1,$2,$3,$4,$5, now() + ($6::int || ' days')::interval, 'ai', $7, $8, $9, $10, $11, $12, $13) RETURNING ${view}`,
      [a.id, b.name, sha256(token), token.slice(0, 12), b.max_level === 0, b.expires_days, b.max_level, b.permissions, clientIds, siteIds,
        b.non_production, b.allowed_ips, b.daily_budget])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'ai.access_created',
      details: { name: b.name, token: row.id, max_level: b.max_level, permissions: b.permissions, client_ids: clientIds, site_ids: siteIds,
        non_production: b.non_production, allowed_ips: b.allowed_ips, daily_budget: b.daily_budget, expires_days: b.expires_days,
        ...(staff && !clientIds.length ? { platform_read: true } : {}) } });
    return { ...row, token };
  });

  app.delete('/api/me/ai-access/:id', async (req) => {
    const a = me(req);
    const id = z.coerce.number().int().positive().parse((req.params as any).id);
    const { rows } = await db.query(`DELETE FROM api_tokens WHERE id=$1 AND user_id=$2 AND kind='ai' RETURNING name`, [id, a.id]);
    if (!rows[0]) throw new HttpError(404, t('AI access not found'));
    ctx.tokenGuard.forget(id);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: a.clientId, action: 'ai.access_revoked', details: { name: rows[0].name, token: id } });
    return { ok: true };
  });

  /** Activity of the user's AI agents: their calls, actions, refusals and accesses. Readable by an AI access too (N0). */
  app.get('/api/me/ai-activity', async (req) => {
    const a = me(req);
    const limit = z.coerce.number().int().min(1).max(500).default(100).parse((req.query as any).limit);
    return (await db.query(
      `SELECT id, at, action, environment_id, details, ip FROM audit_events
        WHERE actor_id=$1 AND (action LIKE 'ai.%' OR action LIKE 'mcp.%') ORDER BY id DESC LIMIT $2`, [a.id, limit])).rows;
  });
}
