import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';

// Channel addresses are checked to resolve to public addresses: no real DNS in tests.
vi.mock('node:dns/promises', () => ({ lookup: async (h: string) => [{ address: h.endsWith('.internal') ? '10.0.0.5' : '93.184.216.34', family: 4 }] }));

import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { checkUptime, type HttpProbe } from './services/uptime.js';
import { checkTarget, EgressRefused, egressSchema, setEgressPolicy } from './lib/egress.js';
import { flushNotifications } from './services/notifications.js';
import { decryptSecret } from './lib/core.js';

const agent = new FakeAgent();
const mailer = new LogMailer();
let down = false;
const probed: string[] = [];
const probe: HttpProbe = async (url) => { probed.push(url); if (down) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); return { status: 200, ms: 80 }; };
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = String(r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.body };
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
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('availability check settings', () => {
  it('each environment is checked at its own interval and declared down after its own number of failures', async () => {
    const m = (await owner.call('GET', `/api/environments/${env.id}/monitoring`)).body;
    expect(m).toMatchObject({ uptime_interval_min: null, default_interval_min: 5, uptime_fail_threshold: 2, channels: [] });
    expect((await collab.call('PUT', `/api/environments/${env.id}/monitoring`, { uptime_interval_min: 1 })).status).toBe(403);
    expect((await owner.call('PUT', `/api/environments/${env.id}/monitoring`, { uptime_interval_min: 7 })).status).toBe(422);
    expect((await owner.call('PUT', `/api/environments/${env.id}/monitoring`, { uptime_interval_min: 1, uptime_fail_threshold: 1 })).status).toBe(200);
    const t0 = Date.parse('2030-01-01T10:00:00Z');
    await checkUptime(ctx, probe, new Date(t0));
    await checkUptime(ctx, probe, new Date(t0 + 30_000));   // not due yet
    await checkUptime(ctx, probe, new Date(t0 + 60_000));   // due
    expect(probed.filter((u) => u.includes('atelier.ci'))).toHaveLength(2);
    expect((await owner.call('GET', `/api/environments/${env.id}/uptime`)).body).toMatchObject({ state: 'up', interval_min: 1 });
    down = true;
    await checkUptime(ctx, probe, new Date(t0 + 120_000));
    expect((await owner.call('GET', `/api/environments/${env.id}/uptime`)).body.state).toBe('down'); // threshold 1: at once
    down = false;
    await checkUptime(ctx, probe, new Date(t0 + 180_000));
    expect((await owner.call('GET', `/api/environments/${env.id}/uptime`)).body.state).toBe('up');
    // Back to the server's default (5 min): a check one minute later is skipped.
    await owner.call('PUT', `/api/environments/${env.id}/monitoring`, { uptime_interval_min: null, uptime_fail_threshold: 2 });
    await checkUptime(ctx, probe, new Date(t0 + 240_000));
    const n = probed.length;
    await checkUptime(ctx, probe, new Date(t0 + 300_000));
    expect(probed.length).toBe(n);
  });

  it('a site the panel may not reach is not declared down; its own servers are always reachable', async () => {
    const seen: string[][] = [];
    const refused = (kind: 'policy' | 'unresolved'): HttpProbe => async (_u, _t, own) => { seen.push(own ?? []); throw new EgressRefused('refused', kind); };
    const state = async () => (await owner.call('GET', `/api/environments/${env.id}/uptime`)).body.state;
    const t0 = Date.parse('2030-01-01T12:00:00Z');
    await ctx.db.query(`UPDATE servers SET agent_ip='10.0.0.4' WHERE is_local`);
    for (let i = 0; i < 4; i++) await checkUptime(ctx, refused('policy'), new Date(t0 + i * 600_000));
    expect(await state()).toBe('unknown');
    expect(seen[0]).toContain('10.0.0.4');
    // A name that leads nowhere is a site that is down.
    for (let i = 4; i < 7; i++) await checkUptime(ctx, refused('unresolved'), new Date(t0 + i * 600_000));
    expect(await state()).toBe('down');
    await checkUptime(ctx, probe, new Date(t0 + 4_800_000));
    expect(await state()).toBe('up');
    await ctx.db.query(`UPDATE servers SET agent_ip=NULL WHERE is_local`);
    // The real probe accepts these addresses and no other private one, even when customers are held to a list of hosts.
    setEgressPolicy(egressSchema.parse({ allowHostsOnly: true }));
    expect((await checkTarget('https://10.0.0.4/', { scope: 'customer', ownAddresses: ['10.0.0.4'] })).address).toBe('10.0.0.4');
    await expect(checkTarget('https://10.0.0.5/', { scope: 'customer', ownAddresses: ['10.0.0.4'] })).rejects.toMatchObject({ kind: 'policy' });
    setEgressPolicy(egressSchema.parse({}));
  });

  it('a long interval delays neither the alert nor the return, and 0 turns the monitoring off', async () => {
    const at = (min: number) => checkUptime(ctx, probe, new Date(Date.parse('2030-01-01T14:00:00Z') + min * 60_000));
    const set = (b: object) => owner.call('PUT', `/api/environments/${env.id}/monitoring`, b);
    const state = async () => (await owner.call('GET', `/api/environments/${env.id}/uptime`)).body.state;
    expect((await set({ uptime_interval_min: 1440, uptime_fail_threshold: 2 })).status).toBe(200);
    await at(0);
    let n = probed.length;
    await at(720);
    expect(probed.length).toBe(n); // once a day
    down = true;
    await at(1440);
    expect(await state()).toBe('up');
    await at(1441); // looked at again a minute later
    expect(await state()).toBe('down');
    await at(1443);
    down = false;
    await at(1446); // down: every five minutes
    expect(await state()).toBe('up');
    down = true;
    await at(2 * 1440 + 10); await at(2 * 1440 + 11);
    expect(await state()).toBe('down');
    expect((await set({ uptime_interval_min: 0 })).status).toBe(200);
    n = probed.length;
    await at(9 * 1440);
    expect(probed.length).toBe(n);
    expect(await state()).toBe('unknown');
    // Turned on again: a failure from before does not count.
    await set({ uptime_interval_min: 5 });
    await at(9 * 1440 + 1);
    expect(await state()).toBe('unknown');
    await at(9 * 1440 + 2);
    expect(await state()).toBe('down');
    await set({ uptime_interval_min: 0 });
    await at(9 * 1440 + 3);
    n = probed.length;
    down = false;
    // The server's default may be off too; a site with its own interval is still watched.
    await set({ uptime_interval_min: null });
    await checkUptime(ctx, probe, new Date('2030-02-01T00:00:00Z'), 0);
    expect(probed.length).toBe(n);
    await set({ uptime_interval_min: 5 });
    await checkUptime(ctx, probe, new Date('2030-02-01T00:01:00Z'), 0);
    expect(probed.length).toBe(n + 1);
    await set({ uptime_interval_min: null, uptime_fail_threshold: 2 });
    await ctx.db.query(`DELETE FROM uptime_checks`);
    await ctx.db.query(`UPDATE environments SET uptime_state='unknown', uptime_last_check=NULL`);
  });
});

describe('notification channels', () => {
  const sent: { url: string; body: any; headers: any }[] = [];
  let status = 200;
  const fetcher = (async (url: string, init: any) => { sent.push({ url, body: JSON.parse(init.body), headers: init.headers }); return new Response('ok', { status }); }) as any;
  const ids: Record<string, number> = {};
  let secret = '';

  it('creation: addresses checked, secrets kept encrypted and never sent back, owner only', async () => {
    const add = (b: any) => owner.call('POST', `/api/environments/${env.id}/notifications`, b);
    expect((await collab.call('POST', `/api/environments/${env.id}/notifications`, { kind: 'email', target: 'x@y.ci', events: ['uptime.down'] })).status).toBe(403);
    expect((await add({ kind: 'slack', target: 'https://evil.example/hook', events: ['uptime.down'] })).status).toBe(422);
    expect((await add({ kind: 'webhook', target: 'http://hooks.example.com/x', events: ['uptime.down'] })).status).toBe(422);
    expect((await add({ kind: 'webhook', target: 'https://hooks.internal/x', events: ['uptime.down'] })).status).toBe(422);
    expect((await add({ kind: 'telegram', target: '-1001234567890', events: ['uptime.down'] })).status).toBe(422); // token missing
    expect((await add({ kind: 'email', target: 'pas-une-adresse', events: ['uptime.down'] })).status).toBe(422);
    const w = await add({ kind: 'webhook', label: 'n8n', target: 'https://hooks.example.com/navirack', events: ['uptime.down', 'uptime.up'] });
    expect(w.status).toBe(200);
    expect(w.body.secret).toMatch(/^whsec_/);
    secret = w.body.secret; ids.webhook = w.body.channel.id;
    ids.slack = (await add({ kind: 'slack', target: 'https://hooks.slack.com/services/T000/B000/abcdefabcdef', events: ['uptime.down'] })).body.channel.id;
    ids.discord = (await add({ kind: 'discord', target: 'https://discord.com/api/webhooks/123/tok', events: ['uptime.down'] })).body.channel.id;
    ids.sheets = (await add({ kind: 'google_sheets', target: 'https://script.google.com/macros/s/AKfycbx123/exec', events: ['uptime.down'] })).body.channel.id;
    const tg = await add({ kind: 'telegram', target: '-1001234567890', token: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ', events: ['uptime.down'] });
    expect(tg.body.secret).toBeNull();
    ids.telegram = tg.body.channel.id;
    ids.email = (await add({ kind: 'email', target: 'alerte@atelier.test; tech@atelier.test', events: ['uptime.down', 'wordpress.updated'] })).body.channel.id;
    const m = (await owner.call('GET', `/api/environments/${env.id}/monitoring`)).body;
    expect(m.channels).toHaveLength(6);
    const txt = JSON.stringify(m);
    expect(txt).not.toContain('AAHdqTcv');
    expect(txt).not.toContain('abcdefabcdef');       // the secret part of a Slack address is not shown back
    expect(txt).not.toContain(secret);
    expect(m.channels.find((c: any) => c.kind === 'email').target).toBe('alerte@atelier.test, tech@atelier.test');
    const row = (await ctx.db.query(`SELECT secret_enc FROM notification_channels WHERE id=$1`, [ids.telegram])).rows[0];
    expect(row.secret_enc).not.toContain('AAHdqTcv');
    expect(decryptSecret(ctx.cfg.appKey, row.secret_enc)).toBe('123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ');
  });

  it('a site going down reaches every channel following that event, each in its own format', async () => {
    const t0 = Date.parse('2030-01-02T10:00:00Z');
    down = true;
    await checkUptime(ctx, probe, new Date(t0));
    await checkUptime(ctx, probe, new Date(t0 + 300_000));
    down = false;
    expect(await flushNotifications(ctx, 20, fetcher)).toBe(6);
    const byHost = (h: string) => sent.find((s) => s.url.includes(h))!;
    const wh = byHost('hooks.example.com');
    expect(wh.body).toMatchObject({ event: 'uptime.down', site: 'Blog', environment: 'production', domain: 'atelier.ci' });
    expect(wh.headers['x-navirack-signature']).toBe('sha256=' + createHmac('sha256', secret).update(JSON.stringify(wh.body)).digest('hex'));
    expect(byHost('hooks.slack.com').body.text).toContain('Site injoignable');
    expect(byHost('discord.com').body.content).toContain('atelier.ci');
    expect(byHost('script.google.com').body).toMatchObject({ event: 'uptime.down', site: 'Blog' });
    const tg = byHost('api.telegram.org');
    expect(tg.url).toBe('https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ/sendMessage');
    expect(tg.body.chat_id).toBe('-1001234567890');
    const mails = (await ctx.db.query(`SELECT to_address, subject, body FROM mail_outbox WHERE template='site.notification' ORDER BY id`)).rows;
    expect(mails.map((m: any) => m.to_address)).toEqual(['alerte@atelier.test', 'tech@atelier.test']);
    expect(mails[0].subject).toContain('Site injoignable');
    expect(mails[0].body).toContain('page Disponibilité et alertes');
    const m = (await owner.call('GET', `/api/environments/${env.id}/monitoring`)).body;
    expect(m.channels.every((c: any) => c.last_status === 'ok')).toBe(true);
  });

  it('only the chosen events; paused channels get nothing; failures are retried then reported', async () => {
    sent.length = 0;
    await owner.call('PATCH', `/api/notifications/${ids.slack}`, { active: false });
    await checkUptime(ctx, probe, new Date(Date.parse('2030-01-02T10:10:00Z')));   // back up
    await flushNotifications(ctx, 20, fetcher);
    expect(sent.map((s) => new URL(s.url).hostname)).toEqual(['hooks.example.com']); // the only channel following "up"
    status = 500;
    await owner.call('POST', `/api/notifications/${ids.discord}/test`);
    await flushNotifications(ctx, 20, fetcher);
    const d = (await ctx.db.query(`SELECT status, attempts, error FROM notification_deliveries WHERE channel_id=$1 AND event='notification.test'`, [ids.discord])).rows[0];
    expect(d).toMatchObject({ status: 'queued', attempts: 1, error: 'HTTP 500' });
    const ch = (await owner.call('GET', `/api/environments/${env.id}/monitoring`)).body.channels.find((c: any) => c.id === ids.discord);
    expect(ch).toMatchObject({ last_status: 'error', last_error: 'HTTP 500' });
    status = 200;
    expect((await collab.call('DELETE', `/api/notifications/${ids.discord}`)).status).toBe(403);
    expect((await owner.call('DELETE', `/api/notifications/${ids.discord}`)).status).toBe(200);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM notification_deliveries WHERE channel_id=$1`, [ids.discord])).rows[0].n).toBe(0);
  });
});

describe('SFTP connection details', () => {
  it('host, port and a ready-made command, never the panel host behind Cloudflare', async () => {
    ctx.dns.target = '203.0.113.10';
    const a = (await owner.call('GET', `/api/environments/${env.id}/access`)).body;
    expect(a.sftp).toEqual({ host: '203.0.113.10', port: 2022 });
    const e = (await owner.call('GET', `/api/environments/${env.id}`)).body;
    expect(e.connection.sftp).toEqual({ host: '203.0.113.10', port: 2022 });
    const c = (await owner.call('POST', `/api/environments/${env.id}/access`, { kind: 'sftp', auth: 'password' })).body;
    expect(c.connection).toMatchObject({ host: '203.0.113.10', port: 2022 });
    expect(c.connection.command).toBe(`sftp -P 2022 ${c.account.username}@203.0.113.10`);
  });

  it('the SFTP gateway hook points each account to its site volume', async () => {
    const c = (await owner.call('POST', `/api/environments/${env.id}/access`, { kind: 'sftp', auth: 'password', root_path: '/wp-content/' })).body;
    const r = await app.inject({ method: 'POST', url: '/hooks/sftpgo/auth', headers: { 'x-navirack-hook-secret': ctx.cfg.hookSecret },
      payload: { username: c.account.username, password: c.password, ip: '198.51.100.7', protocol: 'SSH', public_key: '', keyboard_interactive: '', tls_cert: '' } });
    expect(r.statusCode).toBe(200);
    const user = JSON.parse(r.body);
    expect(user).toMatchObject({ username: c.account.username, home_dir: `/srv/volumes/navirack_vol_${env.slug}/_data/wp-content`, uid: 33, gid: 33 });
    // Never symlinks: a link planted in one volume must not lead into another one.
    expect(user.permissions['/']).not.toContain('create_symlinks');
    expect(user.permissions['/']).not.toContain('*');
  });

  it('the SFTP gateway refuses a site that runs on another server (its files are not on this host)', async () => {
    const c = (await owner.call('POST', `/api/environments/${env.id}/access`, { kind: 'sftp', auth: 'password' })).body;
    const before = (await ctx.db.query(`SELECT server_id FROM environments WHERE id=$1`, [env.id])).rows[0].server_id;
    const srv = (await ctx.db.query(`INSERT INTO servers (name) VALUES ('sftp-remote') RETURNING id`)).rows[0];
    await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [env.id, srv.id]);
    try {
      const r = await app.inject({ method: 'POST', url: '/hooks/sftpgo/auth', headers: { 'x-navirack-hook-secret': ctx.cfg.hookSecret },
        payload: { username: c.account.username, password: c.password, ip: '198.51.100.7', protocol: 'SSH' } });
      expect(r.statusCode).toBe(401);
    } finally {
      await ctx.db.query(`UPDATE environments SET server_id=$2 WHERE id=$1`, [env.id, before]);
    }
  });
});
