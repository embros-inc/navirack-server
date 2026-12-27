/**
 * E-mail sent by the server itself, without an external SMTP provider: the default until a relay is set
 * (services/mail-relay.ts). Each message is signed (DKIM), queued in the database, then handed to the mail servers of
 * its recipients (MX records, port 25), with retries when they ask to wait. The panel's mail and the sites' mail use
 * the same queue; the sites' mail only gets here after the checks of the gateway (routes/mail.ts).
 *
 * Nothing listens here: it only opens outgoing connections, so it cannot be used as an open relay. Private addresses
 * are never contacted, whatever a recipient's domain points to.
 *
 * Meant to give way to a complete mail module: the mode is one value of resolveRelay(), and a customer's domain keeps one
 * signing key, shared with its hosted mailboxes (signingKey), so that no DNS record has to change that day.
 */
import { createHash, generateKeyPair } from 'node:crypto';
import { promises as dnsp } from 'node:dns';
import { Resolver as DnsResolver } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { domainToASCII } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db, Queryable } from '../db/index.js';
import { decryptSecret, encryptSecret, HttpError } from '../lib/core.js';
import { addRecord, keepWildcard, wildcardCover, type DnsProvider, type DnsZone, type WildcardCover } from '../lib/dns.js';
import { isPrivateAddress } from '../lib/egress.js';
import { t } from '../lib/i18n.js';
import { servedNames } from './served-names.js';
import { dkimHeader, MessageRefused, prepareMessage } from '../lib/mail-message.js';

export const DIRECT_KEY = 'mail_direct';
const CHECK_KEY = 'mail_direct_check';

export type DirectCfg = { appKey: Buffer; mailFrom: string; publicUrl: string };

// ---------------------------------------------------------------- network, replaced in tests
export interface DirectNet {
  resolveMx(h: string): Promise<{ exchange: string; priority: number }[]>;
  resolve4(h: string): Promise<string[]>;
  resolve6?(h: string): Promise<string[]>;
  resolveTxt(h: string): Promise<string[][]>;
  resolveSoa(h: string): Promise<unknown>;
  reverse(ip: string): Promise<string[]>;
  /** Public address this server is seen from, or null. */
  publicIp(): Promise<string | null>;
  port: number;
  allowPrivate: boolean;
}
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME']);
const noRecord = (e: unknown) => NO_RECORD.has((e as { code?: string })?.code ?? '');
/** Public resolvers first (a record just published shows at once), the system's when they cannot be reached. */
function defaultNet(): DirectNet {
  const pub = new DnsResolver({ timeout: 2500, tries: 2 });
  pub.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
  const ask = <T>(q: (r: typeof dnsp) => Promise<T>) => q(pub as unknown as typeof dnsp).catch((e) => { if (noRecord(e)) throw e; return q(dnsp); });
  return {
    resolveMx: (h) => ask((r) => r.resolveMx(h)), resolve4: (h) => ask((r) => r.resolve4(h)), resolve6: (h) => ask((r) => r.resolve6(h)), resolveTxt: (h) => ask((r) => r.resolveTxt(h)),
    resolveSoa: (h) => ask((r) => r.resolveSoa(h)), reverse: (ip) => ask((r) => r.reverse(ip)),
    async publicIp() {
      try {
        const r = await fetch('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) });
        const ip = /^ip=(.+)$/m.exec(await r.text())?.[1]?.trim() ?? '';
        return isIP(ip) === 4 && !isPrivateAddress(ip) ? ip : null;
      } catch { return null; }
    },
    port: 25, allowPrivate: false,
  };
}
let net: DirectNet | null = null;
const network = () => (net ??= defaultNet());
/** Tests replace the DNS answers and the port. */
export function setDirectNet(n: Partial<DirectNet> | null) { net = n ? { ...defaultNet(), ...n } : null; }

// ---------------------------------------------------------------- settings
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ADDRESS = /^[^@\s<>"(),:;\\[\]]+@((?:[a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{0,62})$/i;
export const directInput = z.object({
  from_name: z.string().trim().max(100).regex(/^[^"<>\r\n]*$/).default('Navirack'),
  /** Empty: no-reply@ the panel's domain. */
  from_address: z.string().trim().max(320).refine((s) => !s || ADDRESS.test(s)).default(''),
  /** Name the server gives when it connects; empty: found from its reverse DNS, else the panel's domain. */
  helo: z.string().trim().toLowerCase().refine((s) => !s || HOST.test(s)).default(''),
  /** Deliveries at the same time. */
  parallel: z.coerce.number().int().min(1).max(500).default(5),
  /** Of these, how many with the same receiving domain: many at once from a new server look like spam. */
  per_domain: z.coerce.number().int().min(1).max(100).default(2),
  /** How long a message that is asked to wait is tried again. */
  retry_hours: z.coerce.number().int().min(1).max(240).default(48),
  /** Of the deliveries at the same time, how many for one site: it can never hold them all. */
  per_site: z.coerce.number().int().min(1).max(500).default(2),
  /** Largest message, and room for the messages waiting: of one site, of all sites (MB). */
  max_mb: z.coerce.number().int().min(1).max(50).default(10),
  site_mb: z.coerce.number().int().min(1).max(100_000).default(100),
  total_mb: z.coerce.number().int().min(1).max(1_000_000).default(1000),
  /** The sites' messages wait; the panel's own leave. */
  paused: z.coerce.boolean().default(false),
});
export type DirectSettings = z.infer<typeof directInput>;

async function readMeta(q: Queryable, key: string): Promise<any> {
  const v = (await q.query(`SELECT value FROM navirack_meta WHERE key=$1`, [key])).rows[0]?.value;
  try { return v ? JSON.parse(v) : null; } catch { return null; }
}
const writeMeta = (q: Queryable, key: string, value: unknown) =>
  q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, JSON.stringify(value)]);

export async function directSettings(q: Queryable): Promise<DirectSettings> {
  const r = directInput.safeParse((await readMeta(q, DIRECT_KEY)) ?? {});
  return r.success ? r.data : directInput.parse({});
}
/** `chosen`: preferred to a relay that is saved or given by SMTP_URL (without a relay, it is used anyway). */
export async function directChosen(q: Queryable): Promise<boolean> { return (await readMeta(q, DIRECT_KEY))?.chosen === true; }
export async function saveDirect(q: Queryable, input: unknown): Promise<DirectSettings> {
  const r = directInput.safeParse(input ?? {});
  if (!r.success) throw new HttpError(422, t('Invalid sending settings'), r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  await writeMeta(q, DIRECT_KEY, { ...r.data, chosen: true });
  return r.data;
}
export async function unchooseDirect(q: Queryable) {
  const v = await readMeta(q, DIRECT_KEY);
  if (v?.chosen) await writeMeta(q, DIRECT_KEY, { ...v, chosen: false });
}

const panelHost = (cfg: DirectCfg): string | null => {
  try { const h = new URL(cfg.publicUrl).hostname.toLowerCase(); return HOST.test(h) ? h : null; } catch { return null; }
};
/** The sender of the panel's own mail, or null when the panel has no domain name yet. */
export function directSender(cfg: DirectCfg, s: DirectSettings): { name: string; address: string; domain: string } | null {
  const host = panelHost(cfg);
  const env = /<([^>]+)>/.exec(cfg.mailFrom)?.[1] ?? cfg.mailFrom;
  const address = [s.from_address, env.trim(), host ? `no-reply@${host}` : ''].find((a) => ADDRESS.test(a));
  return address ? { name: s.from_name, address, domain: address.split('@')[1].toLowerCase() } : null;
}

// ---------------------------------------------------------------- signing keys
/**
 * The DKIM key a customer signs a domain with (clientId null: the panel's own sender), made at its first use. It belongs
 * to that customer only: a former owner's record, left in DNS, proves nothing for the next one. Their mailboxes on the
 * domain use the same key (and createMailDomain takes this one when mailboxes come later).
 */
export async function signingKey(q: Queryable, appKey: Buffer, domain: string, clientId: number | null): Promise<{ selector: string; publicKey: string; privatePem: string }> {
  const read = async () => (await q.query(
    `SELECT dkim_selector, dkim_public, dkim_private_enc FROM (SELECT 1 AS o, dkim_selector, dkim_public, dkim_private_enc FROM mail_domains WHERE domain=$1 AND client_id=$2
      UNION ALL SELECT 2, dkim_selector, dkim_public, dkim_private_enc FROM mail_signing_keys WHERE domain=$1 AND client_id IS NOT DISTINCT FROM $2::int) k ORDER BY o LIMIT 1`, [domain, clientId])).rows[0];
  let row = await read();
  if (!row) {
    const { publicKey, privateKey } = await promisify(generateKeyPair)('rsa', { modulusLength: 2048 });
    const pub = publicKey.export({ type: 'spki', format: 'der' });
    // A selector of its own: another customer, or a second Navirack server, publishes its key next to this one.
    await q.query(`INSERT INTO mail_signing_keys (domain, client_id, dkim_selector, dkim_public, dkim_private_enc) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [domain, clientId, `navirack-${createHash('sha256').update(pub).digest('hex').slice(0, 8)}`, pub.toString('base64'), encryptSecret(appKey, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())]);
    row = await read(); // the one kept, when two requests made one at the same time
  }
  return { selector: row.dkim_selector, publicKey: row.dkim_public, privatePem: decryptSecret(appKey, row.dkim_private_enc) };
}

// ---------------------------------------------------------------- DNS records
export interface SendingRecord { id: 'spf' | 'dkim' | 'dmarc'; type: 'TXT'; name: string; host: string; value: string; ok: boolean; found: string | null; replace: boolean }
export interface SendingDns { domain: string; zone: string | null; records: SendingRecord[]; ready: boolean;
  /** The domain gets its address from a wildcard record: these records would take it away ('maybe'), or already did ('lost'). */
  wildcard: WildcardCover }

const txt = async (h: string) => { try { return (await network().resolveTxt(h)).map((r) => r.join('')); } catch (e) { if (noRecord(e)) return []; throw e; } };
const spfTerms = (r: string) => r.trim().toLowerCase().split(/\s+/);
/** Adds the server to an SPF record, before its final "all" (one SPF record per domain only). */
export function spfWith(existing: string[], ip: string): string {
  if (!existing.length) return `v=spf1 ip4:${ip} ~all`;
  const terms = existing.flatMap((r) => r.trim().split(/\s+/).slice(1));
  const all = terms.find((x) => /^[-~+?]?all$/i.test(x)) ?? (terms.some((x) => /^redirect=/i.test(x)) ? '' : '~all');
  const kept = [...new Set(terms.filter((x) => !/^[-~+?]?all$/i.test(x)))];
  const mine = `ip4:${ip}`;
  return ['v=spf1', ...(kept.includes(mine) ? kept : [mine, ...kept]), ...(all ? [/^\+?all$/i.test(all) ? '~all' : all] : [])].join(' ');
}
const hasIp = (r: string, ip: string) => spfTerms(r).some((x) => x === `ip4:${ip}` || x === `+ip4:${ip}` || x === `ip4:${ip}/32`);

/** The zone a name belongs to: the closest parent with an SOA record (null when DNS does not answer). */
async function zoneOf(domain: string): Promise<string | null> {
  const labels = domain.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const h = labels.slice(i).join('.');
    try { await network().resolveSoa(h); return h; } catch { /* its parent */ }
  }
  return null;
}

/** Someone else already sends for the domain: its SPF record names more than this server. */
const othersSend = (r: string, ip: string) => spfTerms(r).slice(1).some((x) => !/^[-~+?]?all$/.test(x) && !hasIp(x, ip));

/**
 * SPF, DKIM and DMARC of a sending domain: what to publish, and what is already there. Throws when DNS does not answer
 * for the domain: an SPF record that was missed would be replaced by one that forgets the other senders.
 */
export async function sendingDns(q: Queryable, appKey: Buffer, domain: string, ip: string, clientId: number | null, served: string[] = []): Promise<SendingDns> {
  const key = await signingKey(q, appKey, domain, clientId);
  const dkimName = `${key.selector}._domainkey.${domain}`, dmarcName = `_dmarc.${domain}`;
  const quiet = (h: string) => txt(h).catch(() => [] as string[]);
  const zone = await zoneOf(domain);
  const [root, dkim, dmarc] = await Promise.all([txt(domain), quiet(dkimName), quiet(dmarcName)]);
  // Without its own policy, a subdomain follows the one of its domain.
  const parent = !dmarc.length && zone && zone !== domain ? await quiet(`_dmarc.${zone}`) : [];
  const spf = root.filter((r) => /^v=spf1(\s|$)/i.test(r));
  const policy = [...dmarc, ...parent].find((r) => /^v=dmarc1/i.test(r)) ?? null;
  // Mail already lives elsewhere (an SPF record with other senders, or mailboxes that are not ours): a strict policy
  // would send that unsigned mail to the spam folder.
  const elsewhere = spf.some((r) => othersSend(r, ip)) || (!policy && (await network().resolveMx(domain).catch(() => [])).length > 0
    && !(await q.query('SELECT 1 FROM mail_domains WHERE domain=$1', [domain])).rows.length);
  const published = dkim.find((r) => /p=/.test(r)) ?? null;
  const short = (name: string) => (zone ? (name === zone ? '@' : name.slice(0, -zone.length - 1)) : name);
  const rec = (id: SendingRecord['id'], name: string, value: string, ok: boolean, found: string | null, replace: boolean): SendingRecord =>
    ({ id, type: 'TXT', name, host: short(name), value, ok, found, replace });
  const records = [
    rec('spf', domain, spfWith(spf, ip), spf.length === 1 && hasIp(spf[0], ip), spf.length ? spf.join(' | ') : null, spf.length > 0),
    rec('dkim', dkimName, `v=DKIM1; k=rsa; p=${key.publicKey}`, !!published && published.replace(/\s/g, '').includes(`p=${key.publicKey}`), published, !!published),
    rec('dmarc', dmarcName, policy ?? (elsewhere ? 'v=DMARC1; p=none' : 'v=DMARC1; p=quarantine'), !!policy, policy, false),
  ];
  const wildcard = zone && zone !== domain ? await wildcardCover(network(), domain, zone, [...root, ...dkim, ...dmarc], served.includes(domain)) : null;
  return { domain, zone, records, ready: wildcard !== 'lost' && records.every((r) => r.ok), wildcard };
}

/**
 * Whether the owner of a domain allowed this customer to send for it: only they can publish the customer's key. An SPF
 * record is no proof: it names the server, which every customer shares.
 */
export async function sendingAllowed(q: Queryable, appKey: Buffer, domain: string, clientId: number): Promise<boolean> {
  const key = await signingKey(q, appKey, domain, clientId);
  return (await txt(`${key.selector}._domainkey.${domain}`)).some((r) => r.replace(/\s/g, '').includes(`p=${key.publicKey}`));
}

/** Publishes the missing records in a zone the panel manages, replacing an SPF record or a former key. */
export async function publishSendingDns(provider: DnsProvider, zone: DnsZone, dns: SendingDns, ip: string, served: string[] = []): Promise<number> {
  // First of all the address of the domain itself, when it only has the one of a wildcard record.
  await keepWildcard(provider, zone, { type: 'TXT', name: dns.domain }, { served, ...(served.includes(dns.domain) ? { repair: dns.domain } : {}) });
  const existing = (await provider.listRecords(zone)).filter((r) => r.type === 'TXT');
  const bare = (s: string) => s.replace(/^"|"$/g, '').replace(/"\s+"/g, '');
  const same = { spf: /^v=spf1(\s|$)/i, dkim: /p=/, dmarc: /^v=dmarc1/i };
  let n = 0;
  for (const r of dns.records.filter((x) => !x.ok)) {
    const old = existing.filter((x) => x.name.toLowerCase().replace(/\.$/, '') === r.name && same[r.id].test(bare(x.content)));
    const input = { type: 'TXT' as const, name: r.name, content: r.id === 'spf' ? spfWith(old.map((x) => bare(x.content)), ip) : r.value, ttl: 3600, priority: null, proxied: null };
    if (old.length) { await provider.updateRecord(zone, old[0].id, input); for (const x of old.slice(1)) await provider.deleteRecord(zone, x.id); }
    else await addRecord(provider, zone, input, { served });
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- can this server send?
export interface DirectCheck {
  checked_at: string; ip: string | null;
  /** open: a large mail provider answered on port 25. blocked: none did, although their names resolve. */
  port25: 'open' | 'blocked' | 'unknown';
  /** Checks in a row without an answer: one bad moment of the network does not make a closed port. */
  misses?: number;
  /** Reverse DNS of the address; ok when that name leads back to it. */
  ptr: { name: string | null; ok: boolean };
  helo: string | null;
  dns: SendingDns | null;
}
const PROBES = ['gmail.com', 'outlook.com', 'yahoo.com', 'icloud.com'];

/** Waits for the greeting of a mail server, says nothing and leaves. */
const greets = (host: string, port: number, timeoutMs = 8000) => new Promise<boolean>((resolve) => {
  const s = connect({ host, port, family: 4 });
  const end = (ok: boolean) => { clearTimeout(timer); s.destroy(); resolve(ok); };
  const timer = setTimeout(() => end(false), timeoutMs);
  s.once('data', (d) => end(/^[245]\d\d/.test(d.toString('latin1'))));
  s.once('error', () => end(false)); s.once('close', () => end(false));
});

async function checkPort(): Promise<DirectCheck['port25']> {
  const results = await Promise.all(PROBES.map(async (d) => {
    try { const h = (await targets(d))[0]; return h ? await greets(h.ip, network().port) : null; } catch { return null; }
  }));
  return results.some((r) => r === true) ? 'open' : results.some((r) => r === false) ? 'blocked' : 'unknown';
}

/** Looks at everything that decides whether a message sent from here is accepted, and remembers it. */
export async function runDirectCheck(q: Queryable, cfg: DirectCfg, fallbackIp: string | null = null): Promise<DirectCheck> {
  const s = await directSettings(q);
  const [seen, now, last] = await Promise.all([network().publicIp(), checkPort(), lastDirectCheck(q)]);
  const misses = now === 'blocked' ? (last?.misses ?? 0) + 1 : 0;
  const worked = last?.port25 === 'open' || (last?.port25 === 'unknown' && !!last.misses);
  const port25 = now === 'blocked' && worked && misses < 3 ? 'unknown' : now;
  const ip = seen ?? (fallbackIp && isIP(fallbackIp) === 4 ? fallbackIp : null);
  let ptr: DirectCheck['ptr'] = { name: null, ok: false };
  if (ip) {
    for (const name of (await network().reverse(ip).catch(() => [] as string[])).map((n) => n.toLowerCase().replace(/\.$/, ''))) {
      const ok = HOST.test(name) && (await network().resolve4(name).catch(() => [] as string[])).includes(ip);
      if (!ptr.name || ok) ptr = { name, ok };
      if (ok) break;
    }
  }
  const from = directSender(cfg, s);
  const check: DirectCheck = {
    checked_at: new Date().toISOString(), ip, port25, misses, ptr, helo: s.helo || (ptr.ok ? ptr.name : null) || panelHost(cfg),
    dns: from && ip ? await sendingDns(q, cfg.appKey, from.domain, ip, null, await servedNames(q, cfg.publicUrl)).catch(() => null) : null,
  };
  await writeMeta(q, CHECK_KEY, check);
  return check;
}
export const lastDirectCheck = async (q: Queryable): Promise<DirectCheck | null> => readMeta(q, CHECK_KEY);

/** Whether mail can leave: a sender address, and a port 25 that is not known to be closed. */
export async function directReady(q: Queryable, cfg: DirectCfg): Promise<{ ok: boolean; reason: 'port' | 'sender' | null }> {
  if ((await lastDirectCheck(q))?.port25 === 'blocked') return { ok: false, reason: 'port' };
  if (!directSender(cfg, await directSettings(q))) return { ok: false, reason: 'sender' };
  return { ok: true, reason: null };
}

let checking = false;
/** Keeps the check fresh: every hour while something is missing (sooner when the port stopped answering), else once a day. */
async function refreshCheck(q: Queryable, cfg: DirectCfg, fallbackIp: string | null) {
  const c = await lastDirectCheck(q);
  const every = !c ? 0 : c.port25 === 'unknown' && c.misses ? 120_000 : c.port25 === 'open' && c.dns?.ready ? 24 * 3600_000 : 3600_000;
  if (checking || (c && Date.now() - Date.parse(c.checked_at) < every)) return;
  checking = true;
  try { await runDirectCheck(q, cfg, fallbackIp); } finally { checking = false; }
}

// ---------------------------------------------------------------- queue
const MB = 1024 * 1024, CHUNK = 256 * 1024;

export async function signMessage(q: Queryable, cfg: DirectCfg, raw: Buffer, m: { sender: string; signAs: string; clientId: number | null }): Promise<{ parts: Buffer[]; size: number; eightBit: boolean }> {
  const p = prepareMessage(raw, m.sender);
  // A customer's site beside the panel's domain does not write as the panel.
  if (m.clientId !== null && p.shown.includes(directSender(cfg, await directSettings(q))?.address.toLowerCase() ?? ' ')) throw new MessageRefused(t('Sender not allowed: this address belongs to the hosting team or to another customer'));
  const key = await signingKey(q, cfg.appKey, m.signAs, m.clientId);
  const head = Buffer.from(`${dkimHeader(p, { domain: m.signAs, selector: key.selector, privatePem: key.privatePem })}${p.head}\r\n`, 'latin1');
  let eightBit = false;
  for (const b of [head, p.body]) for (let i = 0; i < b.length && !eightBit; i++) eightBit = b[i] > 127;
  return { parts: [head, p.body], size: head.length + p.body.length, eightBit };
}

/** A site given to another customer keeps the key its published records name, unless the former one still uses the domain. */
export const moveSigningKeys = (q: Queryable, siteId: number, from: number, to: number) => q.query(
  `UPDATE mail_signing_keys k SET client_id=$3 WHERE k.client_id=$2
      AND EXISTS (SELECT 1 FROM environments e WHERE e.site_id=$1 AND e.domains ? k.domain)
      AND NOT EXISTS (SELECT 1 FROM environments e JOIN sites s ON s.id=e.site_id, jsonb_array_elements_text(e.domains) d WHERE s.client_id=$2 AND s.id<>$1 AND (d=k.domain OR d LIKE '%.' || k.domain))
      AND NOT EXISTS (SELECT 1 FROM mail_domains m WHERE m.domain=k.domain) AND NOT EXISTS (SELECT 1 FROM mail_signing_keys o WHERE o.domain=k.domain AND o.client_id=$3)`, [siteId, from, to]);

/** The queue has no room for this message now, or never will (`forever`). */
export class NoRoom extends Error { constructor(message: string, readonly forever = false) { super(message); } }

/**
 * Opens a message in the queue: its recipients wait for its content (fillMessage). The id is what the gateway gives
 * back with the content, once. `secure`: only sent over an encrypted connection (the panel's links and codes).
 * A site's message takes its room at once (`size`), so that many at the same time cannot pass the limits.
 */
export async function openMessage(db: Db, m: { environmentId?: number | null; logId?: number | null; sender: string; signAs: string; recipients: string[]; secure?: boolean; size?: number; expiresAt?: Date }): Promise<number> {
  const s = await directSettings(db);
  // The domain as DNS and the mail servers write it: answers are matched to recipients by address.
  const recipients = [...new Set(m.recipients.map((r) => r.trim()).filter((r) => r.lastIndexOf('@') > 0).map((r) => {
    const at = r.lastIndexOf('@');
    return `${r.slice(0, at)}@${domainToASCII(r.slice(at + 1)) || r.slice(at + 1).toLowerCase()}`;
  }))];
  return db.tx(async (q) => {
    const size = m.size ?? 0;
    if (m.environmentId) {
      if (size > s.max_mb * MB) throw new NoRoom(t('Message too large: {max} MB at most', { max: s.max_mb }), true);
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('navirack_mail_queue'))`);
      const used = (await q.query(`SELECT COALESCE(sum(size_bytes),0)::bigint AS total, COALESCE(sum(size_bytes) FILTER (WHERE environment_id=$1),0)::bigint AS site
          FROM mail_queue WHERE stored AND environment_id IS NOT NULL AND (filled_at IS NOT NULL OR created_at > now() - interval '15 minutes')`, [m.environmentId])).rows[0];
      if (Number(used.site) + size > s.site_mb * MB || Number(used.total) + size > s.total_mb * MB) throw new NoRoom(t('Too many e-mails are waiting to be delivered: try again later'));
    }
    const id = Number((await q.query(`INSERT INTO mail_queue (environment_id, mail_log_id, sender, sign_as, secure, size_bytes, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6, COALESCE($7::timestamptz, now() + ($8 || ' hours')::interval)) RETURNING id`,
      [m.environmentId ?? null, m.logId ?? null, m.sender, m.signAs, m.secure ?? false, size, m.expiresAt?.toISOString() ?? null, String(s.retry_hours)])).rows[0].id);
    await q.query(`INSERT INTO mail_queue_recipients (queue_id, address, domain) SELECT $1, a, substring(a from '[^@]*$') FROM unnest($2::text[]) a`, [id, recipients]);
    return id;
  });
}
/**
 * Gives an opened message its content and lets it go. False when it was already given, or opened too long ago. Throws
 * MessageRefused (and forgets the message) when its headers show another sender than the one that was checked.
 */
export async function fillMessage(db: Db, cfg: DirectCfg, id: number, raw: Buffer): Promise<boolean> {
  const m = (await db.query(`SELECT m.sender, m.sign_as, m.environment_id, m.size_bytes, m.mail_log_id, s.client_id FROM mail_queue m LEFT JOIN environments e ON e.id=m.environment_id LEFT JOIN sites s ON s.id=e.site_id
      WHERE m.id=$1 AND m.filled_at IS NULL AND m.created_at > now() - interval '15 minutes'`, [id])).rows[0];
  if (!m) return false;
  let signed: Awaited<ReturnType<typeof signMessage>>;
  try {
    // The room was given for the size announced.
    if (m.environment_id && raw.length > Number(m.size_bytes) + 1024) throw new MessageRefused('larger than announced');
    signed = await signMessage(db, cfg, raw, { sender: m.sender, signAs: m.sign_as, clientId: m.client_id ?? null });
  } catch (e) {
    if (e instanceof MessageRefused) {
      await db.query(`DELETE FROM mail_queue WHERE id=$1`, [id]);
      if (m.mail_log_id) await db.query(`UPDATE mail_log SET action='reject', reason=$2 WHERE id=$1`, [m.mail_log_id, e.message]);
    }
    throw e;
  }
  return db.tx(async (q) => {
    if (!(await q.query(`UPDATE mail_queue SET size_bytes=$2, eight_bit=$3, filled_at=now() WHERE id=$1 AND filled_at IS NULL RETURNING id`, [id, signed.size, signed.eightBit])).rows.length) return false;
    let seq = 0;
    for (const part of signed.parts) for (let at = 0; at < part.length; at += CHUNK) await q.query(`INSERT INTO mail_queue_chunks (queue_id, seq, data) VALUES ($1,$2,$3)`, [id, seq++, part.subarray(at, at + CHUNK)]);
    await q.query(`UPDATE mail_queue SET chunks=$2 WHERE id=$1`, [id, seq]);
    await q.query(`UPDATE mail_queue_recipients SET status='queued', next_at=now() WHERE queue_id=$1 AND status='waiting'`, [id]);
    await dropContents(q, id); // removed from the queue while it was being received
    return true;
  });
}

/** The content of a queued message, a piece at a time. Fails rather than end early: half a message must not leave. */
async function* contentOf(q: Queryable, id: number, chunks: number) {
  for (let seq = 0; seq < chunks; seq++) {
    const row = (await q.query(`SELECT data FROM mail_queue_chunks WHERE queue_id=$1 AND seq=$2`, [id, seq])).rows[0];
    if (!row) throw new Error('content missing');
    yield Buffer.from(row.data);
  }
}

/** Removes the content of messages nobody waits for any more (one of them, or all). */
async function dropContents(q: Queryable, id: number | null = null) {
  const done = (await q.query(`UPDATE mail_queue m SET stored=FALSE WHERE stored AND filled_at IS NOT NULL AND ($1::bigint IS NULL OR id=$1)
      AND NOT EXISTS (SELECT 1 FROM mail_queue_recipients r WHERE r.queue_id=m.id AND (r.status IN ('queued','waiting') OR r.leased_until > now())) RETURNING id`, [id])).rows.map((r: any) => r.id);
  if (done.length) await q.query(`DELETE FROM mail_queue_chunks WHERE queue_id = ANY($1::bigint[])`, [done]);
}

/** Gives up what waited too long: a code that expired, a site blocked for days, a backup put back. */
async function expireMail(q: Queryable) {
  const gone = (await q.query(`UPDATE mail_queue_recipients r SET status='failed', done_at=now(), error=COALESCE(r.error, $1) FROM mail_queue m
      WHERE m.id=r.queue_id AND r.status='queued' AND r.next_at <= now() AND m.expires_at < now() RETURNING r.id`, [t('Waited too long: not sent')])).rows.length;
  if (gone) await dropContents(q);
}

/** Forgets what a site still has waiting. A delivery at work goes to its end. */
export async function clearMailQueue(q: Queryable, environmentId: number): Promise<number> {
  const n = (await q.query(`UPDATE mail_queue_recipients r SET status='failed', done_at=now(), error=$2 FROM mail_queue m
      WHERE m.id=r.queue_id AND m.environment_id=$1 AND r.status IN ('queued','waiting') RETURNING r.id`, [environmentId, t('Removed from the queue')])).rows.length;
  await dropContents(q);
  return n;
}

export async function purgeMailQueue(q: Queryable, now = new Date()) {
  await q.query(`DELETE FROM mail_queue WHERE created_at < $1::timestamptz - interval '30 days' OR (filled_at IS NULL AND created_at < $1::timestamptz - interval '1 hour')`, [now.toISOString()]);
  await dropContents(q);
}

// ---------------------------------------------------------------- delivery
class Undeliverable extends Error {}

/** The addresses to try in one round, and how long looking for them may take. */
const MAX_HOSTS = 6, LOOKUP_MS = 30_000;
/** Mail servers of a domain, best first, one public IPv4 address each time (that is what SPF and reverse DNS name). */
async function targets(domain: string): Promise<{ name: string; ip: string }[]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(t('timed out'))), LOOKUP_MS); });
  try { return await Promise.race([lookUp(domain), late]); } finally { clearTimeout(timer); }
}
async function lookUp(domain: string): Promise<{ name: string; ip: string }[]> {
  const n = network();
  let mx: { exchange: string; priority: number }[] = [];
  try { mx = await n.resolveMx(domain); } catch (e) { if (!noRecord(e)) throw e; }
  // A single empty exchange says that the domain takes no mail (RFC 7505).
  if (mx.length === 1 && mx[0].exchange.replace(/\.$/, '') === '') throw new Undeliverable(t('{domain} does not accept e-mail', { domain }));
  const names = mx.length ? mx.sort((a, b) => a.priority - b.priority || Math.random() - 0.5).map((m) => m.exchange.replace(/\.$/, '')) : [domain];
  const out: { name: string; ip: string }[] = [];
  let unanswered: unknown = null;
  for (const name of names.slice(0, MAX_HOSTS)) {
    if (out.length >= MAX_HOSTS) break;
    try { for (const ip of await n.resolve4(name)) if (n.allowPrivate || !isPrivateAddress(ip)) out.push({ name, ip }); } catch (e) { if (!noRecord(e)) unanswered = e; }
  }
  if (!out.length) {
    if (unanswered) throw unanswered;
    throw new Undeliverable(t('No mail server found for {domain}: check the address', { domain }));
  }
  return out.slice(0, MAX_HOSTS);
}

export interface Outcome { address: string; status: 'sent' | 'later' | 'failed'; error?: string; server?: string }
type SmtpFailure = Error & { code?: string; command?: string; responseCode?: number; response?: string; recipient?: string; rejectedErrors?: SmtpFailure[] };
const says = (e: SmtpFailure) => (e.response || e.message || 'error').replace(/[\s\x00-\x1f\x7f]+/g, ' ').slice(0, 500);

/** How long one conversation may last: three minutes, and more for a large message. */
const patience = (size: number, quick = false) => quick ? 20_000 : 180_000 + size / 50;
/** After that, the other servers of the domain are left for the next attempt. */
const ROUND_MS = 300_000;

export interface Content { size: number; eightBit: boolean; open(): AsyncIterable<Buffer> }
async function handOver(o: { host: { name: string; ip: string }; helo: string | null; sender: string; to: string[]; content: Content; tls: 'required' | 'offered' | 'off'; quick?: boolean }) {
  const nm = await import('nodemailer');
  const tr = nm.default.createTransport({
    host: o.host.ip, port: network().port, secure: false, name: o.helo ?? undefined,
    requireTLS: o.tls === 'required', ignoreTLS: o.tls === 'off',
    // Between mail servers, certificates are often not valid for the name: encryption without proof beats none.
    tls: { servername: o.host.name, rejectUnauthorized: false, minVersion: 'TLSv1.2' },
    connectionTimeout: 30_000, greetingTimeout: 45_000, socketTimeout: 90_000,
  } as object);
  // A server that answers a little at a time would never reach the timeouts above.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => { tr.close(); rej(Object.assign(new Error(t('timed out')), { code: 'ETIMEDOUT' })); }, patience(o.content.size, o.quick)); });
  const raw = Readable.from(o.content.open(), { objectMode: false });
  try {
    return await Promise.race([tr.sendMail({ envelope: { from: o.sender, to: o.to, ...(o.content.eightBit ? { use8BitMime: true } : {}) } as object, raw } as object), deadline]) as { response?: string; rejectedErrors?: SmtpFailure[] };
  } finally { clearTimeout(timer); tr.close(); raw.destroy(); }
}

/**
 * Hands one message to the mail server of one domain. Every recipient gets an answer. `quick`: a code that expires soon
 * does not wait for a slow server, it tries again a minute later and leaves the lane to the other codes.
 */
export async function deliver(m: { domain: string; sender: string; to: string[]; content: Content; helo: string | null; secure: boolean; quick?: boolean }): Promise<Outcome[]> {
  const all = (status: Outcome['status'], error: string, server?: string): Outcome[] => m.to.map((address) => ({ address, status, error, server }));
  let hosts: { name: string; ip: string }[];
  try { hosts = await targets(m.domain); } catch (e) {
    return e instanceof Undeliverable ? all('failed', e.message) : all('later', t('DNS of {domain} does not answer: {error}', { domain: m.domain, error: (e as Error).message }));
  }
  let last: { error: string; server: string } = { error: '', server: '' };
  const began = Date.now();
  for (const host of m.quick ? hosts.slice(0, 2) : hosts) {
    if (Date.now() - began > ROUND_MS) break;
    for (const tls of m.secure ? ['required'] as const : ['offered', 'off'] as const) {
      try {
        const r = await handOver({ host, helo: m.helo, sender: m.sender, to: m.to, content: m.content, tls, quick: m.quick });
        const refused = new Map((r.rejectedErrors ?? []).map((e) => [e.recipient ?? '', e]));
        return m.to.map((address) => {
          const e = refused.get(address);
          return e ? { address, status: (e.responseCode ?? 0) >= 500 ? 'failed' : 'later', error: says(e), server: host.name } : { address, status: 'sent', server: host.name };
        });
      } catch (x) {
        const e = x as SmtpFailure;
        last = { error: says(e), server: host.name };
        if (e.code === 'ETLS' && tls === 'offered') continue; // broken encryption on their side: once more without
        if (e.rejectedErrors?.length) {
          const by = new Map(e.rejectedErrors.map((r) => [r.recipient ?? '', r]));
          return m.to.map((address) => { const r = by.get(address) ?? e; return { address, status: (r.responseCode ?? 0) >= 500 ? 'failed' : 'later', error: says(r), server: host.name }; });
        }
        // A clear answer about the message ends the round; a server that is absent or busy leaves the next one its chance.
        if ((e.code === 'EENVELOPE' || e.code === 'EMESSAGE') && e.responseCode) return all(e.responseCode >= 500 ? 'failed' : 'later', last.error, host.name);
        // Cut off after the content was sent: it may have been taken, another server would deliver it twice.
        if (e.command === 'DATA' && !e.responseCode) return all('later', last.error, host.name);
        break;
      }
    }
  }
  return all('later', last.error, last.server);
}

const BACKOFF_MIN = [1, 5, 15, 30, 60, 120, 240];
type Claimed = { id: number; queue_id: number; address: string; domain: string; attempts: number; environment_id: number | null; client_id: number | null };
/** The panel's own mail (codes, alerts) has its lanes: no site can make it wait. */
type Pool = 'panel' | 'sites';
const PANEL_LANES = 4;
const lanes: Record<Pool, Set<Promise<void>>> = { panel: new Set(), sites: new Set() };
/** Conversations open: per receiving domain in each pool, and per site and customer in the sites' lanes. */
const talking: Record<Pool, Map<string, number>> = { panel: new Map(), sites: new Map() };
const sending = new Map<number, number>(), sendingFor = new Map<number, number>();
/** One customer, whatever their number of sites, leaves lanes to the others. */
const perCustomer = (s: DirectSettings) => Math.max(s.per_site, Math.ceil(s.parallel / 2));
const count = <K>(m: Map<K, number>, k: K, by: number) => { const n = (m.get(k) ?? 0) + by; if (n > 0) m.set(k, n); else m.delete(k); };
const full = <K>(m: Map<K, number>, max: number) => [...m].filter(([, n]) => n >= max).map(([k]) => k);
let claiming: Promise<unknown> = Promise.resolve();

const tally = (pool: Pool, r: Claimed, by: 1 | -1) => {
  count(talking[pool], r.domain, by);
  if (pool === 'sites') { count(sending, r.environment_id!, by); count(sendingFor, r.client_id!, by); }
};

/**
 * Takes the next message due, for one domain; none when nothing is left. One claim at a time in this process. The mail
 * of a site that is blocked, switched off or suspended waits (and is given up at its term). For the panel, one
 * conversation per receiving domain, first tries before others, what expires first (the codes) first, and a lane that only they may use.
 */
function claim(q: Queryable, pool: Pool, s: DirectSettings): Promise<Claimed[]> {
  const run = claiming.then(async () => {
    const next = pool === 'panel'
      ? `SELECT r.queue_id, r.domain, m.environment_id, NULL::int AS client_id FROM mail_queue_recipients r JOIN mail_queue m ON m.id=r.queue_id
          WHERE r.status='queued' AND r.next_at <= now() AND m.environment_id IS NULL AND NOT (r.domain = ANY($1::text[]))
            AND ($2::boolean OR m.expires_at < m.created_at + interval '1 hour') ORDER BY r.attempts > 0, m.expires_at, r.next_at, r.id LIMIT 1`
      : `SELECT r.queue_id, r.domain, m.environment_id, i.client_id FROM mail_queue_recipients r JOIN mail_queue m ON m.id=r.queue_id JOIN mail_accounts a ON a.environment_id=m.environment_id
            JOIN environments e ON e.id=m.environment_id JOIN sites i ON i.id=e.site_id JOIN clients c ON c.id=i.client_id
          WHERE r.status='queued' AND r.next_at <= now() AND a.status='active' AND a.mode='deliver' AND c.status='active'
            AND NOT (r.domain = ANY($1::text[])) AND NOT (m.environment_id = ANY($2::int[])) AND NOT (i.client_id = ANY($3::int[])) ORDER BY r.next_at, r.id LIMIT 1`;
    // The lease outlasts the longest delivery; a panel stopped halfway leaves the message to the next one.
    const rows: Claimed[] = (await q.query(
      `UPDATE mail_queue_recipients u SET next_at = now() + interval '30 minutes', leased_until = now() + interval '30 minutes', attempts = attempts + 1 FROM (
         SELECT r.id, d.environment_id, d.client_id FROM mail_queue_recipients r JOIN (${next}) d ON d.queue_id=r.queue_id AND d.domain=r.domain
          WHERE r.status='queued' AND r.next_at <= now() ORDER BY r.id LIMIT 50 FOR UPDATE OF r SKIP LOCKED) x WHERE x.id=u.id
       RETURNING u.id, u.queue_id, u.address, u.domain, u.attempts, x.environment_id, x.client_id`,
      pool === 'panel' ? [full(talking.panel, 1), [...talking.panel.values()].reduce((a, b) => a + b, 0) < PANEL_LANES - 1] : [full(talking.sites, s.per_domain), full(sending, s.per_site), full(sendingFor, perCustomer(s))])).rows;
    if (rows.length) tally(pool, rows[0], 1);
    return rows;
  });
  claiming = run.catch(() => undefined);
  return run;
}

async function lane(db: Db, pool: Pool, s: DirectSettings, helo: string | null, stopped: () => boolean) {
  while (!stopped()) {
    const rows = await claim(db, pool, s);
    if (!rows.length) return;
    const { domain, queue_id } = rows[0];
    try {
      const m = (await db.query(`SELECT sender, secure, size_bytes, chunks, eight_bit, stored, expires_at < now() + interval '1 minute' AS last, expires_at < created_at + interval '1 hour' AS quick,
          (SELECT count(*)::int FROM mail_queue_chunks c WHERE c.queue_id=mail_queue.id) AS kept FROM mail_queue WHERE id=$1`, [queue_id])).rows[0];
      if (!m) continue;
      const content: Content = { size: Number(m.size_bytes), eightBit: m.eight_bit, open: () => contentOf(db, queue_id, m.chunks) };
      // A backup of the panel holds the queue without the contents: those messages may have left since.
      const results: Outcome[] = !m.stored || !m.chunks || m.kept !== m.chunks ? rows.map((r) => ({ address: r.address, status: 'failed', error: t('Its content is no longer here: not sent') }))
        : await deliver({ domain, sender: m.sender, to: rows.map((r) => r.address), content, helo, secure: m.secure, quick: m.quick });
      for (const [i, r] of results.entries()) {
        const status = r.status === 'later' ? (m.last ? 'failed' : 'queued') : r.status;
        // Removed from the queue meanwhile: not tried again, but what did leave is said.
        await db.query(`UPDATE mail_queue_recipients SET status = CASE WHEN status='failed' AND $2::text='queued' THEN 'failed' ELSE $2::text END, error=$3, server=$4, leased_until=NULL,
            next_at = now() + ($5 || ' minutes')::interval, done_at = CASE WHEN $2::text='queued' THEN done_at ELSE now() END WHERE id=$1`,
          [rows[i].id, status, r.error ?? null, r.server ?? null, String(BACKOFF_MIN[Math.min(rows[i].attempts - 1, BACKOFF_MIN.length - 1)])]);
      }
      await dropContents(db, queue_id);
    } finally { tally(pool, rows[0], -1); }
  }
}

/**
 * Sends what is due, several messages at once; resolves when the lanes at work are done. Called again meanwhile, it
 * opens the lanes that are free: a slow server never holds the others' mail.
 */
export async function drainMailQueue(db: Db, cfg: DirectCfg, stopped: () => boolean = () => false): Promise<void> {
  if (!stopped()) {
    await expireMail(db);
    const due = (await db.query(`SELECT bool_or(m.environment_id IS NULL) AS panel, bool_or(m.environment_id IS NOT NULL) AS sites
        FROM mail_queue_recipients r JOIN mail_queue m ON m.id=r.queue_id WHERE r.status='queued' AND r.next_at <= now()`)).rows[0];
    if (due.panel || due.sites) {
      const s = await directSettings(db);
      const helo = s.helo || (await lastDirectCheck(db))?.helo || panelHost(cfg);
      for (const [pool, max] of [['panel', due.panel ? PANEL_LANES : 0], ['sites', due.sites && !s.paused ? s.parallel : 0]] as const) {
        while (lanes[pool].size < max) {
          const p: Promise<void> = lane(db, pool, s, helo, stopped).catch((e) => console.error('mail queue error', (e as Error).message)).finally(() => lanes[pool].delete(p));
          lanes[pool].add(p);
        }
      }
    }
  }
  await directMailIdle();
}

/** Resolves when the deliveries at work are over (before the panel stops: a delivery cut short waits for its lease). */
export const directMailIdle = () => Promise.all([...lanes.panel, ...lanes.sites]);

/** Called by the worker every few seconds; returns at once. */
export function kickDirectMail(db: Db, cfg: DirectCfg, fallbackIp: string | null, inUse: boolean, stopped: () => boolean) {
  // What is already queued leaves even after a relay was chosen.
  void drainMailQueue(db, cfg, stopped).catch((e) => console.error('mail queue error', (e as Error).message));
  if (inUse) void refreshCheck(db, cfg, fallbackIp).catch((e) => console.error('mail check error', (e as Error).message));
}

/** What to do about a refusal, in plain words, for the answers seen most often. */
export function refusalHint(error: string | null): string | null {
  const e = (error ?? '').toLowerCase();
  if (/5\.7\.2[67]|unauthenticated|spf|dkim|dmarc/.test(e)) return t('The recipient wants proof that the mail comes from you: publish the SPF and DKIM records.');
  if (/5\.7\.25|ptr|reverse dns|rdns/.test(e)) return t('The recipient wants a reverse DNS name for this server: set it at your hosting provider.');
  if (/spamhaus|blocklist|blacklist|block list|reputation|5\.7\.1.*(ip|spam)|listed/.test(e)) return t('The address of this server has a bad reputation with this recipient: use an SMTP provider, or ask your hosting provider for another address.');
  if (/etimedout|timed out|timeout|econnrefused/.test(e)) return t('The recipient\'s mail server cannot be reached. If this happens with every address, port 25 is probably closed by your hosting provider.');
  if (/5\.1\.1|user unknown|no such user|does not exist/.test(e)) return t('This address does not exist.');
  if (/5\.3\.4|too big|too large|exceeds? .*size/.test(e)) return t('The message is too large for this recipient.');
  return null;
}

/** Messages of the last days: numbers, and the latest refusals. */
export async function queueSummary(q: Queryable) {
  const n = (await q.query(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='sent' AND done_at > now() - interval '7 days')::int AS sent,
      count(*) FILTER (WHERE status='failed' AND done_at > now() - interval '7 days')::int AS failed FROM mail_queue_recipients`)).rows[0];
  // The panel's own mail only: the recipients of a site's mail are shown in that site.
  const problems = (await q.query(`SELECT r.address, r.status, r.error, r.server, COALESCE(r.done_at, m.filled_at) AS at FROM mail_queue_recipients r JOIN mail_queue m ON m.id=r.queue_id
      WHERE m.environment_id IS NULL AND r.error IS NOT NULL AND r.status IN ('queued','failed') ORDER BY r.id DESC LIMIT 5`)).rows;
  // Which sites have the most waiting. Of a private customer, the team only knows the account.
  const sites = (await q.query(`SELECT m.environment_id, c.name AS client, CASE WHEN c.private THEN NULL ELSE s.name END AS site, CASE WHEN c.private THEN NULL ELSE e.name END AS environment,
        count(*)::int AS waiting, a.status='blocked' OR a.mode<>'deliver' OR c.status<>'active' AS held
      FROM mail_queue_recipients r JOIN mail_queue m ON m.id=r.queue_id JOIN environments e ON e.id=m.environment_id JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id
        JOIN mail_accounts a ON a.environment_id=e.id WHERE r.status='queued' GROUP BY m.environment_id, c.name, c.private, c.status, s.name, e.name, a.status, a.mode ORDER BY waiting DESC LIMIT 10`)).rows;
  return { ...n, sites, problems: problems.map((p: any) => ({ ...p, hint: refusalHint(p.error) })) };
}
