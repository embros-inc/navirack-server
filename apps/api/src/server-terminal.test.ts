import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: any, ctx: any, base = '', admin = '', owner = '', localId = 0;
const agent = new FakeAgent();
async function login(email: string, password: string) {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie')!]).map((c) => c.split(';')[0]).join('; ');
}
const api = async (cookie: string, method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), origin: base }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
function session(cookie: string, sid: string, lines: string[], origin = base) {
  return new Promise<{ out: string; error?: string }>((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/server-terminal/${sid}`, { headers: { cookie, origin } });
    let out = '', error: string | undefined, step = 0;
    ws.on('message', (m: Buffer, bin: boolean) => {
      const s = m.toString();
      if (!bin && s.startsWith('{')) { const j = JSON.parse(s); if (j.t === 'ready') ws.send(JSON.stringify({ t: 'r', c: 120, r: 40 })); if (j.t === 'error') error = j.message; return; }
      out += s;
      if (/# $/.test(out) && step < lines.length) ws.send(JSON.stringify({ t: 'd', d: lines[step++] }));
    });
    ws.on('close', () => resolve({ out, error }));
    setTimeout(() => { ws.terminate(); resolve({ out, error }); }, 8000);
  });
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  admin = await login('admin@navirack.test', 'admin-password-123');
  const plan = (await api(admin, 'GET', '/api/plans')).body[0];
  const c = await api(admin, 'POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  owner = await login('awa@kone.ci', c.body.initialPassword);
  localId = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('root terminal of a server', () => {
  it('superadmin only; a session runs commands through the agent, is recorded and audited', async () => {
    expect((await api(owner, 'POST', `/api/servers/${localId}/terminal`)).status).toBe(403);
    const r = await api(admin, 'POST', `/api/servers/${localId}/terminal`);
    expect(r.status).toBe(200);
    expect((await session(owner, r.body.id, [])).error).toBeTruthy();
    const s = await session(admin, r.body.id, ['apt update\r', 'exit\r']);
    expect(s.error).toBeUndefined();
    expect(s.out).toContain('apt update');
    expect(s.out).toContain('ok');
    const row = (await ctx.db.query(`SELECT * FROM host_terminal_sessions WHERE id=$1`, [r.body.id])).rows[0];
    expect(row.status).toBe('closed');
    expect(Number(row.bytes_out)).toBeGreaterThan(10);
    expect(gunzipSync(row.transcript).toString()).toContain('apt update');
    const list = (await api(admin, 'GET', `/api/servers/${localId}/terminal/sessions`)).body;
    expect(list[0]).toMatchObject({ id: r.body.id, has_transcript: true, user_name: expect.any(String) });
    const tr = await fetch(`${base}/api/servers/${localId}/terminal/sessions/${r.body.id}/transcript`, { headers: { cookie: admin } });
    expect(await tr.text()).toContain('apt update');
    const actions = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'server.terminal%'`)).rows.map((x: any) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['server.terminal_opened', 'server.terminal_closed', 'server.terminal_transcript_read']));
    // A session is used once.
    expect((await session(admin, r.body.id, [])).error).toBeTruthy();
  });

  it('refuses a foreign origin, and a server whose owner switched the root terminal off', async () => {
    const r = await api(admin, 'POST', `/api/servers/${localId}/terminal`);
    expect((await session(admin, r.body.id, [], 'https://evil.example')).error).toBeTruthy();
    agent.termAllowed = false;
    expect((await api(admin, 'POST', `/api/servers/${localId}/terminal`)).status).toBe(423);
    agent.termAllowed = true;
  });
});
