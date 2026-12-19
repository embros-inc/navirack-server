import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { parseTrustProxy } from './lib/core.js';

// Probes found by the 2.0 load campaign: a forged client address, and plan quotas passed by parallel requests.
let app: any, ctx: any;
async function call(method: string, url: string, payload?: unknown, o: { cookie?: string; ip?: string; headers?: Record<string, string> } = {}) {
  const r = await app.inject({ method, url, payload, remoteAddress: o.ip ?? '203.0.113.50', headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers } });
  const set = r.headers['set-cookie'];
  const cookie = set ? (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ') : undefined;
  return { status: r.statusCode, body: (() => { try { return JSON.parse(r.body); } catch { return r.body; } })(), cookie };
}
let adminCookie = '';

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  adminCookie = (await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' }, { ip: '127.0.0.1' })).cookie!;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('client address (X-Forwarded-For)', () => {
  // password-link/check allows 30 requests per address in 15 minutes.
  const check = (ip: string, xff?: string) => call('POST', '/api/auth/password-link/check', { token: 'x' }, { ip, headers: xff ? { 'x-forwarded-for': xff } : {} }).then((r) => r.status);

  it('is ignored when the request comes straight from a public address: a changing header does not reset the limit', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push(await check('203.0.113.120', `198.18.0.${i + 1}`));
    expect(codes.slice(0, 30).every((c) => c !== 429)).toBe(true);
    expect(codes.slice(30).every((c) => c === 429)).toBe(true);
  });

  it('is believed from a proxy on the same machine or a private network (Docker): each client keeps its own address', async () => {
    for (const proxy of ['127.0.0.1', '172.18.0.5']) {
      for (let i = 0; i < 32; i++) expect(await check(proxy, `198.18.${proxy === '127.0.0.1' ? 1 : 2}.${i + 1}`)).not.toBe(429);
    }
  });

  it('the audit journal records the real address, not the forged one', async () => {
    await call('POST', '/api/auth/login', { email: 'forged@x.test', password: 'nope' }, { ip: '203.0.113.121', headers: { 'x-forwarded-for': '10.9.9.9' } });
    const row = (await ctx.db.query(`SELECT ip FROM audit_events WHERE action='auth.login_failed' AND details->>'email'='forged@x.test'`)).rows[0];
    expect(String(row?.ip)).toContain('203.0.113.121');
  });

  it('NAVIRACK_TRUST_PROXY adds proxies to the local ones', () => {
    expect(parseTrustProxy(undefined)).toContain('127.0.0.0/8');
    expect(parseTrustProxy(' 198.51.100.0/24 ,2001:db8::/32')).toEqual(expect.arrayContaining(['172.16.0.0/12', '198.51.100.0/24', '2001:db8::/32']));
  });
});

describe('plan quota under parallel requests', () => {
  it('a burst of site creations by the customer stops at the plan limit', async () => {
    const plan = (await call('GET', '/api/plans', undefined, { cookie: adminCookie })).body.find((p: any) => p.name === 'Essentiel');
    const c = await call('POST', '/api/clients', { name: 'Burst', plan_id: plan.id, owner: { name: 'Burst owner', email: 'burst@bf.test' } }, { cookie: adminCookie });
    const { cookie } = await call('POST', '/api/auth/login', { email: 'burst@bf.test', password: c.body.initialPassword }, { ip: '198.51.100.40' });
    const res = await Promise.all(Array.from({ length: 12 }, (_, i) => call('POST', '/api/sites', { client_id: c.body.client.id, name: `Burst ${i}`, runtime_pack: 'static', mode: 'files' }, { cookie })));
    expect(res.filter((r) => r.status === 200).length).toBe(plan.max_sites);
    expect(res.filter((r) => r.status === 409).length).toBe(12 - plan.max_sites);
    const n = (await ctx.db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [c.body.client.id])).rows[0].n;
    expect(n).toBe(plan.max_sites);
  });
});
