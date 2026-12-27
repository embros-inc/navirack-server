import './lib/legacy-env.js';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fstatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { migrate, openDb , APP_VERSION, DowngradeError, SCHEMA_VERSION } from './db/index.js';
import { domainConflicts } from './lib/domain-claims.js';
import { EventBus, HttpError, loadConfig, type Config } from './lib/core.js';
import { loadPacks } from './packs.js';
import { CoolifyOrchestrator, FakeOrchestrator, type Orchestrator } from './orchestrator.js';
import { NativeOrchestrator } from './orchestrator-native.js';
import { FakeAgent, type Agent } from './agent.js';
import type { Mailer } from './services/mail.js';
import { RelayMailer } from './services/mail-relay.js';
import { registerAuth } from './routes/auth.js';
import { registerApi } from './routes/api.js';
import { setupExtensions, type ExtensionOptions } from './extensions/loader.js';
import { registerServers } from './routes/servers.js';
import { registerPreferences } from './routes/preferences.js';
import { registerSearch } from './routes/search.js';
import { registerLists } from './routes/lists.js';
import { registerSoftware } from './routes/software.js';
import { registerGitCredentials } from './routes/git-credentials.js';
import { registerRegistryCredentials } from './routes/registry-credentials.js';
import { registerForges } from './routes/forges.js';
import { registerDbTools } from './routes/db-tools.js';
import { registerServices } from './routes/services.js';
import { registerServiceInstances } from './routes/service-instances.js';
import { registerExports } from './routes/exports.js';
import { registerMcp } from './routes/mcp.js';
import { AgentHub } from './services/agent-hub.js';
import { routeAgent } from './agent-router.js';
import { guardOrchestrator } from './orchestrator-guard.js';
import { registerUploads } from './routes/uploads.js';
import { registerImports } from './routes/imports.js';
import { registerModules } from './routes/modules.js';
import { registerDns } from './routes/dns.js';
import { registerCerts } from './routes/certs.js';
import { CloudflareDns, detectPublicIp, FakeDns, PowerDns } from './lib/dns.js';
import { publicResolver } from './routes/domains.js';
import { fakeAcme } from './lib/acme-fake.js';
import { STALE_PAGE_SCRIPT, uiEntry } from './lib/web-ui.js';

const demoCf = new FakeDns('cloudflare', ['boulangerie-kouadio.ci', 'garage-bamba.ci']);
/** Demo: Let's Encrypt simulated in-process, validating the TXT records written in the simulated Cloudflare zones. */
function demoAcme(): Ctx['acme'] {
  const acme = fakeAcme(async (name) => [...demoCf.zones.values()].flatMap((z) => z.records.filter((r) => r.type === 'TXT' && r.name === name).map((r) => r.content)));
  return { directory: acme.directory, fetch: acme.fetch, waitMs: 0, pollMs: 200 };
}
function demoDns(): Ctx['dns'] {
  const cf = demoCf;
  return { cloudflare: (t: string) => (t.length >= 20 ? cf : new FakeDns('cloudflare', [], false)), local: new FakeDns('local'), target: process.env.DNS_TARGET ?? '203.0.113.10' };
}
import { registerAccess } from './routes/access.js';
import { registerAutomation } from './routes/automation.js';
import { registerSecurity } from './routes/security.js';
import { registerFiles } from './routes/files.js';
import { registerServerMoves } from './routes/server-moves.js';
import { registerManage } from './routes/manage.js';
import { registerProfile } from './routes/profile.js';
import { registerDomains, type Resolver } from './routes/domains.js';
import { registerCron } from './routes/cron.js';
import { registerMail } from './routes/mail.js';
import { registerNotifications } from './routes/notifications.js';
import { registerActivity } from './routes/activity.js';
import { registerUsage } from './routes/usage.js';
import { registerDatabase } from './routes/database.js';
import { registerMailboxes, type MailResolver } from './routes/mailboxes.js';
import { registerMailboxData } from './routes/mailbox-data.js';
import { registerMailMigration } from './routes/mail-migration.js';
import { registerMailBackups } from './routes/mail-backups.js';
import { registerObservability } from './routes/observability.js';
import { registerWordpress } from './routes/wordpress.js';
import { registerServer } from './routes/server.js';
import { registerUpdates } from './routes/updates.js';
import { registerPanelAddress } from './routes/panel-address.js';
import { registerTokens } from './routes/tokens.js';
import { registerTeam } from './routes/team.js';
import { registerAiAccess } from './routes/ai-access.js';
import { TokenGuard } from './services/token-guard.js';
import { registerAnnouncements } from './routes/announcements.js';
import { registerThemes } from './routes/themes.js';
import { registerWebhooks } from './routes/webhooks.js';
import { registerMonitoring } from './routes/monitoring.js';
import { registerBackupDeletions } from './routes/backup-deletions.js';
import { registerBackups } from './routes/backups.js';
import { HostAgent } from './agent-host.js';
import { registerTerminal } from './routes/terminal.js';
import { registerServerTerminal } from './routes/server-terminal.js';
import { registerSecurityTools } from './routes/security-tools.js';
import { registerServerUpkeep } from './routes/server-upkeep.js';
import { registerNetworkSecurity } from './routes/network-security.js';
import { loadEgressPolicy } from './lib/egress.js';
import { isBanned, loadIpBans } from './services/ip-bans.js';
import { registerCapacity } from './routes/capacity.js';
import { registerFirewall } from './routes/firewall.js';
import websocket from '@fastify/websocket';
import { FakeMailServer, StalwartMailServer, type MailServer } from './mailserver.js';
import { applyCatalogOverrides } from './services/automation.js';
import { startWorker } from './services/operations.js';
import { startCloudLink } from './services/cloud-link.js';
import type { Ctx } from './app-context.js';
import { t } from './lib/i18n.js';
import { configureAiJournal } from './lib/ai-journal.js';
import { registerOAuth } from './routes/oauth.js';
import { registerAiDeploy } from './routes/ai-deploy.js';
import { registerAiApprovals } from './routes/ai-approvals.js';
import { clientIpPolicy, dockerGateways } from './lib/client-ip.js';
import { loggedUrl } from './lib/logged-url.js';

export interface BuildOptions {
  cfg?: Partial<Config>;
  orch?: Orchestrator;
  agent?: Agent;
  mailer?: Mailer;
  pollMs?: number;
  logger?: boolean;
  /** DNS resolver for domain checks (tests inject a fake). */
  resolver?: Resolver;
  txtResolver?: { resolveTxt(h: string): Promise<string[][]> };
  mailServer?: MailServer;
  mailResolver?: MailResolver;
  /** Remote IMAP connections of mailbox imports (tests inject an in-memory source). */
  mailImport?: Ctx['mailImport'];
  probe?: import('./services/uptime.js').HttpProbe;
  httpChecker?: import('./services/httpcheck.js').HttpChecker;
  forgeFetch?: import('./lib/forges.js').ForgeFetch;
  originProbe?: import('./routes/certs.js').OriginProbe;
  acme?: Ctx['acme'];
  moduleFetch?: typeof fetch;
  dns?: Ctx['dns'];
  /** Start the demo SSH gateway when no real one is configured (default: outside production and tests). */
  terminalDemo?: boolean;
  /** Extension module discovery and licence keys (tests point to a built module and a throwaway key). */
  extensions?: ExtensionOptions;
}

/** Stalwart as the mail stack starts it: the panel's administrator account, over the stack's own network. */
export function stalwartOptions(e = process.env) {
  if (!e.STALWART_URL || !e.STALWART_MASTER_USER || !e.STALWART_MASTER_PASSWORD) return null;
  return { url: e.STALWART_URL, user: e.STALWART_MASTER_USER, password: e.STALWART_MASTER_PASSWORD, imapHost: e.STALWART_IMAP_HOST ?? 'stalwart', imapPort: Number(e.STALWART_IMAP_PORT ?? 993), servername: e.MAIL_HOSTNAME };
}

// Validation messages in French (they are shown as-is in the interface).
z.config(z.locales.fr());

export async function buildApp(opts: BuildOptions = {}) {
  const cfg = { ...loadConfig(), ...opts.cfg };
  configureAiJournal(cfg.appKey);
  const db = await openDb(cfg.databaseUrl);
  const mig = await migrate(db);
  // Allowed network targets (SSRF protection) and IP bans apply from the first request.
  await loadEgressPolicy(db);
  await loadIpBans(db);
  if (opts.logger && process.env.STALWART_URL && !stalwartOptions()) console.error(t('Mail server not reachable: STALWART_URL needs STALWART_MASTER_USER and STALWART_MASTER_PASSWORD. The mailboxes shown are a simulation.'));
  if (opts.logger && mig.from !== null && mig.from < mig.to) console.log(t('Taking over existing data: schema {from} → {to}', { from: mig.from, to: mig.to }));
  // Domains recorded before the domain checks: say which ones a site or service holds against the rules (also in the security advisor).
  if (opts.logger) {
    for (const c of await domainConflicts(db, cfg.publicUrl).catch(() => [])) {
      console.warn(t('Domain to fix: {domain} ({reason}), environments {envs}, services {svcs}', { domain: c.domain, reason: c.reason, envs: c.environments.join(',') || '-', svcs: c.services.join(',') || '-' }));
    }
  }
  const hub = new AgentHub();
  // Real host agent when its socket is configured; otherwise the simulated one (demo data).
  let agent = routeAgent(opts.agent ?? (process.env.AGENT_SOCKET && process.env.AGENT_TOKEN ? new HostAgent(process.env.AGENT_SOCKET, process.env.AGENT_TOKEN) : new FakeAgent({ demo: true })), hub, () => db);
  // Kubernetes: the environments' files, commands and logs go through the cluster API instead of a host agent.
  const k8s = !opts.orch && cfg.orchestrator === 'kubernetes' ? (await import('./k8s/setup.js')).kubernetesEngine(agent, () => db) : null;
  if (k8s) agent = k8s.agent;
  const orch = opts.orch ?? k8s?.orch ?? (cfg.orchestrator === 'coolify'
    ? new CoolifyOrchestrator(cfg.coolifyUrl!, cfg.coolifyToken!, { serverUuid: process.env.COOLIFY_SERVER_UUID, destinationUuid: process.env.COOLIFY_DESTINATION_UUID })
    : cfg.orchestrator === 'native' ? new NativeOrchestrator(() => agent) : new FakeOrchestrator());
  const guarded = guardOrchestrator(orch, () => db);
  const ctx: Ctx = {
    db, cfg, bus: new EventBus(), packs: loadPacks(), orch: guarded,
    tokenGuard: new TokenGuard({ readsPerMinute: cfg.tokenReadsPerMinute, writesPerHour: cfg.tokenWritesPerHour, failuresMax: cfg.tokenFailuresMax }),
    mailer: opts.mailer ?? new RelayMailer(db, cfg),
    agent,
    hub,
    mailServer: opts.mailServer ?? (stalwartOptions() ? new StalwartMailServer(stalwartOptions()!) : new FakeMailServer()),
    mailImport: opts.mailImport,
    pollMs: opts.pollMs ?? 1500,
    probe: opts.probe,
    httpChecker: opts.httpChecker,
    forgeFetch: opts.forgeFetch,
    originProbe: opts.originProbe,
    acme: opts.acme ?? (process.env.NAVIRACK_DNS_DEMO === '1' ? demoAcme() : undefined),
    moduleFetch: opts.moduleFetch,
    // NAVIRACK_DNS_DEMO=1 (development, browser tests): simulated Cloudflare account and local DNS.
    dns: opts.dns ?? (process.env.NAVIRACK_DNS_DEMO === '1' ? demoDns() : {
      cloudflare: (token: string) => new CloudflareDns(token),
      local: process.env.PDNS_URL && process.env.PDNS_API_KEY
        ? new PowerDns(process.env.PDNS_URL, process.env.PDNS_API_KEY, (process.env.NAVIRACK_NAMESERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) : null,
      target: process.env.DNS_TARGET?.trim() || null,  // the installer writes an empty DNS_TARGET= when it has no address
    }),
  };
  ctx.bus.setMaxListeners(1000);
  // No DNS_TARGET (the installer leaves it empty): detect the server's public address, so the Domains tab can say
  // where to point a domain instead of "not configured". In the background: start-up never waits for it.
  if (!opts.dns && !ctx.dns.target && process.env.NAVIRACK_DNS_DEMO !== '1' && !process.env.VITEST && process.env.NAVIRACK_DETECT_IP !== '0') {
    void detectPublicIp(cfg.publicUrl, publicResolver()).then((ip) => { if (ip && !ctx.dns.target) ctx.dns.target = ip; }).catch(() => {});
  }

  // Who the client is: trusted proxies, never the Docker gateway, Cloudflare's CF-Connecting-IP (lib/client-ip.ts).
  const clientIp = clientIpPolicy(cfg.trustProxy, cfg.trustProxyExplicit ?? [], cfg.dockerGateways ?? (process.env.VITEST ? [] : dockerGateways()));
  const app = Fastify({
    // Never log the secrets carried in the addresses: /hooks/k/<secret>/…, /dbtools/<session>/…
    logger: opts.logger ? { serializers: { req: (r: any) => ({ method: r.method, url: loggedUrl(String(r.url)), ip: r.ip }) } } : false, trustProxy: clientIp.trust, bodyLimit: 2 * 1024 * 1024 });
  // Every route, as registered: the isolation matrix test walks this list so a new route cannot skip it.
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', (r) => { for (const m of [r.method].flat()) if (m !== 'HEAD') routes.push({ method: m, url: r.url }); });
  // Browser protections on every answer: no framing by other sites (clickjacking of the panel), no MIME
  // sniffing, no referrer to other sites, HTTPS remembered when the panel is served over HTTPS. Pages
  // also get a content policy: scripts only from the panel itself.
  const hsts = cfg.publicUrl.startsWith('https://');
  // Banned addresses (services/ip-bans.ts) get nothing from the panel but its health check and the servers' agents.
  // First hook: req.ip is read by everything after it (limits, bans, audit).
  app.addHook('onRequest', async (req) => { clientIp.rewrite(req.raw); });
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/healthz' || req.url.startsWith('/api/agent/') || req.url.startsWith('/hooks/')) return;
    if (await isBanned(ctx.db, req.ip)) return reply.code(403).header('cache-control', 'no-store').send({ error: t('This address is blocked after too many failed sign-ins. Try again later or ask the platform to lift it.') });
  });
  // Entry file of the web interface in place: an open page compares it with its own to know it has been updated.
  const web = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  const servedUi = uiEntry(web);
  app.addHook('onSend', async (req, reply, payload) => {
    const ui = servedUi();
    if (ui) reply.header('x-navirack-ui', ui);
    reply.header('x-content-type-options', 'nosniff');
    // The version that answered: its absence tells an open page that the proxy answers for a restarting panel.
    if (req.url.startsWith('/api/')) reply.header('x-navirack-version', APP_VERSION);
    // Database managers (routes/db-tools.ts) set their own, sandboxed, policy.
    if (req.routeOptions.url?.startsWith('/dbtools/') && req.url.startsWith('/dbtools/')) return payload;
    reply.header('referrer-policy', 'same-origin');
    reply.header('x-frame-options', 'SAMEORIGIN');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (hsts) reply.header('strict-transport-security', 'max-age=31536000');
    if (String(reply.getHeader('content-type') ?? '').startsWith('text/html')) {
      reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
    }
    return payload;
  });
  // Web terminal gateway: the configured ContainerSSH, or the demo gateway for development.
  if (cfg.terminalSshHost) ctx.terminalTarget = { host: cfg.terminalSshHost, port: cfg.terminalSshPort, fingerprint: cfg.terminalHostFingerprint };
  else if (opts.terminalDemo ?? (process.env.NODE_ENV !== 'production' && !process.env.VITEST)) {
    const { startDemoGateway } = await import('./services/terminal-demo.js');
    const g = await startDemoGateway(ctx);
    ctx.terminalTarget = { host: '127.0.0.1', port: g.port };
    app.addHook('onClose', async () => g.close());
  }
  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, details: err.details });
    if (err instanceof ZodError) return reply.code(422).send({ error: t('Invalid data'), details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    const status = (err as any).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    app.log.error(err);
    return reply.code(500).send({ error: 'Erreur interne' });
  });
  app.get('/healthz', async () => ({ ok: true, version: APP_VERSION, schema: SCHEMA_VERSION, orchestrator: orch.name, agent: ctx.agent.name }));
  registerApi(app, ctx);
  registerAuth(app, ctx);
  registerAccess(app, ctx);
  registerAutomation(app, ctx);
  registerSecurity(app, ctx);
  registerFiles(app, ctx);
  registerManage(app, ctx);
  registerProfile(app, ctx);
  registerDomains(app, ctx, { resolver: opts.resolver });
  registerCron(app, ctx);
  registerMail(app, ctx, { txtResolver: opts.txtResolver, resolver: opts.resolver });
  registerNotifications(app, ctx);
  registerActivity(app, ctx);
  registerUsage(app, ctx);
  registerDatabase(app, ctx);
  registerMailboxes(app, ctx, { resolver: opts.mailResolver });
  registerMailboxData(app, ctx);
  registerMailMigration(app, ctx);
  registerMailBackups(app, ctx);
  registerObservability(app, ctx);
  registerWordpress(app, ctx);
  registerServer(app, ctx);
  registerUpdates(app, ctx);
  registerPanelAddress(app, ctx, { resolver: opts.resolver });
  registerTokens(app, ctx);
  registerTeam(app, ctx);
  registerAiAccess(app, ctx);
  registerAnnouncements(app, ctx);
  registerThemes(app, ctx);
  registerWebhooks(app, ctx);
  registerMonitoring(app, ctx);
  registerBackups(app, ctx);
  registerBackupDeletions(app, ctx);
  registerTerminal(app, ctx);
  registerServerTerminal(app, ctx);
  registerSecurityTools(app, ctx);
  registerServerUpkeep(app, ctx);
  registerNetworkSecurity(app, ctx);
  registerFirewall(app, ctx);
  registerCapacity(app, ctx);
  registerImports(app, ctx);
  registerUploads(app, ctx);
  registerModules(app, ctx);
  registerDns(app, ctx);
  registerCerts(app, ctx);
  registerServers(app, ctx);
  registerSoftware(app, ctx);
  registerPreferences(app, ctx);
  registerSearch(app, ctx);
  registerLists(app, ctx);
  registerGitCredentials(app, ctx);
  registerRegistryCredentials(app, ctx);
  registerForges(app, ctx);
  registerServices(app, ctx);
  registerServiceInstances(app, ctx);
  registerDbTools(app, ctx);
  registerExports(app, ctx);
  registerOAuth(app, ctx);
  registerAiDeploy(app, ctx, { resolver: opts.resolver });
  registerAiApprovals(app, ctx);
  registerMcp(app, ctx);
  registerServerMoves(app, ctx);
  // Private modules (e.g. hosting providers): loaded only when present and licensed; the core works the same without.
  ctx.extensions = await setupExtensions(app, ctx, opts.extensions);
  await applyCatalogOverrides(ctx);

  // Serve the built web UI (single-page app) when present.
  if (existsSync(web)) {
    // wildcard: files are looked up on each request, so a rebuilt UI is served without restart.
    await app.register(fstatic, {
      root: web, wildcard: true, preCompressed: true, // serves .br / .gz built by scripts/compress-assets.mjs
      setHeaders: (res: any, path: string) => (typeof res.header === 'function' ? res.header.bind(res) : res.setHeader.bind(res))('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'),
    });
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split('?')[0];
      if (path.startsWith('/api/') || path.startsWith('/hooks/')) return reply.code(404).send({ error: 'Introuvable' });
      // Page code of a former version, asked by a page opened before an update: reload that page instead of leaving it blank.
      if (/^\/assets\/[\w.-]+\.js$/.test(path)) return reply.header('cache-control', 'no-store').type('text/javascript; charset=utf-8').send(STALE_PAGE_SCRIPT);
      // A missing asset must be a 404, never the HTML page (avoids MIME errors after a deploy).
      if (path.startsWith('/assets/') || /\.[a-z0-9]{2,5}$/i.test(path)) return reply.code(404).send('Not found');
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }
  return { app, ctx, routes };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { app, ctx } = await buildApp({ logger: true }).catch((e) => {
    if (e instanceof DowngradeError) { console.error(`\n${e.message}\n`); process.exit(3); }
    throw e;
  });
  const stopWorker = startWorker(ctx);
  // Navirack Cloud heartbeat, only when the install command linked this panel to a Cloud account.
  const stopCloudLink = startCloudLink(ctx);
  const port = Number(process.env.PORT ?? 3001);
  await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
  // On stop (update, restart), let the operation in progress finish within the stop grace period (stack.yml);
  // whatever is still cut short is closed as interrupted at the next start (recoverInterrupted).
  const drainMs = Number(process.env.NAVIRACK_STOP_DRAIN_MS ?? 50_000);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return; stopping = true;
    stopCloudLink();
    await Promise.race([stopWorker(), new Promise((r) => setTimeout(r, drainMs))]);
    // An open page keeps its event stream forever: without this, one browser tab held every restart until Docker killed the
    // panel (stop_grace_period, one minute offline). Requests being answered get two seconds, then the page reconnects.
    const cut = setTimeout(() => app.server.closeAllConnections(), 2000);
    await app.close(); clearTimeout(cut); await ctx.db.close(); process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
