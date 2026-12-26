/** The database account of a site, for what the agent runs in its database (imports, restores, copies). */
import type { Ctx } from '../app-context.js';
import type { SiteDatabase } from '../agent.js';
import { decryptSecret } from '../lib/core.js';

export async function siteDatabase(ctx: Ctx, name: string | null | undefined): Promise<SiteDatabase | null> {
  if (!name) return null;
  const r = (await ctx.db.query(`SELECT name, username, password_enc FROM databases WHERE name=$1`, [name])).rows[0];
  return r ? { name: r.name, user: r.username, password: decryptSecret(ctx.cfg.appKey, r.password_enc) } : null;
}

const CLAIMED = 'database-owners';
/**
 * Once per installation: what the imports of earlier versions left to another account (views, triggers, routines,
 * events) goes to the site's own. Tried again at each start until every database has answered.
 */
export async function claimDatabases(ctx: Ctx): Promise<number> {
  if ((await ctx.db.query(`SELECT 1 FROM navirack_meta WHERE key=$1`, [CLAIMED])).rows.length) return 0;
  const names = (await ctx.db.query(`SELECT name FROM databases ORDER BY id`)).rows.map((r: { name: string }) => r.name);
  let left = 0, moved = 0;
  for (const name of names) {
    try { moved += await ctx.agent.claimDatabase((await siteDatabase(ctx, name))!); } catch (e) {
      left++;
      console.warn(`database ${name}: owners not checked, tried again at the next start: ${(e as Error).message}`);
    }
  }
  if (!left) await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING`, [CLAIMED, new Date().toISOString()]);
  return moved;
}
