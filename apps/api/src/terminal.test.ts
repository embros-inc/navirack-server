import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import WebSocket from 'ws';
import { createSession } from './services/auth.js';
import { CHECK, recordEnd, stillAllowedCheck } from './services/agent-terminal.js';

let app: any, ctx: any, base = '', envId: number, clientId: number;
const HOOK = { 'x-navirack-hook-secret': 'dev-hook-secret' };
async function login(email: string, password: string) {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie')!]).map((c) => c.split(';')[0]).join('; ');
}
const api = async (cookie: string, method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), origin: base }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
let admin = '', owner = '';

/** Opens the terminal socket and resolves with everything received until `until` appears (or the socket closes). */
function term(cookie: string, sid: string, script: string[], until: RegExp, origin = base) {
  return new Promise<{ out: string; closeCode: number | null; error?: string }>((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/terminal/${sid}`, { headers: { cookie, origin } });
    let out = '', error: string | undefined, step = 0;
    const next = () => { if (step < script.length) ws.send(JSON.stringify({ t: 'd', d: script[step++] })); };
    ws.on('message', (m: Buffer, bin: boolean) => {
      const s = m.toString();
      if (!bin && s.startsWith('{')) { const j = JSON.parse(s); if (j.t === 'ready') { ws.send(JSON.stringify({ t: 'r', c: 120, r: 30 })); setTimeout(next, 50); } if (j.t === 'error') error = j.message; return; }
      out += s;
      if (/\$ $/.test(out)) setTimeout(next, 20);
      if (until.test(out)) { ws.close(); }
    });
    ws.on('close', (code) => resolve({ out, closeCode: code, error }));
    setTimeout(() => { ws.terminate(); resolve({ out, closeCode: null, error }); }, 8000);
  });
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, terminalDemo: true }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  admin = await login('admin@navirack.test', 'admin-password-123');
  const plan = (await api(admin, 'GET', '/api/plans')).body[0];
  const c = await api(admin, 'POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  clientId = c.body.client.id;
  owner = await login('awa@kone.ci', c.body.initialPassword);
  envId = (await api(owner, 'POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  for (let i = 0; i < 20 && (await workOnce(ctx)) > 0; i++);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('SSH keys generated for accounts', () => {
  it('ed25519 pair: private key shown once, never stored; key login, password rejected', async () => {
    const r = await api(owner, 'POST', `/api/environments/${envId}/access`, { kind: 'ssh', generate_key: true });
    expect(r.status).toBe(200);
    expect(r.body.private_key).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(r.body.password).toBeNull();
    expect(r.body.fingerprint).toMatch(/^SHA256:/);
    expect(r.body.connection.command).toContain(`-i ~/.ssh/${r.body.account.username}`);
    const raw = JSON.stringify((await ctx.db.query('SELECT * FROM access_accounts')).rows);
    expect(raw).not.toContain('PRIVATE KEY');
    const pub = r.body.account.public_keys[0];
    const ok = await fetch(`${base}/hooks/containerssh/pubkey`, { method: 'POST', headers: { ...HOOK, 'content-type': 'application/json' }, body: JSON.stringify({ username: r.body.account.username, publicKey: pub }) });
    expect((await ok.json()).success).toBe(true);
    const pw = await fetch(`${base}/hooks/containerssh/password`, { method: 'POST', headers: { ...HOOK, 'content-type': 'application/json' }, body: JSON.stringify({ username: r.body.account.username, passwordBase64: Buffer.from('x').toString('base64') }) });
    expect((await pw.json()).success).toBe(false);
  });
});

describe('terminal web', () => {
  it('session: disposable key, SSH to the gateway, commands, audited close', async () => {
    const s = await api(owner, 'POST', `/api/environments/${envId}/terminal`);
    expect(s.status).toBe(200);
    expect((await ctx.db.query('SELECT public_key FROM terminal_sessions WHERE id=$1', [s.body.id])).rows[0].public_key).toMatch(/^ssh-ed25519 /);
    const r = await term(owner, s.body.id, ['pwd\r', 'exit\r'], /déconnexion/);
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('Connexion par clé ed25519 jetable');
    expect(r.out).toContain('/workspace');
    await new Promise((x) => setTimeout(x, 300));
    const row = (await ctx.db.query('SELECT status, bytes_in, bytes_out FROM terminal_sessions WHERE id=$1', [s.body.id])).rows[0];
    expect(row.status).toBe('closed');
    expect(Number(row.bytes_in)).toBeGreaterThan(0);
    const ev = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'terminal.%' ORDER BY id`)).rows.map((x: any) => x.action);
    expect(ev).toEqual(['terminal.opened', 'terminal.closed']);
    // single use
    const again = await term(owner, s.body.id, [], /never/);
    expect(again.error).toContain('déjà utilisée');
  });
  it('rejected: another user, another origin site, connection timeout exceeded, feature removed', async () => {
    const s1 = await api(owner, 'POST', `/api/environments/${envId}/terminal`);
    expect((await term(admin, s1.body.id, [], /never/)).error).toContain('inconnue');
    const s2 = await api(owner, 'POST', `/api/environments/${envId}/terminal`);
    expect((await term(owner, s2.body.id, [], /never/, 'https://pirate.example')).error).toBe('Origine refusée');
    await ctx.db.query(`UPDATE terminal_sessions SET status='closed' WHERE status='pending'`);
    const s3 = await api(owner, 'POST', `/api/environments/${envId}/terminal`);
    await ctx.db.query(`UPDATE terminal_sessions SET created_at = now() - interval '2 minutes' WHERE id=$1`, [s3.body.id]);
    const late = await term(owner, s3.body.id, [], /never/);
    expect(late.out).not.toContain('/workspace');
    const plan = (await api(admin, 'GET', '/api/plans')).body[0];
    await ctx.db.query(`UPDATE plans SET disabled_features='{ssh}' WHERE id=$1`, [plan.id]);
    expect((await api(owner, 'POST', `/api/environments/${envId}/terminal`)).status).toBe(403);
    await ctx.db.query(`UPDATE plans SET disabled_features='{}' WHERE id=$1`, [plan.id]);
  });
  it('real gateway (ContainerSSH): key checked by the panel, session opened only once by the configuration', async () => {
    const s = await api(owner, 'POST', `/api/environments/${envId}/terminal`);
    const pub = (await ctx.db.query('SELECT public_key FROM terminal_sessions WHERE id=$1', [s.body.id])).rows[0].public_key;
    const post = (path: string, body: unknown) => fetch(`${base}/hooks${path}`, { method: 'POST', headers: { ...HOOK, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await (await post('/containerssh/pubkey', { username: `t-${s.body.id}`, publicKey: pub })).json()).success).toBe(true);
    expect((await (await post('/containerssh/pubkey', { username: `t-${s.body.id}`, publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther' })).json()).success).toBe(false);
    expect((await (await post('/containerssh/password', { username: `t-${s.body.id}`, passwordBase64: 'eA==' })).json()).success).toBe(false);
    const cfg = await post('/containerssh/config', { username: `t-${s.body.id}` });
    expect((await cfg.json()).config.docker.execution.host.binds[0]).toMatch(/:\/workspace$/);
    expect((await post('/containerssh/config', { username: `t-${s.body.id}` })).status).toBe(404);
  });
});

describe('terminal without an SSH gateway (every installed server)', () => {
  let app2: any, ctx2: any, b2 = '', agent: FakeAgent, own = '', env2 = 0, cid = 0;
  const call = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(b2 + url, { method, headers: { cookie: own, ...(body ? { 'content-type': 'application/json' } : {}), origin: b2 }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const open = (sid: string, lines: string[]) => new Promise<{ out: string; error?: string }>((resolve) => {
    const ws = new WebSocket(`${b2.replace('http', 'ws')}/api/terminal/${sid}`, { headers: { cookie: own, origin: b2 } });
    let out = '', error: string | undefined, step = 0;
    ws.on('message', (m: Buffer, bin: boolean) => {
      const s = m.toString();
      if (!bin && s.startsWith('{')) { const j = JSON.parse(s); if (j.t === 'error') error = j.message; return; }
      out += s;
      if (/[$#] $/.test(out) && step < lines.length) ws.send(JSON.stringify({ t: 'd', d: lines[step++] }));
    });
    ws.on('close', () => resolve({ out, error }));
  });
  beforeAll(async () => {
    agent = new FakeAgent();
    ({ app: app2, ctx: ctx2 } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', sshHost: '' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
    await app2.listen({ port: 0, host: '127.0.0.1' });
    b2 = `http://127.0.0.1:${app2.server.address().port}`;
    await seed(ctx2.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
    const signIn = async (email: string, password: string) => {
      const r = await fetch(`${b2}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
      return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    };
    own = await signIn('admin@navirack.test', 'admin-password-123');
    const plan = (await call('GET', '/api/plans')).body[0];
    const c = (await call('POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } })).body;
    cid = c.client.id;
    own = await signIn('awa@kone.ci', c.initialPassword);
    env2 = (await call('POST', '/api/sites', { client_id: cid, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
    for (let i = 0; i < 20 && (await workOnce(ctx2)) > 0; i++);
  });
  afterAll(async () => { await app2.close(); await ctx2.db.close(); });

  it('opens through the agent, once, and is logged', async () => {
    const s = await call('POST', `/api/environments/${env2}/terminal`);
    expect(s.status).toBe(200);
    const r = await open(s.body.id, ['php -v\r', 'exit\r']);
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('php -v');
    const slug = (await ctx2.db.query('SELECT slug FROM environments WHERE id=$1', [env2])).rows[0].slug;
    expect(agent.siteTerms).toEqual([{ envSlug: slug, wordpress: false, static: false }]);
    const row = (await ctx2.db.query('SELECT status, bytes_out FROM terminal_sessions WHERE id=$1', [s.body.id])).rows[0];
    expect(row.status).toBe('closed');
    expect(Number(row.bytes_out)).toBeGreaterThan(0);
    expect((await open(s.body.id, [])).error).toContain('déjà utilisée');
    expect(agent.siteTerms.length).toBe(1);
    // The gateway's webhook knows nothing of these sessions, which have no key.
    const p = await call('POST', `/api/environments/${env2}/terminal`);
    const hook = await fetch(`${b2}/hooks/containerssh/pubkey`, { method: 'POST', headers: { ...HOOK, 'content-type': 'application/json' }, body: JSON.stringify({ username: `t-${p.body.id}`, publicKey: '' }) });
    expect((await hook.json()).success).toBe(false);
    await ctx2.db.query(`UPDATE terminal_sessions SET created_at = now() - interval '2 minutes' WHERE id=$1`, [p.body.id]);
    expect((await open(p.body.id, [])).error).toContain('expirée');
  });
  it('permission withdrawn between the request and the connection: nothing opens', async () => {
    const before = agent.siteTerms.length;
    const s = await call('POST', `/api/environments/${env2}/terminal`);
    await ctx2.db.query(`UPDATE users SET client_role='collaborator' WHERE email='awa@kone.ci'`);
    expect((await open(s.body.id, [])).error).toBeTruthy();
    expect(agent.siteTerms.length).toBe(before);
    await ctx2.db.query(`UPDATE users SET client_role='owner' WHERE email='awa@kone.ci'`);
  });
  it('the agent refuses or is too old: said in plain words, session closed', async () => {
    const real = agent.termCall.bind(agent);
    agent.termCall = async (m: string, a: any) => { if (m === 'termOpenSite') throw new Error('unknown method termOpenSite'); return real(m, a); };
    const s = await call('POST', `/api/environments/${env2}/terminal`);
    expect((await open(s.body.id, [])).error).toMatch(/trop ancien/);
    expect((await ctx2.db.query('SELECT status FROM terminal_sessions WHERE id=$1', [s.body.id])).rows[0].status).toBe('closed');
    agent.termCall = real;
  });
  /** Opens a terminal and keeps it open; closed resolves with the error shown, if any. */
  const hold = (sid: string, headers: Record<string, string> = { cookie: own }) => {
    let ready!: () => void, error: string | undefined;
    const ws = new WebSocket(`${b2.replace('http', 'ws')}/api/terminal/${sid}`, { headers: { ...headers, origin: b2 } });
    const isReady = new Promise<void>((r) => { ready = r; });
    const closed = new Promise<string | undefined>((r) => ws.on('close', () => r(error)));
    ws.on('message', (m: Buffer, bin: boolean) => {
      if (bin) return;
      const j = JSON.parse(m.toString());
      if (j.t === 'error') error = j.message; else if (j.t === 'ready') ready();
    });
    return { ws, ready: isReady, closed, first: Promise.race([isReady.then(() => 'ready'), closed.then((e) => e ?? 'closed')]) };
  };
  const ask = async () => { const r = await call('POST', `/api/environments/${env2}/terminal`); expect(r.status).toBe(200); return r.body.id as string; };
  const session = async (readOnly: boolean) => {
    const idOf = async (email: string) => (await ctx2.db.query(`SELECT id FROM users WHERE email=$1`, [email])).rows[0].id;
    const token = await createSession(ctx2.db, await idOf('awa@kone.ci'), null, 1, readOnly ? await idOf('admin@navirack.test') : null, readOnly ? { reason: 'help', readOnly } : undefined);
    return `navirack_session=${token}`;
  };

  it('neither an API token nor a read-only support session gets a terminal, and pending ids are not listed', async () => {
    const before = agent.siteTerms.length;
    const sid = await ask();
    const list = (await call('GET', `/api/environments/${env2}/terminal/sessions`)).body;
    expect(list.find((x: any) => x.status === 'pending').id).toBeNull();
    expect(JSON.stringify(list)).not.toContain(sid);
    const token = (await call('POST', '/api/me/tokens', { name: 'ci', read_only: false })).body.token;
    expect(token).toBeTruthy();
    expect((await fetch(`${b2}/api/environments/${env2}/terminal`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    expect(await hold(sid, { authorization: `Bearer ${token}` }).first).not.toBe('ready');
    expect(await hold(sid, { cookie: await session(true) }).first).toContain('lecture seule');
    expect(agent.siteTerms.length).toBe(before);
    await ctx2.db.query(`UPDATE terminal_sessions SET status='closed'`);
  });
  it('suspended customer or plan without terminal: refused when asked and when it opens', async () => {
    const before = agent.siteTerms.length;
    const s1 = await ask(), s2 = await ask();
    await ctx2.db.query(`UPDATE clients SET status='suspended' WHERE id=$1`, [cid]);
    expect((await call('POST', `/api/environments/${env2}/terminal`)).status).toBe(403);
    expect(await hold(s1).first).toContain('suspendu');
    await ctx2.db.query(`UPDATE clients SET status='active' WHERE id=$1`, [cid]);
    await ctx2.db.query(`UPDATE plans SET disabled_features='{ssh}'`);
    expect(await hold(s2).first).not.toBe('ready');
    await ctx2.db.query(`UPDATE plans SET disabled_features='{}'`);
    expect(agent.siteTerms.length).toBe(before);
  });
  it('signing out, or losing the permission, closes the open terminal', async () => {
    const usual = CHECK.ms; CHECK.ms = 50;
    try {
      const mine = own;
      own = await session(false);
      const out = hold(await ask()); await out.ready;
      await call('POST', '/api/auth/logout', {});
      own = mine;
      expect(await out.closed).toBeTruthy();
      const demoted = hold(await ask()); await demoted.ready;
      await ctx2.db.query(`UPDATE users SET client_role='collaborator' WHERE email='awa@kone.ci'`);
      expect(await demoted.closed).toBeTruthy();
    } finally { CHECK.ms = usual; await ctx2.db.query(`UPDATE users SET client_role='owner' WHERE email='awa@kone.ci'`); }
  });
  it('a terminal whose rights can no longer be checked is closed', async () => {
    const said: string[] = [];
    const check = stillAllowedCheck(async () => { throw new Error('database down'); }, (r) => said.push(r));
    await check(); await check(); expect(said).toEqual([]);
    await check(); expect(said).toHaveLength(1);
  });
  it('the end of a terminal is recorded later when the database is down at that moment', async () => {
    let tries = 0;
    await recordEnd('x', async () => { if (++tries < 3) throw new Error('database down'); }, [10, 10, 10]);
    await new Promise((r) => setTimeout(r, 150));
    expect(tries).toBe(3);
  });
  it('one customer never takes every terminal of the server', async () => {
    await ctx2.db.query(`UPDATE terminal_sessions SET status='closed'`);
    process.env.TERMINAL_MAX_PER_CUSTOMER = '1';
    try { await ask(); expect((await call('POST', `/api/environments/${env2}/terminal`)).status).toBe(429); } finally { delete process.env.TERMINAL_MAX_PER_CUSTOMER; }
    // Never used in time: it no longer takes a place.
    await ctx2.db.query(`UPDATE terminal_sessions SET created_at = now() - interval '2 minutes' WHERE status='pending'`);
    const sid = await ask();
    const hook = await fetch(`${b2}/hooks/containerssh/config`, { method: 'POST', headers: { ...HOOK, 'content-type': 'application/json' }, body: JSON.stringify({ username: `t-${sid}` }) });
    expect(hook.status).toBe(404);
  });
  it('files are handed over only for a static site made by Navirack, never for a customer image', async () => {
    const id2 = (await call('POST', '/api/sites', { client_id: cid, name: 'Page', runtime_pack: 'static', mode: 'files' })).body.environment.id;
    for (let i = 0; i < 20 && (await workOnce(ctx2)) > 0; i++);
    for (const [mode, expected] of [['pack', true], ['image', false], ['inline', false], ['dockerfile', false]] as const) {
      await ctx2.db.query(`UPDATE terminal_sessions SET status='closed'`);
      await ctx2.db.query(`UPDATE environments SET build_mode=$2 WHERE id=$1`, [id2, mode]);
      const s = await call('POST', `/api/environments/${id2}/terminal`);
      const w = hold(s.body.id); await w.ready; w.ws.close(); await w.closed;
      expect(agent.siteTerms.at(-1)!.static).toBe(expected);
    }
  });
  it('no SSH account is offered or created, SFTP ones are', async () => {
    expect((await call('GET', '/api/me')).body).toMatchObject({ siteSsh: false, aiExplain: false });
    expect((await call('GET', `/api/environments/${env2}/access`)).body.hosts.ssh).toBe('');
    const r = await call('POST', `/api/environments/${env2}/access`, { kind: 'ssh', generate_key: true });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('SFTP');
    expect((await call('POST', `/api/environments/${env2}/access`, { kind: 'sftp' })).status).toBe(200);
  });
});
