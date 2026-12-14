import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const orch = new FakeOrchestrator();
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { flushWebhooks, isPrivateAddress } from './services/webhooks.js';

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
const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
let code = 200;
const server = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { received.push({ headers: req.headers, body: b }); res.statusCode = code; res.end(); }); });
let url = '', clientId: number;

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as any).port}/hook`;
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kone.ci', c.body.initialPassword);
});
afterAll(async () => { server.close(); await app.close(); await ctx.db.close(); });

describe('webhooks sortants', () => {
  it('filtered events, HMAC-signed, retried then delivered', async () => {
    const w = await admin.call('POST', '/api/webhooks', { url, events: ['site'] });
    expect(w.status).toBe(200);
    expect(w.body.secret).toMatch(/^whsec_/);
    await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' });
    await admin.call('POST', '/api/announcements', { level: 'info', title: 'Hors filtre' });
    code = 500;
    await flushWebhooks(ctx);
    let d = (await ctx.db.query(`SELECT event, status, attempts FROM webhook_deliveries`)).rows;
    expect(d).toEqual([{ event: 'site.created', status: 'queued', attempts: 1 }]);
    code = 200;
    await ctx.db.query(`UPDATE webhook_deliveries SET next_at=now()`);
    await flushWebhooks(ctx);
    d = (await ctx.db.query(`SELECT status FROM webhook_deliveries`)).rows;
    expect(d[0].status).toBe('sent');
    const last = received.at(-1)!;
    expect(last.headers['x-navirack-event']).toBe('site.created');
    expect(last.headers['x-navirack-signature']).toBe('sha256=' + createHmac('sha256', w.body.secret).update(last.body).digest('hex'));
    expect(JSON.parse(last.body)).toMatchObject({ event: 'site.created', client_id: clientId, details: { name: 'Vitrine' } });
    expect(last.body).not.toContain('"ip"');
  });
  it('a client only sees its own webhooks, cannot target a private address or plain http', async () => {
    expect((await owner.call('GET', '/api/webhooks')).body).toEqual([]);
    expect((await owner.call('POST', '/api/webhooks', { url })).status).toBe(422);
    expect((await owner.call('POST', '/api/webhooks', { url: 'https://127.0.0.1/x' })).status).toBe(422);
    expect(isPrivateAddress('10.1.2.3') && isPrivateAddress('192.168.0.1') && isPrivateAddress('169.254.169.254') && isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    const wid = (await admin.call('GET', '/api/webhooks')).body[0].id;
    expect((await owner.call('DELETE', `/api/webhooks/${wid}`)).status).toBe(404);
  });
});
