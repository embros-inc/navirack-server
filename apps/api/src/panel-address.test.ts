import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { reservedHosts } from './lib/domain-claims.js';

const IP = '203.0.113.10';
const records: Record<string, string[]> = { 'neuf.exemple.ci': [IP], 'ailleurs.exemple.ci': ['198.51.100.1'], 'cf.exemple.ci': ['104.16.1.1'], 'site.exemple.ci': [IP] };
const none = () => Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
const resolver = { resolve4: (h: string) => (records[h] ? Promise.resolve(records[h]) : none()), resolveCname: none };
const agent = new FakeAgent(); agent.updateStepMs = 5;
let app: any, ctx: any, cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const change = (domain: string) => call('POST', '/api/server/address', { domain });
const settled = async () => { while ((await agent.panelUpdateInfo()).running) await new Promise((r) => setTimeout(r, 10)); };
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', publicUrl: 'https://panel.exemple.ci' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0, resolver }));
  ctx.dns.target = IP;
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
});
afterAll(async () => { delete process.env.NAVIRACK_FORMER_DOMAINS; await app.close(); await ctx.db.close(); });

describe('changing the address of the panel', () => {
  it('shows the address and checks a new one', async () => {
    expect((await call('GET', '/api/server/address')).body).toEqual({ url: 'https://panel.exemple.ci', host: 'panel.exemple.ci', former: [], server_ip: IP });
    const status = async (domain: string) => (await call('POST', '/api/server/address/check', { domain })).body.status;
    expect(await status('https://Neuf.exemple.ci/')).toBe('ok');
    expect(await status('ailleurs.exemple.ci')).toBe('mismatch');
    expect(await status('inconnu.exemple.ci')).toBe('unresolved');
    expect(await status('cf.exemple.ci')).toBe('cloudflare');
  });

  it('starts only for a name that can work', async () => {
    for (const [d, s] of [['pas un nom', 422], ['--forget', 422], ['a.ci;reboot', 422], ['panel.exemple.ci', 409], ['ailleurs.exemple.ci', 422], ['inconnu.exemple.ci', 422]] as const) expect((await change(d)).status, d).toBe(s);
    expect(agent.updateRuns).toHaveLength(0);
    agent.updateStepMs = 60_000;   // still running at the second request, however slow the machine
    agent.updateStepMs = 500; // still running when the second request arrives, even on a busy machine
    const r = await change('neuf.exemple.ci');
    expect(r.body).toMatchObject({ action: 'domain', to: 'neuf.exemple.ci', state: 'running', by: 'admin@navirack.test' });
    expect((await change('cf.exemple.ci')).status).toBe(409); // one run at a time
    agent.updateStepMs = 5;
    agent.updateStepMs = 5;
    await settled();
    expect((await call('GET', `/api/server/update/runs/${r.body.id}`)).body.run).toMatchObject({ state: 'succeeded', message: 'Le panneau répond à https://neuf.exemple.ci.' });
    // The version shown on the Updates page did not move.
    expect(agent.updateVersion).toBe(new FakeAgent().updateVersion);
  });

  it('keeps former addresses out of reach of the sites, and removes them unless other servers need them', async () => {
    process.env.NAVIRACK_FORMER_DOMAINS = 'ancien.exemple.ci,plus-vieux.exemple.ci';
    expect([...reservedHosts('https://panel.exemple.ci')]).toEqual(expect.arrayContaining(['panel.exemple.ci', 'ancien.exemple.ci', 'plus-vieux.exemple.ci']));
    expect((await call('GET', '/api/server/address')).body.former).toEqual(['ancien.exemple.ci', 'plus-vieux.exemple.ci']);
    expect((await call('DELETE', '/api/server/address/former/panel.exemple.ci')).status).toBe(404);
    expect((await call('DELETE', '/api/server/address/former/ancien.exemple.ci')).body).toMatchObject({ action: 'domain-forget' });
    await settled();
    await ctx.db.query(`INSERT INTO servers (name, is_local) VALUES ('second', FALSE)`);
    expect((await call('DELETE', '/api/server/address/former/ancien.exemple.ci')).status).toBe(409);
  });

  it('refuses while someone could no longer sign in: a passkey is tied to the address', async () => {
    const id = (await ctx.db.query(`SELECT id FROM users WHERE email='admin@navirack.test'`)).rows[0].id;
    await ctx.db.query(`INSERT INTO passkeys (user_id, credential_id, public_key, name) VALUES ($1,'cred','\\x00','Clé')`, [id]);
    expect((await change('neuf.exemple.ci')).body.error).toMatch(/clé d'accès/);
    await ctx.db.query(`UPDATE users SET totp_confirmed=TRUE WHERE id=$1`, [id]);
    // A customer's passkey is asked at sign-in too, and nobody can remove it for them.
    const client = (await ctx.db.query(`INSERT INTO clients (name, slug, plan_id) VALUES ('Boulangerie','boulangerie',(SELECT min(id) FROM plans)) RETURNING id`)).rows[0].id;
    const customer = (await ctx.db.query(`INSERT INTO users (name, email, password_hash, role, client_id, client_role) VALUES ('Awa','awa@exemple.ci','x','client',$1,'owner') RETURNING id`, [client])).rows[0].id;
    await ctx.db.query(`INSERT INTO passkeys (user_id, credential_id, public_key, name) VALUES ($1,'cred-2','\\x00','Clé')`, [customer]);
    const refused = await change('neuf.exemple.ci');
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain('awa@exemple.ci');
    await ctx.db.query(`UPDATE users SET totp_confirmed=TRUE WHERE id=$1`, [customer]);
    expect((await change('neuf.exemple.ci')).status).toBe(200);
  });
});
