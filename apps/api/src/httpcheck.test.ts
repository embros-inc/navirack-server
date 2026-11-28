import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const orch = new FakeOrchestrator();
import type { HttpCheck } from './services/httpcheck.js';
import { checkCertificates } from './services/httpcheck.js';

let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
let days = 60;
const checker = async (domain: string): Promise<HttpCheck> => ({ domain, ok: true, status: 200, h2: true, h3_advertised: false, redirects_to_https: true,
  cert: { issuer: "Let's Encrypt", valid_to: new Date(Date.now() + days * 86400_000).toISOString(), days_left: days, trusted: true }, hsts: false, noindex: false });
let envId: number;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, httpChecker: checker }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@gsm.test', password: 'admin-password-123' });
  const plan = (await call('GET', '/api/plans')).body[0];
  const c = await call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  envId = (await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files', domain: 'kone.ci' })).body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('diagnostic HTTP et certificats', () => {
  it('diagnostic à la demande des domaines publics (les adresses .localhost sont ignorées)', async () => {
    const r = await call('GET', `/api/environments/${envId}/http-check`);
    expect(r.status).toBe(200);
    expect(r.body.results).toHaveLength(1);
    expect(r.body.results[0]).toMatchObject({ domain: 'kone.ci', h2: true, redirects_to_https: true });
  });
  it('alerte 14 jours avant l\'expiration, une fois par semaine au plus', async () => {
    const sent = async () => (await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template='security.certificate'`)).rows[0].n;
    await checkCertificates(ctx, checker);
    expect(await sent()).toBe(0);
    days = 9;
    await checkCertificates(ctx, checker);
    await checkCertificates(ctx, checker);
    expect(await sent()).toBe(1);
    await checkCertificates(ctx, checker, new Date(Date.now() + 8 * 86400_000));
    expect(await sent()).toBe(2);
  });
});
