import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { checkMailDns, mergeSpf } from './routes/mail.js';

const txt: Record<string, string[][]> = {
  'boutique.exemple.ci': [['v=spf1 include:spf.relais.test ~all']],
  'gsm._domainkey.boutique.exemple.ci': [['v=DKIM1; k=rsa; p=MIIB']],
};
const txtResolver = { resolveTxt: async (h: string) => { if (!txt[h]) throw new Error('ENODATA'); return txt[h]; } };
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
const hook = (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload, headers: { 'x-gsm-hook-secret': 'test-secret' } }).then((r: any) => ({ status: r.statusCode, body: r.json() }));
let prod: any, staging: any, smtp: { user: string; password: string };

beforeAll(async () => {
  process.env.MAIL_SPF_INCLUDE = 'include:spf.relais.test'; process.env.MAIL_DKIM_SELECTOR = 'gsm';
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer, pollMs: 0, txtResolver }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel'); // 50/h, 300/day
  const c = await admin.call('POST', '/api/clients', { name: 'Boutique', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@boutique.test' } });
  await owner.login('ama@boutique.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Shop', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  prod = s.body.environment;
  staging = (await owner.call('POST', `/api/sites/${s.body.site.id}/environments`, { name: 'preprod', clone_from: prod.id })).body;
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  await owner.call('PUT', `/api/environments/${prod.id}/domains`, { domains: ['boutique.exemple.ci'], redeploy: false });
  const r = await owner.call('POST', `/api/environments/${prod.id}/mail/reset-password`);
  smtp = { user: r.body.username, password: r.body.password };
});
afterAll(async () => { await app.close(); await ctx.db.close(); delete process.env.MAIL_SPF_INCLUDE; delete process.env.MAIL_DKIM_SELECTOR; });

describe('envoi des e-mails des sites', () => {
  it("chaque environnement reçoit ses identifiants SMTP en variables système ; hors production, les mails sont capturés", async () => {
    const vars = (await owner.call('GET', `/api/environments/${prod.id}/variables`)).body;
    expect(vars.filter((v: any) => v.system).map((v: any) => v.key)).toEqual(expect.arrayContaining(['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM']));
    expect((await owner.call('PATCH', `/api/environments/${prod.id}/variables`, { set: { SMTP_HOST: 'evil' } })).status).toBe(422);
    expect((await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.account.mode).toBe('deliver');
    expect((await owner.call('GET', `/api/environments/${staging.id}/mail`)).body.account.mode).toBe('capture');
  });

  it('la passerelle authentifie le compte', async () => {
    expect((await hook('/hooks/mail/auth', { username: smtp.user, password: smtp.password })).body.ok).toBe(true);
    expect((await hook('/hooks/mail/auth', { username: smtp.user, password: 'faux' })).body.ok).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/hooks/mail/auth', payload: { username: smtp.user, password: smtp.password } })).statusCode).toBe(401);
  });

  it("accepte un expéditeur du domaine, refuse l'usurpation, journalise sans contenu", async () => {
    const ok = await hook('/hooks/mail/policy', { username: smtp.user, sender: 'commandes@boutique.exemple.ci', recipients: ['client@gmail.test'], size: 2048 });
    expect(ok.body.action).toBe('accept');
    const spoof = await hook('/hooks/mail/policy', { username: smtp.user, sender: 'service@banque.test', recipients: ['x@y.test'] });
    expect(spoof.body.action).toBe('reject');
    const view = (await owner.call('GET', `/api/environments/${prod.id}/mail`)).body;
    expect(view.log[0].action).toBe('reject');
    expect(view.log[1]).toMatchObject({ sender: 'commandes@boutique.exemple.ci', recipients: 1, first_rcpt: 'client@gmail.test', action: 'accept' });
    expect(Object.keys(view.log[1])).not.toContain('body');
    expect(view.usage).toEqual({ hour: 1, day: 1 });
  });

  it('diffère au-delà du quota horaire, bloque au-delà du quota journalier et prévient', async () => {
    const send = (n: number) => hook('/hooks/mail/policy', { username: smtp.user, sender: 'news@boutique.exemple.ci', recipients: Array.from({ length: n }, (_, i) => `r${i}@x.test`) });
    expect((await send(49)).body.action).toBe('accept'); // 50 this hour
    expect((await send(1)).body.action).toBe('defer');
    // simulate earlier sends in the day to reach the daily limit
    await ctx.db.query(`INSERT INTO mail_log (environment_id, sender, recipients, action, created_at) SELECT $1, 'a@boutique.exemple.ci', 1, 'accept', now() - interval '3 hours' FROM generate_series(1, 260)`, [prod.id]);
    const r = await send(1);
    expect(r.body.action).toBe('reject');
    expect((await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.account.status).toBe('blocked');
    expect((await send(1)).body.message).toMatch(/bloqués/);
    await flushOutbox(ctx.db, mailer);
    expect(mailer.sent.some((m) => m.subject.includes('bloqués'))).toBe(true);
    expect((await owner.call('POST', `/api/environments/${prod.id}/mail/unblock`)).status).toBe(403);
    expect((await admin.call('POST', `/api/environments/${prod.id}/mail/unblock`)).status).toBe(200);
  });

  it('capture en préproduction, désactivation possible', async () => {
    const acc = (await ctx.db.query(`SELECT username FROM mail_accounts WHERE environment_id=$1`, [staging.id])).rows[0];
    const stagingDomain = staging.domains[0];
    expect((await hook('/hooks/mail/policy', { username: acc.username, sender: `test@${stagingDomain}`, recipients: ['vrai.client@gmail.test'] })).body.action).toBe('capture');
    await owner.call('PUT', `/api/environments/${staging.id}/mail`, { mode: 'disabled' });
    expect((await hook('/hooks/mail/policy', { username: acc.username, sender: `test@${stagingDomain}`, recipients: ['a@b.test'] })).body.action).toBe('reject');
  });

  it("n'invite jamais à créer un second SPF : fusionne avec l'existant, signale les doublons", async () => {
    expect(mergeSpf('v=spf1 include:_spf.google.com ~all', 'include:spf.relais.test')).toBe('v=spf1 include:_spf.google.com include:spf.relais.test ~all');
    expect(mergeSpf('v=spf1 mx -all', 'include:spf.relais.test')).toBe('v=spf1 mx include:spf.relais.test -all');
    expect(mergeSpf(undefined, 'include:spf.relais.test')).toBe('v=spf1 include:spf.relais.test ~all');
    expect(mergeSpf('v=spf1 include:spf.relais.test ~all', 'include:spf.relais.test')).toBe('v=spf1 include:spf.relais.test ~all');
    const r1 = await checkMailDns('a.test', { resolveTxt: async () => [['v=spf1 include:_spf.google.com ~all']] });
    expect(r1.spf.ok).toBe(false);
    expect(r1.spf.expected).toContain('v=spf1 include:_spf.google.com include:spf.relais.test ~all');
    const r2 = await checkMailDns('b.test', { resolveTxt: async (h: string) => h === 'b.test' ? [['v=spf1 mx ~all'], ['v=spf1 include:x ~all']] : Promise.reject(new Error('x')) });
    expect(r2.spf).toMatchObject({ ok: false, duplicate: true });
  });

  it('vérifie SPF, DKIM et DMARC du domaine d\'envoi', async () => {
    const dns = (await owner.call('GET', `/api/environments/${prod.id}/mail`)).body.dns;
    expect(dns.domain).toBe('boutique.exemple.ci');
    expect(dns.spf.ok).toBe(true);
    expect(dns.dkim.ok).toBe(true);
    expect(dns.dmarc.ok).toBe(false);
    expect(dns.dmarc.expected).toContain('v=DMARC1');
  });
});
