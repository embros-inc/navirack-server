/**
 * Database managers (Adminer by default, phpMyAdmin as an option) opened from the panel.
 *
 * One container per tool for the whole server, started by the host agent when someone opens it and removed
 * after a few idle minutes: nothing runs, nothing is exposed while nobody uses it. No port, no domain: the
 * panel proxies it under /dbtools/<session>/ after checking the user, and sends the database to open in
 * headers (each user only ever reaches the database of the environment they opened).
 *
 * Adding a tool: an entry here (label, engines), its image and integration files in the agent
 * (agent/dbtools.go, agent/dbtools/<id>/), and a stylesheet below that dresses it in the panel's theme.
 * The integration contract: refuse any request without X-Navirack-Key, read the database to open from
 * X-Navirack-Db-{Driver,Server,Username,Password,Db} (base64), never show a login form.
 */
import { randomBytes } from 'node:crypto';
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
  enabled: z.array(z.enum(DB_TOOL_IDS as [DbToolId, ...DbToolId[]])).max(DB_TOOL_IDS.length),
  default: z.enum(DB_TOOL_IDS as [DbToolId, ...DbToolId[]]),
  idleMinutes: z.number().int().min(5).max(120),
});
export type DbToolSettings = z.infer<typeof settingsSchema>;
/** Off until the hosting team turns it on (Server page); Adminer is the default tool. */
export const DEFAULT_SETTINGS: DbToolSettings = { enabled: [], default: 'adminer', idleMinutes: 15 };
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

// ---------------------------------------------------------------------------------------------
// The tools dressed in the panel's theme: the user's palette (light, dark, or both following the system)
// becomes --nv-* variables, then a short stylesheet per tool maps them onto its own elements.

const vars = (p: Palette) => [
  ...Object.entries(p).map(([k, v]) => `--nv-${k}:${v}`),
  `--nv-subtle:${mix(p.surface, 94, p.ink)}`,
  `--nv-hover:${mix(p.surface, 90, p.accent)}`,
  `--nv-accent-soft:${mix(p.surface, 82, p.accent)}`,
  `--nv-err-soft:${mix(p.surface, 88, p.err)}`,
  `--nv-ok-soft:${mix(p.surface, 88, p.ok)}`,
].join(';');

export interface ThemeInput { light: Palette; dark: Palette; mode: 'light' | 'dark' | 'system' | null }

export function themeVariables(th: ThemeInput, fontFaces = ''): string {
  const head = `${fontFaces}:root{--nv-font:"Gantari Variable","Gantari",ui-sans-serif,system-ui,sans-serif;--nv-display:"Bai Jamjuree","Gantari Variable",ui-sans-serif,system-ui,sans-serif;--nv-mono:"Azeret Mono Variable","Azeret Mono",ui-monospace,monospace}`;
  if (th.mode === 'light' || th.mode === 'dark') return `${head}:root{color-scheme:${th.mode};${vars(th[th.mode])}}`;
  return `${head}:root{color-scheme:light;${vars(th.light)}}@media (prefers-color-scheme:dark){:root{color-scheme:dark;${vars(th.dark)}}}`;
}

const ADMINER_CSS = `
html{--bg:var(--nv-surface);--fg:var(--nv-ink);--dim:var(--nv-subtle);--lit:var(--nv-accent-soft)}
body{font:14px/1.5 var(--nv-font);background:var(--nv-bg);color:var(--nv-ink);-webkit-font-smoothing:antialiased}
a,a:visited,button.link{color:var(--nv-accent-text)}
a:link:hover,a:visited:hover,button.link:hover{color:var(--nv-ink);text-decoration:underline;text-underline-offset:3px}
h1{background:var(--nv-shell);color:var(--nv-shell-ink);border:0;font:600 17px/3rem var(--nv-display);padding:0 18px;height:3rem;letter-spacing:.01em}
h1 a,h1 a:visited,#h1,#h1:hover{color:var(--nv-shell-ink);font-style:normal;text-decoration:none}
h1 .version,.version{display:none}
h2{background:none;border:0;margin:0 0 18px;margin-inline-start:0;padding:22px 0 0;font:600 24px/1.2 var(--nv-display);color:var(--nv-ink)}
h3{font:600 16px/1.3 var(--nv-display);margin:1.6em 0 0}
#menu{background:var(--nv-surface);border-inline-end:1px solid var(--nv-line);margin:0}
#menu p,#logins,#tables{border-color:var(--nv-line);padding:12px 18px}
#menu a,#menu a:visited,#logins a,#tables a,#tables span{background:none;color:var(--nv-ink)}
#menu a:hover{color:var(--nv-accent-text);text-decoration:none}
#menu a.active,#menu .active{color:var(--nv-accent-text);font-weight:600}
#tables li{padding:2px 0}
#tables a.select{color:var(--nv-ink-muted);font-size:12px;margin-inline-end:4px}
#menu select{max-width:100%}
#breadcrumb{background:var(--nv-surface);border-bottom:1px solid var(--nv-line);color:var(--nv-ink-muted);height:3rem;line-height:3rem;margin:0;padding:0 20px}
#jump input[type=search]{border-radius:999px;padding:0 12px;height:30px;line-height:28px;vertical-align:middle;margin-inline-end:10px;width:12em}
#jump.fixed{background:var(--nv-surface)}
#jump-list{background:var(--nv-surface);border-color:var(--nv-line);border-radius:8px}
#lang,.logout,#logout{display:none}
@media not all and (max-width:800px){
#menu{position:fixed;top:0;bottom:0;left:0;width:17rem;overflow:auto}
#breadcrumb{position:fixed;top:0;left:17rem;right:0;z-index:2}
#content{margin:3rem 0 0;margin-inline-start:17rem;padding:4px 32px 32px}
}
#content{background:var(--nv-bg)}
.links a{margin-inline-end:16px}
p.links{margin:0 0 4px}
table{border-collapse:separate;border-spacing:0;border:1px solid var(--nv-line);border-radius:8px;overflow:hidden;background:var(--nv-surface);font-size:13px}
table,td,th,.column{border-color:var(--nv-line)}
td,th{padding:6px 10px;border-width:0;border-block-end-width:1px}
td:first-child,th:first-child{border-inline-start-width:0}
table >:first-child >:first-child > td,table >:first-child >:first-child > th{border-top-width:0}
tr:last-child > td,tr:last-child > th{border-block-end-width:0}
th,thead td,thead th{background:var(--nv-subtle);color:var(--nv-ink);font-weight:600}
td{background:transparent}
tbody tr:hover td,tbody tr:hover th{background:var(--nv-hover)}
.js .checkable .checked td,.js .checkable .checked th{background:var(--nv-accent-soft)}
fieldset{border:1px solid var(--nv-line);border-radius:8px;background:var(--nv-surface);padding:8px 12px}
legend{color:var(--nv-ink-muted);padding:0 4px}
input,select,textarea{font:inherit;color:var(--nv-ink);background:var(--nv-surface);border:1px solid var(--nv-line);border-radius:6px;padding:4px 8px}
input[type=checkbox],input[type=radio]{accent-color:var(--nv-accent);padding:0}
input:focus-visible,select:focus-visible,textarea:focus-visible,a:focus-visible,button:focus-visible{outline:2px solid var(--nv-accent);outline-offset:1px}
input[type=submit],button:not(.link):not(.icon){background:var(--nv-surface);color:var(--nv-ink);border:1px solid var(--nv-line);border-radius:6px;padding:6px 14px;cursor:pointer;font-weight:600}
input[type=submit]:hover,button:not(.link):not(.icon):hover{border-color:var(--nv-ink-muted)}
input.default,input[type=submit].default{background:var(--nv-accent);color:var(--nv-accent-ink);border-color:var(--nv-accent);box-shadow:none}
.icon{background-color:var(--nv-ink-muted);border-radius:4px}
.icon:hover{background-color:var(--nv-accent)}
code,pre,.sqlarea,.sql,pre.jush,textarea.sqlarea{font-family:var(--nv-mono);font-size:13px}
code{background:var(--nv-subtle);border-radius:4px;padding:1px 4px}
pre.sqlarea,textarea.sqlarea{border:1px solid var(--nv-line);border-radius:8px;background:var(--nv-surface);padding:10px}
.jush a,.jush-bac,.jush-sql_code{color:inherit}
.error{color:var(--nv-err);background:var(--nv-err-soft);border-radius:8px}
.message{color:var(--nv-ok);background:var(--nv-ok-soft);border-radius:8px}
mark{background:var(--nv-accent-soft);color:var(--nv-ink)}
.footer{box-shadow:0 -8px 16px 6px var(--nv-bg)}
.footer > div{background:var(--nv-bg)}
`;

const PHPMYADMIN_CSS = `
:root,[data-bs-theme]{--bs-body-bg:var(--nv-bg);--bs-body-color:var(--nv-ink);--bs-emphasis-color:var(--nv-ink);--bs-secondary-color:var(--nv-ink-muted);
--bs-secondary-bg:var(--nv-subtle);--bs-tertiary-bg:var(--nv-subtle);--bs-border-color:var(--nv-line);--bs-border-radius:6px;
--bs-primary:var(--nv-accent);--bs-link-color:var(--nv-accent-text);--bs-link-hover-color:var(--nv-ink);--bs-link-color-rgb:0,0,0;
--bs-body-font-family:var(--nv-font);--bs-font-monospace:var(--nv-mono);--bs-focus-ring-color:var(--nv-accent-soft)}
body{font-family:var(--nv-font);background:var(--nv-bg);color:var(--nv-ink);-webkit-font-smoothing:antialiased}
a,a:visited{color:var(--nv-accent-text)}
a:hover{color:var(--nv-ink)}
#pma_navigation{background:var(--nv-surface);border-inline-end:1px solid var(--nv-line)}
#pma_navigation_header,#pma_navigation_tree,#pma_navigation_content,#pma_navigation_tree_content{background:transparent;color:var(--nv-ink)}
#pma_navigation a,#pma_navigation a:visited{color:var(--nv-ink)}
#pma_navigation a:hover,#pma_navigation_tree li.selected>a,#pma_navigation_tree a.hover_show_full{color:var(--nv-accent-text)}
#pma_navigation_tree li.selected,#pma_navigation_tree li.activePointer,#pma_navigation_tree li.marked{background:var(--nv-accent-soft);color:var(--nv-ink)}
#pma_navigation_resizer{background:var(--nv-line)}
#pma_navigation_header{border-bottom:1px solid var(--nv-line);padding:8px 10px}
#floating_menubar,#serverinfo,#topmenucontainer,.navbar{background:var(--nv-surface)!important;border-color:var(--nv-line)!important;color:var(--nv-ink)}
#serverinfo{background:var(--nv-shell)!important;color:var(--nv-shell-ink)!important;border:0!important}
#serverinfo a,#serverinfo .item{color:var(--nv-shell-ink)!important}
#serverinfo .separator,#serverinfo img{opacity:.75}
.nav-tabs,.navbar-nav{border-color:var(--nv-line)}
.nav-link,#topmenu .nav-link{color:var(--nv-ink-muted)!important;font-weight:600;border:0!important}
.nav-link.active,#topmenu .nav-link.active,.nav-link:hover{color:var(--nv-ink)!important;background:transparent!important;box-shadow:inset 0 -2px 0 var(--nv-accent)}
h1,h2,h3,.card-header,legend{font-family:var(--nv-display);color:var(--nv-ink)}
.card,fieldset,.table,.list-group-item,.modal-content,.dropdown-menu{background:var(--nv-surface);border-color:var(--nv-line);color:var(--nv-ink)}
.card-header,.card-footer{background:var(--nv-subtle);border-color:var(--nv-line)}
.table{--bs-table-bg:var(--nv-surface);--bs-table-color:var(--nv-ink);--bs-table-border-color:var(--nv-line);--bs-table-striped-bg:var(--nv-subtle);--bs-table-striped-color:var(--nv-ink);--bs-table-hover-bg:var(--nv-hover);--bs-table-hover-color:var(--nv-ink);--bs-table-active-bg:var(--nv-accent-soft)}
.table thead th,.table th{background:var(--nv-subtle);color:var(--nv-ink)}
.table tr.marked td,.table tr.marked th{background:var(--nv-accent-soft)!important}
.form-control,.form-select,input,select,textarea{background-color:var(--nv-surface);color:var(--nv-ink);border-color:var(--nv-line)}
.form-control:focus,.form-select:focus{border-color:var(--nv-accent);box-shadow:0 0 0 .2rem var(--nv-accent-soft);background-color:var(--nv-surface);color:var(--nv-ink)}
.form-check-input:checked{background-color:var(--nv-accent);border-color:var(--nv-accent)}
.btn-primary{--bs-btn-bg:var(--nv-accent);--bs-btn-border-color:var(--nv-accent);--bs-btn-color:var(--nv-accent-ink);--bs-btn-hover-bg:var(--nv-accent);--bs-btn-hover-border-color:var(--nv-accent);--bs-btn-hover-color:var(--nv-accent-ink);--bs-btn-active-bg:var(--nv-accent);--bs-btn-active-color:var(--nv-accent-ink);font-weight:600}
.btn-primary:hover{filter:brightness(.95)}
.btn-secondary,.btn-outline-secondary,.btn-light{--bs-btn-bg:var(--nv-surface);--bs-btn-border-color:var(--nv-line);--bs-btn-color:var(--nv-ink);--bs-btn-hover-bg:var(--nv-subtle);--bs-btn-hover-border-color:var(--nv-ink-muted);--bs-btn-hover-color:var(--nv-ink);font-weight:600}
.alert-danger,.error{--bs-alert-bg:var(--nv-err-soft);--bs-alert-color:var(--nv-err);--bs-alert-border-color:transparent;background:var(--nv-err-soft);color:var(--nv-err)}
.alert-success,.success{--bs-alert-bg:var(--nv-ok-soft);--bs-alert-color:var(--nv-ok);--bs-alert-border-color:transparent;background:var(--nv-ok-soft);color:var(--nv-ok)}
.alert-primary,.alert-info,.notice{--bs-alert-bg:var(--nv-subtle);--bs-alert-color:var(--nv-ink);--bs-alert-border-color:var(--nv-line)}
code,pre,kbd,.CodeMirror,textarea.sqlquery,.sqlOuter{font-family:var(--nv-mono)}
.CodeMirror{background:var(--nv-surface);color:var(--nv-ink);border:1px solid var(--nv-line);border-radius:6px}
.CodeMirror-gutters{background:var(--nv-subtle);border-color:var(--nv-line)}
#pma_navigation_collapser,ol.breadcrumb,.breadcrumb-navbar,.sqlOuter,div.tools,fieldset.pma-fieldset,.pma-fieldset legend,.tblFooters,button.drop_button,#pma_navigation .btn,#recentTableList .btn,#favoriteTableList .btn{background:var(--nv-subtle)!important;color:var(--nv-ink)!important;border-color:var(--nv-line)!important}
.pma-fieldset legend,legend{background:var(--nv-surface)!important;border:1px solid var(--nv-line);border-radius:6px}
table.navigation,.navigation,.navigation td,.navigation th,table.navigation td{background:var(--nv-subtle)!important;background-image:none!important;color:var(--nv-ink)!important;border-color:var(--nv-line)!important}
body *{text-shadow:none!important}
.sqlOuter,.sqlOuter *{color:var(--nv-ink)!important;opacity:1!important}
.sqlOuter .syntax_alpha_reservedWord,.sqlOuter .syntax_keyword,.sqlOuter [class*="syntax_alpha_reserved"]{color:var(--nv-accent-text)!important;font-weight:600}
.btn-link,.disableAjax{--bs-btn-color:var(--nv-accent-text);--bs-btn-hover-color:var(--nv-ink);color:var(--nv-accent-text)}
.breadcrumb-item a,.breadcrumb-item+.breadcrumb-item::before{color:var(--nv-ink-muted)}
#pma_console_container,#lang_form,.pma-logout,#logo,#pmalogoright,#goto_pagetop a[href*="logout"]{display:none!important}
`;

export const TOOL_CSS: Record<DbToolId, string> = { adminer: ADMINER_CSS, phpmyadmin: PHPMYADMIN_CSS };
