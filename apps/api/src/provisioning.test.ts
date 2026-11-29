import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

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
const bearer = async (token: string, method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 80 && (await workOnce(ctx)) > 0; i++); };
const admin = actor(), reseller = actor();
let staffToken = '', staffRo = '', resellerToken = '', planA: any, planB: any, resellerId = 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plans = (await admin.call('GET', '/api/plans')).body;
  planA = plans[0]; planB = plans[1];
  staffToken = (await admin.call('POST', '/api/me/tokens', { name: 'WHMCS', read_only: false })).body.token;
  staffRo = (await admin.call('POST', '/api/me/tokens', { name: 'WHMCS lecture', read_only: true })).body.token;
  const r = await admin.call('POST', '/api/clients', { name: 'Agence Revente', plan_id: planA.id, owner: { name: 'Koffi', email: 'koffi@revente.test' } });
  resellerId = r.body.client.id;
  await admin.call('PUT', `/api/clients/${resellerId}/reseller`, { enabled: true, plan_ids: [planA.id], max_clients: 5 });
  await reseller.login('koffi@revente.test', r.body.initialPassword);
  resellerToken = (await reseller.call('POST', '/api/me/tokens', { name: 'WHMCS revendeur', read_only: false })).body.token;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

const createBody = (ref: string, email: string, extra: Record<string, unknown> = {}) =>
  ({ external_ref: ref, name: `Client ${ref}`, owner: { name: 'Awa', email }, plan: planA.name, site: { runtime_pack: 'php', domain: `site-${ref}.example.ci` }, ...extra });

describe('API de provisionnement (facturation)', () => {
  it('création idempotente : deux appels, un seul compte, mot de passe montré une fois', async () => {
    const one = await bearer(staffToken, 'POST', '/api/provisioning/accounts', createBody('101', 'awa@101.test'));
    expect(one.status).toBe(200);
    expect(one.body.created).toBe(true);
    expect(one.body.initialPassword).toBeTruthy();
    expect(one.body.account).toMatchObject({ external_ref: '101', status: 'active', plan_id: planA.id });
    expect(one.body.site.domains).toEqual(['site-101.example.ci']);
    const two = await bearer(staffToken, 'POST', '/api/provisioning/accounts', createBody('101', 'awa@101.test'));
    expect(two.status).toBe(200);
    expect(two.body.created).toBe(false);
    expect(two.body.initialPassword).toBeUndefined();
    expect(two.body.account.id).toBe(one.body.account.id);
    expect(two.body.site.id).toBe(one.body.site.id);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM clients WHERE external_ref='101'`)).rows[0].n).toBe(1);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [one.body.account.id])).rows[0].n).toBe(1);
    expect((await bearer(staffToken, 'GET', '/api/provisioning/accounts/101')).body.owner.email).toBe('awa@101.test');
    expect((await bearer(staffToken, 'GET', '/api/provisioning/plans')).body.scope).toBe('platform');
    // Unknown plan, bad reference.
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts', createBody('102', 'x@102.test', { plan: 'Inexistant' }))).status).toBe(422);
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts', createBody('a b', 'x@ab.test'))).status).toBe(422);
  });

  it('jeton en lecture seule refusé en écriture, accepté en lecture', async () => {
    expect((await bearer(staffRo, 'POST', '/api/provisioning/accounts', createBody('150', 'ro@150.test'))).status).toBe(403);
    expect((await bearer(staffRo, 'POST', '/api/provisioning/accounts/101/suspend', {})).status).toBe(403);
    expect((await bearer(staffRo, 'POST', '/api/provisioning/accounts/101/sso', {})).status).toBe(403);
    expect((await bearer(staffRo, 'GET', '/api/provisioning/accounts/101/usage')).status).toBe(200);
  });

  it('suspension, réactivation, résiliation douce (sauvegarde finale, données gardées)', async () => {
    await drain();
    const s = await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/suspend', { reason: 'Facture impayée' });
    expect(s.body).toMatchObject({ status: 'suspended', already: false });
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/suspend', {})).body.already).toBe(true);
    const u = await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/unsuspend', {});
    expect(u.body).toMatchObject({ status: 'active', already: false });
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/unsuspend', {})).body.already).toBe(true);

    const t = await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/terminate', { keep_days: 15 });
    expect(t.status).toBe(200);
    expect(t.body.status).toBe('terminated');
    expect(t.body.final_backups).toHaveLength(1);
    expect(new Date(t.body.purge_after).getTime() - Date.now()).toBeGreaterThan(14 * 86400_000);
    const bk = (await ctx.db.query(`SELECT * FROM backups WHERE id=$1`, [t.body.final_backups[0]])).rows[0];
    expect(bk.note).toContain('finale');
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM sites WHERE client_id=$1`, [t.body.id])).rows[0].n).toBe(1);
    expect((await ctx.db.query(`SELECT bool_and(disabled) AS d FROM users WHERE client_id=$1`, [t.body.id])).rows[0].d).toBe(true);
    const again = await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/terminate', {});
    expect(again.body).toMatchObject({ already: true, status: 'terminated' });
    // Terminated: no unsuspend, no SSO, no re-creation over it.
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/unsuspend', {})).status).toBe(409);
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts/101/sso', {})).status).toBe(409);
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts', createBody('101', 'awa@101.test'))).status).toBe(409);
    const audit = (await ctx.db.query(`SELECT action FROM audit_events WHERE client_id=$1`, [t.body.id])).rows.map((r: any) => r.action);
    expect(audit).toEqual(expect.arrayContaining(['client.created', 'client.suspended', 'client.active', 'client.terminated']));
  });

  it('changement de forfait : refusé sous l\'usage, appliqué sinon', async () => {
    const c = (await bearer(staffToken, 'POST', '/api/provisioning/accounts', createBody('200', 'awa@200.test', { site: undefined }))).body;
    const cid = c.account.id;
    await ctx.db.query(`UPDATE plans SET max_sites=1 WHERE id=$1`, [planB.id]);
    await ctx.db.query(`UPDATE plans SET max_sites=5 WHERE id=$1`, [planA.id]);
    const owner = actor();
    await owner.login('awa@200.test', c.initialPassword);
    for (const name of ['Vitrine', 'Boutique']) expect((await owner.call('POST', '/api/sites', { client_id: cid, name, runtime_pack: 'php', mode: 'files' })).status).toBe(200);
    const down = await bearer(staffToken, 'POST', '/api/provisioning/accounts/200/plan', { plan_id: planB.id });
    expect(down.status).toBe(409);
    expect(down.body.error).toContain('2 sites');
    expect((await ctx.db.query(`SELECT plan_id FROM clients WHERE id=$1`, [cid])).rows[0].plan_id).toBe(planA.id);
    await ctx.db.query(`UPDATE plans SET max_sites=3 WHERE id=$1`, [planB.id]);
    const ok = await bearer(staffToken, 'POST', '/api/provisioning/accounts/200/plan', { plan: planB.name });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ plan_id: planB.id, changed: true });
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts/200/plan', { plan_id: planB.id })).body.changed).toBe(false);

    const usage = (await bearer(staffToken, 'GET', '/api/provisioning/accounts/200/usage')).body;
    expect(usage).toMatchObject({ sites: 2, sites_max: 3, mailboxes: 0, bandwidth_mb: null });
    expect(typeof usage.disk_mb).toBe('number');
    const all = (await bearer(staffToken, 'GET', '/api/provisioning/usage')).body;
    expect(all.map((x: any) => x.external_ref)).toEqual(expect.arrayContaining(['101', '200']));
  });

  it('SSO : usage unique, 60 s, lié au propriétaire, audité ; jamais vers un compte de l\'équipe', async () => {
    const link = await bearer(staffToken, 'POST', '/api/provisioning/accounts/200/sso', {});
    expect(link.status).toBe(200);
    expect(link.body.expires_in).toBe(60);
    const token = new URL(link.body.url).searchParams.get('token')!;
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM sso_tokens WHERE token_hash=$1`, [token])).rows[0].n).toBe(0);
    const open = await app.inject({ method: 'GET', url: `/api/auth/sso?token=${token}` });
    expect(open.statusCode).toBe(302);
    expect(open.headers.location).toBe('/');
    const cookie = String(open.headers['set-cookie']).split(';')[0];
    const who = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(JSON.parse(who.body)).toMatchObject({ email: 'awa@200.test', impersonatorId: null });
    // Second use refused.
    const reuse = await app.inject({ method: 'GET', url: `/api/auth/sso?token=${token}` });
    expect(reuse.headers.location).toBe('/login?sso=invalid');
    expect(reuse.headers['set-cookie']).toBeUndefined();
    // Expired.
    const late = await bearer(staffToken, 'POST', '/api/provisioning/accounts/200/sso', {});
    await ctx.db.query(`UPDATE sso_tokens SET expires_at=now() - interval '1 second' WHERE used_at IS NULL`);
    const lateTok = new URL(late.body.url).searchParams.get('token')!;
    expect((await app.inject({ method: 'GET', url: `/api/auth/sso?token=${lateTok}` })).headers.location).toBe('/login?sso=invalid');
    // Audited: who issued, for whom, from where.
    const issued = (await ctx.db.query(`SELECT * FROM audit_events WHERE action='auth.sso_issued' ORDER BY id`)).rows[0];
    const adminId = (await ctx.db.query(`SELECT id FROM users WHERE email='admin@gsm.test'`)).rows[0].id;
    expect(issued.actor_id).toBe(adminId);
    expect(issued.details.email).toBe('awa@200.test');
    expect(issued.ip).toBeTruthy();
    const login = (await ctx.db.query(`SELECT * FROM audit_events WHERE action='auth.login' AND details->>'method'='sso'`)).rows;
    expect(login).toHaveLength(1);
    expect(login[0].details.issued_by).toBe(adminId);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='auth.sso_failed'`)).rows[0].n).toBe(2);
    // Even if a staff user were attached to a client as its owner, no link is issued for it.
    const cid = (await bearer(staffToken, 'GET', '/api/provisioning/accounts/200')).body.id;
    await ctx.db.query(`UPDATE users SET disabled=TRUE WHERE client_id=$1`, [cid]);
    await ctx.db.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_check`);
    await ctx.db.query(`INSERT INTO users (email, name, password_hash, role, client_id, client_role) VALUES ('tech@gsm.test','Tech','x','technician',$1,'owner')`, [cid]);
    expect((await bearer(staffToken, 'POST', '/api/provisioning/accounts/200/sso', {})).status).toBe(403);
    await ctx.db.query(`DELETE FROM users WHERE email='tech@gsm.test'`);
    await ctx.db.query(`UPDATE users SET disabled=FALSE WHERE client_id=$1`, [cid]);
  });

  it('jeton de revendeur : seulement ses propres clients, ses forfaits, son quota', async () => {
    expect((await bearer(resellerToken, 'GET', '/api/provisioning/plans')).body).toMatchObject({ scope: 'reseller', plans: [{ id: planA.id }] });
    // Same external_ref as a platform account: a separate scope, a separate account.
    const c = await bearer(resellerToken, 'POST', '/api/provisioning/accounts', createBody('200', 'sub@200.test', { site: { runtime_pack: 'php' } }));
    expect(c.status).toBe(200);
    expect(c.body.created).toBe(true);
    expect(c.body.account.parent_id).toBe(resellerId);
    expect(c.body.site).toBeTruthy();
    const site = (await ctx.db.query(`SELECT * FROM audit_events WHERE action='site.created' AND client_id=$1`, [c.body.account.id])).rows[0];
    expect(site.impersonator_id).toBe((await ctx.db.query(`SELECT id FROM users WHERE email='koffi@revente.test'`)).rows[0].id);
    // A plan the platform did not allow.
    expect((await bearer(resellerToken, 'POST', '/api/provisioning/accounts', createBody('201', 'sub@201.test', { plan: planB.name }))).status).toBe(422);
    expect((await bearer(resellerToken, 'POST', '/api/provisioning/accounts/200/plan', { plan_id: planB.id })).status).toBe(422);
    // Platform accounts are invisible to the reseller, and the reseller's accounts to the platform scope.
    expect((await bearer(resellerToken, 'GET', '/api/provisioning/accounts/101')).status).toBe(404);
    expect((await bearer(resellerToken, 'POST', '/api/provisioning/accounts/101/suspend', {})).status).toBe(404);
    expect((await bearer(resellerToken, 'GET', '/api/provisioning/usage')).body.map((x: any) => x.external_ref)).toEqual(['200']);
    expect((await bearer(staffToken, 'GET', '/api/provisioning/accounts/200')).body.parent_id).toBeNull();
    // It manages its own.
    expect((await bearer(resellerToken, 'POST', '/api/provisioning/accounts/200/suspend', {})).body.status).toBe('suspended');
    expect((await bearer(resellerToken, 'POST', '/api/provisioning/accounts/200/sso', {})).status).toBe(200);
    // A non-reseller client's token gets nothing.
    const plain = actor();
    const p = await admin.call('POST', '/api/clients', { name: 'Simple', plan_id: planA.id, owner: { name: 'Ali', email: 'ali@simple.test' } });
    await plain.login('ali@simple.test', p.body.initialPassword);
    const tr = await plain.call('POST', '/api/me/tokens', { name: 'Script', read_only: false });
    expect(tr.status).toBe(200);
    const tok = tr.body.token;
    expect((await bearer(tok, 'GET', '/api/provisioning/plans')).status).toBe(403);
    expect((await bearer(tok, 'POST', '/api/provisioning/accounts', createBody('300', 'x@300.test'))).status).toBe(403);
    // A suspended reseller cannot provision.
    await admin.call('POST', `/api/clients/${resellerId}/status`, { status: 'suspended', reason: 'Impayé' });
    expect((await bearer(resellerToken, 'POST', '/api/provisioning/accounts', createBody('202', 'sub@202.test'))).status).toBe(409);
  });
});
