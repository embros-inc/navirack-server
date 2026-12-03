import type { Queryable } from '../db/index.js';

export interface Branding { product_name: string; logo: string | null; primary_color: string | null; support_email: string | null; support_url: string | null; owner: 'default' | 'platform' | 'reseller' }

const DEFAULT: Branding = { product_name: 'Navirack', logo: null, primary_color: null, support_email: null, support_url: null, owner: 'default' };
type Resolver = (q: Queryable, who: { clientId: number | null; host?: string }) => Promise<Branding | null>;
let resolver: Resolver | null = null;

/**
 * Brand resolution hook. The core has no white label of its own: without an extension module everyone sees the
 * default brand. The hosting providers module installs a resolver (platform and reseller brands). Process-wide, like the
 * mail queue that uses it; reset when the app that installed it closes.
 */
export function setBrandingResolver(fn: Resolver | null) { resolver = fn; }

/** Brand seen by a client (clientId), or on a host name for anonymous visitors and staff. Never throws. */
export async function brandingFor(q: Queryable, clientId: number | null, host?: string): Promise<Branding> {
  if (!resolver) return DEFAULT;
  try {
    return (await resolver(q, { clientId, host })) ?? DEFAULT;
  } catch {
    // A failing extension must never break sign-in or mail delivery.
    return DEFAULT;
  }
}

/** Footer appended to every platform mail, in the recipient's branding. */
export async function mailFooter(q: Queryable, email: string): Promise<string> {
  const u = (await q.query(`SELECT client_id FROM users WHERE lower(email)=lower($1)`, [email])).rows[0];
  const b = await brandingFor(q, u?.client_id ?? null);
  return `\n—\n${b.product_name}${b.support_email ? ` · ${b.support_email}` : ''}${b.support_url ? ` · ${b.support_url}` : ''}\n`;
}

/** Features switched off for a client: its plan, its own restrictions, and those of its reseller. */
export async function disabledFeatures(q: Queryable, clientId: number): Promise<string[]> {
  const r = (await q.query(
    `SELECT p.disabled_features AS a, c.disabled_features AS b, pp.disabled_features AS c, pc.disabled_features AS d
       FROM clients c JOIN plans p ON p.id=c.plan_id
       LEFT JOIN clients pc ON pc.id=c.parent_id LEFT JOIN plans pp ON pp.id=pc.plan_id
      WHERE c.id=$1`, [clientId])).rows[0];
  if (!r) return [];
  return [...new Set([...(r.a ?? []), ...(r.b ?? []), ...(r.c ?? []), ...(r.d ?? [])])];
}
