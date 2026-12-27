/**
 * The names this panel answers for: the platform's own hosts (panel, mail, webmail…), the domains of the sites and of the
 * applications. `zoneClient`: for a customer's zone, only that customer's names besides the platform's.
 */
import type { Queryable } from '../db/index.js';
import { reservedHosts } from '../lib/domain-claims.js';

export async function servedNames(q: Queryable, publicUrl: string, zoneClient: number | null = null): Promise<string[]> {
  const rows = (await q.query(
    `SELECT jsonb_array_elements_text(e.domains) AS d FROM environments e JOIN sites s ON s.id=e.site_id WHERE $1::int IS NULL OR s.client_id=$1
     UNION SELECT domain FROM service_instances WHERE domain IS NOT NULL AND ($1::int IS NULL OR client_id=$1)`, [zoneClient])).rows;
  return [...new Set([...reservedHosts(publicUrl), ...rows.map((r: any) => (r.d as string).toLowerCase())])];
}
