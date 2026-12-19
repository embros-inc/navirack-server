/**
 * Software model: a piece of software installed on a server, for the whole server, for one customer's applications,
 * or for one application only, with a contract (what it provides, what it requires) made of typed values.
 *
 * Definitions use the navirack-software.yaml format (version 1). This module only reads and checks them; installing
 * runs through the agent in a later step. See docs/adr/0004-software-model.md.
 */
import { z } from 'zod';
import { t } from './i18n.js';
import { parseRange, parseSemver, parseSizeBytes, parseTyped, satisfies, TypedValueError, VALUE_TYPES, type ValueType } from './typed.js';

export const SOFTWARE_FAMILIES = ['language', 'database', 'cache', 'tool', 'system_package', 'service'] as const;
export const SOFTWARE_SCOPES = ['server', 'client', 'app'] as const;
export type SoftwareScope = typeof SOFTWARE_SCOPES[number];
const SCOPE_LABEL: Record<SoftwareScope, string> = { server: 'whole server', client: 'one client', app: 'one application' };
/** Kinds of things software provides: a network endpoint (http, tcp), a value handed to applications, or a local capability. */
export const PROVIDE_KINDS = ['http', 'tcp', 'binary', 'library', ...VALUE_TYPES] as const;

const NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
const PROVIDE_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const IMAGE_RE = /^[a-z0-9]+([._/-][a-z0-9]+)*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
const PKG_RE = /^[a-z0-9][a-z0-9.+-]{0,62}$/;
const https = z.string().max(500).refine((u) => { try { return new URL(u).protocol === 'https:'; } catch { return false; } }, t('https URL expected'));
const typedString = (type: ValueType) => z.union([z.string(), z.number()]).transform((v, ctx) => {
  try { return String(parseTyped(type, v)); } catch (e) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message }); return z.NEVER; }
});

export const sourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('catalog'), pack: z.string().regex(NAME_RE) }),
  z.object({ type: z.literal('docker'), image: z.string().max(300).regex(IMAGE_RE, t('image reference expected (name:tag or name@sha256:…)')) }),
  z.object({ type: z.literal('apt'), package: z.string().regex(PKG_RE, t('Debian package name expected')) }),
  // A binary is only accepted with its checksum: what runs is exactly what was declared.
  z.object({ type: z.literal('binary'), url: https, sha256: z.string().regex(/^[a-f0-9]{64}$/, t('SHA-256 checksum (64 hex characters) required')) }),
  z.object({ type: z.literal('git'), repo: https, ref: z.string().max(200).regex(/^[A-Za-z0-9._/-]+$/).default('main'), dockerfile: z.string().max(200).regex(/^[A-Za-z0-9._/-]+$/).refine((p) => !p.split('/').includes('..'), t('path inside the repository expected')).default('Dockerfile') }),
]);

export const provideSchema = z.object({
  type: z.enum(PROVIDE_KINDS),
  port: z.number().int().min(1).max(65535).optional(),
  value: z.union([z.string().max(500), z.number(), z.boolean()]).optional(),
  /** Command that prints the value (e.g. a version), run by the installer. */
  read_by: z.string().max(200).optional(),
}).superRefine((p, ctx) => {
  if ((p.type === 'http' || p.type === 'tcp') && p.port == null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: t('{value} needs a port', { value: p.type }) });
  if ((VALUE_TYPES as readonly string[]).includes(p.type) && p.value != null && p.type !== 'enum') {
    try { parseTyped(p.type as ValueType, p.value); } catch (e) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message }); }
  }
});

export const requiresSchema = z.object({
  /** Other software, by name, with a version range: { php: ">=8.2" }. */
  software: z.record(z.string().regex(NAME_RE), typedString('semver_range')).default({}),
  extensions: z.array(z.string().regex(/^[a-z0-9_]{1,40}$/)).max(60).default([]),
  memory: typedString('size').optional(),
  disk: typedString('size').optional(),
  arch: z.array(z.enum(['amd64', 'arm64'])).min(1).max(2).optional(),
}).strict();

export const definitionSchema = z.object({
  navirack: z.literal(1),
  kind: z.literal('software'),
  name: z.string().regex(NAME_RE, t('lowercase name expected (letters, digits, dashes)')),
  label: z.string().min(1).max(60).optional(),
  version: typedString('semver'),
  family: z.enum(SOFTWARE_FAMILIES),
  source: sourceSchema,
  scope: z.enum(SOFTWARE_SCOPES).default('app'),
  provides: z.record(z.string().regex(PROVIDE_RE), provideSchema).refine((p) => Object.keys(p).length <= 30, t('at most 30 entries')).default({}),
  requires: requiresSchema.default({ software: {}, extensions: [] }),
  /** Typed settings, written type(value): memory_limit: size(256M). */
  settings: z.record(z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/), z.object({ type: z.enum(VALUE_TYPES), value: z.union([z.string(), z.number(), z.boolean()]), values: z.array(z.string()).optional() })).default({}),
  health: z.object({ path: z.string().regex(/^\/[^\s]*$/).max(200), expect: z.array(z.number().int().min(100).max(599)).min(1).default([200]) }).optional(),
  limits: z.object({ memory: typedString('size').optional(), cpu: z.number().positive().max(64).optional() }).strict().default({}),
  network: z.object({ outbound: z.enum(['none', 'allowed']).default('none') }).default({ outbound: 'none' }),
  updates: z.object({ track: typedString('semver_range').optional(), pinned: z.boolean().default(false) }).default({ pinned: false }),
}).strict().superRefine((d, ctx) => {
  for (const [key, s] of Object.entries(d.settings)) {
    try { parseTyped(s.type, s.value, { values: s.values }); } catch (e) { ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['settings', key], message: (e as Error).message }); }
  }
  if (d.source.type === 'apt' && d.family !== 'system_package' && d.family !== 'tool') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['family'], message: t('a Debian package is a system_package or a tool') });
  if (d.family === 'service' && !d.health) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['health'], message: t('a service needs a health check') });
});
export type SoftwareDefinition = z.output<typeof definitionSchema>;

/** Parses a definition (object from YAML or JSON). Returns the normalized definition or the list of problems, with their path. */
export function parseDefinition(input: unknown): { ok: true; definition: SoftwareDefinition } | { ok: false; errors: { path: string; message: string }[] } {
  // "size(256M)" literals in settings are accepted as a shorthand for { type, value }.
  if (input && typeof input === 'object' && (input as any).settings && typeof (input as any).settings === 'object') {
    const settings: Record<string, unknown> = {};
    for (const [k, v] of Object.entries((input as any).settings)) {
      const m = typeof v === 'string' ? /^([a-z_]+)\((.*)\)$/.exec(v.trim()) : null;
      settings[k] = m ? { type: m[1], value: m[2] } : typeof v === 'object' ? v : { type: typeof v === 'number' ? 'int' : typeof v === 'boolean' ? 'bool' : 'string', value: v };
    }
    input = { ...(input as object), settings };
  }
  const r = definitionSchema.safeParse(input);
  if (r.success) return { ok: true, definition: r.data };
  return { ok: false, errors: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
}

// ---------------------------------------------------------------- contract check

/** What a server (or an application's own software) offers to an application. */
export interface Offer {
  name: string;
  version: string;
  scope: SoftwareScope;
  /** Extensions or modules available with it (PHP extensions…). */
  extensions?: string[];
  provides?: string[];
  label?: string;
}
export interface Check { status: 'ok' | 'warn' | 'fail'; subject: string; message: string }
export interface Resources { memoryFreeBytes?: number; diskFreeBytes?: number; arch?: 'amd64' | 'arm64' }

/**
 * Checks what an application requires against what is offered. For each required software, the application's own
 * version wins over the client's, which wins over the server's (the narrowest scope first), exactly as the runtime will
 * pick it. Never throws: every problem is a "fail" line.
 */
export function checkContract(requires: z.input<typeof requiresSchema>, offers: Offer[], res: Resources = {}): Check[] {
  const parsed = requiresSchema.safeParse(requires);
  if (!parsed.success) return parsed.error.issues.map((i) => ({ status: 'fail', subject: i.path.join('.') || 'requires', message: i.message }));
  const req = parsed.data;
  const out: Check[] = [];
  const order: Record<SoftwareScope, number> = { app: 0, client: 1, server: 2 };
  const chosen = new Map<string, Offer>();
  for (const [name, range] of Object.entries(req.software)) {
    const match = parseRange(range);
    const candidates = offers.filter((o) => o.name === name).sort((a, b) => order[a.scope] - order[b.scope]);
    if (!candidates.length) { out.push({ status: 'fail', subject: name, message: t('{name} {range} required: not installed', { name, range }) }); continue; }
    const fit = candidates.find((o) => { try { return match(parseSemver(o.version)); } catch { return false; } });
    if (!fit) { out.push({ status: 'fail', subject: name, message: t('{name} {range} required: only {value} available', { name, range, value: candidates.map((c) => c.version).join(', ') }) }); continue; }
    chosen.set(name, fit);
    out.push({ status: 'ok', subject: name, message: t('{name} {range} required: {version} ({scope}) satisfies it', { name, range, version: fit.version, scope: t(SCOPE_LABEL[fit.scope]) }) });
  }
  if (req.extensions.length) {
    const have = new Set([...chosen.values()].flatMap((o) => o.extensions ?? []));
    const missing = req.extensions.filter((e) => !have.has(e));
    out.push(missing.length
      ? { status: 'fail', subject: 'extensions', message: t('missing extensions: {value}', { value: missing.join(', ') }) }
      : { status: 'ok', subject: 'extensions', message: t('extensions present: {value}', { value: req.extensions.join(', ') }) });
  }
  const room = (what: 'memory' | 'disk', need: string | undefined, free: number | undefined) => {
    if (!need) return;
    if (free == null) { out.push({ status: 'warn', subject: what, message: t('{what} {need} required: free space unknown', { what: t(what), need }) }); return; }
    const ok = parseSizeBytes(need) <= free;
    out.push({ status: ok ? 'ok' : 'fail', subject: what, message: t('{what} {need} required: {free} GiB free', { what: t(what), need, free: (free / 1024 ** 3).toFixed(1) }) });
  };
  room('memory', req.memory, res.memoryFreeBytes);
  room('disk', req.disk, res.diskFreeBytes);
  if (req.arch && res.arch && !req.arch.includes(res.arch)) out.push({ status: 'fail', subject: 'arch', message: t('built for {value}, the server is {arch}', { value: req.arch.join(', '), arch: res.arch }) });
  return out;
}

/** The software an application gets for a name: its own, else its client's, else the server's (narrowest scope wins). */
export function resolveOffer(name: string, range: string | undefined, offers: Offer[]): Offer | null {
  const order: Record<SoftwareScope, number> = { app: 0, client: 1, server: 2 };
  return offers.filter((o) => o.name === name && (!range || satisfies(o.version, range))).sort((a, b) => order[a.scope] - order[b.scope])[0] ?? null;
}

export { TypedValueError };
