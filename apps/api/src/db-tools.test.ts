import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { toolKey } from './lib/db-tools.js';

// A stand-in for the Adminer container: same contract (key header, database headers), echoes what it receives.
const seen: { headers: http.IncomingHttpHeaders; url: string; body: string }[] = [];
let expectedKey = '';
const waiting: (() => void)[] = [];
const tool = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push({ headers: req.headers, url: req.url!, body });
    if (req.headers['x-navirack-key'] !== expectedKey) { res.writeHead(403); return res.end('Forbidden'); }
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
    res.end(`<html><head><title>t</title></head><body>db=${h('db')} user=${h('username')} server=${h('server')} driver=${h('driver')} cookie=${req.headers.cookie ?? ''} method=${req.method} body=${body}</body></html>`);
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
let prod: any, siteId: number, collabId: number, dbName: string, dbUser: string;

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
  expectedKey = await toolKey(ctx.db, ctx.cfg.appKey);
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

describe('installing a manager', () => {
  it('downloads only the chosen one, offers it once ready, and uninstalling removes it from the server', async () => {
    const t0 = await admin.call('GET', '/api/db-tools');
    expect(t0.body.tools.map((x: any) => x.state)).toEqual(['not_installed', 'not_installed']);
    expect(agent.dbToolPulled.size).toBe(0);
    await admin.call('PUT', '/api/db-tools', { enabled: ['phpmyadmin'], default: 'phpmyadmin', idleMinutes: 15 });
    const b = await installed();
    expect([...agent.dbToolPulled]).toEqual(['phpmyadmin']);
    expect(b.tools.map((x: any) => [x.id, x.state])).toEqual([['adminer', 'not_installed'], ['phpmyadmin', 'installed']]);
    // A failed download is shown with its reason, and the site is not offered the tool.
    agent.dbToolPullError = 'pull access denied';
    await admin.call('PUT', '/api/db-tools', { enabled: ['phpmyadmin', 'adminer'], default: 'phpmyadmin', idleMinutes: 15 });
    const c = await installed();
    expect(c.tools[0]).toMatchObject({ id: 'adminer', state: 'failed', error: 'pull access denied' });
    const g = await owner.call('GET', `/api/environments/${prod.id}/database/manager`);
    expect(g.body.tools.map((x: any) => x.id)).toEqual(['phpmyadmin']);
    agent.dbToolPullError = null;
    await admin.call('PUT', '/api/db-tools', { enabled: ['phpmyadmin', 'adminer'], default: 'phpmyadmin', idleMinutes: 15 });
    expect((await installed()).tools[0].state).toBe('installed');
    // The panel stopped during a download: after 20 minutes it is shown as interrupted, with a way to try again.
    await ctx.db.query(`UPDATE navirack_meta SET value=$1 WHERE key='db_tools_state'`, [JSON.stringify({ adminer: { state: 'installing', at: new Date().toISOString() }, phpmyadmin: { state: 'installed', at: new Date().toISOString() } })]);
    await ctx.dbToolsIdle(new Date(Date.now() + 5 * 60_000));
    expect((await admin.call('GET', '/api/db-tools')).body.tools[0].state).toBe('installing');
    await ctx.dbToolsIdle(new Date(Date.now() + 21 * 60_000));
    expect((await admin.call('GET', '/api/db-tools')).body.tools[0].state).toBe('failed');
    // Uninstalling both: nothing left on the server, the sites see the manager as off.
    await admin.call('PUT', '/api/db-tools', { enabled: [], default: 'adminer', idleMinutes: 15 });
    expect(agent.dbToolPulled.size).toBe(0);
    expect((await installed()).tools.map((x: any) => x.state)).toEqual(['not_installed', 'not_installed']);
    expect((await owner.call('GET', `/api/environments/${prod.id}/database/manager`)).body.available).toBe(false);
  });
});

describe('database managers', () => {
  it('are off until the hosting team turns one on', async () => {
    const r = await owner.call('GET', `/api/environments/${prod.id}/database/manager`);
    expect(r.body).toMatchObject({ available: false, reason: 'disabled', tools: [] });
    expect((await owner.call('POST', `/api/environments/${prod.id}/database/manager`, {})).status).toBe(409);
    expect((await owner.call('PUT', '/api/db-tools', { enabled: ['adminer'], default: 'adminer', idleMinutes: 15 })).status).toBe(403);
    const on = await admin.call('PUT', '/api/db-tools', { enabled: ['adminer', 'phpmyadmin'], default: 'phpmyadmin', idleMinutes: 15 });
    expect(on.status).toBe(200);
    expect([...agent.dbToolPulled].sort()).toEqual(['adminer', 'phpmyadmin']);
    await installed();
    const g = await owner.call('GET', `/api/environments/${prod.id}/database/manager`);
    expect(g.body).toMatchObject({ available: true, default: 'phpmyadmin' });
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
    expect(p2.body).toContain('cookie=adminer_sid=abc123 method=POST body=a=1&b=2');
    expect(seen.at(-1)!.url).toBe('/?select=wp_posts');
    expect(seen.at(-1)!.headers['x-navirack-key']).toBe(expectedKey);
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
    expect(await ctx.dbToolsIdle(new Date(Date.now() + 30 * 60_000))).not.toContain('adminer');
    expect(agent.dbToolRunning.has('adminer')).toBe(true);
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
    const o = await collab.call('POST', `/api/environments/${prod.id}/database/manager`, {});
    expect(o.body.tool).toBe('phpmyadmin');
    agent.dbTools.set('phpmyadmin', agent.dbTools.get('adminer')!);
    expect((await collab.raw(o.body.url)).statusCode).toBe(200);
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
    expect(stopped.sort()).toEqual(['adminer', 'phpmyadmin']);
    expect(agent.dbToolRunning.size).toBe(0);
    const open = (await ctx.db.query(`SELECT count(*)::int AS n FROM db_tool_sessions WHERE closed_at IS NULL`)).rows[0].n;
    expect(open).toBe(0);
  });

  it('turning a tool off closes its sessions and removes it', async () => {
    await admin.login('admin@navirack.test', 'admin-password-123');
    const o = await admin.call('POST', `/api/environments/${prod.id}/database/manager`, { tool: 'adminer' });
    expect((await admin.raw(o.body.url)).statusCode).toBe(200);
    expect(agent.dbToolRunning.has('adminer')).toBe(true);
    const r = await admin.call('PUT', '/api/db-tools', { enabled: ['phpmyadmin'], default: 'adminer', idleMinutes: 10 });
    expect(r.body.default).toBe('phpmyadmin');
    expect(agent.dbToolRunning.has('adminer')).toBe(false);
    expect((await admin.raw(o.body.url)).statusCode).toBe(410);
    const st = await admin.call('GET', '/api/db-tools');
    expect(st.body.settings).toEqual({ enabled: ['phpmyadmin'], default: 'phpmyadmin', idleMinutes: 10 });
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
