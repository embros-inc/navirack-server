import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { parseTrustProxy } from './lib/core.js';
import { clientIpPolicy, dockerGateways, isCloudflare } from './lib/client-ip.js';

// Attack probes: the visitor behind Cloudflare (automatic bans), a forged CF-Connecting-IP, and IPv6 clients handed to
// the panel by docker-proxy from the network gateway (172.x.0.1), which must not be a trusted proxy.
let app: any, ctx: any;
const GW = '172.18.0.1';
const CF = '104.16.0.10', CF6 = '2606:4700::6810:1';
async function call(method: string, url: string, payload: unknown, ip: string, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload, remoteAddress: ip, headers });
  return r.statusCode as number;
}
let n = 0;
const failLogin = (ip: string, headers: Record<string, string> = {}) =>
  call('POST', '/api/auth/login', { email: `nobody${n++}@cf.test`, password: 'wrong-password-000' }, ip, headers);
const banned = async (ip: string) => (await ctx.db.query(`SELECT 1 FROM ip_bans WHERE ip=$1 AND lifted_at IS NULL`, [ip])).rows.length > 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret', dockerGateways: [GW] }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('client address policy (unit)', () => {
  const p = clientIpPolicy(parseTrustProxy(undefined), [], [GW]);
  const run = (sock: string, h: Record<string, string>) => {
    const raw: any = { socket: { remoteAddress: sock }, headers: { ...h } };
    p.rewrite(raw);
    return raw.headers['x-forwarded-for'];
  };
  it('Cloudflare behind the local proxy: the visitor comes from CF-Connecting-IP, what stood left of it is dropped', () => {
    expect(run('172.18.0.7', { 'x-forwarded-for': `6.6.6.6, ${CF}`, 'cf-connecting-ip': '198.51.100.9' })).toBe('198.51.100.9');
  });
  it('Cloudflare straight on the panel port', () => {
    expect(run(CF6, { 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': '2001:db8::9' })).toBe('2001:db8::9');
    expect(run(CF, { 'x-forwarded-for': '6.6.6.6' })).toBeUndefined();
  });
  it('a CF-Connecting-IP from anyone else is ignored', () => {
    expect(run('203.0.113.5', { 'cf-connecting-ip': '198.51.100.9' })).toBeUndefined();
    expect(run('172.18.0.7', { 'x-forwarded-for': '203.0.113.5', 'cf-connecting-ip': '198.51.100.9' })).toBe('203.0.113.5');
  });
  it('the gateway is never trusted, unless listed explicitly', () => {
    expect(p.trust(GW, 0)).toBe(false);
    expect(p.trust('172.18.0.7', 0)).toBe(true);
    expect(clientIpPolicy(parseTrustProxy(GW), [GW], [GW]).trust(GW, 0)).toBe(true);
  });
  it('reads the gateways of the container', () => {
    const route = 'Iface\tDestination\tGateway\tFlags\neth0\t00000000\t010012AC\t0003\neth0\t000012AC\t00000000\t0001\n';
    const gws = dockerGateways(() => route, { eth1: [{ address: '10.0.5.7', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '10.0.5.7/24' }] } as any);
    expect(gws).toEqual(expect.arrayContaining(['172.18.0.1', '10.0.5.1']));
    expect(isCloudflare('::ffff:104.16.0.10')).toBe(true);
  });
});

describe('automatic bans and limits behind Cloudflare', () => {
  it('failed sign-ins through Cloudflare ban the visitor, not Cloudflare', async () => {
    const visitor = '198.51.100.77';
    for (let i = 0; i < 12; i++) await failLogin('172.18.0.9', { 'x-forwarded-for': CF, 'cf-connecting-ip': visitor });
    expect(await banned(visitor)).toBe(true);
    expect(await banned(CF)).toBe(false);
    // The visitor is refused; another visitor through the same Cloudflare address is not.
    expect(await call('GET', '/api/me', undefined, '172.18.0.9', { 'x-forwarded-for': CF, 'cf-connecting-ip': visitor })).toBe(403);
    expect(await call('GET', '/api/me', undefined, '172.18.0.9', { 'x-forwarded-for': CF, 'cf-connecting-ip': '198.51.100.78' })).not.toBe(403);
  });

  it('a forged CF-Connecting-IP sent straight to the server is not believed (no ban of the victim, the sender is counted)', async () => {
    const victim = '198.51.100.88', attacker = '203.0.113.88';
    for (let i = 0; i < 12; i++) await failLogin(attacker, { 'cf-connecting-ip': victim });
    expect(await banned(victim)).toBe(false);
    expect(await banned(attacker)).toBe(true);
  });

  it('IPv6 clients seen from the Docker gateway cannot pick their address with X-Forwarded-For', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push(await call('POST', '/api/auth/password-link/check', { token: 'x' }, GW, { 'x-forwarded-for': `198.18.9.${i + 1}` }));
    expect(codes.slice(30).every((c) => c === 429)).toBe(true);
    const row = (await ctx.db.query(`SELECT count(*)::int AS n FROM auth_throttle WHERE key LIKE '198.18.9.%'`)).rows[0];
    expect(row.n).toBe(0);
  });
});
