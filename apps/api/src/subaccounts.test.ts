/**
 * Sub-accounts (role presets, « all sites », mail access) and traced support sessions (reason, read-only, history
 * shown to the customer). Plan 2.0, lane 2C, lot 1.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { presetPermissions } from './lib/members.js';

let app: any, ctx: any;
function client() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = client(), owner = client(), dev = client(), mailer = client(), stranger = client();
let clientId = 0, otherClientId = 0, siteA = 0, siteB = 0, otherSite = 0, devId = 0, mailId = 0, ownerId = 0;

async function newSite(c: ReturnType<typeof client>, cid: number, name: string) {
  const r = (await c.call('POST', '/api/sites', { client_id: cid, name, runtime_pack: 'php', mode: 'files' })).body;
  return r.site?.id ?? r.id;
}

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  const c = (await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } })).body;
  clientId = c.client.id; ownerId = c.owner.id;
  await owner.login('ama@atelier.test', c.initialPassword);
  siteA = await newSite(owner, clientId, 'Boutique');
  siteB = await newSite(owner, clientId, 'Blog');
  const o = (await admin.call('POST', '/api/clients', { name: 'Voisin', plan_id: plan.id, owner: { name: 'Ali', email: 'ali@voisin.test' } })).body;
  otherClientId = o.client.id;
  await stranger.login('ali@voisin.test', o.initialPassword);
  otherSite = await newSite(stranger, otherClientId, 'Ailleurs');
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('role presets', () => {
  it('maps each preset to site rights, view always included', () => {
    expect(presetPermissions({ preset: 'read' })).toEqual(['view', 'logs', 'backups.read']);
    expect(presetPermissions({ preset: 'mail' })).toEqual([]);
    expect(presetPermissions({ preset: 'custom', permissions: ['files'] })).toEqual(['view', 'files']);
    expect(presetPermissions({ preset: 'developer' })).not.toContain('access.manage');
  });
});

describe('sub-accounts', () => {
  it('an owner invites a developer on every site, present and future', async () => {
    const r = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Dev', email: 'dev@atelier.test', client_role: 'collaborator', access: { preset: 'developer', all_sites: true } });
    expect(r.status).toBe(200);
    devId = r.body.id;
    expect((await dev.login('dev@atelier.test', r.body.initialPassword)).status).toBe(200);
    const sites = (await dev.call('GET', '/api/sites')).body.map((s: any) => s.id).sort();
    expect(sites).toEqual([siteA, siteB].sort());
    // A new site is reachable at once, without touching the access.
    const siteC = await newSite(owner, clientId, 'Agenda');
    expect((await dev.call('GET', `/api/sites/${siteC}`)).status).toBe(200);
    // Never another customer's site.
    expect((await dev.call('GET', `/api/sites/${otherSite}`)).status).toBe(404);
  });

  it('the audit log records the access with its before and after', async () => {
    const r = await owner.call('PUT', `/api/clients/${clientId}/users/${devId}/access`, { preset: 'read', all_sites: false, site_ids: [siteA, otherSite] });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.sites).map(Number)).toEqual([siteA]); // the other customer's site is ignored
    expect(r.body.sites[siteA]).toEqual(['view', 'logs', 'backups.read']);
    expect((await dev.call('GET', `/api/sites/${siteB}`)).status).toBe(404);
    const ev = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='user.access_updated' ORDER BY id DESC LIMIT 1`)).rows[0].details;
    expect(ev.changes.map((c: any) => c.path)).toEqual(expect.arrayContaining(['all_sites', 'preset', 'sites']));
  });

  it('a read-only collaborator cannot deploy', async () => {
    const env = (await dev.call('GET', `/api/sites/${siteA}`)).body.environments[0];
    expect((await dev.call('POST', `/api/environments/${env.id}/deployments`, {})).status).toBe(403);
  });

  it('per-site edits turn the access into « custom » without « all sites »', async () => {
    await owner.call('PUT', `/api/clients/${clientId}/users/${devId}/access`, { preset: 'deploy', all_sites: true });
    expect((await owner.call('PUT', `/api/sites/${siteB}/permissions/${devId}`, { permissions: ['view'] })).status).toBe(200);
    const u = (await ctx.db.query(`SELECT member_preset, all_sites FROM users WHERE id=$1`, [devId])).rows[0];
    expect(u).toEqual({ member_preset: 'custom', all_sites: false });
  });

  it('the mail preset manages mail domains but sees no site', async () => {
    const r = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Courrier', email: 'mail@atelier.test', client_role: 'collaborator', access: { preset: 'mail', all_sites: true } });
    mailId = r.body.id;
    await mailer.login('mail@atelier.test', r.body.initialPassword);
    expect((await mailer.call('GET', '/api/sites')).body).toEqual([]);
    expect((await mailer.call('GET', '/api/mail/domains')).status).toBe(200);
    // A developer without mail access is refused.
    expect((await dev.call('GET', '/api/mail/domains')).status).toBe(403);
  });

  it('only an owner or the team sets an access, never a collaborator nor another customer', async () => {
    const body = { preset: 'developer', all_sites: true };
    expect((await dev.call('PUT', `/api/clients/${clientId}/users/${mailId}/access`, body)).status).toBe(403);
    expect((await stranger.call('PUT', `/api/clients/${clientId}/users/${mailId}/access`, body)).status).toBe(404);
    expect((await owner.call('PUT', `/api/clients/${clientId}/users/${ownerId}/access`, body)).status).toBe(404); // owners have every right
    expect((await admin.call('PUT', `/api/clients/${clientId}/users/${mailId}/access`, { preset: 'mail', all_sites: false })).status).toBe(200);
  });

  it('an owner cannot be invited with an access', async () => {
    const r = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Co', email: 'co@atelier.test', client_role: 'owner', access: { preset: 'read', all_sites: true } });
    expect(r.status).toBe(422);
  });
});

describe('support sessions', () => {
  it('need a reason', async () => {
    expect((await admin.call('POST', `/api/auth/impersonate/${ownerId}`, {})).status).toBe(422);
    expect((await admin.call('POST', `/api/auth/impersonate/${ownerId}`, { reason: 'abc' })).status).toBe(422);
  });

  it('a read-only session looks but changes nothing, then the customer sees it in their history', async () => {
    const support = client();
    await support.login('admin@navirack.test', 'admin-password-123');
    expect((await support.call('POST', `/api/auth/impersonate/${ownerId}`, { reason: 'Ticket 17: site lent', read_only: true })).status).toBe(200);
    const meImp = (await support.call('GET', '/api/me')).body;
    expect(meImp.impersonation).toEqual({ reason: 'Ticket 17: site lent', readOnly: true });
    expect((await support.call('GET', `/api/sites/${siteA}`)).status).toBe(200);
    const denied = await support.call('POST', '/api/sites', { client_id: clientId, name: 'Interdit', runtime_pack: 'php', mode: 'files' });
    expect(denied.status).toBe(403);
    // Starting another support session from inside one is refused.
    expect((await support.call('POST', `/api/auth/impersonate/${devId}`, { reason: 'Ticket 18' })).status).toBe(403);
    expect((await support.call('POST', '/api/auth/stop-impersonation')).status).toBe(200);
    const hist = (await owner.call('GET', '/api/me/support-access')).body;
    expect(hist[0]).toMatchObject({ reason: 'Ticket 17: site lent', read_only: true, user: 'ama@atelier.test', changes: 0 });
    expect(hist[0].ended_at).toBeTruthy();
  });

  it('a full session counts its changes; collaborators only see sessions on themselves', async () => {
    const support = client();
    await support.login('admin@navirack.test', 'admin-password-123');
    await support.call('POST', `/api/auth/impersonate/${ownerId}`, { reason: 'Ticket 19: ajouter un site' });
    expect((await support.call('POST', '/api/sites', { client_id: clientId, name: 'Aide', runtime_pack: 'php', mode: 'files' })).status).toBe(200);
    await support.call('POST', '/api/auth/stop-impersonation');
    const hist = (await owner.call('GET', '/api/me/support-access')).body;
    expect(hist[0]).toMatchObject({ reason: 'Ticket 19: ajouter un site', read_only: false });
    expect(hist[0].changes).toBeGreaterThan(0);
    expect((await dev.call('GET', '/api/me/support-access')).body).toEqual([]);
    expect((await stranger.call('GET', '/api/me/support-access')).body).toEqual([]);
  });
});
