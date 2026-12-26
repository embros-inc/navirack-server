/**
 * Quick search (Ctrl+K): every kind follows the visibility of its own page, a customer never finds another customer's
 * names, a collaborator only finds its sites, private customers stay hidden from the team. Plan 2.0, lane 2C, lot 3.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { likePattern } from './routes/search.js';

let app: any, ctx: any;
function client() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = client(), owner = client(), reader = client(), stranger = client(), hidden = client();
let clientId = 0, otherClientId = 0, privateClientId = 0, siteA = 0, siteB = 0;
const find = async (c: ReturnType<typeof client>, q: string) => (await c.call('GET', `/api/search?q=${encodeURIComponent(q)}`)).body.results as any[];
const labels = (r: any[]) => r.map((h) => `${h.kind}:${h.label}`).sort();

async function newSite(c: ReturnType<typeof client>, cid: number, name: string, domain?: string) {
  const r = (await c.call('POST', '/api/sites', { client_id: cid, name, runtime_pack: 'php', mode: 'files', ...(domain ? { domain } : {}) })).body;
  return r.site?.id ?? r.id;
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  const mk = async (name: string, email: string) => (await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } })).body;
  const c = await mk('Atelier Kente', 'ama@kente.test'); clientId = c.client.id;
  await owner.login('ama@kente.test', c.initialPassword);
  siteA = await newSite(owner, clientId, 'Boutique Kente');
  siteB = await newSite(owner, clientId, 'Blog Kente');
  await ctx.db.query(`UPDATE environments SET domains='["boutique-kente.test","www.boutique-kente.test"]' WHERE site_id=$1`, [siteA]);
  const o = await mk('Voisin Kente', 'ali@voisin.test'); otherClientId = o.client.id;
  await stranger.login('ali@voisin.test', o.initialPassword);
  await newSite(stranger, otherClientId, 'Kente du voisin');
  const p = await mk('Notaire Kente', 'me@notaire.test'); privateClientId = p.client.id;
  await hidden.login('me@notaire.test', p.initialPassword);
  await newSite(hidden, privateClientId, 'Kente secret');
  await ctx.db.query(`UPDATE clients SET private=true WHERE id=$1`, [privateClientId]);
  const r = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Lecteur', email: 'lu@kente.test', client_role: 'collaborator', access: { preset: 'read', all_sites: false, site_ids: [siteB] } });
  await reader.login('lu@kente.test', r.body.initialPassword);
  await ctx.db.query(`DELETE FROM site_permissions WHERE user_id=$1 AND site_id<>$2`, [r.body.id, siteB]);
  await ctx.db.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,'["view"]') ON CONFLICT DO NOTHING`, [r.body.id, siteB]);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('quick search', () => {
  it('takes the query literally (LIKE wildcards escaped)', () => {
    expect(likePattern('50%_a\\b')).toBe('%50\\%\\_a\\\\b%');
  });

  it('needs at least 2 characters and a signed-in person', async () => {
    expect((await owner.call('GET', '/api/search?q=k')).status).toBe(422);
    expect((await client().call('GET', '/api/search?q=kente')).status).toBe(401);
  });

  it('an owner finds its own sites and domains, never a neighbour\'s', async () => {
    const r = await find(owner, 'kente');
    expect(labels(r)).toEqual(expect.arrayContaining(['site:Blog Kente', 'site:Boutique Kente', 'domain:boutique-kente.test', 'domain:www.boutique-kente.test']));
    expect(r.some((h) => /voisin|secret|Notaire/i.test(`${h.label} ${h.hint}`))).toBe(false);
    expect(r.find((h) => h.label === 'boutique-kente.test').to).toMatch(/^\/environments\/\d+\/domains$/);
    // Customers never get team-only kinds.
    expect(r.some((h) => ['server', 'client', 'user'].includes(h.kind))).toBe(false);
  });

  it('every word counts on its own, accents and case aside', async () => {
    await ctx.db.query(`UPDATE sites SET name='Boutique Élégance Kente' WHERE id=$1`, [siteA]);
    // Several words across the site and its environment, in any order.
    const env = await find(owner, 'production elegance');
    expect(labels(env)).toContain('environment:Boutique Élégance Kente › production');
    // No accent typed, an accent stored; upper case typed.
    expect(labels(await find(owner, 'ELEGANCE'))).toContain('site:Boutique Élégance Kente');
    // A word that matches nothing removes the hit.
    expect(labels(await find(owner, 'elegance absent'))).toEqual([]);
    // The site name alone already gives the site: no copy of it for each environment.
    expect(labels(await find(owner, 'elegance')).filter((l) => l.startsWith('environment:'))).toEqual([]);
    await ctx.db.query(`UPDATE sites SET name='Boutique Kente' WHERE id=$1`, [siteA]);
  });

  it('a collaborator only finds the sites it was given', async () => {
    const r = await find(reader, 'kente');
    expect(r.filter((h) => h.kind === 'site').map((h) => h.label)).toEqual(['Blog Kente']);
    // Its site's own (preview) domains only.
    expect(r.filter((h) => h.kind === 'domain').every((h) => h.hint.startsWith('Blog Kente'))).toBe(true);
  });

  it('the team finds customers, sites and people, but not a private customer', async () => {
    const r = await find(admin, 'kente');
    const l = labels(r);
    expect(l).toEqual(expect.arrayContaining(['client:Atelier Kente', 'client:Voisin Kente', 'site:Kente du voisin']));
    expect(l.some((x) => /Notaire|secret/.test(x))).toBe(false);
    expect(labels(await find(admin, 'notaire'))).toEqual([]);
    expect(labels(await find(admin, 'lu@kente'))).toEqual(['user:Lecteur']);
  });

  it('a private customer still finds its own things', async () => {
    const r = await find(hidden, 'secret');
    expect(labels(r)).toContain('site:Kente secret');
    expect(r.every((h) => ['site', 'domain', 'environment'].includes(h.kind))).toBe(true);
  });
});
