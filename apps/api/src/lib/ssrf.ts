/**
 * SSRF guard for outbound fetches whose address a client chooses: outgoing webhooks and
 * notifications, remote mailbox imports, Git deployments and archive imports. Public addresses are
 * allowed; private, loopback and link-local addresses are refused so a client cannot make the panel
 * (or the host agent) reach the server's own network, another tenant, a database or a cloud metadata
 * endpoint.
 *
 * An administrator can re-permit specific addresses in NAVIRACK_SSRF_ALLOW (comma-separated), for a
 * legitimate internal forge: either a host name (matched exactly, case-insensitively) or an IP /
 * IPv4 CIDR (matched against the resolved addresses). The agent reads the same list from
 * AGENT_SSRF_ALLOW and re-checks at connection time (see agent/ssrf.go), which closes the DNS
 * rebinding window the panel-side resolution leaves open.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { t } from './i18n.js';

/** Private, loopback, link-local, unique-local, CGNAT or otherwise non-public address. */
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

function ipv4ToInt(ip: string): number | null {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

/** A parsed NAVIRACK_SSRF_ALLOW entry: an exact host name, an exact IP, or an IPv4 CIDR. */
interface Allow { hosts: Set<string>; ips: Set<string>; cidrs: { base: number; mask: number }[] }
let allowCache: { raw: string; parsed: Allow } | null = null;

function allowList(env = process.env.NAVIRACK_SSRF_ALLOW ?? ''): Allow {
  if (allowCache && allowCache.raw === env) return allowCache.parsed;
  const parsed: Allow = { hosts: new Set(), ips: new Set(), cidrs: [] };
  for (const part of env.split(',')) {
    const p = part.trim();
    if (!p) continue;
    if (p.includes('/')) {
      const [addr, bitsStr] = p.split('/');
      const base = ipv4ToInt(addr); const bits = Number(bitsStr);
      if (base !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        parsed.cidrs.push({ base: (base & mask) >>> 0, mask });
      }
    } else if (isIP(p)) {
      parsed.ips.add(p.toLowerCase());
    } else {
      parsed.hosts.add(p.toLowerCase());
    }
  }
  allowCache = { raw: env, parsed };
  return parsed;
}

function ipAllowed(ip: string, allow: Allow): boolean {
  if (!isPrivateAddress(ip)) return true;
  if (allow.ips.has(ip.toLowerCase())) return true;
  const v = ipv4ToInt(ip);
  if (v !== null) for (const c of allow.cidrs) if (((v & c.mask) >>> 0) === c.base) return true;
  return false;
}

/** Resolves a host name and refuses it when no address is allowed (public, or admin-allow-listed). */
export async function assertAllowedHost(hostname: string): Promise<void> {
  const allow = allowList();
  const host = hostname.toLowerCase();
  if (allow.hosts.has(host)) return;
  if (isIP(hostname)) {
    if (!ipAllowed(hostname, allow)) throw new Error(t('private or local address refused'));
    return;
  }
  let addrs: { address: string }[];
  try { addrs = await lookup(hostname, { all: true }); } catch { throw new Error(t('private or local address refused')); }
  // Every resolved address must be allowed: one private A/AAAA record is enough to reach an internal host.
  if (!addrs.length || !addrs.every((x) => ipAllowed(x.address, allow))) throw new Error(t('private or local address refused'));
}

/** Refuses non-HTTPS URLs and hosts that resolve only to private, loopback or link-local addresses. */
export async function assertPublicHttps(url: string): Promise<void> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(t('only https:// addresses are accepted')); }
  if (u.protocol !== 'https:') throw new Error(t('only https:// addresses are accepted'));
  await assertAllowedHost(u.hostname);
}
