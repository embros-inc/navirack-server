/**
 * What the platform offers from the applications catalogue (docs/adr/0017-application-sheets-and-licences.md).
 *
 * - An application can be **hidden** from customers (the team still sees and installs it).
 * - An application whose licence forbids selling it as a managed service (`resale: false`: n8n and NocoDB under the
 *   Sustainable Use License…) is installed by the team only, until the superadmin confirms that the platform's own
 *   licence allows offering it to customers (an embed or enterprise licence). The confirmation is kept with who and when.
 */
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import type { CatalogEntry } from './service-catalog.js';

const KEY = 'catalog-policy';
export const catalogPolicySchema = z.object({
  hidden: z.array(z.string().max(60)).max(500).default([]),
  offered: z.record(z.string().max(60), z.object({ by: z.number().int(), at: z.string().max(40) })).default({}),
}).strict();
export type CatalogPolicy = z.infer<typeof catalogPolicySchema>;

export async function readCatalogPolicy(q: Queryable): Promise<CatalogPolicy> {
  const v = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1`, [KEY])).rows[0]?.value;
  const r = catalogPolicySchema.safeParse(v ? (typeof v === 'string' ? JSON.parse(v) : v) : {});
  return r.success ? r.data : { hidden: [], offered: {} };
}

export async function writeCatalogPolicy(q: Queryable, p: CatalogPolicy) {
  await q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [KEY, JSON.stringify(p)]);
}

type HiddenFor = (q: Queryable, clientId: number) => Promise<string[] | null>;
let hiddenFor: HiddenFor | null = null;
/**
 * Hook for the hosting providers module: applications a customer's reseller does not offer. They are hidden from that
 * customer on top of the platform's choice; a reseller can only narrow the catalogue, never widen it.
 */
export function setCatalogHiddenResolver(fn: HiddenFor | null) { hiddenFor = fn; }

/** The policy as one person sees it: the platform's, plus what their reseller hides (customers only). */
export async function catalogPolicyFor(q: Queryable, clientId: number | null): Promise<CatalogPolicy> {
  const p = await readCatalogPolicy(q);
  if (clientId == null || !hiddenFor) return p;
  const more = await hiddenFor(q, clientId).catch(() => null);
  return more?.length ? { ...p, hidden: [...new Set([...p.hidden, ...more])] } : p;
}

export type Availability = 'ok' | 'hidden' | 'licence';
/** Whether this person may install the application: the team always, a customer when it is offered and its licence allows. */
export function availability(entry: Pick<CatalogEntry, 'id' | 'resale'>, staff: boolean, policy: CatalogPolicy): Availability {
  if (staff) return 'ok';
  if (policy.hidden.includes(entry.id)) return 'hidden';
  if (!entry.resale && !policy.offered[entry.id]) return 'licence';
  return 'ok';
}
