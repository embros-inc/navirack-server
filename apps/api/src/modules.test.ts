import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { flushWebhooks } from './services/webhooks.js';
// @ts-expect-error plain ESM example module, no types
import { createModule } from '../../../modules/upload-guard/server.mjs';

let app: any, ctx: any, envId = 0, base = '', guard: any, secret = '';
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
const php = (s: string) => ({ path: '/shell.php', content: s });

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
  envId = (await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
});
afterAll(async () => { guard?.close(); await app.close(); await ctx.db.close(); });

describe('modules', () => {
  it('installé depuis son adresse par le super-admin seulement, désactivé, secret montré une fois', async () => {
    expect((await owner.call('POST', '/api/modules', { base_url: 'http://127.0.0.1:1' })).status).toBe(403);
    expect((await admin.call('POST', '/api/modules', { base_url: 'http://127.0.0.1:1' })).body.error).toContain('Manifeste illisible');
    // The module needs the secret before it can verify anything: start it once the panel has given it.
    const tmp = createModule('pas-encore'); await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(tmp.address() as AddressInfo).port}`;
    const r = await admin.call('POST', '/api/modules', { base_url: base });
    expect(r.status).toBe(200);
    expect(r.body.module).toMatchObject({ id: 'upload-guard', enabled: false, version: '1.0.0' });
    expect(r.body.module.secret_enc).toBeUndefined();
    expect(r.body.token).toBeNull();
    secret = r.body.secret;
    tmp.close();
    guard = createModule(secret); await new Promise<void>((res) => guard.listen(Number(base.split(':').pop()), '127.0.0.1', res));
    expect((await admin.call('POST', '/api/modules', { base_url: base })).status).toBe(409);
  });

  it('désactivé : aucun effet ; activé : refuse une porte dérobée, laisse passer le code ordinaire', async () => {
    const put = (b: any) => owner.call('PUT', `/api/environments/${envId}/files/content`, b);
    expect((await put(php('<?php eval(base64_decode($_POST["x"]));'))).status).toBe(200);
    await admin.call('PATCH', '/api/modules/upload-guard', { enabled: true });
    const bad = await put(php('<?php system($_GET["c"]);'));
    expect(bad.status).toBe(403);
    expect(bad.body.error).toContain('Refusé par le module « Garde des envois »');
    expect(bad.body.error).toContain('commande système');
    expect((await put({ path: '/hello.php', content: '<?php echo "Bonjour";' })).status).toBe(200);
    // Events reach the module, signed; the menu shows its screen.
    await flushWebhooks(ctx);
    const page = await (await fetch(base + '/')).text();
    expect(page).toContain('files.');
    expect((await admin.call('GET', '/api/modules/menu')).body).toEqual([{ id: 'upload-guard', label: 'Garde des envois', url: base + '/' }]);
  });

  it('module en panne : mode « open » laisse passer et note l\'erreur ; mode « closed » suspend l\'action', async () => {
    await new Promise<void>((r) => guard.close(() => r()));
    const put = () => owner.call('PUT', `/api/environments/${envId}/files/content`, { path: '/a.php', content: '<?php echo 1;' });
    expect((await put()).status).toBe(200);
    expect((await admin.call('GET', '/api/modules')).body[0].last_error).toContain('before:file.write');
    await admin.call('PATCH', '/api/modules/upload-guard', { fail_mode: 'closed' });
    const r = await put();
    expect(r.status).toBe(503);
    expect(r.body.error).toContain('ne répond pas');
    await admin.call('PATCH', '/api/modules/upload-guard', { enabled: false });
    expect((await put()).status).toBe(200);
  });

  it('un module avec accès API reçoit un compte de service : jeton sans 2FA, jamais de connexion au panneau, coupé quand le module est désactivé', async () => {
    const http = await import('node:http');
    const man = { id: 'rapports', name: 'Rapports', version: '0.1.0', api: 'read', events: [], hooks: [] };
    const srv = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(man)); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const r = await admin.call('POST', '/api/modules', { base_url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` });
    srv.close();
    const tok = r.body.token as string;
    expect(tok.startsWith('gsm_')).toBe(true);
    const api = (m: string, u: string, p?: unknown) => app.inject({ method: m, url: u, payload: p, headers: { authorization: `Bearer ${tok}` } });
    expect((await api('GET', '/api/sites')).statusCode).toBe(401); // disabled until enabled
    await admin.call('PATCH', '/api/modules/rapports', { enabled: true });
    expect((await api('GET', '/api/sites')).statusCode).toBe(200);
    expect((await api('POST', '/api/clients', { name: 'X', plan_id: 1, owner: { name: 'X', email: 'x@x.ci' } })).statusCode).toBe(403);
    expect((await actor().login('module-rapports@modules.gsm.invalid', 'quoi-que-ce-soit')).status).toBe(401);
    // A newer manifest asking for write access is disabled for review.
    man.api = 'write'; man.version = '0.2.0';
    const srv2 = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(man)); });
    await new Promise<void>((res) => srv2.listen(Number(r.body.module.base_url.split(':').pop()), '127.0.0.1', res));
    const up = await admin.call('POST', '/api/modules/rapports/refresh');
    srv2.close();
    expect(up.body).toMatchObject({ version: '0.2.0', disabled_for_review: true });
    expect((await api('GET', '/api/sites')).statusCode).toBe(401);
    expect((await admin.call('DELETE', '/api/modules/rapports')).status).toBe(200);
  });
});
