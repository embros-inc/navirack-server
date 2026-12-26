import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { flushOutbox, LogMailer, queueMail } from './services/mail.js';
import { RelayMailer } from './services/mail-relay.js';
import { requestEmailCode } from './services/auth.js';
import { createPasswordLink } from './services/password-links.js';
import { currentStep, totp } from './services/automation.js';

const PW = 'admin-password-123';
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
const admin = actor(), adminElsewhere = actor(), owner = actor();
let ownerPw = '', clientId = 0;
const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p).then((r: any) => r.rows);
const lastMail = async (to: string) => (await q(`SELECT * FROM mail_outbox WHERE to_address=$1 ORDER BY id DESC LIMIT 1`, [to]))[0];
const codeFor = async (to: string) => /: (\d{6})/.exec((await lastMail(to)).body)![1];
const lastAudit = async (action: string) => (await q(`SELECT * FROM audit_events WHERE action=$1 ORDER BY id DESC LIMIT 1`, [action]))[0];

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: PW });
  await admin.login('admin@navirack.test', PW);
  await adminElsewhere.login('admin@navirack.test', PW);
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  ownerPw = c.body.initialPassword; clientId = c.body.client.id;
  await owner.login('ama@atelier.test', ownerPw);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('own name', () => {
  it('is changed by its owner and written to the audit log', async () => {
    expect((await admin.call('PATCH', '/api/me/profile', { name: ' ' })).status).toBe(422);
    expect((await admin.call('PATCH', '/api/me/profile', { name: 'Henoc Djabia' })).body).toEqual({ name: 'Henoc Djabia' });
    expect((await admin.call('GET', '/api/me')).body.name).toBe('Henoc Djabia');
    expect((await lastAudit('user.profile_updated')).details.changes).toEqual([{ path: 'name', before: 'Administrateur', after: 'Henoc Djabia' }]);
  });
});

describe('own e-mail address', () => {
  it('needs the password, a free address, then the code sent to the new address', async () => {
    const ask = (b: any) => admin.call('POST', '/api/me/email', b);
    expect((await ask({ email: 'new@navirack.test', password: 'wrong' })).status).toBe(422);
    expect((await ask({ email: 'new@navirack.test' })).status).toBe(422);
    expect((await ask({ email: 'Admin@navirack.test', password: PW })).status).toBe(422);
    expect((await ask({ email: 'AMA@atelier.test', password: PW })).status).toBe(409);
    expect(await q(`SELECT 1 FROM email_changes`)).toEqual([]);

    expect((await ask({ email: 'New@Navirack.test', password: PW })).body).toEqual({ email: 'new@navirack.test', confirm: true });
    // Nothing changes until the code is entered.
    expect((await admin.call('GET', '/api/me')).body.email).toBe('admin@navirack.test');
    expect((await admin.call('GET', '/api/me/profile')).body.pending_email.new_email).toBe('new@navirack.test');
    const code = await codeFor('new@navirack.test');
    expect((await admin.call('POST', '/api/me/email/confirm', { code: code === '000000' ? '000001' : '000000' })).status).toBe(422);
    // Another account cannot use it.
    expect((await owner.call('POST', '/api/me/email/confirm', { code })).status).toBe(422);

    // What was already sent to the old address stops working with the change.
    await requestEmailCode(ctx.db, ctx.cfg.appKey, 'admin@navirack.test', '198.51.100.7');
    const uid = (await admin.call('GET', '/api/me')).body.id;
    await createPasswordLink(ctx.db, 'https://p.test', uid, 'reset');
    expect((await admin.call('POST', '/api/me/email/confirm', { code })).body).toEqual({ email: 'new@navirack.test' });
    expect(await q(`SELECT 1 FROM login_codes WHERE user_id=$1 AND used_at IS NULL`, [uid])).toEqual([]);
    expect(await q(`SELECT 1 FROM password_links WHERE user_id=$1 AND used_at IS NULL`, [uid])).toEqual([]);

    expect((await admin.call('GET', '/api/me')).body.email).toBe('new@navirack.test');
    expect((await adminElsewhere.call('GET', '/api/me')).status).toBe(401);
    expect((await actor().login('admin@navirack.test', PW)).status).toBe(401);
    expect((await actor().login('new@navirack.test', PW)).status).toBe(200);
    expect((await lastMail('admin@navirack.test')).template).toBe('account.email_changed');
    expect((await lastAudit('user.email_changed')).details).toMatchObject({ verified: true, changes: [{ path: 'email', before: 'admin@navirack.test', after: 'new@navirack.test' }] });
    // A code works once.
    expect((await admin.call('POST', '/api/me/email/confirm', { code })).status).toBe(422);
  });

  it('a restart with the installation address does not bring the first administrator back', async () => {
    await seed(ctx.db, { email: 'admin@navirack.test', password: PW });
    expect(await q(`SELECT 1 FROM users WHERE email='admin@navirack.test'`)).toEqual([]);
  });

  it('five wrong codes use up the request, even in parallel; it can be cancelled', async () => {
    expect((await owner.call('POST', '/api/me/email', { email: 'ama@new.test', password: ownerPw })).body.confirm).toBe(true);
    const mail = await lastMail('ama@new.test');
    expect(mail.client_id).toBe(clientId);
    const code = await codeFor('ama@new.test');
    const wrong = code === '111111' ? '222222' : '111111';
    await Promise.all(Array.from({ length: 8 }, () => owner.call('POST', '/api/me/email/confirm', { code: wrong })));
    expect((await owner.call('POST', '/api/me/email/confirm', { code })).status).toBe(422);
    expect((await owner.call('GET', '/api/me/profile')).body.pending_email).toBeNull();
    await owner.call('POST', '/api/me/email', { email: 'ama@new.test', password: ownerPw });
    await owner.call('DELETE', '/api/me/email');
    expect((await owner.call('POST', '/api/me/email/confirm', { code: await codeFor('ama@new.test') })).status).toBe(422);
    expect((await owner.call('GET', '/api/me')).body.email).toBe('ama@atelier.test');
  });

  it('the code is hidden from the outbox once sent, and an address cannot be flooded', async () => {
    await flushOutbox(ctx.db, ctx.mailer, 100);
    expect((await lastMail('ama@new.test')).body).not.toMatch(/\d{6}/);
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await owner.call('POST', '/api/me/email', { email: `x${i}@new.test`, password: ownerPw })).status);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
  });

  it('is out of reach of an API token and of a support session', async () => {
    const tok = (await owner.call('POST', '/api/me/tokens', { name: 'ci', read_only: false, expires_days: 30 })).body.token;
    for (const [method, url, payload] of [['GET', '/api/me/profile'], ['PATCH', '/api/me/profile', { name: 'Bot' }], ['POST', '/api/me/email', { email: 'bot@x.test', password: ownerPw }], ['PUT', '/api/me/notification-prefs', { family: 'sites', email: false }]] as any[]) {
      expect((await app.inject({ method, url, payload, headers: { authorization: `Bearer ${tok}` } })).statusCode, url).toBe(403);
    }
    const support = actor();
    await support.login('new@navirack.test', PW);
    const uid = (await owner.call('GET', '/api/me')).body.id;
    expect((await support.call('POST', `/api/auth/impersonate/${uid}`, { reason: 'Help with a site' })).status).toBe(200);
    expect((await support.call('PATCH', '/api/me/profile', { name: 'Bot' })).status).toBe(403);
    expect((await support.call('PUT', '/api/me/notification-prefs', { email: false })).status).toBe(403);
  });

  it('a two-factor code replaces the password, once', async () => {
    const setup = await admin.call('POST', '/api/me/2fa/setup');
    expect((await admin.call('POST', '/api/me/2fa/enable', { code: totp(setup.body.secret, currentStep()) })).status).toBe(200);
    const code = totp(setup.body.secret, currentStep() + 1);
    expect((await admin.call('POST', '/api/me/email', { email: 'third@navirack.test', code })).status).toBe(200);
    expect((await admin.call('POST', '/api/me/email', { email: 'third@navirack.test', code })).status).toBe(422);
    await admin.call('DELETE', '/api/me/email');
  });

  it('without a relay, the team changes its address at once and a customer is sent to their host', async () => {
    const before = ctx.mailer;
    ctx.mailer = new RelayMailer(ctx.db, ctx.cfg);
    try {
      expect((await admin.call('GET', '/api/me/profile')).body.can_mail).toBe(false);
      expect((await owner.call('POST', '/api/me/email', { email: 'y@new.test', password: ownerPw })).status).toBe(409);
      expect((await admin.call('POST', '/api/me/email', { email: 'boss@navirack.test', password: 'wrong' })).status).toBe(422);
      expect((await admin.call('POST', '/api/me/email', { email: 'boss@navirack.test', password: PW })).body).toEqual({ email: 'boss@navirack.test', confirm: false });
      expect((await lastAudit('user.email_changed')).details.verified).toBe(false);
      expect((await admin.call('GET', '/api/me')).body.email).toBe('boss@navirack.test');
    } finally { ctx.mailer = before; }
  });
});

describe('own notifications', () => {
  const alerts = async (to: string) => ({
    mails: Number((await q(`SELECT count(*)::int AS n FROM mail_outbox WHERE to_address=$1`, [to]))[0].n),
    bell: Number((await q(`SELECT count(*)::int AS n FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.email=$1`, [to]))[0].n),
  });
  const sent = async (to: string, template: string, vars: any) => {
    const a = await alerts(to); await queueMail(ctx.db, to, template, vars); const b = await alerts(to);
    return { mail: b.mails - a.mails, bell: b.bell - a.bell };
  };
  const ALERT = ['security.alert', { count: 1, summary: 's', link: 'l' }] as const;

  it('an administrator turns off any family, e-mail and bell separately, and it is logged', async () => {
    const to = 'boss@navirack.test';
    const p = (await admin.call('GET', '/api/me/notification-prefs')).body;
    expect(p.families.every((f: any) => !f.locked && f.email && f.in_app)).toBe(true);
    expect(p.other_security_recipients).toBe(0);
    expect((await admin.call('PUT', '/api/me/notification-prefs', { family: 'security', email: false })).status).toBe(200);
    expect(await sent(to, ...ALERT)).toEqual({ mail: 0, bell: 1 });
    expect((await lastAudit('user.notifications_updated')).details.changes).toEqual([{ path: 'security.email', before: true, after: false }]);
    expect((await admin.call('GET', '/api/team')).body.members[0].security_email).toBe(false);

    await admin.call('PUT', '/api/me/notification-prefs', { email: false, in_app: false });
    for (const [tpl, v] of [ALERT, ['server.alert', { kind: 'disk', text: 'x' }], ['backup.failed', { env: 'e', error: 'x' }], ['account.passkey_added', { name: 'n', passkey: 'k', ip: 'i' }]] as any[]) {
      expect(await sent(to, tpl, v), tpl).toEqual({ mail: 0, bell: 0 });
    }
    // Sign-in codes are not notifications: turning everything off never locks anyone out.
    expect((await sent(to, 'account.login_code', { name: 'n', code: '123456' })).mail).toBe(1);

    const n = (await q(`SELECT count(*)::int AS n FROM audit_events WHERE action='user.notifications_updated'`))[0].n;
    await admin.call('PUT', '/api/me/notification-prefs', { email: false });
    expect((await q(`SELECT count(*)::int AS n FROM audit_events WHERE action='user.notifications_updated'`))[0].n).toBe(n);
    await admin.call('PUT', '/api/me/notification-prefs', { email: true, in_app: true });
    expect(await sent(to, ...ALERT)).toEqual({ mail: 1, bell: 1 });
  });

  it('a customer keeps the security and account ones, whatever they send', async () => {
    const p = (await owner.call('GET', '/api/me/notification-prefs')).body;
    expect(p.families.filter((f: any) => f.locked).map((f: any) => f.family).sort()).toEqual(['account', 'security']);
    expect(p.other_security_recipients).toBeNull();
    expect((await owner.call('PUT', '/api/me/notification-prefs', { family: 'security', email: false })).status).toBe(422);
    expect((await owner.call('PUT', '/api/me/notification-prefs', { email: false })).status).toBe(200);
    expect((await sent('ama@atelier.test', 'site.up', { domain: 'd', site: 's', environment: 'e' })).mail).toBe(0);
    expect((await sent('ama@atelier.test', ...ALERT)).mail).toBe(1);
  });

  it('leaving the team brings the locked families back', async () => {
    await q(`UPDATE users SET staff_role='technician' WHERE email='ama@atelier.test'`);
    await q(`INSERT INTO notification_prefs (user_id, family, email, in_app) SELECT id, 'security', FALSE, FALSE FROM users WHERE email='ama@atelier.test'`);
    expect(await sent('ama@atelier.test', ...ALERT)).toEqual({ mail: 0, bell: 0 });
    await q(`UPDATE users SET staff_role=NULL WHERE email='ama@atelier.test'`);
    expect(await sent('ama@atelier.test', ...ALERT)).toEqual({ mail: 1, bell: 1 });
  });
});
