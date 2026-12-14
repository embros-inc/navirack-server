import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { buildHeartbeat, cloudLinkState, sendHeartbeat, startCloudLink } from './services/cloud-link.js';

let app: any, ctx: any;
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: 'https://panel.example.ci/' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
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
});
