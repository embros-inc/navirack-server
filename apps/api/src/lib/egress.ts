/**
 * Allowed network targets (protection against SSRF). Every request the panel makes to an address a user typed
 * (webhooks, notification channels, forges, OAuth client documents, uptime checks of a site's domains, mailbox
 * imports) goes through here:
 *
 * - the host is resolved once, every address it resolves to is checked, and the connection is made to that checked
 *   address (DNS rebinding cannot swap it for an internal one between the check and the request);
 * - private, loopback, link-local, shared (CGNAT), benchmark, multicast and reserved ranges are refused, unless the
 *   platform owner lists the network (an internal Gitea, a company webhook receiver…);
 * - hosts can be refused by name (`*.internal`), and the platform owner can restrict users' addresses to a list of
 *   hosts only;
 * - redirects are never followed, and the response is cut at a size limit.
 *
 * The policy lives in navirack_meta `egress`; each panel process reloads it every minute and at once on a change.
 */
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { t } from './i18n.js';

const HOST_PATTERN = /^(\*\.)?(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A network in CIDR form (or a single address), IPv4 or IPv6. */
export function parseNetwork(s: string): { address: string; prefix: number; family: 'ipv4' | 'ipv6' } | null {
  const [addr, p] = s.trim().split('/');
  const v = isIP(addr);
  if (!v) return null;
  const max = v === 4 ? 32 : 128;
  const prefix = p === undefined ? max : Number(p);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (p !== undefined && !/^\d{1,3}$/.test(p))) return null;
  return { address: addr, prefix, family: v === 4 ? 'ipv4' : 'ipv6' };
}

export const egressSchema = z.object({
  // Private networks users' addresses may reach anyway (CIDR or single address).
  allowNetworks: z.array(z.string().trim().refine((s) => !!parseNetwork(s), { message: 'invalid network' })).max(50).default([]),
  // Hosts always refused, by exact name or `*.suffix`.
  denyHosts: z.array(z.string().trim().toLowerCase().regex(HOST_PATTERN)).max(100).default([]),
  // When on, the addresses of customers only go to these hosts (exact name or `*.suffix`).
  allowHostsOnly: z.boolean().default(false),
  allowHosts: z.array(z.string().trim().toLowerCase().regex(HOST_PATTERN)).max(200).default([]),
  // The team's own webhooks and channels may target private networks (on by default: internal tools are common).
  teamPrivate: z.boolean().default(true),
});
export type EgressPolicy = z.infer<typeof egressSchema>;
export const EGRESS_KEY = 'egress';
export const EGRESS_DEFAULTS: EgressPolicy = egressSchema.parse({});

/**
 * A set of networks, one list per family. Node's BlockList checks an IPv4 address against the IPv6 rules too (as
 * ::ffff:a.b.c.d), so a single list holding ::ffff:0:0/96 would match every IPv4 address: the families stay apart.
 */
export class NetworkSet {
  private v4 = new BlockList();
  private v6 = new BlockList();
  add(address: string, prefix: number, family: 'ipv4' | 'ipv6') { (family === 'ipv4' ? this.v4 : this.v6).addSubnet(address, prefix, family); }
  has(ip: string): boolean {
    const v = isIP(ip);
    if (v === 4) return this.v4.check(ip, 'ipv4');
    if (v === 6) return this.v6.check(ip, 'ipv6');
    return false;
  }
}

// Ranges never reached without an explicit allowance. (The documentation ranges 192.0.2.0/24, 198.51.100.0/24,
// 203.0.113.0/24 and 2001:db8::/32 route nowhere: they stay usable as stand-ins for public addresses in tests.)
const BLOCKED = new NetworkSet();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) {
  BLOCKED.add(a, p, 'ipv4');
}
for (const [a, p] of [['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) {
  BLOCKED.add(a, p, 'ipv6');
}

/** True for any address a request from the panel must not reach by default. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (!v) return true; // not an address: refuse
  if (v === 6) {
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (m) return isPrivateAddress(m[1]);
  }
  return BLOCKED.has(ip);
}

const hostMatches = (host: string, pattern: string) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern);

let current: EgressPolicy = EGRESS_DEFAULTS;
let allowed = new NetworkSet();
let loadedAt = 0;

// NAVIRACK_SSRF_ALLOW (1.x): addresses, networks and exact host names allowed by the server's own settings. It still
// applies, on top of the stored policy: an internal forge set up that way goes on working after an update.
let allowedNames = new Set<string>();

/** Replaces the policy of this process. */
export function setEgressPolicy(p: EgressPolicy) {
  current = p;
  allowed = new NetworkSet();
  allowedNames = new Set();
  const fromEnv = (process.env.NAVIRACK_SSRF_ALLOW ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const n of [...p.allowNetworks, ...fromEnv]) {
    const x = parseNetwork(n);
    if (x) allowed.add(x.address, x.prefix, x.family);
    else if (HOST_PATTERN.test(n) && !n.startsWith('*.')) allowedNames.add(n);
  }
  loadedAt = Date.now();
}
export const egressPolicy = () => current;

/** Reads the stored policy (each invalid value falls back to its default) and applies it to this process. */
export async function loadEgressPolicy(db: Queryable): Promise<EgressPolicy> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [EGRESS_KEY])).rows[0]?.value;
  let obj: Record<string, unknown> = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { /* defaults */ }
  const out: Record<string, unknown> = {};
  for (const [k, field] of Object.entries(egressSchema.shape)) {
    const r = (field as z.ZodTypeAny).safeParse(obj[k]);
    out[k] = r.success ? r.data : (field as z.ZodTypeAny).parse(undefined);
  }
  setEgressPolicy(out as EgressPolicy);
  return current;
}
/** Reloads the policy when it is older than a minute (other panel processes may have changed it). */
export async function refreshEgressPolicy(db: Queryable) {
  if (Date.now() - loadedAt > 60_000) await loadEgressPolicy(db);
}

/** Who chose the address: a customer (strictest), the team, or the panel itself (fixed vendor addresses). */
export type EgressScope = 'customer' | 'team';

export class EgressRefused extends Error {
  /** `unresolved`: the name leads nowhere. `policy`: the address exists, and is not one the panel may reach. */
  constructor(message: string, readonly kind: 'policy' | 'unresolved' = 'policy') { super(message); }
}

/** Whether one resolved address may be reached under the policy. */
export function addressAllowed(ip: string, scope: EgressScope, p: EgressPolicy = current): boolean {
  if (!isPrivateAddress(ip)) return true;
  if (scope === 'team' && p.teamPrivate) return true;
  const v = isIP(ip);
  if (!v) return false;
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return allowed.has(m ? m[1] : ip);
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolver: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * Checks a URL and returns the address to connect to. Throws EgressRefused with the reason.
 * `httpsOnly` (default) refuses http://. `ownAddresses` (uptime checks): the platform's servers, private or not; the
 * list of allowed hosts, meant for what customers call, then does not apply.
 */
export async function checkTarget(url: string, opts: { scope: EgressScope; httpsOnly?: boolean; resolver?: Resolver; ownAddresses?: string[] } ): Promise<{ url: URL; address: string; addresses: { address: string; family: 4 | 6 }[] }> {
  let u: URL;
  try { u = new URL(url); } catch { throw new EgressRefused(t('invalid address')); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && opts.httpsOnly === false)) throw new EgressRefused(t('only https:// addresses are accepted'));
  if (u.username || u.password) throw new EgressRefused(t('addresses with a user name or password are refused'));
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const p = current;
  if (p.denyHosts.some((d) => hostMatches(host, d))) throw new EgressRefused(t('this host is refused by the platform'));
  if (opts.scope === 'customer' && p.allowHostsOnly && !opts.ownAddresses && !p.allowHosts.some((d) => hostMatches(host, d))) throw new EgressRefused(t('this host is not in the list of allowed hosts'));
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await (opts.resolver ?? systemResolver)(host).catch(() => []);
  if (!addrs.length) throw new EgressRefused(t('this host cannot be resolved'), 'unresolved');
  // Every address must pass: a name that resolves to one public and one private address is refused.
  if (!allowedNames.has(host) && addrs.some((a) => !opts.ownAddresses?.includes(a.address) && !addressAllowed(a.address, opts.scope, p))) throw new EgressRefused(t('private or local address refused'));
  return { url: u, address: addrs[0].address, addresses: addrs.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 })) };
}

/** Where the time of a request went, in ms: name, connection, encryption, then the wait for the first byte. */
export interface EgressTimings { dns: number; connect: number; tls: number; wait: number }

export interface EgressInit { onTimings?: (t: EgressTimings) => void; method?: string; headers?: Record<string, string>; body?: string | Buffer; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal }

/**
 * fetch() to a checked address, connecting to the addresses that were checked, one after the other (the Host header and TLS name stay the
 * host's). Redirects are returned as is, never followed. The body is cut after `maxBytes` (1 MB by default).
 */
export async function egressFetch(url: string, init: EgressInit & { scope: EgressScope; httpsOnly?: boolean; resolver?: Resolver; ownAddresses?: string[] }): Promise<Response> {
  const began = performance.now();
  const { url: u, addresses } = await checkTarget(url, init);
  const resolved = performance.now();
  let connected = 0, secured = 0; // stay 0 on a connection already open
  const lib = u.protocol === 'https:' ? https : http;
  const timeoutMs = init.timeoutMs ?? 10_000, maxBytes = init.maxBytes ?? 1_000_000;
  return new Promise<Response>((resolve, reject) => {
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`, method: init.method ?? 'GET',
      headers: { ...(init.headers ?? {}), ...(init.body != null ? { 'content-length': String(Buffer.byteLength(init.body)) } : {}) },
      servername: isIP(u.hostname) ? undefined : u.hostname,
      // The connection goes to the checked addresses, whatever the name resolves to now. Answered later, as a real
      // lookup does: a connection that fails at once (no route, no IPv6) would otherwise fail before anything listens
      // to its error, and stop the whole panel.
      lookup: ((_h: string, o: any, cb: any) => setImmediate(() => (o?.all ? cb(null, addresses) : cb(null, addresses[0].address, addresses[0].family)))) as any,
      ...({ autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 2500 } as object),
      timeout: timeoutMs, signal: init.signal,
    }, (res) => {
      if (init.onTimings) {
        const now = performance.now(), c = connected || resolved, s = secured || c;
        init.onTimings({ dns: resolved - began, connect: c - resolved, tls: s - c, wait: now - s });
      }
      // The body as a web stream, cut after maxBytes; cancelling it (or reading it to the end) closes the socket.
      let seen = 0, closed = false;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          res.on('data', (c: Buffer) => {
            if (closed) return;
            seen += c.length;
            if (seen > maxBytes) { closed = true; res.destroy(); ctrl.error(new Error(t('response too large'))); return; }
            ctrl.enqueue(new Uint8Array(c));
            if ((ctrl.desiredSize ?? 1) <= 0) res.pause();
          });
          res.on('end', () => { if (!closed) { closed = true; ctrl.close(); } });
          res.on('error', (e) => { if (!closed) { closed = true; ctrl.error(e); } });
        },
        pull() { res.resume(); },
        cancel() { closed = true; res.destroy(); },
      });
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      const status = res.statusCode ?? 0;
      const nullBody = [101, 204, 205, 304].includes(status) || init.method === 'HEAD';
      if (nullBody) res.resume();
      try {
        resolve(new Response(nullBody ? null : stream, { status: status >= 200 && status <= 599 ? status : 502, headers }));
      } catch (e) { reject(e); }
    });
    req.on('socket', (s) => {
      if (!s.connecting) return;
      s.once('connect', () => { connected = performance.now(); });
      s.once('secureConnect', () => { secured = performance.now(); });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(t('timed out')), { name: 'TimeoutError' })), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('timeout', () => req.destroy(Object.assign(new Error(t('timed out')), { name: 'TimeoutError' })));
    req.on('error', reject);
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

/**
 * Whether a customer may have a server reach this host by other means than the panel's own requests (git clone,
 * ssh-keyscan, archive download, all run by the agent): every address the name resolves to must be allowed. A name
 * that does not resolve now passes (the agent refuses private addresses itself when it connects).
 */
export async function customerHostAllowed(host: string, resolver: Resolver = hostResolver): Promise<boolean> {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (isIP(h)) return addressAllowed(h, 'customer');
  if (allowedNames.has(h)) return true;
  const addrs = await resolver(h).catch(() => []);
  return addrs.every((a) => addressAllowed(a.address, 'customer'));
}
let hostResolver: Resolver = systemResolver;
/** Tests replace the resolver used by customerHostAllowed. */
export function setHostResolver(r: Resolver | null) { hostResolver = r ?? systemResolver; }
