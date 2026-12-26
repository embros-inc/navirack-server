/**
 * What every deployment gets on top of its own settings:
 * - magic variables: NAVIRACK_URL, NAVIRACK_DOMAIN, NAVIRACK_ENVIRONMENT, NAVIRACK_SITE, NAVIRACK_COMMIT, never over a
 *   variable the user set (their value wins);
 * - the provisional address of a new environment: <slug>.<preview domain> when the host set a wildcard domain pointing
 *   to its servers (navirack_meta preview_domain), reachable and with a certificate at once; else <slug>.preview.localhost.
 *   A module may give a customer its reseller's own wildcard domain instead (setPreviewDomainResolver).
 */
import type { Queryable } from '../db/index.js';

export const PREVIEW_META_KEY = 'preview_domain';
export const PREVIEW_DOMAIN_RE = /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export async function previewDomain(db: Queryable): Promise<string | null> {
  return (await db.query<{ value: string }>(`SELECT value FROM navirack_meta WHERE key=$1`, [PREVIEW_META_KEY])).rows[0]?.value || null;
}

export async function setPreviewDomain(db: Queryable, domain: string | null): Promise<void> {
  if (!domain) { await db.query(`DELETE FROM navirack_meta WHERE key=$1`, [PREVIEW_META_KEY]); return; }
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [PREVIEW_META_KEY, domain]);
}

type PreviewFor = (q: Queryable, clientId: number) => Promise<string | null>;
let previewFor: PreviewFor | null = null;
/** Hook for the hosting providers module: a reseller's own wildcard domain for its customers' provisional addresses. */
export function setPreviewDomainResolver(fn: PreviewFor | null) { previewFor = fn; }

/** clientId: the customer the environment belongs to (their reseller's domain wins over the platform's). */
export async function provisionalAddress(db: Queryable, slug: string, clientId?: number | null): Promise<string> {
  const own = clientId != null && previewFor ? await previewFor(db, clientId).catch(() => null) : null;
  const d = own && PREVIEW_DOMAIN_RE.test(own) ? own : await previewDomain(db);
  return d ? `${slug}.${d}` : `${slug}.preview.localhost`;
}

export function magicVariables(env: { slug: string; name: string; site_slug?: string | null; domains?: string[] | null }, commit: string | null): Record<string, string> {
  const domain = env.domains?.[0] ?? '';
  const out: Record<string, string> = { NAVIRACK_ENVIRONMENT: env.name, NAVIRACK_DOMAIN: domain, NAVIRACK_URL: domain ? `https://${domain}` : '' };
  if (env.site_slug) out.NAVIRACK_SITE = env.site_slug;
  if (commit) out.NAVIRACK_COMMIT = commit;
  return out;
}

/** Adds the magic variables the user did not set themselves. */
export function withMagic(vars: Record<string, string>, magic: Record<string, string>): Record<string, string> {
  const out = { ...vars };
  for (const [k, v] of Object.entries(magic)) if (!(k in out)) out[k] = v;
  return out;
}
