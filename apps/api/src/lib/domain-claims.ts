/**
 * Who may claim a host name on the shared proxy. Traefik sends a request to the router with the longest rule, so a
 * site whose rule names the panel's host next to a long domain of its own would outrank the panel's router and
 * serve a copy of its sign-in page on the panel's address. The same goes for a host another site or a service of
 * another customer already serves. Every place that gives an environment or a service a domain goes through here.
 */
import type { Queryable } from '../db/index.js';
import { HttpError } from './core.js';
import { t } from './i18n.js';

/** Lowercase, no scheme, path or final dot: the form stored in environments.domains and service_instances.domain. */
export function normalizeHost(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

/** Former addresses of the panel that still lead to it (`navirack domain`, NAVIRACK_FORMER_DOMAINS). */
export const formerPanelHosts = (env: NodeJS.ProcessEnv = process.env): string[] => (env.NAVIRACK_FORMER_DOMAINS ?? '').split(',').map(normalizeHost).filter(Boolean);

/**
 * Host names the platform serves itself: the panel (PUBLIC_URL) and its former addresses, the mail server and its webmail (MAIL_HOSTNAME),
 * the webmail address when set apart (MAIL_WEBMAIL_URL), and any listed in NAVIRACK_RESERVED_DOMAINS (comma separated).
 */
export function reservedHosts(publicUrl: string, env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>();
  const add = (v: string | undefined) => { const h = v ? normalizeHost(v) : ''; if (h) out.add(h); };
  try { add(new URL(publicUrl).hostname); } catch { /* not a URL: nothing to reserve */ }
  if (env.MAIL_HOSTNAME) { add(env.MAIL_HOSTNAME); add(`webmail.${env.MAIL_HOSTNAME}`); }
  if (env.MAIL_WEBMAIL_URL) { try { add(new URL(env.MAIL_WEBMAIL_URL).hostname); } catch { /* ignored */ } }
  for (const d of (env.NAVIRACK_RESERVED_DOMAINS ?? '').split(',')) add(d);
  for (const d of formerPanelHosts(env)) add(d);
  return out;
}

/**
 * Throws unless every domain is free for this environment or service: not one of the platform's own hosts (422),
 * not served by another environment (409), not the domain of another service still in place (409).
 */
export async function assertDomainsFree(q: Queryable, publicUrl: string, domains: string[], except: { environmentId?: number | null; serviceId?: number | null } = {}) {
  const list = [...new Set(domains.map(normalizeHost))];
  if (!list.length) return;
  const reserved = reservedHosts(publicUrl);
  const own = list.filter((d) => reserved.has(d));
  if (own.length) throw new HttpError(422, t('Reserved for the platform itself: {value}', { value: own.join(', ') }));
  const sites = (await q.query(
    `SELECT DISTINCT d AS domain FROM environments e, jsonb_array_elements_text(e.domains) d WHERE e.id <> $1 AND lower(d) = ANY($2::text[])`,
    [except.environmentId ?? 0, list])).rows.map((r: any) => r.domain);
  if (sites.length) throw new HttpError(409, t('Already used by another site: {value}', { value: sites.join(', ') }));
  const services = (await q.query(
    `SELECT id FROM service_instances WHERE status <> 'removed' AND id <> $1 AND (lower(domain) = ANY($2::text[]) OR held_domains && $2::text[])`,
    [except.serviceId ?? 0, list])).rows;
  if (services.length) throw new HttpError(409, t('This domain is already used by another service'));
}

/** Among these domains, the ones assertDomainsFree would refuse. */
export async function domainsInUse(q: Queryable, publicUrl: string, domains: string[]): Promise<Set<string>> {
  const list = [...new Set(domains.map(normalizeHost))];
  if (!list.length) return new Set();
  const reserved = reservedHosts(publicUrl);
  const rows = (await q.query(
    `SELECT lower(d) AS domain FROM environments e, jsonb_array_elements_text(e.domains) d WHERE lower(d) = ANY($1::text[])
     UNION SELECT lower(d) FROM service_instances, unnest(array_append(held_domains, domain)) d WHERE status <> 'removed' AND lower(d) = ANY($1::text[])`, [list])).rows;
  return new Set([...list.filter((d) => reserved.has(d)), ...rows.map((r: { domain: string }) => r.domain)]);
}

/** Every name served here by something else than this environment. */
export async function domainsOfOthers(q: Queryable, publicUrl: string, environmentId: number): Promise<string[]> {
  const rows = (await q.query(
    `SELECT lower(d) AS domain FROM environments e, jsonb_array_elements_text(e.domains) d WHERE e.id <> $1
     UNION SELECT lower(domain) FROM service_instances WHERE status <> 'removed' AND domain IS NOT NULL`, [environmentId])).rows;
  return [...new Set([...reservedHosts(publicUrl), ...rows.map((r: { domain: string }) => r.domain)])];
}

export interface DomainConflict { domain: string; reason: 'reserved' | 'shared'; environments: number[]; services: number[] }

/**
 * Domains recorded before these checks existed that break them: a platform host on a site or service, or a host
 * served by more than one environment or service. The security advisor lists them and the panel logs them at start.
 */
export async function domainConflicts(q: Queryable, publicUrl: string): Promise<DomainConflict[]> {
  const reserved = reservedHosts(publicUrl);
  const rows = (await q.query(
    `SELECT lower(d) AS domain, 'env' AS kind, e.id FROM environments e, jsonb_array_elements_text(e.domains) d
     UNION ALL
     SELECT lower(domain), 'svc', id FROM service_instances WHERE status <> 'removed' AND domain IS NOT NULL`)).rows;
  const by = new Map<string, { environments: number[]; services: number[] }>();
  for (const r of rows as { domain: string; kind: string; id: number }[]) {
    const x = by.get(r.domain) ?? { environments: [], services: [] };
    (r.kind === 'env' ? x.environments : x.services).push(Number(r.id));
    by.set(r.domain, x);
  }
  const out: DomainConflict[] = [];
  for (const [domain, x] of by) {
    if (reserved.has(domain)) out.push({ domain, reason: 'reserved', ...x });
    else if (x.environments.length + x.services.length > 1) out.push({ domain, reason: 'shared', ...x });
  }
  return out.sort((a, b) => a.domain.localeCompare(b.domain));
}
