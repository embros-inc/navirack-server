/**
 * Database managers opened from the panel (lib/db-tools.ts): settings of the hosting team, opening a session
 * from an environment, and the proxy that serves the tool under /dbtools/<session>/.
 *
 * Security, in short:
 *  - no port and no domain: the tool's container is only on the panel's and the sites' internal networks, and
 *    refuses any request without the key only the panel knows;
 *  - every request is checked again: the panel session it was opened from must still be valid, and the user
 *    must still have the "database" permission on the environment (revoking it, or signing out, ends it at once);
 *  - the session token sits in the address, only its hash is stored, and it ends after a few idle minutes;
 *  - the tool's pages are sandboxed (CSP sandbox without allow-same-origin): a flaw in the tool cannot act with
 *    the user's panel session, which is SameSite=Strict and never sent from such a page;
 *  - the tool's own cookies stay on the panel side and the database password never reaches the browser.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { PassThrough, Transform } from 'node:stream';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor, Ctx } from '../app-context.js';
import { assertSitePermission, envFor, isStaff, requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, decryptSecret, HttpError, sha256 } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { DB_TOOL_IDS, DB_TOOLS, getSettings, MAX_SESSION_MS, saveSettings, settingsSchema, themeVariables, TOOL_CSS, toolKey, type DbToolId, type DbToolSettings } from '../lib/db-tools.js';
import { NAVIRACK, type Palette } from '../services/themes.js';
import { requireFeature } from './api.js';
import { sessionCookie } from '../services/auth.js';
import { databaseHostOf } from '../lib/database-address.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
/** Uploads through the tool (imports): same ceiling as the panel's own import. */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
/**
 * Requests of one customer handled at the same time by a tool; the others wait. A tool is shared by the whole
 * server: a customer's long query or import must never take the places of the others.
 */
const PER_CLIENT = 3;
/** And for all customers together, by tool: below the 16 processes of Adminer (agent/dbtools.go). */
const PER_TOOL = 12;
const QUEUE_MS = 60_000;
/** A page of a tool has its head within the first bytes; past this, the page goes through as it comes. */
const HEAD_LIMIT = 256 * 1024;
const RUNNING_KEY = 'db_tools_running';
export const STATE_KEY = 'db_tools_state';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const FONT_RE = /^(gantari|bai-jamjuree|azeret-mono)-latin-[\w-]+\.woff2$/;

/**
 * Sandboxed, a tool's page has no origin of its own: document.cookie, localStorage and service workers throw,
 * which stops the tools' scripts. This runs first and gives them in-memory stand-ins (the tool's real session
 * cookie is kept by the panel and never needed by its scripts).
 */
const SHIM = `(function(){function m(){var d={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}`
  + `try{window.localStorage}catch(e){Object.defineProperty(window,'localStorage',{value:m(),configurable:true});Object.defineProperty(window,'sessionStorage',{value:m(),configurable:true})}`
  + `try{document.cookie}catch(e){var j={};Object.defineProperty(document,'cookie',{configurable:true,get:function(){return Object.keys(j).map(function(k){return k+'='+j[k]}).join('; ')},set:function(v){var p=String(v).split(';')[0],i=p.indexOf('=');if(i>0){var k=p.slice(0,i).trim();if(/max-age=(0|-)|expires=thu, 01 jan 1970/i.test(v))delete j[k];else j[k]=p.slice(i+1).trim()}}})}`
  + `try{navigator.serviceWorker}catch(e){Object.defineProperty(navigator,'serviceWorker',{value:undefined,configurable:true})}})();`;

/** Answer headers of a tool page: sandboxed, never cached, never framed, never indexed, no referrer (the token). */
const SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; connect-src 'self'";
const PASS_RESPONSE = ['content-type', 'content-disposition', 'content-length', 'cache-control', 'etag', 'last-modified', 'expires', 'content-security-policy', 'location', 'accept-ranges', 'content-range'];
const PASS_REQUEST = ['accept', 'accept-language', 'content-type', 'content-length', 'user-agent', 'x-requested-with', 'if-none-match', 'if-modified-since', 'range'];

// ---------------------------------------------------------------------------------------------

function page(title: string, body: string, refresh = false) {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${refresh ? '<meta http-equiv="refresh" content="2">' : ''}`
    + `<title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#F6F7FB;color:#1A1D45;display:grid;place-items:center;min-height:100vh;margin:0}`
    + `@media (prefers-color-scheme:dark){body{background:#12153A;color:#EEF0FA}}main{max-width:32rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;opacity:.8}</style>`
    + `</head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

/** Self-hosted fonts of the panel's interface (hashed names in web/dist/assets), for the tools' stylesheet. */
const ASSETS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../web/dist/assets');
let fontFiles: string[] | null = null;
function fonts(): string[] {
  if (fontFiles) return fontFiles;
  try { fontFiles = existsSync(ASSETS) ? readdirSync(ASSETS).filter((f) => FONT_RE.test(f)) : []; } catch { fontFiles = []; /* no built interface (tests) */ }
  return fontFiles;
}
const fontFile = (name: string) => (fonts().includes(name) ? join(ASSETS, name) : null);
/** @font-face rules for the panel's fonts, served under the session's address (base). */
function fontFaces(base: string): string {
  const find = (re: RegExp) => fonts().find((f) => re.test(f));
  const faces: string[] = [];
  const g = find(/^gantari-latin-wght-normal-.*\.woff2$/), b = find(/^bai-jamjuree-latin-600-normal-.*\.woff2$/), m = find(/^azeret-mono-latin-wght-normal-.*\.woff2$/);
  if (g) faces.push(`@font-face{font-family:"Gantari Variable";font-weight:100 900;font-display:swap;src:url(${base}navirack-font/${g}) format("woff2")}`);
  if (b) faces.push(`@font-face{font-family:"Bai Jamjuree";font-weight:600;font-display:swap;src:url(${base}navirack-font/${b}) format("woff2")}`);
  if (m) faces.push(`@font-face{font-family:"Azeret Mono Variable";font-weight:100 900;font-display:swap;src:url(${base}navirack-font/${m}) format("woff2")}`);
  return faces.join('');
}

/** Cookies set by the tool, kept server-side for the session. */
function applySetCookies(jar: Record<string, string>, setCookie: string[] | string | undefined): boolean {
  if (!setCookie) return false;
  let changed = false;
  for (const line of Array.isArray(setCookie) ? setCookie : [setCookie]) {
    const [pair, ...attrs] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
    if (!/^[\w.!#$%&'*+^`|~-]{1,64}$/.test(name)) continue;
    const expired = attrs.some((a) => /^\s*max-age\s*=\s*(-\d+|0)\s*$/i.test(a))
      || attrs.some((a) => { const m = /^\s*expires\s*=\s*(.+)$/i.exec(a); return !!m && Date.parse(m[1]) < Date.now(); })
      || value === '' || value === 'deleted';
    if (expired) { if (name in jar) { delete jar[name]; changed = true; } continue; }
    if (jar[name] !== value) { jar[name] = value.slice(0, 4096); changed = true; }
  }
  if (Object.keys(jar).length > 40) for (const k of Object.keys(jar).slice(0, Object.keys(jar).length - 40)) delete jar[k];
  return changed;
}

/**
 * Puts the stand-ins first in the page (with the nonce of the tool's own policy when it uses one) and the theme's
 * stylesheet last in the head, so that it wins over the tool's. Some pages (Adminer) have no <head> tag at all.
 */
export function injectIntoPage(html: string, stylesheet: string, toolPolicy: string): string {
  const nonce = /'nonce-([A-Za-z0-9+/=_-]+)'/.exec(toolPolicy)?.[1];
  const shim = `<script${nonce ? ` nonce="${nonce}"` : ''}>${SHIM}</script>`;
  // First: right after <head>, else after <html>, else after the doctype; never before the doctype (quirks mode).
  const first = /<head(\s[^>]{0,500})?>/i.exec(html) ?? /<html(\s[^>]{0,500})?>/i.exec(html) ?? /<!doctype[^>]{0,500}>/i.exec(html);
  const at = first ? first.index + first[0].length : 0;
  html = html.slice(0, at) + shim + html.slice(at);
  // Last in the head: before </head>, else before <body>, else at the end.
  const end = /<\/head>/i.exec(html) ?? /<body[\s>]/i.exec(html);
  return end ? html.slice(0, end.index) + stylesheet + html.slice(end.index) : html + stylesheet;
}

/**
 * The same on a page that passes through: only its beginning is held, never the whole page (a query can answer
 * hundreds of megabytes). Bytes are kept as they are (latin1 both ways): what is added is plain ASCII.
 */
export function pageInjector(stylesheet: string, toolPolicy: string): Transform {
  let head: string | null = '';
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      if (head === null) return done(null, chunk);
      head += chunk.toString('latin1');
      let out: string | null = null;
      if (/<\/head>|<body[\s>]/i.test(head)) out = injectIntoPage(head, stylesheet, toolPolicy);
      else if (head.length > HEAD_LIMIT) out = head;
      if (out === null) return done();
      head = null;
      done(null, Buffer.from(out, 'latin1'));
    },
    flush(done) { done(null, head ? Buffer.from(injectIntoPage(head, stylesheet, toolPolicy), 'latin1') : undefined); },
  });
}

// ---------------------------------------------------------------------------------------------

export function registerDbTools(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  /** Containers started (or being started) by this process: tool → where to reach it. */
  const targets = new Map<DbToolId, Promise<{ host: string; port: number }>>();

  /** Installation state of each tool on the server: only the tools chosen by the hosting team are downloaded. */
  type ToolState = { state: 'installing' | 'installed' | 'failed'; error?: string; at: string };
  async function states(): Promise<Partial<Record<DbToolId, ToolState>>> {
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [STATE_KEY])).rows[0]?.value;
    return raw ? JSON.parse(raw) : {};
  }
  // One change at a time: the tools share the stored values.
  let stateChain: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = stateChain.then(fn);
    stateChain = run.catch(() => undefined);
    return run;
  }
  function setState(tool: DbToolId, st: Omit<ToolState, 'at'> | null): Promise<void> {
    return serial(async () => {
      const all = await states();
      if (st) all[tool] = { ...st, at: new Date().toISOString() }; else delete all[tool];
      await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [STATE_KEY, JSON.stringify(all)]);
    });
  }
  /** Enabled and downloaded: what the sites are offered. A tool enabled before states existed counts as installed. */
  async function installedTools(s: DbToolSettings): Promise<DbToolId[]> {
    const st = await states();
    return s.enabled.filter((k) => !st[k] || st[k]!.state === 'installed');
  }
  function install(tool: DbToolId) {
    return setState(tool, { state: 'installing' }).then(() => ctx.agent.dbToolPull(tool))
      .then(() => setState(tool, { state: 'installed' }))
      .catch((e) => setState(tool, { state: 'failed', error: String((e as Error).message).slice(0, 300) }).catch(() => {}));
  }

  const markRunning = (tool: DbToolId, on: boolean) => serial(async () => {
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RUNNING_KEY])).rows[0]?.value;
    const set = new Set<string>(raw ? JSON.parse(raw) : []);
    if (on === set.has(tool)) return;
    if (on) set.add(tool); else set.delete(tool);
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [RUNNING_KEY, JSON.stringify([...set])]);
  });

  /** Starting and stopping a tool never overlap. */
  const toolChain = new Map<DbToolId, Promise<unknown>>();
  function exclusive<T>(tool: DbToolId, fn: () => Promise<T>): Promise<T> {
    const run = (toolChain.get(tool) ?? Promise.resolve()).then(fn);
    const last: Promise<unknown> = run.catch(() => undefined).then(() => { if (toolChain.get(tool) === last) toolChain.delete(tool); });
    toolChain.set(tool, last);
    return run;
  }

  /** Starts the tool if needed (once at a time per tool); the agent keeps a container already running with the key. */
  function ensureStarted(tool: DbToolId) {
    let p = targets.get(tool);
    if (!p) {
      p = exclusive(tool, async () => {
        const key = await toolKey(db, ctx.cfg.appKey);
        const r = await ctx.agent.dbToolStart(tool, key);
        await markRunning(tool, true);
        return { host: r.host, port: r.port };
      });
      targets.set(tool, p);
      p.catch(() => { if (targets.get(tool) === p) targets.delete(tool); });
    }
    return p;
  }

  /** Requests being handled, by session: such a session is in use, however long the import or the query takes. */
  const inFlight = new Map<number, { tool: DbToolId; n: number }>();
  const working: { clientId: number; tool: DbToolId }[] = [];
  const waiting: { clientId: number; tool: DbToolId; go: () => void }[] = [];
  const free = (clientId: number, tool: DbToolId) =>
    working.filter((w) => w.tool === tool && w.clientId === clientId).length < PER_CLIENT && working.filter((w) => w.tool === tool).length < PER_TOOL;
  /** A place for this customer's request; resolves with the function that gives it back, or null after a minute. */
  function takeSlot(clientId: number, session: number, tool: DbToolId): Promise<(() => void) | null> {
    const f = inFlight.get(session) ?? { tool, n: 0 };
    f.n += 1; inFlight.set(session, f);
    const leave = () => { f.n -= 1; if (!f.n) inFlight.delete(session); };
    const place = { clientId, tool };
    let given = false;
    const give = () => {
      if (given) return;
      given = true; leave();
      working.splice(working.indexOf(place), 1);
      // The first in line that may start: a customer already at their limit does not hold back the next one.
      const k = waiting.findIndex((w) => free(w.clientId, w.tool));
      if (k >= 0) waiting.splice(k, 1)[0].go();
    };
    if (free(clientId, tool)) { working.push(place); return Promise.resolve(give); }
    return new Promise((ok) => {
      const entry = { clientId, tool, go: () => { clearTimeout(timer); working.push(place); ok(give); } };
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(entry), 1); leave(); ok(null); }, QUEUE_MS);
      waiting.push(entry);
    });
  }

  /** Stops a tool nobody uses; false when someone opened it in the meantime. */
  function stopIfUnused(tool: DbToolId, force: boolean): Promise<boolean> {
    return exclusive(tool, async () => {
      if (!force) {
        if ([...inFlight.values()].some((f) => f.tool === tool)) return false;
        if ((await db.query(`SELECT 1 FROM db_tool_sessions WHERE tool=$1 AND closed_at IS NULL LIMIT 1`, [tool])).rows.length) return false;
      }
      targets.delete(tool);
      try { await ctx.agent.dbToolStop(tool); } catch { /* already gone, or no Docker: nothing runs */ }
      await markRunning(tool, false);
      return true;
    });
  }

  /** Scheduler (every minute): ends idle and expired sessions, removes the containers nobody uses any more. */
  ctx.dbToolsIdle = async (now = new Date()) => {
    const s = await getSettings(db);
    // The panel stopped during a download (the agent gives up after 15 minutes): offer to try again.
    for (const [tool, st] of Object.entries(await states()) as [DbToolId, ToolState][]) {
      if (st.state === 'installing' && now.getTime() - Date.parse(st.at) > 20 * 60_000) await setState(tool, { state: 'failed', error: t('The installation was interrupted.') });
    }
    const busy = [...inFlight.keys()];
    if (busy.length) await db.query(`UPDATE db_tool_sessions SET last_seen_at=$1 WHERE id = ANY($2::int[]) AND closed_at IS NULL`, [now.toISOString(), busy]);
    await db.query(`UPDATE db_tool_sessions SET closed_at=$1, close_reason='idle'
                     WHERE closed_at IS NULL AND NOT (id = ANY($4::int[])) AND (last_seen_at < $1::timestamptz - make_interval(mins => $2) OR created_at < $1::timestamptz - make_interval(secs => $3))`,
      [now.toISOString(), s.idleMinutes, MAX_SESSION_MS / 1000, busy]);
    // The audit log keeps who opened what: the ended sessions (address, cookies of the tool) are not needed for long.
    await db.query(`DELETE FROM db_tool_sessions WHERE closed_at < $1::timestamptz - interval '7 days'`, [now.toISOString()]);
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RUNNING_KEY])).rows[0]?.value;
    const running: DbToolId[] = raw ? JSON.parse(raw) : [];
    const stopped: string[] = [];
    for (const tool of running) {
      // Being started or stopped (a download can take minutes): the other tasks of the scheduler do not wait for it.
      if (toolChain.has(tool)) continue;
      if (await stopIfUnused(tool, !s.enabled.includes(tool))) stopped.push(tool);
    }
    return stopped;
  };

  // --- Settings (hosting team) ------------------------------------------------------------------

  // The installation's theme dressed for a database tool installed from the catalogue on its own domain (Adminer,
  // phpMyAdmin): the tool's container imports it from the panel. Colours and fonts only, the same for everyone,
  // so it needs no session (docs/adr/0017-application-sheets-and-licences.md).
  app.get('/api/catalog-theme/:file', async (req, reply) => {
    const m = /^(adminer|phpmyadmin)\.css$/.exec(String((req.params as any).file ?? ''));
    if (!m) return reply.code(404).send('Not found');
    const row = (await db.query(`SELECT palettes FROM themes WHERE is_default LIMIT 1`)).rows[0];
    const palettes: { light: Palette; dark: Palette } = row?.palettes ?? NAVIRACK;
    return reply.header('content-type', 'text/css; charset=utf-8').header('cache-control', 'public, max-age=600').header('access-control-allow-origin', '*')
      .send(themeVariables({ ...palettes, mode: null }, fontFaces('/api/catalog-theme/')) + TOOL_CSS[m[1] as DbToolId]);
  });
  app.get('/api/catalog-theme/navirack-font/:name', async (req, reply) => {
    const name = String((req.params as any).name ?? '');
    const file = FONT_RE.test(name) ? fontFile(name) : null;
    if (!file) return reply.code(404).send('Not found');
    return reply.header('content-type', 'font/woff2').header('cache-control', 'public, max-age=86400').header('access-control-allow-origin', '*').send(createReadStream(file));
  });

  app.get('/api/db-tools', async (req) => {
    requireStaff(me(req));
    const s = await getSettings(db);
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RUNNING_KEY])).rows[0]?.value;
    const open = (await db.query(`SELECT tool, count(*)::int AS n FROM db_tool_sessions WHERE closed_at IS NULL GROUP BY tool`)).rows;
    const st = await states();
    return {
      settings: s,
      tools: DB_TOOL_IDS.map((k) => ({ id: k, label: DB_TOOLS[k].label, description: t(DB_TOOLS[k].description), engines: DB_TOOLS[k].engines,
        sizeMb: DB_TOOLS[k].sizeMb,
        // not_installed: nothing on the server; installing: downloading; installed: offered to the sites.
        state: !s.enabled.includes(k) ? 'not_installed' : (st[k]?.state ?? 'installed'), error: s.enabled.includes(k) ? st[k]?.error ?? null : null,
        running: (raw ? JSON.parse(raw) : []).includes(k), openSessions: open.find((o: any) => o.tool === k)?.n ?? 0 })),
    };
  });

  app.put('/api/db-tools', async (req) => {
    const a = me(req);
    requireSuperadmin(a);
    const b = settingsSchema.parse(req.body);
    const enabled = [...new Set(b.enabled)];
    // The default tool is always one of the enabled ones.
    const next: DbToolSettings = { ...b, enabled, default: enabled.includes(b.default) ? b.default : (enabled[0] ?? 'adminer') };
    const before = await getSettings(db);
    await saveSettings(db, next);
    // Uninstalled: sessions closed, container and image removed from the server.
    for (const tool of before.enabled.filter((x) => !next.enabled.includes(x))) {
      await db.query(`UPDATE db_tool_sessions SET closed_at=now(), close_reason='disabled' WHERE tool=$1 AND closed_at IS NULL`, [tool]);
      await exclusive(tool, async () => {
        targets.delete(tool);
        try { await ctx.agent.dbToolRemove(tool); } catch { /* no Docker or already gone */ }
        await markRunning(tool, false);
      });
      await setState(tool, null);
    }
    // Installed: only the chosen tool is downloaded, in the background (the page shows its progress).
    const retry = new Set((Object.entries(await states()) as [DbToolId, ToolState][]).filter(([, v]) => v.state === 'failed').map(([k]) => k));
    for (const tool of next.enabled.filter((x) => !before.enabled.includes(x) || retry.has(x))) void install(tool);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'db_tools.updated', details: next });
    return next;
  });

  // --- Opening from an environment ---------------------------------------------------------------

  async function toolsFor(envId: number) {
    const s = await getSettings(db);
    const d = (await db.query(`SELECT d.engine, sv.is_local FROM databases d JOIN environments e ON e.id=d.environment_id
                                 LEFT JOIN servers sv ON sv.id=e.server_id WHERE d.environment_id=$1`, [envId])).rows[0];
    if (!d) return { s, d: null, tools: [] as DbToolId[] };
    const tools = (await installedTools(s)).filter((k) => (DB_TOOLS[k].engines as string[]).includes(d.engine));
    return { s, d, tools };
  }

  app.get('/api/environments/:id/database/manager', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'database');
    const { s, d, tools } = await toolsFor(env.id);
    return {
      tools: tools.map((k) => ({ id: k, label: DB_TOOLS[k].label })),
      default: tools.includes(s.default) ? s.default : (tools[0] ?? null),
      // Only on the panel's own server for now: the other servers have no port open towards the panel.
      available: !!d && tools.length > 0 && d.is_local !== false,
      reason: !d ? 'no_database' : !tools.length ? 'disabled' : d.is_local === false ? 'remote_server' : null,
      idleMinutes: s.idleMinutes,
    };
  });

  app.post('/api/environments/:id/database/manager', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'database');
    const panelSession = sessionCookie(req.cookies);
    // Only from a panel session: never with an API token or an AI access.
    if (a.token || !panelSession) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    const b = z.object({ tool: z.enum(DB_TOOL_IDS as [DbToolId, ...DbToolId[]]).optional() }).parse(req.body ?? {});
    const { s, d, tools } = await toolsFor(env.id);
    if (!d) throw new HttpError(404, t('This environment has no database'));
    const tool = b.tool ?? (tools.includes(s.default) ? s.default : tools[0]);
    if (!tool || !tools.includes(tool)) throw new HttpError(409, t('No database manager is turned on for this server: the hosting team turns it on in Server settings.'));
    if (d.is_local === false) throw new HttpError(409, t('The database manager is only available for sites on the main server for now.'));
    const open = (await db.query(`SELECT count(*)::int AS n FROM db_tool_sessions WHERE user_id=$1 AND closed_at IS NULL`, [a.id])).rows[0].n;
    if (open >= 5) {
      // The oldest one gives way: a user rarely needs more than a few tabs.
      await db.query(`UPDATE db_tool_sessions SET closed_at=now(), close_reason='replaced' WHERE id IN (SELECT id FROM db_tool_sessions WHERE user_id=$1 AND closed_at IS NULL ORDER BY last_seen_at LIMIT $2)`, [a.id, open - 4]);
    }
    const appearance = (await db.query(`SELECT u.ui_mode, u.ui_theme FROM users u WHERE u.id=$1`, [a.id])).rows[0];
    const themeRow = appearance?.ui_theme && appearance.ui_theme !== 'navirack'
      ? (await db.query(`SELECT palettes FROM themes WHERE slug=$1`, [appearance.ui_theme])).rows[0]
      : (await db.query(`SELECT palettes FROM themes WHERE is_default LIMIT 1`)).rows[0];
    const palettes: { light: Palette; dark: Palette } = themeRow?.palettes ?? NAVIRACK;
    const token = randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO db_tool_sessions (token_hash, user_id, impersonator_id, panel_session_hash, environment_id, tool, theme, ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [sha256(token), a.id, a.impersonatorId, sha256(panelSession), env.id, tool, JSON.stringify({ ...palettes, mode: appearance?.ui_mode ?? null }), a.ip]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'database.manager_opened', details: { tool } });
    void ensureStarted(tool).catch(() => {});
    return { url: `/dbtools/${token}/`, tool, idleMinutes: s.idleMinutes };
  });

  // --- The proxy -----------------------------------------------------------------------------------

  type Session = { id: number; user_id: number; environment_id: number; client_id: number; role: string; tool: DbToolId; cookies: Record<string, string>; theme: any;
    db_name: string; db_user: string; password_enc: string; engine: string; env_vars: Record<string, string> | null };

  /** The session behind a token, if it may still be used: open, recent, its panel session valid, the permission still there. */
  async function sessionOf(token: string, ip: string): Promise<Session | null> {
    if (!TOKEN_RE.test(token)) return null;
    const r = (await db.query(
      `SELECT ts.*, d.name AS db_name, d.username AS db_user, d.password_enc, d.engine, e.env_vars, e.site_id, s.client_id,
              u.role, u.client_id AS user_client_id, u.client_role, u.email, u.name AS user_name, ps.impersonator_id AS ps_impersonator
         FROM db_tool_sessions ts
         JOIN users u ON u.id=ts.user_id AND NOT u.disabled
         JOIN sessions ps ON ps.token_hash=ts.panel_session_hash AND ps.user_id=ts.user_id AND ps.expires_at > now()
         JOIN environments e ON e.id=ts.environment_id JOIN sites s ON s.id=e.site_id
         JOIN databases d ON d.environment_id=ts.environment_id
        WHERE ts.token_hash=$1 AND ts.closed_at IS NULL`, [sha256(token)])).rows[0];
    if (!r) return null;
    const st = await getSettings(db);
    const idle = Date.now() - new Date(r.last_seen_at).getTime() > st.idleMinutes * 60_000;
    if (idle || Date.now() - new Date(r.created_at).getTime() > MAX_SESSION_MS || !st.enabled.includes(r.tool)) {
      await db.query(`UPDATE db_tool_sessions SET closed_at=now(), close_reason=$2 WHERE id=$1`, [r.id, idle ? 'idle' : !st.enabled.includes(r.tool) ? 'disabled' : 'expired']);
      return null;
    }
    const actor: Actor = { id: r.user_id, email: r.email, name: r.user_name, role: r.role, clientId: r.user_client_id, clientRole: r.client_role, impersonatorId: r.ps_impersonator, ip };
    try {
      await assertSitePermission(db, actor, r.site_id, r.client_id, 'database');
      if (!isStaff(actor) && actor.clientId) await requireFeature(db, actor.clientId, 'database');
    } catch {
      await db.query(`UPDATE db_tool_sessions SET closed_at=now(), close_reason='revoked' WHERE id=$1`, [r.id]);
      return null;
    }
    return r as Session;
  }

  const ended = (reply: FastifyReply) => reply.code(410).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
    .header('content-security-policy', SANDBOX).header('referrer-policy', 'no-referrer')
    .send(page(t('Session ended'), t('This database manager session has ended (inactivity, sign-out or access removed). Open it again from the Navirack panel.')));

  app.register(async (sub) => {
    // The request body goes to the tool as it comes (forms, file imports): no parsing here.
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser('*', (_req, _payload, done) => done(null, undefined));

    // One spelling only. The router also accepts an encoded one (/%64btools/…), but the panel's headers, the logs
    // and the path sent to the tool are decided on the address as received.
    sub.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith(`/dbtools/${(req.params as any).token}`)) { req.raw.resume(); return reply.code(404).send('Not found'); }
    });

    sub.all('/dbtools/:token', async (req, reply) => reply.redirect(`/dbtools/${(req.params as any).token}/`));

    sub.all('/dbtools/:token/*', async (req, reply) => {
      const { token } = req.params as { token: string; '*': string };
      const rest = (req.params as any)['*'] as string;
      const s = await sessionOf(token, req.ip);
      if (!s) { req.raw.resume(); return ended(reply); }
      const base = `/dbtools/${token}/`;

      // The page has an opaque origin ("null"): its own requests (Ajax, fonts) are cross-origin and need this.
      // No credentials are involved: the token in the address is the access.
      if (req.headers.origin === 'null') reply.header('access-control-allow-origin', 'null').header('vary', 'Origin');
      if (req.method === 'OPTIONS') {
        req.raw.resume();
        return reply.code(204).header('access-control-allow-methods', 'GET, POST, HEAD')
          .header('access-control-allow-headers', 'X-Requested-With, Content-Type, Accept, Accept-Language').header('access-control-max-age', '600').send();
      }
      // The panel's fonts, for the theme.
      if (rest.startsWith('navirack-font/')) {
        const name = rest.slice('navirack-font/'.length);
        const file = FONT_RE.test(name) ? fontFile(name) : null;
        if (!file) return reply.code(404).send('Not found');
        return reply.header('content-type', 'font/woff2').header('cache-control', 'private, max-age=86400').header('access-control-allow-origin', '*').send(createReadStream(file));
      }
      // The panel's theme, dressed for this tool.
      if (rest === 'navirack-theme.css') {
        const th = s.theme ?? { ...NAVIRACK, mode: null };
        return reply.header('content-type', 'text/css; charset=utf-8').header('cache-control', 'private, max-age=600')
          .send(themeVariables(th, fontFaces(base)) + TOOL_CSS[s.tool]);
      }

      // Every minute at most: the session is in use.
      if (Date.now() - new Date((s as any).last_seen_at).getTime() > 60_000) await db.query(`UPDATE db_tool_sessions SET last_seen_at=now() WHERE id=$1`, [s.id]);

      let target: { host: string; port: number };
      try { target = await ensureStarted(s.tool); } catch (e) {
        req.raw.resume();
        req.log.error({ err: e, tool: s.tool }, 'database manager not started');
        return reply.code(502).header('content-type', 'text/html; charset=utf-8').header('content-security-policy', SANDBOX).header('cache-control', 'no-store')
          .send(page(t('Database manager unavailable'), s.role === 'client' ? t('It could not be started. Try again in a minute or ask your host.') : t('It could not be started: {value}', { value: String((e as Error).message).replace(/[<>&]/g, '') })));
      }

      const headers: Record<string, string> = {};
      for (const h of PASS_REQUEST) { const v = req.headers[h]; if (typeof v === 'string') headers[h] = v; }
      const read = req.method === 'GET' || req.method === 'HEAD';
      // A read is sent without a body: announcing one would leave the tool waiting for it.
      if (read) { delete headers['content-length']; delete headers['content-type']; }
      const password = decryptSecret(ctx.cfg.appKey, s.password_enc);
      const b64 = (v: string) => Buffer.from(v, 'utf8').toString('base64');
      Object.assign(headers, {
        'accept-encoding': 'identity',
        'x-navirack-key': await toolKey(db, ctx.cfg.appKey),
        'x-navirack-db-driver': b64(s.engine === 'postgresql' ? 'pgsql' : 'server'),
        'x-navirack-db-server': b64(databaseHostOf(s)),
        'x-navirack-db-username': b64(s.db_user),
        'x-navirack-db-password': b64(password),
        'x-navirack-db-db': b64(s.db_name),
        'x-navirack-base': `${ctx.cfg.publicUrl.replace(/\/$/, '')}${base}`,
        'x-forwarded-for': req.ip,
      });
      const jar = { ...(s.cookies ?? {}) };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) headers.cookie = cookie;
      const declared = Number(req.headers['content-length'] ?? 0);
      if (declared > MAX_UPLOAD_BYTES) { req.raw.resume(); throw new HttpError(413, t('File too large (64 MB max): import it over SSH.')); }

      const page503 = (title: string, text: string, refresh = false) => reply.code(503).header('content-type', 'text/html; charset=utf-8')
        .header('content-security-policy', SANDBOX).header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').send(page(title, text, refresh));
      // Never reloaded by itself: what stopped the tool would be run again.
      const interrupted = () => page503(t('The operation was interrupted'), t('The database manager stopped before the end (file too large, or operation too long). Check the data before trying again.'));
      const release = await takeSlot(s.client_id, s.id, s.tool);
      if (!release) { req.raw.resume(); return page503(t('The database manager is busy'), t('Several operations are still running. Wait for them to end, then reload the page.')); }
      if (req.raw.destroyed && req.raw.aborted) { release(); return reply.hijack(); }

      let upstream: http.IncomingMessage | null;
      try {
        upstream = await new Promise<http.IncomingMessage | null>((ok, ko) => {
          // The address goes on exactly as received (already encoded), after the session's part.
          const path = req.url.slice(base.length - 1);
          const out = http.request({ host: target.host, port: target.port, method: req.method, path, headers, timeout: 600_000 }, ok);
          // The place is given back when the tool has finished, not when the browser leaves: the query still runs.
          out.on('close', release);
          out.on('error', (e: NodeJS.ErrnoException) => (e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') ? ok(null) : ko(e));
          out.on('timeout', () => out.destroy(new Error('timeout')));
          let sent = 0;
          req.raw.on('data', (c: Buffer) => { sent += c.length; if (sent > MAX_UPLOAD_BYTES) { out.destroy(new Error(t('File too large (64 MB max): import it over SSH.'))); req.raw.destroy(); } });
          // The browser left in the middle of a file: nothing is run from half of it.
          req.raw.on('aborted', () => { if (!req.raw.complete) out.destroy(new Error('aborted')); });
          if (read) { req.raw.resume(); out.end(); } else req.raw.pipe(out);
        });
      } catch (e) {
        release();
        req.log.warn({ err: e, tool: s.tool }, 'database manager request failed');
        return interrupted();
      }
      if (!upstream) {
        // Just started: the tool's server takes a moment to listen.
        release();
        targets.delete(s.tool);
        return page503(t('Starting the database manager…'), t('This takes a few seconds the first time. The page reloads on its own.'), read);
      }

      // Both policies apply: the tool's own, and the sandbox that keeps it away from the panel's session.
      const own = upstream.headers['content-security-policy'];
      const html = String(upstream.headers['content-type'] ?? '').startsWith('text/html');
      const body = html ? pageInjector(`<link rel="stylesheet" href="${base}navirack-theme.css">`, String(own ?? '')) : new PassThrough();
      // Wired before anything else is awaited: the tool can stop at any moment, and the browser must not wait for ever.
      const from = upstream;
      from.on('error', (e) => body.destroy(e));
      body.on('error', () => { /* the answer is cut, the browser sees it */ });
      // The browser left: the rest of the answer is dropped as it comes, and the place given back at its end.
      body.on('close', () => { if (!from.readableEnded) { from.unpipe(body); from.resume(); } });
      from.pipe(body);

      try {
        if (applySetCookies(jar, upstream.headers['set-cookie'])) await db.query(`UPDATE db_tool_sessions SET cookies=$2 WHERE id=$1`, [s.id, JSON.stringify(jar)]);
      } catch (e) { body.destroy(); throw e; }
      if (body.destroyed) return interrupted();
      reply.code(upstream.statusCode ?? 502);
      for (const h of PASS_RESPONSE) {
        const v = upstream.headers[h];
        if (v === undefined) continue;
        if (h === 'location') {
          const loc = String(v).replace(/^https?:\/\/[^/]+\//, '/');
          reply.header('location', loc.startsWith('/') && !loc.startsWith(base) ? base + loc.slice(1) : loc);
        } else reply.header(h, v as string);
      }
      reply.header('content-security-policy', own ? [String(own), SANDBOX] : SANDBOX);
      reply.header('referrer-policy', 'no-referrer').header('x-frame-options', 'DENY').header('x-robots-tag', 'noindex, nofollow');
      if (html) reply.removeHeader('content-length').header('cache-control', 'no-store');
      return reply.send(body);
    });
  });
}
