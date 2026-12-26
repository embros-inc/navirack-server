import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { visibleSitesSql } from './app-context.js';

let app: any, ctx: any;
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
const admin = actor(), owner = actor(), helper = actor();
const get = async (who: ReturnType<typeof actor>, url: string) => { const r = await who.call('GET', url); expect(r.status, url).toBe(200); return r.body; };
let alphaId = 0, betaId = 0;
const names = (l: any[]) => l.map((x) => x.name);

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  const { db } = ctx;
  await seed(db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0].id;
  const alpha = (await admin.call('POST', '/api/clients', { name: 'Alpha', plan_id: plan, owner: { name: 'Ama', email: 'ama@alpha.test' } })).body;
  alphaId = alpha.client.id;
  betaId = (await admin.call('POST', '/api/clients', { name: 'Bêta', plan_id: plan })).body.client.id;
  const secret = (await admin.call('POST', '/api/clients', { name: 'Secret', plan_id: plan })).body.client.id;
  await db.query(`UPDATE clients SET private=true WHERE id=$1`, [secret]);
  await owner.login('ama@alpha.test', alpha.initialPassword);
  for (const [client, n] of [[alphaId, 7], [betaId, 3], [secret, 2]]) {
    await db.query(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) SELECT $1::int, 'Site ' || $1::int || '-' || n, 'site-' || n, 'php', 'files' FROM generate_series(1,$2::int) n`, [client, n]);
  }
  await db.query(`INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant, domains) SELECT id, 'production', 'e' || id, '8.4', 'apache', jsonb_build_array('www' || id || '.example.test') FROM sites`);
  // One flaw on every site of Alpha and Bêta and on a private one, a file on a single site.
  await db.query(`INSERT INTO findings (environment_id, kind, ref, title, priority, component, fixed_version) SELECT id, 'vulnerability', 'CVE-1', 'Old plugin', 'P1', 'forms', '2.0' FROM environments`);
  await db.query(`INSERT INTO findings (environment_id, kind, ref, title, priority) SELECT min(id), 'malware', '/evil.php', 'Suspicious file', 'P0' FROM environments`);
  const u = (await admin.call('POST', `/api/clients/${alphaId}/users`, { name: 'Help', email: 'help@alpha.test', client_role: 'collaborator', access: { preset: 'read', all_sites: true, site_ids: [] } })).body;
  await helper.login('help@alpha.test', u.initialPassword);
  await db.query(`DELETE FROM site_permissions WHERE user_id=(SELECT id FROM users WHERE email='help@alpha.test') AND site_id NOT IN (SELECT id FROM sites WHERE client_id=$1 ORDER BY id LIMIT 2)`, [alphaId]);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('long lists by pieces', () => {
  it('sites: pages, total, search, filters; the whole list without them', async () => {
    const all = await get(admin, '/api/sites');
    expect(all).toHaveLength(10); // without the private customer's
    const p1 = await get(admin, '/api/sites?limit=4'), p3 = await get(admin, '/api/sites?limit=4&offset=8');
    expect([p1.total, p1.items.length, p3.items.length]).toEqual([10, 4, 2]);
    expect([...p1.items, ...(await get(admin, '/api/sites?limit=4&offset=4')).items, ...p3.items]).toEqual(all);
    expect((await get(admin, '/api/sites?limit=50&q=beta')).total).toBe(3); // the customer's name, accents aside
    expect(names((await get(admin, `/api/sites?limit=50&q=www${all[0].id}.example`)).items)).toEqual([all[0].name]);
    expect((await get(admin, '/api/sites?limit=50&q=%25')).total).toBe(0);
    const env = all[2].environments[0].id;
    expect((await get(admin, `/api/sites?limit=1&environment_id=${env}`)).items[0].id).toBe(all[2].id);
    const light = await get(admin, `/api/sites?fields=name&client_id=${betaId}`);
    expect(Object.keys(light[0]).sort()).toEqual(['client_id', 'client_name', 'environments', 'id', 'name']);
    expect(light).toHaveLength(3);
    expect((await admin.call('GET', '/api/sites?limit=1000')).status).toBe(422);
  });
  it('each person only finds what they may see, whatever the filter', async () => {
    expect((await get(owner, '/api/sites?limit=50')).total).toBe(7);
    expect((await get(owner, `/api/sites?limit=50&client_id=${betaId}`)).total).toBe(0);
    expect((await get(owner, '/api/sites?limit=50&q=beta')).total).toBe(0);
    expect((await get(helper, '/api/sites?limit=50')).total).toBe(2);
    expect((await get(admin, '/api/sites?limit=50&q=secret')).total).toBe(0);
    expect((await owner.call('GET', '/api/clients?limit=5')).status).toBe(403);
    expect((await owner.call('GET', '/api/clients?fields=name')).status).toBe(403);
    expect((await owner.call('GET', '/api/audit?limit=5')).status).toBe(403);
    // An AI access narrowed to a site: that one only.
    const params: unknown[] = [];
    const one = (await ctx.db.query(`SELECT id FROM sites WHERE client_id=$1 ORDER BY id LIMIT 1`, [betaId])).rows[0].id;
    const sql = visibleSitesSql({ role: 'superadmin', token: { ai: { clientIds: [], siteIds: [one] } } } as any, params);
    expect((await ctx.db.query(`SELECT s.id FROM sites s WHERE ${sql}`, params)).rows).toEqual([{ id: one }]);
  });
  it('customers: pages, search, names only', async () => {
    const all = await get(admin, '/api/clients');
    const p = await get(admin, '/api/clients?limit=2&offset=1');
    expect(p).toEqual({ items: all.slice(1, 3), total: all.length });
    expect(names((await get(admin, '/api/clients?limit=9&q=BETA')).items)).toEqual(['Bêta']);
    expect(await get(admin, '/api/clients?fields=name')).toEqual(all.map((c: any) => ({ id: c.id, name: c.name })));
  });
  it('audit log: continues after the last row shown, searched in full', async () => {
    const all = await get(admin, '/api/audit');
    const a = await get(admin, '/api/audit?limit=2');
    const b = await get(admin, `/api/audit?limit=200&before=${a.items[1].id}`);
    expect(a.more).toBe(true); expect(b.more).toBe(false);
    expect([...a.items, ...b.items].map((e) => e.id).slice(-all.length + 1)).toEqual(all.map((e: any) => e.id).slice(-all.length + 1));
    const found = (await get(admin, '/api/audit?limit=50&q=client.created alpha')).items;
    expect(found.map((e: any) => [e.action, e.client_name])).toEqual([['client.created', 'Alpha']]);
  });
  it('alerts: exact counts beyond 500 lines, grouped, sites by pieces', async () => {
    expect((await get(admin, '/api/security/summary')).byPriority).toEqual({ P0: 1, P1: 10, P2: 0, P3: 0 });
    const g = await get(admin, '/api/security/groups');
    expect(g.items.map((x: any) => [x.ref, x.kind, x.priority, x.total, x.sites.length])).toEqual([['/evil.php', 'malware', 'P0', 1, 1], ['CVE-1', 'vulnerability', 'P1', 10, 5]]);
    expect(g.items[1]).toMatchObject({ title: 'Old plugin', component: 'forms', fixed_version: '2.0' });
    expect(await get(admin, '/api/security/groups/sites?ref=CVE-1&offset=8')).toHaveLength(2);
    expect((await get(helper, '/api/security/groups')).items.find((x: any) => x.ref === 'CVE-1').total).toBe(2);
    expect((await get(owner, '/api/security/summary')).byPriority.P1).toBe(7);
    await ctx.db.query(`INSERT INTO findings (environment_id, kind, ref, title, priority) SELECT e.id, 'malware', '/f' || n, 'File', 'P2' FROM (SELECT max(id) AS id FROM environments WHERE site_id IN (SELECT id FROM sites WHERE client_id=$1)) e, generate_series(1,600) n`, [betaId]);
    expect((await get(admin, '/api/security')).byPriority.P2).toBe(600);
    const first = await get(admin, '/api/security/groups?limit=200');
    expect([first.items.length, first.more]).toEqual([200, true]);
  });
});
