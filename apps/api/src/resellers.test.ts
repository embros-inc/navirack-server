import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

const orch = new FakeOrchestrator();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), reseller = actor(), sub = actor(), anon = actor();
let resellerId = 0, planA = 0, planB = 0;
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plans = (await admin.call('GET', '/api/plans')).body;
  planA = plans[0].id; planB = plans[1]?.id ?? plans[0].id;
  // The reseller's own plan has no cron: its clients can never get it either.
  await ctx.db.query(`UPDATE plans SET disabled_features='{cron}' WHERE id=$1`, [planB]);
  const c = await admin.call('POST', '/api/clients', { name: 'Agence Web Abidjan', plan_id: planB, owner: { name: 'Koffi', email: 'koffi@agence.test' } });
  resellerId = c.body.client.id;
  await reseller.login('koffi@agence.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('revendeurs et marque blanche', () => {
  it('seule la plateforme fait d\'un client un revendeur, avec ses forfaits et quotas', async () => {
    expect((await reseller.call('GET', '/api/reseller')).status).toBe(403);
    expect((await reseller.call('PUT', `/api/clients/${resellerId}/reseller`, { enabled: true, plan_ids: [planA] })).status).toBe(403);
    expect((await admin.call('PUT', `/api/clients/${resellerId}/reseller`, { enabled: true, plan_ids: [] })).status).toBe(422);
    expect((await admin.call('PUT', `/api/clients/${resellerId}/reseller`, { enabled: true, plan_ids: [planA], max_clients: 2, max_sites: 2 })).status).toBe(200);
    const r = await reseller.call('GET', '/api/reseller');
    expect(r.status).toBe(200);
    expect(r.body.plans.map((p: any) => p.id)).toEqual([planA]);
    expect(r.body.quotas.clients).toEqual({ used: 0, max: 2 });
    expect(r.body.features).not.toContain('cron');
  });

  it('le revendeur crée ses clients sur les forfaits permis, dans son quota', async () => {
    expect((await reseller.call('POST', '/api/reseller/clients', { name: 'Boulangerie', plan_id: 99999, owner: { name: 'Aya', email: 'aya@boul.test' } })).status).toBe(422);
    const c = await reseller.call('POST', '/api/reseller/clients', { name: 'Boulangerie', plan_id: planA, owner: { name: 'Aya', email: 'aya@boul.test' }, disabled_features: ['ssh'] });
    expect(c.status).toBe(200);
    await sub.login('aya@boul.test', c.body.initialPassword);
    const m = (await sub.call('GET', '/api/me')).body;
    expect(m.client.parent_id).toBe(resellerId);
    // The plan allows cron, the reseller's plan does not; ssh was withheld by the reseller.
    expect(m.features).not.toContain('cron');
    expect(m.features).not.toContain('ssh');
    expect(m.features).toContain('wordpress');
    // A sub-client sees neither the reseller console nor other clients.
    expect((await sub.call('GET', '/api/reseller')).status).toBe(403);
    expect((await sub.call('GET', `/api/clients/${resellerId}`)).status).toBe(404);
    await reseller.call('POST', '/api/reseller/clients', { name: 'Pressing', plan_id: planA, owner: { name: 'Ali', email: 'ali@press.test' } });
    const third = await reseller.call('POST', '/api/reseller/clients', { name: 'Garage', plan_id: planA, owner: { name: 'Ben', email: 'ben@garage.test' } });
    expect(third.status).toBe(409);
    expect(third.body.error).toContain('Quota de clients');
    // Staff sees the tree.
    const list = (await admin.call('GET', '/api/clients')).body;
    expect(list.find((x: any) => x.id === resellerId).sub_clients).toBe(2);
    expect(list.find((x: any) => x.name === 'Boulangerie').parent_name).toBe('Agence Web Abidjan');
    // A sub-client cannot become a reseller.
    expect((await admin.call('PUT', `/api/clients/${m.clientId}/reseller`, { enabled: true, plan_ids: [planA] })).status).toBe(422);
  });

  it('le quota de sites couvre le revendeur et tous ses clients', async () => {
    const me = (await sub.call('GET', '/api/me')).body;
    expect((await sub.call('POST', '/api/sites', { client_id: me.clientId, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).status).toBe(200);
    expect((await reseller.call('POST', '/api/sites', { client_id: resellerId, name: 'Agence', runtime_pack: 'php', mode: 'files' })).status).toBe(200);
    const over = await sub.call('POST', '/api/sites', { client_id: me.clientId, name: 'Boutique', runtime_pack: 'php', mode: 'files' });
    expect(over.status).toBe(409);
    expect(over.body.error).toContain('Quota de sites du revendeur');
  });

  it('« se connecter en tant que » un client, journalisé, puis retour à la console revendeur', async () => {
    const list = (await reseller.call('GET', '/api/reseller')).body.clients;
    const boul = list.find((c: any) => c.name === 'Boulangerie');
    const imp = await reseller.call('POST', `/api/reseller/clients/${boul.id}/impersonate`);
    expect(imp.status).toBe(200);
    const m = (await reseller.call('GET', '/api/me')).body;
    expect(m.clientId).toBe(boul.id);
    expect(m.impersonatorId).toBeTruthy();
    // While connected as the client, the reseller console is closed.
    expect((await reseller.call('GET', '/api/reseller')).status).toBe(403);
    const back = await reseller.call('POST', '/api/auth/stop-impersonation');
    expect(back.body.redirect).toBe('/reseller');
    expect((await reseller.call('GET', '/api/me')).body.clientId).toBe(resellerId);
    const ev = (await ctx.db.query(`SELECT * FROM audit_events WHERE action='auth.impersonate' AND client_id=$1`, [boul.id])).rows;
    expect(ev.length).toBe(1);
    // Another reseller's client cannot be reached.
    expect((await reseller.call('POST', `/api/reseller/clients/${resellerId}/impersonate`)).status).toBe(404);
  });

  it('la marque du revendeur s\'applique à ses clients, à leurs e-mails et à son nom d\'hôte', async () => {
    expect((await reseller.call('PUT', '/api/reseller/branding', { product_name: 'AgenceCloud', logo: 'data:text/html;base64,PHNjcmlwdD4=' })).status).toBe(422);
    expect((await reseller.call('PUT', '/api/reseller/branding', { product_name: 'AgenceCloud', primary_color: '#fde047' })).body.details[0].message).toContain('trop claire');
    const b = await reseller.call('PUT', '/api/reseller/branding', { product_name: 'AgenceCloud', primary_color: '#0e7490', support_email: 'support@agence.test', hostnames: ['panel.agence.test'] });
    expect(b.status).toBe(200);
    expect((await sub.call('GET', '/api/branding')).body.product_name).toBe('AgenceCloud');
    expect((await anon.call('GET', '/api/branding', undefined, { host: 'panel.agence.test' })).body.product_name).toBe('AgenceCloud');
    expect((await anon.call('GET', '/api/branding', undefined, { host: 'autre.test' })).body.product_name).toBe('GSM');
    // Platform branding for everyone else.
    expect((await admin.call('PUT', '/api/branding/platform', { product_name: 'Hébergeur CI', hostnames: ['panel.agence.test'] })).status).toBe(409);
    expect((await admin.call('PUT', '/api/branding/platform', { product_name: 'Hébergeur CI' })).status).toBe(200);
    expect((await anon.call('GET', '/api/branding', undefined, { host: 'autre.test' })).body.product_name).toBe('Hébergeur CI');
    // Mails to the sub-client carry the reseller's name, not the platform's.
    await reseller.call('POST', '/api/reseller/clients/' + (await reseller.call('GET', '/api/reseller')).body.clients.find((c: any) => c.name === 'Pressing').id + '/status', { status: 'suspended', reason: 'Impayé' });
    const mail = (await ctx.db.query(`SELECT body FROM mail_outbox WHERE to_address='ali@press.test' AND template='site.suspended'`)).rows[0];
    expect(mail.body).toContain('AgenceCloud · support@agence.test');
  });

  it('suspendre le revendeur suspend ses clients ; le réactiver ne rétablit que ceux suspendus par cascade', async () => {
    await admin.call('POST', `/api/clients/${resellerId}/status`, { status: 'suspended', reason: 'Contrat échu' });
    const st = async () => Object.fromEntries((await ctx.db.query(`SELECT name, status FROM clients WHERE parent_id=$1`, [resellerId])).rows.map((r: any) => [r.name, r.status]));
    expect(await st()).toEqual({ Boulangerie: 'suspended', Pressing: 'suspended' });
    expect((await reseller.call('GET', '/api/reseller')).status).toBe(409);
    await admin.call('POST', `/api/clients/${resellerId}/status`, { status: 'active', reason: 'Régularisé' });
    // Pressing was suspended by the reseller itself (unpaid): it stays suspended.
    expect(await st()).toEqual({ Boulangerie: 'active', Pressing: 'suspended' });
    expect((await admin.call('PUT', `/api/clients/${resellerId}/reseller`, { enabled: false })).status).toBe(409);
  });
});
