/**
 * Outgoing SMTP relay of the server (Brevo, Mailgun, Amazon SES, Postmark, any SMTP provider).
 * One relay carries both the panel's own mail (alerts, invitations, sign-in codes) and the sites' mail
 * (WordPress forms…), which the mail gateway (mail-gateway.ts) hands over after the panel's checks.
 *
 * Where it comes from, first match wins:
 *  1. the settings saved in the panel (Server page), kept in navirack_meta with the password encrypted by APP_KEY;
 *  2. SMTP_URL and MAIL_FROM of navirack.env (install.sh --smtp-url / --mail-from);
 *  3. nothing: the panel's mail is only written to the outbox (log), and the gateway defers the sites' mail.
 */
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { decryptSecret, encryptSecret, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import type { Mailer, MailMessage } from './mail.js';

export const RELAY_KEY = 'mail_relay';

export type RelaySecurity = 'starttls' | 'tls' | 'none';
export interface Relay {
  host: string; port: number; security: RelaySecurity; username: string; password: string; from: string;
}
export interface RelayView {
  source: 'panel' | 'env' | 'none';
  host: string; port: number; security: RelaySecurity; username: string; has_password: boolean; from: string;
}

/** Ready-made settings of common providers, offered by the panel's form. */
export const RELAY_PRESETS = [
  { id: 'brevo', label: 'Brevo', host: 'smtp-relay.brevo.com', port: 587, security: 'starttls' },
  { id: 'mailgun', label: 'Mailgun', host: 'smtp.mailgun.org', port: 587, security: 'starttls' },
  { id: 'mailgun-eu', label: 'Mailgun (EU)', host: 'smtp.eu.mailgun.org', port: 587, security: 'starttls' },
  { id: 'ses', label: 'Amazon SES (eu-west-1)', host: 'email-smtp.eu-west-1.amazonaws.com', port: 587, security: 'starttls' },
  { id: 'postmark', label: 'Postmark', host: 'smtp.postmarkapp.com', port: 587, security: 'starttls' },
  { id: 'sendgrid', label: 'SendGrid', host: 'smtp.sendgrid.net', port: 587, security: 'starttls' },
  { id: 'resend', label: 'Resend', host: 'smtp.resend.com', port: 465, security: 'tls' },
] as const;

const hostRe = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export const relayInput = z.object({
  host: z.string().trim().regex(hostRe),
  port: z.coerce.number().int().min(1).max(65535),
  security: z.enum(['starttls', 'tls', 'none']),
  username: z.string().trim().max(320).default(''),
  /** Empty or absent: keep the saved password. */
  password: z.string().max(1000).optional(),
  from: z.string().trim().min(3).max(320),
});

/** Parses smtp://user:pass@host:port and smtps://… (the SMTP_URL format). */
export function parseSmtpUrl(url: string, from = ''): Relay | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') return null;
  const tls = u.protocol === 'smtps:';
  const insecure = u.searchParams.get('secure') === 'false' && u.searchParams.get('ignoreTLS') === 'true';
  return {
    host: u.hostname, port: Number(u.port || (tls ? 465 : 587)), security: tls ? 'tls' : insecure ? 'none' : 'starttls',
    username: decodeURIComponent(u.username), password: decodeURIComponent(u.password), from,
  };
}

/** The address mail goes out from when none was given: no-reply@ the panel's domain. */
export function defaultFrom(publicUrl: string): string {
  let host = 'localhost';
  try { host = new URL(publicUrl).hostname || host; } catch { /* keep localhost */ }
  return `Navirack <no-reply@${host}>`;
}

let cache: { at: number; relay: Relay | null; source: RelayView['source'] } | null = null;
const CACHE_MS = 30_000;
export const forgetRelayCache = () => { cache = null; };

type RelayCfg = { appKey: Buffer; smtpUrl?: string; mailFrom: string; publicUrl: string };

export async function resolveRelay(q: Queryable, cfg: RelayCfg): Promise<{ relay: Relay | null; source: RelayView['source'] }> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  let relay: Relay | null = null, source: RelayView['source'] = 'none';
  const row = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RELAY_KEY])).rows[0];
  if (row) {
    try {
      const v = JSON.parse(row.value);
      relay = { host: v.host, port: v.port, security: v.security, username: v.username ?? '', password: v.password ? decryptSecret(cfg.appKey, v.password) : '', from: v.from };
      source = 'panel';
    } catch { relay = null; }
  }
  if (!relay && cfg.smtpUrl) {
    relay = parseSmtpUrl(cfg.smtpUrl, cfg.mailFrom || defaultFrom(cfg.publicUrl));
    if (relay) source = 'env';
  }
  if (relay && !relay.from) relay.from = defaultFrom(cfg.publicUrl);
  cache = { at: Date.now(), relay, source };
  return cache;
}

export function relayView(r: { relay: Relay | null; source: RelayView['source'] }): RelayView {
  const x = r.relay;
  return { source: r.source, host: x?.host ?? '', port: x?.port ?? 587, security: x?.security ?? 'starttls', username: x?.username ?? '', has_password: !!x?.password, from: x?.from ?? '' };
}

export async function saveRelay(q: Queryable, cfg: RelayCfg, input: unknown): Promise<Relay> {
  const parsed = relayInput.safeParse(input);
  if (!parsed.success) throw new HttpError(422, t('Invalid relay settings'), parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  const b = parsed.data;
  if (!/@[^@\s>]+\.[^@\s>]+>?$/.test(b.from)) throw new HttpError(422, t('The sender address must be an e-mail address, e.g. Navirack <no-reply@example.com>'));
  const current = (await resolveRelay(q, cfg)).relay;
  const password = b.password ? b.password : current && current.host === b.host ? current.password : '';
  if (b.username && !password) throw new HttpError(422, t('Give the password (or API key) of the relay'));
  const relay: Relay = { host: b.host, port: b.port, security: b.security, username: b.username, password, from: b.from };
  await q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [RELAY_KEY, JSON.stringify({ ...relay, password: password ? encryptSecret(cfg.appKey, password) : '' })]);
  forgetRelayCache();
  return relay;
}

export async function clearRelay(q: Queryable) {
  await q.query(`DELETE FROM navirack_meta WHERE key=$1`, [RELAY_KEY]);
  forgetRelayCache();
}

/** nodemailer transport options for a relay. */
export function transportOptions(r: Relay) {
  return {
    host: r.host, port: r.port,
    secure: r.security === 'tls', requireTLS: r.security === 'starttls', ignoreTLS: r.security === 'none',
    ...(r.username ? { auth: { user: r.username, pass: r.password } } : {}),
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  };
}

type Transport = { sendMail(o: object): Promise<unknown>; verify(): Promise<unknown>; close(): void };
const transports = new Map<string, Transport>();
export async function transportFor(r: Relay): Promise<Transport> {
  const key = JSON.stringify(r);
  let tr = transports.get(key);
  if (!tr) {
    const nm = await import('nodemailer');
    for (const old of transports.values()) old.close();
    transports.clear();
    tr = nm.default.createTransport(transportOptions(r)) as unknown as Transport;
    transports.set(key, tr);
  }
  return tr;
}

/**
 * The panel's mailer: the relay in force at the time of sending, so that a change made in the panel applies
 * without a restart. Without a relay, mail is kept in `sent` (and stays visible in the outbox) as before.
 */
export class RelayMailer implements Mailer {
  sent: MailMessage[] = [];
  constructor(private q: Queryable, private cfg: RelayCfg) {}
  async send(m: MailMessage) {
    const { relay } = await resolveRelay(this.q, this.cfg);
    if (!relay) { this.sent.push(m); if (this.sent.length > 50) this.sent.shift(); return; }
    await (await transportFor(relay)).sendMail({ from: relay.from, to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) });
  }
}

/** Sends a test e-mail through the relay in force; the error of the provider is given back as it is. */
export async function sendTestMail(q: Queryable, cfg: RelayCfg, to: string): Promise<{ ok: true; from: string } | { ok: false; error: string }> {
  const { relay } = await resolveRelay(q, cfg);
  if (!relay) return { ok: false, error: t('No relay configured') };
  try {
    const nm = await import('nodemailer');
    const tr = nm.default.createTransport(transportOptions(relay));
    try {
      await tr.sendMail({
        from: relay.from, to, subject: t('Navirack test e-mail'),
        text: t('Hello,\n\nThis e-mail confirms that the server sends mail through {host}. The panel\'s alerts and the sites\' e-mails (WordPress forms…) go through this relay.\n', { host: relay.host }),
      });
    } finally { tr.close(); }
    return { ok: true, from: relay.from };
  } catch (e) {
    return { ok: false, error: String((e as Error).message).slice(0, 500) };
  }
}
