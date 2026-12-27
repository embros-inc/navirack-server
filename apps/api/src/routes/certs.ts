/**
 * Cloudflare "Full (strict)" for a site, in one click from its Domains tab: end-to-end encryption between
 * Cloudflare and the server, with a certificate the edge verifies.
 *
 * Let's Encrypt over HTTP-01 does not fit behind the orange cloud (with "Always use HTTPS", the challenge comes
 * back over HTTPS to an origin whose certificate Cloudflare refuses: error 526). So, per site and Cloudflare zone:
 *   1. the panel issues a Cloudflare Origin CA certificate (15 years) with the client's token, the private key
 *      generated here, encrypted at rest, never shown;
 *   2. the agent of the site's own server installs it in its proxy, and those domains leave the Let's Encrypt
 *      resolver (routes only: the site keeps running);
 *   3. the domains are pointed at that server's address, through Cloudflare's proxy;
 *   4. the panel connects to that address with each domain's SNI and checks that the very same certificate
 *      is served;
 *   5. only then the zone switches to "strict" (a zone-wide setting: when other proxied names of the zone live
 *      elsewhere, the user confirms first, since their origins need a valid certificate too).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import tls from 'node:tls';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, decryptSecret, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { addRecord, ORIGIN_CERT_DAYS, type DnsProvider, type DnsRecord, type DnsZone } from '../lib/dns.js';
import { certInfo, csr, newKey } from '../lib/x509.js';
import { AcmeClient, LETSENCRYPT } from '../lib/acme.js';
import type { KeyObject } from 'node:crypto';
import type { Queryable } from '../db/index.js';
import { servedNames } from '../services/served-names.js';
import { t } from '../lib/i18n.js';
import { PRIMARY_SERVER_JOIN } from '../lib/placement.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();

/** Certificate served at address:443 for a server name (SHA-256 of the leaf, hex). */
export type OriginProbe = (address: string, servername: string) => Promise<{ fingerprint: string | null; error?: string }>;
export const defaultOriginProbe: OriginProbe = (address, servername) => new Promise((resolve) => {
  const s = tls.connect({ host: address, port: 443, servername, rejectUnauthorized: false, timeout: 8000 }, () => {
    const c = s.getPeerCertificate();
    resolve({ fingerprint: c?.fingerprint256 ? c.fingerprint256.replace(/:/g, '').toLowerCase() : null });
    s.end();
  });
  s.on('timeout', () => { s.destroy(); resolve({ fingerprint: null, error: t('timed out (port 443)') }); });
  s.on('error', (e) => resolve({ fingerprint: null, error: e.message }));
});

/**
 * The address DNS records of an environment point to: its server's public address when set, otherwise
 * DNS_TARGET for the panel's own host and the address its agent connects from for the others.
 */
export async function serverTarget(db: Queryable, envId: number, fallback: string | null): Promise<string | null> {
  const s = (await db.query(`SELECT s.public_ip, s.is_local, s.agent_ip FROM environments e ${PRIMARY_SERVER_JOIN} WHERE e.id=$1`, [envId])).rows[0];
  if (!s) return fallback;
  return addressOf(s, fallback);
}
export const addressOf = (s: { public_ip: string | null; is_local: boolean; agent_ip: string | null }, fallback: string | null) =>
  s.public_ip ?? (s.is_local ? fallback : s.agent_ip ?? null);

/**
 * Every address that serves an environment's traffic: its primary server first, then the replicas (a standby takes no
 * traffic until it is promoted). A one-server environment gets one address, the same as serverTarget. A domain is
 * well pointed when it resolves to any of them (docs/adr/0003-ha-ready-contracts.md).
 */
export async function entryTargets(db: Queryable, envId: number, fallback: string | null): Promise<string[]> {
  const rows = (await db.query(
    `SELECT s.public_ip, s.is_local, s.agent_ip FROM environment_placements p JOIN servers s ON s.id=p.server_id
      WHERE p.environment_id=$1 AND p.role IN ('primary','replica') ORDER BY (p.role='primary') DESC, s.id`, [envId])).rows;
  if (!rows.length) { const one = await serverTarget(db, envId, fallback); return one ? [one] : []; }
  return [...new Set(rows.map((r: any) => addressOf(r, fallback)).filter((a: string | null): a is string => !!a))];
}

/**
 * Let's Encrypt over DNS-01 in a zone the panel manages: TXT _acme-challenge.<name> written with the zone's
 * provider (the client's Cloudflare token), removed afterwards. One ACME account per directory, its key
 * encrypted with the panel's key.
 */
export async function issueLetsEncrypt(ctx: Ctx, provider: DnsProvider, zone: DnsZone, names: string[], key: KeyObject): Promise<string> {
  const directory = ctx.acme?.directory ?? process.env.ACME_DIRECTORY ?? LETSENCRYPT;
  const row = (await ctx.db.query(`SELECT * FROM acme_accounts WHERE directory=$1`, [directory])).rows[0];
  const keyPem = row ? decryptSecret(ctx.cfg.appKey, row.key_enc) : AcmeClient.newAccountKey();
  const served = await servedNames(ctx.db, ctx.cfg.publicUrl);
  const client = new AcmeClient({ directory, email: ctx.acme?.email ?? process.env.ACME_EMAIL ?? null, fetch: ctx.acme?.fetch, waitMs: ctx.acme?.waitMs, pollMs: ctx.acme?.pollMs },
    { keyPem, kid: row?.kid ?? null });
  const account = await client.register();
  if (!row) await ctx.db.query(`INSERT INTO acme_accounts (directory, key_enc, kid) VALUES ($1,$2,$3) ON CONFLICT (directory) DO NOTHING`, [directory, encryptSecret(ctx.cfg.appKey, keyPem), account.kid]);
  return client.issue(names, key, {
    add: async (d, value) => (await addRecord(provider, zone, { type: 'TXT', name: `_acme-challenge.${d}`, content: value, ttl: 60, priority: null, proxied: null }, { served })).id,
    remove: async (_d, ref) => { await provider.deleteRecord(zone, ref); },
  });
}

/** Hands the site's whole set of own certificates to its server's agent (nothing to do when it has none). */
export async function installCerts(ctx: Ctx, env: { id: number; slug: string; domains: string[] }) {
  const rows = (await ctx.db.query(`SELECT * FROM environment_certs WHERE environment_id=$1 ORDER BY id`, [env.id])).rows;
  if (!rows.length) return;
  await ctx.agent.engineCert(env.slug, rows.map((c: any) => ({ cert: c.cert_pem, key: decryptSecret(ctx.cfg.appKey, c.key_enc), domains: (c.domains as string[]).filter((d) => env.domains.includes(d)) }))
    .filter((c) => c.domains.length));
}

/**
 * Renews the Let's Encrypt certificates expiring within 30 days (daily job), and installs them on the sites'
 * servers. A failure is logged and retried the next day; the current certificate keeps serving meanwhile.
 */
export async function renewLetsEncrypt(ctx: Ctx, now = new Date()) {
  const rows = (await ctx.db.query(`SELECT c.*, z.provider_ref, z.name AS zone_name, a.credentials_enc, e.slug, e.domains AS env_domains, s.client_id
                                      FROM environment_certs c JOIN dns_zones z ON z.id=c.zone_id JOIN dns_accounts a ON a.id=z.account_id
                                      JOIN environments e ON e.id=c.environment_id JOIN sites s ON s.id=e.site_id
                                     WHERE c.kind='letsencrypt' AND c.not_after < $1::timestamptz + interval '30 days'`, [now.toISOString()])).rows;
  const out = { renewed: 0, failed: 0 };
  for (const r of rows) {
    const names = (r.domains as string[]).filter((d) => (r.env_domains as string[]).includes(d));
    try {
      if (!names.length) throw new Error(t('none of this site\'s domains is left in this certificate'));
      const provider = ctx.dns.cloudflare(decryptSecret(ctx.cfg.appKey, r.credentials_enc));
      const k = newKey();
      const chain = await issueLetsEncrypt(ctx, provider, { ref: r.provider_ref, name: r.zone_name, status: 'active', nameServers: [] }, names, k.key);
      const info = certInfo(chain);
      await ctx.db.query(`UPDATE environment_certs SET domains=$2, cert_pem=$3, key_enc=$4, fingerprint=$5, not_after=$6 WHERE id=$1`,
        [r.id, JSON.stringify(names), chain, encryptSecret(ctx.cfg.appKey, k.pem), info.fingerprint, info.notAfter]);
      await installCerts(ctx, { id: r.environment_id, slug: r.slug, domains: r.env_domains });
      await audit(ctx.db, { actorId: null, clientId: r.client_id, environmentId: r.environment_id, action: 'certificate.renewed', details: { domains: names, until: info.notAfter } });
      out.renewed++;
    } catch (e) {
      await audit(ctx.db, { actorId: null, clientId: r.client_id, environmentId: r.environment_id, action: 'certificate.renew_failed', details: { domains: r.domains, error: (e as Error).message } });
      out.failed++;
    }
  }
  return out;
}

const inZone = (d: string, zone: string) => d === zone || d.endsWith(`.${zone}`);
const WEB = ['A', 'AAAA', 'CNAME'];

export function registerCerts(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const probe = () => ctx.originProbe ?? defaultOriginProbe;
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (e) { if (e instanceof HttpError || e instanceof z.ZodError) throw e; throw new HttpError(502, (e as Error).message); } };

  /** Settings permission on the site, and the client's own DNS: its owner, or the hosting team. */
  async function load(a: Actor, envId: number) {
    const env = await envFor(db, a, envId, 'settings');
    if (!isStaff(a) && a.clientRole !== 'owner') throw forbidden();
    return env;
  }
  /** Cloudflare zones of the site's client (or the platform's own, for the hosting team) holding its domains. */
  async function zonesOf(a: Actor, env: any) {
    const rows = (await db.query(`SELECT z.*, a.credentials_enc FROM dns_zones z JOIN dns_accounts a ON a.id=z.account_id
                                   WHERE z.provider='cloudflare' AND (z.client_id=$1 OR ($2::boolean AND z.client_id IS NULL)) ORDER BY length(z.name) DESC`, [env.client_id, isStaff(a)])).rows;
    const domains: string[] = (env.domains as string[]).filter((d) => !d.endsWith('.localhost'));
    const byZone = new Map<number, { row: any; names: string[] }>();
    for (const d of domains) {
      const row = rows.find((r: any) => inZone(d, r.name)); // longest zone name first
      if (!row) continue;
      if (!byZone.has(row.id)) byZone.set(row.id, { row, names: [] });
      byZone.get(row.id)!.names.push(d);
    }
    return { domains, zones: [...byZone.values()].map((x) => ({ ...x,
      zone: { ref: x.row.provider_ref, name: x.row.name, status: 'active', nameServers: [] } as DnsZone,
      provider: ctx.dns.cloudflare(decryptSecret(ctx.cfg.appKey, x.row.credentials_enc)) as DnsProvider })) };
  }
  const certsOf = async (envId: number) => (await db.query(`SELECT * FROM environment_certs WHERE environment_id=$1 ORDER BY id`, [envId])).rows;
  /** Hands the site's whole set of certificates to its server's agent. */
  const push = async (env: any) => {
    const rows = await certsOf(env.id);
    try {
      return await ctx.agent.engineCert(env.slug, rows.map((r: any) => ({ cert: r.cert_pem, key: decryptSecret(ctx.cfg.appKey, r.key_enc), domains: (r.domains as string[]).filter((d) => (env.domains as string[]).includes(d)) }))
        .filter((c) => c.domains.length));
    } catch (e) {
      const m = (e as Error).message;
      throw new HttpError(409, /Navirack's proxy/.test(m) ? 'Certificats propres : il faut le moteur natif avec le proxy Navirack sur le serveur de ce site' : t('Installing the certificate on the server: {m}', { m }));
    }
  };
  const log = (a: Actor, env: any, action: string, details: Record<string, unknown>) =>
    audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action, details });

  // ---------------------------------------------------------------- widget state
  app.get('/api/environments/:id/cloudflare', async (req) => {
    const a = me(req);
    const env = await load(a, id.parse((req.params as any).id));
    const target = await serverTarget(db, env.id, ctx.dns.target);
    const { domains, zones } = await zonesOf(a, env);
    const certs = await certsOf(env.id);
    let installed: { fingerprint: string }[] | null = null;
    try { installed = await ctx.agent.engineCertInfo(env.slug); } catch { /* server unreachable: shown as unknown */ }
    const certFor = (d: string) => certs.find((c: any) => (c.domains as string[]).includes(d));
    const zoneOut = [];
    for (const z of zones) {
      let records: DnsRecord[] = [], ssl: string | null = null, error: string | null = null;
      try {
        records = await z.provider.listRecords(z.zone);
        ssl = (await z.provider.getSettings?.(z.zone))?.ssl ?? null;
      } catch (e) { error = (e as Error).message; }
      const covered = new Set(certs.flatMap((c: any) => c.domains as string[]));
      zoneOut.push({ id: z.row.id, name: z.row.name, ssl, error,
        // Proxied names of the zone without a certificate from the panel: "strict" needs a valid one on their origin too.
        others: [...new Set(records.filter((r) => WEB.includes(r.type) && r.proxied && !z.names.includes(r.name) && !covered.has(r.name)).map((r) => r.name))],
        domains: z.names.map((d) => {
          const recs = records.filter((r) => r.name === d && WEB.includes(r.type));
          const c = certFor(d);
          return { domain: d, records: recs.map((r) => ({ type: r.type, content: r.content, proxied: !!r.proxied })),
            pointed: recs.length > 0 && recs.every((r) => r.type === 'A' && r.content === target), proxied: recs.length > 0 && recs.every((r) => r.proxied),
            cert: c ? { id: c.id, kind: c.kind, not_after: c.not_after, installed: installed ? installed.some((i) => i.fingerprint === c.fingerprint) : null } : null };
        }) });
    }
    const inZones = new Set(zones.flatMap((z) => z.names));
    return { supported: !!ctx.orch.updateRoutes, target, zones: zoneOut, outside: domains.filter((d) => !inZones.has(d)),
      certs: certs.map((c: any) => ({ id: c.id, kind: c.kind, zone_id: c.zone_id, domains: c.domains, not_after: c.not_after, created_at: c.created_at })) };
  });

  // ---------------------------------------------------------------- one click: Full (strict)
  app.post('/api/environments/:id/cloudflare/strict', async (req) => {
    const a = me(req);
    const env = await load(a, id.parse((req.params as any).id));
    const b = z.object({ zone_id: z.number().int(), confirm_zone: z.boolean().default(false),
      // origin: Cloudflare Origin CA, trusted by Cloudflare only (15 years); letsencrypt: trusted everywhere, DNS-01, renewed by the panel.
      kind: z.enum(['origin', 'letsencrypt']).default('origin'),
      // Let's Encrypt only: a name may stay outside Cloudflare's proxy (its certificate is trusted by browsers too).
      proxied: z.boolean().default(true) }).parse(req.body);
    const kind = b.kind === 'origin' ? 'cloudflare_origin' : 'letsencrypt';
    const proxied = b.kind === 'origin' ? true : b.proxied;
    if (!ctx.orch.updateRoutes) throw new HttpError(409, t('Own certificates: this site\'s server needs the native engine with the Navirack proxy'));
    const target = await serverTarget(db, env.id, ctx.dns.target);
    if (!target) throw new HttpError(503, t('Public address of this site\'s server unknown: fill it in under Servers'));
    const { zones } = await zonesOf(a, env);
    const zn = zones.find((x) => x.row.id === b.zone_id);
    if (!zn) throw notFound(t('Cloudflare zone of this site'));
    const { zone, provider, names } = zn;
    const steps: { step: string; ok: boolean; detail: string }[] = [];

    // Other proxied names of the zone: switching the whole zone to strict affects them too. Asked before any change.
    const records = await wrap(() => provider.listRecords(zone));
    const covered = new Set((await db.query(`SELECT d FROM environment_certs, jsonb_array_elements_text(domains) d`)).rows.map((r: any) => r.d));
    const others = [...new Set(records.filter((r) => WEB.includes(r.type) && r.proxied && !names.includes(r.name) && !covered.has(r.name)).map((r) => r.name))];
    if (others.length && !b.confirm_zone) return { status: 'confirm', others, steps };

    // 1. Certificate: reuse the zone's when it still covers every name, otherwise a new one.
    const current = (await certsOf(env.id)).filter((c: any) => c.zone_id === zn.row.id);
    let cert = current.find((c: any) => c.kind === kind && names.every((d) => (c.domains as string[]).includes(d)) && new Date(c.not_after).getTime() > Date.now() + 30 * 86400_000);
    if (cert) steps.push({ step: 'certificate', ok: true, detail: t('Existing certificate (until {value})', { value: new Date(cert.not_after).toLocaleDateString('fr-FR') }) });
    else if (kind === 'letsencrypt') {
      const k = newKey();
      let chain: string;
      try { chain = await issueLetsEncrypt(ctx, provider, zone, names, k.key); } catch (e) {
        steps.push({ step: 'certificate', ok: false, detail: (e as Error).message });
        await log(a, env, 'cloudflare.strict_failed', { zone: zn.row.name, step: 'certificate', kind });
        return { status: 'failed', steps };
      }
      const info = certInfo(chain);
      cert = (await db.query(`INSERT INTO environment_certs (environment_id, zone_id, kind, domains, cert_pem, key_enc, fingerprint, not_after, created_by)
                              VALUES ($1,$2,'letsencrypt',$3,$4,$5,$6,$7,$8) RETURNING *`,
        [env.id, zn.row.id, JSON.stringify(names), chain, encryptSecret(ctx.cfg.appKey, k.pem), info.fingerprint, info.notAfter, a.id])).rows[0];
      steps.push({ step: 'certificate', ok: true, detail: t('Let\'s Encrypt certificate issued for {names} (DNS validation), valid until {value}, renewed automatically', { names: names.join(', '), value: info.notAfter.toLocaleDateString('fr-FR') }) });
    } else {
      if (!provider.createOriginCert) throw new HttpError(422, t('This provider does not issue origin certificates'));
      const k = newKey();
      const oc = await wrap(() => provider.createOriginCert!(names, csr(k.key, names), ORIGIN_CERT_DAYS));
      const info = certInfo(oc.certificate);
      cert = (await db.query(`INSERT INTO environment_certs (environment_id, zone_id, kind, domains, cert_pem, key_enc, provider_ref, fingerprint, not_after, created_by)
                              VALUES ($1,$2,'cloudflare_origin',$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [env.id, zn.row.id, JSON.stringify(names), oc.certificate, encryptSecret(ctx.cfg.appKey, k.pem), oc.id, info.fingerprint, info.notAfter, a.id])).rows[0];
      steps.push({ step: 'certificate', ok: true, detail: t('Cloudflare Origin CA certificate issued for {value}, valid until {value2}', { value: names.join(', '), value2: info.notAfter.toLocaleDateString('fr-FR') }) });
    }
    // The replaced certificates of this zone leave the panel (and are revoked) once the new one is installed.
    const replaced = current.filter((c: any) => c.id !== cert.id);
    if (replaced.length) await db.query(`DELETE FROM environment_certs WHERE id = ANY($1::int[])`, [replaced.map((c: any) => c.id)]);

    // 2. Installed on the site's server.
    try { await push(env); } catch (e) {
      steps.push({ step: 'install', ok: false, detail: (e as Error).message });
      await log(a, env, 'cloudflare.strict_failed', { zone: zn.row.name, step: 'install' });
      return { status: 'failed', steps };
    }
    for (const c of replaced) if (c.provider_ref) await provider.revokeOriginCert?.(c.provider_ref).catch(() => undefined);
    steps.push({ step: 'install', ok: true, detail: t('Installed on the site\'s server, without a restart') });

    // 3. DNS: each name → the server, through Cloudflare's proxy (A/AAAA/CNAME of those names replaced).
    const served = await servedNames(db, ctx.cfg.publicUrl);
    for (const n of names) {
      // Read again for each name: the validation above, or the name before, may have written its address.
      const cur = (await wrap(() => provider.listRecords(zone))).filter((r) => r.name === n && WEB.includes(r.type));
      if (cur.length === 1 && cur[0].type === 'A' && cur[0].content === target && !!cur[0].proxied === proxied) continue;
      for (const r of cur) await wrap(() => provider.deleteRecord(zone, r.id));
      await wrap(() => addRecord(provider, zone, { type: 'A', name: n, content: target, ttl: proxied ? 1 : 300, priority: null, proxied }, { served }));
    }
    steps.push({ step: 'dns', ok: true, detail: proxied ? t('{value} → {target}, through the Cloudflare proxy', { value: names.join(', '), target }) : t('{value} → {target}, direct (outside the proxy)', { value: names.join(', '), target }) });

    // 4. The server answers each name with that certificate.
    const sim = ctx.agent.name === 'fake' && !ctx.originProbe;
    const bad: string[] = [];
    for (const n of names) {
      if (sim) { const i = await ctx.agent.engineCertInfo(env.slug); if (!i?.some((x) => x.fingerprint === cert.fingerprint && x.domains.includes(n))) bad.push(`${n} (certificat absent)`); continue; }
      const p = await probe()(target, n);
      if (p.fingerprint !== cert.fingerprint) bad.push(t('{n} ({value})', { n, value: p.error ?? 'un autre certificat est présenté' }));
    }
    if (bad.length) {
      steps.push({ step: 'verify', ok: false, detail: t('The server does not present the certificate yet: {value}. The zone was not switched to strict.', { value: bad.join(', ') }) });
      await log(a, env, 'cloudflare.strict_failed', { zone: zn.row.name, step: 'verify' });
      return { status: 'failed', steps };
    }
    steps.push({ step: 'verify', ok: true, detail: sim ? t('Certificate present on the server (simulation)') : t('{target} does present the certificate for {value}', { target, value: names.join(', ') }) });

    // 5. Zone in Full (strict).
    await wrap(() => provider.setSetting!(zone, 'ssl', 'strict'));
    steps.push({ step: 'strict', ok: true, detail: `Zone ${zn.row.name} en « Full (strict) »` });
    await log(a, env, 'cloudflare.strict_enabled', { zone: zn.row.name, names, others, kind, proxied });
    return { status: 'ok', steps };
  });

  // ---------------------------------------------------------------- manual: a certificate and its key, pasted
  /**
   * A certificate the user already has (Cloudflare Origin CA made in the Cloudflare dashboard, a certificate
   * bought elsewhere…), for the site's domains it covers. No DNS token needed. Those domains leave any other
   * certificate of the site (a domain is served by one certificate only) and leave Let's Encrypt.
   */
  app.post('/api/environments/:id/certs/manual', async (req) => {
    const a = me(req);
    const env = await load(a, id.parse((req.params as any).id));
    const b = z.object({ cert: z.string().trim().min(1).max(64 * 1024), key: z.string().trim().min(1).max(16 * 1024) }).parse(req.body);
    if (!ctx.orch.updateRoutes) throw new HttpError(409, t('Own certificates: this site\'s server needs the native engine with the Navirack proxy'));
    const certPem = b.cert.replace(/\r\n/g, '\n') + '\n';
    const keyPem = b.key.replace(/\r\n/g, '\n') + '\n';
    let leaf: X509Certificate;
    try { leaf = new X509Certificate(certPem); } catch { throw new HttpError(422, t('Unreadable certificate: paste the PEM text, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----')); }
    let key;
    try { key = createPrivateKey(keyPem); } catch { throw new HttpError(422, t('Unreadable private key: paste the PEM text, from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----')); }
    if (!leaf.checkPrivateKey(key)) throw new HttpError(422, t('This private key does not belong to this certificate'));
    const now = Date.now();
    if (new Date(leaf.validFrom).getTime() > now || new Date(leaf.validTo).getTime() < now) throw new HttpError(422, t('This certificate is not valid today (valid from {from} to {to})', { from: new Date(leaf.validFrom).toLocaleDateString('fr-FR'), to: new Date(leaf.validTo).toLocaleDateString('fr-FR') }));
    const domains = (env.domains as string[]).filter((d) => !d.endsWith('.localhost') && leaf.checkHost(d) !== undefined);
    if (!domains.length) throw new HttpError(422, t('This certificate covers none of this site\'s domains ({value})', { value: certInfo(certPem).hosts.join(', ') || leaf.subject }));
    const info = certInfo(certPem);
    const before = await certsOf(env.id);
    await db.tx(async (q) => {
      for (const c of before) {
        const left = (c.domains as string[]).filter((d) => !domains.includes(d));
        if (left.length === (c.domains as string[]).length) continue;
        if (left.length) await q.query(`UPDATE environment_certs SET domains=$2 WHERE id=$1`, [c.id, JSON.stringify(left)]);
        else await q.query(`DELETE FROM environment_certs WHERE id=$1`, [c.id]);
      }
      await q.query(`INSERT INTO environment_certs (environment_id, zone_id, kind, domains, cert_pem, key_enc, fingerprint, not_after, created_by)
                     VALUES ($1,NULL,'manual',$2,$3,$4,$5,$6,$7)`,
        [env.id, JSON.stringify(domains), certPem, encryptSecret(ctx.cfg.appKey, keyPem), info.fingerprint, info.notAfter, a.id]);
    });
    try { await push(env); } catch (e) {
      // Not installed: the previous set comes back, so the panel and the server stay in step.
      await db.tx(async (q) => {
        await q.query(`DELETE FROM environment_certs WHERE environment_id=$1`, [env.id]);
        for (const c of before) await q.query(`INSERT INTO environment_certs (id, environment_id, zone_id, kind, domains, cert_pem, key_enc, provider_ref, fingerprint, not_after, created_by, created_at)
                                                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [c.id, c.environment_id, c.zone_id, c.kind, JSON.stringify(c.domains), c.cert_pem, c.key_enc, c.provider_ref, c.fingerprint, c.not_after, c.created_by, c.created_at]);
      });
      throw e;
    }
    await log(a, env, 'certificate.imported', { domains, issuer: info.issuer, until: info.notAfter });
    return { domains, issuer: info.issuer, not_after: info.notAfter, fingerprint: info.fingerprint };
  });

  /** Installs the panel's certificates again (server reinstalled, site moved to another server). */
  app.post('/api/environments/:id/cloudflare/sync', async (req) => {
    const a = me(req);
    const env = await load(a, id.parse((req.params as any).id));
    const out = await push(env);
    await log(a, env, 'cloudflare.certs_synced', { count: out.length });
    return { installed: out.length };
  });

  /** Removes a certificate: revoked at Cloudflare, removed from the server (its names go back to Let's Encrypt). */
  app.delete('/api/environments/:id/cloudflare/certs/:cid', async (req) => {
    const a = me(req);
    const env = await load(a, id.parse((req.params as any).id));
    const c = (await db.query(`SELECT * FROM environment_certs WHERE id=$1 AND environment_id=$2`, [id.parse((req.params as any).cid), env.id])).rows[0];
    if (!c) throw notFound('Certificat');
    await db.query(`DELETE FROM environment_certs WHERE id=$1`, [c.id]);
    await push(env);
    if (c.provider_ref && c.zone_id) {
      const { zones } = await zonesOf(a, env);
      await zones.find((x) => x.row.id === c.zone_id)?.provider.revokeOriginCert?.(c.provider_ref).catch(() => undefined);
    }
    await log(a, env, 'cloudflare.cert_removed', { domains: c.domains });
    return { ok: true };
  });
}
