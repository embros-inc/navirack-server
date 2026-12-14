import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { checkDomain, normalizeDomain } from './routes/domains.js';
import { detectPublicIp, isPrivateIpv4 } from './lib/dns.js';

const records: Record<string, { a?: string[]; cname?: string[] }> = {
  'boutique.exemple.ci': { a: ['203.0.113.10'] },
  'www.boutique.exemple.ci': { cname: ['203.0.113.10'] },
  'ailleurs.exemple.ci': { a: ['198.51.100.7'] },
};
const resolver = {
  resolve4: async (h: string) => { if (!records[h]?.a) throw new Error('ENODATA'); return records[h].a!; },
  resolveCname: async (h: string) => { if (!records[h]?.cname) throw new Error('ENODATA'); return records[h].cname!; },
};
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), a = actor(), b = actor();
let envA: number, envB: number;
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  process.env.DNS_TARGET = '203.0.113.10';
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, resolver }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Pro');
  for (const [who, name, email] of [[a, 'Alpha', 'a@alpha.test'], [b, 'Beta', 'b@beta.test']] as const) {
    const c = await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } });
    await who.login(email, c.body.initialPassword);
    const s = await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Site', runtime_pack: 'php', mode: 'files' });
    if (who === a) envA = s.body.environment.id; else envB = s.body.environment.id;
  }
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); delete process.env.DNS_TARGET; });

describe('domaines', () => {
  it('normalises and checks DNS', async () => {
    expect(normalizeDomain(' HTTPS://Boutique.Exemple.ci/accueil ')).toBe('boutique.exemple.ci');
    expect((await checkDomain('boutique.exemple.ci', '203.0.113.10', resolver)).status).toBe('ok');
    expect((await checkDomain('ailleurs.exemple.ci', '203.0.113.10', resolver)).status).toBe('mismatch');
    expect((await checkDomain('inconnu.exemple.ci', '203.0.113.10', resolver)).status).toBe('unresolved');
    // Resolver unreachable: the check failed, which is not the same as "no record".
    const down = { resolve4: async () => { throw Object.assign(new Error('queryA ETIMEOUT'), { code: 'ETIMEOUT' }); }, resolveCname: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } };
    expect((await checkDomain('boutique.exemple.ci', '203.0.113.10', down)).status).toBe('unknown');
    const proxied = { resolve4: async () => ['104.21.3.4', '172.67.1.2'], resolveCname: async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); } };
    expect((await checkDomain('test.exemple.ci', '203.0.113.10', proxied)).status).toBe('cloudflare');
  });

  it('detects the public address when DNS_TARGET is not set', async () => {
    expect(isPrivateIpv4('10.0.0.4')).toBe(true); expect(isPrivateIpv4('172.20.1.1')).toBe(true); expect(isPrivateIpv4('149.56.135.44')).toBe(false);
    const noFetch = (async () => { throw new Error('offline'); }) as any;
    // The panel's own host name points to the server: that address.
    expect(await detectPublicIp('https://panel.exemple.ci', { resolve4: async () => ['149.56.135.44'], fetch: noFetch })).toBe('149.56.135.44');
    // Behind Cloudflare's proxy: the host name says nothing, the trace page gives the outgoing address.
    const trace = (async () => ({ text: async () => 'fl=1\nip=149.56.135.44\nts=1\n' })) as any;
    expect(await detectPublicIp('https://panel.exemple.ci', { resolve4: async () => ['104.21.3.4'], fetch: trace })).toBe('149.56.135.44');
    // Nothing public found.
    expect(await detectPublicIp('http://localhost:8090', { resolve4: async () => [], fetch: noFetch })).toBeNull();
  });

  it('saves the domains, redeploys and reports the DNS state', async () => {
    const r = await a.call('PUT', `/api/environments/${envA}/domains`, { domains: ['Boutique.exemple.ci', 'www.boutique.exemple.ci', 'boutique.exemple.ci'] });
    expect(r.status).toBe(200);
    expect(r.body.domains).toEqual(['boutique.exemple.ci', 'www.boutique.exemple.ci']);
    expect(r.body.deploymentId).toBeTruthy();
    await drain();
    const g = (await a.call('GET', `/api/environments/${envA}/domains`)).body;
    expect(g.checks.map((c: any) => c.status)).toEqual(['ok', 'ok']);
    expect(g.target).toBe('203.0.113.10');
  });

  it('rejects a domain already used by another client, invalid domains and an empty list', async () => {
    expect((await b.call('PUT', `/api/environments/${envB}/domains`, { domains: ['boutique.exemple.ci'] })).status).toBe(409);
    expect((await b.call('PUT', `/api/environments/${envB}/domains`, { domains: ['pas un domaine'] })).status).toBe(422);
    expect((await b.call('PUT', `/api/environments/${envB}/domains`, { domains: [] })).status).toBe(422);
    expect((await b.call('PUT', `/api/environments/${envA}/domains`, { domains: ['x.exemple.ci'] })).status).toBe(404);
  });
});

describe('variables', () => {
  it('adds, edits, deletes by merge; never returns values; protects system variables', async () => {
    expect((await a.call('PATCH', `/api/environments/${envA}/variables`, { set: { STRIPE_KEY: 'sk_live_secret', APP_ENV: 'production' } })).status).toBe(200);
    expect((await a.call('PATCH', `/api/environments/${envA}/variables`, { set: { APP_ENV: 'staging' }, remove: [] })).status).toBe(200);
    const list = (await a.call('GET', `/api/environments/${envA}/variables`)).body;
    expect(list.map((v: any) => v.key)).toEqual(expect.arrayContaining(['APP_ENV', 'STRIPE_KEY', 'DB_PASSWORD']));
    expect(JSON.stringify(list)).not.toContain('sk_live_secret');
    expect(list.find((v: any) => v.key === 'DB_PASSWORD').system).toBe(true);
    expect((await a.call('PATCH', `/api/environments/${envA}/variables`, { set: { DB_PASSWORD: 'x' } })).status).toBe(422);
    expect((await a.call('PATCH', `/api/environments/${envA}/variables`, { remove: ['DB_HOST'] })).status).toBe(422);
    expect((await a.call('PATCH', `/api/environments/${envA}/variables`, { set: { 'bad-key': 'x' } })).status).toBe(422);
    expect((await a.call('PATCH', `/api/environments/${envA}/variables`, { set: { NAVIRACK_X: 'x' } })).status).toBe(422);
    const rm = await a.call('PATCH', `/api/environments/${envA}/variables`, { remove: ['STRIPE_KEY'], redeploy: true });
    expect(rm.body.deploymentId).toBeTruthy();
    expect((await a.call('GET', `/api/environments/${envA}/variables`)).body.map((v: any) => v.key)).not.toContain('STRIPE_KEY');
    const audit = (await admin.call('GET', '/api/audit')).body.filter((e: any) => e.action === 'environment.variables');
    expect(JSON.stringify(audit)).not.toContain('sk_live_secret');
  });

  it('sleep mode according to the plan', async () => {
    expect((await a.call('PUT', `/api/environments/${envA}/sleep`, { minutes: 30 })).status).toBe(200);
    expect((await a.call('PUT', `/api/environments/${envA}/sleep`, { minutes: 2 })).status).toBe(422);
    expect((await a.call('GET', `/api/environments/${envA}`)).body.sleep_after_min).toBe(30);
  });
});
