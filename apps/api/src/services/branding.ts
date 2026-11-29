import type { Queryable } from '../db/index.js';

export interface Branding { product_name: string; logo: string | null; primary_color: string | null; support_email: string | null; support_url: string | null; owner: 'default' | 'platform' | 'reseller' }

const DEFAULT: Branding = { product_name: 'GSM', logo: null, primary_color: null, support_email: null, support_url: null, owner: 'default' };
const pick = (r: any, owner: Branding['owner']): Branding => ({ product_name: r.product_name, logo: r.logo, primary_color: r.primary_color, support_email: r.support_email, support_url: r.support_url, owner });

async function platform(q: Queryable): Promise<Branding> {
  const r = (await q.query(`SELECT * FROM brandings WHERE client_id IS NULL`)).rows[0];
  return r ? pick(r, 'platform') : DEFAULT;
}

/**
 * Branding seen by a client: its reseller's (or its own when it is the reseller), else the platform's.
 * Staff and anonymous visitors see the platform's, unless the host name belongs to a reseller.
 */
export async function brandingFor(q: Queryable, clientId: number | null, host?: string): Promise<Branding> {
  if (clientId) {
    const r = (await q.query(`SELECT b.* FROM clients c JOIN brandings b ON b.client_id = CASE WHEN c.is_reseller THEN c.id ELSE c.parent_id END WHERE c.id=$1`, [clientId])).rows[0];
    if (r) return pick(r, 'reseller');
  } else if (host) {
    const h = host.toLowerCase().replace(/:\d+$/, '');
    const r = (await q.query(`SELECT * FROM brandings WHERE client_id IS NOT NULL AND $1 = ANY(hostnames)`, [h])).rows[0];
    if (r) return pick(r, 'reseller');
  }
  return platform(q);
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
