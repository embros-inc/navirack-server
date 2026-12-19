import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: any, ctx: any;
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: 'https://panel.example.ci' } as any, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('browser protections', () => {
  it('every answer refuses framing by other sites and MIME sniffing; HTTPS is remembered', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/health' });
    expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('same-origin');
    expect(r.headers['strict-transport-security']).toContain('max-age=');
  });

  it('API answers carry the panel version (an open page offers to reload after an update), other paths do not', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/health' });
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(r.headers['x-navirack-version']).toBe(health.json().version);
    expect(health.headers['x-navirack-version']).toBeUndefined();
    const denied = await app.inject({ method: 'GET', url: '/api/me' });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers['x-navirack-version']).toBeTruthy();   // errors too: a 503 of the panel itself is not a restart
  });
});
