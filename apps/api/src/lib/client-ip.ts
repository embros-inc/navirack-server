/**
 * Who the client is (req.ip), behind the proxies the panel may sit behind.
 *
 * - Trusted proxies (NAVIRACK_TRUST_PROXY + private ranges, lib/core.ts) may say who the client is in X-Forwarded-For.
 * - Never the Docker network's gateway: Docker's userland proxy (docker-proxy) hands IPv6 clients, and hairpin
 *   connections, to the container from the gateway address (172.x.0.1). Trusted, it would let any IPv6 client pick its
 *   address with an X-Forwarded-For header and dodge the per-address limits and bans. A gateway listed explicitly in
 *   NAVIRACK_TRUST_PROXY (a proxy on the host itself, published on 127.0.0.1) stays trusted.
 * - Cloudflare: behind its proxy every visitor shares Cloudflare's addresses, so a ban would hit nobody (they are
 *   protected) and the limits would hit everyone. When the address the trusted chain ends on is one of Cloudflare's
 *   ranges, the client is the CF-Connecting-IP header Cloudflare sets. The header is believed only then: a visitor
 *   reaching the server directly cannot pick an address with it.
 */
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { NetworkSet, parseNetwork } from './networks.js';

// Cloudflare's proxy ranges (https://www.cloudflare.com/ips/, checked 2026-12-20).
export const CLOUDFLARE_RANGES = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
  '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

/** Normalises an address (IPv4-mapped IPv6 → IPv4, lower case, no zone); null when it is not an address. */
export function normalizeAddress(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v = ip.trim().toLowerCase().replace(/%.*$/, '').replace(/^\[|\]$/g, '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  return isIP(v) ? v : null;
}

export function networkSet(list: string[]): NetworkSet {
  const s = new NetworkSet();
  for (const n of list) { const x = parseNetwork(n); if (x) s.add(x.address, x.prefix, x.family); }
  return s;
}
const cloudflare = networkSet(CLOUDFLARE_RANGES);
export const isCloudflare = (ip: string | null | undefined) => { const a = normalizeAddress(ip); return !!a && cloudflare.has(a); };

/**
 * The gateways of the container's networks: the default route, and the first address of each IPv4 network
 * (Docker gives the gateway .1 unless told otherwise). Empty outside a container that has them.
 */
export function dockerGateways(read: (p: string) => string = (p) => readFileSync(p, 'utf8'), ifaces = networkInterfaces()): string[] {
  const out = new Set<string>();
  try {
    for (const line of read('/proc/net/route').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 3 || f[1] !== '00000000' || f[2] === '00000000') continue;
      const n = parseInt(f[2], 16);
      out.add([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.'));
    }
  } catch { /* not Linux */ }
  for (const list of Object.values(ifaces)) {
    for (const i of list ?? []) {
      if (i.internal || i.family !== 'IPv4' || !i.cidr) continue;
      const [addr, bits] = i.cidr.split('/');
      const prefix = Number(bits);
      if (prefix < 8 || prefix > 30) continue;
      const n = addr.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;
      const first = ((n & (prefix === 0 ? 0 : (~0 << (32 - prefix)))) >>> 0) + 1;
      const ip = [first >>> 24, (first >>> 16) & 255, (first >>> 8) & 255, first & 255].join('.');
      if (ip !== addr) out.add(ip);
    }
  }
  return [...out];
}

export interface ClientIpPolicy {
  /** Fastify's trustProxy function: (address, hop index) → trusted. */
  trust: (addr: string, i: number) => boolean;
  /** Rewrites X-Forwarded-For in place so that req.ip is the visitor behind Cloudflare. Run before anything reads req.ip. */
  rewrite: (raw: IncomingMessage) => void;
}

/**
 * @param trusted  proxies believed (addresses or ranges), lib/core.ts parseTrustProxy
 * @param explicit the ones the administrator listed (NAVIRACK_TRUST_PROXY): a gateway listed there stays trusted
 * @param gateways addresses never trusted (dockerGateways())
 */
export function clientIpPolicy(trusted: string[], explicit: string[] = [], gateways: string[] = []): ClientIpPolicy {
  const trustedSet = networkSet(trusted);
  const explicitSet = networkSet(explicit);
  const gw = new Set(gateways.map(normalizeAddress).filter((x): x is string => !!x));
  const base = (addr: string) => {
    const a = normalizeAddress(addr);
    if (!a) return false;
    if (gw.has(a) && !explicitSet.has(a)) return false;
    return trustedSet.has(a);
  };
  // Cloudflare connecting straight to the panel (published on a public port): its socket is believed, only to
  // read the CF-Connecting-IP that rewrite() leaves alone in X-Forwarded-For.
  const trust = (addr: string, i: number) => base(addr) || (i === 0 && isCloudflare(addr));
  const rewrite = (raw: IncomingMessage) => {
    const header = raw.headers['x-forwarded-for'];
    const xff = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const sock = raw.socket?.remoteAddress ?? '';
    // Walk from the socket leftwards through the trusted proxies: `hop` is the first address not trusted.
    let hop = sock, used = 0;
    while (base(hop) && used < xff.length) { hop = xff[xff.length - 1 - used]; used++; }
    if (!isCloudflare(hop)) return;
    const visitor = normalizeAddress(String(raw.headers['cf-connecting-ip'] ?? ''));
    // The proxies to the right of Cloudflare stay; Cloudflare's own hop becomes the visitor it names (or stays
    // Cloudflare when the header is missing). Whatever stood left of it came from the visitor: dropped.
    const kept = used > 0 ? xff.slice(xff.length - used + 1) : [];
    const first = visitor ?? (used > 0 ? hop : null);
    const list = first ? [first, ...kept] : kept;
    if (list.length) raw.headers['x-forwarded-for'] = list.join(', ');
    else delete raw.headers['x-forwarded-for'];
  };
  return { trust, rewrite };
}
