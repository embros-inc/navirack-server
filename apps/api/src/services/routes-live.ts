/**
 * Proxy routes of an environment: the middlewares built from its web rules and the server settings, and their
 * live application (native engine: no restart, no rebuild).
 */
import type { Ctx } from '../app-context.js';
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
  return traefikMiddlewares(env.slug, domains, rules, env.name, {
    wordpress: await isWordPress(ctx, env.id), wafAvailable: ctx.cfg.wafAvailable, sensitiveDefault: await sensitiveDefault(ctx),
  });
}

/** Hands the routes to the proxy at once when the engine can (true); false: a redeployment applies them. */
export async function applyLive(ctx: Ctx, env: any, domains: string[] = env.domains ?? [], rules?: WebRules): Promise<boolean> {
  if (!env.orchestrator_ref || !ctx.orch.updateRoutes) return false;
  const mw = await envMiddlewares(ctx, env, domains, rules);
  try { return await ctx.orch.updateRoutes(env.orchestrator_ref, env.slug, domains, mw); } catch { return false; } // the redeployment still applies them
}

/** After a server setting changed: re-applies the routes of every deployed environment. Returns how many were
 *  applied live and how many wait for their next deployment. */
export async function reapplyAll(ctx: Ctx): Promise<{ live: number; pending: number }> {
  const envs = (await ctx.db.query(`SELECT * FROM environments WHERE orchestrator_ref IS NOT NULL`)).rows;
  let live = 0;
  for (const env of envs) if (await applyLive(ctx, env)) live++;
  return { live, pending: envs.length - live };
}
