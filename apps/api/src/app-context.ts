import type { MailServer } from './mailserver.js';
import type { Db, Queryable } from './db/index.js';
import type { Config, EventBus } from './lib/core.js';
import { forbidden, HttpError, notFound } from './lib/core.js';
import { t } from './lib/i18n.js';
import { awayMessage, isAway } from './lib/moved.js';
import type { Pack, PlanLimits } from './packs.js';
import type { Orchestrator } from './orchestrator.js';
import type { Mailer } from './services/mail.js';
import type { Agent } from './agent.js';

export interface Ctx {
  db: Db;
  cfg: Config;
  /** Rate limit and circuit breaker of personal API tokens (services/token-guard.ts). */
  tokenGuard: import('./services/token-guard.js').TokenGuard;
  bus: EventBus;
  packs: Map<string, Pack>;
  orch: Orchestrator;
  mailer: Mailer;
  agent: Agent;
  mailServer: MailServer;
  /** The server's load right now, read over a few seconds; null when cut short (tests inject a fake). */
  loadNow?: (signal: AbortSignal) => Promise<import('./services/monitoring.js').LoadNow | null>;
  /** HTTP probe for uptime checks (tests inject a fake). */
  probe?: import('./services/uptime.js').HttpProbe;
  /** HTTP client of forge connections (GitHub, GitLab, Gitea, Bitbucket APIs; tests inject a fake forge). */
  forgeFetch?: import('./lib/forges.js').ForgeFetch;
  /** HTTP/TLS diagnostic (tests inject a fake). */
  httpChecker?: import('./services/httpcheck.js').HttpChecker;
  /** Certificate served by a server for a name (Cloudflare Full strict check; tests inject a fake). */
  originProbe?: import('./routes/certs.js').OriginProbe;
  /** ACME (Let's Encrypt over DNS-01): directory, contact, and the HTTP client and delays (tests inject a fake server). */
  acme?: { directory?: string; email?: string | null; fetch?: typeof fetch; waitMs?: number; pollMs?: number };
  /** Delay between engine polls while a deployment runs (ms). */
  pollMs: number;
  /** SSH gateway reached by the web terminal (ContainerSSH, or the development demo gateway). */
  terminalTarget?: { host: string; port: number; fingerprint?: string } | null;
  /** Ends idle database manager sessions and removes unused tool containers (routes/db-tools.ts); called by the scheduler. */
  dbToolsIdle?: (now?: Date) => Promise<string[]>;
  /** Follows the installations under way, stops and starts the services with their customer (routes/service-instances.ts); called by the scheduler. */
  servicesTick?: () => Promise<void>;
  /** Disk held by the services, and the alerts. */
  servicesDisk?: (now?: Date) => Promise<void>;
  /** DNS providers: a Cloudflare client per account token, and the local PowerDNS when configured. */
  dns: { cloudflare(token: string): import('./lib/dns.js').DnsProvider; local: import('./lib/dns.js').DnsProvider | null; target: string | null };
  /** HTTP client for module before-hooks (tests inject one). */
  moduleFetch?: typeof fetch;
  /** Remote IMAP source of mailbox imports: connection (tests inject one) and host resolution (SSRF guard). */
  mailImport?: {
    connect?(spec: import('./lib/mailstore.js').ImapSpec): Promise<import('./lib/mailstore.js').MailboxSession>;
    lookup?(host: string): Promise<string[]>;
    /** HTTP client of the cPanel link (tests inject a fake cPanel). */
    cpanelFetch?: import('./lib/cpanel-api.js').CpanelFetch;
    /** Delay between two looks at a cPanel backup being made (ms). */
    cpanelPollMs?: number;
  };
  /** Calls waiting for, or running on, the agents of secondary servers. */
  hub: import('./services/agent-hub.js').AgentHub;
  /** Installed licence and loaded extension module (set by setupExtensions at start-up). */
  extensions?: import('./extensions/loader.js').ExtensionsRuntime;
}

export type Role = 'superadmin' | 'technician' | 'client';
export interface Actor {
  id: number; email: string; name: string; role: Role;
  clientId: number | null; clientRole: 'owner' | 'collaborator' | null;
  impersonatorId: number | null; ip: string | null; totp?: boolean;
  /** Support session (« sign in as »): the reason given and whether it may change anything. */
  impersonation?: { reason: string; readOnly: boolean };
  /** Collaborator allowed to manage the customer's mail domains and mailboxes (sub-account « mail »). */
  mailAccess?: boolean;
  /** Has a second factor: TOTP or at least one passkey. */
  mfa?: boolean;
  /** Set when the request is authenticated with a personal API token. */
  token?: { id: number; readOnly: boolean; ai?: AiScope };
  /** Service account of a module (API token only, never a panel session). */
  service?: boolean;
  /** Set for a customer's user who also belongs to the hosting team: both sides it can switch between. */
  spaces?: { staff: 'superadmin' | 'technician'; clientId: number };
}

/** What an AI access (api_tokens.kind='ai') narrows its owner's rights to. Empty lists mean « no limit » only for clientIds of a client user. */
export interface AiScope {
  maxLevel: number; permissions: string[]; clientIds: number[]; siteIds: number[]; nonProduction: boolean; dailyBudget: number; name: string;
  /** Has read third-party text recently (MCP untrusted content): production changes then need a human approval. */
  tainted?: boolean;
}

export const PERMISSIONS = [
  'view', 'control', 'deploy', 'settings', 'files', 'ssh', 'logs',
  'backups.read', 'backups.restore', 'database', 'access.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const isStaff = (a: Actor) => a.role === 'superadmin' || a.role === 'technician';

export function requireStaff(a: Actor) { if (!isStaff(a)) throw forbidden(); }
export function requireSuperadmin(a: Actor) { if (a.role !== 'superadmin') throw forbidden(); }

/**
 * Private customers: the hosting team sees the account itself (name, plan, status, usage) but none of its resources.
 * SQL condition, true when the customer in `col` is NOT private; staff list queries add it so private resources never
 * show up. Resources without a customer (server-wide services) stay visible.
 */
export const notPrivateSql = (col: string) => `NOT EXISTS (SELECT 1 FROM clients pc_ WHERE pc_.id=${col} AND pc_.private)`;

export async function isPrivateClient(q: Queryable, clientId: number | null | undefined): Promise<boolean> {
  if (!clientId) return false;
  return !!(await q.query(`SELECT private FROM clients WHERE id=$1`, [clientId])).rows[0]?.private;
}

/**
 * SQL condition: the service (alias `i`) is one a collaborator reaches, through a site they have a right on. `user` is the
 * SQL parameter holding their id. Same rule wherever services are named: list, search, activity, software.
 */
export const reachedServiceSql = (user: string) => `EXISTS (SELECT 1 FROM site_permissions rs_ WHERE rs_.user_id=${user} AND jsonb_array_length(rs_.permissions) > 0
  AND (rs_.site_id = (SELECT re_.site_id FROM environments re_ WHERE re_.id=i.environment_id)
    OR EXISTS (SELECT 1 FROM service_connections rc_ JOIN environments re_ ON re_.id=rc_.environment_id WHERE rc_.instance_id=i.id AND re_.site_id=rs_.site_id)))`;

/** Whether the actor is staff looking at a private customer's resources (they must then get a 404, as for a stranger). An
 *  AI access of the team limited to some customers is a stranger to the others too. */
export async function hiddenFromStaff(q: Queryable, a: Actor, clientId: number | null | undefined): Promise<boolean> {
  if (!isStaff(a) || a.clientId === clientId) return false;
  const only = a.token?.ai?.clientIds;
  return !!(clientId && only?.length && !only.includes(clientId)) || await isPrivateClient(q, clientId);
}

/** Throws 404 when staff reach for a private customer's resources. */
export async function assertNotPrivateForStaff(q: Queryable, a: Actor, clientId: number | null | undefined) {
  if (await hiddenFromStaff(q, a, clientId)) throw notFound();
}

/** Loads an environment the actor may act on with the given permission, or throws 404/403. */
export async function envFor(q: Queryable, a: Actor, envId: number, perm: Permission) {
  const { rows } = await q.query(
    `SELECT e.*, s.client_id, s.runtime_pack, s.mode, s.name AS site_name, s.slug AS site_slug,
            c.slug AS client_slug, c.status AS client_status, c.orchestrator_ref AS project_ref,
            p.php_memory_max, p.memory_mb, p.cpu_limit, p.disk_mb, p.backup_retention_days, p.allow_sleep
       FROM environments e JOIN sites s ON s.id = e.site_id
       JOIN clients c ON c.id = s.client_id JOIN plans p ON p.id = c.plan_id
      WHERE e.id = $1`, [envId]);
  const env = rows[0];
  if (!env) throw notFound('Environnement');
  await assertSitePermission(q, a, env.site_id, env.client_id, perm);
  if (isAway(env.moved) && !['view', 'logs', 'backups.read'].includes(perm)) throw new HttpError(409, awayMessage(env.moved));
  if (a.token?.ai?.nonProduction && env.name === 'production') throw forbidden(t('This AI access is limited to non-production environments'));
  return env;
}

export async function assertSitePermission(q: Queryable, a: Actor, siteId: number, clientId: number, perm: Permission) {
  // An AI access only reaches the clients and sites it names, with the permissions it names (intersection with its owner's).
  const ai = a.token?.ai;
  if (ai) {
    if ((ai.clientIds.length && !ai.clientIds.includes(clientId)) || (ai.siteIds.length && !ai.siteIds.includes(siteId))) throw notFound();
    if (!ai.permissions.includes(perm) && !(perm === 'view' && ai.permissions.length)) throw forbidden(t('This AI access does not have the permission “{perm}”', { perm }));
  }
  if (isStaff(a)) { await assertNotPrivateForStaff(q, a, clientId); return; }
  // A client never learns that another client's resource exists.
  if (a.clientId !== clientId) throw notFound();
  if (a.clientRole === 'owner') return;
  const { rows } = await q.query(`SELECT permissions FROM site_permissions WHERE user_id=$1 AND site_id=$2`, [a.id, siteId]);
  const perms: string[] = rows[0]?.permissions ?? [];
  if (!perms.includes(perm) && !(perm === 'view' && perms.length)) throw rows[0] ? forbidden() : notFound();
}

/**
 * SQL condition: the sites (alias `s`) the actor may see, the same rule as assertSitePermission(…, 'view') for a whole
 * list at once. Its parameters are added to `params`.
 */
export function visibleSitesSql(a: Actor, params: unknown[], s = 's'): string {
  const add = (v: unknown) => `$${params.push(v)}`;
  const and: string[] = [];
  const ai = a.token?.ai;
  if (ai?.clientIds.length) and.push(`${s}.client_id = ANY(${add(ai.clientIds)}::int[])`);
  if (ai?.siteIds.length) and.push(`${s}.id = ANY(${add(ai.siteIds)}::int[])`);
  if (isStaff(a)) and.push(notPrivateSql(`${s}.client_id`));
  else {
    and.push(`${s}.client_id = ${add(a.clientId)}`);
    if (a.clientRole !== 'owner') and.push(`EXISTS (SELECT 1 FROM site_permissions sp_ WHERE sp_.site_id=${s}.id AND sp_.user_id=${add(a.id)} AND sp_.permissions <> '[]')`);
  }
  return `(${and.join(' AND ')})`;
}

/** Permissions the actor actually has on a site (all of them for staff and owners). */
export async function effectivePermissions(q: Queryable, a: Actor, siteId: number, clientId: number): Promise<Permission[]> {
  const ai = a.token?.ai;
  if (ai) {
    if ((ai.clientIds.length && !ai.clientIds.includes(clientId)) || (ai.siteIds.length && !ai.siteIds.includes(siteId))) return [];
    const own = await effectivePermissions(q, { ...a, token: { ...a.token!, ai: undefined } }, siteId, clientId);
    return own.filter((p) => ai.permissions.includes(p) || (p === 'view' && ai.permissions.length > 0));
  }
  if (isStaff(a)) return (await hiddenFromStaff(q, a, clientId)) ? [] : [...PERMISSIONS];
  if (a.clientId === clientId && a.clientRole === 'owner') return [...PERMISSIONS];
  if (a.clientId !== clientId) return [];
  const { rows } = await q.query(`SELECT permissions FROM site_permissions WHERE user_id=$1 AND site_id=$2`, [a.id, siteId]);
  const perms = new Set<Permission>(rows[0]?.permissions ?? []);
  if (perms.size) perms.add('view');
  return [...perms];
}

export function planOf(env: { php_memory_max: string; memory_mb: number; cpu_limit: number | string; disk_mb: number }): PlanLimits {
  return { php_memory_max: env.php_memory_max, memory_mb: env.memory_mb, cpu_limit: Number(env.cpu_limit), disk_mb: env.disk_mb };
}

/**
 * Where SFTP clients connect: SFTP_HOST when set, otherwise the server's public address (detected at start-up, never
 * the panel's name when it is behind Cloudflare: Cloudflare only carries the web), otherwise the panel's host name.
 */
export function sftpEndpoint(ctx: Pick<Ctx, 'cfg' | 'dns'>) {
  let host = ctx.cfg.sftpHost || ctx.dns.target || '';
  if (!host) { try { host = new URL(ctx.cfg.publicUrl).hostname; } catch { host = 'localhost'; } }
  return { host, port: ctx.cfg.sftpPort };
}

