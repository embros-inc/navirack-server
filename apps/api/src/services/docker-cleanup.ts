/**
 * Docker disk space of each server. Every hour the scheduler queues a cleanup for the servers that allow it; the
 * agent checks the disk itself and only cleans above the server's threshold (dangling images, build cache older
 * than the server's window, leftover tool containers). A cleanup asked from the server page runs whatever the disk.
 *
 * Volumes are never cleaned automatically: the page lists the Navirack volumes no environment owns any more
 * (left by an interrupted removal) and the platform owner removes them one by one.
 */
import type { Ctx } from '../app-context.js';
import { audit } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { agentOfServer, type ServerRef } from './security-tools.js';

export interface UpkeepSettings {
  build_concurrency: number;
  build_timeout_min: number;
  cleanup_enabled: boolean;
  cleanup_disk_pct: number;
  cleanup_build_cache_hours: number;
}

/** Queues one automatic cleanup per server that allows it and has none waiting. Returns the servers queued. */
export async function scheduleDockerCleanups(ctx: Ctx): Promise<number[]> {
  const servers = (await ctx.db.query(
    `SELECT id FROM servers s WHERE cleanup_enabled AND status <> 'disabled'
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.kind='docker-cleanup' AND o.status IN ('queued','running') AND (o.payload->>'serverId')::int = s.id)
      ORDER BY id`)).rows;
  const queued: number[] = [];
  for (const s of servers) {
    // Remote servers whose agent is offline are skipped: the next hour tries again.
    const row = (await ctx.db.query(`SELECT is_local FROM servers WHERE id=$1`, [s.id])).rows[0];
    if (!row.is_local && !ctx.hub.online(s.id)) continue;
    await ctx.db.query(`INSERT INTO operations (environment_id, kind, payload, requested_by) VALUES (NULL,'docker-cleanup',$1,NULL)`,
      [JSON.stringify({ serverId: s.id, manual: false })]);
    queued.push(s.id);
  }
  return queued;
}

/** Runs one queued cleanup on its server and records the result on the server and the operation. */
export async function runDockerCleanup(ctx: Ctx, op: { id: number; requested_by: number | null; payload: { serverId: number; manual?: boolean } }) {
  const s = (await ctx.db.query(`SELECT id, name, is_local, cleanup_disk_pct, cleanup_build_cache_hours FROM servers WHERE id=$1`, [op.payload.serverId])).rows[0] as
    (ServerRef & { cleanup_disk_pct: number; cleanup_build_cache_hours: number }) | undefined;
  if (!s) throw new Error(t('server removed'));
  if (!s.is_local && !ctx.hub.online(s.id)) throw new Error(t("This server's agent is not connected"));
  const r = await agentOfServer(ctx, s).dockerCleanup(op.payload.manual ? 0 : s.cleanup_disk_pct, s.cleanup_build_cache_hours);
  const result = { ...r, at: new Date().toISOString(), manual: !!op.payload.manual };
  await ctx.db.query(`UPDATE servers SET last_cleanup=$2 WHERE id=$1`, [s.id, JSON.stringify(result)]);
  await ctx.db.query(`UPDATE operations SET payload = payload || $2::jsonb WHERE id=$1`, [op.id, JSON.stringify({ result })]);
  if (!r.skipped) {
    await audit(ctx.db, { actorId: op.requested_by, action: 'server.docker_cleanup', details: { server: s.name, reclaimedMb: r.reclaimedMb, diskPctBefore: r.diskPctBefore, diskPctAfter: r.diskPctAfter } });
  }
  return result;
}

/** The server's Navirack volumes, each marked orphan when it names an environment the panel does not know. */
export async function volumesOf(ctx: Ctx, s: ServerRef) {
  const vols = await agentOfServer(ctx, s).dockerVolumes();
  const slugs = [...new Set(vols.map((v) => v.env).filter(Boolean))];
  const known = new Set<string>(slugs.length
    ? (await ctx.db.query(`SELECT slug FROM environments WHERE slug = ANY($1) UNION SELECT slug FROM service_instances WHERE slug = ANY($1)`, [slugs])).rows.map((r: any) => r.slug)
    : []);
  // A volume without an environment label (services, the panel's own) is never offered for removal.
  return vols.map((v) => ({ ...v, orphan: !!v.env && !v.inUse && !known.has(v.env) }));
}
