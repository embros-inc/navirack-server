/**
 * Outgoing webhooks: delivery of queued events (see audit()), signed with HMAC-SHA256.
 * Headers: X-Navirack-Event, X-Navirack-Delivery, X-Navirack-Signature: sha256=<hex of HMAC(secret, raw body)>.
 * Retries: 1 min, 5 min, 30 min, 2 h, 6 h, then failed. Client webhooks may not target private addresses (SSRF).
 */
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { Ctx } from '../app-context.js';
import { decryptSecret } from '../lib/core.js';
import { t } from '../lib/i18n.js';

const BACKOFF_S = [60, 300, 1800, 7200, 21600];

export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    // loopback, unspecified, unique local, link-local (fe80::/10), multicast, NAT64 (may reach IPv4 internals)
    return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff') || v.startsWith('64:ff9b:');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && ip.split('.')[2] === '0') || a >= 224;
}

/** Refuses non-HTTPS URLs and hosts resolving to private, loopback or link-local addresses. */
export async function assertPublicHttps(url: string) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error(t('only https:// addresses are accepted'));
  const addrs = await lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((x) => isPrivateAddress(x.address))) throw new Error(t('private or local address refused'));
}

export const sign = (secret: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

export async function flushWebhooks(ctx: Ctx, limit = 20, fetcher: typeof fetch = fetch): Promise<number> {
  const { rows } = await ctx.db.query(
    // Claimed by pushing next_at forward (a lease): another panel process skips them, and a crash retries them later.
    `WITH claimed AS (
       UPDATE webhook_deliveries SET next_at = now() + interval '2 minutes'
        WHERE id IN (SELECT d.id FROM webhook_deliveries d JOIN webhooks w ON w.id=d.webhook_id
                      WHERE d.status='queued' AND d.next_at <= now() AND w.active ORDER BY d.id LIMIT $1 FOR UPDATE OF d SKIP LOCKED)
        RETURNING *)
     SELECT c.*, w.url, w.secret_enc, w.client_id FROM claimed c JOIN webhooks w ON w.id=c.webhook_id ORDER BY c.id`, [limit]);
  for (const d of rows) {
    const body = JSON.stringify(d.payload);
    let status: number | null = null, error: string | null = null;
    try {
      if (d.client_id) await assertPublicHttps(d.url);
      const r = await fetcher(d.url, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', 'user-agent': 'Navirack-webhook/1.0', 'x-navirack-event': d.event, 'x-navirack-delivery': String(d.id), 'x-navirack-signature': sign(decryptSecret(ctx.cfg.appKey, d.secret_enc), body) } });
      await r.body?.cancel();
      status = r.status;
      if (r.status < 200 || r.status >= 300) error = `HTTP ${r.status}`;
    } catch (e) { error = (e as Error).message.slice(0, 300); }
    if (!error) {
      await ctx.db.query(`UPDATE webhook_deliveries SET status='sent', attempts=attempts+1, response_status=$2, sent_at=now(), error=NULL WHERE id=$1`, [d.id, status]);
    } else {
      const wait = BACKOFF_S[d.attempts];
      await ctx.db.query(`UPDATE webhook_deliveries SET attempts=attempts+1, response_status=$2, error=$3,
                            status=CASE WHEN $4::int IS NULL THEN 'failed' ELSE 'queued' END,
                            next_at=now() + (COALESCE($4::int, 0) || ' seconds')::interval WHERE id=$1`, [d.id, status, error, wait ?? null]);
    }
    await ctx.db.query(`UPDATE webhooks SET last_status=$2, last_delivery_at=now() WHERE id=$1`, [d.webhook_id, status ?? 0]);
  }
  return rows.length;
}
