import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import WebSocket from 'ws';

let app: any, ctx: any, base = '', envId: number, clientId: number;
const HOOK = { 'x-gsm-hook-secret': 'dev-hook-secret' };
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
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  admin = await login('admin@gsm.test', 'admin-password-123');
  const plan = (await api(admin, 'GET', '/api/plans')).body[0];
  const c = await api(admin, 'POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  clientId = c.body.client.id;
  owner = await login('awa@kone.ci', c.body.initialPassword);
  envId = (await api(owner, 'POST', '/api/sites', { client_id: clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  for (let i = 0; i < 20 && (await workOnce(ctx)) > 0; i++);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('clés SSH générées pour les comptes', () => {
  it('paire ed25519 : clé privée montrée une fois, jamais stockée ; connexion par clé, mot de passe refusé', async () => {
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
  it('session : clé jetable, SSH jusqu\'à la passerelle, commandes, fermeture journalisée', async () => {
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
  it('refus : autre utilisateur, autre site d\'origine, délai de connexion dépassé, fonctionnalité retirée', async () => {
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
  it('passerelle réelle (ContainerSSH) : clé vérifiée par le panneau, session ouverte une seule fois par la configuration', async () => {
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
