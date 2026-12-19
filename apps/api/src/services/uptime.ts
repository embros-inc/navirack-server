/**
 * Uptime monitoring: every running environment with a public domain is requested at its own interval (Monitoring tab;
 * by default the server's, 5 minutes). Down after N consecutive failures (2 by default: avoids alerts on a single
 * network hiccup), up again on the first success. Called every minute; an environment not yet due is skipped.
 */
import type { Ctx } from '../app-context.js';
import { audit } from '../lib/core.js';
import { envRecipients, queueMail } from './mail.js';
import { t } from '../lib/i18n.js';
import { egressFetch } from '../lib/egress.js';

export type HttpProbe = (url: string, timeoutMs: number) => Promise<{ status: number; ms: number }>;

export const defaultProbe: HttpProbe = async (url, timeoutMs) => {
  const t = Date.now();
  // A site's domain is typed by its owner: it may only point to an allowed target (never the panel's own network).
  const r = await egressFetch(url, { method: 'GET', timeoutMs, headers: { 'user-agent': 'Navirack-uptime/1.0' }, scope: 'customer' });
  await r.body?.cancel();
  return { status: r.status, ms: Date.now() - t };
};

export async function checkUptime(ctx: Ctx, probe: HttpProbe = defaultProbe, now = new Date(), defaultIntervalMin = 5) {
  // Due when the last check is older than the interval (20 s of slack absorbs the scheduler's jitter).
  const envs = (await ctx.db.query(
    `SELECT e.id, e.name, e.domains, e.uptime_state, e.uptime_fail_threshold, s.client_id, s.name AS site_name FROM environments e JOIN sites s ON s.id=e.site_id
      JOIN clients c ON c.id=s.client_id WHERE e.status='running' AND c.status='active'
       AND (e.uptime_last_check IS NULL OR e.uptime_last_check <= $1::timestamptz - make_interval(secs => COALESCE(e.uptime_interval_min, $2::int) * 60 - 20))`,
    [now.toISOString(), defaultIntervalMin])).rows;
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
    await ctx.db.query(`UPDATE environments SET uptime_last_check=$2 WHERE id=$1`, [e.id, now.toISOString()]);
    let next = e.uptime_state;
    if (ok) next = 'up';
    else {
      const need = Math.min(5, Math.max(1, Number(e.uptime_fail_threshold) || 2));
      const last = (await ctx.db.query(`SELECT ok FROM uptime_checks WHERE environment_id=$1 ORDER BY at DESC LIMIT $2`, [e.id, need])).rows;
      if (last.length === need && last.every((r: any) => !r.ok)) next = 'down';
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
