import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { closeFirstSetup, openFirstSetup, renewFirstSetup } from './services/first-setup.js';
import { forgetRelayCache } from './services/mail-relay.js';

let app: any, ctx: any, id: number;
function visitor(ip = '198.51.100.7') {
  let cookie = '';
  return async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie }, remoteAddress: ip });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
}
const account = { name: 'Awa Koné', email: 'awa@exemple.ci', password: 'une petite phrase' };
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: true }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@panel.exemple.ci', password: 'nobody-knows-this-one' });
  id = (await ctx.db.query(`SELECT id FROM users WHERE email='admin@panel.exemple.ci'`)).rows[0].id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('first connection to a new panel', () => {
  it('is closed on a panel that already runs: nobody can open it from outside', async () => {
    const v = visitor();
    expect((await v('GET', '/api/auth/setup')).body).toEqual({ pending: false });
    expect((await v('POST', '/api/auth/setup/check', { code: 'AAAA-BBBB-CCCC' })).status).toBe(410);
    expect((await v('POST', '/api/auth/setup', { code: 'AAAA-BBBB-CCCC', ...account })).status).toBe(410);
    expect(await renewFirstSetup(ctx.db)).toBeNull();
  });

  it('gives nothing without the code: no address, no account, limited attempts', async () => {
    await openFirstSetup(ctx.db, id);
    const v = visitor('198.51.100.66');
    expect((await v('GET', '/api/auth/setup')).body).toEqual({ pending: true });
    const wrong = await v('POST', '/api/auth/setup/check', { code: 'AAAA-BBBB-CCCC' });
    expect(wrong.status).toBe(401);
    expect(JSON.stringify(wrong.body)).not.toContain('admin@');
    expect((await v('POST', '/api/auth/setup', { code: '', ...account })).status).toBe(401);
    let last = 0;
    for (let i = 0; i < 20; i++) last = (await v('POST', '/api/auth/setup/check', { code: 'AAAA-BBBB-CCCC' })).status;
    expect(last).toBe(429);
    const meta = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='first_setup'`)).rows[0].value;
    expect(meta).toMatch(/"code_hash":"[0-9a-f]{64}"/);
  });

  it('a lost code is replaced, and the former one no longer works', async () => {
    const first = await openFirstSetup(ctx.db, id);
    const second = (await renewFirstSetup(ctx.db))!;
    expect(second).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    const v = visitor();
    expect((await v('POST', '/api/auth/setup/check', { code: first })).status).toBe(401);
    expect((await v('POST', '/api/auth/setup/check', { code: second.toLowerCase().replace(/-/g, ' ') })).body).toEqual({ email: 'admin@panel.exemple.ci' });
  });

  it('a made-up address is not offered as the account of the owner', async () => {
    const code = await openFirstSetup(ctx.db, id, true);
    expect((await visitor()('POST', '/api/auth/setup/check', { code })).body).toEqual({ email: '' });
  });

  it('creates the account without any e-mail, once, and only leaves the second factor to do', async () => {
    const code = await openFirstSetup(ctx.db, id);
    const mails = async () => (await ctx.db.query(`SELECT count(*)::int n FROM mail_outbox`)).rows[0].n;
    const before = await mails();
    const v = visitor(), rival = visitor('198.51.100.8');
    expect((await v('POST', '/api/auth/setup', { code, ...account, password: 'court' })).status).toBe(422);
    // Two people holding the code at the same time: one account.
    const both = await Promise.all([v('POST', '/api/auth/setup', { code, ...account }), rival('POST', '/api/auth/setup', { code, ...account, email: 'autre@exemple.ci' })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 410]);
    const winner = both[0].status === 200 ? v : rival;
    const me = (await winner('GET', '/api/me')).body;
    expect(me).toMatchObject({ id, name: 'Awa Koné', role: 'superadmin', require2fa: true });
    expect((await winner('GET', '/api/sites')).status).toBe(403);
    expect((await winner('POST', '/api/me/2fa/setup')).status).toBe(200);
    expect(await mails()).toBe(before);
    expect((await visitor()('GET', '/api/auth/setup')).body).toEqual({ pending: false });
    expect((await visitor()('POST', '/api/auth/setup/check', { code })).status).toBe(410);
    expect((await ctx.db.query(`SELECT count(*)::int n FROM audit_events WHERE action='auth.first_setup'`)).rows[0].n).toBe(1);
  });

  it('refuses the address of another account', async () => {
    await ctx.db.query(`INSERT INTO users (name, email, password_hash, role) VALUES ('B','pris@exemple.ci','x','technician')`);
    const code = await openFirstSetup(ctx.db, id);
    expect((await visitor()('POST', '/api/auth/setup', { code, ...account, email: 'Pris@exemple.ci' })).status).toBe(409);
    await closeFirstSetup(ctx.db, id + 1000);
    expect((await visitor()('GET', '/api/auth/setup')).body.pending).toBe(true);
    await closeFirstSetup(ctx.db, id);
    expect((await visitor()('GET', '/api/auth/setup')).body.pending).toBe(false);
  });
});

describe('what the owner still has to do', () => {
  it('asks for a way to send e-mail until there is one; owner only', async () => {
    await ctx.db.query(`UPDATE users SET totp_confirmed=TRUE WHERE id=$1`, [id]);
    const { createSession, SESSION_COOKIE } = await import('./services/auth.js');
    const s = await createSession(ctx.db, id, null, 12);
    const get = async () => app.inject({ method: 'GET', url: '/api/server/todo', headers: { cookie: `${SESSION_COOKIE}=${s}` } });
    ctx.cfg.requireStaff2fa = false; ctx.cfg.smtpUrl = undefined; forgetRelayCache();
    // By default the server sends by itself: only an address to send from is missing here (no domain name).
    expect(JSON.parse((await get()).body)).toEqual({ items: ['mail_sender'] });
    process.env.MAIL_DIRECT = 'off'; forgetRelayCache();
    expect(JSON.parse((await get()).body)).toEqual({ items: ['smtp'] });
    delete process.env.MAIL_DIRECT;
    ctx.cfg.smtpUrl = 'smtp://u:p@smtp.exemple.ci:587'; forgetRelayCache();
    expect(JSON.parse((await get()).body)).toEqual({ items: [] });
    expect((await app.inject({ method: 'GET', url: '/api/server/todo' })).statusCode).toBe(401);
  });
});
