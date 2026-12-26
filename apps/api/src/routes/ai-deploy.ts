/**
 * Autonomous deployment by AI agents: analyse a project, compute a plan without any effect, apply it once with its
 * fingerprint, then verify the result and diagnose a failure. The code comes from a public or private Git repository
 * (Git access of the customer), a repository of a connected forge account, a ready-made image (optionally from a
 * private registry) or a Dockerfile written by the agent; the accesses themselves are only created in the panel.
 *
 *   POST /api/ai/analyze                  N0  what the project is and how Navirack would run it
 *   POST /api/ai/plans                    N0  plan (no effect): stored 30 min, bound to its fingerprint
 *   GET  /api/ai/plans/:id                N0
 *   GET  /api/ai/services/:id             N0  state of a service a plan created (compose), without its variables
 *   GET  /api/ai/sources                  N0  Git accesses, registry accesses and forge connections a plan can use (ids, no secret)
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
import { analyzeProject, dockerfilePort, MAX_LISTED_FILES, MAX_MANIFEST_FILE, type ProjectAnalysis } from '../lib/project-analysis.js';
import { createDeployment } from '../services/operations.js';
import { checkDomain, normalizeDomain, type DnsStatus, type Resolver } from './domains.js';
import { serverTarget } from './certs.js';
import { createSite, dockerfilePathSchema, gitRepoSchema, inlineDockerfileSchema } from './api.js';
import { isImageRef } from '../lib/image-ref.js';
import { forgeRepos, isRepoFullName } from '../lib/forges.js';
import { parseGitAddress } from '../lib/git-source.js';
import { assertCredentialUsable } from '../services/git-credentials.js';
import { assertRegistryUsable } from '../services/registry-credentials.js';
import { accessOf, forgeFetchOf, prepareForgeRepo, usableForge } from '../services/forges.js';
import { loadCatalog, resolveVariables } from '../lib/service-catalog.js';
import { importCompose } from '../lib/compose-import.js';
import { canImportInto, checkImportSource, displaySource, importSourceSchema } from './imports.js';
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
const positive = z.number().int().positive();
const planSchema = z.object({
  /** The project's files (names, and the content of a few manifests): needed to build from code, not for a ready-made image. */
  manifest: manifestSchema.optional(),
  /** Git repository: public over HTTPS, or private (HTTPS or SSH) with a Git access of the customer (git_credential_id). */
  git_repo: gitRepoSchema.optional(),
  git_branch: z.string().regex(/^[A-Za-z0-9._\/-]{1,100}$/).refine((s) => !s.startsWith('-') && !s.includes('..')).optional(),
  git_credential_id: positive.optional(),
  /** A repository of a forge account connected in the panel: the deploy key and push webhook are added at apply. */
  forge: z.object({ connection_id: positive, repo: z.string().max(200).refine(isRepoFullName, t('Invalid repository name')) }).optional(),
  /** A ready-made image (registry/name:tag or @sha256 digest), nothing built from code. */
  image: z.string().max(300).refine(isImageRef, t('Invalid image reference')).optional(),
  /** A Dockerfile written by the agent, with git_repo as its build context if given. */
  inline_dockerfile: inlineDockerfileSchema.optional(),
  /** Private registry access for the images the build pulls (image, inline or project Dockerfile). */
  registry_credential_id: positive.optional(),
  /** A Docker Compose file made of images (no build): runs as a service of the customer, with the domain on its web container. */
  compose: z.string().min(1).max(256 * 1024).optional(),
  /** A ZIP or tar archive of a PHP or static site (https:// link the server downloads), imported after the first deploy. */
  archive_url: importSourceSchema.refine((v) => v.startsWith('https://'), t('https:// link expected')).optional(),
  environment_id: z.number().int().positive().optional(),
  new_site: z.object({ client_id: z.number().int().positive().optional(), name: z.string().min(2).max(60), domain: z.string().max(253) }).optional(),
  overrides: z.object({
    build_mode: z.enum(['pack', 'dockerfile']), pack: z.string().max(30), dockerfile_path: dockerfilePathSchema,
    app_port: z.number().int().min(1).max(65535), runtime_branch: z.string().max(20),
  }).partial().optional(),
}).refine((b) => !!b.environment_id !== !!b.new_site, t('Give either environment_id or new_site'))
  .refine((b) => [b.git_repo && !b.inline_dockerfile, b.forge, b.image, b.inline_dockerfile, b.compose, b.archive_url].filter(Boolean).length === 1,
    t('Give one source: git_repo, forge, image, inline_dockerfile (with git_repo as its build context if needed), compose or archive_url'))
  .refine((b) => !b.git_credential_id || !!b.git_repo, t('git_credential_id goes with git_repo'))
  .refine((b) => !!b.image || !!b.inline_dockerfile || !!b.compose || !!b.manifest || (!!b.archive_url && !!b.overrides?.pack), t('Give the project files (manifest) so the project can be analysed'));

type SourceKind = 'git' | 'forge' | 'image' | 'inline' | 'compose' | 'archive';

export interface DeployPlan {
  /** 1: public Git only (phase 2). 2: every source. */
  version: 1 | 2;
  target: { kind: 'new_site'; client_id: number; name: string; domain: string } | { kind: 'environment'; environment_id: number; name: string; site: string; production: boolean };
  source: {
    kind?: SourceKind; git_repo: string | null; git_branch: string | null; git_credential_id?: number | null;
    forge?: { connection_id: number; repo: string; provider: string } | null; image?: string | null; inline_dockerfile?: string | null; registry_credential_id?: number | null;
    compose?: string | null; archive_url?: string | null;
  };
  build: { mode: 'pack' | 'dockerfile' | 'image' | 'inline' | 'compose'; pack: string; runtime_branch: string | null; runtime_variant: string | null; preset: string | null; dockerfile_path: string | null; port: number | null };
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
    const kind: SourceKind = b.image ? 'image' : b.inline_dockerfile ? 'inline' : b.forge ? 'forge' : b.compose ? 'compose' : b.archive_url ? 'archive' : 'git';
    const fromCode = kind === 'git' || kind === 'forge';
    const an = analyzeProject(ctx.packs, b.manifest ?? { files: [] });
    const o = b.overrides ?? {};
    // A ready-made image or a Dockerfile given by the agent does not depend on how the files look.
    const warnings = fromCode || b.manifest ? [...an.warnings] : [];
    const blockers: string[] = [];

    let build: DeployPlan['build'];
    let composeTemplate: unknown = null;
    if (fromCode) {
      const mode = o.build_mode ?? (an.kind === 'dockerfile' ? 'dockerfile' : 'pack');
      let packId = o.pack ?? an.pack ?? (mode === 'dockerfile' ? 'static' : null);
      const pack = packId ? ctx.packs.get(packId) : undefined;
      if (!pack || !pack.modes.includes('git')) { blockers.push(t('No way to build this project: add a Dockerfile, or name a technology (overrides.pack).')); packId = packId ?? 'static'; }
      if (an.kind === 'compose' && mode !== 'dockerfile') blockers.push(t('Docker Compose projects without a Dockerfile are not supported yet: add a Dockerfile for the web service.'));
      const sameAnalysis = !o.pack || o.pack === an.pack;
      build = {
        mode, pack: packId!, dockerfile_path: mode === 'dockerfile' ? (o.dockerfile_path ?? an.dockerfile_path ?? 'Dockerfile') : null,
        runtime_branch: mode === 'pack' ? (o.runtime_branch ?? (sameAnalysis ? an.runtime_branch : null)) : null,
        runtime_variant: mode === 'pack' && sameAnalysis ? an.runtime_variant : null,
        preset: mode === 'pack' && sameAnalysis ? an.preset : null,
        port: o.app_port ?? (mode === 'dockerfile' ? an.port : null),
      };
      if (mode === 'dockerfile' && !build.port) blockers.push(t('Give the port the application listens on (overrides.app_port): the Dockerfile declares none.'));
      if (mode === 'pack' && an.pack === 'node' && !an.start_command && sameAnalysis) warnings.push(t('No start command found: the pack default is used.'));
    } else if (kind === 'archive') {
      // An archive lands in a files-mode site: only PHP (WordPress included) and static sites can receive one.
      const packId = o.pack ?? an.pack ?? 'static';
      if (!canImportInto(packId)) blockers.push(t('An archive can only become a PHP or static site: put this project in a Git repository instead.'));
      const sameAnalysis = !o.pack || o.pack === an.pack;
      build = { mode: 'pack', pack: packId, dockerfile_path: null, runtime_branch: o.runtime_branch ?? (sameAnalysis ? an.runtime_branch : null),
        runtime_variant: sameAnalysis ? an.runtime_variant : null, preset: sameAnalysis ? an.preset : null, port: null };
      await checkImportSource(a, b.archive_url!);
    } else if (kind === 'compose') {
      build = { mode: 'compose', pack: 'static', dockerfile_path: null, runtime_branch: null, runtime_variant: null, preset: null, port: null };
      try {
        const imported = await importCompose(b.compose!);
        composeTemplate = imported.template;
        warnings.push(...imported.warnings);
        build.port = imported.template.web?.port ?? null;
        if (!imported.template.web) blockers.push(t('No web container found in the compose file (a published port): the domain needs one.'));
        try { resolveVariables(imported.template, {}); }
        catch (e) { blockers.push(t('{value}: give it a default in the compose file, or create the service in the panel.', { value: (e as Error).message })); }
      } catch (e) { blockers.push((e as Error).message); }
    } else {
      // Same labels as New site in the panel: the pack only names the site, the image or Dockerfile brings its runtime.
      const port = o.app_port ?? (kind === 'inline' ? dockerfilePort(b.inline_dockerfile!) : null);
      build = { mode: kind, pack: kind === 'image' ? 'node' : 'static', dockerfile_path: null, runtime_branch: null, runtime_variant: null, preset: null, port };
      if (!port) blockers.push(kind === 'image' ? t('Give the port the image listens on (overrides.app_port).') : t('Give the port the application listens on (overrides.app_port): the Dockerfile declares none.'));
    }

    let tg: DeployPlan['target'];
    let domainCheck: DnsStatus | null = null;
    let clientId: number;
    let env: any = null;
    if (b.new_site) {
      clientId = b.new_site.client_id ?? a.clientId!;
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
      env = await envFor(db, a, b.environment_id!, 'deploy');
      clientId = env.client_id;
      const envKind = env.build_mode === 'image' || env.build_mode === 'inline' ? env.build_mode : env.git_repo ? 'git' : null;
      const sourceKind = kind === 'forge' ? 'git' : kind;
      if (kind === 'forge') blockers.push(t('An existing environment keeps its repository: give its git_repo instead of forge.'));
      else if (kind === 'compose' || kind === 'archive') blockers.push(t('A compose file or an archive starts a new site (new_site): an existing environment is changed in the panel.'));
      else if (envKind !== sourceKind) blockers.push(envKind === null ? t('This environment is not deployed from Git: changing it is done in the panel.')
        : t('This environment is built another way ({value}): changing it is done in the panel.', { value: envKind }));
      else if ((env.git_repo ?? null) !== (b.git_repo ?? null)) blockers.push(t('This environment deploys another repository: changing it is done in the panel.'));
      if (env.runtime_pack !== build.pack && build.mode === 'pack') blockers.push(t('This environment runs {value}: changing the technology is done in the panel.', { value: env.runtime_pack }));
      tg = { kind: 'environment', environment_id: env.id, name: env.name, site: env.site_name, production: env.name === 'production' };
      if (tg.production) warnings.push(t('This replaces the live version of a production site: ask the user before applying.'));
    }

    // Where the code comes from, checked against what this customer may use (the accesses themselves stay in the panel).
    let gitCredential: number | null = b.git_credential_id ?? null;
    let gitBranch: string | null = b.git_branch ?? null;
    let forge: DeployPlan['source']['forge'] = null;
    if (b.git_repo) {
      if (env) {
        if (gitCredential === null) gitCredential = env.git_credential_id ?? null;
        else if (gitCredential !== (env.git_credential_id ?? null)) blockers.push(t('This environment uses another Git access: changing it is done in the panel.'));
      }
      if (gitCredential) await assertCredentialUsable(db, a, gitCredential, clientId, b.git_repo);
      else if (parseGitAddress(b.git_repo)?.protocol === 'ssh') blockers.push(t('An SSH address needs a Git access of the customer (git_credential_id): see list_sources.'));
      gitBranch = gitBranch ?? (env?.git_branch || 'main');
    }
    if (b.forge && !env) {
      const c = await usableForge(db, a, b.forge.connection_id, clientId);
      let repo;
      try { repo = (await forgeRepos(forgeFetchOf(ctx), accessOf(ctx, c), 1, b.forge.repo.split('/').pop() ?? '')).find((r) => r.full_name.toLowerCase() === b.forge!.repo.toLowerCase()); }
      catch (e) { throw new HttpError(422, t('Forge {provider}: {value}', { provider: c.provider, value: (e as Error).message })); }
      if (!repo) blockers.push(t('Repository not found in this account'));
      forge = { connection_id: c.id, repo: repo?.full_name ?? b.forge.repo, provider: c.provider };
      gitBranch = gitBranch ?? repo?.default_branch ?? 'main';
    }
    let registry: number | null = b.registry_credential_id ?? null;
    if (registry) {
      if (build.mode === 'pack') blockers.push(t('A registry access is for an image, inline or project Dockerfile build'));
      else await assertRegistryUsable(db, a, registry, clientId, kind === 'image' ? b.image! : null);
    } else if (env && build.mode !== 'pack') registry = env.registry_credential_id ?? null;

    const secrets = an.env.filter((v) => v.generate).map((v) => v.name);
    // A new site gets its databases from the service catalogue (native engine): private to it, connected at once.
    const databases: DeployPlan['databases'] = [];
    if (tg.kind === 'new_site' && kind !== 'compose' && an.databases.length && (ctx.orch.name === 'native' || ctx.orch.name === 'fake')) {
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
      build.mode === 'compose' ? t('Run {n} containers from the compose file, the web one on port {port}', { n: String((composeTemplate as any)?.containers?.length ?? 0), port: String(build.port ?? '') })
        : build.mode === 'dockerfile' ? t('Build with the project Dockerfile ({path}), port {port}', { path: build.dockerfile_path!, port: String(build.port) })
        : build.mode === 'image' || build.mode === 'inline' ? t('The application listens on port {port}', { port: String(build.port) })
        : t('Build with the {pack} pack {branch}', { pack: build.pack, branch: build.runtime_branch ?? '' }),
      ...(secrets.length && tg.kind === 'new_site' ? [t('Generate the secrets {value}', { value: secrets.join(', ') })] : []),
      ...databases.map((d) => t('Create a private {service} database and connect it ({value})', { service: d.service, value: d.variables.filter((v) => /URL|URI/.test(v)).join(', ') || d.variables[0] || '' })),
      kind === 'compose' ? t('Images: {value}', { value: ((composeTemplate as any)?.containers ?? []).map((c: any) => c.image).join(', ') })
        : kind === 'archive' ? t('Download {value} and import it once the site exists (safety backup first)', { value: displaySource(b.archive_url!) })
        : kind === 'image' ? t('Run the ready-made image {image}', { image: b.image! })
        : kind === 'forge' ? t('Connect {repo} ({provider}): read-only deploy key and push webhook, then deploy the branch {branch}', { repo: forge!.repo, provider: forge!.provider, branch: gitBranch! })
        : kind === 'inline' ? (b.git_repo ? t('Build the Dockerfile given ({value} lines) with {repo} @ {branch} as context', { value: String(b.inline_dockerfile!.split('\n').length), repo: b.git_repo, branch: gitBranch! })
          : t('Build the Dockerfile given ({value} lines)', { value: String(b.inline_dockerfile!.split('\n').length) }))
        : t('Deploy {repo} @ {branch}', { repo: b.git_repo!, branch: gitBranch! }) + (gitCredential ? ' ' + t('(private, Git access #{value})', { value: String(gitCredential) }) : ''),
      t('Check the deployment, DNS and HTTPS (verify_site)'),
    ];
    const plan: DeployPlan = {
      version: 2, target: tg, build,
      source: { kind, git_repo: b.git_repo ?? null, git_branch: gitBranch, git_credential_id: gitCredential, forge, image: b.image ?? null, inline_dockerfile: b.inline_dockerfile ?? null, registry_credential_id: registry,
        compose: b.compose ?? null, archive_url: b.archive_url ?? null },
      secrets_generated: tg.kind === 'new_site' ? secrets : [], databases, variables_missing: missing, domain_check: domainCheck,
      analysis: { kind: an.kind, framework: an.framework, databases: an.databases, confidence: an.confidence },
      steps, warnings, blockers,
    };
    if (blockers.length) return { plan_id: null, applicable: false, plan };
    const fingerprint = sign(plan);
    const row = (await db.query(`INSERT INTO ai_plans (user_id, token_id, fingerprint, plan, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5)) RETURNING id, expires_at`,
      [a.id, a.token?.id ?? null, fingerprint, JSON.stringify(plan), PLAN_TTL_MIN])).rows[0];
    await audit(db, { actorId: a.id, ip: a.ip, clientId: tg.kind === 'new_site' ? tg.client_id : a.clientId, environmentId: tg.kind === 'environment' ? tg.environment_id : null,
      action: 'ai.plan_created', details: { plan: row.id, target: tg.kind, source: kind, mode: build.mode, pack: build.pack } });
    return { plan_id: row.id, applicable: true, fingerprint, expires_at: row.expires_at, plan };
  });

  // State of a service an applied plan created (compose): never its variables, which can hold passwords.
  app.get('/api/ai/services/:id', async (req) => {
    const a = me(req);
    const serviceId = id.parse((req.params as any).id);
    const mine = (await db.query(`SELECT 1 FROM ai_plans WHERE user_id=$1 AND (result->>'service_id')::int = $2`, [a.id, serviceId])).rows.length;
    if (!mine) throw new HttpError(404, t('Service not found among those your plans created'));
    const res = await app.inject({ method: 'GET', url: `/api/services/${serviceId}`, headers: { ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
      ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}), 'x-forwarded-for': req.ip, [AI_PLAN_HEADER]: AI_PLAN_SECRET, [MCP_INTERNAL_HEADER]: MCP_INTERNAL_SECRET } });
    const s = JSON.parse(res.body || '{}');
    if (res.statusCode >= 400) throw new HttpError(res.statusCode, s.error ?? t('Service not found'));
    return { id: s.id, name: s.name, status: s.status, last_error: s.last_error, url: s.url, containers: (s.containers ?? []).map((c: any) => ({ name: c.name, image: c.image })), runtime: s.runtime ?? [],
      next: s.status === 'running' ? t('The service runs: open its address.') : s.status === 'failed' ? t('The service failed: read last_error, fix the compose file, then make a new plan on another name.') : t('Still starting: check again in a minute.') };
  });

  // What the customer has set up in the panel to fetch code and images: ids to put in a plan, never a secret.
  app.get('/api/ai/sources', async (req) => {
    me(req);
    const q = z.object({ client_id: id.optional() }).parse(req.query ?? {});
    const qs = q.client_id ? `?client_id=${q.client_id}` : '';
    const headers = { ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
      'x-forwarded-for': req.ip, [MCP_INTERNAL_HEADER]: MCP_INTERNAL_SECRET };
    const get = async (url: string) => {
      const res = await app.inject({ method: 'GET', url: url + qs, headers });
      return res.statusCode < 400 ? JSON.parse(res.body) : [];
    };
    const [git, registries, forges] = await Promise.all([get('/api/git-credentials'), get('/api/registry-credentials'), get('/api/forge-connections')]);
    return {
      git_credentials: (git as any[]).map((g) => ({ id: g.id, name: g.name, kind: g.kind, host: g.host })),
      registry_credentials: (registries as any[]).map((r) => ({ id: r.id, name: r.name, host: r.host })),
      forge_connections: (forges as any[]).map((f) => ({ id: f.id, provider: f.provider, account: f.account, url: f.url })),
      next: t('Use these ids in plan_deployment (git_credential_id, registry_credential_id, forge.connection_id). A missing access is added by the user in the panel.'),
    };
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
      let result: { site_id: number; environment_id: number; deployment_id: number } | { service_id: number; url: string | null };
      const dbErrors: string[] = [];
      const src = plan.source;
      const kind: SourceKind = src.kind ?? 'git';
      const warnings: string[] = [];
      const internal = { ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
        'x-forwarded-for': req.ip, [AI_PLAN_HEADER]: AI_PLAN_SECRET, [MCP_INTERNAL_HEADER]: MCP_INTERNAL_SECRET };
      if (plan.target.kind === 'new_site' && kind === 'compose') {
        // A compose project is a service of the customer, through the services route itself (same checks and limits).
        newSiteScope(a, plan.target.client_id);
        const imported = await importCompose(src.compose!);
        const res = await app.inject({ method: 'POST', url: '/api/services', headers: internal,
          payload: { client_id: plan.target.client_id, name: plan.target.name, template: imported.template, source: 'compose', domain: plan.target.domain, scope: 'client' } });
        const body = JSON.parse(res.body || '{}');
        if (res.statusCode >= 400) throw new HttpError(res.statusCode, body.error ?? t('The service could not be created'));
        result = { service_id: body.id, url: `https://${plan.target.domain}` };
      } else if (plan.target.kind === 'new_site') {
        newSiteScope(a, plan.target.client_id);
        const envVars = Object.fromEntries(plan.secrets_generated.map((k) => [k, randomBytes(32).toString('base64url')]));
        let git = { git_repo: src.git_repo ?? undefined, git_branch: src.git_branch ?? undefined, git_credential_id: src.git_credential_id ?? undefined,
          forge_connection_id: undefined as number | undefined, forge_repo: undefined as string | undefined };
        if (kind === 'forge' && src.forge) {
          // Deploy key on the repository and a Git access of the customer, made now that the user agreed to the plan.
          const c = await usableForge(db, a, src.forge.connection_id, plan.target.client_id);
          const p = await prepareForgeRepo(ctx, a, c, src.forge.repo, plan.target.client_id);
          git = { git_repo: p.git_repo, git_branch: src.git_branch ?? p.git_branch, git_credential_id: p.git_credential_id, forge_connection_id: p.forge_connection_id, forge_repo: p.forge_repo };
        }
        const r: any = await createSite(ctx, a, {
          client_id: plan.target.client_id, name: plan.target.name, runtime_pack: plan.build.pack, mode: git.git_repo ? 'git' : 'files',
          runtime_branch: plan.build.runtime_branch ?? undefined, runtime_variant: plan.build.runtime_variant ?? undefined, preset: plan.build.preset ?? undefined,
          domain: plan.target.domain, ...git,
          build_mode: plan.build.mode as Exclude<DeployPlan["build"]["mode"], "compose">, dockerfile_path: plan.build.dockerfile_path ?? undefined, app_port: plan.build.port ?? undefined,
          source_image: src.image ?? undefined, inline_dockerfile: src.inline_dockerfile ?? undefined, registry_credential_id: src.registry_credential_id ?? undefined,
          import_source: src.archive_url ?? undefined,
        }, { env_vars: envVars });
        if (r.webhook_warning) warnings.push(r.webhook_warning);
        const created = { site_id: r.site.id as number, environment_id: r.environment.id as number, deployment_id: r.environment.firstDeployment as number };
        result = created;
        // Databases: through the services route itself (same checks and limits), as a step of this signed plan.
        for (const d of plan.databases ?? []) {
          const res = await app.inject({ method: 'POST', url: '/api/services', payload: { catalog_id: d.service, connect_environment_id: created.environment_id }, headers: internal });
          if (res.statusCode >= 400) dbErrors.push(t('Database {service} not created: {error}', { service: d.service, error: (JSON.parse(res.body || '{}').error ?? res.statusCode) as string }));
          else { const body = JSON.parse(res.body); if (body.deploymentId ?? body.connection) created.deployment_id = (await db.query(`SELECT max(id) AS id FROM deployments WHERE environment_id=$1`, [created.environment_id])).rows[0].id ?? created.deployment_id; }
        }
      } else {
        const env = await envFor(db, a, plan.target.environment_id, 'deploy');
        const changed = (env.git_repo ?? null) !== (src.git_repo ?? null)
          || (src.git_credential_id !== undefined && (env.git_credential_id ?? null) !== (src.git_credential_id ?? null))
          || ((kind === 'image' || kind === 'inline') && env.build_mode !== kind);
        if (changed) throw new HttpError(409, t('The environment changed since the plan: compute a new plan'));
        if (kind === 'image' || kind === 'inline') {
          // The new image or Dockerfile, its port and registry access: what the user saw in the plan.
          const regAfter = src.registry_credential_id ?? null;
          if (env.source_image !== (src.image ?? null) || env.inline_dockerfile !== (src.inline_dockerfile ?? null) || env.app_port !== plan.build.port || (env.registry_credential_id ?? null) !== regAfter) {
            await envFor(db, a, env.id, 'settings');
            if (regAfter) await assertRegistryUsable(db, a, regAfter, env.client_id, kind === 'image' ? src.image ?? null : null);
            await db.query(`UPDATE environments SET source_image=$2, inline_dockerfile=$3, app_port=$4, registry_credential_id=$5 WHERE id=$1`,
              [env.id, kind === 'image' ? src.image : null, kind === 'inline' ? src.inline_dockerfile : null, plan.build.port, regAfter]);
          }
        } else if (env.build_mode !== plan.build.mode || (env.dockerfile_path ?? null) !== plan.build.dockerfile_path || (plan.build.port && env.app_port !== plan.build.port)) {
          await envFor(db, a, env.id, 'settings');
          await db.query(`UPDATE environments SET build_mode=$2, dockerfile_path=$3, app_port=COALESCE($4, app_port) WHERE id=$1`, [env.id, plan.build.mode, plan.build.dockerfile_path, plan.build.port]);
        }
        const dep = await createDeployment(ctx, env.id, { trigger: 'api', authorId: a.id, gitRef: src.git_repo ? src.git_branch : null });
        result = { site_id: env.site_id, environment_id: env.id, deployment_id: dep.id };
      }
      await db.query(`UPDATE ai_plans SET result=$2 WHERE id=$1`, [planId, JSON.stringify(result)]);
      await audit(db, { actorId: a.id, ip: a.ip, clientId: plan.target.kind === 'new_site' ? plan.target.client_id : a.clientId, environmentId: 'environment_id' in result ? result.environment_id : null,
        action: 'ai.plan_applied', details: { plan: planId, ...result, source: kind, mode: plan.build.mode } });
      warnings.push(...dbErrors);
      return { ...result, ...(warnings.length ? { warnings } : {}),
        next: 'service_id' in result ? t('Follow the service with service_status until it runs, then open its address.') : t('Follow the deployment with deployment_status, then call verify_site.') };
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
