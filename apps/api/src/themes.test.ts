import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { contrast, mix, NAVIRACK, NAVIRACK_THEME_FILE, validateTheme } from './services/themes.js';

describe('theme format', () => {
  it('the Navirack theme follows its own readability rules', () => {
    const r = validateTheme(NAVIRACK_THEME_FILE);
    expect(r).toMatchObject({ ok: true, warnings: [] });
  });

  it('mixes like color-mix(in oklab) and measures WCAG contrast', () => {
    expect(mix('#000000', 100, '#FFFFFF')).toBe('#000000');
    expect(mix('#000000', 0, '#FFFFFF')).toBe('#FFFFFF');
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrast(NAVIRACK.light.ink, NAVIRACK.light.bg)).toBeGreaterThan(14);
  });

  it('a minimal theme only gives the tokens it changes; the rest comes from Navirack', () => {
    const r = validateTheme({ navirack: 1, name: 'Forêt du Banco', light: { shell: '#1F4D36', accent: '#F4A300' } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.theme.slug).toBe('foret-du-banco');
    expect(r.theme.palettes.light.shell).toBe('#1F4D36');
    expect(r.theme.palettes.light.ink).toBe(NAVIRACK.light.ink);
    expect(r.theme.palettes.dark).toEqual(NAVIRACK.dark);
    expect(r.warnings).toContain('Pas de mode sombre : le mode sombre Navirack sera utilisé.');
  });

  it('rejects non-colours, unknown tokens and unknown keys', () => {
    const r = validateTheme({ navirack: 1, name: 'X', css: 'body{}', light: { accent: 'red', primary: '#FFFFFF', ink: '#1a1d45; background:url(x)' } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual(expect.arrayContaining([
      'Clé inconnue : « css ».',
      'light : « accent » doit être une couleur #rrggbb (reçu "red").',
      expect.stringContaining('jeton inconnu « primary »'),
      expect.stringContaining('« ink » doit être une couleur'),
    ]));
  });

  it('rejects an unreadable theme, naming the failing pair and the contrast reached', () => {
    const r = validateTheme({ navirack: 1, name: 'Pâle', light: { ink: '#AAAAAA' }, dark: { 'accent-ink': '#F4A300' } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => /^light : « ink » sur « bg » n'atteint que 2\.\d\d:1/.test(e))).toBe(true);
    expect(r.errors.some((e) => e.startsWith('dark : « accent-ink » sur « accent »'))).toBe(true);
  });

  it('rejects a file too large, invalid JSON, or another version of the format', () => {
    expect(validateTheme('{"navirack":1,' + ' '.repeat(17000) + '}')).toEqual({ ok: false, errors: ['Le fichier dépasse 16 Ko.'] });
    expect(validateTheme('{nope')).toEqual({ ok: false, errors: ["Le fichier n'est pas du JSON valide."] });
    const r = validateTheme({ navirack: 2, name: 'Futur', light: {} });
    expect(r.ok).toBe(false);
  });
});

const orch = new FakeOrchestrator();
let app: any, ctx: any;
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body && r.headers['content-type']?.includes('json') ? JSON.parse(r.body) : r.body, headers: r.headers };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), owner = actor(), anon = actor();
const BANCO = { navirack: 1, name: 'Forêt du Banco', author: 'Studio Test', version: '1.0.0', light: { shell: '#1F4D36' }, dark: { shell: '#0E2219' } };

describe('installed themes and each user\'s choice', () => {
  beforeAll(async () => {
    ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
    await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
    await admin.login('admin@navirack.test', 'admin-password-123');
    const plan = (await admin.call('GET', '/api/plans')).body[0];
    const c = await admin.call('POST', '/api/clients', { name: 'Atelier', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@atelier.test' } });
    await owner.login('ama@atelier.test', c.body.initialPassword);
  });
  afterAll(async () => { await app.close(); await ctx.db.close(); });

  it('with nothing installed, everyone has Navirack, with no mode chosen', async () => {
    const r = await anon.call('GET', '/api/appearance');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: null, choice: null, theme: { slug: 'navirack', builtin: true, is_default: true } });
  });

  it('only a superadmin installs a theme; an invalid theme is rejected with its errors', async () => {
    expect((await owner.call('POST', '/api/themes', BANCO)).status).toBe(403);
    const bad = await admin.call('POST', '/api/themes', { navirack: 1, name: 'Pâle', light: { ink: '#CCCCCC' } });
    expect(bad.status).toBe(422);
    expect(bad.body.details[0]).toMatch(/« ink » sur « bg »/);
    const ok = await admin.call('POST', '/api/themes', BANCO);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ updated: false, warnings: [], theme: { slug: 'foret-du-banco', is_default: false } });
    const again = await admin.call('POST', '/api/themes', { ...BANCO, version: '1.1.0' });
    expect(again.body).toMatchObject({ updated: true, theme: { version: '1.1.0' } });
    expect((await admin.call('POST', '/api/themes', { navirack: 1, name: 'navirack', light: {} })).status).toBe(422);
  });

  it('everyone picks their mode and theme; the installation default applies to the others', async () => {
    expect((await owner.call('PUT', '/api/appearance', { mode: 'dark', theme: 'foret-du-banco' })).status).toBe(200);
    expect((await owner.call('GET', '/api/appearance')).body).toMatchObject({ mode: 'dark', choice: 'foret-du-banco', theme: { slug: 'foret-du-banco', palettes: { dark: { shell: '#0E2219' } } } });
    expect((await owner.call('PUT', '/api/appearance', { theme: 'inconnu' })).status).toBe(404);
    expect((await owner.call('PUT', '/api/appearance', { mode: 'sepia' })).status).toBe(422);

    expect((await owner.call('POST', '/api/themes/foret-du-banco/default')).status).toBe(403);
    expect((await admin.call('POST', '/api/themes/foret-du-banco/default')).status).toBe(200);
    expect((await anon.call('GET', '/api/appearance')).body.theme.slug).toBe('foret-du-banco');
    const list = (await admin.call('GET', '/api/themes')).body;
    expect(list.map((t: any) => [t.slug, t.is_default])).toEqual([['navirack', false], ['foret-du-banco', true]]);
  });

  it('the file downloads as the author wrote it', async () => {
    const f = await owner.call('GET', '/api/themes/foret-du-banco/file');
    expect(f.status).toBe(200);
    expect(f.headers['content-disposition']).toContain('foret-du-banco.navirack-theme.json');
    expect(f.body).toMatchObject({ name: 'Forêt du Banco', version: '1.1.0' });
    expect((await owner.call('GET', '/api/themes/navirack/file')).body).toMatchObject({ navirack: 1, name: 'Navirack' });
  });

  it('deleting a theme sends its users back to the default; Navirack cannot be deleted', async () => {
    expect((await admin.call('DELETE', '/api/themes/navirack')).status).toBe(400);
    expect((await admin.call('DELETE', '/api/themes/foret-du-banco')).status).toBe(200);
    expect((await owner.call('GET', '/api/appearance')).body).toMatchObject({ mode: 'dark', choice: null, theme: { slug: 'navirack', is_default: true } });
    const ev = (await ctx.db.query(`SELECT action FROM audit_events WHERE action LIKE 'theme.%' ORDER BY id`)).rows.map((r: any) => r.action);
    expect(ev).toEqual(['theme.installed', 'theme.updated', 'theme.default', 'theme.deleted']);
  });
});

describe('public theme repository (themes/ directory)', () => {
  const root = new URL('../../../themes/', import.meta.url);
  it('the standalone checker is generated from this validator and up to date', async () => {
    const { readFileSync } = await import('node:fs');
    // @ts-expect-error: plain ES module without types
    const { bundle } = await import('../../../themes/tools/build.mjs');
    expect(readFileSync(new URL('tools/navirack-theme.mjs', root), 'utf8')).toBe(await bundle());
  });
  it('the examples are valid, and the reference theme is the panel\'s', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const files = readdirSync(new URL('examples/', root)).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) expect(validateTheme(readFileSync(new URL(`examples/${f}`, root), 'utf8'))).toMatchObject({ ok: true });
    const ref = JSON.parse(readFileSync(new URL('examples/navirack.json', root), 'utf8'));
    expect({ light: ref.light, dark: ref.dark }).toEqual(NAVIRACK);
  });
});
