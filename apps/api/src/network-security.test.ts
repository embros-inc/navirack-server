import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { hashPassword } from './services/auth.js';
import { checkTarget, customerHostAllowed, egressFetch, EgressRefused, egressSchema, loadEgressPolicy, setEgressPolicy, type Resolver } from './lib/egress.js';
import { assertPublicHttps } from './services/webhooks.js';
import { ingestServerFailures, loadIpBans, purgeIpBans, recordFailure, syncBansToServers } from './services/ip-bans.js';

// Network security (plan 2.0, lane 2B, lot 2): attack tests for outgoing requests (SSRF) and brute force (IP bans).
const agent = new FakeAgent();
let app: any, ctx: any;
const jar = () => {
  let cookie = '';
  return async (method: string, url: string, payload?: unknown, ip?: string) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...(ip ? { 'x-forwarded-for': ip } : {}) } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
};
const call = jar();
const tech = jar();
const from = (ip: string) => ({ method: 'GET', url: '/api/me', headers: { 'x-forwarded-for': ip } });
let guess = 0;
const failLogin = (ip: string, email = `nobody${guess++}@navirack.test`) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'wrong-password-000' }, headers: { 'x-forwarded-for': ip } });
const resolverOf = (map: Record<string, string[]>): Resolver & { calls: number } => {
  const r: any = async (host: string) => { r.calls++; return (map[host] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })); };
  r.calls = 0;
  return r;
};
const defaults = () => setEgressPolicy(egressSchema.parse({}));

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  expect((await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' })).status).toBe(200);
  await ctx.db.query(`INSERT INTO users (email, name, role, password_hash) VALUES ('tech@navirack.test','Tech','technician',$1)`, [await hashPassword('tech-password-123')]);
  expect((await tech('POST', '/api/auth/login', { email: 'tech@navirack.test', password: 'tech-password-123' })).status).toBe(200);
});
afterAll(async () => { defaults(); await app?.close(); await ctx?.db.close(); });

describe('outgoing requests (SSRF)', () => {
  it('refuses private, local, metadata and mapped addresses for customers', async () => {
    defaults();
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe']) {
      await expect(checkTarget(`https://x.test/`, { scope: 'customer', resolver: resolverOf({ 'x.test': [ip] }) }), ip).rejects.toBeInstanceOf(EgressRefused);
    }
    await expect(checkTarget('https://[::1]/', { scope: 'customer' })).rejects.toBeInstanceOf(EgressRefused);
    await expect(checkTarget('https://169.254.169.254/latest/meta-data/', { scope: 'customer' })).rejects.toBeInstanceOf(EgressRefused);
    const ok = await checkTarget('https://hooks.example/', { scope: 'customer', resolver: resolverOf({ 'hooks.example': ['93.184.215.14'] }) });
    expect(ok.address).toBe('93.184.215.14');
  });

  it('refuses a name with one public and one private address, credentials in the URL, http and unresolvable hosts', async () => {
    defaults();
    await expect(checkTarget('https://mixed.test/', { scope: 'customer', resolver: resolverOf({ 'mixed.test': ['93.184.215.14', '10.0.0.5'] }) })).rejects.toThrow(/privée/);
    await expect(checkTarget('https://user:pw@hooks.example/', { scope: 'customer', resolver: resolverOf({ 'hooks.example': ['93.184.215.14'] }) })).rejects.toThrow(/mot de passe/);
    await expect(checkTarget('http://hooks.example/', { scope: 'customer', resolver: resolverOf({ 'hooks.example': ['93.184.215.14'] }) })).rejects.toThrow(/https/);
    await expect(checkTarget('gopher://hooks.example/', { scope: 'customer' })).rejects.toBeInstanceOf(EgressRefused);
    await expect(checkTarget('https://nowhere.test/', { scope: 'customer', resolver: resolverOf({}) })).rejects.toThrow(/résout/);
    await expect(assertPublicHttps('https://127.0.0.1:2019/config/', 'customer')).rejects.toThrow();
  });

  it('applies the platform policy: allowed networks, refused hosts, allowed hosts only, team private networks', async () => {
    const r = resolverOf({ 'intranet.lan': ['10.20.0.7'], 'evil.example': ['93.184.215.14'], 'hooks.slack.com': ['3.3.3.3'], 'api.tools.example': ['4.4.4.4'] });
    setEgressPolicy(egressSchema.parse({ allowNetworks: ['10.20.0.0/16'] }));
    expect((await checkTarget('https://intranet.lan/', { scope: 'customer', resolver: r })).address).toBe('10.20.0.7');
    await expect(checkTarget('https://10.21.0.1/', { scope: 'customer' })).rejects.toBeInstanceOf(EgressRefused);

    setEgressPolicy(egressSchema.parse({ denyHosts: ['evil.example', '*.tools.example'] }));
    await expect(checkTarget('https://EVIL.example./', { scope: 'team', resolver: r })).rejects.toThrow(/refusé par la plateforme/);
    await expect(checkTarget('https://api.tools.example/', { scope: 'customer', resolver: r })).rejects.toThrow(/refusé par la plateforme/);

    setEgressPolicy(egressSchema.parse({ allowHostsOnly: true, allowHosts: ['hooks.slack.com'] }));
    expect((await checkTarget('https://hooks.slack.com/x', { scope: 'customer', resolver: r })).address).toBe('3.3.3.3');
    await expect(checkTarget('https://api.tools.example/', { scope: 'customer', resolver: r })).rejects.toThrow(/hôtes autorisés/);
    // The list only binds customers: the team's own channels are not limited by it.
    expect((await checkTarget('https://api.tools.example/', { scope: 'team', resolver: r })).address).toBe('4.4.4.4');

    setEgressPolicy(egressSchema.parse({}));
    expect((await checkTarget('https://intranet.lan/', { scope: 'team', resolver: r })).address).toBe('10.20.0.7');
    setEgressPolicy(egressSchema.parse({ teamPrivate: false }));
    await expect(checkTarget('https://intranet.lan/', { scope: 'team', resolver: r })).rejects.toBeInstanceOf(EgressRefused);
    defaults();
  });

  it('NAVIRACK_SSRF_ALLOW of the server settings still applies: networks, addresses, exact names', async () => {
    const r = resolverOf({ 'gitea.lan': ['10.9.0.3'], 'other.lan': ['10.8.0.3'], 'x.gitea.lan': ['10.8.0.3'] });
    process.env.NAVIRACK_SSRF_ALLOW = '10.7.0.0/16, 192.168.4.4,Gitea.lan,*.lan';
    try {
      defaults();
      expect((await checkTarget('https://gitea.lan/a.git', { scope: 'customer', resolver: r })).address).toBe('10.9.0.3');
      expect(await customerHostAllowed('gitea.lan', r)).toBe(true);
      expect((await checkTarget('https://10.7.1.1/', { scope: 'customer' })).address).toBe('10.7.1.1');
      expect((await checkTarget('https://192.168.4.4/', { scope: 'customer' })).address).toBe('192.168.4.4');
      for (const h of ['other.lan', 'x.gitea.lan']) await expect(checkTarget(`https://${h}/`, { scope: 'customer', resolver: r })).rejects.toBeInstanceOf(EgressRefused);
    } finally { delete process.env.NAVIRACK_SSRF_ALLOW; defaults(); }
    await expect(checkTarget('https://gitea.lan/', { scope: 'customer', resolver: r })).rejects.toBeInstanceOf(EgressRefused);
  });

  describe('egressFetch', () => {
    let srv: http.Server, port = 0;
    const seen: { host?: string; url?: string }[] = [];
    beforeAll(async () => {
      srv = http.createServer((req, res) => {
        seen.push({ host: req.headers.host, url: req.url });
        if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); return; }
        if (req.url === '/wait') { setTimeout(() => res.end('late'), 150); return; }
        if (req.url === '/big') { res.writeHead(200); res.end(Buffer.alloc(3_000_000, 97)); return; }
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong');
      });
      await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
      port = (srv.address() as AddressInfo).port;
    });
    afterAll(() => new Promise<void>((ok) => srv.close(() => ok())));

    it('connects to the address that was checked, whatever the name resolves to afterwards (DNS rebinding)', async () => {
      setEgressPolicy(egressSchema.parse({ allowNetworks: ['127.0.0.1/32'] }));
      const r = resolverOf({ 'rebind.test': ['127.0.0.1'] });
      const res = await egressFetch(`http://rebind.test:${port}/ping`, { scope: 'customer', httpsOnly: false, resolver: r });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('pong');
      expect(r.calls).toBe(1);
      expect(seen.at(-1)?.host).toBe(`rebind.test:${port}`);
      defaults();
      // Without the allowance, the same name is refused before any connection.
      const before = seen.length;
      await expect(egressFetch(`http://rebind.test:${port}/ping`, { scope: 'customer', httpsOnly: false, resolver: r })).rejects.toBeInstanceOf(EgressRefused);
      expect(seen.length).toBe(before);
    });

    it('says where the time went: name, connection, then the wait for the first byte', async () => {
      setEgressPolicy(egressSchema.parse({ allowNetworks: ['127.0.0.1/32'] }));
      const slowName: Resolver = async () => { await new Promise((ok) => setTimeout(ok, 80)); return [{ address: '127.0.0.1', family: 4 }]; };
      let x: any;
      await egressFetch(`http://slow.test:${port}/wait`, { scope: 'customer', httpsOnly: false, resolver: slowName, onTimings: (t) => { x = t; } });
      expect(x.dns).toBeGreaterThanOrEqual(75);
      expect(x.connect).toBeLessThan(75);
      expect(x.tls).toBe(0);
      expect(x.wait).toBeGreaterThanOrEqual(145);
      defaults();
    });

    it('never follows a redirect and cuts a body that is too large', async () => {
      setEgressPolicy(egressSchema.parse({ allowNetworks: ['127.0.0.1/32'] }));
      const res = await egressFetch(`http://127.0.0.1:${port}/redirect`, { scope: 'customer', httpsOnly: false });
      expect(res.status).toBe(302);
      expect(seen.some((s) => s.url?.includes('meta-data'))).toBe(false);
      const big = await egressFetch(`http://127.0.0.1:${port}/big`, { scope: 'customer', httpsOnly: false, maxBytes: 100_000 });
      await expect(big.text()).rejects.toThrow();
      defaults();
    });
  });

  it('the policy is read by the team, changed by the owner only, validated and audited', async () => {
    expect((await tech('GET', '/api/settings/egress')).status).toBe(200);
    expect((await tech('PUT', '/api/settings/egress', { allowNetworks: ['10.0.0.0/8'] })).status).toBe(403);
    expect((await call('PUT', '/api/settings/egress', { allowNetworks: ['not-a-network'] })).status).toBe(422);
    expect((await call('PUT', '/api/settings/egress', { denyHosts: ['http://x'] })).status).toBe(422);
    const r = await call('PUT', '/api/settings/egress', { allowNetworks: ['10.30.0.0/16'], denyHosts: ['*.bad.example'] });
    expect(r.status).toBe(200);
    expect(r.body.policy.teamPrivate).toBe(true);
    expect((await call('POST', '/api/settings/egress/test', { url: 'https://10.30.1.1/', scope: 'customer' })).body).toMatchObject({ allowed: true, address: '10.30.1.1' });
    expect((await call('POST', '/api/settings/egress/test', { url: 'https://10.31.1.1/', scope: 'customer' })).body.allowed).toBe(false);
    expect((await call('POST', '/api/settings/egress/test', { url: 'https://a.bad.example/', scope: 'team' })).body.allowed).toBe(false);
    // Another panel process reads the same stored policy.
    defaults();
    expect((await loadEgressPolicy(ctx.db)).allowNetworks).toEqual(['10.30.0.0/16']);
    const n = (await ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='security.egress_changed'`)).rows[0].n;
    expect(n).toBe(1);
    await call('PUT', '/api/settings/egress', {});
  });
});

describe('IP bans (brute force)', () => {
  it('bans an address after 10 failed panel sign-ins and refuses it everywhere, then lifts it', async () => {
    const ip = '198.51.100.20';
    for (let i = 0; i < 9; i++) expect((await failLogin(ip)).statusCode).toBe(401);
    expect((await app.inject(from(ip))).statusCode).not.toBe(403);
    expect((await failLogin(ip)).statusCode).toBe(401);
    const blocked = await app.inject(from(ip));
    expect(blocked.statusCode).toBe(403);
    expect(blocked.headers['cache-control']).toBe('no-store');
    // Even the right password is refused from a banned address.
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' }, headers: { 'x-forwarded-for': ip } })).statusCode).toBe(403);
    // Health checks and the agents' channel stay reachable.
    expect((await app.inject({ method: 'GET', url: '/healthz', headers: { 'x-forwarded-for': ip } })).statusCode).toBe(200);
    // Other addresses are not affected.
    expect((await app.inject(from('198.51.100.21'))).statusCode).not.toBe(403);

    const list = await call('GET', '/api/security/ip-bans');
    const ban = list.body.active.find((b: any) => b.ip === ip);
    expect(ban).toMatchObject({ source: 'panel', hits: 10 });
    expect(new Date(ban.until).getTime() - Date.now()).toBeGreaterThan(55 * 60_000);
    expect((await tech('DELETE', `/api/security/ip-bans/${ban.id}`)).status).toBe(403);
    expect((await call('DELETE', `/api/security/ip-bans/${ban.id}`)).status).toBe(200);
    expect((await app.inject(from(ip))).statusCode).not.toBe(403);
    // Lifting also forgets the failures: one more mistake does not ban again at once.
    expect((await failLogin(ip)).statusCode).toBe(401);
    expect((await app.inject(from(ip))).statusCode).not.toBe(403);
    const audited = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'security.ip_%' ORDER BY id`)).rows.map((r: any) => r.action);
    expect(audited).toEqual(['security.ip_banned', 'security.ip_unbanned']);
  });

  it('bans a second time four times longer', async () => {
    const ip = '198.51.100.22';
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 10; i++) await failLogin(ip);
      const b = (await call('GET', '/api/security/ip-bans')).body.active.find((x: any) => x.ip === ip);
      const minutes = (new Date(b.until).getTime() - Date.now()) / 60_000;
      if (round === 0) { expect(minutes).toBeLessThan(61); await call('DELETE', `/api/security/ip-bans/${b.id}`); }
      else expect(minutes).toBeGreaterThan(230);
    }
  });

  it('a forged X-Forwarded-For from a public address is not believed', async () => {
    const victim = '198.51.100.23';
    for (let i = 0; i < 12; i++) {
      await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'x@navirack.test', password: 'wrong-password-000' }, headers: { 'x-forwarded-for': victim }, remoteAddress: '203.0.113.99' });
    }
    expect((await app.inject(from(victim))).statusCode).not.toBe(403);
    // The failures were counted against the real peer.
    expect((await app.inject({ method: 'GET', url: '/api/me', remoteAddress: '203.0.113.99' })).statusCode).toBe(403);
    await ctx.db.query(`UPDATE ip_bans SET lifted_at=now() WHERE ip='203.0.113.99'`);
    await loadIpBans(ctx.db);
  });

  it('never bans automatically the allowlist, Cloudflare, the servers or an address a team member signed in from', async () => {
    expect((await call('PUT', '/api/security/ip-bans/settings', { allowlist: ['198.51.100.40/30'] })).status).toBe(200);
    const cf = '172.64.1.10';
    await ctx.db.query(`UPDATE servers SET agent_ip='198.51.100.50' WHERE is_local`);
    const office = '198.51.100.60';
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'tech@navirack.test', password: 'tech-password-123' }, headers: { 'x-forwarded-for': office } })).statusCode).toBe(200);
    for (const ip of ['198.51.100.41', cf, '198.51.100.50', office]) {
      for (let i = 0; i < 12; i++) await failLogin(ip);
      expect((await app.inject(from(ip))).statusCode, ip).not.toBe(403);
    }
    // A customer's sign-in does not protect its address.
    await call('PUT', '/api/security/ip-bans/settings', {});
  });

  it('manual bans: refused for your own address, Cloudflare and the servers; validated; synchronised to the servers', async () => {
    expect((await call('POST', '/api/security/ip-bans', { ip: '127.0.0.1' })).status).toBe(409);
    expect((await call('POST', '/api/security/ip-bans', { ip: '104.16.0.1' })).status).toBe(409);
    expect((await call('POST', '/api/security/ip-bans', { ip: '198.51.100.50' })).status).toBe(409);
    expect((await call('POST', '/api/security/ip-bans', { ip: 'not an ip' })).status).toBe(400);
    expect((await call('POST', '/api/security/ip-bans', { ip: '198.51.100.70', minutes: 1, extra: 1 })).status).toBe(422);
    expect((await tech('POST', '/api/security/ip-bans', { ip: '198.51.100.70' })).status).toBe(403);
    const r = await call('POST', '/api/security/ip-bans', { ip: '2001:DB8::7', minutes: null, reason: 'scanner' });
    expect(r.status).toBe(200);
    expect(r.body.ban).toMatchObject({ ip: '2001:db8::7', source: 'manual', until: null });
    expect((await call('POST', '/api/security/ip-bans', { ip: '2001:db8::7' })).status).toBe(409);
    expect((await app.inject(from('2001:db8::7'))).statusCode).toBe(403);
    const servers = await syncBansToServers(ctx);
    expect(Object.values(servers)[0]).not.toBe('offline');
    expect(agent.appliedBans?.find((b) => b.ip === '2001:db8::7')).toEqual({ ip: '2001:db8::7', seconds: 0 });
    const status = (await call('GET', '/api/security/ip-bans')).body.sync;
    expect(status.servers).toBeTruthy();
  });

  it('counts failed SFTP sign-ins, refuses a banned address at the SFTP gateway', async () => {
    const ip = '198.51.100.80';
    const sftp = (username: string) => app.inject({ method: 'POST', url: '/hooks/sftpgo/auth', headers: { 'x-navirack-hook-secret': ctx.cfg.hookSecret }, payload: { username, password: 'nope', ip, protocol: 'SSH' } });
    for (let i = 0; i < 10; i++) expect((await sftp(`ghost${i}`)).statusCode).toBe(401);
    const ban = (await ctx.db.query(`SELECT source FROM ip_bans WHERE ip=$1 AND lifted_at IS NULL`, [ip])).rows[0];
    expect(ban?.source).toBe('sftp');
    const last = (await ctx.db.query(`SELECT reason FROM access_sessions ORDER BY id DESC LIMIT 1`)).rows[0];
    await sftp('ghost-final');
    const after = (await ctx.db.query(`SELECT reason FROM access_sessions ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(last).toBeTruthy();
    expect(after.reason).toMatch(/banni|banned/);
  });

  it('an SSH client offering several keys is neither banned nor locked out', async () => {
    const ip = '198.51.100.85';
    const env = (await ctx.db.query(`SELECT id FROM environments LIMIT 1`)).rows[0]?.id ?? await (async () => {
      const plan = (await call('GET', '/api/plans')).body[0];
      const c = await call('POST', '/api/clients', { name: 'Clés', plan_id: plan.id });
      return (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Clés', runtime_pack: 'php', mode: 'files' })).body.environment.id;
    })();
    const good = 'ssh-ed25519 AAAAGood';
    await ctx.db.query(`INSERT INTO access_accounts (environment_id, username, kind, public_keys) VALUES ($1,'cles','sftp',$2)`, [env, [good]]);
    const offer = (public_key: string) => app.inject({ method: 'POST', url: '/hooks/sftpgo/auth', headers: { 'x-navirack-hook-secret': ctx.cfg.hookSecret }, payload: { username: 'cles', public_key, ip, protocol: 'SSH' } });
    for (let i = 0; i < 12; i++) {
      expect((await offer('ssh-ed25519 AAAAOther1')).statusCode).toBe(401);
      expect((await offer('ssh-ed25519 AAAAOther2')).statusCode).toBe(401);
      expect((await offer(good)).statusCode).toBe(200);
    }
    expect((await ctx.db.query(`SELECT 1 FROM ip_failures WHERE ip=$1`, [ip])).rows).toEqual([]);
    expect((await app.inject(from(ip))).statusCode).not.toBe(403);
  });

  it('never bans a private address: Docker shows many visitors under its gateway', async () => {
    for (const ip of ['172.18.0.1', 'fd00::1']) {
      for (let i = 0; i < 12; i++) await recordFailure(ctx.db, 'wordpress', ip, 25);
      expect((await ctx.db.query(`SELECT 1 FROM ip_bans WHERE ip=$1`, [ip])).rows).toEqual([]);
    }
  });

  it('turns failed WordPress logins read on the servers into bans', async () => {
    const now = new Date();
    agent.webFailures = [
      { ip: '198.51.100.90', count: 25, host: 'boutique.example', last: new Date(now.getTime() - 30_000).toISOString() },
      { ip: '198.51.100.91', count: 3, host: 'boutique.example', last: new Date(now.getTime() - 30_000).toISOString() },
    ];
    await ingestServerFailures(ctx, now);
    const rows = (await ctx.db.query(`SELECT ip, source FROM ip_bans WHERE ip LIKE '198.51.100.9_' AND lifted_at IS NULL`)).rows;
    expect(rows).toEqual([{ ip: '198.51.100.90', source: 'wordpress' }]);
    // The cursor moves on: the same lines are not counted twice.
    await ingestServerFailures(ctx, new Date(now.getTime() + 60_000));
    const n = (await ctx.db.query(`SELECT COALESCE(sum(count),0)::int AS n FROM ip_failures WHERE ip='198.51.100.91'`)).rows[0].n;
    expect(n).toBe(3);
    agent.webFailures = [];
  });

  it('a source turned off records the failures but bans nobody', async () => {
    const ip = '198.51.100.77', put = async (on: boolean) => {
      const cur = (await call('GET', '/api/security/ip-bans')).body.settings;
      expect((await call('PUT', '/api/security/ip-bans/settings', { ...cur, wordpress: { ...cur.wordpress, on } })).status).toBe(200);
    };
    await put(false);
    expect(await recordFailure(ctx.db, 'wordpress', ip, 100)).toBeNull();
    await put(true);
    expect(await recordFailure(ctx.db, 'wordpress', ip, 1)).toMatchObject({ ip });
    await ctx.db.query(`DELETE FROM ip_bans WHERE ip=$1`, [ip]); await loadIpBans(ctx.db);
  });

  it('the thresholds can be changed or banning turned off, and old records are purged', async () => {
    expect((await call('PUT', '/api/security/ip-bans/settings', { panel: { failures: 1, windowMin: 5 } })).status).toBe(422);
    expect((await call('PUT', '/api/security/ip-bans/settings', { enabled: false })).status).toBe(200);
    for (let i = 0; i < 15; i++) await failLogin('198.51.100.100');
    expect((await app.inject(from('198.51.100.100'))).statusCode).not.toBe(403);
    await call('PUT', '/api/security/ip-bans/settings', {});
    await ctx.db.query(`UPDATE ip_failures SET at = now() - interval '2 days'`);
    await ctx.db.query(`UPDATE ip_bans SET lifted_at = now() - interval '31 days' WHERE lifted_at IS NOT NULL`);
    await purgeIpBans(ctx.db, new Date());
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM ip_failures`)).rows[0].n).toBe(0);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM ip_bans WHERE lifted_at IS NOT NULL`)).rows[0].n).toBe(0);
  });
});

describe('security advisor', () => {
  it('lists what to fix, with a score, and is reserved to the team', async () => {
    const r = await call('GET', '/api/security/advisor');
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.checks.map((c: any) => [c.id, c]));
    // The seeded owner has no second factor; the test panel is not on https.
    expect(by['staff-2fa'].status).toBe('fail');
    expect(by['panel-https'].status).toBe('fail');
    expect(by['ip-bans'].status).toBe('ok');
    expect(r.body.score).toBeLessThanOrEqual(60);
    await call('PUT', '/api/settings/egress', { allowNetworks: ['10.0.0.0/8'] });
    await call('PUT', '/api/security/ip-bans/settings', { enabled: false });
    const after = Object.fromEntries((await call('GET', '/api/security/advisor')).body.checks.map((c: any) => [c.id, c.status]));
    expect(after.egress).toBe('warn');
    expect(after['ip-bans']).toBe('warn');
    await call('PUT', '/api/settings/egress', {});
    await call('PUT', '/api/security/ip-bans/settings', {});
    expect((await tech('GET', '/api/security/advisor')).status).toBe(200);
    for (const [m, u] of [['GET', '/api/security/advisor'], ['GET', '/api/security/ip-bans'], ['GET', '/api/settings/egress'], ['POST', '/api/security/ip-bans'], ['POST', '/api/settings/egress/test']]) {
      expect((await app.inject({ method: m, url: u, payload: {} })).statusCode, u).toBe(401);
    }
  });
});
