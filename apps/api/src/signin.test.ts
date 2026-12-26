import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { currentStep, totp } from './services/automation.js';
import { requestEmailCode } from './services/auth.js';

const ORIGIN = 'https://panel.test';
const RP_ID = 'panel.test';
let app: any, ctx: any;

function client(getApp: () => any, ip = '127.0.0.1') {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await getApp().inject({ method, url, payload, headers: { cookie }, remoteAddress: ip });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }), reset: () => { cookie = ''; } };
}

/** The last sign-in code mailed to an address, read from the outbox body. */
async function lastCode(db: any, to: string): Promise<string> {
  const m = (await db.query(`SELECT body FROM mail_outbox WHERE to_address=$1 AND template='account.login_code' ORDER BY id DESC LIMIT 1`, [to])).rows[0];
  return /code de connexion : (\d{6})/.exec(m.body)![1];
}
const forgetThrottle = (db: any) => db.query(`DELETE FROM auth_throttle`);

// ---------------------------------------------------------------- a software authenticator (ES256, 'none' attestation)
const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
class SoftAuthenticator {
  key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  credentialId = randomBytes(16);
  counter = 0;
  userHandle = '';
  constructor(public origin = ORIGIN, public rpId = RP_ID) {}
  private rpIdHash() { return createHash('sha256').update(this.rpId).digest(); }
  private cose() {
    const jwk = this.key.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    return isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  }
  create(options: any) {
    this.userHandle = options.user.id;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: this.origin, crossOrigin: false }));
    const len = Buffer.alloc(2); len.writeUInt16BE(this.credentialId.length);
    const count = Buffer.alloc(4); count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([this.rpIdHash(), Buffer.from([0x45]), count, Buffer.alloc(16), len, this.credentialId, Buffer.from(this.cose())]);
    const attestationObject = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]) as any);
    return { id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform',
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attestationObject), transports: ['internal'] } };
  }
  get(options: any, { bumpCounter = true, userVerified = true, signer = this.key.privateKey as KeyObject } = {}) {
    if (bumpCounter) this.counter++;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: this.origin, crossOrigin: false }));
    const count = Buffer.alloc(4); count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([this.rpIdHash(), Buffer.from([userVerified ? 0x05 : 0x01]), count]);
    const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), signer);
    return { id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform',
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: this.userHandle } };
  }
}

const admin = client(() => app);
let ownerPassword = '';
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: ORIGIN }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  ownerPassword = c.body.initialPassword;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('connexion par code e-mail', () => {
  it('sends a code by e-mail only, and opens a session', async () => {
    const u = client(() => app);
    expect((await u.call('GET', '/api/auth/methods')).body).toMatchObject({ password: true, emailCode: true, passkey: true, passkeyOrigin: ORIGIN });
    const r = await u.call('POST', '/api/auth/email-code', { email: 'Ama@Atelier.test' });
    expect(r.status).toBe(200);
    const code = await lastCode(ctx.db, 'ama@atelier.test');
    // Only a hash is stored; the in-app notification copy is skipped.
    const stored = (await ctx.db.query(`SELECT code_hash FROM login_codes`)).rows;
    expect(stored.length).toBe(1);
    expect(stored[0].code_hash).not.toContain(code);
    const notif = (await ctx.db.query(`SELECT body FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.email='ama@atelier.test'`)).rows;
    expect(notif.some((n: any) => n.body.includes(code))).toBe(false);
    const v = await u.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code: `${code.slice(0, 3)} ${code.slice(3)}` });
    expect(v.status).toBe(200);
    expect((await u.call('GET', '/api/me')).body.email).toBe('ama@atelier.test');
    // Single use.
    expect((await client(() => app).call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code })).status).toBe(401);
    // Audited without the code.
    const ev = (await ctx.db.query(`SELECT action, details::text AS d FROM audit_events WHERE action LIKE 'auth.email_code%' OR (action='auth.login' AND details->>'method'='email_code')`)).rows;
    expect(ev.map((e: any) => e.action)).toEqual(expect.arrayContaining(['auth.email_code_sent', 'auth.email_code_succeeded', 'auth.email_code_failed', 'auth.login']));
    expect(ev.some((e: any) => e.d.includes(code))).toBe(false);
    // Once delivered, the outbox no longer holds the code.
    await flushOutbox(ctx.db, ctx.mailer, 100);
    expect((await ctx.db.query(`SELECT body FROM mail_outbox WHERE template='account.login_code'`)).rows.every((m: any) => !/\d{6}/.test(m.body))).toBe(true);
    expect((ctx.mailer as LogMailer).sent.some((m) => m.text.includes(code))).toBe(true);
  });

  it('invalidates the code after 5 wrong attempts', async () => {
    await forgetThrottle(ctx.db);
    const u = client(() => app, '10.0.0.2');
    await u.call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' });
    const code = await lastCode(ctx.db, 'ama@atelier.test');
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await u.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code: wrong })).status).toBe(401);
    const r = await u.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('Code invalide ou expiré');
  });

  it('rejects an expired code (10 minutes)', async () => {
    await forgetThrottle(ctx.db);
    const u = client(() => app, '10.0.0.3');
    await u.call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' });
    const code = await lastCode(ctx.db, 'ama@atelier.test');
    await ctx.db.query(`UPDATE login_codes SET created_at = now() - interval '11 minutes' WHERE used_at IS NULL`);
    expect((await u.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code })).status).toBe(401);
  });

  it('rate-limits sends (60 s per address, cap per IP) and answers the same for an unknown address', async () => {
    await forgetThrottle(ctx.db);
    const u = client(() => app, '10.0.0.4');
    const known = await u.call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' });
    const unknown = await u.call('POST', '/api/auth/email-code', { email: 'personne@nulle-part.test' });
    expect(unknown).toEqual(known);
    expect((await ctx.db.query(`SELECT 1 FROM mail_outbox WHERE to_address='personne@nulle-part.test'`)).rows.length).toBe(0);
    const again = await u.call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' });
    const againUnknown = await u.call('POST', '/api/auth/email-code', { email: 'personne@nulle-part.test' });
    expect(again.status).toBe(429);
    expect(againUnknown).toEqual(again);
    // A wrong code for an unknown address gets the same answer as for a known one.
    const v1 = await u.call('POST', '/api/auth/email-code/verify', { email: 'personne@nulle-part.test', code: '123456' });
    const current = await lastCode(ctx.db, 'ama@atelier.test');
    const v2 = await u.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code: current === '123456' ? '654321' : '123456' });
    expect(v1).toEqual(v2);
    // Per-IP cap: many addresses from one IP.
    await forgetThrottle(ctx.db);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await u.call('POST', '/api/auth/email-code', { email: `x${i}@nulle-part.test` })).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[11]).toBe(429);
  });

  it('a burst of parallel requests sends one code only', async () => {
    await ctx.db.query(`DELETE FROM auth_throttle`);
    const before = Number((await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template='account.login_code'`)).rows[0].n);
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => client(() => app, `10.1.0.${i + 1}`).call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' })));
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
    expect(answers.filter((r) => r.status === 429)).toHaveLength(29);
    expect(Number((await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template='account.login_code'`)).rows[0].n)).toBe(before + 1);
    // The refused ones gave their reservation back: the next try, a minute later, is accepted.
    await ctx.db.query(`UPDATE auth_throttle SET at = at - interval '61 seconds'`);
    expect((await client(() => app, '10.1.0.1').call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' })).status).toBe(200);
    await ctx.db.query(`DELETE FROM auth_throttle`);
  });

  it('the refused requests of a burst never use up the hourly limit of the one that sends', async () => {
    await ctx.db.query(`DELETE FROM auth_throttle`);
    const sent = async () => Number((await ctx.db.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE template='account.login_code'`)).rows[0].n);
    const before = await sent();
    // With several database connections, the rest of the burst is recorded while the first request is still being checked.
    let burst = false;
    const db = { query: async (sql: string, params?: unknown[]) => {
      const r = await ctx.db.query(sql, params);
      if (!burst && sql.startsWith('INSERT INTO auth_throttle') && params?.[0] === 'email_code_addr') {
        burst = true;
        await ctx.db.query(`INSERT INTO auth_throttle (kind, key) SELECT 'email_code_addr', $1 FROM generate_series(1, 30)`, [params[1]]);
      }
      return r;
    } };
    await requestEmailCode(db as any, ctx.cfg.appKey, 'ama@atelier.test', '10.1.1.1');
    expect(burst).toBe(true);
    expect(await sent()).toBe(before + 1);
    await ctx.db.query(`DELETE FROM auth_throttle`);
  });

  it("no code for a disabled or service account", async () => {
    await forgetThrottle(ctx.db);
    await ctx.db.query(`INSERT INTO users (email, name, password_hash, role, is_service) VALUES ('svc@navirack.test', 'Module', 'x', 'superadmin', TRUE)`);
    expect((await client(() => app, '10.0.0.5').call('POST', '/api/auth/email-code', { email: 'svc@navirack.test' })).status).toBe(200);
    expect((await ctx.db.query(`SELECT 1 FROM mail_outbox WHERE to_address='svc@navirack.test'`)).rows.length).toBe(0);
  });

  it('still asks for the TOTP code after the e-mail code', async () => {
    await forgetThrottle(ctx.db);
    const setup = await admin.call('POST', '/api/me/2fa/setup');
    expect((await admin.call('POST', '/api/me/2fa/enable', { code: totp(setup.body.secret, currentStep()) })).status).toBe(200);
    const u = client(() => app, '10.0.0.6');
    await u.call('POST', '/api/auth/email-code', { email: 'admin@navirack.test' });
    const code = await lastCode(ctx.db, 'admin@navirack.test');
    const first = await u.call('POST', '/api/auth/email-code/verify', { email: 'admin@navirack.test', code });
    expect(first.status).toBe(401);
    expect(first.body.details).toMatchObject({ secondFactor: true, totp: true, passkey: false });
    expect((await u.call('GET', '/api/me')).status).toBe(401);
    const bad = await u.call('POST', '/api/auth/email-code/verify', { email: 'admin@navirack.test', code, totp: '000000' });
    expect(bad.status).toBe(401);
    const ok = await u.call('POST', '/api/auth/email-code/verify', { email: 'admin@navirack.test', code, totp: totp(setup.body.secret, currentStep() + 1) });
    expect(ok.status).toBe(200);
    expect((await u.call('GET', '/api/me')).body.role).toBe('superadmin');
  });
});

describe('passkeys', () => {
  const owner = client(() => app, '10.0.1.1');
  const authr = new SoftAuthenticator();

  it('registers several keys from the profile and lists them', async () => {
    expect((await owner.login('ama@atelier.test', ownerPassword)).status).toBe(200);
    const opts = await owner.call('POST', '/api/me/passkeys/register/options');
    expect(opts.status).toBe(200);
    expect(opts.body.rp.id).toBe(RP_ID);
    expect(opts.body.authenticatorSelection.residentKey).toBe('required');
    const reg = await owner.call('POST', '/api/me/passkeys/register/verify', { name: 'Ordinateur portable', response: authr.create(opts.body) });
    expect(reg.status).toBe(200);
    expect(reg.body.name).toBe('Ordinateur portable');
    // A challenge serves once.
    expect((await owner.call('POST', '/api/me/passkeys/register/verify', { name: 'Bis', response: new SoftAuthenticator().create(opts.body) })).status).toBe(401);
    // Wrong origin is refused.
    const o2 = await owner.call('POST', '/api/me/passkeys/register/options');
    expect((await owner.call('POST', '/api/me/passkeys/register/verify', { name: 'Hameçon', response: new SoftAuthenticator('https://evil.test').create(o2.body) })).status).toBe(422);
    const second = new SoftAuthenticator();
    const o3 = await owner.call('POST', '/api/me/passkeys/register/options');
    expect(o3.body.excludeCredentials.length).toBe(1);
    expect((await owner.call('POST', '/api/me/passkeys/register/verify', { name: 'Téléphone', response: second.create(o3.body) })).status).toBe(200);
    const list = await owner.call('GET', '/api/me/passkeys');
    expect(list.body.map((p: any) => p.name)).toEqual(['Ordinateur portable', 'Téléphone']);
    expect(list.body[0].last_used_at).toBeNull();
    expect((await ctx.db.query(`SELECT 1 FROM mail_outbox WHERE template='account.passkey_added' AND to_address='ama@atelier.test'`)).rows.length).toBe(2);
    // Removing one.
    expect((await owner.call('DELETE', `/api/me/passkeys/${list.body[1].id}`)).status).toBe(200);
    expect((await owner.call('GET', '/api/me/passkeys')).body.length).toBe(1);
  });

  it('signs in with a key alone (discoverable credentials), without replay', async () => {
    const u = client(() => app, '10.0.1.2');
    const opts = await u.call('POST', '/api/auth/passkey/options');
    expect(opts.body.rpId).toBe(RP_ID);
    expect(opts.body.allowCredentials ?? []).toEqual([]);
    const assertion = authr.get(opts.body);
    const r = await u.call('POST', '/api/auth/passkey/verify', { response: assertion });
    expect(r.status).toBe(200);
    expect((await u.call('GET', '/api/me')).body.email).toBe('ama@atelier.test');
    expect((await owner.call('GET', '/api/me/passkeys')).body[0].last_used_at).not.toBeNull();
    // Replay of the same assertion: challenge already consumed.
    expect((await client(() => app).call('POST', '/api/auth/passkey/verify', { response: assertion })).status).toBe(401);
    // Signature counter that does not increase (cloned authenticator).
    const o2 = await u.call('POST', '/api/auth/passkey/options');
    expect((await u.call('POST', '/api/auth/passkey/verify', { response: authr.get(o2.body, { bumpCounter: false }) })).status).toBe(401);
    // Without user verification, a passkey alone does not sign in.
    const o3 = await u.call('POST', '/api/auth/passkey/options');
    expect((await u.call('POST', '/api/auth/passkey/verify', { response: authr.get(o3.body, { userVerified: false }) })).status).toBe(401);
    // Wrong key.
    const o4 = await u.call('POST', '/api/auth/passkey/options');
    expect((await u.call('POST', '/api/auth/passkey/verify', { response: authr.get(o4.body, { signer: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }) })).status).toBe(401);
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='auth.passkey_failed'`)).rows.length).toBeGreaterThan(0);
  });

  it('accepts a key as a second factor (password and e-mail code)', async () => {
    const u = client(() => app, '10.0.1.3');
    const first = await u.login('ama@atelier.test', ownerPassword);
    expect(first.status).toBe(401);
    expect(first.body.details).toMatchObject({ secondFactor: true, totp: false, passkey: true });
    expect(first.body.details.passkeyOptions.allowCredentials.length).toBe(1);
    const ok = await u.call('POST', '/api/auth/login', { email: 'ama@atelier.test', password: ownerPassword, passkey: authr.get(first.body.details.passkeyOptions) });
    expect(ok.status).toBe(200);
    // A passkey of another user is refused as second factor.
    await admin.call('POST', '/api/me/passkeys/register/options').then(async (o) => {
      const other = new SoftAuthenticator();
      expect((await admin.call('POST', '/api/me/passkeys/register/verify', { name: 'Admin', response: other.create(o.body) })).status).toBe(200);
      const v = client(() => app, '10.0.1.4');
      const f = await v.login('ama@atelier.test', ownerPassword);
      expect((await v.call('POST', '/api/auth/login', { email: 'ama@atelier.test', password: ownerPassword, passkey: other.get(f.body.details.passkeyOptions) })).status).toBe(401);
    });
    await forgetThrottle(ctx.db);
    const w = client(() => app, '10.0.1.5');
    await w.call('POST', '/api/auth/email-code', { email: 'ama@atelier.test' });
    const code = await lastCode(ctx.db, 'ama@atelier.test');
    const f = await w.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code });
    expect(f.body.details.passkey).toBe(true);
    expect((await w.call('POST', '/api/auth/email-code/verify', { email: 'ama@atelier.test', code, passkey: authr.get(f.body.details.passkeyOptions) })).status).toBe(200);
  });

  it("a session can only manage its own keys; an API token never can", async () => {
    const list = await owner.call('GET', '/api/me/passkeys');
    const adminList = await admin.call('GET', '/api/me/passkeys');
    expect((await owner.call('DELETE', `/api/me/passkeys/${adminList.body[0].id}`)).status).toBe(404);
    const t = await owner.call('POST', '/api/me/tokens', { name: 'Script', read_only: false });
    const r = await app.inject({ method: 'POST', url: '/api/me/passkeys/register/options', headers: { authorization: `Bearer ${t.body.token}` } });
    expect(r.statusCode).toBe(403);
    expect(list.body.length).toBe(1);
  });
});

describe('options de configuration', () => {
  let app2: any, ctx2: any;
  beforeAll(async () => {
    ({ app: app2, ctx: ctx2 } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: ORIGIN, authPassword: false, requireStaff2fa: true }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
    await seed(ctx2.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  });
  afterAll(async () => { await app2.close(); await ctx2.db.close(); });

  it('AUTH_PASSWORD=off rejects passwords; a passkey satisfies the mandatory staff 2FA', async () => {
    const u = client(() => app2);
    expect((await u.call('GET', '/api/auth/methods')).body.password).toBe(false);
    const r = await u.login('admin@navirack.test', 'admin-password-123');
    expect(r.status).toBe(403);
    expect((await ctx2.db.query(`SELECT 1 FROM sessions`)).rows.length).toBe(0);
    await u.call('POST', '/api/auth/email-code', { email: 'admin@navirack.test' });
    expect((await u.call('POST', '/api/auth/email-code/verify', { email: 'admin@navirack.test', code: await lastCode(ctx2.db, 'admin@navirack.test') })).status).toBe(200);
    expect((await u.call('GET', '/api/me')).body.require2fa).toBe(true);
    expect((await u.call('GET', '/api/clients')).status).toBe(403);
    const a = new SoftAuthenticator();
    const o = await u.call('POST', '/api/me/passkeys/register/options');
    expect(o.status).toBe(200);
    expect((await u.call('POST', '/api/me/passkeys/register/verify', { name: 'Clé USB', response: a.create(o.body) })).status).toBe(200);
    expect((await u.call('GET', '/api/me')).body.require2fa).toBe(false);
    expect((await u.call('GET', '/api/clients')).status).toBe(200);
    // The last second factor of a staff member cannot be removed.
    const pk = (await u.call('GET', '/api/me/passkeys')).body[0];
    expect((await u.call('DELETE', `/api/me/passkeys/${pk.id}`)).status).toBe(422);
  });

  it('AUTH_EMAIL_CODE=off rejects codes', async () => {
    const { loadConfig } = await import('./lib/core.js');
    expect(loadConfig({ AUTH_EMAIL_CODE: 'off', AUTH_PASSWORD: 'off' } as any)).toMatchObject({ authEmailCode: false, authPassword: false });
    expect(loadConfig({} as any)).toMatchObject({ authEmailCode: true, authPassword: true });
    ctx2.cfg.authEmailCode = false;
    expect((await client(() => app2).call('POST', '/api/auth/email-code', { email: 'admin@navirack.test' })).status).toBe(403);
    ctx2.cfg.authEmailCode = true;
  });
});
