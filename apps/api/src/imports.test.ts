import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const agent = new FakeAgent();
let app: any, ctx: any, envId = 0, clientId = 0;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { cookie: () => cookie, call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor();
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Kouadio', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kouadio.ci' } });
  clientId = c.body.client.id;
  await owner.login('awa@kouadio.ci', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Boulangerie', runtime_pack: 'php', mode: 'files' });
  envId = s.body.environment.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('import de site (cPanel, WordPress, archive)', () => {
  it('rejects non-archives, missing confirmation, paths outside the site or credentials in the link', async () => {
    const post = (body: any) => owner.call('POST', `/api/environments/${envId}/import`, body);
    expect((await post({ source: '/import/site.exe', confirm: 'production' })).status).toBe(422);
    expect((await post({ source: '/import/site.zip', confirm: 'prod' })).body.error).toContain('Tapez le nom');
    expect((await post({ source: '/../../etc/x.tar.gz', confirm: 'production' })).status).toBe(422);
    expect((await post({ source: 'https://user:pw@exemple.ci/b.tar.gz', confirm: 'production' })).body.error).toContain('identifiants');
    expect((await post({ source: 'ftp://exemple.ci/b.tar.gz', confirm: 'production' })).status).toBe(422);
    // SSRF: a link pointing at the server's own machine or private network is refused (no download attempted).
    expect((await post({ source: 'https://127.0.0.1/b.tar.gz', confirm: 'production' })).status).toBe(422);
    expect((await post({ source: 'https://169.254.169.254/latest/meta-data.tar.gz', confirm: 'production' })).status).toBe(422);
  });

  it('full cPanel backup: safety backup, import, WordPress inventory, report; the signed link is never stored', async () => {
    // A public (literal IP) presigned link: hermetic, no DNS lookup needed for the SSRF guard.
    const link = 'https://203.0.113.10/dl/cpmove-kouadio.tar.gz?X-Amz-Signature=tres-secret';
    const r = await owner.call('POST', `/api/environments/${envId}/import`, { source: link, confirm: 'production' });
    expect(r.status).toBe(200);
    expect(r.body.import.source).toBe('https://203.0.113.10/dl/cpmove-kouadio.tar.gz?…');
    expect((await owner.call('POST', `/api/environments/${envId}/import`, { source: link, confirm: 'production' })).status).toBe(409);
    await drain();
    const list = (await owner.call('GET', `/api/environments/${envId}/imports`)).body;
    expect(list[0].report.files).toBe(3);
    expect(list[0]).toMatchObject({ status: 'succeeded', report: { kind: 'cpanel', tablePrefix: 'bk_', oldUrl: 'http://ancien-site.ci', replacements: 42 } });
    expect(list[0].safety_backup_id).toBeTruthy();
    expect(agent.imports.at(-1)!.spec.source).toBe(link);
    expect(agent.imports.at(-1)!.spec.db?.host).toBe('navirack-mariadb');
    expect(agent.imports.at(-1)!.spec.url).toMatch(/^https:\/\//);
    const stored = JSON.stringify([(await ctx.db.query(`SELECT * FROM site_imports`)).rows, (await ctx.db.query(`SELECT payload FROM operations`)).rows, (await ctx.db.query(`SELECT details FROM audit_events`)).rows]);
    expect(stored).not.toContain('tres-secret');
    const inv = (await ctx.db.query(`SELECT slug FROM wp_components WHERE environment_id=$1`, [envId])).rows.map((x: any) => x.slug);
    expect(inv).toContain('woocommerce');
  });

  it('a failed import restores the environment to its previous state', async () => {
    // File missing from the site: the agent fails after the safety backup.
    await owner.call('POST', `/api/environments/${envId}/import`, { source: '/import/absent.tar.gz', confirm: 'production' });
    const before = agent.restoredRefs.length;
    await drain();
    const last = (await owner.call('GET', `/api/environments/${envId}/imports`)).body[0];
    expect(last.status).toBe('failed');
    expect(last.error).toContain('état précédent restauré');
    expect(agent.restoredRefs.length).toBe(before + 1);
  });

  describe('files sent from the browser', () => {
    const up = (purpose: string, filename: string, data: string, who = owner) => who.call('POST', `/api/environments/${envId}/uploads`, { purpose, filename, size: data.length, modified: 1 });
    const piece = async (id: string, offset: number, data: string, cookie = owner.cookie()) => {
      const r = await app.inject({ method: 'PUT', url: `/api/environments/${envId}/uploads/${id}/piece?offset=${offset}`, payload: Buffer.from(data), headers: { cookie, 'content-type': 'application/octet-stream' } });
      return { status: r.statusCode, body: JSON.parse(r.body) };
    };
    const zip = 'PK wp-content', sql = 'CREATE TABLE wp_options (a int);';

    it('sent in pieces, resumed where they stopped, then imported together', async () => {
      expect((await up('files', 'site.rar', zip)).status).toBe(422);
      const f = (await up('files', 'site.zip', zip)).body;
      expect(f).toMatchObject({ received: 0, size: zip.length });
      expect((await piece(f.id, 0, zip.slice(0, 5))).body.received).toBe(5);
      // Never two pieces for one place; a hole is answered with the place to go on from.
      expect((await piece(f.id, 9, zip.slice(9))).body.received).toBe(5);
      expect((await piece(f.id, 5, zip)).status).toBe(413);
      const d = (await up('database', 'base.sql', sql)).body;
      const run = (body: any) => owner.call('POST', `/api/environments/${envId}/import`, { confirm: 'production', ...body });
      expect((await run({ files_upload: f.id, database_upload: d.id })).status).toBe(409); // not all there yet
      const again = (await up('files', 'site.zip', zip)).body;
      expect(again).toMatchObject({ id: f.id, received: 5 });
      expect((await piece(f.id, 5, zip.slice(5))).body.received).toBe(zip.length);
      await piece(d.id, 0, sql);
      expect((await run({ files_upload: d.id })).status).toBe(422);
      expect((await run({ files_upload: 'f'.repeat(32) })).status).toBe(404);
      const r = await run({ files_upload: f.id, database_upload: d.id });
      expect(r.status).toBe(200);
      expect(r.body.import.source).toBe('site.zip + base.sql');
      expect((await owner.call('DELETE', `/api/environments/${envId}/uploads/${f.id}`)).status).toBe(409);
      await drain();
      const last = (await owner.call('GET', `/api/environments/${envId}/imports`)).body[0];
      expect(last).toMatchObject({ status: 'succeeded', report: { kind: 'wordpress' }, progress: { phase: 'check' } });
      expect(agent.imports.at(-1)!.spec).toMatchObject({ source: `upload:${f.id}`, dbSource: `upload:${d.id}` });
      expect((await ctx.db.query(`SELECT 1 FROM site_uploads`)).rows.length).toBe(0);
      expect(agent.uploads.size).toBe(0);
    });

    it('a wrong file is refused before the site is saved or changed, and the good one is not sent again', async () => {
      const f = (await up('files', 'site.zip', zip)).body, d = (await up('database', 'photo.sql', 'not sql')).body;
      await piece(f.id, 0, zip); await piece(d.id, 0, 'not sql');
      const [restored, imported] = [agent.restoredRefs.length, agent.imports.length];
      await owner.call('POST', `/api/environments/${envId}/import`, { files_upload: f.id, database_upload: d.id, confirm: 'production' });
      await drain();
      const last = (await owner.call('GET', `/api/environments/${envId}/imports`)).body[0];
      expect(last).toMatchObject({ status: 'failed', safety_backup_id: null });
      expect(last.error).toContain('export SQL');
      expect([agent.restoredRefs.length, agent.imports.length]).toEqual([restored, imported]);
      expect((await up('files', 'site.zip', zip)).body).toMatchObject({ id: f.id, received: zip.length });
    });

    it('nobody else reaches them', async () => {
      const f = (await up('files', 'site.zip', zip)).body;
      const c = await admin.call('POST', '/api/clients', { name: 'Autre', plan_id: 1, owner: { name: 'Bob', email: 'bob@autre.ci' } });
      const bob = actor(); await bob.login('bob@autre.ci', c.body.initialPassword);
      expect((await up('files', 'x.zip', zip, bob)).status).toBe(404);
      expect((await piece(f.id, 0, zip, bob.cookie())).status).toBe(404);
      expect((await piece(f.id, 0, zip, '')).status).toBe(401);
    });

    it('a site built from Git keeps the files of its repository', async () => {
      const g = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'Git PHP', runtime_pack: 'php', mode: 'git', git_repo: 'https://github.com/x/y.git' });
      expect((await owner.call('POST', `/api/environments/${g.body.environment.id}/import`, { source: '/a.zip', confirm: 'production' })).body.error).toContain('Git');
    });
  });

  it('what comes after the import never undoes it', async () => {
    const list = agent.wpInventory;
    agent.wpInventory = async () => { throw new Error('agent : a plugin stops WordPress'); };
    const before = agent.restoredRefs.length;
    await owner.call('POST', `/api/environments/${envId}/import`, { source: 'https://203.0.113.10/b.tar.gz', confirm: 'production' });
    await drain();
    agent.wpInventory = list;
    expect((await owner.call('GET', `/api/environments/${envId}/imports`)).body[0].status).toBe('succeeded');
    expect(agent.restoredRefs.length).toBe(before);
  });

  it('a customer stays within the plan, the host does not have to', async () => {
    await owner.call('POST', `/api/environments/${envId}/import`, { source: 'https://203.0.113.10/b.tar.gz', confirm: 'production' });
    await drain();
    expect(agent.imports.at(-1)!.spec.maxBytes).toBeGreaterThan(0);
    await admin.call('POST', `/api/environments/${envId}/import`, { source: 'https://203.0.113.10/b.tar.gz', confirm: 'production' });
    await drain();
    expect(agent.imports.at(-1)!.spec.maxBytes).toBeUndefined();
    const huge = { purpose: 'files', filename: 'huge.zip', size: 10 ** 13, modified: 1 };
    const r = await owner.call('POST', `/api/environments/${envId}/uploads`, huge);
    expect(r.status).toBe(422);
    expect(r.body.error).toContain('forfait');
  });

  it('a full disk is said, not tried again for half an hour', async () => {
    const f = (await owner.call('POST', `/api/environments/${envId}/uploads`, { purpose: 'files', filename: 'full.zip', size: 4, modified: 1 })).body;
    const send = agent.uploadPiece;
    const put = async () => (await app.inject({ method: 'PUT', url: `/api/environments/${envId}/uploads/${f.id}/piece?offset=0`, payload: Buffer.from('PK 1'), headers: { cookie: owner.cookie(), 'content-type': 'application/octet-stream' } })).statusCode;
    agent.uploadPiece = async () => { throw new Error('agent : not enough free disk on the server for this file'); };
    expect(await put()).toBe(507);
    agent.uploadPiece = async () => { throw new Error('agent injoignable'); };
    expect(await put()).toBe(503);
    agent.uploadPiece = send;
    expect(await put()).toBe(200);
  });

  it('a suspended client imports nothing', async () => {
    await ctx.db.query(`UPDATE clients SET status='suspended' WHERE id=$1`, [clientId]);
    expect((await owner.call('POST', `/api/environments/${envId}/import`, { source: '/a.zip', confirm: 'production' })).status).toBe(423);
    await ctx.db.query(`UPDATE clients SET status='active' WHERE id=$1`, [clientId]);
  });

  it('the messages of the agent are in the language of the panel', async () => {
    const { agentText } = await import('./services/agent-text.js');
    expect(agentText('agent : the WordPress of this archive is in the folder "blog", with the pages of another site around it: make an archive of one site at a time')).toContain('« blog »');
    expect(agentText('agent : database import: docker: time limit exceeded (30m0s)')).toContain('arrêtée');
    expect(agentText('agent : something else')).toBe('agent : something else');
  });

  it('a collaborator without database rights cannot import; nor can a Node site', async () => {
    const u = await owner.call('POST', `/api/clients/${clientId}/users`, { name: 'Yao', email: 'yao@kouadio.ci', client_role: 'collaborator' });
    const collab = actor(); await collab.login('yao@kouadio.ci', u.body.initialPassword);
    const site = (await ctx.db.query(`SELECT site_id FROM environments WHERE id=$1`, [envId])).rows[0].site_id;
    await owner.call('PUT', `/api/sites/${site}/permissions/${u.body.id}`, { permissions: ['files'] });
    expect((await collab.call('POST', `/api/environments/${envId}/import`, { source: '/a.zip', confirm: 'production' })).status).toBe(403);
    const n = await owner.call('POST', '/api/sites', { client_id: clientId, name: 'API', runtime_pack: 'node', mode: 'git', git_repo: 'https://github.com/x/y.git' });
    expect((await owner.call('POST', `/api/environments/${n.body.environment.id}/import`, { source: '/a.zip', confirm: 'production' })).body.error).toContain('PHP');
  });
});
