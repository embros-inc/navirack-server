/**
 * Rules for editing wp-config.php from the panel, shared by the API and the demo agent (the agent applies the
 * same ones, agent/wpconfig.go). Values arrive typed from the interface and leave as WP-CLI changes.
 */
import { t } from './i18n.js';

export type WpConfigKind = 'constant' | 'variable';
export interface WpConfigEntry { name: string; value: unknown; type: WpConfigKind; secret?: boolean; locked?: boolean }
/** What the agent receives: `value` is text, or with `raw` a PHP literal (true, 512, E_ALL & ~E_NOTICE). */
export interface WpConfigChange { name: string; type: WpConfigKind; value: string; raw: boolean; remove?: boolean }

/** Managed by the panel: the database connection, the table prefix, the loading path, the keys (renewed as a whole). */
export const WP_LOCKED = new Set(['DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST', 'ABSPATH', 'table_prefix',
  'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT']);
const SECRET = /(PASSWORD|PASS$|SECRET|_KEY$|^KEY_|SALT|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|LICEN[CS]E_KEY)/i;
export const wpConfigSecret = (name: string) => SECRET.test(name);
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RAW = /^[A-Za-z0-9_ .+\-*/%&|^~<>()!]{1,200}$/;
const CALL = /[A-Za-z0-9_]\s*\(|\$|;|`/;

/** Typed value from the interface → change for the agent. `php` is an expression written by a developer. */
export type WpTypedValue = { kind: 'text'; value: string } | { kind: 'bool'; value: boolean } | { kind: 'number'; value: number } | { kind: 'php'; value: string } | { kind: 'null' };
export function toChange(name: string, type: WpConfigKind, v: WpTypedValue): WpConfigChange {
  switch (v.kind) {
    case 'bool': return { name, type, value: v.value ? 'true' : 'false', raw: true };
    case 'number': return { name, type, value: String(v.value), raw: true };
    case 'null': return { name, type, value: 'null', raw: true };
    case 'php': return { name, type, value: v.value.trim(), raw: true };
    default: return { name, type, value: v.value, raw: false };
  }
}

/** Returns the reason a change is refused, in the user's language, or null. */
export function wpConfigProblem(c: WpConfigChange): string | null {
  if (!NAME.test(c.name)) return t('Invalid name: letters, digits and _ only, not starting with a digit ({name})', { name: c.name });
  if (c.type !== 'constant' && c.type !== 'variable') return t('Invalid type for {name}', { name: c.name });
  if (WP_LOCKED.has(c.name)) return t('{name} is managed by Navirack and cannot be changed here', { name: c.name });
  if (c.remove) return null;
  if (c.value.length > 2000 || /[\0\r\n]/.test(c.value)) return t('Invalid value for {name}: one line, 2000 characters at most', { name: c.name });
  if (c.value.startsWith('--')) return t('A value cannot start with -- ({name})', { name: c.name });
  if (c.raw && (!RAW.test(c.value) || CALL.test(c.value))) return t('{name}: a PHP value may only hold numbers, true/false/null, constants and operators', { name: c.name });
  return null;
}
