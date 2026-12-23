/**
 * Mail gateway of the sites: a small SMTP server on the sites' private network (Docker network navirack-edge,
 * name "navirack-smtp-relay", port 587). WordPress and the other sites send to it with the credentials the panel gave
 * them (SMTP_USER / SMTP_PASSWORD variables). For every message it asks the panel:
 *   /hooks/mail/auth   → are the credentials valid?
 *   /hooks/mail/policy → accept, capture (non-production), defer (hourly quota) or reject (spoofing, blocked…)
 *   /hooks/mail/relay  → the server's SMTP relay (Brevo, Mailgun, SES…), to which accepted mail is handed as it is.
 * The gateway keeps nothing: no queue, no content on disk. A refused or deferred message is answered with the
 * matching SMTP code, so the site's mailer sees the reason.
 *
 * Run: node apps/api/dist/mail-gateway.js (service "mail-gateway" of deploy/stack.yml, same image as the panel).
 * Environment: PANEL_URL (http://panel:3001), HOOK_SECRET, MAIL_GATEWAY_LISTEN (0.0.0.0:587), MAIL_GATEWAY_MAX_MB (25).
 */
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { pathToFileURL } from 'node:url';
import type { Relay } from './services/mail-relay.js';
import { transportFor } from './services/mail-relay.js';

export interface GatewayOptions {
  panelUrl: string; hookSecret: string; host?: string; port?: number; maxBytes?: number;
  log?: (line: string) => void;
}

class SmtpError extends Error {
  constructor(message: string, public responseCode: number) { super(message); }
}

export async function startMailGateway(o: GatewayOptions): Promise<{ port: number; close(): Promise<void> }> {
  const base = o.panelUrl.replace(/\/+$/, '');
  const maxBytes = o.maxBytes ?? 25 * 1024 * 1024;
  const log = o.log ?? ((l: string) => console.log(l));
  const hook = async (path: string, body: unknown): Promise<any> => {
    const r = await fetch(`${base}/hooks${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-navirack-hook-secret': o.hookSecret }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`panel ${path}: HTTP ${r.status}`);
    return r.json();
  };
  // The relay is asked again at most every 30 s: a change made in the panel applies quickly, without a restart.
  let relayCache: { at: number; relay: Relay | null } | null = null;
  const relay = async () => {
    if (relayCache && Date.now() - relayCache.at < 30_000) return relayCache.relay;
    const r: Relay | null = (await hook('/mail/relay', {})).relay ?? null;
    relayCache = r ? { at: Date.now(), relay: r } : null; // "none" is not kept: the first message after setting it goes out
    return r;
  };

  const opts: SMTPServerOptions = {
    name: 'smtp-relay',
    banner: 'Navirack mail gateway',
    // Private network between containers, never published: no TLS certificate to offer, plain authentication allowed.
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    authMethods: ['PLAIN', 'LOGIN'],
    size: maxBytes,
    logger: false,
    async onAuth(auth, session, cb) {
      try {
        // The sending address goes with the guess: the panel limits guesses per address (routes/mail.ts).
        const r = await hook('/mail/auth', { username: auth.username ?? '', password: auth.password ?? '', ip: session.remoteAddress ?? '' });
        if (r.throttled) return cb(new SmtpError('Too many failed authentications: try again later', 454));
        if (!r.ok) return cb(new SmtpError('Invalid credentials', 535));
        cb(null, { user: auth.username });
      } catch (e) { cb(new SmtpError(`Temporary failure: ${(e as Error).message}`, 454)); }
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = []; let size = 0;
      stream.on('data', (c: Buffer) => { size += c.length; if (size <= maxBytes) chunks.push(c); });
      stream.on('end', async () => {
        const user = String(session.user ?? '');
        const sender = session.envelope.mailFrom ? session.envelope.mailFrom.address : '';
        const recipients = session.envelope.rcptTo.map((r) => r.address);
        try {
          if ((stream as any).sizeExceeded || size > maxBytes) throw new SmtpError('Message too large', 552);
          // The policy checks the envelope sender; recipients read the From: header. Both must name the same domain,
          // otherwise a site allowed to send as its own domain could still show anyone's address.
          const bad = headerSenderMismatch(Buffer.concat(chunks), sender);
          if (bad) throw new SmtpError(`Sender header does not match the envelope sender (${bad})`, 550);
          const p = await hook('/mail/policy', { username: user, sender, recipients, size });
          if (p.action === 'reject') throw new SmtpError(p.message || 'Rejected', 550);
          if (p.action === 'defer') throw new SmtpError(p.message || 'Try again later', 451);
          if (p.action === 'capture') { log(`mail-gateway: ${user} captured (${recipients.length} recipient(s))`); return cb(null, 'Captured: not delivered outside production'); }
          // The panel gives the relay of the site's server with its answer (older panels: the global one).
          const upstream: Relay | null = p.relay ?? await relay();
          if (!upstream) throw new SmtpError('No outgoing relay configured on this server yet: ask its administrator (Settings > E-mail)', 451);
          await (await transportFor(upstream)).sendMail({ envelope: { from: sender, to: recipients }, raw: Buffer.concat(chunks) });
          log(`mail-gateway: ${user} relayed to ${upstream.host} (${recipients.length} recipient(s))`);
          cb(null, 'Queued by the relay');
        } catch (e) {
          if (e instanceof SmtpError) return cb(e);
          const err = e as Error & { responseCode?: number };
          log(`mail-gateway: ${user} relay error: ${err.message}`);
          // A permanent refusal of the relay (5xx) is passed on as permanent; anything else is temporary.
          cb(new SmtpError(`Relay error: ${err.message}`.slice(0, 400), err.responseCode && err.responseCode >= 500 ? 554 : 451));
        }
      });
    },
  };
  // Without authentication nothing is accepted: MAIL FROM before AUTH is refused by smtp-server (authOptional false).
  const server = new SMTPServer(opts);
  server.on('error', (e) => log(`mail-gateway: ${e.message}`));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.port ?? 587, o.host ?? '0.0.0.0', () => resolve()); });
  const addr = (server as any).server.address();
  return { port: typeof addr === 'object' && addr ? addr.port : (o.port ?? 587), close: () => new Promise((r) => server.close(() => r())) };
}

/** Domain part of an address, lower-cased ('' when there is none). */
const domainOf = (addr: string) => (addr.split('@').pop() ?? '').trim().toLowerCase().replace(/[>\s]+$/, '');

/**
 * Returns the offending header (From or Sender) when one of its addresses is not in the envelope sender's domain,
 * or null when they agree. A message without a From: header is left to the relay.
 */
export function headerSenderMismatch(raw: Buffer, envelopeSender: string): string | null {
  const text = raw.subarray(0, Math.min(raw.length, 256 * 1024)).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const head = (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' '); // unfold continuation lines
  const want = domainOf(envelopeSender);
  for (const line of head.split(/\r?\n/)) {
    const m = /^(from|sender)\s*:(.*)$/i.exec(line);
    if (!m) continue;
    // Quoted display names may contain "@": drop them, then take every address token.
    const value = m[2].replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^)]*\)/g, '');
    const addrs = value.match(/[^\s<>,;:]+@[^\s<>,;]+/g) ?? [];
    if (!addrs.length || !want) return m[1];
    if (addrs.some((a) => domainOf(a) !== want)) return m[1];
  }
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [host, port] = (process.env.MAIL_GATEWAY_LISTEN ?? '0.0.0.0:587').split(':');
  if (!process.env.HOOK_SECRET) { console.error('mail-gateway: HOOK_SECRET missing'); process.exit(1); }
  startMailGateway({
    panelUrl: process.env.PANEL_URL ?? 'http://panel:3001', hookSecret: process.env.HOOK_SECRET,
    host, port: Number(port), maxBytes: Number(process.env.MAIL_GATEWAY_MAX_MB ?? 25) * 1024 * 1024,
  }).then((g) => console.log(`mail-gateway: listening on ${host}:${g.port}`), (e) => { console.error(`mail-gateway: ${e.message}`); process.exit(1); });
  const stop = () => process.exit(0);
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
