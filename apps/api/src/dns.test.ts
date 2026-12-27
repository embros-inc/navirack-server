import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { addRecord, CloudflareDns, FakeDns, keepWildcard, normalizeRecord, PowerDns, replaceRecord, wildcardCopies, wildcardCover } from './lib/dns.js';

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
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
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
  it('Cloudflare connection by token (checked, never returned), account zones, linking', async () => {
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

  it('records: validation, relative name completed, CNAME at the apex rejected; point the site at the server', async () => {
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

  it('names served by a wildcard: pointing them, writing below them, renaming their only record', async () => {
    const zid = (await owner.call('GET', '/api/dns')).body.zones[0].id;
    const add = (r: any) => owner.call('POST', `/api/dns/zones/${zid}/records`, r);
    const of = async (n: string) => (await owner.call('GET', `/api/dns/zones/${zid}/records`)).body.records.filter((r: any) => r.name === n).map((r: any) => `${r.type} ${r.content}`);
    const domains = (await ctx.db.query('SELECT domains FROM environments WHERE id=$1', [envId])).rows[0].domains;
    await ctx.db.query('UPDATE environments SET domains=$2 WHERE id=$1', [envId, JSON.stringify(['www.shop.kouadio.ci', 'shop.kouadio.ci'])]);
    try {
      expect((await add({ type: 'A', name: '*', content: '198.51.100.9' })).status).toBe(200);
      await add({ type: 'TXT', name: '_dmarc.shop', content: 'v=DMARC1; p=none' });
      expect([await of('shop.kouadio.ci'), await of('www.shop.kouadio.ci')]).toEqual([['A 198.51.100.9'], ['A 198.51.100.9']]);
      // In this order, writing the first name gives the second one its former address: replaced all the same.
      const z = cf.zones.get('z-kouadio.ci')!;
      z.records = z.records.filter((r) => !r.name.endsWith('shop.kouadio.ci'));
      expect((await owner.call('POST', `/api/dns/zones/${zid}/point`, { environment_id: envId })).status).toBe(200);
      expect([await of('shop.kouadio.ci'), await of('www.shop.kouadio.ci')]).toEqual([['A 203.0.113.10'], ['A 203.0.113.10']]);
      const own = z.records.find((r) => r.name === 'shop.kouadio.ci')!;
      expect((await owner.call('PUT', `/api/dns/zones/${zid}/records/${own.id}`, { type: 'TXT', name: '_x.shop', content: 'x' })).status).toBe(200);
      expect(await of('shop.kouadio.ci')).toEqual(['A 198.51.100.9']); // back to what the wildcard gives, not offline
    } finally {
      const z = cf.zones.get('z-kouadio.ci')!;
      z.records = z.records.filter((r) => !/shop|\*/.test(r.name));
      await ctx.db.query('UPDATE environments SET domains=$2 WHERE id=$1', [envId, JSON.stringify(domains)]);
    }
  });

  it('Cloudflare security per zone: strict SSL, forced HTTPS, under attack mode; flexible SSL rejected; cache purge', async () => {
    const zid = (await owner.call('GET', '/api/dns')).body.zones[0].id;
    const set = (setting: string, value: string) => owner.call('PUT', `/api/dns/zones/${zid}/security`, { setting, value });
    expect((await set('ssl', 'flexible')).body.error).toContain('flexible');
    expect((await set('security_level', 'panique')).status).toBe(422);
    for (const [k, v] of [['ssl', 'strict'], ['always_use_https', 'on'], ['min_tls_version', '1.2'], ['security_level', 'under_attack']]) expect((await set(k, v)).status).toBe(200);
    expect((await owner.call('GET', `/api/dns/zones/${zid}/security`)).body.settings).toMatchObject({ ssl: 'strict', always_use_https: 'on', min_tls_version: '1.2', security_level: 'under_attack' });
    await owner.call('POST', `/api/dns/zones/${zid}/purge`);
    expect(cf.purged).toEqual(['kouadio.ci']);
  });

  it('server DNS: zone created with the platform\'s name servers; deletion confirmed by name', async () => {
    const z = await owner.call('POST', '/api/dns/zones', { provider: 'local', name: 'boulangerie.ci' });
    expect(z.status).toBe(200);
    expect(z.body.nameServers).toEqual(['ns1.navirack.test', 'ns2.navirack.test']);
    expect((await owner.call('GET', `/api/dns/zones/${z.body.id}/security`)).status).toBe(422);
    expect((await owner.call('DELETE', `/api/dns/zones/${z.body.id}`, { confirm: 'x' })).status).toBe(422);
    expect((await owner.call('DELETE', `/api/dns/zones/${z.body.id}`, { confirm: 'boulangerie.ci' })).status).toBe(200);
    expect(local.zones.size).toBe(0);
  });

  it('"dns" plan feature; collaborator rejected', async () => {
    const u = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@kouadio.ci', client_role: 'collaborator' });
    const collab = actor(); await collab.login('yao@kouadio.ci', u.body.initialPassword);
    expect((await collab.call('GET', '/api/dns')).status).toBe(403);
    await ctx.db.query(`UPDATE plans SET disabled_features='{dns}'`);
    expect((await owner.call('GET', '/api/dns')).status).toBe(403);
    await ctx.db.query(`UPDATE plans SET disabled_features='{}'`);
  });
});

describe('DNS drivers (call format)', () => {
  it('Cloudflare: Bearer token, proxied record with automatic TTL, setting by PATCH {value}', async () => {
    const calls: any[] = [];
    const f = (async (url: string, init: any) => { calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body && JSON.parse(init.body) });
      return new Response(JSON.stringify({ success: true, result: url.endsWith('/dns_records') ? { id: 'r1', type: 'A', name: 'www.k.ci', content: '1.2.3.4', ttl: 1, proxied: true } : {} }), { status: 200 }); }) as any;
    const d = new CloudflareDns('tok', f);
    await d.createRecord({ ref: 'Z', name: 'k.ci', status: 'active', nameServers: [] }, normalizeRecord('k.ci', { type: 'A', name: 'www', content: '1.2.3.4', proxied: true }));
    await d.setSetting({ ref: 'Z', name: 'k.ci', status: 'active', nameServers: [] }, 'ssl', 'strict');
    expect(calls[0]).toMatchObject({ url: 'https://api.cloudflare.com/client/v4/zones/Z/dns_records', method: 'POST', auth: 'Bearer tok', body: { type: 'A', name: 'www.k.ci', ttl: 1, proxied: true } });
    expect(calls[1]).toMatchObject({ url: 'https://api.cloudflare.com/client/v4/zones/Z/settings/ssl', method: 'PATCH', body: { value: 'strict' } });
  });
  it('PowerDNS: X-API-Key header, rrset REPLACE with dotted names, quoted TXT', async () => {
    const calls: any[] = [];
    const f = (async (url: string, init: any) => { calls.push({ url, method: init.method, key: init.headers['x-api-key'], body: init.body && JSON.parse(init.body) });
      return new Response(init.method === 'GET' ? JSON.stringify({ rrsets: [] }) : null, { status: init.method === 'GET' ? 200 : 204 }); }) as any;
    const d = new PowerDns('http://pdns:8081', 'k', ['ns1.h.ci'], f);
    await d.createRecord({ ref: 'k.ci.', name: 'k.ci', status: 'active', nameServers: [] }, normalizeRecord('k.ci', { type: 'TXT', name: '@', content: 'v=spf1 a mx -all' }));
    expect(calls[1]).toMatchObject({ url: 'http://pdns:8081/api/v1/servers/localhost/zones/k.ci.', method: 'PATCH', key: 'k',
      body: { rrsets: [{ name: 'k.ci.', type: 'TXT', changetype: 'REPLACE', records: [{ content: '"v=spf1 a mx -all"', disabled: false }] }] } });
  });
});

describe('names that live on a wildcard record', () => {
  const rec = (type: any, name: string, content: string, more = {}) => ({ id: `${type}${name}${content}`, type, name, content, ttl: 1, priority: null, proxied: null, ...more });
  const star = rec('A', '*.x.ci', '203.0.113.7', { proxied: true });
  const copies = (records: any[], type: any, name: string, opts?: any) => wildcardCopies('x.ci', records, { type, name }, opts).map((r) => `${r.type} ${r.name} ${r.content}`);

  it('a name keeps its address when a record is written at it or below it', () => {
    expect(copies([star], 'TXT', 'panel.x.ci')).toEqual(['A panel.x.ci 203.0.113.7']);
    expect(copies([star], 'TXT', '_dmarc.panel.x.ci')).toEqual(['A panel.x.ci 203.0.113.7']);
    expect(copies([star], 'TXT', 'k._domainkey.a.b.x.ci')).toEqual(['A b.x.ci 203.0.113.7', 'A a.b.x.ci 203.0.113.7']);
    expect(wildcardCopies('x.ci', [star], { type: 'TXT', name: 'panel.x.ci' })[0].proxied).toBe(true);
  });
  it('nothing is copied for a name that exists, the domain itself, or an address being written', () => {
    expect(copies([star, rec('A', 'panel.x.ci', '203.0.113.9')], 'TXT', '_dmarc.panel.x.ci')).toEqual([]);
    expect(copies([star, rec('TXT', 'panel.x.ci', 'x')], 'TXT', '_dmarc.panel.x.ci')).toEqual([]);
    expect(copies([star], 'TXT', '_dmarc.x.ci')).toEqual([]);
    expect(copies([star], 'A', 'shop.x.ci')).toEqual([]);
    expect(copies([star], 'A', 'www.shop.x.ci')).toEqual(['A shop.x.ci 203.0.113.7']);
    expect(copies([star], 'A', '*.shop.x.ci')).toEqual(['A shop.x.ci 203.0.113.7']);
    expect(copies([], 'TXT', 'panel.x.ci')).toEqual([]);
    // The nearest existing name decides (RFC 4592): b.x.ci exists, *.x.ci says nothing about what is below it.
    expect(copies([star, rec('TXT', 'b.x.ci', 'x')], 'TXT', 'a.b.x.ci')).toEqual([]);
  });
  it('a name already cut off gets its address back', () => {
    expect(copies([star, rec('TXT', 'panel.x.ci', 'v=spf1')], 'TXT', 'panel.x.ci', { repair: 'panel.x.ci' })).toEqual(['A panel.x.ci 203.0.113.7']);
    expect(copies([star, rec('AAAA', 'panel.x.ci', '2001:db8::1')], 'TXT', 'panel.x.ci', { repair: 'panel.x.ci' })).toEqual([]);
  });
  it('mail servers follow; a CNAME wildcard is refused where it cannot be copied', () => {
    expect(copies([star, rec('MX', '*.x.ci', 'mx.x.ci', { priority: 10 })], 'TXT', 'panel.x.ci')).toEqual(['A panel.x.ci 203.0.113.7', 'MX panel.x.ci mx.x.ci']);
    const alias = rec('CNAME', '*.x.ci', 'host.x.ci');
    expect(copies([alias], 'TXT', '_acme-challenge.panel.x.ci')).toEqual(['CNAME panel.x.ci host.x.ci']);
    expect(() => copies([alias], 'TXT', 'panel.x.ci', { served: ['panel.x.ci'] })).toThrow(/panel\.x\.ci/);
    // Not a name of the panel: the person's choice, as with any DNS provider.
    expect(copies([alias], 'TXT', 'google123.x.ci')).toEqual([]);
  });
  it('names of the panel below it keep theirs too; one address type does not drop the others', () => {
    expect(copies([star], 'TXT', 'shop.x.ci', { served: ['www.shop.x.ci', 'other.x.ci', 'elsewhere.ci'] })).toEqual(['A shop.x.ci 203.0.113.7', 'A www.shop.x.ci 203.0.113.7']);
    expect(copies([star], 'TXT', '*.shop.x.ci', { served: ['a.shop.x.ci'] })).toEqual(['A shop.x.ci 203.0.113.7', 'A *.shop.x.ci 203.0.113.7']);
    expect(copies([star], 'AAAA', 'shop.x.ci')).toEqual(['A shop.x.ci 203.0.113.7']);
    const mx = rec('MX', '*.x.ci', 'mx.x.ci', { priority: 10 });
    expect(copies([star, mx], 'A', 'shop.x.ci')).toEqual(['MX shop.x.ci mx.x.ci']);
    expect(copies([star, mx], 'CNAME', 'shop.x.ci')).toEqual([]);
  });
  it('a deep name is repaired, and a renamed record counts as gone', () => {
    expect(copies([star, rec('TXT', 'a.b.x.ci', 'v=spf1')], 'TXT', 'a.b.x.ci', { repair: 'a.b.x.ci' })).toEqual(['A a.b.x.ci 203.0.113.7']);
    const own = rec('A', 'shop.x.ci', '203.0.113.9');
    expect(copies([star, own], 'TXT', '_x.shop.x.ci', { replaced: own })).toEqual(['A shop.x.ci 203.0.113.7']);
  });
  it('replacing a record: the name it leaves goes back to the wildcard, without colliding with it', async () => {
    const after = async (old: any, now: any, wild = [star]) => {
      const p = new FakeDns('cloudflare', ['x.ci']), [zone] = await p.listZones();
      for (const w of wild) await p.createRecord(zone, w);
      const { id } = await p.createRecord(zone, old);
      await replaceRecord(p, zone, id, now, { served: ['shop.x.ci'] });
      return (await p.listRecords(zone)).filter((r) => !r.name.startsWith('*')).map((r) => `${r.type} ${r.name} ${r.content}`).sort();
    };
    const mx = rec('MX', '*.x.ci', 'mx.x.ci', { priority: 10 }), same = rec('A', 'shop.x.ci', '203.0.113.7'), alias = rec('CNAME', 'shop.x.ci', 'h.x.ci');
    expect(await after(same, rec('TXT', 'shop.x.ci', 'x'))).toEqual(['A shop.x.ci 203.0.113.7', 'TXT shop.x.ci x']);
    expect(await after(same, rec('TXT', '_x.shop.x.ci', 'x'))).toEqual(['A shop.x.ci 203.0.113.7', 'TXT _x.shop.x.ci x']);
    expect(await after(alias, rec('A', 'shop.x.ci', '203.0.113.9'), [star, mx])).toEqual(['A shop.x.ci 203.0.113.9']);
    expect(await after(alias, rec('TXT', 'shop.x.ci', 'x'))).toEqual(['A shop.x.ci 203.0.113.7', 'TXT shop.x.ci x']);
    expect(await after(rec('A', 'shop.x.ci', '9.9.9.9'), rec('AAAA', 'shop.x.ci', '2001:db8::1'))).toEqual(['AAAA shop.x.ci 2001:db8::1']);
  });
  it('editing the wildcard itself writes nothing on the names it covers', () => {
    const mx = rec('MX', '*.x.ci', 'mx.x.ci', { priority: 10 }), six = rec('AAAA', '*.x.ci', '2001:db8::1'), served = ['shop.x.ci', 'www.shop.x.ci', 'blog.x.ci'];
    expect(copies([star, mx], 'MX', 'x.ci', { served, replaced: mx })).toEqual([]);
    expect(copies([star, mx], 'TXT', '*.x.ci', { served, replaced: mx })).toEqual([]);
    expect(copies([star, mx, six], 'A', 'other.x.ci', { served, replaced: star })).toEqual(['MX other.x.ci mx.x.ci']);
    // Unless the record takes the place of one of them.
    expect(copies([star, mx], 'TXT', 'shop.x.ci', { served, replaced: mx })).toEqual(expect.arrayContaining(['A shop.x.ci 203.0.113.7', 'A www.shop.x.ci 203.0.113.7']));
    // A nested wildcard without an address: it gets the address of the one above.
    expect(copies([star, mx], 'MX', '*.shop.x.ci', { served: ['a.shop.x.ci'] })).toEqual(['A shop.x.ci 203.0.113.7', 'MX shop.x.ci mx.x.ci', 'A *.shop.x.ci 203.0.113.7']);
  });
  it('replacing: the names it cuts off are written first; a record that is gone is refused', async () => {
    const p = new FakeDns('cloudflare', ['x.ci']), [zone] = await p.listZones();
    await p.createRecord(zone, star);
    const { id } = await p.createRecord(zone, rec('TXT', 'note.x.ci', 'x'));
    const update = p.updateRecord.bind(p);
    p.updateRecord = async (z, i, r) => { await update(z, i, r); throw new Error('timeout'); };
    await expect(replaceRecord(p, zone, id, rec('TXT', 'shop.x.ci', 'x'))).rejects.toThrow('timeout');
    expect((await p.listRecords(zone)).map((r) => `${r.type} ${r.name}`).sort()).toEqual(['A *.x.ci', 'A shop.x.ci', 'TXT shop.x.ci']);
    await expect(replaceRecord(p, zone, 'gone', rec('TXT', 'shop.x.ci', 'x'))).rejects.toMatchObject({ status: 409 });
  });
  it('the answer of the provider is lost after the record was written: the address stays', async () => {
    const p = new FakeDns('cloudflare', ['x.ci']), [zone] = await p.listZones();
    await p.createRecord(zone, star);
    const create = p.createRecord.bind(p);
    p.createRecord = async (z, r) => { const out = await create(z, r); if (r.type === 'TXT') throw new Error('timeout'); return out; };
    await expect(addRecord(p, zone, rec('TXT', 'shop.x.ci', 'x'))).rejects.toThrow('timeout');
    expect((await p.listRecords(zone)).map((r) => `${r.type} ${r.name}`)).toEqual(['A *.x.ci', 'A shop.x.ci', 'TXT shop.x.ci']);
  });
  it('a name hidden from the wildcard by the one above it is repaired; CNAME wildcards below a new name', () => {
    expect(copies([star, rec('A', 'shop.x.ci', '203.0.113.9')], 'TXT', 'www.shop.x.ci', { repair: 'www.shop.x.ci' })).toEqual(['A www.shop.x.ci 203.0.113.7']);
    const alias = rec('CNAME', '*.x.ci', 'host.x.ci'), served = ['shop.x.ci', 'www.shop.x.ci'];
    expect(copies([alias], 'TXT', '*.shop.x.ci', { served })).toEqual(['CNAME shop.x.ci host.x.ci', 'CNAME www.shop.x.ci host.x.ci']);
    expect(() => copies([alias], 'AAAA', 'shop.x.ci', { served })).toThrow(/shop\.x\.ci/);
  });
  it('all the copies or none; one written meanwhile is not an error', async () => {
    const p = new FakeDns('cloudflare', ['x.ci']), [zone] = await p.listZones();
    await p.createRecord(zone, star); await p.createRecord(zone, rec('MX', '*.x.ci', 'mx.x.ci', { priority: 10 }));
    const create = p.createRecord.bind(p);
    p.createRecord = async (z, r) => { if (r.type === 'MX') throw new Error('refused'); return create(z, r); };
    await expect(addRecord(p, zone, rec('TXT', 'shop.x.ci', 'x'))).rejects.toThrow('refused');
    expect((await p.listRecords(zone)).length).toBe(2);
    p.createRecord = async (z, r) => { if (r.type !== 'TXT') await create(z, r); return create(z, r); };
    await addRecord(p, zone, rec('TXT', 'shop.x.ci', 'x'));
    expect((await p.listRecords(zone)).map((r) => `${r.type} ${r.name}`).slice(2)).toEqual(['A shop.x.ci', 'MX shop.x.ci', 'TXT shop.x.ci']);
  });
  it('the address is written before the record', async () => {
    const p = new FakeDns('cloudflare', ['x.ci']), [zone] = await p.listZones();
    await p.createRecord(zone, star);
    await addRecord(p, zone, rec('TXT', '_dmarc.panel.x.ci', 'v=DMARC1'));
    await keepWildcard(p, zone, { type: 'TXT', name: 'panel.x.ci' }, { repair: 'panel.x.ci' });
    expect((await p.listRecords(zone)).map((r) => `${r.type} ${r.name}`)).toEqual(['A *.x.ci', 'A panel.x.ci', 'TXT _dmarc.panel.x.ci']);
  });
  it('seen from outside', async () => {
    const none = (code = 'ENODATA') => Object.assign(new Error(code), { code });
    const net = (own: string[] | Error, other: string[] | Error, everywhere: string[] = []) => ({
      resolve4: async (h: string) => { const v = h === 'panel.x.ci' ? own : other; if (v instanceof Error) throw v; return v; },
      resolveTxt: async () => everywhere.map((x) => [x]) });
    expect(await wildcardCover(net(['1.1.1.1'], ['1.1.1.1']), 'panel.x.ci', 'x.ci', [], true)).toBe('maybe');
    expect(await wildcardCover(net(none(), ['1.1.1.1']), 'panel.x.ci', 'x.ci', ['v=spf1'], true)).toBe('lost');
    expect(await wildcardCover(net(['1.1.1.1'], ['1.1.1.1']), 'panel.x.ci', 'x.ci', ['v=spf1'], true)).toBe(null);
    expect(await wildcardCover(net(['1.1.1.1'], ['1.1.1.1'], ['v=spf1']), 'panel.x.ci', 'x.ci', ['v=spf1'], true)).toBe('maybe');
    expect(await wildcardCover(net(['2.2.2.2'], ['1.1.1.1']), 'panel.x.ci', 'x.ci', [], true)).toBe(null);
    expect(await wildcardCover(net(['1.1.1.1'], none('ENOTFOUND')), 'panel.x.ci', 'x.ci', [], true)).toBe(null);
    // Reached over IPv6 only, or a name that only sends mail: nothing is lost.
    expect(await wildcardCover({ ...net(none(), ['1.1.1.1']), resolve6: async (h: string) => { if (h === 'panel.x.ci') return ['2001:db8::1']; throw none(); } }, 'panel.x.ci', 'x.ci', ['v=spf1'], true)).toBe(null);
    expect(await wildcardCover(net(none(), ['1.1.1.1']), 'panel.x.ci', 'x.ci', ['v=spf1'], false)).toBe(null);
    expect(await wildcardCover(net(none(), ['1.1.1.1']), 'x.ci', 'x.ci', [], true)).toBe(null);
    // DNS that does not answer proves nothing.
    expect(await wildcardCover(net(none('ETIMEOUT'), ['1.1.1.1']), 'panel.x.ci', 'x.ci', [], true)).toBe(null);
  });
});
