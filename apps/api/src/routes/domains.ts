/**
 * Domains (with ownership protection and DNS check) and environment variables (merge updates,
 * system variables protected, values never returned). Domains and web rules apply live when the engine
 * routes through GSM's proxy (native engine: no restart, no rebuild); otherwise, like variables, they apply
 * on the next deployment and the caller can ask for an immediate redeploy.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { promises as dnsp } from 'node:dns';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { createDeployment } from '../services/operations.js';
import { isCloudflareIp } from '../lib/dns.js';
import { serverTarget } from './certs.js';
import bcrypt from 'bcryptjs';
import { noindexActive, traefikMiddlewares, wafActive, webRulesSchema, type WebRules } from '../lib/webrules.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, 'Non connecté'); return req.actor; };
const id = z.coerce.number().int().positive();

/** Variables written by the platform (database credentials); visible by name, never editable. */
export const SYSTEM_VARS = new Set(['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_PORT', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_SECURE', 'MAIL_FROM']);
const VAR_KEY = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RESERVED_PREFIXES = ['GSM_', 'COOLIFY_', 'SERVICE_'];
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;
export const MAX_DOMAINS = 20;

export function normalizeDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

export type Resolver = { resolve4(h: string): Promise<string[]>; resolveCname(h: string): Promise<string[]> };
export interface DnsStatus { domain: string; status: 'ok' | 'cloudflare' | 'mismatch' | 'unresolved' | 'preview'; found: string[] }

/** Compares the domain's A/CNAME records with the platform target (an IP or a host name). */
export async function checkDomain(domain: string, target: string | undefined, resolver: Resolver = dnsp, timeoutMs = 3000): Promise<DnsStatus> {
  if (domain.endsWith('.localhost') || domain.endsWith('.preview.localhost')) return { domain, status: 'preview', found: [] };
  const withTimeout = <T>(p: Promise<T>) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
  const found: string[] = [];
  for (const q of [() => resolver.resolveCname(domain), () => resolver.resolve4(domain)]) {
    try { found.push(...(await withTimeout(q())).map((x) => x.toLowerCase().replace(/\.$/, ''))); } catch { /* no record of this type */ }
  }
  if (!found.length) return { domain, status: 'unresolved', found };
  // Behind Cloudflare's proxy the name resolves to the edge: where it really points is shown by the Cloudflare widget.
  if (found.every(isCloudflareIp)) return { domain, status: 'cloudflare', found };
  if (!target) return { domain, status: 'mismatch', found };
  return { domain, status: found.includes(target.toLowerCase()) ? 'ok' : 'mismatch', found };
}

export function registerDomains(app: FastifyInstance, ctx: Ctx, opts: { resolver?: Resolver } = {}) {
  const { db } = ctx;
  const dnsTarget = process.env.DNS_TARGET;
  // Several servers: each environment is compared with the address of its own server.
  const targetOf = async (envId: number) => (await serverTarget(db, envId, dnsTarget ?? null)) ?? undefined;

  const redeploy = async (a: Actor, envId: number, why: string) =>
    (await createDeployment(ctx, envId, { trigger: 'config', authorId: a.id, commitMessage: why })).id;

  /** Hands the routes to the proxy at once when the engine can (true); false: a redeployment applies them. */
  const applyLive = async (env: any, domains: string[], rules: WebRules): Promise<boolean> => {
    if (!env.orchestrator_ref || !ctx.orch.updateRoutes) return false;
    const wordpress = (await db.query(`SELECT 1 FROM wp_components WHERE environment_id=$1 AND type='core' LIMIT 1`, [env.id])).rows.length > 0;
    const mw = traefikMiddlewares(env.slug, domains, rules, env.name, { wordpress, wafAvailable: ctx.cfg.wafAvailable });
    try { return await ctx.orch.updateRoutes(env.orchestrator_ref, env.slug, domains, mw); } catch { return false; } // the redeployment still applies them
  };

  // ---------------------------------------------------------------- domains
  app.get('/api/environments/:id/domains', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const target = await targetOf(env.id);
    const checks = await Promise.all((env.domains as string[]).map((d) => checkDomain(d, target, opts.resolver)));
    return { domains: env.domains, checks, target: target ?? null, max: MAX_DOMAINS };
  });

  app.put('/api/environments/:id/domains', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ domains: z.array(z.string().max(253)).max(MAX_DOMAINS), redeploy: z.boolean().default(true) }).parse(req.body);
    const domains = [...new Set(b.domains.map(normalizeDomain))];
    const invalid = domains.filter((d) => !DOMAIN.test(d));
    if (invalid.length) throw new HttpError(422, `Domaine invalide : ${invalid.join(', ')}`);
    if (!domains.length) throw new HttpError(422, 'Gardez au moins un domaine');
    // A domain belongs to one environment only: otherwise a client could capture another client's traffic.
    const taken = (await db.query(
      `SELECT d AS domain FROM environments e, jsonb_array_elements_text(e.domains) d WHERE e.id <> $1 AND d = ANY($2::text[])`, [env.id, domains])).rows.map((r: any) => r.domain);
    if (taken.length) throw new HttpError(409, `Déjà utilisé par un autre site : ${taken.join(', ')}`);
    const before: string[] = env.domains;
    await db.query(`UPDATE environments SET domains=$2 WHERE id=$1`, [env.id, JSON.stringify(domains)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.domains',
      details: { added: domains.filter((d) => !before.includes(d)), removed: before.filter((d) => !domains.includes(d)) } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    // Live first: adding a customer's domain or subdomain must not restart the site (SaaS).
    const live = await applyLive(env, domains, webRulesSchema.parse(env.web_rules ?? {}));
    const deploymentId = !live && b.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, 'Domaines modifiés') : null;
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
    if (bad.length) throw new HttpError(422, `Nom invalide : ${bad.join(', ')} (majuscules, chiffres et _ ; commence par une lettre ou _)`);
    const sys = keys.filter((k) => SYSTEM_VARS.has(k) || RESERVED_PREFIXES.some((p) => k.startsWith(p)));
    if (sys.length) throw new HttpError(422, `Variable gérée par la plateforme : ${sys.join(', ')}`);
    const next = { ...(env.env_vars ?? {}), ...b.set };
    for (const k of b.remove) delete next[k];
    if (Object.keys(next).length > 100) throw new HttpError(422, '100 variables au maximum');
    await db.query(`UPDATE environments SET env_vars=$2 WHERE id=$1`, [env.id, JSON.stringify(next)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.variables',
      details: { set: Object.keys(b.set), removed: b.remove } }); // names only, never values
    const deploymentId = b.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, 'Variables modifiées') : null;
    return { ok: true, deploymentId };
  });

  // ---------------------------------------------------------------- web rules
  const publicRules = (r: WebRules) => ({ ...r, basic_auth: { enabled: r.basic_auth.enabled, users: r.basic_auth.users.map((u) => ({ user: u.user })) } });

  app.get('/api/environments/:id/web-rules', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'view');
    const rules = webRulesSchema.parse(env.web_rules ?? {});
    const wordpress = (await db.query(`SELECT 1 FROM wp_components WHERE environment_id=$1 AND type='core' LIMIT 1`, [env.id])).rows.length > 0;
    return { rules: publicRules(rules), preview: traefikMiddlewares(env.slug, env.domains, rules, env.name, { wordpress, wafAvailable: ctx.cfg.wafAvailable }).chain.length, env_name: env.name,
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
        if (u.password.length < 8) throw new HttpError(422, `Mot de passe de ${u.user} : 8 caractères minimum`);
        users.push({ user: u.user, hash: await bcrypt.hash(u.password, 10) });
      } else if (kept) users.push(kept);
      else throw new HttpError(422, `Mot de passe requis pour ${u.user}`);
    }
    const parsed = webRulesSchema.safeParse({ ...body.rules, basic_auth: { enabled: !!(body.rules.basic_auth as any)?.enabled, users } });
    if (!parsed.success) throw new HttpError(422, parsed.error.issues.map((i) => i.message).join(' ; '), parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    const rules = parsed.data;
    if (rules.basic_auth.enabled && !rules.basic_auth.users.length) throw new HttpError(422, 'Ajoutez au moins un utilisateur pour protéger le site par mot de passe');
    await db.query(`UPDATE environments SET web_rules=$2 WHERE id=$1`, [env.id, JSON.stringify(rules)]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.web_rules',
      details: { force_https: rules.force_https, hsts: rules.hsts, canonical: rules.canonical, redirects: rules.redirects.length, ip_allow: rules.ip_allow.length, basic_auth: rules.basic_auth.enabled } });
    const live = await applyLive(env, env.domains ?? [], rules);
    const deploymentId = !live && body.redeploy && env.orchestrator_ref ? await redeploy(a, env.id, 'Règles web modifiées') : null;
    return { rules: publicRules(rules), deploymentId, live };
  });

  // ---------------------------------------------------------------- automatic sleep
  app.put('/api/environments/:id/sleep', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as { id: string }).id), 'settings');
    const b = z.object({ minutes: z.number().int().min(5).max(1440).nullable() }).parse(req.body);
    if (b.minutes && !env.allow_sleep) throw new HttpError(422, 'La mise en veille automatique n\'est pas incluse dans ce forfait');
    await db.query(`UPDATE environments SET sleep_after_min=$2 WHERE id=$1`, [env.id, b.minutes]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: req.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.sleep', details: b });
    return { ok: true };
  });
}
