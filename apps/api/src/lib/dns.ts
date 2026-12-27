/**
 * DNS providers. Cloudflare: each client (or the platform) connects its own account with an API token;
 * besides records, its zones expose security settings. Local: an authoritative PowerDNS on the server,
 * for those who keep their DNS on their hosting (their domain's NS point to the platform's name servers).
 * Both behind one interface; records are always read live from the provider (never copied here).
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from './core.js';
import { t } from './i18n.js';

export const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS'] as const;
export type RecordType = (typeof RECORD_TYPES)[number];
export interface DnsRecord { id: string; type: RecordType; name: string; content: string; ttl: number; priority?: number | null; proxied?: boolean | null }
export interface DnsZone { ref: string; name: string; status: string; nameServers: string[] }
export type RecordInput = Omit<DnsRecord, 'id'>;

/** Cloudflare zone security settings offered in the panel (PATCH /zones/{id}/settings/{setting}, body {"value": …}). */
export const CF_SETTINGS = {
  ssl: ['off', 'flexible', 'full', 'strict'],
  always_use_https: ['on', 'off'],
  min_tls_version: ['1.0', '1.1', '1.2', '1.3'],
  security_level: ['off', 'essentially_off', 'low', 'medium', 'high', 'under_attack'],
  browser_check: ['on', 'off'],
  automatic_https_rewrites: ['on', 'off'],
} as const;
export type CfSetting = keyof typeof CF_SETTINGS;

/** Cloudflare's edge addresses (https://www.cloudflare.com/ips-v4): a proxied name resolves to these. */
const CF_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
  '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const v4 = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
export function isCloudflareIp(ip: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  return CF_V4.some((c) => { const [base, bitsS] = c.split('/'); const size = 2 ** (32 - Number(bitsS)); return Math.floor(v4(ip) / size) === Math.floor(v4(base) / size); });
}

/** Private, loopback, link-local or shared (CGNAT) IPv4 address: never what a public DNS record should point to. */
export function isPrivateIpv4(ip: string): boolean {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * The server's public IPv4 address, for "point your domain to …" when DNS_TARGET is not set: first the address
 * the panel's own host name resolves to (unless it is behind Cloudflare's proxy), then the address Cloudflare's
 * trace page sees this server connect from. null when neither gives a public address.
 */
export async function detectPublicIp(publicUrl: string, deps: { resolve4(h: string): Promise<string[]>; fetch?: typeof fetch; timeoutMs?: number } ): Promise<string | null> {
  const timeoutMs = deps.timeoutMs ?? 5000;
  const usable = (ip: string | undefined) => !!ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !isPrivateIpv4(ip) && !isCloudflareIp(ip);
  try {
    const host = new URL(publicUrl).hostname;
    if (host && !/^[\d.]+$/.test(host) && host !== 'localhost') {
      const ips = await Promise.race([deps.resolve4(host), new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
      const ip = ips.find(usable);
      if (ip) return ip;
    } else if (usable(host)) return host;
  } catch { /* no usable host name: ask Cloudflare's trace page */ }
  try {
    const r = await (deps.fetch ?? fetch)('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(timeoutMs) });
    const ip = /^ip=(.+)$/m.exec(await r.text())?.[1]?.trim();
    if (usable(ip)) return ip!;
  } catch { /* offline */ }
  return null;
}

export interface DnsProvider {
  readonly kind: 'cloudflare' | 'local';
  /** Credentials valid; a short description of the account. */
  verify(): Promise<{ ok: boolean; detail: string }>;
  listZones(): Promise<DnsZone[]>;
  createZone?(name: string): Promise<DnsZone>;
  deleteZone?(ref: string): Promise<void>;
  listRecords(zone: DnsZone): Promise<DnsRecord[]>;
  createRecord(zone: DnsZone, r: RecordInput): Promise<DnsRecord>;
  updateRecord(zone: DnsZone, id: string, r: RecordInput): Promise<DnsRecord>;
  deleteRecord(zone: DnsZone, id: string): Promise<void>;
  getSettings?(zone: DnsZone): Promise<Partial<Record<CfSetting, string>>>;
  setSetting?(zone: DnsZone, setting: CfSetting, value: string): Promise<void>;
  purgeCache?(zone: DnsZone): Promise<void>;
  /** Cloudflare Origin CA: a certificate trusted by Cloudflare's edge only, for "Full (strict)" behind the proxy. */
  createOriginCert?(hosts: string[], csrPem: string, days: number): Promise<OriginCert>;
  revokeOriginCert?(id: string): Promise<void>;
}
export interface OriginCert { id: string; certificate: string; expiresOn: string }
/** 15 years: the longest validity Cloudflare offers (no renewal to plan). */
export const ORIGIN_CERT_DAYS = 5475;

const host = /^(\*\.)?([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.?$/i;
/** Validates a record against its zone; names are returned fully qualified, without trailing dot. */
export function normalizeRecord(zoneName: string, r: unknown): RecordInput {
  const b = z.object({
    type: z.enum(RECORD_TYPES), name: z.string().trim().toLowerCase().max(253), content: z.string().trim().min(1).max(2048),
    ttl: z.number().int().min(1).max(86400).default(3600), priority: z.number().int().min(0).max(65535).nullable().optional(), proxied: z.boolean().nullable().optional(),
  }).parse(r);
  const zone = zoneName.toLowerCase().replace(/\.$/, '');
  let name = b.name.replace(/\.$/, '');
  if (name === '@' || name === '') name = zone;
  else if (name !== zone && !name.endsWith(`.${zone}`)) name = `${name}.${zone}`;
  if (!host.test(name)) throw new z.ZodError([{ code: 'custom', path: ['name'], message: 'Nom invalide', input: b.name }]);
  const bad = (m: string) => new z.ZodError([{ code: 'custom', path: ['content'], message: m, input: b.content }]);
  if (b.type === 'A' && !/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(b.content)) throw bad('Adresse IPv4 attendue');
  if (b.type === 'AAAA' && !(/^[0-9a-f:]+$/i.test(b.content) && b.content.includes(':'))) throw bad('Adresse IPv6 attendue');
  if (['CNAME', 'NS'].includes(b.type) && !host.test(b.content)) throw bad(t('Host name expected'));
  if (b.type === 'MX' && (!host.test(b.content) || b.priority == null)) throw bad(t('Mail server and priority expected'));
  if (b.type === 'CNAME' && name === zone) throw bad(t('No CNAME at the domain root: use A/AAAA'));
  return { type: b.type, name, content: b.content.replace(/\.$/, b.type === 'TXT' || b.type === 'CAA' ? '.' : ''), ttl: b.ttl,
    priority: b.type === 'MX' || b.type === 'SRV' ? b.priority ?? 10 : null, proxied: b.proxied ?? null };
}

// ------------------------------------------------------------------ names that live on a wildcard
/**
 * A wildcard (*.example.ci) answers only for names that do not exist, and a name exists as soon as any record is written
 * at it or below it (RFC 4592): _dmarc.shop.example.ci alone takes the address of shop.example.ci away. The records to
 * write before `r`, so that each name it brings into existence keeps the address and the mail servers it had. `repair`:
 * a name in use that must have an address, even when an earlier record already took it off the wildcard.
 */
export function wildcardCopies(zoneName: string, records: DnsRecord[], r: Pick<RecordInput, 'type' | 'name'>, repair?: string): RecordInput[] {
  const clean = (n: string) => n.toLowerCase().replace(/\.$/, '');
  const zone = clean(zoneName), all = records.map((x) => ({ ...x, name: clean(x.name) })), target = clean(r.name);
  const above = (n: string) => n.slice(n.indexOf('.') + 1);
  const inside = (n: string) => n.endsWith(`.${zone}`);
  const exists = (n: string) => n === zone || all.some((x) => x.name === n || x.name.endsWith(`.${n}`));
  const isAddress = (type: RecordType) => type === 'A' || type === 'AAAA' || type === 'CNAME';
  const names: string[] = [];
  for (let n = target; inside(n) && !exists(n); n = above(n)) names.push(n);
  const lost = repair ? clean(repair) : null;
  if (lost && inside(lost) && !names.includes(lost) && !all.some((x) => x.name === lost && isAddress(x.type))) names.push(lost);
  const out: RecordInput[] = [];
  for (const n of names.reverse()) {
    if (/(^|\.)[_*]/.test(n)) continue; // service names and wildcards are not visited
    if (n === target && (isAddress(r.type) || r.type === 'NS')) continue; // its address is what is being written
    let parent = above(n);
    while (!exists(parent)) parent = above(parent);
    for (const w of all.filter((x) => x.name === `*.${parent}` && (isAddress(x.type) || x.type === 'MX'))) {
      if (w.type === 'MX' && (all.some((x) => x.name === n) || (n === target && r.type === 'MX'))) continue;
      if (w.type === 'CNAME' && (n === target || all.some((x) => x.name === n))) {
        throw new HttpError(409, t('{name} gets its address from the record *.{parent}, a CNAME: this record would cut it off. First give {name} its own A record.', { name: n, parent }));
      }
      out.push({ type: w.type, name: n, content: w.content, ttl: w.ttl, priority: w.priority ?? null, proxied: w.proxied ?? null });
    }
  }
  return out;
}
/** Writes these copies, before the record itself is written or renamed. */
export async function keepWildcard(provider: DnsProvider, zone: DnsZone, r: Pick<RecordInput, 'type' | 'name'>, repair?: string): Promise<void> {
  for (const c of wildcardCopies(zone.name, await provider.listRecords(zone), r, repair)) await provider.createRecord(zone, c);
}
/** Creates a record without taking any name off its wildcard. */
export async function addRecord(provider: DnsProvider, zone: DnsZone, r: RecordInput): Promise<DnsRecord> {
  await keepWildcard(provider, zone, r);
  return provider.createRecord(zone, r);
}

/**
 * Seen from outside, where the zone cannot be read: does this name get its address from a wildcard? 'maybe': a name that
 * does not exist beside it gets the same address. 'lost': it gets one and this name has none. `txt`: the TXT records found
 * at the name or below it, which show that it exists.
 */
export type WildcardCover = 'maybe' | 'lost' | null;
export async function wildcardCover(net: { resolve4(h: string): Promise<string[]>; resolveTxt(h: string): Promise<string[][]> }, domain: string, txt: string[]): Promise<WildcardCover> {
  const absent = (e: unknown) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME'].includes((e as { code?: string })?.code ?? '');
  const beside = `navirack-${randomBytes(6).toString('hex')}.${domain.slice(domain.indexOf('.') + 1)}`;
  try {
    const other = await net.resolve4(beside);
    if (!other.length) return null;
    const own = await net.resolve4(domain).catch((e) => { if (absent(e)) return [] as string[]; throw e; });
    if (!own.length) return 'lost';
    if (!own.some((ip) => other.includes(ip))) return null;
    if (!txt.length) return 'maybe';
    const everywhere = (await net.resolveTxt(beside).catch(() => [])).map((x) => x.join(''));
    return txt.every((x) => everywhere.includes(x)) ? 'maybe' : null;
  } catch { return null; }
}

// ------------------------------------------------------------------ Cloudflare (API v4)
export class CloudflareDns implements DnsProvider {
  readonly kind = 'cloudflare';
  constructor(private token: string, private fetcher: typeof fetch = fetch, private base = 'https://api.cloudflare.com/client/v4') {}
  private async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.fetcher(`${this.base}${path}`, { method, signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Error(`Cloudflare : ${(j.errors ?? []).map((e: any) => e.message).join(' ; ') || `HTTP ${r.status}`}`);
    return j.result as T;
  }
  async verify() {
    try { const r = await this.call<{ status: string }>('GET', '/user/tokens/verify'); return { ok: r.status === 'active', detail: `jeton ${r.status}` }; }
    catch (e) { return { ok: false, detail: (e as Error).message }; }
  }
  async listZones() {
    const out: DnsZone[] = [];
    for (let page = 1; page < 50; page++) {
      const list = await this.call<any[]>('GET', `/zones?per_page=50&page=${page}`);
      out.push(...list.map((z) => ({ ref: z.id, name: z.name, status: z.status, nameServers: z.name_servers ?? [] })));
      if (list.length < 50) break;
    }
    return out;
  }
  private rec = (r: any): DnsRecord => ({ id: r.id, type: r.type, name: r.name, content: r.content, ttl: r.ttl, priority: r.priority ?? null, proxied: r.proxied ?? null });
  private body = (r: RecordInput) => ({ type: r.type, name: r.name, content: r.content, ttl: r.proxied ? 1 : r.ttl, ...(r.priority != null ? { priority: r.priority } : {}),
    ...(['A', 'AAAA', 'CNAME'].includes(r.type) ? { proxied: !!r.proxied } : {}) });
  async listRecords(zone: DnsZone) {
    const out: DnsRecord[] = [];
    for (let page = 1; page < 100; page++) {
      const list = await this.call<any[]>('GET', `/zones/${zone.ref}/dns_records?per_page=100&page=${page}`);
      out.push(...list.map(this.rec));
      if (list.length < 100) break;
    }
    return out;
  }
  async createRecord(zone: DnsZone, r: RecordInput) { return this.rec(await this.call('POST', `/zones/${zone.ref}/dns_records`, this.body(r))); }
  async updateRecord(zone: DnsZone, id: string, r: RecordInput) { return this.rec(await this.call('PUT', `/zones/${zone.ref}/dns_records/${encodeURIComponent(id)}`, this.body(r))); }
  async deleteRecord(zone: DnsZone, id: string) { await this.call('DELETE', `/zones/${zone.ref}/dns_records/${encodeURIComponent(id)}`); }
  async getSettings(zone: DnsZone) {
    const all = await this.call<{ id: string; value: unknown }[]>('GET', `/zones/${zone.ref}/settings`);
    return Object.fromEntries(all.filter((s) => s.id in CF_SETTINGS).map((s) => [s.id, String(s.value)])) as Partial<Record<CfSetting, string>>;
  }
  async setSetting(zone: DnsZone, setting: CfSetting, value: string) { await this.call('PATCH', `/zones/${zone.ref}/settings/${setting}`, { value }); }
  async purgeCache(zone: DnsZone) { await this.call('POST', `/zones/${zone.ref}/purge_cache`, { purge_everything: true }); }
  /** POST /certificates: needs the token permission "Zone > SSL and Certificates > Edit". */
  async createOriginCert(hosts: string[], csrPem: string, days: number) {
    try {
      const r = await this.call<any>('POST', '/certificates', { hostnames: hosts, csr: csrPem, request_type: 'origin-ecc', requested_validity: days });
      return { id: String(r.id), certificate: String(r.certificate), expiresOn: String(r.expires_on) };
    } catch (e) {
      const m = (e as Error).message;
      if (/auth|permission|10000|unauthori[sz]ed/i.test(m)) throw new Error(t('{m} (the token needs the “Zone > SSL and Certificates > Edit” right)', { m }));
      throw e;
    }
  }
  async revokeOriginCert(id: string) { await this.call('DELETE', `/certificates/${encodeURIComponent(id)}`); }
}

// ------------------------------------------------------------------ local: PowerDNS authoritative (HTTP API)
const dot = (n: string) => (n.endsWith('.') ? n : `${n}.`);
const undot = (n: string) => n.replace(/\.$/, '');
export class PowerDns implements DnsProvider {
  readonly kind = 'local';
  constructor(private url: string, private apiKey: string, private nameServers: string[], private fetcher: typeof fetch = fetch) {}
  private async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.fetcher(`${this.url.replace(/\/$/, '')}/api/v1/servers/localhost${path}`, { method, signal: AbortSignal.timeout(10_000),
      headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) { let m = text; try { m = JSON.parse(text).error ?? text; } catch { /* plain text */ } throw new Error(`DNS local : ${m || `HTTP ${r.status}`}`); }
    return (text ? JSON.parse(text) : null) as T;
  }
  async verify() {
    try { const s = await this.call<any>('GET', ''); return { ok: true, detail: `PowerDNS ${s.version ?? ''}`.trim() }; }
    catch (e) { return { ok: false, detail: (e as Error).message }; }
  }
  async listZones() { return (await this.call<any[]>('GET', '/zones')).map((z) => ({ ref: z.id, name: undot(z.name), status: 'active', nameServers: this.nameServers })); }
  async createZone(name: string) {
    const z = await this.call<any>('POST', '/zones', { name: dot(name), kind: 'Native', nameservers: this.nameServers.map(dot) });
    return { ref: z.id, name: undot(z.name), status: 'active', nameServers: this.nameServers };
  }
  async deleteZone(ref: string) { await this.call('DELETE', `/zones/${encodeURIComponent(ref)}`); }
  private static id = (type: string, name: string, content: string) => Buffer.from(JSON.stringify([type, name, content])).toString('base64url');
  private static parseId(id: string): [string, string, string] { return JSON.parse(Buffer.from(id, 'base64url').toString('utf8')); }
  private wire(r: RecordInput) {
    let c = r.content;
    if (['CNAME', 'NS', 'MX', 'SRV'].includes(r.type)) c = dot(c);
    if (r.type === 'TXT' && !c.startsWith('"')) c = `"${c.replace(/"/g, '\\"')}"`;
    if (r.type === 'MX' || r.type === 'SRV') c = `${r.priority ?? 10} ${c}`;
    return c;
  }
  async listRecords(zone: DnsZone) {
    const z = await this.call<any>('GET', `/zones/${encodeURIComponent(zone.ref)}`);
    const out: DnsRecord[] = [];
    for (const rr of z.rrsets ?? []) {
      if (!RECORD_TYPES.includes(rr.type)) continue;
      for (const rec of rr.records) {
        let content = rec.content as string, priority: number | null = null;
        if (rr.type === 'MX' || rr.type === 'SRV') { const i = content.indexOf(' '); priority = Number(content.slice(0, i)); content = content.slice(i + 1); }
        if (rr.type === 'TXT') content = content.replace(/^"|"$/g, '').replace(/\\"/g, '"');
        out.push({ id: PowerDns.id(rr.type, undot(rr.name), rec.content), type: rr.type, name: undot(rr.name), content: ['CNAME', 'NS', 'MX', 'SRV'].includes(rr.type) ? undot(content) : content, ttl: rr.ttl, priority, proxied: null });
      }
    }
    return out;
  }
  private async rrset(zone: DnsZone, name: string, type: string) {
    const z = await this.call<any>('GET', `/zones/${encodeURIComponent(zone.ref)}`);
    return (z.rrsets ?? []).find((x: any) => undot(x.name) === name && x.type === type) as { ttl: number; records: { content: string; disabled: boolean }[] } | undefined;
  }
  private async replace(zone: DnsZone, name: string, type: string, ttl: number, contents: string[]) {
    await this.call('PATCH', `/zones/${encodeURIComponent(zone.ref)}`, { rrsets: [contents.length
      ? { name: dot(name), type, ttl, changetype: 'REPLACE', records: contents.map((content) => ({ content, disabled: false })) }
      : { name: dot(name), type, changetype: 'DELETE' }] });
  }
  async createRecord(zone: DnsZone, r: RecordInput) {
    const cur = await this.rrset(zone, r.name, r.type);
    const c = this.wire(r);
    if (r.type === 'CNAME' && cur?.records.length) throw new Error(t('a CNAME already exists for this name'));
    await this.replace(zone, r.name, r.type, r.ttl, [...(cur?.records.map((x) => x.content) ?? []).filter((x) => x !== c), c]);
    return { ...r, id: PowerDns.id(r.type, r.name, c) };
  }
  async updateRecord(zone: DnsZone, id: string, r: RecordInput) {
    await this.deleteRecord(zone, id);
    return this.createRecord(zone, r);
  }
  async deleteRecord(zone: DnsZone, id: string) {
    const [type, name, content] = PowerDns.parseId(id);
    const cur = await this.rrset(zone, name, type);
    if (!cur) return;
    await this.replace(zone, name, type, cur.ttl, cur.records.map((x) => x.content).filter((x) => x !== content));
  }
}

// ------------------------------------------------------------------ simulation (tests, demo)
export class FakeDns implements DnsProvider {
  zones = new Map<string, { zone: DnsZone; records: DnsRecord[]; settings: Record<string, string> }>();
  purged: string[] = [];
  private seq = 0;
  constructor(readonly kind: 'cloudflare' | 'local' = 'cloudflare', zones: string[] = [], private valid = true) {
    for (const n of zones) this.zones.set(`z-${n}`, { zone: { ref: `z-${n}`, name: n, status: 'active', nameServers: kind === 'cloudflare' ? ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'] : ['ns1.navirack.test', 'ns2.navirack.test'] }, records: [], settings: { ssl: 'full', always_use_https: 'off', min_tls_version: '1.0', security_level: 'medium', browser_check: 'on', automatic_https_rewrites: 'off' } });
  }
  async verify() { return this.valid ? { ok: true, detail: 'jeton active (simulation)' } : { ok: false, detail: 'Cloudflare : Invalid API Token' }; }
  async listZones() { return [...this.zones.values()].map((z) => z.zone); }
  async createZone(name: string) { const z = { ref: `z-${name}`, name, status: 'active', nameServers: ['ns1.navirack.test', 'ns2.navirack.test'] }; this.zones.set(z.ref, { zone: z, records: [], settings: {} }); return z; }
  async deleteZone(ref: string) { this.zones.delete(ref); }
  private z(zone: DnsZone) { const x = this.zones.get(zone.ref); if (!x) throw new Error('zone inconnue'); return x; }
  async listRecords(zone: DnsZone) { return [...this.z(zone).records]; }
  async createRecord(zone: DnsZone, r: RecordInput) { const rec = { ...r, id: `r${++this.seq}` }; this.z(zone).records.push(rec); return rec; }
  async updateRecord(zone: DnsZone, id: string, r: RecordInput) { const x = this.z(zone); const i = x.records.findIndex((y) => y.id === id); if (i < 0) throw new Error('enregistrement inconnu'); x.records[i] = { ...r, id }; return x.records[i]; }
  async deleteRecord(zone: DnsZone, id: string) { const x = this.z(zone); x.records = x.records.filter((y) => y.id !== id); }
  async getSettings(zone: DnsZone) { return { ...this.z(zone).settings }; }
  async setSetting(zone: DnsZone, s: CfSetting, v: string) { this.z(zone).settings[s] = v; }
  async purgeCache(zone: DnsZone) { this.purged.push(zone.name); }
  originCerts = new Map<string, { hosts: string[]; revoked: boolean }>();
  private ca?: import('node:crypto').KeyObject;
  async createOriginCert(hosts: string[], csrPem: string, days: number) {
    if (this.kind !== 'cloudflare') throw new Error('Origin CA : zones Cloudflare seulement');
    const { issue, newKey, spkiFromCsr } = await import('./x509.js');
    this.ca ??= newKey().key;
    const certificate = issue(this.ca, spkiFromCsr(csrPem), hosts, days, 'CloudFlare Origin Certificate Authority (simulation)');
    const id = `oc${++this.seq}`;
    this.originCerts.set(id, { hosts, revoked: false });
    return { id, certificate, expiresOn: new Date(Date.now() + days * 86400_000).toISOString() };
  }
  async revokeOriginCert(id: string) { const c = this.originCerts.get(id); if (c) c.revoked = true; }
}
