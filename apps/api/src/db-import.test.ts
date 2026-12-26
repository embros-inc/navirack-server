import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { encryptSecret } from './lib/core.js';
import { LogMailer } from './services/mail.js';
import { recoverInterrupted, workOnce } from './services/operations.js';

const agent = new FakeAgent();
let app: any, ctx: any, cookie = '', envId = 0, slug = '';
const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method, url, payload, headers: { cookie, ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
};
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
const url = (p: string) => `/api/environments/${envId}/${p}`;
const wordpress = (...prefixes: string[]) => prefixes.map((p) => `CREATE TABLE \`${p}options\` (a int);\nCREATE TABLE \`${p}posts\` (a int);\n`).join('');
const open = (sql: string, filename = 'site.sql', size = Buffer.byteLength(sql)) => call('POST', url('uploads'), { purpose: 'sql', filename, size, modified: 1 });
const piece = (id: string, offset: number, data: string) => call('PUT', url(`uploads/${id}/piece?offset=${offset}`), Buffer.from(data), { 'content-type': 'application/octet-stream' });
const send = async (sql: string, filename?: string) => { const u = (await open(sql, filename)).body; await piece(u.id, 0, sql); return u.id as string; };
const start = (upload_id: string, more: object = {}) => call('POST', url('database/imports'), { upload_id, confirm: 'production', ...more });
const state = async () => (await call('GET', url('database/imports'))).body;
const config = async () => String(await agent.fsRead(slug, '/wp-config.php'));

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  const login = await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
  cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const plan = (await call('GET', '/api/plans')).body[0];
  const c = (await call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id })).body;
  const s = (await call('POST', '/api/sites', { client_id: c.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files', preset: 'wordpress' })).body;
  envId = s.environment.id; slug = s.environment.slug;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('database import', () => {
  it('sends the export in pieces, resumes it, and refuses to start before its end', async () => {
    const sql = wordpress('wp_');
    const u = (await open(sql)).body;
    expect((await piece(u.id, 0, sql.slice(0, 20))).body.received).toBe(20);
    expect((await state()).upload).toMatchObject({ filename: 'site.sql', received: 20 });
    expect((await start(u.id)).status).toBe(409);
    // The page was closed: the same file goes on from there.
    expect((await open(sql)).body).toMatchObject({ id: u.id, received: 20 });
    expect((await piece(u.id, 20, sql.slice(20))).body.received).toBe(sql.length);
    expect((await start(u.id, { confirm: 'prod' })).status).toBe(422);
    expect((await start(u.id)).status).toBe(200);
    expect((await start(u.id)).status).toBe(409);
    await drain();
    const done = await state();
    expect(done.imports[0]).toMatchObject({ status: 'succeeded', filename: 'site.sql', report: { tables: 2, prefix: 'wp_' } });
    expect(done.imports[0].safety_backup_id).toBeTruthy();
    expect(done.upload).toBeNull();
    expect(JSON.stringify(done)).not.toMatch(/password/i);
  });

  it('follows the limit chosen in the Resources settings', async () => {
    const set = (dbImportMaxMb: number) => call('PUT', '/api/server/resources', { dbImportMaxMb });
    expect((await set(100)).status).toBe(200);
    expect((await open('x', 'big.sql.gz', 101 * 1024 * 1024)).status).toBe(413);
    expect((await open('x', 'big.sql.gz', 99 * 1024 * 1024)).status).toBe(200);
    expect((await set(51_200)).status).toBe(200);
    expect((await open('x', 'site.exe')).status).toBe(422);
  });

  it('adapts wp-config.php to the prefix of the export, and asks when there are several', async () => {
    await start(await send(wordpress('old_')));
    await drain();
    expect((await state()).imports[0].report).toMatchObject({ prefix: 'old_', formerPrefix: 'wp_' });
    expect(await config()).toContain("$table_prefix = 'old_'");

    const id = await send(wordpress('a_', 'b_'));
    const backups = async () => (await ctx.db.query(`SELECT count(*)::int AS n FROM backups`)).rows[0].n;
    const before = await backups();
    await start(id);
    await drain();
    const asked = await state();
    expect(asked.imports[0]).toMatchObject({ status: 'failed', choices: ['a_', 'b_'] });
    expect(await backups()).toBe(before); // nothing was touched, nothing had to be saved
    // The same file, without sending it again.
    expect(asked.upload).toMatchObject({ id, received: asked.upload.size });
    await start(id, { prefix: 'b_' });
    await drain();
    expect((await state()).imports[0]).toMatchObject({ status: 'succeeded', report: { prefix: 'b_', formerPrefix: 'old_' } });
  });

  it('refuses a file that will not do before touching anything', async () => {
    const id = await send('hello');
    const restores = agent.restoredRefs.length;
    await start(id);
    await drain();
    const s = await state();
    expect(s.imports[0]).toMatchObject({ status: 'failed', safety_backup_id: null });
    expect(s.imports[0].error).toContain('aucune table');
    expect(agent.restoredRefs.length).toBe(restores);
  });

  it('puts the site back when the load fails, or when the panel stops in the middle', async () => {
    const id = await send(wordpress('b_'));
    const load = agent.loadDatabase;
    agent.loadDatabase = async () => { throw new Error('ERROR 1064'); };
    let n = agent.restoredRefs.length;
    await start(id);
    await drain();
    expect((await state()).imports[0].error).toMatch(/état précédent.*1064/);
    expect(agent.restoredRefs.length).toBe(n + 1);

    n = agent.restoredRefs.length;
    let reached = () => { /* set below */ };
    const loading = new Promise<void>((r) => { reached = r; });
    agent.loadDatabase = () => { reached(); return new Promise(() => { /* the panel stops here */ }); };
    await start(id);
    void workOnce(ctx);
    await loading;
    await recoverInterrupted(ctx);
    agent.loadDatabase = load;
    await drain();
    expect(agent.restoredRefs.length).toBe(n + 1);
    expect((await state()).imports[0]).toMatchObject({ status: 'failed' });
    expect((await state()).upload.id).toBe(id);
  });

  it('keeps the password of the database still, uses the one of the moment, and holds a customer to the plan', async () => {
    const id = await send(wordpress('b_'));
    const load = agent.loadDatabase, seen: any[] = [];
    let during = 0;
    agent.loadDatabase = async function (s, l) { seen.push(l); return load.call(agent, s, l); };
    const check = agent.checkDatabase;
    agent.checkDatabase = async function (s, l) {
      during = (await call('POST', url('database/reset-password'))).status;
      // Changed all the same by another way in the meantime: the import must not put the former one back.
      await ctx.db.query(`UPDATE databases SET password_enc=$2 WHERE environment_id=$1`, [envId, encryptSecret(ctx.cfg.appKey, 'the-new-one')]);
      return check.call(agent, s, l);
    };
    try { await start(id); await drain(); } finally { agent.loadDatabase = load; agent.checkDatabase = check; }
    expect(during).toBe(409);
    expect((await state()).imports[0].status).toBe('succeeded');
    expect(seen[0].db.password).toBe('the-new-one');
    expect(seen[0].maxBytes).toBeUndefined(); // the team may go over a plan
    expect((await call('POST', url('database/reset-password'))).status).toBe(200);

    const owner = (await ctx.db.query(`INSERT INTO users (email, name, password_hash, role, client_id) SELECT 'c@x.test','C','x','client', id FROM clients LIMIT 1 RETURNING id`)).rows[0].id;
    await start(await send(wordpress('b_')));
    await ctx.db.query(`UPDATE operations SET requested_by=$1 WHERE status='queued' AND kind='db-import'`, [owner]);
    let max: unknown;
    agent.checkDatabase = async function (s, l) { max = l.maxBytes; return check.call(agent, s, l); };
    try { await drain(); } finally { agent.checkDatabase = check; }
    expect(max).toBeGreaterThan(0);
  });

  it('is kept to people who may touch the database, and to their own site', async () => {
    const mine = cookie;
    cookie = '';
    expect((await call('GET', url('database/imports'))).status).toBe(401);
    expect((await start('0'.repeat(32))).status).toBe(401);
    cookie = mine;
    expect((await start('0'.repeat(32))).status).toBe(404);
  });
});
