import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { checkUptime, type HttpProbe } from './services/uptime.js';

const agent = new FakeAgent();
const mailer = new LogMailer();
let down = false;
const probe: HttpProbe = async (url) => { if (down) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); return { status: url.includes('protege') ? 401 : 200, ms: 120 }; };
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = String(r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.body, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor();
let env: any;
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer, pollMs: 0, probe }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files' });
  env = s.body.environment;
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@atelier.test', client_role: 'collaborator' });
  await owner.call('PUT', `/api/sites/${s.body.site.id}/permissions/${col.body.id}`, { permissions: ['view'] });
  await collab.login('yao@atelier.test', col.body.initialPassword);
  await drain();
  await owner.call('PUT', `/api/environments/${env.id}/domains`, { domains: ['atelier.ci'], redeploy: false });
  await owner.call('PATCH', `/api/environments/${env.id}/variables`, { set: { API_SECRET: 'cle-ultra-secrete' } });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('site logs', () => {
  it('access, errors, filter, download; secrets masked; "logs" permission required', async () => {
    const acc = (await owner.call('GET', `/api/environments/${env.id}/logs?kind=access&lines=50`)).body;
    expect(acc.lines.length).toBe(50);
    expect((await owner.call('GET', `/api/environments/${env.id}/logs?kind=access&q=wp-login`)).body.lines.every((l: string) => l.includes('wp-login'))).toBe(true);
    agent.extraLogs = ['Fatal: connexion refusée avec la clé cle-ultra-secrete'];
    const err = (await owner.call('GET', `/api/environments/${env.id}/logs?kind=error`)).body;
    expect(err.lines.at(-1)).not.toContain('cle-ultra-secrete');
    const dl = await owner.call('GET', `/api/environments/${env.id}/logs?kind=error&download=1`);
    expect(dl.headers['content-disposition']).toContain('-error.log');
    expect((await collab.call('GET', `/api/environments/${env.id}/logs`)).status).toBe(403);
  });
});

describe('uptime monitoring', () => {
  it('says where the response time goes, and weighs checks by the time they stand for', async () => {
    const add = (min: number, ok: boolean, steps: (number | null)[]) => ctx.db.query(
      `INSERT INTO uptime_checks (environment_id, at, ok, ms, dns_ms, connect_ms, tls_ms, wait_ms) VALUES ($1, now() - make_interval(mins => $2), $3, 100, $4, $5, $6, $7)`, [env.id, min, ok, ...steps]);
    await ctx.db.query(`UPDATE environments SET uptime_interval_min=60 WHERE id=$1`, [env.id]);
    // Nine hours up seen once an hour, then one hour down seen every five minutes: 90 %, not 43 %.
    for (let h = 10; h > 1; h--) await add(h * 60, true, [5, 10, 15, 70]);
    for (let m = 60; m > 0; m -= 5) await add(m, false, [null, null, null, null]);
    const u = (await owner.call('GET', `/api/environments/${env.id}/uptime`)).body;
    expect(u.steps).toEqual({ dns: 5, connect: 10, tls: 15, wait: 70 });
    expect(u.uptime24h).toBeGreaterThan(89.5);
    expect(u.uptime24h).toBeLessThan(91.5);
    await ctx.db.query(`DELETE FROM uptime_checks`);
    await ctx.db.query(`UPDATE environments SET uptime_interval_min=NULL WHERE id=$1`, [env.id]);
  });

  it('measures, only reports "offline" after 2 failures, warns on outage and recovery', async () => {
    const t = Date.now();
    await checkUptime(ctx, probe, new Date(t));
    let u = (await owner.call('GET', `/api/environments/${env.id}/uptime`)).body;
    expect(u).toMatchObject({ state: 'up', uptime24h: 100, avg_ms: 120 });
    down = true;
    await checkUptime(ctx, probe, new Date(t + 300_000));
    expect((await owner.call('GET', `/api/environments/${env.id}/uptime`)).body.state).toBe('up'); // one failure: not yet
    await checkUptime(ctx, probe, new Date(t + 600_000));
    u = (await owner.call('GET', `/api/environments/${env.id}/uptime`)).body;
    expect(u.state).toBe('down');
    expect(u.incidents[0].error).toBe('délai dépassé (10 s)');
    expect((await collab.call('GET', '/api/uptime/down')).body.map((x: any) => x.site)).toEqual(['Blog']);
    down = false;
    await checkUptime(ctx, probe, new Date(t + 900_000));
    expect((await owner.call('GET', `/api/environments/${env.id}/uptime`)).body.state).toBe('up');
    await flushOutbox(ctx.db, mailer);
    const subjects = mailer.sent.map((m) => m.subject);
    expect(subjects.filter((s) => s.startsWith('Site injoignable'))).toHaveLength(1);
    expect(subjects.filter((s) => s.startsWith('Site de nouveau en ligne'))).toHaveLength(1);
  });
});
