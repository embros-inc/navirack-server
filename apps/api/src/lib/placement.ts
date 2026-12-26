/**
 * Where a new environment goes. All environments of a site stay on the same server (copies between
 * environments and their backups work on local volumes). Otherwise: the active server with the most
 * memory left, judged on what the plans of the environments already there reserve; ties go to the
 * server with fewer environments, then to the local one.
 */
import { t } from './i18n.js';
import type { Queryable } from '../db/index.js';
export interface ServerLoad {
  id: number; name: string; is_local: boolean; status: 'active' | 'draining' | 'disabled';
  capacity_sites: number | null; capacity_memory_mb: number | null;
  sites: number; memory_mb: number; agent_ok: boolean;
}

export function placeEnvironment(servers: ServerLoad[], needMemoryMb: number, siteServerId: number | null): { serverId: number } | { error: string } {
  if (siteServerId != null) {
    const s = servers.find((x) => x.id === siteServerId);
    if (s && s.status !== 'disabled') return { serverId: s.id };
  }
  const fits = servers.filter((s) => s.status === 'active' && s.agent_ok
    && (s.capacity_sites == null || s.sites < s.capacity_sites)
    && (s.capacity_memory_mb == null || s.memory_mb + needMemoryMb <= s.capacity_memory_mb));
  if (!fits.length) return { error: t('No server available: capacity reached everywhere (add a server or raise a capacity)') };
  const free = (s: ServerLoad) => (s.capacity_memory_mb == null ? Number.MAX_SAFE_INTEGER : s.capacity_memory_mb - s.memory_mb);
  fits.sort((a, b) => free(b) - free(a) || a.sites - b.sites || Number(b.is_local) - Number(a.is_local) || a.id - b.id);
  return { serverId: fits[0].id };
}

/**
 * Single way to record where an environment runs. Today an environment has one placement, the primary, and
 * environments.server_id mirrors it (both are written here, in the caller's transaction). Replicas and standbys
 * of the high-availability module will be added beside it without changing this call for one-server sites.
 */
export async function setPrimaryPlacement(q: Queryable, environmentId: number, serverId: number): Promise<void> {
  await q.query(`DELETE FROM environment_placements WHERE environment_id=$1 AND role='primary' AND server_id<>$2`, [environmentId, serverId]);
  await q.query(
    `INSERT INTO environment_placements (environment_id, server_id, role) VALUES ($1,$2,'primary')
       ON CONFLICT (environment_id, server_id) DO UPDATE SET role='primary'`, [environmentId, serverId]);
  await q.query(`UPDATE environments SET server_id=$2 WHERE id=$1 AND server_id IS DISTINCT FROM $2`, [environmentId, serverId]);
}

/**
 * Adds a replica (takes traffic) or a standby (takes over when the primary fails) of an environment on another server.
 * Refused while the high-availability switch is off, so a one-server install can never get a second placement by mistake.
 * The caller passes the switch (services/ha.ts) and runs this in its transaction.
 */
export async function addSecondaryPlacement(q: Queryable, environmentId: number, serverId: number, role: 'replica' | 'standby', haOn: boolean): Promise<void> {
  if (!haOn) throw new Error(t('High availability is turned off on this server'));
  if ((await primaryServerId(q, environmentId)) === serverId) throw new Error(t('This server already runs the environment as its primary'));
  await q.query(
    `INSERT INTO environment_placements (environment_id, server_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (environment_id, server_id) DO UPDATE SET role=EXCLUDED.role`, [environmentId, serverId, role]);
}

/** Single way to read the server an environment runs on (its primary placement, else the legacy column). */
export async function primaryServerId(q: Queryable, environmentId: number): Promise<number | null> {
  const r = (await q.query<{ server_id: number | null }>(
    `SELECT COALESCE(p.server_id, e.server_id) AS server_id FROM environments e
       LEFT JOIN environment_placements p ON p.environment_id=e.id AND p.role='primary' WHERE e.id=$1`, [environmentId])).rows[0];
  return r?.server_id ?? null;
}

/** SQL join giving the server of environment alias `e` as alias `s`, for queries that need server columns. */
export const PRIMARY_SERVER_JOIN = `LEFT JOIN environment_placements pp ON pp.environment_id=e.id AND pp.role='primary'
  JOIN servers s ON s.id=COALESCE(pp.server_id, e.server_id)`;
