import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { HttpError } from './lib/core.js';

// ---------- types ----------
export type Level = 'client' | 'technician' | 'admin';
export interface SettingDef {
  key: string; label: string; help?: string;
  type: 'size' | 'number' | 'boolean' | 'enum' | 'text' | 'multi';
  default: unknown; min?: unknown; max?: unknown; values?: unknown;
  group: string; level: Level; apply: 'reload' | 'restart' | 'redeploy'; target: string;
}
export interface BranchDef { branch: string; latest_patch?: string | null; released_at?: string; eol_at?: string; lts?: boolean; default?: boolean; candidate?: boolean }
export interface Pack {
  id: string; name: string; tier: 'managed' | 'standard' | 'generic';
  upstream: { eol_product: string; image: string };
  policy: { keep_branches: number; only_lts: boolean };
  branches: BranchDef[];
  variants: Record<string, { label: string; dockerfile: string; default?: boolean; ini_path?: string }>;
  modes: ('files' | 'git')[];
  contract: { port_env: string; default_port: number; user: string; persistent_paths: string[]; stop_signal: string; healthcheck: { path: string; expect: number[] } };
  detect: { files: string[]; version_from?: string[] };
  ecosystem: string;
  extensions?: { installed: string[]; default_enabled: string[]; admin_only?: string[] };
  presets: Record<string, { label: string; settings: Record<string, unknown> }>;
  schema: { groups: string[]; settings: SettingDef[] };
  dir: string;
}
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

const CONTRACT_KEYS = ['port_env', 'default_port', 'user', 'persistent_paths', 'stop_signal', 'healthcheck'] as const;

/** Validates a pack against the platform contract. Returns a list of problems (empty = valid). */
export function validatePack(p: Partial<Pack>): string[] {
  const errs: string[] = [];
  if (!p.id || !/^[a-z][a-z0-9-]*$/.test(p.id)) errs.push('id invalide');
  if (!p.name) errs.push('name manquant');
  if (!p.branches?.length) errs.push('aucune branche déclarée');
  if (!p.variants || !Object.keys(p.variants).length) errs.push('aucune variante déclarée');
  if (p.variants && !Object.values(p.variants).some((v) => v.default)) errs.push('aucune variante par défaut');
  for (const k of CONTRACT_KEYS) if (p.contract?.[k] === undefined) errs.push(`contrat incomplet : ${k}`);
  if (p.contract && p.contract.user === 'root') errs.push('contrat : le processus ne doit pas tourner en root');
  if (!p.modes?.length) errs.push('modes manquants');
  const keys = new Set<string>();
  for (const s of p.schema?.settings ?? []) {
    if (keys.has(s.key)) errs.push(`paramètre en double : ${s.key}`);
    keys.add(s.key);
    if (!['client', 'technician', 'admin'].includes(s.level)) errs.push(`niveau invalide : ${s.key}`);
  }
  for (const [name, v] of Object.entries(p.variants ?? {})) {
    if (p.dir && !existsSync(join(p.dir, v.dockerfile))) errs.push(`modèle introuvable pour la variante ${name}`);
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
    if (!released(b)) status = 'candidate';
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

function resolveRef(v: unknown, pack: Pack, plan: PlanLimits): unknown {
  if (typeof v !== 'string' || !v.startsWith('@')) return v;
  const [scope, ...path] = v.slice(1).split('.');
  let cur: any = scope === 'plan' ? plan : scope === 'pack' ? pack : undefined;
  for (const k of path) cur = cur?.[k];
  return cur;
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
    if (!def) { errors[key] = 'paramètre inconnu'; continue; }
    if (!levelAllows(role, def.level)) { errors[key] = 'réservé à un niveau supérieur'; continue; }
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
    errors['php.post_max_size'] = 'doit être supérieure ou égale à la taille maximale d\'un fichier';
  }
  if (Object.keys(errors).length) throw new HttpError(422, 'Paramètres invalides', errors);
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
      if (!Number.isFinite(n)) throw new Error('nombre attendu');
      if (min != null && n < Number(min)) throw new Error(`minimum ${min}`);
      if (max != null && n > Number(max)) throw new Error(`maximum ${max}`);
      return n;
    }
    case 'boolean':
      if (typeof raw !== 'boolean') throw new Error('vrai ou faux attendu');
      return raw;
    case 'enum': {
      const values = resolveRef(def.values, pack, plan) as unknown[];
      if (!values.includes(raw)) throw new Error('valeur non autorisée');
      return raw;
    }
    case 'multi': {
      if (!Array.isArray(raw)) throw new Error('liste attendue');
      const values = resolveRef(def.values, pack, plan) as string[];
      const adminOnly = pack.extensions?.admin_only ?? [];
      for (const v of raw) {
        if (!values.includes(v)) throw new Error(`« ${v} » n'est pas disponible dans l'image (demander au catalogue)`);
        if (role !== 'superadmin' && adminOnly.includes(v)) throw new Error(`« ${v} » est réservée à l'administrateur`);
      }
      return [...new Set(raw)].sort();
    }
    case 'text': {
      const s = String(raw);
      if (s.length > 500 || /[\n\r\0]/.test(s)) throw new Error('texte invalide');
      return s;
    }
  }
}

// ---------- artifacts generated for an environment ----------
export function renderTemplate(tpl: string, vars: Record<string, unknown>): string {
  return tpl.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => {
    if (!(k in vars)) throw new Error(`variable de modèle manquante : ${k}`);
    return String(vars[k]);
  });
}

function iniValue(v: unknown): string {
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  return /^[A-Za-z0-9_.\/-]+$/.test(s) ? s : `"${s.replace(/"/g, '')}"`;
}

export interface Artifacts { iniFile?: { path: string; content: string }; env: Record<string, string>; dockerfile: string; imageTag: string }

export function buildArtifacts(
  pack: Pack, plan: PlanLimits, env: { runtime_branch: string; runtime_variant: string; version_policy: string; pinned_patch: string | null; settings: Record<string, unknown>; env_vars: Record<string, string> },
): Artifacts {
  const branch = pack.branches.find((b) => b.branch === env.runtime_branch);
  if (!branch) throw new HttpError(422, `Version ${env.runtime_branch} absente du catalogue ${pack.id}`);
  const variant = pack.variants[env.runtime_variant];
  if (!variant) throw new HttpError(422, `Variante ${env.runtime_variant} inconnue`);
  const s = effectiveSettings(pack, plan, env.settings);
  const patch = env.version_policy === 'pin' && env.pinned_patch ? env.pinned_patch : branch.latest_patch ?? branch.branch;
  const out: Artifacts = { env: { ...env.env_vars }, dockerfile: '', imageTag: `gsm/${pack.id}:${patch}-${env.runtime_variant}` };

  if (pack.id === 'php') {
    const exts = (s['php.extensions'] as string[]) ?? [];
    const lines = ['; Generated by GSM — per-environment overrides'];
    for (const e of exts) lines.push(e === 'opcache' ? 'zend_extension=opcache' : `extension=${e}`);
    for (const [k, v] of Object.entries(s)) {
      if (!k.startsWith('php.') || k === 'php.extensions' || v == null) continue;
      lines.push(`${k.slice(4)} = ${iniValue(v)}`);
    }
    const nodot = branch.branch.replace('.', '');
    out.iniFile = { path: (variant.ini_path ?? '/usr/local/etc/php/conf.d/99-gsm.ini').replace('{{branch_nodot}}', nodot).replace('{{branch}}', branch.branch), content: lines.join('\n') + '\n' };
    out.env.PHP_WORKERS = String(s['runtime.workers']);
  }
  if (pack.id === 'node') {
    const pm = String(s['node.package_manager']);
    const install = String(s['node.install_command'] || { npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile' }[pm]);
    Object.assign(out.env, { NODE_ENV: String(s['node.env']), PORT: String(s['node.port']), NODE_OPTIONS: `--max-old-space-size=${s['node.max_old_space_mb']}` });
    out.dockerfile = renderTemplate(readFileSync(join(pack.dir, variant.dockerfile), 'utf8'), {
      patch, install_command: install, build_command: s['node.build_command'] || 'true', start_command: s['node.start_command'],
      node_env: s['node.env'], port: s['node.port'], max_old_space_mb: s['node.max_old_space_mb'],
    });
    return out;
  }
  const vars: Record<string, unknown> = {
    patch, branch: branch.branch, branch_nodot: branch.branch.replace('.', ''), ols_version: '1.8.5',
    extensions_installed: (pack.extensions?.installed ?? []).join(' '),
    lsphp_packages: (pack.extensions?.installed ?? []).map((e) => `lsphp${branch.branch.replace('.', '')}-${e}`).join(' '),
  };
  out.dockerfile = renderTemplate(readFileSync(join(pack.dir, variant.dockerfile), 'utf8'), vars);
  return out;
}
