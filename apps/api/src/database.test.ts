import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { looksLikeSql } from './routes/database.js';
import { decryptSecret } from './lib/core.js';

const agent = new FakeAgent();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = String(r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.rawPayload, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), collab = actor();
let prod: any, dbName: string;
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  await owner.login('ama@atelier.test', c.body.initialPassword);
  const s = await owner.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Blog', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  prod = s.body.environment;
  const col = await owner.call('POST', `/api/clients/${c.body.client.id}/users`, { name: 'Yao', email: 'yao@atelier.test', client_role: 'collaborator' });
  await owner.call('PUT', `/api/sites/${s.body.site.id}/permissions/${col.body.id}`, { permissions: ['view', 'files'] });
  await collab.login('yao@atelier.test', col.body.initialPassword);
  for (let i = 0; i < 30 && (await workOnce(ctx)) > 0; i++);
  dbName = (await ctx.db.query(`SELECT name FROM databases WHERE environment_id=$1`, [prod.id])).rows[0].name;
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('database', () => {
  it('recognises an SQL dump', () => {
    expect(looksLikeSql(Buffer.from('-- MySQL dump 10.13\nCREATE TABLE x (id int);'))).toBe(true);
    expect(looksLikeSql(gzipSync('INSERT INTO x VALUES (1);'))).toBe(true);
    expect(looksLikeSql(Buffer.from('<?php system($_GET["c"]);'))).toBe(false);
    expect(looksLikeSql(Buffer.from('PK\u0003\u0004zip'))).toBe(false);
  });

  it('exports the database as .sql.gz; "database" permission required', async () => {
    const r = await owner.call('GET', `/api/environments/${prod.id}/database/export`);
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toMatch(/\.sql\.gz"/);
    expect(gunzipSync(r.body).toString()).toContain('CREATE TABLE');
    expect((await collab.call('GET', `/api/environments/${prod.id}/database/export`)).status).toBe(403);
  });

  it('imports after a safety backup, with confirmation in production', async () => {
    const sql = '-- import\nCREATE TABLE wp_posts (id int);\nINSERT INTO wp_posts VALUES (1);\n';
    expect((await owner.call('POST', `/api/environments/${prod.id}/database/import`, { dataBase64: b64(sql), filename: 'site.sql' })).status).toBe(422);
    expect((await owner.call('POST', `/api/environments/${prod.id}/database/import`, { dataBase64: b64('<?php echo 1;'), filename: 'x.sql', confirm: 'production' })).status).toBe(422);
    const r = await owner.call('POST', `/api/environments/${prod.id}/database/import`, { dataBase64: b64(gzipSync(sql)), filename: 'site.sql.gz', confirm: 'production' });
    expect(r.status).toBe(200);
    expect(agent.dumps.get(dbName)!.toString()).toContain('wp_posts');
    const acc = (await ctx.db.query(`SELECT username, password_enc FROM databases WHERE environment_id=$1`, [prod.id])).rows[0];
    expect(agent.importedAs).toEqual({ name: dbName, user: acc.username, password: decryptSecret(ctx.cfg.appKey, acc.password_enc) });
    const backups = (await owner.call('GET', `/api/environments/${prod.id}/backups`)).body;
    expect(backups[0]).toMatchObject({ kind: 'pre-change', status: 'succeeded' });
    expect(backups[0].note).toContain('site.sql.gz');
  });

  it('gives back once what earlier imports left to another account', async () => {
    const { claimDatabases } = await import('./services/site-database.js');
    agent.claimed.length = 0;
    const claim = agent.claimDatabase;
    agent.claimDatabase = async () => { throw new Error('unreachable'); };
    expect((await claimDatabases(ctx)).left).toBeGreaterThan(0);
    agent.claimDatabase = claim;
    expect((await claimDatabases(ctx)).left).toBe(0);
    expect(agent.claimed).toContain(dbName);
    agent.claimed.length = 0;
    await claimDatabases(ctx);
    expect(agent.claimed).toEqual([]);
  });

  it("restores the database if the import fails", async () => {
    agent.failNextImport = true;
    const r = await owner.call('POST', `/api/environments/${prod.id}/database/import`, { dataBase64: b64('-- x\nCREATE TABL broken;'), filename: 'casse.sql', confirm: 'production' });
    expect(r.status).toBe(422);
    expect(r.body.error).toMatch(/remise dans son état précédent/);
    const audit = (await admin.call('GET', '/api/audit')).body.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['database.exported', 'database.imported', 'database.import_failed']));
  });
});
