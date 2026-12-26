/**
 * Uptime monitoring: every running environment with a public domain is requested at its own interval (Monitoring tab;
 * by default the server's, 5 minutes; 0: never). Down after N consecutive failures (2 by default: avoids alerts on a
 * single network hiccup), up again on the first success. A failure is looked at again a minute later and a site that is
 * down every 5 minutes at most, so that a long interval delays neither the alert nor the return. Called every minute.
 */
import type { Ctx } from '../app-context.js';
import { audit } from '../lib/core.js';
import { envRecipients, queueMail } from './mail.js';
import { t } from '../lib/i18n.js';
import { egressFetch, EgressRefused, type EgressTimings } from '../lib/egress.js';

const PARALLEL = 5;
export type HttpProbe = (url: string, timeoutMs: number, ownAddresses?: string[]) => Promise<{ status: number; ms: number; timings?: EgressTimings }>;

export const defaultProbe: HttpProbe = async (url, timeoutMs, ownAddresses = []) => {
  const t = Date.now();
  let timings: EgressTimings | undefined;
  // A site's domain is typed by its owner: it may only point to an allowed target (never the panel's own network), or to
  // the platform's own servers, which a local DNS can give under their private address.
  const r = await egressFetch(url, { method: 'GET', timeoutMs, headers: { 'user-agent': 'Navirack-uptime/1.0' }, scope: 'customer', ownAddresses, onTimings: (x) => { timings = x; } });
  const ms = Date.now() - t; // the first byte: the size of the page does not count
  await r.body?.cancel();
  return { status: r.status, ms, timings };
};

/** What the customer reads: never the address or the certificate of a machine of the internal network. */
export function failureText(err: unknown): string {
  const e = err as Error & { code?: string };
  if (e.name === 'TimeoutError' || e.code === 'ETIMEDOUT') return t('timed out (10 s)');
  if (e instanceof EgressRefused) return e.message;
  if (/CERT|SELF_SIGNED|UNABLE_TO|^ERR_TLS|^ERR_SSL|^EPROTO/.test(e.code ?? '')) return t('its HTTPS certificate is not valid');
  return t('the connection failed');
}

export async function checkUptime(ctx: Ctx, probe: HttpProbe = defaultProbe, now = new Date(), defaultIntervalMin = 5) {
  // No longer watched: neither up nor down, and out of the list of sites that do not answer.
  await ctx.db.query(`UPDATE environments SET uptime_state='unknown' WHERE uptime_state<>'unknown' AND COALESCE(uptime_interval_min, $1::int) = 0`, [defaultIntervalMin]);
  // Due when the last check is older than the interval (20 s of slack absorbs the scheduler's jitter).
  const envs = (await ctx.db.query(
    `SELECT e.id, e.name, e.domains, e.uptime_state, e.uptime_fail_threshold, s.client_id, s.name AS site_name FROM environments e JOIN sites s ON s.id=e.site_id
      JOIN clients c ON c.id=s.client_id WHERE e.status='running' AND c.status='active'
       AND COALESCE(e.uptime_interval_min, $2::int) > 0
       AND (e.uptime_last_check IS NULL OR e.uptime_last_check <= $1::timestamptz - make_interval(secs => 60 * CASE
             WHEN e.uptime_state='down' THEN LEAST(COALESCE(e.uptime_interval_min, $2::int), 5)
             WHEN (SELECT NOT u.ok FROM uptime_checks u WHERE u.environment_id=e.id ORDER BY u.at DESC LIMIT 1) THEN 1
             ELSE COALESCE(e.uptime_interval_min, $2::int) END - 20))`,
    [now.toISOString(), defaultIntervalMin])).rows;
  const own = (await ctx.db.query(`SELECT agent_ip, public_ip FROM servers`)).rows.flatMap((s: any) => [s.agent_ip, s.public_ip]).filter(Boolean) as string[];
  let checked = 0;
  const check = async (e: any) => {
    const domain = (e.domains as string[]).find((d) => !d.endsWith('.localhost'));
    if (!domain) return;
    checked++;
    let ok = false, status: number | null = null, ms: number | null = null, error: string | null = null, p: EgressTimings | undefined;
    try {
      ({ status, ms, timings: p } = await probe(`https://${domain}/`, 10_000, own));
      ok = status < 500; // 401/403 (protected site) or 3xx count as up: the server answers
      if (!ok) error = `HTTP ${status}`;
    } catch (err) {
      // The panel may not go there (private network): that says nothing about the site, so nobody is told it is down.
      if (err instanceof EgressRefused && err.kind === 'policy') {
        await ctx.db.query(`UPDATE environments SET uptime_last_check=$2, uptime_state='unknown' WHERE id=$1`, [e.id, now.toISOString()]);
        return;
      }
      error = failureText(err);
    }
    await ctx.db.query(`INSERT INTO uptime_checks (environment_id, at, ok, status, ms, error, dns_ms, connect_ms, tls_ms, wait_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [e.id, now.toISOString(), ok, status, ms, error, ...(p ? [p.dns, p.connect, p.tls, p.wait].map(Math.round) : [null, null, null, null])]);
    await ctx.db.query(`UPDATE environments SET uptime_last_check=$2 WHERE id=$1`, [e.id, now.toISOString()]);
    let next = e.uptime_state;
    if (ok) next = 'up';
    else {
      const need = Math.min(5, Math.max(1, Number(e.uptime_fail_threshold) || 2));
      // A failure is looked at again within minutes: an older one is from before the monitoring was turned off.
      const last = (await ctx.db.query(`SELECT ok FROM uptime_checks WHERE environment_id=$1 AND at > $3::timestamptz - interval '1 hour' ORDER BY at DESC LIMIT $2`, [e.id, need, now.toISOString()])).rows;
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
  };
  // A few at once: ten sites that do not answer (10 s each) must not hold back all the others.
  const queue = [...envs];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => { for (let e = queue.shift(); e; e = queue.shift()) await check(e); }));
  await ctx.db.query(`DELETE FROM uptime_checks WHERE at < $1::timestamptz - interval '30 days'`, [now.toISOString()]);
  return checked;
}
