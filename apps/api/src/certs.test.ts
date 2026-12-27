import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { FakeDns, isCloudflareIp } from './lib/dns.js';
import { certInfo, csr, newKey, spkiFromCsr, issue } from './lib/x509.js';
import { X509Certificate } from 'node:crypto';
import { fakeAcme } from './lib/acme-fake.js';
import { renewLetsEncrypt } from './routes/certs.js';

/** Native engine with Navirack's proxy: live routes, hence own certificates. */
class RoutingOrchestrator extends FakeOrchestrator { async updateRoutes() { return true; } }

let app: any, ctx: any, envId = 0, clientId = 0, zoneId = 0, otherZoneId = 0;
const cf = new FakeDns('cloudflare', ['kouadio.ci', 'autre.ci']);
const agent = new FakeAgent();
const acme = fakeAcme(async (name) => [...cf.zones.values()].flatMap((z) => z.records.filter((r) => r.type === 'TXT' && r.name === name).map((r) => r.content)));
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), other = actor();
const GOOD = 'cf-token-de-test-suffisamment-long';

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new RoutingOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0,
    acme: { directory: acme.directory, fetch: acme.fetch, waitMs: 0, pollMs: 0 },
    dns: { cloudflare: (t: string) => (t === GOOD ? cf : new FakeDns('cloudflare', [], false)), local: null, target: '203.0.113.10' } }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Bamba', plan_id: plan.id, owner: { name: 'Moussa', email: 'moussa@bamba.ci' } });
  await other.login('moussa@bamba.ci', o.body.initialPassword);
  envId = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files', domain: 'www.kouadio.ci' })).body.environment.id;
  await ctx.db.query(`UPDATE environments SET domains=$2 WHERE id=$1`, [envId, JSON.stringify(['www.kouadio.ci', 'kouadio.ci', 'shop.autre.ci', 'hors-zone.ci'])]);
  const acc = await owner.call('POST', '/api/dns/accounts', { label: 'Mon Cloudflare', token: GOOD });
  zoneId = (await owner.call('POST', '/api/dns/zones', { provider: 'cloudflare', account_id: acc.body.id, ref: 'z-kouadio.ci' })).body.id;
  otherZoneId = (await owner.call('POST', '/api/dns/zones', { provider: 'cloudflare', account_id: acc.body.id, ref: 'z-autre.ci' })).body.id;
  // A name of the zone hosted elsewhere, through the proxy: "strict" affects it too.
  await cf.createRecord({ ref: 'z-kouadio.ci', name: 'kouadio.ci', status: 'active', nameServers: [] }, { type: 'A', name: 'blog.kouadio.ci', content: '198.51.100.7', ttl: 1, proxied: true, priority: null });
  await cf.createRecord({ ref: 'z-kouadio.ci', name: 'kouadio.ci', status: 'active', nameServers: [] }, { type: 'CNAME', name: 'www.kouadio.ci', content: 'ancien.hebergeur.ci', ttl: 300, proxied: false, priority: null });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('X.509 without dependencies', () => {
  it('every issued certificate parses: the serial number is a minimal positive DER integer', () => {
    const ca = newKey(), k = newKey();
    const spki = spkiFromCsr(csr(k.key, ['serial.ci']));
    // 600 serials: with the old encoding, about 1 in 128 started with a zero byte and was refused.
    for (let i = 0; i < 600; i++) expect(() => new X509Certificate(issue(ca.key, spki, ['serial.ci'], 30))).not.toThrow();
  });
  it('certificate request and certificate readable by node:crypto, key kept', () => {
    const k = newKey(), ca = newKey();
    const req = csr(k.key, ['kouadio.ci', 'www.kouadio.ci']);
    const pem = issue(ca.key, spkiFromCsr(req), ['kouadio.ci', 'www.kouadio.ci'], 5475);
    const x = new X509Certificate(pem);
    expect(x.checkPrivateKey(k.key)).toBe(true);
    expect(x.checkHost('www.kouadio.ci')).toBe('www.kouadio.ci');
    expect(certInfo(pem).hosts).toEqual(['kouadio.ci', 'www.kouadio.ci']);
    expect(certInfo(pem).notAfter.getUTCFullYear()).toBeGreaterThan(new Date().getUTCFullYear() + 13);
  });
  it('adresses de Cloudflare reconnues', () => {
    expect(isCloudflareIp('104.21.3.4')).toBe(true);
    expect(isCloudflareIp('172.67.10.1')).toBe(true);
    expect(isCloudflareIp('203.0.113.10')).toBe(false);
  });
});

describe('Cloudflare Full (strict)', () => {
  it('widget state: domains per zone, outside a zone, nothing installed', async () => {
    const r = await owner.call('GET', `/api/environments/${envId}/cloudflare`);
    expect(r.status).toBe(200);
    expect(r.body.supported).toBe(true);
    expect(r.body.target).toBe('203.0.113.10');
    expect(r.body.outside).toEqual(['hors-zone.ci']);
    const z = r.body.zones.find((x: any) => x.id === zoneId);
    expect(z.domains.map((d: any) => d.domain)).toEqual(['www.kouadio.ci', 'kouadio.ci']);
    expect(z.others).toEqual(['blog.kouadio.ci']);
    expect(z.domains[0]).toMatchObject({ pointed: false, proxied: false, cert: null });
    expect((await other.call('GET', `/api/environments/${envId}/cloudflare`)).status).toBe(404);
  });

  it('asks for confirmation when other proxied names of the zone live elsewhere, without changing anything', async () => {
    const r = await owner.call('POST', `/api/environments/${envId}/cloudflare/strict`, { zone_id: zoneId });
    expect(r.body).toMatchObject({ status: 'confirm', others: ['blog.kouadio.ci'] });
    expect(agent.certs.size).toBe(0);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM environment_certs`)).rows[0].n).toBe(0);
  });

  it('in one click: origin certificate issued, installed, DNS proxied to the server, checked, zone set to strict', async () => {
    const r = await owner.call('POST', `/api/environments/${envId}/cloudflare/strict`, { zone_id: zoneId, confirm_zone: true });
    expect(r.body.status).toBe('ok');
    expect(r.body.steps.map((s: any) => s.step)).toEqual(['certificate', 'install', 'dns', 'verify', 'strict']);
    const row = (await ctx.db.query(`SELECT * FROM environment_certs`)).rows[0];
    expect(row.domains).toEqual(['www.kouadio.ci', 'kouadio.ci']);
    expect(row.key_enc).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(r.body)).not.toContain('PRIVATE KEY');
    const slug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
    expect(agent.certs.get(slug)?.[0]).toMatchObject({ domains: ['www.kouadio.ci', 'kouadio.ci'], fingerprint: row.fingerprint });
    const z = cf.zones.get('z-kouadio.ci')!;
    expect(z.settings.ssl).toBe('strict');
    const www = z.records.filter((x) => x.name === 'www.kouadio.ci');
    expect(www).toEqual([expect.objectContaining({ type: 'A', content: '203.0.113.10', proxied: true })]); // the old CNAME is replaced
    const w = (await owner.call('GET', `/api/environments/${envId}/cloudflare`)).body.zones.find((x: any) => x.id === zoneId);
    expect(w.domains[0]).toMatchObject({ pointed: true, proxied: true, cert: { installed: true } });
    // Again: the certificate is reused, nothing new is issued.
    const again = await owner.call('POST', `/api/environments/${envId}/cloudflare/strict`, { zone_id: zoneId, confirm_zone: true });
    expect(again.body.status).toBe('ok');
    expect(cf.originCerts.size).toBe(1);
  });

  it('the server presents another certificate: the zone is not switched to strict', async () => {
    ctx.originProbe = async () => ({ fingerprint: 'ff'.repeat(32) });
    try {
      const r = await owner.call('POST', `/api/environments/${envId}/cloudflare/strict`, { zone_id: otherZoneId });
      expect(r.body.status).toBe('failed');
      expect(r.body.steps.at(-1)).toMatchObject({ step: 'verify', ok: false });
      expect(cf.zones.get('z-autre.ci')!.settings.ssl).toBe('full');
    } finally { delete ctx.originProbe; }
  });

  it('server address of each site, and removal of a certificate (revoked at Cloudflare)', async () => {
    await ctx.db.query(`UPDATE servers SET public_ip='192.0.2.44' WHERE is_local`);
    expect((await owner.call('GET', `/api/environments/${envId}/cloudflare`)).body.target).toBe('192.0.2.44');
    await ctx.db.query(`UPDATE servers SET public_ip=NULL WHERE is_local`);
    const certs = (await owner.call('GET', `/api/environments/${envId}/cloudflare`)).body.certs;
    const first = certs.find((c: any) => c.zone_id === zoneId);
    expect((await other.call('DELETE', `/api/environments/${envId}/cloudflare/certs/${first.id}`)).status).toBe(404);
    expect((await owner.call('DELETE', `/api/environments/${envId}/cloudflare/certs/${first.id}`)).body.ok).toBe(true);
    expect([...cf.originCerts.values()].filter((c) => c.revoked)).toHaveLength(1);
    const slug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
    expect(agent.certs.get(slug)?.some((c) => c.domains.includes('kouadio.ci'))).toBeFalsy();
  });
});

describe('Let\'s Encrypt par DNS-01', () => {
  it('certificat reconnu partout, validé par TXT (retiré ensuite), nom laissé hors proxy, zone en strict', async () => {
    // The name only has the address of a wildcard, which leads to another server: the validation keeps it, then it leads here only.
    const lined = cf.zones.get('z-autre.ci')!;
    lined.records = lined.records.filter((x) => x.name !== 'shop.autre.ci');
    await cf.createRecord(lined.zone, { type: 'A', name: '*.autre.ci', content: '198.51.100.9', ttl: 300, proxied: false, priority: null });
    const r = await owner.call('POST', `/api/environments/${envId}/cloudflare/strict`, { zone_id: otherZoneId, kind: 'letsencrypt', proxied: false });
    expect(r.body.status).toBe('ok');
    expect(r.body.steps[0].detail).toContain('Let\'s Encrypt');
    expect(acme.stats.validated).toContain('shop.autre.ci');
    const z = cf.zones.get('z-autre.ci')!;
    expect(z.records.filter((x) => x.type === 'TXT')).toEqual([]);
    expect(z.records.filter((x) => x.name === 'shop.autre.ci')).toEqual([expect.objectContaining({ type: 'A', content: '203.0.113.10', proxied: false })]);
    expect(z.settings.ssl).toBe('strict');
    const row = (await ctx.db.query(`SELECT * FROM environment_certs WHERE zone_id=$1`, [otherZoneId])).rows;
    expect(row).toHaveLength(1); // replaces the Origin CA certificate of that zone
    expect(row[0].kind).toBe('letsencrypt');
    expect(new X509Certificate(row[0].cert_pem).issuer).toContain('Let\'s Encrypt');
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM acme_accounts`)).rows[0].n).toBe(1);
  });

  it('renouvellement automatique 30 jours avant l\'expiration, réinstallé sur le serveur', async () => {
    const before = (await ctx.db.query(`SELECT * FROM environment_certs WHERE kind='letsencrypt'`)).rows[0];
    expect(await renewLetsEncrypt(ctx, new Date())).toEqual({ renewed: 0, failed: 0 }); // 90 days left
    const later = new Date(Date.now() + 70 * 86400_000);
    expect(await renewLetsEncrypt(ctx, later)).toEqual({ renewed: 1, failed: 0 });
    const after = (await ctx.db.query(`SELECT * FROM environment_certs WHERE id=$1`, [before.id])).rows[0];
    expect(after.fingerprint).not.toBe(before.fingerprint);
    const slug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
    expect(agent.certs.get(slug)?.some((c) => c.fingerprint === after.fingerprint)).toBe(true);
    expect(acme.stats.orders).toBe(2); // one account, two orders
  });
});

describe('certificate imported by hand (no DNS token)', () => {
  const make = (names: string[], days = 5475) => {
    const k = newKey(), ca = newKey();
    return { cert: issue(ca.key, spkiFromCsr(csr(k.key, names)), names, days), key: k.pem };
  };
  it('refuses unreadable text, a key of another certificate and a certificate for other domains', async () => {
    const url = `/api/environments/${envId}/certs/manual`;
    const a = make(['hors-zone.ci']), b = make(['hors-zone.ci']);
    expect((await owner.call('POST', url, { cert: 'pas un certificat', key: a.key })).status).toBe(422);
    const wrong = await owner.call('POST', url, { cert: a.cert, key: b.key });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error).toMatch(/ne correspond pas/);
    const elsewhere = make(['ailleurs.ci']);
    expect((await owner.call('POST', url, { cert: elsewhere.cert, key: elsewhere.key })).body.error).toMatch(/aucun domaine/);
    expect((await other.call('POST', url, a)).status).toBeGreaterThanOrEqual(403);
  });
  it('installs it for the site domains it covers; those domains leave the other certificates', async () => {
    const before = (await owner.call('GET', `/api/environments/${envId}/cloudflare`)).body.certs;
    const c = make(['hors-zone.ci', 'kouadio.ci', 'nimporte.ci']);
    const r = await owner.call('POST', `/api/environments/${envId}/certs/manual`, { cert: c.cert, key: c.key });
    expect(r.status).toBe(200);
    expect(r.body.domains.sort()).toEqual(['hors-zone.ci', 'kouadio.ci']);
    const after = (await owner.call('GET', `/api/environments/${envId}/cloudflare`)).body.certs;
    const manual = after.find((x: any) => x.kind === 'manual');
    expect(manual.domains.sort()).toEqual(['hors-zone.ci', 'kouadio.ci']);
    for (const x of after.filter((y: any) => y.kind !== 'manual')) expect(x.domains).not.toContain('kouadio.ci');
    expect(after.length).toBeGreaterThanOrEqual(before.filter((x: any) => (x.domains as string[]).some((d) => d !== 'kouadio.ci' && d !== 'hors-zone.ci')).length + 1);
    const installed = await agent.engineCertInfo((await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug);
    expect(installed.some((i: any) => i.fingerprint === certInfo(c.cert).fingerprint)).toBe(true);
    const log = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='certificate.imported'`)).rows;
    expect(log).toHaveLength(1);
    expect(JSON.stringify(log[0].details)).not.toContain('PRIVATE KEY');
  });
});
