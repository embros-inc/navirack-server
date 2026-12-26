/**
 * Customers brought from another Navirack (docs/adr/0028): their plan, people and, for a hosting provider, what makes a
 * reseller (quotas, plans it may offer, brand, links) with its own customers under it. A site, a mail domain or an
 * application brings its customer along; the "Customers" tab brings those that have none, and the platform's own brand,
 * links and plans.
 *
 * The rules stay in the core (parent_id, quotas); managing resellers needs the hosting providers module here too.
 */
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { audit, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { LINKS_KEY, readPanelLinks, writePanelLinks } from '../lib/panel-links.js';
import { ask, linkOf, Unreachable } from './server-move.js';
import { type BrandDoc, CUSTOMER_BATCH, customerShape, type MovedPlan, platformShape, type ResellerDoc } from './server-move-checks.js';

const customerDoc = z.object(customerShape);
export type CustomerDoc = z.infer<typeof customerDoc>;
type OneCustomer = Omit<CustomerDoc, 'parent' | 'parent_kept'>;

const PLAN_COLUMNS = ['name', 'max_sites', 'cpu_limit', 'memory_mb', 'disk_mb', 'php_memory_max', 'backup_retention_days', 'allow_sleep', 'mail_per_hour', 'mail_per_day', 'mailboxes_max', 'mailbox_quota_mb', 'disabled_features', 'backups_per_day_max', 'services_max', 'services_cpu', 'services_memory_mb', 'services_disk_mb'] as const;
const planDoc = (p: any) => ({ id: p.id, ...Object.fromEntries(PLAN_COLUMNS.map((c) => [c, p[c] ?? null])) });

// ---------------------------------------------------------------- old server: answers

const brandDoc = (b: any) => b && { product_name: b.product_name, logo: b.logo, primary_color: b.primary_color, support_email: b.support_email, support_url: b.support_url, hostnames: b.hostnames, links: b.links };

/** Settings the hosting providers module keeps in a table of its own, there only once the module ran. */
const hasResellerSettings = async (q: Queryable) => (await q.query(`SELECT to_regclass('reseller_settings') IS NOT NULL AS yes`)).rows[0].yes === true;

async function describeReseller(q: Queryable, c: any) {
  const s = await hasResellerSettings(q) ? (await q.query(`SELECT catalog_hidden, preview_domain FROM reseller_settings WHERE reseller_id=$1`, [c.id])).rows[0] : null;
  return {
    max_clients: c.reseller_max_clients, max_sites: c.reseller_max_sites,
    plans: (await q.query(`SELECT p.* FROM reseller_plans r JOIN plans p ON p.id=r.plan_id WHERE r.reseller_id=$1 ORDER BY p.id`, [c.id])).rows.map(planDoc),
    brand: brandDoc((await q.query(`SELECT * FROM brandings WHERE client_id=$1`, [c.id])).rows[0] ?? null),
    catalog_hidden: s?.catalog_hidden ?? [], preview_domain: s?.preview_domain ?? null,
  };
}

async function describeOne(q: Queryable, client: any, siteId: number | null) {
  const all = async (sql: string, p: unknown[]) => (await q.query(sql, p)).rows;
  return {
    plan: planDoc((await all(`SELECT * FROM plans WHERE id=$1`, [client.plan_id]))[0]),
    client: { id: client.id, name: client.name, slug: client.slug, status: client.status, disabled_features: client.disabled_features, mail_backup_hours: client.mail_backup_hours, mail_backup_off: client.mail_backup_off,
      external_ref: client.external_ref, suspended_via_parent: client.suspended_via_parent },
    users: await all(`SELECT u.id, u.email, u.name, u.password_hash, u.client_role, u.totp_secret, u.totp_confirmed, u.disabled, u.member_preset, u.all_sites, u.all_sites_permissions, u.mail_access,
                             EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id=u.id) AS passkeys,
                             (SELECT permissions FROM site_permissions p WHERE p.user_id=u.id AND p.site_id=$2) AS permissions
                        FROM users u WHERE u.client_id=$1 AND u.role='client' AND NOT u.is_service ORDER BY u.id`, [client.id, siteId]),
    reseller: client.is_reseller ? await describeReseller(q, client) : null,
  };
}

/** A customer with their plan and people (what each may do on the site named, if any), and the reseller they belong to. */
export async function describeCustomer(ctx: Ctx, clientId: number, siteId: number | null) {
  const client = (await ctx.db.query(`SELECT * FROM clients WHERE id=$1`, [clientId])).rows[0];
  const parent = client.parent_id ? (await ctx.db.query(`SELECT * FROM clients WHERE id=$1`, [client.parent_id])).rows[0] : null;
  const open = parent && !parent.private && parent.status !== 'terminated';
  return { ...await describeOne(ctx.db, client, siteId), parent: open ? await describeOne(ctx.db, parent, null) : null, parent_kept: parent && !open ? parent.name as string : null };
}

/** What the tab shows of each customer, and of the platform itself. */
export async function customersInventory(ctx: Ctx) {
  const { db } = ctx;
  const n = async (sql: string) => Number((await db.query(sql)).rows[0].n);
  const rows = (await db.query(
    `SELECT c.id, p.name AS plan, (SELECT count(*)::int FROM users u WHERE u.client_id=c.id AND u.role='client' AND NOT u.is_service) AS people,
            (SELECT product_name FROM brandings b WHERE b.client_id=c.id) AS brand
       FROM clients c JOIN plans p ON p.id=c.plan_id WHERE NOT c.private AND c.status <> 'terminated'`)).rows;
  const links = await readPanelLinks(db);
  return {
    list: rows as { id: number; plan: string; people: number; brand: string | null }[],
    platform: { brand: (await db.query(`SELECT product_name FROM brandings WHERE client_id IS NULL`)).rows[0]?.product_name ?? null, links: links.help.length + links.buttons.length, plans: await n(`SELECT count(*)::int AS n FROM plans`) },
    // What the person has to connect again by hand.
    module: ctx.extensions?.module.loaded ?? false, billed: await n(`SELECT count(*)::int AS n FROM clients WHERE external_ref IS NOT NULL AND status <> 'terminated'`), cloud: !!(process.env.NAVIRACK_CLOUD_URL && process.env.NAVIRACK_CLOUD_TOKEN),
  };
}

/** Several customers at once, and the platform's brand, links and plans when asked. Private ones are never given. */
export async function answerCustomers(ctx: Ctx, code: { id: number }, b: { clients?: number[]; platform?: boolean }, ip: string) {
  const { db } = ctx;
  const ids = (await db.query(`SELECT id FROM clients WHERE id = ANY($1::int[]) AND NOT private AND status <> 'terminated' ORDER BY id`, [b.clients ?? []])).rows.map((r) => r.id as number);
  await audit(db, { ip, action: 'move.customers_read', details: { code: code.id, clients: ids, platform: b.platform === true } });
  const customers = [];
  for (const id of ids) customers.push(await describeCustomer(ctx, id, null));
  return {
    customers,
    platform: b.platform ? { brand: brandDoc((await db.query(`SELECT * FROM brandings WHERE client_id IS NULL`)).rows[0] ?? null), links: await readPanelLinks(db), plans: (await db.query(`SELECT * FROM plans ORDER BY id`)).rows.map(planDoc) } : null,
  };
}

// ---------------------------------------------------------------- new server: creation

/** What was already created here for the objects of an old server, and names still free. */
export function linksOf(q: Queryable, source: string) {
  return {
    known: async (kind: string, remote: number, table: string): Promise<number | null> =>
      (await q.query(`SELECT l.local_id FROM move_links l JOIN ${table} x ON x.id=l.local_id WHERE l.source=$1 AND l.kind=$2 AND l.remote_id=$3`, [source, kind, remote])).rows[0]?.local_id ?? null,
    remember: (kind: string, remote: number, local: number) =>
      q.query(`INSERT INTO move_links (source, kind, remote_id, local_id) VALUES ($1,$2,$3,$4) ON CONFLICT (source, kind, remote_id) DO UPDATE SET local_id=EXCLUDED.local_id`, [source, kind, remote, local]),
    free: async (sql: string, first: string, next: (n: number) => string) => {
      let v = first;
      for (let n = 2; (await q.query(sql, [v])).rows.length; n++) v = next(n);
      return v;
    },
  };
}
interface From { source: string; server: string }
/** What there is to say about a customer, and what was said before that no longer holds. */
interface Said { notes: string[]; settled: string[] }
const said = (): Said => ({ notes: [], settled: [] });
const refusedNote = (list: string[]) => t('Left out, this version does not accept them as they are: {names}', { names: list.join(', ') });
const catalogNote = () => t('The applications it hides from its customers need the hosting providers module: install it here, then bring this customer again');
const keptNote = (reseller: string, name: string) => t('Its reseller “{reseller}” could not be taken (private, or closed): “{name}” was added as a customer of yours', { reseller, name });

export async function assertTeamMay(q: Queryable, clientId: number) {
  if ((await q.query(`SELECT 1 FROM clients WHERE id=$1 AND private`, [clientId])).rows.length) throw new Error(t('This customer is private on this server: only they can bring sites here'));
}

/** The same plan when it is here already (name and limits), else a copy. */
async function putPlan(q: Queryable, item: From, p: MovedPlan): Promise<number> {
  const { known, remember, free } = linksOf(q, item.source);
  let id = await known('plan', p.id, 'plans');
  if (id) return id;
  const same = (await q.query(`SELECT * FROM plans WHERE name=$1`, [p.name])).rows[0];
  const cols = PLAN_COLUMNS.filter((c) => c !== 'name' && (p as any)[c] !== null && (p as any)[c] !== undefined);
  if (same && ['max_sites', 'memory_mb', 'disk_mb', 'php_memory_max'].every((c) => String(same[c]) === String((p as any)[c])) && Number(same.cpu_limit) === p.cpu_limit) id = same.id;
  else {
    const name = await free(`SELECT 1 FROM plans WHERE name=$1`, p.name, (n) => `${p.name} (${item.server}${n > 2 ? ` ${n - 1}` : ''})`);
    id = (await q.query(`INSERT INTO plans (name, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [name, ...cols.map((c) => (p as any)[c])])).rows[0].id;
  }
  await remember('plan', p.id, id!);
  return id!;
}

/** A brand (clientId null: the platform's), unless one is already set here. */
async function putBrand(q: Queryable, clientId: number | null, b: BrandDoc, links: BrandDoc['links'], notes: string[]): Promise<boolean> {
  if ((await q.query(`SELECT 1 FROM brandings WHERE client_id IS NOT DISTINCT FROM $1`, [clientId])).rows.length) return false;
  if (b.refused.length) notes.push(refusedNote(b.refused));
  const taken = new Set((await q.query(`SELECT unnest(hostnames) AS h FROM brandings`)).rows.map((r) => r.h as string));
  const hosts = b.hostnames.filter((h) => !taken.has(h));
  const refused = b.hostnames.filter((h) => taken.has(h));
  if (refused.length) notes.push(t('Address already given to another brand here, left out: {names}', { names: refused.join(', ') }));
  await q.query(`INSERT INTO brandings (client_id, product_name, logo, primary_color, support_email, support_url, hostnames, links) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [clientId, b.product_name, b.logo, b.primary_color, b.support_email, b.support_url, hosts, links && JSON.stringify(links)]);
  if (hosts.length) notes.push(t('Its panel address still leads to the old server: change the DNS of {names} to this server', { names: hosts.join(', ') }));
  return true;
}

const directNote = (reseller: string) => t('It is a customer of yours here, not of its reseller “{reseller}”', { reseller });
const astrayNote = (ref: string) => t('Its number in the billing system of its reseller ({ref}) was left out: here it could be mistaken for a number of yours', { ref });
const formerNote = (reseller: string, name: string) => t('“{reseller}” is no longer a reseller here: “{name}” was added as a customer of yours', { reseller, name });

interface Brought { clients?: Record<string, { notes: string[]; error?: string }>; platform?: { at: string; notes: string[] } }

/**
 * Writes what there is to say about a customer in the imports given. What was said before stays (an address to change, a
 * domain to set again), but for what is settled since. Read again here, in the transaction: two requests may run at once.
 */
async function sayOf(q: Queryable, moves: number[], remote: number, x: Said, error?: string) {
  for (const m of (await q.query(`SELECT id, brought FROM moves WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`, [moves])).rows) {
    const was = (m.brought as Brought).clients?.[remote]?.notes ?? [];
    const now = { notes: [...new Set([...was.filter((n) => !x.settled.includes(n)), ...x.notes])], ...(error ? { error } : {}) };
    await q.query(`UPDATE moves SET brought = brought || jsonb_build_object('clients', COALESCE(brought->'clients','{}'::jsonb) || $2::jsonb) WHERE id=$1`, [m.id, JSON.stringify({ [remote]: now })]);
  }
}
/** The same, from the copy of a site, a mail domain or an application: its own report says the rest. */
async function settle(q: Queryable, source: string, remote: number, settled: string[]) {
  if (settled.length) await sayOf(q, (await q.query(`SELECT id FROM moves WHERE source=$1 AND brought->'clients' ? $2`, [source, String(remote)])).rows.map((m) => m.id), remote, { notes: [], settled });
}

/** What makes a customer a reseller: given once, so that what the team changes here afterwards stands. */
async function putReseller(q: Queryable, item: From, remote: number, clientId: number, r: ResellerDoc, out: Said) {
  const { known, remember } = linksOf(q, item.source);
  if (await known('reseller', remote, 'clients') !== clientId) {
    await remember('reseller', remote, clientId);
    const here = (await q.query(`SELECT is_reseller, parent_id FROM clients WHERE id=$1`, [clientId])).rows[0];
    if (here.parent_id) { out.notes.push(t('It belongs to a reseller on this server: it cannot be one itself')); return; }
    // Made a reseller here by the team: its limits and its offer are theirs.
    if (here.is_reseller) out.notes.push(t('It is already a reseller on this server: its limits and its offer here were kept'));
    else {
      await q.query(`UPDATE clients SET is_reseller=TRUE, reseller_max_clients=$2, reseller_max_sites=$3 WHERE id=$1`, [clientId, r.max_clients, r.max_sites]);
      for (const p of r.plans) await q.query(`INSERT INTO reseller_plans (reseller_id, plan_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [clientId, await putPlan(q, item, p)]);
    }
    // A reseller has no team in the panel: its buttons are for its customers.
    if (r.brand) await putBrand(q, clientId, r.brand, r.brand.links && { help: r.brand.links.help, buttons: r.brand.links.buttons.map((b) => ({ ...b, audience: 'customers' as const })) }, out.notes);
    if (r.refused.length) out.notes.push(refusedNote(r.refused));
    if (r.preview_domain) out.notes.push(t('Its domain for the trial addresses of new sites is not taken, it leads to the old server: set {domain} again once its DNS leads here', { domain: r.preview_domain }));
  }
  if (r.catalog_hidden.length && await known('reseller-catalog', remote, 'clients') !== clientId) {
    if (await hasResellerSettings(q)) {
      await q.query(`INSERT INTO reseller_settings (reseller_id, catalog_hidden) VALUES ($1,$2) ON CONFLICT (reseller_id) DO NOTHING`, [clientId, r.catalog_hidden]);
      await remember('reseller-catalog', remote, clientId);
      out.settled.push(catalogNote());
    } else out.notes.push(catalogNote());
  }
}

/** The reseller a customer goes under here, and whether it had one there. */
interface Under { id: number | null; suspended: boolean; had: boolean }

/** The number the billing system knows a customer by, when it is free among those of the platform (null) or of one reseller. */
async function freeRef(q: Queryable, ref: string | null, parentId: number | null, notes: string[]): Promise<string | null> {
  if (ref === null || !(await q.query(`SELECT 1 FROM clients WHERE COALESCE(parent_id,0)=$1 AND external_ref=$2`, [parentId ?? 0, ref])).rows.length) return ref;
  notes.push(t('Its number in the billing system ({ref}) is already used by another customer here: it was left out', { ref }));
  return null;
}

async function putClient(q: Queryable, item: From, d: OneCustomer, under: Under, out: Said): Promise<{ id: number; made: boolean }> {
  const { known, remember, free } = linksOf(q, item.source);
  const planId = await putPlan(q, item, d.plan);
  let id = await known('client', d.client.id, 'clients');
  const made = !id;
  if (!id) {
    const s = await free(`SELECT 1 FROM clients WHERE slug=$1`, d.client.slug, (n) => `${d.client.slug.slice(0, 70)}-${n}`);
    if (s !== d.client.slug) out.notes.push(t('A customer with the same short name was already here: “{name}” was added beside it', { name: d.client.name }));
    // A number given by a reseller's own billing system means another customer to the platform's: it never changes hands.
    const astray = d.client.external_ref !== null && under.had && under.id === null;
    if (astray) out.notes.push(astrayNote(d.client.external_ref!));
    const ref = astray ? null : await freeRef(q, d.client.external_ref, under.id, out.notes);
    const viaParent = under.id !== null && (d.client.status === 'suspended' ? d.client.suspended_via_parent : under.suspended);
    if (under.suspended && d.client.status === 'active') out.notes.push(t('Its reseller is suspended on this server: it was added suspended too'));
    id = (await q.query(`INSERT INTO clients (name, slug, plan_id, status, disabled_features, mail_backup_hours, mail_backup_off, parent_id, external_ref, suspended_via_parent) VALUES ($1,$2,$3,$4,COALESCE($5::text[],'{}'),$6,$7,$8,$9,$10) RETURNING id`,
      [d.client.name, s, planId, under.suspended ? 'suspended' : d.client.status, d.client.disabled_features, d.client.mail_backup_hours, d.client.mail_backup_off, under.id, ref, viaParent])).rows[0].id;
    await remember('client', d.client.id, id!);
    if (under.id !== null) await remember('under', d.client.id, id!);
  }
  if (d.reseller && under.id === null) await putReseller(q, item, d.client.id, id!, d.reseller, out);
  return { id: id!, made };
}

/** The reseller of a customer, brought first with its people. One that is private or closed here is left as it is. */
async function putParent(q: Queryable, item: From, d: OneCustomer, name: string, out: Said, about: Said): Promise<Under> {
  const none: Under = { id: null, suspended: false, had: true };
  const here = await linksOf(q, item.source).known('client', d.client.id, 'clients');
  const now = here && (await q.query(`SELECT private, status FROM clients WHERE id=$1`, [here])).rows[0];
  if (now && (now.private || now.status === 'terminated')) { out.notes.push(keptNote(d.client.name, name)); return none; }
  const parent = await putClient(q, item, { ...d, reseller: d.reseller ?? NO_RESELLER }, { id: null, suspended: false, had: false }, about);
  if (parent.made) await putPeople(q, item, d, parent.id, null, about.notes);
  const row = (await q.query(`SELECT is_reseller, status FROM clients WHERE id=$1`, [parent.id])).rows[0];
  if (row.is_reseller) return { id: parent.id, suspended: row.status === 'suspended', had: true };
  out.notes.push(formerNote(d.client.name, name));
  return none;
}

/**
 * The customer of a description with their plan, created here unless an earlier import did, under their reseller if they
 * have one (brought first, with its people). Call it under the lock 'server-move'. `resellers` receives what there is to
 * say about the reseller, by its number on the old server; without it, that is said with the customer.
 */
export async function putCustomer(q: Queryable, item: From, d: Pick<CustomerDoc, 'plan' | 'client' | 'reseller' | 'parent' | 'parent_kept'>, notes: string[], settled: string[] = [], resellers?: Map<number, Said>): Promise<number> {
  const { known, remember } = linksOf(q, item.source);
  const out: Said = { notes, settled }, about = said(), name = d.client.name;
  const before = await known('client', d.client.id, 'clients');
  if (before) await assertTeamMay(q, before);
  let under: Under = { id: null, suspended: false, had: !!d.parent_kept };
  // One level only, whatever the old server says: a reseller has no reseller.
  if (d.parent && !d.reseller) {
    if (!before) under = await putParent(q, item, d.parent, name, out, about);
    else if (await known('under', d.client.id, 'clients') !== before) {
      // Here already, but never under its reseller (private at the time, or not given by an older version): it joins it now.
      const c = (await q.query(`SELECT parent_id, is_reseller, external_ref FROM clients WHERE id=$1`, [before])).rows[0];
      const p = c.parent_id || c.is_reseller || c.external_ref ? null : await putParent(q, item, d.parent, name, said(), about);
      if (p?.id && !p.suspended) {
        const ref = await freeRef(q, d.client.external_ref, p.id, notes);
        await q.query(`UPDATE clients SET parent_id=$2, external_ref=$3 WHERE id=$1`, [before, p.id, ref]);
        await remember('under', d.client.id, before);
        const from = d.parent.client.name;
        settled.push(keptNote(from, name), directNote(from), formerNote(from, name), ...(d.client.external_ref ? [astrayNote(d.client.external_ref)] : []));
        notes.push(t('It now belongs to its reseller “{reseller}” here too', { reseller: d.parent.client.name }));
      } else if (!c.parent_id) notes.push(directNote(d.parent.client.name));
    }
    if (resellers) resellers.set(d.parent.client.id, about);
    else notes.push(...about.notes.map((n) => `${d.parent!.client.name} : ${n}`));
  } else if (d.parent_kept && !before) notes.push(keptNote(d.parent_kept, name));
  const { id } = await putClient(q, item, { ...d, users: [] }, before ? { id: null, suspended: false, had: under.had } : under, out);
  if (!resellers) {
    await settle(q, item.source, d.client.id, settled);
    if (d.parent) await settle(q, item.source, d.parent.client.id, about.settled);
  }
  return id;
}
const NO_RESELLER: ResellerDoc = { max_clients: null, max_sites: null, plans: [], brand: null, catalog_hidden: [], preview_domain: null, refused: [] };

/** The customer's people, with their passwords. An address that already has an account here is left alone. */
export async function putPeople(q: Queryable, item: From, d: Pick<CustomerDoc, 'users'>, clientId: number, siteId: number | null, notes: string[]) {
  const { known, remember } = linksOf(q, item.source);
  for (const u of d.users) {
    let uid = await known('user', u.id, 'users');
    if (!uid) {
      if ((await q.query(`SELECT 1 FROM users WHERE lower(email)=lower($1)`, [u.email])).rows.length) { notes.push(t('{email} already has an account on this server: it was left as it is', { email: u.email })); continue; }
      uid = (await q.query(`INSERT INTO users (email, name, password_hash, role, client_id, client_role, totp_secret, totp_confirmed, disabled, member_preset, all_sites, all_sites_permissions, mail_access)
                            VALUES ($1,$2,$3,'client',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [u.email, u.name, u.password_hash, clientId, u.client_role, u.totp_secret, u.totp_confirmed, u.disabled, u.member_preset, u.all_sites, JSON.stringify(u.all_sites_permissions), u.mail_access])).rows[0].id;
      await remember('user', u.id, uid!);
      if (u.passkeys) notes.push(t('{email} signed in with a passkey: it only works on the former address, a new one has to be added here', { email: u.email }));
    }
    if (siteId && u.permissions?.length) await q.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [uid, siteId, JSON.stringify(u.permissions)]);
  }
}

// ---------------------------------------------------------------- new server: the tab

/** Which customers of the list are here, and what there is to say about each. */
export async function describeCustomers(ctx: Ctx, m: any) {
  const inv = m.inventory, more = new Map<number, any>((inv.customers?.list ?? []).map((c: any) => [c.id, c]));
  const here = new Map((await ctx.db.query(`SELECT l.remote_id, l.local_id FROM move_links l JOIN clients c ON c.id=l.local_id WHERE l.source=$1 AND l.kind='client'`, [m.source])).rows.map((r: any) => [r.remote_id, r.local_id]));
  const brought = m.brought as Brought;
  return {
    known: inv.customers !== null && inv.customers !== undefined,
    list: inv.clients.map((c: any) => ({ id: c.id, plan: more.get(c.id)?.plan ?? null, people: more.get(c.id)?.people ?? null, brand: more.get(c.id)?.brand ?? null, here: here.get(c.id) ?? null, notes: brought.clients?.[c.id]?.notes ?? [], error: brought.clients?.[c.id]?.error ?? null })),
    platform: inv.customers ? { ...inv.customers.platform, brought: brought.platform ?? null } : null,
    module: { there: inv.customers?.module ?? false, here: ctx.extensions?.module.loaded ?? false }, billed: inv.customers?.billed ?? 0, cloud: inv.customers?.cloud ?? false,
  };
}

/**
 * Brings customers without waiting for a site of theirs, at most CUSTOMER_BATCH at a time: the page asks again for the
 * next ones. Each is created on its own, so that one refused does not hold the others back; asking again changes nothing
 * for one already here but adds what was missing.
 */
export async function bringCustomers(ctx: Ctx, a: Actor, moveId: number, b: { clients: number[]; platform: boolean }) {
  const m = (await ctx.db.query(`SELECT * FROM moves WHERE id=$1`, [moveId])).rows[0];
  if (!m) throw new HttpError(404, t('Transfer not found'));
  const link = linkOf(ctx, m), from: From = { source: m.source, server: m.name };
  if (!m.inventory.customers) throw new HttpError(409, t('The old server does not know how to give its customers: update it, then read the list again'));
  const names = new Map<number, string>(m.inventory.clients.map((c: any) => [c.id, c.name]));
  const answer = z.object({ customers: z.array(z.unknown()).max(CUSTOMER_BATCH), platform: platformShape.nullable() })
    .safeParse(await ask(link, 'customers', { clients: b.clients, platform: b.platform }).catch((e) => { throw e instanceof Unreachable ? new HttpError(502, e.message) : e; }));
  if (!answer.success) throw new HttpError(422, t('The old server described its customers in a way this version does not understand ({where})', { where: answer.error.issues[0].path.join('.') }));
  const errors = new Map<number, string>(), done = new Set<number>();
  const wanted = new Set(b.clients);
  const locked = <T>(fn: (q: Queryable) => Promise<T>) => ctx.db.tx(async (q) => { await q.query(`SELECT pg_advisory_xact_lock(hashtext('server-move'))`); return fn(q); });
  for (const raw of answer.data.customers) {
    const id = z.object({ client: z.object({ id: z.number().int() }) }).safeParse(raw).data?.client.id;
    if (id === undefined || !wanted.has(id)) continue; // only what was asked for
    const x = said(), resellers = new Map<number, Said>();
    try {
      const d = customerDoc.safeParse(raw);
      if (!d.success) throw new Error(t('The old server described this customer in a way this version does not understand ({where})', { where: d.error.issues[0].path.join('.') }));
      await locked(async (q) => {
        const clientId = await putCustomer(q, from, d.data, x.notes, x.settled, resellers);
        await putPeople(q, from, d.data, clientId, null, x.notes);
        for (const [r, about] of resellers) if (about.notes.length || about.settled.length) await sayOf(q, [moveId], r, about);
        await sayOf(q, [moveId], id, x);
        await audit(q, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId, action: 'move.customer_brought', details: { move: moveId, name: d.data.client.name } });
      });
      done.add(id);
    } catch (e) { errors.set(id, (e as Error).message); }
  }
  for (const id of wanted) if (!done.has(id) && !errors.has(id)) errors.set(id, t('This customer is no longer on the old server, or has become private'));
  for (const [id, error] of errors) await locked((q) => sayOf(q, [moveId], id, said(), error));
  let platform: Brought['platform'];
  if (answer.data.platform) {
    const p = answer.data.platform, notes: string[] = [];
    await locked(async (q) => {
      for (const plan of p.plans) await putPlan(q, from, plan);
      if (p.brand && !await putBrand(q, null, p.brand, null, notes)) notes.push(t('This server already has its own brand: it was kept'));
      if (p.links?.refused.length) notes.push(refusedNote(p.links.refused));
      const links = p.links && (p.links.links.help.length || p.links.links.buttons.length) ? p.links.links : null;
      if (links) {
        if ((await q.query(`SELECT 1 FROM navirack_meta WHERE key=$1`, [LINKS_KEY])).rows.length) notes.push(t('This server already has its own links and buttons: they were kept'));
        else await writePanelLinks(q, links);
      }
      await audit(q, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'move.platform_brought', details: { move: moveId, plans: p.plans.length, brand: !!p.brand, links: !!links } });
    });
    platform = { at: new Date().toISOString(), notes };
  }
  if (platform) await ctx.db.query(`UPDATE moves SET brought = brought || $2::jsonb WHERE id=$1`, [moveId, JSON.stringify({ platform })]);
  return { brought: done.size, failed: [...errors.keys()].map((id) => names.get(id) ?? String(id)) };
}
