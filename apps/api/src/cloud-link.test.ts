import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { applyCommand, buildHeartbeat, cloudLinkState, cloudReadOnlyRefuses, loadCloudReadOnly, sendHeartbeat, startCloudLink } from './services/cloud-link.js';

let app: any, ctx: any;
const agent = new FakeAgent();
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
let clientId = 0;
const CLOUD = { NAVIRACK_CLOUD_URL: 'https://console.cloud.test', NAVIRACK_CLOUD_TOKEN: 'nvk_panel_1_secret' };
const answer = (body: any) => async () => ({ ok: true, status: 200, json: async () => body });
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: 'https://panel.example.ci/' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('Navirack Cloud link', () => {
  it('describes the panel and its servers', async () => {
    const now = new Date();
    await ctx.db.query(`INSERT INTO servers (name, status, agent_version, agent_seen_at, agent_ip) VALUES ('vps-2','active','1.0.0',$1,'196.0.0.2'), ('vps-3','active','1.0.0',$2,'196.0.0.3'), ('vps-4','active',NULL,NULL,NULL), ('vps-5','disabled',NULL,NULL,NULL)`,
      [now, new Date(now.getTime() - 10 * 60_000)]);
    await ctx.db.query(`INSERT INTO host_samples (at, cpu_pct, load1, mem_used_mb, mem_total_mb, disk_used_gb, disk_total_gb, panel_rss_mb) VALUES (now(), 22.5, 0.4, 2048, 8192, 40, 160, 150)`);
    const hb = await buildHeartbeat(ctx, now);
    expect(hb.panel_url).toBe('https://panel.example.ci');
    expect(hb.servers.map((s: any) => [s.name, s.status])).toEqual([['Serveur principal', 'online'], ['vps-2', 'online'], ['vps-3', 'offline'], ['vps-4', 'provisioning']]);
    expect(hb.servers[0]).toMatchObject({ cpu_pct: 22.5, mem_pct: 25, disk_pct: 25 });
    expect(hb.servers[1]).toMatchObject({ ip: '196.0.0.2', agent_version: '1.0.0', sites_count: 0 });
  });

  it('sends nothing without the two variables', async () => {
    let calls = 0;
    expect(await sendHeartbeat(ctx, {}, async () => { calls++; return { ok: true, status: 200, json: async () => ({}) }; })).toBeNull();
    expect(calls).toBe(0);
    expect(startCloudLink(ctx, {})).toBeTypeOf('function');
  });

  it('posts the heartbeat with the token and records the orders', async () => {
    const seen: any[] = [];
    const fetchFn = async (url: string, init: any) => {
      seen.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ read_only: true, commands: [{ id: 7, kind: 'read_only', payload: { enabled: true }, created_at: 'x' }], server_time: 'x' }) };
    };
    const r = await sendHeartbeat(ctx, { NAVIRACK_CLOUD_URL: 'https://console.cloud.test/', NAVIRACK_CLOUD_TOKEN: 'nvk_panel_1_secret' }, fetchFn);
    expect(r.read_only).toBe(true);
    expect(seen[0].url).toBe('https://console.cloud.test/api/ingest/heartbeat');
    expect(seen[0].init.headers).toMatchObject({ authorization: 'Bearer nvk_panel_1_secret', 'content-type': 'application/json' });
    expect(seen[0].init.headers['user-agent']).toMatch(/^Navirack-Server\//);
    expect(JSON.parse(seen[0].init.body).servers.length).toBeGreaterThan(0);
    expect(cloudLinkState).toMatchObject({ enabled: true, readOnly: true, lastError: null });
    expect(cloudLinkState.commands[0]).toMatchObject({ id: 7, kind: 'read_only' });
  });

  it('keeps the error when the Cloud refuses the key', async () => {
    await sendHeartbeat(ctx, { NAVIRACK_CLOUD_URL: 'https://console.cloud.test', NAVIRACK_CLOUD_TOKEN: 'nvk_panel_1_bad' }, async () => ({ ok: false, status: 401, json: async () => ({ code: 'invalid_panel_token' }) }));
    expect(cloudLinkState.lastError).toMatch(/401/);
  });

  it('applies the read-only order: sites keep running, changes are refused, signing in and data export stay open', async () => {
    cloudLinkState.readOnly = false; cloudLinkState.results = [];
    await sendHeartbeat(ctx, CLOUD, answer({ read_only: false, commands: [{ id: 11, kind: 'read_only', payload: { enabled: true }, created_at: 'x' }] }));
    expect(cloudLinkState.readOnly).toBe(true);
    expect((await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='cloud_read_only'`)).rows[0].value).toBe('1');
    expect(cloudLinkState.results).toMatchObject([{ id: 11, kind: 'read_only', ok: true }]);

    const refused = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Blog', runtime_pack: 'php', mode: 'files' });
    expect(refused.status).toBe(423);
    expect(refused.body.details?.reason ?? refused.body.reason).toBe('cloud_read_only');
    expect((await admin.call('POST', '/api/clients', { name: 'X', owner: { name: 'X', email: 'x@x.ci' } })).status).toBe(423);
    expect((await owner.call('GET', '/api/sites')).status).toBe(200);
    expect((await owner.call('GET', '/api/me')).body.cloudReadOnly).toBe(true);
    expect((await owner.call('PUT', '/api/me/preferences', { ui_mode: 'full' })).status).not.toBe(423);
    expect(cloudReadOnlyRefuses('POST', '/api/auth/logout')).toBe(false);
    expect(cloudReadOnlyRefuses('POST', '/api/me/password')).toBe(false);
    expect(cloudReadOnlyRefuses('POST', '/api/mailboxes/4/exports')).toBe(false);
    expect(cloudReadOnlyRefuses('POST', '/api/agent/poll')).toBe(false);
    expect(cloudReadOnlyRefuses('POST', '/api/me/tokens')).toBe(true);
    expect(cloudReadOnlyRefuses('DELETE', '/api/sites/3')).toBe(true);
    expect(cloudReadOnlyRefuses('POST', '/api/auth/../sites')).toBe(true);
  });

  it('keeps the switch across a restart and sends the results once', async () => {
    cloudLinkState.readOnly = false;
    expect(await loadCloudReadOnly(ctx.db)).toBe(true);
    const bodies: any[] = [];
    const fetchFn = async (_u: string, init: any) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ read_only: true, commands: [] }) }; };
    await sendHeartbeat(ctx, CLOUD, fetchFn);
    await sendHeartbeat(ctx, CLOUD, fetchFn);
    expect(bodies[0].command_results).toEqual([{ id: 11, ok: true, message: null }]);
    expect(bodies[1].command_results).toEqual([]);
  });

  it('follows the state the Cloud holds when an order was missed, and lifts the switch', async () => {
    await sendHeartbeat(ctx, CLOUD, answer({ read_only: false, commands: [] }));
    expect(cloudLinkState.readOnly).toBe(false);
    expect((await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='cloud_read_only'`)).rows[0].value).toBe('0');
    expect((await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Blog', runtime_pack: 'php', mode: 'files' })).status).toBe(200);
  });

  it('starts the update the Cloud orders only towards the newest reachable release', async () => {
    const bad = await applyCommand(ctx, { id: 20, kind: 'upgrade', payload: { version: '1.0.1' }, created_at: 'x' });
    expect(bad).toMatchObject({ ok: false });
    expect(bad.message).toMatch(/1\.1\.0/);
    expect((await applyCommand(ctx, { id: 21, kind: 'upgrade', payload: { version: (await import('./db/index.js')).APP_VERSION }, created_at: 'x' })).message).toMatch(/already/);
    const ok = await applyCommand(ctx, { id: 22, kind: 'upgrade', payload: { version: '1.1.0' }, created_at: 'x' });
    expect(ok).toMatchObject({ ok: true });
    expect((await agent.panelUpdateInfo()).running).toBeTruthy();
    const again = await applyCommand(ctx, { id: 23, kind: 'upgrade', payload: { version: '1.1.0' }, created_at: 'x' });
    expect(again.ok).toBe(false);
    const j = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='panel.update_started' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(j.details).toMatchObject({ via: 'navirack-cloud', command: 22 });
  });

  it('restarts gracefully on order', async () => {
    let restarted = 0;
    await sendHeartbeat(ctx, CLOUD, answer({ read_only: false, commands: [{ id: 30, kind: 'restart', payload: {}, created_at: 'x' }] }), { restart: () => { restarted++; } });
    expect(restarted).toBe(1);
    expect(cloudLinkState.results.at(-1)).toMatchObject({ id: 30, kind: 'restart', ok: true });
  });
});
