import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

const orch = new FakeOrchestrator();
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
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });


const bearer = async (token: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};

describe('jetons d\'API', () => {
  it('creation (shown once, hashed), read-only enforced, immediate revocation', async () => {
    const c = await owner.call('POST', '/api/me/tokens', { name: 'Script de suivi' });
    expect(c.status).toBe(200);
    expect(c.body.token).toMatch(/^nvk_pat_/);
    expect(c.body.read_only).toBe(true);
    const list = (await owner.call('GET', '/api/me/tokens')).body;
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(c.body.token);
    const stored = (await ctx.db.query('SELECT token_hash FROM api_tokens')).rows[0].token_hash;
    expect(stored).not.toBe(c.body.token);

    expect((await bearer(c.body.token, 'GET', '/api/sites')).status).toBe(200);
    expect((await bearer(c.body.token, 'GET', '/api/me')).body.email).toBe('ama@atelier.test');
    const w = await bearer(c.body.token, 'POST', '/api/sites', { name: 'x' });
    expect(w).toMatchObject({ status: 403, body: { error: 'Ce jeton est en lecture seule' } });
    expect((await ctx.db.query('SELECT last_used_at FROM api_tokens')).rows[0].last_used_at).not.toBeNull();

    await owner.call('DELETE', `/api/me/tokens/${c.body.id}`);
    expect((await bearer(c.body.token, 'GET', '/api/sites')).status).toBe(401);
  });
  it('a token never manages the account and stays limited to its owner\'s permissions', async () => {
    const t = (await owner.call('POST', '/api/me/tokens', { name: 'Déploiement CI', read_only: false, expires_days: 30 })).body.token;
    expect((await bearer(t, 'POST', '/api/me/tokens', { name: 'autre' })).status).toBe(403);
    expect((await bearer(t, 'POST', '/api/me/password', { current: 'x', password: 'y' })).status).toBe(403);
    expect((await bearer(t, 'POST', '/api/auth/logout')).status).toBe(403);
    expect((await bearer(t, 'GET', '/api/server')).status).toBe(403);
    expect((await bearer(t, 'GET', '/api/clients')).status).toBe(403);
    expect((await bearer('nvk_pat_inconnu', 'GET', '/api/sites')).status).toBe(401);
  });
  it('an expired token is rejected; input validation', async () => {
    const c = (await admin.call('POST', '/api/me/tokens', { name: 'Ancien', expires_days: 30 })).body;
    await ctx.db.query(`UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE id=$1`, [c.id]);
    expect((await bearer(c.token, 'GET', '/api/sites')).status).toBe(401);
    expect((await admin.call('GET', '/api/me/tokens')).body[0].expired).toBe(true);
    expect((await admin.call('POST', '/api/me/tokens', { name: 'x' })).status).toBe(422);
    expect((await admin.call('POST', '/api/me/tokens', { name: 'Durée', expires_days: 7 })).status).toBe(422);
  });
});
