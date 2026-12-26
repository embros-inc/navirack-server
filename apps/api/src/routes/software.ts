/**
 * Software of the servers (Infrastructure > Software): the inventory, the check of a navirack-software.yaml definition,
 * declaring software (team only for now), and the contract check an application runs before it is created or changed.
 * Nothing here installs anything yet (docs/adr/0004-software-model.md).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createRequire } from 'node:module';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, envFor, isStaff, reachedServiceSql, requireStaff, visibleSitesSql } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { checkContract, parseDefinition } from '../lib/software.js';
import { primaryServerId } from '../lib/placement.js';
import { offersFor, softwareInventory, type InventoryRow } from '../services/software-inventory.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
/** Applications named for each piece of software; `users` says how many there are in all. */
const USERS_SHOWN = 20;
export const MAX_DEFINITION_BYTES = 64 * 1024;

/** A definition sent as YAML text or as an object. YAML is parsed without custom tags or aliases blowing up. */
function readDefinition(body: { yaml?: string; definition?: unknown }): unknown {
  if (body.definition !== undefined) return body.definition;
  if (typeof body.yaml !== 'string') throw new HttpError(422, t('Definition expected (yaml or definition)'));
  if (Buffer.byteLength(body.yaml) > MAX_DEFINITION_BYTES) throw new HttpError(413, t('Definition too large'));
  const YAML = createRequire(import.meta.url)('yaml');
  try { return YAML.parse(body.yaml, { maxAliasCount: 0, customTags: [], uniqueKeys: true }); } catch (e) { throw new HttpError(422, t('Invalid YAML: {value}', { value: (e as Error).message.split('\n')[0] })); }
}

export function registerSoftware(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const bodySchema = z.object({ yaml: z.string().optional(), definition: z.unknown().optional() });

  /** Rows the actor may see; each row only lists the applications the actor may see. */
  const visible = async (a: Actor, rows: InventoryRow[]) => {
    const params: unknown[] = [];
    const seen = new Set((await db.query(`SELECT s.id FROM sites s WHERE ${visibleSitesSql(a, params)}`, params)).rows.map((r: any) => r.id as number));
    const hidden = new Set(isStaff(a) ? (await db.query(`SELECT id FROM clients WHERE private`)).rows.map((r: any) => r.id as number) : []);
    const reached = isStaff(a) || a.clientRole === 'owner' ? null
      : new Set((await db.query(`SELECT i.id FROM service_instances i WHERE ${reachedServiceSql('$1')}`, [a.id])).rows.map((r: any) => `service:${r.id}`));
    const out: (InventoryRow & { users: number; hidden_users: number })[] = [];
    for (const r of rows) {
      if (r.client_id != null && hidden.has(r.client_id)) continue;
      if (reached && r.source === 'service' && !reached.has(r.key)) continue;
      const users = r.used_by.filter((u) => seen.has(u.site_id));
      const owned = r.client_id == null || isStaff(a) ? true : r.client_id === a.clientId;
      // A client sees server-wide software and what belongs to them; a runtime only when one of their applications uses it.
      if (!isStaff(a)) {
        if (!owned) continue;
        if (r.source === 'catalog' && !users.length) continue;
        if (r.scope === 'app' && r.environment_id != null && !users.length && !(await db.query(`SELECT 1 FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1 AND s.client_id=$2`, [r.environment_id, a.clientId])).rows.length) continue;
      }
      out.push({ ...r, used_by: users.slice(0, USERS_SHOWN), users: users.length, hidden_users: r.used_by.length - users.length });
    }
    return out;
  };

  app.get('/api/software', async (req) => {
    const a = me(req);
    const q = z.object({ server_id: id.optional() }).parse(req.query ?? {});
    return visible(a, await softwareInventory(db, ctx.packs, q.server_id));
  });

  /** Checks a definition without saving anything: the normalized definition, or every problem with its path. */
  app.post('/api/software/validate', async (req) => {
    me(req);
    return parseDefinition(readDefinition(bodySchema.parse(req.body ?? {})));
  });

  app.post('/api/software', async (req, reply) => {
    const a = me(req); requireStaff(a);
    const b = bodySchema.extend({ server_id: id, client_id: id.optional(), environment_id: id.optional() }).parse(req.body ?? {});
    const parsed = parseDefinition(readDefinition(b));
    if (!parsed.ok) return reply.code(422).send({ error: t('Invalid definition'), details: parsed.errors });
    const d = parsed.definition;
    if (!(await db.query(`SELECT 1 FROM servers WHERE id=$1`, [b.server_id])).rows.length) throw notFound(t('Server'));
    let clientId: number | null = null, environmentId: number | null = null;
    if (d.scope === 'app') {
      if (!b.environment_id) throw new HttpError(422, t('An application is required for software of one application'));
      const env = await envFor(db, a, b.environment_id, 'settings');
      if ((await primaryServerId(db, env.id)) !== b.server_id) throw new HttpError(422, t('This application does not run on that server'));
      environmentId = env.id; clientId = env.client_id;
    } else if (d.scope === 'client') {
      if (!b.client_id) throw new HttpError(422, t('A client is required for software of one client'));
      if (!(await db.query(`SELECT 1 FROM clients WHERE id=$1`, [b.client_id])).rows.length) throw notFound(t('Client'));
      await assertNotPrivateForStaff(db, a, b.client_id);
      clientId = b.client_id;
    }
    try {
      const row = (await db.query(
        `INSERT INTO software_installations (server_id, name, version, family, scope, client_id, environment_id, definition, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [b.server_id, d.name, d.version, d.family, d.scope, clientId, environmentId, JSON.stringify(d), a.id])).rows[0];
      await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId, environmentId, action: 'software.declared', details: { name: d.name, version: d.version, scope: d.scope, server_id: b.server_id } });
      return row;
    } catch (e) {
      if ((e as { code?: string }).code === '23505' || /unique/i.test((e as Error).message)) throw new HttpError(409, t('This software is already declared with this version and scope'));
      throw e;
    }
  });

  app.delete('/api/software/:id', async (req) => {
    const a = me(req); requireStaff(a);
    const row = (await db.query(`SELECT * FROM software_installations WHERE id=$1`, [id.parse((req.params as any).id)])).rows[0];
    if (!row) throw notFound(t('Software'));
    await assertNotPrivateForStaff(db, a, row.client_id);
    // Declared rows run nothing yet, so nothing uses them; once installing exists, a used version is never removed.
    await db.query(`DELETE FROM software_installations WHERE id=$1`, [row.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: row.client_id, environmentId: row.environment_id, action: 'software.removed', details: { name: row.name, version: row.version } });
    return { ok: true };
  });

  /** Contract check for an application: what it requires against what its server offers it. */
  app.post('/api/software/check', async (req) => {
    const a = me(req);
    const b = z.object({ environment_id: id.optional(), server_id: id.optional(), requires: z.unknown() }).parse(req.body ?? {});
    let serverId: number | null, clientId: number | null = null, environmentId: number | null = null;
    if (b.environment_id) {
      const env = await envFor(db, a, b.environment_id, 'view');
      serverId = await primaryServerId(db, env.id); clientId = env.client_id; environmentId = env.id;
    } else if (b.server_id) {
      requireStaff(a); serverId = b.server_id;
    } else {
      serverId = (await db.query(`SELECT id FROM servers WHERE is_local ORDER BY id LIMIT 1`)).rows[0]?.id ?? null;
      clientId = a.clientId;
    }
    if (serverId == null) throw notFound(t('Server'));
    return { checks: checkContract((b.requires ?? {}) as any, await offersFor(db, ctx.packs, serverId, { clientId, environmentId })) };
  });
}
