/**
 * Uptime monitoring: every running environment with a public domain is requested every 5 minutes.
 * Down after 2 consecutive failures (avoids alerts on a single network hiccup), up again on the first success.
 */
import type { Ctx } from '../app-context.js';
import { audit } from '../lib/core.js';
import { envRecipients, queueMail } from './mail.js';
import { t } from '../lib/i18n.js';

export type HttpProbe = (url: string, timeoutMs: number) => Promise<{ status: number; ms: number }>;

export const defaultProbe: HttpProbe = async (url, timeoutMs) => {
  const t = Date.now();
  const r = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Navirack-uptime/1.0' } });
  await r.body?.cancel();
  return { status: r.status, ms: Date.now() - t };
};

export async function checkUptime(ctx: Ctx, probe: HttpProbe = defaultProbe, now = new Date()) {
  const envs = (await ctx.db.query(
    `SELECT e.id, e.name, e.domains, e.uptime_state, s.client_id, s.name AS site_name FROM environments e JOIN sites s ON s.id=e.site_id
      JOIN clients c ON c.id=s.client_id WHERE e.status='running' AND c.status='active'`)).rows;
  let checked = 0;
  for (const e of envs) {
    const domain = (e.domains as string[]).find((d) => !d.endsWith('.localhost'));
    if (!domain) continue;
    checked++;
    let ok = false, status: number | null = null, ms: number | null = null, error: string | null = null;
    try {
      ({ status, ms } = await probe(`https://${domain}/`, 10_000));
      ok = status < 500; // 401/403 (protected site) or 3xx count as up: the server answers
      if (!ok) error = `HTTP ${status}`;
    } catch (err) { error = (err as Error).name === 'TimeoutError' ? t('timed out (10 s)') : (err as Error).message.slice(0, 200); }
    await ctx.db.query(`INSERT INTO uptime_checks (environment_id, at, ok, status, ms, error) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [e.id, now.toISOString(), ok, status, ms, error]);
    let next = e.uptime_state;
    if (ok) next = 'up';
    else {
      const last2 = (await ctx.db.query(`SELECT ok FROM uptime_checks WHERE environment_id=$1 ORDER BY at DESC LIMIT 2`, [e.id])).rows;
      if (last2.length === 2 && last2.every((r: any) => !r.ok)) next = 'down';
    }
    if (next !== e.uptime_state) {
      await ctx.db.query(`UPDATE environments SET uptime_state=$2 WHERE id=$1`, [e.id, next]);
      // Alerts only on real transitions (not on the first measure of a new site).
      if ((next === 'down') || (next === 'up' && e.uptime_state === 'down')) {
        for (const to of await envRecipients(ctx.db, e.client_id)) {
          await queueMail(ctx.db, to, next === 'down' ? 'site.down' : 'site.up', { site: e.site_name, environment: e.name, domain, error: error ?? '' });
        }
        await audit(ctx.db, { clientId: e.client_id, environmentId: e.id, action: `uptime.${next}`, details: { domain, error } });
      }
    }
  }
  await ctx.db.query(`DELETE FROM uptime_checks WHERE at < $1::timestamptz - interval '30 days'`, [now.toISOString()]);
  return checked;
}
