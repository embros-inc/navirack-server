/** The names this panel answers for: its own address, the domains of the sites and of the applications. */
import type { Queryable } from '../db/index.js';

export async function servedNames(q: Queryable, publicUrl: string): Promise<string[]> {
  const rows = (await q.query(`SELECT jsonb_array_elements_text(domains) AS d FROM environments UNION SELECT domain FROM service_instances WHERE domain IS NOT NULL`)).rows;
  let panel: string[] = [];
  try { panel = [new URL(publicUrl).hostname]; } catch { /* no address yet */ }
  return [...new Set([...panel, ...rows.map((r: any) => r.d as string)].map((d) => d.toLowerCase()))];
}
