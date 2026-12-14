import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { safePath } from './routes/files.js';

let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    const json = (r.headers['content-type'] ?? '').includes('json');
    return { status: r.statusCode, body: json && r.body ? JSON.parse(r.body) : r.rawPayload, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), stranger = actor();
let envId: number;
const F = (p = '') => `/api/environments/${envId}/files${p}`;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  const a = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
  const b = await admin.call('POST', '/api/clients', { name: 'Voisin', plan_id: plan.id, owner: { name: 'Kofi', email: 'kofi@voisin.test' } });
  await owner.login('ama@atelier.test', a.body.initialPassword);
  await stranger.login('kofi@voisin.test', b.body.initialPassword);
  const s = await admin.call('POST', '/api/sites', { client_id: a.body.client.id, name: 'Vitrine', runtime_pack: 'php', mode: 'files', preset: 'wordpress' });
  envId = s.body.environment.id;
  for (let i = 0; i < 20 && (await workOnce(ctx)) > 0; i++);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('gestionnaire de fichiers', () => {
  it('normalises paths and rejects escapes from the volume', () => {
    expect(safePath('')).toBe('/');
    expect(safePath('wp-content//themes/')).toBe('/wp-content/themes');
    expect(() => safePath('/wp-content/../../etc/passwd')).toThrow();
    expect(() => safePath('/a\u0000b')).toThrow();
    expect(() => safePath('C:\\windows')).toThrow();
  });

  it('lists directories before files', async () => {
    const r = await owner.call('GET', F());
    expect(r.status).toBe(200);
    expect(r.body.entries[0].type).toBe('dir');
    expect(r.body.entries.map((e: any) => e.name)).toContain('wp-config.php');
  });

  it("edits a text file with optimistic locking, and refuses to overwrite a newer version", async () => {
    const open = await owner.call('GET', `${F('/content')}?path=/wp-content/themes/vitrine/style.css`);
    expect(open.body.editable).toBe(true);
    const save = await owner.call('PUT', F('/content'), { path: '/wp-content/themes/vitrine/style.css', content: open.body.content + 'h1{color:red}\n', expectedMtime: open.body.mtime });
    expect(save.status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    const stale = await owner.call('PUT', F('/content'), { path: '/wp-content/themes/vitrine/style.css', content: 'x', expectedMtime: '2000-01-01T00:00:00.000Z' });
    expect(stale.status).toBe(409);
  });

  it('creates a directory, uploads, renames, downloads then deletes, all audited', async () => {
    expect((await owner.call('POST', F('/mkdir'), { path: '/docs' })).status).toBe(200);
    const up = await owner.call('POST', F('/upload'), { dir: '/docs', name: 'tarifs.pdf', dataBase64: Buffer.from('%PDF-1.7\0binaire').toString('base64') });
    expect(up.status).toBe(200);
    expect((await owner.call('POST', F('/upload'), { dir: '/docs', name: 'tarifs.pdf', dataBase64: 'AA==' })).status).toBe(409);
    expect((await owner.call('POST', F('/upload'), { dir: '/docs', name: '../evil.php', dataBase64: 'AA==' })).status).toBe(422);
    const bin = await owner.call('GET', `${F('/content')}?path=/docs/tarifs.pdf`);
    expect(bin.body.editable).toBe(false);
    expect((await owner.call('POST', F('/rename'), { from: '/docs', to: '/documents' })).status).toBe(200);
    const dl = await owner.call('GET', `${F('/download')}?path=/documents/tarifs.pdf`);
    expect(dl.status).toBe(200);
    expect(dl.headers['content-disposition']).toContain('tarifs.pdf');
    expect(Buffer.from(dl.body).toString('latin1')).toContain('%PDF');
    expect((await owner.call('POST', F('/delete'), { paths: ['/documents'] })).status).toBe(200);
    expect((await owner.call('GET', `${F()}?path=/documents`)).status).toBe(404);
    expect((await owner.call('POST', F('/delete'), { paths: ['/'] })).status).toBe(422);
    const journal = (await owner.call('GET', `/api/environments/${envId}/journal`)).body;
    expect(journal.some((e: any) => e.action === 'files.upload')).toBe(true);
    expect(journal.some((e: any) => e.action === 'files.delete')).toBe(true);
  });

  it("another client does not even see the environment", async () => {
    expect((await stranger.call('GET', F())).status).toBe(404);
    expect((await stranger.call('GET', `${F('/download')}?path=/wp-config.php`)).status).toBe(404);
  });
});
