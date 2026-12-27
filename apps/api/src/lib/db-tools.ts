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
 * (agent/dbtools.go, agent/dbtools/<id>/), and a stylesheet in db-tool-styles.ts that dresses it in the panel's theme.
 * The integration contract: refuse any request without X-Navirack-Key, read the database to open from
 * X-Navirack-Db-{Driver,Server,Username,Password,Db} (base64), never show a login form.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Queryable } from '../db/index.js';
import { decryptSecret, encryptSecret } from './core.js';
import { luminance, mix, type Palette } from '../services/themes.js';
import { ADMINER_CSS, PHPMYADMIN_CSS } from './db-tool-styles.js';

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
// becomes --nv-* variables, then the stylesheet of the tool (db-tool-styles.ts) maps them onto its own elements.

// Derived tones, computed the same way as the panel's Tailwind scales (apps/web/src/index.css).
// The dark sheet is calmer than the panel's own surfaces: it fills the whole screen, all day.
const vars = (p: Palette, mode: 'light' | 'dark') => {
  const dark = mode === 'dark' && luminance(p.bg) < luminance(p.ink);
  const sheet = dark ? mix(p.bg, 60, '#17181C') : p.surface;
  return [
    ...Object.entries(p).map(([k, v]) => `--nv-${k}:${v}`),
    `--nv-sheet:${sheet}`,                                    // the page and its tables
    `--nv-side:${dark ? mix(p.surface, 45, '#1A1B20') : p.bg}`, // side list, header rows, code
    `--nv-rule:${dark ? mix(p.line, 60, '#2E2F36') : p.line}`,  // thin lines
    `--nv-hover:${mix(p.ink, 6, sheet)}`,
    `--nv-line-strong:${mix(p['ink-muted'], 80, sheet)}`,     // field borders (3:1)
    `--nv-accent-soft:${mix(p.accent, 16, sheet)}`,           // selected rows, text selection
    `--nv-err-soft:${mix(p.err, 8, sheet)}`,
    `--nv-ok-soft:${mix(p.ok, 8, sheet)}`,
    `--nv-info-soft:${mix(p.info, 8, sheet)}`,
    `--nv-check:${dark ? p.info : p.ink}`,
    `--nv-icon-filter:${dark ? 'invert(1) hue-rotate(180deg)' : 'none'}`, // phpMyAdmin's icons are black
  ].join(';');
};

export interface ThemeInput { light: Palette; dark: Palette; mode: 'light' | 'dark' | 'system' | null }

export function themeVariables(th: ThemeInput, fontFaces = ''): string {
  const head = `${fontFaces}:root{--nv-font:"Gantari Variable","Gantari",ui-sans-serif,system-ui,sans-serif;--nv-display:"Bai Jamjuree","Gantari Variable",ui-sans-serif,system-ui,sans-serif;--nv-mono:"Azeret Mono Variable","Azeret Mono",ui-monospace,monospace}`;
  if (th.mode === 'light' || th.mode === 'dark') return `${head}:root{color-scheme:${th.mode};${vars(th[th.mode], th.mode)}}`;
  return `${head}:root{color-scheme:light;${vars(th.light, 'light')}}@media (prefers-color-scheme:dark){:root{color-scheme:dark;${vars(th.dark, 'dark')}}}`;
}

export const TOOL_CSS: Record<DbToolId, string> = { adminer: ADMINER_CSS, phpmyadmin: PHPMYADMIN_CSS };
