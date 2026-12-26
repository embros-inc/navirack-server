import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer, flushOutbox } from './services/mail.js';
import { workOnce } from './services/operations.js';
import { branchViews, buildArtifacts, validateSettings } from './packs.js';
import { maskSecrets } from './lib/core.js';

const orch = new FakeOrchestrator();
const agent = new FakeAgent();
const mailer = new LogMailer();
let app: Awaited<ReturnType<typeof buildApp>>['app'];
let ctx: Awaited<ReturnType<typeof buildApp>>['ctx'];

async function drain() { for (let i = 0; i < 50 && (await workOnce(ctx)) > 0; i++); }

function agentFor() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method: method as any, url, payload: payload as any, headers: { cookie, ...headers } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}

const admin = agentFor();
const owner = agentFor();
const other = agentFor();
const collab = agentFor();
let clientA: any, clientB: any, site: any, envId: number, ownerPassword: string;

beforeAll(async () => {
  ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', hookSecret: 'test-secret' }, orch, agent, mailer, pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  expect((await admin.login('admin@navirack.test', 'admin-password-123')).status).toBe(200);
});
afterAll(async () => { await app.close(); await ctx.db.close(); });

describe('runtime catalog', () => {
  it('keeps the last 3 PHP and Node branches, 8.5 by default, 8.6 marked new', () => {
    const php = branchViews(ctx.packs.get('php')!, new Date('2026-11-28'));
    expect(php.filter((b) => b.status === 'managed').map((b) => b.branch)).toEqual(['8.6', '8.5', '8.4']);
    expect(php.find((b) => b.isDefault)?.branch).toBe('8.5');
    expect(php.find((b) => b.branch === '8.6')?.isNew).toBe(true);
    expect(php.find((b) => b.branch === '8.3')?.status).toBe('legacy');
    expect(branchViews(ctx.packs.get('php')!, new Date('2027-01-02')).find((b) => b.branch === '8.2')?.status).toBe('eol');
    const node = branchViews(ctx.packs.get('node')!, new Date('2026-11-28'));
    expect(node.filter((b) => b.status === 'managed').map((b) => b.branch)).toEqual(['26', '24', '22']);
  });

  it('validates settings against the schema, the plan and the level', () => {
    const php = ctx.packs.get('php')!;
    const plan = { php_memory_max: '512M', memory_mb: 1024, cpu_limit: 1, disk_mb: 10000 };
    expect(validateSettings(php, plan, 'client', { 'php.memory_limit': '512m' })).toEqual({ 'php.memory_limit': '512M' });
    expect(() => validateSettings(php, plan, 'client', { 'php.memory_limit': '1G' })).toThrow();
    expect(() => validateSettings(php, plan, 'client', { 'php.disable_functions': '' })).toThrow();
    expect(() => validateSettings(php, plan, 'client', { 'php.extensions': ['ffi'] })).toThrow();
    expect(() => validateSettings(php, plan, 'client', { 'php.upload_max_filesize': '128M', 'php.post_max_size': '64M' })).toThrow();
    const art = buildArtifacts(php, plan, { runtime_branch: '8.5', runtime_variant: 'ols', version_policy: 'track', pinned_patch: null, settings: { 'php.memory_limit': '384M' }, env_vars: {} });
    expect(art.iniFile!.content).toContain('memory_limit = 384M');
    // LSPHP loads its extensions itself: listing them again only produced startup warnings.
    expect(art.iniFile!.content).not.toContain('extension=');
    expect(art.dockerfile).toContain('lsphp85');
    // Extensions compiled in the official PHP image are not loaded a second time.
    const ini = (runtime_branch: string) => buildArtifacts(php, plan, { runtime_branch, runtime_variant: 'fpm', version_policy: 'track', pinned_patch: null, settings: { 'php.extensions': ['mbstring', 'opcache', 'gd'] }, env_vars: {} }).iniFile!.content;
    expect(ini('8.5')).toContain('extension=gd');
    expect(ini('8.5')).not.toMatch(/mbstring|zend_extension/);
    expect(ini('8.4')).toContain('zend_extension=opcache');
    // OpenLiteSpeed gets its own configuration: port, document root, PHP workers, .htaccess watcher.
    expect(art.dockerfile).not.toMatch(/^USER /m);
    expect(art.files!.map((f) => f.path)).toEqual(['navirack/ols/httpd_config.conf', 'navirack/ols/vhconf.conf', 'navirack/ols/watch-htaccess.sh', 'navirack/prepend/prepend.php']);
    const server = art.files![0].content;
    expect(server).toContain('address                *:8080');
    expect(server).toContain('disableWebAdmin          1');
    expect(server).toContain('user                     www-data');
    expect(art.files![1].content).toContain('docRoot                  /var/www/html/');
    // nginx + PHP-FPM: own nginx and pool configuration, started together, non-root.
    const fpm = buildArtifacts(php, plan, { runtime_branch: '8.5', runtime_variant: 'fpm', version_policy: 'track', pinned_patch: null, settings: {}, env_vars: {} });
    expect(fpm.dockerfile).toMatch(/^USER www-data$/m);
    expect(fpm.dockerfile).toContain('CMD ["bash", "/usr/local/navirack/fpm/start.sh"]');
    expect(fpm.files!.map((f) => f.path)).toEqual(['navirack/fpm/nginx.conf', 'navirack/fpm/zz-navirack.conf', 'navirack/fpm/start.sh', 'navirack/prepend/prepend.php']);
    expect(fpm.files![0].content).toContain('listen 8080;');
    expect(fpm.files![0].content).toContain('root /var/www/html;');
    expect(fpm.files![0].content).toContain('try_files $uri $uri/ /index.php?$args;');
    expect(fpm.files![1].content).toMatch(/pm.max_children = \d+/);
    // LiteSpeed packages are per family, not per extension (lsphp85-mysql holds mysqli and pdo_mysql).
    expect(art.dockerfile).toContain('lsphp85-common');
    expect(art.dockerfile).toContain('lsphp85-mysql');
    expect(art.dockerfile).not.toContain('lsphp85-bcmath');
    expect(art.dockerfile).not.toContain('lsphp85-pdo_mysql');
    const apache = buildArtifacts(php, plan, { runtime_branch: '8.4', runtime_variant: 'apache', version_policy: 'pin', pinned_patch: '8.4.15', settings: {}, env_vars: {} });
    expect(apache.dockerfile).toContain('FROM php:8.4.15-apache-bookworm');
    expect(apache.dockerfile).toContain('AllowOverride All');
    expect(apache.dockerfile).toContain('COPY --chown=www-data:www-data . /var/www/html'); // Git mode: the code is in the image
    expect(apache.iniFile!.path).toBe('/usr/local/etc/php/conf.d/99-navirack.ini');
    expect(apache.dockerfile).toContain('DocumentRoot) /var/www/html$#\\1 /var/www/html#'); // default: the code's root
    // Laravel preset: only public/ is served (.env and vendor/ out of reach); a path leaving the code is refused.
    expect(php.presets.laravel.variant).toBe('apache');
    const laravel = buildArtifacts(php, plan, { runtime_branch: '8.4', runtime_variant: 'apache', version_policy: 'track', pinned_patch: null, settings: php.presets.laravel.settings, env_vars: {} });
    expect(laravel.dockerfile).toContain('#\\1 /var/www/html/public#');
    expect(laravel.iniFile!.content).not.toContain('document_root');
    for (const bad of ['../etc', '/etc', 'public;rm']) {
      expect(() => buildArtifacts(php, plan, { runtime_branch: '8.4', runtime_variant: 'apache', version_policy: 'track', pinned_patch: null, settings: { 'web.document_root': bad }, env_vars: {} })).toThrow();
    }
    const node = buildArtifacts(ctx.packs.get('node')!, plan, { runtime_branch: '24', runtime_variant: 'slim', version_policy: 'pin', pinned_patch: '24.20.0', settings: { 'node.package_manager': 'pnpm' }, env_vars: {} });
    expect(node.dockerfile).toContain('FROM node:24.20.0-slim');
    expect(node.dockerfile).toContain('pnpm install --frozen-lockfile');
  });

  it('masks secrets in logs', () => {
    expect(maskSecrets('DB_PASSWORD=hunter2 ok', [])).toBe('DB_PASSWORD=•••• ok');
    expect(maskSecrets('clone https://bot:tok123@git.example.com/r.git')).toContain('bot:••••@');
    expect(maskSecrets('value s3cr3t-value here', ['s3cr3t-value'])).toBe('value •••• here');
  });
});

describe('parcours MVP de bout en bout', () => {
  it("the administrator creates two clients with their owner", async () => {
    const plans = (await admin.call('GET', '/api/plans')).body;
    const pro = plans.find((p: any) => p.name === 'Pro');
    const a = await admin.call('POST', '/api/clients', { name: 'Boulangerie Kouadio', plan_id: pro.id, owner: { name: 'Awa', email: 'awa@client-a.test' } });
    expect(a.status).toBe(200);
    clientA = a.body.client; ownerPassword = a.body.initialPassword;
    const b = await admin.call('POST', '/api/clients', { name: 'Garage Bamba', plan_id: pro.id, owner: { name: 'Moussa', email: 'moussa@client-b.test' } });
    clientB = b.body.client;
    expect((await owner.login('awa@client-a.test', ownerPassword)).status).toBe(200);
    expect((await other.login('moussa@client-b.test', b.body.initialPassword)).status).toBe(200);
    await flushOutbox(ctx.db, mailer);
    expect(mailer.sent.some((m) => m.to === 'awa@client-a.test' && !m.text.includes(ownerPassword))).toBe(true);
  });

  it('the owner creates a WordPress site: environment, database, SFTP account and first deployment', async () => {
    const r = await owner.call('POST', '/api/sites', { client_id: clientA.id, name: 'Site vitrine', runtime_pack: 'php', mode: 'files', preset: 'wordpress', domain: 'boulangerie-kouadio.ci' });
    expect(r.status).toBe(200);
    site = r.body.site; envId = r.body.environment.id;
    expect(r.body.environment.env_vars.DB_PASSWORD).toBe('••••');
    await drain();
    const env = (await owner.call('GET', `/api/environments/${envId}`)).body;
    expect(env.status).toBe('running');
    expect(env.runtime_branch).toBe('8.5');
    expect(env.database.name).toMatch(/^navirack_/);
    expect(env.lastDeployment.status).toBe('succeeded');
    const dep = (await owner.call('GET', `/api/deployments/${env.lastDeployment.id}`)).body;
    expect(dep.steps.map((s: any) => s.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    const logs = (await owner.call('GET', `/api/deployments/${dep.id}/logs`)).body;
    expect(logs.some((l: any) => /Contrôle de santé/.test(l.line))).toBe(true);
    expect(logs.every((l: any) => !l.line.includes('DB_PASSWORD='))).toBe(true);
  });

  it("another client sees nothing of the site (404) and the list is partitioned", async () => {
    expect((await other.call('GET', `/api/environments/${envId}`)).status).toBe(404);
    expect((await other.call('GET', `/api/sites/${site.id}`)).status).toBe(404);
    expect((await other.call('GET', '/api/sites')).body).toHaveLength(0);
    expect((await other.call('GET', '/api/clients')).status).toBe(403);
    expect((await owner.call('GET', '/api/sites')).body).toHaveLength(1);
  });

  it('settings follow plan and level, create a revision and redeploy', async () => {
    const tooBig = await owner.call('PATCH', `/api/environments/${envId}/settings`, { changes: { 'php.memory_limit': '2G' } });
    expect(tooBig.status).toBe(422);
    expect(tooBig.body.details['php.memory_limit']).toMatch(/maximum/);
    expect((await owner.call('PATCH', `/api/environments/${envId}/settings`, { changes: { 'php.expose_php': true } })).status).toBe(422);
    const ok = await owner.call('PATCH', `/api/environments/${envId}/settings`, { changes: { 'php.memory_limit': '512M', 'php.extensions': ['gd', 'intl', 'mysqli', 'soap'] } });
    expect(ok.status).toBe(200);
    expect(ok.body.deployment.trigger).toBe('config');
    await drain();
    const s = (await owner.call('GET', `/api/environments/${envId}/settings`)).body;
    expect(s.settings.find((x: any) => x.key === 'php.memory_limit').value).toBe('512M');
    expect(s.settings.find((x: any) => x.key === 'php.expose_php').editable).toBe(false);
    const revs = (await owner.call('GET', `/api/environments/${envId}/revisions`)).body;
    expect(revs.map((r: any) => r.number)).toEqual([2, 1]);
    expect((await owner.call('POST', `/api/environments/${envId}/revisions/1/restore`)).status).toBe(200);
    expect((await owner.call('GET', `/api/environments/${envId}/revisions`)).body[0].note).toBe('Restauration de la révision 1');
  });

  it('a failed deployment keeps the site online; rollback to a successful version', async () => {
    await drain();
    orch.failNext = true;
    const d = await owner.call('POST', `/api/environments/${envId}/deployments`, {});
    await drain();
    expect((await owner.call('GET', `/api/deployments/${d.body.id}`)).body.status).toBe('failed');
    expect((await owner.call('GET', `/api/environments/${envId}`)).body.status).toBe('running');
    await flushOutbox(ctx.db, mailer);
    expect(mailer.sent.some((m) => /Échec du déploiement/.test(m.subject))).toBe(true);
    const list = (await owner.call('GET', `/api/environments/${envId}/deployments`)).body;
    const good = list.find((x: any) => x.status === 'succeeded');
    const rb = await owner.call('POST', `/api/deployments/${good.id}/rollback`);
    expect(rb.status).toBe(200);
    expect(rb.body.warning).toMatch(/base de données/);
    await drain();
    expect((await owner.call('GET', `/api/deployments/${rb.body.id}`)).body.status).toBe('succeeded');
    expect((await owner.call('POST', `/api/deployments/${d.body.id}/rollback`)).status).toBe(409);
  });

  it('a failed deployment started by an administrator also reaches their bell', async () => {
    await drain();
    const before = (await admin.call('GET', '/api/notifications')).body.unread;
    orch.failNext = true;
    const d = await admin.call('POST', `/api/environments/${envId}/deployments`, {});
    await drain();
    expect((await admin.call('GET', `/api/deployments/${d.body.id}`)).body.status).toBe('failed');
    const n = (await admin.call('GET', '/api/notifications')).body;
    expect(n.unread).toBe(before + 1);
    expect(n.items[0]).toMatchObject({ family: 'operations', critical: true });
    expect(n.items[0].title).toMatch(/Échec du déploiement/);
    expect((await owner.call('GET', '/api/notifications')).body.items[0].title).toMatch(/Échec du déploiement/);
  });

  it("one deployment at a time: the newest cancels the queued ones", async () => {
    const d1 = await owner.call('POST', `/api/environments/${envId}/deployments`, {});
    const d2 = await owner.call('POST', `/api/environments/${envId}/deployments`, {});
    expect((await owner.call('GET', `/api/deployments/${d1.body.id}`)).body.status).toBe('cancelled');
    await drain();
    expect((await owner.call('GET', `/api/deployments/${d2.body.id}`)).body.status).toBe('succeeded');
  });

  it('start / stop an environment', async () => {
    await owner.call('POST', `/api/environments/${envId}/actions/stop`);
    await drain();
    expect((await owner.call('GET', `/api/environments/${envId}`)).body.status).toBe('stopped');
    await owner.call('POST', `/api/environments/${envId}/actions/start`);
    await drain();
    expect((await owner.call('GET', `/api/environments/${envId}`)).body.status).toBe('running');
  });

  it('PHP version change: backup first, then redeploy', async () => {
    const r = await owner.call('PUT', `/api/environments/${envId}/runtime`, { branch: '8.4', variant: 'fpm', policy: 'track' });
    expect(r.status).toBe(200);
    await drain();
    const backups = (await owner.call('GET', `/api/environments/${envId}/backups`)).body;
    expect(backups[0].kind).toBe('pre-change');
    expect(backups[0].status).toBe('succeeded');
    const env = (await owner.call('GET', `/api/environments/${envId}`)).body;
    expect([env.runtime_branch, env.runtime_variant, env.status]).toEqual(['8.4', 'fpm', 'running']);
  });

  it('collaborator: only sees allowed sites, according to their permissions', async () => {
    const u = await owner.call('POST', `/api/clients/${clientA.id}/users`, { name: 'Prestataire', email: 'dev@agence.test', client_role: 'collaborator' });
    expect(u.status).toBe(200);
    await collab.login('dev@agence.test', u.body.initialPassword);
    expect((await collab.call('GET', `/api/environments/${envId}`)).status).toBe(404);
    await owner.call('PUT', `/api/sites/${site.id}/permissions/${u.body.id}`, { permissions: ['view', 'logs'] });
    expect((await collab.call('GET', `/api/environments/${envId}`)).status).toBe(200);
    expect((await collab.call('POST', `/api/environments/${envId}/deployments`, {})).status).toBe(403);
  });

  it('SFTP/SSH accounts: creation, gateways, lockout after failures, container configuration', async () => {
    const c = await owner.call('POST', `/api/environments/${envId}/access`, { kind: 'ssh', label: 'Prestataire', root_path: '/', permission: 'rw' });
    expect(c.status).toBe(200);
    const { username } = c.body.account; const password = c.body.password;
    expect(c.body.connection.command).toBe(`ssh ${username}@ssh.localhost`);
    const hook = (url: string, payload: unknown, secret = 'test-secret') => app.inject({ method: 'POST', url, payload: payload as any, headers: { 'x-navirack-hook-secret': secret } });
    expect((await hook('/hooks/containerssh/password', { username, passwordBase64: Buffer.from(password).toString('base64') }, 'bad')).statusCode).toBe(401);
    const ok = await hook('/hooks/containerssh/password', { username, remoteAddress: '203.0.113.9:51234', passwordBase64: Buffer.from(password).toString('base64') });
    expect(ok.json().success).toBe(true);
    const cfg = (await hook('/hooks/containerssh/config', { username })).json();
    expect(cfg.config.docker.execution.container.image).toBe('navirack/tools-php:8.4');
    expect(cfg.config.docker.execution.host.capdrop).toEqual(['ALL']);
    const sftp = await hook('/hooks/sftpgo/auth', { username, password, ip: '203.0.113.9', protocol: 'SSH' });
    expect(sftp.statusCode).toBe(200);
    expect(sftp.json().filters.denied_protocols).toContain('FTP');
    // Path-secret form, for gateways that cannot send custom headers
    const viaPath = await app.inject({ method: 'POST', url: '/hooks/k/test-secret/containerssh/password', payload: { username, passwordBase64: Buffer.from(password).toString('base64') } });
    expect(viaPath.json().success).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/hooks/k/wrong-secret/sftpgo/auth', payload: { username, password } })).statusCode).toBe(401);
    for (let i = 0; i < 5; i++) await hook('/hooks/containerssh/password', { username, passwordBase64: Buffer.from('wrong').toString('base64') });
    expect((await hook('/hooks/containerssh/password', { username, passwordBase64: Buffer.from(password).toString('base64') })).json().success).toBe(false);
    const view = (await owner.call('GET', `/api/environments/${envId}/access`)).body;
    expect(view.sessions.some((s: any) => s.reason.includes('verrouillé'))).toBe(true);
    expect(view.accounts.every((a: any) => a.password_hash === undefined)).toBe(true);
    const sftpOnly = (await owner.call('GET', `/api/environments/${envId}/access`)).body.accounts.find((a: any) => a.is_primary);
    expect((await hook('/hooks/containerssh/password', { username: sftpOnly.username, passwordBase64: 'eA==' })).json().success).toBe(false);
  });

  it('manual backup then restore with a safety snapshot', async () => {
    const b = await owner.call('POST', `/api/environments/${envId}/backups`, { note: 'avant refonte' });
    await drain();
    const r = await owner.call('POST', `/api/backups/${b.body.id}/restore`);
    expect(r.status).toBe(200);
    await drain();
    const list = (await owner.call('GET', `/api/environments/${envId}/backups`)).body;
    expect(list[0].note).toMatch(/Avant restauration/);
    const journal = (await owner.call('GET', `/api/environments/${envId}/journal`)).body;
    expect(journal.some((e: any) => e.action === 'backup.restored')).toBe(true);
  });

  it('client suspension: sites stopped, access cut, audit log and mail', async () => {
    const s = await admin.call('POST', `/api/clients/${clientA.id}/status`, { status: 'suspended', reason: 'Impayé' });
    expect(s.status).toBe(200);
    await drain();
    expect((await owner.call('GET', `/api/environments/${envId}`)).body.status).toBe('stopped');
    expect((await owner.call('POST', `/api/environments/${envId}/deployments`, {})).status).toBe(409);
    const audit = (await admin.call('GET', '/api/audit')).body;
    expect(audit.some((e: any) => e.action === 'client.suspended')).toBe(true);
  });

  it("impersonation audited and limited to staff", async () => {
    const users = (await admin.call('GET', `/api/clients/${clientB.id}`)).body.users;
    const imp = agentFor();
    await imp.login('admin@navirack.test', 'admin-password-123');
    expect((await imp.call('POST', `/api/auth/impersonate/${users[0].id}`, { reason: 'Support ticket 42' })).status).toBe(200);
    const meImp = (await imp.call('GET', '/api/me')).body;
    expect(meImp.email).toBe('moussa@client-b.test');
    expect(meImp.impersonatorId).toBeTruthy();
    expect((await imp.call('POST', '/api/auth/stop-impersonation')).status).toBe(200);
    expect((await imp.call('GET', '/api/me')).body.role).toBe('superadmin');
    expect((await other.call('POST', `/api/auth/impersonate/${users[0].id}`)).status).toBe(403);
  });
});
