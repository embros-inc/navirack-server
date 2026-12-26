/**
 * Customer isolation matrix: role × resource × action, for EVERY route the panel registers.
 *
 * The routes come from the app itself (buildApp's route table), so a new route is tested the day it is added.
 * Three actors are checked against the resources of customer A:
 * - nobody signed in: every route answers 401/403, except the public ones listed below with their reason;
 * - the owner of customer B: no route that names one of A's resources succeeds, and no GET answer carries A's data;
 * - a read-only collaborator of A on one site: nothing on A's other site, no change on the site it can see.
 * Plan 2.0, lane 2C exit gate.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { FakeOrchestrator } from './orchestrator.js';
import { FakeAgent } from './agent.js';
import { LogMailer } from './services/mail.js';

let app: any, ctx: any, routes: { method: string; url: string }[] = [];
function client() {
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    // A route that waits (event stream, websocket) answers nothing: counted as no answer after a few seconds.
    const r: any = await Promise.race([app.inject({ method, url, payload, headers: { cookie } }), new Promise((ok) => setTimeout(() => ok({ statusCode: 0, headers: {}, body: '' }), 4000))]);
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, text: r.body ?? '' };
  };
  return { call, login: (email: string, password: string) => call('POST', '/api/auth/login', { email, password }) };
}
const admin = client(), ownerA = client(), reader = client(), ownerB = client(), anon = client();

/** Distinctive values of customer A: none may appear in an answer given to customer B. */
const MARK = { client: 'Zephyrine-Atelier', site: 'vitrine-zephyrine', hidden: 'coulisses-zephyrine', email: 'ama@zephyrine.test', mail: 'zephyrine-mail.ci', ops: 'ops@zephyrine.test', git: 'git.zephyrine.ci' };
const ids: Record<string, number> = {};

/**
 * Routes reachable without signing in, each with why. Everything else must refuse an anonymous call.
 * Prefix match on the route pattern.
 */
const PUBLIC: [string, string][] = [
  ['GET /healthz', 'health probe'],
  ['POST /api/auth/', 'sign-in, 2FA, passkey, magic link and password reset steps'],
  ['GET /api/auth/', 'sign-in options and SSO return'],
  ['GET /api/branding', 'login page brand'],
  ['GET /api/public/', 'public pages'],
  ['POST /api/public/abuse', 'abuse report form, throttled'],
  ['GET /api/appearance', 'theme and mode for the login page; a signed-in user gets their own choice'],
  ['/api/mcp', 'MCP endpoint, checks its bearer token'],
  ['GET /api/catalog-theme/', 'theme CSS for Adminer/phpMyAdmin, no data'],
  ['GET /api/themes/', 'theme CSS and fonts, no data'],
  ['GET /api/password-links/', 'one-time password link, carries its own secret'],
  ['POST /api/password-links/', 'one-time password link, carries its own secret'],
  ['/hooks/', 'Git and agent webhooks, each checks its own secret'],
  ['/api/hooks/', 'Git webhooks, each checks its own secret'],
  ['/api/dbtools/', 'database tool proxy, opened with a one-time token'],
  ['/dbtools/', 'database tool proxy, opened with a one-time token'],
  ['/oauth/', 'OAuth for AI clients, checks its own codes and tokens'],
  ['/.well-known/', 'OAuth metadata'],
  ['/api/oauth/', 'OAuth for AI clients'],
  ['/mcp', 'MCP endpoint, checks its bearer token'],
  ['GET /api/stream/', 'event stream opened with a short ticket'],
  ['GET /api/terminal/', 'terminal websocket opened with a short ticket'],
  ['GET /api/server-terminal/', 'terminal websocket opened with a short ticket'],
  ['/git/', 'Git over HTTP, checks its own credentials'],
  ['GET /api/updates/', 'update channel information'],
  ['/api/mail/auth', 'mail server authentication callback, checks its own secret'],
  ['/api/agent/', 'agent callbacks, each checks the agent key'],
  ['/api/ai-deploy/', 'AI deployment with its own token'],
  ['GET /api/version', 'version'],
  ['GET /api/setup', 'first-run setup state'],
  ['POST /api/setup', 'first-run setup, refused once an admin exists'],
  ['POST /transfer/v1/call', 'another Navirack server taking sites, only answers messages sealed with a transfer code'],
  ['GET /*', 'web interface files'],
];
const isPublic = (method: string, url: string) => PUBLIC.some(([p]) => {
  const [m, path] = p.includes(' ') ? p.split(' ') : ['', p];
  return (!m || m === method) && url.startsWith(path);
});

/**
 * Which of A's resources a route parameter names, by the path segment before it.
 * Segments not listed name a staff-wide or self-owned object and get A's own id when one exists.
 */
const SEGMENT: Record<string, string> = {
  clients: 'client', sites: 'site', environments: 'env', deployments: 'deployment', backups: 'backup', restores: 'restore',
  cron: 'cron', domains: 'mailDomain', mailboxes: 'mailbox', aliases: 'alias', access: 'access', accounts: 'access',
  services: 'service', webhooks: 'webhook', tokens: 'token', 'forge-connections': 'forge', 'git-credentials': 'gitCred',
  'registry-credentials': 'registryCred', users: 'userA', permissions: 'userA', impersonate: 'userA', notifications: 'notification',
  findings: 'finding', quarantine: 'quarantine', abuse: 'abuse', zones: 'zone', records: 'record', jobs: 'job', runs: 'cronRun',
  sessions: 'sessionA', passkeys: 'passkey', 'export-files': 'exportFile', 'ai-approvals': 'aiApproval', 'secret-requests': 'secretRequest',
};

async function first(sql: string, params: unknown[] = []) { return (await ctx.db.query(sql, params)).rows[0]?.id as number | undefined; }

/** The URL of a route with every parameter replaced by one of A's ids (or the actor's guess). */
function fill(url: string, idsFor: Record<string, number>) {
  return url.replace(/\/([a-z0-9-]+)\/:([A-Za-z_]+)/g, (_m, seg: string, name: string) => {
    if (name === 'sid' && seg === 'services') return `/${seg}/${idsFor.service ?? 999999}`;
    const key = SEGMENT[seg];
    const v = key ? idsFor[key] : undefined;
    return `/${seg}/${v ?? (/id$/i.test(name) ? 999999 : 'x')}`;
  }).replace(/:([A-Za-z_]+)/g, (_m, name: string) => (/id$/i.test(name) ? '999999' : 'x')).replace(/\*$/, 'x');
}

beforeAll(async () => {
  ({ app, ctx, routes } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', requireStaff2fa: false }, orch: new FakeOrchestrator(), agent: new FakeAgent(), mailer: new LogMailer(), pollMs: 0 }));
  await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
  await admin.login('admin@navirack.test', 'admin-password-123');
  const plan = JSON.parse((await admin.call('GET', '/api/plans')).text)[1];
  const a = JSON.parse((await admin.call('POST', '/api/clients', { name: MARK.client, plan_id: plan.id, owner: { name: 'Ama', email: MARK.email } })).text);
  ids.client = a.client.id; ids.userA = a.owner.id;
  await ownerA.login(MARK.email, a.initialPassword);
  const site = async (name: string) => { const r = JSON.parse((await ownerA.call('POST', '/api/sites', { client_id: ids.client, name, runtime_pack: 'php', mode: 'files' })).text); return r.site?.id ?? r.id; };
  ids.site = await site(MARK.site);
  ids.hiddenSite = await site(MARK.hidden);
  ids.env = (await first(`SELECT id FROM environments WHERE site_id=$1 ORDER BY id`, [ids.site]))!;
  ids.hiddenEnv = (await first(`SELECT id FROM environments WHERE site_id=$1 ORDER BY id`, [ids.hiddenSite]))!;
  // A few more of A's objects, made through the API where it is simple.
  await ownerA.call('POST', `/api/environments/${ids.env}/cron`, { name: 'nightly', schedule: '0 3 * * *', command: 'php artisan schedule:run' });
  await ownerA.call('POST', `/api/environments/${ids.env}/backups`, {});
  await ownerA.call('POST', '/api/me/tokens', { name: 'ci', read_only: true });
  const mailDomain = JSON.parse((await admin.call('POST', '/api/mail/domains', { client_id: ids.client, domain: 'zephyrine-mail.ci' })).text);
  if (mailDomain.id) await ownerA.call('POST', `/api/mail/domains/${mailDomain.id}/mailboxes`, { local: 'contact', password: 'mot-de-passe-contact-42', quota_mb: 512 });
  await ownerA.call('POST', `/api/environments/${ids.env}/notifications`, { kind: 'email', target: 'ops@zephyrine.test', events: ['deployment.failed'] });
  await ownerA.call('POST', '/api/git-credentials', { name: 'Zephyrine-git', kind: 'ssh_key', repo: 'git@git.zephyrine.ci:a/app.git' });
  await ownerA.call('POST', '/api/registry-credentials', { name: 'Zephyrine-reg', host: 'ghcr.io', username: 'zephyrine', password: 'secret-pass' });
  await admin.call('POST', '/api/services', { catalog_id: 'postgresql', client_id: ids.client });
  const tables: [string, string][] = [
    ['deployment', 'deployments'], ['backup', 'backups'], ['restore', 'restores'], ['cron', 'cron_jobs'], ['cronRun', 'cron_runs'],
    ['mailDomain', 'mail_domains'], ['mailbox', 'mailboxes'], ['alias', 'mail_aliases'], ['access', 'access_accounts'],
    ['service', 'service_instances'], ['webhook', 'webhooks'], ['notification', 'notification_channels'], ['finding', 'findings'],
    ['quarantine', 'quarantine'], ['abuse', 'abuse_reports'], ['zone', 'dns_zones'], ['job', 'operations'], ['passkey', 'passkeys'],
    ['exportFile', 'mail_export_files'], ['aiApproval', 'ai_approvals'], ['secretRequest', 'ai_secret_requests'],
    ['forge', 'forge_connections'], ['gitCred', 'git_credentials'], ['registryCred', 'registry_credentials'],
  ];
  for (const [k, table] of tables) { const v = await first(`SELECT id FROM ${table} ORDER BY id`); if (v) ids[k] = v; }
  ids.token = (await first(`SELECT id FROM api_tokens WHERE user_id=$1`, [ids.userA]))!;
  // Read-only collaborator of A on the first site only.
  const inv = JSON.parse((await ownerA.call('POST', `/api/clients/${ids.client}/users`, { name: 'Lecteur', email: 'lecteur@zephyrine.test', client_role: 'collaborator', access: { preset: 'read', all_sites: false, site_ids: [ids.site] } })).text);
  await reader.login('lecteur@zephyrine.test', inv.initialPassword);
  // Customer B, created last so every row read above belongs to A.
  const b = JSON.parse((await admin.call('POST', '/api/clients', { name: 'Voisin', plan_id: plan.id, owner: { name: 'Ali', email: 'ali@voisin.test' } })).text);
  await ownerB.login('ali@voisin.test', b.initialPassword);
  await ownerB.call('POST', '/api/sites', { client_id: b.client.id, name: 'ailleurs', runtime_pack: 'php', mode: 'files' });
}, 120_000);
afterAll(async () => { await app.close(); await ctx.db.close(); });

const leaks = (text: string) => Object.values(MARK).filter((m) => text.includes(m));
const ok = (s: number) => s >= 200 && s < 300;

describe('isolation matrix', () => {
  it('walks hundreds of routes, with A\'s real objects behind the main kinds', () => {
    expect(routes.length).toBeGreaterThan(400);
    expect(Object.keys(ids).length).toBeGreaterThanOrEqual(18); // real objects of A behind most kinds, not made-up ids
    for (const k of ['client', 'site', 'env', 'hiddenEnv', 'userA', 'token']) expect(ids[k] ?? 0, k).toBeGreaterThan(0);
  });

  it('every actor is really signed in, with the rights the matrix assumes', async () => {
    expect((await ownerA.call('GET', `/api/sites/${ids.hiddenSite}`)).status).toBe(200);
    expect((await reader.call('GET', `/api/environments/${ids.env}`)).status).toBe(200);
    expect((await reader.call('GET', `/api/sites/${ids.hiddenSite}`)).status).toBe(404);
    const own = await ownerB.call('GET', '/api/sites');
    expect(own.status).toBe(200);
    expect(own.text).toContain('ailleurs');
  });

  it('nobody signed in: every non-public route refuses', async () => {
    const open: string[] = [];
    for (const r of routes) {
      if (isPublic(r.method, r.url)) continue;
      const res = await anon.call(r.method, fill(r.url, ids), r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
      if (res.status !== 401 && res.status !== 403) open.push(`${r.method} ${r.url} -> ${res.status}`);
    }
    expect(open).toEqual([]);
  }, 900_000);

  it('the owner of B: nothing that names one of A\'s objects succeeds, no answer carries A\'s data', async () => {
    const crossed: string[] = [], leaked: string[] = [];
    for (const r of routes) {
      if (isPublic(r.method, r.url) || r.url.startsWith('/api/auth/')) continue;
      const names = /\/:([A-Za-z_]+)/.test(r.url);
      if (r.method !== 'GET' && !names) continue; // a change with no target acts on B's own account
      const url = fill(r.url, ids);
      const res = await ownerB.call(r.method, url, r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
      const touchesA = names && /\/:([A-Za-z_]+)/.test(r.url) && url !== r.url && Object.keys(SEGMENT).some((s) => r.url.includes(`/${s}/:`));
      if (touchesA && ok(res.status)) crossed.push(`${r.method} ${r.url} -> ${res.status}`);
      const found = leaks(res.text);
      if (found.length) leaked.push(`${r.method} ${r.url} -> ${found.join(', ')}`);
    }
    expect(crossed).toEqual([]);
    expect(leaked).toEqual([]);
  }, 900_000);

  it('a read-only collaborator of A: nothing on the other site, no change on its own', async () => {
    const crossed: string[] = [], changed: string[] = [];
    const envRoutes = routes.filter((r) => /^\/api\/(environments|sites)\/:id/.test(r.url));
    for (const r of envRoutes) {
      const other = r.url.replace('/api/environments/:id', `/api/environments/${ids.hiddenEnv}`).replace('/api/sites/:id', `/api/sites/${ids.hiddenSite}`);
      const body = r.method === 'GET' || r.method === 'DELETE' ? undefined : {};
      const res = await reader.call(r.method, fill(other, ids), body);
      if (ok(res.status)) crossed.push(`${r.method} ${r.url} -> ${res.status}`);
      if (r.method === 'GET') continue;
      const mine = r.url.replace('/api/environments/:id', `/api/environments/${ids.env}`).replace('/api/sites/:id', `/api/sites/${ids.site}`);
      const res2 = await reader.call(r.method, fill(mine, ids), body);
      if (ok(res2.status) && !READER_MAY.has(`${r.method} ${r.url}`)) changed.push(`${r.method} ${r.url} -> ${res2.status}`);
    }
    expect(crossed).toEqual([]);
    expect(changed).toEqual([]);
  }, 900_000);
});

/**
 * Calls a read-only collaborator may make on a site it sees. They add a safety copy or a report, change nothing
 * that exists, and are throttled: a manual backup is the « safe » level 1 action of the AI policy too (backups.read).
 */
const READER_MAY = new Set<string>([
  'POST /api/environments/:id/backups', // a safety copy, counted in the daily budget, nothing overwritten
  'POST /api/environments/:id/security/scan', // a read-only scan; one at a time per environment, quarantine stays with the owner
]);
