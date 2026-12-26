/**
 * Services catalogue: ready-to-use applications described by a manifest (services/<id>/service.yaml), and the
 * drafts made from a Docker image or a compose file. Every service, from the catalogue or imported, becomes the same
 * "template": containers, optional web entry point, variables to generate or ask, and what a connected site receives.
 * The template is rendered into the agent's specification (SvcSpec) at each apply.
 *
 * Placeholders in values: {{KEY}} (a variable of the template), {{domain}}, {{url}} (https://domain, empty without
 * domain), {{host}} (in provides only: the alias the site reaches the service by).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { SvcSpec } from '../agent.js';
import { t } from './i18n.js';

export const CATEGORIES = ['database', 'search', 'monitoring', 'analytics', 'automation', 'email', 'cms', 'productivity', 'docs', 'devtools', 'security', 'ai', 'crm', 'storage', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const VOL = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;
const VAR_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;
const IMAGE = /^[a-z0-9][a-z0-9._/-]{0,200}(:[A-Za-z0-9._-]{1,128})?(@sha256:[0-9a-f]{64})?$/;
/** The longest value the agent takes, variables filled in. */
const MAX_VALUE = 8192;
export const GENERATORS = /^(password|hex:\d{1,3}|laravel-key|uuid)$/;

const variable = z.object({
  key: z.string().regex(VAR_KEY),
  label: z.string().max(120).optional(),
  generate: z.string().regex(GENERATORS).optional(),
  default: z.string().max(2000).optional(),
  required: z.boolean().optional(),
  /** Shown to the user after installation (an administrator password, an API key). */
  show: z.boolean().optional(),
}).strict();

const container = z.object({
  name: z.string().regex(NAME),
  image: z.string().regex(IMAGE).refine((s) => !s.includes('..')),
  env: z.record(z.string().regex(ENV_KEY), z.string().max(MAX_VALUE)).refine((e) => Object.keys(e).length <= 200, 'too many variables').optional(),
  command: z.array(z.string().max(4096)).max(64).optional(),
  volumes: z.array(z.object({ name: z.string().regex(VOL), path: z.string().regex(/^\/[^\s,:]{0,254}$/).refine((p) => p !== '/' && !p.split('/').includes('..')) }).strict()).max(8).optional(),
  memory_mb: z.number().int().min(16).max(65536).optional(),
  cpu: z.number().min(0.05).max(64).optional(),
}).strict();

export const templateSchema = z.object({
  containers: z.array(container).min(1).max(8),
  web: z.object({ container: z.string().regex(NAME), port: z.number().int().min(1).max(65535), domain: z.enum(['required', 'optional']).default('optional') }).strict().optional(),
  provides: z.object({ container: z.string().regex(NAME), port: z.number().int().min(1).max(65535), variables: z.record(z.string().regex(ENV_KEY), z.string().max(2000)).refine((e) => Object.keys(e).length <= 40, 'too many variables') }).strict().optional(),
  variables: z.array(variable).max(40).optional(),
  notes: z.string().max(1000).optional(),
}).strict().superRefine((t, ctx) => {
  const names = new Set<string>();
  for (const c of t.containers) { if (names.has(c.name)) ctx.addIssue({ code: 'custom', message: `duplicate container ${c.name}` }); names.add(c.name); }
  if (t.web && !names.has(t.web.container)) ctx.addIssue({ code: 'custom', message: `unknown web container ${t.web.container}` });
  if (t.provides && !names.has(t.provides.container)) ctx.addIssue({ code: 'custom', message: `unknown container ${t.provides.container}` });
  const keys = new Set((t.variables ?? []).map((v) => v.key));
  const builtins = new Set(['domain', 'url', 'host', 'panel']);
  const check = (s: string, where: string, allowHost: boolean) => {
    for (const m of s.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
      const k = m[1];
      if (keys.has(k) || (builtins.has(k) && (allowHost || k !== 'host'))) continue;
      ctx.addIssue({ code: 'custom', message: `unknown placeholder {{${k}}} in ${where}` });
    }
  };
  for (const c of t.containers) {
    for (const [k, v] of Object.entries(c.env ?? {})) check(v, `${c.name}.${k}`, false);
    for (const a of c.command ?? []) check(a, `${c.name}.command`, false);
  }
  for (const [k, v] of Object.entries(t.provides?.variables ?? {})) check(v, `provides.${k}`, true);
  if (t.notes) check(t.notes, 'notes', false);
});
export type ServiceTemplate = z.infer<typeof templateSchema>;

const manifestSchema = z.object({
  navirack: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  name: z.string().min(1).max(60),
  category: z.enum(CATEGORIES),
  description: z.string().max(300),
  website: z.string().url().optional(),
  license: z.string().max(60).optional(),
  /** false: the licence forbids selling it as a managed service (Sustainable Use, SSPL…). */
  resale: z.boolean().default(true),
  /** The application sheet: a longer presentation, search words, what it needs, the questions of the quick install. */
  details: z.string().max(1500).optional(),
  tags: z.array(z.string().min(1).max(30)).max(8).optional(),
  requirements: z.object({ disk_mb: z.number().int().min(0).max(1_048_576).optional() }).strict().optional(),
  /** Variables asked in the quick install (at most 3); the others keep their default and fold under « Advanced settings ». */
  ask: z.array(z.string().regex(VAR_KEY)).max(3).optional(),
  /** A database tool the proxy dresses in the installed theme. */
  theme: z.enum(['adminer', 'phpmyadmin']).optional(),
}).passthrough();

/** Fields of the sheet, not part of what is installed. */
const SHEET_KEYS = ['details', 'tags', 'requirements', 'ask', 'theme'] as const;

export interface CatalogEntry extends ServiceTemplate {
  id: string; name: string; category: Category; description: string; website?: string; license?: string; resale: boolean;
  /** Memory of all containers together (MB), shown before installation and checked against the server. */
  memoryMb: number;
  details?: string; tags?: string[]; requirements?: { disk_mb?: number }; ask?: string[]; theme?: 'adminer' | 'phpmyadmin';
  /** Screenshot file names found in services/<id>/screenshots (at most 4). */
  screenshots: string[];
}

/** Strips a catalogue entry down to the template that is installed. */
export function templateOf(entry: CatalogEntry): ServiceTemplate {
  const { id: _i, name: _n, category: _c, description: _d, website: _w, license: _l, resale: _r, memoryMb: _m, screenshots: _s,
    details: _de, tags: _t, requirements: _q, ask: _a, theme: _th, ...rest } = entry;
  return templateSchema.parse(rest);
}

const here = dirname(fileURLToPath(import.meta.url));
export function defaultServicesDir(): string | null {
  for (const p of [process.env.SERVICES_DIR, resolve(here, '../../../../services'), resolve(here, '../../../services')]) {
    if (p && existsSync(join(p))) return p;
  }
  return null;
}

/** 1.webp … 4.png: the only files served from a screenshots folder. */
export const SCREENSHOT = /^[1-4]\.(webp|png)$/;

let cache: { dir: string | null; entries: CatalogEntry[]; errors: string[] } | null = null;

/** Parses one manifest (already decoded from YAML or JSON). */
export function parseManifest(raw: unknown): CatalogEntry {
  const head = manifestSchema.parse(raw);
  const { navirack: _v, id, name, category, description, website, license, resale, ...rest } = head as any;
  const sheet: Record<string, unknown> = {};
  for (const k of SHEET_KEYS) if (k in rest) { sheet[k] = rest[k]; delete rest[k]; }
  const tpl = templateSchema.parse(rest);
  const asked = (sheet.ask as string[] | undefined) ?? [];
  for (const k of asked) {
    const v = (tpl.variables ?? []).find((x) => x.key === k);
    if (!v) throw new Error(`ask: unknown variable ${k}`);
    if (v.generate) throw new Error(`ask: ${k} is generated, it cannot be asked`);
  }
  return { id, name, category, description, website, license, resale, ...sheet, ...tpl, memoryMb: memoryOf(tpl), screenshots: [] };
}

export function cpuOf(tpl: ServiceTemplate) { return tpl.containers.reduce((s, c) => s + (c.cpu ?? 1), 0); }
export function memoryOf(tpl: ServiceTemplate) { return tpl.containers.reduce((s, c) => s + (c.memory_mb ?? 256), 0); }

/** The catalogue, read once (service.json at image build, service.yaml in development). Invalid manifests are left out and reported. */
export async function loadCatalog(dir = defaultServicesDir()): Promise<{ entries: CatalogEntry[]; errors: string[] }> {
  if (cache && cache.dir === dir) return cache;
  const entries: CatalogEntry[] = []; const errors: string[] = [];
  if (dir) {
    let YAML: typeof import('yaml') | null = null;
    for (const id of readdirSync(dir).sort()) {
      const base = join(dir, id);
      try {
        let raw: unknown;
        if (existsSync(join(base, 'service.json'))) raw = JSON.parse(readFileSync(join(base, 'service.json'), 'utf8'));
        else if (existsSync(join(base, 'service.yaml'))) { YAML ??= await import('yaml'); raw = YAML.parse(readFileSync(join(base, 'service.yaml'), 'utf8')); }
        else continue;
        const e = parseManifest(raw);
        if (e.id !== id) throw new Error(`id ${e.id} differs from the folder name`);
        const shots = join(base, 'screenshots');
        if (existsSync(shots)) e.screenshots = readdirSync(shots).filter((f) => SCREENSHOT.test(f)).sort().slice(0, 4);
        entries.push(e);
      } catch (err) { errors.push(`${id}: ${(err as Error).message.slice(0, 300)}`); }
    }
  }
  cache = { dir, entries, errors };
  return cache;
}

export function resetCatalogCache() { cache = null; }

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export function generateValue(gen: string): string {
  if (gen === 'password') { const b = randomBytes(32); return Array.from(b, (x) => ALNUM[x % ALNUM.length]).join(''); }
  if (gen === 'laravel-key') return 'base64:' + randomBytes(32).toString('base64');
  if (gen === 'uuid') return crypto.randomUUID();
  const m = /^hex:(\d+)$/.exec(gen);
  if (m) { const n = Math.min(Math.max(Number(m[1]), 8), 256); return randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n); }
  throw new Error(`unknown generator ${gen}`);
}

/** Values of the template's variables: generated ones are created once (kept on the instance), asked ones come from the user. */
export function resolveVariables(tpl: ServiceTemplate, input: Record<string, string>, previous: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of tpl.variables ?? []) {
    if (v.generate) { out[v.key] = previous[v.key] ?? generateValue(v.generate); continue; }
    const val = input[v.key] ?? previous[v.key] ?? v.default ?? '';
    if (v.required && !val) throw new Error(t('Missing value for {name}', { name: v.label ?? v.key }));
    if (/[\n\r\0]/.test(val)) throw new Error(t('Invalid value for {name}', { name: v.label ?? v.key }));
    out[v.key] = val;
  }
  return out;
}

export function render(s: string, ctx: Record<string, string>): string {
  // Counted before anything is built: a short text naming a long value a thousand times would fill the memory.
  let size = s.length;
  for (const m of s.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) if ((size += (ctx[m[1]] ?? '').length) > MAX_VALUE + s.length) throw new Error(t('A value of this service is too long'));
  return s.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, k: string) => {
    if (!(k in ctx)) throw new Error(`unknown placeholder {{${k}}}`);
    return ctx[k];
  });
}

/** What a connected site receives includes a password of the service: two customers connected to it would share their data. */
export function sharesLogin(tpl: ServiceTemplate): boolean {
  const own = new Set((tpl.variables ?? []).map((v) => v.key));
  return Object.values(tpl.provides?.variables ?? {}).some((v) => [...v.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].some((m) => own.has(m[1])));
}

export interface ConnectionInput { envSlug: string; alias: string }

/** The agent's specification for an instance. */
export function buildSpec(tpl: ServiceTemplate, values: Record<string, string>, domain: string | null, connections: ConnectionInput[], panel = ''): SvcSpec {
  // {{panel}}: the panel's public address (a database tool loads the theme's stylesheet from it).
  const ctx = { ...values, domain: domain ?? '', url: domain ? `https://${domain}` : '', panel: panel.replace(/\/+$/, '') };
  return {
    containers: tpl.containers.map((c) => ({
      name: c.name, image: c.image,
      env: Object.fromEntries(Object.entries(c.env ?? {}).map(([k, v]) => [k, render(v, ctx)])),
      command: (c.command ?? []).map((a) => render(a, ctx)),
      volumes: c.volumes ?? [], memoryMb: c.memory_mb ?? 256, cpu: c.cpu ?? 1,
    })),
    web: tpl.web && domain ? { container: tpl.web.container, port: tpl.web.port, domains: [domain] } : null,
    connections: connections.map((x) => ({ envSlug: x.envSlug, alias: x.alias, container: tpl.provides?.container ?? tpl.web?.container ?? tpl.containers.at(-1)!.name })),
  };
}

/** Variables a connected site receives. Without a provides block: the alias and the main port. */
export function connectionVariables(tpl: ServiceTemplate, values: Record<string, string>, domain: string | null, alias: string, prefix: string): Record<string, string> {
  const ctx = { ...values, domain: domain ?? '', url: domain ? `https://${domain}` : '', host: alias };
  if (tpl.provides) return Object.fromEntries(Object.entries(tpl.provides.variables).map(([k, v]) => [k, render(v, ctx)]));
  const port = tpl.web?.port;
  const p = prefix.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'SERVICE';
  return { [`${p}_HOST`]: alias, ...(port ? { [`${p}_PORT`]: String(port), [`${p}_URL`]: `http://${alias}:${port}` } : {}) };
}
