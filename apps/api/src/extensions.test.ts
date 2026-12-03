import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { computeState, GRACE_DAYS, LICENCE_FORMAT, verifyLicence } from './extensions/licence.js';
import { LICENCE_PUBLIC_KEYS } from './extensions/licence-keys.js';

const DAY = 86_400_000;
// Throwaway key pairs generated for this run: never a real signing key.
const k1 = generateKeyPairSync('ed25519');
const k2 = generateKeyPairSync('ed25519');
const pem = (k: KeyObject) => k.export({ type: 'spki', format: 'pem' }) as string;
const keys = { 'test-1': pem(k1.publicKey) };

function licenceText(over: Record<string, unknown> = {}, key = k1.privateKey, kid = 'test-1') {
  const now = Date.now();
  const payload = Buffer.from(JSON.stringify({
    v: 1, id: 'L-TEST-1', licensee: 'Hébergeur Test SARL', edition: 'hebergeurs', max_servers: 2, features: ['demo'],
    issued_at: new Date(now - DAY).toISOString(), expires_at: new Date(now + 30 * DAY).toISOString(), ...over,
  })).toString('base64url');
  const signature = sign(null, Buffer.from(`${LICENCE_FORMAT}.${payload}`), key).toString('base64url');
  return JSON.stringify({ format: LICENCE_FORMAT, kid, payload, signature });
}

/** A minimal module written at test time: one route, one migration, a nav entry, a branding hook and a web bundle. */
function fakeModule(edition = 'hebergeurs') {
  const dir = mkdtempSync(join(tmpdir(), 'gsm-ext-'));
  mkdirSync(join(dir, 'dist/web'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.2.3', type: 'module',
    gsm: { apiVersion: 1, name: 'demo', title: 'Module démo', edition, entry: 'dist/index.js', web: 'dist/web/manifest.json' } }));
  writeFileSync(join(dir, 'dist/index.js'), `
export default {
  meta: { name: 'demo', version: '1.2.3', apiVersion: 1 },
  migrations: [{ version: 1, sql: 'CREATE TABLE IF NOT EXISTS demo_items (id SERIAL PRIMARY KEY, label TEXT NOT NULL);\\nINSERT INTO demo_items (label) VALUES (\\'un\\');\\n' }],
  register(h) {
    const { z } = h.core;
    h.app.get('/api/demo/items', async (req) => { h.core.actor(req); return (await h.db.query('SELECT label FROM demo_items ORDER BY id')).rows; });
    h.app.post('/api/demo/items', async (req) => {
      const a = h.core.actor(req); h.core.requireStaff(a);
      const b = z.object({ label: z.string().min(2) }).parse(req.body);
      await h.db.query('INSERT INTO demo_items (label) VALUES ($1)', [b.label]);
      await h.settings.set('last', b.label);
      return { ok: true, last: await h.settings.get('last') };
    });
    h.nav({ path: '/demo', label: 'Démo', icon: 'plug', section: 'admin' });
    h.nav({ path: '/demo-clients', label: 'Démo clients', icon: 'not-allowed', visible: (a) => a.role === 'client' });
    h.hooks.branding(async (q, who) => ({ product_name: who.host === 'panel.demo.test' ? 'Demo Cloud' : 'Plateforme démo', logo: null, primary_color: null, support_email: null, support_url: null, owner: 'platform' }));
  },
};`);
  writeFileSync(join(dir, 'dist/web/manifest.json'), JSON.stringify({ entry: 'index-abc123.js', styles: ['index-abc123.css'] }));
  writeFileSync(join(dir, 'dist/web/index-abc123.js'), 'export default function setup(host) { return { routes: [] }; }\n');
  writeFileSync(join(dir, 'dist/web/index-abc123.css'), '.demo{color:red}\n');
  writeFileSync(join(dir, 'dist/web/secret.js'), 'not listed in the manifest\n');
  return dir;
}

const base = { orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 };
async function start(ext: Parameters<typeof buildApp>[0] extends infer O ? O extends { extensions?: infer E } ? E : never : never, licence?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gsm-lic-'));
  let licenceFile: string | null = null;
  if (licence) { licenceFile = join(dir, 'licence.json'); writeFileSync(licenceFile, licence); }
  const { app, ctx } = await buildApp({ ...base, cfg: { databaseUrl: 'pglite:memory' }, extensions: { licenceKeys: keys, licenceFile, ...ext } });
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@gsm.test', password: 'admin-password-123' } });
  const cookie = String(r.headers['set-cookie']).split(';')[0];
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const x = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    return { status: x.statusCode, headers: x.headers, text: x.body, body: x.body && x.headers['content-type']?.toString().includes('json') ? JSON.parse(x.body) : null };
  };
  return { app, ctx, call, close: async () => { await app.close(); await ctx.db.close(); } };
}

describe('vérification des licences (Ed25519, hors ligne)', () => {
  it('accepte une licence signée par une clé intégrée', () => {
    const v = verifyLicence(licenceText(), keys);
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.licence.licensee).toBe('Hébergeur Test SARL'); expect(v.kid).toBe('test-1'); }
  });

  it('refuse une signature invalide, une clé inconnue et un contenu modifié', () => {
    expect(verifyLicence(licenceText({}, k2.privateKey), keys)).toEqual({ ok: false, error: 'Signature de la licence invalide' });
    expect(verifyLicence(licenceText({}, k2.privateKey, 'autre'), keys)).toMatchObject({ ok: false, error: expect.stringContaining('clé inconnue') });
    const f = JSON.parse(licenceText());
    const p = JSON.parse(Buffer.from(f.payload, 'base64url').toString());
    f.payload = Buffer.from(JSON.stringify({ ...p, max_servers: 999 })).toString('base64url');
    expect(verifyLicence(JSON.stringify(f), keys)).toEqual({ ok: false, error: 'Signature de la licence invalide' });
    expect(verifyLicence('pas du json', keys).ok).toBe(false);
    expect(verifyLicence(JSON.stringify({ ...f, kid: '__proto__' }), keys).ok).toBe(false);
    expect(verifyLicence(licenceText({ issued_at: new Date(Date.now() + 5 * DAY).toISOString(), expires_at: new Date(Date.now() + 9 * DAY).toISOString() }), keys).ok).toBe(false);
  });

  it('aucune clé de test n\'est intégrée à la version publiée', () => {
    expect(Object.keys(LICENCE_PUBLIC_KEYS).some((k) => /test/i.test(k))).toBe(false);
  });

  it('expirée : grâce de 14 jours, puis actions du module désactivées', () => {
    const v = verifyLicence(licenceText(), keys);
    if (!v.ok) throw new Error(v.error);
    const exp = Date.parse(v.licence.expires_at);
    expect(computeState(v.licence, new Date(exp - DAY), 1, null).state).toBe('valid');
    const g = computeState(v.licence, new Date(exp + 3 * DAY), 1, null);
    expect(g.state).toBe('grace'); expect(g.adminAllowed).toBe(true); expect(g.expired).toBe(true);
    expect(g.grace_until).toBe(new Date(exp + GRACE_DAYS * DAY).toISOString());
    expect(g.message).toContain('Les sites hébergés ne sont jamais arrêtés ni ralentis');
    const r = computeState(v.licence, new Date(exp + (GRACE_DAYS + 1) * DAY), 1, null);
    expect(r.state).toBe('restricted'); expect(r.adminAllowed).toBe(false);
    expect(r.message).toContain('Les sites hébergés continuent de fonctionner normalement');
  });

  it('serveurs au-delà de la licence : grâce depuis le premier dépassement constaté', () => {
    const v = verifyLicence(licenceText({ max_servers: 2 }), keys);
    if (!v.ok) throw new Error(v.error);
    const now = new Date();
    expect(computeState(v.licence, now, 2, null).state).toBe('valid');
    const g = computeState(v.licence, now, 3, new Date(now.getTime() - 2 * DAY));
    expect(g.state).toBe('grace'); expect(g.over_limit).toBe(true); expect(g.message).toContain('3 serveurs sont utilisés pour 2 autorisé(s)');
    expect(computeState(v.licence, now, 3, new Date(now.getTime() - 15 * DAY)).state).toBe('restricted');
  });
});

describe('chargeur de modules', () => {
  it('sans module ni licence : le cœur fonctionne, rien n\'apparaît', async () => {
    const t = await start({ dir: null });
    expect((await t.call('GET', '/api/extensions')).body).toEqual({ extensions: [], licence: { state: 'none', message: null, module_present: false } });
    expect((await t.call('GET', '/api/licence')).body).toMatchObject({ state: 'none', module: { present: false, loaded: false }, restart_required: false });
    expect((await t.call('GET', '/api/branding')).body.product_name).toBe('Navirack');
    expect((await t.call('GET', '/api/reseller')).status).toBe(404);
    expect((await t.call('POST', '/api/provisioning/accounts', {})).status).toBe(404);
    expect((await t.call('GET', '/api/branding/platform')).status).toBe(404);
    await t.close();
  });

  it('module présent sans licence : non chargé, installation par l\'API puis redémarrage demandé', async () => {
    const t = await start({ dir: fakeModule() });
    expect((await t.call('GET', '/api/demo/items')).status).toBe(404);
    const st = (await t.call('GET', '/api/licence')).body;
    expect(st.module).toMatchObject({ present: true, loaded: false, name: 'demo', reason: 'aucune licence installée' });
    expect((await t.call('PUT', '/api/licence', { licence: licenceText({}, k2.privateKey) })).body.error).toBe('Signature de la licence invalide');
    const ok = await t.call('PUT', '/api/licence', { licence: licenceText() });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ state: 'valid', restart_required: true, licence: { licensee: 'Hébergeur Test SARL', max_servers: 2 } });
    expect((await t.ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='licence.installed'`)).rows[0].n).toBe(1);
    await t.close();
  });

  it('module présent et licence valide : routes, migrations, navigation, marque et fichiers web', async () => {
    const t = await start({ dir: fakeModule() }, licenceText());
    expect(t.ctx.extensions!.module).toMatchObject({ present: true, loaded: true, name: 'demo', version: '1.2.3' });
    expect((await t.call('GET', '/api/demo/items')).body).toEqual([{ label: 'un' }]);
    expect((await t.ctx.db.query(`SELECT value FROM gsm_meta WHERE key='ext:demo:schema_version'`)).rows[0].value).toBe('1');
    expect((await t.call('POST', '/api/demo/items', { label: 'deux' })).body).toEqual({ ok: true, last: 'deux' });
    const ext = (await t.call('GET', '/api/extensions')).body;
    expect(ext.extensions).toHaveLength(1);
    // Icon names outside the allow-list are dropped; entries are filtered by visibility.
    expect(ext.extensions[0].nav).toEqual([{ path: '/demo', label: 'Démo', icon: 'plug', section: 'admin' }]);
    expect(ext.extensions[0].web).toEqual({ module: '/api/extensions/demo/web/index-abc123.js', styles: ['/api/extensions/demo/web/index-abc123.css'] });
    const js = await t.call('GET', '/api/extensions/demo/web/index-abc123.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toContain('text/javascript');
    expect(js.headers['x-content-type-options']).toBe('nosniff');
    expect((await t.call('GET', '/api/extensions/demo/web/secret.js')).status).toBe(404);
    expect((await t.call('GET', '/api/extensions/demo/web/..%2Fpackage.json')).status).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: '/api/extensions/demo/web/index-abc123.js' })).statusCode).toBe(401);
    // Branding hook: interface, login page by host name, e-mail footer.
    expect((await t.call('GET', '/api/branding', undefined, { host: 'panel.demo.test' })).body.product_name).toBe('Demo Cloud');
    const { mailFooter } = await import('./services/branding.js');
    expect(await mailFooter(t.ctx.db, 'admin@gsm.test')).toContain('Plateforme démo');
    await t.close();
    // The hook is removed with the app that installed it.
    expect(await mailFooter({ query: async () => ({ rows: [] }) }, 'x@y.test')).toContain('Navirack');
  });

  it('licence d\'une autre édition : module non chargé', async () => {
    const t = await start({ dir: fakeModule('autre') }, licenceText());
    expect(t.ctx.extensions!.module.loaded).toBe(false);
    expect(t.ctx.extensions!.module.reason).toContain('édition');
    expect((await t.call('GET', '/api/demo/items')).status).toBe(404);
    await t.close();
  });

  it('code du module modifiable par d\'autres utilisateurs : refusé', async () => {
    const dir = fakeModule();
    chmodSync(join(dir, 'dist/index.js'), 0o666);
    const t = await start({ dir }, licenceText());
    expect(t.ctx.extensions!.module.loaded).toBe(false);
    expect(t.ctx.extensions!.module.reason).toContain('modifiable');
    await t.close();
  });

  it('licence échue au-delà de la grâce : écritures du module refusées, lectures et cœur intacts', async () => {
    const dir = fakeModule();
    const t = await start({ dir, now: () => new Date(Date.now() + 50 * DAY) }, licenceText());
    expect(t.ctx.extensions!.module.loaded).toBe(true);
    expect((await t.call('GET', '/api/demo/items')).status).toBe(200);
    const w = await t.call('POST', '/api/demo/items', { label: 'trois' });
    expect(w.status).toBe(403);
    expect(w.body.error).toContain('actions d\'administration du module sont désactivées');
    expect((await t.call('GET', '/api/extensions')).body.licence.state).toBe('restricted');
    await t.close();
  });

  it('serveurs au-delà de la licence : grâce enregistrée au premier constat', async () => {
    const t = await start({ dir: fakeModule() }, licenceText({ max_servers: 1 }));
    await t.ctx.db.query(`INSERT INTO servers (name) VALUES ('Serveur 2')`);
    t.ctx.extensions!.licence.invalidate();
    const st = (await t.call('GET', '/api/licence')).body;
    expect(st).toMatchObject({ state: 'grace', over_limit: true, servers_used: 2 });
    expect((await t.ctx.db.query(`SELECT 1 FROM gsm_meta WHERE key='licence_over_limit_since'`)).rows).toHaveLength(1);
    // Grace elapsed (first seen 15 days ago): restricted.
    await t.ctx.db.query(`UPDATE gsm_meta SET value=$1 WHERE key='licence_over_limit_since'`, [new Date(Date.now() - 15 * DAY).toISOString()]);
    t.ctx.extensions!.licence.invalidate();
    expect((await t.call('POST', '/api/demo/items', { label: 'quatre' })).status).toBe(403);
    // A disabled server is not billed: back within the limit, the counter is cleared.
    await t.ctx.db.query(`UPDATE servers SET status='disabled' WHERE name='Serveur 2'`);
    t.ctx.extensions!.licence.invalidate();
    expect((await t.call('GET', '/api/licence')).body.state).toBe('valid');
    expect((await t.ctx.db.query(`SELECT 1 FROM gsm_meta WHERE key='licence_over_limit_since'`)).rows).toHaveLength(0);
    await t.close();
  });
});

describe('API de licence', () => {
  let t: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => { t = await start({ dir: null }); });
  afterAll(async () => { await t.close(); });

  it('réservée à l\'équipe ; installation par le super-admin en session seulement', async () => {
    const c = await t.call('POST', '/api/clients', { name: 'Client Lambda', plan_id: (await t.call('GET', '/api/plans')).body[0].id, owner: { name: 'Lambda', email: 'lambda@x.test' } });
    const r = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'lambda@x.test', password: c.body.initialPassword } });
    const cookie = String(r.headers['set-cookie']).split(';')[0];
    expect((await t.app.inject({ method: 'GET', url: '/api/licence', headers: { cookie } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PUT', url: '/api/licence', headers: { cookie }, payload: { licence: licenceText() } })).statusCode).toBe(403);
    const token = (await t.call('POST', '/api/me/tokens', { name: 'auto', read_only: false })).body.token;
    expect((await t.app.inject({ method: 'PUT', url: '/api/licence', headers: { authorization: `Bearer ${token}` }, payload: { licence: licenceText() } })).statusCode).toBe(403);
    expect((await t.call('PUT', '/api/licence', { licence: licenceText() })).status).toBe(200);
    expect((await t.call('GET', '/api/extensions')).body.licence.state).toBe('valid');
    expect((await t.call('DELETE', '/api/licence')).status).toBe(200);
    expect((await t.call('GET', '/api/licence')).body.state).toBe('none');
  });
});
