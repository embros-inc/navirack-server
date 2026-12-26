/**
 * What is installed on the servers, in one list: catalogue runtimes that environments use (PHP 8.4, Node 24…), services
 * from the catalogue (PostgreSQL, Valkey…), and software declared with a navirack-software.yaml definition. Each row
 * says its scope (whole server, one client, one application) and who uses it. Read-only: nothing here installs or
 * removes anything (docs/adr/0004-software-model.md).
 */
import type { Queryable } from '../db/index.js';
import { branchViews, type Pack } from '../packs.js';
import type { Offer, SoftwareScope } from '../lib/software.js';
import { PRIMARY_SERVER_JOIN } from '../lib/placement.js';

export type InventorySource = 'catalog' | 'service' | 'declared';
export interface InventoryUser { environment_id: number; site_id: number; site: string; environment: string; client_id: number }
export interface InventoryRow {
  key: string;
  source: InventorySource;
  name: string;
  label: string;
  version: string;
  family: string;
  scope: SoftwareScope;
  server_id: number;
  server_name: string;
  client_id: number | null;
  environment_id: number | null;
  used_by: InventoryUser[];
  /** Catalogue runtimes: managed, legacy, eol or candidate (packs.ts branch lifecycle). Others: their own status. */
  status: string;
  /** Declared software only. */
  id?: number;
  /** A version some application still uses is never removed (versions-runtime rule). */
  removable: boolean;
}

const SERVICE_FAMILY: Record<string, string> = { database: 'database', cache: 'cache' };
const imageTag = (image: unknown) => {
  const s = String(image ?? '');
  const tag = s.split('@')[0].split('/').pop()!.split(':')[1];
  return tag ? tag.replace(/-.*$/, '') : 'latest';
};

/** The whole inventory, optionally for one server. Visibility is applied by the caller (route). */
export async function softwareInventory(db: Queryable, packs: Map<string, Pack>, serverId?: number): Promise<InventoryRow[]> {
  const rows: InventoryRow[] = [];
  const byServer = serverId != null ? ' AND s.id = $1' : '';
  const args = serverId != null ? [serverId] : [];

  // 1. Catalogue runtimes: one row per server, pack and branch, used by every environment that runs it.
  const envs = (await db.query(
    `SELECT e.id AS environment_id, e.name AS environment, e.runtime_branch, si.runtime_pack, si.id AS site_id, si.name AS site, si.client_id, s.id AS server_id, s.name AS server_name
       FROM environments e JOIN sites si ON si.id = e.site_id ${PRIMARY_SERVER_JOIN}
      WHERE e.runtime_branch IS NOT NULL${byServer} ORDER BY si.name, e.id`, args)).rows;
  const runtimes = new Map<string, InventoryRow>();
  for (const e of envs) {
    const pack = packs.get(e.runtime_pack);
    const key = `catalog:${e.server_id}:${e.runtime_pack}:${e.runtime_branch}`;
    let row = runtimes.get(key);
    if (!row) {
      const branch = pack ? branchViews(pack).find((b) => b.branch === e.runtime_branch) : undefined;
      row = {
        key, source: 'catalog', name: e.runtime_pack, label: pack?.name ?? e.runtime_pack, version: branch?.latest_patch ?? e.runtime_branch,
        family: e.runtime_pack === 'static' ? 'service' : 'language', scope: 'server', server_id: e.server_id, server_name: e.server_name,
        client_id: null, environment_id: null, used_by: [], status: branch?.status ?? 'eol', removable: false,
      };
      runtimes.set(key, row);
    }
    row.used_by.push({ environment_id: e.environment_id, site_id: e.site_id, site: e.site, environment: e.environment, client_id: e.client_id });
  }
  rows.push(...runtimes.values());

  // 2. Services from the catalogue or imported images, with the sites connected to them.
  const services = (await db.query(
    `SELECT i.id, i.name, i.template_id, i.template, i.scope, i.client_id, i.environment_id, i.status, s.id AS server_id, s.name AS server_name
       FROM service_instances i JOIN servers s ON s.id = i.server_id WHERE i.status <> 'removed'${byServer} ORDER BY i.name, i.id`, args)).rows;
  const connections = services.length ? (await db.query(
    `SELECT c.instance_id, e.id AS environment_id, e.name AS environment, si.id AS site_id, si.name AS site, si.client_id
       FROM service_connections c JOIN environments e ON e.id = c.environment_id JOIN sites si ON si.id = e.site_id WHERE c.instance_id = ANY($1)`,
    [services.map((x: any) => x.id)])).rows : [];
  for (const i of services) {
    const template = i.template ?? {};
    const used_by = connections.filter((c: any) => c.instance_id === i.id).map(({ instance_id: _, ...u }: any) => u);
    rows.push({
      key: `service:${i.id}`, source: 'service', name: i.template_id ?? 'image', label: i.name, version: imageTag(template.containers?.[0]?.image),
      family: SERVICE_FAMILY[template.category] ?? 'service', scope: i.scope === 'environment' ? 'app' : i.scope, server_id: i.server_id, server_name: i.server_name,
      client_id: i.client_id, environment_id: i.environment_id, used_by, status: i.status, removable: used_by.length === 0,
    });
  }

  // 3. Declared software (navirack-software.yaml).
  const declared = (await db.query(
    `SELECT d.*, s.name AS server_name FROM software_installations d JOIN servers s ON s.id = d.server_id WHERE true${byServer} ORDER BY d.name, d.version`, args)).rows;
  for (const d of declared) {
    rows.push({
      key: `declared:${d.id}`, source: 'declared', id: d.id, name: d.name, label: d.definition?.label ?? d.name, version: d.version, family: d.family, scope: d.scope,
      server_id: d.server_id, server_name: d.server_name, client_id: d.client_id, environment_id: d.environment_id, used_by: [], status: d.status, removable: true,
    });
  }
  return rows;
}

/**
 * What an application on a server can use, for a contract check: every catalogue runtime branch the server can build
 * (with the extensions the catalogue can compile), plus the declared software visible to that application.
 */
export async function offersFor(db: Queryable, packs: Map<string, Pack>, serverId: number, scope: { clientId?: number | null; environmentId?: number | null }): Promise<Offer[]> {
  const offers: Offer[] = [];
  for (const pack of packs.values()) {
    for (const b of branchViews(pack)) {
      if (b.status !== 'managed' && b.status !== 'legacy') continue;
      offers.push({ name: pack.id, label: pack.name, version: b.latest_patch ?? b.branch, scope: 'server', extensions: pack.extensions?.installed ?? [] });
    }
  }
  const declared = (await db.query(
    `SELECT name, version, scope, definition FROM software_installations
      WHERE server_id = $1 AND status <> 'removing'
        AND (scope = 'server' OR (scope = 'client' AND client_id = $2) OR (scope = 'app' AND environment_id = $3))`,
    [serverId, scope.clientId ?? null, scope.environmentId ?? null])).rows;
  for (const d of declared) {
    offers.push({ name: d.name, version: d.version, scope: d.scope, label: d.definition?.label, provides: Object.keys(d.definition?.provides ?? {}) });
  }
  return offers;
}
