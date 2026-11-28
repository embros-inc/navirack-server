import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const orch = new FakeOrchestrator();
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
const admin = actor(), agency = actor(), shop = actor();
let agencyId: number, shopId: number, siteId: number;
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const a = await admin.call('POST', '/api/clients', { name: 'Agence Web', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@agence.test' } });
  const s = await admin.call('POST', '/api/clients', { name: 'Boutique Ama', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@boutique.test' } });
  agencyId = a.body.client.id; shopId = s.body.client.id;
  await agency.login('kofi@agence.test', a.body.initialPassword);
  await shop.login('ama@boutique.test', s.body.initialPassword);
  siteId = (await admin.call('POST', '/api/sites', { client_id: agencyId, name: 'Boutique en ligne', runtime_pack: 'php', mode: 'files', domain: 'boutique-ama.ci' })).body.site.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('transfert d\'un site entre clients', () => {
  it('refusé tant que la messagerie du domaine appartient à l\'ancien client ; confirmation par le nom', async () => {
    const d = await admin.call('POST', '/api/mail/domains', { client_id: agencyId, domain: 'boutique-ama.ci' });
    expect(d.status).toBe(200);
    expect((await admin.call('POST', `/api/sites/${siteId}/transfer`, { client_id: shopId, confirm: 'non' })).status).toBe(422);
    const r = await admin.call('POST', `/api/sites/${siteId}/transfer`, { client_id: shopId, confirm: 'Boutique en ligne' });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('boutique-ama.ci');
    await admin.call('DELETE', `/api/mail/domains/${d.body.id}`, { confirm: 'boutique-ama.ci' });
  });
  it('le site, ses environnements et son historique passent au nouveau client ; l\'ancien n\'y a plus accès', async () => {
    expect((await agency.call('POST', `/api/sites/${siteId}/transfer`, { client_id: shopId, confirm: 'Boutique en ligne' })).status).toBe(403);
    const r = await admin.call('POST', `/api/sites/${siteId}/transfer`, { client_id: shopId, confirm: 'Boutique en ligne' });
    expect(r.status).toBe(200);
    expect((await agency.call('GET', `/api/sites/${siteId}`)).status).toBe(404);
    expect((await shop.call('GET', '/api/sites')).body.map((s: any) => s.name)).toEqual(['Boutique en ligne']);
    const mails = (await ctx.db.query(`SELECT to_address, subject FROM mail_outbox WHERE template='site.transferred' ORDER BY to_address`)).rows;
    expect(mails.map((m: any) => m.to_address)).toEqual(['ama@boutique.test', 'kofi@agence.test']);
    expect((await admin.call('POST', `/api/sites/${siteId}/transfer`, { client_id: shopId, confirm: 'Boutique en ligne' })).status).toBe(422);
  });
});
