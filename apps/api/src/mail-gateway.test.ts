import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { checkMailDns, mergeSpf } from './routes/mail.js';
import { SMTPServer } from 'smtp-server';
import { createTransport } from 'nodemailer';
import { checkedMessage } from './lib/mail-message.js';
import { startMailGateway } from './mail-gateway.js';
import { forgetRelayCache, parseSmtpUrl } from './services/mail-relay.js';
import { sendmailPath } from './packs.js';

const txt: Record<string, string[][]> = {
  'boutique.exemple.ci': [['v=spf1 include:spf.relais.test ~all']],
  'navirack._domainkey.boutique.exemple.ci': [['v=DKIM1; k=rsa; p=MIIB']],
};
const txtResolver = { resolveTxt: async (h: string) => { if (!txt[h]) throw new Error('ENODATA'); return txt[h]; } };
const mailer = new LogMailer();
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
const hook = (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload, headers: { 'x-navirack-hook-secret': 'test-secret' } }).then((r: any) => ({ status: r.statusCode, body: r.json() }));
let prod: any, staging: any, smtp: { user: string; password: string };

beforeAll(async () => {
  process.env.MAIL_SPF_INCLUDE = 'include:spf.relais.test'; process.env.MAIL_DKIM_SELECTOR = 'navirack';
  process.env.MAIL_DIRECT = 'off'; // the relay only; the server sending by itself: mail-direct.test.ts
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer, pollMs: 0, txtResolver }));
  ctx.cfg.smtpUrl = 'smtp://relais.test:587'; // a relay, so that the policy accepts (no relay: deferred, tested below)
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel'); // 50/h, 300/day
  const c = await admin.call('POST', '/api/clients', { name: 'Boutique', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@boutique.test' } });
  await owner.login('ama@boutique.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Shop', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  prod = s.body.environment;
  staging = (await owner.call('POST', `/api/sites/${s.body.site.id}/environments`, { name: 'preprod', clone_from: prod.id })).body;
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  await owner.call('PUT', `/api/environments/${prod.id}/domains`, { domains: ['boutique.exemple.ci'], redeploy: false });
  const r = await owner.call('POST', `/api/environments/${prod.id}/mail/reset-password`);
  smtp = { user: r.body.username, password: r.body.password };
});
afterAll(async () => { await app.close(); await ctx.db.close(); delete process.env.MAIL_SPF_INCLUDE; delete process.env.MAIL_DKIM_SELECTOR; delete process.env.MAIL_DIRECT; });

describe('sending the sites\' e-mail', () => {
  it("each environment gets its SMTP credentials as system variables; outside production, mail is captured", async () => {
    const vars = (await owner.call('GET', `/api/environments/${prod.id}/variables`)).body;
    expect(vars.filter((v: any) => v.system).map((v: any) => v.key)).toEqual(expect.arrayContaining(['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM']));
    expect((await owner.call('PATCH', `/api/environments/${prod.id}/variables`, { set: { SMTP_HOST: 'evil' } })).status).toBe(422);
    expect((await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.account.mode).toBe('deliver');
    expect((await owner.call('GET', `/api/environments/${staging.id}/mail`)).body.account.mode).toBe('capture');
  });

  it('the gateway authenticates the account', async () => {
    expect((await hook('/hooks/mail/auth', { username: smtp.user, password: smtp.password })).body.ok).toBe(true);
    expect((await hook('/hooks/mail/auth', { username: smtp.user, password: 'faux' })).body.ok).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/hooks/mail/auth', payload: { username: smtp.user, password: smtp.password } })).statusCode).toBe(401);
  });

  it('limits password guesses per sending address, even in a parallel burst, without locking the site out from its own address', async () => {
    const attacker = '172.30.0.66', site = '172.30.0.10';
    const guesses = await Promise.all(Array.from({ length: 25 }, (_, i) => hook('/hooks/mail/auth', { username: smtp.user, password: `guess-${i}`, ip: attacker })));
    expect(guesses.every((g) => g.body.ok === false)).toBe(true);
    // 10 guesses on one account from one address, then refused without checking the password, even the right one.
    expect(guesses.filter((g) => g.body.throttled).length).toBe(15);
    expect((await hook('/hooks/mail/auth', { username: smtp.user, password: smtp.password, ip: attacker })).body).toEqual({ ok: false, throttled: true });
    // The site itself, from its own address, still signs in.
    expect((await hook('/hooks/mail/auth', { username: smtp.user, password: smtp.password, ip: site })).body.ok).toBe(true);
    // Spraying many accounts from one address stops at the per-address limit.
    const spray = await Promise.all(Array.from({ length: 40 }, (_, i) => hook('/hooks/mail/auth', { username: `u${i}`, password: 'x', ip: '172.30.0.67' })));
    expect(spray.filter((g) => g.body.throttled).length).toBe(10);
    await ctx.db.query(`DELETE FROM auth_throttle WHERE kind LIKE 'mail_auth_%'`);
  });

  it('never accepts a parent domain of the site, and checks the From: header against the envelope', async () => {
    const parent = await hook('/hooks/mail/policy', { username: smtp.user, sender: 'ceo@exemple.ci', recipients: ['x@y.test'] });
    expect(parent.body.action).toBe('reject');
    await ctx.db.query(`DELETE FROM mail_log WHERE sender='ceo@exemple.ci'`);
    const msg = (from: string) => Buffer.from(`From: ${from}\r\nTo: x@y.test\r\nSubject: t\r\n\r\nFrom: body@ignored.test\r\n`);
    const headerSenderMismatch = (raw: Buffer, from: string) => { try { expect(checkedMessage(raw, from)).toBe(raw); return null; } catch (e) { return /\((\w+)\)$/.exec((e as Error).message)?.[1]; } };
    expect(headerSenderMismatch(msg('"Boutique" <commandes@boutique.exemple.ci>'), 'commandes@boutique.exemple.ci')).toBeNull();
    expect(headerSenderMismatch(msg('"a@boutique.exemple.ci" <service@banque.test>'), 'commandes@boutique.exemple.ci')).toBe('From');
    expect(headerSenderMismatch(msg('commandes@boutique.exemple.ci,\r\n other@banque.test'), 'commandes@boutique.exemple.ci')).toBe('From');
    expect(headerSenderMismatch(Buffer.from('Sender: x@banque.test\r\nFrom: a@boutique.exemple.ci\r\n\r\n'), 'a@boutique.exemple.ci')).toBe('Sender');
    expect(headerSenderMismatch(Buffer.from('Subject: no from\r\n\r\nhi'), 'a@boutique.exemple.ci')).toBeNull();
  });

  it("accepts a sender from the domain, rejects spoofing, logs without content", async () => {
    const ok = await hook('/hooks/mail/policy', { username: smtp.user, sender: 'commandes@boutique.exemple.ci', recipients: ['client@gmail.test'], size: 2048 });
    expect(ok.body.action).toBe('accept');
    const spoof = await hook('/hooks/mail/policy', { username: smtp.user, sender: 'service@banque.test', recipients: ['x@y.test'] });
    expect(spoof.body.action).toBe('reject');
    const view = (await owner.call('GET', `/api/environments/${prod.id}/mail`)).body;
    expect(view.log[0].action).toBe('reject');
    expect(view.log[1]).toMatchObject({ sender: 'commandes@boutique.exemple.ci', recipients: 1, first_rcpt: 'client@gmail.test', action: 'accept' });
    expect(Object.keys(view.log[1])).not.toContain('body');
    expect(view.usage).toEqual({ hour: 1, day: 1 });
  });

  it('defers beyond the hourly quota, blocks beyond the daily quota and warns', async () => {
    const send = (n: number) => hook('/hooks/mail/policy', { username: smtp.user, sender: 'news@boutique.exemple.ci', recipients: Array.from({ length: n }, (_, i) => `r${i}@x.test`) });
    expect((await send(49)).body.action).toBe('accept'); // 50 this hour
    expect((await send(1)).body.action).toBe('defer');
    // simulate earlier sends in the day to reach the daily limit
    await ctx.db.query(`INSERT INTO mail_log (environment_id, sender, recipients, action, created_at) SELECT $1, 'a@boutique.exemple.ci', 1, 'accept', now() - interval '3 hours' FROM generate_series(1, 260)`, [prod.id]);
    const r = await send(1);
    expect(r.body.action).toBe('reject');
    expect((await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.account.status).toBe('blocked');
    expect((await send(1)).body.message).toMatch(/bloqués/);
    await flushOutbox(ctx.db, mailer);
    expect(mailer.sent.some((m) => m.subject.includes('bloqués'))).toBe(true);
    expect((await owner.call('POST', `/api/environments/${prod.id}/mail/unblock`)).status).toBe(403);
    expect((await admin.call('POST', `/api/environments/${prod.id}/mail/unblock`)).status).toBe(200);
  });

  it('capture in staging, can be turned off', async () => {
    const acc = (await ctx.db.query(`SELECT username FROM mail_accounts WHERE environment_id=$1`, [staging.id])).rows[0];
    const stagingDomain = staging.domains[0];
    expect((await hook('/hooks/mail/policy', { username: acc.username, sender: `test@${stagingDomain}`, recipients: ['vrai.client@gmail.test'] })).body.action).toBe('capture');
    await owner.call('PUT', `/api/environments/${staging.id}/mail`, { mode: 'disabled' });
    expect((await hook('/hooks/mail/policy', { username: acc.username, sender: `test@${stagingDomain}`, recipients: ['a@b.test'] })).body.action).toBe('reject');
  });

  it("never suggests a second SPF: merges with the existing one, flags duplicates", async () => {
    expect(mergeSpf('v=spf1 include:_spf.google.com ~all', 'include:spf.relais.test')).toBe('v=spf1 include:_spf.google.com include:spf.relais.test ~all');
    expect(mergeSpf('v=spf1 mx -all', 'include:spf.relais.test')).toBe('v=spf1 mx include:spf.relais.test -all');
    expect(mergeSpf(undefined, 'include:spf.relais.test')).toBe('v=spf1 include:spf.relais.test ~all');
    expect(mergeSpf('v=spf1 include:spf.relais.test ~all', 'include:spf.relais.test')).toBe('v=spf1 include:spf.relais.test ~all');
    const r1 = await checkMailDns('a.test', { resolveTxt: async () => [['v=spf1 include:_spf.google.com ~all']] });
    expect(r1.spf.ok).toBe(false);
    expect(r1.spf.expected).toContain('v=spf1 include:_spf.google.com include:spf.relais.test ~all');
    const r2 = await checkMailDns('b.test', { resolveTxt: async (h: string) => h === 'b.test' ? [['v=spf1 mx ~all'], ['v=spf1 include:x ~all']] : Promise.reject(new Error('x')) });
    expect(r2.spf).toMatchObject({ ok: false, duplicate: true });
  });

  it('checks SPF, DKIM and DMARC of the sending domain', async () => {
    const dns = (await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.dns;
    expect(dns.domain).toBe('boutique.exemple.ci');
    expect(dns.spf.ok).toBe(true);
    expect(dns.dkim.ok).toBe(true);
    expect(dns.dmarc.ok).toBe(false);
    expect(dns.dmarc.expected).toContain('v=DMARC1');
  });
});

describe('SMTP relay of the server and the sites\' gateway', () => {
  let catcher: SMTPServer, catcherPort = 0, gw: { port: number; close(): Promise<void> };
  const received: { from: string; to: string[]; raw: string; user?: string }[] = [];
  const sendVia = (user: string, pass: string, from: string, to: string) => createTransport({ host: '127.0.0.1', port: gw.port, secure: false, ignoreTLS: true, auth: { user, pass } })
    .sendMail({ from, to, subject: 'Formulaire', text: 'Bonjour' });

  beforeAll(async () => {
    ctx.cfg.smtpUrl = undefined; forgetRelayCache();
    await ctx.db.query(`DELETE FROM mail_log WHERE environment_id=$1`, [prod.id]); // quota used up by the tests above
    await admin.call('POST', `/api/environments/${prod.id}/mail/unblock`);
    catcher = new SMTPServer({
      authOptional: true, disabledCommands: ['STARTTLS'], allowInsecureAuth: true, logger: false,
      onAuth(a, _s, cb) { cb(null, { user: a.username }); },
      onData(stream, session, cb) {
        let raw = ''; stream.on('data', (c) => { raw += c; });
        stream.on('end', () => { received.push({ from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '', to: session.envelope.rcptTo.map((r) => r.address), raw, user: session.user as string }); cb(); });
      },
    });
    await new Promise<void>((r) => catcher.listen(0, '127.0.0.1', () => r()));
    catcherPort = (catcher as any).server.address().port;
    await app.listen({ port: 0, host: '127.0.0.1' });
    gw = await startMailGateway({ panelUrl: `http://127.0.0.1:${app.server.address().port}`, hookSecret: 'test-secret', host: '127.0.0.1', port: 0, log: () => {} });
  });
  afterAll(async () => { await gw.close(); await new Promise<void>((r) => catcher.close(() => r())); });

  it('without a relay, the panel says so and the gateway defers the sites\' mail', async () => {
    const view = (await admin.call('GET', '/api/settings/mail')).body;
    expect(view.relay.source).toBe('none');
    expect(view.presets.map((p: any) => p.id)).toContain('brevo');
    const svc = (await admin.call('GET', '/api/server')).body.services.find((s: any) => s.driver === 'journal');
    expect(svc.ok).toBe(false);
    expect((await admin.call('POST', '/api/settings/mail/test', { to: 'moi@exemple.test' })).body).toMatchObject({ ok: false });
    await expect(sendVia(smtp.user, smtp.password, 'contact@boutique.exemple.ci', 'client@gmail.test')).rejects.toMatchObject({ responseCode: 451 });
  });

  it('only a super administrator sets the relay; the password never comes back', async () => {
    expect((await owner.call('PUT', '/api/settings/mail', { host: '127.0.0.1', port: catcherPort, security: 'none', username: 'apikey', password: 'cle-secrete', from: 'Navirack <no-reply@navirack.test>' })).status).toBe(403);
    expect((await admin.call('PUT', '/api/settings/mail', { host: '127.0.0.1', port: catcherPort, security: 'none', username: 'apikey', from: 'Navirack <no-reply@navirack.test>' })).status).toBe(422);
    expect((await admin.call('PUT', '/api/settings/mail', { host: '127.0.0.1', port: catcherPort, security: 'none', username: 'apikey', password: 'x', from: 'pas une adresse' })).status).toBe(422);
    const r = await admin.call('PUT', '/api/settings/mail', { host: '127.0.0.1', port: catcherPort, security: 'none', username: 'apikey', password: 'cle-secrete', from: 'Navirack <no-reply@navirack.test>' });
    expect(r.status).toBe(200);
    expect(r.body.relay).toMatchObject({ source: 'settings', host: '127.0.0.1', username: 'apikey', has_password: true });
    expect(JSON.stringify(r.body)).not.toContain('cle-secrete');
    const stored = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key='mail_relay'`)).rows[0].value;
    expect(stored).not.toContain('cle-secrete');
    // Saving again without a password keeps the saved one.
    expect((await admin.call('PUT', '/api/settings/mail', { ...r.body.relay, password: '' })).body.relay.has_password).toBe(true);
  });

  it('sends a test e-mail through the relay', async () => {
    const r = await admin.call('POST', '/api/settings/mail/test', { to: 'moi@exemple.test' });
    expect(r.body).toMatchObject({ ok: true });
    const m = received.at(-1)!;
    expect(m).toMatchObject({ from: 'no-reply@navirack.test', to: ['moi@exemple.test'], user: 'apikey' });
    expect(m.raw).toContain('Subject:');
  });

  it('relays the site\'s mail after the panel\'s checks, refuses bad credentials and spoofing, captures outside production', async () => {
    await ctx.db.query(`DELETE FROM mail_log WHERE environment_id=$1`, [prod.id]); // quota used up by the tests above
    await admin.call('POST', `/api/environments/${prod.id}/mail/unblock`);
    const before = received.length;
    await sendVia(smtp.user, smtp.password, 'contact@boutique.exemple.ci', 'client@gmail.test');
    expect(received.length).toBe(before + 1);
    expect(received.at(-1)).toMatchObject({ from: 'contact@boutique.exemple.ci', to: ['client@gmail.test'] });
    expect(received.at(-1)!.raw).toContain('Bonjour');
    await expect(sendVia(smtp.user, 'faux', 'contact@boutique.exemple.ci', 'client@gmail.test')).rejects.toMatchObject({ responseCode: 535 });
    await expect(sendVia(smtp.user, smtp.password, 'service@banque.test', 'client@gmail.test')).rejects.toMatchObject({ responseCode: 550 });
    const pw = (await owner.call('POST', `/api/environments/${staging.id}/mail/reset-password`)).body;
    await owner.call('PUT', `/api/environments/${staging.id}/mail`, { mode: 'capture' });
    await sendVia(pw.username, pw.password, `test@${staging.domains[0]}`, 'vrai.client@gmail.test');
    expect(received.length).toBe(before + 1);
  });

  it('over a real SMTP connection: a forged From: header or a parent domain is refused and nothing reaches the relay', async () => {
    await ctx.db.query(`DELETE FROM mail_log WHERE environment_id=$1`, [prod.id]);
    const before = received.length;
    const t = createTransport({ host: '127.0.0.1', port: gw.port, secure: false, ignoreTLS: true, auth: { user: smtp.user, pass: smtp.password } });
    // Envelope from the site's own domain, but the header recipients read shows a bank.
    await expect(t.sendMail({ envelope: { from: 'contact@boutique.exemple.ci', to: ['victim@gmail.test'] }, from: '"Ma Banque" <alerte@banque.test>', to: 'victim@gmail.test', subject: 'x', text: 'x' }))
      .rejects.toMatchObject({ responseCode: 550 });
    await expect(t.sendMail({ envelope: { from: 'contact@boutique.exemple.ci', to: ['victim@gmail.test'] }, from: 'contact@boutique.exemple.ci', sender: 'x@banque.test', to: 'victim@gmail.test', subject: 'x', text: 'x' }))
      .rejects.toMatchObject({ responseCode: 550 });
    await expect(sendVia(smtp.user, smtp.password, 'pdg@exemple.ci', 'victim@gmail.test')).rejects.toMatchObject({ responseCode: 550 });
    expect(received.length).toBe(before);
  });

  it('a server can have its own relay for its sites; the panel keeps the global one', async () => {
    const local = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
    const base = `/api/servers/${local}/mail-relay`;
    let v = (await admin.call('GET', base)).body;
    expect(v.override).toBeNull();
    expect(v.global).toMatchObject({ source: 'settings', username: 'apikey' });
    expect((await owner.call('PUT', base, { host: '127.0.0.1', port: catcherPort, security: 'none', username: 'serveur', password: 'autre', from_name: 'Serveur 1', from_address: 'no-reply@serveur1.test' })).status).toBe(403);
    v = (await admin.call('PUT', base, { host: '127.0.0.1', port: catcherPort, security: 'none', username: 'serveur', password: 'autre', from_name: 'Serveur 1', from_address: 'no-reply@serveur1.test' })).body;
    expect(v.override).toMatchObject({ source: 'server', username: 'serveur', from: 'Serveur 1 <no-reply@serveur1.test>', from_name: 'Serveur 1', from_address: 'no-reply@serveur1.test', has_password: true });
    expect(JSON.stringify(v)).not.toContain('autre');
    await ctx.db.query(`DELETE FROM mail_log WHERE environment_id=$1`, [prod.id]);
    await sendVia(smtp.user, smtp.password, 'contact@boutique.exemple.ci', 'client@gmail.test');
    expect(received.at(-1)!.user).toBe('serveur');
    expect((await admin.call('POST', `${base}/test`, { to: 'moi@exemple.test' })).body).toMatchObject({ ok: true });
    expect(received.at(-1)).toMatchObject({ user: 'serveur', from: 'no-reply@serveur1.test' });
    expect((await admin.call('POST', '/api/settings/mail/test', { to: 'moi@exemple.test' })).body).toMatchObject({ ok: true });
    expect(received.at(-1)!.user).toBe('apikey');
    v = (await admin.call('DELETE', base)).body;
    expect(v.override).toBeNull();
    await sendVia(smtp.user, smtp.password, 'contact@boutique.exemple.ci', 'client@gmail.test');
    expect(received.at(-1)!.user).toBe('apikey');
    expect((await admin.call('GET', '/api/servers/99999/mail-relay')).status).toBe(404);
  });

  it('falls back on SMTP_URL of navirack.env when nothing is saved in the panel', async () => {
    expect((await admin.call('DELETE', '/api/settings/mail')).body.relay.source).toBe('none');
    ctx.cfg.smtpUrl = `smtp://u%40x:p@127.0.0.1:${catcherPort}`;
    forgetRelayCache();
    const v = (await admin.call('GET', '/api/settings/mail')).body.relay;
    expect(v).toMatchObject({ source: 'env', host: '127.0.0.1', port: catcherPort, username: 'u@x', has_password: true, security: 'starttls', from: 'Navirack <no-reply@localhost>' });
    ctx.cfg.smtpUrl = undefined; forgetRelayCache();
  });

  it('parses SMTP_URL forms', () => {
    expect(parseSmtpUrl('smtps://k:s@smtp.resend.com')).toMatchObject({ host: 'smtp.resend.com', port: 465, security: 'tls' });
    expect(parseSmtpUrl('smtp://smtp-relay.brevo.com:587')).toMatchObject({ port: 587, security: 'starttls', username: '' });
    expect(parseSmtpUrl('http://x')).toBeNull();
  });
});

describe("PHP's mail() of the sites", () => {
  it('goes to the gateway through msmtp with the environment\'s account, never with unsafe values', () => {
    const v = { SMTP_HOST: 'smtp-relay', SMTP_PORT: '587', SMTP_USER: 'smtp-12-abcdef', SMTP_PASSWORD: 'Abc123def456ghi789jkl012', SMTP_SECURE: 'none', MAIL_FROM: 'no-reply@boutique.exemple.ci' };
    expect(sendmailPath(v)).toBe("/usr/bin/msmtp -t -i --read-envelope-from --host=smtp-relay --port=587 --tls=off --auth=plain --user=smtp-12-abcdef --passwordeval='echo Abc123def456ghi789jkl012'");
    expect(sendmailPath({ ...v, SMTP_PASSWORD: "x'; rm -rf / #" })).toBeNull();
    expect(sendmailPath({})).toBeNull();
  });
});
