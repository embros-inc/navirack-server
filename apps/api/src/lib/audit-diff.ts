/**
 * Differences kept in the audit journal: what a change replaced, field by field ("before → after").
 *
 * `auditChanges(before, after)` compares two plain JSON values and returns the list of changed paths, ready for
 * `details.changes` of an audit event. Rules:
 * - secrets never reach the journal: a field whose name looks like a secret (password, token, secret, key, hash,
 *   *_enc…) is shown as changed, with both sides masked;
 * - only what changed is kept; long texts are cut, and at most MAX_CHANGES paths are kept (`truncated: true` then);
 * - arrays of plain values are compared as a whole (one line), arrays of objects element by element.
 * The result is stable (sorted paths) so the same change always reads the same.
 */

export type AuditChange = { path: string; before: unknown; after: unknown };
export type AuditChanges = { changes: AuditChange[]; truncated?: true };

export const MASK = '••••••';
const MAX_CHANGES = 60;
const MAX_TEXT = 300;
const MAX_DEPTH = 6;

/** Words that make a field a secret: its value is never written to the journal. */
const SECRET_WORDS = new Set(['password', 'passwd', 'passphrase', 'pass', 'pw', 'secret', 'secrets', 'token', 'tokens', 'hash', 'enc', 'salt', 'salts',
  'otp', 'totp', 'cookie', 'credential', 'credentials', 'apikey', 'private', 'key']);
/** Names that contain such a word but are not secrets (identifiers, public parts). */
const NOT_SECRET = new Set(['public_key', 'key_id', 'access_key', 'access_key_id', 'fingerprint', 'fingerprints', 'private_mode', 'private']);

/** "repo_password_enc" → [repo, password, enc]; "apiKey" → [api, key]. */
const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export const isSecretField = (name: string) => {
  const n = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (NOT_SECRET.has(n) || n.endsWith('_id') || n.endsWith('_ids')) return false;
  return words(name).some((w) => SECRET_WORDS.has(w));
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
const isPlainArray = (v: unknown[]) => v.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x));

/** Value as it is shown: dates as ISO text, long texts cut, nested secrets masked. */
function shown(v: unknown, depth = 0): unknown {
  if (v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}… (${v.length})` : v;
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return depth > MAX_DEPTH ? `[${v.length}]` : v.slice(0, 50).map((x) => shown(x, depth + 1));
  if (isObject(v)) {
    if (depth > MAX_DEPTH) return '{…}';
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) o[k] = isSecretField(k) && v[k] != null && v[k] !== '' ? MASK : shown(v[k], depth + 1);
    return o;
  }
  return v;
}

const same = (a: unknown, b: unknown) => JSON.stringify(shown(a)) === JSON.stringify(shown(b));

function walk(path: string, a: unknown, b: unknown, out: AuditChange[], depth: number) {
  const name = path.split('.').pop()!.replace(/\[\d+\]$/, '');
  if (name && isSecretField(name)) {
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
      out.push({ path, before: a == null || a === '' ? null : MASK, after: b == null || b === '' ? null : MASK });
    }
    return;
  }
  if (depth < MAX_DEPTH && isObject(a) && isObject(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      walk(path ? `${path}.${k}` : k, a[k], b[k], out, depth + 1);
    }
    return;
  }
  if (depth < MAX_DEPTH && Array.isArray(a) && Array.isArray(b) && !(isPlainArray(a) && isPlainArray(b))) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) walk(`${path}[${i}]`, a[i], b[i], out, depth + 1);
    return;
  }
  if (!same(a, b)) out.push({ path, before: shown(a), after: shown(b) });
}

/**
 * Changes from `before` to `after`. With `fields`, only those top-level fields are compared (the ones the request
 * could change); a field missing from `after` is read as unchanged, so a partial update can pass only what it sent.
 */
export function auditChanges(before: unknown, after: unknown, fields?: readonly string[]): AuditChanges {
  const out: AuditChange[] = [];
  if (fields && isObject(before) && isObject(after)) {
    for (const k of [...fields].sort()) if (k in after) walk(k, before[k], after[k], out, 1);
  } else {
    walk('', before, after, out, 0);
  }
  return out.length > MAX_CHANGES ? { changes: out.slice(0, MAX_CHANGES), truncated: true } : { changes: out };
}

/** Changes of a list of named entries (variables, domains…): added, removed, changed, values masked when asked. */
export function auditListChanges<T>(before: T[], after: T[], keyOf: (x: T) => string, opts: { valueOf?: (x: T) => unknown; maskValues?: boolean } = {}): AuditChanges {
  const val = opts.valueOf ?? ((x: T) => x as unknown);
  const show = (x: T | undefined) => (x === undefined ? null : opts.maskValues ? MASK : shown(val(x)));
  const a = new Map(before.map((x) => [keyOf(x), x])), b = new Map(after.map((x) => [keyOf(x), x]));
  const out: AuditChange[] = [];
  for (const k of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(k), y = b.get(k);
    if (x !== undefined && y !== undefined && JSON.stringify(val(x)) === JSON.stringify(val(y))) continue;
    out.push({ path: k, before: show(x), after: show(y) });
  }
  return out.length > MAX_CHANGES ? { changes: out.slice(0, MAX_CHANGES), truncated: true } : { changes: out };
}
