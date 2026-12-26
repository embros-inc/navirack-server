/** End of the maintenance windows that set an end time: the proxy serves the site again, and the journal says so. */
import type { Ctx } from '../app-context.js';
import { audit } from '../lib/core.js';
import { webRulesSchema } from '../lib/webrules.js';
import { applyLive } from './routes-live.js';

export async function endExpiredMaintenance(ctx: Ctx, now: Date): Promise<number> {
  const { rows } = await ctx.db.query(
    `SELECT e.*, s.client_id FROM environments e JOIN sites s ON s.id=e.site_id
      WHERE e.web_rules->'maintenance'->>'enabled' = 'true' AND (e.web_rules->'maintenance'->>'until')::timestamptz <= $1`, [now.toISOString()]);
  for (const env of rows) {
    const rules = webRulesSchema.parse(env.web_rules ?? {});
    const next = { ...rules, maintenance: { ...rules.maintenance, enabled: false, until: null, since: null } };
    await ctx.db.query(`UPDATE environments SET web_rules=$2 WHERE id=$1`, [env.id, JSON.stringify(next)]);
    const live = await applyLive(ctx, env, env.domains ?? [], next);
    await audit(ctx.db, { clientId: env.client_id, environmentId: env.id, action: 'environment.maintenance_ended', details: { until: rules.maintenance.until, live } });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
  }
  return rows.length;
}
