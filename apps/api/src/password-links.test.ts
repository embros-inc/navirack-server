import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { createPasswordLink } from './services/password-links.js';

const ORIGIN = 'https://panel.test';
let app: any, ctx: any;
const call = async (method: string, url: string, payload?: unknown, cookie = '') => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, cookie: r.headers['set-cookie'] };
};
const tokenOf = (url: string) => url.split('#')[1];

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: ORIGIN }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'unknown-random-password-0' });
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('password links', () => {
  it('lets the first administrator choose a password once, then sign in with it', async () => {
    const uid = (await ctx.db.query(`SELECT id FROM users WHERE email='admin@navirack.test'`)).rows[0].id;
    const link = await createPasswordLink(ctx.db, ORIGIN, uid, 'setup');
    expect(link.url.startsWith(`${ORIGIN}/set-password#`)).toBe(true);
    const token = tokenOf(link.url);
    // Only the hash is stored.
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM password_links WHERE token_hash=$1`, [token])).rows[0].n).toBe(0);

    const check = await call('POST', '/api/auth/password-link/check', { token });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ email: 'admin@navirack.test', purpose: 'setup' });

    expect((await call('POST', '/api/auth/password-link', { token, password: 'short' })).status).toBe(422);
    const set = await call('POST', '/api/auth/password-link', { token, password: 'my-own-long-password' });
    expect(set.status).toBe(200);
    expect(set.cookie).toBeUndefined(); // no session: the person signs in (with the second factor if any)

    expect((await call('POST', '/api/auth/password-link', { token, password: 'another-long-password' })).status).toBe(410);
    expect((await call('POST', '/api/auth/password-link/check', { token })).status).toBe(410);
    expect((await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'my-own-long-password' })).status).toBe(200);
  });

  it('refuses an expired link and keeps only the latest one', async () => {
    const uid = (await ctx.db.query(`SELECT id FROM users WHERE email='admin@navirack.test'`)).rows[0].id;
    const first = tokenOf((await createPasswordLink(ctx.db, ORIGIN, uid, 'setup')).url);
    const second = tokenOf((await createPasswordLink(ctx.db, ORIGIN, uid, 'setup')).url);
    expect((await call('POST', '/api/auth/password-link/check', { token: first })).status).toBe(410);
    await ctx.db.query(`UPDATE password_links SET expires_at = now() - interval '1 minute' WHERE user_id=$1`, [uid]);
    expect((await call('POST', '/api/auth/password-link/check', { token: second })).status).toBe(410);
  });

  it('sends invited users a working link instead of a placeholder', async () => {
    const admin = await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'my-own-long-password' });
    const cookie = (Array.isArray(admin.cookie) ? admin.cookie : [admin.cookie]).map((c: string) => c.split(';')[0]).join('; ');
    const plan = (await call('GET', '/api/plans', undefined, cookie)).body[0];
    const c = await call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } }, cookie);
    expect(c.status).toBe(200);
    const mail = (await ctx.db.query(`SELECT body FROM mail_outbox WHERE to_address='ama@atelier.test' AND template='account.invitation'`)).rows[0];
    const url = /https:\/\/panel\.test\/set-password#[\w-]+/.exec(mail.body)?.[0];
    expect(url).toBeTruthy();
    expect((await call('POST', '/api/auth/password-link/check', { token: tokenOf(url!) })).body.purpose).toBe('invitation');
  });
});
