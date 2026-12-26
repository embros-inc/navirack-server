/**
 * Typed values of software contracts: what a piece of software provides, what an application requires, and the settings
 * a user types. Every value has a type, so a wrong value is refused before anything is installed, with a message that
 * says what was expected. See docs/adr/0004-software-model.md.
 */
import { t } from './i18n.js';

/** "<what was expected>, got <value>", translated. */
const got = (what: string, raw: unknown) => t('{what}, got {value}', { what, value: JSON.stringify(raw) });

export const VALUE_TYPES = ['string', 'int', 'bool', 'size', 'duration', 'semver', 'semver_range', 'url', 'port', 'host_port', 'enum'] as const;
export type ValueType = typeof VALUE_TYPES[number];

export class TypedValueError extends Error {
  constructor(readonly type: ValueType, message: string) { super(message); }
}

export interface TypeOptions { values?: readonly string[]; min?: number; max?: number; pattern?: RegExp }

const SIZE_RE = /^(\d+)(K|M|G|T|Ki|Mi|Gi|Ti)?$/;
const SIZE_MULT: Record<string, number> = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 };
const DURATION_RE = /^(\d+)(ms|s|m|h|d)$/;
const DURATION_MULT: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Bytes of a size such as 256M, 2G, 512Mi or a plain number of bytes. */
export function parseSizeBytes(v: string): number {
  const m = SIZE_RE.exec(v.trim());
  if (!m) throw new TypedValueError('size', got(t('size expected (e.g. 256M, 2G)'), v));
  return Number(m[1]) * SIZE_MULT[m[2] ?? ''];
}

/** Milliseconds of a duration such as 30s, 5m, 2h. */
export function parseDurationMs(v: string): number {
  const m = DURATION_RE.exec(v.trim());
  if (!m) throw new TypedValueError('duration', got(t('duration expected (e.g. 30s, 5m, 2h)'), v));
  return Number(m[1]) * DURATION_MULT[m[2]];
}

export interface Semver { major: number; minor: number; patch: number; pre: string | null; precision: 1 | 2 | 3 }
export function parseSemver(v: string): Semver {
  const m = SEMVER_RE.exec(v.trim());
  if (!m) throw new TypedValueError('semver', got(t('version expected (e.g. 8.4 or 8.4.16)'), v));
  return { major: Number(m[1]), minor: Number(m[2] ?? 0), patch: Number(m[3] ?? 0), pre: m[4] ?? null, precision: m[3] != null ? 3 : m[2] != null ? 2 : 1 };
}
export function compareSemver(a: Semver, b: Semver): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || (a.pre === b.pre ? 0 : a.pre === null ? 1 : b.pre === null ? -1 : a.pre < b.pre ? -1 : 1);
}

type Comparator = (v: Semver) => boolean;
const upper = (s: Semver, level: 'major' | 'minor'): Semver =>
  level === 'major' ? { major: s.major + 1, minor: 0, patch: 0, pre: null, precision: 3 } : { major: s.major, minor: s.minor + 1, patch: 0, pre: null, precision: 3 };
const between = (lo: Semver, hi: Semver): Comparator => (v) => compareSemver(v, lo) >= 0 && compareSemver(v, hi) < 0;

function comparator(token: string): Comparator {
  if (token === '*' || token === 'x' || token === 'any') return () => true;
  const op = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token)!;
  const raw = op[2].replace(/\.(x|\*)$/i, '').replace(/\.(x|\*)$/i, '');
  const s = parseSemver(raw);
  const wildcard = raw !== op[2];
  switch (op[1]) {
    case '>=': return (v) => compareSemver(v, s) >= 0;
    case '>': return (v) => compareSemver(v, s) > 0;
    case '<=': return (v) => compareSemver(v, s) <= 0;
    case '<': return (v) => compareSemver(v, s) < 0;
    // ^8.2: same major (^0.3: same minor, as npm does).
    case '^': return between(s, s.major === 0 && s.precision > 1 ? upper(s, 'minor') : upper(s, 'major'));
    // ~8.4: same minor; ~8: same major.
    case '~': return between(s, s.precision === 1 ? upper(s, 'major') : upper(s, 'minor'));
    default:
      // "8.4" or "8.4.x" means any 8.4.*; "8" any 8.*; "8.4.16" exactly that one.
      if (s.precision === 3 && !wildcard) return (v) => compareSemver(v, s) === 0;
      return between(s, s.precision === 1 ? upper(s, 'major') : upper(s, 'minor'));
  }
}

/** A version range: comparators separated by spaces are all required, alternatives are separated by "||". */
export function parseRange(range: string): (v: Semver) => boolean {
  const alternatives = range.trim().split('||').map((alt) => alt.trim()).filter(Boolean);
  if (!alternatives.length) throw new TypedValueError('semver_range', t('empty version range'));
  try {
    const sets = alternatives.map((alt) => alt.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/[\s,]+/).filter(Boolean).map(comparator));
    return (v) => sets.some((set) => set.every((c) => c(v)));
  } catch {
    throw new TypedValueError('semver_range', got(t('version range expected (e.g. >=8.2, ^8.2, 8.4.x)'), range));
  }
}

export function satisfies(version: string, range: string): boolean {
  return parseRange(range)(parseSemver(version));
}

/** Checks and normalizes a value of the given type. Throws TypedValueError with what was expected. */
export function parseTyped(type: ValueType, raw: unknown, opts: TypeOptions = {}): string | number | boolean {
  const str = typeof raw === 'string' ? raw.trim() : raw;
  const fail = (what: string): never => { throw new TypedValueError(type, got(what, raw)); };
  const bounded = (n: number) => {
    if (opts.min != null && n < opts.min) fail(t('at least {n} expected', { n: opts.min }));
    if (opts.max != null && n > opts.max) fail(t('at most {n} expected', { n: opts.max }));
    return n;
  };
  switch (type) {
    case 'string': {
      if (typeof str !== 'string') return fail(t('text expected'));
      if (opts.pattern && !opts.pattern.test(str)) fail(t('text matching {value} expected', { value: opts.pattern.source }));
      return str;
    }
    case 'int': {
      const n = typeof str === 'number' ? str : typeof str === 'string' && /^-?\d+$/.test(str) ? Number(str) : NaN;
      if (!Number.isSafeInteger(n)) fail(t('whole number expected'));
      return bounded(n);
    }
    case 'bool':
      if (typeof str === 'boolean') return str;
      if (str === 'true' || str === 'false') return str === 'true';
      return fail(t('true or false expected'));
    case 'size': {
      if (typeof str !== 'string' && typeof str !== 'number') return fail(t('size expected (e.g. 256M)'));
      bounded(parseSizeBytes(String(str)));
      return String(str);
    }
    case 'duration':
      if (typeof str !== 'string') return fail(t('duration expected (e.g. 30s)'));
      bounded(parseDurationMs(str));
      return str;
    case 'semver':
      if (typeof str !== 'string' && typeof str !== 'number') return fail(t('version expected'));
      parseSemver(String(str));
      return String(str);
    case 'semver_range':
      if (typeof str !== 'string' && typeof str !== 'number') return fail(t('version range expected'));
      parseRange(String(str));
      return String(str);
    case 'url': {
      if (typeof str !== 'string') return fail(t('URL expected'));
      let u: URL;
      try { u = new URL(str); } catch { return fail(t('URL expected (e.g. http://host:3000)')); }
      if (!['http:', 'https:', 'postgres:', 'postgresql:', 'mysql:', 'redis:', 'rediss:', 'amqp:', 'amqps:', 'mongodb:', 'smtp:', 'smtps:'].includes(u.protocol)) fail(t('URL with a known scheme expected'));
      return str;
    }
    case 'port': {
      const n = typeof str === 'number' ? str : typeof str === 'string' && /^\d+$/.test(str) ? Number(str) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 65535) fail(t('port between 1 and 65535 expected'));
      return n;
    }
    case 'host_port': {
      if (typeof str !== 'string') return fail(t('host:port expected'));
      const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(str);
      if (!m || !HOST_RE.test(m[1].toLowerCase()) || Number(m[2]) < 1 || Number(m[2]) > 65535) fail(t('host:port expected (e.g. db.svc.internal:5432)'));
      return str.toLowerCase();
    }
    case 'enum':
      if (typeof str !== 'string' || !opts.values?.includes(str)) fail(t('one of {value} expected', { value: (opts.values ?? []).join(', ') }));
      return str as string;
  }
}

/**
 * Typed setting written as type(value), the form shown in definitions: size(256M), int(12), duration(30s).
 * A bare value is kept as a string.
 */
export function parseTypedLiteral(literal: string): { type: ValueType; value: string | number | boolean } {
  const m = /^([a-z_]+)\((.*)\)$/.exec(literal.trim());
  if (!m) return { type: 'string', value: literal };
  if (!(VALUE_TYPES as readonly string[]).includes(m[1]) || m[1] === 'enum') throw new TypedValueError('string', t('unknown type {value}', { value: m[1] }));
  const type = m[1] as ValueType;
  return { type, value: parseTyped(type, m[2]) };
}
