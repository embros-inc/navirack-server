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
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });


describe('annonces de service', () => {
  it('l\'équipe publie, les clients voient le bandeau et reçoivent l\'e-mail si demandé, fin et suppression', async () => {
    const start = new Date(Date.now() + 3600_000), end = new Date(Date.now() + 7200_000);
    const c = await admin.call('POST', '/api/announcements', { level: 'maintenance', title: 'Mise à jour du serveur', body: 'Coupure de 10 minutes.', starts_at: start, ends_at: end, notify: true });
    expect(c.status).toBe(200);
    expect(c.body.notified).toBe(1);
    const mails = (await ctx.db.query(`SELECT to_address, subject FROM mail_outbox WHERE template='site.announcement'`)).rows;
    expect(mails).toEqual([{ to_address: 'ama@atelier.test', subject: 'Maintenance prévue — Mise à jour du serveur' }]);
    const seen = (await owner.call('GET', '/api/announcements/active')).body;
    expect(seen).toHaveLength(1);
    expect(seen[0].title).toBe('Mise à jour du serveur');
    expect((await owner.call('POST', '/api/announcements', { level: 'info', title: 'Pirate' })).status).toBe(403);
    expect((await owner.call('GET', '/api/announcements')).status).toBe(403);
    expect((await admin.call('POST', `/api/announcements/${c.body.id}/end`)).status).toBe(200);
    expect((await owner.call('GET', '/api/announcements/active')).body).toHaveLength(0);
    expect((await admin.call('GET', '/api/announcements')).body[0].ended).toBe(true);
    expect((await admin.call('DELETE', `/api/announcements/${c.body.id}`)).status).toBe(200);
  });
  it('validation : fin avant début refusée ; annonce lointaine pas encore affichée', async () => {
    expect((await admin.call('POST', '/api/announcements', { level: 'info', title: 'Test', starts_at: new Date(Date.now() + 7200_000), ends_at: new Date(Date.now() + 3600_000) })).status).toBe(422);
    await admin.call('POST', '/api/announcements', { level: 'info', title: 'Dans un mois', starts_at: new Date(Date.now() + 30 * 86400_000) });
    expect((await owner.call('GET', '/api/announcements/active')).body).toHaveLength(0);
  });
});
