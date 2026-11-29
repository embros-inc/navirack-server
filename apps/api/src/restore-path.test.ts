import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const agent = new FakeAgent();
let app: any, ctx: any, envId = 0, backupId = 0;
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
const admin = actor(), owner = actor(), other = actor();
const drain = async () => { for (let i = 0; i < 40 && (await workOnce(ctx)) > 0; i++); };
beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent, mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@gsm.test', password: 'admin-password-123' });
  await admin.login('admin@gsm.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  for (const [n, e, who] of [['Kouadio', 'awa@kouadio.ci', owner], ['Bamba', 'moussa@bamba.ci', other]] as const) {
    const c = await admin.call('POST', '/api/clients', { name: n, plan_id: plan.id, owner: { name: n, email: e } });
    await who.login(e, c.body.initialPassword);
    if (n === 'Kouadio') envId = (await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files' })).body.environment.id;
  }
  await drain();
  backupId = (await owner.call('POST', `/api/environments/${envId}/backups`, {})).body.id;
  await drain();
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('restauration d\'un seul fichier ou dossier', () => {
  it('parcourir une sauvegarde, dossier par dossier ; refusé à un autre client', async () => {
    const root = await owner.call('GET', `/api/backups/${backupId}/files?path=/`);
    expect(root.status).toBe(200);
    expect(root.body.entries.map((e: any) => e.name)).toContain('wp-content');
    expect((await owner.call('GET', `/api/backups/${backupId}/files?path=/wp-content/themes`)).body.entries[0].name).toBe('vitrine');
    expect((await owner.call('GET', `/api/backups/${backupId}/files?path=/../etc`)).status).toBe(422);
    expect((await other.call('GET', `/api/backups/${backupId}/files?path=/`)).status).toBe(404);
  });
  it('restaurer un fichier : sauvegarde de l\'état actuel d\'abord, puis ce chemin seulement ; la racine est refusée', async () => {
    expect((await owner.call('POST', `/api/backups/${backupId}/restore-path`, { path: '/' })).status).toBe(422);
    const r = await owner.call('POST', `/api/backups/${backupId}/restore-path`, { path: '/wp-config.php' });
    expect(r.status).toBe(200);
    await drain();
    expect(agent.pathRestores.at(-1)).toMatchObject({ path: '/wp-config.php' });
    const pre = (await ctx.db.query(`SELECT * FROM backups WHERE environment_id=$1 AND kind='pre-change' ORDER BY id DESC LIMIT 1`, [envId])).rows[0];
    expect(pre.note).toContain('/wp-config.php');
    expect((await ctx.db.query(`SELECT 1 FROM audit_events WHERE action='backup.path_restored'`)).rows.length).toBe(1);
  });
});
