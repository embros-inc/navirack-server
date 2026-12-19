/**
 * Domains (with ownership protection and DNS check) and environment variables (merge updates,
 * system variables protected, values never returned). Domains and web rules apply live when the engine
 * routes through Navirack's proxy (native engine: no restart, no rebuild); otherwise, like variables, they apply
 * on the next deployment and the caller can ask for an immediate redeploy.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { promises as dnsp } from 'node:dns';
const { Resolver: DnsResolver } = dnsp;
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { createDeployment } from '../services/operations.js';
import { isCloudflareIp } from '../lib/dns.js';
import { entryTargets } from './certs.js';
import { declaredStorage } from '../lib/storage.js';
import bcrypt from 'bcryptjs';
import { auditChanges, auditListChanges } from '../lib/audit-diff.js';
import { maintenanceActive, noindexActive, SENSITIVE_WAIVER_TEXT, SENSITIVE_WAIVER_VERSION, sensitiveBlocked, wafActive, webRulesSchema, type WebRules } from '../lib/webrules.js';
import { applyLive as applyLiveRoutes, envMiddlewares, isWordPress, sensitiveDefault } from '../services/routes-live.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

/** Variables written by the platform (database credentials); visible by name, never editable. */
export const SYSTEM_VARS = new Set(['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_PORT', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_SECURE', 'MAIL_FROM']);
const VAR_KEY = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RESERVED_PREFIXES = ['NAVIRACK_', 'COOLIFY_', 'SERVICE_'];
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
export const MAX_DOMAINS = 20;

export function normalizeDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

export type Resolver = { resolve4(h: string): Promise<string[]>; resolveCname(h: string): Promise<string[]> };
/** stray: addresses found that serve nothing of this environment (part of the visitors would land elsewhere). */
export interface DnsStatus { domain: string; status: 'ok' | 'cloudflare' | 'mismatch' | 'unresolved' | 'unknown' | 'preview'; found: string[]; stray?: string[] }

/** The name does not exist, or has no record of this type: a real answer, unlike a timeout or an unreachable resolver. */
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME']);
const noRecord = (e: any) => NO_RECORD.has(e?.code) || NO_RECORD.has(e?.message);

/**
 * Public resolvers first: the server's own resolver (systemd-resolved, Docker's DNS) keeps a "does not exist"
 * answer cached for up to an hour, so a record created after a first check would still show as missing.
 * Falls back to the system resolver when the public ones cannot be reached (firewalled outbound DNS).
 */
export function publicResolver(servers = ['1.1.1.1', '8.8.8.8', '9.9.9.9']): Resolver {
  const pub = new DnsResolver({ timeout: 1500, tries: 1 });
  pub.setServers(servers);
  const ask = <T>(q: (r: Resolver) => Promise<T>) => q(pub).catch((e) => { if (noRecord(e)) throw e; return q(dnsp); });
  return { resolve4: (h) => ask((r) => r.resolve4(h)), resolveCname: (h) => ask((r) => r.resolveCname(h)) };
}
const defaultResolver = publicResolver();

/**
 * Compares the domain's A/CNAME records with the platform target: an IP or a host name, or the list of every address
 * that serves the environment (several servers). Pointed at any of them is "ok"; addresses outside the list are
 * reported as stray.
 */
export async function checkDomain(domain: string, target: string | string[] | undefined, resolver: Resolver = defaultResolver, timeoutMs = 4000): Promise<DnsStatus> {
  if (domain.endsWith('.localhost') || domain.endsWith('.preview.localhost')) return { domain, status: 'preview', found: [] };
  const withTimeout = <T>(p: Promise<T>) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
  const found: string[] = [];
  let answered = false; // at least one query got a real answer (records or "none")
  for (const q of [() => resolver.resolveCname(domain), () => resolver.resolve4(domain)]) {
    try { found.push(...(await withTimeout(q())).map((x) => x.toLowerCase().replace(/\.$/, ''))); answered = true; } catch (e) { if (noRecord(e)) answered = true; }
  }
  // No answer at all (timeouts, resolver unreachable): say the check failed rather than "no record".
  if (!found.length) return { domain, status: answered ? 'unresolved' : 'unknown', found };
  // Behind Cloudflare's proxy the name resolves to the edge: where it really points is shown by the Cloudflare widget.
  if (found.every(isCloudflareIp)) return { domain, status: 'cloudflare', found };
  const targets = (Array.isArray(target) ? target : target ? [target] : []).map((x) => x.toLowerCase());
  if (!targets.length) return { domain, status: 'mismatch', found };
  if (!found.some((f) => targets.includes(f))) return { domain, status: 'mismatch', found };
  const stray = found.filter((f) => !targets.includes(f) && !isCloudflareIp(f));
  return stray.length ? { domain, status: 'ok', found, stray } : { domain, status: 'ok', found };
}

export function registerDomains(app: FastifyInstance, ctx: Ctx, opts: { resolver?: Resolver } = {}) {
  const { db } = ctx;
  // Several servers: each environment is compared with the addresses of the servers that serve it (entryTargets). The
  // panel's own host: DNS_TARGET, or the public address detected at start-up (ctx.dns.target, server.ts).

  const redeploy = async (a: Actor, envId: number, why: string) =>
    (await createDeployment(ctx, envId, { trigger: 'config', authorId: a.id, commitMessage: why })).id;

  const applyLive = (env: any, domains: string[], rules: WebRules) => applyLiveRoutes(ctx, env, domains, rules);

  // ---------------------------------------------------------------- domains
  app.get('/api/environments/:id/domains', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const targets = await entryTargets(db, env.id, ctx.dns.target ?? null);
    const checks = await Promise.all((env.domains as string[]).map((d) => checkDomain(d, targets, opts.resolver)));
    return { domains: env.domains, checks, target: targets[0] ?? null, targets, max: MAX_DOMAINS };
  });

  // ---------------------------------------------------------------- declared storage (read-only)
  /** Folders the environment keeps across deploys and how they are kept (all "local" until the high-availability module). */
  app.get('/api/environments/:id/storage', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const pack = ctx.packs.get(env.runtime_pack);
    return { storage: declaredStorage(pack, env), shared_paths: pack?.contract.ha?.shared_paths ?? [], sessions: pack?.contract.ha?.sessions ?? null };
  });

  app.put('/api/environments/:id/domains', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ domains: z.array(z.string().max(253)).max(MAX_DOMAINS), redeploy: z.boolean().default(true) }).parse(req.body);
    const domains = [...new Set(b.domains.map(normalizeDomain))];
    const invalid = domains.filter((d) => !DOMAIN.test(d));
    if (invalid.length) throw new HttpError(422, `Domaine invalide : ${invalid.join(', ')}`);
    if (!domains.length) throw new HttpError(422, t('Keep at least one domain'));
    // A domain belongs to one environment only: otherwise a client could capture another client's traffic.
    const taken = (await db.query(
      `SELECT d AS domain FROM environments e, jsonb_array_elements_text(e.domains) d WHERE e.id <> $1 AND d = ANY($2::text[])`, [env.id, domains])).rows.map((r: any) => r.domain);
    if (taken.length) throw new HttpError(409, t('Already used by another site: {value}', { value: taken.join(', ') }));
    const before: string[] = env.domains;
    await db.query(`UPDATE environments SET domains=$2 WHERE id=$1`, [env.id, JSON.stringify(domains)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.domains',
      details: { added: domains.filter((d) => !before.includes(d)), removed: before.filter((d) => !domains.includes(d)),
        ...auditListChanges(before.map((d) => ({ d })), domains.map((d) => ({ d })), (x) => x.d, { valueOf: (x) => x.d }) } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    // Live first: adding a customer's domain or subdomain must not restart the site (SaaS).
    const live = await applyLive(env, domains, webRulesSchema.parse(env.web_rules ?? {}));
    const deploymentId = !live && b.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, t('Domains changed')) : null;
    return { domains, deploymentId, live };
  });

  // ---------------------------------------------------------------- variables
  app.get('/api/environments/:id/variables', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    return Object.keys(env.env_vars ?? {}).sort().map((key) => ({ key, system: SYSTEM_VARS.has(key), length: String(env.env_vars[key]).length }));
  });

  app.patch('/api/environments/:id/variables', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({
      set: z.record(z.string(), z.string().max(8192)).default({}),
      remove: z.array(z.string()).default([]),
      redeploy: z.boolean().default(false),
    }).parse(req.body);
    const keys = [...Object.keys(b.set), ...b.remove];
    const bad = keys.filter((k) => !VAR_KEY.test(k));
    if (bad.length) throw new HttpError(422, t('Invalid name: {value} (capitals, digits and _; starts with a letter or _)', { value: bad.join(', ') }));
    const sys = keys.filter((k) => SYSTEM_VARS.has(k) || RESERVED_PREFIXES.some((p) => k.startsWith(p)));
    if (sys.length) throw new HttpError(422, t('Variable managed by the platform: {value}', { value: sys.join(', ') }));
    const next = { ...(env.env_vars ?? {}), ...b.set };
    for (const k of b.remove) delete next[k];
    if (Object.keys(next).length > 100) throw new HttpError(422, t('100 variables at most'));
    await db.query(`UPDATE environments SET env_vars=$2 WHERE id=$1`, [env.id, JSON.stringify(next)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.variables',
      // Names only, never values: a changed value reads "changed" (masked on both sides).
      details: { set: Object.keys(b.set), removed: b.remove,
        ...auditListChanges(Object.entries(env.env_vars ?? {}).map(([k, v]) => ({ k, v })), Object.entries(next).map(([k, v]) => ({ k, v })), (x) => x.k, { valueOf: (x) => x.v, maskValues: true }) } });
    const deploymentId = b.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, t('Variables changed')) : null;
    return { ok: true, deploymentId };
  });

  // ---------------------------------------------------------------- maintenance mode (served by the proxy)
  const maintenanceView = (env: any, rules: WebRules, callerIp: string | undefined) => ({
    ...rules.maintenance, active: maintenanceActive(rules), your_ip: callerIp ?? null,
    supported: !!ctx.orch.updateRoutes, deployed: !!env.orchestrator_ref,
  });
  app.get('/api/environments/:id/maintenance', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    return maintenanceView(env, webRulesSchema.parse(env.web_rules ?? {}), req.ip);
  });
  app.put('/api/environments/:id/maintenance', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({
      enabled: z.boolean(),
      title: z.string().trim().max(120).default(''),
      message: z.string().trim().max(2000).default(''),
      allow_ips: z.array(z.string().trim()).max(50).default([]),
      /** Adds the caller's own address to the allowed ones, so that they keep seeing the site. */
      allow_me: z.boolean().default(false),
      until: z.string().datetime().nullable().default(null),
    }).parse(req.body);
    if (b.until && new Date(b.until) <= new Date()) throw new HttpError(422, t('The end of the maintenance must be in the future'));
    const current = webRulesSchema.parse(env.web_rules ?? {});
    const allow = [...new Set([...b.allow_ips, ...(b.allow_me && req.ip ? [req.ip] : [])])];
    const parsed = webRulesSchema.safeParse({ ...current, maintenance: { enabled: b.enabled, title: b.title, message: b.message, allow_ips: allow, until: b.enabled ? b.until : null,
      since: b.enabled ? (current.maintenance.enabled ? current.maintenance.since : new Date().toISOString()) : null } });
    if (!parsed.success) throw new HttpError(422, parsed.error.issues.map((i) => i.message).join(' ; '), parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    const rules = parsed.data;
    // Applied by the proxy at once; an engine that cannot (Coolify's proxy, site never deployed) cannot show the page.
    if (!env.orchestrator_ref) throw new HttpError(409, t('Deploy the site once before putting it in maintenance'));
    const live = await applyLive(env, env.domains ?? [], rules);
    if (!live) throw new HttpError(409, t('Maintenance mode needs the Navirack proxy (live routes): redeploy the site, then try again'));
    await db.query(`UPDATE environments SET web_rules=$2 WHERE id=$1`, [env.id, JSON.stringify(rules)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id,
      action: b.enabled ? 'environment.maintenance_on' : 'environment.maintenance_off',
      details: { until: rules.maintenance.until, allowed: allow.length, ...auditChanges(current.maintenance, rules.maintenance, ['enabled', 'title', 'message', 'allow_ips', 'until']) } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    return maintenanceView(env, rules, req.ip);
  });

  // ---------------------------------------------------------------- web rules
  const publicRules = (r: WebRules) => ({ ...r, basic_auth: { enabled: r.basic_auth.enabled, users: r.basic_auth.users.map((u) => ({ user: u.user })) } });

  app.get('/api/environments/:id/web-rules', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const rules = webRulesSchema.parse(env.web_rules ?? {});
    const wordpress = await isWordPress(ctx, env.id);
    return { rules: publicRules(rules), preview: (await envMiddlewares(ctx, env, env.domains, rules)).chain.length, env_name: env.name,
      noindex_active: noindexActive(rules, env.name), waf: { available: ctx.cfg.wafAvailable, wordpress, active: ctx.cfg.wafAvailable && wafActive(rules, wordpress) } };
  });

  app.put('/api/environments/:id/web-rules', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const body = z.object({
      rules: z.record(z.string(), z.unknown()),
      // Users: a password replaces the stored hash; without one the existing hash is kept.
      users: z.array(z.object({ user: z.string(), password: z.string().max(200).optional() })).max(50).default([]),
      redeploy: z.boolean().default(true),
    }).parse(req.body);
    const current = webRulesSchema.parse(env.web_rules ?? {});
    const users = [];
    for (const u of body.users) {
      const kept = current.basic_auth.users.find((x) => x.user === u.user);
      if (u.password) {
        if (u.password.length < 8) throw new HttpError(422, t('Password of {user}: 8 characters minimum', { user: u.user }));
        users.push({ user: u.user, hash: await bcrypt.hash(u.password, 10) });
      } else if (kept) users.push(kept);
      else throw new HttpError(422, t('Password required for {user}', { user: u.user }));
    }
    // Sensitive files have their own endpoint (with the disclaimer): the general form cannot change them.
    const parsed = webRulesSchema.safeParse({ ...body.rules, basic_auth: { enabled: !!(body.rules.basic_auth as any)?.enabled, users },
      sensitive_files: current.sensitive_files, sensitive_waiver: current.sensitive_waiver, maintenance: current.maintenance });
    if (!parsed.success) throw new HttpError(422, parsed.error.issues.map((i) => i.message).join(' ; '), parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    const rules = parsed.data;
    if (rules.basic_auth.enabled && !rules.basic_auth.users.length) throw new HttpError(422, t('Add at least one user to protect the site with a password'));
    await db.query(`UPDATE environments SET web_rules=$2 WHERE id=$1`, [env.id, JSON.stringify(rules)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.web_rules',
      details: { force_https: rules.force_https, hsts: rules.hsts, canonical: rules.canonical, redirects: rules.redirects.length, ip_allow: rules.ip_allow.length, basic_auth: rules.basic_auth.enabled,
        ...auditChanges(current, rules) } });
    const live = await applyLive(env, env.domains ?? [], rules);
    const deploymentId = !live && body.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, t('Web rules changed')) : null;
    return { rules: publicRules(rules), deploymentId, live };
  });

  // ---------------------------------------------------------------- sensitive files
  // Blocked by default (server setting). The client may serve them on one of its sites: its choice, recorded with
  // the disclaimer it accepted, which releases the host from responsibility.
  const sensitiveState = async (env: any, rules: WebRules) => {
    const serverDefault = await sensitiveDefault(ctx);
    return { mode: rules.sensitive_files, blocked: sensitiveBlocked(rules, serverDefault), server_default: serverDefault,
      waiver: rules.sensitive_files === 'allow' ? rules.sensitive_waiver : null, waiver_text: SENSITIVE_WAIVER_TEXT, waiver_version: SENSITIVE_WAIVER_VERSION };
  };
  app.get('/api/environments/:id/sensitive-files', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    return sensitiveState(env, webRulesSchema.parse(env.web_rules ?? {}));
  });
  app.put('/api/environments/:id/sensitive-files', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ mode: z.enum(['inherit', 'block', 'allow']), accept_waiver: z.boolean().default(false), redeploy: z.boolean().default(true) }).parse(req.body);
    if (b.mode === 'allow' && !b.accept_waiver) throw new HttpError(422, t('Accept the waiver to make sensitive files accessible'));
    const current = webRulesSchema.parse(env.web_rules ?? {});
    const waiver = b.mode === 'allow' ? { by: a.id, email: a.email, at: new Date().toISOString(), version: SENSITIVE_WAIVER_VERSION } : null;
    const rules: WebRules = { ...current, sensitive_files: b.mode, sensitive_waiver: waiver };
    await db.query(`UPDATE environments SET web_rules=$2 WHERE id=$1`, [env.id, JSON.stringify(rules)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id,
      action: b.mode === 'allow' ? 'environment.sensitive_files_allowed' : 'environment.sensitive_files',
      details: b.mode === 'allow' ? { mode: b.mode, waiver_version: SENSITIVE_WAIVER_VERSION, waiver_text: SENSITIVE_WAIVER_TEXT } : { mode: b.mode } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    const live = await applyLive(env, env.domains ?? [], rules);
    const deploymentId = !live && b.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, 'Fichiers sensibles') : null;
    return { ...(await sensitiveState(env, rules)), live, deploymentId };
  });

  // ---------------------------------------------------------------- automatic sleep
  app.put('/api/environments/:id/sleep', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ minutes: z.number().int().min(5).max(1440).nullable() }).parse(req.body);
    if (b.minutes && !env.allow_sleep) throw new HttpError(422, t('Automatic sleep is not included in this plan'));
    await db.query(`UPDATE environments SET sleep_after_min=$2 WHERE id=$1`, [env.id, b.minutes]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.sleep', details: b });
    return { ok: true };
  });
}
