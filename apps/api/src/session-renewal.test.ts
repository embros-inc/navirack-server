import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: Awaited<ReturnType<typeof buildApp>>['app'];
let ctx: Awaited<ReturnType<typeof buildApp>>['ctx'];
let cookie = '';

const expiresIn = async () => Number((await ctx.db.query(`SELECT extract(epoch FROM expires_at - now()) AS s FROM sessions`)).rows[0].s);
const me = () => app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' } });
  cookie = String(r.headers['set-cookie']).split(';')[0];
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('session in use', () => {
  const ttl = () => ctx.cfg.sessionTtlHours * 3600;

  it('is left alone while more than half of its lifetime remains', async () => {
    const r = await me();
    expect(r.statusCode).toBe(200);
    expect(r.headers['set-cookie']).toBeUndefined();
  });

  it('is pushed back to a full lifetime past half of it, with a fresh cookie', async () => {
    await ctx.db.query(`UPDATE sessions SET expires_at = now() + interval '10 minutes'`);
    const r = await me();
    expect(r.statusCode).toBe(200);
    expect(String(r.headers['set-cookie'])).toContain(`Max-Age=${ttl()}`);
    expect(await expiresIn()).toBeGreaterThan(ttl() - 60);
  });

  it('is never revived once expired', async () => {
    await ctx.db.query(`UPDATE sessions SET expires_at = now() - interval '1 minute'`);
    expect((await me()).statusCode).toBe(401);
    expect(await expiresIn()).toBeLessThan(0);
  });
});
