import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verify } from '@node-rs/argon2';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { FakeMailServer } from './mailserver.js';
import { LogMailer } from './services/mail.js';

const ms = new FakeMailServer();
const dns: Record<string, string[][]> = {};
const mx: Record<string, { exchange: string; priority: number }[]> = {};
const mailResolver = {
  resolveTxt: async (h: string) => { if (!dns[h]) throw new Error('ENODATA'); return dns[h]; },
  resolveMx: async (h: string) => { if (!mx[h]) throw new Error('ENODATA'); return mx[h]; },
};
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
const admin = actor(), owner = actor(), collab = actor(), other = actor();
let clientId: number, domainId: number, ama: any, compta: any;

beforeAll(async () => {
  process.env.MAIL_HOSTNAME = 'mail.hebergeur.test';
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0, mailServer: ms, mailResolver }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body.find((p: any) => p.name === 'Essentiel');
  await admin.call('PUT', `/api/plans/${plan.id}`, { ...plan, cpu_limit: Number(plan.cpu_limit), mailboxes_max: 3, mailbox_quota_mb: 1024 });
  const c = await admin.call('POST', '/api/clients', { name: 'Cabinet Diallo', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@cabinet.test' } });
  clientId = c.body.client.id;
  await owner.login('awa@cabinet.test', c.body.initialPassword);
  const col = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@cabinet.test', client_role: 'collaborator' });
  await collab.login('yao@cabinet.test', col.body.initialPassword);
  const o = await admin.call('POST', '/api/clients', { name: 'Voisin', plan_id: plan.id, owner: { name: 'Kofi', email: 'k@voisin.test' } });
  if (!o.body.client) throw new Error(JSON.stringify(o.body));
  await other.login('k@voisin.test', o.body.initialPassword);
  const s = await other.call('POST', '/api/sites', { client_id: o.body.client.id, name: 'Shop', runtime_pack: 'static', mode: 'files' });
  await other.call('PUT', `/api/environments/${s.body.environment.id}/domains`, { domains: ['voisin.ci'], redeploy: false });
});
afterAll(async () => { await app.close(); await ctx.db.close(); delete process.env.MAIL_HOSTNAME; });

describe('domaines de messagerie', () => {
  it('adds a domain: DKIM key, domain declared to the server; rejects the site domain of another client', async () => {
    const r = await owner.call('POST', '/api/mail/domains', { domain: 'Cabinet-Diallo.ci' });
    expect(r.status).toBe(200);
    domainId = r.body.id;
    expect(ms.domains.has('cabinet-diallo.ci')).toBe(true);
    expect((await owner.call('POST', '/api/mail/domains', { domain: 'cabinet-diallo.ci' })).status).toBe(409);
    expect((await owner.call('POST', '/api/mail/domains', { domain: 'voisin.ci' })).status).toBe(409);
    expect((await collab.call('POST', '/api/mail/domains', { domain: 'x.ci' })).status).toBe(403);
    expect((await other.call('GET', `/api/mail/domains/${domainId}`)).status).toBe(404);
  });

  it('gives the DNS records and checks them (MX, merged SPF, DKIM, DMARC)', async () => {
    let d = (await owner.call('GET', `/api/mail/domains/${domainId}`)).body;
    expect(d.records.find((r: any) => r.type === 'MX').value).toBe('10 mail.hebergeur.test');
    expect(Object.values(d.dns).filter((x: any) => x?.ok === true)).toHaveLength(0);
    const { name: dkimName, value: dkim } = d.records.find((r: any) => /^navirack-[0-9a-f]{8}\._domainkey$/.test(r.name));
    dns['cabinet-diallo.ci'] = [['v=spf1 include:_spf.google.com ~all']];
    d = (await owner.call('GET', `/api/mail/domains/${domainId}`)).body;
    expect(d.records.find((r: any) => r.purpose.startsWith('SPF')).value).toBe('v=spf1 include:_spf.google.com mx ~all');
    mx['cabinet-diallo.ci'] = [{ exchange: 'mail.hebergeur.test.', priority: 10 }];
    dns['cabinet-diallo.ci'] = [['v=spf1 include:_spf.google.com mx ~all']];
    dns[`${dkimName}.cabinet-diallo.ci`] = [[dkim.slice(0, 200), dkim.slice(200)]];
    dns['_dmarc.cabinet-diallo.ci'] = [['v=DMARC1; p=quarantine']];
    d = (await owner.call('GET', `/api/mail/domains/${domainId}`)).body;
    expect([d.dns.mx.ok, d.dns.spf.ok, d.dns.dkim.ok, d.dns.dmarc.ok]).toEqual([true, true, true, true]);
  });
});

describe('mailboxes, aliases, lists', () => {
  it('creates mailboxes within the plan\'s limits', async () => {
    const mk = (local: string, quota = 512) => owner.call('POST', `/api/mail/domains/${domainId}/mailboxes`, { local, display_name: local, password: `mot-de-passe-${local}-42`, quota_mb: quota });
    expect((await mk('trop', 4096)).status).toBe(422);
    expect((await mk('Bad Name')).status).toBe(400 + 22);
    ama = (await mk('ama')).body; compta = (await mk('compta')).body;
    expect(ama.address).toBe('ama@cabinet-diallo.ci');
    expect(ms.quotas.get('ama@cabinet-diallo.ci')).toBe(512);
    expect((await mk('ama')).status).toBe(409);
    expect((await owner.call('POST', `/api/mail/domains/${domainId}/mailboxes`, { local: 'faible', password: 'court', quota_mb: 200 })).status).toBe(422);
    expect((await mk('troisieme')).status).toBe(200);
    expect((await mk('quatrieme')).status).toBe(422); // plan: 3 mailboxes
  });

  it('exposes exactly the expected schema to the mail server, verifiable password', async () => {
    const acc = (await ctx.db.query(`SELECT * FROM navirack_mail_accounts WHERE name='ama@cabinet-diallo.ci'`)).rows[0];
    expect(acc).toMatchObject({ name: 'ama@cabinet-diallo.ci', description: 'ama', type: 'individual', active: true });
    expect(acc.secret.startsWith('$argon2')).toBe(true);
    expect(await verify(acc.secret, 'mot-de-passe-ama-42')).toBe(true);
  });

  it('single alias = extra address; several recipients = list', async () => {
    expect((await owner.call('POST', `/api/mail/domains/${domainId}/aliases`, { local: 'contact', mailbox_ids: [ama.id] })).status).toBe(200);
    expect((await owner.call('POST', `/api/mail/domains/${domainId}/aliases`, { local: 'equipe', mailbox_ids: [ama.id, compta.id] })).status).toBe(200);
    expect((await owner.call('POST', `/api/mail/domains/${domainId}/aliases`, { local: 'ama', mailbox_ids: [compta.id] })).status).toBe(409);
    expect((await ctx.db.query(`SELECT * FROM navirack_mail_emails`)).rows).toEqual([{ name: 'ama@cabinet-diallo.ci', address: 'contact@cabinet-diallo.ci' }]);
    expect((await ctx.db.query(`SELECT name FROM navirack_mail_group_members WHERE member_of='equipe@cabinet-diallo.ci' ORDER BY name`)).rows.map((r: any) => r.name))
      .toEqual(['ama@cabinet-diallo.ci', 'compta@cabinet-diallo.ci']);
    expect((await ctx.db.query(`SELECT type FROM navirack_mail_accounts WHERE name='equipe@cabinet-diallo.ci'`)).rows[0].type).toBe('group');
  });

  it('disabling a mailbox disables it for the server; change password and quota', async () => {
    await owner.call('PATCH', `/api/mailboxes/${compta.id}`, { active: false });
    expect((await ctx.db.query(`SELECT active FROM navirack_mail_accounts WHERE name='compta@cabinet-diallo.ci'`)).rows[0].active).toBe(false);
    await owner.call('PATCH', `/api/mailboxes/${compta.id}`, { active: true, password: 'nouveau-secret-compta-1', quota_mb: 1024 });
    const s = (await ctx.db.query(`SELECT secret FROM navirack_mail_accounts WHERE name='compta@cabinet-diallo.ci'`)).rows[0].secret;
    expect(await verify(s, 'nouveau-secret-compta-1')).toBe(true);
    expect(ms.quotas.get('compta@cabinet-diallo.ci')).toBe(1024);
  });

  it('catch-all address, then mailbox deletion with confirmation', async () => {
    await owner.call('PUT', `/api/mail/domains/${domainId}/catch-all`, { mailbox_id: compta.id });
    expect(ms.domains.get('cabinet-diallo.ci')!.catchAll).toBe('compta@cabinet-diallo.ci');
    expect((await owner.call('DELETE', `/api/mailboxes/${compta.id}`, { confirm: 'compta' })).status).toBe(422);
    expect((await owner.call('DELETE', `/api/mailboxes/${compta.id}`, { confirm: 'compta@cabinet-diallo.ci' })).status).toBe(200);
    expect(ms.purged).toContain('compta@cabinet-diallo.ci');
    const d = (await owner.call('GET', `/api/mail/domains/${domainId}`)).body;
    expect(d.catch_all).toBeNull();
    expect(d.aliases.find((x: any) => x.address === 'equipe@cabinet-diallo.ci').targets).toEqual(['ama@cabinet-diallo.ci']);
  });

  it('deletes the whole domain with confirmation; audit log', async () => {
    expect((await owner.call('DELETE', `/api/mail/domains/${domainId}`, { confirm: 'oui' })).status).toBe(422);
    const r = await owner.call('DELETE', `/api/mail/domains/${domainId}`, { confirm: 'cabinet-diallo.ci' });
    expect(r.body.deletedMailboxes).toBe(2);
    expect(ms.domains.has('cabinet-diallo.ci')).toBe(false);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM navirack_mail_accounts`)).rows[0].n).toBe(0);
    const audit = (await admin.call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['mail.domain_added', 'mail.mailbox_created', 'mail.alias_created', 'mail.mailbox_deleted', 'mail.domain_removed']));
  });
});
