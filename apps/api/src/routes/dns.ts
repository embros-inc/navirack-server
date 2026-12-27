/**
 * DNS management. A client owner (or the hosting team) connects a Cloudflare account with an API token,
 * links some of its zones, and manages records and zone security settings from the panel. Without
 * Cloudflare, zones can live on the server's own authoritative DNS (PowerDNS): the client points its
 * domain's name servers to the platform's.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertNotPrivateForStaff, envFor, hiddenFromStaff, isStaff, notPrivateSql } from '../app-context.js';
import { audit, decryptSecret, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { serverTarget } from './certs.js';
import { addRecord, CF_SETTINGS, keepWildcard, normalizeRecord, type CfSetting, type DnsProvider, type DnsZone } from '../lib/dns.js';
import { servedNames } from '../services/served-names.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/**
 * The DNS zone managed in the panel that holds a name, when this person may change it: the team (except a private
 * customer's), or the owner of the customer it belongs to. `clientId`: only that customer's zones, or the platform's
 * own for the team; without it, the platform's own only.
 */
export async function dnsZoneOf(ctx: Ctx, a: Actor, name: string, clientId: number | null = null): Promise<{ zone: DnsZone; provider: DnsProvider } | null> {
  const staff = isStaff(a);
  if (!staff && (a.clientId !== clientId || a.clientRole !== 'owner')) return null;
  const labels = name.split('.');
  const row = (await ctx.db.query(`SELECT z.*, a.credentials_enc FROM dns_zones z LEFT JOIN dns_accounts a ON a.id=z.account_id
      WHERE z.name = ANY($1::text[]) AND (z.client_id=$2 OR ($3::boolean AND z.client_id IS NULL)) ORDER BY length(z.name) DESC LIMIT 1`,
    [labels.map((_, i) => labels.slice(i).join('.')), clientId, staff])).rows[0];
  if (!row || (staff && await hiddenFromStaff(ctx.db, a, row.client_id))) return null;
  const provider = row.provider === 'cloudflare' ? ctx.dns.cloudflare(decryptSecret(ctx.cfg.appKey, row.credentials_enc)) : ctx.dns.local;
  return provider ? { zone: { ref: row.provider_ref, name: row.name, status: 'active', nameServers: [] }, provider } : null;
}

export function registerDns(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  /** Owners manage their client's DNS; staff manage everything (client_id given, or null for the platform's own). */
  const scope = (a: Actor) => {
    if (isStaff(a)) return null;
    if (!a.clientId || a.clientRole !== 'owner') throw forbidden();
    return a.clientId;
  };
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { if (e instanceof HttpError || e instanceof z.ZodError) throw e; throw new HttpError(502, (e as Error).message); } };

  async function accountFor(a: Actor, accountId: number) {
    const acc = (await db.query(`SELECT * FROM dns_accounts WHERE id=$1`, [accountId])).rows[0];
    const s = scope(a);
    if (!acc || (s !== null && acc.client_id !== s) || await hiddenFromStaff(db, a, acc.client_id)) throw notFound('Compte DNS');
    return { acc, provider: ctx.dns.cloudflare(decryptSecret(ctx.cfg.appKey, acc.credentials_enc)) };
  }
  async function zoneFor(a: Actor, zoneId: number): Promise<{ row: any; zone: DnsZone; provider: DnsProvider }> {
    const row = (await db.query(`SELECT z.*, a.credentials_enc FROM dns_zones z LEFT JOIN dns_accounts a ON a.id=z.account_id WHERE z.id=$1`, [zoneId])).rows[0];
    const s = scope(a);
    if (!row || (s !== null && row.client_id !== s) || await hiddenFromStaff(db, a, row.client_id)) throw notFound('Zone DNS');
    const provider = row.provider === 'cloudflare' ? ctx.dns.cloudflare(decryptSecret(ctx.cfg.appKey, row.credentials_enc)) : ctx.dns.local;
    if (!provider) throw new HttpError(503, t('The server DNS is not installed (installer --with-dns option)'));
    return { row, zone: { ref: row.provider_ref, name: row.name, status: 'active', nameServers: [] }, provider };
  }
  const log = (a: Actor, clientId: number | null, action: string, details: Record<string, unknown>) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId, action, details });

  app.get('/api/dns', async (req) => {
    const a = me(req); const s = scope(a);
    const accounts = (await db.query(`SELECT a.id, a.client_id, c.name AS client_name, a.provider, a.label, a.last_check_ok, a.last_check_detail, a.created_at
                                        FROM dns_accounts a LEFT JOIN clients c ON c.id=a.client_id WHERE ($1::int IS NULL AND ${notPrivateSql('a.client_id')}) OR a.client_id=$1 ORDER BY a.label`, [s])).rows;
    const zones = (await db.query(`SELECT z.id, z.client_id, c.name AS client_name, z.provider, z.account_id, z.name, z.created_at
                                     FROM dns_zones z LEFT JOIN clients c ON c.id=z.client_id WHERE ($1::int IS NULL AND ${notPrivateSql('z.client_id')}) OR z.client_id=$1 ORDER BY z.name`, [s])).rows;
    const nameServers = (process.env.NAVIRACK_NAMESERVERS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    return { accounts, zones, local: { available: !!ctx.dns.local, nameServers }, target: ctx.dns.target };
  });

  // ---------------------------------------------------------------- Cloudflare accounts
  app.post('/api/dns/accounts', async (req) => {
    const a = me(req); const s = scope(a);
    const b = z.object({ label: z.string().trim().min(2).max(60), token: z.string().trim().min(20).max(200), client_id: z.number().int().nullable().optional() }).parse(req.body);
    const clientId = s ?? b.client_id ?? null;
    await assertNotPrivateForStaff(db, a, clientId);
    const check = await ctx.dns.cloudflare(b.token).verify();
    if (!check.ok) throw new HttpError(422, t('Cloudflare token refused: {detail}', { detail: check.detail }));
    const row = (await db.query(`INSERT INTO dns_accounts (client_id, provider, label, credentials_enc, last_check_ok, last_check_detail, created_by) VALUES ($1,'cloudflare',$2,$3,TRUE,$4,$5)
                                 RETURNING id, client_id, provider, label, last_check_ok, last_check_detail, created_at`, [clientId, b.label, encryptSecret(ctx.cfg.appKey, b.token), check.detail, a.id])).rows[0];
    await log(a, clientId, 'dns.account_connected', { label: b.label, provider: 'cloudflare' });
    return row;
  });

  app.delete('/api/dns/accounts/:id', async (req) => {
    const a = me(req);
    const { acc } = await accountFor(a, id.parse((req.params as any).id));
    await db.query(`DELETE FROM dns_accounts WHERE id=$1`, [acc.id]); // its linked zones go with it (records stay at Cloudflare)
    await log(a, acc.client_id, 'dns.account_removed', { label: acc.label });
    return { ok: true };
  });

  app.get('/api/dns/accounts/:id/zones', async (req) => {
    const a = me(req);
    const { acc, provider } = await accountFor(a, id.parse((req.params as any).id));
    const zones = await wrap(() => provider.listZones());
    const linked = new Set((await db.query(`SELECT name FROM dns_zones`)).rows.map((r: any) => r.name));
    await db.query(`UPDATE dns_accounts SET last_check_ok=TRUE, last_check_detail=$2 WHERE id=$1`, [acc.id, `${zones.length} zone(s)`]);
    return zones.map((zn) => ({ ...zn, linked: linked.has(zn.name) }));
  });

  // ---------------------------------------------------------------- zones
  app.post('/api/dns/zones', async (req) => {
    const a = me(req); const s = scope(a);
    const b = z.discriminatedUnion('provider', [
      z.object({ provider: z.literal('cloudflare'), account_id: z.number().int(), ref: z.string().min(1).max(100) }),
      z.object({ provider: z.literal('local'), name: z.string().trim().toLowerCase().regex(DOMAIN, t('Invalid domain name')), client_id: z.number().int().nullable().optional() }),
    ]).parse(req.body);
    if (b.provider === 'cloudflare') {
      const { acc, provider } = await accountFor(a, b.account_id);
      const zn = (await wrap(() => provider.listZones())).find((x) => x.ref === b.ref);
      if (!zn) throw notFound('Zone Cloudflare');
      if ((await db.query(`SELECT 1 FROM dns_zones WHERE name=$1`, [zn.name])).rows.length) throw new HttpError(409, t('{name} is already managed in the panel', { name: zn.name }));
      const row = (await db.query(`INSERT INTO dns_zones (client_id, provider, account_id, name, provider_ref, created_by) VALUES ($1,'cloudflare',$2,$3,$4,$5) RETURNING *`, [acc.client_id, acc.id, zn.name, zn.ref, a.id])).rows[0];
      await log(a, acc.client_id, 'dns.zone_linked', { zone: zn.name, provider: 'cloudflare' });
      return { ...row, nameServers: zn.nameServers };
    }
    if (!ctx.dns.local) throw new HttpError(503, t('The server DNS is not installed (installer --with-dns option)'));
    if ((await db.query(`SELECT 1 FROM dns_zones WHERE name=$1`, [b.name])).rows.length) throw new HttpError(409, t('{name} is already managed in the panel', { name: b.name }));
    const clientId = s ?? b.client_id ?? null;
    await assertNotPrivateForStaff(db, a, clientId);
    const zn = await wrap(() => ctx.dns.local!.createZone!(b.name));
    const row = (await db.query(`INSERT INTO dns_zones (client_id, provider, name, provider_ref, created_by) VALUES ($1,'local',$2,$3,$4) RETURNING *`, [clientId, zn.name, zn.ref, a.id])).rows[0];
    await log(a, clientId, 'dns.zone_created', { zone: zn.name, provider: 'local' });
    return { ...row, nameServers: zn.nameServers };
  });

  app.delete('/api/dns/zones/:id', async (req) => {
    const a = me(req);
    const { row, provider } = await zoneFor(a, id.parse((req.params as any).id));
    const b = z.object({ confirm: z.string() }).parse(req.body ?? {});
    if (b.confirm !== row.name) throw new HttpError(422, t('Type “{name}” to confirm', { name: row.name }));
    // Local zones are deleted from the server; Cloudflare zones are only unlinked from the panel.
    if (row.provider === 'local') await wrap(() => provider.deleteZone!(row.provider_ref));
    await db.query(`DELETE FROM dns_zones WHERE id=$1`, [row.id]);
    await log(a, row.client_id, row.provider === 'local' ? 'dns.zone_deleted' : 'dns.zone_unlinked', { zone: row.name });
    return { ok: true };
  });

  // ---------------------------------------------------------------- records
  app.get('/api/dns/zones/:id/records', async (req) => {
    const { row, zone, provider } = await zoneFor(me(req), id.parse((req.params as any).id));
    const records = await wrap(() => provider.listRecords(zone));
    return { zone: { id: row.id, name: row.name, provider: row.provider }, records: records.sort((x, y) => x.name.localeCompare(y.name) || x.type.localeCompare(y.type)) };
  });
  app.post('/api/dns/zones/:id/records', async (req) => {
    const a = me(req);
    const { row, zone, provider } = await zoneFor(a, id.parse((req.params as any).id));
    const r = normalizeRecord(row.name, req.body);
    if (r.proxied && row.provider !== 'cloudflare') r.proxied = null;
    const served = await servedNames(db, ctx.cfg.publicUrl);
    const out = await wrap(() => addRecord(provider, zone, r, { served }));
    await log(a, row.client_id, 'dns.record_created', { zone: row.name, type: r.type, name: r.name });
    return out;
  });
  app.put('/api/dns/zones/:id/records/:rid', async (req) => {
    const a = me(req);
    const { row, zone, provider } = await zoneFor(a, id.parse((req.params as any).id));
    const r = normalizeRecord(row.name, req.body);
    const rid = String((req.params as any).rid);
    const old = (await wrap(() => provider.listRecords(zone))).find((x) => x.id === rid);
    // A record that takes another name or another type: like a new one.
    if (old && (old.name !== r.name || old.type !== r.type)) { const served = await servedNames(db, ctx.cfg.publicUrl); await wrap(() => keepWildcard(provider, zone, r, { served, without: rid })); }
    const out = await wrap(() => provider.updateRecord(zone, rid, r));
    await log(a, row.client_id, 'dns.record_updated', { zone: row.name, type: r.type, name: r.name });
    return out;
  });
  app.delete('/api/dns/zones/:id/records/:rid', async (req) => {
    const a = me(req);
    const { row, zone, provider } = await zoneFor(a, id.parse((req.params as any).id));
    await wrap(() => provider.deleteRecord(zone, String((req.params as any).rid)));
    await log(a, row.client_id, 'dns.record_deleted', { zone: row.name });
    return { ok: true };
  });

  /** Points the domains of an environment that belong to this zone at the server (A record, replacing A/AAAA/CNAME on those names). */
  app.post('/api/dns/zones/:id/point', async (req) => {
    const a = me(req);
    const { row, zone, provider } = await zoneFor(a, id.parse((req.params as any).id));
    const b = z.object({ environment_id: z.number().int(), proxied: z.boolean().default(false) }).parse(req.body);
    const env = await envFor(db, a, b.environment_id, 'settings');
    if (env.client_id !== row.client_id && !isStaff(a)) throw forbidden();
    // The address of the server that hosts this environment (several servers: not always the panel's).
    const target = await serverTarget(db, env.id, ctx.dns.target);
    if (!target) throw new HttpError(503, t('Public address of this site\'s server unknown: fill it in under Servers'));
    const names = (env.domains as string[]).filter((d) => d === row.name || d.endsWith(`.${row.name}`));
    if (!names.length) throw new HttpError(422, t('No domain of this environment belongs to {name}', { name: row.name }));
    const served = await servedNames(db, ctx.cfg.publicUrl);
    for (const n of names) {
      const existing = await wrap(() => provider.listRecords(zone)); // again for each name: the one before may have written this one's address
      for (const r of existing.filter((x) => x.name === n && ['A', 'AAAA', 'CNAME'].includes(x.type))) await wrap(() => provider.deleteRecord(zone, r.id));
      await wrap(() => addRecord(provider, zone, { type: 'A', name: n, content: target, ttl: 300, priority: null, proxied: row.provider === 'cloudflare' ? b.proxied : null }, { served }));
    }
    await log(a, row.client_id, 'dns.pointed', { zone: row.name, environment: env.name, names });
    return { names, target };
  });

  // ---------------------------------------------------------------- Cloudflare security settings and cache
  app.get('/api/dns/zones/:id/security', async (req) => {
    const { row, zone, provider } = await zoneFor(me(req), id.parse((req.params as any).id));
    if (row.provider !== 'cloudflare' || !provider.getSettings) throw new HttpError(422, t('Security settings available for Cloudflare zones'));
    return { settings: await wrap(() => provider.getSettings!(zone)), allowed: CF_SETTINGS };
  });
  app.put('/api/dns/zones/:id/security', async (req) => {
    const a = me(req);
    const { row, zone, provider } = await zoneFor(a, id.parse((req.params as any).id));
    if (row.provider !== 'cloudflare' || !provider.setSetting) throw new HttpError(422, t('Security settings available for Cloudflare zones'));
    const b = z.object({ setting: z.enum(Object.keys(CF_SETTINGS) as [CfSetting, ...CfSetting[]]), value: z.string() }).parse(req.body);
    if (!(CF_SETTINGS[b.setting] as readonly string[]).includes(b.value)) throw new HttpError(422, t('Value refused for {setting}', { setting: b.setting }));
    // Flexible SSL sends visitors' traffic unencrypted between Cloudflare and the server: refused here.
    if (b.setting === 'ssl' && (b.value === 'flexible' || b.value === 'off')) throw new HttpError(422, t('SSL mode refused: the server has a certificate, use “full” or “strict” (“flexible” leaves traffic unencrypted up to the server)'));
    await wrap(() => provider.setSetting!(zone, b.setting, b.value));
    await log(a, row.client_id, 'dns.security_changed', { zone: row.name, ...b });
    return { ok: true };
  });
  app.post('/api/dns/zones/:id/purge', async (req) => {
    const a = me(req);
    const { row, zone, provider } = await zoneFor(a, id.parse((req.params as any).id));
    if (!provider.purgeCache) throw new HttpError(422, t('Cache available for Cloudflare zones'));
    await wrap(() => provider.purgeCache!(zone));
    await log(a, row.client_id, 'dns.cache_purged', { zone: row.name });
    return { ok: true };
  });
}
