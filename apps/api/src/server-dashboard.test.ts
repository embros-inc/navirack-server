import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

const orch = new FakeOrchestrator();
const agent = new FakeAgent();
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
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('tableau de bord serveur', () => {
  it('ressources de la machine, état interne du panneau et services reliés ; réservé à l\'équipe', async () => {
    const r = await admin.call('GET', '/api/server');
    expect(r.status).toBe(200);
    expect(r.body.host.cpus).toBeGreaterThan(0);
    expect(r.body.panel.schema).toBeGreaterThanOrEqual(8);
    expect(r.body.database.ok).toBe(true);
    expect(r.body.queue).toMatchObject({ queued: 0, running: 0 });
    expect(r.body.counts.clients).toBe(1);
    expect(r.body.services.map((s: any) => s.name)).toEqual(['Moteur de déploiement', 'Agent serveur', 'Serveur de messagerie', 'Envoi des e-mails du panneau']);
    expect(r.body.system).toBeNull();
    expect((await owner.call('GET', '/api/server')).status).toBe(403);
  });
  it('signale un moteur injoignable', async () => {
    orch.ping = async () => ({ ok: false, detail: 'HTTP 401' });
    const s = (await admin.call('GET', '/api/server')).body.services[0];
    expect(s).toMatchObject({ ok: false, detail: 'HTTP 401' });
  });
  it('état du système hôte remonté par l\'agent (mises à jour, redémarrage)', async () => {
    agent.system = { os: 'Ubuntu 24.04', kernel: '6.8', updates: 3, security_updates: 1, reboot_required: true, auto_security_updates: false, checked_at: new Date().toISOString() };
    expect((await admin.call('GET', '/api/server')).body.system).toMatchObject({ os: 'Ubuntu 24.04', security_updates: 1, reboot_required: true });
  });
  it('intrusions bloquées : liste, déblocage motivé et journalisé, réservé à l\'équipe', async () => {
    expect((await admin.call('GET', '/api/security/intrusions')).body).toMatchObject({ available: false });
    agent.decisions = [{ id: '7', ip: '203.0.113.9', scenario: 'crowdsecurity/ssh-bf', origin: 'crowdsec', until: new Date(Date.now() + 3600_000).toISOString(), events: 5 }];
    const r = (await admin.call('GET', '/api/security/intrusions')).body;
    expect(r.decisions).toHaveLength(1);
    expect(r.byScenario).toEqual({ 'crowdsecurity/ssh-bf': 1 });
    expect((await owner.call('GET', '/api/security/intrusions')).status).toBe(403);
    expect((await admin.call('POST', '/api/security/intrusions/7/unblock', { reason: 'x' })).status).toBe(422);
    expect((await admin.call('POST', '/api/security/intrusions/7/unblock', { reason: 'Adresse du bureau du client' })).status).toBe(200);
    expect(agent.decisions).toEqual([]);
    const ev = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='security.unblocked'`)).rows[0].details;
    expect(ev).toMatchObject({ ip: '203.0.113.9', reason: 'Adresse du bureau du client' });
  });
});
