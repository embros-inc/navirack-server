/**
 * Outgoing SMTP relay of the server (Brevo, Mailgun, Amazon SES, Postmark, any SMTP provider).
 * One relay carries both the panel's own mail (alerts, invitations, sign-in codes) and the sites' mail
 * (WordPress forms…), which the mail gateway (mail-gateway.ts) hands over after the panel's checks.
 *
 * Where it comes from, first match wins:
 *  1. for a site's mail only: the override of the server the site runs on (server page, "Customise for this server");
 *  2. the global settings (Settings > E-mail), kept in navirack_meta with the password encrypted by APP_KEY;
 *  3. SMTP_URL and MAIL_FROM of navirack.env (install.sh --smtp-url / --mail-from);
 *  4. the server itself (services/mail-direct.ts), unless MAIL_DIRECT=off: no provider, mail goes straight to the recipients' servers. This is
 *     the default, and it can also be chosen over a relay (2, 3) that is kept for later;
 *  5. nothing, only when MAIL_DIRECT=off: the panel's mail is only written to the outbox (log), and the gateway defers
 *     the sites' mail.
 * The panel's own mail always uses the global setting (2 to 5).
 */
import { z } from 'zod';
import type { Db, Queryable } from '../db/index.js';
import { decryptSecret, encryptSecret, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import type { Mailer, MailMessage } from './mail.js';
import { deliver, directChosen, directReady, directSender, directSettings, fillMessage, lastDirectCheck, openMessage, signMessage, unchooseDirect } from './mail-direct.js';

export const RELAY_KEY = 'mail_relay';

export type RelaySecurity = 'starttls' | 'tls' | 'none';
export interface Relay {
  host: string; port: number; security: RelaySecurity; username: string; password: string; from: string;
}
export type RelaySource = 'server' | 'settings' | 'env' | 'direct' | 'none';
export interface RelayView {
  source: RelaySource;
  host: string; port: number; security: RelaySecurity; username: string; has_password: boolean;
  from: string; from_name: string; from_address: string;
}
/** Where a relay is saved: the global settings, or the override of one server. */
export type RelayScope = 'global' | { serverId: number };
const keyOf = (scope: RelayScope) => scope === 'global' ? RELAY_KEY : `${RELAY_KEY}:server:${scope.serverId}`;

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
  /** Either a whole sender ("Name <address>"), or its two parts. */
  from: z.string().trim().max(320).optional(),
  from_name: z.string().trim().max(100).optional(),
  from_address: z.string().trim().max(320).optional(),
});

/** "Navirack <no-reply@x.ci>" → { name: 'Navirack', address: 'no-reply@x.ci' }. */
export function splitFrom(from: string): { name: string; address: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from);
  return m ? { name: m[1].trim(), address: m[2].trim() } : { name: '', address: from.trim() };
}
const joinFrom = (name: string, address: string) => name ? `${name.replace(/["<>\r\n]/g, '')} <${address}>` : address;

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

const cache = new Map<string, { at: number; relay: Relay | null; source: RelaySource }>();
const CACHE_MS = 30_000;
export const forgetRelayCache = () => { cache.clear(); };

type RelayCfg = { appKey: Buffer; smtpUrl?: string; mailFrom: string; publicUrl: string };

async function readSaved(q: Queryable, cfg: RelayCfg, scope: RelayScope): Promise<Relay | null> {
  const row = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1`, [keyOf(scope)])).rows[0];
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    return { host: v.host, port: v.port, security: v.security, username: v.username ?? '', password: v.password ? decryptSecret(cfg.appKey, v.password) : '', from: v.from };
  } catch { return null; }
}

const isSaved = async (q: Queryable, scope: RelayScope) => (await q.query(`SELECT 1 FROM navirack_meta WHERE key=$1`, [keyOf(scope)])).rows.length > 0;

/**
 * The relay in force. Without serverId: the global one (the panel's own mail). With serverId: that server's
 * override when it has one, else the global one (a site's mail).
 */
export async function resolveRelay(q: Queryable, cfg: RelayCfg, serverId?: number | null): Promise<{ relay: Relay | null; source: RelaySource }> {
  const ck = serverId ? `s${serverId}` : 'g';
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  let relay: Relay | null = null, source: RelaySource = 'none';
  // A relay that was set but cannot be read (another APP_KEY, a damaged value) is not "no relay": the mail waits for its
  // administrator instead of leaving by a way nobody chose.
  let unreadable = false;
  if (serverId) { relay = await readSaved(q, cfg, { serverId }); if (relay) source = 'server'; else unreadable = await isSaved(q, { serverId }); }
  const off = process.env.MAIL_DIRECT === 'off', direct = !relay && !off && await directChosen(q);
  if (!relay && !direct) { relay = await readSaved(q, cfg, 'global'); if (relay) source = 'settings'; else unreadable ||= await isSaved(q, 'global'); }
  if (!relay && !direct && cfg.smtpUrl) {
    relay = parseSmtpUrl(cfg.smtpUrl, cfg.mailFrom || defaultFrom(cfg.publicUrl));
    if (relay) source = 'env'; else unreadable = true;
  }
  if (!relay && !off && (direct || !unreadable)) source = 'direct';
  if (relay && !relay.from) relay.from = defaultFrom(cfg.publicUrl);
  const out = { at: Date.now(), relay, source };
  cache.set(ck, out);
  return out;
}

/** The relay kept aside while the server sends by itself, so that the panel can offer to go back to it. */
export async function savedRelay(q: Queryable, cfg: RelayCfg): Promise<RelayView | null> {
  const relay = await readSaved(q, cfg, 'global');
  if (relay) return relayView({ relay, source: 'settings' });
  const env = cfg.smtpUrl ? parseSmtpUrl(cfg.smtpUrl, cfg.mailFrom || defaultFrom(cfg.publicUrl)) : null;
  return env ? relayView({ relay: env, source: 'env' }) : null;
}

/** False when nothing the panel sends would arrive: no way out, or port 25 closed. */
export async function canSendMail(q: Queryable, cfg: RelayCfg): Promise<boolean> {
  const { relay, source } = await resolveRelay(q, cfg);
  return !!relay || (source === 'direct' && (await directReady(q, cfg)).ok);
}

/** The override saved for one server, if any (null: the server follows the global settings). */
export async function serverOverride(q: Queryable, cfg: RelayCfg, serverId: number) {
  const r = await readSaved(q, cfg, { serverId });
  return r ? relayView({ relay: r, source: 'server' }) : null;
}

export function relayView(r: { relay: Relay | null; source: RelaySource }): RelayView {
  const x = r.relay;
  const f = splitFrom(x?.from ?? '');
  return { source: r.source, host: x?.host ?? '', port: x?.port ?? 587, security: x?.security ?? 'starttls', username: x?.username ?? '', has_password: !!x?.password,
    from: x?.from ?? '', from_name: f.name, from_address: f.address };
}

export async function saveRelay(q: Queryable, cfg: RelayCfg, input: unknown, scope: RelayScope = 'global'): Promise<Relay> {
  const parsed = relayInput.safeParse(input);
  if (!parsed.success) throw new HttpError(422, t('Invalid relay settings'), parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  const b = parsed.data;
  const from = b.from_address !== undefined ? joinFrom(b.from_name ?? '', b.from_address) : b.from ?? '';
  if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(splitFrom(from).address)) throw new HttpError(422, t('The sender address must be an e-mail address, e.g. Navirack <no-reply@example.com>'));
  // A password left empty keeps the one saved here, or the one of the relay it starts from (same server).
  const current = (await readSaved(q, cfg, scope)) ?? (await readSaved(q, cfg, 'global')) ?? (await resolveRelay(q, cfg)).relay;
  const password = b.password ? b.password : current && current.host === b.host && current.username === b.username ? current.password : '';
  if (b.username && !password) throw new HttpError(422, t('Give the password (or API key) of the relay'));
  const relay: Relay = { host: b.host, port: b.port, security: b.security, username: b.username, password, from };
  await q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [keyOf(scope), JSON.stringify({ ...relay, password: password ? encryptSecret(cfg.appKey, password) : '' })]);
  if (scope === 'global') await unchooseDirect(q);
  forgetRelayCache();
  return relay;
}

export async function clearRelay(q: Queryable, scope: RelayScope = 'global') {
  await q.query(`DELETE FROM navirack_meta WHERE key=$1`, [keyOf(scope)]);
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
 * without a restart. Without a relay, the server delivers it itself through its queue. While port 25 is closed the send
 * fails, so that the outbox tries again; without any way out, it is kept in `sent` and stays visible in the outbox.
 */
export class RelayMailer implements Mailer {
  sent: MailMessage[] = [];
  constructor(private q: Db, private cfg: RelayCfg) {}
  async send(m: MailMessage) {
    const { relay, source } = await resolveRelay(this.q, this.cfg);
    const ready = !relay && source === 'direct' ? await directReady(this.q, this.cfg) : null;
    if (ready?.reason === 'port') throw new Error(t('Port 25 is closed by the hosting provider: no e-mail leaves (Settings > E-mail)'));
    if (ready?.ok) {
      const from = directSender(this.cfg, await directSettings(this.q))!;
      const raw = await compose({ from: { name: from.name, address: from.address }, to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) });
      const id = await openMessage(this.q, { sender: from.address, signAs: from.domain, recipients: [m.to], secure: true, expiresAt: m.expiresAt });
      await fillMessage(this.q, this.cfg, id, raw);
      return;
    }
    if (!relay) { this.sent.push(m); if (this.sent.length > 50) this.sent.shift(); return; }
    await (await transportFor(relay)).sendMail({ from: relay.from, to: m.to, subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) });
  }
}

/** The whole message as it travels (headers and content). */
async function compose(message: object): Promise<Buffer> {
  const nm = await import('nodemailer');
  const r = await nm.default.createTransport({ streamTransport: true, buffer: true, newline: 'windows' } as object).sendMail(message) as unknown as { message: Buffer };
  return r.message;
}

/** The test when the server sends by itself: delivered at once, not queued, to give the answer of the recipient's server. */
async function sendDirectTest(q: Queryable, cfg: RelayCfg, to: string): Promise<{ ok: true; from: string; host: string } | { ok: false; error: string }> {
  const s = await directSettings(q), from = directSender(cfg, s);
  if (!from) return { ok: false, error: t('Give the panel a domain name first, or fill in the sender address') };
  const raw = await compose({ from: { name: from.name, address: from.address }, to, subject: t('Navirack test e-mail'),
    text: t('Hello,\n\nThis e-mail confirms that your server sends mail by itself, without an external provider. The panel\'s alerts and the sites\' e-mails (WordPress forms…) leave the same way.\n') });
  const m = await signMessage(q, cfg, raw, { sender: from.address, signAs: from.domain, clientId: null });
  const [r] = await deliver({ domain: to.split('@').pop()!.toLowerCase(), sender: from.address, to: [to], content: { size: m.size, eightBit: m.eightBit, open: async function* () { yield* m.parts; } },
    helo: s.helo || (await lastDirectCheck(q))?.helo || from.domain, secure: true });
  return r.status === 'sent' ? { ok: true, from: from.address, host: r.server ?? '' } : { ok: false, error: r.error ?? '' };
}

/** Sends a test e-mail the way mail leaves now; the error of the provider (or of the recipient's server) is given back as it is. */
export async function sendTestMail(q: Queryable, cfg: RelayCfg, to: string, serverId?: number): Promise<{ ok: true; from: string; host: string } | { ok: false; error: string }> {
  const { relay, source } = await resolveRelay(q, cfg, serverId);
  if (source === 'direct') return sendDirectTest(q, cfg, to);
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
    return { ok: true, from: relay.from, host: relay.host };
  } catch (e) {
    return { ok: false, error: String((e as Error).message).slice(0, 500) };
  }
}
