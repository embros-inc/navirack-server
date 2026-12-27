import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { instanceKey, toolKey } from './lib/db-tools.js';
import { migrate } from './db/index.js';

// A stand-in for the Adminer container: same contract (key header, database headers), echoes what it receives.
const seen: { headers: http.IncomingHttpHeaders; url: string; body: string }[] = [];
let key = '';
/** Keys of the instances the tests use: each container only knows its own. */
const expected = new Map<string, string>();
const waiting: (() => void)[] = [];
const tool = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push({ headers: req.headers, url: req.url!, body });
    const instance = [...expected].find(([, k]) => k === req.headers['x-navirack-key'])?.[0];
    if (!instance) { res.writeHead(403); return res.end('Forbidden'); }
    const h = (n: string) => Buffer.from(String(req.headers[`x-navirack-db-${n}`] ?? ''), 'base64').toString();
    if (req.url!.startsWith('/?go=')) { res.writeHead(302, { location: '/?server=mariadb&db=x' }); return res.end(); }
    if (req.url === '/huge') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<html><head></head><body>é');
      const piece = Buffer.alloc(1024 * 1024, 'x'); let n = 0;
      const more = () => { while (n < 60) { n++; if (!res.write(piece)) return res.once('drain', more); } res.end('</body></html>'); };
      return more();
    }
    if (req.url === '/slow') { waiting.push(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('done'); }); return; }
    if (req.url === '/dies') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `a=${Math.random()}; path=/` }); res.write('<html><head>'); setTimeout(() => req.socket.destroy(), 20); return; }
    if (req.url === '/reset') return req.socket.destroy();
    if (req.url === '/download') { res.writeHead(200, { 'content-type': 'application/sql', 'content-disposition': 'attachment; filename="x.sql"' }); return res.end('CREATE TABLE x (id int);'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': ['adminer_sid=abc123; path=/; HttpOnly'],
      'content-security-policy': "script-src 'self' 'nonce-x'" });
    res.end(`<html><head><title>t</title></head><body>db=${h('db')} user=${h('username')} server=${h('server')} driver=${h('driver')} cookie=${req.headers.cookie ?? ''} method=${req.method} body=${body} instance=${instance}</body></html>`);
  });
});

const agent = new FakeAgent();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = String(r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.body, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }), raw: (url: string, o: any = {}) => app.inject({ url, ...o }) };
}
const admin = actor(), owner = actor(), collab = actor();
let prod: any, siteId: number, clientId: number, collabId: number, dbName: string, dbUser: string;

beforeAll(async () => {
  await new Promise<void>((r) => tool.listen(0, '127.0.0.1', r));
  agent.dbTools.set('adminer', { host: '127.0.0.1', port: (tool.address() as AddressInfo).port });
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  prod = s.body.environment; siteId = s.body.site.id;
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@atelier.test', client_role: 'collaborator' });
  collabId = col.body.id;
  await owner.call('PUT', `/api/sites/${siteId}/permissions/${collabId}`, { permissions: ['view', 'database'] });
  await collab.login('yao@atelier.test', col.body.initialPassword);
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  const d = (await ctx.db.query(`SELECT name, username FROM databases WHERE environment_id=$1`, [prod.id])).rows[0];
  dbName = d.name; dbUser = d.username;
  clientId = c.body.client.id;
  key = await toolKey(ctx.db, ctx.cfg.appKey);
  for (const i of [`site-${siteId}`, `client-${clientId}`, 'server']) expected.set(i, instanceKey(key, i));
});
afterAll(async () => { await app.close(); await ctx.db.close(); tool.close(); });

/** Waits for the background downloads started by an install to settle. */
async function installed() {
  for (let i = 0; i < 50; i++) {
    const r = await admin.call('GET', '/api/db-tools');
    if (!r.body.tools.some((x: any) => x.state === 'installing')) return r.body;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error('still installing');
}
const add = async (who: any, body: any) => { const r = await who.call('POST', '/api/db-tools/grants', body); if (r.status === 200) await installed(); return r; };
const manager = (who: any, env = prod.id) => who.call('GET', `/api/environments/${env}/database/manager`).then((r: any) => r.body);
const openTool = (who: any, tool: string, env = prod.id) => who.call('POST', `/api/environments/${env}/database/manager`, { tool });
const removeAll = async () => { for (const x of (await admin.call('GET', '/api/db-tools')).body.tools) for (const g of x.grants) await admin.call('DELETE', `/api/db-tools/grants/${g.id}`); };

describe('installing a manager', () => {
  it('downloads only the chosen one, shows why a download failed, and leaves nothing once no site has it', async () => {
    const t0 = await admin.call('GET', '/api/db-tools');
    expect(t0.body.tools.map((x: any) => x.state)).toEqual(['not_installed', 'not_installed']);
    expect(agent.dbToolPulled.size).toBe(0);
    await add(admin, { tool: 'phpmyadmin', scope: 'site', siteId });
    expect([...agent.dbToolPulled]).toEqual(['phpmyadmin']);
    agent.dbToolPullError = 'pull access denied';
    await add(admin, { tool: 'adminer', scope: 'site', siteId });
    expect((await installed()).tools[0]).toMatchObject({ id: 'adminer', state: 'failed', error: 'pull access denied' });
    expect((await manager(admin)).tools.map((x: any) => x.id)).toEqual(['phpmyadmin']);
    agent.dbToolPullError = null;
    // A long download never holds the request.
    const pull = agent.dbToolPull.bind(agent); let end = () => {};
    agent.dbToolPull = async (x: string) => { await new Promise<void>((ok) => { end = ok; }); return pull(x); };
    expect((await admin.call('POST', '/api/db-tools/grants', { tool: 'adminer', scope: 'site', siteId })).status).toBe(200);
    expect((await admin.call('GET', '/api/db-tools')).body.tools[0].state).toBe('installing');
    end(); agent.dbToolPull = pull; await installed();
    await add(admin, { tool: 'adminer', scope: 'site', siteId });
    expect((await installed()).tools[0].state).toBe('installed');
    // The panel stopped during a download: after 20 minutes it is shown as interrupted, with a way to try again.
    await ctx.db.query(`UPDATE navirack_meta SET value=$1 WHERE key='db_tools_state'`, [JSON.stringify({ adminer: { state: 'installing', at: new Date().toISOString() }, phpmyadmin: { state: 'installed', at: new Date().toISOString() } })]);
    await ctx.dbToolsIdle(new Date(Date.now() + 5 * 60_000));
    expect((await admin.call('GET', '/api/db-tools')).body.tools[0].state).toBe('installing');
    await ctx.dbToolsIdle(new Date(Date.now() + 21 * 60_000));
    expect((await admin.call('GET', '/api/db-tools')).body.tools[0].state).toBe('failed');
    // The agent does not answer (it restarts during an update): removed at the next pass, not forgotten.
    const drop = agent.dbToolRemove.bind(agent);
    agent.dbToolRemove = async () => { throw new Error('agent away'); };
    await removeAll();
    expect(agent.dbToolPulled.size).toBeGreaterThan(0);
    agent.dbToolRemove = drop;
    await ctx.dbToolsIdle(new Date());
    expect(agent.dbToolPulled.size).toBe(0);
    expect((await installed()).tools.map((x: any) => x.state)).toEqual(['not_installed', 'not_installed']);
    expect(await manager(admin)).toMatchObject({ available: false, reason: 'disabled' });
  });
});

describe('where a manager is offered', () => {
  let other: any, otherEnv: any, second: any;
  const stranger = actor();
  beforeAll(async () => {
    const plan = (await admin.call('GET', '/api/plans')).body[0];
    const c = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: plan.id, owner: { name: 'Koffi', email: 'koffi@autre.test' } });
    other = c.body.client;
    await stranger.login('koffi@autre.test', c.body.initialPassword);
    otherEnv = (await stranger.call('POST', '/api/sites', { client_id: other.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files', preset: 'wordpress' })).body;
    second = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files', preset: 'wordpress' })).body;
    for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
    for (const i of [`site-${second.site.id}`, `site-${otherEnv.site.id}`, `client-${other.id}`]) expected.set(i, instanceKey(key, i));
    agent.dbTools.set('phpmyadmin', agent.dbTools.get('adminer')!);
  });
  const page = async (who: any, tool: string, env: number) => { const o = await openTool(who, tool, env); return o.status === 200 ? (await who.raw(`${o.body.url}index.php`)).body : o.status; };

  it('one site: neither the other sites nor the other customers see it, and the team keeps it to itself unless it says otherwise', async () => {
    await add(admin, { tool: 'phpmyadmin', scope: 'site', siteId });
    expect((await manager(admin)).tools).toEqual([{ id: 'phpmyadmin', label: 'phpMyAdmin', scope: 'site' }]);
    expect((await manager(admin, second.environment.id)).tools).toEqual([]);
    expect((await manager(admin, otherEnv.environment.id)).tools).toEqual([]);
    expect(await page(admin, 'phpmyadmin', prod.id)).toContain(`instance=site-${siteId}<`);
    expect(await page(admin, 'phpmyadmin', second.environment.id)).toBe(409);
    // Closed to the customer: not offered, not opened, and the team's addition is not theirs to remove.
    const g = (await admin.call('GET', '/api/db-tools')).body.tools[1].grants[0];
    expect((await manager(owner)).tools).toEqual([]);
    expect((await openTool(owner, 'phpmyadmin')).status).toBe(409);
    // They may ask for it: opened to them, and giving it up leaves the team's.
    await add(owner, { tool: 'phpmyadmin', scope: 'site', siteId });
    expect((await manager(owner)).tools.length).toBe(1);
    expect((await owner.call('DELETE', `/api/db-tools/grants/${g.id}`)).status).toBe(200);
    expect((await manager(owner)).tools).toEqual([]);
    expect((await manager(admin)).tools.length).toBe(1);
    expect((await owner.call('DELETE', `/api/db-tools/grants/${g.id}`)).status).toBe(404);
    // Opened to the customer, then closed again: the session under way ends.
    await add(admin, { tool: 'phpmyadmin', scope: 'site', siteId, clientAccess: true });
    const o = await openTool(owner, 'phpmyadmin');
    expect((await owner.raw(`${o.body.url}index.php`)).statusCode).toBe(200);
    await add(admin, { tool: 'phpmyadmin', scope: 'site', siteId, clientAccess: false });
    expect((await owner.raw(o.body.url)).statusCode).toBe(410);
    await removeAll();
  });

  it('one customer: all their sites, in a container of their own, and nobody else', async () => {
    await add(admin, { tool: 'adminer', scope: 'client', clientId, clientAccess: true });
    for (const e of [prod.id, second.environment.id]) expect(await page(owner, 'adminer', e)).toContain(`instance=client-${clientId}<`);
    expect((await manager(stranger, otherEnv.environment.id)).tools).toEqual([]);
    // Added to one of the sites as well: that site has its own.
    await add(admin, { tool: 'adminer', scope: 'site', siteId, clientAccess: true });
    expect(await page(owner, 'adminer', prod.id)).toContain(`instance=site-${siteId}<`);
    expect(await page(owner, 'adminer', second.environment.id)).toContain(`instance=client-${clientId}<`);
    await removeAll();
  });

  it('the whole server: no database until an account is chosen, then this account only', async () => {
    await add(admin, { tool: 'adminer', scope: 'server', clientAccess: true });
    for (const e of [prod.id, second.environment.id, otherEnv.environment.id]) {
      expect((await manager(admin, e)).tools).toEqual([]);
      expect((await openTool(admin, 'adminer', e)).status).toBe(409);
    }
    await admin.call('PUT', '/api/db-tools', { serverClients: [clientId] });
    expect(await page(admin, 'adminer', prod.id)).toContain('instance=server<');
    expect((await manager(admin, otherEnv.environment.id)).tools).toEqual([]);
    expect((await manager(stranger, otherEnv.environment.id)).tools).toEqual([]);
    // An account taken off the list: the session under way ends.
    const o = await openTool(admin, 'adminer');
    expect((await admin.raw(o.body.url)).statusCode).toBe(200);
    await admin.call('PUT', '/api/db-tools', { serverClients: [], idleMinutes: 20 });
    expect((await admin.raw(o.body.url)).statusCode).toBe(410);
    expect((await admin.call('PUT', '/api/db-tools', { idleMinutes: 15 })).body).toEqual({ idleMinutes: 15, serverClients: [] });
    await removeAll();
  });

  it('a private customer: the hosting team neither adds a tool there nor sees the one they have', async () => {
    const own = await add(owner, { tool: 'adminer', scope: 'site', siteId });
    await ctx.db.query(`UPDATE clients SET private=TRUE WHERE id=$1`, [clientId]);
    const seen = (await admin.call('GET', '/api/db-tools')).body.tools[0];
    expect([seen.state, seen.grants]).toEqual(['installed', []]);
    for (const b of [{ scope: 'site', siteId }, { scope: 'client', clientId }]) expect((await add(admin, { tool: 'phpmyadmin', ...b })).status).toBe(404);
    expect((await admin.call('DELETE', `/api/db-tools/grants/${own.body.id}`)).status).toBe(404);
    expect((await openTool(admin, 'adminer')).status).toBe(404);
    expect(await page(owner, 'adminer', prod.id)).toContain(`instance=site-${siteId}<`);
    await ctx.db.query(`UPDATE clients SET private=FALSE WHERE id=$1`, [clientId]);
    await removeAll();
  });

  it('a customer who also belongs to the team opens it on the side they are on', async () => {
    await add(admin, { tool: 'adminer', scope: 'site', siteId });
    await ctx.db.query(`UPDATE users SET staff_role='technician' WHERE email='koffi@autre.test'`);
    expect(await page(stranger, 'adminer', prod.id)).toContain(`instance=site-${siteId}<`);
    const o = await openTool(stranger, 'adminer');
    await ctx.db.query(`UPDATE sessions SET space='client' WHERE user_id=(SELECT id FROM users WHERE email='koffi@autre.test')`);
    expect((await stranger.raw(o.body.url)).statusCode).toBe(410);
    await ctx.db.query(`UPDATE users SET staff_role=NULL WHERE email='koffi@autre.test'`);
    await removeAll();
  });

  it('an owner adds one in their own account only, when the plan includes it', async () => {
    const own = await add(owner, { tool: 'adminer', scope: 'site', siteId, clientAccess: false });
    expect(own.body.client_access).toBe(true); // for themselves
    expect((await manager(owner)).catalog.map((x: any) => [x.id, x.state])).toEqual([['adminer', 'installed'], ['phpmyadmin', 'not_installed']]);
    expect(await page(owner, 'adminer', prod.id)).toContain(`instance=site-${siteId}<`);
    expect((await add(stranger, { tool: 'adminer', scope: 'site', siteId })).status).toBe(404);
    expect((await add(stranger, { tool: 'adminer', scope: 'client', clientId })).status).toBe(404);
    expect((await stranger.call('DELETE', `/api/db-tools/grants/${own.body.id}`)).status).toBe(404);
    expect((await add(owner, { tool: 'adminer', scope: 'server' })).status).toBe(403);
    expect((await owner.call('PUT', '/api/db-tools', { serverClients: [clientId] })).status).toBe(403);
    expect((await owner.call('GET', '/api/db-tools')).status).toBe(403);
    // A collaborator with the database right opens it, but adds nothing.
    expect((await manager(collab)).tools.map((x: any) => x.id)).toEqual(['adminer']);
    expect((await manager(collab)).catalog).toEqual([]);
    expect((await add(collab, { tool: 'phpmyadmin', scope: 'site', siteId })).status).toBe(403);
    // The plan says no: neither adding nor opening, and the session under way ends.
    const o = await openTool(owner, 'adminer');
    await ctx.db.query(`UPDATE plans SET disabled_features = array_append(disabled_features, 'db_tools')`);
    expect((await owner.raw(o.body.url)).statusCode).toBe(410);
    expect(await manager(owner)).toMatchObject({ available: false, tools: [], catalog: [] });
    expect((await openTool(owner, 'adminer')).status).toBe(409);
    expect((await add(owner, { tool: 'phpmyadmin', scope: 'site', siteId })).status).toBe(403);
    await ctx.db.query(`UPDATE plans SET disabled_features = array_remove(disabled_features, 'db_tools')`);
    expect((await owner.call('DELETE', `/api/db-tools/grants/${own.body.id}`)).status).toBe(200);
    expect(agent.dbToolPulled.size).toBe(0);
  });

  it('a server coming from 1.2.0 keeps a manager only on the sites where it was opened', async () => {
    const upgrade = async (enabled: string[], opened: [any, number, string][]) => {
      await ctx.db.query(`DROP TABLE db_tool_grants`); await ctx.db.query(`DELETE FROM db_tool_sessions`);
      await ctx.db.query(`DELETE FROM audit_events WHERE action='database.manager_opened'`);
      for (const [email, env, tool] of opened) await ctx.db.query(`INSERT INTO audit_events (actor_id, environment_id, action, details) VALUES ((SELECT id FROM users WHERE email=$1),$2,'database.manager_opened',$3)`, [email, env, JSON.stringify({ tool })]);
      for (const [k, v] of [['db_tools', JSON.stringify({ enabled, default: 'adminer', idleMinutes: 30 })], ['db_tools_running', JSON.stringify(enabled)], ['db_tools_state', JSON.stringify(Object.fromEntries(enabled.map((x) => [x, { state: 'installed', at: new Date().toISOString() }])))], ['schema_version', '65']])
        await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [k, v]);
      for (const x of enabled) { agent.dbToolPulled.add(x); agent.dbToolRunning.set(x, 'old'); }
      await migrate(ctx.db);
      return (await ctx.db.query(`SELECT tool, scope, site_id, client_access FROM db_tool_grants ORDER BY site_id`)).rows;
    };
    // Nothing installed in 1.2.0: nothing appears.
    expect(await upgrade([], [['admin@navirack.test', prod.id, 'adminer']])).toEqual([]);
    // Installed, opened by the team on one site and by a customer on another.
    const rows = await upgrade(['adminer', 'phpmyadmin'], [['admin@navirack.test', prod.id, 'adminer'], ['admin@navirack.test', prod.id, 'adminer'], ['koffi@autre.test', otherEnv.environment.id, 'adminer']]);
    expect(rows).toEqual([{ tool: 'adminer', scope: 'site', site_id: siteId, client_access: false }, { tool: 'adminer', scope: 'site', site_id: otherEnv.site.id, client_access: true }]);
    expect((await admin.call('GET', '/api/db-tools')).body.settings).toEqual({ idleMinutes: 30, serverClients: [] });
    // The shared containers of 1.2.0 go, and the image nobody uses any more.
    await ctx.dbToolsIdle(new Date());
    expect([...agent.dbToolRunning.keys()]).toEqual([]);
    expect([...agent.dbToolPulled]).toEqual(['adminer']);
    // Once done, a restart adds nothing back.
    await removeAll();
    await migrate(ctx.db);
    expect((await ctx.db.query(`SELECT 1 FROM db_tool_grants`)).rows).toEqual([]);
    await admin.call('PUT', '/api/db-tools', { idleMinutes: 15 });
  });
});

describe('database managers', () => {
  it('are absent until someone adds one', async () => {
    const r = await owner.call('GET', `/api/environments/${prod.id}/database/manager`);
    expect(r.body).toMatchObject({ available: false, reason: 'disabled', tools: [] });
    expect((await owner.call('POST', `/api/environments/${prod.id}/database/manager`, {})).status).toBe(409);
    for (const tool of ['adminer', 'phpmyadmin']) await add(admin, { tool, scope: 'site', siteId, clientAccess: true });
    expect([...agent.dbToolPulled].sort()).toEqual(['adminer', 'phpmyadmin']);
    const g = await owner.call('GET', `/api/environments/${prod.id}/database/manager`);
    expect(g.body.available).toBe(true);
    expect(g.body.tools.map((x: any) => x.id)).toEqual(['adminer', 'phpmyadmin']);
  });

  it('opens the environment\'s own database, password and tool cookies never reach the browser', async () => {
    const o = await owner.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'adminer' });
    expect(o.status).toBe(200);
    expect(o.body.url).toMatch(/^\/dbtools\/[A-Za-z0-9_-]{43}\/$/);
    // The tool's page needs no panel cookie (it is sandboxed): the token in the address is the access.
    const p = await owner.raw(o.body.url);
    expect(p.statusCode).toBe(200);
    expect(p.body).toContain(`db=${dbName} user=${dbUser} server=navirack-mariadb driver=server`);
    expect(p.body).toContain(`<link rel="stylesheet" href="${o.body.url}navirack-theme.css"></head>`);
    expect(p.headers['set-cookie']).toBeUndefined();
    const csp = [p.headers['content-security-policy']].flat().join(' | ');
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("'nonce-x'"); // the tool's own policy is kept
    expect(p.headers['referrer-policy']).toBe('no-referrer');
    expect(p.headers['x-frame-options']).toBe('DENY');
    const pw = (await ctx.db.query(`SELECT password_enc FROM databases WHERE environment_id=$1`, [prod.id])).rows[0].password_enc;
    expect(p.body).not.toContain(pw);
    // The tool's session cookie is kept by the panel and sent back to it.
    const p2 = await owner.raw(`${o.body.url}?select=wp_posts`, { method: 'POST', payload: 'a=1&b=2', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(p2.body).toContain('cookie=adminer_sid=abc123 method=POST body=a=1&b=2 instance=');
    expect(seen.at(-1)!.url).toBe('/?select=wp_posts');
    expect(seen.at(-1)!.headers['x-navirack-key']).toBe(expected.get(`site-${siteId}`));
    // Redirects stay under the session's address; downloads pass through.
    const r = await owner.raw(`${o.body.url}?go=1`);
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`${o.body.url}?server=mariadb&db=x`);
    const dl = await owner.raw(`${o.body.url}download`);
    expect(dl.headers['content-disposition']).toContain('x.sql');
    expect(dl.body).toBe('CREATE TABLE x (id int);');
    // The panel's theme, for this tool.
    const css = await owner.raw(`${o.body.url}navirack-theme.css`);
    expect(css.headers['content-type']).toContain('text/css');
    expect(css.body).toContain('--nv-accent:#F4A300');
    expect(css.body).toContain('#menu{');
    expect(css.body).toMatch(/@media \(prefers-color-scheme:dark\)\{:root\{color-scheme:dark;[^}]*--nv-icon-filter:invert/);
    const audit = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='database.manager_opened'`)).rows;
    expect(audit.at(-1).details).toEqual({ tool: 'adminer' });
  });

  it('lets a huge page through without keeping it, and passes the address exactly as received', async () => {
    const o = await owner.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'adminer' });
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    let size = 0, start = '';
    await new Promise<void>((ok, ko) => http.get(base + o.body.url + 'huge', (r) => {
      r.on('data', (c: Buffer) => { size += c.length; if (start.length < 4000) start += c.toString('utf8', 0, 4000); });
      r.on('end', ok); r.on('error', ko);
    }).on('error', ko));
    expect(size).toBeGreaterThan(60 * 1024 * 1024);
    expect(start).toContain('navirack-theme.css"></head><body>é');
    await owner.raw(`${o.body.url}?edit=a%20b%0Ac&x=%2F`);
    expect(seen.at(-1)!.url).toBe('/?edit=a%20b%0Ac&x=%2F');
    // An operation cut short is never shown as "starting", which would hide that it did not finish.
    const cut = await owner.raw(`${o.body.url}reset`, { method: 'POST', payload: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(cut.statusCode).toBe(503);
    expect(cut.body).toContain("L'opération a été interrompue");
    expect(cut.body).not.toContain('http-equiv');
    // Nor is a page that stopped the tool loaded again and again by itself.
    const crash = await owner.raw(`${o.body.url}reset`);
    expect(crash.statusCode).toBe(503);
    expect(crash.body).not.toContain('http-equiv');
    // The tool stops while the panel saves its cookie: the browser gets an end, not a page that loads for ever.
    const query = ctx.db.query.bind(ctx.db);
    ctx.db.query = async (q: string, p?: unknown[]) => { if (q.includes('SET cookies')) await new Promise((r) => setTimeout(r, 120)); return query(q, p); };
    try {
      const dead = await Promise.race([owner.raw(`${o.body.url}dies`).then((r: any) => r.statusCode), new Promise((r) => setTimeout(() => r('hangs'), 3000))]);
      expect(dead).toBe(503);
    } finally { ctx.db.query = query; }
  });

  it('answers one spelling of its address only, so that the sandbox and the hidden session always apply', async () => {
    const o = await owner.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'adminer' });
    const token = o.body.url.split('/')[2], before = seen.length;
    const other = token[0].charCodeAt(0).toString(16);
    for (const url of [`/%64btools/${token}/?z=${o.body.url}`, `/%64btools/${token}`, `/dbtools/%${other}${token.slice(1)}/?z=${o.body.url}`]) {
      const r = await owner.raw(url);
      expect([url, r.statusCode]).toEqual([url, 404]);
      expect([r.headers['content-type'], r.body]).toEqual(['text/plain; charset=utf-8', 'Not found']);
    }
    expect(seen.length).toBe(before); // the tool saw nothing
    const { loggedUrl } = await import('./lib/logged-url.js');
    expect(loggedUrl(`${o.body.url}?db=a%20b`)).toBe('/dbtools/***/?db=a%20b');
    expect(loggedUrl('/hooks/k/secret/push')).toBe('/hooks/k/***/push');
    expect(loggedUrl('/api/sites?q=100%25')).toBe('/api/sites?q=100%25');
    for (const url of [`/%64btools/${token}/?z=${o.body.url}`, `/%2564btools/${token}/`, `/%2fdbtools%2f${token}`]) expect(loggedUrl(url)).not.toContain(token);
  });

  it('gives the place back when a read announces a body, or when its cookie cannot be saved', async () => {
    const o = await owner.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'adminer' });
    const within = (p: Promise<any>) => Promise.race([p.then((r) => r.statusCode), new Promise((r) => setTimeout(() => r('hangs'), 3000))]);
    expect(await within(owner.raw(o.body.url, { method: 'GET', payload: 'a=1', headers: { 'content-type': 'text/plain' } }))).toBe(200);
    expect(seen.at(-1)!.headers['content-length']).toBeUndefined();
    const query = ctx.db.query.bind(ctx.db);
    ctx.db.query = async (q: string, p?: unknown[]) => { if (q.includes('SET cookies')) throw new Error('database away'); return query(q, p); };
    await query(`UPDATE db_tool_sessions SET cookies='{}'`);
    try { for (let i = 0; i < 4; i++) expect(await within(owner.raw(`${o.body.url}dies`))).toBe(500); } finally { ctx.db.query = query; }
    expect(await within(owner.raw(o.body.url))).toBe(200);
  });

  it('a customer has three requests at a time, and a session at work never counts as idle', async () => {
    const o = await owner.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'adminer' });
    const calls = [1, 2, 3, 4].map(() => owner.raw(`${o.body.url}slow`));
    const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); };
    await until(() => waiting.length === 3);
    await new Promise((r) => setTimeout(r, 100));
    expect(waiting.length).toBe(3); // the fourth waits its turn
    // Half an hour later the import still runs: neither its session nor the container goes.
    expect(await ctx.dbToolsIdle(new Date(Date.now() + 30 * 60_000))).not.toContain(`adminer:site-${siteId}`);
    expect(agent.dbToolRunning.has(`adminer:site-${siteId}`)).toBe(true);
    waiting.shift()!();
    await until(() => waiting.length === 3);
    expect(waiting.length).toBe(3);
    for (const w of waiting.splice(0)) w();
    expect((await Promise.all(calls)).map((r: any) => r.body)).toEqual(['done', 'done', 'done', 'done']);
    await ctx.db.query(`UPDATE db_tool_sessions SET last_seen_at=now()`);
  });

  it('needs the "database" permission, and a panel session (no API token)', async () => {
    await owner.call('PUT', `/api/sites/${siteId}/permissions/${collabId}`, { permissions: ['view', 'files'] });
    expect((await collab.call('POST', `/api/environments/${prod.id}/database/manager`, {})).status).toBe(403);
    const tok = await owner.call('POST', '/api/me/tokens', { name: 'ci', read_only: false });
    if (tok.status === 200 || tok.status === 201) {
      const r = await app.inject({ method: 'POST', url: `/api/environments/${prod.id}/database/manager`, payload: {}, headers: { authorization: `Bearer ${tok.body.token}` } });
      expect(r.statusCode).toBe(403);
    }
  });

  it('ends at once when the permission is removed or the user signs out', async () => {
    await owner.call('PUT', `/api/sites/${siteId}/permissions/${collabId}`, { permissions: ['view', 'database'] });
    const o = await collab.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'phpmyadmin' });
    expect(o.body.tool).toBe('phpmyadmin');
    agent.dbTools.set('phpmyadmin', agent.dbTools.get('adminer')!);
    // Its home page is about the server: it opens on the site's own tables.
    const home = await collab.raw(o.body.url);
    expect(home.statusCode).toBe(302);
    expect(home.headers.location).toBe(`${o.body.url}index.php?route=/database/structure&db=${dbName}`);
    expect((await collab.raw(home.headers.location)).statusCode).toBe(200);
    await owner.call('PUT', `/api/sites/${siteId}/permissions/${collabId}`, { permissions: ['view'] });
    const gone = await collab.raw(o.body.url);
    expect(gone.statusCode).toBe(410);
    expect(gone.body).toContain('Session terminée');
    await owner.call('PUT', `/api/sites/${siteId}/permissions/${collabId}`, { permissions: ['view', 'database'] });
    expect((await collab.raw(o.body.url)).statusCode).toBe(410); // a closed session stays closed

    const o2 = await owner.call('POST', `/api/environments/${prod.id}/database/manager`, {});
    expect((await owner.raw(o2.body.url)).statusCode).toBe(200);
    await owner.call('POST', '/api/auth/logout');
    expect((await owner.raw(o2.body.url)).statusCode).toBe(410);
    expect((await owner.raw('/dbtools/' + 'x'.repeat(43) + '/')).statusCode).toBe(410);
  });

  it('stops the containers nobody uses after the idle delay', async () => {
    expect(agent.dbToolRunning.size).toBeGreaterThan(0);
    const later = new Date(Date.now() + 16 * 60_000);
    const stopped = await ctx.dbToolsIdle(later);
    expect(stopped.sort()).toEqual([`adminer:site-${siteId}`, `phpmyadmin:site-${siteId}`]);
    expect(agent.dbToolRunning.size).toBe(0);
    const open = (await ctx.db.query(`SELECT count(*)::int AS n FROM db_tool_sessions WHERE closed_at IS NULL`)).rows[0].n;
    expect(open).toBe(0);
  });

  it('removing a tool from a site ends its sessions and its container', async () => {
    await admin.login('admin@navirack.test', 'admin-password-123');
    const o = await openTool(admin, 'adminer');
    expect((await admin.raw(o.body.url)).statusCode).toBe(200);
    expect(agent.dbToolRunning.has(`adminer:site-${siteId}`)).toBe(true);
    const g = (await admin.call('GET', '/api/db-tools')).body.tools[0].grants[0];
    expect(g).toMatchObject({ scope: 'site', site_name: 'Blog', client_name: 'Atelier', running: true });
    expect((await admin.call('DELETE', `/api/db-tools/grants/${g.id}`)).status).toBe(200);
    expect(agent.dbToolRunning.has(`adminer:site-${siteId}`)).toBe(false);
    expect((await admin.raw(o.body.url)).statusCode).toBe(410);
    expect([...agent.dbToolPulled]).toEqual(['phpmyadmin']);
  });

  it('a deleted site takes its tool with it', async () => {
    await openTool(admin, 'phpmyadmin').then((o: any) => admin.raw(o.body.url));
    expect(agent.dbToolRunning.has(`phpmyadmin:site-${siteId}`)).toBe(true);
    await ctx.db.query(`DELETE FROM sites WHERE id=$1`, [siteId]);
    await ctx.dbToolsIdle(new Date());
    expect(agent.dbToolRunning.size).toBe(0);
    expect(agent.dbToolPulled.size).toBe(0);
  });
});

describe('the look of the managers', () => {
  it('shows the full texts that were asked for, and says when a text is cut', async () => {
    const { TOOL_CSS } = await import('./lib/db-tools.js');
    // phpMyAdmin puts each value in an element of its own: the rules must reach it, not only the cell.
    expect(TOOL_CSS.phpmyadmin).toContain('td.data *{white-space:nowrap;text-overflow:ellipsis}');
    expect(TOOL_CSS.phpmyadmin).toContain('[value=F]:checked) .table_results tbody td.data *{white-space:inherit}');
  });

  it("keeps the button of a group of databases on the group's own line", async () => {
    const { TOOL_CSS } = await import('./lib/db-tools.js');
    // 18px lower, it sat on the next group and opened the wrong one.
    expect(TOOL_CSS.phpmyadmin).toContain('li.navGroup:not([class*=Container]) > .block:has(>.container){top:1px}');
  });

  it('uses only colours the installed theme gives, readable in every tone, light and dark', async () => {
    const { themeVariables, TOOL_CSS } = await import('./lib/db-tools.js');
    const { NAVIRACK, contrast } = await import('./services/themes.js');
    for (const mode of ['light', 'dark'] as const) {
      const css = themeVariables({ mode, light: NAVIRACK.light, dark: NAVIRACK.dark });
      const v = Object.fromEntries([...css.matchAll(/(--nv-[a-z-]+):([^;}]+)/g)].map((m) => [m[1], m[2]]));
      for (const used of Object.values(TOOL_CSS).join('').matchAll(/var\((--nv-[a-z-]+)/g)) expect(v, used[1]).toHaveProperty(used[1]);
      for (const on of ['sheet', 'side', 'hover', 'accent-soft']) expect(contrast(v['--nv-ink'], v[`--nv-${on}`]), `${mode} ink on ${on}`).toBeGreaterThan(7);
      for (const on of ['sheet', 'side']) for (const text of ['ink-muted', 'info', 'ok', 'accent-text']) expect(contrast(v[`--nv-${text}`], v[`--nv-${on}`]), `${mode} ${text} on ${on}`).toBeGreaterThan(4.5);
      for (const tone of ['ok', 'err']) expect(contrast(v[`--nv-${tone}`], v[`--nv-${tone}-soft`]), `${mode} ${tone}`).toBeGreaterThan(4.5);
      expect(contrast(v['--nv-line-strong'], v['--nv-sheet']), `${mode} field borders`).toBeGreaterThan(3);
    }
  });
});

describe('phpMyAdmin from the catalogue', () => {
  it('gets the same look, ahead of its own theme although it reads ours first', async () => {
    const css = (await app.inject({ url: '/api/catalog-theme/phpmyadmin.css' })).body;
    expect(css).toContain(':is(#nv,:root){');
    expect(css).toContain('\n&,[data-bs-theme]{'); // the root's own rules stay on the root
    expect(css.match(/\{/g)!.length).toBe(css.match(/\}/g)!.length);
    expect(css).not.toContain('nv-open'); // needs the script only the panel adds
  });
});

describe('page injection', () => {
  it('puts the stand-ins first (never before the doctype) and the theme last in the head', async () => {
    const { injectIntoPage } = await import('./routes/db-tools.js');
    const adminer = injectIntoPage(`<!DOCTYPE html>\n<html lang='en'>\n<link rel="stylesheet" href="?file=default.css">\n<body class='adminer'>x</body></html>`, '<link id=nv>', "script-src 'nonce-QUJD' 'strict-dynamic'");
    expect(adminer.startsWith('<!DOCTYPE html>\n<html lang=\'en\'><script nonce="QUJD">')).toBe(true);
    expect(adminer.indexOf('default.css')).toBeLessThan(adminer.indexOf('<link id=nv>'));
    expect(adminer.indexOf('<link id=nv>')).toBeLessThan(adminer.indexOf('<body'));
    const pma = injectIntoPage('<!doctype html><html><head><meta charset="utf-8"><link href="theme.css"></head><body></body></html>', '<link id=nv>', '');
    expect(pma).toMatch(/^<!doctype html><html><head><script>.*<\/script><meta charset="utf-8"><link href="theme.css"><link id=nv><\/head>/);
  });
});
