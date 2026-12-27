/**
 * Upkeep of each server: builds at the same time and their longest duration, Docker cleanup (threshold, build cache
 * window, last result, clean now), what takes the room on the disks, and the Navirack volumes no environment owns any more. Staff read; the platform
 * owner changes.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireStaff } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { nudgeWorker } from '../services/operations.js';
import { agentOfServer } from '../services/security-tools.js';
import { CLEAN_KEYS, diskPage } from '../services/disk-usage.js';
import { volumesOf } from '../services/docker-cleanup.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

export const upkeepSchema = z.object({
  build_concurrency: z.number().int().min(1).max(16),
  build_timeout_min: z.number().int().min(5).max(240),
  cleanup_enabled: z.boolean(),
  cleanup_disk_pct: z.number().int().min(50).max(95),
  cleanup_build_cache_hours: z.number().int().min(1).max(720),
}).partial().strict();

const owner = (a: Actor) => { if (a.role !== 'superadmin') throw new HttpError(403, t('Reserved for the platform owner')); };

export function registerServerUpkeep(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const serverOf = async (req: FastifyRequest) => {
    const s = (await db.query(
      `SELECT id, name, is_local, build_concurrency, build_timeout_min, cleanup_enabled, cleanup_disk_pct, cleanup_build_cache_hours, last_cleanup FROM servers WHERE id=$1`,
      [id.parse((req.params as any).id)])).rows[0];
    if (!s) throw notFound(t('Server'));
    return s;
  };
  const online = (s: { id: number; is_local: boolean }) => s.is_local || ctx.hub.online(s.id);

  app.get('/api/servers/:id/upkeep', async (req) => {
    requireStaff(me(req));
    const s = await serverOf(req);
    const builds = (await db.query(
      `SELECT count(*) FILTER (WHERE o.status='running')::int AS running, count(*) FILTER (WHERE o.status='queued')::int AS queued
         FROM operations o JOIN environments e ON e.id=o.environment_id
        WHERE o.kind='deploy' AND o.status IN ('queued','running') AND COALESCE(e.server_id, (SELECT id FROM servers WHERE is_local)) = $1`, [s.id])).rows[0];
    const cleanups = (await db.query(
      `SELECT id, status, error, payload->'result' AS result, (payload->>'manual')::boolean AS manual, created_at, finished_at FROM operations
        WHERE kind='docker-cleanup' AND (payload->>'serverId')::int=$1 ORDER BY id DESC LIMIT 10`, [s.id])).rows;
    return {
      settings: { build_concurrency: s.build_concurrency, build_timeout_min: s.build_timeout_min, cleanup_enabled: s.cleanup_enabled, cleanup_disk_pct: s.cleanup_disk_pct, cleanup_build_cache_hours: s.cleanup_build_cache_hours },
      builds, last_cleanup: s.last_cleanup, cleanups, online: online(s),
    };
  });

  app.put('/api/servers/:id/upkeep', async (req) => {
    const a = me(req); owner(a);
    const s = await serverOf(req);
    const b = upkeepSchema.parse(req.body ?? {});
    const keys = Object.keys(b) as (keyof typeof b)[];
    if (!keys.length) throw new HttpError(400, t('Nothing to change'));
    // Column names come from the schema's own keys (strict: no other key passes), never from free text.
    await db.query(`UPDATE servers SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1`, [s.id, ...keys.map((k) => b[k])]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'server.upkeep_changed', details: { server: s.name, ...b } });
    nudgeWorker();
    return { ok: true };
  });

  app.post('/api/servers/:id/docker-cleanup', async (req) => {
    const a = me(req); owner(a);
    const s = await serverOf(req);
    if (!online(s)) throw new HttpError(409, t("This server's agent is not connected"));
    // An automatic cleanup still waiting (server busy) becomes the one asked for, and starts now.
    const payload = JSON.stringify({ serverId: s.id, manual: true });
    let op = (await db.query(
      `UPDATE operations SET payload=$2, requested_by=$3, not_before=NULL
        WHERE kind='docker-cleanup' AND status='queued' AND requested_by IS NULL AND (payload->>'serverId')::int=$1 RETURNING id`, [s.id, payload, a.id])).rows[0];
    if (!op) {
      const busy = (await db.query(`SELECT 1 FROM operations WHERE kind='docker-cleanup' AND status IN ('queued','running') AND (payload->>'serverId')::int=$1`, [s.id])).rows.length;
      if (busy) throw new HttpError(409, t('A cleanup is already under way on this server'));
      op = (await db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'docker-cleanup',$1,$2) RETURNING id`, [payload, a.id])).rows[0];
    }
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'server.docker_cleanup_requested', details: { server: s.name } });
    nudgeWorker();
    return { operationId: op.id };
  });

  // ---------------------------------------------------------------- what takes the room on the disks (services/disk-usage.ts)
  app.get('/api/servers/:id/disk', async (req) => {
    requireStaff(me(req));
    return diskPage(ctx, await serverOf(req));
  });

  const queueDisk = async (req: FastifyRequest, kind: 'disk-analysis' | 'disk-clean', asked: () => Record<string, unknown> = () => ({})) => {
    const a = me(req); owner(a);
    const more = asked();
    const s = await serverOf(req);
    if (!online(s)) throw new HttpError(409, t("This server's agent is not connected"));
    const op = (await db.query(
      `INSERT INTO operations (environment_id, kind, payload, requested_by)
       SELECT NULL, $2, $3, $4 WHERE NOT EXISTS (SELECT 1 FROM operations WHERE kind=$2 AND status IN ('queued','running') AND (payload->>'serverId')::int=$1) RETURNING id`,
      [s.id, kind, JSON.stringify({ serverId: s.id, ...more }), a.id])).rows[0];
    if (!op) throw new HttpError(409, t('Already under way on this server'));
    nudgeWorker();
    return { operationId: op.id };
  };
  app.post('/api/servers/:id/disk/analysis', (req) => queueDisk(req, 'disk-analysis'));
  app.post('/api/servers/:id/disk/clean', (req) => queueDisk(req, 'disk-clean', () => {
    const { items } = z.object({ items: z.array(z.enum(CLEAN_KEYS)).min(1).max(CLEAN_KEYS.length) }).strict().parse(req.body ?? {});
    return { items: [...new Set(items)] };
  }));

  app.get('/api/servers/:id/volumes', async (req) => {
    requireStaff(me(req));
    const s = await serverOf(req);
    if (!online(s)) return { available: false, volumes: [], error: t("This server's agent is not connected") };
    try {
      return { available: true, volumes: await volumesOf(ctx, s), error: null };
    } catch (e) {
      return { available: false, volumes: [], error: (e as Error).message };
    }
  });

  // Removes one orphan volume: the platform owner types its name; a volume an environment still names is refused.
  app.delete('/api/servers/:id/volumes/:name', async (req) => {
    const a = me(req); owner(a);
    const s = await serverOf(req);
    const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/).parse((req.params as any).name);
    const { confirm } = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (confirm !== name) throw new HttpError(400, t('Type the name of the volume to confirm'));
    if (!online(s)) throw new HttpError(409, t("This server's agent is not connected"));
    const v = (await volumesOf(ctx, s)).find((x) => x.name === name);
    if (!v) throw notFound(t('Volume'));
    if (!v.orphan) throw new HttpError(409, t('This volume still belongs to an environment or is mounted: it cannot be removed here'));
    await agentOfServer(ctx, s).dockerVolumeRemove(name);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'server.volume_removed', details: { server: s.name, volume: name, env: v.env } });
    return { ok: true };
  });

  // ---------------------------------------------------------------- system services and validation of the server
  const agentCall = async <T>(fn: () => Promise<T>) => {
    try { return await fn(); } catch (e) {
      const msg = (e as Error).message;
      if (/unknown method/.test(msg)) throw new HttpError(501, t("This server's agent is too old for this: update it first"));
      throw new HttpError(422, msg.replace(/^agent : /, '').slice(0, 300));
    }
  };

  app.get('/api/servers/:id/services', async (req) => {
    requireStaff(me(req));
    const s = await serverOf(req);
    if (!online(s)) throw new HttpError(409, t("This server's agent is not connected"));
    return { services: await agentCall(() => agentOfServer(ctx, s).hostServices()) };
  });

  app.post('/api/servers/:id/services/:unit/:action', async (req) => {
    const a = me(req); owner(a);
    const s = await serverOf(req);
    const { unit, action } = z.object({ unit: z.string().regex(/^[a-z0-9@._-]{1,80}\.service$/), action: z.enum(['start', 'stop', 'restart', 'enable', 'disable']) }).parse(req.params);
    if (!online(s)) throw new HttpError(409, t("This server's agent is not connected"));
    const r = await agentCall(() => agentOfServer(ctx, s).hostServiceAction(unit, action));
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'server.service_' + action, details: { server: s.name, unit } });
    return { service: r };
  });

  app.get('/api/servers/:id/validation', async (req) => {
    requireStaff(me(req));
    const s = await serverOf(req);
    if (!online(s)) throw new HttpError(409, t("This server's agent is not connected"));
    const checks = await agentCall(() => agentOfServer(ctx, s).validateHost());
    return { checks, at: new Date().toISOString() };
  });
}
