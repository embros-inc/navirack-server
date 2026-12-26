/**
 * Capacity of a server: what its reverse proxy, shared database and backups may use (agent/capacity.go). The agent
 * works every value out from the processors and memory of the server; the owner may set any of them. Nothing here has
 * an upper bound of ours: the agent refuses only what the server cannot give.
 */
import { z } from 'zod';

const networkAddress = z.string().trim().min(2).max(64).refine((s) => {
  const [ip, bits, extra] = s.split('/');
  if (extra !== undefined) return false;
  const v4 = z.ipv4().safeParse(ip).success, v6 = z.ipv6().safeParse(ip).success;
  if (!v4 && !v6) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return /^\d{1,3}$/.test(bits) && n >= 0 && n <= (v4 ? 32 : 128);
}, { message: 'IPv4 or IPv6 address or network' });

export interface CapacityValues {
  proxyMemoryMb: number; proxyCpus: number; uploadMinutes: number; addressConns: number;
  dbMemoryMb: number; dbPoolMb: number; dbConnections: number; backupMbps: number; trackedConns?: number; http3?: boolean; bbrOff?: boolean;
}
/** 0: automatic (backupMbps: no limit). addressConns -1: no limit. */
export const capacitySettings = z.object({
  proxyMemoryMb: z.number().int().min(0).default(0),
  proxyCpus: z.number().min(0).default(0),
  uploadMinutes: z.number().int().min(0).default(0),
  addressConns: z.number().int().min(-1).default(0),
  trustedAddresses: z.array(networkAddress).max(500).default([]),
  dbMemoryMb: z.number().int().min(0).default(0),
  dbConnections: z.number().int().min(0).default(0),
  backupMbps: z.number().int().min(0).default(0),
  /** Size of the kernel's table of connections (agent/conntrack.go). */
  trackedConns: z.number().int().min(0).default(0),
  /** HTTP/3 on UDP 443, beside HTTP/2. */
  http3: z.boolean().default(false),
  /** Keep the system's own congestion control instead of BBR. */
  bbrOff: z.boolean().default(false),
  /** Memory (MB) of Navirack's own services: panel, mail… 0 or absent: automatic. */
  services: z.record(z.string().regex(/^[a-zA-Z]{1,30}$/), z.number().int().min(0)).default({}),
}).strict();
export type CapacitySettings = z.infer<typeof capacitySettings>;
export interface ServiceCapacity { key: string; minMb: number; autoMb: number; valueMb: number }
export interface CapacityStatus {
  host: { cpus: number; memoryMb: number };
  settings: CapacitySettings; auto: CapacityValues; values: CapacityValues;
  proxy: boolean; database: boolean; restart: boolean; warnings: string[];
  /** Absent: an agent before this version. */
  services?: ServiceCapacity[];
}

/** The agent of the demo mode and of the tests: the same shape, without a server behind. */
export class FakeCapacity {
  settings: CapacitySettings = capacitySettings.parse({});
  host = { cpus: 4, memoryMb: 8192 };
  status(): CapacityStatus {
    const db = Math.max(512, this.host.memoryMb / 4);
    const auto: CapacityValues = { proxyMemoryMb: Math.max(256, this.host.memoryMb / 4), proxyCpus: 0, uploadMinutes: 30, addressConns: 1000, dbMemoryMb: db, dbPoolMb: db / 2 - 128, dbConnections: Math.floor(db * 0.3), backupMbps: 0, trackedConns: Math.max(65536, this.host.memoryMb * 100), http3: false, bbrOff: false };
    const values = { ...auto };
    for (const k of Object.keys(auto) as (keyof CapacityValues)[]) if (k !== 'dbPoolMb' && this.settings[k]) (values as any)[k] = this.settings[k];
    const services = ([['panel', 768, 8], ['postgres', 192, 16], ['mail', 512, 8], ['sftp', 128, 32]] as const).map(([key, minMb, part]) => {
      const autoMb = Math.max(minMb, this.host.memoryMb / part);
      return { key, minMb, autoMb, valueMb: this.settings.services[key] || autoMb };
    });
    return { host: this.host, settings: this.settings, auto, values, proxy: true, database: true, restart: false, warnings: [], services };
  }
  apply(s: CapacitySettings) {
    if (s.proxyMemoryMb > this.host.memoryMb) throw new Error(`agent : proxy memory must be between 128 MB and the server's memory (${this.host.memoryMb} MB)`);
    for (const x of this.status().services!) {
      const v = s.services[x.key];
      if (v && v < x.minMb) throw new Error(`agent : service memory must be between ${x.minMb} MB and the server's memory (${this.host.memoryMb} MB)`);
    }
    this.settings = s;
    return this.status();
  }
}
