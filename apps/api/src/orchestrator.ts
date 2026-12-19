/**
 * The orchestrator is the only place that talks to the execution engine.
 * The core never imports Coolify directly, so the engine can be replaced. Engines: native (Docker driven by
 * the Navirack agent, see orchestrator-native.ts — the default), kubernetes (second supported engine, see
 * orchestrator-kubernetes.ts), coolify (optional connector), fake (simulation).
 */
import { SENSITIVE_PATHS } from './lib/webrules.js';
import { t } from './lib/i18n.js';
export interface DeploySpec {
  environmentSlug: string;
  projectRef: string | null;          // engine-side project (one per client)
  resourceRef: string | null;         // engine-side resource (one per environment)
  dockerfile: string;
  /** Path, in the repository, of the project's own Dockerfile (build mode « dockerfile »): the engine builds it
   *  instead of `dockerfile`. Native engine only; the others refuse it. */
  projectDockerfile?: string | null;
  imageTag: string;
  env: Record<string, string>;
  files: { path: string; content: string }[];
  domains: string[];
  git?: { repo: string; ref: string; sshKey?: string; knownHosts?: string } | null;
  /** Deploy commands (native engine): release before traffic moves, post-deploy after. */
  releaseCommand?: string | null;
  postDeployCommand?: string | null;
  /** Private registries the build pulls from (never logged). */
  registries?: { host: string; username: string; password: string }[];
  limits: { cpu: number; memoryMb: number };
  sleepAfterMin: number | null;
  /** HTTP health check of the container (path, internal port); null/absent: engine default. */
  healthcheck?: { path: string; port: number } | null;
  /** Traefik middlewares built from the environment's web rules (see lib/webrules.ts). */
  middlewares?: { labels: Record<string, string>; chain: string[]; blockSensitive?: boolean };
  /** Engine-side server (and network destination) chosen by placement; null: the engine's default. */
  serverRef?: string | null;
  destinationRef?: string | null;
  /** Port the application listens on inside the container (pack contract / PORT); engine default when absent. */
  port?: number;
  /** Where the environment's volume is mounted (first persistent path of the pack); engine default when absent. */
  volumePath?: string;
  /** User the pack's image runs as (contract.user). The Kubernetes engine maps it to a numeric uid (runAsNonRoot). */
  runAsUser?: string;
}

/** imageTag: image the engine actually built, when it differs from the spec's (native: navirack-site/<slug>:<job>);
 *  recorded on the deployment so that a rollback can bring it back. */
export interface DeployHandle { resourceRef: string; deploymentRef: string; imageTag?: string }
export type EngineDeploymentStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface EngineDeployment { status: EngineDeploymentStatus; logs: string[]; commitSha?: string; commitMessage?: string }

export interface Orchestrator {
  readonly name: string;
  ensureProject(clientSlug: string, existingRef: string | null): Promise<string>;
  deploy(spec: DeploySpec): Promise<DeployHandle>;
  getDeployment(ref: string): Promise<EngineDeployment>;
  cancelDeployment(ref: string): Promise<void>;
  rollback(resourceRef: string, imageTag: string): Promise<DeployHandle>;
  start(resourceRef: string): Promise<void>;
  stop(resourceRef: string): Promise<void>;
  restart(resourceRef: string): Promise<void>;
  status(resourceRef: string): Promise<'running' | 'stopped' | 'error' | 'unknown'>;
  remove(resourceRef: string): Promise<void>;
  /** Engine reachable and credentials valid. */
  ping(): Promise<{ ok: boolean; detail?: string }>;
  /** One-click database next to an environment (same project, server and network). Returns its engine reference
   *  and the host name the site reaches it by. */
  createDatabase?(spec: { kind: 'redis' | 'postgresql'; projectRef: string; serverRef: string | null; destinationRef: string | null; name: string; password: string; memoryMb: number; environmentSlug?: string }): Promise<{ ref: string; host: string }>;
  removeDatabase?(ref: string): Promise<void>;
  /** Domains and web rules applied live by the proxy (no restart, no rebuild). false: the engine needs a
   *  redeployment for them (labels routing, never deployed, or a container from before live routes). */
  updateRoutes?(resourceRef: string, environmentSlug: string, domains: string[], middlewares: { labels: Record<string, string>; chain: string[]; blockSensitive?: boolean }): Promise<boolean>;
  /** S3 storages already declared in the engine (credentials are not returned), to reuse them for Navirack backups. */
  listS3Storages?(): Promise<{ ref: string; name: string; endpoint: string; bucket: string; region: string; usable: boolean | null }[]>;
  /** Servers known to the engine, to link them to Navirack servers. */
  listServers?(): Promise<{ ref: string; name: string; ip: string | null; reachable: boolean | null }[]>;
}

// ---------------------------------------------------------------------------
// Fake engine: deterministic, in-memory. Used in tests, demos and local development.
// ---------------------------------------------------------------------------
export class FakeOrchestrator implements Orchestrator {
  readonly name = 'fake';
  private seq = 0;
  resources = new Map<string, { state: 'running' | 'stopped'; image?: string }>();
  deployments = new Map<string, { polls: number; logs: string[]; fail: boolean; cancelled: boolean; spec?: DeploySpec }>();
  /** Set to make the next deploy fail (tests). */
  failNext = false;

  async ensureProject(clientSlug: string, existing: string | null) { return existing ?? `fake-project-${clientSlug}`; }
  databases = new Map<string, { kind: string; name: string }>();
  async createDatabase(spec: { kind: 'redis' | 'postgresql'; name: string }) { const ref = `fake-db-${++this.seq}`; this.databases.set(ref, { kind: spec.kind, name: spec.name }); return { ref, host: ref }; }
  async removeDatabase(ref: string) { this.databases.delete(ref); }
  async listS3Storages() { return [{ ref: 'fake-s3-1', name: 'R2 sauvegardes Coolify', endpoint: 'https://0123456789abcdef.r2.cloudflarestorage.com', bucket: 'coolify-backups', region: 'auto', usable: true }]; }
  async listServers() { return [{ ref: 'fake-server-localhost', name: 'localhost', ip: '127.0.0.1', reachable: true }, { ref: 'fake-server-2', name: 'vps-abidjan-2', ip: '203.0.113.20', reachable: true }]; }

  async deploy(spec: DeploySpec): Promise<DeployHandle> {
    const resourceRef = spec.resourceRef ?? `fake-res-${spec.environmentSlug}`;
    if (!this.resources.has(resourceRef)) this.resources.set(resourceRef, { state: 'stopped' });
    const deploymentRef = `fake-dep-${++this.seq}`;
    const fail = this.failNext; this.failNext = false;
    this.deployments.set(deploymentRef, { polls: 0, logs: [], fail, cancelled: false, spec });
    return { resourceRef, deploymentRef };
  }

  async getDeployment(ref: string): Promise<EngineDeployment> {
    const d = this.deployments.get(ref);
    if (!d) throw new Error('unknown deployment');
    if (d.cancelled) return { status: 'cancelled', logs: d.logs };
    const script = [
      t('Fetching the code…'), t('Installing dependencies…'), t('Building the image…'),
      t('Starting the new container…'), t('Health check: HTTP 200'), t('Traffic switch done'),
    ];
    d.polls++;
    const n = Math.min(d.polls, script.length);
    d.logs = script.slice(0, n);
    if (d.fail && d.polls >= 3) { d.logs.push(t('ERROR: the build failed (code 1)')); return { status: 'failed', logs: d.logs }; }
    if (n < script.length) return { status: 'running', logs: d.logs };
    const resRef = [...this.resources.keys()].find((k) => d.spec && (d.spec.resourceRef ?? `fake-res-${d.spec.environmentSlug}`) === k);
    if (resRef) this.resources.set(resRef, { state: 'running', image: d.spec?.imageTag });
    return { status: 'succeeded', logs: d.logs, commitSha: d.spec?.git ? 'a1b2c3d4e5f6' : undefined, commitMessage: d.spec?.git ? 'Simulated commit' : undefined };
  }

  async cancelDeployment(ref: string) { const d = this.deployments.get(ref); if (d) d.cancelled = true; }
  async rollback(resourceRef: string, imageTag: string) {
    return this.deploy({ environmentSlug: resourceRef, projectRef: null, resourceRef, dockerfile: '', imageTag, env: {}, files: [], domains: [], limits: { cpu: 1, memoryMb: 512 }, sleepAfterMin: null });
  }
  async start(r: string) { this.resources.set(r, { ...(this.resources.get(r) ?? {}), state: 'running' }); }
  async stop(r: string) { this.resources.set(r, { ...(this.resources.get(r) ?? {}), state: 'stopped' }); }
  async restart(r: string) { await this.start(r); }
  async status(r: string) { return this.resources.get(r)?.state ?? 'unknown'; }
  async ping() { return { ok: true, detail: 'simulation' }; }
  async remove(r: string) { this.resources.delete(r); }
}

// ---------------------------------------------------------------------------
// Coolify engine (API v1). Endpoints marked [verified] were checked against the
// official documentation on 2026-11-28; the others must be validated in phase P-1.
// ---------------------------------------------------------------------------
/** Labels of the routers that answer 403 to sensitive files on Coolify (labels routing). A router of higher
 *  priority than the ones Coolify generates, sending to Traefik's internal noop service behind a deny-all list.
 *  [P-1] Entry point names (http, https) and the certificate resolver (letsencrypt) are Coolify's defaults. */
export function sensitiveDenyLabels(slug: string, domains: string[]): Record<string, string> {
  const hosts = domains.filter((d) => /^[a-z0-9.-]+$/.test(d));
  if (!hosts.length) return {};
  const id = `navirack-${slug}-sensitive-deny`;
  const rule = `(${hosts.map((h) => `Host(\`${h}\`)`).join(' || ')}) && PathRegexp(\`${SENSITIVE_PATHS}\`)`;
  const l: Record<string, string> = { [`traefik.http.middlewares.${id}.ipallowlist.sourcerange`]: '255.255.255.255/32' };
  for (const [suffix, ep] of [['http', 'http'], ['https', 'https']] as const) {
    const r = `traefik.http.routers.${id}-${suffix}`;
    Object.assign(l, { [`${r}.rule`]: rule, [`${r}.priority`]: '100000', [`${r}.entrypoints`]: ep, [`${r}.service`]: 'noop@internal', [`${r}.middlewares`]: id });
    if (suffix === 'https') l[`${r}.tls.certresolver`] = 'letsencrypt';
  }
  return l;
}

export class CoolifyOrchestrator implements Orchestrator {
  readonly name = 'coolify';
  constructor(private baseUrl: string, private token: string, private opts: { serverUuid?: string; destinationUuid?: string } = {}) {}

  private async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Coolify ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** [P-1] POST /api/v1/databases/{redis|postgresql} (body fields from the API reference, checked 29/11/2026); the
   *  response shape and the container host name (the uuid) are to confirm. */
  async createDatabase(spec: { kind: 'redis' | 'postgresql'; projectRef: string; serverRef: string | null; destinationRef: string | null; name: string; password: string; memoryMb: number }) {
    const server = spec.serverRef ?? this.opts.serverUuid;
    if (!server) throw new Error(t('unknown Coolify server (COOLIFY_SERVER_UUID or site server)'));
    const common = { server_uuid: server, project_uuid: spec.projectRef, environment_name: 'production', destination_uuid: spec.destinationRef ?? this.opts.destinationUuid,
      name: spec.name, description: 'managed-by=navirack', limits_memory: `${spec.memoryMb}m`, instant_deploy: true, is_public: false };
    const r = await this.call<{ uuid: string }>('POST', `/databases/${spec.kind}`, spec.kind === 'redis'
      ? { ...common, redis_password: spec.password }
      : { ...common, postgres_user: 'app', postgres_password: spec.password, postgres_db: 'app' });
    return { ref: r.uuid, host: r.uuid };
  }
  /** [P-1] DELETE /api/v1/databases/{uuid}. */
  async removeDatabase(ref: string) { await this.call('DELETE', `/databases/${ref}`); }
  /** GET /api/v1/s3-storages (fields from the API reference, checked 29/11/2026: no key or secret returned). */
  async listS3Storages() {
    const list = await this.call<any[]>('GET', '/s3-storages');
    return (Array.isArray(list) ? list : []).filter((s) => !s.type || s.type === 's3').map((s) => ({ ref: String(s.uuid), name: String(s.name), endpoint: String(s.endpoint ?? ''), bucket: String(s.bucket ?? ''), region: String(s.region ?? ''), usable: typeof s.is_usable === 'boolean' ? s.is_usable : null }));
  }

  /** [P-1] GET /api/v1/servers: uuid, name, ip; reachability read from settings.is_reachable when present. */
  async listServers() {
    const list = await this.call<any[]>('GET', '/servers');
    return (Array.isArray(list) ? list : []).map((s) => ({ ref: String(s.uuid), name: String(s.name ?? s.uuid), ip: s.ip ?? null,
      reachable: typeof s.settings?.is_reachable === 'boolean' ? s.settings.is_reachable : typeof s.is_reachable === 'boolean' ? s.is_reachable : null }));
  }

  async ensureProject(clientSlug: string, existing: string | null) {
    if (existing) return existing;
    const r = await this.call<{ uuid: string }>('POST', '/projects', { name: `navirack-${clientSlug}`, description: 'managed-by=navirack' });
    return r.uuid;
  }

  async deploy(spec: DeploySpec): Promise<DeployHandle> {
    let resourceRef = spec.resourceRef;
    if (!resourceRef) {
      // [P-1] Dockerfile-based application. Field names follow the public API reference and must be re-checked.
      const created = await this.call<{ uuid: string }>('POST', '/applications/dockerfile', {
        project_uuid: spec.projectRef, server_uuid: spec.serverRef ?? this.opts.serverUuid, destination_uuid: spec.destinationRef ?? this.opts.destinationUuid,
        environment_name: 'production', name: spec.environmentSlug, dockerfile: spec.dockerfile,
        domains: spec.domains.map((d) => `https://${d}`).join(','), limits_cpus: String(spec.limits.cpu),
        limits_memory: `${spec.limits.memoryMb}m`, instant_deploy: false,
      });
      resourceRef = created.uuid;
    } else {
      await this.call('PATCH', `/applications/${resourceRef}`, { dockerfile: spec.dockerfile, domains: spec.domains.map((d) => `https://${d}`).join(',') });
    }
    if (spec.middlewares?.chain.length || spec.middlewares?.blockSensitive) {
      // [P-1] Custom labels: Coolify renders them into a compose file, hence $ doubled. The field name, its
      // encoding, and how the chain is attached to the routers Coolify names itself must be checked.
      const labels = { ...spec.middlewares.labels, ...(spec.middlewares.blockSensitive ? sensitiveDenyLabels(spec.environmentSlug, spec.domains) : {}) };
      const lines = Object.entries(labels).map(([k, v]) => `${k}=${v.replace(/\$/g, '$$$$')}`);
      await this.call('PATCH', `/applications/${resourceRef}`, { custom_labels: Buffer.from(lines.join('\n')).toString('base64') });
    }
    if (spec.healthcheck) {
      // [P-1] Health check fields of the application (names from the public API reference, to confirm). The engine
      // probes from inside the container with curl or wget: the Python, Go and Java images ship one of them.
      await this.call('PATCH', `/applications/${resourceRef}`, {
        health_check_enabled: true, health_check_path: spec.healthcheck.path, health_check_port: String(spec.healthcheck.port),
        ports_exposes: String(spec.healthcheck.port),
      });
    }
    if (Object.keys(spec.env).length) {
      await this.call('PATCH', `/applications/${resourceRef}/envs/bulk`, { data: Object.entries(spec.env).map(([key, value]) => ({ key, value })) });
    }
    // [verified] GET|POST /deploy?uuid=…
    const r = await this.call<{ deployments: { deployment_uuid: string }[] }>('POST', `/deploy?uuid=${resourceRef}&force=false`);
    return { resourceRef, deploymentRef: r.deployments[0].deployment_uuid };
  }

  async getDeployment(ref: string): Promise<EngineDeployment> {
    // [verified] GET /deployments/{uuid}. [P-1] presence and format of the `logs` field to confirm.
    const d = await this.call<any>('GET', `/deployments/${ref}`);
    const map: Record<string, EngineDeploymentStatus> = {
      queued: 'queued', in_progress: 'running', finished: 'succeeded', failed: 'failed', 'cancelled-by-user': 'cancelled',
    };
    let logs: string[] = [];
    try {
      const raw = typeof d.logs === 'string' ? JSON.parse(d.logs) : d.logs;
      if (Array.isArray(raw)) logs = raw.filter((l: any) => !l.hidden).map((l: any) => String(l.output ?? l));
    } catch { /* logs unavailable */ }
    return { status: map[d.status] ?? 'running', logs, commitSha: d.commit ?? undefined, commitMessage: d.commit_message ?? undefined };
  }

  // [verified] POST /deployments/{uuid}/cancel
  async cancelDeployment(ref: string) { await this.call('POST', `/deployments/${ref}/cancel`); }

  async rollback(resourceRef: string, imageTag: string): Promise<DeployHandle> {
    // [P-1] Coolify rollbacks target commit-tagged images; we redeploy the stored image tag.
    await this.call('PATCH', `/applications/${resourceRef}`, { docker_registry_image_tag: imageTag.split(':').pop() });
    const r = await this.call<{ deployments: { deployment_uuid: string }[] }>('POST', `/deploy?uuid=${resourceRef}&force=false`);
    return { resourceRef, deploymentRef: r.deployments[0].deployment_uuid };
  }

  // [verified] /applications/{uuid}/start|stop|restart
  async start(r: string) { await this.call('POST', `/applications/${r}/start`); }
  // [P-1] Version endpoint of the Coolify API, used as a reachability and token check.
  async ping() { try { const v = await this.call<unknown>('GET', '/version'); return { ok: true, detail: `Coolify ${typeof v === 'string' ? v : JSON.stringify(v)}` }; } catch (e) { return { ok: false, detail: (e as Error).message }; } }
  async stop(r: string) { await this.call('POST', `/applications/${r}/stop`); }
  async restart(r: string) { await this.call('POST', `/applications/${r}/restart`); }
  async status(r: string) {
    const a = await this.call<any>('GET', `/applications/${r}`);
    const s = String(a.status ?? '');
    return s.startsWith('running') ? 'running' : s.startsWith('exited') ? 'stopped' : s ? 'error' : 'unknown';
  }
  async remove(r: string) { await this.call('DELETE', `/applications/${r}`); }
}
