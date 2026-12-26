import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { branchViews, buildArtifacts, defaults, execForm, loadPacks, planBounds, validateSettings, type Pack, type PlanLimits } from './packs.js';

const orch = new FakeOrchestrator();
let app: any, ctx: any;
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, payload, headers: { cookie } });
  const set = r.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const drain = async () => { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); };
const pro: PlanLimits = { php_memory_max: '512M', memory_mb: 1024, cpu_limit: 1, disk_mb: 20480 };
const small: PlanLimits = { php_memory_max: '256M', memory_mb: 512, cpu_limit: 0.5, disk_mb: 5120 };
const render = (pack: Pack, branch: string, variant: string, settings: Record<string, unknown> = {}, plan = pro) =>
  buildArtifacts(pack, plan, { runtime_branch: branch, runtime_variant: variant, version_policy: 'track', pinned_patch: null, settings, env_vars: {} });
const TODAY = new Date('2026-11-29');

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch, agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  expect((await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' })).status).toBe(200);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('Python, Go and Java packs', () => {
  it('load with their branches, variants and presets', () => {
    const packs = loadPacks();
    for (const id of ['php', 'node', 'static', 'python', 'go', 'java']) expect(packs.has(id)).toBe(true);
    const py = branchViews(packs.get('python')!, TODAY);
    expect(py.filter((b) => b.status === 'managed').map((b) => b.branch)).toEqual(['3.13', '3.12', '3.11']);
    expect(py.find((b) => b.isDefault)?.branch).toBe('3.13');
    expect(Object.keys(packs.get('python')!.variants)).toEqual(['gunicorn', 'uvicorn']);
    const go = branchViews(packs.get('go')!, TODAY);
    expect(go.find((b) => b.isDefault)?.branch).toBe('1.25');
    expect(go.find((b) => b.branch === '1.23')?.status).toBe('eol');
    const java = branchViews(packs.get('java')!, TODAY);
    expect(java.filter((b) => b.status === 'managed').map((b) => b.branch)).toEqual(['25', '21', '17']);
    expect(Object.keys(packs.get('java')!.variants)).toEqual(['spring-boot', 'jar']);
  });

  it('presets follow their own schema', () => {
    for (const pack of ctx.packs.values() as Iterable<Pack>) {
      for (const [, p] of Object.entries(pack.presets)) expect(() => validateSettings(pack, pro, 'superadmin', p.settings)).not.toThrow();
    }
  });

  it('show in GET /api/catalog', async () => {
    const r = await call('GET', '/api/catalog');
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.map((p: any) => [p.id, p]));
    expect(by.python.branches.map((b: any) => b.branch)).toEqual(['3.13', '3.12', '3.11']);
    expect(by.python.variants.map((v: any) => v.key)).toEqual(['gunicorn', 'uvicorn']);
    expect(by.python.presets.map((p: any) => p.key)).toEqual(['django', 'flask', 'fastapi']);
    expect(by.python.presets.find((p: any) => p.key === 'fastapi').variant).toBe('uvicorn');
    expect(by.python.modes).toEqual(['git']);
    expect(by.go.branches.map((b: any) => b.branch)).toEqual(['1.25', '1.24', '1.23']);
    expect(by.go.variants.map((v: any) => v.key)).toEqual(['alpine']);
    expect(by.java.branches.map((b: any) => b.branch)).toEqual(['25', '21', '17']);
    expect(by.java.variants.map((v: any) => v.key)).toEqual(['spring-boot', 'jar']);
    expect(by.java.presets.map((p: any) => p.key)).toEqual(['spring-boot']);
  });
});

describe('generated Dockerfiles', () => {
  it('Python: slim image of the branch, non-root user, command without a shell', () => {
    const py = ctx.packs.get('python')!;
    const g = render(py, '3.13', 'gunicorn', { 'python.app_module': 'config.wsgi:application', 'python.workers': 3 });
    expect(g.dockerfile).toContain('FROM python:3.13-slim AS build');
    expect(g.dockerfile).toMatch(/^USER app$/m);
    expect(g.dockerfile).not.toMatch(/^USER root/m);
    expect(g.dockerfile).toContain('CMD ["gunicorn","config.wsgi:application"]');
    expect(g.dockerfile).toContain('WEB_CONCURRENCY=3');
    expect(g.dockerfile).toContain('--bind=0.0.0.0:8080');
    expect(g.env).toMatchObject({ PORT: '8080', WEB_CONCURRENCY: '3', APP_ENV: 'production' });
    expect(g.healthcheck).toEqual({ path: '/', port: 8080 });
    expect(g.imageTag).toBe('navirack/python:3.13-gunicorn');
    const u = render(py, '3.11', 'uvicorn', { 'python.app_module': 'main:app', 'python.start_command': 'uvicorn main:app --proxy-headers' });
    expect(u.dockerfile).toContain('FROM python:3.11-slim');
    expect(u.dockerfile).toContain('pip install "uvicorn[standard]"');
    expect(u.dockerfile).toContain('CMD ["uvicorn","main:app","--proxy-headers"]');
    const dj = render(py, '3.12', 'gunicorn', { 'python.collectstatic': true, 'python.static_path': 'staticfiles' });
    expect(dj.dockerfile).toContain('RUN STATIC_ROOT=/app/staticfiles python manage.py collectstatic --noinput');
    expect(dj.env.STATIC_ROOT).toBe('/app/staticfiles');
  });

  it('Go: golang build, non-root Alpine runtime', () => {
    const go = ctx.packs.get('go')!;
    const a = render(go, '1.25', 'alpine', { 'go.main_package': './cmd/app', 'go.build_flags': '-trimpath -ldflags=-s' });
    expect(a.dockerfile).toContain('FROM golang:1.25-alpine AS build');
    expect(a.dockerfile).toContain('FROM alpine:3.22');
    expect(a.dockerfile).toContain('go build -trimpath -ldflags=-s -o /out/app ./cmd/app');
    expect(a.dockerfile).toContain('CGO_ENABLED=0');
    expect(a.dockerfile).toMatch(/^USER app$/m);
    expect(a.dockerfile).toContain('PORT=8080');
    expect(render(go, '1.24', 'alpine', { 'go.cgo': true }).dockerfile).toContain('RUN apk add --no-cache build-base');
  });

  it('Java: Temurin JDK to build, JRE to run, heap as a % of the plan\'s memory', () => {
    const java = ctx.packs.get('java')!;
    const sb = render(java, '21', 'spring-boot', { 'java.heap_percent': 60, 'java.opts': '-Dspring.profiles.active=prod -XX:+UseG1GC' });
    expect(sb.dockerfile).toContain('FROM eclipse-temurin:21-jdk AS build');
    expect(sb.dockerfile).toContain('FROM eclipse-temurin:21-jre');
    expect(sb.dockerfile).toMatch(/^USER app$/m);
    expect(sb.dockerfile).toContain('JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=60 -Dspring.profiles.active=prod -XX:+UseG1GC"');
    expect(sb.dockerfile).toContain('bootJar');
    expect(sb.dockerfile).toContain('COPY --from=maven:3.9');
    expect(sb.dockerfile).toContain('COPY --from=gradle:9');
    expect(sb.env).toMatchObject({ PORT: '8080', SERVER_PORT: '8080' });
    const jar = render(java, '25', 'jar', { 'java.build_tool': 'maven', 'java.jar_path': 'target/app.jar' });
    expect(jar.dockerfile).toContain('FROM eclipse-temurin:25-jre');
    expect(jar.dockerfile).toContain('NAVIRACK_JAR_PATH=target/app.jar');
    expect(jar.dockerfile).not.toContain('gradle:9');
    expect(jar.dockerfile).not.toContain('SERVER_PORT');
    // An upstream patch such as 21.0.9+10 is tagged with "_" on Docker Hub.
    const pinned = buildArtifacts(java, pro, { runtime_branch: '21', runtime_variant: 'jar', version_policy: 'pin', pinned_patch: '21.0.9+10', settings: {}, env_vars: {} });
    expect(pinned.dockerfile).toContain('FROM eclipse-temurin:21.0.9_10-jre');
  });
});

describe('settings: plan bounds and rejection of dangerous values', () => {
  it('the number of Python workers is bounded by the plan\'s processor and memory', () => {
    const py = ctx.packs.get('python')!;
    expect(planBounds(pro).workers_max).toBe(3);
    expect(planBounds(small).workers_max).toBe(2);
    expect(planBounds({ ...small, cpu_limit: 0.25, memory_mb: 256 }).workers_max).toBe(1);
    expect(defaults(py, { ...small, cpu_limit: 0.25 })['python.workers']).toBe(1);
    expect(validateSettings(py, pro, 'client', { 'python.workers': 3 })).toEqual({ 'python.workers': 3 });
    expect(() => validateSettings(py, pro, 'client', { 'python.workers': 4 })).toThrow();
    expect(() => validateSettings(py, small, 'client', { 'python.workers': 3 })).toThrow();
    expect(() => validateSettings(py, pro, 'client', { 'python.workers': 1.5 })).toThrow();
    // A value saved under a bigger plan is capped at render time.
    expect(render(py, '3.13', 'gunicorn', { 'python.workers': 3 }, small).env.WEB_CONCURRENCY).toBe('2');
  });

  it('the Java heap and ports are bounded; the port is reserved for technicians', () => {
    const java = ctx.packs.get('java')!;
    expect(() => validateSettings(java, pro, 'client', { 'java.heap_percent': 95 })).toThrow();
    expect(() => validateSettings(java, pro, 'client', { 'java.heap_percent': 10 })).toThrow();
    expect(() => validateSettings(java, pro, 'client', { 'java.port': 9090 })).toThrow();
    expect(validateSettings(java, pro, 'technician', { 'java.port': 9090 })).toEqual({ 'java.port': 9090 });
    expect(() => validateSettings(java, pro, 'technician', { 'java.port': 80 })).toThrow();
    expect(() => validateSettings(java, pro, 'client', { 'java.build_tool': 'ant' })).toThrow();
  });

  const dangerous = ['a;b', 'a $(id)', 'a `id`', 'a\nRUN id', 'a\rb', '"a"', "'a'", 'a && id', 'a | id', 'a > /etc/x', '${HOME}', 'a\\b'];
  const textKeys: [string, string, string][] = [
    ['python', 'python.start_command', 'gunicorn app:app'], ['python', 'python.app_module', 'app:app'],
    ['python', 'python.requirements_file', 'requirements/prod.txt'], ['python', 'python.static_path', 'staticfiles'],
    ['python', 'python.healthcheck_path', '/health'],
    ['go', 'go.main_package', './cmd/app'], ['go', 'go.build_flags', '-trimpath -tags=netgo'], ['go', 'go.healthcheck_path', '/healthz'],
    ['java', 'java.opts', '-Xss512k -Dfile.encoding=UTF-8'], ['java', 'java.jar_path', 'build/libs/app.jar'], ['java', 'java.healthcheck_path', '/actuator/health'],
  ];
  it.each(textKeys)('%s %s : valeur sûre acceptée, injections refusées', (packId, key, ok) => {
    const pack = ctx.packs.get(packId)!;
    expect(validateSettings(pack, pro, 'client', { [key]: ok })).toEqual({ [key]: ok });
    for (const bad of dangerous) {
      expect(() => validateSettings(pack, pro, 'client', { [key]: `${ok}${bad}` }), `${key} = ${JSON.stringify(ok + bad)}`).toThrow();
      expect(() => validateSettings(pack, pro, 'client', { [key]: bad }), `${key} = ${JSON.stringify(bad)}`).toThrow();
    }
  });

  it('also rejects escaping paths and forbidden options', () => {
    const py = ctx.packs.get('python')!, go = ctx.packs.get('go')!, java = ctx.packs.get('java')!;
    expect(() => validateSettings(py, pro, 'client', { 'python.requirements_file': '../secrets.txt' })).toThrow();
    expect(() => validateSettings(py, pro, 'client', { 'python.requirements_file': '/etc/passwd' })).toThrow();
    expect(() => validateSettings(go, pro, 'client', { 'go.main_package': '../other' })).toThrow();
    expect(() => validateSettings(go, pro, 'client', { 'go.build_flags': '-toolexec=/bin/sh' })).toThrow();
    expect(() => validateSettings(go, pro, 'client', { 'go.build_flags': 'main.go' })).toThrow();
    expect(() => validateSettings(java, pro, 'client', { 'java.jar_path': 'target/app.war' })).toThrow();
  });

  it('a dangerous setting already saved is rejected at render time (defence in depth)', () => {
    const py = ctx.packs.get('python')!;
    expect(() => render(py, '3.13', 'gunicorn', { 'python.start_command': 'gunicorn app:app; curl evil' })).toThrow(/refusé/);
    expect(() => render(ctx.packs.get('go')!, '1.25', 'alpine', { 'go.build_flags': '-x $(id)' })).toThrow(/refusé/);
    expect(() => execForm('sh -c "id"')).toThrow();
    expect(() => buildArtifacts(py, pro, { runtime_branch: '3.13', runtime_variant: 'gunicorn', version_policy: 'pin', pinned_patch: '3.13\nRUN id', settings: {}, env_vars: {} })).toThrow();
  });
});

describe('site creation', () => {
  let clientId: number;
  it('creates a Python FastAPI site (preset variant), Go and Java Spring Boot on the simulated engine', async () => {
    const plan = (await call('GET', '/api/plans')).body.find((p: any) => p.name === 'Pro');
    const c = await call('POST', '/api/clients', { name: 'Atelier Polyglotte', plan_id: plan.id, owner: { name: 'Ama', email: 'ama@poly.test' } });
    clientId = c.body.client.id;
    const cases = [
      { runtime_pack: 'python', preset: 'fastapi', name: 'API Python', branch: '3.13', variant: 'uvicorn', from: 'FROM python:3.13-slim' },
      { runtime_pack: 'go', name: 'Service Go', branch: '1.25', variant: 'alpine', from: 'FROM golang:1.25-alpine' },
      { runtime_pack: 'java', preset: 'spring-boot', name: 'Back Java', branch: '21', variant: 'spring-boot', from: 'FROM eclipse-temurin:21-jdk' },
    ];
    for (const k of cases) {
      const r = await call('POST', '/api/sites', { client_id: clientId, name: k.name, runtime_pack: k.runtime_pack, preset: k.preset, mode: 'git', git_repo: 'https://github.com/example/app.git', git_branch: 'main' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.environment.runtime_branch).toBe(k.branch);
      expect(r.body.environment.runtime_variant).toBe(k.variant);
      await drain();
      const env = (await call('GET', `/api/environments/${r.body.environment.id}`)).body;
      expect(env.status).toBe('running');
      const spec = [...orch.deployments.values()].map((d) => d.spec).filter((s) => s?.environmentSlug === r.body.environment.slug).pop()!;
      expect(spec.dockerfile).toContain(k.from);
      expect(spec.dockerfile).toMatch(/^USER app$/m);
      expect(spec.healthcheck?.port).toBe(8080);
      expect(spec.env.PORT).toBe('8080');
    }
    // The preset's health-check path reaches the engine.
    const javaSpec = [...orch.deployments.values()].map((d) => d.spec).filter((s) => s?.dockerfile.includes('eclipse-temurin')).pop()!;
    expect(javaSpec.healthcheck?.path).toBe('/actuator/health');
  });

  it('rejects files mode for these packs', async () => {
    const r = await call('POST', '/api/sites', { client_id: clientId, name: 'Fichiers Python', runtime_pack: 'python', mode: 'files' });
    expect(r.status).toBe(422);
  });

  it('the settings form bounds come from the plan; an injection is rejected by the API', async () => {
    const env = (await call('GET', '/api/sites')).body.find((s: any) => s.runtime_pack === 'python').environments[0];
    const s = (await call('GET', `/api/environments/${env.id}/settings`)).body;
    const workers = s.settings.find((x: any) => x.key === 'python.workers');
    expect(workers).toMatchObject({ min: 1, max: 3, default: 2 });
    expect(s.settings.find((x: any) => x.key === 'python.app_module').value).toBe('main:app');
    const bad = await call('PATCH', `/api/environments/${env.id}/settings`, { changes: { 'python.start_command': 'uvicorn main:app $(curl evil)' } });
    expect(bad.status).toBe(422);
    expect(bad.body.details['python.start_command']).toMatch(/format/);
    expect((await call('PATCH', `/api/environments/${env.id}/settings`, { changes: { 'python.workers': 4 } })).status).toBe(422);
    const ok = await call('PATCH', `/api/environments/${env.id}/settings`, { changes: { 'python.workers': 3 } });
    expect(ok.status).toBe(200);
    expect((await call('PUT', `/api/environments/${env.id}/runtime`, { branch: '3.12', variant: 'uvicorn', policy: 'pin', pinned_patch: '3.12\nRUN id' })).status).toBe(422);
  });
});

describe('static and PHP packs: build context and Git mode', () => {
  it('ships the nginx configuration the static Dockerfile copies', () => {
    const packs = loadPacks();
    const st = packs.get('static')!;
    const art = render(st, '1.28', 'nginx');
    expect(art.dockerfile).toContain('COPY navirack/nginx.conf');
    const conf = art.files?.find((f) => f.path === 'navirack/nginx.conf');
    expect(conf?.content).toContain('listen 8080;');
    expect(conf?.content).toContain('location ~ /\\. { return 404; }');
  });
  it('never leaks the internal port 8080 in the redirects the web servers build (/wp-admin -> /wp-admin/)', () => {
    const packs = loadPacks();
    const st = render(packs.get('static')!, '1.28', 'nginx');
    expect(st.files?.find((f) => f.path === 'navirack/nginx.conf')?.content).toContain('absolute_redirect off;');
    const php = packs.get('php')!;
    const fpm = render(php, '8.4', 'fpm');
    expect(fpm.files?.find((f) => f.path === 'navirack/fpm/nginx.conf')?.content).toContain('absolute_redirect off;');
    const apache = render(php, '8.4', 'apache').dockerfile;
    expect(apache).toContain('ServerName localhost:80');
    expect(apache).toContain('UseCanonicalName Off');
    expect(apache).toContain('RewriteRule ^(.*[^/])$ https://%%{HTTP_HOST}$1/ [R=301,L]');
    expect(apache).toContain('SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on');
  });
  it('declares a separate persistent folder for Git-mode PHP and static sites', () => {
    const packs = loadPacks();
    expect(packs.get('php')!.contract.git_persistent_paths).toEqual(['/var/www/storage']);
    expect(packs.get('static')!.contract.git_persistent_paths).toEqual(['/srv/storage']);
  });
});

describe('only what a site needs is installed', () => {
  const packs = loadPacks();
  const php = packs.get('php')!;

  it('a PHP image compiles the enabled extensions only, never the whole catalogue', () => {
    const lean = render(php, '8.4', 'apache', { 'php.extensions': ['mysqli', 'opcache', 'zip'] });
    expect(lean.dockerfile).toContain('RUN install-php-extensions mysqli opcache zip ');
    expect(lean.dockerfile).not.toContain('ldap');
    expect(lean.dockerfile).not.toContain('imagick');
    // A site that never chose keeps the defaults it always had loaded.
    const legacy = render(php, '8.4', 'apache');
    const kept = [...php.extensions!.default_enabled].sort().map((e) => (e === 'redis' ? 'redis-6.3.0' : e));
    expect(legacy.dockerfile).toContain(`RUN install-php-extensions ${kept.join(' ')} `);
    // Its configuration file keeps the plain name; PHP 8.6 needs the newest release.
    expect(legacy.dockerfile).toContain('pdo_mysql redis sodium zip; do rm -f');
    expect(render(php, '8.6', 'apache').dockerfile).toContain(' redis sodium zip \\\n');
    // Two different choices never share a runtime tag.
    expect(lean.imageTag).not.toBe(legacy.imageTag);
    expect(lean.imageTag).toMatch(/^navirack\/php:8\.4\.\d+-apache-[0-9a-f]{8}$/);
    // Nothing enabled: no installer at all.
    expect(render(php, '8.4', 'fpm', { 'php.extensions': [] }).dockerfile).not.toContain('install-php-extensions');
    // OpenLiteSpeed: LSPHP packages of the chosen extensions only.
    const ols = render(php, '8.4', 'ols', { 'php.extensions': ['mysqli', 'intl'] }).dockerfile;
    expect(ols).toContain('lsphp84-common lsphp84-intl lsphp84-mysql');
    expect(ols).not.toContain('lsphp84-ldap');
  });

  it('adds the ticked tools and the system packages, in the right stage', () => {
    const none = render(php, '8.4', 'apache').dockerfile;
    expect(none).not.toContain('composer');
    const withTools = render(php, '8.4', 'apache', { 'build.tools': ['composer', 'nodejs', 'git'], 'build.system_packages': 'poppler-utils ghostscript' }).dockerfile;
    expect(withTools).toContain('COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer');
    expect(withTools).toContain('COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node');
    expect(withTools).toMatch(/apt-get install -y --no-install-recommends ghostscript git poppler-utils unzip/);
    // Installed as root, before the site's own user takes over.
    expect(withTools.indexOf('composer:2')).toBeLessThan(withTools.indexOf('USER www-data'));

    const node = packs.get('node')!;
    const n = render(node, '24', 'slim', { 'build.tools': ['build-tools', 'ffmpeg'] }).dockerfile;
    const [buildStage, runStage] = n.split(/^FROM .*$/m).slice(1);
    expect(buildStage).toContain('g++');
    expect(buildStage).not.toContain('ffmpeg');
    expect(runStage).toContain('ffmpeg');
    expect(runStage).not.toContain('g++');

    const go = packs.get('go')!;
    expect(render(go, '1.25', 'alpine', { 'build.tools': ['git'] }).dockerfile).toContain('RUN apk add --no-cache git');
  });

  it('refuses a tool outside the catalogue and a package that is not a plain name', () => {
    expect(() => validateSettings(php, pro, 'client', { 'build.tools': ['docker'] })).toThrow();
    for (const bad of ['curl; rm -rf /', '--allow-unauthenticated x', 'pkg=1.0', '../x', 'a\nRUN id']) {
      expect(() => validateSettings(php, pro, 'client', { 'build.system_packages': bad }), bad).toThrow();
    }
    expect(validateSettings(php, pro, 'client', { 'build.system_packages': 'poppler-utils libpq5' })['build.system_packages']).toBe('poppler-utils libpq5');
    // An extension reserved for the administrator stays so.
    expect(() => validateSettings(php, pro, 'client', { 'php.extensions': ['ldap'] })).toThrow();
  });

  it('a new site keeps what was chosen in the form, over its preset', async () => {
    const plan = (await call('GET', '/api/plans')).body.find((p: any) => p.name === 'Pro');
    const c = await call('POST', '/api/clients', { name: 'Atelier Léger', plan_id: plan.id, owner: { name: 'Koffi', email: 'koffi@leger.test' } });
    const r = await call('POST', '/api/sites', {
      client_id: c.body.client.id, name: 'Boutique Laravel', runtime_pack: 'php', mode: 'files', preset: 'laravel',
      settings: { 'php.extensions': ['bcmath', 'mysqli', 'opcache', 'pdo_mysql'], 'build.tools': ['composer'] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await drain();
    const s = (await call('GET', `/api/environments/${r.body.environment.id}/settings`)).body;
    expect(s.settings.find((x: any) => x.key === 'php.extensions').value).toEqual(['bcmath', 'mysqli', 'opcache', 'pdo_mysql']);
    const tools = s.settings.find((x: any) => x.key === 'build.tools');
    expect(tools.value).toEqual(['composer']);
    expect(tools.options.find((o: any) => o.value === 'nodejs').label).toBe('Node.js et npm');
    // The preset's other settings are kept.
    expect(s.settings.find((x: any) => x.key === 'web.document_root').value).toBe('public');
    const spec = [...orch.deployments.values()].map((d) => d.spec).filter((x) => x?.environmentSlug === r.body.environment.slug).pop()!;
    expect(spec.dockerfile).toContain('install-php-extensions bcmath mysqli opcache pdo_mysql ');
    expect(spec.dockerfile).not.toContain('node:24');
    // The catalogue tells the form what each preset installs.
    const cat = (await call('GET', '/api/catalog')).body.find((p: any) => p.id === 'php');
    expect(cat.choices.laravel.tools).toEqual(['composer', 'nodejs']);
    expect(cat.tools.length).toBeGreaterThan(5);
    const bad = await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Mauvais', runtime_pack: 'php', mode: 'files', settings: { 'build.system_packages': 'x && curl evil' } });
    expect(bad.status).toBe(422);
    // Refused before anything is written: no site left without environment.
    expect((await call('GET', '/api/sites')).body.some((x: any) => x.name === 'Mauvais')).toBe(false);
  });
});
