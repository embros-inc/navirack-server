import { describe, expect, it } from 'vitest';
import { compareSemver, parseDurationMs, parseSemver, parseSizeBytes, parseTyped, parseTypedLiteral, satisfies, TypedValueError } from './lib/typed.js';
import { checkContract, parseDefinition, resolveOffer, type Offer } from './lib/software.js';

// Messages are checked in French, the panel's default language (NAVIRACK_LOCALE).
describe('typed values', () => {
  it('sizes, durations and versions', () => {
    expect(parseSizeBytes('256M')).toBe(256 * 1024 ** 2);
    expect(parseSizeBytes('620Mi')).toBe(620 * 1024 ** 2);
    expect(parseSizeBytes('2G')).toBe(2 * 1024 ** 3);
    expect(parseSizeBytes('4096')).toBe(4096);
    expect(() => parseSizeBytes('256 MB')).toThrow(TypedValueError);
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('2h')).toBe(7_200_000);
    expect(() => parseDurationMs('soon')).toThrow(/durée attendue/);
    expect(parseSemver('8.4')).toMatchObject({ major: 8, minor: 4, patch: 0, precision: 2 });
    expect(compareSemver(parseSemver('8.4.16'), parseSemver('8.4.2'))).toBeGreaterThan(0);
    expect(compareSemver(parseSemver('1.0.0-rc.1'), parseSemver('1.0.0'))).toBeLessThan(0);
  });

  it('version ranges as package managers read them', () => {
    const cases: [string, string, boolean][] = [
      ['8.4.16', '>=8.2', true], ['8.1.30', '>=8.2', false],
      ['8.4.16', '^8.2', true], ['9.0.0', '^8.2', false], ['0.3.9', '^0.3', true], ['0.4.0', '^0.3', false],
      ['8.4.16', '~8.4', true], ['8.5.0', '~8.4', false], ['8.9.1', '~8', true],
      ['8.4.16', '8.4', true], ['8.4.16', '8.4.x', true], ['8.5.0', '8.4.x', false], ['8.4.16', '8.4.16', true], ['8.4.15', '8.4.16', false],
      ['20.19.5', '>=18 <22', true], ['22.1.0', '>=18 <22', false], ['24.11.0', '^20 || ^24', true], ['21.0.0', '^20 || ^24', false],
      ['3.13.9', '*', true], ['8.4.16', '>= 8.2', true],
    ];
    for (const [v, r, want] of cases) expect(satisfies(v, r), `${v} in ${r}`).toBe(want);
    expect(() => satisfies('8.4', 'about eight')).toThrow(TypedValueError);
  });

  it('every type refuses a wrong value and says what it expected', () => {
    expect(parseTyped('int', '12', { min: 1, max: 64 })).toBe(12);
    expect(() => parseTyped('int', '12.5')).toThrow(/nombre entier/);
    expect(() => parseTyped('int', 100, { max: 64 })).toThrow(/au plus 64/);
    expect(parseTyped('bool', 'true')).toBe(true);
    expect(parseTyped('port', '5432')).toBe(5432);
    expect(() => parseTyped('port', 70000)).toThrow(/port/);
    expect(parseTyped('host_port', 'Gotenberg.svc.internal:3000')).toBe('gotenberg.svc.internal:3000');
    expect(() => parseTyped('host_port', 'http://x:3000')).toThrow(/hôte:port/);
    expect(parseTyped('url', 'postgres://app@db.svc.internal:5432/app')).toBeTruthy();
    expect(() => parseTyped('url', 'javascript:alert(1)')).toThrow(/schéma/);
    expect(() => parseTyped('enum', 'sticky', { values: ['none', 'local'] })).toThrow(/parmi none, local/);
    expect(() => parseTyped('string', 'a b', { pattern: /^[a-z]+$/ })).toThrow();
    expect(parseTypedLiteral('size(256M)')).toEqual({ type: 'size', value: '256M' });
    expect(parseTypedLiteral('int(12)')).toEqual({ type: 'int', value: 12 });
    expect(() => parseTypedLiteral('size(lots)')).toThrow(TypedValueError);
    expect(() => parseTypedLiteral('weird(1)')).toThrow(/type inconnu/);
  });
});

const gotenberg = {
  navirack: 1, kind: 'software', name: 'gotenberg', version: '8.20.1', family: 'service',
  source: { type: 'docker', image: 'gotenberg/gotenberg:8.20.1' }, scope: 'server',
  provides: { pdf: { type: 'http', port: 3000 }, GOTENBERG_URL: { type: 'url', value: 'http://gotenberg.svc.internal:3000' }, version: { type: 'semver', read_by: 'gotenberg --version' } },
  health: { path: '/health' }, limits: { memory: '512M' },
};

describe('software definitions (navirack-software.yaml v1)', () => {
  it('accepts the mock-up example and fills the safe defaults', () => {
    const r = parseDefinition(gotenberg);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.definition.network).toEqual({ outbound: 'none' });
    expect(r.definition.health).toEqual({ path: '/health', expect: [200] });
    expect(r.definition.requires).toEqual({ software: {}, extensions: [] });
  });

  it('accepts typed settings written type(value)', () => {
    const r = parseDefinition({ navirack: 1, kind: 'software', name: 'php', version: '8.4.16', family: 'language', source: { type: 'catalog', pack: 'php' },
      requires: { arch: ['amd64', 'arm64'], disk: '620Mi' }, settings: { memory_limit: 'size(256M)', 'fpm.max_children': 'int(12)' } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.definition.settings).toEqual({ memory_limit: { type: 'size', value: '256M' }, 'fpm.max_children': { type: 'int', value: '12' } });
  });

  it('refuses what would be unsafe or ambiguous, with the path of each problem', () => {
    const bad = (patch: Record<string, unknown>) => { const r = parseDefinition({ ...gotenberg, ...patch }); return r.ok ? [] : r.errors.map((e) => `${e.path}: ${e.message}`); };
    expect(bad({ source: { type: 'binary', url: 'https://example.com/tool.tar.gz' } }).join()).toMatch(/source.sha256/);
    expect(bad({ source: { type: 'binary', url: 'http://example.com/tool', sha256: 'a'.repeat(64) } }).join()).toMatch(/https/);
    expect(bad({ source: { type: 'docker', image: 'Gotenberg; rm -rf /' } }).join()).toMatch(/référence d'image/);
    expect(bad({ source: { type: 'git', repo: 'https://github.com/a/b', dockerfile: '../../etc/passwd' } }).join()).toMatch(/intérieur du dépôt/);
    expect(bad({ name: 'Gotenberg PDF' }).join()).toMatch(/^name/);
    expect(bad({ version: 'latest' }).join()).toMatch(/version attendue/);
    expect(bad({ health: undefined }).join()).toMatch(/health/);
    expect(bad({ provides: { api: { type: 'tcp' } } }).join()).toMatch(/demande un port/);
    expect(bad({ provides: { URL: { type: 'url', value: 'not a url' } } }).join()).toMatch(/URL/);
    expect(bad({ settings: { workers: 'int(many)' } }).join()).toMatch(/settings.workers/);
    expect(bad({ privileged: true }).length).toBeGreaterThan(0); // unknown keys are refused, not ignored
    expect(bad({ requires: { software: { php: 'eight' } } }).join()).toMatch(/requires.software.php/);
  });
});

describe('contract check', () => {
  const offers: Offer[] = [
    { name: 'php', version: '8.4.16', scope: 'server', extensions: ['opcache', 'intl', 'gd', 'redis', 'pdo_mysql'] },
    { name: 'php', version: '8.2.29', scope: 'app', extensions: ['opcache', 'gd'] },
    { name: 'postgresql', version: '17.6', scope: 'server' },
  ];

  it('the narrowest scope wins when it fits, as the runtime will pick it', () => {
    expect(resolveOffer('php', undefined, offers)?.version).toBe('8.2.29');
    expect(resolveOffer('php', '>=8.3', offers)?.version).toBe('8.4.16');
    expect(resolveOffer('ruby', undefined, offers)).toBeNull();
  });

  it('lists what is satisfied and what is not, without throwing', () => {
    const checks = checkContract({ software: { php: '>=8.2', postgresql: '^17' }, extensions: ['intl', 'gd'], memory: '768M', disk: '1G' },
      offers, { memoryFreeBytes: 2.9 * 1024 ** 3, diskFreeBytes: 0.5 * 1024 ** 3 });
    expect(checks.map((c) => `${c.subject}:${c.status}`)).toEqual(['php:ok', 'postgresql:ok', 'extensions:fail', 'memory:ok', 'disk:fail']);
    // The application's own PHP 8.2 is picked, and it lacks intl: the check says so instead of silently using the global one.
    expect(checks[2].message).toMatch(/intl/);
    expect(checkContract({ software: { ruby: '^3.3' } }, offers)[0]).toMatchObject({ status: 'fail', message: expect.stringMatching(/non installé/) });
    expect(checkContract({ software: { php: '^9' } }, offers)[0].message).toMatch(/seulement 8.2.29, 8.4.16/);
    expect(checkContract({ memory: '1G' }, offers)[0].status).toBe('warn');
    expect(checkContract({ arch: ['amd64'] }, offers, { arch: 'arm64' })[0].status).toBe('fail');
    expect(checkContract({ software: { php: 'eight' } } as any, offers)[0].status).toBe('fail');
  });
});

// ---------------------------------------------------------------- API (inventory, definitions, contract check)
import { afterAll, beforeAll } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: any, ctx: any;
const ids = { clientA: 0, clientB: 0, envA: 0, envB: 0, server: 0 };
function actor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = actor(), alpha = actor(), beta = actor();

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory' }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = (await admin.call('GET', '/api/plans')).body[0];
  for (const [who, name, email, key] of [[alpha, 'Alpha', 'a@alpha.test', 'A'], [beta, 'Beta', 'b@beta.test', 'B']] as const) {
    const c = await admin.call('POST', '/api/clients', { name, plan_id: plan.id, owner: { name, email } });
    await who.login(email, c.body.initialPassword);
    const s = await who.call('POST', '/api/sites', { client_id: c.body.client.id, name: `Site ${name}`, runtime_pack: 'php', mode: 'files' });
    (ids as any)[`client${key}`] = c.body.client.id;
    (ids as any)[`env${key}`] = s.body.environment.id;
  }
  ids.server = (await ctx.db.query(`SELECT server_id FROM environments WHERE id=$1`, [ids.envA])).rows[0].server_id;
});
afterAll(async () => { await app?.close(); await ctx?.db.close(); });

const gotenbergYaml = `navirack: 1
kind: software
name: gotenberg
label: Gotenberg
version: 8.20.1
family: service
scope: server
source: { type: docker, image: "gotenberg/gotenberg:8.20.1" }
provides:
  pdf: { type: http, port: 3000 }
  GOTENBERG_URL: { type: url, value: "http://gotenberg.svc.internal:3000" }
health: { path: /health }
limits: { memory: 512M }
`;

describe('software API', () => {
  it('lists the catalogue runtimes in use, with who uses them; a client only sees their own applications', async () => {
    const all = (await admin.call('GET', '/api/software')).body;
    const php = all.find((r: any) => r.source === 'catalog' && r.name === 'php');
    expect(php).toMatchObject({ scope: 'server', family: 'language', removable: false, server_id: ids.server });
    expect(php.used_by.map((u: any) => u.site).sort()).toEqual(['Site Alpha', 'Site Beta']);
    const mine = (await alpha.call('GET', '/api/software')).body;
    const phpMine = mine.find((r: any) => r.source === 'catalog' && r.name === 'php');
    expect(phpMine.used_by.map((u: any) => u.site)).toEqual(['Site Alpha']);
    expect(phpMine.hidden_users).toBe(1);
    expect(JSON.stringify(mine)).not.toContain('Site Beta');
  });

  it('validates a definition without saving it, in YAML or as an object', async () => {
    const ok = await alpha.call('POST', '/api/software/validate', { yaml: gotenbergYaml });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, definition: { name: 'gotenberg', network: { outbound: 'none' } } });
    const bad = await alpha.call('POST', '/api/software/validate', { definition: { navirack: 1, kind: 'software', name: 'x', version: 'latest', family: 'tool', source: { type: 'binary', url: 'https://e.x/t' } } });
    expect(bad.body.ok).toBe(false);
    expect(bad.body.errors.map((e: any) => e.path)).toEqual(expect.arrayContaining(['version', 'source.sha256']));
    expect((await alpha.call('POST', '/api/software/validate', { yaml: 'a: &x [1]\nb: *x' })).status).toBe(422); // no aliases
    expect((await alpha.call('POST', '/api/software/validate', { yaml: 'x'.repeat(70_000) })).status).toBe(413);
  });

  it('only the team declares software; scopes are tied to their owner', async () => {
    expect((await alpha.call('POST', '/api/software', { server_id: ids.server, yaml: gotenbergYaml })).status).toBe(403);
    const created = await admin.call('POST', '/api/software', { server_id: ids.server, yaml: gotenbergYaml });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ name: 'gotenberg', scope: 'server', status: 'declared', client_id: null });
    expect((await admin.call('POST', '/api/software', { server_id: ids.server, yaml: gotenbergYaml })).status).toBe(409);
    const own = gotenbergYaml.replace('scope: server', 'scope: app').replace('name: gotenberg', 'name: pdf-tool');
    expect((await admin.call('POST', '/api/software', { server_id: ids.server, yaml: own })).status).toBe(422);
    const forA = await admin.call('POST', '/api/software', { server_id: ids.server, environment_id: ids.envA, yaml: own });
    expect(forA.body).toMatchObject({ scope: 'app', environment_id: ids.envA, client_id: ids.clientA });
    const invalid = await admin.call('POST', '/api/software', { server_id: ids.server, yaml: gotenbergYaml.replace('8.20.1\nfamily', 'soon\nfamily') });
    expect(invalid.status).toBe(422);
    expect(invalid.body.details[0].path).toBe('version');
    // Beta sees the server-wide software, not Alpha's own.
    const names = (await beta.call('GET', '/api/software')).body.filter((r: any) => r.source === 'declared').map((r: any) => r.name);
    expect(names).toEqual(['gotenberg']);
    expect((await alpha.call('GET', '/api/software')).body.filter((r: any) => r.source === 'declared').map((r: any) => r.name).sort()).toEqual(['gotenberg', 'pdf-tool']);
  });

  it('checks an application contract against what its server offers it', async () => {
    const r = await alpha.call('POST', '/api/software/check', { environment_id: ids.envA, requires: { software: { php: '>=8.2', gotenberg: '^8' }, extensions: ['intl'] } });
    expect(r.status).toBe(200);
    expect(r.body.checks.map((c: any) => `${c.subject}:${c.status}`)).toEqual(['php:ok', 'gotenberg:ok', 'extensions:ok']);
    const missing = await alpha.call('POST', '/api/software/check', { environment_id: ids.envA, requires: { software: { ruby: '^3' } } });
    expect(missing.body.checks[0]).toMatchObject({ status: 'fail' });
    // Another client's application cannot be checked (it does not exist for them).
    expect((await beta.call('POST', '/api/software/check', { environment_id: ids.envA, requires: {} })).status).toBe(404);
    expect((await beta.call('POST', '/api/software/check', { server_id: ids.server, requires: {} })).status).toBe(403);
  });

  it('removing declared software is for the team, and is recorded', async () => {
    const row = (await ctx.db.query(`SELECT id FROM software_installations WHERE name='pdf-tool'`)).rows[0];
    expect((await alpha.call('DELETE', `/api/software/${row.id}`)).status).toBe(403);
    expect((await admin.call('DELETE', `/api/software/${row.id}`)).status).toBe(200);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action='software.removed'`)).rows[0].n).toBe(1);
  });
});
