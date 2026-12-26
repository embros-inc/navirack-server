import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { HostAgent } from './agent-host.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { spool } from './lib/spool.js';

const dir = mkdtempSync(join(tmpdir(), 'navirack-uploads-test-'));
process.env.UPLOAD_DIR = dir;
const big = Buffer.alloc(5 * 1024 * 1024, 'navirack ');
const sum = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const MB = 1024 * 1024;

let app: any, ctx: any, cookie = '', envId = 0, slug = '', token = '', serverId = 0;
const send = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, payload, headers: { cookie, ...headers } });
const raw = { 'content-type': 'application/octet-stream' };
const uploadUrl = (q: Record<string, string>) => `/api/environments/${envId}/files/upload?${new URLSearchParams(q)}`;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const login = await send('/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  cookie = String(login.headers['set-cookie']).split(';')[0];
  const plan = (await app.inject({ method: 'GET', url: '/api/plans', headers: { cookie } })).json()[0];
  const c = (await send('/api/clients', { name: 'Atelier', plan_id: plan.id })).json();
  const s = (await send('/api/sites', { client_id: c.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files', preset: 'wordpress' })).json();
  envId = s.environment.id; slug = s.environment.slug;
  for (let i = 0; i < 20 && (await workOnce(ctx)) > 0; i++);
  const srv = (await send('/api/servers', { name: 'VPS 2', orchestrator_ref: 'fake-2' })).json();
  token = srv.join.token; serverId = srv.server.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('spool', () => {
  it('works out size, checksum and first bytes, and leaves nothing behind when removed or refused', async () => {
    const f = await spool(Readable.from([big.subarray(0, 10), big.subarray(10)]), 10 * MB);
    expect([f.size, f.sha256, f.head.equals(big.subarray(0, 4096))]).toEqual([big.length, sum(big), true]);
    expect((await f.read()).equals(big)).toBe(true);
    await f.remove();
    await expect(spool(Readable.from([big]), MB)).rejects.toMatchObject({ status: 413 });
    await expect(spool(Readable.from([big]), MB, big.length)).rejects.toMatchObject({ status: 413 });
    await expect(spool(new Readable({ read() { this.push('x'); this.destroy(new Error('cut')); } }), MB)).rejects.toThrow('cut');
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('uploads through the panel', () => {
  it('takes a file as the body of the request, over the former 20 MB limit too', async () => {
    const large = Buffer.alloc(24 * MB, 7);
    const r = await send(uploadUrl({ dir: '/', name: 'big.bin' }), Readable.from([large.subarray(0, 9 * MB), large.subarray(9 * MB)]), raw);
    expect(r.statusCode).toBe(200);
    expect((await ctx.agent.fsRead(slug, '/big.bin')).equals(large)).toBe(true);
    expect((await send(uploadUrl({ dir: '/', name: 'big.bin' }), big, raw)).statusCode).toBe(409);
    expect((await send(uploadUrl({ dir: '/', name: 'big.bin', overwrite: '1' }), big, raw)).statusCode).toBe(200);
    expect((await send(uploadUrl({ dir: '/', name: '../x' }), big, raw)).statusCode).toBe(422);
    expect(readdirSync(dir)).toEqual([]);
  });
  it('follows the limit chosen in the Resources settings', async () => {
    const set = (uploadMaxMb: number) => app.inject({ method: 'PUT', url: '/api/server/resources', payload: { uploadMaxMb }, headers: { cookie } });
    expect((await set(2)).statusCode).toBe(200);
    expect((await send(uploadUrl({ dir: '/', name: 'too-big.bin' }), big, raw)).statusCode).toBe(413);
    expect((await set(1024)).statusCode).toBe(200);
  });
  it('imports a dump sent as the body, refuses what is not one', async () => {
    const url = (q: Record<string, string>) => `/api/environments/${envId}/database/import?${new URLSearchParams({ filename: 'site.sql', ...q })}`;
    expect((await send(url({}), Buffer.from('CREATE TABLE t (a int);'), raw)).statusCode).toBe(422); // production: to confirm
    expect((await send(url({ confirm: 'production' }), Buffer.from('<html>'), raw)).statusCode).toBe(422);
    expect((await send(url({ confirm: 'production' }), Buffer.from('CREATE TABLE t (a int);'), raw)).statusCode).toBe(200);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('from the panel to the agent', () => {
  /** An agent on a socket: with uploads (true) or from before them (false). */
  async function agentOn(uploads: boolean, answer: unknown = { ok: true }) {
    const got: { path: string; head?: any; body: Buffer }[] = [];
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const head = req.headers['x-navirack-call'];
      got.push({ path: req.url!, body: Buffer.concat(chunks), ...(head ? { head: JSON.parse(Buffer.from(String(head), 'base64url').toString()) } : {}) });
      res.end(JSON.stringify(answer));
    });
    srv.on('checkContinue', (req, res) => { if (uploads) { res.writeContinue(); srv.emit('request', req, res); } else { res.statusCode = 404; res.end('404 page not found'); } });
    const sock = join(mkdtempSync(join(tmpdir(), 'nv-sock-')), 'a.sock');
    await new Promise<void>((r) => srv.listen(sock, r));
    return { got, agent: new HostAgent(sock, 'x'), close: () => new Promise((r) => { setTimeout(() => srv.close(r), 50); }) };
  }
  it('sends raw bytes with their size and checksum, and reports what the agent refuses', async () => {
    const f = await spool(Readable.from([big]), 10 * MB);
    const a = await agentOn(true);
    await a.agent.fsWriteFile('acme', '/big.bin', f);
    expect(a.got[0]).toMatchObject({ path: '/v1/upload', head: { method: 'fsWrite', args: { envSlug: 'acme', path: '/big.bin', size: big.length, sha256: sum(big) } } });
    expect(a.got[0].body.equals(big)).toBe(true);
    await a.close();
    const b = await agentOn(true, { ok: false, error: 'no such folder' });
    await expect(b.agent.importDatabaseFile('db', f, { user: 'u', password: 'p' })).rejects.toThrow('no such folder');
    await b.close(); await f.remove();
  });
  it('falls back to the plain call with an agent from before uploads', async () => {
    const f = await spool(Readable.from([big]), 10 * MB);
    const a = await agentOn(false);
    await a.agent.fsWriteFile('acme', '/big.bin', f);
    expect(a.got.map((g) => g.path)).toEqual(['/v1/call']);
    expect(Buffer.from(JSON.parse(a.got[0].body.toString()).args.data, 'base64').equals(big)).toBe(true);
    await a.close(); await f.remove();
  });
  it('a joined agent fetches the bytes with a ticket, once, and only its own', async () => {
    const auth = { authorization: `Bearer ${token}` };
    const poll = async (features: string[]) => (await app.inject({ method: 'POST', url: '/api/agent/poll', payload: { version: 'test', features }, headers: auth })).json().calls;
    const f = await spool(Readable.from([big]), 10 * MB);
    const waiting = poll(['stream', 'upload']);
    await new Promise((r) => setTimeout(r, 50));
    const done = ctx.hub.upload(serverId, 'VPS 2', 'fsWrite', { envSlug: 'acme', path: '/x' }, f, 10_000);
    const [call] = await waiting;
    expect(call).toMatchObject({ method: 'upload', args: { method: 'fsWrite', args: { path: '/x', size: big.length, sha256: sum(big) } } });
    const url = `/api/agent/upload/${call.args.ticket}`;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect(ctx.hub.takeUpload(serverId + 1, call.args.ticket)).toBeNull();
    const r = await app.inject({ method: 'GET', url, headers: auth });
    expect(r.rawPayload.equals(big)).toBe(true);
    expect((await app.inject({ method: 'GET', url, headers: auth })).statusCode).toBe(404);
    await app.inject({ method: 'POST', url: '/api/agent/result', payload: { id: call.id, ok: true }, headers: auth });
    expect(await done).toBe(true);
    ctx.hub.setFeatures(serverId, ['stream']);
    expect(await ctx.hub.upload(serverId, 'VPS 2', 'fsWrite', {}, f, 1000)).toBe(false);
    await f.remove();
  });
});
