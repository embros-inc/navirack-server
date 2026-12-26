/**
 * Notification channels of an environment: where its alerts go (site down or back up, WordPress updates, failed
 * deploys…). Kinds: e-mail, signed JSON webhook, Slack, Discord, Google Sheets (Apps Script web app) and Telegram.
 * audit() queues one delivery per matching channel in the same transaction (outbox); the worker delivers them here.
 * Retries: 1 min, 5 min, 30 min, 2 h, then failed. Web addresses must be public HTTPS (no private address: SSRF).
 */
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../app-context.js';
import type { Queryable } from '../db/index.js';
import { decryptSecret } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { queueMail } from './mail.js';
import { assertPublicHttps, egressFetcher, sign } from './webhooks.js';

export const CHANNEL_KINDS = ['email', 'webhook', 'slack', 'discord', 'google_sheets', 'telegram'] as const;
export type ChannelKind = typeof CHANNEL_KINDS[number];

/** Events a channel can follow (audit actions carrying the environment). */
export const NOTIFY_EVENTS = ['uptime.down', 'uptime.up', 'wordpress.updated', 'wordpress.update_rolled_back', 'deployment.failed',
  'certificate.renew_failed', 'security.scan_infected'] as const;

const BACKOFF_S = [60, 300, 1800, 7200];

/** Checks a channel target; returns it normalised. Throws an Error with a message for the user. */
export async function checkTarget(kind: ChannelKind, target: string, resolve = true): Promise<string> {
  const v = target.trim();
  if (kind === 'email') {
    const list = v.split(/[\s,;]+/).filter(Boolean);
    if (!list.length || list.length > 10) throw new Error(t('one to ten e-mail addresses'));
    for (const e of list) if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error(t('invalid e-mail address: {value}', { value: e }));
    return list.join(', ');
  }
  if (kind === 'telegram') {
    if (!/^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/.test(v)) throw new Error(t('Telegram chat id: a number (e.g. -1001234567890) or @channel'));
    return v;
  }
  let u: URL;
  try { u = new URL(v); } catch { throw new Error(t('invalid address')); }
  if (u.protocol !== 'https:') throw new Error(t('only https:// addresses are accepted'));
  if (kind === 'slack' && u.hostname !== 'hooks.slack.com') throw new Error(t('a Slack address starts with https://hooks.slack.com/'));
  if (kind === 'discord' && !(/^(discord|discordapp)\.com$/.test(u.hostname) && u.pathname.startsWith('/api/webhooks/'))) throw new Error(t('a Discord address starts with https://discord.com/api/webhooks/'));
  if (kind === 'google_sheets' && !(u.hostname === 'script.google.com' && /^\/macros\/s\/[\w-]+\/exec$/.test(u.pathname))) throw new Error(t('a Google Sheets address is an Apps Script web app: https://script.google.com/macros/s/…/exec'));
  if (resolve) await assertPublicHttps(v);
  return v;
}

export const newChannelSecret = () => 'whsec_' + randomBytes(24).toString('base64url');

const LABELS: Record<string, string> = {
  'uptime.down': 'Site unreachable', 'uptime.up': 'Site back online', 'wordpress.updated': 'WordPress updated',
  'wordpress.update_rolled_back': 'WordPress update cancelled', 'deployment.failed': 'Deploy failed',
  'certificate.renew_failed': 'Certificate renewal failed', 'security.scan_infected': 'Malicious files found', 'notification.test': 'Test notification',
};

/** Human text of an event, the same for every channel. */
export function describe(event: string, details: Record<string, any>, env: { site: string; environment: string; domain: string | null }) {
  const where = `${env.site} (${env.environment})`;
  const title = `${t(LABELS[event] ?? event)} · ${where}`;
  let text: string;
  switch (event) {
    case 'uptime.down': text = t('{where} no longer answers at https://{domain}/ ({error}).', { where, domain: details.domain ?? env.domain, error: details.error ?? '' }); break;
    case 'uptime.up': text = t('{where} answers again at https://{domain}/.', { where, domain: details.domain ?? env.domain }); break;
    case 'wordpress.updated': text = t('Updated on {where}: {items}.', { where, items: (details.items ?? []).join(', ') }); break;
    case 'wordpress.update_rolled_back': text = t('The WordPress update of {where} failed and the previous state was restored: {error}', { where, error: details.error ?? '' }); break;
    case 'deployment.failed': text = t('A deploy of {where} failed. The site keeps running on the previous version.', { where }); break;
    case 'certificate.renew_failed': text = t('The HTTPS certificate of {where} could not be renewed: {error}', { where, error: details.error ?? '' }); break;
    case 'security.scan_infected': text = t('The security scan found malicious files on {where}. See its Security tab.', { where }); break;
    case 'notification.test': text = t('Test message from Navirack for {where}. This channel works.', { where }); break;
    default: text = `${event} · ${where}`;
  }
  return { title, text };
}

type Fetcher = typeof fetch;

/** Delivers queued notifications. Returns how many were handled. */
export async function flushNotifications(ctx: Ctx, limit = 20, fetcher?: Fetcher): Promise<number> {
  const { rows } = await ctx.db.query(
    `WITH claimed AS (
       UPDATE notification_deliveries SET next_at = now() + interval '2 minutes'
        WHERE id IN (SELECT d.id FROM notification_deliveries d JOIN notification_channels n ON n.id=d.channel_id
                      WHERE d.status='queued' AND d.next_at <= now() AND n.active ORDER BY d.id LIMIT $1 FOR UPDATE OF d SKIP LOCKED)
        RETURNING *)
     SELECT c.*, n.kind, n.target, n.secret_enc, n.environment_id, e.name AS environment, e.domains, s.name AS site
       FROM claimed c JOIN notification_channels n ON n.id=c.channel_id JOIN environments e ON e.id=n.environment_id
       JOIN sites s ON s.id=e.site_id ORDER BY c.id`, [limit]);
  for (const d of rows) {
    let error: string | null = null;
    try { await deliver(ctx.db, ctx.cfg.appKey, d, fetcher); } catch (e) { error = (e as Error).message.slice(0, 300); }
    if (!error) {
      await ctx.db.query(`UPDATE notification_deliveries SET status='sent', attempts=attempts+1, sent_at=now(), error=NULL WHERE id=$1`, [d.id]);
    } else {
      const wait = BACKOFF_S[d.attempts];
      await ctx.db.query(`UPDATE notification_deliveries SET attempts=attempts+1, error=$2, status=CASE WHEN $3::int IS NULL THEN 'failed' ELSE 'queued' END,
                            next_at=now() + (COALESCE($3::int, 0) || ' seconds')::interval WHERE id=$1`, [d.id, error, wait ?? null]);
    }
    await ctx.db.query(`UPDATE notification_channels SET last_status=$2, last_error=$3, last_at=now() WHERE id=$1`, [d.channel_id, error ? 'error' : 'ok', error]);
  }
  return rows.length;
}

async function deliver(db: Queryable, appKey: Buffer, d: any, fetcher: Fetcher | undefined) {
  const domain = (d.domains as string[]).find((x) => !x.endsWith('.localhost')) ?? (d.domains as string[])[0] ?? null;
  const p = d.payload ?? {};
  const msg = describe(d.event, p.details ?? {}, { site: d.site, environment: d.environment, domain });
  if (d.kind === 'email') {
    for (const to of String(d.target).split(/[\s,;]+/).filter(Boolean)) await queueMail(db, to, 'site.notification', { subject: msg.title, text: msg.text });
    return;
  }
  let url = d.target as string;
  let body: string;
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'Navirack-notify/1.0' };
  const common = { event: d.event, at: p.at ?? new Date().toISOString(), site: d.site, environment: d.environment, domain, title: msg.title, message: msg.text };
  switch (d.kind) {
    case 'webhook':
      body = JSON.stringify({ ...common, environment_id: d.environment_id, details: p.details ?? {} });
      headers['x-navirack-event'] = d.event;
      headers['x-navirack-delivery'] = `n${d.id}`;
      if (d.secret_enc) headers['x-navirack-signature'] = sign(decryptSecret(appKey, d.secret_enc), body);
      break;
    case 'slack': body = JSON.stringify({ text: `*${msg.title}*\n${msg.text}` }); break;
    case 'discord': body = JSON.stringify({ content: `**${msg.title}**\n${msg.text}`.slice(0, 2000) }); break;
    case 'google_sheets': body = JSON.stringify(common); break;
    case 'telegram':
      url = `https://api.telegram.org/bot${decryptSecret(appKey, d.secret_enc)}/sendMessage`;
      body = JSON.stringify({ chat_id: d.target, text: `${msg.title}\n${msg.text}`, disable_web_page_preview: true });
      break;
    default: throw new Error(`unknown channel ${d.kind}`);
  }
  // The Telegram address is the panel's own (api.telegram.org); the others were typed by a user.
  if (d.kind !== 'telegram') await assertPublicHttps(url);
  const r = await (fetcher ?? (d.kind === 'telegram' ? fetch : egressFetcher('customer')))(url, { method: 'POST', body, headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  await r.body?.cancel();
  // Apps Script answers a POST with a redirect to its result once the script has run: that counts as delivered.
  const ok = (r.status >= 200 && r.status < 300) || (d.kind === 'google_sheets' && r.status >= 300 && r.status < 400);
  if (!ok) throw new Error(`HTTP ${r.status}`);
}
