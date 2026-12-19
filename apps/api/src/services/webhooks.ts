/**
 * Outgoing webhooks: delivery of queued events (see audit()), signed with HMAC-SHA256.
 * Headers: X-Navirack-Event, X-Navirack-Delivery, X-Navirack-Signature: sha256=<hex of HMAC(secret, raw body)>.
 * Retries: 1 min, 5 min, 30 min, 2 h, 6 h, then failed. Client webhooks may not target private addresses (SSRF).
 */
import { createHmac } from 'node:crypto';
import type { Ctx } from '../app-context.js';
import { decryptSecret } from '../lib/core.js';
// The SSRF guard (private-address detection and the HTTPS check) lives in lib/ssrf.ts, shared with
// the Git-deployment and archive-import guards; re-exported here for the existing callers.
import { assertPublicHttps, isPrivateAddress } from '../lib/ssrf.js';
export { assertPublicHttps, isPrivateAddress };

const BACKOFF_S = [60, 300, 1800, 7200, 21600];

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
