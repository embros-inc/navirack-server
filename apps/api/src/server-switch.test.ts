/** The switch of a site between two panels that really talk to each other; agents, engines and DNS are simulated. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAgent } from './agent.js';
import { encryptSecret } from './lib/core.js';
import { FakeOrchestrator } from './orchestrator.js';
import { seed } from './seed.js';
import { buildApp } from './server.js';
import { currentStep, totp } from './services/automation.js';
import { runDueJobs } from './services/cron.js';
import { recordFailure } from './services/ip-bans.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { answerSwitch, reopenAbandoned, settleSwitched, wantedDomains } from './services/server-switch.js';

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
const SECRET = 'JBSWY3DPEHPK3PXP', OLD = '203.0.113.5', NEW = '203.0.113.9';

/** Engine with live routes: keeps what the proxy was given. */
class Routed extends FakeOrchestrator {
  routes = new Map<string, { domains: string[]; mw: any }>();
  log: string[] = [];
  async updateRoutes(_ref: string, slug: string, domains: string[], mw: any) { this.routes.set(slug, { domains, mw }); return true; }
  override async stop(r: string) { this.log.push('stop'); return super.stop(r); }
  override async start(r: string) { this.log.push('start'); return super.start(r); }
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
  const drain = async () => { for (let i = 0; i < 60; i++) { await ctx.db.query(`UPDATE operations SET not_before=NULL WHERE status='queued'`); if (!await workOnce(ctx)) return; } };
  const env = async (id: number) => (await ctx.db.query(`SELECT * FROM environments WHERE id=$1`, [id])).rows[0];
  return { app, ctx, agent, orch, admin, drain, env };
}
type Panel = Awaited<ReturnType<typeof panel>>;

let old: Panel, fresh: Panel, envId: number, hereId: number, moveId: number, itemId: number, cert: { cert: string; key: string };
const item = async () => (await fresh.admin('GET', `/api/server-moves/${moveId}`)).body.items[0];
const slug = 'atelier-ama-boutique-production';

function makeCert(days: number) {
  const dir = mkdtempSync(join(tmpdir(), 'switch-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(days), '-subj', '/CN=boutique.ci', '-addext', 'subjectAltName=DNS:boutique.ci,DNS:www.boutique.ci', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  return { cert: readFileSync(join(dir, 'c'), 'utf8'), key: readFileSync(join(dir, 'k'), 'utf8') };
}

beforeAll(async () => {
  cert = makeCert(60);
  [old, fresh] = await Promise.all([panel(OLD), panel(NEW)]);
  const plan = (await old.admin('GET', '/api/plans')).body[1];
  const c = (await old.admin('POST', '/api/clients', { name: 'Atelier Ama', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } })).body;
  const made = (await old.admin('POST', '/api/sites', { client_id: c.client.id, name: 'Boutique', runtime_pack: 'php', mode: 'files' })).body;
  envId = (await old.ctx.db.query(`SELECT id FROM environments WHERE site_id=$1`, [made.site?.id ?? made.id])).rows[0].id;
  await old.drain();
  old.agent.proxyCerts = [{ ...cert, domains: ['boutique.ci', 'www.boutique.ci'] }];
  await old.ctx.db.query(`UPDATE environments SET domains='["boutique.ci","www.boutique.ci"]', wp_auto_update='minor' WHERE id=$1`, [envId]);
  await old.ctx.db.query(`INSERT INTO cron_jobs (environment_id, name, schedule, command, next_run_at) VALUES ($1,'nightly','0 3 * * *','php job.php', now() - interval '1 minute')`, [envId]);
  await old.ctx.db.query(`UPDATE users SET totp_secret=$1, totp_confirmed=TRUE WHERE email='admin@navirack.test'`, [SECRET]);
  const code = (await old.admin('POST', '/api/server-moves/codes', { code: totp(SECRET, currentStep()) })).body.code;
  moveId = (await fresh.admin('POST', '/api/server-moves', { code })).body.id;
  await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] });
  await fresh.drain();
  const i = await item();
  itemId = i.id; hereId = i.environment_id;
  expect(i.status).toBe('copied');
}, 120_000);
afterAll(async () => { for (const p of [old, fresh]) { await p.app.close(); await p.ctx.db.close(); } });

describe('switch of a site to another Navirack server', () => {
  it('gives the site back to the old server when anything fails', async () => {
    fresh.agent.onMovePull = () => { throw new Error('agent : not enough free disk space on this server'); };
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { items: [itemId] })).body).toEqual({ queued: 1 });
    await workOnce(fresh.ctx);
    // Closed there while the last changes are copied: maintenance page, nothing runs.
    expect(await old.env(envId)).toMatchObject({ status: 'stopped', moved: { state: 'closing', was: 'running' } });
    expect(old.orch.routes.get(slug)!.mw.maintenance).toBeTruthy();
    expect(await runDueJobs(old.ctx, new Date(), { await: true })).toBe(0);
    await fresh.drain();
    fresh.agent.onMovePull = null;
    expect(await item()).toMatchObject({ status: 'copied', error: expect.stringContaining('not enough free disk space') });
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null, domains: ['boutique.ci', 'www.boutique.ci'] });
    expect(old.orch.routes.get(slug)!.mw.maintenance).toBeUndefined();
    const here = await fresh.env(hereId);
    expect(here).toMatchObject({ moved: null, wp_auto_update: 'none', backup_off: true });
    expect(here.domains).toEqual([(await item()).trial]);
  });

  it('puts the site in service here, and the old server hands its visitors over', async () => {
    fresh.agent.moves = [];
    await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { items: [itemId] });
    await fresh.drain();
    expect(await item()).toMatchObject({ status: 'switched', error: null, report: { relay: true } });
    const { db } = fresh.ctx;
    expect(await fresh.env(hereId)).toMatchObject({ domains: ['boutique.ci', 'www.boutique.ci'], wp_auto_update: 'minor', backup_off: false, status: 'running', moved: { state: 'here', from: [OLD] } });
    expect((await db.query(`SELECT enabled, next_run_at > now() AS planned FROM cron_jobs WHERE environment_id=$1`, [hereId])).rows).toEqual([{ enabled: true, planned: true }]);
    expect((await db.query(`SELECT mode FROM mail_accounts WHERE environment_id=$1`, [hereId])).rows[0].mode).toBe('deliver');
    expect((await db.query(`SELECT kind, domains FROM environment_certs WHERE environment_id=$1`, [hereId])).rows).toEqual([{ kind: 'moved', domains: ['boutique.ci', 'www.boutique.ci'] }]);
    expect(JSON.stringify((await db.query(`SELECT * FROM environment_certs`)).rows)).not.toContain('PRIVATE KEY');
    expect(fresh.agent.moves.filter((x) => x.method === 'moveSettle').at(-1)!.args.home).toBe('');
    const from = fresh.orch.routes.get(slug)!.mw.relayFrom;
    expect(from).toMatchObject({ from: [OLD], allowed: true });
    // Its visitors never get that address banned for their wrong passwords on a site; the panel stays guarded from it.
    for (const source of ['wordpress', 'panel'] as const) await recordFailure(db, source, OLD, 1000);
    expect((await db.query(`SELECT source FROM ip_bans WHERE ip=$1`, [OLD])).rows).toEqual([{ source: 'panel' }]);

    expect(await old.env(envId)).toMatchObject({ status: 'stopped', moved: { state: 'relay', to: NEW } });
    const relay = old.orch.routes.get(slug)!.mw;
    expect(relay.maintenance).toBeUndefined();
    expect(relay.relay).toMatchObject({ to: NEW, token: from.token });
    expect(relay.relay.certs[0].trim()).toBe(cert.cert.trim());
    // A copy over the site now in service is refused.
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/start`, { sites: [envId] })).status).toBe(422);
  });

  it('starts nothing on the old server any more', async () => {
    const { db } = old.ctx;
    const op = (await db.query(`INSERT INTO operations (environment_id, kind) VALUES ($1,'start') RETURNING id`, [envId])).rows[0].id;
    await old.drain();
    for (const [method, url, body] of [['POST', 'deployments', {}], ['PUT', 'domains', { domains: ['x.ci'] }], ['POST', 'actions/start', {}]] as const) {
      const r = await old.admin(method, `/api/environments/${envId}/${url}`, body);
      expect([url, r.status]).toEqual([url, 409]);
    }
    expect((await old.admin('GET', `/api/environments/${envId}`)).body).not.toHaveProperty('moved'); // it holds a secret
    expect((await db.query(`SELECT status FROM operations WHERE id=$1`, [op])).rows[0].status).toBe('failed');
    expect((await old.env(envId)).status).toBe('stopped');
    expect((await old.admin('GET', '/api/server-moves/gone')).body).toMatchObject([{ id: envId, name: 'Boutique', state: 'relay', to: NEW }]);
    expect(await reopenAbandoned(old.ctx, new Date(Date.now() + 9 * 3600_000))).toBe(0); // only a switch left half-way
  });

  it('leaves the certificate to Let\'s Encrypt once the DNS has been right for a day', async () => {
    const at = (h: number) => new Date(Date.now() + h * 3600_000);
    const dns = (ip: string) => ({ resolve4: async () => [ip], resolveCname: async () => { throw Object.assign(new Error(), { code: 'ENODATA' }); } });
    const kinds = async () => (await fresh.ctx.db.query(`SELECT kind FROM environment_certs WHERE environment_id=$1`, [hereId])).rows.length;
    expect(await settleSwitched(fresh.ctx, at(0), dns(OLD))).toBe(0);
    expect(await settleSwitched(fresh.ctx, at(1), dns(NEW))).toBe(0);
    expect(await settleSwitched(fresh.ctx, at(2), dns(OLD))).toBe(0); // went back: counted from the start again
    expect(await settleSwitched(fresh.ctx, at(3), dns(NEW))).toBe(0);
    expect(await settleSwitched(fresh.ctx, at(26), dns(NEW))).toBe(0);
    expect(await kinds()).toBe(1);
    expect(await settleSwitched(fresh.ctx, at(28), dns(NEW))).toBe(1);
    expect(await kinds()).toBe(0);
    expect(fresh.agent.certs.has(slug)).toBe(false);
    expect((await fresh.env(hereId)).moved).toBeNull();
  });

  it('gives the site back on request, from the new server', async () => {
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/items/${itemId}/back`)).status).toBe(200);
    await fresh.drain();
    expect(await item()).toMatchObject({ status: 'copied', error: null });
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
    expect((await fresh.ctx.db.query(`SELECT enabled FROM cron_jobs WHERE environment_id=$1`, [hereId])).rows).toEqual([{ enabled: false }]);
    expect((await fresh.ctx.db.query(`SELECT mode FROM mail_accounts WHERE environment_id=$1`, [hereId])).rows[0].mode).toBe('capture');
  });

  const close = () => old.ctx.db.query(`UPDATE environments SET status='stopped', moved=$2 WHERE id=$1`, [envId, JSON.stringify({ state: 'closing', id: 'a'.repeat(16), code: 1, was: 'running', at: new Date().toISOString() })]);
  const go = async () => expect((await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { items: [itemId] })).status).toBe(200);
  const turn = async (p: Panel) => { await p.ctx.db.query(`UPDATE operations SET not_before=NULL WHERE status='queued'`); return workOnce(p.ctx); };

  it('gives the site back from the old server alone, or when a switch is abandoned', async () => {
    await close();
    expect(await reopenAbandoned(old.ctx)).toBe(0);
    expect(await reopenAbandoned(old.ctx, new Date(Date.now() + 7 * 3600_000))).toBe(1);
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
    await close();
    expect((await old.admin('POST', `/api/server-moves/gone/${envId}/back`)).status).toBe(200);
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
    expect((await old.admin('POST', `/api/server-moves/gone/${envId}/back`)).status).toBe(409);
  });

  it('a switch refused because the site already answers here is shown as failed', async () => {
    const { db } = fresh.ctx;
    const domains = (await fresh.env(hereId)).domains;
    await db.query(`UPDATE environments SET domains='["boutique.ci"]' WHERE id=$1`, [hereId]);
    await db.query(`UPDATE move_items SET status='switching' WHERE id=$1`, [itemId]);
    const op = (await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES ($1,'move-switch',$2) RETURNING id`, [hereId, JSON.stringify({ itemId })])).rows[0].id;
    await fresh.drain();
    expect((await db.query(`SELECT status, error FROM operations WHERE id=$1`, [op])).rows[0]).toEqual({ status: 'failed', error: expect.stringContaining('Déjà en service') });
    expect(await item()).toMatchObject({ status: 'copied' });
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
    await db.query(`UPDATE environments SET domains=$2 WHERE id=$1`, [hereId, JSON.stringify(domains)]);
    await db.query(`UPDATE move_items SET error=NULL WHERE id=$1`, [itemId]);
  });

  it('keeps the way back open when the site does not start again at once', async () => {
    await close();
    const start = old.orch.start.bind(old.orch);
    old.orch.start = async () => { throw new Error('docker is restarting'); };
    expect((await old.admin('POST', `/api/server-moves/gone/${envId}/back`)).status).toBeGreaterThanOrEqual(500);
    expect(await old.env(envId)).toMatchObject({ moved: { state: 'closing', reopening: true } });
    old.orch.start = start;
    expect(await reopenAbandoned(old.ctx)).toBe(1); // taken up again, without waiting six hours
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
  });

  it('never goes on with an old copy when the site was opened again in the middle', async () => {
    let turns = 0;
    fresh.agent.onMovePull = () => ({ done: ++turns > 1 });
    await go();
    await turn(fresh); // closed, first files
    expect((await old.env(envId)).moved.state).toBe('closing');
    expect((await old.admin('DELETE', '/api/server-moves/codes/1')).status).toBe(409);
    await old.admin('POST', `/api/server-moves/gone/${envId}/back`); // orders come in there
    await fresh.drain();
    fresh.agent.onMovePull = null;
    expect(await item()).toMatchObject({ status: 'copied', error: expect.stringMatching(/rouvert|opened again/) });
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
  });

  it('holds the copy first when the old server cannot be told that the switch failed', async () => {
    let cut = false;
    old.app.server.prependListener('request', (_q, res) => { if (cut) { res.statusCode = 503; res.end('{"error":"away"}'); } });
    fresh.orch.updateRoutes = (async (...x: Parameters<Routed['updateRoutes']>) => { cut ||= x[2].includes('boutique.ci'); return Routed.prototype.updateRoutes.apply(fresh.orch, x); }) as Routed['updateRoutes'];
    await go();
    for (let i = 0; i < 12; i++) await turn(fresh);
    // The site was in service here; the old server says nothing: nothing of it runs here any more.
    expect(await item()).toMatchObject({ status: 'switching', back: true });
    const here = await fresh.env(hereId);
    expect(here).toMatchObject({ moved: null, backup_off: true });
    expect(here.domains).toEqual([(await item()).trial]);
    expect((await fresh.ctx.db.query(`SELECT enabled FROM cron_jobs WHERE environment_id=$1`, [hereId])).rows).toEqual([{ enabled: false }]);
    cut = false;
    delete (fresh.orch as any).updateRoutes;
    await fresh.drain();
    expect((await item()).status).toBe('copied');
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: null });
  });

  it('follows what changed on the old server since the first copy', async () => {
    const { db } = old.ctx;
    await db.query(`UPDATE environments SET domains='["boutique.ci","www.boutique.ci","promo.boutique.ci"]', env_vars = env_vars || '{"NEW_KEY":"1"}' WHERE id=$1`, [envId]);
    await db.query(`INSERT INTO cron_jobs (environment_id, name, schedule, command) VALUES ($1,'hourly','0 * * * *','php other.php')`, [envId]);
    const before = (await fresh.ctx.db.query(`SELECT count(*)::int AS n FROM deployments WHERE environment_id=$1`, [hereId])).rows[0].n;
    await go();
    await fresh.drain();
    expect(await item()).toMatchObject({ status: 'switched', error: null });
    const here = await fresh.env(hereId);
    expect(here.domains).toEqual(['boutique.ci', 'www.boutique.ci', 'promo.boutique.ci']);
    expect(here.env_vars.NEW_KEY).toBe('1');
    expect((await fresh.ctx.db.query(`SELECT name, enabled FROM cron_jobs WHERE environment_id=$1 ORDER BY name`, [hereId])).rows).toEqual([{ name: 'hourly', enabled: true }, { name: 'nightly', enabled: true }]);
    expect((await fresh.ctx.db.query(`SELECT count(*)::int AS n FROM deployments WHERE environment_id=$1`, [hereId])).rows[0].n).toBe(before + 1);
  });

  it('never copies over the site once it is in service here', async () => {
    await fresh.ctx.db.query(`UPDATE move_items SET status='copied' WHERE id=$1`, [itemId]); // whatever the item says
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { items: [itemId] })).status).toBe(409);
    await fresh.ctx.db.query(`UPDATE move_items SET status='switched' WHERE id=$1`, [itemId]);
  });

  it('fetches the renewed certificate from the old server while the DNS still leads there', async () => {
    const soon = new Date(Date.now() + 45 * 86_400_000), away = { resolve4: async () => [OLD], resolveCname: async () => { throw Object.assign(new Error(), { code: 'ENODATA' }); } };
    const print = async () => (await fresh.ctx.db.query(`SELECT fingerprint FROM environment_certs WHERE environment_id=$1`, [hereId])).rows.map((r: any) => r.fingerprint);
    const first = await print();
    expect(await settleSwitched(fresh.ctx, soon, away)).toBe(0); // nothing newer there: kept
    expect(await print()).toEqual(first);
    const next = makeCert(120);
    old.agent.proxyCerts = [{ ...next, domains: ['boutique.ci', 'www.boutique.ci'] }];
    await settleSwitched(fresh.ctx, soon, away);
    expect(await print()).not.toEqual(first);
    expect(old.orch.routes.get(slug)!.mw.relay.certs[0].trim()).toBe(next.cert.trim());
    await fresh.admin('POST', `/api/server-moves/${moveId}/items/${itemId}/back`);
    await fresh.drain();
    expect((await old.env(envId)).moved).toBeNull();
  });

  it('deploys again what changed, even when the first try failed', async () => {
    const count = async () => (await fresh.ctx.db.query(`SELECT count(*)::int AS n FROM deployments WHERE environment_id=$1`, [hereId])).rows[0].n;
    await old.ctx.db.query(`UPDATE environments SET env_vars = env_vars || '{"NEW_KEY":"2"}' WHERE id=$1`, [envId]);
    fresh.agent.onMovePull = () => { throw new Error('agent : not enough free disk space on this server'); };
    await go();
    await fresh.drain();
    fresh.agent.onMovePull = null;
    expect((await item()).status).toBe('copied');
    const before = await count();
    await go();
    await fresh.drain();
    expect((await item()).status).toBe('switched');
    expect(await count()).toBe(before + 1);
    await fresh.admin('POST', `/api/server-moves/${moveId}/items/${itemId}/back`);
    await fresh.drain();
  });

  it('shows a pasted certificate again at the second switch', async () => {
    const pasted = makeCert(200), { db, cfg } = old.ctx;
    await db.query(`INSERT INTO environment_certs (environment_id, kind, domains, cert_pem, key_enc, fingerprint, not_after) VALUES ($1,'manual','["boutique.ci","www.boutique.ci"]',$2,$3,'x', now() + interval '200 days')`, [envId, pasted.cert, encryptSecret(cfg.appKey, pasted.key)]);
    for (let i = 0; i < 2; i++) {
      await go();
      await fresh.drain();
      expect(await item()).toMatchObject({ status: 'switched', report: { bare: ['promo.boutique.ci'] } });
      expect(fresh.agent.certs.get(slug)).toMatchObject([{ domains: ['boutique.ci', 'www.boutique.ci'] }]);
      await fresh.admin('POST', `/api/server-moves/${moveId}/items/${itemId}/back`);
      await fresh.drain();
      expect(fresh.agent.certs.get(slug) ?? []).toEqual([]);
    }
  });

  it('opens the site at once and tries again to put back a DNS record', async () => {
    const { db } = old.ctx, records = [{ id: 'r1', type: 'A', name: 'boutique.ci', content: NEW, ttl: 300, proxied: false }];
    let away = true;
    const cloudflare = old.ctx.dns.cloudflare;
    old.ctx.dns.cloudflare = (() => ({ listRecords: async () => { if (away) throw new Error('cloudflare is away'); return records; }, updateRecord: async (_z: unknown, _id: string, r: any) => { records[0].content = r.content; } })) as never;
    const account = (await db.query(`INSERT INTO dns_accounts (provider, label, credentials_enc) VALUES ('cloudflare','x',$1) RETURNING id`, [encryptSecret(old.ctx.cfg.appKey, 'token')])).rows[0].id;
    const zone = (await db.query(`INSERT INTO dns_zones (account_id, provider, name, provider_ref) VALUES ($1,'cloudflare','boutique.ci','z') RETURNING id`, [account])).rows[0].id;
    await db.query(`UPDATE environments SET status='stopped', moved=$2 WHERE id=$1`, [envId, JSON.stringify({ state: 'relay', id: 'a'.repeat(16), code: 1, was: 'running', to: NEW, dns: [{ zone, name: 'boutique.ci', id: 'r1', before: [{ type: 'A', content: OLD, proxied: false, ttl: 300 }] }] })]);
    expect((await old.admin('POST', `/api/server-moves/gone/${envId}/back`)).status).toBe(200);
    expect(await old.env(envId)).toMatchObject({ status: 'running', moved: { state: 'restoring' } });
    expect((await old.admin('GET', '/api/server-moves/gone')).body).toEqual([]);
    away = false;
    await reopenAbandoned(old.ctx);
    expect(records[0].content).toBe(OLD);
    expect((await old.env(envId)).moved).toBeNull();
    old.ctx.dns.cloudflare = cloudflare;
  });

  it('refuses to hand visitors to itself, or to a domain that would take those of others', async () => {
    expect(() => wantedDomains({ domains: ['*.boutique.ci'] })).toThrow();
    await close();
    const code = (await old.ctx.db.query(`SELECT * FROM move_codes WHERE id=1`)).rows[0];
    const ask = async (b: object) => answerSwitch(old.ctx, code, { ...await old.env(envId), client_id: 1 }, { op: 'relay', closing: 'a'.repeat(16), token: 't'.repeat(32), certs: [], ...b }, '198.51.100.1');
    await expect(ask({ to: OLD })).rejects.toThrow();
    await expect(ask({ to: NEW, closing: 'b'.repeat(16) })).rejects.toThrow();
    await old.admin('POST', `/api/server-moves/gone/${envId}/back`);
    await expect(ask({ op: 'certs' })).rejects.toThrow(); // keys leave only for a site that is closed
  });

  it('refuses a domain already served here', async () => {
    const other = (await fresh.ctx.db.query(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) SELECT client_id, 'Autre', 'autre', 'php', 'files' FROM sites LIMIT 1 RETURNING id`)).rows[0].id;
    await fresh.ctx.db.query(`INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant, domains) VALUES ($1,'production','autre','8.3','x','["www.boutique.ci"]')`, [other]);
    expect((await fresh.admin('POST', `/api/server-moves/${moveId}/switch`, { items: [itemId] })).status).toBe(409);
    expect((await old.env(envId)).moved).toBeNull();
  });
});
