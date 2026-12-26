import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { loadSsh2 } from './lib/ssh2.js';
import { generateSshKeyPair } from './lib/sshkeys.js';
import { hostKeyFingerprint } from './services/server-install.js';

let app: any, ctx: any, cookie = '', serverId = 0, sshd: any, port = 0, hostFp = '';
const scripts: { user: string; command: string; stdin: string }[] = [];
let exitCode = 0;
let clientKey: any, otherKey: any;

const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const waitDone = async () => {
  for (let i = 0; i < 200; i++) {
    const s = (await ctx.db.query(`SELECT * FROM servers WHERE id=$1`, [serverId])).rows[0];
    if (s.install_status !== 'running') return s;
    await new Promise((x) => setTimeout(x, 25));
  }
  throw new Error('still running');
};

beforeAll(async () => {
  const ssh2: any = await loadSsh2();
  // Not ssh2's own generator: it writes an unreadable key now and then (lib/sshkeys.ts).
  const newKey = async () => { const k = await generateSshKeyPair('test'); return { public: k.publicKey, private: k.privateKey }; };
  const hostKey = await newKey();
  clientKey = await newKey();
  otherKey = await newKey();
  const allowed = ssh2.utils.parseKey(clientKey.public);
  hostFp = hostKeyFingerprint(ssh2.utils.parseKey(hostKey.private).getPublicSSH());
  sshd = new ssh2.Server({ hostKeys: [hostKey.private] }, (client: any) => {
    let user = '';
    client.on('authentication', (ctx2: any) => {
      user = ctx2.username;
      if (ctx2.method === 'publickey' && ctx2.key.algo === allowed.type && Buffer.compare(ctx2.key.data, allowed.getPublicSSH()) === 0) {
        if (ctx2.signature && !allowed.verify(ctx2.blob, ctx2.signature, ctx2.hashAlgo)) return ctx2.reject();
        return ctx2.accept();
      }
      ctx2.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', (accept: any) => accept().on('exec', (acc: any, _rej: any, info: any) => {
      const ch = acc(); let stdin = '';
      ch.on('data', (d: Buffer) => (stdin += d));
      ch.on('end', () => { scripts.push({ user, command: info.command, stdin }); ch.write('Docker OK\nAgent started\n'); ch.exit(exitCode); ch.end(); });
    })));
    client.on('error', () => {});
  });
  await new Promise<void>((r) => sshd.listen(0, '127.0.0.1', () => { port = sshd.address().port; r(); }));

  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@navirack.test', password: 'admin-password-123' } });
  cookie = String(login.headers['set-cookie']).split(';')[0];
  serverId = (await call('POST', '/api/servers', { name: 'VPS SSH' })).body.server.id;
});
afterAll(async () => { sshd?.close(); await app.close(); await ctx.db.close(); });

describe('install a secondary server over SSH', () => {
  it('connects with the key, sends the script on stdin (token never on a command line), records the outcome; the key is not kept', async () => {
    const r = await call('POST', `/api/servers/${serverId}/install`, { host: '127.0.0.1', port, username: 'root', private_key: clientKey.private, host_key_sha256: hostFp });
    expect(r.status).toBe(200);
    const s = await waitDone();
    expect(s.install_status).toBe('succeeded');
    expect(s.install_log).toContain('Agent started');
    expect(s.install_host_key).toBe(hostFp);
    const sent = scripts.at(-1)!;
    expect(sent.command).toBe('sh -s');
    const token = /NAVIRACK_JOIN_TOKEN='(nvk_srv_[A-Za-z0-9_-]+)'/.exec(sent.stdin)![1];
    expect(createHash('sha256').update(token).digest('hex')).toBe(s.agent_token_hash);
    expect(sent.stdin).toMatch(/--panel-key '[A-Za-z0-9_-]{43}'/);
    expect(sent.stdin).toContain('/api/agent/install.sh');
    expect(sent.stdin).toContain('--install-docker');
    const keyBody = clientKey.private.split('\n')[1];
    for (const table of ['servers', 'audit_events']) {
      expect(JSON.stringify((await ctx.db.query(`SELECT * FROM ${table}`)).rows)).not.toContain(keyBody);
    }
    const audit = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'server.install%'`)).rows.map((x: any) => x.action);
    expect(audit).toEqual(expect.arrayContaining(['server.install_started', 'server.installed']));
  });

  it('a non-root user goes through sudo -n; a failing script is reported as failed', async () => {
    exitCode = 3;
    expect((await call('POST', `/api/servers/${serverId}/install`, { host: '127.0.0.1', port, username: 'deploy', private_key: clientKey.private, install_docker: false })).status).toBe(200);
    const s = await waitDone();
    expect(s.install_status).toBe('failed');
    expect(s.install_log).toContain('3');
    expect(scripts.at(-1)!.command).toBe('sudo -n sh -s');
    expect(scripts.at(-1)!.stdin).not.toContain('--install-docker');
    exitCode = 0;
  });

  it('refuses an unexpected server key, a wrong key, bad input and the main server', async () => {
    const n = scripts.length;
    await call('POST', `/api/servers/${serverId}/install`, { host: '127.0.0.1', port, private_key: clientKey.private, host_key_sha256: 'SHA256:' + 'A'.repeat(43) });
    let s = await waitDone();
    expect(s.install_status).toBe('failed');
    expect(s.install_log).toMatch(/key|clé/i);
    await call('POST', `/api/servers/${serverId}/install`, { host: '127.0.0.1', port, private_key: otherKey.private });
    s = await waitDone();
    expect(s.install_status).toBe('failed');
    expect(scripts.length).toBe(n);
    expect((await call('POST', `/api/servers/${serverId}/install`, { host: '127.0.0.1;rm -rf /', port, private_key: clientKey.private })).status).toBe(422);
    expect((await call('POST', `/api/servers/${serverId}/install`, { host: '127.0.0.1', port, private_key: 'x'.repeat(100) })).status).toBe(422);
    const local = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
    expect((await call('POST', `/api/servers/${local}/install`, { host: '127.0.0.1', port, private_key: clientKey.private })).status).toBe(422);
  });

  it('the agent fetches the installation script with its token', async () => {
    const tok = 'nvk_srv_' + 'z'.repeat(30);
    await ctx.db.query(`UPDATE servers SET agent_token_hash=$2 WHERE id=$1`, [serverId, createHash('sha256').update(tok).digest('hex')]);
    const r = await app.inject({ method: 'GET', url: '/api/agent/install.sh', headers: { authorization: `Bearer ${tok}` } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('--join');
    expect((await app.inject({ method: 'GET', url: '/api/agent/install.sh' })).statusCode).toBe(401);
  });
});
