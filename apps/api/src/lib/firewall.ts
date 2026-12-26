/**
 * Host firewall of a server (agent/firewall.go applies it with nftables, in a table of its own). The panel and
 * Navirack Cloud only describe the rules; the agent validates them again, protects SSH and the panel's ports,
 * keeps the connected addresses and rolls an unconfirmed change back by itself.
 */
import { z } from 'zod';

export interface FirewallRule {
  id: string;
  /** "22", "80,443", "8000-8100" */
  ports: string;
  proto: 'tcp' | 'udp' | 'both';
  action: 'allow' | 'deny';
  /** anyone; internal = private ranges, WireGuard and the extra internal networks; list = the sources only. */
  from: 'anyone' | 'internal' | 'list';
  sources: string[];
  comment: string;
}
export interface FirewallConfig {
  version: 1; enabled: boolean; ping: boolean; rules: FirewallRule[];
  blocked: string[]; trusted: string[]; internal: string[];
}
export interface FirewallPending { token: string; deadline: string; config: FirewallConfig; tookOver?: string[]; callerIp?: string; startedAt: string }
export interface FirewallStatus {
  available: boolean; active: boolean; config: FirewallConfig; pending: FirewallPending | null;
  env: { sshPorts: number[]; panelPorts: number[]; keep: string[] | null }; protected: number[];
  listening: { proto: string; address: string; port: number; process: string; public: boolean }[];
  published: { container: string; proto: string; port: number; address: string }[];
  others: string[]; conflicts: string[]; dropped: number; defaultInternal: string[];
}
export interface FirewallApplyResult { token: string; deadline: string; applied: boolean; pending: boolean; warnings: string[] }

export const networkAddress = z.string().trim().min(2).max(64).refine((s) => {
  const [ip, bits, extra] = s.split('/');
  if (extra !== undefined) return false;
  const v4 = z.ipv4().safeParse(ip).success, v6 = z.ipv6().safeParse(ip).success;
  if (!v4 && !v6) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return /^\d{1,3}$/.test(bits) && n >= 0 && n <= (v4 ? 32 : 128);
}, { message: 'IPv4 or IPv6 address or network' });
const ports = z.string().trim().min(1).max(300).regex(/^\d{1,5}(-\d{1,5})?(\s*,\s*\d{1,5}(-\d{1,5})?)*$/, { message: 'ports: 22, 80,443 or 8000-8100' });

export const firewallRule = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  ports,
  proto: z.enum(['tcp', 'udp', 'both']).default('tcp'),
  action: z.enum(['allow', 'deny']).default('allow'),
  from: z.enum(['anyone', 'internal', 'list']).default('anyone'),
  sources: z.array(networkAddress).max(2000).default([]),
  comment: z.string().max(80).regex(/^[^"\\\u0000-\u001f]*$/).default(''),
});
export const firewallConfig = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean(),
  ping: z.boolean().default(true),
  rules: z.array(firewallRule).max(200).default([]),
  blocked: z.array(networkAddress).max(2000).default([]),
  trusted: z.array(networkAddress).max(2000).default([]),
  internal: z.array(networkAddress).max(2000).default([]),
});

/** Simulation for development, tests and the demo: same rules as the agent for what the panel can see. */
export class FakeFirewall {
  config: FirewallConfig = { version: 1, enabled: false, ping: true, rules: [], blocked: [], trusted: [], internal: [] };
  pending: FirewallPending | null = null;
  private timer: NodeJS.Timeout | null = null;
  env = { sshPorts: [22], panelPorts: [80, 443], keep: ['203.0.113.9'] };
  rolledBack = 0;

  status(): FirewallStatus {
    return {
      available: true, active: this.config.enabled, config: this.config, pending: this.pending, env: this.env,
      protected: [...new Set([...this.env.sshPorts, ...this.env.panelPorts])].sort((a, b) => a - b),
      listening: [
        { proto: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd', public: true },
        { proto: 'tcp', address: '::', port: 22, process: 'sshd', public: true },
        { proto: 'tcp', address: '127.0.0.1', port: 5432, process: 'postgres', public: false },
      ],
      published: [
        { container: 'navirack-proxy', proto: 'tcp', port: 80, address: '0.0.0.0' },
        { container: 'navirack-proxy', proto: 'tcp', port: 443, address: '0.0.0.0' },
        { container: 'navirack-proxy', proto: 'udp', port: 443, address: '0.0.0.0' },
        { container: 'navirack-sftpgo', proto: 'tcp', port: 2022, address: '0.0.0.0' },
      ],
      others: [], conflicts: [], dropped: this.config.enabled ? 1342 : 0,
      defaultInternal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7', 'fe80::/10'],
    };
  }

  apply(config: FirewallConfig, callerIp: string, timeoutS: number): FirewallApplyResult {
    if (this.pending) throw new Error('a firewall change is waiting for confirmation: confirm it or roll it back first');
    const keep = [...this.env.keep, callerIp].filter(Boolean);
    const prot = [...this.env.sshPorts, ...this.env.panelPorts];
    for (const [i, r] of config.rules.entries()) {
      if (r.action !== 'deny' || r.proto === 'udp') continue;
      for (const p of prot) {
        const covered = r.ports.split(',').some((x) => { const [a, b] = x.trim().split('-').map(Number); return p >= a && p <= (b ?? a); });
        if (covered && r.from === 'anyone') throw new Error(`rule ${i + 1} closes port ${p} to everyone: refused, it carries SSH or the panel`);
        const hit = r.from === 'list' ? keep.find((k) => r.sources.some((s) => s.split('/')[0] === k)) : undefined;
        if (covered && hit) throw new Error(`rule ${i + 1} refuses ${hit} on port ${p}, which is connected (SSH or panel): refused`);
      }
    }
    const blockedHit = keep.find((k) => config.blocked.some((b) => b.split('/')[0] === k));
    if (blockedHit) throw new Error(`blocked addresses include ${blockedHit}, which is connected (SSH or panel): refused, it would cut your own access`);
    if (!config.enabled) { this.config = config; return { token: '', deadline: '', applied: true, pending: false, warnings: [] }; }
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const deadline = new Date(Date.now() + (timeoutS || 120) * 1000).toISOString();
    this.pending = { token, deadline, config, callerIp, startedAt: new Date().toISOString() };
    this.timer = setTimeout(() => this.rollback(), (timeoutS || 120) * 1000);
    this.timer.unref?.();
    return { token, deadline, applied: false, pending: true, warnings: [] };
  }

  confirm(token: string) {
    if (!this.pending) throw new Error('no firewall change is waiting for confirmation (it may have been rolled back)');
    if (token !== this.pending.token) throw new Error('this confirmation does not match the pending firewall change');
    this.config = this.pending.config; this.pending = null;
    if (this.timer) clearTimeout(this.timer);
  }

  rollback() {
    if (!this.pending) throw new Error('no firewall change is waiting for confirmation');
    this.pending = null; this.rolledBack++;
    if (this.timer) clearTimeout(this.timer);
  }
}
