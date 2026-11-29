import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { CloudflareDns, FakeDns, normalizeRecord, PowerDns } from './lib/dns.js';

let app: any, ctx: any, envId = 0, clientId = 0;
const cf = new FakeDns('cloudflare', ['kouadio.ci', 'autre.ci']);
const local = new FakeDns('local');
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
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0,
    dns: { cloudflare: (t: string) => (t === GOOD ? cf : new FakeDns('cloudflare', [], false)), local, target: '203.0.113.10' } }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Bamba', plan_id: plan.id, owner: { name: 'Moussa', email: 'moussa@bamba.ci' } });
  await other.login('moussa@bamba.ci', o.body.initialPassword);
  envId = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files', domain: 'www.kouadio.ci' })).body.environment.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('DNS', () => {
  it('connexion Cloudflare par jeton (vérifié, jamais renvoyé), zones du compte, liaison', async () => {
    expect((await owner.call('POST', '/api/dns/accounts', { label: 'Mon Cloudflare', token: 'jeton-faux-mais-assez-long' })).body.error).toContain('Jeton Cloudflare refusé');
    const acc = await owner.call('POST', '/api/dns/accounts', { label: 'Mon Cloudflare', token: GOOD });
    expect(acc.status).toBe(200);
    expect(JSON.stringify(acc.body)).not.toContain(GOOD);
    expect(JSON.stringify((await ctx.db.query(`SELECT credentials_enc FROM dns_accounts`)).rows)).not.toContain(GOOD);
    const zones = (await owner.call('GET', `/api/dns/accounts/${acc.body.id}/zones`)).body;
    expect(zones.map((z: any) => z.name)).toEqual(['kouadio.ci', 'autre.ci']);
    const z = await owner.call('POST', '/api/dns/zones', { provider: 'cloudflare', account_id: acc.body.id, ref: 'z-kouadio.ci' });
    expect(z.body.nameServers).toContain('ada.ns.cloudflare.com');
    expect((await owner.call('POST', '/api/dns/zones', { provider: 'cloudflare', account_id: acc.body.id, ref: 'z-kouadio.ci' })).status).toBe(409);
    // Another client sees neither the account nor the zone.
    expect((await other.call('GET', '/api/dns')).body.zones).toEqual([]);
    expect((await other.call('GET', `/api/dns/zones/${z.body.id}/records`)).status).toBe(404);
    expect((await other.call('GET', `/api/dns/accounts/${acc.body.id}/zones`)).status).toBe(404);
  });

  it('enregistrements : validation, nom relatif complété, CNAME à la racine refusé ; pointer le site vers le serveur', async () => {
    const zid = (await owner.call('GET', '/api/dns')).body.zones[0].id;
    const add = (r: any) => owner.call('POST', `/api/dns/zones/${zid}/records`, r);
    expect((await add({ type: 'A', name: 'www', content: '999.1.1.1' })).status).toBe(422);
    expect((await add({ type: 'CNAME', name: '@', content: 'ailleurs.ci' })).status).toBe(422);
    expect((await add({ type: 'MX', name: '@', content: 'mail.kouadio.ci' })).status).toBe(422);
    const mx = await add({ type: 'MX', name: '@', content: 'mail.kouadio.ci', priority: 10 });
    expect(mx.body).toMatchObject({ name: 'kouadio.ci', priority: 10 });
    await add({ type: 'CNAME', name: 'www', content: 'ancien-hebergeur.net' });
    const p = await owner.call('POST', `/api/dns/zones/${zid}/point`, { environment_id: envId, proxied: true });
    expect(p.body).toEqual({ names: ['www.kouadio.ci'], target: '203.0.113.10' });
    const recs = (await owner.call('GET', `/api/dns/zones/${zid}/records`)).body.records;
    expect(recs.filter((r: any) => r.name === 'www.kouadio.ci')).toMatchObject([{ type: 'A', content: '203.0.113.10', proxied: true }]);
    const id = recs.find((r: any) => r.type === 'MX').id;
    expect((await owner.call('DELETE', `/api/dns/zones/${zid}/records/${id}`)).status).toBe(200);
  });

  it('sécurité Cloudflare par zone : SSL strict, HTTPS forcé, mode attaque ; SSL flexible refusé ; purge du cache', async () => {
    const zid = (await owner.call('GET', '/api/dns')).body.zones[0].id;
    const set = (setting: string, value: string) => owner.call('PUT', `/api/dns/zones/${zid}/security`, { setting, value });
    expect((await set('ssl', 'flexible')).body.error).toContain('flexible');
    expect((await set('security_level', 'panique')).status).toBe(422);
    for (const [k, v] of [['ssl', 'strict'], ['always_use_https', 'on'], ['min_tls_version', '1.2'], ['security_level', 'under_attack']]) expect((await set(k, v)).status).toBe(200);
    expect((await owner.call('GET', `/api/dns/zones/${zid}/security`)).body.settings).toMatchObject({ ssl: 'strict', always_use_https: 'on', min_tls_version: '1.2', security_level: 'under_attack' });
    await owner.call('POST', `/api/dns/zones/${zid}/purge`);
    expect(cf.purged).toEqual(['kouadio.ci']);
  });

  it('DNS du serveur : zone créée avec les serveurs de noms de la plateforme ; suppression confirmée par le nom', async () => {
    const z = await owner.call('POST', '/api/dns/zones', { provider: 'local', name: 'boulangerie.ci' });
    expect(z.status).toBe(200);
    expect(z.body.nameServers).toEqual(['ns1.gsm.test', 'ns2.gsm.test']);
    expect((await owner.call('GET', `/api/dns/zones/${z.body.id}/security`)).status).toBe(422);
    expect((await owner.call('DELETE', `/api/dns/zones/${z.body.id}`, { confirm: 'x' })).status).toBe(422);
    expect((await owner.call('DELETE', `/api/dns/zones/${z.body.id}`, { confirm: 'boulangerie.ci' })).status).toBe(200);
    expect(local.zones.size).toBe(0);
  });

  it('fonctionnalité de forfait « dns » ; collaborateur refusé', async () => {
    const u = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@kouadio.ci', client_role: 'collaborator' });
    const collab = actor(); await collab.login('yao@kouadio.ci', u.body.initialPassword);
    expect((await collab.call('GET', '/api/dns')).status).toBe(403);
    await ctx.db.query(`UPDATE plans SET disabled_features='{dns}'`);
    expect((await owner.call('GET', '/api/dns')).status).toBe(403);
    await ctx.db.query(`UPDATE plans SET disabled_features='{}'`);
  });
});

describe('pilotes DNS (format des appels)', () => {
  it('Cloudflare : jeton en Bearer, enregistrement proxifié avec TTL automatique, réglage par PATCH {value}', async () => {
    const calls: any[] = [];
    const f = (async (url: string, init: any) => { calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body && JSON.parse(init.body) });
      return new Response(JSON.stringify({ success: true, result: url.endsWith('/dns_records') ? { id: 'r1', type: 'A', name: 'www.k.ci', content: '1.2.3.4', ttl: 1, proxied: true } : {} }), { status: 200 }); }) as any;
    const d = new CloudflareDns('tok', f);
    await d.createRecord({ ref: 'Z', name: 'k.ci', status: 'active', nameServers: [] }, normalizeRecord('k.ci', { type: 'A', name: 'www', content: '1.2.3.4', proxied: true }));
    await d.setSetting({ ref: 'Z', name: 'k.ci', status: 'active', nameServers: [] }, 'ssl', 'strict');
    expect(calls[0]).toMatchObject({ url: 'https://api.cloudflare.com/client/v4/zones/Z/dns_records', method: 'POST', auth: 'Bearer tok', body: { type: 'A', name: 'www.k.ci', ttl: 1, proxied: true } });
    expect(calls[1]).toMatchObject({ url: 'https://api.cloudflare.com/client/v4/zones/Z/settings/ssl', method: 'PATCH', body: { value: 'strict' } });
  });
  it('PowerDNS : clé X-API-Key, rrset REPLACE avec noms pointés, TXT entre guillemets', async () => {
    const calls: any[] = [];
    const f = (async (url: string, init: any) => { calls.push({ url, method: init.method, key: init.headers['x-api-key'], body: init.body && JSON.parse(init.body) });
      return new Response(init.method === 'GET' ? JSON.stringify({ rrsets: [] }) : null, { status: init.method === 'GET' ? 200 : 204 }); }) as any;
    const d = new PowerDns('http://pdns:8081', 'k', ['ns1.h.ci'], f);
    await d.createRecord({ ref: 'k.ci.', name: 'k.ci', status: 'active', nameServers: [] }, normalizeRecord('k.ci', { type: 'TXT', name: '@', content: 'v=spf1 a mx -all' }));
    expect(calls[1]).toMatchObject({ url: 'http://pdns:8081/api/v1/servers/localhost/zones/k.ci.', method: 'PATCH', key: 'k',
      body: { rrsets: [{ name: 'k.ci.', type: 'TXT', changetype: 'REPLACE', records: [{ content: '"v=spf1 a mx -all"', disabled: false }] }] } });
  });
});
