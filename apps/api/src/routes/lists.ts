/**
 * The long lists of the panel: sites, customers, audit log, security alerts. A page asks for the piece it shows
 * (`limit`, `offset` or `before`, `q`) and gets { items, total }; `fields=name` gives just what a drop-down list needs.
 * Without any of these, the full list comes back as it always did, for the scripts written against the API.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff, visibleSitesSql } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { foldSql, likePattern, queryWords } from './search.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const limit = z.coerce.number().int().min(1).max(200);
const offset = z.coerce.number().int().min(0).default(0);
const search = z.string().trim().max(80).optional();

/** Every word of `q` appears somewhere in `text` (accents and case aside). */
function matchSql(q: string | undefined, text: string, params: unknown[]): string {
  const words = queryWords(q ?? '');
  return words.length ? `(${words.map((w) => `${foldSql(text)} LIKE $${params.push(likePattern(w))}`).join(' AND ')})` : 'TRUE';
}

export function registerLists(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  // ---------------------------------------------------------------- sites
  app.get('/api/sites', async (req) => {
    const a = me(req);
    const f = z.object({ limit: limit.optional(), offset, q: search, id: id.optional(), client_id: id.optional(), environment_id: id.optional(), fields: z.enum(['name']).optional() }).parse(req.query);
    const params: unknown[] = [];
    const where = [visibleSitesSql(a, params)];
    if (f.id) where.push(`s.id = $${params.push(f.id)}`);
    if (f.client_id) where.push(`s.client_id = $${params.push(f.client_id)}`);
    if (f.environment_id) where.push(`s.id = (SELECT site_id FROM environments WHERE id = $${params.push(f.environment_id)})`);
    if (f.q) where.push(matchSql(f.q, `s.name || ' ' || c.name || ' ' || COALESCE((SELECT string_agg(e.domains::text, ' ') FROM environments e WHERE e.site_id=s.id), '')`, params));
    const from = `FROM sites s JOIN clients c ON c.id=s.client_id WHERE ${where.join(' AND ')}`;
    const site = f.fields === 'name' ? 's.id, s.name, s.client_id' : 's.*';
    const env = f.fields === 'name' ? `'id',e.id,'name',e.name` : `'id',e.id,'name',e.name,'slug',e.slug,'status',e.status,'runtime_branch',e.runtime_branch,'domains',e.domains`;
    const sql = `SELECT ${site}, c.name AS client_name,
        COALESCE((SELECT json_agg(json_build_object(${env}) ORDER BY e.id) FROM environments e WHERE e.site_id=s.id), '[]') AS environments ${from} ORDER BY s.id DESC`;
    if (!f.limit) return (await db.query(sql, params)).rows;
    const [items, count] = await Promise.all([db.query(`${sql} LIMIT ${f.limit} OFFSET ${f.offset}`, params), db.query(`SELECT count(*)::int AS n ${from}`, params)]);
    return { items: items.rows, total: count.rows[0].n };
  });

  // ---------------------------------------------------------------- customers (team)
  app.get('/api/clients', async (req) => {
    requireStaff(me(req));
    const f = z.object({ limit: limit.optional(), offset, q: search, fields: z.enum(['name']).optional() }).parse(req.query);
    if (f.fields === 'name') return (await db.query(`SELECT id, name FROM clients ORDER BY name`)).rows;
    const params: unknown[] = [];
    const from = `FROM clients c JOIN plans p ON p.id=c.plan_id LEFT JOIN clients pc ON pc.id=c.parent_id WHERE ${matchSql(f.q, `c.name || ' ' || p.name || ' ' || COALESCE(pc.name, '')`, params)}`;
    const sql = `SELECT c.*, p.name AS plan_name, (SELECT count(*)::int FROM sites s WHERE s.client_id=c.id) AS sites,
                        pc.name AS parent_name, (SELECT count(*)::int FROM clients k WHERE k.parent_id=c.id) AS sub_clients ${from} ORDER BY c.name, c.id`;
    if (!f.limit) return (await db.query(sql, params)).rows;
    const [items, count] = await Promise.all([db.query(`${sql} LIMIT ${f.limit} OFFSET ${f.offset}`, params), db.query(`SELECT count(*)::int AS n ${from}`, params)]);
    return { items: items.rows, total: count.rows[0].n };
  });

  // ---------------------------------------------------------------- audit log (team), newest first
  app.get('/api/audit', async (req) => {
    requireStaff(me(req));
    const f = z.object({ limit: limit.optional(), before: id.optional(), q: search }).parse(req.query);
    const params: unknown[] = [];
    // A private customer only shows its account events (creation, status, privacy) to the team.
    const where = [`(c.id IS NULL OR NOT c.private OR (ev.environment_id IS NULL AND ev.action LIKE 'client.%'))`];
    if (f.before) where.push(`ev.id < $${params.push(f.before)}`);
    if (f.q) where.push(matchSql(f.q, `ev.action || ' ' || COALESCE(u.email, '') || ' ' || COALESCE(c.name, '') || ' ' || COALESCE(ev.ip, '')`, params));
    const rows = (await db.query(`SELECT ev.*, u.email AS actor_email, imp.email AS impersonator_email, c.name AS client_name
                               FROM audit_events ev LEFT JOIN users u ON u.id=ev.actor_id LEFT JOIN users imp ON imp.id=ev.impersonator_id
                               LEFT JOIN clients c ON c.id=ev.client_id
                              WHERE ${where.join(' AND ')} ORDER BY ev.id DESC LIMIT ${f.limit ? f.limit + 1 : 500}`, params)).rows;
    return f.limit ? { items: rows.slice(0, f.limit), more: rows.length > f.limit } : rows;
  });

  // ---------------------------------------------------------------- open security alerts
  const OPEN = `FROM findings f JOIN environments e ON e.id=f.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE f.status IN ('open','fixing')`;
  const byPriority = async (a: Actor) => {
    const params: unknown[] = [];
    const rows = (await db.query(`SELECT f.priority, count(*)::int AS n ${OPEN} AND ${visibleSitesSql(a, params)} GROUP BY f.priority`, params)).rows;
    return Object.fromEntries(['P0', 'P1', 'P2', 'P3'].map((p) => [p, rows.find((r: any) => r.priority === p)?.n ?? 0]));
  };
  const SITE = `f.id, f.environment_id, f.status, f.installed_version, f.detected_at, e.name AS environment_name, s.name AS site, c.name AS client`;

  app.get('/api/security', async (req) => {
    const a = me(req);
    const params: unknown[] = [];
    const [counts, findings] = await Promise.all([byPriority(a), db.query(
      `SELECT f.*, e.slug AS environment, e.name AS environment_name, s.name AS site, c.name AS client ${OPEN} AND ${visibleSitesSql(a, params)}
        ORDER BY f.priority, f.detected_at DESC LIMIT 500`, params)]);
    return { byPriority: counts, findings: findings.rows };
  });
  /** Just the counts: the badge of the menu. */
  app.get('/api/security/summary', async (req) => ({ byPriority: await byPriority(me(req)) }));

  /** One entry per flaw or file, the most urgent first, with the first sites concerned. */
  app.get('/api/security/groups', async (req) => {
    const a = me(req);
    const f = z.object({ limit: limit.default(20), offset }).parse(req.query);
    const params: unknown[] = [];
    const groups = (await db.query(
      `SELECT f.ref, min(f.priority) AS priority, count(*)::int AS total, max(f.detected_at) AS last,
              (array_agg(json_build_object('kind',f.kind,'title',f.title,'component',f.component,'fixed_version',f.fixed_version) ORDER BY f.priority, f.detected_at DESC))[1] AS first
         ${OPEN} AND ${visibleSitesSql(a, params)} GROUP BY f.ref ORDER BY min(f.priority), max(f.detected_at) DESC, f.ref LIMIT ${f.limit + 1} OFFSET ${f.offset}`, params)).rows;
    const page = groups.slice(0, f.limit);
    const p2: unknown[] = [page.map((g: any) => g.ref)];
    const sites = page.length ? (await db.query(
      `SELECT * FROM (SELECT f.ref, ${SITE}, row_number() OVER (PARTITION BY f.ref ORDER BY f.detected_at DESC, f.id DESC) AS rank ${OPEN} AND f.ref = ANY($1::text[]) AND ${visibleSitesSql(a, p2)}) x
        WHERE rank <= 5 ORDER BY rank`, p2)).rows : [];
    return { byPriority: await byPriority(a), more: groups.length > f.limit,
      items: page.map((g: any) => ({ ref: g.ref, priority: g.priority, total: g.total, ...g.first, sites: sites.filter((x: any) => x.ref === g.ref).map(({ ref: _r, rank: _k, ...x }: any) => x) })) };
  });
  /** The sites concerned by one flaw or file, by pieces. */
  app.get('/api/security/groups/sites', async (req) => {
    const a = me(req);
    const f = z.object({ ref: z.string().min(1).max(2000), limit: limit.default(50), offset }).parse(req.query);
    const params: unknown[] = [f.ref];
    return (await db.query(`SELECT ${SITE} ${OPEN} AND f.ref = $1 AND ${visibleSitesSql(a, params)} ORDER BY f.detected_at DESC, f.id DESC LIMIT ${f.limit} OFFSET ${f.offset}`, params)).rows;
  });
}
