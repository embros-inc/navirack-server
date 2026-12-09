/**
 * Colour themes. A superadmin installs theme files (themes/SPEC.md) and picks the installation's default; every
 * user then chooses a mode (light, dark, or follow the system) and, if they like, another installed theme.
 * The white label of a reseller still recolours the accent and the shell on top of whatever theme is active.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { requireSuperadmin } from '../app-context.js';
import { audit, HttpError, notFound } from '../lib/core.js';
import { NAVIRACK, NAVIRACK_THEME_FILE, validateTheme, type Mode, type Palette } from '../services/themes.js';
import { t } from '../lib/i18n.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const SLUG = z.string().regex(/^[a-z0-9-]{1,48}$/);

export interface ThemeView {
  slug: string; name: string; author: string | null; version: string | null; description: string | null;
  builtin: boolean; is_default: boolean; palettes: Record<Mode, Palette>;
}
const BUILTIN = (isDefault: boolean): ThemeView => ({
  slug: 'navirack', name: 'Navirack', author: 'Navirack', version: NAVIRACK_THEME_FILE.version ?? null,
  description: NAVIRACK_THEME_FILE.description ?? null, builtin: true, is_default: isDefault, palettes: NAVIRACK,
});
const view = (r: any): ThemeView => ({ slug: r.slug, name: r.name, author: r.author, version: r.version, description: r.description, builtin: false, is_default: r.is_default, palettes: r.palettes });

export function registerThemes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  async function installed(): Promise<ThemeView[]> {
    const rows = (await db.query(`SELECT slug, name, author, version, description, is_default, palettes FROM themes ORDER BY name`)).rows;
    return [BUILTIN(!rows.some((r) => r.is_default)), ...rows.map(view)];
  }

  // Public (the login page uses it too): the theme and mode to draw. Without a choice of their own, users get the
  // installation's default theme; a deleted theme falls back to it as well.
  app.get('/api/appearance', async (req) => {
    const u = req.actor ? (await db.query(`SELECT ui_mode, ui_theme FROM users WHERE id=$1`, [req.actor.id])).rows[0] : null;
    const themes = await installed();
    const theme = themes.find((t) => t.slug === u?.ui_theme) ?? themes.find((t) => t.is_default)!;
    return { mode: (u?.ui_mode ?? null) as 'light' | 'dark' | 'system' | null, choice: u?.ui_theme ?? null, theme };
  });

  app.put('/api/appearance', async (req) => {
    const a = me(req);
    const b = z.object({ mode: z.enum(['light', 'dark', 'system']).optional(), theme: SLUG.nullable().optional() }).parse(req.body);
    if (b.theme && b.theme !== 'navirack' && !(await db.query(`SELECT 1 FROM themes WHERE slug=$1`, [b.theme])).rows[0]) throw notFound(t('Theme'));
    if (b.mode !== undefined) await db.query(`UPDATE users SET ui_mode=$1 WHERE id=$2`, [b.mode, a.id]);
    if (b.theme !== undefined) await db.query(`UPDATE users SET ui_theme=$1 WHERE id=$2`, [b.theme, a.id]);
    return { ok: true };
  });

  app.get('/api/themes', async (req) => { me(req); return installed(); });

  // The file as its author wrote it, to share or adapt it.
  app.get('/api/themes/:slug/file', async (req, reply) => {
    me(req);
    const slug = SLUG.parse((req.params as any).slug);
    const source = slug === 'navirack' ? NAVIRACK_THEME_FILE : (await db.query(`SELECT source FROM themes WHERE slug=$1`, [slug])).rows[0]?.source;
    if (!source) throw notFound(t('Theme'));
    reply.header('content-disposition', `attachment; filename="${slug}.navirack-theme.json"`);
    return reply.type('application/json').send(JSON.stringify(source, null, 2) + '\n');
  });

  // Install a theme, or update it: a file with the same name replaces the installed version.
  app.post('/api/themes', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const r = validateTheme(req.body);
    if (!r.ok) throw new HttpError(422, t('This theme is not valid'), r.errors);
    const theme = r.theme;
    if (theme.slug === 'navirack') throw new HttpError(422, t('This theme is not valid'), [t('The name “Navirack” is reserved for the built-in theme.')]);
    const row = (await db.query(
      `INSERT INTO themes (slug, name, author, version, description, source, palettes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, author=EXCLUDED.author, version=EXCLUDED.version, description=EXCLUDED.description,
         source=EXCLUDED.source, palettes=EXCLUDED.palettes, updated_at=now()
       RETURNING slug, name, author, version, description, is_default, palettes, (xmax <> 0) AS updated`,
      [theme.slug, theme.name, theme.author, theme.version, theme.description, JSON.stringify(theme.source), JSON.stringify(theme.palettes), a.id])).rows[0];
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: row.updated ? 'theme.updated' : 'theme.installed', details: { slug: theme.slug, version: theme.version } });
    return { theme: view(row), updated: !!row.updated, warnings: r.warnings };
  });

  // Installation default; "navirack" goes back to the built-in theme.
  app.post('/api/themes/:slug/default', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const slug = SLUG.parse((req.params as any).slug);
    await db.tx(async (q) => {
      await q.query(`UPDATE themes SET is_default=FALSE WHERE is_default`);
      if (slug !== 'navirack' && !(await q.query(`UPDATE themes SET is_default=TRUE WHERE slug=$1 RETURNING 1`, [slug])).rows[0]) throw notFound(t('Theme'));
    });
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'theme.default', details: { slug } });
    return { ok: true };
  });

  // Users who had chosen it go back to the default theme (their mode is kept).
  app.delete('/api/themes/:slug', async (req) => {
    const a = me(req); requireSuperadmin(a);
    const slug = SLUG.parse((req.params as any).slug);
    if (slug === 'navirack') throw new HttpError(400, t('The Navirack theme is built in and cannot be deleted'));
    const r = (await db.query(`DELETE FROM themes WHERE slug=$1 RETURNING name`, [slug])).rows[0];
    if (!r) throw notFound(t('Theme'));
    await db.query(`UPDATE users SET ui_theme=NULL WHERE ui_theme=$1`, [slug]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'theme.deleted', details: { slug, name: r.name } });
    return { ok: true };
  });
}
