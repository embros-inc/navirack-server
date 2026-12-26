import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { agentText } from './routes/firewall.js';

let app: any, ctx: any, base = '', admin = '', owner = '', localId = 0;
const agent = new FakeAgent();
async function login(email: string, password: string) {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie')!]).map((c) => c.split(';')[0]).join('; ');
}
const api = async (cookie: string, method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), origin: base }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const rules = [
  { id: 'ssh', ports: '22', proto: 'tcp', action: 'allow', from: 'list', sources: ['198.51.100.0/24', '2001:db8:1::/48'] },
  { id: 'db', ports: '3306,5432', from: 'internal' },
  { id: 'range', ports: '8000-8100', proto: 'udp', action: 'deny' },
];

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  admin = await login('admin@navirack.test', 'admin-password-123');
  const plan = (await api(admin, 'GET', '/api/plans')).body[0];
  const c = await api(admin, 'POST', '/api/clients', { name: 'Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
  owner = await login('awa@kone.ci', c.body.initialPassword);
  localId = (await ctx.db.query(`SELECT id FROM servers WHERE is_local`)).rows[0].id;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('firewall of a server', () => {
  it('staff reads it, customers cannot', async () => {
    expect((await api(owner, 'GET', `/api/servers/${localId}/firewall`)).status).toBe(403);
    const r = await api(admin, 'GET', `/api/servers/${localId}/firewall`);
    expect(r.status).toBe(200);
    expect(r.body.protected).toEqual([22, 80, 443]);
    expect(r.body.config.enabled).toBe(false);
    expect(r.body.published.some((p: any) => p.port === 2022)).toBe(true);
  });

  it('validates addresses (IPv4 and IPv6) and ports before calling the agent', async () => {
    for (const bad of [{ ports: '70000x' }, { ports: '22', from: 'list', sources: ['10.0.0.300'] }, { ports: '22', from: 'list', sources: ['2001:db8::/129'] }]) {
      const r = await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: true, rules: [{ id: 'x', ...bad }] } });
      expect(r.status).toBe(422);
    }
  });

  it('a change is pending until confirmed; unconfirmed it comes back by itself', async () => {
    const r = await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: true, rules, blocked: ['192.0.2.66', '2001:db8:bad::/48'] }, timeout_s: 30 });
    expect(r.status).toBe(200);
    expect(r.body.pending).toBe(true);
    let s = (await api(admin, 'GET', `/api/servers/${localId}/firewall`)).body;
    expect(s.pending.config.rules).toHaveLength(3);
    expect(s.config.enabled).toBe(false);
    // A second change while one is pending is refused.
    expect((await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: true } })).status).toBe(422);
    expect((await api(admin, 'POST', `/api/servers/${localId}/firewall/confirm`, { token: 'wrongtoken123' })).status).toBe(422);
    expect((await api(admin, 'POST', `/api/servers/${localId}/firewall/rollback`)).status).toBe(200);
    s = (await api(admin, 'GET', `/api/servers/${localId}/firewall`)).body;
    expect(s.pending).toBeNull();
    expect(s.config.enabled).toBe(false);

    const r2 = await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: true, rules }, timeout_s: 60 });
    expect((await api(admin, 'POST', `/api/servers/${localId}/firewall/confirm`, { token: r2.body.token })).status).toBe(200);
    s = (await api(admin, 'GET', `/api/servers/${localId}/firewall`)).body;
    expect(s.config.enabled).toBe(true);
    expect(s.config.rules[1]).toMatchObject({ id: 'db', proto: 'tcp', action: 'allow', from: 'internal' });
    const actions = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'server.firewall%' ORDER BY id`)).rows.map((x: any) => x.action);
    expect(actions).toEqual(['server.firewall_applied', 'server.firewall_rolled_back', 'server.firewall_applied', 'server.firewall_confirmed']);
  });

  it('refuses to close SSH or the panel, or to block a connected address, in French', async () => {
    let r = await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: true, rules: [{ id: 'oops', ports: '20-25', action: 'deny' }] } });
    expect(r.status).toBe(422);
    expect(r.body.error ?? r.body.message).toContain('ferme le port 22');
    r = await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: true, blocked: ['203.0.113.9'] } });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain('203.0.113.9');
  });

  it('only the platform owner changes it; turning it off applies at once', async () => {
    expect((await api(owner, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: false } })).status).toBe(403);
    const r = await api(admin, 'PUT', `/api/servers/${localId}/firewall`, { config: { enabled: false } });
    expect(r.body).toMatchObject({ applied: true, pending: false });
  });

  it('translates the agent messages', () => {
    expect(agentText('rule 3 closes port 443 to everyone: refused, it carries SSH or the panel')).toBe('la règle n° 3 ferme le port 443 à tout le monde : refusé, il sert à SSH ou au panneau');
    expect(agentText('ufw is active and can still block the ports opened here')).toBe('ufw est actif et peut encore bloquer les ports ouverts ici');
  });
});
