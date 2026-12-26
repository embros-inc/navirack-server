/**
 * Proxy routes of an environment: the middlewares built from its web rules and the server settings, and their
 * live application (native engine: no restart, no rebuild).
 */
import { isDeepStrictEqual } from 'node:util';
import type { Ctx } from '../app-context.js';
import { t } from '../lib/i18n.js';
import { traefikMiddlewares, webRulesSchema, type Middlewares, type WebRules } from '../lib/webrules.js';

const META_SENSITIVE = 'sensitive_files_block';

/** Server setting: sensitive files are blocked on every site that did not choose otherwise. On by default. */
export async function sensitiveDefault(ctx: Pick<Ctx, 'db'>): Promise<boolean> {
  const r = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [META_SENSITIVE])).rows[0];
  return r ? r.value !== '0' : true;
}
export async function setSensitiveDefault(ctx: Pick<Ctx, 'db'>, block: boolean): Promise<void> {
  await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [META_SENSITIVE, block ? '1' : '0']);
}

export async function isWordPress(ctx: Pick<Ctx, 'db'>, envId: number): Promise<boolean> {
  return (await ctx.db.query(`SELECT 1 FROM wp_components WHERE environment_id=$1 AND type='core' LIMIT 1`, [envId])).rows.length > 0;
}

/** Middlewares of an environment (domains and rules default to the stored ones). */
export async function envMiddlewares(ctx: Ctx, env: any, domains: string[] = env.domains ?? [], rules: WebRules = webRulesSchema.parse(env.web_rules ?? {})): Promise<Middlewares> {
  const out = traefikMiddlewares(env.slug, domains, rules, env.name, {
    wordpress: await isWordPress(ctx, env.id), wafAvailable: ctx.cfg.wafAvailable, sensitiveDefault: await sensitiveDefault(ctx),
  });
  // Moving between two servers (services/server-switch.ts): read again, the callers may hold an older row.
  const moved = (await ctx.db.query(`SELECT moved FROM environments WHERE id=$1`, [env.id])).rows[0]?.moved;
  if (moved?.reopening) return out;
  if (moved?.state === 'closing' || (moved?.state === 'relay' && !moved.to)) out.maintenance = { title: '', message: t('This site is moving to a new server. It will be back in a few minutes.'), allow: [], lang: 'fr' };
  if (moved?.state === 'relay' && moved.to) out.relay = { to: moved.to, certs: moved.certs ?? [], token: moved.token ?? '' };
  // The old server applies the list of allowed addresses it knew: one changed here since is not known there, so its visitors are refused.
  if (moved?.state === 'here' && moved.from?.length && moved.token) out.relayFrom = { from: moved.from, token: moved.token, allowed: isDeepStrictEqual(rules.ip_allow, moved.allow ?? []) };
  return out;
}

/** Hands the routes to the proxy at once when the engine can (true); false: a redeployment applies them. */
export async function applyLive(ctx: Ctx, env: any, domains: string[] = env.domains ?? [], rules?: WebRules): Promise<boolean> {
  if (!env.orchestrator_ref || !ctx.orch.updateRoutes) return false;
  try { return await applyRoutes(ctx, env, domains, rules); } catch { return false; } // the redeployment still applies them
}

/** The same, for a caller that must know when it failed: false only when this proxy cannot take live routes. */
export async function applyRoutes(ctx: Ctx, env: any, domains: string[] = env.domains ?? [], rules?: WebRules): Promise<boolean> {
  if (!env.orchestrator_ref || !ctx.orch.updateRoutes) return false;
  return ctx.orch.updateRoutes(env.orchestrator_ref, env.slug, domains, await envMiddlewares(ctx, env, domains, rules));
}

/** After a server setting changed: re-applies the routes of every deployed environment. Returns how many were
 *  applied live and how many wait for their next deployment. */
export async function reapplyAll(ctx: Ctx): Promise<{ live: number; pending: number }> {
  const envs = (await ctx.db.query(`SELECT * FROM environments WHERE orchestrator_ref IS NOT NULL`)).rows;
  let live = 0;
  for (const env of envs) if (await applyLive(ctx, env)) live++;
  return { live, pending: envs.length - live };
}
