/**
 * Project analysis for AI agents: from the list of a project's files and the content of a few manifest files
 * (package.json, Dockerfile, .env.example…), works out how Navirack can run it: the project's own Dockerfile,
 * a runtime pack (node, php, python, go, java, static), or nothing yet (Docker Compose, unknown stack).
 *
 * Pure function: no I/O, no secret. The agent sends what it sees in the user's folder; the answer only ever
 * proposes, the plan (routes/ai-deploy.ts) re-checks everything before anything runs.
 */
import type { Pack } from '../packs.js';
import { t } from './i18n.js';

export interface ProjectManifest {
  /** Paths relative to the project root, with forward slashes. */
  files: string[];
  /** Content of manifest files only (see MANIFEST_FILES), keyed by path. */
  contents?: Record<string, string>;
}

export interface EnvVarHint { name: string; required: boolean; generate: boolean; example_present: boolean }

export interface ProjectAnalysis {
  kind: 'dockerfile' | 'pack' | 'compose' | 'unknown';
  pack: string | null;
  framework: string | null;
  runtime_branch: string | null;
  runtime_variant: string | null;
  preset: string | null;
  dockerfile_path: string | null;
  port: number | null;
  health_path: string;
  build_command: string | null;
  start_command: string | null;
  env: EnvVarHint[];
  databases: ('postgresql' | 'mysql' | 'redis' | 'mongodb')[];
  warnings: string[];
  confidence: 'high' | 'medium' | 'low';
}

/** Files whose content the agent may send (size-limited); anything else is only listed by path. */
export const MANIFEST_FILES = [
  'package.json', 'Dockerfile', 'dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml',
  '.env.example', '.env.sample', '.env.dist', '.env.template', 'requirements.txt', 'pyproject.toml', 'Pipfile', 'go.mod',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'Procfile', '.nvmrc', '.node-version', '.python-version',
  'runtime.txt', '.java-version',
];
export const MAX_MANIFEST_FILE = 64 * 1024;
export const MAX_MANIFEST_TOTAL = 512 * 1024;
export const MAX_LISTED_FILES = 5000;

/** Variables whose value can be a fresh random secret (the app only needs it to be secret and stable). */
const GENERATED = /^(APP_KEY|APP_SECRET|SECRET_KEY|SECRET_KEY_BASE|SESSION_SECRET|COOKIE_SECRET|JWT_SECRET|NEXTAUTH_SECRET|AUTH_SECRET|DJANGO_SECRET_KEY|ENCRYPTION_KEY)$/;
/** Variables set by Navirack itself (port, database URLs created with the database). */
const PLATFORM = /^(PORT|NODE_ENV|HOST|HOSTNAME)$/;

const DB_HINTS: [ProjectAnalysis['databases'][number], RegExp][] = [
  ['postgresql', /(^|["'\s/])(pg|postgres|psycopg2?(-binary)?|psycopg\[?\w*\]?|asyncpg|@prisma\/client|pgx|lib\/pq|postgresql)(["'\s=<>~@:]|$)|DATABASE_URL=postgres|jdbc:postgresql|POSTGRES_/im],
  ['mysql', /(^|["'\s/])(mysql2?|mysqlclient|pymysql|mariadb|go-sql-driver\/mysql)(["'\s=<>~@:]|$)|DATABASE_URL=mysql|jdbc:mysql|DB_CONNECTION=mysql|MYSQL_/im],
  ['redis', /(^|["'\s/])(redis|ioredis|bullmq|go-redis|predis)(["'\s=<>~@:/]|$)|REDIS_URL/im],
  ['mongodb', /(^|["'\s/])(mongodb|mongoose|pymongo|motor)(["'\s=<>~@:]|$)|MONGO(DB)?_URI/im],
];

const clean = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

export function sanitizeManifest(m: ProjectManifest): { files: string[]; contents: Record<string, string> } {
  const files = [...new Set((m.files ?? []).slice(0, MAX_LISTED_FILES).map((f) => clean(String(f)).slice(0, 300)).filter((f) => f && !f.split('/').includes('..')))];
  const contents: Record<string, string> = {};
  let total = 0;
  for (const [k, v] of Object.entries(m.contents ?? {})) {
    const p = clean(k);
    if (!MANIFEST_FILES.includes(p) || typeof v !== 'string') continue;
    const s = v.slice(0, MAX_MANIFEST_FILE);
    if (total + s.length > MAX_MANIFEST_TOTAL) break;
    total += s.length;
    contents[p] = s;
    if (!files.includes(p)) files.push(p);
  }
  return { files, contents };
}

/** Variable names of a dotenv example file, with whether a non-empty example value is present. */
export function envNames(text: string): { name: string; value: boolean }[] {
  const out: { name: string; value: boolean }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,127})\s*=\s*(.*)$/.exec(line);
    if (m && !out.some((o) => o.name === m[1])) out.push({ name: m[1], value: m[2].replace(/^["']|["']$/g, '').trim() !== '' });
  }
  return out;
}

/** Port the project's Dockerfile exposes (first EXPOSE of the last stage), if any. */
export function dockerfilePort(text: string): number | null {
  const stages = text.split(/^\s*FROM\s/im);
  const last = stages[stages.length - 1] ?? '';
  const m = /^\s*EXPOSE\s+(\d{2,5})/im.exec(last) ?? /^\s*EXPOSE\s+(\d{2,5})/im.exec(text);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function nodeMajor(spec: string | undefined): string | null {
  const m = /(\d{2})/.exec(spec ?? '');
  return m ? m[1] : null;
}

function pickBranch(pack: Pack, wanted: string | null): string | null {
  const def = pack.branches.find((b) => b.default)?.branch ?? pack.branches[0]?.branch ?? null;
  if (!wanted) return def;
  return pack.branches.find((b) => b.branch === wanted)?.branch
    ?? pack.branches.find((b) => b.branch.startsWith(`${wanted}.`))?.branch ?? def;
}

const defaultVariant = (pack: Pack) => Object.entries(pack.variants).find(([, v]) => v.default)?.[0] ?? Object.keys(pack.variants)[0] ?? null;

export function analyzeProject(packs: Map<string, Pack>, input: ProjectManifest): ProjectAnalysis {
  const { files, contents } = sanitizeManifest(input);
  const has = (f: string) => files.includes(f);
  const read = (f: string) => contents[f];
  const warnings: string[] = [];
  const out: ProjectAnalysis = {
    kind: 'unknown', pack: null, framework: null, runtime_branch: null, runtime_variant: null, preset: null, dockerfile_path: null,
    port: null, health_path: '/', build_command: null, start_command: null, env: [], databases: [], warnings, confidence: 'low',
  };

  // Environment variables the app expects, from its example file (values never read beyond "present or not").
  const example = ['.env.example', '.env.sample', '.env.dist', '.env.template'].find((f) => read(f) !== undefined);
  if (example) {
    out.env = envNames(read(example)!).filter((v) => !PLATFORM.test(v.name))
      .map((v) => ({ name: v.name, generate: GENERATED.test(v.name), required: !v.value && !GENERATED.test(v.name), example_present: v.value }));
  } else if (files.some((f) => /^\.env\.(example|sample|dist|template)$/.test(f))) {
    warnings.push(t('An example environment file exists but its content was not sent: send it to list the variables the app needs.'));
  }
  if (files.includes('.env')) warnings.push(t('A .env file is present: never send it. Its secrets are entered by the owner through the panel.'));

  // Databases the code seems to use (dependencies and example variables).
  const haystack = Object.entries(contents).filter(([k]) => !/^(Dockerfile|dockerfile)$/.test(k)).map(([, v]) => v).join('\n');
  for (const [kind, re] of DB_HINTS) if (re.test(haystack)) out.databases.push(kind);

  const dockerfile = ['Dockerfile', 'dockerfile'].find(has);
  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find(has);

  if (dockerfile) {
    out.kind = 'dockerfile';
    out.dockerfile_path = dockerfile;
    const text = read(dockerfile);
    if (text !== undefined) {
      out.port = dockerfilePort(text);
      if (out.port === null) warnings.push(t('The Dockerfile declares no EXPOSE: give the port the application listens on.'));
      out.confidence = out.port ? 'high' : 'medium';
    } else {
      warnings.push(t('Send the content of the Dockerfile to read its port.'));
      out.confidence = 'medium';
    }
    if (compose) warnings.push(t('A Compose file is present: only the Dockerfile is used. Its other services (databases…) are not created yet.'));
  } else if (compose) {
    out.kind = 'compose';
    warnings.push(t('Docker Compose projects without a Dockerfile are not supported yet: add a Dockerfile for the web service.'));
  }

  // Runtime pack: first pack whose detection files are present (order: most specific stacks first).
  const order = ['node', 'python', 'go', 'java', 'php', 'static'];
  const packIds = [...order.filter((id) => packs.has(id)), ...[...packs.keys()].filter((id) => !order.includes(id))];
  const pack = packIds.map((id) => packs.get(id)!).find((p) => (p.detect?.files ?? []).some((f) => has(f)));
  if (pack) {
    out.pack = pack.id;
    out.runtime_variant = defaultVariant(pack);
    let wanted: string | null = null;
    if (pack.id === 'node') {
      let pkg: any = null;
      try { pkg = read('package.json') ? JSON.parse(read('package.json')!) : null; } catch { warnings.push(t('package.json could not be read (invalid JSON).')); }
      wanted = nodeMajor(read('.nvmrc') ?? read('.node-version') ?? pkg?.engines?.node);
      const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
      const scripts = pkg?.scripts ?? {};
      if (deps.next) { out.framework = 'Next.js'; out.preset = pack.presets.nextjs ? 'nextjs' : null; }
      else if (deps.nuxt) out.framework = 'Nuxt';
      else if (deps['@nestjs/core']) out.framework = 'NestJS';
      else if (deps.express) { out.framework = 'Express'; out.preset = pack.presets.express ? 'express' : null; }
      else if (deps.fastify) out.framework = 'Fastify';
      else if (deps.vite && !scripts.start) out.framework = 'Vite (static)';
      out.build_command = scripts.build ? 'npm run build' : null;
      out.start_command = scripts.start ? 'npm run start' : pkg?.main ? `node ${pkg.main}` : null;
      if (pkg && !out.start_command && out.kind !== 'dockerfile') warnings.push(t('package.json has no “start” script: give the start command.'));
      if (out.framework === 'Vite (static)' && out.kind !== 'dockerfile') warnings.push(t('Vite project without a server: build it and deploy the dist folder as a static site.'));
      if (!files.some((f) => /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f))) warnings.push(t('No lock file (package-lock.json…): installs may differ from the developer\'s machine.'));
    } else if (pack.id === 'python') {
      wanted = /(\d\.\d{1,2})/.exec(read('.python-version') ?? read('runtime.txt') ?? '')?.[1] ?? null;
      const deps = `${read('requirements.txt') ?? ''}\n${read('pyproject.toml') ?? ''}\n${read('Pipfile') ?? ''}`.toLowerCase();
      if (has('manage.py') || /\bdjango\b/.test(deps)) out.framework = 'Django';
      else if (/\bfastapi\b/.test(deps)) { out.framework = 'FastAPI'; out.runtime_variant = pack.variants.uvicorn ? 'uvicorn' : out.runtime_variant; }
      else if (/\bflask\b/.test(deps)) out.framework = 'Flask';
    } else if (pack.id === 'php') {
      if (has('wp-config.php') || has('wp-config-sample.php')) out.framework = 'WordPress';
      else if (has('artisan')) out.framework = 'Laravel';
      else if (has('symfony.lock') || has('bin/console')) out.framework = 'Symfony';
    } else if (pack.id === 'go') {
      wanted = /^go\s+(\d+\.\d+)/m.exec(read('go.mod') ?? '')?.[1] ?? null;
    } else if (pack.id === 'java') {
      out.framework = /spring-boot/.test(`${read('pom.xml') ?? ''}${read('build.gradle') ?? ''}${read('build.gradle.kts') ?? ''}`) ? 'Spring Boot' : null;
      if (out.framework && pack.variants['spring-boot']) out.runtime_variant = 'spring-boot';
    }
    out.runtime_branch = pickBranch(pack, wanted);
    if (out.kind === 'unknown') {
      out.kind = 'pack';
      out.port = pack.contract?.default_port ?? null;
      out.confidence = out.framework ? 'high' : 'medium';
    }
  }

  if (out.kind === 'unknown') warnings.push(t('No known technology was recognised: add a Dockerfile to deploy this project.'));
  if (out.databases.length) warnings.push(t('The code seems to use a database ({value}): it is not created automatically yet, create it in the panel.', { value: out.databases.join(', ') }));
  const missing = out.env.filter((v) => v.required).map((v) => v.name);
  if (missing.length) warnings.push(t('Variables to fill in by the owner in the panel, never in the conversation: {value}', { value: missing.slice(0, 20).join(', ') }));
  return out;
}
