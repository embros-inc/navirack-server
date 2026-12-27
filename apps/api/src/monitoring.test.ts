import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

import { archiveYesterday, cpuPercent, ingestHostAuth, readHost, readLoadNow, recordSample, resourceAlerts, rollupHost } from './services/monitoring.js';

const agent = new FakeAgent();
let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string) => {
  const r = await app.inject({ method, url, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const sample = (o: Partial<any> = {}) => ({ cpu_pct: 20, load1: 0.5, mem_used_mb: 1000, mem_total_mb: 4000, disk_used_gb: 20, disk_total_gb: 80, panel_rss_mb: 90, ...o });
const mails = async (t: string) => (await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template=$1`, [t])).rows[0].n;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' } });
  const set = r.headers['set-cookie'] as any;
  cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('server monitoring', () => {
  it('real host measurement (processor, memory, disk)', async () => {
    cpuPercent();
    for (let i = 0; i < 2e6; i++) Math.sqrt(i);
    const s = await readHost();
    expect(s.mem_total_mb).toBeGreaterThan(0);
    expect(s.cpu_pct).toBeGreaterThanOrEqual(0);
    expect(s.cpu_pct).toBeLessThanOrEqual(100);
    expect(s.panel_rss_mb).toBeGreaterThan(10);
  });

  it('reads the load of the next seconds alone', async () => {
    const r = (await readLoadNow(undefined, 1))!;
    expect(r.cpu_pct).toBeGreaterThanOrEqual(0); expect(r.cpu_pct).toBeLessThanOrEqual(100);
    expect(r.load).toBeGreaterThanOrEqual(0);
    expect(r.mem_pct).toBeGreaterThan(0); expect(r.mem_pct).toBeLessThan(100);
    const cut = new AbortController(), from = Date.now();
    setTimeout(() => cut.abort(), 100);
    expect(await readLoadNow(cut.signal)).toBeNull();
    expect(Date.now() - from).toBeLessThan(900);
  });
  it('history: per-minute detail, hourly averages and peaks, purge', async () => {
    const now = new Date();
    const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()) - 2 * 3600_000;
    for (let m = 0; m < 120; m += 5) await recordSample(ctx, new Date(base + m * 60_000), sample({ cpu_pct: m < 60 ? 10 : 50, mem_used_mb: 1000 + m }));
    await recordSample(ctx, new Date(Date.now() - 50 * 3600_000), sample());
    await rollupHost(ctx, now);
    const h = (await ctx.db.query(`SELECT cpu_avg, cpu_max FROM host_samples_hourly ORDER BY hour`)).rows;
    expect(h.slice(-2)).toEqual([{ cpu_avg: 10, cpu_max: 10 }, { cpu_avg: 50, cpu_max: 50 }]);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM host_samples WHERE at < now() - interval '48 hours'`)).rows[0].n).toBe(0);
    const day = await call('GET', '/api/server/metrics?range=24h');
    expect(day.body.points.length).toBeGreaterThan(10);
    expect((await call('GET', '/api/server/metrics?range=7d')).body.points.length).toBeGreaterThanOrEqual(2);
  });
  it('alerts: saturated processor, full disk, only once every 6 hours', async () => {
    const now = new Date();
    for (let m = 9; m >= 0; m--) await recordSample(ctx, new Date(Math.floor((now.getTime() - m * 60_000) / 60_000) * 60_000), sample({ cpu_pct: 97, disk_used_gb: 75 }));
    expect((await resourceAlerts(ctx, now)).sort()).toEqual(['cpu', 'disk']);
    expect(await resourceAlerts(ctx, new Date(now.getTime() + 60_000))).toEqual([]);
    expect(await mails('server.alert')).toBe(2);
  });
  it('SSH: counters per address and per day, logins kept, alert on a new address', async () => {
    const t = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    agent.authEvents = [
      { at: t(30), kind: 'success', user: 'deploy', ip: '41.202.219.10', method: 'publickey' },
      ...Array.from({ length: 40 }, (_, i) => ({ at: t(20 - i * 0.1), kind: 'failure' as const, user: i % 2 ? 'root' : 'admin', ip: '203.0.113.45' })),
      { at: t(5), kind: 'invalid_user', user: 'oracle', ip: '198.51.100.7' },
    ];
    expect(await ingestHostAuth(ctx, new Date())).toBe(42);
    expect(await ingestHostAuth(ctx, new Date(Date.now() + 500))).toBe(0);
    expect(await mails('security.host_login')).toBe(0);
    agent.authEvents.push({ at: new Date(Date.now() + 1000).toISOString(), kind: 'success', user: 'deploy', ip: '102.67.1.9', method: 'password' });
    expect(await ingestHostAuth(ctx, new Date(Date.now() + 2000))).toBe(1);
    expect(await mails('security.host_login')).toBe(1);
    const r = (await call('GET', '/api/server/ssh?days=7')).body;
    expect(r.top[0]).toMatchObject({ ip: '203.0.113.45', attempts: 40 });
    expect(r.top[0].users.sort()).toEqual(['admin', 'root']);
    expect(r.logins.map((l: any) => [l.ip, l.new_ip])).toEqual([['102.67.1.9', true], ['41.202.219.10', false]]);
    // Summed over the days: just after midnight UTC the 20 minutes of attempts span two days.
    expect(r.perDay.reduce((n: number, d: any) => n + d.failures, 0)).toBe(40);
  });
  it('SSH: an unknown user with a password is one failure, and an old one no longer counts', async () => {
    const at = (min: number) => new Date(Date.now() + 10_000 - min * 60_000).toISOString();
    agent.authEvents = [
      ...[1, 1, 1].flatMap(() => [{ at: at(1), kind: 'invalid_user' as const, user: 'ana', ip: '203.0.113.90' }, { at: at(1), kind: 'failure' as const, user: 'ana', ip: '203.0.113.90' }]),
      { at: at(1), kind: 'invalid_user', user: 'key-only', ip: '203.0.113.91' },
      ...Array.from({ length: 20 }, () => ({ at: at(180), kind: 'failure' as const, user: 'root', ip: '203.0.113.92' })),
    ];
    await ctx.db.query(`UPDATE scheduler_runs SET last_run=now() - interval '1 day' WHERE job='cursor:host-auth'`);
    await ingestHostAuth(ctx, new Date());
    const n = (await ctx.db.query(`SELECT ip, sum(count)::int AS n FROM ip_failures WHERE ip LIKE '203.0.113.9_' GROUP BY ip ORDER BY ip`)).rows;
    expect(n).toEqual([{ ip: '203.0.113.90', n: 3 }, { ip: '203.0.113.91', n: 1 }]);
  });
  it('daily compressed archives, once a day, deleted after the retention period', async () => {
    const now = new Date();
    expect(await archiveYesterday(ctx, now)).toHaveLength(2);
    expect(await archiveYesterday(ctx, now)).toHaveLength(0);
    const a = (await call('GET', '/api/server/archives')).body;
    expect(a.compression).toBe('zstd -19');
    expect(a.archives[0].compressed_bytes).toBeLessThan(a.archives[0].original_bytes);
    await archiveYesterday(ctx, new Date(now.getTime() + 400 * 86400_000), 365);
    expect(agent.deletedArchives.length).toBe(2);
  });
});
