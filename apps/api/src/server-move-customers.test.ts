/** Customers, resellers and the platform's brand brought from another panel; the two panels really talk over HTTP. */
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAgent } from './agent.js';
import { FakeOrchestrator } from './orchestrator.js';
import { seed } from './seed.js';
import { buildApp } from './server.js';
import { currentStep, totp } from './services/automation.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { parseCode } from './services/server-move.js';
import { putCustomer } from './services/server-move-customers.js';

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const SECRET = 'JBSWY3DPEHPK3PXP';
const LOGO = 'data:image/png;base64,iVBORw0KGgo=';

async function panel() {
  const port = await freePort();
  const { app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false, publicUrl: `http://127.0.0.1:${port}` }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 });
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await app.listen({ port, host: '127.0.0.1' });
  const session = async (email: string, password: string) => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
    const cookie = [r.headers['set-cookie']].flat().filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
    return async (method: string, url: string, payload?: unknown) => {
      const x = await app.inject({ method: method as 'GET', url, payload: payload as object, headers: { cookie } });
      return { status: x.statusCode, body: x.body ? JSON.parse(x.body) : null };
    };
  };
  const one = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows[0] as any;
  return { app, ctx, one, session, drain: async () => { for (let i = 0; i < 60 && await workOnce(ctx); i++); }, admin: await session('admin@navirack.test', 'admin-password-123') };
}
type Panel = Awaited<ReturnType<typeof panel>>;

let old: Panel, fresh: Panel, moveId: number, plans: any[];
const ids: Record<string, number> = {}, pass: Record<string, string> = {};
const make = async (key: string, name: string, over: Record<string, unknown> = {}) => {
  const r = (await old.admin('POST', '/api/clients', { name, plan_id: plans[1].id, owner: { name, email: `${key}@old.test` }, ...over })).body;
  ids[key] = r.client.id; pass[key] = r.initialPassword;
};
const bring = (clients: string[], platform = false) => fresh.admin('POST', `/api/server-moves/${moveId}/customers`, { clients: clients.map((k) => ids[k]), platform });
const tab = async () => (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.customers;
const client = (name: string) => fresh.one(`SELECT * FROM clients WHERE name=$1`, [name]);

beforeAll(async () => {
  [old, fresh] = await Promise.all([panel(), panel()]);
  plans = (await old.admin('GET', '/api/plans')).body;
  for (const [k, n] of [['agency', 'Agence Baobab'], ['kid', 'Salon Kid'], ['kid2', 'Garage Deux'], ['alone', 'Client Seul'], ['late', 'Sous Client Tardif']]) await make(k, n);
  await make('hidden', 'Revendeur Discret', { private: true });
  const { db } = old.ctx;
  await db.query(`UPDATE clients SET is_reseller=TRUE, reseller_max_clients=20, reseller_max_sites=50 WHERE id = ANY($1::int[])`, [[ids.agency, ids.hidden]]);
  await db.query(`UPDATE clients SET parent_id=$1 WHERE id = ANY($2::int[])`, [ids.agency, [ids.kid, ids.kid2]]);
  await db.query(`UPDATE clients SET parent_id=$1 WHERE id=$2`, [ids.hidden, ids.late]);
  await db.query(`UPDATE clients SET external_ref='svc-7' WHERE id=$1`, [ids.kid]);
  await db.query(`UPDATE clients SET external_ref='12' WHERE id=$1`, [ids.late]);
  await db.query(`UPDATE clients SET external_ref='svc-9' WHERE id=$1`, [ids.alone]);
  await db.query(`UPDATE clients SET status='suspended', suspended_via_parent=TRUE WHERE id=$1`, [ids.kid2]);
  await db.query(`INSERT INTO plans (name, max_sites, cpu_limit, memory_mb, disk_mb) VALUES ('Baobab Pro', 7, 2, 1024, 20000)`);
  await db.query(`INSERT INTO reseller_plans (reseller_id, plan_id) SELECT $1, id FROM plans WHERE name='Baobab Pro' OR id=$2`, [ids.agency, plans[1].id]);
  await db.query(`INSERT INTO brandings (client_id, product_name, logo, primary_color, support_email, hostnames, links) VALUES ($1,'Baobab Host',$2,'#1a4d2e','aide@baobab.ci','{panel.baobab.ci}',$3)`,
    [ids.agency, LOGO, JSON.stringify({ help: [{ label: 'Aide', url: 'https://aide.baobab.ci' }], buttons: [{ id: 'ticket', label: 'Ticket', url: 'https://t.baobab.ci/{client}', place: 'menu', audience: 'team', icon: 'ticket' }] })]);
  await db.query(`INSERT INTO brandings (client_id, product_name, primary_color) VALUES (NULL,'Hébergeur Lagune','#123456')`);
  await old.admin('PUT', '/api/settings/panel-links', { help: [{ label: 'Docs', url: 'https://docs.lagune.ci' }], buttons: [] });
  await db.query(`CREATE TABLE reseller_settings (reseller_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE, catalog_hidden TEXT[] NOT NULL DEFAULT '{}', preview_domain TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`INSERT INTO reseller_settings VALUES ($1,'{gitea}','essai.baobab.ci')`, [ids.agency]);
  await db.query(`UPDATE users SET totp_secret=$1, totp_confirmed=TRUE, totp_last_step=NULL WHERE email='admin@navirack.test'`, [SECRET]);
  const { code } = (await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) })).body;
  parseCode(code);
  moveId = (await fresh.admin('POST', '/api/server-moves', { code })).body.id;
}, 120_000);
afterAll(async () => { for (const p of [old, fresh]) { await p.app.close(); await p.ctx.db.close(); } });

describe('customers and resellers from another Navirack', () => {
  it('lists every customer, and what has to be connected again', async () => {
    const c = await tab();
    expect(c).toMatchObject({ known: true, billed: 3, module: { there: false, here: false }, cloud: false, platform: { brand: 'Hébergeur Lagune', brought: null } });
    expect(c.list.find((x: any) => x.id === ids.agency)).toMatchObject({ brand: 'Baobab Host', people: 1, here: null });
    expect(c.list.find((x: any) => x.id === ids.hidden)).toMatchObject({ plan: null, people: null, brand: null });
    expect(JSON.stringify(c)).not.toMatch(/password|@old\.test/);
  });

  it('brings a customer under its reseller, with quotas, plans, brand and links', async () => {
    expect((await bring(['kid'])).body).toEqual({ brought: 1, failed: [] });
    const [agency, kid] = [await client('Agence Baobab'), await client('Salon Kid')];
    expect(agency).toMatchObject({ is_reseller: true, reseller_max_clients: 20, reseller_max_sites: 50, parent_id: null });
    expect(kid).toMatchObject({ parent_id: agency.id, is_reseller: false, external_ref: 'svc-7' });
    expect((await fresh.ctx.db.query(`SELECT p.name FROM reseller_plans r JOIN plans p ON p.id=r.plan_id WHERE r.reseller_id=$1 ORDER BY p.name`, [agency.id])).rows.map((r) => r.name)).toEqual([plans[1].name, 'Baobab Pro'].sort());
    const brand = await fresh.one(`SELECT * FROM brandings WHERE client_id=$1`, [agency.id]);
    expect(brand).toMatchObject({ product_name: 'Baobab Host', logo: LOGO, primary_color: '#1a4d2e', hostnames: ['panel.baobab.ci'] });
    expect(brand.links.buttons[0].audience).toBe('customers');
    // Both sign in with the password they had.
    for (const k of ['agency', 'kid']) expect((await (await fresh.session(`${k}@old.test`, pass[k]))('GET', '/api/me')).status).toBe(200);
    const notes = (await tab()).list.find((x: any) => x.id === ids.agency).notes.join('\n');
    expect(notes).toContain('panel.baobab.ci');
    expect(notes).toContain('essai.baobab.ci');
  });

  it('keeps what was changed here, and completes what was missing', async () => {
    const agency = await client('Agence Baobab');
    await fresh.ctx.db.query(`UPDATE clients SET reseller_max_clients=5 WHERE id=$1`, [agency.id]);
    await fresh.ctx.db.query(`CREATE TABLE reseller_settings (reseller_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE, catalog_hidden TEXT[] NOT NULL DEFAULT '{}', preview_domain TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const notes = async () => (await tab()).list.find((x: any) => x.id === ids.agency).notes as string[];
    expect((await notes()).filter((n) => /module/.test(n))).toHaveLength(1);
    expect((await bring(['agency', 'kid2'])).body).toEqual({ brought: 2, failed: [] });
    expect(await client('Agence Baobab')).toMatchObject({ id: agency.id, reseller_max_clients: 5 });
    expect(await fresh.one(`SELECT catalog_hidden, preview_domain FROM reseller_settings WHERE reseller_id=$1`, [agency.id])).toEqual({ catalog_hidden: ['gitea'], preview_domain: null });
    // What is still to do stays said, what is settled goes.
    expect((await notes()).join()).toMatch(/panel\.baobab\.ci.*essai\.baobab\.ci/s);
    expect((await notes()).filter((n) => /module/.test(n))).toEqual([]);
    expect(await client('Garage Deux')).toMatchObject({ parent_id: agency.id, status: 'suspended', suspended_via_parent: true });
    expect((await fresh.one(`SELECT count(*)::int AS n FROM clients WHERE name IN ('Agence Baobab','Salon Kid','Garage Deux')`)).n).toBe(3);
  });

  it('never gives a private customer, and says when a reseller was kept', async () => {
    const r = await bring(['hidden', 'late']);
    expect(r.body).toEqual({ brought: 1, failed: ['Revendeur Discret'] });
    expect(await client('Revendeur Discret')).toBeUndefined();
    expect(await client('Sous Client Tardif')).toMatchObject({ parent_id: null });
    expect((await tab()).list.find((x: any) => x.id === ids.late).notes.join()).toContain('Revendeur Discret');
  });

  it('never mixes the billing numbers of a reseller with those of the platform, and joins the two later', async () => {
    // "late" came as a direct customer, its reseller being private: its number stayed out.
    expect(await client('Sous Client Tardif')).toMatchObject({ external_ref: null });
    expect((await tab()).list.find((x: any) => x.id === ids.late).notes.join()).toContain('(12)');
    await old.ctx.db.query(`UPDATE clients SET private=FALSE WHERE id=$1`, [ids.hidden]);
    expect((await bring(['late'])).body).toEqual({ brought: 1, failed: [] });
    const reseller = await client('Revendeur Discret');
    expect(await client('Sous Client Tardif')).toMatchObject({ parent_id: reseller.id, external_ref: '12' });
    expect((await tab()).list.find((x: any) => x.id === ids.late).notes).toHaveLength(1); // only that it joined
    expect((await tab()).list.find((x: any) => x.id === ids.late).error).toBeNull();
    // Detached here by the team: it is not put back.
    await fresh.ctx.db.query(`UPDATE clients SET parent_id=NULL, external_ref=NULL WHERE name='Sous Client Tardif'`);
    await bring(['late']);
    expect(await client('Sous Client Tardif')).toMatchObject({ parent_id: null });
  });

  it('respects what its reseller has become on this server', async () => {
    const reseller = await client('Revendeur Discret');
    const under = async (k: string, set: string) => {
      await fresh.ctx.db.query(`UPDATE clients SET private=FALSE, status='active' WHERE id=$1`, [reseller.id]);
      await fresh.ctx.db.query(`UPDATE clients SET ${set} WHERE id=$1`, [reseller.id]);
      await make(k, `Sous ${k}`);
      await old.ctx.db.query(`UPDATE clients SET parent_id=$1 WHERE id=$2`, [ids.hidden, ids[k]]);
      await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
      expect((await bring([k])).body.brought).toBe(1);
      return client(`Sous ${k}`);
    };
    expect(await under('prive', 'private=TRUE')).toMatchObject({ parent_id: null, status: 'active' });
    expect(await under('ferme', `status='terminated'`)).toMatchObject({ parent_id: null });
    expect(await under('suspendu', `status='suspended'`)).toMatchObject({ parent_id: reseller.id, status: 'suspended', suspended_via_parent: true });
    expect(await under('normal', `status='active'`)).toMatchObject({ parent_id: reseller.id, status: 'active' });
  });

  it('keeps the limits of a customer the team made a reseller here, and names the pieces refused', async () => {
    await make('own', 'Devenu Revendeur');
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    await bring(['own']);
    await fresh.ctx.db.query(`UPDATE clients SET is_reseller=TRUE, reseller_max_clients=3, reseller_max_sites=4 WHERE name='Devenu Revendeur'`);
    await old.ctx.db.query(`UPDATE clients SET is_reseller=TRUE, reseller_max_clients=20, reseller_max_sites=50 WHERE id=$1`, [ids.own]);
    await old.ctx.db.query(`INSERT INTO brandings (client_id, product_name, primary_color, hostnames, links) VALUES ($1,'Marque','rouge','{"ok.marque.ci","pas valide"}',$2)`,
      [ids.own, JSON.stringify({ help: [], buttons: [{ id: 'a', label: 'A', url: 'https://a.ci', place: 'menu' }, { id: 'b', label: 'B', url: 'https://b.ci', place: 'nouvel-endroit' }] })]);
    await bring(['own']);
    const c = await client('Devenu Revendeur');
    expect(c).toMatchObject({ reseller_max_clients: 3, reseller_max_sites: 4 });
    const b = await fresh.one(`SELECT * FROM brandings WHERE client_id=$1`, [c.id]);
    expect(b).toMatchObject({ product_name: 'Marque', primary_color: null, hostnames: ['ok.marque.ci'] });
    expect(b.links.buttons.map((x: any) => x.id)).toEqual(['a']);
    const notes = (await tab()).list.find((x: any) => x.id === ids.own).notes.join();
    for (const w of ['couleur', 'boutons', 'adresses du panneau']) expect(notes).toContain(w);
  });

  it('loses nothing of what is to do when two requests cross', async () => {
    await make('r2', 'Croisé'); await make('s2', 'Sous Croisé');
    await old.ctx.db.query(`UPDATE clients SET is_reseller=TRUE WHERE id=$1`, [ids.r2]);
    await old.ctx.db.query(`UPDATE clients SET parent_id=$1 WHERE id=$2`, [ids.r2, ids.s2]);
    await old.ctx.db.query(`INSERT INTO brandings (client_id, product_name, hostnames) VALUES ($1,'Croisé','{croise.ci}')`, [ids.r2]);
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    await Promise.all([bring(['r2']), bring(['s2']), bring(['s2', 'r2'])]);
    expect((await tab()).list.find((x: any) => x.id === ids.r2).notes.join()).toContain('croise.ci');
    expect((await fresh.one(`SELECT count(*)::int AS n FROM clients WHERE name LIKE '%Croisé'`)).n).toBe(2);
  });

  it('leaves out a billing number already used here', async () => {
    const plan = (await fresh.admin('GET', '/api/plans')).body[0];
    await fresh.ctx.db.query(`INSERT INTO clients (name, slug, plan_id, external_ref) VALUES ('Déjà là','deja-la',$1,'svc-9')`, [plan.id]);
    expect((await bring(['alone'])).body.brought).toBe(1);
    expect(await client('Client Seul')).toMatchObject({ external_ref: null });
    expect((await tab()).list.find((x: any) => x.id === ids.alone).notes.join()).toContain('svc-9');
  });

  it("brings the platform's brand, links and plans, once", async () => {
    await old.ctx.db.query(`INSERT INTO plans (name, max_sites, cpu_limit, memory_mb, disk_mb) VALUES ('Sans client', 3, 1, 512, 5000)`);
    expect((await bring([], true)).status).toBe(200);
    expect(await fresh.one(`SELECT product_name FROM brandings WHERE client_id IS NULL`)).toEqual({ product_name: 'Hébergeur Lagune' });
    expect(await fresh.one(`SELECT 1 AS yes FROM plans WHERE name='Sans client'`)).toEqual({ yes: 1 });
    expect((await fresh.admin('GET', '/api/panel-links')).body.help[0].label).toBe('Docs');
    expect((await tab()).platform.brought.notes).toEqual([]);
    await fresh.ctx.db.query(`UPDATE brandings SET product_name='À moi' WHERE client_id IS NULL`);
    await bring([], true);
    expect(await fresh.one(`SELECT product_name FROM brandings WHERE client_id IS NULL`)).toEqual({ product_name: 'À moi' });
    expect((await tab()).platform.brought.notes).toHaveLength(2);
    expect((await fresh.one(`SELECT count(*)::int AS n FROM plans WHERE name LIKE 'Sans client%'`)).n).toBe(1);
  });

  it('does not make a chain of resellers, whatever the old server says', async () => {
    const m = await fresh.one(`SELECT source, name FROM moves WHERE id=$1`, [moveId]);
    const one = (id: number, name: string) => ({ plan: { id: 9000, name: 'Forgé', max_sites: 1, cpu_limit: 1, memory_mb: 256, disk_mb: 1000, php_memory_max: '128M' }, users: [],
      client: { id, name, slug: `forged-${id}`, status: 'active' as const, disabled_features: [], mail_backup_hours: null, mail_backup_off: false, external_ref: null, suspended_via_parent: false },
      reseller: { max_clients: null, max_sites: null, plans: [], brand: null, catalog_hidden: [], preview_domain: null, refused: [] } });
    await fresh.ctx.db.tx((q) => putCustomer(q, { source: m.source, server: m.name }, { ...one(9001, 'Forgé bas'), parent: one(9002, 'Forgé haut'), parent_kept: null }, []));
    expect(await client('Forgé bas')).toMatchObject({ parent_id: null, is_reseller: true });
    expect(await client('Forgé haut')).toBeUndefined();
  });

  it('is for a super administrator, a few customers at a time', async () => {
    expect((await (await fresh.session('agency@old.test', pass.agency))('POST', `/api/server-moves/${moveId}/customers`, { clients: [1] })).status).toBe(403);
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/customers`, { clients: Array.from({ length: 51 }, (_, i) => i + 1) })).status).toBe(422);
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/customers`, {})).status).toBe(422);
  });

  it('brings the reseller along with a site of one of its customers', async () => {
    const other = await panel();
    try {
      const site = (await (await old.session('kid@old.test', pass.kid))('POST', '/api/sites', { client_id: ids.kid, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body;
      await old.drain();
      const env = (await old.one(`SELECT id FROM environments WHERE site_id=$1`, [site.site?.id ?? site.id])).id;
      await old.ctx.db.query(`UPDATE users SET totp_last_step=NULL WHERE email='admin@navirack.test'`);
      const { code } = (await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) })).body;
      const id = (await other.admin('POST', '/api/server-moves', { code })).body.id;
      await other.admin('POST', `/api/server-moves/${id}/start`, { sites: [env] });
      await other.drain();
      expect((await other.admin('GET', `/api/server-moves/${id}`)).body.items[0]).toMatchObject({ status: 'copied' });
      expect(await other.one(`SELECT p.name, p.is_reseller FROM clients c JOIN clients p ON p.id=c.parent_id WHERE c.name='Salon Kid'`)).toEqual({ name: 'Agence Baobab', is_reseller: true });
    } finally { await other.app.close(); await other.ctx.db.close(); }
  });
});
