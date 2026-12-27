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
 * at it or below it (RFC 4592): _dmarc.shop.example.ci alone takes the address of shop.example.ci away, and that of
 * www.shop.example.ci with it. `served`: the names the panel answers for, which must never lose their address.
 * `repair`: one of them that must have an address again, when an earlier record already took it off the wildcard.
 */
export interface WildcardOptions { served?: string[]; repair?: string; /** The record that `r` replaces, as it was. */ replaced?: DnsRecord }
type Named = Pick<RecordInput, 'type' | 'name'>;
const isAddress = (type: RecordType) => type === 'A' || type === 'AAAA' || type === 'CNAME';
const above = (n: string) => n.slice(n.indexOf('.') + 1);
const cleanName = (n: string) => n.toLowerCase().replace(/\.$/, '');

/** What DNS answers for a name of the zone: its own records, or those of the wildcard that covers it. */
function answerFor<T extends Named>(zone: string, records: T[], n: string): { wild: boolean; records: T[] } {
  const exists = (x: string) => x === zone || records.some((r) => r.name === x || r.name.endsWith(`.${x}`));
  if (exists(n)) return { wild: false, records: records.filter((r) => r.name === n) };
  let parent = above(n);
  while (!exists(parent)) parent = above(parent);
  return { wild: true, records: records.filter((r) => r.name === `*.${parent}`) };
}

/** The records to write before `r`, so that no name loses the address or the mail servers it had. */
export function wildcardCopies(zoneName: string, records: DnsRecord[], r: Named, opts: WildcardOptions = {}): RecordInput[] {
  const zone = cleanName(zoneName), target = cleanName(r.name);
  const inside = (n: string) => n.endsWith(`.${zone}`);
  const before = records.map((x) => ({ ...x, name: cleanName(x.name) }));
  const after: Named[] = [...before.filter((x) => x.id !== opts.replaced?.id), { type: r.type, name: target }];
  // Someone who edits the wildcard itself wants that change for the names it covers: only what is below the new name is kept.
  const wildcardEdited = cleanName(opts.replaced?.name ?? '').startsWith('*.');
  const served = (opts.served ?? []).map(cleanName).filter((n) => inside(n) && (!wildcardEdited || n === target || n.endsWith(`.${target}`)));
  const names = [target];
  for (let n = above(target); inside(n); n = above(n)) names.push(n);
  const depth = (n: string) => n.split('.').length;
  const out: RecordInput[] = [];
  const copy = (n: string, had: (typeof before)[number][], onlyAddress = false) => {
    const now = answerFor(zone, after, n), has = (...types: RecordType[]) => now.records.some((x) => types.includes(x.type));
    // Still on a wildcard: nothing to keep when it gives an address, else everything, as the first copy takes the name off it.
    if (now.wild ? has('A', 'AAAA', 'CNAME') : has('CNAME', 'NS')) return;
    const missing = had.filter((w) => now.wild ? isAddress(w.type) || (w.type === 'MX' && !onlyAddress) : w.type === 'A' ? !has('A') : w.type === 'AAAA' ? !has('A', 'AAAA')
      : w.type === 'CNAME' ? !has('A') : w.type === 'MX' ? !onlyAddress && !has('MX') : false);
    for (const w of missing) {
      if (w.type === 'CNAME' && !now.wild && now.records.length) { // also an AAAA, which would drop the IPv4 address
        // A CNAME stands alone: it cannot be copied beside another record.
        if (!served.includes(n)) continue;
        throw new HttpError(409, t('{name} gets its address from the record {wildcard}, a CNAME: this record would cut it off. First give {name} its own A record.', { name: n, wildcard: w.name }));
      }
      after.push({ type: w.type, name: n });
      out.push({ type: w.type, name: n, content: w.content, ttl: w.ttl, priority: w.priority ?? null, proxied: w.proxied ?? null });
    }
  };
  for (const n of [...new Set([...names, ...served])].sort((a, b) => depth(a) - depth(b))) {
    if (/(^|\.)_/.test(n)) continue; // service names are not visited
    const had = answerFor(zone, before, n);
    if (had.wild) copy(n, had.records);
  }
  const hasAddress = (n: string) => after.some((x) => x.name === n && isAddress(x.type));
  // The name that loses its own address to this edit goes back to the wildcard, as it would if nothing else were there.
  const former = opts.replaced && isAddress(opts.replaced.type) ? cleanName(opts.replaced.name) : '';
  if (inside(former) && !hasAddress(former)) {
    const had = answerFor(zone, before.filter((x) => x.name !== former && !x.name.endsWith(`.${former}`)), former);
    if (had.wild) copy(former, had.records, true);
  }
  const lost = opts.repair ? cleanName(opts.repair) : '';
  if (inside(lost) && !hasAddress(lost)) {
    // The nearest wildcard above it, even when a name in between hides it.
    for (let p = above(lost); ; p = above(p)) {
      const had = before.filter((x) => x.name === `*.${p}` && isAddress(x.type));
      if (had.length) { copy(lost, had, true); break; }
      if (p === zone) break;
    }
  }
  return out;
}
/** Writes these copies, all or none, before the record itself is written. */
export async function keepWildcard(provider: DnsProvider, zone: DnsZone, r: Named, opts: WildcardOptions = {}): Promise<void> {
  await writeCopies(provider, zone, wildcardCopies(zone.name, await provider.listRecords(zone), r, opts));
}
async function writeCopies(provider: DnsProvider, zone: DnsZone, copies: RecordInput[]) {
  const done: DnsRecord[] = [];
  for (const c of copies) {
    try { done.push(await provider.createRecord(zone, c)); } catch (e) {
      // Written meanwhile by another request: it is there, which is all that matters.
      if ((await provider.listRecords(zone).catch(() => [])).some((x) => x.type === c.type && cleanName(x.name) === c.name && x.content === c.content)) continue;
      await dropCopies(provider, zone, done);
      throw e;
    }
  }
}
/** Removes copies, unless anything else now stands at one of their names or below: a copy too many is harmless, one too few is an outage. */
async function dropCopies(provider: DnsProvider, zone: DnsZone, copies: DnsRecord[]) {
  const ours = new Set(copies.map((x) => x.id)), now = await provider.listRecords(zone).catch(() => null);
  if (!now || now.some((x) => !ours.has(x.id) && copies.some((c) => cleanName(x.name) === cleanName(c.name) || cleanName(x.name).endsWith(`.${cleanName(c.name)}`)))) return;
  for (const x of copies) await provider.deleteRecord(zone, x.id).catch((e) => console.error('DNS record not removed', x.name, (e as Error).message));
}
/** Creates a record without taking any name off its wildcard. */
export async function addRecord(provider: DnsProvider, zone: DnsZone, r: RecordInput, opts: WildcardOptions = {}): Promise<DnsRecord> {
  await keepWildcard(provider, zone, r, opts);
  // The copies stay when this fails: the provider may have written the record and its answer been lost.
  return provider.createRecord(zone, r);
}
/** Replaces a record. The copies for the name it leaves come after it: one of them may be the very record that goes away. */
export async function replaceRecord(provider: DnsProvider, zone: DnsZone, id: string, r: RecordInput, opts: WildcardOptions = {}): Promise<DnsRecord> {
  const records = await provider.listRecords(zone), replaced = records.find((x) => x.id === id);
  const moved = replaced && (cleanName(replaced.name) !== cleanName(r.name) || replaced.type !== r.type);
  if (!replaced) throw new HttpError(409, t('This record has changed since the page was opened. Reload the page.'));
  const copies = moved ? wildcardCopies(zone.name, records, r, { ...opts, replaced }) : [];
  const same = (c: RecordInput) => cleanName(c.name) === cleanName(replaced.name);
  await writeCopies(provider, zone, copies.filter((c) => !same(c)));
  const out = await provider.updateRecord(zone, id, r);
  await writeCopies(provider, zone, copies.filter(same));
  return out;
}
/** Makes a name lead to one address only, whatever it had. */
export async function pointName(provider: DnsProvider, zone: DnsZone, r: RecordInput, opts: WildcardOptions = {}): Promise<void> {
  const cur = (await provider.listRecords(zone)).filter((x) => cleanName(x.name) === cleanName(r.name) && isAddress(x.type));
  if (cur.length === 1 && cur[0].type === r.type && cur[0].content === r.content && !!cur[0].proxied === !!r.proxied) return;
  for (const x of cur) await provider.deleteRecord(zone, x.id);
  // A name with an address of its own took nothing from a wildcard.
  if (cur.length) await provider.createRecord(zone, r); else await addRecord(provider, zone, r, opts);
}

/**
 * Seen from outside, where the zone cannot be read: does this name get its address from a wildcard? 'maybe': a name that
 * does not exist beside it gets the same address. 'lost': it gets one and this name, which the panel serves, has none.
 * `txt`: the TXT records found at the name or below it, which show that it exists. `zone`: null for the name itself.
 */
export type WildcardCover = 'maybe' | 'lost' | null;
export interface CoverNet { resolve4(h: string): Promise<string[]>; resolve6?(h: string): Promise<string[]>; resolveTxt(h: string): Promise<string[][]> }
export async function wildcardCover(net: CoverNet, domain: string, zone: string, txt: string[], served: boolean): Promise<WildcardCover> {
  if (!domain.endsWith(`.${zone}`)) return null;
  const absent = (e: unknown) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME'].includes((e as { code?: string })?.code ?? '');
  const none = (e: unknown): string[] => { if (absent(e)) return []; throw e; };
  const addresses = async (h: string) => (await Promise.all([net.resolve4(h).catch(none), net.resolve6 ? net.resolve6(h).catch(none) : []])).flat();
  const parents: string[] = [];
  for (let p = above(domain); parents.length < 5; p = above(p)) { parents.push(p); if (p === zone) break; }
  const label = `navirack-${randomBytes(6).toString('hex')}`;
  let timer: NodeJS.Timeout | undefined;
  const look = async (): Promise<WildcardCover> => {
    const [own, ...beside] = await Promise.all([addresses(domain), ...parents.map((p) => addresses(`${label}.${p}`))]);
    if (!own.length) return served && beside.some((x) => x.length) ? 'lost' : null;
    if (!own.some((ip) => beside[0].includes(ip))) return null;
    if (!txt.length) return 'maybe';
    const everywhere = (await net.resolveTxt(`${label}.${parents[0]}`).catch(none2)).map((x) => x.join(''));
    return txt.every((x) => everywhere.includes(x)) ? 'maybe' : null;
  };
  const none2 = (e: unknown): string[][] => { if (absent(e)) return []; throw e; };
  try {
    return await Promise.race([look(), new Promise<null>((r) => { timer = setTimeout(() => r(null), 6000); })]);
  } catch { return null; } finally { clearTimeout(timer); }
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
  async createRecord(zone: DnsZone, r: RecordInput) {
    const same = this.z(zone).records.filter((x) => x.name === r.name);
    if (same.some((x) => x.type === r.type && x.content === r.content)) throw new Error('Cloudflare : An identical record already exists.');
    if (same.length && (r.type === 'CNAME' || same.some((x) => x.type === 'CNAME'))) throw new Error('Cloudflare : An A, AAAA, or CNAME record with that host already exists.');
    const rec = { ...r, id: `r${++this.seq}` }; this.z(zone).records.push(rec); return rec;
  }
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
