/** Moving sites between two panels that really talk to each other over HTTP; only the agents are simulated. */
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentUnreachable, FakeAgent } from './agent.js';
import { decryptSecret } from './lib/core.js';
import { open, seal } from './lib/seal.js';
import { FakeOrchestrator } from './orchestrator.js';
import { seed } from './seed.js';
import { buildApp } from './server.js';
import { currentStep, totp } from './services/automation.js';
import { LogMailer } from './services/mail.js';
import { recoverInterrupted, workOnce } from './services/operations.js';
import { parseCode, resumeMoves } from './services/server-move.js';

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const SECRET = 'JBSWY3DPEHPK3PXP';

async function panel() {
  const port = await freePort();
  const agent = new FakeAgent(), orch = new FakeOrchestrator();
  const { app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false, publicUrl: `http://127.0.0.1:${port}` }, orch, agent, mailer: new LogMailer(), pollMs: 0 });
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
  const drain = async () => { for (let i = 0; i < 60 && await workOnce(ctx); i++); };
  return { app, ctx, agent, orch, port, session, drain, admin: await session('admin@navirack.test', 'admin-password-123') };
}
type Panel = Awaited<ReturnType<typeof panel>>;

let old: Panel, fresh: Panel;
let ama: { password: string }, envId: number, hiddenEnv: number, clientId: number;

/** A code as the administrator makes it, with a second factor. */
let codeCount = 0;
async function newCode() {
  await old.ctx.db.query(`UPDATE users SET totp_secret=$1, totp_confirmed=TRUE, totp_last_step=NULL WHERE email='admin@navirack.test'`, [SECRET]);
  const r = await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) });
  expect(r.status).toBe(200);
  codeCount++;
  return r.body as { id: number; code: string };
}

beforeAll(async () => {
  [old, fresh] = await Promise.all([panel(), panel()]);
  const plan = (await old.admin('GET', '/api/plans')).body[1];
  const c = (await old.admin('POST', '/api/clients', { name: 'Atelier Ama', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } })).body;
  clientId = c.client.id; ama = { password: c.initialPassword };
  const owner = await old.session('ama@atelier.test', c.initialPassword);
  const made = (await owner('POST', '/api/sites', { client_id: clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files' })).body;
  envId = (await old.ctx.db.query(`SELECT id FROM environments WHERE site_id=$1`, [made.site?.id ?? made.id])).rows[0].id;
  await old.drain();
  await old.ctx.db.query(`UPDATE environments SET domains='["boutique.ci","www.boutique.ci"]', wp_auto_update='minor', settings='{"php.memory_limit":"128M"}', web_rules='{}' WHERE id=$1`, [envId]);
  await old.ctx.db.query(`UPDATE environments SET env_vars = env_vars || '{"API_KEY":"clé-secrète","DB_HOST":"mariadb"}' WHERE id=$1`, [envId]);
  await old.ctx.db.query(`INSERT INTO cron_jobs (environment_id, name, schedule, command) VALUES ($1,'nightly','0 3 * * *','php artisan schedule:run')`, [envId]);
  await old.ctx.db.query(`INSERT INTO coolify_services (environment_id, kind, orchestrator_ref, env_var) VALUES ($1,'postgresql','x','DATABASE_URL')`, [envId]);
  await old.ctx.db.query(`INSERT INTO wp_components (environment_id, type, slug, version) VALUES ($1,'core','wordpress','6.8.1')`, [envId]);
  // A private customer, whose sites are not the team's to move.
  const p = (await old.admin('POST', '/api/clients', { name: 'Cabinet Discret', plan_id: plan.id, private: true, owner: { name: 'Eve', email: 'eve@discret.test' } })).body;
  const site = (await old.ctx.db.query(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) VALUES ($1,'Dossiers secrets','dossiers','php','files') RETURNING id`, [p.client.id])).rows[0].id;
  hiddenEnv = (await old.ctx.db.query(`INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant) VALUES ($1,'production','discret-dossiers-production','8.3','fpm-nginx') RETURNING id`, [site])).rows[0].id;
}, 120_000);
afterAll(async () => { for (const p of [old, fresh]) { await p.app.close(); await p.ctx.db.close(); } });

describe('moving sites between two Navirack servers', () => {
  let moveId: number;

  it('gives a code only to a super administrator who proves it again', async () => {
    expect((await old.admin('POST', '/api/server-moves/codes', {})).status).toBe(409); // no second factor on the account
    await newCode();
    expect((await old.admin('POST', '/api/server-moves/codes', { code: '000000' })).status).toBe(422);
    const owner = await old.session('ama@atelier.test', ama.password);
    for (const [m, u] of [['GET', '/api/server-moves/codes'], ['POST', '/api/server-moves/codes'], ['GET', '/api/server-moves'], ['POST', '/api/server-moves']]) expect((await owner(m, u, m === 'POST' ? {} : undefined)).status).toBe(403);
    // The secret is not kept in clear, and never shown again.
    const list = (await old.admin('GET', '/api/server-moves/codes')).body;
    expect(JSON.stringify(list)).not.toMatch(/secret|nvk-move/);
  });

  it('lists what the old server holds, private customers by name only', async () => {
    const { code } = await newCode();
    expect((await fresh.admin('POST', '/api/server-moves', { code: 'x'.repeat(60) })).status).toBe(422);
    const r = await fresh.admin('POST', '/api/server-moves', { code });
    expect(r.status).toBe(200);
    moveId = r.body.id;
    const m = (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body;
    expect(m.sites).toHaveLength(1);
    expect(m.sites[0]).toMatchObject({ name: 'Boutique', wordpress: true, database: 'mariadb', services: ['postgresql'], domains: ['boutique.ci', 'www.boutique.ci'], blocker: null, here: null });
    expect(m.clients.find((c: any) => c.private).name).toBe('Cabinet Discret');
    expect(JSON.stringify(m)).not.toContain('Dossiers secrets');
    expect(JSON.stringify(m)).not.toMatch(/clé-secrète|secret_enc|password/);
  });

  it('belongs to the first server that used it', async () => {
    const { code } = await newCode();
    const c = parseCode(code);
    const call = async (op: string, peer: string, key = c.key, over: Record<string, unknown> = {}) => {
      const nonce = 'ab'.repeat(16);
      const res = await fetch(`${c.url}/transfer/v1/call`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-navirack-transfer': c.id }, body: new Uint8Array(seal(key, `request|${c.id}`, Buffer.from(JSON.stringify({ op, nonce, peer, ...over })))) });
      const b = Buffer.from(await res.arrayBuffer());
      return { status: res.status, body: res.status === 200 ? JSON.parse(open(key, `answer|${nonce}`, b).toString()) : JSON.parse(b.toString()) };
    };
    const one = 'a'.repeat(43), two = 'b'.repeat(43);
    expect((await call('inventory', one)).status).toBe(403); // nobody yet
    expect((await call('hello', one)).status).toBe(200);
    expect((await call('hello', two)).status).toBe(403);
    expect((await call('inventory', two)).status).toBe(403);
    expect((await call('inventory', one, Buffer.alloc(32, 1))).status).toBe(403);
    expect((await call('inventory', one)).status).toBe(200);
    // The site of a private customer, and one that does not exist: same answer, whatever is asked.
    for (const op of ['site', 'list', 'files', 'dump']) for (const env of [hiddenEnv, 99999]) expect((await call(op, one, c.key, { env })).status).toBe(404);
    expect(old.agent.moves.filter((x) => x.env.startsWith('discret'))).toEqual([]);
    const id = (await old.admin('GET', '/api/server-moves/codes')).body[0].id;
    await old.admin('DELETE', `/api/server-moves/codes/${id}`);
    expect((await call('inventory', one)).status).toBe(403);
    // Nobody signed in, no code at all.
    expect((await old.app.inject({ method: 'POST', url: '/transfer/v1/call', payload: 'x' })).statusCode).toBe(403);
  });

  it('takes a site with its customer, people, settings and database, and holds back what acts outside', async () => {
    const started = await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
    expect(started.body).toEqual({ queued: 1 });
    await fresh.drain();
    const m = (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body;
    expect(m.items[0]).toMatchObject({ status: 'copied', error: null, domains: ['boutique.ci', 'www.boutique.ci'] });
    const { db, cfg } = fresh.ctx;
    const e = (await db.query(`SELECT e.*, s.name AS site, c.name AS client, c.slug AS client_slug FROM environments e JOIN sites s ON s.id=e.site_id JOIN clients c ON c.id=s.client_id WHERE e.id=$1`, [m.items[0].environment_id])).rows[0];
    const was = (await old.ctx.db.query(`SELECT * FROM environments WHERE id=$1`, [envId])).rows[0];
    expect(e).toMatchObject({ site: 'Boutique', client: 'Atelier Ama', slug: was.slug, status: 'running', wp_auto_update: 'none', backup_off: true, settings: { 'php.memory_limit': '128M' } });
    expect(e.domains).toHaveLength(1);
    expect(e.domains[0]).not.toContain('boutique.ci');
    // Same database name and password; the former host name of older versions is replaced.
    const [a, b] = [(await old.ctx.db.query(`SELECT * FROM databases WHERE environment_id=$1`, [envId])).rows[0], (await db.query(`SELECT * FROM databases WHERE environment_id=$1`, [e.id])).rows[0]];
    expect(b.name).toBe(a.name);
    expect(decryptSecret(cfg.appKey, b.password_enc)).toBe(decryptSecret(old.ctx.cfg.appKey, a.password_enc));
    expect(e.env_vars).toMatchObject({ API_KEY: 'clé-secrète', DB_NAME: a.name, DB_HOST: 'navirack-mariadb' });
    expect(e.env_vars.SMTP_USER).not.toBe(was.env_vars.SMTP_USER);
    expect(e.env_vars.DATABASE_URL).toMatch(/^postgres:\/\/app:/);
    expect((await db.query(`SELECT enabled, command FROM cron_jobs WHERE environment_id=$1`, [e.id])).rows).toEqual([{ enabled: false, command: 'php artisan schedule:run' }]);
    expect((await db.query(`SELECT mode FROM mail_accounts WHERE environment_id=$1`, [e.id])).rows[0].mode).toBe('capture');
    // The owner signs in with the password they already had.
    expect((await (await fresh.session('ama@atelier.test', ama.password))('GET', '/api/me')).status).toBe(200);
    expect((await db.query(`SELECT count(*)::int AS n FROM email_outbox WHERE recipient='ama@atelier.test'`).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n).toBe(0);
    const calls = fresh.agent.moves.map((x) => x.method + (x.args?.kind ? `:${x.args.kind}` : ''));
    expect(calls).toEqual(['moveVolume', 'movePull', 'moveDatabase:mariadb', 'moveDatabase:postgresql', 'moveSettle']);
    expect(fresh.agent.moves[4].args).toMatchObject({ before: { DB_HOST: 'mariadb' }, after: { DB_HOST: 'navirack-mariadb' }, home: `https://${e.domains[0]}` });
    // Nothing changed on the old server.
    expect((await old.ctx.db.query(`SELECT * FROM environments WHERE id=$1`, [envId])).rows[0]).toEqual(was);
  });

  it('brings a copy up to date without making anything twice', async () => {
    const count = async () => (await fresh.ctx.db.query(`SELECT (SELECT count(*)::int FROM clients) c, (SELECT count(*)::int FROM sites) s, (SELECT count(*)::int FROM environments) e, (SELECT count(*)::int FROM users) u, (SELECT count(*)::int FROM plans) p, (SELECT count(*)::int FROM deployments) d`)).rows[0];
    const before = await count();
    fresh.agent.moves = [];
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] })).body.queued).toBe(1);
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] })).body.queued).toBe(0); // already under way
    await fresh.drain();
    expect(await count()).toEqual(before);
    expect(fresh.agent.moves.map((x) => x.method)).toContain('movePull');
    // Another code from the same old server finds the same copy.
    const again = (await fresh.admin('POST', '/api/server-moves', { code: (await newCode()).code })).body.id;
    expect((await fresh.admin('GET', `/api/server-moves/${again}`)).body.sites[0].here).toBeGreaterThan(0);
    await fresh.admin('POST', `/api/server-moves/${again}/start`, { sites: [envId] });
    await fresh.drain();
    expect(await count()).toEqual(before);
  });

  it('works by turns, goes on after a restart, and asks again an old server out of reach', async () => {
    const row = async () => (await fresh.ctx.db.query(`SELECT status, error, tries FROM move_items WHERE move_id=$1`, [moveId])).rows[0];
    const waiting = () => fresh.ctx.db.query(`SELECT id, not_before > now() + interval '30 seconds' AS later FROM operations WHERE status='queued' AND kind='move-copy'`).then((r: any) => r.rows);
    let turn = 0;
    fresh.agent.onMovePull = () => ({ done: ++turn > 2 });
    await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
    await fresh.drain();
    expect(turn).toBe(3);
    expect((await row()).status).toBe('copied');

    // Cut in the middle by a restart of the panel.
    fresh.agent.onMovePull = null;
    await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
    await fresh.ctx.db.query(`UPDATE operations SET status='running' WHERE status='queued' AND kind='move-copy'`);
    await fresh.ctx.db.query(`UPDATE move_items SET status='running' WHERE move_id=$1`, [moveId]);
    await recoverInterrupted(fresh.ctx);
    await resumeMoves(fresh.ctx);
    await resumeMoves(fresh.ctx); // once only
    expect(await waiting()).toHaveLength(1);
    await fresh.drain();
    expect((await row()).status).toBe('copied');

    // The old server does not answer: later, not failed.
    fresh.agent.onMovePull = () => { throw new Error('agent : old server unreachable: dial tcp: connection refused'); };
    await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
    await fresh.drain();
    expect(await row()).toMatchObject({ status: 'waiting', tries: 1 });
    expect(await waiting()).toMatchObject([{ later: true }]);
    // Any other cause is said at once, and the copy can be stopped or started again.
    const item = (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.items[0];
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/items/${item.id}/cancel`)).status).toBe(200);
    expect(await waiting()).toHaveLength(0);
    fresh.agent.onMovePull = () => { throw new Error('agent : not enough free disk space on this server'); };
    await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
    await fresh.drain();
    expect(await row()).toMatchObject({ status: 'failed', error: 'agent : not enough free disk space on this server' });
    // Its own agent restarting (an update) is not a failure: the copy waits, then goes on.
    fresh.agent.onMovePull = () => { throw new AgentUnreachable('agent injoignable'); };
    await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
    await fresh.drain();
    expect(await row()).toMatchObject({ status: 'waiting' });
    fresh.agent.onMovePull = null;
    await fresh.ctx.db.query(`UPDATE operations SET not_before=NULL WHERE status='queued'`);
    await fresh.drain();
    expect((await row()).status).toBe('copied');
  });

  it('does not take the provisional address of the old server for a name of the site', async () => {
    const { slug, domains } = (await old.ctx.db.query(`SELECT slug, domains FROM environments WHERE id=$1`, [envId])).rows[0];
    await old.ctx.db.query(`UPDATE environments SET domains=$2 WHERE id=$1`, [envId, JSON.stringify([`${slug}.preview.localhost`, 'boutique.ci'])]);
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
    const site = (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.sites.find((x: any) => x.id === envId);
    expect(site).toMatchObject({ domains: ['boutique.ci'], blocker: null });
    await old.ctx.db.query(`UPDATE environments SET domains=$2 WHERE id=$1`, [envId, JSON.stringify(domains)]);
    await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`);
  });

  it('never copies over a site already in service here', async () => {
    const env = (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.items[0].environment_id;
    await fresh.ctx.db.query(`UPDATE environments SET domains = domains || '["boutique.ci"]' WHERE id=$1`, [env]);
    expect((await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.sites[0].blocker).toBeTruthy();
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] })).status).toBe(422);
  });

  it('leaves what is already here alone: same names, same addresses', async () => {
    const third = await panel();
    try {
      // The new server already has that customer name, that e-mail address and that database.
      const plan = (await third.admin('GET', '/api/plans')).body[0];
      const c = (await third.admin('POST', '/api/clients', { name: 'Atelier Ama', plan_id: plan.id, owner: { name: 'Autre', email: 'ama@atelier.test' } })).body;
      const own = await third.session('ama@atelier.test', c.initialPassword);
      const made = (await own('POST', '/api/sites', { client_id: c.client.id, name: 'Boutique', runtime_pack: 'php', mode: 'files' })).body;
      await third.drain();
      const mine = (await third.ctx.db.query(`SELECT d.* FROM databases d JOIN environments e ON e.id=d.environment_id WHERE e.site_id=$1`, [made.site?.id ?? made.id])).rows[0];
      const theirs = (await old.ctx.db.query(`SELECT * FROM databases WHERE environment_id=$1`, [envId])).rows[0];
      expect(mine.name).toBe(theirs.name); // both are the first site of their server
      const id = (await third.admin('POST', '/api/server-moves', { code: (await newCode()).code })).body.id;
      await third.admin('POST', `/api/server-moves/${id}/start`, { sites: [envId] });
      await third.drain();
      const item = (await third.admin('GET', `/api/server-moves/${id}`)).body.items[0];
      expect(item.status).toBe('copied');
      expect(item.report.notes).toHaveLength(4); // customer, e-mail, database, file account
      const d = (await third.ctx.db.query(`SELECT name, username FROM databases WHERE environment_id=$1`, [item.environment_id])).rows[0];
      expect(d.name).not.toBe(mine.name);
      expect(d.username).not.toBe(mine.username);
      expect((await third.ctx.db.query(`SELECT * FROM databases WHERE id=$1`, [mine.id])).rows[0]).toEqual(mine);
      expect((await third.ctx.db.query(`SELECT client_id FROM users WHERE email='ama@atelier.test'`)).rows).toEqual([{ client_id: c.client.id }]);
    } finally { await third.app.close(); await third.ctx.db.close(); }
  }, 60_000);

  it('forgets the code once closed', async () => {
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/close`)).status).toBe(200);
    expect((await fresh.ctx.db.query(`SELECT secret_enc, peer_enc FROM moves WHERE id=$1`, [moveId])).rows[0]).toEqual({ secret_enc: null, peer_enc: null });
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/refresh`)).status).toBe(409);
  });
});
