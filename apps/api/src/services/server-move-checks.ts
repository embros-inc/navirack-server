/**
 * What another server says of a site is checked like what a person types in the panel, by the same rules, one piece at
 * a time: a piece this version refuses is left out and named in the report, the site comes all the same.
 */
import { z } from 'zod';
import { FORGE_PROVIDERS, isRepoFullName, normalizeForgeUrl } from '../lib/forges.js';
import { t } from '../lib/i18n.js';
import { isImageRef, normalizeRegistryHost } from '../lib/image-ref.js';
import { templateSchema } from '../lib/service-catalog.js';
import { buttonSchema, linkSchema, type PanelLinks } from '../lib/panel-links.js';
import { webRulesSchema } from '../lib/webrules.js';
import { accountBody } from '../routes/access.js';
import { deployCommandSchema, dockerfilePathSchema, gitRepoSchema, inlineDockerfileSchema } from '../routes/api.js';
import { checkSchedule, jobBody } from '../routes/cron.js';
import { UPTIME_INTERVALS } from '../routes/monitoring.js';
import { CHANNEL_KINDS, checkTarget, NOTIFY_EVENTS } from './notifications.js';

/** An Argon2 hash that costs no more than ours by far: checking a password must not take gigabytes. */
export const passwordHash = z.string().max(500).refine((h) => {
  const m = /^\$argon2id?\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]{8,120}\$[A-Za-z0-9+/]{16,180}$/.exec(h);
  return !!m && Number(m[1]) <= 131_072 && Number(m[2]) <= 10 && Number(m[3]) <= 8;
});

/** Of a mailbox: ours, or one brought from cPanel (the crypt formats its import takes, at their usual cost). */
export const mailPasswordHash = z.union([passwordHash, z.string().regex(/^\$[156]\$[./0-9A-Za-z]{1,16}\$[./0-9A-Za-z]{20,120}$/)]);

const text = z.string().max(500), perms = z.array(z.string().max(40)).max(40);
export const moveSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/);
const count = z.number().int().nonnegative().max(1e9).nullable();
const planShape = z.looseObject({ id: z.number().int(), name: text, max_sites: z.number().int().nullable(), cpu_limit: z.coerce.number().positive().max(1024), memory_mb: z.number().int().positive(), disk_mb: z.number().int().positive(), php_memory_max: z.string().regex(/^\d{1,6}[KMG]?$/i) });
export type MovedPlan = z.infer<typeof planShape>;
const hostname = z.string().max(253).regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/);
/** Reads an object piece by piece: one this version refuses is left out and named in `refused`, the rest comes. */
function pieces(raw: Record<string, unknown>) {
  const refused: string[] = [];
  return {
    refused,
    one: <T>(value: unknown, schema: z.ZodType<T>, label: string): T | null => {
      if (value === null || value === undefined) return null;
      const r = schema.safeParse(value);
      if (!r.success) refused.push(label);
      return r.success ? r.data : null;
    },
    some: <T>(key: string, schema: z.ZodType<T>, max: number, label: string): T[] => {
      const list = Array.isArray(raw[key]) ? raw[key] as unknown[] : [];
      const good = list.slice(0, max).flatMap((x) => { const r = schema.safeParse(x); return r.success ? [r.data] : []; });
      if (good.length < list.length) refused.push(label);
      return good;
    },
  };
}
const any = z.record(z.string(), z.unknown());
/** Help links and buttons; a button of a newer version (another icon, another place) does not cost the others. */
const linksShape = any.transform((raw) => {
  const p = pieces(raw), help = p.some('help', linkSchema, 8, t('help links')), seen = new Set<string>();
  const buttons = p.some('buttons', buttonSchema, 20, t('buttons')).filter((b) => !seen.has(b.id) && seen.add(b.id));
  return { links: { help, buttons } as PanelLinks, refused: p.refused };
});
/** Same rules as the page of the hosting providers module. */
const brandShape = any.transform((raw) => {
  const p = pieces(raw), links = raw.links ? linksShape.safeParse(raw.links).data : null;
  const name = p.one(raw.product_name, z.string().trim().min(1).max(40), t('name'));
  return {
    product_name: name ?? 'Navirack', logo: p.one(raw.logo, z.string().max(140_000).regex(/^data:image\/(png|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/), t('logo')),
    primary_color: p.one(raw.primary_color, z.string().regex(/^#[0-9a-f]{6}$/i), t('colour')), support_email: p.one(raw.support_email, z.string().email().max(300), t('support e-mail')),
    support_url: p.one(raw.support_url, z.string().url().max(500).startsWith('https://'), t('support page')), hostnames: p.some('hostnames', hostname, 5, t('panel addresses')),
    links: links?.links ?? null, refused: [...p.refused, ...links?.refused ?? []],
  };
});
export type BrandDoc = z.infer<typeof brandShape>;
const resellerShape = z.looseObject({ max_clients: count, max_sites: count, plans: z.array(planShape).max(200) }).transform((r) => {
  const p = pieces(r);
  return { max_clients: r.max_clients, max_sites: r.max_sites, plans: r.plans, brand: p.one(r.brand, brandShape, t('brand')), catalog_hidden: p.some('catalog_hidden', z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/), 500, t('hidden applications')),
    preview_domain: p.one(r.preview_domain, hostname, t('domain of the trial addresses')), refused: p.refused };
});
export type ResellerDoc = z.infer<typeof resellerShape>;
const oneCustomer = {
  plan: planShape,
  client: z.object({ id: z.number().int(), name: text, slug: moveSlug, status: z.enum(['active', 'suspended']), disabled_features: z.array(text).nullable(), mail_backup_hours: z.array(z.number().int().min(0).max(23)).nullable(), mail_backup_off: z.boolean(),
    external_ref: z.string().max(200).nullable().default(null), suspended_via_parent: z.boolean().default(false) }),
  users: z.array(z.object({ id: z.number().int(), email: z.string().email().max(300), name: text, password_hash: passwordHash, client_role: z.enum(['owner', 'collaborator']), totp_secret: z.string().max(200).nullable(), totp_confirmed: z.boolean(),
    disabled: z.boolean(), member_preset: text.nullable(), all_sites: z.boolean(), all_sites_permissions: perms, mail_access: z.boolean(), permissions: perms.nullable(), passkeys: z.boolean().catch(false) })).max(5000),
  reseller: resellerShape.nullable().default(null),
};
/** The customer a site or a mail domain belongs to, with the reseller they belong to (parent_kept: the name of one that is not given). */
export const customerShape = { ...oneCustomer, parent: z.object(oneCustomer).nullable().default(null), parent_kept: text.nullable().default(null) };

// ---- customers brought by themselves (server-move-customers.ts)
/** Customers asked for in one request. */
export const CUSTOMER_BATCH = 50;
export const customersRequest = { clients: z.array(z.number().int().positive()).max(CUSTOMER_BATCH).optional(), platform: z.boolean().optional() };
export const customersInventoryShape = z.object({ list: z.array(z.object({ id: z.number().int(), plan: text, people: z.number().int(), brand: text.nullable() })), platform: z.object({ brand: text.nullable(), links: z.number().int(), plans: z.number().int() }), module: z.boolean(), billed: z.number().int(), cloud: z.boolean() });
export const platformShape = z.object({ brand: brandShape.nullable().catch(null), links: linksShape.nullable().catch(null), plans: z.array(planShape).max(1000) });

// ---- the switch (server-switch.ts, server-move-apps.ts)
const pem = z.string().max(64_000).regex(/^-----BEGIN [A-Z ]+-----[\s\S]+-----END [A-Z ]+-----\s*$/);
export const address = z.string().max(45).refine((v) => /^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-f:]+$/i.test(v));
const relayToken = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/);
export const switchRequest = { closing: z.string().regex(/^[a-f0-9]{16}$/).optional(), token: relayToken.optional(), to: address.optional(), certs: z.array(pem).max(100).optional() };
export const closed = z.object({ id: z.string().regex(/^[a-f0-9]{16}$/), page: z.boolean(), address: address.nullable() });
export const certsShape = z.object({ certs: z.array(z.object({ pasted: z.boolean().optional(), cert: pem, key: pem, domains: z.array(z.string().max(253)).min(1).max(100) })).max(100) });
export const relayed = z.object({ relay: z.boolean(), dns: z.array(z.string().max(253)).max(100) });

// ---- catalogue applications (server-move-apps.ts)
export const APP_OPS = ['app', 'appClose', 'appCerts', 'appRelay', 'appReopen'] as const;
/** A volume of a service, as the agent names it. */
export const volumeName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,60}$/);
export const appRequest = { svc: z.number().int().positive().optional(), volume: volumeName.optional(), asked: z.boolean().optional() };
export const appInventory = z.array(z.object({ id: z.number().int(), name: text, source: text, template_id: text.nullable(), client_id: z.number().int().nullable(), scope: z.enum(['environment', 'client', 'server']), domain: z.string().max(253).nullable(),
  status: text, disk_mb: z.number().nullable(), memory_mb: z.number(), sites: z.array(z.number().int()), hidden_site: z.boolean() })).max(5000);
export const appShape = z.object({
  customer: z.object(customerShape).nullable(), volumes: z.array(volumeName).max(200),
  app: z.object({ id: z.number().int(), name: z.string().min(1).max(60), source: z.enum(['catalog', 'image', 'compose']), template_id: z.string().max(60).nullable(), template: templateSchema, values: z.record(z.string().max(100), z.string().max(10_000)),
    domain: z.string().max(253).nullable(), scope: z.enum(['environment', 'client', 'server']), environment_id: z.number().int().nullable(), shared_clients: z.array(z.number().int()).max(5000), stopped: z.boolean() }),
  connections: z.array(z.object({ env: z.number().int(), alias: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/), env_keys: z.array(z.string().max(200)).max(200), env_sums: z.record(z.string().max(200), z.string().max(64)) })).max(1000),
});

/** Requests about mail (server-move-mail.ts). */
export const MAIL_OPS = ['mail', 'mailFolders', 'mailList', 'mailRead'] as const;
/** Messages asked for in one request. */
export const MAIL_BATCH = 100;
export const mailRequest = {
  mail: z.number().int().positive().optional(), folder: z.string().max(1000).optional(), after: z.number().int().nonnegative().optional(),
  uids: z.array(z.number().int().positive()).min(1).max(MAIL_BATCH).optional(),
};

const hour = z.number().int().min(0).max(23);
export const envColumns: Record<string, z.ZodType> = {
  version_policy: z.enum(['track', 'pin']), pinned_patch: z.string().regex(/^[0-9A-Za-z.+-]{1,40}$/), git_repo: gitRepoSchema,
  git_branch: z.string().regex(/^(?!-)[^\s~^:?*[\\\0]{1,200}$/), webhook_secret: z.string().regex(/^[A-Za-z0-9_-]{16,200}$/),
  backup_hour: hour, backup_hours: z.array(hour).max(24), backup_keep_last: z.number().int().min(1).max(1000), web_rules: webRulesSchema,
  dockerfile_path: dockerfilePathSchema, app_port: z.number().int().min(1).max(65535), uptime_interval_min: z.number().int().refine((n) => UPTIME_INTERVALS.includes(n)),
  uptime_fail_threshold: z.number().int().min(1).max(100), wp_auto_update_hour: hour, scan_mode: z.enum(['default', 'custom', 'off']), scan_hours: z.array(hour).max(24),
  source_image: z.string().max(300).refine(isImageRef), inline_dockerfile: inlineDockerfileSchema, forge_repo: z.string().refine(isRepoFullName),
  release_command: deployCommandSchema, post_deploy_command: deployCommandSchema,
};

/** The columns of an environment that pass, and the names of those that do not. */
export function checkedColumns(env: Record<string, unknown>, cols: readonly string[]): { values: Record<string, unknown>; refused: string[] } {
  const values: Record<string, unknown> = {}, refused: string[] = [];
  for (const c of cols) {
    if (env[c] === null || env[c] === undefined) continue;
    const r = envColumns[c]?.safeParse(env[c]);
    if (r?.success) values[c] = r.data; else refused.push(c);
  }
  return { values, refused };
}

/** The items of a list that pass; `said` receives the name of each one refused. */
export async function checkedList<T>(items: unknown[], schema: z.ZodType<T>, said: (name: string) => void, also?: (x: T) => unknown): Promise<T[]> {
  const out: T[] = [];
  for (const x of items) {
    const r = schema.safeParse(x);
    try {
      if (!r.success) throw r.error;
      await also?.(r.data);
      out.push(r.data);
    } catch { said(String((x as any)?.username ?? (x as any)?.name ?? (x as any)?.label ?? (x as any)?.kind ?? '?').slice(0, 80)); }
  }
  return out;
}

export const movedAccount = z.object({
  kind: accountBody.shape.kind, username: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/), label: z.string().max(60).nullable(), password_hash: passwordHash.nullable(),
  public_keys: accountBody.shape.public_keys, root_path: accountBody.shape.root_path.unwrap().nullable(), permission: accountBody.shape.permission.unwrap().nullable(),
  expires_at: z.string().datetime().nullable(), allowed_ips: accountBody.shape.allowed_ips, status: z.enum(['active', 'suspended']), is_primary: z.boolean(),
});
export const movedJob = jobBody;
export const checkJob = (j: z.infer<typeof movedJob>) => checkSchedule(j.schedule);
export const movedChannel = z.object({
  kind: z.enum(CHANNEL_KINDS), label: z.string().max(60).nullable(), target: z.string().min(1).max(1000), secret: z.string().max(2000).nullable(),
  events: z.array(z.enum(NOTIFY_EVENTS)).max(NOTIFY_EVENTS.length), active: z.boolean(),
});
export const checkChannel = (c: z.infer<typeof movedChannel>) => checkTarget(c.kind, c.target, false);

const id = z.number().int(), name = z.string().min(1).max(200), user = z.string().max(200).regex(/^[^\s:]+$/).nullable(), secret = z.string().min(1).max(20_000);
export const movedGit = z.object({
  id, own: z.boolean(), name, kind: z.enum(['ssh_key', 'https_token']), host: z.string().regex(/^[A-Za-z0-9.:[\]-]{1,260}$/), port: z.number().int().min(1).max(65535).nullable(), username: user,
  secret, public_key: z.string().max(4000).nullable(), known_hosts: z.string().max(20_000).nullable(), fingerprints: z.array(z.any()).max(20).nullable(), pinned: z.boolean().nullable(),
});
export const movedRegistry = z.object({ id, own: z.boolean(), name, host: z.string().max(260).refine((h) => normalizeRegistryHost(h) === h), username: user, secret });
export const movedForge = z.object({
  id, own: z.boolean(), provider: z.enum(FORGE_PROVIDERS as [string, ...string[]]), url: z.string().max(300).refine((u) => normalizeForgeUrl(u) !== null), account: z.string().max(200).nullable(), username: user, token: secret,
});

/** Names the panel gives to databases; anything else gets a name of this server (MariaDB's own must stay out of reach). */
export const ourDatabaseName = (v: string) => /^(navirack|gsm)_\d+_[A-Za-z0-9_]{0,50}$/.test(v);
export const ourDatabaseUser = (v: string) => /^u\d+_[A-Za-z0-9_]{0,50}$/.test(v);
