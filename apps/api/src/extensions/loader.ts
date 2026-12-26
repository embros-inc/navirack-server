/**
 * In-process extension loader. At start-up, when a module directory is present (NAVIRACK_PRO_DIR, default /opt/navirack-pro)
 * AND a valid licence of the module's edition is installed, the module is imported and registered in its own
 * Fastify scope (see types.ts for the interface). Without module or licence the core runs normally: the related
 * routes and pages simply do not exist.
 *
 * Also serves: the licence API (GET/PUT/DELETE /api/licence), the list of loaded extensions for the web app
 * (GET /api/extensions) and the module's web bundle (GET /api/extensions/<name>/web/<file>, same origin).
 */
import { readFileSync, statSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { isStaff, requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, forbidden, HttpError, notFound, sha256, slugify } from '../lib/core.js';
import { FEATURE_KEYS } from '../lib/features.js';
import { createSite, createUser, setClientStatus, setCookie } from '../routes/api.js';
import { createSession } from '../services/auth.js';
import { setBrandingResolver } from '../services/branding.js';
import { panelLinksSchema, setPanelLinksResolver } from '../lib/panel-links.js';
import { setCatalogHiddenResolver } from '../lib/catalog-policy.js';
import { PREVIEW_DOMAIN_RE, setPreviewDomainResolver } from '../services/deploy-extras.js';
import { backupClientMailboxes } from '../services/mail-backup.js';
import { createDeployment, enqueue } from '../services/operations.js';
import { LicenceManager, type LicenceKeys, type LicenceStatus } from './licence.js';
import { LICENCE_PUBLIC_KEYS } from './licence-keys.js';
import { EXTENSION_API_VERSION, type CoreApi, type ExtensionHost, type ExtensionMigration, type ExtensionNavEntry, type NavirackExtension } from './types.js';
import { t } from '../lib/i18n.js';

export interface ExtensionOptions {
  /** Module directory; null disables discovery (default: NAVIRACK_PRO_DIR, else /opt/navirack-pro). */
  dir?: string | null;
  /** Licence verification keys (tests pass a throwaway key; production uses the embedded keys). */
  licenceKeys?: LicenceKeys;
  now?: () => Date;
  /**
   * Licence file installed at start-up when it differs from the stored one (default: NAVIRACK_LICENCE_FILE). For
   * deployments that mount the licence (e.g. as a Coolify resource) and for tests; `navirack licence install` stores
   * it in the database instead.
   */
  licenceFile?: string | null;
}

interface ModulePackage { dir: string; name: string; title: string; version: string; edition: string; entry: string; web: string | null }
interface WebManifest { entry: string; styles: string[] }
export interface ExtensionsRuntime {
  licence: LicenceManager;
  module: { present: boolean; loaded: boolean; name?: string; title?: string; version?: string; edition?: string; reason?: string | null };
}

const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const ASSET = /^[A-Za-z0-9._-]+\.(js|css)$/;
const NAV_ICONS = new Set(['store', 'palette', 'plug', 'users', 'credit-card', 'building', 'key', 'globe']);
const NAV_GROUPS = new Set(['hosting', 'domains', 'customers', 'infrastructure', 'security', 'customize', 'account']);

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };

/** A path given by the module's package.json, kept inside the module directory. */
function inside(dir: string, rel: string): string {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel)) throw new Error(`chemin invalide : ${rel}`);
  const p = resolve(dir, rel);
  const r = relative(dir, realpathSync(p));
  if (r.startsWith('..') || isAbsolute(r)) throw new Error(t('path outside the module: {rel}', { rel }));
  return p;
}

/** Reads and checks the module's package.json. Throws a French message when the directory is not a usable module. */
export function readModulePackage(dir: string): ModulePackage {
  const root = realpathSync(dir);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  // "gsm": the field's name in modules built before the rename to Navirack.
  const g = pkg?.navirack ?? pkg?.gsm;
  if (!g || typeof g !== 'object') throw new Error(t('package.json without a “navirack” field'));
  if (g.apiVersion !== EXTENSION_API_VERSION) throw new Error(t('module written for interface {apiVersion}, this Navirack provides interface {EXTENSION_API_VERSION}', { apiVersion: g.apiVersion, EXTENSION_API_VERSION }));
  if (!NAME.test(g.name ?? '') || !NAME.test(g.edition ?? '')) throw new Error(t('invalid module name or edition'));
  const entry = inside(root, g.entry);
  // Code loaded into the panel must not be writable by anyone but its owner (read-only mount in production).
  if (statSync(entry).mode & 0o022) throw new Error(t('{entry} can be modified by other users: refused', { entry: g.entry }));
  return { dir: root, name: g.name, title: String(g.title ?? g.name).slice(0, 60), version: String(pkg.version ?? '0.0.0').slice(0, 40), edition: g.edition, entry, web: g.web ? inside(root, g.web) : null };
}

function readManifest(path: string): { dir: string; manifest: WebManifest } {
  const m = JSON.parse(readFileSync(path, 'utf8'));
  const dir = resolve(path, '..');
  const styles: string[] = Array.isArray(m.styles) ? m.styles : [];
  for (const f of [m.entry, ...styles]) {
    if (typeof f !== 'string' || !ASSET.test(f)) throw new Error(`fichier web invalide : ${f}`);
    inside(dir, f);
  }
  return { dir, manifest: { entry: m.entry, styles } };
}

/** Applies the module's migrations above its recorded version (navirack_meta "ext:<name>:schema_version"). */
export async function runExtensionMigrations(ctx: Ctx, name: string, migrations: ExtensionMigration[] = []) {
  const key = `ext:${name}:schema_version`;
  const seen = new Set<number>();
  for (const m of migrations) {
    if (!Number.isInteger(m.version) || m.version < 1 || seen.has(m.version) || typeof m.sql !== 'string') throw new Error(t('invalid module migrations'));
    seen.add(m.version);
  }
  const current = Number((await ctx.db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [key])).rows[0]?.value ?? 0);
  const todo = [...migrations].filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  for (const m of todo) {
    await ctx.db.tx(async (q) => {
      const sql = m.sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
      for (const stmt of sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await q.query(stmt);
      await q.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, String(m.version)]);
    });
  }
  return { from: current, to: todo.length ? todo[todo.length - 1].version : current };
}

function coreApi(ctx: Ctx): CoreApi {
  return {
    z, HttpError, forbidden, notFound, audit, slugify, sha256,
    actor: me, isStaff, requireStaff, requireSuperadmin,
    featureKeys: FEATURE_KEYS,
    createUser, createSession, setSessionCookie: setCookie, setClientStatus, createSite, createDeployment, enqueue, backupMailboxes: backupClientMailboxes,
    config: { publicUrl: ctx.cfg.publicUrl, sessionTtlHours: ctx.cfg.sessionTtlHours },
    panelLinksSchema,
    previewDomainRe: PREVIEW_DOMAIN_RE,
    runtimePacks: () => [...ctx.packs.values()].map((p) => ({
      id: p.id, name: p.name, modes: [...p.modes],
      presets: Object.entries(p.presets ?? {}).map(([key, v]) => ({ key, label: v.label })),
      extensions: p.extensions ? { available: [...p.extensions.installed], default: [...p.extensions.default_enabled] } : null,
      tools: Object.entries(p.tools ?? {}).map(([key, v]) => ({ key, label: v.label })),
    })),
  };
}

const licenceView = (s: LicenceStatus) => ({
  state: s.state, admin_allowed: s.adminAllowed, error: s.error ?? null, message: s.message,
  servers_used: s.servers_used, expired: s.expired, over_limit: s.over_limit, grace_until: s.grace_until,
  licence: s.licence ? { id: s.licence.id, licensee: s.licence.licensee, edition: s.licence.edition, max_servers: s.licence.max_servers,
    features: s.licence.features, issued_at: s.licence.issued_at, expires_at: s.licence.expires_at } : null,
});

export async function setupExtensions(app: FastifyInstance, ctx: Ctx, opts: ExtensionOptions = {}): Promise<ExtensionsRuntime> {
  const licence = new LicenceManager(ctx.db, opts.licenceKeys ?? LICENCE_PUBLIC_KEYS, opts.now);
  const rt: ExtensionsRuntime = { licence, module: { present: false, loaded: false, reason: null } };
  const nav: ExtensionNavEntry[] = [];
  let web: { dir: string; manifest: WebManifest } | null = null;
  let pkg: ModulePackage | null = null;
  let loadedFeatures: string[] = [];

  const file = opts.licenceFile === undefined ? (process.env.NAVIRACK_LICENCE_FILE || null) : opts.licenceFile;
  if (file) {
    try {
      const text = readFileSync(file, 'utf8').trim();
      if (text && text !== (await licence.raw())) {
        const r = await licence.install(text);
        if (r.ok) app.log.info(t('Licence {value} installed from {file}', { value: r.status.licence!.id, file }));
        else app.log.warn(t('Licence from {file} refused: {error}', { file, error: r.error }));
      }
    } catch (e) { app.log.warn(`Licence ${file} illisible : ${(e as Error).message}`); }
  }

  // ---------------------------------------------------------------- discovery and loading
  const dir = opts.dir === undefined ? (process.env.NAVIRACK_PRO_DIR || '/opt/navirack-pro') : opts.dir;
  let present = false;
  try { present = !!dir && statSync(join(dir, 'package.json')).isFile(); } catch { present = false; }
  if (present) {
    rt.module.present = true;
    try {
      pkg = readModulePackage(dir!);
      Object.assign(rt.module, { name: pkg.name, title: pkg.title, version: pkg.version, edition: pkg.edition });
      const st = await licence.status();
      if (st.state === 'none') throw new Error(t('no licence installed'));
      if (st.state === 'invalid') throw new Error(st.error ?? 'licence invalide');
      if (st.licence!.edition !== pkg.edition) throw new Error(t('licence for the “{value}” edition, module for the “{edition}” edition', { value: st.licence!.edition, edition: pkg.edition }));
      const mod = await import(pathToFileURL(pkg.entry).href);
      const ext: NavirackExtension = mod.default ?? mod;
      if (!ext?.meta || ext.meta.apiVersion !== EXTENSION_API_VERSION || typeof ext.register !== 'function') throw new Error(t('invalid module entry point'));
      if (ext.meta.name !== pkg.name) throw new Error(t('module name does not match package.json'));
      await runExtensionMigrations(ctx, pkg.name, ext.migrations);
      if (pkg.web) web = readManifest(pkg.web);
      const payload = st.licence!;
      const name = pkg.name;
      let failed: Error | null = null;
      await app.register(async (scope) => {
        // Restricted licence: module administration actions are refused; reads, and hosted sites, are not affected.
        scope.addHook('onRequest', async (req) => {
          if (failed) throw new HttpError(503, t('Module unavailable: see the panel logs'));
          if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
          const s = await licence.status();
          if (!s.adminAllowed) throw new HttpError(403, s.message ?? t('Module licence missing or invalid: admin actions turned off'), { licence: s.state });
        });
        const host: ExtensionHost = {
          app: scope, db: ctx.db, ctx, core: coreApi(ctx),
          licence: { licensee: payload.licensee, edition: payload.edition, features: [...payload.features], payload, has: (f) => payload.features.includes(f), state: async () => (await licence.status()).state },
          nav: (e) => {
            if (typeof e?.path !== 'string' || !/^\/[a-z0-9/_-]{1,60}$/.test(e.path) || typeof e.label !== 'string') throw new Error(t('invalid navigation entry'));
            nav.push({ ...e, label: e.label.slice(0, 40), icon: e.icon && NAV_ICONS.has(e.icon) ? e.icon : undefined, section: e.section === 'admin' ? 'admin' : 'main', group: e.group && NAV_GROUPS.has(e.group) ? e.group : undefined });
          },
          hooks: {
            branding: (fn) => { setBrandingResolver(fn); app.addHook('onClose', async () => setBrandingResolver(null)); },
            panelLinks: (fn) => { setPanelLinksResolver(fn); app.addHook('onClose', async () => setPanelLinksResolver(null)); },
            catalogHidden: (fn) => { setCatalogHiddenResolver(fn); app.addHook('onClose', async () => setCatalogHiddenResolver(null)); },
            previewDomain: (fn) => { setPreviewDomainResolver(fn); app.addHook('onClose', async () => setPreviewDomainResolver(null)); },
            onClose: (fn) => { app.addHook('onClose', async () => { await fn(); }); },
          },
          settings: {
            get: async (k) => { const v = (await ctx.db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [`ext:${name}:${k}`])).rows[0]?.value; return v == null ? null : JSON.parse(v); },
            set: async (k, v) => { await ctx.db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [`ext:${name}:${k}`, JSON.stringify(v)]); },
          },
          log: { info: (m) => app.log.info(`[${name}] ${m}`), warn: (m) => app.log.warn(`[${name}] ${m}`) },
        };
        try { await ext.register(host); } catch (e) { failed = e as Error; app.log.error(e as Error, t('module {name}: registration failed', { name })); }
      });
      if (failed) throw failed;
      rt.module.loaded = true;
      loadedFeatures = [...payload.features];
      app.log.info(t('Module {title} {version} loaded (licence {id}, {licensee})', { title: pkg.title, version: pkg.version, id: payload.id, licensee: payload.licensee }));
    } catch (e) {
      rt.module.reason = (e as Error).message;
      app.log.warn(t('Module present in {dir} but not loaded: {reason}', { dir, reason: rt.module.reason }));
    }
  }

  // ---------------------------------------------------------------- licence API (staff)
  const restartRequired = async () => {
    if (!rt.module.present || rt.module.loaded) return false;
    const s = await licence.status();
    return !!s.licence && s.licence.edition === rt.module.edition;
  };
  app.get('/api/licence', async (req) => {
    requireStaff(me(req));
    return { ...licenceView(await licence.status()), module: rt.module, restart_required: await restartRequired() };
  });
  app.put('/api/licence', async (req) => {
    const a = me(req); requireSuperadmin(a);
    if (a.token || a.impersonatorId) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    const b = z.object({ licence: z.string().min(10).max(16 * 1024) }).parse(req.body);
    const r = await licence.install(b.licence);
    if (!r.ok) throw new HttpError(422, r.error);
    const l = r.status.licence!;
    await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'licence.installed', details: { id: l.id, licensee: l.licensee, edition: l.edition, max_servers: l.max_servers, expires_at: l.expires_at } });
    return { ...licenceView(r.status), module: rt.module, restart_required: await restartRequired() };
  });
  app.delete('/api/licence', async (req) => {
    const a = me(req); requireSuperadmin(a);
    if (a.token || a.impersonatorId) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    await licence.remove();
    await audit(ctx.db, { actorId: a.id, ip: a.ip, action: 'licence.removed' });
    return { ok: true };
  });

  // ---------------------------------------------------------------- web extension points
  app.get('/api/extensions', async (req) => {
    const a = me(req);
    const out: any[] = [];
    if (rt.module.loaded && pkg) {
      const entries = [];
      for (const e of nav) {
        if (e.section === 'admin' && !isStaff(a)) continue;
        let ok = true;
        try { ok = e.visible ? !!(await e.visible(a, ctx.db)) : true; } catch { ok = false; }
        if (ok) entries.push({ path: e.path, label: e.label, icon: e.icon ?? null, section: e.section, group: e.group ?? null });
      }
      const base = `/api/extensions/${pkg.name}/web/`;
      out.push({ name: pkg.name, title: pkg.title, version: pkg.version, features: loadedFeatures, nav: entries,
        web: web ? { module: base + web.manifest.entry, styles: web.manifest.styles.map((s) => base + s) } : null });
    }
    let lic: any;
    if (isStaff(a)) { const s = await licence.status(); lic = { state: s.state, message: s.message, module_present: rt.module.present }; }
    return { extensions: out, ...(lic ? { licence: lic } : {}) };
  });

  app.get('/api/extensions/:name/web/:file', async (req, reply) => {
    me(req);
    const { name, file } = req.params as { name: string; file: string };
    if (!rt.module.loaded || !pkg || !web || name !== pkg.name || !ASSET.test(file)) throw notFound('Fichier');
    if (file !== web.manifest.entry && !web.manifest.styles.includes(file)) throw notFound('Fichier');
    const path = join(web.dir, file);
    if (!path.startsWith(web.dir + sep)) throw notFound('Fichier');
    const body = await readFile(path);
    return reply
      .header('content-type', file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8')
      .header('x-content-type-options', 'nosniff')
      // File names carry a content hash: a new module version gets new names.
      .header('cache-control', 'private, max-age=31536000, immutable')
      .send(body);
  });

  return rt;
}
