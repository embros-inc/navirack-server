/**
 * Database managers (Adminer, phpMyAdmin) opened from the panel.
 *
 * Added to one site, to one customer, or to the whole server, which then only shows the accounts the hosting team
 * chose (table db_tool_grants): adding a tool somewhere never offers it elsewhere. Each of them has its own container, started by the host agent when someone
 * opens it and removed after a few idle minutes: nothing runs, nothing is exposed while nobody uses it. No port, no domain: the
 * panel proxies it under /dbtools/<session>/ after checking the user, and sends the database to open in
 * headers (each user only ever reaches the database of the environment they opened).
 *
 * Adding a tool: an entry here (label, engines), its image and integration files in the agent
 * (agent/dbtools.go, agent/dbtools/<id>/), and a stylesheet below that dresses it in the panel's theme.
 * The integration contract: refuse any request without X-Navirack-Key, read the database to open from
 * X-Navirack-Db-{Driver,Server,Username,Password,Db} (base64), never show a login form.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { decryptSecret, encryptSecret } from './core.js';
import { mix, type Palette } from '../services/themes.js';

export type DbEngine = 'mariadb' | 'postgresql';
export const DB_TOOLS = {
  adminer: { label: 'Adminer', sizeMb: 90, engines: ['mariadb', 'postgresql'] as DbEngine[], description: 'Light and quick: tables, data, SQL, import and export.' },
  phpmyadmin: { label: 'phpMyAdmin', sizeMb: 320, engines: ['mariadb'] as DbEngine[], description: 'The most complete for MariaDB/MySQL: users, charts, advanced export.' },
} as const;
export type DbToolId = keyof typeof DB_TOOLS;
export const DB_TOOL_IDS = Object.keys(DB_TOOLS) as DbToolId[];

export const SETTINGS_KEY = 'db_tools';
const KEY_KEY = 'db_tools_key';

export const settingsSchema = z.object({
  idleMinutes: z.number().int().min(5).max(120).default(15),
  /** The accounts a tool added to the whole server shows: chosen one by one, none at first. */
  serverClients: z.array(z.number().int().positive()).max(1000).default([]),
});
export type DbToolSettings = z.infer<typeof settingsSchema>;
export const DEFAULT_SETTINGS: DbToolSettings = settingsSchema.parse({});
/** A session ends after this long, even if used. */
export const MAX_SESSION_MS = 8 * 3600_000;

export async function getSettings(db: Queryable): Promise<DbToolSettings> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [SETTINGS_KEY])).rows[0]?.value;
  if (!raw) return { ...DEFAULT_SETTINGS };
  const p = settingsSchema.safeParse(JSON.parse(raw));
  return p.success ? p.data : { ...DEFAULT_SETTINGS };
}

export async function saveSettings(db: Queryable, s: DbToolSettings) {
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [SETTINGS_KEY, JSON.stringify(s)]);
}

/** The key the tool containers require on every request; made once, kept encrypted with APP_KEY. */
export async function toolKey(db: Queryable, appKey: Buffer): Promise<string> {
  const row = (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [KEY_KEY])).rows[0];
  if (row) { try { return decryptSecret(appKey, row.value); } catch { /* APP_KEY changed: make a new one */ } }
  const key = randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [KEY_KEY, encryptSecret(appKey, key)]);
  return key;
}

export type GrantScope = 'site' | 'client' | 'server';
export interface Grant { id: number; tool: DbToolId; scope: GrantScope; site_id: number | null; client_id: number | null; client_access: boolean }

/** The container that serves a grant (agent/dbtools.go). */
export const instanceOf = (g: Grant) => (g.scope === 'site' ? `site-${g.site_id}` : g.scope === 'client' ? `client-${g.client_id}` : 'server');

/** The key of one instance: a container that learnt its own cannot open the others. */
export const instanceKey = (key: string, instance: string) => createHmac('sha256', key).update(instance).digest('base64url');

/**
 * The grants a site benefits from, the closest first (site, customer, server). The server's only reaches the accounts
 * chosen for it: a tool added to the whole server opens no other customer's database.
 */
export async function grantsFor(db: Queryable, s: DbToolSettings, siteId: number, clientId: number): Promise<Grant[]> {
  return (await db.query(
    `SELECT id, tool, scope, site_id, client_id, client_access FROM db_tool_grants
      WHERE (scope='site' AND site_id=$1) OR (scope='client' AND client_id=$2) OR (scope='server' AND $3)
      ORDER BY CASE scope WHEN 'site' THEN 1 WHEN 'client' THEN 2 ELSE 3 END`, [siteId, clientId, s.serverClients.includes(clientId)])).rows as Grant[];
}

// ---------------------------------------------------------------------------------------------
// The tools dressed in the panel's theme: the user's palette (light, dark, or both following the system)
// becomes --nv-* variables, then a short stylesheet per tool maps them onto its own elements.

// Derived tones, computed the same way as the panel's Tailwind scales (apps/web/src/index.css), so a
// button, a field or a table row looks the same in the tool as in the panel.
const vars = (p: Palette) => [
  ...Object.entries(p).map(([k, v]) => `--nv-${k}:${v}`),
  `--nv-row:${mix(p.line, 45, p.bg)}`,                 // stone-100: header rows, row hover
  `--nv-line-strong:${mix(p['ink-muted'], 80, p.surface)}`, // field borders (3:1)
  `--nv-accent-hover:${mix(p.accent, 88, '#000000')}`,
  `--nv-accent-soft:${mix(p.accent, 20, p.surface)}`,   // brand-100: selected rows, text selection
  `--nv-shell-line:${mix(p['shell-ink'], 12, p.shell)}`,
  `--nv-shell-hover:${mix(p['shell-ink'], 8, p.shell)}`,
  `--nv-err-soft:${mix(p.err, 8, p.surface)}`,
  `--nv-ok-soft:${mix(p.ok, 8, p.surface)}`,
  `--nv-info-soft:${mix(p.info, 8, p.surface)}`,
].join(';');

export interface ThemeInput { light: Palette; dark: Palette; mode: 'light' | 'dark' | 'system' | null }

export function themeVariables(th: ThemeInput, fontFaces = ''): string {
  const head = `${fontFaces}:root{--nv-font:"Gantari Variable","Gantari",ui-sans-serif,system-ui,sans-serif;--nv-display:"Bai Jamjuree","Gantari Variable",ui-sans-serif,system-ui,sans-serif;--nv-mono:"Azeret Mono Variable","Azeret Mono",ui-monospace,monospace}`;
  if (th.mode === 'light' || th.mode === 'dark') return `${head}:root{color-scheme:${th.mode};${vars(th[th.mode])}}`;
  return `${head}:root{color-scheme:light;${vars(th.light)}}@media (prefers-color-scheme:dark){:root{color-scheme:dark;${vars(th.dark)}}}`;
}

/*
 * Shared by every tool: the panel's own vocabulary (charter "Wax de Treichville", 60-30-10).
 * - 30 %: the tool's navigation sits in the indigo shell, like the panel's side menu, with the current
 *   item as a saffron pill (the panel's active menu item).
 * - 10 %: saffron only for the primary action, the current item and selected rows. Links are ink, not
 *   saffron: a page full of saffron links breaks the 10 %.
 * - Controls copied from the panel: 10 px radius, 1 px borders at 3:1, press feedback (scale .97, 150 ms,
 *   strong ease-out), focus ring in ink. No other motion: these screens are used all day.
 */
const BASE_CSS = `
:root{--nv-radius:10px;--nv-ease:cubic-bezier(.23,1,.32,1);accent-color:var(--nv-accent);scrollbar-color:var(--nv-line-strong) transparent}
::selection{background:var(--nv-accent-soft);color:var(--nv-ink)}
body{font-family:var(--nv-font);font-size:14px;line-height:1.5;background:var(--nv-bg);color:var(--nv-ink);-webkit-font-smoothing:antialiased;font-feature-settings:"kern"}
body *{text-shadow:none!important}
td,th,.time,.pages,input[type=number]{font-variant-numeric:tabular-nums}
code,pre,kbd,samp,.jush,textarea.sqlarea,pre.sqlarea{font-family:var(--nv-mono);font-size:13px}
a{color:var(--nv-ink);text-decoration:none;text-underline-offset:3px;text-decoration-thickness:1px}
a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--nv-ink);outline-offset:2px}
input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=image]),select,textarea{font:inherit;font-size:14px;color:var(--nv-ink);background-color:var(--nv-surface);border:1px solid var(--nv-line-strong);border-radius:var(--nv-radius);padding:5px 10px;min-height:34px;box-sizing:border-box;transition:border-color 150ms var(--nv-ease),box-shadow 150ms var(--nv-ease)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--nv-ink);box-shadow:0 0 0 3px color-mix(in oklab,var(--nv-accent) 40%,transparent)}
input::placeholder,textarea::placeholder{color:var(--nv-ink-muted)}
input[type=checkbox],input[type=radio]{width:15px;height:15px;margin:0 6px 0 0;vertical-align:-2px}
input[type=submit],input[type=button],button{font:600 14px/1.25 var(--nv-font);color:var(--nv-ink);background:var(--nv-surface);border:1px solid var(--nv-line-strong);border-radius:var(--nv-radius);padding:7px 12px;cursor:pointer;transition:background-color 150ms var(--nv-ease),border-color 150ms var(--nv-ease),transform 150ms var(--nv-ease)}
input[type=submit]:hover,input[type=button]:hover,button:hover{background:var(--nv-bg)}
input[type=submit]:active,input[type=button]:active,button:active{transform:scale(.97)}
input[type=submit]:disabled,button:disabled{opacity:.45;cursor:not-allowed;transform:none}
@media (prefers-reduced-motion:reduce){*{transition-duration:.01ms!important;animation-duration:.01ms!important}input[type=submit]:active,button:active{transform:none}}
`;

const ADMINER_CSS = BASE_CSS + `
html{--bg:var(--nv-surface);--fg:var(--nv-ink);--dim:var(--nv-row);--lit:var(--nv-accent-soft)}
h1,h2,h3{font-family:var(--nv-display);color:var(--nv-ink);background:none;border:0;letter-spacing:-.01em}
h2{font-size:24px;line-height:1.2;font-weight:600;letter-spacing:-.02em;margin:0 0 16px;padding:28px 0 0;margin-inline-start:0}
h3{font-size:16px;font-weight:600;margin:32px 0 10px}
.version,#version,#lang,.logout,#logout,#dbs{display:none}
/* Side menu: the shell */
#menu{background:var(--nv-shell);color:var(--nv-shell-ink);margin:0;padding:0 12px 24px;border:0;box-sizing:border-box}
#menu h1{height:56px;margin:0 -12px;padding:0 24px;font:600 18px/56px var(--nv-display);letter-spacing:-.01em;color:var(--nv-shell-ink);border-bottom:1px solid var(--nv-shell-line)}
#menu h1 a,#menu h1 a:visited,#h1{color:var(--nv-shell-ink);font-style:normal;text-decoration:none;pointer-events:none}
#menu p.links{display:flex;flex-direction:column;gap:2px;margin:12px 0;padding:0 0 12px;border-bottom:1px solid var(--nv-shell-line)}
#menu p.links a,#menu p.links a:visited{display:block;margin:0;padding:7px 12px;border-radius:var(--nv-radius);color:var(--nv-shell-muted);font-size:14px;white-space:nowrap;transition:background-color 150ms var(--nv-ease),color 150ms var(--nv-ease)}
#menu a:hover{text-decoration:none}
#menu p.links a:hover,#tables a:hover{background:var(--nv-shell-hover);color:var(--nv-shell-ink)}
#menu p.links a.active{background:var(--nv-accent);color:var(--nv-accent-ink);font-weight:600}
#menu a:focus-visible{outline-color:var(--nv-accent)}
#tables{margin:0;padding:0;list-style:none;border:0}
#tables li{display:flex;align-items:center;gap:2px;margin:0;padding:0}
#tables a,#tables a:visited{color:var(--nv-shell-muted);background:none;border-radius:var(--nv-radius);transition:background-color 150ms var(--nv-ease),color 150ms var(--nv-ease)}
#tables a.nv-table{flex:1;min-width:0;padding:6px 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px}
#tables a.nv-structure{display:grid;place-items:center;width:30px;height:30px;flex:none;opacity:0}
#tables li:hover a.nv-structure,#tables li.nv-current a.nv-structure,#tables a.nv-structure:focus-visible{opacity:1}
@media (hover:none){#tables a.nv-structure{opacity:1}}
#tables a[aria-current]{background:var(--nv-accent);color:var(--nv-accent-ink);font-weight:600}
#menu .message{background:none;color:var(--nv-shell-muted);padding:8px 12px}
#menu > .error,#menu > .message{margin:12px 0}
/* Top bar and content */
#breadcrumb{background:var(--nv-surface);border-bottom:1px solid var(--nv-line);color:var(--nv-ink-muted);height:56px;line-height:56px;margin:0;padding:0 32px;font-size:14px;box-sizing:border-box;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#breadcrumb a,#breadcrumb a:visited{color:var(--nv-ink-muted)}
#breadcrumb a:hover{color:var(--nv-ink)}
#jump input[type=search]{border-radius:var(--nv-radius);height:34px;min-height:34px;line-height:normal;width:13em;margin-inline-end:16px;vertical-align:middle;padding:5px 10px}
#jump.fixed{background:var(--nv-surface)}
#jump-list{background:var(--nv-surface);border:1px solid var(--nv-line);border-radius:var(--nv-radius);box-shadow:0 8px 24px var(--nv-shadow, rgb(26 29 69 / .16))}
@media not all and (max-width:800px){
#menu{position:fixed;top:0;bottom:0;left:0;width:15rem;overflow:auto}
#breadcrumb{position:fixed;top:0;left:15rem;right:0;z-index:2}
#content{margin:56px 0 0;margin-inline-start:15rem;padding:0 32px 48px}
}
#content{background:var(--nv-bg);min-height:calc(100vh - 56px);box-sizing:border-box}
/* Page tabs (Select data / Show structure / Alter table…): the panel's underlined tabs */
#content > p.links{display:flex;flex-wrap:wrap;gap:24px;margin:0 0 20px;border-bottom:1px solid var(--nv-line)}
#content > p.links a,#content > p.links a:visited{margin:0;padding:0 0 10px;color:var(--nv-ink-muted);font-size:14px;border-bottom:2px solid transparent;margin-bottom:-1px}
#content > p.links a:hover{color:var(--nv-ink);text-decoration:none}
#content > p.links a.active{color:var(--nv-ink);font-weight:600;border-bottom-color:var(--nv-accent)}
#content > p:not(#breadcrumb):not(.links) > a,#content > form > p > a,#content h3 ~ p.links a,#content table ~ p.links a{color:var(--nv-accent-text)}
#tables li.nv-current a.nv-table{color:var(--nv-shell-ink);font-weight:600}
/* Tables: the panel's card */
table{border-collapse:separate;border-spacing:0;border:1px solid var(--nv-line);border-radius:14px;overflow:hidden;background:var(--nv-surface);font-size:13.5px;margin:0 0 16px}
table,td,th,.column{border-color:var(--nv-line)}
td,th{padding:8px 14px;border-width:0;border-style:solid;border-block-start-width:1px;vertical-align:top}
table >:first-child >:first-child > td,table >:first-child >:first-child > th{border-block-start-width:0}
thead th,thead td{background:var(--nv-row);color:var(--nv-ink-muted);font-weight:600;font-size:13px;white-space:nowrap}
thead th a,thead td a{color:var(--nv-ink-muted)}
tbody th{background:none;font-weight:600;text-align:start}
tbody th a{color:var(--nv-ink)}
td{background:none}
tbody tr:hover td,tbody tr:hover th{background:var(--nv-row)}
.js .checkable .checked td,.js .checkable .checked th{background:var(--nv-accent-soft)}
td i,th i{color:var(--nv-ink-muted);font-style:normal}
.odds tbody tr:nth-child(2n),.odds tbody tr:nth-child(2n) td{background:none}
thead th,thead td{text-align:start}
fieldset{border:1px solid var(--nv-line);border-radius:var(--nv-radius);background:var(--nv-surface);padding:10px 14px;margin:0 8px 8px 0}
legend{color:var(--nv-ink-muted);font-weight:600;font-size:13px;padding:0 6px}
legend a{color:var(--nv-ink-muted)}
input.default,input[type=submit].default,#content form > p > input[type=submit]:first-child{background:var(--nv-accent);color:var(--nv-accent-ink);border-color:transparent}
input.default:hover,input[type=submit].default:hover,#content form > p > input[type=submit]:first-child:hover{background:var(--nv-accent-hover)}
.icon{background-color:var(--nv-ink-muted);border-radius:6px}
.icon:hover{background-color:var(--nv-ink)}
code{background:var(--nv-row);border-radius:6px;padding:1px 5px}
pre.sqlarea,textarea.sqlarea{border:1px solid var(--nv-line-strong);border-radius:var(--nv-radius);background:var(--nv-surface);padding:10px 12px}
.jush a,.jush-bac,.jush-sql_code,.jush span{color:inherit}
.jush .jush-op,.jush-sqlite_quo,.jush-quo{color:var(--nv-ok)}
.jush-num{color:var(--nv-info)}
.error,.message{border:1px solid;border-radius:var(--nv-radius);padding:10px 14px;margin:0 0 16px}
.error{color:var(--nv-err);background:var(--nv-err-soft);border-color:color-mix(in oklab,var(--nv-err) 35%,transparent)}
.message{color:var(--nv-ok);background:var(--nv-ok-soft);border-color:color-mix(in oklab,var(--nv-ok) 35%,transparent)}
.time{color:var(--nv-ink-muted)}
mark{background:var(--nv-accent-soft);color:var(--nv-ink)}
.footer{box-shadow:0 -1px 0 var(--nv-line);border:0;padding:12px 0}
.footer > div{background:var(--nv-bg)}
.pages a{padding:2px 6px;border-radius:6px}
`;

const PHPMYADMIN_CSS = BASE_CSS + `
:root,[data-bs-theme]{--bs-body-bg:var(--nv-bg);--bs-body-color:var(--nv-ink);--bs-emphasis-color:var(--nv-ink);--bs-secondary-color:var(--nv-ink-muted);
--bs-secondary-bg:var(--nv-row);--bs-tertiary-bg:var(--nv-row);--bs-border-color:var(--nv-line);--bs-border-radius:10px;--bs-border-radius-sm:6px;--bs-border-radius-lg:14px;
--bs-primary:var(--nv-accent);--bs-link-color:var(--nv-ink);--bs-link-hover-color:var(--nv-ink);--bs-link-color-rgb:26,29,69;--bs-link-decoration:none;
--bs-body-font-family:var(--nv-font);--bs-body-font-size:14px;--bs-font-monospace:var(--nv-mono);--bs-focus-ring-color:color-mix(in oklab,var(--nv-accent) 40%,transparent)}
html{font-size:14px}
h1,h2,h3,legend,.card-header{font-family:var(--nv-display);color:var(--nv-ink);letter-spacing:-.01em}
h2{font-size:22px;font-weight:600}
#pma_console_container,#lang_form,#selflink,.pma-logout,#logo,#pmalogoright,#goto_pagetop a[href*="logout"],#pma_navigation_select_database,#navipanellinks a[href*="doc"],#navipanellinks a[href*="docs.phpmyadmin"],#serverinfo img,#topmenu img,.navigation_header img{display:none!important}
/* Navigation: the shell */
#pma_navigation{background:var(--nv-shell);color:var(--nv-shell-ink);border:0}
#pma_navigation_header,#pma_navigation_tree,#pma_navigation_content,#pma_navigation_tree_content,#pma_navigation .list_container{background:transparent!important;color:var(--nv-shell-ink)}
#pma_navigation_header{height:56px;box-sizing:border-box;padding:0 12px;border-bottom:1px solid var(--nv-shell-line);display:flex;align-items:center}
#navipanellinks{display:flex;gap:2px;padding:0;margin:0;background:none!important}
#navipanellinks a{display:grid;place-items:center;width:32px;height:32px;border-radius:var(--nv-radius);color:var(--nv-shell-muted)!important;filter:none}
#navipanellinks a:hover{background:var(--nv-shell-hover)}
#navipanellinks img,#navipanellinks .icon{filter:invert(1) brightness(1.6);opacity:.8}
#pma_navigation a,#pma_navigation a:visited{color:var(--nv-shell-muted);text-decoration:none}
#pma_navigation a:hover{color:var(--nv-shell-ink)}
#pma_navigation_tree{padding:12px}
#pma_navigation_tree ul{background:none}
#pma_navigation_tree li{padding:0;margin:1px 0;border:0;min-height:0;display:block}
#pma_navigation_tree li > a,#pma_navigation_tree li > i{height:auto!important;line-height:1.4!important}
#navigation_controls_outer{display:none!important}
#pma_navigation_tree a{text-decoration:none!important}
#pma_navigation_tree_content{padding:0 4px}
#page_content .btn-link,#page_content label a,.checkall_box+label{color:var(--nv-ink)!important}
#page_settings_icon,#pma_navigation_collapser img,.page_settings_icon img{opacity:.7}
#pma_navigation_tree li .block{display:none}
#pma_navigation_tree a.hover_show_full,#pma_navigation_tree li > a:not(.expander){display:block;padding:6px 12px;border-radius:var(--nv-radius);font-size:14px;transition:background-color 150ms var(--nv-ease),color 150ms var(--nv-ease)}
#pma_navigation_tree li:hover > a:not(.expander){background:var(--nv-shell-hover)}
#pma_navigation_tree div.block i,#pma_navigation_tree .navItem,#pma_navigation_tree img.ic_b_plus,#pma_navigation_tree img.ic_b_minus,#pma_navigation_tree .expander,#pma_navigation_tree img{display:none}
#pma_navigation_tree li.database > a{color:var(--nv-shell-ink)!important;font-weight:600}
#pma_navigation_tree li.selected,#pma_navigation_tree li.activePointer,#pma_navigation_tree li.marked{background:none!important}
#pma_navigation_tree li.selected > a:not(.expander){background:var(--nv-accent)!important;color:var(--nv-accent-ink)!important;font-weight:600}
#pma_navigation_tree .list_container{border:0;margin:0;padding:0 0 0 0}
#pma_navigation_resizer{background:transparent;border-inline-end:1px solid var(--nv-line)}
#pma_navigation_collapser{background:var(--nv-shell)!important;color:var(--nv-shell-ink)!important;border:0!important}
#pma_navigation .pageselector,#pma_navigation .fast_filter input{border-color:var(--nv-shell-line);background:var(--nv-shell-hover);color:var(--nv-shell-ink)}
/* Top bar */
#floating_menubar{background:var(--nv-surface)!important;border-bottom:1px solid var(--nv-line)!important}
#serverinfo,.breadcrumb-navbar,ol.breadcrumb{background:var(--nv-surface)!important;color:var(--nv-ink-muted)!important;border:0!important;box-shadow:none!important}
#serverinfo{height:48px;display:flex;align-items:center;padding:0 24px!important}
#serverinfo a,#serverinfo .item,.breadcrumb-item a{color:var(--nv-ink-muted)!important;font-weight:400}
#serverinfo a:hover{color:var(--nv-ink)!important}
#serverinfo .separator{color:var(--nv-line-strong)}
#topmenucontainer,.navbar{background:var(--nv-surface)!important;border:0!important;padding:0 24px!important}
#topmenu{gap:24px;border-bottom:1px solid var(--nv-line)}
#topmenu .nav-link,.nav-tabs .nav-link{color:var(--nv-ink-muted)!important;font-weight:400;padding:10px 0!important;border:0!important;border-bottom:2px solid transparent!important;border-radius:0!important;background:none!important;margin-bottom:-1px}
#topmenu .nav-link:hover{color:var(--nv-ink)!important}
#topmenu .nav-link.active,.nav-tabs .nav-link.active{color:var(--nv-ink)!important;font-weight:600;border-bottom-color:var(--nv-accent)!important}
#page_content{padding:20px 24px 48px}
/* Surfaces */
.card,fieldset,.list-group-item,.modal-content,.dropdown-menu{background:var(--nv-surface);border:1px solid var(--nv-line);border-radius:14px;color:var(--nv-ink)}
.dropdown-menu,.modal-content{box-shadow:0 8px 24px rgb(26 29 69 / .16)}
.card-header,.card-footer{background:var(--nv-surface);border-color:var(--nv-line);font-weight:600}
fieldset.pma-fieldset,div.tools,.tblFooters{background:var(--nv-surface)!important;border:1px solid var(--nv-line)!important;border-radius:14px;color:var(--nv-ink)!important;box-shadow:none!important}
.pma-fieldset legend,fieldset legend{background:none!important;border:0!important;color:var(--nv-ink);font-size:15px;font-weight:600;padding:0 6px!important;box-shadow:none!important}
/* Tables */
.table{--bs-table-bg:var(--nv-surface);--bs-table-color:var(--nv-ink);--bs-table-border-color:var(--nv-line);--bs-table-striped-bg:var(--nv-surface);--bs-table-striped-color:var(--nv-ink);--bs-table-hover-bg:var(--nv-row);--bs-table-hover-color:var(--nv-ink);--bs-table-active-bg:var(--nv-accent-soft);font-size:13.5px;width:auto;border:1px solid var(--nv-line);border-collapse:separate;border-spacing:0}
.table > :not(caption) > * > *{padding:8px 14px;border-bottom-width:0;border-top:1px solid var(--nv-line)}
.table > thead > tr:first-child > *{border-top:0}
.table thead th,.table thead td{background:var(--nv-row)!important;color:var(--nv-ink-muted)!important;font-weight:600;font-size:13px;white-space:nowrap}
.table thead th a{color:var(--nv-ink-muted)!important}
.table tbody tr:hover > *{background:var(--nv-row)!important}
.table tr.marked > *,.table tr.marked:hover > *{background:var(--nv-accent-soft)!important;color:var(--nv-ink)!important}
.table td a.edit_row_anchor,.table td a,.table td span.nowrap a{color:var(--nv-ink-muted)}
.table td a:hover{color:var(--nv-ink)}
#page_content a:not(.btn):not(.nav-link):not(.page-link),div.tools a{color:var(--nv-ink)!important}
#page_content a:not(.btn):not(.nav-link):hover{text-decoration:underline}
#page_content .table td a:not(.btn){color:var(--nv-ink-muted)}
#page_content .table td a:not(.btn):hover{color:var(--nv-ink)}
table.navigation,.navigation,.navigation td,.navigation th,table.navigation td{background:transparent!important;background-image:none!important;color:var(--nv-ink)!important;border:0!important}
/* Fields and buttons */
.form-control,.form-select{border-color:var(--nv-line-strong);border-radius:var(--nv-radius);min-height:34px;font-size:14px}
.form-control:focus,.form-select:focus{border-color:var(--nv-ink);box-shadow:0 0 0 3px color-mix(in oklab,var(--nv-accent) 40%,transparent);background-color:var(--nv-surface);color:var(--nv-ink)}
.form-check-input{border-color:var(--nv-line-strong)}
.form-check-input:checked{background-color:var(--nv-accent);border-color:var(--nv-accent)}
.btn{font-weight:600;font-size:14px;border-radius:var(--nv-radius);padding:7px 12px;transition:background-color 150ms var(--nv-ease),border-color 150ms var(--nv-ease),transform 150ms var(--nv-ease)}
.btn:active{transform:scale(.97)}
.btn-primary,input[type=submit].btn-primary{--bs-btn-bg:var(--nv-accent);--bs-btn-border-color:transparent;--bs-btn-color:var(--nv-accent-ink);--bs-btn-hover-bg:var(--nv-accent-hover);--bs-btn-hover-border-color:transparent;--bs-btn-hover-color:var(--nv-accent-ink);--bs-btn-active-bg:var(--nv-accent-hover);--bs-btn-active-color:var(--nv-accent-ink);--bs-btn-disabled-bg:var(--nv-accent);--bs-btn-disabled-color:var(--nv-accent-ink);background:var(--nv-accent);color:var(--nv-accent-ink);border-color:transparent}
.btn-secondary,.btn-outline-secondary,.btn-light,.btn-outline-primary{--bs-btn-bg:var(--nv-surface);--bs-btn-border-color:var(--nv-line-strong);--bs-btn-color:var(--nv-ink);--bs-btn-hover-bg:var(--nv-bg);--bs-btn-hover-border-color:var(--nv-line-strong);--bs-btn-hover-color:var(--nv-ink);--bs-btn-active-bg:var(--nv-bg);--bs-btn-active-color:var(--nv-ink)}
.btn-link,.disableAjax{--bs-btn-color:var(--nv-ink);--bs-btn-hover-color:var(--nv-ink);color:var(--nv-ink)}
/* Messages */
.alert{border-radius:var(--nv-radius);border:1px solid;padding:10px 14px}
.alert img,.alert .icon{display:none}
.alert-danger,.error{--bs-alert-bg:var(--nv-err-soft);--bs-alert-color:var(--nv-err);--bs-alert-border-color:color-mix(in oklab,var(--nv-err) 35%,transparent);background:var(--nv-err-soft);color:var(--nv-err)}
.alert-success,.success{--bs-alert-bg:var(--nv-ok-soft);--bs-alert-color:var(--nv-ok);--bs-alert-border-color:color-mix(in oklab,var(--nv-ok) 35%,transparent);background:var(--nv-ok-soft);color:var(--nv-ok)}
.alert-primary,.alert-info,.notice{--bs-alert-bg:var(--nv-info-soft);--bs-alert-color:var(--nv-info);--bs-alert-border-color:color-mix(in oklab,var(--nv-info) 35%,transparent)}
/* SQL */
.sqlOuter{background:var(--nv-surface)!important;border:1px solid var(--nv-line)!important;border-radius:var(--nv-radius);padding:10px 14px;color:var(--nv-ink)!important}
.sqlOuter *{opacity:1!important}
.sqlOuter .syntax_alpha_reservedWord,.sqlOuter [class*="syntax_alpha_reserved"],.sqlOuter .syntax_keyword{color:var(--nv-info)!important;font-weight:600;text-decoration:none!important}
.sqlOuter [class*="syntax_quote"]{color:var(--nv-ok)!important}
.CodeMirror{background:var(--nv-surface);color:var(--nv-ink);border:1px solid var(--nv-line-strong);border-radius:var(--nv-radius);font-family:var(--nv-mono)}
.CodeMirror-gutters{background:var(--nv-row);border-color:var(--nv-line)}
.CodeMirror-cursor{border-color:var(--nv-ink)}
.cm-keyword{color:var(--nv-info)!important;font-weight:600}
.cm-string{color:var(--nv-ok)!important}
.cm-number{color:var(--nv-accent-text)!important}
button.drop_button,.ui-dialog-titlebar{background:var(--nv-surface)!important;color:var(--nv-ink)!important;border-color:var(--nv-line)!important}
`;

export const TOOL_CSS: Record<DbToolId, string> = { adminer: ADMINER_CSS, phpmyadmin: PHPMYADMIN_CSS };
