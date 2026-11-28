import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox, queueMail } from './services/mail.js';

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

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer, pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('notifications', () => {
  it("chaque e-mail destiné à un utilisateur apparaît aussi dans le panneau ; pas les invitations", async () => {
    await queueMail(ctx.db, 'ama@atelier.test', 'backup.failed', { env: 'boutique-production', error: 'disque plein' });
    const n = (await owner.call('GET', '/api/notifications')).body;
    expect(n.unread).toBe(1);
    expect(n.items[0]).toMatchObject({ family: 'operations', title: 'Sauvegarde échouée — boutique-production', critical: true });
    expect((await admin.call('GET', '/api/notifications')).body.unread).toBe(0);
  });

  it('marque comme lu', async () => {
    await owner.call('POST', '/api/notifications/read', {});
    expect((await owner.call('GET', '/api/notifications')).body.unread).toBe(0);
  });

  it("désactiver une famille coupe l'e-mail mais garde la notification ; sécurité et compte non désactivables", async () => {
    const prefs = (await owner.call('GET', '/api/me/notification-prefs')).body;
    expect(prefs.find((p: any) => p.family === 'security')).toMatchObject({ locked: true, email: true });
    expect((await owner.call('PUT', '/api/me/notification-prefs', { family: 'security', email: false })).status).toBe(422);
    expect((await owner.call('PUT', '/api/me/notification-prefs', { family: 'operations', email: false })).status).toBe(200);
    await flushOutbox(ctx.db, mailer);
    const before = mailer.sent.length;
    await queueMail(ctx.db, 'ama@atelier.test', 'cron.failed', { site: 'Boutique', environment: 'production', job: 'Export', exitCode: 1 });
    await queueMail(ctx.db, 'ama@atelier.test', 'mail.blocked', { site: 'Boutique', environment: 'production', limit: 300 });
    await flushOutbox(ctx.db, mailer);
    const sent = mailer.sent.slice(before).map((m) => m.subject);
    expect(sent.some((s) => s.includes('Export'))).toBe(false);
    expect(sent.some((s) => s.includes('bloqués'))).toBe(true);
    expect((await owner.call('GET', '/api/notifications')).body.unread).toBe(2);
  });
});
