import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { csv } from './routes/exports.js';

let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), other = actor();
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = JSON.parse((await admin.call('GET', '/api/plans')).body)[0];
  for (const [n, e, who] of [['Kouadio', 'awa@kouadio.ci', owner], ['Bamba', 'moussa@bamba.ci', other]] as const) {
    const c = JSON.parse((await admin.call('POST', '/api/clients', { name: n, plan_id: plan.id, owner: { name: n, email: e } })).body);
    await who.login(e, c.initialPassword);
    await who.call('POST', '/api/sites', { client_id: c.client.id, name: `Site ${n}`, runtime_pack: 'php', mode: 'files' });
  }
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('history exports', () => {
  it('CSV for spreadsheets (BOM, quotes, neutralised formulas), JSON; each client only sees itself', async () => {
    expect(csv([{ a: '=SOMME(A1)', b: 'x,"y"', c: null }])).toBe('﻿a,b,c\r\n\'=SOMME(A1),"x,""y""",\r\n');
    const r = await owner.call('GET', '/api/exports/audit');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    expect(r.headers['content-disposition']).toMatch(/navirack-audit-.*\.csv/);
    expect(r.body).toContain('site.created');
    expect(r.body).toContain('Kouadio');
    expect(r.body).not.toContain('Bamba');
    const j = JSON.parse((await owner.call('GET', '/api/exports/deployments?format=json')).body);
    expect(j.length).toBe(1);
    expect(j[0].site).toBe('Site Kouadio');
    expect((await admin.call('GET', '/api/exports/deployments?format=json')).body).toContain('Site Bamba');
  });
  it('has no maximum: everything comes, once, batch after batch', async () => {
    await ctx.db.query(`INSERT INTO host_logins (at, username, ip, method) SELECT now() - (n || ' seconds')::interval, 'user' || n, '203.0.113.9', 'password' FROM generate_series(1, 2500) n`);
    const j = JSON.parse((await admin.call('GET', '/api/exports/host_logins?format=json')).body);
    expect([j.length, new Set(j.map((x: any) => x.id)).size]).toEqual([2500, 2500]);
    const lines = (await admin.call('GET', '/api/exports/host_logins')).body.slice(0, -2).split('\r\n');
    expect([lines.length, lines.filter((l: string) => l.startsWith('id,')).length]).toEqual([2501, 0]); // the BOM comes first
    expect(lines[0].slice(1)).toMatch(/^id,at,username/);
    const e = (await ctx.db.query(`SELECT details FROM audit_events WHERE action='export.downloaded' ORDER BY id DESC LIMIT 1`)).rows[0].details;
    expect(e).toEqual({ kind: 'host_logins', format: 'csv', rows: 2500 });
  });
  it('server SSH logins: staff only; export list by role; export audited', async () => {
    expect((await owner.call('GET', '/api/exports/host_logins')).status).toBe(403);
    expect((await admin.call('GET', '/api/exports/host_logins')).status).toBe(200);
    expect(JSON.parse((await owner.call('GET', '/api/exports')).body).map((x: any) => x.kind)).not.toContain('host_logins');
    expect((await ctx.db.query(`SELECT count(*)::int n FROM audit_events WHERE action='export.downloaded'`)).rows[0].n).toBeGreaterThan(2);
  });
});
