/**
 * Quick search behind Ctrl+K: sites, environments and their domains, services, mail, DNS zones and, for the team,
 * servers, customers and people. Every kind follows the same visibility rules as its own list page, so the search never
 * reveals a name its page would hide (docs/adr/0016-quick-search.md).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, notPrivateSql, reachedServiceSql } from '../app-context.js';
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

export type SearchKind = 'site' | 'environment' | 'domain' | 'service' | 'mail' | 'mailbox' | 'dns' | 'server' | 'client' | 'user';
export interface SearchHit { kind: SearchKind; id: number; label: string; hint: string | null; to: string }

/** At most this many hits of each kind, so that one crowded kind never hides the others. */
const PER_KIND = 6;

/** LIKE pattern matching the text anywhere, with the wildcards of the query taken literally. */
export const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Accents and case set aside, in JavaScript and in SQL alike (no extension needed: PGlite and PostgreSQL). */
const ACCENTED = 'àâäáãåāçćčéèêëēęěíìîïīñńóòôöõøōśšúùûüūýÿžźż';
const PLAIN = 'aaaaaaa' + 'ccc' + 'eeeeeee' + 'iiiii' + 'nn' + 'ooooooo' + 'ss' + 'uuuuu' + 'yy' + 'zzz';
export const foldText = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export const foldSql = (expr: string) => `translate(lower(${expr}), '${ACCENTED}', '${PLAIN}')`;

/** The words of the query (at most 6), folded: each one must appear somewhere in what a hit is searched on. */
export function queryWords(q: string): string[] {
  return [...new Set(foldText(q).split(/\s+/).filter(Boolean))].slice(0, 6);
}

export function registerSearch(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/search', async (req) => {
    const a = me(req);
    const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query ?? {});
    const words = queryWords(q);
    const staff = isStaff(a);
    const owner = !staff && a.clientRole === 'owner';
    const hits: SearchHit[] = [];
    /**
     * Runs one kind. `sql` holds $MATCH where the words are matched, and may use $SCOPE for the person's scope value;
     * `hay` lists the columns searched. Every word must appear in one of them, so « vitrine prod » finds the
     * environment « production » of « Site vitrine », and « elegance » finds « Élégance ».
     */
    const run = async (sql: string, hay: string[], scope: unknown, map: (r: any) => SearchHit) => {
      const params: unknown[] = words.map(likePattern);
      const text = hay.map((h) => foldSql(`COALESCE(${h}, '')`)).join(` || ' ' || `);
      let full = sql.replace('$MATCH', `(${words.map((_, i) => `${text} LIKE $${i + 1}`).join(' AND ')})`);
      if (full.includes('$SCOPE')) { params.push(scope); full = full.replaceAll('$SCOPE', `$${params.length}`); }
      for (const r of (await db.query(`${full} LIMIT ${PER_KIND}`, params)).rows) hits.push(map(r));
    };
    /** Every word in the site's name alone: the site's own hit already covers it. */
    const onlySite = `(${words.map((_, i) => `${foldSql('s.name')} LIKE $${i + 1}`).join(' AND ')})`;

    // Sites the person can open: the team sees every non-private customer, an owner its account, a collaborator its sites.
    const siteScope = staff ? `${notPrivateSql('s.client_id')}`
      : owner ? `s.client_id = $SCOPE`
      : `EXISTS (SELECT 1 FROM site_permissions sp WHERE sp.site_id = s.id AND sp.user_id = $SCOPE)`;
    const scopeValue = staff ? null : owner ? a.clientId : a.id;

    await run(`SELECT s.id, s.name, c.name AS client FROM sites s JOIN clients c ON c.id = s.client_id
                WHERE ${siteScope} AND $MATCH ORDER BY s.name`, ['s.name'], scopeValue,
      (r) => ({ kind: 'site', id: r.id, label: r.name, hint: staff ? r.client : null, to: `/sites/${r.id}` }));
    await run(`SELECT e.id, e.name, s.name AS site, e.domains->>0 AS domain FROM environments e JOIN sites s ON s.id = e.site_id
                WHERE ${siteScope} AND $MATCH AND NOT ${onlySite} ORDER BY s.name, e.id`, ['s.name', 'e.name'], scopeValue,
      (r) => ({ kind: 'environment', id: r.id, label: `${r.site} › ${r.name}`, hint: r.domain ?? null, to: `/environments/${r.id}` }));
    await run(`SELECT e.id, d.name AS domain, s.name AS site, e.name AS env
                 FROM environments e JOIN sites s ON s.id = e.site_id, jsonb_array_elements_text(e.domains) AS d(name)
                WHERE ${siteScope} AND $MATCH ORDER BY length(d.name), d.name`, ['d.name'], scopeValue,
      (r) => ({ kind: 'domain', id: r.id, label: r.domain, hint: `${r.site} › ${r.env}`, to: `/environments/${r.id}/domains` }));

    // Services: same rule as the Services page (the customer's own and those opened to its account; for a collaborator, those of its sites).
    await run(`SELECT i.id, i.name, i.template_id FROM service_instances i
                WHERE i.status <> 'removed' AND $MATCH AND ${staff ? notPrivateSql('i.client_id') : !owner ? reachedServiceSql('$SCOPE') : `(i.client_id = $SCOPE OR (i.scope = 'server' AND $SCOPE = ANY(i.shared_clients)))`}
                ORDER BY i.name`, ['i.name'], staff || owner ? a.clientId ?? 0 : a.id,
      (r) => ({ kind: 'service', id: r.id, label: r.name, hint: r.template_id ?? null, to: `/services/${r.id}` }));

    // Mail: the team, the account owner and the members given mail access.
    if (staff || owner || a.mailAccess) {
      const mailScope = staff ? notPrivateSql('d.client_id') : 'd.client_id = $SCOPE';
      await run(`SELECT d.id, d.domain FROM mail_domains d WHERE ${mailScope} AND $MATCH ORDER BY d.domain`, ['d.domain'], a.clientId ?? 0,
        (r) => ({ kind: 'mail', id: r.id, label: r.domain, hint: null, to: `/mail/${r.id}` }));
      await run(`SELECT m.id, m.address, m.display_name, d.id AS domain_id FROM mailboxes m JOIN mail_domains d ON d.id = m.domain_id
                  WHERE ${mailScope} AND $MATCH ORDER BY m.address`, ['m.address', 'm.display_name'], a.clientId ?? 0,
        (r) => ({ kind: 'mailbox', id: r.id, label: r.address, hint: r.display_name || null, to: `/mail/${r.domain_id}` }));
    }

    // DNS zones: the team and the account owner (as on the DNS page).
    if (staff || owner) {
      await run(`SELECT z.id, z.name FROM dns_zones z WHERE ${staff ? `(z.client_id IS NULL OR ${notPrivateSql('z.client_id')})` : 'z.client_id = $SCOPE'} AND $MATCH ORDER BY z.name`,
        ['z.name'], a.clientId ?? 0,
        (r) => ({ kind: 'dns', id: r.id, label: r.name, hint: null, to: `/dns/${r.id}` }));
    }

    if (staff) {
      await run(`SELECT id, name, status FROM servers WHERE $MATCH ORDER BY name`, ['name'], null,
        (r) => ({ kind: 'server', id: r.id, label: r.name, hint: r.status === 'active' ? null : r.status, to: `/servers/${r.id}` }));
      await run(`SELECT c.id, c.name, c.slug FROM clients c WHERE NOT c.private AND $MATCH ORDER BY c.name`, ['c.name', 'c.slug'], null,
        (r) => ({ kind: 'client', id: r.id, label: r.name, hint: r.slug, to: `/clients/${r.id}` }));
      await run(`SELECT u.id, u.name, u.email, u.client_id FROM users u LEFT JOIN clients c ON c.id = u.client_id
                  WHERE (u.client_id IS NULL OR NOT c.private) AND $MATCH ORDER BY u.name`, ['u.name', 'u.email'], null,
        (r) => ({ kind: 'user', id: r.id, label: r.name, hint: r.email, to: r.client_id ? `/clients/${r.client_id}` : '/team' }));
    }
    return { results: hits };
  });
}
