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
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { envFor, isStaff } from '../app-context.js';
import { audit, decryptSecret, encryptSecret, forbidden, HttpError, notFound } from '../lib/core.js';
import { ORIGIN_CERT_DAYS, type DnsProvider, type DnsRecord, type DnsZone } from '../lib/dns.js';
import { certInfo, csr, newKey } from '../lib/x509.js';
import type { Queryable } from '../db/index.js';
import { t } from '../lib/i18n.js';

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
  const s = (await db.query(`SELECT s.public_ip, s.is_local, s.agent_ip FROM environments e JOIN servers s ON s.id=e.server_id WHERE e.id=$1`, [envId])).rows[0];
  if (!s) return fallback;
  return s.public_ip ?? (s.is_local ? fallback : s.agent_ip ?? null);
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
      throw new HttpError(409, /GSM's proxy/.test(m) ? 'Certificats propres : il faut le moteur natif avec le proxy GSM sur le serveur de ce site' : t('Installing the certificate on the server: {m}', { m }));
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
            cert: c ? { id: c.id, not_after: c.not_after, installed: installed ? installed.some((i) => i.fingerprint === c.fingerprint) : null } : null };
        }) });
    }
    const inZones = new Set(zones.flatMap((z) => z.names));
    return { supported: !!ctx.orch.updateRoutes, target, zones: zoneOut, outside: domains.filter((d) => !inZones.has(d)),
      certs: certs.map((c: any) => ({ id: c.id, zone_id: c.zone_id, domains: c.domains, not_after: c.not_after, created_at: c.created_at })) };
  });

  // ---------------------------------------------------------------- one click: Full (strict)
  app.post('/api/environments/:id/cloudflare/strict', async (req) => {
    const a = me(req);
    const env = await load(a, id.parse((req.params as any).id));
    const b = z.object({ zone_id: z.number().int(), confirm_zone: z.boolean().default(false) }).parse(req.body);
    if (!ctx.orch.updateRoutes) throw new HttpError(409, t('Own certificates: this site\'s server needs the native engine with the GSM proxy'));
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
    let cert = current.find((c: any) => names.every((d) => (c.domains as string[]).includes(d)) && new Date(c.not_after).getTime() > Date.now() + 30 * 86400_000);
    if (cert) steps.push({ step: 'certificate', ok: true, detail: t('Existing certificate (until {value})', { value: new Date(cert.not_after).toLocaleDateString('fr-FR') }) });
    else {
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
    for (const n of names) {
      const cur = records.filter((r) => r.name === n && WEB.includes(r.type));
      if (cur.length === 1 && cur[0].type === 'A' && cur[0].content === target && cur[0].proxied) continue;
      for (const r of cur) await wrap(() => provider.deleteRecord(zone, r.id));
      await wrap(() => provider.createRecord(zone, { type: 'A', name: n, content: target, ttl: 1, priority: null, proxied: true }));
    }
    steps.push({ step: 'dns', ok: true, detail: t('{value} → {target}, through the Cloudflare proxy', { value: names.join(', '), target }) });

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
    await log(a, env, 'cloudflare.strict_enabled', { zone: zn.row.name, names, others });
    return { status: 'ok', steps };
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
