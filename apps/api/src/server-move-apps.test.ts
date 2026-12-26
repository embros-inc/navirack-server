/** Catalogue applications between two panels that really talk to each other; agents, engines and DNS are simulated. */
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAgent } from './agent.js';
import { FakeOrchestrator } from './orchestrator.js';
import { seed } from './seed.js';
import { buildApp } from './server.js';
import { currentStep, totp } from './services/automation.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { runAppMoves, settleApps } from './services/server-move-apps.js';
import { reopenAbandoned } from './services/server-switch.js';

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const SECRET = 'JBSWY3DPEHPK3PXP', OLD = '203.0.113.5', NEW = '203.0.113.9';

class Routed extends FakeOrchestrator {
  routes = new Map<string, any>();
  async updateRoutes(_ref: string, slug: string, _domains: string[], mw: any) { this.routes.set(slug, mw); return true; }
}

async function panel(ip: string) {
  const port = await freePort(), agent = new FakeAgent(), orch = new Routed();
  const { app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false, publicUrl: `http://127.0.0.1:${port}` }, orch, agent, mailer: new LogMailer(), pollMs: 0 });
  ctx.dns.target = ip;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await app.listen({ port, host: '127.0.0.1' });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' } });
  const cookie = [login.headers['set-cookie']].flat().filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
  const admin = async (method: string, url: string, payload?: unknown) => {
    const x = await app.inject({ method: method as 'GET', url, payload: payload as object, headers: { cookie } });
    return { status: x.statusCode, body: x.body ? JSON.parse(x.body) : null };
  };
  /** Sites and applications in turn, as on a server: each may wait for the other. */
  const drain = async (turns = 60) => {
    for (let i = 0; i < turns; i++) {
      await ctx.db.query(`UPDATE operations SET not_before=NULL WHERE status='queued'`);
      await ctx.db.query(`UPDATE move_services SET next_at=now() - interval '1 minute' WHERE next_at > now()`);
      const worked = await workOnce(ctx), moved = await runAppMoves(ctx, new Date(Date.now() + 1000));
      await ctx.servicesTick?.();
      if (!worked && !moved) return;
    }
  };
  const one = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows[0];
  return { app, ctx, agent, orch, admin, drain, one };
}
type Panel = Awaited<ReturnType<typeof panel>>;

let old: Panel, fresh: Panel, moveId: number;
const envs: number[] = [], apps: number[] = [];
const move = async () => (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body;
const app = async (n = 0) => (await move()).applications.apps.find((a: any) => a.id === apps[n]);
const site = async (n = 0) => (await move()).items.find((i: any) => i.remote_env === envs[n]);
const oldApp = (n = 0) => old.one(`SELECT * FROM service_instances WHERE id=$1`, [apps[n]]);
const oldEnv = (n = 0) => old.one(`SELECT * FROM environments WHERE id=$1`, [envs[n]]);
const here = async (n = 0) => fresh.one(`SELECT * FROM service_instances WHERE id=$1`, [(await app(n)).here]);
const goLive = async () => fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { items: [(await site(0)).id, (await site(1)).id], apps: [(await app()).item.id] });
const connections = (p: Panel) => p.ctx.db.query(`SELECT alias, env_keys FROM service_connections ORDER BY environment_id`).then((r: any) => r.rows);

beforeAll(async () => {
  [old, fresh] = await Promise.all([panel(OLD), panel(NEW)]);
  const plan = (await old.admin('GET', '/api/plans')).body[1];
  const c = (await old.admin('POST', '/api/clients', { name: 'Atelier Ama', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } })).body.client;
  for (const name of ['Boutique', 'Journal']) {
    const made = (await old.admin('POST', '/api/sites', { client_id: c.id, name, runtime_pack: 'php', mode: 'files' })).body;
    envs.push((await old.one(`SELECT id FROM environments WHERE site_id=$1`, [made.site?.id ?? made.id])).id);
  }
  await old.drain();
  await old.ctx.db.query(`UPDATE environments SET domains='["boutique.ci"]' WHERE id=$1`, [envs[0]]);
  const add = async (body: object) => {
    const r = await old.admin('POST', '/api/services', { client_id: c.id, scope: 'client', ...body });
    expect([r.status, r.body.error]).toEqual([200, undefined]);
    for (let i = 0; i < 6; i++) await old.ctx.servicesTick!();
    return r.body.id as number;
  };
  apps.push(await add({ catalog_id: 'postgresql', name: 'Base commune' }));
  apps.push(await add({ catalog_id: 'n8n', name: 'Automates', domain: 'auto.ci' }));
  for (const e of envs) expect((await old.admin('POST', `/api/services/${apps[0]}/connections`, { environment_id: e })).status).toBe(200);
  await old.drain();
  for (const n of [0, 1]) old.agent.svcVolumes.set((await oldApp(n)).slug, ['data']);
  await old.ctx.db.query(`UPDATE users SET totp_secret=$1, totp_confirmed=TRUE WHERE email='admin@navirack.test'`, [SECRET]);
  const code = (await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) })).body.code;
  moveId = (await fresh.admin('POST', '/api/server-moves', { code })).body.id;
}, 120_000);
afterAll(async () => { for (const p of [old, fresh]) { await p.app.close(); await p.ctx.db.close(); } });

describe('applications brought from another Navirack server', () => {
  it('lists them, and asks for their sites first', async () => {
    expect(await app()).toMatchObject({ name: 'Base commune', sites: envs, missing_sites: ['Boutique', 'Journal'], blocker: null, item: null });
    const r = await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps: [apps[0]] });
    expect([r.status, r.body.error]).toEqual([422, expect.stringContaining('Journal')]);
  });

  it('copies the data, and starts nothing', async () => {
    await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: envs });
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps })).body).toEqual({ queued: 2 });
    await fresh.drain();
    expect(await app()).toMatchObject({ item: { status: 'copied', error: null, report: { volumes: { data: {} } } } });
    const mine = await here(), theirs = await oldApp();
    expect(mine).toMatchObject({ status: 'stopped', moved: { state: 'copy' }, domain: null, template: theirs.template });
    expect(fresh.agent.services.size).toBe(0);
    expect(await connections(fresh)).toEqual([]);
    expect((await oldApp()).status).toBe('running');
    expect(old.agent.services.get(theirs.slug)!.state).toBe('running');
    // The password of the old server, under the key of this one.
    expect(mine.values_enc).not.toBe(theirs.values_enc);
    const seen = async (p: Panel, id: number) => (await p.admin('GET', `/api/services/${id}`)).body.secrets;
    expect(await seen(fresh, mine.id)).toEqual(await seen(old, theirs.id));
    // Nobody starts it, nor changes it, before the switch.
    expect((await fresh.admin('POST', `/api/services/${mine.id}/actions`, { action: 'start' })).status).toBe(409);
  });

  it('only switches with all that is tied to it', async () => {
    const [a, s] = [await app(), await site()];
    for (const b of [{ items: [s.id] }, { apps: [a.item.id] }, { items: [s.id], apps: [a.item.id] }]) expect((await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, b)).status).toBe(409);
    expect((await oldEnv()).moved).toBe(null);
  });

  it('gives all of them back when the application does not start here', async () => {
    fresh.agent.failNextSvcApply = true;
    expect((await goLive()).body).toEqual({ queued: 3 });
    await fresh.drain();
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x).toMatchObject({ status: 'copied', error: expect.stringContaining('Base commune') });
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    expect(old.agent.services.get((await oldApp()).slug)!.state).toBe('running');
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
    expect(await here()).toMatchObject({ status: 'stopped', moved: { state: 'copy' } });
    expect(fresh.agent.services.size).toBe(0);
    expect(await connections(fresh)).toEqual([]);
  });

  it('gives the application back when one of its sites fails', async () => {
    let n = 0;
    fresh.agent.onMovePull = () => { if (++n === 3) throw new Error('agent : not enough free disk space on this server'); };
    await goLive();
    await fresh.drain();
    fresh.agent.onMovePull = null;
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x).toMatchObject({ status: 'copied', error: expect.any(String) });
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    for (const k of [0, 1]) expect(await oldEnv(k)).toMatchObject({ status: 'running', moved: null });
    expect(fresh.agent.services.size).toBe(0);
  });

  it('puts the sites and their application in service together', async () => {
    const order: string[] = [];
    fresh.agent.onMovePull = () => { order.push('pull'); };
    const apply = fresh.agent.engineSvcApply.bind(fresh.agent);
    fresh.agent.engineSvcApply = async (s, spec) => {
      // The last copy is made once everything is closed there.
      expect(old.agent.services.get((await oldApp()).slug)!.state).toBe('exited');
      for (const n of [0, 1]) expect((await oldEnv(n)).moved.state).toBe('closing');
      order.push('start');
      return apply(s, spec);
    };
    await goLive();
    await fresh.drain();
    fresh.agent.engineSvcApply = apply; fresh.agent.onMovePull = null;
    expect(order.at(-1)).toBe('start');
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x).toMatchObject({ status: 'switched', error: null });
    expect(await here()).toMatchObject({ status: 'running', moved: null });
    expect(await connections(fresh)).toEqual(await connections(old));
    const spec = fresh.agent.services.get((await here()).slug)!.spec;
    expect(spec.connections).toHaveLength(2);
    expect(await oldApp()).toMatchObject({ status: 'stopped', moved: { state: 'relay' } });
    // Said to have left for good, even the site without a domain of its own: they are not opened again a few hours later.
    for (const n of [0, 1]) expect((await oldEnv(n)).moved.state).toBe('relay');
    expect(await reopenAbandoned(old.ctx, new Date(Date.now() + 7 * 3600_000))).toBe(0);
    // It stays out of reach there, for its owner and for the automatic tasks.
    expect((await old.admin('POST', `/api/services/${apps[0]}/actions`, { action: 'start' })).status).toBe(409);
    await old.ctx.servicesTick!();
    expect((await oldApp()).status).toBe('stopped');
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps: [apps[0]] })).status).toBe(422);
  });

  it('gives all of them back on request', async () => {
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/items/${(await site()).id}/back`, {})).status).toBe(200);
    await fresh.drain();
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x).toMatchObject({ status: 'copied', error: null });
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
    expect(fresh.agent.services.size).toBe(0);
  });

  it('opens the sites and the application together from the old server', async () => {
    await goLive();
    await fresh.drain();
    const gone = (await old.admin('GET', '/api/server-moves/gone')).body;
    expect(gone.map((g: any) => [g.name, !!g.app])).toEqual([['Boutique', false], ['Journal', false], ['Base commune', true]]);
    expect((await old.admin('POST', `/api/server-moves/gone/${envs[0]}/back`, {})).status).toBe(200);
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
    // Taken back there: here everything is still in service until someone gives it back.
    await fresh.admin('POST', `/api/server-moves/${moveId}/apps/${(await app()).item.id}/back`, {});
    await fresh.drain();
    expect((await app()).item.status).toBe('copied');
  });

  it('opens the sites even when their application cannot start again there', async () => {
    const start = old.agent.engineSvcAction.bind(old.agent), { slug } = await oldApp();
    // Its containers are gone: they are created again.
    await goLive();
    await fresh.drain();
    old.agent.services.delete(slug);
    await fresh.admin('POST', `/api/server-moves/${moveId}/items/${(await site()).id}/back`, {});
    await fresh.drain();
    for (let i = 0; i < 6; i++) await old.ctx.servicesTick!();
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    expect(old.agent.services.get(slug)!.spec.connections).toHaveLength(2);
    // One of them only is left: it is not taken for the application.
    const status = old.agent.engineSvcStatus.bind(old.agent);
    let made = 0; const apply = old.agent.engineSvcApply.bind(old.agent);
    old.agent.engineSvcApply = async (x, spec) => { made++; old.agent.engineSvcStatus = status; return apply(x, spec); };
    await goLive();
    await fresh.drain();
    old.agent.engineSvcStatus = async (x) => (await status(x)).slice(0, -1);
    await fresh.admin('POST', `/api/server-moves/${moveId}/items/${(await site()).id}/back`, {});
    await fresh.drain();
    old.agent.engineSvcApply = apply; old.agent.engineSvcStatus = status;
    expect([made, (await oldApp()).status, (await app()).item.status]).toEqual([1, 'running', 'copied']);
    // Docker refuses there, while all goes well here: nothing moves, and it is said.
    await goLive();
    await fresh.drain();
    old.agent.engineSvcAction = async (s, action) => { if (action === 'start') throw new Error('agent : no space left on device'); return start(s, action); };
    await fresh.admin('POST', `/api/server-moves/${moveId}/items/${(await site()).id}/back`, {});
    await fresh.drain();
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x).toMatchObject({ status: 'switched', error: expect.stringContaining('no space left') });
    expect(await here()).toMatchObject({ status: 'running' });
    expect(await oldApp()).toMatchObject({ status: 'stopped', moved: { state: 'relay' } });
    for (const n of [0, 1]) expect((await oldEnv(n)).moved.state).toBe('relay');
    old.agent.engineSvcAction = start;
    // Left running there by an agent that went silent: stopped at the next look.
    await old.agent.engineSvcAction(slug, 'start');
    await reopenAbandoned(old.ctx);
    expect(old.agent.services.get(slug)!.state).toBe('exited');
    await fresh.admin('POST', `/api/server-moves/${moveId}/items/${(await site()).id}/back`, {});
    await fresh.drain();
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    // After a failed switch there is no other choice: the sites open there without it, and it is said on both sides.
    old.agent.engineSvcAction = async (s, action) => { if (action === 'start') throw new Error('agent : no space left on device'); return start(s, action); };
    fresh.agent.failNextSvcApply = true;
    await goLive();
    await fresh.drain();
    old.agent.engineSvcAction = start;
    expect(await oldApp()).toMatchObject({ status: 'failed', moved: null, last_error: expect.stringContaining('no space left') });
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
    expect((await app()).item).toMatchObject({ status: 'copied', error: expect.stringContaining('no space left') });
    await old.admin('POST', `/api/services/${apps[0]}/actions`, { action: 'start' });
    for (let i = 0; i < 6; i++) await old.ctx.servicesTick!();
    expect((await oldApp()).status).toBe('running');
  });

  it('does not lock the copies for ever when the old server is gone for good', async () => {
    const { url } = await fresh.one(`SELECT url FROM moves WHERE id=$1`, [moveId]), apply = fresh.agent.engineSvcApply.bind(fresh.agent);
    fresh.agent.engineSvcApply = async () => {
      await fresh.ctx.db.query(`UPDATE moves SET url=$2 WHERE id=$1`, [moveId, `http://127.0.0.1:${await freePort()}`]);
      throw new Error('agent : no space left on device');
    };
    await goLive();
    await fresh.drain(400);
    fresh.agent.engineSvcApply = apply;
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x).toMatchObject({ status: 'copied', error: expect.stringContaining('ancien serveur') });
    expect(fresh.agent.services.size).toBe(0);
    await fresh.ctx.db.query(`UPDATE moves SET url=$2 WHERE id=$1`, [moveId, url]);
    expect(await reopenAbandoned(old.ctx, new Date(Date.now() + 7 * 3600_000))).toBeGreaterThan(0);
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
  });

  it('gives up as well when the old server disappears once a site has opened here', async () => {
    const { url } = await fresh.one(`SELECT url FROM moves WHERE id=$1`, [moveId]), gone = `http://127.0.0.1:${await freePort()}`;
    const db = fresh.ctx.db, tx = db.tx.bind(db);
    let cut = false;
    db.tx = (async (fn: any) => {
      const r = await tx(fn);
      if (!cut && (await fresh.one(`SELECT 1 AS x FROM move_items WHERE move_id=$1 AND state->>'opened'='true'`, [moveId]))) { cut = true; await db.query(`UPDATE moves SET url=$2 WHERE id=$1`, [moveId, gone]); }
      return r;
    }) as typeof db.tx;
    await goLive();
    await fresh.drain(1500);
    db.tx = tx;
    expect(cut).toBe(true);
    await fresh.ctx.db.query(`UPDATE moves SET url=$2 WHERE id=$1`, [moveId, url]);
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x.status).toBe('copied');
    for (const e of envs) await old.admin('POST', `/api/server-moves/gone/${e}/back`, {});
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
  }, 90_000);

  it('connects an application to the sites of its own switch only', async () => {
    const mine = (await fresh.one(`SELECT array_agg(id) AS ids FROM service_connections`)).ids;
    const rename = (alias: string) => old.ctx.db.query(`UPDATE service_connections SET alias=$3 WHERE instance_id=$1 AND environment_id=$2`, [apps[0], envs[0], alias]);
    const { alias } = await old.one(`SELECT alias FROM service_connections WHERE instance_id=$1 AND environment_id=$2`, [apps[0], envs[0]]);
    await rename('db');
    await goLive();
    await fresh.drain();
    expect((await app()).item).toMatchObject({ status: 'copied', error: expect.stringContaining('connections') });
    await rename(alias);
    // A site here that now belongs to someone else.
    const env = (await site(0)).environment_id, was = await fresh.one(`SELECT s.id, s.client_id FROM sites s JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [env]);
    const other = (await fresh.one(`INSERT INTO clients (name, slug, plan_id) SELECT 'Autre', 'autre', plan_id FROM clients WHERE id=$1 RETURNING id`, [was.client_id])).id;
    await fresh.ctx.db.query(`UPDATE sites SET client_id=$2 WHERE id=$1`, [was.id, other]);
    await goLive();
    await fresh.drain();
    await fresh.ctx.db.query(`UPDATE sites SET client_id=$2 WHERE id=$1`, [was.id, was.client_id]);
    expect((await app()).item.status).toBe('copied');
    expect((await fresh.one(`SELECT array_agg(id) AS ids FROM service_connections`)).ids).toEqual(mine);
    for (const n of [0, 1]) expect((await oldEnv(n)).moved).toBe(null);
  });

  it('keeps the volumes when a private customer connects a site meanwhile', async () => {
    const { id } = await old.one(`SELECT s.client_id AS id FROM sites s JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [envs[1]]);
    const hidden = (await old.one(`INSERT INTO clients (name, slug, plan_id, private) SELECT 'Discret', 'discret', plan_id, TRUE FROM clients WHERE id=$1 RETURNING id`, [id])).id;
    const move = (to: number) => old.ctx.db.query(`UPDATE sites SET client_id=$2 WHERE id=(SELECT site_id FROM environments WHERE id=$1)`, [envs[1], to]);
    await move(hidden);
    await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps: [apps[0]] });
    await fresh.drain();
    expect((await app()).item).toMatchObject({ status: 'failed', error: expect.stringContaining('client privé') });
    await move(id);
    await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps: [apps[0]] });
    await fresh.drain();
    expect((await app()).item.status).toBe('copied');
  });

  it('switches while another application is still being copied, and keeps the sites it waits for', async () => {
    await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps: [apps[1]] });
    let go = () => {}, begun = () => {};
    const gate = new Promise<void>((ok) => { go = ok; }), pulling = new Promise<void>((ok) => { begun = ok; }), pull = fresh.agent.movePull.bind(fresh.agent);
    fresh.agent.movePull = async (slug, spec) => { if (slug.startsWith('svc-automates')) { begun(); await gate; } return pull(slug, spec); };
    const copies = runAppMoves(fresh.ctx, new Date(Date.now() + 1000), 'copies');
    await pulling;
    await goLive();
    const env = (await site(0)).environment_id, name = (await fresh.one(`SELECT s.id, s.name FROM sites s JOIN environments e ON e.site_id=s.id WHERE e.id=$1`, [env]));
    expect((await fresh.admin('DELETE', `/api/sites/${name.id}`, { confirm: name.name })).status).toBe(409);
    for (let i = 0; i < 30; i++) {
      await fresh.ctx.db.query(`UPDATE operations SET not_before=NULL WHERE status='queued'`);
      await workOnce(fresh.ctx); await runAppMoves(fresh.ctx, new Date(Date.now() + 1000), 'switches');
    }
    expect((await app()).item.status).toBe('switched');
    expect((await app(1)).item.status).toBe('copying');
    go(); await copies; fresh.agent.movePull = pull;
    expect((await app(1)).item.status).toBe('copied');
    await fresh.admin('POST', `/api/server-moves/${moveId}/apps/${(await app()).item.id}/back`, {});
    await fresh.drain();
    expect((await app()).item.status).toBe('copied');
  });

  it('opens again what a new server closed and forgot', async () => {
    await goLive();
    for (let i = 0; i < 10 && !(await oldApp()).moved; i++) { await workOnce(fresh.ctx); await runAppMoves(fresh.ctx, new Date(Date.now() + 1000)); }
    expect((await oldApp()).moved?.state).toBe('closing');
    expect(await reopenAbandoned(old.ctx, new Date(Date.now() + 7 * 3600_000))).toBeGreaterThan(0);
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
    for (const n of [0, 1]) expect(await oldEnv(n)).toMatchObject({ status: 'running', moved: null });
    // The new server finds them open again: it keeps its copies as copies.
    await fresh.drain();
    for (const x of [(await app()).item, await site(0), await site(1)]) expect(x.status).toBe('copied');
    expect(await oldApp()).toMatchObject({ status: 'running', moved: null });
  });

  it('hands over the visitors of an application of its own', async () => {
    const a = await app(1);
    expect(a).toMatchObject({ domain: 'auto.ci', sites: [], item: { status: 'copied' } });
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { apps: [a.item.id] })).body).toEqual({ queued: 1 });
    // Its image checks itself: the proxy sends nobody there before it says that it is ready.
    const status = fresh.agent.engineSvcStatus.bind(fresh.agent), seen: string[] = [];
    fresh.agent.engineSvcStatus = async (slug) => {
      expect((await oldApp(1)).moved.state).toBe('closing');
      seen.push(seen.length < 2 ? 'starting' : 'healthy');
      return (await status(slug)).map((c) => ({ ...c, health: seen.at(-1) }));
    };
    await fresh.drain();
    fresh.agent.engineSvcStatus = status;
    expect(seen).toEqual(['starting', 'starting', 'healthy']);
    expect(fresh.agent.services.get((await here(1)).slug)!.spec.localImages).toBe(true);
    expect((await app(1)).item).toMatchObject({ status: 'switched', report: { relay: true, bare: ['auto.ci'] } });
    expect(await here(1)).toMatchObject({ domain: 'auto.ci', status: 'running', held_domains: ['auto.ci'], moved: { state: 'here' } });
    expect((old.agent.svcRoutes.get((await oldApp(1)).slug) as any).middlewares.relay).toMatchObject({ to: NEW });
    const resolver = { resolve4: async () => [NEW], resolve6: async () => [], resolveCname: async () => [], resolveNs: async () => [] } as never;
    expect(await settleApps(fresh.ctx, new Date(), resolver)).toBe(0);
    expect(await settleApps(fresh.ctx, new Date(Date.now() + 25 * 3600_000), resolver)).toBe(1);
    expect((await here(1)).moved).toBe(null);
  });

  it('forgets a copy deleted here, and can bring it again', async () => {
    const id = (await app()).here;
    expect((await fresh.admin('DELETE', `/api/services/${id}`, { confirm: 'Base commune' })).status).toBe(200);
    expect(await app()).toMatchObject({ here: null, item: null });
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/apps`, { apps: [apps[0]] })).body).toEqual({ queued: 1 });
    await fresh.drain();
    expect((await app()).item.status).toBe('copied');
  });
});
