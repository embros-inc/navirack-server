import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { HttpError } from './lib/core.js';
import { t } from './lib/i18n.js';

// ---------- types ----------
export type Level = 'client' | 'technician' | 'admin';
export interface SettingDef {
  key: string; label: string; help?: string;
  type: 'size' | 'number' | 'boolean' | 'enum' | 'text' | 'multi';
  default: unknown; min?: unknown; max?: unknown; values?: unknown;
  /** text: regular expression the whole value must match (anchored by the loader). Required for any text value that
   *  ends up in a Dockerfile or a command line. */
  pattern?: string; maxLength?: number;
  /** number: integer only. */
  integer?: boolean;
  group: string; level: Level; apply: 'reload' | 'restart' | 'redeploy'; target: string;
}
export interface BranchDef { branch: string; latest_patch?: string | null; released_at?: string; eol_at?: string; lts?: boolean; default?: boolean; candidate?: boolean;
  /** Gone from the pack and the synced catalogue but still used by an environment: kept so the site keeps working. */
  retired?: boolean }
export interface Pack {
  id: string; name: string; tier: 'managed' | 'standard' | 'generic';
  upstream: { eol_product: string; image: string };
  policy: { keep_branches: number; only_lts: boolean };
  branches: BranchDef[];
  variants: Record<string, { label: string; dockerfile: string; default?: boolean; ini_path?: string }>;
  modes: ('files' | 'git')[];
  contract: { port_env: string; default_port: number; user: string; persistent_paths: string[]; git_persistent_paths?: string[]; stop_signal: string; healthcheck: { path: string; expect: number[] };
    /** How a site of this pack behaves on several servers. Read by the high-availability module; changes nothing on one server. */
    ha?: HaContract };
  detect: { files: string[]; version_from?: string[] };
  ecosystem: string;
  /** PHP: extensions offered by the catalogue. Only the ones an environment enables are installed in its image. */
  extensions?: { installed: string[]; default_enabled: string[]; essential?: string[]; admin_only?: string[];
    /** Release installed instead of the newest one, up to a PHP branch included. */
    pinned?: Record<string, { version: string; up_to: string }> };
  /** Package manager of the images (system packages and tools chosen per site). */
  system?: { pkg: 'apt' | 'apk' };
  /** Optional tools a site can add to its image (Composer, Node.js, ffmpeg…): only the chosen ones are installed. */
  tools?: Record<string, ToolDef>;
  /** variant: used when a site is created with this preset and no explicit variant. */
  presets: Record<string, { label: string; variant?: string; settings: Record<string, unknown> }>;
  schema: { groups: string[]; settings: SettingDef[] };
  dir: string;
}
/**
 * A tool of the catalogue. apt/apk: system packages; dockerfile: extra lines (written by Navirack in pack.yaml, never by a
 * customer), e.g. a binary copied from an official image. stage: where it is installed in a two-stage image (build only,
 * run only or both); one-stage images (PHP, static) get everything.
 */
/**
 * What the high-availability module must know before running a site on several servers (docs/adr/0003-ha-ready-contracts.md).
 * sessions: none (no user session), local (kept on the container: needs sticky sessions or a shared store), shared (already
 * in a store every server reaches), app (decided by the project's framework, declared by the project).
 * shared_paths: kept folders every server must see the same (uploads); each one is a persistent path of the pack.
 * run_once: commands to run on one server only at each deploy (database migrations), never on every replica.
 */
export interface HaContract { sessions: 'none' | 'local' | 'shared' | 'app'; shared_paths: string[]; run_once: string[] }
export const HA_SESSIONS = ['none', 'local', 'shared', 'app'] as const;
export interface ToolDef { label: string; help?: string; apt?: string[]; apk?: string[]; dockerfile?: string[]; stage?: 'build' | 'run' | 'both' }
export interface PlanLimits { php_memory_max: string; memory_mb: number; cpu_limit: number; disk_mb: number }
export type BranchStatus = 'candidate' | 'managed' | 'legacy' | 'eol';
export interface BranchView extends BranchDef { status: BranchStatus; isDefault: boolean; isNew: boolean }

// ---------- loading ----------
const here = dirname(fileURLToPath(import.meta.url));
export function defaultPacksDir(): string {
  for (const p of [process.env.PACKS_DIR, resolve(here, '../../../packs'), resolve(here, '../../../../packs')]) {
    if (p && existsSync(p)) return p;
  }
  throw new Error('packs directory not found (set PACKS_DIR)');
}

/** A system package name (Debian or Alpine), as accepted from a customer: no option, no version pin, no path. */
export const PKG_RE = /^[a-z0-9][a-z0-9.+-]{0,62}$/;

const CONTRACT_KEYS = ['port_env', 'default_port', 'user', 'persistent_paths', 'stop_signal', 'healthcheck'] as const;

/** Validates a pack against the platform contract. Returns a list of problems (empty = valid). */
export function validatePack(p: Partial<Pack>): string[] {
  const errs: string[] = [];
  if (!p.id || !/^[a-z][a-z0-9-]*$/.test(p.id)) errs.push('id invalide');
  if (!p.name) errs.push('name manquant');
  if (!p.branches?.length) errs.push(t('no branch declared'));
  if (!p.variants || !Object.keys(p.variants).length) errs.push(t('no variant declared'));
  if (p.variants && !Object.values(p.variants).some((v) => v.default)) errs.push(t('no default variant'));
  for (const k of CONTRACT_KEYS) if (p.contract?.[k] === undefined) errs.push(`contrat incomplet : ${k}`);
  if (p.contract && p.contract.user === 'root') errs.push(t('contract: the process must not run as root'));
  if (p.contract?.healthcheck && (typeof p.contract.healthcheck.path !== 'string' || !p.contract.healthcheck.path.startsWith('/') || !p.contract.healthcheck.expect?.length)) {
    errs.push('contract: invalid health check (path starting with / and expected codes)');
  }
  const ha = p.contract?.ha;
  if (ha) {
    if (!(HA_SESSIONS as readonly string[]).includes(ha.sessions)) errs.push('contract ha: invalid sessions');
    const kept = new Set([...(p.contract?.persistent_paths ?? []), ...(p.contract?.git_persistent_paths ?? [])]);
    for (const sp of ha.shared_paths ?? []) if (!kept.has(sp)) errs.push(`contract ha: ${sp} is not a persistent path`);
    if (!Array.isArray(ha.run_once) || ha.run_once.some((c) => typeof c !== 'string' || !c.trim())) errs.push('contract ha: invalid run_once');
  }
  if (!p.modes?.length) errs.push('modes manquants');
  const keys = new Set<string>();
  for (const s of p.schema?.settings ?? []) {
    if (keys.has(s.key)) errs.push(t('duplicate setting: {key}', { key: s.key }));
    keys.add(s.key);
    if (!['client', 'technician', 'admin'].includes(s.level)) errs.push(`niveau invalide : ${s.key}`);
    if (s.pattern !== undefined) {
      try { new RegExp(s.pattern, 'u'); } catch { errs.push(`motif invalide : ${s.key}`); }
    }
  }
  for (const [name, pr] of Object.entries(p.presets ?? {})) {
    if (pr.variant && !p.variants?.[pr.variant]) errs.push(t('preset {name}: unknown variant', { name }));
    for (const k of Object.keys(pr.settings ?? {})) if (!keys.has(k)) errs.push(t('preset {name}: unknown setting {k}', { name, k }));
  }
  for (const [name, tool] of Object.entries(p.tools ?? {})) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(name)) errs.push(`outil invalide : ${name}`);
    if (!tool.label) errs.push(`outil sans libellé : ${name}`);
    for (const pkg of [...(tool.apt ?? []), ...(tool.apk ?? [])]) if (!PKG_RE.test(pkg)) errs.push(`paquet invalide : ${name}/${pkg}`);
    if ((tool.apt?.length || tool.apk?.length) && !p.system?.pkg) errs.push(`outil ${name} : system.pkg manquant`);
  }
  for (const [name, v] of Object.entries(p.variants ?? {})) {
    if (p.dir && !existsSync(join(p.dir, v.dockerfile))) errs.push(t('template not found for variant {name}', { name }));
  }
  return errs;
}

/**
 * pack.json is generated from pack.yaml at image build (scripts/packs-to-json.mjs) so production never loads
 * the YAML parser (~6 MB). In development, or if pack.yaml is newer, the YAML is parsed directly.
 */
function readPackMeta(pdir: string) {
  const json = join(pdir, 'pack.json'), yml = join(pdir, 'pack.yaml');
  if (existsSync(json) && statSync(json).mtimeMs >= statSync(yml).mtimeMs) return JSON.parse(readFileSync(json, 'utf8'));
  const YAML = createRequire(import.meta.url)('yaml');
  return YAML.parse(readFileSync(yml, 'utf8'));
}

export function loadPacks(dir = defaultPacksDir()): Map<string, Pack> {
  const packs = new Map<string, Pack>();
  for (const id of readdirSync(dir)) {
    const pdir = join(dir, id);
    if (!existsSync(join(pdir, 'pack.yaml'))) continue;
    const meta = readPackMeta(pdir);
    const schema = JSON.parse(readFileSync(join(pdir, 'schema.json'), 'utf8'));
    const pack: Pack = { presets: {}, ...meta, schema, dir: pdir };
    const errs = validatePack(pack);
    if (errs.length) throw new Error(`pack ${id} invalide : ${errs.join(' ; ')}`);
    packs.set(pack.id, pack);
  }
  return packs;
}

// ---------- branch lifecycle (N, N-1, N-2) ----------
export function branchViews(pack: Pack, today = new Date()): BranchView[] {
  const iso = today.toISOString().slice(0, 10);
  const released = (b: BranchDef) => !!b.released_at && b.released_at <= iso && !b.candidate;
  const alive = (b: BranchDef) => !b.eol_at || b.eol_at >= iso;
  const eligible = pack.branches
    .filter((b) => released(b) && alive(b) && (!pack.policy.only_lts || b.lts))
    .sort((a, b) => (b.released_at ?? '').localeCompare(a.released_at ?? ''));
  const managed = new Set(eligible.slice(0, pack.policy.keep_branches).map((b) => b.branch));
  const explicitDefault = pack.branches.find((b) => b.default && managed.has(b.branch))?.branch;
  const fallbackDefault = eligible.find((b) => managed.has(b.branch) && !isNew(b, today))?.branch ?? eligible[0]?.branch;
  const def = explicitDefault ?? fallbackDefault;
  return pack.branches.map((b) => {
    let status: BranchStatus;
    if (b.retired) status = 'eol';
    else if (!released(b)) status = 'candidate';
    else if (!alive(b)) status = 'eol';
    else if (managed.has(b.branch)) status = 'managed';
    else status = 'legacy';
    return { ...b, status, isDefault: b.branch === def, isNew: isNew(b, today) };
  });
}

function isNew(b: BranchDef, today: Date): boolean {
  if (!b.released_at) return false;
  return (today.getTime() - new Date(b.released_at).getTime()) / 86400000 < 30;
}

// ---------- settings ----------
const SIZE_RE = /^(\d+)([KMG])$/i;
export function parseSize(v: unknown): number {
  const m = SIZE_RE.exec(String(v));
  if (!m) throw new Error(`taille invalide : ${v}`);
  return Number(m[1]) * { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[m[2].toUpperCase() as 'K' | 'M' | 'G'];
}

/**
 * Values derived from the plan, usable in schemas as @plan.<name> like the plan's own columns.
 * workers_max: one process per half CPU plus one, and at least 128 MB of memory per process.
 * php_workers: PHP waits on its database more than it computes, so memory decides: one process per 64 MB (8 for 512 MB),
 * one per 16 MB at most when someone sets it by hand.
 */
export function planBounds(plan: PlanLimits) {
  const workers_max = Math.max(1, Math.min(Math.floor(Number(plan.cpu_limit) * 2) + 1, Math.floor(plan.memory_mb / 128)));
  const php_workers = Math.max(2, Math.floor(plan.memory_mb / 64)), php_workers_max = Math.max(8, Math.floor(plan.memory_mb / 16));
  return { ...plan, workers_max, workers_default: Math.min(2, workers_max), php_workers, php_workers_max };
}

/** Resolves an @plan.x / @pack.x reference of a schema (default, min, max, values); other values are returned as is. */
export function resolveRef(v: unknown, pack: Pack, plan: PlanLimits): unknown {
  if (typeof v !== 'string' || !v.startsWith('@')) return v;
  const [scope, ...path] = v.slice(1).split('.');
  let cur: any = scope === 'plan' ? planBounds(plan) : scope === 'pack' ? pack : undefined;
  for (const k of path) cur = cur?.[k];
  return cur;
}

/** Allowed values of a multi/enum setting: a list, or the keys of a catalogue object (@pack.tools). */
export function valuesOf(v: unknown, pack: Pack, plan: PlanLimits): string[] {
  const r = resolveRef(v, pack, plan);
  if (Array.isArray(r)) return r.map(String);
  return r && typeof r === 'object' ? Object.keys(r) : [];
}

export function levelAllows(role: 'superadmin' | 'technician' | 'client', level: Level): boolean {
  if (role === 'superadmin') return true;
  if (role === 'technician') return level !== 'admin';
  return level === 'client';
}

export function defaults(pack: Pack, plan: PlanLimits): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of pack.schema.settings) out[s.key] = resolveRef(s.default, pack, plan);
  return out;
}

export function effectiveSettings(pack: Pack, plan: PlanLimits, overrides: Record<string, unknown>) {
  return { ...defaults(pack, plan), ...overrides };
}

/** Validates a partial settings change. Returns normalized values or throws 422 with per-field errors. */
export function validateSettings(
  pack: Pack, plan: PlanLimits, role: 'superadmin' | 'technician' | 'client',
  changes: Record<string, unknown>,
): Record<string, unknown> {
  const errors: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  const defs = new Map(pack.schema.settings.map((s) => [s.key, s]));
  for (const [key, raw] of Object.entries(changes)) {
    const def = defs.get(key);
    if (!def) { errors[key] = t('unknown setting'); continue; }
    if (!levelAllows(role, def.level)) { errors[key] = t('reserved for a higher tier'); continue; }
    if (raw === null) { out[key] = null; continue; } // null = back to inherited default
    try {
      out[key] = normalize(def, raw, pack, plan, role);
    } catch (e) {
      errors[key] = (e as Error).message;
    }
  }
  // cross-field rule: post_max_size >= upload_max_filesize
  const merged = { ...effectiveSettings(pack, plan, {}), ...out };
  if ('php.post_max_size' in merged && 'php.upload_max_filesize' in merged
      && merged['php.post_max_size'] != null && merged['php.upload_max_filesize'] != null
      && parseSize(merged['php.post_max_size']) < parseSize(merged['php.upload_max_filesize'])) {
    errors['php.post_max_size'] = t('must be greater than or equal to the maximum file size');
  }
  if (Object.keys(errors).length) throw new HttpError(422, t('Invalid settings'), errors);
  return out;
}

function normalize(def: SettingDef, raw: unknown, pack: Pack, plan: PlanLimits, role: string): unknown {
  const min = resolveRef(def.min, pack, plan);
  const max = resolveRef(def.max, pack, plan);
  switch (def.type) {
    case 'size': {
      const v = String(raw).toUpperCase();
      const n = parseSize(v);
      if (min != null && n < parseSize(min)) throw new Error(`minimum ${min}`);
      if (max != null && n > parseSize(max)) throw new Error(`maximum ${max} (forfait)`);
      return v;
    }
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n) || (typeof raw === 'string' && raw.trim() === '')) throw new Error('nombre attendu');
      if (def.integer && !Number.isInteger(n)) throw new Error('nombre entier attendu');
      if (min != null && n < Number(min)) throw new Error(`minimum ${min}`);
      if (max != null && n > Number(max)) throw new Error(`maximum ${max}`);
      return n;
    }
    case 'boolean':
      if (typeof raw !== 'boolean') throw new Error(t('true or false expected'));
      return raw;
    case 'enum': {
      const values = resolveRef(def.values, pack, plan) as unknown[];
      if (!values.includes(raw)) throw new Error(t('value not allowed'));
      return raw;
    }
    case 'multi': {
      if (!Array.isArray(raw)) throw new Error('liste attendue');
      const values = valuesOf(def.values, pack, plan);
      const adminOnly = def.key === 'php.extensions' ? pack.extensions?.admin_only ?? [] : [];
      for (const v of raw) {
        if (!values.includes(v)) throw new Error(t('“{v}” is not in the catalogue', { v }));
        if (role !== 'superadmin' && adminOnly.includes(v)) throw new Error(t('“{v}” is reserved for the administrator', { v }));
      }
      return [...new Set(raw)].sort();
    }
    case 'text': {
      const s = String(raw);
      if (s.length > (def.maxLength ?? 500) || /[\n\r\0]/.test(s)) throw new Error('texte invalide');
      if (def.pattern !== undefined && !new RegExp(`^(?:${def.pattern})$`, 'u').test(s)) throw new Error(t('format not allowed (characters or shape refused)'));
      return s;
    }
  }
}

// ---------- artifacts generated for an environment ----------
export function renderTemplate(tpl: string, vars: Record<string, unknown>): string {
  return tpl.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => {
    if (!(k in vars)) throw new Error(t('missing template variable: {k}', { k }));
    return String(vars[k]);
  });
}

// LiteSpeed packages are not named after each extension: most extensions (bcmath, gd, mbstring, zip…)
// are built into lsphpXY / lsphpXY-common; the others ship in a package named after a family
// (lsphpXY-mysql holds mysqli and pdo_mysql). Checked against rpms.litespeedtech.com (noble, lsphp85).
const LSPHP_PACKAGE: Record<string, string> = {
  mysqli: 'mysql', pdo_mysql: 'mysql', pgsql: 'pgsql', pdo_pgsql: 'pgsql', sqlite3: 'sqlite3', pdo_sqlite: 'sqlite3',
  imagick: 'imagick', intl: 'intl', ldap: 'ldap', memcached: 'memcached', redis: 'redis', apcu: 'apcu', igbinary: 'igbinary',
  msgpack: 'msgpack', curl: 'curl', imap: 'imap', tidy: 'tidy', snmp: 'snmp', pspell: 'pspell', mailparse: 'mailparse',
};
export function lsphpPackages(nodot: string, extensions: string[]): string {
  const names = new Set(['common', ...extensions.map((e) => LSPHP_PACKAGE[e] ?? 'common')]);
  return [...names].map((n) => `lsphp${nodot}-${n}`).join(' ');
}

/**
 * PHP extensions installed in the image: the ones the environment enables, and nothing else (before 2026-12-17 every
 * image compiled the whole catalogue). Checked against the catalogue again since the names reach a RUN line.
 */
export function phpExtensions(pack: Pack, s: Record<string, unknown>): string[] {
  const catalogue = new Set(pack.extensions?.installed ?? []);
  return [...new Set(((s['php.extensions'] as string[] | undefined) ?? []).filter((e) => catalogue.has(e)))].sort();
}

function iniValue(v: unknown): string {
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  return /^[A-Za-z0-9_.\/-]+$/.test(s) ? s : `"${s.replace(/"/g, '')}"`;
}

export interface Artifacts {
  iniFile?: { path: string; content: string };
  /** Extra files of the build context, relative to it (e.g. the static pack's nginx configuration). */
  files?: { path: string; content: string }[];
  env: Record<string, string>; dockerfile: string; imageTag: string;
  /** HTTP check the engine runs against the container (packs that declare a health-check path setting). */
  healthcheck?: { path: string; port: number };
}

/** nginx configuration of the static pack: port 8080 (unprivileged), clean URLs, hidden files refused. */
export const STATIC_NGINX_CONF = `# Generated by Navirack (static pack).
server {
  listen 8080;
  server_name _;
  root /usr/share/nginx/html;
  index index.html;
  server_tokens off;
  # Relative redirects (/docs -> /docs/): never the internal port 8080.
  absolute_redirect off;
  gzip on;
  gzip_types text/css application/javascript application/json image/svg+xml text/plain application/xml;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy strict-origin-when-cross-origin always;
  location ~ /\\. { return 404; }
  location / { try_files $uri $uri/ $uri.html =404; }
  location ~* \\.(?:css|js|mjs|woff2?|png|jpe?g|gif|webp|avif|svg|ico)$ { expires 7d; access_log off; try_files $uri =404; }
  error_page 404 /404.html;
}
`;

/** Image tags: digits, letters, . _ - (a "+" from an upstream version such as 21.0.9+10 becomes "_"). */
const PATCH_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/;
const ARG_RE = /^[A-Za-z0-9_./:=@,+%-]+$/;

/**
 * Re-checks, at render time, a text setting that reaches a Dockerfile or a command line against its schema pattern
 * (stored settings may predate a stricter schema). Throws 422 instead of rendering an unsafe value.
 */
function safeText(pack: Pack, s: Record<string, unknown>, key: string): string {
  const def = pack.schema.settings.find((d) => d.key === key);
  const v = String(s[key] ?? '');
  if (!def?.pattern || /[\n\r\0"'`$\\;|&<>(){}]/.test(v) || !new RegExp(`^(?:${def.pattern})$`, 'u').test(v)) {
    throw new HttpError(422, t('Setting {key} refused: format not allowed', { key }));
  }
  return v;
}
function safeInt(s: Record<string, unknown>, key: string, min: number, max: number): number {
  const n = Number(s[key]);
  if (!Number.isInteger(n)) throw new HttpError(422, t('Setting {key} refused: whole number expected', { key }));
  return Math.min(max, Math.max(min, n));
}
function safeEnum(pack: Pack, s: Record<string, unknown>, key: string): string {
  const def = pack.schema.settings.find((d) => d.key === key);
  const v = String(s[key]);
  if (!Array.isArray(def?.values) || !def.values.includes(v)) throw new HttpError(422, t('Setting {key} refused: value not allowed', { key }));
  return v;
}

/** Exec-form CMD (JSON array): the command runs without a shell, each argument from a restricted charset. */
export function execForm(cmd: string): string {
  const argv = cmd.trim().split(/ +/).filter(Boolean);
  if (!argv.length || argv.some((a) => !ARG_RE.test(a))) throw new HttpError(422, t('Start command refused: format not allowed'));
  return JSON.stringify(argv);
}

/** msmtp command line for PHP's sendmail_path, from the SMTP variables of the environment (null when it has no account). */
export function sendmailPath(v: Record<string, string>): string | null {
  const host = v.SMTP_HOST, port = v.SMTP_PORT || '587', user = v.SMTP_USER, pass = v.SMTP_PASSWORD;
  // Only plain values reach the ini line: anything else (quotes, spaces, shell characters) leaves mail() as it was.
  const safe = (x: string | undefined, re: RegExp) => !!x && re.test(x);
  if (!safe(host, /^[A-Za-z0-9.-]{1,253}$/) || !safe(port, /^\d{1,5}$/) || !safe(user, /^[A-Za-z0-9._-]{1,64}$/) || !safe(pass, /^[A-Za-z0-9]{8,128}$/)) return null;
  const tls = v.SMTP_SECURE === 'tls' ? 'on' : 'off';
  // The envelope sender is read from the message's From header (WordPress: wordpress@<site domain>), so it follows
  // the site's current domain; the gateway refuses any sender outside the environment's domains.
  return `/usr/bin/msmtp -t -i --read-envelope-from --host=${host} --port=${port} --tls=${tls} --auth=plain --user=${user} --passwordeval='echo ${pass}'`;
}

/** The tools a pack offers, for the forms (id, label, help). */
export function toolOptions(pack: Pack): { value: string; label: string; help: string | null }[] {
  return Object.entries(pack.tools ?? {}).map(([value, x]) => ({ value, label: x.label, help: x.help ?? null }));
}

/** Tools and system packages chosen for an environment, validated again here (they end up in a Dockerfile). */
export function chosenTools(pack: Pack, s: Record<string, unknown>): { tools: string[]; packages: string[] } {
  const tools = ((s['build.tools'] as string[] | undefined) ?? []).filter((x) => pack.tools?.[x]);
  const raw = String(s['build.system_packages'] ?? '').trim();
  const packages = raw ? [...new Set(raw.split(/\s+/))] : [];
  if (packages.some((x) => !PKG_RE.test(x))) throw new HttpError(422, t('System package refused: format not allowed'));
  return { tools, packages };
}

/**
 * Dockerfile lines that install the chosen tools and packages, for one stage of the image ('build' or 'run'; a one-stage
 * image asks for 'all'). Empty when nothing is chosen, so the image stays as small as the pack's own.
 */
export function toolLines(pack: Pack, s: Record<string, unknown>, stage: 'build' | 'run' | 'all'): string {
  const { tools, packages } = chosenTools(pack, s);
  const pkgs: string[] = [], extra: string[] = [];
  for (const id of tools) {
    const tool = pack.tools![id];
    const where = tool.stage ?? 'run';
    if (stage !== 'all' && where !== 'both' && where !== stage) continue;
    pkgs.push(...((pack.system?.pkg === 'apk' ? tool.apk : tool.apt) ?? []));
    extra.push(...(tool.dockerfile ?? []));
  }
  // Packages typed by a developer go where the code is built and where it runs.
  pkgs.push(...packages);
  const unique = [...new Set(pkgs)].sort();
  const lines: string[] = [];
  if (unique.length) {
    lines.push(pack.system?.pkg === 'apk'
      ? `RUN apk add --no-cache ${unique.join(' ')}`
      : `RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${unique.join(' ')} && rm -rf /var/lib/apt/lists/*`);
  }
  lines.push(...extra);
  return lines.length ? `# Tools chosen for this site\n${lines.join('\n')}` : '# No extra tool chosen for this site';
}

/** Short fingerprint of what an image installs, so two sites with different choices never share a runtime tag. */
function choiceHash(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 8);
}

/** Name given to install-php-extensions: « redis », or « redis-6.3.0 » when the catalogue keeps a release for this PHP branch. */
function pinnedExtension(pack: Pack, branch: string, ext: string): string {
  const pin = pack.extensions?.pinned?.[ext];
  if (!pin) return ext;
  const [major, minor] = branch.split('.').map(Number) as [number, number];
  const [maxMajor, maxMinor] = pin.up_to.split('.').map(Number) as [number, number];
  return major < maxMajor || (major === maxMajor && minor <= maxMinor) ? `${ext}-${pin.version}` : ext;
}

export function buildArtifacts(
  pack: Pack, plan: PlanLimits, env: { runtime_branch: string; runtime_variant: string; version_policy: string; pinned_patch: string | null; settings: Record<string, unknown>; env_vars: Record<string, string> },
): Artifacts {
  const branch = pack.branches.find((b) => b.branch === env.runtime_branch);
  if (!branch) throw new HttpError(422, t('Version {runtime_branch} missing from the {id} catalogue', { runtime_branch: env.runtime_branch, id: pack.id }));
  const variant = pack.variants[env.runtime_variant];
  if (!variant) throw new HttpError(422, `Variante ${env.runtime_variant} inconnue`);
  const s = effectiveSettings(pack, plan, env.settings);
  const rawPatch = env.version_policy === 'pin' && env.pinned_patch ? env.pinned_patch : branch.latest_patch ?? branch.branch;
  if (!PATCH_RE.test(rawPatch)) throw new HttpError(422, t('Version {rawPatch} refused: format not allowed', { rawPatch }));
  const patch = rawPatch.replace(/\+/g, '_');
  const out: Artifacts = { env: { ...env.env_vars }, dockerfile: '', imageTag: `navirack/${pack.id}:${patch}-${env.runtime_variant}` };
  const tpl = () => readFileSync(join(pack.dir, variant.dockerfile), 'utf8');
  // Only what the site chose is installed: its PHP extensions, its tools, its system packages.
  const exts = pack.id === 'php' ? phpExtensions(pack, s) : [];
  const chosen = chosenTools(pack, s);
  if (exts.length || chosen.tools.length || chosen.packages.length) out.imageTag += `-${choiceHash([exts, chosen.tools, chosen.packages])}`;
  const toolVars = { tools_build: toolLines(pack, s, 'build'), tools_run: toolLines(pack, s, 'run'), tools_all: toolLines(pack, s, 'all') };

  if (pack.id === 'php') {
    const lines = ['; Generated by Navirack — per-environment overrides'];
    // LSPHP builds most extensions in and its packages load the others: listing them again only fills
    // the log with startup warnings, so the OpenLiteSpeed variant gets the directives alone.
    // The official images compile mbstring in, and OPcache too from PHP 8.5: loading them again fails at every start.
    const [major, minor] = branch.branch.split('.').map(Number) as [number, number];
    const builtIn = (e: string) => e === 'mbstring' || (e === 'opcache' && (major > 8 || (major === 8 && minor >= 5)));
    if (env.runtime_variant !== 'ols') for (const e of exts) if (!builtIn(e)) lines.push(e === 'opcache' ? 'zend_extension=opcache' : `extension=${e}`);
    for (const [k, v] of Object.entries(s)) {
      if (!k.startsWith('php.') || k === 'php.extensions' || v == null) continue;
      lines.push(`${k.slice(4)} = ${iniValue(v)}`);
    }
    // PHP's mail() (WordPress wp_mail by default, most PHP apps) goes to the sites' mail gateway through msmtp,
    // with the environment's own SMTP account: nothing to configure in the site.
    const sendmail = sendmailPath(env.env_vars);
    // The fifth argument of mail() (-f sender) would clash with --read-envelope-from: it is replaced by a harmless -i.
    if (sendmail) lines.push(`sendmail_path = "${sendmail}"`, 'mail.force_extra_parameters = "-i"');
    const nodot = branch.branch.replace('.', '');
    out.iniFile = { path: (variant.ini_path ?? '/usr/local/etc/php/conf.d/99-navirack.ini').replace('{{branch_nodot}}', nodot).replace('{{branch}}', branch.branch), content: lines.join('\n') + '\n' };
    out.env.PHP_WORKERS = String(s['runtime.workers']);
  }
  if (pack.id === 'node') {
    const pm = String(s['node.package_manager']);
    const install = String(s['node.install_command'] || { npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile' }[pm]);
    Object.assign(out.env, { NODE_ENV: String(s['node.env']), PORT: String(s['node.port']), NODE_OPTIONS: `--max-old-space-size=${s['node.max_old_space_mb']}` });
    out.dockerfile = renderTemplate(tpl(), {
      ...toolVars, patch, install_command: install, build_command: s['node.build_command'] || 'true', start_command: s['node.start_command'],
      node_env: s['node.env'], port: s['node.port'], max_old_space_mb: s['node.max_old_space_mb'],
    });
    return out;
  }
  if (pack.id === 'python') {
    const port = safeInt(s, 'python.port', 1024, 65535);
    const workers = safeInt(s, 'python.workers', 1, planBounds(plan).workers_max);
    const server = env.runtime_variant === 'uvicorn' ? 'uvicorn' : 'gunicorn';
    const start = safeText(pack, s, 'python.start_command') || `${server} ${safeText(pack, s, 'python.app_module')}`;
    const staticPath = safeText(pack, s, 'python.static_path');
    const collect = s['python.collectstatic'] === true;
    const staticRoot = staticPath ? `/app/${staticPath}` : collect ? '/app/staticfiles' : '';
    const appEnv = safeEnum(pack, s, 'python.env');
    const health = safeText(pack, s, 'python.healthcheck_path');
    Object.assign(out.env, { PORT: String(port), WEB_CONCURRENCY: String(workers), APP_ENV: appEnv, ...(staticRoot ? { STATIC_ROOT: staticRoot } : {}) });
    out.healthcheck = { path: health, port };
    out.dockerfile = renderTemplate(tpl(), {
      ...toolVars, patch, port, workers, app_env: appEnv, healthcheck_path: health, static_root: staticRoot || '""',
      requirements_file: safeText(pack, s, 'python.requirements_file'),
      collectstatic_command: collect ? `STATIC_ROOT=${staticRoot} python manage.py collectstatic --noinput` : 'true',
      cmd_json: execForm(start),
    });
    return out;
  }
  if (pack.id === 'go') {
    const port = safeInt(s, 'go.port', 1024, 65535);
    const cgo = s['go.cgo'] === true;
    const health = safeText(pack, s, 'go.healthcheck_path');
    out.env.PORT = String(port);
    out.healthcheck = { path: health, port };
    out.dockerfile = renderTemplate(tpl(), {
      ...toolVars, patch, port, healthcheck_path: health, cgo_enabled: cgo ? '1' : '0', cgo_setup: cgo ? 'apk add --no-cache build-base' : 'true',
      build_flags: safeText(pack, s, 'go.build_flags'), main_package: safeText(pack, s, 'go.main_package'),
    });
    return out;
  }
  if (pack.id === 'java') {
    const port = safeInt(s, 'java.port', 1024, 65535);
    const heap = safeInt(s, 'java.heap_percent', 25, 85);
    const tool = safeEnum(pack, s, 'java.build_tool');
    const health = safeText(pack, s, 'java.healthcheck_path');
    const toolOptions = `-XX:MaxRAMPercentage=${heap} ${safeText(pack, s, 'java.opts')}`.trim();
    // Build tools copied from their official images when the repository has no wrapper (mvnw, gradlew).
    const tools = [
      ...(tool !== 'gradle' ? ['COPY --from=maven:3.9 /usr/share/maven /usr/share/maven', 'RUN ln -s /usr/share/maven/bin/mvn /usr/local/bin/mvn'] : []),
      ...(tool !== 'maven' ? ['COPY --from=gradle:9 /opt/gradle /opt/gradle', 'RUN ln -s /opt/gradle/bin/gradle /usr/local/bin/gradle'] : []),
    ];
    Object.assign(out.env, { PORT: String(port), JAVA_TOOL_OPTIONS: toolOptions, ...(env.runtime_variant === 'spring-boot' ? { SERVER_PORT: String(port) } : {}) });
    out.healthcheck = { path: health, port };
    out.dockerfile = renderTemplate(tpl(), {
      ...toolVars, patch, port, healthcheck_path: health, build_tool: tool, build_tools: tools.join('\n'),
      gradle_task: env.runtime_variant === 'spring-boot' ? 'bootJar' : 'assemble',
      jar_path: safeText(pack, s, 'java.jar_path') || '""', java_tool_options: toolOptions,
    });
    return out;
  }
  if (pack.id === 'static') out.files = [{ path: 'navirack/nginx.conf', content: STATIC_NGINX_CONF }];
  const vars: Record<string, unknown> = {
    ...toolVars, patch, branch: branch.branch, branch_nodot: branch.branch.replace('.', ''), ols_version: '1.8.5',
    php_extensions_install: exts.length
      ? `COPY --from=ghcr.io/mlocati/php-extension-installer /usr/bin/install-php-extensions /usr/local/bin/\nRUN install-php-extensions ${exts.map((e) => pinnedExtension(pack, branch.branch, e)).join(' ')} \\\n    && for e in ${exts.join(' ')}; do rm -f /usr/local/etc/php/conf.d/docker-php-ext-$e.ini; done`
      : '# No PHP extension enabled beyond those built into PHP',
    lsphp_packages: lsphpPackages(branch.branch.replace('.', ''), exts),
  };
  if (pack.id === 'php') {
    // Public folder (Laravel, Symfony: public/): the rest of the code is never served.
    const docroot = safeText(pack, s, 'web.document_root').replace(/\/+$/, '');
    vars.document_root = docroot ? `/var/www/html/${docroot}` : '/var/www/html';
    vars.port = Number(out.env.PORT) || pack.contract?.default_port || 8080;
    const bounds = planBounds(plan);
    vars.workers = Math.min(Math.max(2, Math.floor(Number(s['runtime.workers'])) || bounds.php_workers), bounds.php_workers_max);
    // Apache also spends processes on images and scripts: two and a half times as many.
    vars.apache_workers = Math.ceil(vars.workers as number * 2.5);
    vars.spare_workers = Math.max(3, Math.ceil(vars.workers as number / 4));
    // PHP-FPM refuses to start with more spare processes than processes.
    vars.fpm_spare_workers = Math.min(vars.workers as number, vars.spare_workers as number);
    // nginx: one worker per processor of the plan ("auto" counts those of the whole server).
    vars.nginx_workers = Math.max(1, Math.ceil(Number(plan.cpu_limit)));
    // OpenLiteSpeed reads no environment variable in its configuration: port, document root and PHP
    // workers are written into its own files, shipped in the build context.
    if (env.runtime_variant === 'ols') {
      out.files = [...(out.files ?? []), ...['httpd_config.conf', 'vhconf.conf', 'watch-htaccess.sh'].map((f) => ({
        path: `navirack/ols/${f}`, content: renderTemplate(readFileSync(join(pack.dir, 'images/ols', f), 'utf8'), vars),
      }))];
    }
    // nginx + PHP-FPM: nginx configuration, FPM pool and the start script that runs both.
    if (env.runtime_variant === 'fpm') {
      out.files = [...(out.files ?? []), ...['nginx.conf', 'zz-navirack.conf', 'start.sh'].map((f) => ({
        path: `navirack/fpm/${f}`, content: renderTemplate(readFileSync(join(pack.dir, 'images/fpm', f), 'utf8'), vars),
      }))];
    }
    // Before every script: the visitor's address behind Cloudflare, and the page cache of WordPress when it is on. The
    // scripts and the line that loads them go into the image together: a site never looks for a file it does not have.
    const iniDir = env.runtime_variant === 'ols' ? `/usr/local/lsws/lsphp${vars.branch_nodot}/etc/php/${branch.branch}/mods-available` : '/usr/local/etc/php/conf.d';
    const cache = s['wordpress.page_cache'] === true ? `navirack.page_cache_minutes = ${safeInt(s, 'wordpress.page_cache_minutes', 1, 600)}\\n` : '';
    vars.prepend = `RUN printf 'auto_prepend_file = /usr/local/navirack/prepend/prepend.php\\n${cache}' > ${iniDir}/98-navirack-prepend.ini`;
    const prepend = ['prepend.php', ...(cache ? ['page-cache.php'] : [])].map((f) => ({ path: `navirack/prepend/${f}`, content: readFileSync(join(pack.dir, 'images/prepend', f), 'utf8') }));
    out.files = [...(out.files ?? []), ...prepend];
  }
  out.dockerfile = renderTemplate(readFileSync(join(pack.dir, variant.dockerfile), 'utf8'), vars);
  return out;
}
