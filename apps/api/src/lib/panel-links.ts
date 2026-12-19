/**
 * Help links and custom buttons of the panel (Plesk's « custom buttons »): a host points its customers to its own
 * documentation, ticket desk or tools, from the menu or from a site's page. Stored in navirack_meta « panel-links ».
 *
 * A button's address may carry placeholders, replaced in the browser with encodeURIComponent: {site}, {site_id},
 * {environment}, {environment_id}, {domain}, {client} (the customer's short name, as in its addresses), {client_id}. Only http(s) addresses are accepted, so a button
 * can never run script in the panel. The hosting providers module may add a reseller's own links (resolver below).
 * See docs/adr/0015-brand-buttons-and-views.md.
 */
import { z } from 'zod';
import type { Queryable } from '../db/index.js';

export const LINKS_KEY = 'panel-links';
export const PLACEHOLDERS = ['site', 'site_id', 'environment', 'environment_id', 'domain', 'client', 'client_id'] as const;
const PLACES = ['menu', 'site', 'environment'] as const;
const AUDIENCES = ['everyone', 'customers', 'team'] as const;

/** An http(s) address whose only templating is {placeholder} with a known name. */
const templatedUrl = z.string().trim().max(500).superRefine((s, ctx) => {
  for (const m of s.matchAll(/\{([^}]*)\}/g)) {
    if (!(PLACEHOLDERS as readonly string[]).includes(m[1])) ctx.addIssue({ code: 'custom', message: `unknown placeholder {${m[1]}}` });
  }
  // Check the shape with every placeholder filled, so « https://{domain}/x » is accepted.
  let u: URL;
  try { u = new URL(s.replace(/\{[a-z_]+\}/g, 'x')); } catch { ctx.addIssue({ code: 'custom', message: 'invalid address' }); return; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') ctx.addIssue({ code: 'custom', message: 'only http and https addresses' });
  if (u.username || u.password) ctx.addIssue({ code: 'custom', message: 'no credentials in the address' });
});

export const linkSchema = z.object({ label: z.string().trim().min(1).max(40), url: templatedUrl }).strict();
export const buttonSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  label: z.string().trim().min(1).max(40),
  url: templatedUrl,
  place: z.enum(PLACES),
  audience: z.enum(AUDIENCES).default('everyone'),
  /** Optional icon name from the panel's set (external link by default). */
  icon: z.enum(['link', 'help', 'ticket', 'book', 'chart', 'mail', 'shield', 'tool']).default('link'),
}).strict();
export const panelLinksSchema = z.object({
  help: z.array(linkSchema).max(8).default([]),
  buttons: z.array(buttonSchema).max(20).default([]).superRefine((list, ctx) => {
    const ids = new Set<string>();
    for (const b of list) { if (ids.has(b.id)) ctx.addIssue({ code: 'custom', message: `duplicate button ${b.id}` }); ids.add(b.id); }
  }),
}).strict();
export type PanelLinks = z.infer<typeof panelLinksSchema>;
export type PanelButton = z.infer<typeof buttonSchema>;

export async function readPanelLinks(q: Queryable): Promise<PanelLinks> {
  const v = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1`, [LINKS_KEY])).rows[0]?.value;
  if (!v) return { help: [], buttons: [] };
  const r = panelLinksSchema.safeParse(typeof v === 'string' ? JSON.parse(v) : v);
  return r.success ? r.data : { help: [], buttons: [] };
}

export async function writePanelLinks(q: Queryable, links: PanelLinks) {
  await q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [LINKS_KEY, JSON.stringify(links)]);
}

type Extra = (q: Queryable, clientId: number) => Promise<Partial<PanelLinks> | null>;
let extra: Extra | null = null;
/** Hook for the hosting providers module: a reseller's own help links and buttons, shown to its customers. */
export function setPanelLinksResolver(fn: Extra | null) { extra = fn; }

/** What one person sees: the platform's links for their audience, plus their reseller's (never the team's buttons for a customer). */
export async function linksFor(q: Queryable, who: { staff: boolean; clientId: number | null }): Promise<PanelLinks> {
  const base = await readPanelLinks(q);
  const forMe = (b: PanelButton) => b.audience === 'everyone' || (b.audience === 'team') === who.staff;
  const out: PanelLinks = { help: [...base.help], buttons: base.buttons.filter(forMe) };
  if (!who.staff && who.clientId && extra) {
    try {
      const more = await extra(q, who.clientId);
      if (more) {
        const parsed = panelLinksSchema.safeParse({ help: more.help ?? [], buttons: more.buttons ?? [] });
        // A reseller's customers know only its brand: once it sets links of its own, they replace the platform's.
        if (parsed.success && (parsed.data.help.length || parsed.data.buttons.length)) {
          return { help: parsed.data.help, buttons: parsed.data.buttons.filter((b) => b.audience !== 'team') };
        }
      }
    } catch { /* a failing module never breaks the panel */ }
  }
  return out;
}
