import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { HostAgent } from './agent-host.js';
import { LogMailer } from './services/mail.js';
import { activeTransfers, takeTransferSlot } from './lib/transfers.js';

let app: any, ctx: any, token = '', serverId = 0, stop = false;
const big = Buffer.alloc(6 * 1024 * 1024, 7);

async function readAll(r: Readable) { const parts: Buffer[] = []; for await (const c of r) parts.push(c as Buffer); return Buffer.concat(parts); }

/** A joined agent that streams: answers "stream" calls by posting bytes to the ticket URL. */
function streamingAgent(features: string[]) {
  const auth = { authorization: `Bearer ${token}` };
  (async () => {
    while (!stop) {
      const r = await app.inject({ method: 'POST', url: '/api/agent/poll', payload: { version: 'test', features }, headers: auth });
      if (r.statusCode !== 200) { await new Promise((x) => setTimeout(x, 30)); continue; }
      for (const c of JSON.parse(r.body).calls) {
        (async () => {
          let out: any = { id: c.id, ok: true, result: { sent: true } };
          if (c.method === 'stream') {
            const missing = c.args.args.path === '/missing';
            const res = await app.inject({ method: 'POST', url: `/api/agent/stream/${c.args.ticket}`,
              headers: { ...auth, 'content-type': 'application/octet-stream', ...(missing ? { 'x-stream-error': 'no such file' } : {}) },
              payload: missing ? Buffer.alloc(0) : Readable.from([big.subarray(0, 3_000_000), big.subarray(3_000_000)]) });
            if (res.statusCode !== 200 || missing) out = { id: c.id, ok: false, error: 'not sent' };
          }
          await app.inject({ method: 'POST', url: '/api/agent/result', payload: out, headers: auth });
        })();
      }
    }
  })();
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const r = await app.inject({ method: 'POST', url: '/api/servers', payload: { name: 'VPS 2', orchestrator_ref: 'fake-2' }, headers: { cookie } });
  token = r.json().join.token; serverId = r.json().server.id;
});
afterAll(async () => { stop = true; await new Promise((x) => setTimeout(x, 100)); await app.close(); await ctx.db.close(); });

describe('signed calls', () => {
  it('the join command pins the panel key; each poll answer is signed for that server only', async () => {
    const { verify, createPublicKey, createHash } = await import('node:crypto');
    const id = await app.inject({ method: 'GET', url: '/api/agent/identity', headers: { authorization: `Bearer ${token}` } });
    const pub = id.json().publicKey as string;
    expect(pub).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await app.inject({ method: 'GET', url: '/api/agent/identity' })).statusCode).toBe(401);
    const polled = app.inject({ method: 'POST', url: '/api/agent/poll', payload: { version: 't' }, headers: { authorization: `Bearer ${token}` } });
    for (let i = 0; i < 100 && !ctx.hub.online(serverId); i++) await new Promise((x) => setTimeout(x, 10));
    ctx.hub.call(serverId, 'VPS 2', 'usage', { envSlug: 'x' }, 2000).catch(() => {});
    const r = (await polled).json();
    expect(r.calls).toHaveLength(1);
    const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pub, 'base64url')]), format: 'der', type: 'spki' });
    expect(verify(null, Buffer.from(r.signed), key, Buffer.from(r.sig, 'base64url'))).toBe(true);
    const env = JSON.parse(r.signed);
    expect(env.to).toBe(createHash('sha256').update(token).digest('hex'));
    expect(Math.abs(Date.now() - env.at)).toBeLessThan(60_000);
    expect(env.calls).toEqual(r.calls);
  });
});

describe('streamed transfers', () => {
  it('an agent without the stream feature gets no ticket: the caller falls back to a plain call', async () => {
    ctx.hub.setFeatures(serverId, undefined);
    await expect(ctx.hub.call(serverId, 'VPS', 'importDatabase', {}, 1000)).rejects.toThrow('VPS');
    expect(await ctx.hub.openStream(serverId, 'VPS 2', 'fsRead', { envSlug: 'x', path: '/a' })).toBeNull();
  });

  it('a joined agent posts the bytes to its ticket and they are passed on as they arrive', async () => {
    streamingAgent(['stream']);
    for (let i = 0; i < 100 && !(ctx.hub as any).features.get(serverId)?.has('stream'); i++) await new Promise((x) => setTimeout(x, 20));
    const s = await ctx.hub.openStream(serverId, 'VPS 2', 'fsRead', { envSlug: 'x', path: '/big.bin' });
    expect(s).not.toBeNull();
    const got = await readAll(s);
    expect(got.length).toBe(big.length);
    expect(got.equals(big)).toBe(true);
  });

  it('an error from the agent (file missing) rejects the transfer; an unknown ticket is refused', async () => {
    await expect(ctx.hub.openStream(serverId, 'VPS 2', 'fsRead', { envSlug: 'x', path: '/missing' })).rejects.toThrow('no such file');
    const r = await app.inject({ method: 'POST', url: `/api/agent/stream/${'a'.repeat(43)}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, payload: 'x' });
    expect(r.statusCode).toBe(404);
    const bad = await app.inject({ method: 'POST', url: `/api/agent/stream/${'a'.repeat(43)}`, headers: { authorization: 'Bearer nvk_srv_not_a_real_token_at_all', 'content-type': 'application/octet-stream' }, payload: 'x' });
    expect(bad.statusCode).toBe(401);
  });

  it('a client gets a limited number of transfers at once; a finished one gives its slot back', async () => {
    const a = await takeTransferSlot(ctx.db, 4242);
    const b = await takeTransferSlot(ctx.db, 4242);
    await expect(takeTransferSlot(ctx.db, 4242)).rejects.toMatchObject({ status: 429 });
    const s = Readable.from([Buffer.from('x')]);
    a(s); b(); b();
    expect(activeTransfers(4242)).toBe(1);
    await readAll(s);
    await new Promise((x) => setImmediate(x));
    expect(activeTransfers(4242)).toBe(0);
  });

  it('local agent: streams from /v1/stream, falls back to the plain call when the agent predates it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'navirack-sock-'));
    let streams = true;
    const srv = http.createServer((req, res) => {
      let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
        const c = JSON.parse(body);
        if (req.url === '/v1/stream') {
          if (!streams) { res.writeHead(404); return res.end('404 page not found'); }
          if (c.args.path === '/missing') { res.writeHead(422, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'no such file' })); }
          res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(big);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: Buffer.from('old agent').toString('base64') }));
      });
    });
    const sock = join(dir, 'agent.sock');
    await new Promise<void>((r) => srv.listen(sock, r));
    const h = new HostAgent(sock, 'tok');
    expect((await readAll(await h.fsReadStream('x', '/big.bin'))).length).toBe(big.length);
    await expect(h.fsReadStream('x', '/missing')).rejects.toThrow('no such file');
    streams = false;
    expect((await readAll(await h.fsReadStream('x', '/a'))).toString()).toBe('old agent');
    srv.close();
  });
});
