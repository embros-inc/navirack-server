/** Address sets used to decide who a client is (lib/client-ip.ts). */
import { BlockList, isIP } from 'node:net';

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
