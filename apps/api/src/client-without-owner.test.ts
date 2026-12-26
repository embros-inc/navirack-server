import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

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
const admin = actor(), owner = actor();
let planId = 0, clientId = 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  planId = (await admin.call('GET', '/api/plans')).body[1].id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('customer without an owner', () => {
  it('a name and a plan are enough, and nobody is invited', async () => {
    const mails = async () => (await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox`)).rows[0].n;
    const before = await mails();
    const r = await admin.call('POST', '/api/clients', { name: 'Embros', plan_id: planId });
    expect(r.status).toBe(200);
    expect(r.body.owner).toBeNull();
    expect(r.body.initialPassword).toBeUndefined();
    clientId = r.body.client.id;
    expect((await admin.call('GET', `/api/clients/${clientId}`)).body.users).toEqual([]);
    expect(await mails()).toBe(before);
  });

  it('a started owner must be complete', async () => {
    expect((await admin.call('POST', '/api/clients', { name: 'Moitié', plan_id: planId, owner: { name: 'Awa' } })).status).toBe(422);
  });

  it('the team creates its site, suspends and reactivates it', async () => {
    const s = await admin.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
    expect(s.status).toBe(200);
    expect((await admin.call('POST', `/api/clients/${clientId}/status`, { status: 'suspended', reason: 'Essai' })).status).toBe(200);
    expect((await admin.call('POST', `/api/clients/${clientId}/status`, { status: 'active', reason: 'Essai' })).status).toBe(200);
  });

  it('it cannot be private: nobody could ever open it again', async () => {
    expect((await admin.call('POST', '/api/clients', { name: 'Fermé', plan_id: planId, private: true })).status).toBe(422);
    expect((await admin.call('PUT', `/api/clients/${clientId}/private`, { enabled: true })).status).toBe(422);
  });

  it('an owner invited later signs in and sees the sites already created', async () => {
    const u = await admin.call('POST', `/api/clients/${clientId}/users`, { name: 'Henoc', email: 'owner@embros.test', client_role: 'owner' });
    expect(u.status).toBe(200);
    expect((await owner.login('owner@embros.test', u.body.initialPassword)).status).toBe(200);
    expect((await owner.call('GET', '/api/sites')).body.map((s: any) => s.name)).toEqual(['Vitrine']);
    expect((await admin.call('PUT', `/api/clients/${clientId}/private`, { enabled: true })).status).toBe(200);
  });
});
