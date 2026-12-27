import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { usePasswordLink } from './services/password-links.js';

let app: any, ctx: any;
function client(getApp: () => any) {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await getApp().inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = client(() => app), owner = client(() => app), other = client(() => app);
let ownerPw = '', clientId = 0, ownerId = 0, envId = 0, siteId = 0, publicEnvId = 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  const c = (await admin.call('POST', '/api/clients', { name: 'Discret', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@discret.test' } })).body;
  clientId = c.client.id; ownerId = c.owner.id; ownerPw = c.initialPassword;
  expect((await owner.login('kofi@discret.test', c.initialPassword)).status).toBe(200);
  const s = (await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Secret', runtime_pack: 'php', mode: 'files' })).body;
  siteId = s.site?.id ?? s.id; envId = s.environment.id;
  const p = (await admin.call('POST', '/api/clients', { name: 'Ouvert', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@ouvert.test' } })).body;
  publicEnvId = (await admin.call('POST', '/api/sites', { client_id: p.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('private customers', () => {
  it('the team sees everything while the customer is not private', async () => {
    expect((await admin.call('GET', `/api/environments/${envId}`)).status).toBe(200);
  });

  it('an owner turns private mode on; the team then loses the resources but keeps the account', async () => {
    const r = await owner.call('PUT', `/api/clients/${clientId}/private`, { enabled: true });
    expect(r.status).toBe(200);
    expect(r.body.private).toBe(true);
    expect((await admin.call('GET', `/api/environments/${envId}`)).status).toBe(404);
    expect((await admin.call('GET', `/api/sites/${siteId}`)).status).toBe(404);
    expect((await admin.call('GET', `/api/environments/${envId}/backups`)).status).toBe(404);
    const sites = (await admin.call('GET', '/api/sites')).body.map((s: any) => s.id);
    expect(sites).not.toContain(siteId);
    expect((await admin.call('GET', `/api/environments/${publicEnvId}`)).status).toBe(200);
    // The account itself stays visible, with its usage and status.
    const list = (await admin.call('GET', '/api/clients')).body.find((c: any) => c.id === clientId);
    expect(list).toMatchObject({ private: true, sites: 1 });
    // The customer keeps every right on its own resources.
    expect((await owner.call('GET', `/api/environments/${envId}`)).status).toBe(200);
  });

  it('the team cannot sign in as its users, add users, reset passwords or create sites for it', async () => {
    expect((await admin.call('POST', `/api/auth/impersonate/${ownerId}`)).status).toBe(403);
    expect((await admin.call('POST', `/api/clients/${clientId}/users`, { name: 'Intrus', email: 'intrus@x.test', client_role: 'owner' })).status).toBe(403);
    const reset = await admin.call('POST', `/api/clients/${clientId}/users/${ownerId}/reset-password`);
    expect(reset.status).toBe(404);
    expect((await admin.call('POST', '/api/sites', { client_id: clientId, name: 'Autre', runtime_pack: 'php', mode: 'files' })).status).toBe(404);
  });

  it('a webhook of the team hears of the account only, and the software list names nothing of it', async () => {
    const hook = (await ctx.db.query(`INSERT INTO webhooks (url, secret_enc, events) VALUES ('https://hooks.test/x','x','{*}') RETURNING id`)).rows[0].id;
    const { audit } = await import('./lib/core.js');
    const plain = (await ctx.db.query(`SELECT client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [publicEnvId])).rows[0].client_id;
    await audit(ctx.db, { clientId, environmentId: envId, action: 'cron.created', details: { name: 'secret' } });
    await audit(ctx.db, { clientId, action: 'mail.domain_created', details: { domain: 'secret.test' } });
    await audit(ctx.db, { clientId, action: 'client.suspended' });
    await audit(ctx.db, { clientId: plain, environmentId: publicEnvId, action: 'cron.created' });
    await audit(ctx.db, { action: 'server.health_alert' });
    const got = (await ctx.db.query(`SELECT event, (payload->>'client_id')::int AS c FROM webhook_deliveries WHERE webhook_id=$1 ORDER BY id`, [hook])).rows;
    expect(got).toEqual([{ event: 'client.suspended', c: clientId }, { event: 'cron.created', c: plain }, { event: 'server.health_alert', c: null }]);
    await ctx.db.query(`DELETE FROM webhooks WHERE id=$1`, [hook]);
    const server = (await ctx.db.query(`SELECT id FROM servers LIMIT 1`)).rows[0].id;
    await ctx.db.query(`INSERT INTO service_instances (slug, server_id, client_id, name, source, template, values_enc, scope, status) VALUES ('svc-priv',$1,$2,'Coffre secret','image','{}','','client','running')`, [server, clientId]);
    expect(JSON.stringify((await admin.call('GET', '/api/software')).body)).not.toContain('Coffre secret');
    expect(JSON.stringify((await owner.call('GET', '/api/software')).body)).toContain('Coffre secret');
  });

  it('a collaborator hears only of the services of their sites', async () => {
        const user = (await ctx.db.query(`INSERT INTO users (email, name, role, client_id, client_role, password_hash) SELECT 'collab@discret.test','Collab','client',$1,'collaborator', password_hash FROM users WHERE id=$2 RETURNING id`, [clientId, ownerId])).rows[0].id;
    await ctx.db.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,'["view"]')`, [user, siteId]);
    const collab = client(() => app);
    expect((await collab.login('collab@discret.test', ownerPw)).status).toBe(200);
    await ctx.db.query(`UPDATE service_instances SET status='failed', last_job='j', updated_at=now() WHERE slug='svc-priv'`);
    const seen = async () => Promise.all(['/api/search?q=coffre', '/api/activity', '/api/software'].map(async (u) => {
      const r = await collab.call('GET', u); expect([u, r.status, r.body.error]).toEqual([u, 200, undefined]); return JSON.stringify(r.body).includes('Coffre secret');
    }));
    expect(await seen()).toEqual([false, false, false]);
    const svc = (await ctx.db.query(`SELECT id FROM service_instances WHERE slug='svc-priv'`)).rows[0].id;
    await ctx.db.query(`INSERT INTO service_connections (instance_id, environment_id, alias) VALUES ($1,$2,'x')`, [svc, envId]);
    expect(await seen()).toEqual([true, true, true]);
    await ctx.db.query(`DELETE FROM service_instances WHERE id=$1`, [svc]);
    await ctx.db.query(`DELETE FROM users WHERE id=$1`, [user]);
  });

  it('an AI access of the team limited to one customer is a stranger to the others', async () => {
    const { hiddenFromStaff } = await import('./app-context.js');
    const plain = (await ctx.db.query(`SELECT client_id FROM environments e JOIN sites s ON s.id=e.site_id WHERE e.id=$1`, [publicEnvId])).rows[0].client_id;
    const ai = (clientIds: number[]) => ({ id: 1, role: 'superadmin', clientId: null, token: { id: 1, readOnly: true, ai: { clientIds, siteIds: [] } } }) as any;
    expect(await hiddenFromStaff(ctx.db, ai([plain]), plain)).toBe(false);
    expect(await hiddenFromStaff(ctx.db, ai([999]), plain)).toBe(true);
    expect(await hiddenFromStaff(ctx.db, ai([]), plain)).toBe(false);
  });

  it('the team can still suspend the account', async () => {
    const r = await admin.call('POST', `/api/clients/${clientId}/status`, { status: 'suspended', reason: 'impayé' });
    expect(r.status).toBe(200);
    expect((await admin.call('POST', `/api/clients/${clientId}/status`, { status: 'active', reason: 'payé' })).status).toBe(200);
  });

  it('only an owner lifts private mode; the team never can', async () => {
    const r = await admin.call('PUT', `/api/clients/${clientId}/private`, { enabled: false });
    expect(r.status).toBe(403);
    expect((await owner.call('PUT', `/api/clients/${clientId}/private`, { enabled: false })).body.private).toBe(false);
    expect((await admin.call('GET', `/api/environments/${envId}`)).status).toBe(200);
  });

  it('a customer created private gets no initial password handed to the team', async () => {
    const plan = (await admin.call('GET', '/api/plans')).body[0];
    const r = await admin.call('POST', '/api/clients', { name: 'Coffre', plan_id: plan.id, private: true, owner: { name: 'Yao', email: 'yao@coffre.test' } });
    expect(r.status).toBe(200);
    expect(r.body.initialPassword).toBeUndefined();
    expect(r.body.client.private).toBe(true);
    const audit = (await admin.call('GET', '/api/audit')).body.filter((e: any) => e.client_id === r.body.client.id).map((e: any) => e.action);
    expect(audit).toContain('client.created');
  });
});

describe('administrators', () => {
  it('an administrator invites another administrator, who chooses a password from the e-mail', async () => {
    const r = await admin.call('POST', '/api/team', { name: 'Bintou', email: 'bintou@navirack.test', role: 'superadmin' });
    expect(r.status).toBe(200);
    expect(r.body.initialPassword).toBeUndefined();
    const team = (await admin.call('GET', '/api/team')).body;
    expect(team.can_manage).toBe(true);
    expect(team.members.find((m: any) => m.email === 'bintou@navirack.test')).toMatchObject({ role: 'superadmin', invitation_pending: true, invited_by: 'Administrateur' });
    // Accept the invitation: the link token is in the outbox body.
    const mail = (await ctx.db.query(`SELECT body FROM mail_outbox WHERE to_address='bintou@navirack.test' ORDER BY id DESC LIMIT 1`)).rows[0];
    const token = /set-password\?t(?:oken)?=([A-Za-z0-9_-]+)/.exec(mail.body)?.[1] ?? /#([A-Za-z0-9_-]{20,})/.exec(mail.body)?.[1];
    expect(token).toBeTruthy();
    await usePasswordLink(ctx.db, token!, 'bintou-strong-password-1', null);
    expect((await other.login('bintou@navirack.test', 'bintou-strong-password-1')).status).toBe(200);
    expect((await other.call('GET', '/api/team')).body.can_manage).toBe(true);
  });

  it('a technician sees the team but cannot change it', async () => {
    const r = await admin.call('POST', '/api/team', { name: 'Tech', email: 'tech@navirack.test', role: 'technician' });
    await ctx.db.query(`UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE email='bintou@navirack.test') WHERE id=$1`, [r.body.id]);
    const tech = client(() => app);
    expect((await tech.login('tech@navirack.test', 'bintou-strong-password-1')).status).toBe(200);
    expect((await tech.call('GET', '/api/team')).body.can_manage).toBe(false);
    expect((await tech.call('POST', '/api/team', { name: 'X', email: 'x@navirack.test', role: 'superadmin' })).status).toBe(403);
  });

  it('keeps at least one active administrator and stops the sessions of a disabled member', async () => {
    const members = (await admin.call('GET', '/api/team')).body.members;
    const bintou = members.find((m: any) => m.email === 'bintou@navirack.test');
    const me = members.find((m: any) => m.me);
    expect((await admin.call('PATCH', `/api/team/${me.id}`, { disabled: true })).status).toBe(422);
    expect((await admin.call('PATCH', `/api/team/${bintou.id}`, { disabled: true })).status).toBe(200);
    expect((await other.call('GET', '/api/team')).status).toBe(401);
    // Bintou disabled: the seed admin is the last one, Bintou cannot demote them (and is signed out anyway).
    await ctx.db.query(`UPDATE users SET disabled=FALSE WHERE id=$1`, [bintou.id]);
    await other.login('bintou@navirack.test', 'bintou-strong-password-1');
    expect((await other.call('PATCH', `/api/team/${me.id}`, { role: 'technician' })).status).toBe(200);
    expect((await other.call('DELETE', `/api/team/${me.id}`)).status).toBe(200);
    expect((await other.call('DELETE', `/api/team/${bintou.id}`)).status).toBe(422);
  });
});

describe('a customer who joins the team', () => {
  const ama = client(() => app), yao = client(() => app);
  let doubleId = 0, yaoId = 0;
  beforeAll(async () => {
    // Bintou (`other`) is the administrator left after the previous block.
    const plan = (await other.call('GET', '/api/plans')).body[1];
    const c = (await other.call('POST', '/api/clients', { name: 'Double', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@double.test' } })).body;
    doubleId = c.client.id;
    expect((await ama.login('ama@double.test', c.initialPassword)).status).toBe(200);
    const u = (await ama.call('POST', `/api/clients/${doubleId}/users`, { name: 'Yao', email: 'yao@double.test', client_role: 'owner' })).body;
    yaoId = u.id;
    await ctx.db.query(`UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE email='bintou@navirack.test') WHERE id=$1`, [yaoId]);
  });

  it('is added with the same account, and an e-mail tells them', async () => {
    const r = await other.call('POST', '/api/team', { name: 'Yao', email: 'YAO@double.test', role: 'superadmin' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: yaoId, existing_account: true });
    expect((await other.call('POST', '/api/team', { name: 'Yao', email: 'yao@double.test', role: 'technician' })).status).toBe(409);
    const team = (await other.call('GET', '/api/team')).body.members;
    expect(team.find((m: any) => m.id === yaoId)).toMatchObject({ role: 'superadmin', customer_name: 'Double' });
    const mail = (await ctx.db.query(`SELECT subject FROM mail_outbox WHERE to_address='yao@double.test' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(mail).toBeTruthy();
  });

  it('signs in on the team side, then switches to their customer area and back', async () => {
    expect((await yao.login('yao@double.test', 'bintou-strong-password-1')).status).toBe(200);
    let me = (await yao.call('GET', '/api/me')).body;
    expect(me).toMatchObject({ role: 'superadmin', clientId: null, spaces: { staff: 'superadmin', clientId: doubleId } });
    expect((await yao.call('GET', '/api/team')).status).toBe(200);
    expect((await yao.call('PUT', '/api/me/space', { space: 'client' })).status).toBe(200);
    me = (await yao.call('GET', '/api/me')).body;
    expect(me).toMatchObject({ role: 'client', clientId: doubleId, clientRole: 'owner', spaces: { staff: 'superadmin' } });
    expect((await yao.call('GET', '/api/team')).status).toBe(403);
    expect((await yao.call('PUT', '/api/me/space', { space: 'staff' })).status).toBe(200);
    expect((await yao.call('GET', '/api/me')).body.role).toBe('superadmin');
    // A plain customer has one space only.
    expect((await ama.call('PUT', '/api/me/space', { space: 'staff' })).status).toBe(403);
  });

  it('cannot be reset, removed or impersonated through the customer account', async () => {
    expect((await ama.call('POST', `/api/clients/${doubleId}/users/${yaoId}/reset-password`)).status).toBe(403);
    expect((await ama.call('DELETE', `/api/clients/${doubleId}/users/${yaoId}`)).status).toBe(403);
    expect((await other.call('POST', `/api/auth/impersonate/${yaoId}`)).status).toBe(403);
  });

  it('removing them from the team keeps their customer account', async () => {
    expect((await other.call('PATCH', `/api/team/${yaoId}`, { disabled: true })).status).toBe(422);
    expect((await other.call('DELETE', `/api/team/${yaoId}`)).status).toBe(200);
    expect((await yao.call('GET', '/api/team')).status).toBe(401);
    expect((await yao.login('yao@double.test', 'bintou-strong-password-1')).status).toBe(200);
    const me = (await yao.call('GET', '/api/me')).body;
    expect(me).toMatchObject({ role: 'client', clientId: doubleId });
    expect(me.spaces).toBeUndefined();
  });
});
