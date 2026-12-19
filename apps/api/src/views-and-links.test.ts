/** Simple or full view per person, help links and custom buttons of the panel (plan 2.0, lane 2C, lot 2). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { panelLinksSchema, setPanelLinksResolver } from './lib/panel-links.js';
import { hashPassword } from './services/auth.js';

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
const admin = client(), owner = client(), tech = client();
let clientId = 0, ownerId = 0;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[1];
  const c = (await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } })).body;
  clientId = c.client.id; ownerId = c.owner.id;
  await owner.login('ama@atelier.test', c.initialPassword);
  await ctx.db.query(`INSERT INTO users (email, name, password_hash, role) VALUES ('tech@navirack.test','Tech',$1,'technician')`, [await hashPassword('tech-password-12345')]);
  expect((await tech.login('tech@navirack.test', 'tech-password-12345')).status).toBe(200);
});
afterAll(async () => { setPanelLinksResolver(null); await app.close(); await ctx.db.close(); });

describe('simple or full view', () => {
  it('defaults to simple for a customer and full for the team', async () => {
    expect((await owner.call('GET', '/api/me')).body).toMatchObject({ uiMode: 'simple', uiModeChosen: false });
    expect((await admin.call('GET', '/api/me')).body).toMatchObject({ uiMode: 'full', uiModeChosen: false });
  });

  it('each person keeps their choice, and can go back to the default', async () => {
    expect((await owner.call('PUT', '/api/me/preferences', { ui_mode: 'full' })).body).toEqual({ ui_mode: 'full', chosen: true });
    expect((await owner.call('GET', '/api/me')).body.uiMode).toBe('full');
    await owner.call('PUT', '/api/me/preferences', { ui_mode: null });
    expect((await owner.call('GET', '/api/me')).body).toMatchObject({ uiMode: 'simple', uiModeChosen: false });
    expect((await owner.call('PUT', '/api/me/preferences', { ui_mode: 'expert' })).status).toBe(422);
  });

  it('a support session never changes the customer\'s choice', async () => {
    const support = client();
    await support.login('admin@navirack.test', 'admin-password-123');
    await support.call('POST', `/api/auth/impersonate/${ownerId}`, { reason: 'Ticket 5: vue', read_only: false });
    expect((await support.call('PUT', '/api/me/preferences', { ui_mode: 'full' })).status).toBe(403);
    await support.call('POST', '/api/auth/stop-impersonation');
  });
});

describe('help links and custom buttons', () => {
  const links = {
    help: [{ label: 'Centre d\'aide', url: 'https://aide.example.com' }],
    buttons: [
      { id: 'stats', label: 'Statistiques', url: 'https://stats.example.com/?d={domain}&c={client}', place: 'site', audience: 'everyone', icon: 'chart' },
      { id: 'desk', label: 'Tickets', url: 'https://desk.example.com/', place: 'menu', audience: 'customers', icon: 'ticket' },
      { id: 'grafana', label: 'Grafana', url: 'https://grafana.example.com/d/{environment_id}', place: 'environment', audience: 'team', icon: 'tool' },
    ],
  };

  it('refuses scripts, unknown placeholders and credentials in addresses', () => {
    const bad = (url: string) => panelLinksSchema.safeParse({ help: [], buttons: [{ id: 'x', label: 'X', url, place: 'site' }] }).success;
    expect(bad('javascript:alert(1)')).toBe(false);
    expect(bad('data:text/html,hi')).toBe(false);
    expect(bad('https://ex.com/{password}')).toBe(false);
    expect(bad('https://user:pw@ex.com/')).toBe(false);
    expect(bad('https://{domain}/wp-admin')).toBe(true);
    expect(panelLinksSchema.safeParse({ buttons: [links.buttons[0], links.buttons[0]] }).success).toBe(false);
  });

  it('only a superadmin sets them; the change is audited', async () => {
    expect((await owner.call('PUT', '/api/settings/panel-links', links)).status).toBe(403);
    expect((await tech.call('PUT', '/api/settings/panel-links', links)).status).toBe(403);
    expect((await admin.call('PUT', '/api/settings/panel-links', { ...links, buttons: [{ ...links.buttons[0], url: 'javascript:x' }] })).status).toBe(422);
    expect((await admin.call('PUT', '/api/settings/panel-links', links)).status).toBe(200);
    const ev = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='settings.panel_links' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(ev.details.changes.length).toBeGreaterThan(0);
  });

  it('each person sees the buttons of their audience', async () => {
    const forOwner = (await owner.call('GET', '/api/panel-links')).body;
    expect(forOwner.help).toEqual(links.help);
    expect(forOwner.buttons.map((b: any) => b.id).sort()).toEqual(['desk', 'stats']);
    const forTeam = (await admin.call('GET', '/api/panel-links')).body;
    expect(forTeam.buttons.map((b: any) => b.id).sort()).toEqual(['grafana', 'stats']);
  });

  it('a reseller\'s own links replace the platform\'s for its customers', async () => {
    setPanelLinksResolver(async (_q, cid) => (cid === clientId ? { help: [{ label: 'Support Revendeur', url: 'https://revendeur.example.com' }], buttons: [] } : null));
    const forOwner = (await owner.call('GET', '/api/panel-links')).body;
    expect(forOwner).toEqual({ help: [{ label: 'Support Revendeur', url: 'https://revendeur.example.com' }], buttons: [] });
    expect((await admin.call('GET', '/api/panel-links')).body.help).toEqual(links.help);
    setPanelLinksResolver(null);
  });
});
