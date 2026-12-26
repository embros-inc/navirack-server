/**
 * Outgoing webhooks: delivery of queued events (see audit()), signed with HMAC-SHA256.
 * Headers: X-Navirack-Event, X-Navirack-Delivery, X-Navirack-Signature: sha256=<hex of HMAC(secret, raw body)>.
 * Retries: 1 min, 5 min, 30 min, 2 h, 6 h, then failed. Client webhooks may not target private addresses (SSRF).
 */
import { createHmac } from 'node:crypto';
import type { Ctx } from '../app-context.js';
import { decryptSecret } from '../lib/core.js';
import { checkTarget, egressFetch, type EgressScope } from '../lib/egress.js';

const BACKOFF_S = [60, 300, 1800, 7200, 21600];

export { isPrivateAddress } from '../lib/egress.js';

/**
 * Refuses an address the panel must not reach (allowed network targets, lib/egress.ts): not HTTPS, a host refused or
 * outside the allowed list, or one resolving to a private or local address that the platform did not allow.
 */
export async function assertPublicHttps(url: string, scope: EgressScope = 'customer') {
  await checkTarget(url, { scope, httpsOnly: scope === 'customer' });
}

/** A fetch() limited to allowed targets and connected to the address that was checked. */
export const egressFetcher = (scope: EgressScope): typeof fetch => (async (input: any, init: any = {}) => {
  const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : (init.headers ?? {});
  // The team's own hooks keep http:// (internal tools); a customer's must use https://.
  return egressFetch(String(input), { method: init.method, headers, body: init.body, signal: init.signal, scope, httpsOnly: scope === 'customer', timeoutMs: 10_000 });
}) as typeof fetch;

export const sign = (secret: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

export async function flushWebhooks(ctx: Ctx, limit = 20, fetcher?: typeof fetch): Promise<number> {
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
      // A customer's webhook only reaches allowed targets; the team's may also reach the networks the platform allows.
      const scope: EgressScope = d.client_id ? 'customer' : 'team';
      if (fetcher) await assertPublicHttps(d.url, scope);
      const r = await (fetcher ?? egressFetcher(scope))(d.url, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(10_000),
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
