/**
 * Autonomous deployment by AI agents (phase 2): analyse a project, compute a plan without any effect, apply it once
 * with its fingerprint, then verify the result and diagnose a failure.
 *
 *   POST /api/ai/analyze                  N0  what the project is and how Navirack would run it
 *   POST /api/ai/plans                    N0  plan (no effect): stored 30 min, bound to its fingerprint
 *   GET  /api/ai/plans/:id                N0
 *   POST /api/ai/plans/:id/apply          N2  creates the site or redeploys the environment the plan names, once
 *   PUT  /api/environments/:id/build      N2  build mode: pack or the project's own Dockerfile (people too)
 *   GET  /api/environments/:id/verify     N0  deployment, container, DNS and HTTPS of each domain, with a verdict
 *   GET  /api/environments/:id/diagnose   N0  error lines of the last failed deployment, likely causes, rollback target
 *
 * What an agent can never do here: change the domains of an existing environment (N3), read or write a secret value
 * (missing variables are filled in by the owner in the panel; only app secrets with no outside meaning are generated),
 * reach a site outside its access, or apply a plan someone changed (fingerprint = HMAC of the stored plan).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { envFor, isStaff, type Actor, type Ctx } from '../app-context.js';
import { audit, HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';
import { canonical } from '../lib/ai-journal.js';
import { analyzeProject, MAX_LISTED_FILES, MAX_MANIFEST_FILE, type ProjectAnalysis } from '../lib/project-analysis.js';
import { createDeployment } from '../services/operations.js';
import { checkDomain, normalizeDomain, type DnsStatus, type Resolver } from './domains.js';
import { serverTarget } from './certs.js';
import { createSite, dockerfilePathSchema } from './api.js';
import { loadCatalog } from '../lib/service-catalog.js';
import { AI_PLAN_HEADER, AI_PLAN_SECRET, MCP_INTERNAL_HEADER, MCP_INTERNAL_SECRET } from '../services/token-guard.js';

/** Catalogue service created for each kind of database the analysis finds. */
const DB_SERVICE: Record<ProjectAnalysis['databases'][number], string> = { postgresql: 'postgresql', mysql: 'mysql', redis: 'valkey', mongodb: 'mongodb' };

const me = (req: FastifyRequest): Actor => { if (!req.actor) throw new HttpError(401, t('Not signed in')); return req.actor; };
const id = z.coerce.number().int().positive();
export const PLAN_TTL_MIN = 30;
const DOMAIN = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;

const manifestSchema = z.object({
  files: z.array(z.string().max(300)).max(MAX_LISTED_FILES),
  contents: z.record(z.string(), z.string().max(MAX_MANIFEST_FILE)).optional(),
});
const buildSchema = z.object({
  build_mode: z.enum(['pack', 'dockerfile']),
  dockerfile_path: dockerfilePathSchema.nullable().optional(),
  app_port: z.number().int().min(1).max(65535).nullable().optional(),
});
const planSchema = z.object({
  manifest: manifestSchema,
  git_repo: z.string().max(500).regex(/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\/-]+$/, t('Public HTTPS Git address expected (https://host/owner/repo)')),
  git_branch: z.string().regex(/^[A-Za-z0-9._\/-]{1,100}$/).refine((s) => !s.startsWith('-') && !s.includes('..')).default('main'),
  environment_id: z.number().int().positive().optional(),
  new_site: z.object({ client_id: z.number().int().positive().optional(), name: z.string().min(2).max(60), domain: z.string().max(253) }).optional(),
  overrides: z.object({
    build_mode: z.enum(['pack', 'dockerfile']), pack: z.string().max(30), dockerfile_path: dockerfilePathSchema,
    app_port: z.number().int().min(1).max(65535), runtime_branch: z.string().max(20),
  }).partial().optional(),
}).refine((b) => !!b.environment_id !== !!b.new_site, t('Give either environment_id or new_site'));

export interface DeployPlan {
  version: 1;
  target: { kind: 'new_site'; client_id: number; name: string; domain: string } | { kind: 'environment'; environment_id: number; name: string; site: string; production: boolean };
  source: { git_repo: string; git_branch: string };
  build: { mode: 'pack' | 'dockerfile'; pack: string; runtime_branch: string | null; runtime_variant: string | null; preset: string | null; dockerfile_path: string | null; port: number | null };
  secrets_generated: string[];
  /** Private databases created beside a new site and connected to it (their variables reach the site). */
  databases: { kind: string; service: string; variables: string[] }[];
  variables_missing: string[];
  domain_check: DnsStatus | null;
  analysis: Pick<ProjectAnalysis, 'kind' | 'framework' | 'databases' | 'confidence'>;
  steps: string[];
  warnings: string[];
  blockers: string[];
}

/** Error lines of a failed build or start, matched to a likely cause and what to do. */
const HINTS: [RegExp, string][] = [
  [/npm ci can only install|package-lock\.json.*(missing|not found)|ENOLOCK/i, t('No package-lock.json in the repository: commit it, or change the install command.')],
  [/Cannot find module '([^']+)'|ERR_MODULE_NOT_FOUND/i, t('A Node module is missing: add it to the dependencies in package.json.')],
  [/ModuleNotFoundError: No module named/i, t('A Python module is missing: add it to requirements.txt.')],
  [/COPY failed|failed to compute cache key|"\/[^"]+": not found/i, t('A COPY line of the Dockerfile names a missing file: paths are relative to the repository root.')],
  [/Dockerfile \S+ not found in the repository|invalid project Dockerfile path/i, t('The Dockerfile path is wrong: give its path from the repository root.')],
  [/git (clone|fetch|checkout).*code \d+|could not read Username|Repository not found|Authentication failed/i, t('The repository cannot be read: check its address and branch, and that it is public or that the panel has access to it.')],
  [/no space left on device/i, t('The server disk is full: free space before deploying again.')],
  [/out of memory|OOMKilled|exit code 137|JavaScript heap out of memory|\bKilled\b/i, t('The build or the application ran out of memory: raise the memory limit or lower the build\'s needs.')],
  [/EADDRINUSE|address already in use/i, t('The port is already used inside the container: the application must listen on a single port.')],
  [/health ?check|unhealthy|not answering|connection refused/i, t('The application did not answer on its port: check that it listens on 0.0.0.0 and on the port given in the build settings (app_port).')],
  [/permission denied/i, t('Permission denied: the image may write outside its folders, or run as a user without rights on them.')],
];

export function diagnoseLines(lines: string[]): { cause: string; line: string }[] {
  const out: { cause: string; line: string }[] = [];
  for (const [re, cause] of HINTS) {
    const line = lines.find((l) => re.test(l));
    if (line && !out.some((o) => o.cause === cause)) out.push({ cause, line: line.slice(0, 300) });
  }
  return out;
}

export function registerAiDeploy(app: FastifyInstance, ctx: Ctx, opts: { resolver?: Resolver } = {}) {
  const { db } = ctx;
  const sign = (plan: DeployPlan) => createHmac('sha256', ctx.cfg.appKey).update(`ai-plan:${canonical(plan)}`).digest('base64url');
  const target = async (envId: number | null) => (envId ? await serverTarget(db, envId, ctx.dns.target ?? null) : ctx.dns.target) ?? undefined;
  const dns = (domain: string, envId: number | null) => target(envId).then((tg) => opts.resolver ? checkDomain(domain, tg, opts.resolver) : checkDomain(domain, tg));

  /** What a new site created by this actor may be: the access must cover the whole client, production included. */
  const newSiteScope = (a: Actor, clientId: number) => {
    const ai = a.token?.ai;
    if (!isStaff(a) && !(a.clientId === clientId && a.clientRole === 'owner')) throw new HttpError(403, t('Only the account owner can create a site'));
    if (!ai) return;
    if (ai.clientIds.length && !ai.clientIds.includes(clientId)) throw new HttpError(404, t('Customer'));
    if (ai.siteIds.length) throw new HttpError(403, t('This AI access is limited to some sites: it cannot create a new one'));
    if (ai.nonProduction) throw new HttpError(403, t('This AI access is limited to non-production environments'));
    for (const p of ['deploy', 'settings']) if (!ai.permissions.includes(p)) throw new HttpError(403, t('This AI access does not have the permission “{perm}”', { perm: p }));
  };

  app.post('/api/ai/analyze', async (req) => {
    me(req);
    return analyzeProject(ctx.packs, manifestSchema.parse(req.body));
  });

  app.post('/api/ai/plans', async (req) => {
    const a = me(req);
    const b = planSchema.parse(req.body);
    const an = analyzeProject(ctx.packs, b.manifest);
    const o = b.overrides ?? {};
    const warnings = [...an.warnings];
    const blockers: string[] = [];

    const mode = o.build_mode ?? (an.kind === 'dockerfile' ? 'dockerfile' : 'pack');
    let packId = o.pack ?? an.pack ?? (mode === 'dockerfile' ? 'static' : null);
    const pack = packId ? ctx.packs.get(packId) : undefined;
    if (!pack || !pack.modes.includes('git')) { blockers.push(t('No way to build this project: add a Dockerfile, or name a technology (overrides.pack).')); packId = packId ?? 'static'; }
    if (an.kind === 'compose' && mode !== 'dockerfile') blockers.push(t('Docker Compose projects without a Dockerfile are not supported yet: add a Dockerfile for the web service.'));
    const sameAnalysis = !o.pack || o.pack === an.pack;
    const build: DeployPlan['build'] = {
      mode, pack: packId!, dockerfile_path: mode === 'dockerfile' ? (o.dockerfile_path ?? an.dockerfile_path ?? 'Dockerfile') : null,
      runtime_branch: mode === 'pack' ? (o.runtime_branch ?? (sameAnalysis ? an.runtime_branch : null)) : null,
      runtime_variant: mode === 'pack' && sameAnalysis ? an.runtime_variant : null,
      preset: mode === 'pack' && sameAnalysis ? an.preset : null,
      port: o.app_port ?? (mode === 'dockerfile' ? an.port : null),
    };
    if (mode === 'dockerfile' && !build.port) blockers.push(t('Give the port the application listens on (overrides.app_port): the Dockerfile declares none.'));
    if (mode === 'pack' && an.pack === 'node' && !an.start_command && sameAnalysis) warnings.push(t('No start command found: the pack default is used.'));

    let tg: DeployPlan['target'];
    let domainCheck: DnsStatus | null = null;
    if (b.new_site) {
      const clientId = b.new_site.client_id ?? a.clientId;
      if (!clientId) throw new HttpError(422, t('Give the customer (new_site.client_id)'));
      newSiteScope(a, clientId);
      const domain = normalizeDomain(b.new_site.domain);
      if (!DOMAIN.test(domain)) throw new HttpError(422, t('Invalid domain: {value}', { value: domain }));
      const taken = (await db.query(`SELECT 1 FROM environments e, jsonb_array_elements_text(e.domains) d WHERE d = $1 LIMIT 1`, [domain])).rows.length;
      if (taken) blockers.push(t('Already used by another site: {value}', { value: domain }));
      domainCheck = await dns(domain, null);
      if (domainCheck.status === 'mismatch') blockers.push(t('{domain} points elsewhere ({found}): point it to this server first.', { domain, found: domainCheck.found.join(', ') }));
      else if (domainCheck.status === 'unresolved' || domainCheck.status === 'unknown') warnings.push(t('{domain} does not point to this server yet: the site deploys, HTTPS comes once the DNS record exists.', { domain }));
      const plan = (await db.query(`SELECT c.status, p.max_sites, (SELECT count(*)::int FROM sites s WHERE s.client_id=c.id) AS n FROM clients c JOIN plans p ON p.id=c.plan_id WHERE c.id=$1`, [clientId])).rows[0];
      if (!plan) throw new HttpError(404, t('Customer'));
      if (plan.status !== 'active') blockers.push(t('Suspended customer'));
      if (plan.n >= plan.max_sites) blockers.push(t('Plan limit reached ({max_sites} sites)', { max_sites: plan.max_sites }));
      tg = { kind: 'new_site', client_id: clientId, name: b.new_site.name, domain };
    } else {
      const env = await envFor(db, a, b.environment_id!, 'deploy');
      if (env.git_repo && env.git_repo !== b.git_repo) blockers.push(t('This environment deploys another repository: changing it is done in the panel.'));
      if (!env.git_repo) blockers.push(t('This environment is not deployed from Git: changing it is done in the panel.'));
      if (env.runtime_pack !== build.pack && build.mode === 'pack') blockers.push(t('This environment runs {value}: changing the technology is done in the panel.', { value: env.runtime_pack }));
      tg = { kind: 'environment', environment_id: env.id, name: env.name, site: env.site_name, production: env.name === 'production' };
      if (tg.production) warnings.push(t('This replaces the live version of a production site: ask the user before applying.'));
    }

    const secrets = an.env.filter((v) => v.generate).map((v) => v.name);
    // A new site gets its databases from the service catalogue (native engine): private to it, connected at once.
    const databases: DeployPlan['databases'] = [];
    if (tg.kind === 'new_site' && an.databases.length && (ctx.orch.name === 'native' || ctx.orch.name === 'fake')) {
      const catalog = (await loadCatalog()).entries;
      for (const kind of an.databases) {
        const entry = catalog.find((e) => e.id === DB_SERVICE[kind]);
        if (entry) databases.push({ kind, service: entry.id, variables: Object.keys(entry.provides?.variables ?? {}) });
      }
      if (databases.length) {
        const old = t('The code seems to use a database ({value}): it is not created automatically yet, create it in the panel.', { value: an.databases.join(', ') });
        const i = warnings.indexOf(old);
        if (i >= 0) warnings.splice(i, 1);
      }
    }
    const provided = new Set(databases.flatMap((d) => d.variables));
    const missing = an.env.filter((v) => v.required && !provided.has(v.name)).map((v) => v.name);
    const steps = [
      tg.kind === 'new_site' ? t('Create the site “{name}” on {domain}', { name: tg.name, domain: tg.domain }) : t('Redeploy the environment {name} of {site}', { name: tg.name, site: tg.site }),
      build.mode === 'dockerfile' ? t('Build with the project Dockerfile ({path}), port {port}', { path: build.dockerfile_path!, port: String(build.port) })
        : t('Build with the {pack} pack {branch}', { pack: build.pack, branch: build.runtime_branch ?? '' }),
      ...(secrets.length && tg.kind === 'new_site' ? [t('Generate the secrets {value}', { value: secrets.join(', ') })] : []),
      ...databases.map((d) => t('Create a private {service} database and connect it ({value})', { service: d.service, value: d.variables.filter((v) => /URL|URI/.test(v)).join(', ') || d.variables[0] || '' })),
      t('Deploy {repo} @ {branch}', { repo: b.git_repo, branch: b.git_branch }),
      t('Check the deployment, DNS and HTTPS (verify_site)'),
    ];
    const plan: DeployPlan = {
      version: 1, target: tg, source: { git_repo: b.git_repo, git_branch: b.git_branch }, build,
      secrets_generated: tg.kind === 'new_site' ? secrets : [], databases, variables_missing: missing, domain_check: domainCheck,
      analysis: { kind: an.kind, framework: an.framework, databases: an.databases, confidence: an.confidence },
      steps, warnings, blockers,
    };
    if (blockers.length) return { plan_id: null, applicable: false, plan };
    const fingerprint = sign(plan);
    const row = (await db.query(`INSERT INTO ai_plans (user_id, token_id, fingerprint, plan, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5)) RETURNING id, expires_at`,
      [a.id, a.token?.id ?? null, fingerprint, JSON.stringify(plan), PLAN_TTL_MIN])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, clientId: tg.kind === 'new_site' ? tg.client_id : a.clientId, environmentId: tg.kind === 'environment' ? tg.environment_id : null,
      action: 'ai.plan_created', details: { plan: row.id, target: tg.kind, mode: build.mode, pack: build.pack } });
    return { plan_id: row.id, applicable: true, fingerprint, expires_at: row.expires_at, plan };
  });

  const loadPlan = async (a: Actor, planId: number) => {
    const row = (await db.query(`SELECT * FROM ai_plans WHERE id=$1 AND user_id=$2`, [planId, a.id])).rows[0];
    if (!row) throw new HttpError(404, t('Plan not found'));
    return row;
  };

  app.get('/api/ai/plans/:id', async (req) => {
    const a = me(req);
    const row = await loadPlan(a, id.parse((req.params as any).id));
    return { plan_id: row.id, plan: row.plan, expires_at: row.expires_at, applied_at: row.applied_at, result: row.result };
  });

  app.post('/api/ai/plans/:id/apply', async (req) => {
    const a = me(req);
    const planId = id.parse((req.params as any).id);
    const { fingerprint } = z.object({ fingerprint: z.string().min(10).max(100) }).parse(req.body);
    const row = await loadPlan(a, planId);
    const plan = row.plan as DeployPlan;
    const same = (x: string, y: string) => x.length === y.length && timingSafeEqual(Buffer.from(x), Buffer.from(y));
    // The stored plan must still be the one that was signed, and the caller must hold its fingerprint.
    if (!same(row.fingerprint, sign(plan)) || !same(fingerprint, row.fingerprint)) throw new HttpError(409, t('Fingerprint does not match this plan: compute a new plan'));
    if (row.applied_at) throw new HttpError(409, t('Plan already applied'));
    if (new Date(row.expires_at).getTime() < Date.now()) throw new HttpError(410, t('Plan expired: compute a new plan'));
    if (a.token && row.token_id && row.token_id !== a.token.id) throw new HttpError(403, t('This plan was made with another access'));
    // Applied once, even if two calls race.
    const claimed = (await db.query(`UPDATE ai_plans SET applied_at=now() WHERE id=$1 AND applied_at IS NULL RETURNING id`, [planId])).rows[0];
    if (!claimed) throw new HttpError(409, t('Plan already applied'));
    try {
      let result: { site_id: number; environment_id: number; deployment_id: number };
      const dbErrors: string[] = [];
      if (plan.target.kind === 'new_site') {
        newSiteScope(a, plan.target.client_id);
        const envVars = Object.fromEntries(plan.secrets_generated.map((k) => [k, randomBytes(32).toString('base64url')]));
        const r: any = await createSite(ctx, a, {
          client_id: plan.target.client_id, name: plan.target.name, runtime_pack: plan.build.pack, mode: 'git',
          runtime_branch: plan.build.runtime_branch ?? undefined, runtime_variant: plan.build.runtime_variant ?? undefined, preset: plan.build.preset ?? undefined,
          domain: plan.target.domain, git_repo: plan.source.git_repo, git_branch: plan.source.git_branch,
          build_mode: plan.build.mode, dockerfile_path: plan.build.dockerfile_path ?? undefined, app_port: plan.build.port ?? undefined,
        }, { env_vars: envVars });
        result = { site_id: r.site.id, environment_id: r.environment.id, deployment_id: r.environment.firstDeployment };
        // Databases: through the services route itself (same checks and limits), as a step of this signed plan.
        for (const d of plan.databases ?? []) {
          const res = await app.inject({ method: 'POST', url: '/api/services', payload: { catalog_id: d.service, connect_environment_id: result.environment_id },
            headers: { ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
              'x-forwarded-for': req.ip, [AI_PLAN_HEADER]: AI_PLAN_SECRET, [MCP_INTERNAL_HEADER]: MCP_INTERNAL_SECRET } });
          if (res.statusCode >= 400) dbErrors.push(t('Database {service} not created: {error}', { service: d.service, error: (JSON.parse(res.body || '{}').error ?? res.statusCode) as string }));
          else { const body = JSON.parse(res.body); if (body.deploymentId ?? body.connection) result.deployment_id = (await db.query(`SELECT max(id) AS id FROM deployments WHERE environment_id=$1`, [result.environment_id])).rows[0].id ?? result.deployment_id; }
        }
      } else {
        const env = await envFor(db, a, plan.target.environment_id, 'deploy');
        if (env.git_repo !== plan.source.git_repo) throw new HttpError(409, t('The environment changed since the plan: compute a new plan'));
        if (env.build_mode !== plan.build.mode || (env.dockerfile_path ?? null) !== plan.build.dockerfile_path || (plan.build.port && env.app_port !== plan.build.port)) {
          await envFor(db, a, env.id, 'settings');
          await db.query(`UPDATE environments SET build_mode=$2, dockerfile_path=$3, app_port=COALESCE($4, app_port) WHERE id=$1`, [env.id, plan.build.mode, plan.build.dockerfile_path, plan.build.port]);
        }
        const dep = await createDeployment(ctx, env.id, { trigger: 'api', authorId: a.id, gitRef: plan.source.git_branch });
        result = { site_id: env.site_id, environment_id: env.id, deployment_id: dep.id };
      }
      await db.query(`UPDATE ai_plans SET result=$2 WHERE id=$1`, [planId, JSON.stringify(result)]);
      await audit(db, { actorId: a.id, ip: a.ip, clientId: plan.target.kind === 'new_site' ? plan.target.client_id : a.clientId, environmentId: result.environment_id,
        action: 'ai.plan_applied', details: { plan: planId, ...result, mode: plan.build.mode } });
      return { ...result, ...(dbErrors.length ? { warnings: dbErrors } : {}), next: t('Follow the deployment with deployment_status, then call verify_site.') };
    } catch (e) {
      // Nothing happened: the plan can be applied again (a partial creation is reported by the error itself).
      await db.query(`UPDATE ai_plans SET applied_at=NULL WHERE id=$1 AND result IS NULL`, [planId]);
      throw e;
    }
  });

  app.put('/api/environments/:id/build', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'settings');
    const b = buildSchema.parse(req.body);
    if (b.build_mode === 'dockerfile' && !env.git_repo) throw new HttpError(422, t('The project Dockerfile mode needs a Git repository'));
    const r = (await db.query(`UPDATE environments SET build_mode=$2, dockerfile_path=$3, app_port=$4 WHERE id=$1 RETURNING build_mode, dockerfile_path, app_port`,
      [env.id, b.build_mode, b.build_mode === 'dockerfile' ? (b.dockerfile_path ?? 'Dockerfile') : null, b.app_port ?? null])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, clientId: env.client_id, environmentId: env.id, action: 'environment.build', details: r });
    ctx.bus.publish({ type: 'environment.updated', clientId: env.client_id, environmentId: env.id });
    return { ...r, note: t('Applies at the next deploy.') };
  });

  app.get('/api/environments/:id/verify', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'view');
    const dep = (await db.query(`SELECT id, number, status, created_at, finished_at FROM deployments WHERE environment_id=$1 ORDER BY id DESC LIMIT 1`, [env.id])).rows[0] ?? null;
    const domains: string[] = env.domains ?? [];
    const dnsChecks = await Promise.all(domains.map((d) => dns(d, env.id)));
    const reachable = dnsChecks.filter((c) => c.status === 'ok' || c.status === 'cloudflare').map((c) => c.domain);
    const { defaultHttpChecker } = await import('../services/httpcheck.js');
    const https = dep?.status === 'succeeded' ? await Promise.all(reachable.map((d) => (ctx.httpChecker ?? defaultHttpChecker)(d))) : [];
    let verdict: 'ok' | 'deploying' | 'failed' | 'dns_pending' | 'unreachable' | 'never_deployed';
    let next: string;
    if (!dep) { verdict = 'never_deployed'; next = t('Start a deploy.'); }
    else if (dep.status === 'queued' || dep.status === 'running') { verdict = 'deploying'; next = t('Deploy in progress: check again in a minute.'); }
    else if (dep.status !== 'succeeded') { verdict = 'failed'; next = t('Call diagnose to find the cause; the previous version stays online.'); }
    else if (!reachable.length) { verdict = 'dns_pending'; next = t('The site runs, but no domain points to this server yet: create the DNS record shown in the panel, then check again.'); }
    else if (https.some((h) => h.ok && (h.status ?? 0) < 500)) { verdict = 'ok'; next = t('The site answers over HTTPS.'); }
    else { verdict = 'unreachable'; next = t('The site does not answer over HTTPS yet (certificate being issued, or the application fails): check again in two minutes, then call diagnose.'); }
    return { environment_id: env.id, verdict, next, status: env.status, deployment: dep, dns: dnsChecks, https };
  });

  app.get('/api/environments/:id/diagnose', async (req) => {
    const a = me(req);
    const env = await envFor(db, a, id.parse((req.params as any).id), 'logs');
    const dep = (await db.query(`SELECT id, number, status, finished_at FROM deployments WHERE environment_id=$1 AND status IN ('failed','succeeded','cancelled') ORDER BY id DESC LIMIT 1`, [env.id])).rows[0] ?? null;
    const previous = (await db.query(`SELECT id, number FROM deployments WHERE environment_id=$1 AND status='succeeded' AND image_tag IS NOT NULL ${dep ? 'AND id < $2' : ''} ORDER BY id DESC LIMIT 1`,
      dep ? [env.id, dep.id] : [env.id])).rows[0] ?? null;
    if (!dep) return { environment_id: env.id, deployment: null, causes: [], error_lines: [], rollback_to: null };
    const lines = (await db.query(`SELECT line, level FROM deployment_logs WHERE deployment_id=$1 ORDER BY id DESC LIMIT 400`, [dep.id])).rows.reverse();
    const errors = lines.filter((l: any) => l.level === 'error' || /error|failed|fatal|exception/i.test(l.line)).map((l: any) => String(l.line));
    const causes = dep.status === 'failed' ? diagnoseLines(lines.map((l: any) => String(l.line))) : [];
    return {
      environment_id: env.id, deployment: dep, causes, error_lines: errors.slice(-40), tail: lines.slice(-20).map((l: any) => String(l.line)),
      rollback_to: dep.status === 'failed' ? null : previous, previous_success: previous,
      advice: dep.status === 'failed'
        ? t('The previous version stays online. Fix the cause in the code, push it, then compute a new plan.')
        : t('The last deploy succeeded: if the site misbehaves, read get_logs, or roll back to previous_success with rollback.'),
    };
  });
}
