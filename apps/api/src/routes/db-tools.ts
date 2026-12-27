/**
 * Database managers opened from the panel (lib/db-tools.ts): settings of the hosting team, opening a session
 * from an environment, and the proxy that serves the tool under /dbtools/<session>/.
 *
 * Security, in short:
 *  - no port and no domain: the tool's container is only on the panel's and the sites' internal networks, and
 *    refuses any request without the key only the panel knows;
 *  - every request is checked again: the panel session it was opened from must still be valid, and the user
 *    must still have the "database" permission on the environment (revoking it, or signing out, ends it at once);
 *  - a tool is only offered where the hosting team added it (a site, a customer, the accounts chosen for the
 *    whole server) or where the customer added it for themselves, each with its own container and key;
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
import { assertNotPrivateForStaff, assertSitePermission, envFor, isStaff, requireStaff, requireSuperadmin } from '../app-context.js';
import { audit, decryptSecret, HttpError, sha256 } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { DB_TOOL_IDS, DB_TOOLS, getSettings, grantsFor, instanceKey, instanceOf, MAX_SESSION_MS, saveSettings, settingsSchema, themeVariables, TOOL_CSS, toolKey, type DbToolId, type Grant, type GrantScope } from '../lib/db-tools.js';
import { NAMES_SCRIPT, outrank, SESSION_CSS } from '../lib/db-tool-styles.js';
import { NAVIRACK, type Palette } from '../services/themes.js';
import { requireFeature } from './api.js';
import { disabledFeatures } from '../services/branding.js';
import { sessionCookie } from '../services/auth.js';
import { databaseHostOf } from '../lib/database-address.js';

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
/** Uploads through the tool (imports): same ceiling as the panel's own import. */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
/**
 * Requests on one customer's databases handled at the same time, all tools and sites together; the others wait: the
 * database server is shared, and a customer's long queries must never take it from the others.
 */
const PER_CLIENT = 3;
/** And by container: below the 16 processes of Adminer (agent/dbtools.go). */
const PER_INSTANCE = 12;
const QUEUE_MS = 60_000;
/** A page of a tool has its head within the first bytes; past this, the page goes through as it comes. */
const HEAD_LIMIT = 256 * 1024;
const RUNNING_KEY = 'db_tools_running';
export const STATE_KEY = 'db_tools_state';
// The side the panel session is on (actorFromToken): a customer's user may also belong to the hosting team.
const SPACE_ROLE = `CASE WHEN u.staff_role IS NOT NULL AND ps.impersonator_id IS NULL AND ps.space IS DISTINCT FROM 'client' THEN u.staff_role ELSE u.role END`;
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
 * Puts the stand-ins and the script that shortens table names first in the page (with the nonce of the tool's own policy when it uses one) and the theme's
 * stylesheet last in the head, so that it wins over the tool's. Some pages (Adminer) have no <head> tag at all.
 */
export function injectIntoPage(html: string, stylesheet: string, toolPolicy: string): string {
  const nonce = /'nonce-([A-Za-z0-9+/=_-]+)'/.exec(toolPolicy)?.[1];
  const shim = `<script${nonce ? ` nonce="${nonce}"` : ''}>${SHIM}${NAMES_SCRIPT}</script>`;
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
  /** A container: "tool:instance". Plain "tool" is the single one of 1.2.0, only ever stopped. */
  const nameOf = (tool: DbToolId, instance: string) => (instance ? `${tool}:${instance}` : tool);
  const partsOf = (name: string): [DbToolId, string] => { const [tool, instance = ''] = name.split(':'); return [tool as DbToolId, instance]; };
  /** Containers started (or being started) by this process: where to reach them. */
  const targets = new Map<string, Promise<{ host: string; port: number }>>();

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
  /** Resolves once it is shown as downloading; the download goes on (several minutes on a slow line). */
  async function install(tool: DbToolId) {
    await setState(tool, { state: 'installing' });
    void ctx.agent.dbToolPull(tool)
      .then(() => setState(tool, { state: 'installed' }))
      .catch((e) => setState(tool, { state: 'failed', error: String((e as Error).message).slice(0, 300) }).catch(() => {}));
  }

  const markRunning = (name: string, on: boolean) => serial(async () => {
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RUNNING_KEY])).rows[0]?.value;
    const set = new Set<string>(raw ? JSON.parse(raw) : []);
    if (on === set.has(name)) return;
    if (on) set.add(name); else set.delete(name);
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [RUNNING_KEY, JSON.stringify([...set])]);
  });

  /** Starting and stopping a container never overlap. */
  const chains = new Map<string, Promise<unknown>>();
  function exclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (chains.get(name) ?? Promise.resolve()).then(fn);
    const last: Promise<unknown> = run.catch(() => undefined).then(() => { if (chains.get(name) === last) chains.delete(name); });
    chains.set(name, last);
    return run;
  }

  /** Starts the container if needed (once at a time); the agent keeps one already running with the key. */
  function ensureStarted(tool: DbToolId, instance: string) {
    const name = nameOf(tool, instance);
    let p = targets.get(name);
    if (!p) {
      p = exclusive(name, async () => {
        const key = instanceKey(await toolKey(db, ctx.cfg.appKey), instance);
        // Written first: a panel stopped in the middle still knows what it has to stop.
        await markRunning(name, true);
        const r = await ctx.agent.dbToolStart(tool, instance, key);
        return { host: r.host, port: r.port };
      });
      targets.set(name, p);
      p.catch(() => { if (targets.get(name) === p) targets.delete(name); });
    }
    return p;
  }

  /** Requests being handled, by session: such a session is in use, however long the import or the query takes. */
  const inFlight = new Map<number, { name: string; n: number }>();
  type Place = { clientId: number; name: string };
  const working: Place[] = [];
  const waiting: (Place & { go: () => void })[] = [];
  const free = (p: Place) => working.filter((w) => w.clientId === p.clientId).length < PER_CLIENT && working.filter((w) => w.name === p.name).length < PER_INSTANCE;
  /** A place for this customer's request; resolves with the function that gives it back, or null after a minute. */
  function takeSlot(clientId: number, session: number, name: string): Promise<(() => void) | null> {
    const f = inFlight.get(session) ?? { name, n: 0 };
    f.n += 1; inFlight.set(session, f);
    const leave = () => { f.n -= 1; if (!f.n) inFlight.delete(session); };
    const place = { clientId, name };
    let given = false;
    const give = () => {
      if (given) return;
      given = true; leave();
      working.splice(working.indexOf(place), 1);
      // The first in line that may start: a customer already at their limit does not hold back the next one.
      const k = waiting.findIndex(free);
      if (k >= 0) waiting.splice(k, 1)[0].go();
    };
    if (free(place)) { working.push(place); return Promise.resolve(give); }
    return new Promise((ok) => {
      const entry = { ...place, go: () => { clearTimeout(timer); working.push(place); ok(give); } };
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(entry), 1); leave(); ok(null); }, QUEUE_MS);
      waiting.push(entry);
    });
  }

  const allGrants = async () => (await db.query(`SELECT id, tool, scope, site_id, client_id, client_access FROM db_tool_grants`)).rows as Grant[];
  /** The grant a user opens a tool with: the hosting team has them all, a customer those open to them. */
  const usable = (grants: Grant[], staff: boolean) => grants.filter((g) => staff || g.client_access);

  /** The containers the open sessions use. */
  async function inUse(): Promise<Set<string>> {
    const used = new Set([...inFlight.values()].map((f) => f.name));
    const s = await getSettings(db);
    const open = (await db.query(`SELECT DISTINCT ts.tool, e.site_id, st.client_id, ${SPACE_ROLE} AS role FROM db_tool_sessions ts JOIN users u ON u.id=ts.user_id
                                    LEFT JOIN sessions ps ON ps.token_hash=ts.panel_session_hash
                                    JOIN environments e ON e.id=ts.environment_id JOIN sites st ON st.id=e.site_id WHERE ts.closed_at IS NULL`)).rows;
    for (const o of open) {
      const g = usable(await grantsFor(db, s, o.site_id, o.client_id), o.role !== 'client').find((x) => x.tool === o.tool);
      if (g) used.add(nameOf(o.tool, instanceOf(g)));
    }
    return used;
  }

  /** Stops a container nobody uses; false when someone opened it in the meantime. */
  function stopIfUnused(name: string): Promise<boolean> {
    return exclusive(name, async () => {
      if ((await inUse()).has(name)) return false;
      targets.delete(name);
      try { await ctx.agent.dbToolStop(...partsOf(name)); } catch { return false; /* tried again in a minute */ }
      await markRunning(name, false);
      return true;
    });
  }
  const runningNow = async (): Promise<string[]> => {
    const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [RUNNING_KEY])).rows[0]?.value;
    return raw ? JSON.parse(raw) : [];
  };

  /** A tool no site has any more leaves the server: containers, then image. */
  async function removeUnowned() {
    const owned = new Set((await allGrants()).map((g) => g.tool));
    for (const [tool, st] of Object.entries(await states()) as [DbToolId, ToolState][]) {
      if (owned.has(tool) || st.state === 'installing') continue;
      // Forgotten only once really gone: the agent may be restarting (an update), and the scheduler tries again.
      try { await ctx.agent.dbToolRemove(tool); } catch { continue; }
      for (const name of (await runningNow()).filter((n) => partsOf(n)[0] === tool)) { targets.delete(name); await markRunning(name, false); }
      if (!(await allGrants()).some((g) => g.tool === tool)) await setState(tool, null);
      else void install(tool); // added somewhere in the meantime: its image has just gone
    }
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
    const stopped: string[] = [];
    for (const name of await runningNow()) {
      // Being started or stopped (a download can take minutes): the other tasks of the scheduler do not wait for it.
      if (chains.has(name)) continue;
      if (await stopIfUnused(name)) stopped.push(name);
    }
    await removeUnowned();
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
      .send(themeVariables({ ...palettes, mode: null }, fontFaces('/api/catalog-theme/')) + (m[1] === 'phpmyadmin' ? outrank(TOOL_CSS.phpmyadmin) : TOOL_CSS[m[1] as DbToolId]));
  });
  app.get('/api/catalog-theme/navirack-font/:name', async (req, reply) => {
    const name = String((req.params as any).name ?? '');
    const file = FONT_RE.test(name) ? fontFile(name) : null;
    if (!file) return reply.code(404).send('Not found');
    return reply.header('content-type', 'font/woff2').header('cache-control', 'public, max-age=86400').header('access-control-allow-origin', '*').send(createReadStream(file));
  });

  app.get('/api/db-tools', async (req) => {
    requireStaff(me(req));
    const settings = await getSettings(db);
    const running = await runningNow();
    const st = await states();
    const grants = (await db.query(
      `SELECT g.id, g.tool, g.scope, g.client_access, g.site_id, COALESCE(g.client_id, s.client_id) AS client_id, s.name AS site_name, c.name AS client_name, c.private
         FROM db_tool_grants g LEFT JOIN sites s ON s.id=g.site_id LEFT JOIN clients c ON c.id=COALESCE(g.client_id, s.client_id)
        ORDER BY c.name, s.name, g.id`)).rows;
    return {
      settings,
      tools: DB_TOOL_IDS.map((k) => {
        const mine = grants.filter((g: any) => g.tool === k);
        return { id: k, label: DB_TOOLS[k].label, description: t(DB_TOOLS[k].description), engines: DB_TOOLS[k].engines, sizeMb: DB_TOOLS[k].sizeMb,
          // not_installed: nothing on the server; installing: downloading; installed: ready where it was added.
          state: !mine.length ? 'not_installed' : (st[k]?.state ?? 'installed'), error: mine.length ? st[k]?.error ?? null : null,
          // A private customer's sites are not the team's to see.
          grants: mine.filter((g: any) => !g.private).map(({ private: _p, ...g }: any) => ({ ...g, running: running.includes(nameOf(k, instanceOf(g))) })) };
      }),
    };
  });

  app.put('/api/db-tools', async (req) => {
    const a = me(req);
    requireSuperadmin(a);
    // What is not sent keeps its value.
    const next = settingsSchema.parse({ ...(await getSettings(db)), ...(req.body as object ?? {}) });
    await saveSettings(db, next);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, action: 'db_tools.updated', details: next });
    return next;
  });

  /** Who adds and removes tools: the hosting team anywhere, an owner in their own account when the plan includes it. */
  async function assertManages(a: Actor, scope: GrantScope, clientId: number | null) {
    if (a.role === 'superadmin') return assertNotPrivateForStaff(db, a, clientId);
    // Another customer's site or account is never said to exist.
    if (!isStaff(a) && scope !== 'server' && a.clientId !== clientId) throw new HttpError(404, t('Not found'));
    if (isStaff(a) || a.clientRole !== 'owner' || scope === 'server') throw new HttpError(403, t('Access denied'));
    if (a.token) throw new HttpError(403, t('Action reserved for a session opened in the panel'));
    await requireFeature(db, a.clientId!, 'database');
    await requireFeature(db, a.clientId!, 'db_tools');
  }

  const grantSchema = z.object({
    tool: z.enum(DB_TOOL_IDS as [DbToolId, ...DbToolId[]]), clientAccess: z.boolean().optional(),
    scope: z.enum(['site', 'client', 'server']), siteId: id.optional(), clientId: id.optional(),
  });
  /** Adds a tool to a site, a customer or the whole server, or changes who may open it there. */
  app.post('/api/db-tools/grants', async (req) => {
    const a = me(req);
    const b = grantSchema.parse(req.body);
    const siteId = b.scope === 'site' ? b.siteId ?? null : null, clientId = b.scope === 'client' ? b.clientId ?? null : null;
    const target = b.scope === 'site' ? (await db.query(`SELECT client_id FROM sites WHERE id=$1`, [siteId])).rows[0]
      : b.scope === 'client' ? (await db.query(`SELECT id AS client_id FROM clients WHERE id=$1`, [clientId])).rows[0] : { client_id: null };
    if (!target) throw new HttpError(404, t('Not found'));
    await assertManages(a, b.scope, target.client_id);
    // Added by the customer: for the customer. Added by the team: for the team, unless it says otherwise.
    const clientAccess = isStaff(a) ? b.clientAccess ?? false : true;
    const g = (await db.query(
      `INSERT INTO db_tool_grants (tool, scope, site_id, client_id, client_access, created_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tool, scope, COALESCE(site_id, 0), COALESCE(client_id, 0)) DO UPDATE SET client_access=EXCLUDED.client_access
       RETURNING id, tool, scope, site_id, client_id, client_access`, [b.tool, b.scope, siteId, clientId, clientAccess, a.id])).rows[0] as Grant;
    // Downloaded once, the first time it is added somewhere (or again after a failure); its instances share the image.
    const st = (await states())[b.tool]?.state;
    if (st !== 'installed' && st !== 'installing') await install(b.tool);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId: target.client_id, action: 'db_tools.added', details: { tool: b.tool, scope: b.scope, siteId, clientAccess } });
    return g;
  });

  app.delete('/api/db-tools/grants/:id', async (req) => {
    const a = me(req);
    const g = (await db.query(`SELECT g.*, COALESCE(g.client_id, s.client_id) AS owner, COALESCE(u.role = 'client', FALSE) AS by_client FROM db_tool_grants g
                                 LEFT JOIN sites s ON s.id=g.site_id LEFT JOIN users u ON u.id=g.created_by WHERE g.id=$1`, [id.parse((req.params as any).id)])).rows[0] as (Grant & { owner: number | null; by_client: boolean }) | undefined;
    // The hosting team's own additions, closed to the customer, are not theirs to see or remove.
    if (!g || (!isStaff(a) && !g.client_access)) throw new HttpError(404, t('Not found'));
    await assertManages(a, g.scope, g.owner);
    const clientId = g.owner;
    // The team added it for itself too: the customer gives up their own access, the team keeps its own.
    if (!isStaff(a) && !g.by_client) {
      await db.query(`UPDATE db_tool_grants SET client_access=FALSE WHERE id=$1`, [g.id]);
      await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId, action: 'db_tools.closed', details: { tool: g.tool, scope: g.scope, siteId: g.site_id } });
      return { ok: true };
    }
    await db.query(`DELETE FROM db_tool_grants WHERE id=$1`, [g.id]);
    await audit(db, { actorId: a.id, impersonatorId: a.impersonatorId, ip: a.ip, clientId, action: 'db_tools.removed', details: { tool: g.tool, scope: g.scope, siteId: g.site_id } });
    // Its sessions end at their next request (sessionOf); its container goes now, whatever runs in it.
    const name = nameOf(g.tool, instanceOf(g));
    await exclusive(name, async () => {
      targets.delete(name);
      try { await ctx.agent.dbToolStop(g.tool, instanceOf(g)); await markRunning(name, false); } catch { /* the scheduler tries again */ }
    });
    await removeUnowned();
    return { ok: true };
  });

  // --- Opening from an environment ---------------------------------------------------------------

  /** What this user may open on an environment: each tool with its closest grant, once downloaded. */
  async function toolsFor(a: Actor, env: { id: number; site_id: number; client_id: number }) {
    const s = await getSettings(db);
    const d = (await db.query(`SELECT d.engine, sv.is_local FROM databases d JOIN environments e ON e.id=d.environment_id
                                 LEFT JOIN servers sv ON sv.id=e.server_id WHERE d.environment_id=$1`, [env.id])).rows[0];
    if (!d) return { s, d: null, tools: [] as Grant[], catalog: [] };
    const st = await states();
    const planned = isStaff(a) || !(await disabledFeatures(db as any, env.client_id)).includes('db_tools');
    const grants = planned ? usable(await grantsFor(db, s, env.site_id, env.client_id), isStaff(a)) : [];
    const tools = DB_TOOL_IDS.filter((k) => (DB_TOOLS[k].engines as string[]).includes(d.engine) && (!st[k] || st[k]!.state === 'installed'))
      .map((k) => grants.find((g) => g.tool === k)).filter((g): g is Grant => !!g);
    // What can be added here, for who may add it (assertManages).
    const manages = a.role === 'superadmin' || (!isStaff(a) && a.clientRole === 'owner' && planned && !a.token);
    const catalog = !manages ? [] : DB_TOOL_IDS.filter((k) => (DB_TOOLS[k].engines as string[]).includes(d.engine)).map((k) => {
      const mine = grants.filter((g) => g.tool === k);
      return { id: k, label: DB_TOOLS[k].label, description: t(DB_TOOLS[k].description), sizeMb: DB_TOOLS[k].sizeMb,
        state: !mine.length ? 'not_installed' : st[k]?.state ?? 'installed', error: isStaff(a) && mine.length ? st[k]?.error ?? null : null,
        grants: mine.map((g) => ({ id: g.id, scope: g.scope, clientAccess: g.client_access })) };
    });
    return { s, d, tools, catalog };
  }

  app.get('/api/environments/:id/database/manager', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'database');
    const { s, d, tools, catalog } = await toolsFor(a, env);
    return {
      catalog,
      tools: tools.map((g) => ({ id: g.tool, label: DB_TOOLS[g.tool].label, scope: g.scope })),
      // Only on the panel's own server for now: the other servers have no port open towards the panel.
      available: !!d && tools.length > 0 && d.is_local !== false,
      reason: !d ? 'no_database' : d.is_local === false ? 'remote_server' : !tools.length ? 'disabled' : null,
      engine: d?.engine ?? null,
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
    const { s, d, tools } = await toolsFor(a, env);
    if (!d) throw new HttpError(404, t('This environment has no database'));
    const grant = b.tool ? tools.find((g) => g.tool === b.tool) : tools[0];
    if (!grant) throw new HttpError(409, t('No database manager was added to this site.'));
    const tool = grant.tool;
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
    void ensureStarted(tool, instanceOf(grant)).catch(() => {});
    return { url: `/dbtools/${token}/`, tool, idleMinutes: s.idleMinutes };
  });

  // --- The proxy -----------------------------------------------------------------------------------

  type Session = { id: number; user_id: number; environment_id: number; client_id: number; role: string; tool: DbToolId; cookies: Record<string, string>; theme: any;
    db_name: string; db_user: string; password_enc: string; engine: string; env_vars: Record<string, string> | null; instance: string };

  /** The session behind a token, if it may still be used: open, recent, its panel session valid, the permission still there. */
  async function sessionOf(token: string, ip: string): Promise<Session | null> {
    if (!TOKEN_RE.test(token)) return null;
    const r = (await db.query(
      `SELECT ts.*, d.name AS db_name, d.username AS db_user, d.password_enc, d.engine, e.env_vars, e.site_id, s.client_id,
              ${SPACE_ROLE} AS role, u.client_id AS user_client_id, u.client_role, u.email, u.name AS user_name, ps.impersonator_id AS ps_impersonator
         FROM db_tool_sessions ts
         JOIN users u ON u.id=ts.user_id AND NOT u.disabled
         JOIN sessions ps ON ps.token_hash=ts.panel_session_hash AND ps.user_id=ts.user_id AND ps.expires_at > now()
         JOIN environments e ON e.id=ts.environment_id JOIN sites s ON s.id=e.site_id
         JOIN databases d ON d.environment_id=ts.environment_id
        WHERE ts.token_hash=$1 AND ts.closed_at IS NULL`, [sha256(token)])).rows[0];
    if (!r) return null;
    const st = await getSettings(db);
    const idle = Date.now() - new Date(r.last_seen_at).getTime() > st.idleMinutes * 60_000;
    // Still offered here, and to this user: removing the tool, or closing it to the customer, ends the session at once.
    const grant = usable(await grantsFor(db, st, r.site_id, r.client_id), r.role !== 'client').find((g) => g.tool === r.tool);
    if (idle || Date.now() - new Date(r.created_at).getTime() > MAX_SESSION_MS || !grant) {
      await db.query(`UPDATE db_tool_sessions SET closed_at=now(), close_reason=$2 WHERE id=$1`, [r.id, idle ? 'idle' : !grant ? 'disabled' : 'expired']);
      return null;
    }
    const actor: Actor = { id: r.user_id, email: r.email, name: r.user_name, role: r.role, clientId: r.user_client_id, clientRole: r.client_role, impersonatorId: r.ps_impersonator, ip };
    try {
      await assertSitePermission(db, actor, r.site_id, r.client_id, 'database');
      if (!isStaff(actor) && actor.clientId) for (const f of ['database', 'db_tools'] as const) await requireFeature(db, actor.clientId, f);
    } catch {
      await db.query(`UPDATE db_tool_sessions SET closed_at=now(), close_reason='revoked' WHERE id=$1`, [r.id]);
      return null;
    }
    return { ...r, instance: instanceOf(grant) } as Session;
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
          .send(themeVariables(th, fontFaces(base)) + TOOL_CSS[s.tool] + SESSION_CSS[s.tool]);
      }

      // phpMyAdmin's home page is about the server, nearly empty here: open on the site's tables.
      if (s.tool === 'phpmyadmin' && req.method === 'GET' && req.url === base) {
        return reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(`${base}index.php?route=/database/structure&db=${encodeURIComponent(s.db_name)}`);
      }

      // Every minute at most: the session is in use.
      if (Date.now() - new Date((s as any).last_seen_at).getTime() > 60_000) await db.query(`UPDATE db_tool_sessions SET last_seen_at=now() WHERE id=$1`, [s.id]);

      let target: { host: string; port: number };
      try { target = await ensureStarted(s.tool, s.instance); } catch (e) {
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
        'x-navirack-key': instanceKey(await toolKey(db, ctx.cfg.appKey), s.instance),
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
      const release = await takeSlot(s.client_id, s.id, nameOf(s.tool, s.instance));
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
        targets.delete(nameOf(s.tool, s.instance));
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
