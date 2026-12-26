import { createPasswordLink } from '../services/password-links.js';
import { auditChanges } from '../lib/audit-diff.js';
import { FEATURE_KEYS, FEATURES, featureFor, type Feature } from '../lib/features.js';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, AiScope, Ctx, Permission } from '../app-context.js';
import { ensureMailAccount } from './mail.js';
import { assertNotPrivateForStaff, assertSitePermission, effectivePermissions, envFor, hiddenFromStaff, isStaff, notPrivateSql, PERMISSIONS, planOf, requireStaff, requireSuperadmin, sftpEndpoint } from '../app-context.js';
import { audit, encryptSecret, forbidden, HttpError, notFound, randomPassword, slugify } from '../lib/core.js';
import { actorFromApiToken, actorFromToken, assertStrongPassword, createSession, destroySession, renewSession, hashPassword, login, LEGACY_SESSION_COOKIE, SESSION_COOKIE, sessionCookie } from '../services/auth.js';
import { AI_PLAN_HEADER, AI_PLAN_ROUTES, AI_PLAN_SECRET, MCP_INTERNAL_HEADER, MCP_INTERNAL_SECRET, suspendToken } from '../services/token-guard.js';
import { levelOf } from '../lib/ai-policy.js';
import { branchViews, defaults, effectiveSettings, levelAllows, resolveRef, toolOptions, validateSettings, valuesOf } from '../packs.js';
import { createDeployment, enqueue } from '../services/operations.js';
import { branchUsage } from '../services/automation.js';
import { queueMail } from '../services/mail.js';
import { brandingFor, disabledFeatures } from '../services/branding.js';
import { beforeHook } from '../services/modules.js';
import { complianceEnabled } from '../services/edition.js';
import { assertRegistryUsable } from '../services/registry-credentials.js';
import { attachForgeWebhook, usableForge } from '../services/forges.js';
import { provisionalAddress } from '../services/deploy-extras.js';
import { assertDomainsFree, normalizeHost } from '../lib/domain-claims.js';
import { isRepoFullName } from '../lib/forges.js';
import { canImportInto, checkImportSource, importSourceSchema, queueImport } from './imports.js';
import { assertCredentialUsable } from '../services/git-credentials.js';
import { parseGitAddress } from '../lib/git-source.js';
import { isLocalHost } from '../lib/local-host.js';
import { customerHostAllowed } from '../lib/egress.js';
import { isImageRef, startsWithFrom } from '../lib/image-ref.js';
import { placeEnvironment, setPrimaryPlacement } from '../lib/placement.js';
import { serverLoads } from './servers.js';
import { rpFor } from '../services/passkeys.js';
import { checkApproval } from './ai-approvals.js';
import { t } from '../lib/i18n.js';
import { cloudLinkState, cloudReadOnlyRefuses } from '../services/cloud-link.js';
import { newDatabaseHost } from '../lib/database-address.js';
import { applyAccess, grantNewSite, MEMBER_PRESETS, presetPermissions, readAccess } from '../lib/members.js';
import { defaultUiMode } from './preferences.js';

declare module 'fastify' { interface FastifyRequest { actor: Actor | null } }

const id = z.coerce.number().int().positive();
const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(422, t('Invalid data'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
};
const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const auditFor = (a: Actor) => ({ actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip });

/** Refuses a feature switched off by the client's plan. */
export async function requireFeature(q: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }, clientId: number, f: Feature) {
  const off = await disabledFeatures(q as any, clientId);
  if (off.includes(f)) throw new HttpError(403, t('Feature not included in your plan: {value}', { value: FEATURES[f] }), { feature: f });
}

/** A reseller's sites (its own and its sub-clients') stay within the quota the platform gave it. */
async function assertResellerSiteQuota(q: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }, client: { id: number; parent_id: number | null; is_reseller: boolean }) {
  const rid = client.is_reseller ? client.id : client.parent_id;
  if (!rid) return;
  const r = (await q.query(`SELECT reseller_max_sites AS max, (SELECT count(*)::int FROM sites s JOIN clients k ON k.id=s.client_id WHERE k.id=$1 OR k.parent_id=$1) AS n FROM clients WHERE id=$1`, [rid])).rows[0];
  if (r?.max != null && r.n >= r.max) throw new HttpError(409, t('Reseller site quota reached ({max})', { max: r.max }));
}

/**
 * Customers cannot have the server fetch code from its own machine or private network: neither an address written as
 * is (isLocalHost) nor a name resolving to one (lib/egress.ts, with the networks the platform allows).
 */
async function assertCustomerGitHost(a: Actor, repo: string | null | undefined) {
  const addr = repo ? parseGitAddress(repo) : null;
  if (!addr || isStaff(a)) return;
  if (isLocalHost(addr.host) || !(await customerHostAllowed(addr.host))) throw new HttpError(422, t('Local or private Git server address refused'));
}

async function assertSiteQuotas(q: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }, client: { id: number; max_sites: number; parent_id: number | null; is_reseller: boolean }) {
  const count = (await q.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [client.id])).rows[0].n;
  if (count >= client.max_sites) throw new HttpError(409, t('Plan limit reached ({max_sites} sites)', { max_sites: client.max_sites }));
  await assertResellerSiteQuota(q, client);
}

const WEAK_LOGINS = new Set(['admin', 'administrator', 'administrateur', 'root', 'test', 'user', 'wordpress', 'wp', 'webmaster', 'demo', 'guest', 'manager', 'support', 'info', 'contact']);

/**
 * Suspends or reactivates a client: its sites stop or start, its access accounts follow.
 * A reseller's sub-clients follow it; reactivating the reseller only brings back those it suspended.
 */
export async function setClientStatus(ctx: Ctx, a: Actor, cid: number, status: 'active' | 'suspended', reason: string, viaParent = false): Promise<any> {
  const { db } = ctx;
  const client = (await db.query(`UPDATE clients SET status=$2, suspended_via_parent=$3 WHERE id=$1 RETURNING *`, [cid, status, status === 'suspended' && viaParent])).rows[0];
  if (!client) throw notFound(t('Customer'));
  const envs = (await db.query(`SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1 AND e.orchestrator_ref IS NOT NULL`, [cid])).rows;
  for (const e of envs) await enqueue(db, e.id, status === 'suspended' ? 'stop' : 'start', {}, a.id);
  if (status === 'suspended') {
    await db.query(`UPDATE access_accounts SET status='suspended' WHERE environment_id IN (SELECT e.id FROM environments e JOIN sites s ON s.id=e.site_id WHERE s.client_id=$1)`, [cid]);
    for (const u of (await db.query(`SELECT email FROM users WHERE client_id=$1 AND client_role='owner'`, [cid])).rows) await queueMail(db, u.email, 'site.suspended', { site: client.name, reason });
  }
  await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: cid, action: `client.${status}`, details: { reason, ...(viaParent ? { via_reseller: true } : {}) } });
  if (client.is_reseller) {
    const kids = status === 'suspended'
      ? (await db.query(`SELECT id FROM clients WHERE parent_id=$1 AND status='active'`, [cid])).rows
      : (await db.query(`SELECT id FROM clients WHERE parent_id=$1 AND status='suspended' AND suspended_via_parent`, [cid])).rows;
    for (const k of kids) await setClientStatus(ctx, a, k.id, status, status === 'suspended' ? `Revendeur suspendu : ${reason}` : reason, true);
  }
  return client;
}

/** One-click application (WordPress) to install, for a new site or an existing environment. */
export const appBody = z.object({
  kind: z.literal('wordpress'), title: z.string().trim().min(2).max(100), admin_email: z.string().email(),
  admin_user: z.string().regex(/^[a-z0-9._-]{4,40}$/i, t('Id: 4 to 40 letters, digits, . _ -')).refine((u) => !WEAK_LOGINS.has(u.toLowerCase()), t('Id too common (admin, administrator, root, test…): it is the first one bots try')),
  locale: z.enum(['fr_FR', 'en_US', 'es_ES', 'de_DE', 'pt_PT', 'it_IT']).default('fr_FR'),
});

/**
 * Queues the install of an application into an environment (after any queued deployment: one operation at a time).
 * The password is shown once and never stored in clear. `backup` takes a safety backup first (existing environments).
 */
export async function queueAppInstall(ctx: Ctx, a: Actor, env: { id: number; domains: string[] }, app: z.infer<typeof appBody>, opts: { backup?: boolean } = {}) {
  const password = randomPassword(20);
  // Random table prefix instead of the default wp_ (makes blind SQL injection payloads less portable).
  const tablePrefix = `wp${randomBytes(3).toString('hex')}_`;
  const op = await enqueue(ctx.db, env.id, 'app-install', { app: app.kind, title: app.title, locale: app.locale, admin_user: app.admin_user, table_prefix: tablePrefix,
    admin_email: app.admin_email, password_enc: encryptSecret(ctx.cfg.appKey, password), backup: !!opts.backup }, a.id);
  const host = env.domains.find((d) => !d.endsWith('.localhost')) ?? env.domains[0];
  return { operationId: op.id, kind: app.kind, admin_user: app.admin_user, admin_password: password, admin_url: `https://${host}/wp-admin/`, table_prefix: tablePrefix };
}

/** Path of a project's Dockerfile in its repository (checked again by the engine). */
export const dockerfilePathSchema = z.string().max(200).regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+){0,9}$/)
  .refine((p) => !p.split('/').includes('..') && p !== 'Dockerfile.navirack', t('Invalid Dockerfile path'));

/** A repository address: https://…, ssh://… or git@host:owner/repo.git (lib/git-source.ts). */
export const gitRepoSchema = z.string().max(500).refine((v) => parseGitAddress(v) !== null, t('Invalid Git repository address'));

export const inlineDockerfileSchema = z.string().max(65536).refine(startsWithFrom, t('The Dockerfile must start with FROM'));

/** A deploy command: one shell line (or several joined with a line feed), no carriage return or NUL, at most 4000 characters. */
export const deployCommandSchema = z.string().max(4000).refine((v) => !v.includes('\r') && !v.includes('\u0000'), t('Invalid character in the command'));

export const siteBody = z.object({
  client_id: z.number().int(), name: z.string().min(2).max(60), runtime_pack: z.string(), mode: z.enum(['git', 'files']),
  runtime_branch: z.string().optional(), runtime_variant: z.string().optional(), preset: z.string().optional(),
  domain: z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i).optional(),
  git_repo: gitRepoSchema.optional(), git_branch: z.string().optional(),
  /** Private repository: a Git access of the client (deploy key or token), see routes/git-credentials.ts. */
  git_credential_id: z.number().int().positive().optional(),
  /** Private registry access for the images the build pulls (not with a pack build). */
  registry_credential_id: z.number().int().positive().optional(),
  /** Repository picked in a forge connection (see routes/forges.ts): the panel adds the push webhook once the site exists. */
  forge_connection_id: z.number().int().positive().optional(),
  /** Run before traffic moves (migrations) / after the new version serves; see agent/hooks.go. */
  release_command: deployCommandSchema.optional(),
  post_deploy_command: deployCommandSchema.optional(),
  forge_repo: z.string().refine(isRepoFullName, t('Invalid repository name')).optional(),
  app: appBody.optional(),
  /** Migration: archive (cPanel backup, WordPress or static site) imported right after the first deploy, see routes/imports.ts. */
  import_source: importSourceSchema.optional(),
  /** « dockerfile »: build the repository's own Dockerfile (Git mode) instead of the pack's. */
  build_mode: z.enum(['pack', 'dockerfile', 'image', 'inline']).optional(),
  /** « image »: a ready-made image to run (registry/name:tag or @sha256 digest). */
  source_image: z.string().max(300).refine(isImageRef, t('Invalid image reference')).optional(),
  /** « inline »: a Dockerfile written in the panel (with the Git repository as context, if any). */
  inline_dockerfile: inlineDockerfileSchema.optional(),
  dockerfile_path: dockerfilePathSchema.optional(),
  app_port: z.number().int().min(1).max(65535).optional(),
  /** Settings chosen at creation (PHP extensions, tools, system packages…), over the preset's; checked like any change. */
  settings: z.record(z.string(), z.unknown()).optional(),
});

/** Creates a site and its production environment with every panel check (also offered to extension modules, see extensions/types.ts). */
export async function createSite(ctx: Ctx, a: Actor, b: z.infer<typeof siteBody>, extra: { env_vars?: Record<string, string> } = {}) {
  const { db } = ctx;
  if (!isStaff(a) && !(a.clientId === b.client_id && a.clientRole === 'owner')) throw forbidden();
  await assertNotPrivateForStaff(db, a, b.client_id);
  const pack = ctx.packs.get(b.runtime_pack);
  if (!pack) throw new HttpError(422, 'Technologie inconnue');
  if (b.app && (pack.id !== 'php' || b.mode !== 'files')) throw new HttpError(422, t('WordPress installs on a PHP site in files mode'));
  if (!isStaff(a)) { if (b.mode === 'git') await requireFeature(db, b.client_id, 'git'); if (b.app) await requireFeature(db, b.client_id, 'wordpress'); }
  await beforeHook(ctx, 'before:site.create', { client_id: b.client_id, name: b.name, runtime_pack: b.runtime_pack, mode: b.mode, domain: b.domain ?? null, git_repo: b.git_repo ?? null, app: b.app?.kind ?? null, actor_id: a.id });
  // A ready-made image brings its own runtime: the pack only labels the site, its modes do not apply.
  if (b.build_mode !== 'image' && !pack.modes.includes(b.mode)) throw new HttpError(422, t('The {mode} mode is not available for {name}', { mode: b.mode, name: pack.name }));
  if (b.mode === 'git' && !b.git_repo) throw new HttpError(422, t('Git repository required in Git mode'));
  if (b.import_source) {
    if (b.app || b.mode !== 'files' || (b.build_mode && b.build_mode !== 'pack') || !canImportInto(pack.id)) throw new HttpError(422, t('Import available for PHP sites (WordPress included) and static sites'));
    await checkImportSource(a, b.import_source);
  }
  await assertCustomerGitHost(a, b.git_repo);
  if (b.build_mode === 'dockerfile' && b.mode !== 'git') throw new HttpError(422, t('The project Dockerfile mode needs a Git repository'));
  if (b.build_mode === 'image' && !b.source_image) throw new HttpError(422, t('Image reference required'));
  if (b.build_mode === 'image' && b.mode !== 'files') throw new HttpError(422, t('A ready-made image needs no Git repository'));
  if (b.build_mode === 'inline' && !b.inline_dockerfile) throw new HttpError(422, t('Dockerfile required'));
  if ((b.source_image && b.build_mode !== 'image') || (b.inline_dockerfile && b.build_mode !== 'inline')) throw new HttpError(422, t('Choose the matching build mode'));
  if (b.git_credential_id) await assertCredentialUsable(db, a, b.git_credential_id, b.client_id, b.git_repo ?? null);
  if (b.forge_connection_id || b.forge_repo) {
    if (!b.forge_connection_id || !b.forge_repo || b.mode !== 'git') throw new HttpError(422, t('A forge repository needs Git mode, the connection and the repository'));
    await usableForge(db, a, b.forge_connection_id, b.client_id);
  }
  if (b.registry_credential_id) {
    if (!b.build_mode || b.build_mode === 'pack') throw new HttpError(422, t('A registry access is for an image, inline or project Dockerfile build'));
    await assertRegistryUsable(db, a, b.registry_credential_id, b.client_id, b.build_mode === 'image' ? b.source_image ?? null : null);
  }
  const client = (await db.query(`SELECT c.*, p.max_sites FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [b.client_id])).rows[0];
  if (!client) throw notFound(t('Customer'));
  if (client.status !== 'active') throw new HttpError(409, 'Client suspendu');
  // Early answer before the checks below; counted again under lock when the site is written.
  await assertSiteQuotas(db, client);
  // Checked before anything is written, so a refused choice never leaves a site without environment.
  if (b.preset && !pack.presets?.[b.preset]) throw new HttpError(422, t('Unknown preset'));
  if (b.settings && Object.keys(b.settings).length) {
    const plan = (await db.query(`SELECT * FROM plans WHERE id=$1`, [client.plan_id])).rows[0];
    validateSettings(pack, planOf(plan), a.role, b.settings);
  }
  const site = await db.tx(async (q) => {
    // Parallel creations for one customer (or one reseller's customers) queue on these rows, so each one counts the
    // sites the previous ones wrote: a burst of requests cannot go past the plan or reseller quota.
    await q.query(`SELECT id FROM clients WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [[client.id, client.is_reseller ? client.id : client.parent_id].filter(Boolean)]);
    await assertSiteQuotas(q, client);
    const slug = slugify(b.name);
    if ((await q.query(`SELECT 1 FROM sites WHERE client_id=$1 AND slug=$2`, [b.client_id, slug])).rows.length) throw new HttpError(409, t('A site already has this name'));
    const s = (await q.query(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [b.client_id, b.name, slug, b.runtime_pack, b.mode])).rows[0];
    await audit(q, { ...auditFor(a), clientId: b.client_id, action: 'site.created', details: { name: b.name, pack: b.runtime_pack } });
    await grantNewSite(q, s.id, b.client_id);
    return s;
  });
  const env = await createEnvironment(ctx, a, site, client, {
    name: 'production', branch: b.runtime_branch, variant: b.runtime_variant, preset: b.preset, chosen: b.settings,
    domain: b.domain, git_repo: b.git_repo, git_branch: b.git_branch ?? 'main', git_credential_id: b.git_credential_id ?? null, registry_credential_id: b.registry_credential_id ?? null, forge_connection_id: b.forge_connection_id ?? null, forge_repo: b.forge_repo ?? null, release_command: b.release_command?.trim() || null, post_deploy_command: b.post_deploy_command?.trim() || null,
    build: { mode: b.build_mode ?? 'pack', dockerfile_path: b.dockerfile_path ?? null, app_port: b.app_port ?? null, source_image: b.source_image ?? null, inline_dockerfile: b.inline_dockerfile ?? null }, env_vars: extra.env_vars,
  }).catch(async (e) => {
    // Refused (domain already used, no room on the server…): the name must be free for the next try.
    await db.query(`DELETE FROM sites WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM environments WHERE site_id=$1)`, [site.id]);
    throw e;
  });
  // Push-to-deploy set up on the forge; a refusal there does not undo the site, it is reported.
  const webhook_warning = b.forge_connection_id ? await attachForgeWebhook(ctx, env) : null;
  if (b.app) {
    const { operationId: _, ...app } = await queueAppInstall(ctx, a, env, b.app);
    return { site, environment: env, app, ...(webhook_warning ? { webhook_warning } : {}) };
  }
  // The import waits behind the first deploy (one operation at a time per environment).
  const imported = b.import_source ? await queueImport(ctx, a, { id: env.id, client_id: b.client_id }, b.import_source) : null;
  return { site, environment: env, ...(imported ? { import: imported.import } : {}), ...(webhook_warning ? { webhook_warning } : {}) };
}

export function registerApi(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.decorateRequest('actor', null);
  // Account suspended in Navirack Cloud (services/cloud-link.ts): sites keep running, changes are refused.
  const refuseIfCloudReadOnly = (req: FastifyRequest) => {
    if (cloudReadOnlyRefuses(req.method, req.url)) throw new HttpError(423, t('Account suspended by Navirack Cloud: the panel is read-only until the invoice is paid'), { reason: 'cloud_read_only' });
  };
  const gateFeature = async (req: FastifyRequest) => {
    const a = req.actor;
    if (!a || isStaff(a) || !a.clientId) return;
    const f = featureFor(req.method, req.url);
    if (f) await requireFeature(db, a.clientId, f);
  };
  app.addHook('onRequest', async (req, reply) => {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    // /api/agent/*: secondary servers' agents, authenticated by their own server token (routes/servers.ts).
    if (bearer && req.url.startsWith('/api/') && !req.url.startsWith('/api/agent/')) {
      req.actor = await actorFromApiToken(db, bearer, req.ip);
      if (!req.actor) throw new HttpError(401, t('Invalid or expired API token'));
      // Tokens never manage the account itself (password, 2FA, tokens, impersonation, sessions).
      if (/^\/api\/(auth\/|me\/(profile|email|notification-prefs|password|2fa|tokens|passkeys|ai-access|ai-approvals)|ai-approvals|oauth\/|tokens|users\/\d+\/impersonate|impersonation)/.test(req.url)) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
      if (ctx.cfg.requireStaff2fa && isStaff(req.actor) && !req.actor.mfa && !req.actor.service) throw new HttpError(403, t('Turn on two-factor authentication to continue'), { require2fa: true });
      // /api/mcp is a POST endpoint whose tools re-enter the API with the same token (read-only enforced there).
      const path = req.url.split('?')[0];
      const write = req.method !== 'GET' && req.method !== 'HEAD';
      if (req.actor.token!.readOnly && write && path !== '/api/mcp') throw new HttpError(403, t('This token is read-only'));
      const ai = req.actor.token!.ai;
      if (ai) await enforceAiPolicy(req, ai);
      // Rate limit per token. The MCP server counts its own tool calls (by tool, read or write); its calls back
      // into the API carry a per-process secret header and are not counted twice.
      if (path !== '/api/mcp' && req.headers[MCP_INTERNAL_HEADER] !== MCP_INTERNAL_SECRET) {
        const t = ctx.tokenGuard.take(req.actor.token!.id, write);
        if (!t.ok) {
          reply.header('retry-after', String(t.retryAfter));
          throw new HttpError(429, t.message, { retryAfter: t.retryAfter });
        }
      }
      await gateFeature(req);
      refuseIfCloudReadOnly(req);
      return;
    }
    const cookie = sessionCookie(req.cookies);
    req.actor = await actorFromToken(db, cookie, req.ip);
    if (req.actor && cookie && req.url.startsWith('/api/') && await renewSession(db, cookie, ctx.cfg.sessionTtlHours)) setCookie(reply, cookie, ctx.cfg.sessionTtlHours);
    await gateFeature(req);
    if (req.actor) refuseIfCloudReadOnly(req);
    // A read-only support session looks but never changes anything (except leaving it and signing out).
    if (req.actor?.impersonation?.readOnly && req.method !== 'GET' && req.method !== 'HEAD' && req.url.startsWith('/api/')
        && !/^\/api\/auth\/(stop-impersonation|logout)(\?|$)/.test(req.url)) {
      throw new HttpError(403, t('Read-only support session: changes are not allowed'));
    }
    // Staff without a second factor (TOTP or passkey) may only enroll one (compliance control B1).
    const a = req.actor;
    if (a && ctx.cfg.requireStaff2fa && isStaff(a) && !a.mfa && !a.impersonatorId && req.url.startsWith('/api/')
        && !/^\/api\/(me|auth\/logout|me\/2fa\/(setup|enable)|me\/passkeys(\/register\/(options|verify))?)(\?|$)/.test(req.url)) {
      throw new HttpError(403, t('Turn on two-factor authentication to continue'), { require2fa: true });
    }
  });

  // Circuit breaker: a token refused too often (403/404) in a short time is suspended and its owner warned.
  /**
   * AI accesses (lib/ai-policy.ts): the plan must include AI agents (client accounts), the route's risk level must be
   * within the access's level (N3 waits for the approval of phase 2, N4 never), and actions count against a daily budget.
   */
  async function enforceAiPolicy(req: FastifyRequest, ai: AiScope) {
    const a = req.actor!;
    if (!isStaff(a) && a.clientId) await requireFeature(db, a.clientId, 'ai_agents');
    const params = (req.params ?? {}) as Record<string, string>;
    let level = await levelOf(req.method, req.routeOptions?.url, params, async () =>
      !!params.id && (await db.query(`SELECT 1 FROM environments WHERE id=$1 AND name='production'`, [Number(params.id) || 0])).rows.length > 0);
    // A step of an applied plan (a private database for the site it created) runs at the plan's level.
    if (level === 4 && req.headers[AI_PLAN_HEADER] === AI_PLAN_SECRET && AI_PLAN_ROUTES.has(`${req.method} ${req.routeOptions?.url}`)) level = 2;
    (req as any).aiLevel = level;
    const refuse = async (reason: string, message: string, status = 403): Promise<never> => {
      await audit(db, { actorId: a.id, ip: a.ip, clientId: a.clientId, action: 'ai.refused',
        details: { access: ai.name, token: a.token!.id, method: req.method, route: req.routeOptions?.url ?? null, level, reason } });
      throw new HttpError(status, message, { aiLevel: level, reason });
    };
    if (level === 4) await refuse('forbidden', t('Action forbidden to AI agents (level N4): do it yourself from the panel'));
    if (level > ai.maxLevel) await refuse('level', t('This AI access is limited to level N{max}; this action is level N{level}', { max: ai.maxLevel, level }));
    // N3, or a production change (N2) after the access read third-party text: held until the owner approves this exact
    // request in the panel (routes/ai-approvals.ts). The check needs the body, so it runs before the handler.
    if (level === 3) (req as any).aiApproval = 'level';
    else if (level === 2 && ai.tainted && await isProductionTarget(req)) {
      if (ai.maxLevel < 3) await refuse('tainted', t('This AI access read text written by third parties a moment ago: production changes then need an approval, which this access (level N{max}) cannot ask for. Do it from the panel.', { max: ai.maxLevel }));
      (req as any).aiApproval = 'tainted';
    }
    if (level >= 1 && !ctx.tokenGuard.spend(a.token!.id, ai.dailyBudget)) {
      await refuse('budget', t('Daily budget of this AI access reached ({budget} actions a day)', { budget: ai.dailyBudget }), 429);
    }
  }

  const isProductionTarget = async (req: FastifyRequest) => {
    const params = (req.params ?? {}) as Record<string, string>;
    if (!req.routeOptions?.url?.startsWith('/api/environments/:id')) return true; // unknown target: treated as production
    return (await db.query(`SELECT 1 FROM environments WHERE id=$1 AND name='production'`, [Number(params.id) || 0])).rows.length > 0;
  };
  app.addHook('preHandler', async (req) => {
    const reason = (req as any).aiApproval as 'level' | 'tainted' | undefined;
    if (!reason) return;
    if (/multipart\//.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(403, t('An AI agent cannot upload files: do it from the panel'));
    const r = await checkApproval(db, ctx.cfg.publicUrl, req, reason);
    if (r.ok) { (req as any).aiApprovalId = r.approvalId; return; }
    throw new HttpError(428, t('Waiting for your approval: open {url} in the panel, check the action and approve it with your passkey or two-factor code. Then repeat the same request (within 10 minutes).', { url: r.url }),
      { approval_id: r.approvalId, approval_url: r.url, reason: 'approval_pending' });
  });

  app.addHook('onResponse', async (req, reply) => {
    // Every action of an AI access is journaled with its level and outcome (reads are in the MCP server's journal).
    const ai = req.actor?.token?.ai, lvl = (req as any).aiLevel;
    if (ai && typeof lvl === 'number' && lvl >= 1) {
      try {
        await audit(db, { actorId: req.actor!.id, ip: req.actor!.ip, clientId: req.actor!.clientId, action: 'ai.action',
          details: { access: ai.name, token: req.actor!.token!.id, method: req.method, route: req.routeOptions?.url ?? null,
            id: (req.params as any)?.id ?? null, level: lvl, status: reply.statusCode, approval: (req as any).aiApprovalId ?? null } });
      } catch (e) { req.log.error(e, 'ai audit failed'); }
    }
  });
  app.addHook('onResponse', async (req, reply) => {
    // Module service accounts are left out: they have no profile page where the token could be reactivated.
    const t = req.actor?.token;
    if (!t || req.actor!.service || (reply.statusCode !== 403 && reply.statusCode !== 404)) return;
    if (ctx.tokenGuard.failure(t.id)) {
      try { await suspendToken(db, t.id, ctx.cfg.tokenFailuresMax, req.ip); } catch (e) { req.log.error(e, 'token suspension failed'); }
    }
  });

  // ------------------------------------------------------------------ auth
  app.post('/api/auth/login', async (req, reply) => {
    if (!ctx.cfg.authPassword) throw new HttpError(403, t('Password sign-in is turned off: use an e-mail code or a passkey'));
    const body = parse(z.object({ email: z.string().email(), password: z.string().min(1), code: z.string().optional(), passkey: z.any().optional() }), req.body);
    const { token, user } = await login(db, rpFor(ctx.cfg), body.email, body.password, req.ip, ctx.cfg.sessionTtlHours, { code: body.code, passkey: body.passkey });
    setCookie(reply, token, ctx.cfg.sessionTtlHours);
    return { id: user.id, name: user.name, role: user.role };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const t = sessionCookie(req.cookies);
    if (t) await destroySession(db, t);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    if (req.cookies[LEGACY_SESSION_COOKIE]) reply.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', async (req) => {
    const a = me(req);
    const client = a.clientId ? (await db.query(`SELECT id, name, slug, status, is_reseller, parent_id FROM clients WHERE id=$1`, [a.clientId])).rows[0] : null;
    const off = a.clientId ? await disabledFeatures(db, a.clientId) : [];
    const uiMode = (await db.query(`SELECT view_mode FROM users WHERE id=$1`, [a.id])).rows[0]?.view_mode ?? null;
    return { ...a, client, uiMode: uiMode ?? defaultUiMode(a), uiModeChosen: uiMode !== null, permissions: PERMISSIONS, features: FEATURE_KEYS.filter((f) => !off.includes(f)), edition: ctx.cfg.edition, cloudReadOnly: cloudLinkState.readOnly, compliance: isStaff(a) ? await complianceEnabled(ctx) : undefined, require2fa: ctx.cfg.requireStaff2fa && isStaff(a) && !a.mfa };
  });

  // Support sessions opened on the customer's account: who, when, why, read-only or not, and how many changes were made.
  // An owner sees every user of the customer; a collaborator the sessions opened as themselves.
  app.get('/api/me/support-access', async (req) => {
    const a = me(req);
    if (!a.clientId || a.role !== 'client') return [];
    const all = a.clientRole === 'owner';
    const rows = (await db.query(
      `SELECT e.id, e.at, e.details, s.name AS staff_name, s.email AS staff_email,
              (SELECT min(x.at) FROM audit_events x WHERE x.action='auth.impersonate_end' AND x.actor_id=e.actor_id AND x.client_id=e.client_id
                  AND x.at >= e.at AND x.at <= e.at + interval '1 hour' AND (x.details->>'userId')::int = (e.details->>'userId')::int) AS ended_at
         FROM audit_events e LEFT JOIN users s ON s.id=e.actor_id
        WHERE e.client_id=$1 AND e.action='auth.impersonate' AND ($2::boolean OR (e.details->>'userId')::int = $3)
        ORDER BY e.id DESC LIMIT 100`, [a.clientId, all, a.id])).rows;
    const out = [];
    for (const r of rows) {
      const until = r.ended_at ?? new Date(new Date(r.at).getTime() + 3600_000);
      const changes = Number((await db.query(`SELECT count(*)::int AS n FROM audit_events WHERE client_id=$1 AND impersonator_id IS NOT NULL AND actor_id=$2 AND at >= $3 AND at <= $4`,
        [a.clientId, Number(r.details.userId), r.at, until])).rows[0].n);
      out.push({ id: r.id, at: r.at, ended_at: r.ended_at, staff: r.staff_name ?? r.staff_email ?? null, user: r.details.email ?? null,
        reason: r.details.reason ?? null, read_only: !!r.details.read_only, changes });
    }
    return out;
  });

  // Public: the login page shows the branding of the host name it is served on.
  app.get('/api/branding', async (req) => brandingFor(db, req.actor?.clientId ?? null, req.headers.host));

  app.get('/api/features', async (req) => { me(req); return Object.entries(FEATURES).map(([key, label]) => ({ key, label })); });

  app.post('/api/auth/impersonate/:userId', async (req, reply) => {
    const a = me(req); requireStaff(a);
    const target = (await db.query(`SELECT * FROM users WHERE id=$1 AND role='client'`, [parse(id, (req.params as any).userId)])).rows[0];
    if (!target) throw notFound('Utilisateur');
    // Never « as » a member of the team, even on their customer side.
    if (target.staff_role) throw new HttpError(403, t('This user is a member of the team: nobody can sign in as them'));
    // A private customer's account is never opened by the hosting team.
    if (await hiddenFromStaff(db, a, target.client_id)) throw new HttpError(403, t('This customer is private: the hosting team cannot sign in as its users'));
    // Every support session says why it is opened; the customer sees it in their profile (GET /api/me/support-access).
    const b = parse(z.object({ reason: z.string().trim().min(5).max(300), read_only: z.boolean().default(false) }), req.body ?? {});
    if (a.impersonatorId) throw new HttpError(403, t('Not possible while signed in “as” someone else'));
    const token = await createSession(db, target.id, req.ip, 1, a.id, { reason: b.reason, readOnly: b.read_only });
    await audit(db, { ...auditFor(a), clientId: target.client_id, action: 'auth.impersonate', details: { userId: target.id, email: target.email, reason: b.reason, read_only: b.read_only } });
    setCookie(reply, token, 1);
    return { ok: true };
  });

  app.post('/api/auth/stop-impersonation', async (req, reply) => {
    const a = me(req);
    if (!a.impersonatorId) throw new HttpError(400, 'Aucune impersonation en cours');
    await destroySession(db, sessionCookie(req.cookies)!);
    await audit(db, { actorId: a.impersonatorId, clientId: a.clientId, action: 'auth.impersonate_end', details: { userId: a.id, email: a.email }, ip: req.ip });
    setCookie(reply, await createSession(db, a.impersonatorId, req.ip, ctx.cfg.sessionTtlHours), ctx.cfg.sessionTtlHours);
    const back = (await db.query(`SELECT role, staff_role FROM users WHERE id=$1`, [a.impersonatorId])).rows[0];
    return { ok: true, redirect: back?.role === 'client' && !back.staff_role ? '/reseller' : '/clients' };
  });

  // ------------------------------------------------------------------ live events (SSE)
  app.get('/api/events', async (req, reply) => {
    const a = me(req);
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const allowedEnvs = new Set<number>();
    let loadedAt = 0;
    // Staff do not receive the events of private customers (refreshed every 10 s).
    const privateClients = new Set<number>();
    let privateAt = 0;
    const refreshPrivate = async () => {
      if (Date.now() - privateAt < 10_000) return;
      const { rows } = await db.query(`SELECT id FROM clients WHERE private`);
      privateClients.clear(); rows.forEach((r) => privateClients.add(r.id)); privateAt = Date.now();
    };
    const refreshScope = async () => {
      if (isStaff(a) || a.clientRole === 'owner' || Date.now() - loadedAt < 10_000) return;
      const { rows } = await db.query(`SELECT e.id FROM environments e JOIN site_permissions sp ON sp.site_id=e.site_id WHERE sp.user_id=$1`, [a.id]);
      allowedEnvs.clear(); rows.forEach((r) => allowedEnvs.add(r.id)); loadedAt = Date.now();
    };
    const onEvent = async (e: any) => {
      if (isStaff(a)) { if (e.clientId) { await refreshPrivate(); if (privateClients.has(e.clientId)) return; } }
      else {
        if (e.clientId !== a.clientId) return;
        if (a.clientRole !== 'owner') { await refreshScope(); if (e.environmentId && !allowedEnvs.has(e.environmentId)) return; }
      }
      reply.raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    ctx.bus.on('event', onEvent);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => { clearInterval(ping); ctx.bus.off('event', onEvent); });
  });

  // ------------------------------------------------------------------ dashboard
  app.get('/api/dashboard', async (req) => {
    const a = me(req);
    const scope = isStaff(a) ? `WHERE ${notPrivateSql('s.client_id')}` : 'WHERE s.client_id = $1';
    const params = isStaff(a) ? [] : [a.clientId];
    const envs = (await db.query(`SELECT e.status, count(*)::int AS n FROM environments e JOIN sites s ON s.id=e.site_id ${scope} GROUP BY e.status`, params)).rows;
    const deps = (await db.query(
      `SELECT d.id, d.number, d.status, d.trigger, d.created_at, e.id AS environment_id, e.slug AS environment, s.name AS site
         FROM deployments d JOIN environments e ON e.id=d.environment_id JOIN sites s ON s.id=e.site_id ${scope}
        ORDER BY d.id DESC LIMIT 10`, params)).rows;
    const sites = (await db.query(`SELECT count(*)::int AS n FROM sites s ${scope}`, params)).rows[0].n;
    const clients = isStaff(a) ? (await db.query(`SELECT count(*)::int AS n FROM clients`)).rows[0].n : null;
    return { environments: envs, recentDeployments: deps, sites, clients };
  });

  // ------------------------------------------------------------------ plans & clients (staff)
  app.get('/api/plans', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT p.*, (SELECT count(*)::int FROM clients c WHERE c.plan_id=p.id) AS clients,
                                   (SELECT COALESCE(max(n),0)::int FROM (SELECT count(*) AS n FROM sites s JOIN clients c ON c.id=s.client_id WHERE c.plan_id=p.id GROUP BY c.id) x) AS max_sites_used
                              FROM plans p ORDER BY p.id`)).rows;
  });
  const planBody = z.object({ name: z.string().trim().min(2).max(40), max_sites: z.number().int().min(1).max(1000), cpu_limit: z.number().positive().max(1024), memory_mb: z.number().int().min(128).max(16_777_216),
    disk_mb: z.number().int().min(256), php_memory_max: z.string().regex(/^\d+[MG]$/), backup_retention_days: z.number().int().min(1).max(365), allow_sleep: z.boolean().default(true),
    mail_per_hour: z.number().int().min(0).max(100000).default(100), mail_per_day: z.number().int().min(0).max(1000000).default(500),
    mailboxes_max: z.number().int().min(0).max(10000).default(10), mailbox_quota_mb: z.number().int().min(100).max(1048576).default(2048),
    backups_per_day_max: z.number().int().min(1).max(24).default(4),
    disabled_features: z.array(z.enum(FEATURE_KEYS as [Feature, ...Feature[]])).max(20).default(['ai_agents']) })
    .refine((p) => p.mail_per_day >= p.mail_per_hour, { message: t('The daily quota must be at least the hourly quota'), path: ['mail_per_day'] });
  const PLAN_COLS = ['name', 'max_sites', 'cpu_limit', 'memory_mb', 'disk_mb', 'php_memory_max', 'backup_retention_days', 'allow_sleep', 'mail_per_hour', 'mail_per_day', 'mailboxes_max', 'mailbox_quota_mb', 'backups_per_day_max', 'disabled_features'] as const;
  app.post('/api/plans', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const b = parse(planBody, req.body);
    if ((await db.query(`SELECT 1 FROM plans WHERE lower(name)=lower($1)`, [b.name])).rows.length) throw new HttpError(409, t('A plan already has this name'));
    const r = (await db.query(`INSERT INTO plans (${PLAN_COLS.join(',')}) VALUES (${PLAN_COLS.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, PLAN_COLS.map((k) => b[k]))).rows[0];
    await audit(db, { ...auditFor(a), action: 'plan.created', details: { name: b.name } });
    return r;
  });
  app.put('/api/plans/:id', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const pid = parse(id, (req.params as any).id);
    const b = parse(planBody, req.body);
    const used = Number((await db.query(`SELECT COALESCE(max(n),0)::int AS n FROM (SELECT count(*) AS n FROM sites s JOIN clients c ON c.id=s.client_id WHERE c.plan_id=$1 GROUP BY c.id) x`, [pid])).rows[0].n);
    if (b.max_sites < used) throw new HttpError(422, t('A customer on this plan already has {used} sites', { used }), { max_sites: t('at least {used}', { used }) });
    if ((await db.query(`SELECT 1 FROM plans WHERE lower(name)=lower($1) AND id<>$2`, [b.name, pid])).rows.length) throw new HttpError(409, t('A plan already has this name'));
    const prevPlan = (await db.query(`SELECT * FROM plans WHERE id=$1`, [pid])).rows[0];
    const r = (await db.query(`UPDATE plans SET ${PLAN_COLS.map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1 RETURNING *`, [pid, ...PLAN_COLS.map((k) => b[k])])).rows[0];
    if (!r) throw notFound('Forfait');
    // Limits are applied by the engine at the next deployment of each environment.
    await audit(db, { ...auditFor(a), action: 'plan.updated', details: { ...b, ...auditChanges(prevPlan ?? {}, r, PLAN_COLS) } });
    return r;
  });

  app.get('/api/clients', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT c.*, p.name AS plan_name, (SELECT count(*)::int FROM sites s WHERE s.client_id=c.id) AS sites,
                                   pc.name AS parent_name, (SELECT count(*)::int FROM clients k WHERE k.parent_id=c.id) AS sub_clients
                               FROM clients c JOIN plans p ON p.id=c.plan_id LEFT JOIN clients pc ON pc.id=c.parent_id ORDER BY c.name`)).rows;
  });

  app.post('/api/clients', async (req) => {
    const a = me(req); requireStaff(a);
    const b = parse(z.object({ name: z.string().min(2), plan_id: z.number().int(),
      // A name and a plan are enough: the owner can be invited later from the customer's page.
      owner: z.object({ name: z.string().min(2), email: z.string().email() }).nullish(),
      private: z.boolean().default(false) }), req.body);
    // Only an owner can lift the private mode, and the team cannot add one afterwards: nobody could open the account.
    if (b.private && !b.owner) throw new HttpError(422, t('A private customer needs an owner: add one first'));
    return db.tx(async (q) => {
      let slug = slugify(b.name);
      if ((await q.query(`SELECT 1 FROM clients WHERE slug=$1`, [slug])).rows.length) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
      const client = (await q.query(`INSERT INTO clients (name, slug, plan_id, private, private_since) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [b.name, slug, b.plan_id, b.private, b.private ? new Date() : null])).rows[0];
      const user = b.owner ? await createUser(q, { ...b.owner, role: 'client', clientId: client.id, clientRole: 'owner' }, ctx.cfg.publicUrl) : null;
      await audit(q, { ...auditFor(a), clientId: client.id, action: 'client.created', details: { name: b.name, private: b.private } });
      // A private customer chooses its own password from the invitation e-mail: the team never holds it.
      return { client, owner: user ? { id: user.id, email: user.email } : null, initialPassword: b.private ? undefined : user?.initialPassword };
    });
  });

  app.get('/api/clients/:id', async (req) => {
    const a = me(req);
    const cid = parse(id, (req.params as any).id);
    if (!isStaff(a) && a.clientId !== cid) throw notFound();
    const client = (await db.query(`SELECT c.*, p.name AS plan_name, p.max_sites, (SELECT count(*)::int FROM sites s WHERE s.client_id=c.id) AS sites_count FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [cid])).rows[0];
    if (!client) throw notFound(t('Customer'));
    const users = (await db.query(`SELECT id, name, email, client_role, member_preset, all_sites, mail_access, disabled, created_at FROM users WHERE client_id=$1 ORDER BY id`, [cid])).rows;
    return { ...client, users };
  });

  app.post('/api/clients/:id/status', async (req) => {
    const a = me(req); requireStaff(a);
    const cid = parse(id, (req.params as any).id);
    const b = parse(z.object({ status: z.enum(['active', 'suspended']), reason: z.string().min(3) }), req.body);
    return setClientStatus(ctx, a, cid, b.status, b.reason);
  });

  // client users (owner manages collaborators; staff manages everyone)
  app.post('/api/clients/:id/users', async (req) => {
    const a = me(req);
    const cid = parse(id, (req.params as any).id);
    if (!isStaff(a) && !(a.clientId === cid && a.clientRole === 'owner')) throw forbidden();
    // Adding an owner would hand the team the keys of a private customer.
    if (await hiddenFromStaff(db, a, cid)) throw new HttpError(403, t('This customer is private: only its owners manage its users'));
    const b = parse(z.object({ name: z.string().min(2), email: z.string().email(), client_role: z.enum(['owner', 'collaborator']), access: memberAccessBody.optional() }), req.body);
    if (b.access && b.client_role !== 'collaborator') throw new HttpError(422, t('An owner has every right: no access to choose'));
    const u = await db.tx(async (q) => {
      const row = await createUser(q, { name: b.name, email: b.email, role: 'client', clientId: cid, clientRole: b.client_role }, ctx.cfg.publicUrl);
      const access = b.access ? await applyAccess(q, row.id, cid, toAccess(b.access)) : null;
      await audit(q, { ...auditFor(a), clientId: cid, action: 'user.created', details: { email: b.email, role: b.client_role, ...(access ? { access } : {}) } });
      return row;
    });
    return { id: u.id, email: u.email, initialPassword: u.initialPassword };
  });

  // A collaborator's access in one go: a role preset, every site (present and future) or some of them, and mail.
  app.put('/api/clients/:id/users/:userId/access', async (req) => {
    const a = me(req);
    const cid = parse(id, (req.params as any).id), userId = parse(id, (req.params as any).userId);
    if (!isStaff(a) && a.clientId !== cid) throw notFound();
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    await assertNotPrivateForStaff(db, a, cid);
    const target = (await db.query(`SELECT id, email, staff_role FROM users WHERE id=$1 AND client_id=$2 AND client_role='collaborator'`, [userId, cid])).rows[0];
    if (!target) throw notFound('Collaborateur');
    const b = parse(memberAccessBody, req.body);
    return db.tx(async (q) => {
      const before = await readAccess(q, userId, cid);
      const after = await applyAccess(q, userId, cid, toAccess(b));
      await audit(q, { ...auditFor(a), clientId: cid, action: 'user.access_updated', details: { email: target.email, ...auditChanges(flatAccess(before), flatAccess(after)) } });
      return after;
    });
  });

  app.put('/api/sites/:siteId/permissions/:userId', async (req) => {
    const a = me(req);
    const siteId = parse(id, (req.params as any).siteId), userId = parse(id, (req.params as any).userId);
    const site = (await db.query(`SELECT * FROM sites WHERE id=$1`, [siteId])).rows[0];
    if (!site) throw notFound('Site');
    if (!isStaff(a) && !(a.clientId === site.client_id && a.clientRole === 'owner')) throw forbidden();
    await assertNotPrivateForStaff(db, a, site.client_id);
    const target = (await db.query(`SELECT * FROM users WHERE id=$1 AND client_id=$2 AND client_role='collaborator'`, [userId, site.client_id])).rows[0];
    if (!target) throw notFound('Collaborateur');
    const body = parse(z.object({ permissions: z.array(z.enum(PERMISSIONS)) }), req.body);
    // Same rule as the presets (lib/members.ts): any right implies seeing the site; no right at all removes it from their list.
    const b = { permissions: presetPermissions({ preset: 'custom', permissions: body.permissions }) };
    const prevPerms: string[] = (await db.query(`SELECT permissions FROM site_permissions WHERE user_id=$1 AND site_id=$2`, [userId, siteId])).rows[0]?.permissions ?? [];
    if (b.permissions.length) {
      await db.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,$3)
                      ON CONFLICT (user_id, site_id) DO UPDATE SET permissions=EXCLUDED.permissions`, [userId, siteId, JSON.stringify(b.permissions)]);
    } else await db.query(`DELETE FROM site_permissions WHERE user_id=$1 AND site_id=$2`, [userId, siteId]);
    // Rights set site by site no longer follow a preset nor « all sites ».
    await db.query(`UPDATE users SET member_preset='custom', all_sites=FALSE, all_sites_permissions='[]' WHERE id=$1 AND (all_sites OR member_preset IS DISTINCT FROM 'custom')`, [userId]);
    await audit(db, { ...auditFor(a), clientId: site.client_id, action: 'permissions.updated', details: { siteId, userId, permissions: b.permissions, ...auditChanges({ permissions: [...prevPerms].sort() }, { permissions: [...b.permissions].sort() }) } });
    return { ok: true };
  });

  // ------------------------------------------------------------------ catalog
  app.get('/api/catalog', async (req) => {
    const a = me(req);
    // Staff see how many environments use each version; a client also sees the versions its own sites still use.
    const usage = await branchUsage(ctx, isStaff(a) ? undefined : a.clientId ?? -1);
    const used = (p: string, b: string) => usage.get(`${p}/${b}`) ?? 0;
    return [...ctx.packs.values()].map((p) => ({
      id: p.id, name: p.name, tier: p.tier, modes: p.modes,
      variants: Object.entries(p.variants).map(([key, v]) => ({ key, label: v.label, default: !!v.default })),
      branches: branchViews(p).filter((b) => isStaff(a) || b.status === 'managed' || b.status === 'legacy' || used(p.id, b.branch) > 0)
        .map((b) => (isStaff(a) ? { ...b, inUse: used(p.id, b.branch) } : b)),
      presets: Object.entries(p.presets ?? {}).map(([key, v]) => ({ key, label: v.label, variant: v.variant ?? null })),
      extensions: p.extensions ?? null,
      tools: toolOptions(p),
      // What a new site gets when nobody customises it: the preset's choice, else the pack's defaults.
      choices: Object.fromEntries([['', null], ...Object.keys(p.presets ?? {}).map((k) => [k, k])].map(([key, preset]) => {
        const st = preset ? p.presets[preset].settings : {};
        const base = preset ? p.extensions?.default_enabled : p.extensions?.essential ?? p.extensions?.default_enabled;
        return [key, { extensions: (st['php.extensions'] as string[] | undefined) ?? base ?? [], tools: (st['build.tools'] as string[] | undefined) ?? [] }];
      })),
      system_pkg: p.system?.pkg ?? null,
    }));
  });

  // ------------------------------------------------------------------ sites
  app.get('/api/sites', async (req) => {
    const a = me(req);
    const base = `SELECT s.*, c.name AS client_name,
        COALESCE((SELECT json_agg(json_build_object('id',e.id,'name',e.name,'slug',e.slug,'status',e.status,'runtime_branch',e.runtime_branch,'domains',e.domains) ORDER BY e.id)
                  FROM environments e WHERE e.site_id=s.id), '[]') AS environments
      FROM sites s JOIN clients c ON c.id=s.client_id`;
    if (isStaff(a)) return (await db.query(`${base} WHERE NOT c.private ORDER BY s.id DESC`)).rows;
    if (a.clientRole === 'owner') return (await db.query(`${base} WHERE s.client_id=$1 ORDER BY s.id DESC`, [a.clientId])).rows;
    return (await db.query(`${base} JOIN site_permissions sp ON sp.site_id=s.id AND sp.user_id=$1 ORDER BY s.id DESC`, [a.id])).rows;
  });

  app.post('/api/sites', async (req) => createSite(ctx, me(req), parse(siteBody, req.body)));

  app.get('/api/sites/:id', async (req) => {
    const a = me(req);
    const site = (await db.query(`SELECT s.*, c.name AS client_name, c.slug AS client_slug FROM sites s JOIN clients c ON c.id=s.client_id WHERE s.id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!site) throw notFound('Site');
    await assertSitePermission(db, a, site.id, site.client_id, 'view');
    site.environments = (await db.query(`SELECT * FROM environments WHERE site_id=$1 ORDER BY id`, [site.id])).rows.map(publicEnv);
    return site;
  });

  app.post('/api/sites/:id/environments', async (req) => {
    const a = me(req);
    const site = (await db.query(`SELECT * FROM sites WHERE id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!site) throw notFound('Site');
    await assertSitePermission(db, a, site.id, site.client_id, 'settings');
    const b = parse(z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{1,19}$/), clone_from: z.number().int().optional(), git_branch: z.string().optional() }), req.body);
    const client = (await db.query(`SELECT * FROM clients WHERE id=$1`, [site.client_id])).rows[0];
    const src = b.clone_from ? (await db.query(`SELECT * FROM environments WHERE id=$1 AND site_id=$2`, [b.clone_from, site.id])).rows[0] : null;
    const env = await createEnvironment(ctx, a, site, client, {
      name: b.name, branch: src?.runtime_branch, variant: src?.runtime_variant, settings: src?.settings,
      git_repo: src?.git_repo, git_branch: b.git_branch ?? src?.git_branch, git_credential_id: src?.git_credential_id ?? null, registry_credential_id: src?.registry_credential_id ?? null, release_command: src?.release_command ?? null, post_deploy_command: src?.post_deploy_command ?? null,
      // A copy builds the same way as its source (project Dockerfile, ready-made image, Dockerfile written in the panel).
      build: src ? { mode: src.build_mode ?? 'pack', dockerfile_path: src.dockerfile_path ?? null, app_port: src.app_port ?? null, source_image: src.source_image ?? null, inline_dockerfile: src.inline_dockerfile ?? null } : undefined,
    });
    return env;
  });

  // ------------------------------------------------------------------ environments
  app.get('/api/environments/:id', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'view');
    const pack = ctx.packs.get(env.runtime_pack)!;
    const lastDeployment = (await db.query(`SELECT * FROM deployments WHERE environment_id=$1 ORDER BY id DESC LIMIT 1`, [env.id])).rows[0] ?? null;
    const database = (await db.query(`SELECT engine, name, username, created_at FROM databases WHERE environment_id=$1`, [env.id])).rows[0] ?? null;
    const runtime = branchViews(pack).find((b) => b.branch === env.runtime_branch) ?? null;
    return { ...publicEnv(env), site_name: env.site_name, site_id: env.site_id, client_id: env.client_id, client_slug: env.client_slug, runtime_pack: env.runtime_pack, pack_name: pack.name,
      mode: env.mode, runtime, lastDeployment, database,
      connection: { sftp: sftpEndpoint(ctx), ssh: { host: ctx.cfg.sshHost, port: 22 } },
      can: await effectivePermissions(db, a, env.site_id, env.client_id),
      canDelete: isStaff(a) || (a.clientId === env.client_id && a.clientRole === 'owner'),
      wordpress: (await db.query(`SELECT 1 FROM wp_components WHERE environment_id=$1 AND type='core' LIMIT 1`, [env.id])).rows.length > 0 };
  });

  app.patch('/api/environments/:id', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'settings');
    const b = parse(z.object({
      git_repo: gitRepoSchema.nullable().optional(), git_branch: z.string().min(1).optional(),
      git_credential_id: z.number().int().positive().nullable().optional(),
      registry_credential_id: z.number().int().positive().nullable().optional(),
      release_command: deployCommandSchema.nullable().optional(),
      post_deploy_command: deployCommandSchema.nullable().optional(),
      source_image: z.string().max(300).refine(isImageRef, t('Invalid image reference')).optional(),
      inline_dockerfile: inlineDockerfileSchema.optional(),
      sleep_after_min: z.number().int().min(5).max(1440).nullable().optional(),
    }).strict(), req.body); // domains and variables have their own checked endpoints (see routes/domains.ts)
    if (b.sleep_after_min && !env.allow_sleep) throw new HttpError(422, t('Sleep is not included in the plan'));
    await assertCustomerGitHost(a, b.git_repo);
    // A Git access must belong to the site's client and fit the repository address (host, SSH or HTTPS).
    const repoAfter = b.git_repo !== undefined ? b.git_repo : env.git_repo;
    const credAfter = b.git_credential_id !== undefined ? b.git_credential_id : env.git_credential_id;
    if (credAfter) await assertCredentialUsable(db, a, credAfter, env.client_id, repoAfter);
    const regAfter = b.registry_credential_id !== undefined ? b.registry_credential_id : env.registry_credential_id;
    if (b.registry_credential_id && (!env.build_mode || env.build_mode === 'pack')) throw new HttpError(422, t('A registry access is for an image, inline or project Dockerfile build'));
    if (regAfter) await assertRegistryUsable(db, a, regAfter, env.client_id, env.build_mode === 'image' ? (b.source_image ?? env.source_image) : null);
    if (b.source_image !== undefined && env.build_mode !== 'image') throw new HttpError(422, t('Choose the matching build mode'));
    if (b.inline_dockerfile !== undefined && env.build_mode !== 'inline') throw new HttpError(422, t('Choose the matching build mode'));
    const sets: string[] = []; const vals: unknown[] = [env.id];
    for (const [k, v] of Object.entries(b)) { vals.push((k === 'release_command' || k === 'post_deploy_command') && typeof v === 'string' ? v.trim() || null : v); sets.push(`${k}=$${vals.length}`); }
    if (!sets.length) return publicEnv(env);
    const r = (await db.query(`UPDATE environments SET ${sets.join(', ')} WHERE id=$1 RETURNING *`, vals)).rows[0];
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'environment.updated', details: { fields: Object.keys(b), ...auditChanges(env, r, Object.keys(b)) } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    return publicEnv(r);
  });

  app.post('/api/environments/:id/actions/:action', async (req) => {
    const a = me(req);
    const action = parse(z.enum(['start', 'stop', 'restart']), (req.params as any).action);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'control');
    if (env.client_status !== 'active' && action !== 'stop') throw new HttpError(409, 'Client suspendu');
    if (!env.orchestrator_ref) throw new HttpError(409, t('Environment never deployed: start a deploy first'));
    const op = await enqueue(db, env.id, action, {}, a.id);
    return { operationId: op.id };
  });

  // ------------------------------------------------------------------ settings & revisions
  app.get('/api/environments/:id/settings', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'view');
    const pack = ctx.packs.get(env.runtime_pack)!;
    const plan = planOf(env);
    const defs = defaults(pack, plan);
    const role = a.role;
    return {
      groups: pack.schema.groups,
      settings: pack.schema.settings.map((s) => ({
        ...s, default: defs[s.key],
        values: typeof s.values === 'string' && s.values.startsWith('@') ? valuesOf(s.values, pack, plan) : s.values,
        // Labels of a catalogue list (tools): the stored value stays the id.
        ...(s.values === '@pack.tools' ? { options: toolOptions(pack) } : {}),
        min: resolveRef(s.min, pack, plan),
        max: resolveRef(s.max, pack, plan),
        editable: levelAllows(role, s.level),
        value: effectiveSettings(pack, plan, env.settings)[s.key],
        overridden: s.key in (env.settings ?? {}),
      })),
      presets: Object.entries(pack.presets ?? {}).map(([key, v]) => ({ key, label: v.label, settings: v.settings })),
      runtime: { pack: env.runtime_pack, branch: env.runtime_branch, variant: env.runtime_variant, policy: env.version_policy, pinned_patch: env.pinned_patch },
    };
  });

  app.patch('/api/environments/:id/settings', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'settings');
    const pack = ctx.packs.get(env.runtime_pack)!;
    const b = parse(z.object({ changes: z.record(z.string(), z.unknown()).optional(), preset: z.string().optional(), note: z.string().max(200).optional(), apply: z.boolean().default(true) }), req.body);
    let changes = b.changes ?? {};
    if (b.preset) {
      const p = pack.presets?.[b.preset];
      if (!p) throw new HttpError(422, t('Unknown preset'));
      changes = { ...p.settings, ...changes };
    }
    const valid = validateSettings(pack, planOf(env), a.role, changes);
    const next: Record<string, unknown> = { ...env.settings };
    for (const [k, v] of Object.entries(valid)) { if (v === null) delete next[k]; else next[k] = v; }
    const rev = await saveRevision(ctx, a, env, next, env.runtime_branch, env.runtime_variant, b.note ?? (b.preset ? t('Preset {preset}', { preset: b.preset }) : null));
    let deployment = null;
    if (b.apply && env.orchestrator_ref) deployment = await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id });
    return { revision: rev.number, deployment };
  });

  app.put('/api/environments/:id/runtime', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'settings');
    const pack = ctx.packs.get(env.runtime_pack)!;
    const b = parse(z.object({ branch: z.string(), variant: z.string(), policy: z.enum(['track', 'pin']), pinned_patch: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/, 'Version invalide').nullable().optional() }), req.body);
    const view = branchViews(pack).find((v) => v.branch === b.branch);
    if (!view) throw new HttpError(422, t('Version missing from the catalogue'));
    if (view.status === 'candidate' && !isStaff(a)) throw new HttpError(422, t('Version not published yet'));
    // Staying on the version already in place (variant or patch policy change) is always allowed, even at end of life.
    if (view.status === 'eol' && !isStaff(a) && b.branch !== env.runtime_branch) throw new HttpError(422, t('End-of-life version: administrator waiver required'));
    if (!pack.variants[b.variant]) throw new HttpError(422, 'Variante inconnue');
    // Safety net before a runtime change (conception: sauvegarde automatique avant changement de version).
    const backup = (await db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'pre-change',$2,$3) RETURNING id`,
      [env.id, t('Before moving to {name} {branch}', { name: pack.name, branch: b.branch }), a.id])).rows[0];
    await enqueue(db, env.id, 'backup', { backupId: backup.id }, a.id);
    await db.query(`UPDATE environments SET runtime_branch=$2, runtime_variant=$3, version_policy=$4, pinned_patch=$5 WHERE id=$1`,
      [env.id, b.branch, b.variant, b.policy, b.policy === 'pin' ? b.pinned_patch ?? view.latest_patch ?? null : null]);
    const rev = await saveRevision(ctx, a, env, env.settings, b.branch, b.variant, `Runtime ${b.branch} (${b.variant})`);
    const deployment = env.orchestrator_ref ? await createDeployment(ctx, env.id, { trigger: 'runtime', authorId: a.id }) : null;
    return { revision: rev.number, deployment, warning: view.status === 'legacy' ? t('Legacy version: no longer offered to new sites') : null };
  });

  app.get('/api/environments/:id/revisions', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'view');
    return (await db.query(`SELECT r.*, u.name AS author FROM config_revisions r LEFT JOIN users u ON u.id=r.author_id WHERE environment_id=$1 ORDER BY number DESC LIMIT 50`, [env.id])).rows;
  });

  app.post('/api/environments/:id/revisions/:number/restore', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'settings');
    const r = (await db.query(`SELECT * FROM config_revisions WHERE environment_id=$1 AND number=$2`, [env.id, parse(id, (req.params as any).number)])).rows[0];
    if (!r) throw notFound(t('Revision'));
    await db.query(`UPDATE environments SET runtime_branch=$2, runtime_variant=$3 WHERE id=$1`, [env.id, r.runtime_branch, r.runtime_variant]);
    const rev = await saveRevision(ctx, a, env, r.settings, r.runtime_branch, r.runtime_variant, t('Restore of revision {number}', { number: r.number }));
    const deployment = env.orchestrator_ref ? await createDeployment(ctx, env.id, { trigger: 'config', authorId: a.id }) : null;
    return { revision: rev.number, deployment };
  });

  // ------------------------------------------------------------------ deployments
  /** Images the engine still holds: the last KEPT_IMAGES built and put online (a rollback reuses one of them, AGENT_KEEP_IMAGES). */
  const KEPT_IMAGES = 3;
  const keptImages = async (envId: number): Promise<string[]> => (await db.query(
    `SELECT image_tag FROM deployments WHERE environment_id=$1 AND status='succeeded' AND image_tag IS NOT NULL AND trigger<>'rollback' ORDER BY id DESC LIMIT ${KEPT_IMAGES}`,
    [envId])).rows.map((r) => r.image_tag as string);

  app.get('/api/environments/:id/deployments', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'view');
    const kept = await keptImages(env.id);
    return (await db.query(`SELECT d.*, u.name AS author FROM deployments d LEFT JOIN users u ON u.id=d.author_id WHERE environment_id=$1 ORDER BY number DESC LIMIT 100`, [env.id])).rows
      .map((d) => ({ ...d, can_rollback: d.status === 'succeeded' && kept.includes(d.image_tag) }));
  });

  app.post('/api/environments/:id/deployments', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'deploy');
    if (env.client_status !== 'active') throw new HttpError(409, 'Client suspendu');
    const b = parse(z.object({ git_ref: z.string().max(100).optional() }), req.body ?? {});
    const dep = await createDeployment(ctx, env.id, { trigger: 'manual', authorId: a.id, gitRef: b.git_ref ?? null });
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'deployment.requested', details: { number: dep.number, ref: b.git_ref } });
    return dep;
  });

  app.get('/api/deployments/:id', async (req) => {
    const a = me(req);
    const dep = (await db.query(`SELECT d.*, u.name AS author FROM deployments d LEFT JOIN users u ON u.id=d.author_id WHERE d.id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!dep) throw notFound(t('Deploy'));
    await envFor(db, a, dep.environment_id, 'view');
    dep.steps = (await db.query(`SELECT * FROM deployment_steps WHERE deployment_id=$1 ORDER BY position`, [dep.id])).rows;
    return dep;
  });

  app.get('/api/deployments/:id/logs', async (req) => {
    const a = me(req);
    const depId = parse(id, (req.params as any).id);
    const dep = (await db.query(`SELECT environment_id FROM deployments WHERE id=$1`, [depId])).rows[0];
    if (!dep) throw notFound(t('Deploy'));
    await envFor(db, a, dep.environment_id, 'logs');
    const after = Number((req.query as any).after ?? 0);
    return (await db.query(`SELECT id, step, level, line, at FROM deployment_logs WHERE deployment_id=$1 AND id>$2 ORDER BY id LIMIT 2000`, [depId, after])).rows;
  });

  app.post('/api/deployments/:id/cancel', async (req) => {
    const a = me(req);
    const dep = (await db.query(`SELECT * FROM deployments WHERE id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!dep) throw notFound(t('Deploy'));
    const env = await envFor(db, a, dep.environment_id, 'deploy');
    if (!['queued', 'running'].includes(dep.status)) throw new HttpError(409, t('Deploy already finished'));
    await db.query(`UPDATE deployments SET status='cancelled', finished_at=now() WHERE id=$1`, [dep.id]);
    if (dep.status === 'queued') await db.query(`UPDATE operations SET status='cancelled', finished_at=now() WHERE kind='deploy' AND status='queued' AND (payload->>'deploymentId')::int=$1`, [dep.id]);
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'deployment.cancelled', details: { number: dep.number } });
    ctx.bus.publish({ type: 'deployment.updated', clientId: env.client_id, environmentId: env.id, deploymentId: dep.id, data: { status: 'cancelled' } });
    return { ok: true };
  });

  app.post('/api/deployments/:id/rollback', async (req) => {
    const a = me(req);
    const target = (await db.query(`SELECT * FROM deployments WHERE id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!target) throw notFound(t('Deploy'));
    const env = await envFor(db, a, target.environment_id, 'deploy');
    if (target.status !== 'succeeded' || !target.image_tag) throw new HttpError(409, t('Only a successful deploy can be used for a rollback'));
    if (!(await keptImages(env.id)).includes(target.image_tag)) throw new HttpError(409, t('Image expired (only the last {n} are kept)', { n: KEPT_IMAGES }));
    const dep = await createDeployment(ctx, env.id, { trigger: 'rollback', authorId: a.id, rollbackOf: target.id, imageTag: target.image_tag, gitRef: target.git_ref });
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'deployment.rollback_requested', details: { to: target.number } });
    return { ...dep, warning: t('The database is not rolled back automatically. Restore a backup if needed.') };
  });

  // ------------------------------------------------------------------ journal (unified environment timeline)
  app.get('/api/environments/:id/journal', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'view');
    return (await db.query(`SELECT ev.id, ev.at, ev.action, ev.details, ev.ip, u.name AS actor, imp.name AS impersonator
                               FROM audit_events ev LEFT JOIN users u ON u.id=ev.actor_id LEFT JOIN users imp ON imp.id=ev.impersonator_id
                              WHERE ev.environment_id=$1 AND ev.at > now() - interval '12 months' ORDER BY ev.id DESC LIMIT 300`, [env.id])).rows;
  });

  // ------------------------------------------------------------------ database
  app.post('/api/environments/:id/database/reset-password', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'database');
    const d = (await db.query(`SELECT * FROM databases WHERE environment_id=$1`, [env.id])).rows[0];
    if (!d) throw notFound(t('Database'));
    const pw = randomPassword(24);
    await ctx.agent.createDatabase(d.name, d.username, pw);
    await db.query(`UPDATE databases SET password_enc=$2 WHERE id=$1`, [d.id, encryptSecret(ctx.cfg.appKey, pw)]);
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'database.password_reset' });
    return { username: d.username, password: pw, shownOnce: true };
  });

  // ------------------------------------------------------------------ backups
  app.get('/api/environments/:id/backups', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'backups.read');
    return (await db.query(`SELECT b.*, u.name AS author FROM backups b LEFT JOIN users u ON u.id=b.created_by WHERE environment_id=$1 ORDER BY id DESC LIMIT 100`, [env.id])).rows;
  });

  app.post('/api/environments/:id/backups', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'backups.read');
    const b = parse(z.object({ note: z.string().max(200).optional() }), req.body ?? {});
    const backup = (await db.query(`INSERT INTO backups (environment_id, kind, note, created_by) VALUES ($1,'manual',$2,$3) RETURNING *`, [env.id, b.note ?? null, a.id])).rows[0];
    await enqueue(db, env.id, 'backup', { backupId: backup.id }, a.id);
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'backup.requested', details: { id: backup.id } });
    return backup;
  });

  app.post('/api/backups/:id/restore', async (req) => {
    const a = me(req);
    const b = (await db.query(`SELECT * FROM backups WHERE id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!b) throw notFound('Sauvegarde');
    const env = await envFor(db, a, b.environment_id, 'backups.restore');
    if (b.status !== 'succeeded') throw new HttpError(409, t('This backup is not usable'));
    // Whole site by default; or the files only, the database only, some of its tables.
    const part = parse(z.object({
      scope: z.enum(['all', 'files', 'database']).default('all'),
      tables: z.array(z.string().regex(/^[A-Za-z0-9_$]{1,64}$/, t('Invalid table name'))).max(200).default([]),
    }), req.body ?? {});
    const tables = [...new Set(part.tables)].sort();
    if (tables.length && part.scope !== 'database') throw new HttpError(422, t('Tables can only be chosen for a database restore'));
    if (part.scope === 'database' && !(await db.query(`SELECT 1 FROM databases WHERE environment_id=$1`, [env.id])).rows.length) throw new HttpError(422, t('This site has no database'));
    const op = await enqueue(db, env.id, 'restore', { backupId: b.id, scope: part.scope, tables }, a.id);
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'backup.restore_requested', details: { id: b.id, scope: part.scope, tables } });
    return { operationId: op.id };
  });

  // Tables of the database kept in a backup, to restore only some of them.
  app.get('/api/backups/:id/tables', async (req) => {
    const a = me(req);
    const b = (await db.query(`SELECT b.*, e.slug FROM backups b JOIN environments e ON e.id=b.environment_id WHERE b.id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!b) throw notFound('Sauvegarde');
    await envFor(db, a, b.environment_id, 'backups.read');
    if (b.status !== 'succeeded') throw new HttpError(409, t('This backup is not usable'));
    const { storedOn } = await import('../services/backups.js');
    try { return { tables: await ctx.agent.snapshotTables(b.slug, b.snapshot_ref, await storedOn(ctx, b.target_id)) }; }
    catch (e) { throw new HttpError(502, t('Cannot read the backup: {value}', { value: (e as Error).message })); }
  });

  // Browse a backup and restore one file or folder from it.
  const pathField = z.string().max(1024).regex(/^\/[^\0]*$/, t('Path starting with /')).refine((p) => !p.split('/').includes('..'), 'Chemin invalide');
  app.get('/api/backups/:id/files', async (req) => {
    const a = me(req);
    const b = (await db.query(`SELECT * FROM backups WHERE id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!b) throw notFound('Sauvegarde');
    await envFor(db, a, b.environment_id, 'backups.read');
    if (b.status !== 'succeeded') throw new HttpError(409, t('This backup is not usable'));
    const q = parse(z.object({ path: pathField.default('/') }), req.query);
    const { storedOn } = await import('../services/backups.js');
    try { return { path: q.path, entries: await ctx.agent.snapshotList(b.snapshot_ref, q.path, await storedOn(ctx, b.target_id)) }; }
    catch (e) { throw new HttpError(502, t('Cannot read the backup: {value}', { value: (e as Error).message })); }
  });
  app.post('/api/backups/:id/restore-path', async (req) => {
    const a = me(req);
    const b = (await db.query(`SELECT * FROM backups WHERE id=$1`, [parse(id, (req.params as any).id)])).rows[0];
    if (!b) throw notFound('Sauvegarde');
    const env = await envFor(db, a, b.environment_id, 'backups.restore');
    if (b.status !== 'succeeded') throw new HttpError(409, t('This backup is not usable'));
    // One path, or up to 20 at once (one safety backup for all of them).
    const notRoot = pathField.refine((p) => p !== '/', t('For the whole site, use the full restore'));
    const body = parse(z.object({ path: notRoot.optional(), paths: z.array(notRoot).min(1).max(20).optional() })
      .refine((x) => !!x.path !== !!x.paths, t('Give one path or a list of paths')), req.body ?? {});
    const paths = [...new Set(body.paths ?? [body.path!])];
    const op = await enqueue(db, env.id, 'restore-path', { backupId: b.id, path: paths[0], paths }, a.id);
    await audit(db, { ...auditFor(a), clientId: env.client_id, environmentId: env.id, action: 'backup.path_restore_requested', details: { id: b.id, path: paths[0], paths } });
    return { operationId: op.id };
  });

  // ------------------------------------------------------------------ operations (for live status widgets)
  app.get('/api/environments/:id/operations', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, parse(id, (req.params as any).id), 'view');
    return (await db.query(`SELECT id, kind, status, error, created_at, started_at, finished_at FROM operations WHERE environment_id=$1 ORDER BY id DESC LIMIT 30`, [env.id])).rows;
  });

  // ------------------------------------------------------------------ audit (staff)
  app.get('/api/audit', async (req) => {
    requireStaff(me(req));
    return (await db.query(`SELECT ev.*, u.email AS actor_email, imp.email AS impersonator_email, c.name AS client_name
                               FROM audit_events ev LEFT JOIN users u ON u.id=ev.actor_id LEFT JOIN users imp ON imp.id=ev.impersonator_id
                               LEFT JOIN clients c ON c.id=ev.client_id
                              -- A private customer only shows its account events (creation, status, privacy) to the team.
                              WHERE c.id IS NULL OR NOT c.private OR (ev.environment_id IS NULL AND ev.action LIKE 'client.%')
                              ORDER BY ev.id DESC LIMIT 500`)).rows;
  });
}

// ---------------------------------------------------------------------------
export function setCookie(reply: FastifyReply, token: string, hours: number) {
  reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: hours * 3600 });
  reply.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
}

function publicEnv(e: any) {
  // The push webhook secret is shown only to who may deploy (GET /api/environments/:id/webhook).
  const { env_vars, webhook_secret: _secret, ...rest } = e;
  return { ...rest, env_vars: Object.fromEntries(Object.keys(env_vars ?? {}).map((k) => [k, '••••'])) };
}

/** SFTP/SSH login: readable prefix + environment id, so it is unique and short (≤ 32). */
export function accountUsername(envSlug: string, envId: number, suffix = '') {
  const tail = `-e${envId}${suffix ? `-${suffix}` : ''}`;
  return `${envSlug.slice(0, 32 - tail.length).replace(/-+$/, '')}${tail}`;
}

export async function createUser(q: any, u: { name: string; email: string; role: string; clientId: number | null; clientRole: string | null }, publicUrl?: string) {
  if ((await q.query(`SELECT 1 FROM users WHERE lower(email)=lower($1)`, [u.email])).rows.length) throw new HttpError(409, t('Address already in use'));
  const initialPassword = randomPassword(16);
  const row = (await q.query(`INSERT INTO users (email, name, password_hash, role, client_id, client_role) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [u.email, u.name, await hashPassword(initialPassword), u.role, u.clientId, u.clientRole])).rows[0];
  // The invited person chooses a password with a 48 h link; the initial password stays available to the team.
  const link = publicUrl ? (await createPasswordLink(q, publicUrl, row.id, 'invitation', 48)).url : t('(ask the team for your access)');
  await queueMail(q, u.email, 'account.invitation', { name: u.name, link });
  return { ...row, initialPassword };
}

async function saveRevision(ctx: Ctx, a: Actor, env: any, settings: Record<string, unknown>, branch: string, variant: string, note: string | null) {
  return ctx.db.tx(async (q) => {
    await q.query(`UPDATE environments SET settings=$2 WHERE id=$1`, [env.id, JSON.stringify(settings)]);
    const n = Number((await q.query(`SELECT COALESCE(MAX(number),0)+1 AS n FROM config_revisions WHERE environment_id=$1`, [env.id])).rows[0].n);
    const r = (await q.query(`INSERT INTO config_revisions (environment_id, number, settings, runtime_branch, runtime_variant, author_id, note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [env.id, n, JSON.stringify(settings), branch, variant, a.id, note])).rows[0];
    await audit(q, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'config.revision', details: { number: n, note } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    return r;
  });
}

async function createEnvironment(ctx: Ctx, a: Actor, site: any, client: any, o: {
  name: string; branch?: string; variant?: string; preset?: string; settings?: Record<string, unknown>;
  /** Settings picked in the new-site form: validated with the author's rights, over the preset's. */
  chosen?: Record<string, unknown>;
  domain?: string; git_repo?: string | null; git_branch?: string | null; git_credential_id?: number | null; registry_credential_id?: number | null; forge_connection_id?: number | null; forge_repo?: string | null; release_command?: string | null; post_deploy_command?: string | null;
  build?: { mode: 'pack' | 'dockerfile' | 'image' | 'inline'; dockerfile_path: string | null; app_port: number | null; source_image?: string | null; inline_dockerfile?: string | null }; env_vars?: Record<string, string>;
}) {
  const pack = ctx.packs.get(site.runtime_pack)!;
  const views = branchViews(pack);
  const branch = o.branch ?? views.find((v) => v.isDefault)?.branch;
  const view = views.find((v) => v.branch === branch);
  if (!view || (view.status !== 'managed' && !isStaff(a))) throw new HttpError(422, t('Version not offered for a new site'));
  const presetVariant = o.preset ? pack.presets?.[o.preset]?.variant : undefined;
  const variant = o.variant ?? presetVariant ?? Object.entries(pack.variants).find(([, v]) => v.default)![0];
  if (!pack.variants[variant]) throw new HttpError(422, 'Variante inconnue');
  const plan = (await ctx.db.query(`SELECT * FROM plans WHERE id=$1`, [client.plan_id])).rows[0];
  const siteServer = (await ctx.db.query(`SELECT server_id FROM environments WHERE site_id=$1 AND server_id IS NOT NULL LIMIT 1`, [site.id])).rows[0]?.server_id ?? null;
  const placed = placeEnvironment(await serverLoads(ctx), plan.memory_mb, siteServer);
  if ('error' in placed) throw new HttpError(409, placed.error);
  let settings = o.settings ?? {};
  if (o.preset) {
    const p = pack.presets?.[o.preset];
    if (!p) throw new HttpError(422, t('Unknown preset'));
    settings = validateSettings(pack, planOf(plan), 'superadmin', p.settings);
  }
  if (o.chosen && Object.keys(o.chosen).length) {
    for (const [k, v] of Object.entries(validateSettings(pack, planOf(plan), a.role, o.chosen))) if (v !== null) settings = { ...settings, [k]: v };
  }
  // A domain given at creation follows the same rules as one added later (routes/domains.ts): free, and never the panel's.
  const domain = o.domain ? normalizeHost(o.domain) : null;
  const env = await ctx.db.tx(async (q) => {
    if ((await q.query(`SELECT 1 FROM environments WHERE site_id=$1 AND name=$2`, [site.id, o.name])).rows.length) throw new HttpError(409, t('Environment already exists'));
    if (domain) await assertDomainsFree(q, ctx.cfg.publicUrl, [domain]);
    // Truncation can make two slugs identical: keep the environment name at the end and de-duplicate.
    const stem = `${client.slug}-${site.slug}`.slice(0, 59 - o.name.length).replace(/-+$/, '');
    let slug = `${stem}-${o.name}`;
    for (let i = 2; (await q.query(`SELECT 1 FROM environments WHERE slug=$1`, [slug])).rows.length; i++) slug = `${stem.slice(0, 55 - o.name.length)}-${o.name}-${i}`;
    const e = (await q.query(
      `INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant, domains, status, git_repo, git_branch, settings, server_id,
         build_mode, dockerfile_path, app_port, env_vars, git_credential_id, source_image, inline_dockerfile, registry_credential_id, forge_connection_id, forge_repo, release_command, post_deploy_command)
       VALUES ($1,$2,$3,$4,$5,$6,'provisioning',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
      [site.id, o.name, slug, branch, variant, JSON.stringify(domain ? [domain] : [await provisionalAddress(q, slug, client.id)]), o.git_repo ?? null, o.git_branch ?? null, JSON.stringify(settings), placed.serverId,
        o.build?.mode ?? 'pack', o.build?.dockerfile_path ?? null, o.build?.app_port ?? null, JSON.stringify(o.env_vars ?? {}), o.git_credential_id ?? null, o.build?.source_image ?? null, o.build?.inline_dockerfile ?? null, o.registry_credential_id ?? null, o.forge_connection_id ?? null, o.forge_repo ?? null, o.release_command ?? null, o.post_deploy_command ?? null])).rows[0];
    await setPrimaryPlacement(q, e.id, placed.serverId);
    await q.query(`INSERT INTO config_revisions (environment_id, number, settings, runtime_branch, runtime_variant, author_id, note) VALUES ($1,1,$2,$3,$4,$5,'Création')`,
      [e.id, JSON.stringify(settings), branch, variant, a.id]);
    // Primary file account (password shown once, see access routes for reset).
    await q.query(`INSERT INTO access_accounts (environment_id, kind, username, label, is_primary, created_by) VALUES ($1,'sftp',$2,'Compte principal',TRUE,$3)`,
      [e.id, accountUsername(slug, e.id), a.id]);
    await audit(q, { ...auditFor(a), clientId: client.id, environmentId: e.id, action: 'environment.created', details: { name: o.name, runtime: `${pack.id} ${branch} ${variant}` } });
    return e;
  });
  if (pack.id === 'php') {
    const dbName = `navirack_${env.id}_${site.slug.replace(/-/g, '_')}`.slice(0, 48);
    const user = `u${env.id}_${site.slug.replace(/-/g, '').slice(0, 10)}`;
    const pw = randomPassword(24);
    try { await ctx.agent.createDatabase(dbName, user, pw); } catch (e) {
      await ctx.db.query(`DELETE FROM environments WHERE id=$1`, [env.id]); // nothing exists for it on the server yet
      throw new HttpError(502, t('Database not created, nothing was changed: {value}', { value: (e as Error).message }));
    }
    await ctx.db.query(`INSERT INTO databases (environment_id, name, username, password_enc) VALUES ($1,$2,$3,$4)`, [env.id, dbName, user, encryptSecret(ctx.cfg.appKey, pw)]);
    await ctx.db.query(`UPDATE environments SET env_vars = env_vars || $2::jsonb WHERE id=$1`,
      [env.id, JSON.stringify({ DB_HOST: newDatabaseHost(), DB_NAME: dbName, DB_USER: user, DB_PASSWORD: pw })]);
  }
  await ensureMailAccount(ctx.db, env);
  const deployment = await createDeployment(ctx, env.id, { trigger: 'manual', authorId: a.id });
  const fresh = (await ctx.db.query(`SELECT * FROM environments WHERE id=$1`, [env.id])).rows[0];
  return { ...publicEnv(fresh), firstDeployment: deployment.id };
}

const memberAccessBody = z.object({
  preset: z.enum(MEMBER_PRESETS),
  permissions: z.array(z.enum(PERMISSIONS)).optional(),
  all_sites: z.boolean(),
  site_ids: z.array(z.number().int().positive()).max(5000).optional(),
  mail: z.boolean().optional(),
});
function toAccess(b: z.infer<typeof memberAccessBody>) {
  return { preset: b.preset, permissions: b.permissions, allSites: b.all_sites, siteIds: b.site_ids, mail: b.mail };
}
/** Flat view of an access for the audit log's before/after. */
function flatAccess(x: { preset: string | null; allSites: boolean; mail: boolean; sites: Record<number, string[]> }) {
  return { preset: x.preset, all_sites: x.allSites, mail: x.mail, sites: Object.entries(x.sites).map(([k, v]) => `${k}:${[...v].sort().join('+')}`).join(' ') };
}
