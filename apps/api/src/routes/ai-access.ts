/**
 * AI accesses: personal tokens made for an AI agent (prefix nvk_ai_), narrowed to a risk level (lib/ai-policy.ts),
 * permissions, clients and sites, production or not, IP addresses, a lifetime and a daily budget of actions.
 * Created, listed and revoked from a panel session only (routes/api.ts refuses tokens on /api/me/ai-access).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { isStaff, notPrivateSql, PERMISSIONS, type Actor, type Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, HttpError, sha256 } from '../lib/core.js';
import { MAX_GRANTABLE_LEVEL, validIpEntry } from '../lib/ai-policy.js';
import { AI_TOKEN_PREFIX } from '../services/auth.js';
import { t } from '../lib/i18n.js';
import { verifyAiJournal } from '../lib/ai-journal.js';

/** Permissions an agent may be given. SSH, database tools and access management stay human. */
export const AI_PERMISSIONS = PERMISSIONS.filter((p) => !['ssh', 'database', 'access.manage'].includes(p));
const MAX_ACCESSES = 10;
const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

export const aiAccessSchema = z.object({
  name: z.string().trim().min(2).max(60),
  max_level: z.number().int().min(0).max(MAX_GRANTABLE_LEVEL).default(0),
  permissions: z.array(z.enum(AI_PERMISSIONS as [string, ...string[]])).min(1).max(AI_PERMISSIONS.length).default(['view', 'logs']),
  client_ids: z.array(z.number().int().positive()).max(200).default([]),
  site_ids: z.array(z.number().int().positive()).max(500).default([]),
  non_production: z.boolean().default(false),
  allowed_ips: z.array(z.string().trim().max(50).refine(validIpEntry, 'Adresse IP ou plage IPv4 (ex. 203.0.113.0/24) invalide')).max(20).default([]),
  daily_budget: z.number().int().min(1).max(200).default(20),
  expires_days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
});
export type AiAccessInput = z.infer<typeof aiAccessSchema>;
const VIEW = `id, name, prefix, max_level, permissions, client_ids, site_ids, non_production, allowed_ips, daily_budget, expires_at,
              last_used_at, last_used_ip, suspended_at, suspended_reason, created_at, (expires_at <= now()) AS expired,
              (SELECT c.name FROM oauth_clients c WHERE c.client_id = api_tokens.oauth_client_id) AS oauth_client`;

/**
 * Creates an AI access for the actor, within their own rights. Used by the profile page and by the OAuth consent
 * (oauth: the access belongs to a connected assistant; its token is issued later by the token endpoint).
 * A client user who names no site gets an access to all of their sites only through OAuth (allSites).
 */
export async function createAiAccess(db: Queryable, a: Actor, b: AiAccessInput, oauth?: { clientId: string; allSites: boolean }) {
  if (a.impersonatorId) throw new HttpError(403, t('Cannot create an AI access while acting as another user'));
  if (a.service || a.token) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
  const staff = isStaff(a);
  if (b.max_level >= 3 && !a.mfa) throw new HttpError(422, t('Level N3 asks for your approval of each sensitive action with a passkey or a two-factor code: add one to your profile first'));
  if (staff && b.expires_days > 30) throw new HttpError(422, t('For the team, an AI access lasts 30 days at most'));
  // Stale OAuth grants (approved, never exchanged for a token) do not count and are cleared.
  await db.query(`DELETE FROM api_tokens WHERE user_id=$1 AND kind='ai' AND oauth_client_id IS NOT NULL AND refresh_hash IS NULL AND created_at < now() - interval '15 minutes'`, [a.id]);
  const n = (await db.query(`SELECT count(*)::int AS n FROM api_tokens WHERE user_id=$1 AND kind='ai'`, [a.id])).rows[0].n;
  if (n >= MAX_ACCESSES) throw new HttpError(422, t('Limit of {max} AI accesses reached: revoke one first', { max: MAX_ACCESSES }));
  let clientIds = [...new Set(b.client_ids)], siteIds = [...new Set(b.site_ids)];
  if (staff) {
    // The team never gives an agent write access to the whole platform: it names the clients.
    if (b.max_level >= 1 && !clientIds.length) throw new HttpError(422, t('A team AI access that can act must name the clients concerned'));
    if (clientIds.length) {
      // A private customer is out of the team's reach, also through an agent.
      const found = (await db.query(`SELECT id FROM clients WHERE id = ANY($1::int[]) AND NOT private`, [clientIds])).rows.length;
      if (found !== clientIds.length) throw new HttpError(422, t('Unknown client'));
    }
    if (siteIds.length) {
      const rows = (await db.query(`SELECT s.id, s.client_id FROM sites s JOIN clients c ON c.id=s.client_id WHERE s.id = ANY($1::int[]) AND NOT c.private`, [siteIds])).rows;
      if (rows.length !== siteIds.length || (clientIds.length && rows.some((r: any) => !clientIds.includes(r.client_id)))) throw new HttpError(422, t('Unknown site or outside the chosen clients'));
      if (!clientIds.length) clientIds = [...new Set(rows.map((r: any) => r.client_id as number))];
    }
  } else {
    if (!a.clientId) throw new HttpError(403, t('Access refused'));
    clientIds = [a.clientId];
    if (!siteIds.length && !oauth?.allSites) throw new HttpError(422, t('Choose at least one site'));
    if (siteIds.length) {
      const rows = (await db.query(
        `SELECT s.id FROM sites s WHERE s.id = ANY($1::int[]) AND s.client_id=$2
           AND ($3 OR EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id=s.id AND sp.user_id=$4))`,
        [siteIds, a.clientId, a.clientRole === 'owner', a.id])).rows;
      if (rows.length !== siteIds.length) throw new HttpError(422, t('Unknown site or outside your rights'));
    }
  }
  // An OAuth grant gets an unusable placeholder hash until the token endpoint issues its first token.
  const token = AI_TOKEN_PREFIX + randomBytes(24).toString('base64url');
  const row = (await db.query(
    `INSERT INTO api_tokens (user_id, name, token_hash, prefix, read_only, expires_at, kind, max_level, permissions, client_ids, site_ids, non_production, allowed_ips, daily_budget,
                             oauth_client_id, access_expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + ($6::int || ' days')::interval, 'ai', $7, $8, $9, $10, $11, $12, $13, $14, CASE WHEN $14::text IS NULL THEN NULL ELSE now() END) RETURNING ${VIEW}`,
    [a.id, b.name, sha256(oauth ? `pending:${token}` : token), oauth ? AI_TOKEN_PREFIX : token.slice(0, 12), b.max_level === 0, b.expires_days, b.max_level, b.permissions, clientIds, siteIds,
      b.non_production, b.allowed_ips, b.daily_budget, oauth?.clientId ?? null])).rows[0];
  await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'ai.access_created',
    details: { name: b.name, token: row.id, max_level: b.max_level, permissions: b.permissions, client_ids: clientIds, site_ids: siteIds,
      non_production: b.non_production, allowed_ips: b.allowed_ips, daily_budget: b.daily_budget, expires_days: b.expires_days,
      ...(oauth ? { oauth_client: oauth.clientId } : {}), ...(staff && !clientIds.length ? { platform_read: true } : {}) } });
  return { row, token: oauth ? null : token };
}

export function registerAiAccess(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/me/ai-access', async (req) => {
    const a = me(req);
    return { accesses: (await db.query(`SELECT ${VIEW} FROM api_tokens WHERE user_id=$1 AND kind='ai' ORDER BY created_at DESC`, [a.id])).rows,
      permissions: AI_PERMISSIONS, maxLevel: MAX_GRANTABLE_LEVEL, staff: isStaff(a), maxDays: isStaff(a) ? 30 : 90 };
  });

  app.post('/api/me/ai-access', async (req) => {
    const a = me(req);
    const { row, token } = await createAiAccess(db, a, aiAccessSchema.parse(req.body));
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

  /**
   * Emergency stop: every AI access of the user (OAuth connections included) is revoked at once; their approvals
   * go with them. Session only (tokens are refused on /api/me/ai-access, see routes/api.ts).
   */
  app.post('/api/me/ai-access/stop-all', async (req) => {
    const a = me(req);
    if (a.impersonatorId) throw new HttpError(403, t('Only the account holder can stop their AI agents'));
    const { rows } = await db.query(`DELETE FROM api_tokens WHERE user_id=$1 AND kind='ai' RETURNING id, name`, [a.id]);
    for (const r of rows) ctx.tokenGuard.forget(r.id);
    await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'ai.stopped', details: { revoked: rows.length, names: rows.map((r: any) => r.name).slice(0, 50) } });
    return { revoked: rows.length };
  });

  /**
   * What an agent needs to know before it starts: who it acts for, the plan, what this access allows and what is left
   * of its daily budget. The first call an assistant makes (MCP tool whoami).
   */
  app.get('/api/me/ai-context', async (req) => {
    const a = me(req);
    const ai = a.token?.ai;
    const client = a.clientId ? (await db.query(
      `SELECT c.name, p.name AS plan, p.max_sites, p.disabled_features FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [a.clientId])).rows[0] : null;
    const onlySites = ai?.siteIds.length ? ai.siteIds : null;
    const sites = (isStaff(a)
      ? await db.query(`SELECT count(*)::int AS n FROM sites WHERE ${notPrivateSql('client_id')} AND ($1::int[] IS NULL OR client_id = ANY($1::int[])) AND ($2::int[] IS NULL OR id = ANY($2::int[]))`,
        [ai?.clientIds.length ? ai.clientIds : null, onlySites])
      : await db.query(`SELECT count(*)::int AS n FROM sites s WHERE s.client_id=$1 AND ($2::int[] IS NULL OR s.id = ANY($2::int[]))
             AND ($3 OR EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id=s.id AND sp.user_id=$4))`,
        [a.clientId ?? 0, onlySites, a.clientRole === 'owner', a.id])).rows[0].n;
    const access = a.token ? (await db.query(`SELECT expires_at FROM api_tokens WHERE id=$1`, [a.token.id])).rows[0] : null;
    return {
      user: { name: a.name, role: isStaff(a) ? 'staff' : a.clientRole === 'owner' ? 'owner' : 'member' },
      account: client ? { name: client.name, plan: client.plan, max_sites: client.max_sites, features_off: client.disabled_features ?? [] } : null,
      edition: ctx.cfg.edition,
      sites,
      access: ai ? {
        name: ai.name, max_level: ai.maxLevel, permissions: ai.permissions, non_production_only: ai.nonProduction,
        sites: ai.siteIds.length ? ai.siteIds : 'all', daily_budget: ai.dailyBudget, used_today: ctx.tokenGuard.spent(a.token!.id), expires_at: access?.expires_at ?? null,
      } : null,
      levels: { 0: 'read', 1: 'harmless action', 2: 'reversible action', 3: 'sensitive: the user does it in the panel', 4: 'never for agents' },
    };
  });

  /** The user's chained AI journal, newest first, with the result of checking the whole chain (lib/ai-journal.ts). */
  app.get('/api/me/ai-journal', async (req) => {
    const a = me(req);
    const limit = z.coerce.number().int().min(1).max(500).default(100).parse((req.query as any).limit);
    const entries = (await db.query(
      `SELECT j.id, j.at, j.action, j.environment_id, j.details, j.ip, j.hash, e.name AS environment, s.name AS site
         FROM ai_journal j LEFT JOIN environments e ON e.id=j.environment_id LEFT JOIN sites s ON s.id=e.site_id
        WHERE j.user_id=$1 ORDER BY j.id DESC LIMIT $2`, [a.id, limit])).rows;
    return { entries, integrity: await verifyAiJournal(db, a.id) };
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
