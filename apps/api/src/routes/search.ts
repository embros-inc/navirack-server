/**
 * Quick search behind Ctrl+K: sites, environments and their domains, services, mail, DNS zones and, for the team,
 * servers, customers and people. Every kind follows the same visibility rules as its own list page, so the search never
 * reveals a name its page would hide (docs/adr/0016-quick-search.md).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, notPrivateSql } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

export type SearchKind = 'site' | 'environment' | 'domain' | 'service' | 'mail' | 'mailbox' | 'dns' | 'server' | 'client' | 'user';
export interface SearchHit { kind: SearchKind; id: number; label: string; hint: string | null; to: string }

/** At most this many hits of each kind, so that one crowded kind never hides the others. */
const PER_KIND = 6;

/** LIKE pattern matching the text anywhere, with the wildcards of the query taken literally. */
export const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function registerSearch(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/search', async (req) => {
    const a = me(req);
    const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query ?? {});
    const like = likePattern(q);
    const staff = isStaff(a);
    const owner = !staff && a.clientRole === 'owner';
    const hits: SearchHit[] = [];
    const run = async (sql: string, params: unknown[], map: (r: any) => SearchHit) => {
      for (const r of (await db.query(`${sql} LIMIT ${PER_KIND}`, params)).rows) hits.push(map(r));
    };

    // Sites the person can open: the team sees every non-private customer, an owner its account, a collaborator its sites.
    const siteScope = staff ? `${notPrivateSql('s.client_id')}`
      : owner ? `s.client_id = $2`
      : `EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id = s.id AND sp.user_id = $2)`;
    const scopeParam = staff ? [] : [owner ? a.clientId : a.id];

    await run(`SELECT s.id, s.name, c.name AS client FROM sites s JOIN clients c ON c.id = s.client_id
                WHERE ${siteScope} AND s.name ILIKE $1 ORDER BY s.name`, [like, ...scopeParam],
      (r) => ({ kind: 'site', id: r.id, label: r.name, hint: staff ? r.client : null, to: `/sites/${r.id}` }));
    await run(`SELECT e.id, e.name, s.name AS site, e.domains->>0 AS domain FROM environments e JOIN sites s ON s.id = e.site_id
                WHERE ${siteScope} AND e.name ILIKE $1 AND s.name NOT ILIKE $1 ORDER BY s.name, e.id`, [like, ...scopeParam],
      (r) => ({ kind: 'environment', id: r.id, label: `${r.site} › ${r.name}`, hint: r.domain ?? null, to: `/environments/${r.id}` }));
    await run(`SELECT e.id, d.name AS domain, s.name AS site, e.name AS env
                 FROM environments e JOIN sites s ON s.id = e.site_id, jsonb_array_elements_text(e.domains) AS d(name)
                WHERE ${siteScope} AND d.name ILIKE $1 ORDER BY length(d.name), d.name`, [like, ...scopeParam],
      (r) => ({ kind: 'domain', id: r.id, label: r.domain, hint: `${r.site} › ${r.env}`, to: `/environments/${r.id}/domains` }));

    // Services: same rule as the Services page (the customer's own and those opened to the whole server).
    await run(`SELECT i.id, i.name, i.template_id FROM service_instances i
                WHERE i.status <> 'removed' AND i.name ILIKE $1 AND ${staff ? notPrivateSql('i.client_id') : `(i.client_id = $2 OR i.scope = 'server')`}
                ORDER BY i.name`, staff ? [like] : [like, a.clientId ?? 0],
      (r) => ({ kind: 'service', id: r.id, label: r.name, hint: r.template_id ?? null, to: `/services/${r.id}` }));

    // Mail: the team, the account owner and the members given mail access.
    if (staff || owner || a.mailAccess) {
      const mailScope = staff ? notPrivateSql('d.client_id') : 'd.client_id = $2';
      const mailParams = staff ? [like] : [like, a.clientId ?? 0];
      await run(`SELECT d.id, d.domain FROM mail_domains d WHERE ${mailScope} AND d.domain ILIKE $1 ORDER BY d.domain`, mailParams,
        (r) => ({ kind: 'mail', id: r.id, label: r.domain, hint: null, to: `/mail/${r.id}` }));
      await run(`SELECT m.id, m.address, m.display_name, d.id AS domain_id FROM mailboxes m JOIN mail_domains d ON d.id = m.domain_id
                  WHERE ${mailScope} AND (m.address ILIKE $1 OR m.display_name ILIKE $1) ORDER BY m.address`, mailParams,
        (r) => ({ kind: 'mailbox', id: r.id, label: r.address, hint: r.display_name || null, to: `/mail/${r.domain_id}` }));
    }

    // DNS zones: the team and the account owner (as on the DNS page).
    if (staff || owner) {
      await run(`SELECT z.id, z.name FROM dns_zones z WHERE ${staff ? `(z.client_id IS NULL OR ${notPrivateSql('z.client_id')})` : 'z.client_id = $2'} AND z.name ILIKE $1 ORDER BY z.name`,
        staff ? [like] : [like, a.clientId ?? 0],
        (r) => ({ kind: 'dns', id: r.id, label: r.name, hint: null, to: `/dns/${r.id}` }));
    }

    if (staff) {
      await run(`SELECT id, name, status FROM servers WHERE name ILIKE $1 ORDER BY name`, [like],
        (r) => ({ kind: 'server', id: r.id, label: r.name, hint: r.status === 'active' ? null : r.status, to: `/servers/${r.id}` }));
      await run(`SELECT c.id, c.name, c.slug FROM clients c WHERE NOT c.private AND (c.name ILIKE $1 OR c.slug ILIKE $1) ORDER BY c.name`, [like],
        (r) => ({ kind: 'client', id: r.id, label: r.name, hint: r.slug, to: `/clients/${r.id}` }));
      await run(`SELECT u.id, u.name, u.email, u.client_id FROM users u LEFT JOIN clients c ON c.id = u.client_id
                  WHERE (u.client_id IS NULL OR NOT c.private) AND (u.name ILIKE $1 OR u.email ILIKE $1) ORDER BY u.name`, [like],
        (r) => ({ kind: 'user', id: r.id, label: r.name, hint: r.email, to: r.client_id ? `/clients/${r.client_id}` : '/team' }));
    }
    return { results: hits };
  });
}
