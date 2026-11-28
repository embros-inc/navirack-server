/**
 * The orchestrator is the only place that talks to the execution engine.
 * The core never imports Coolify directly, so the engine can be replaced (Docker API, Kubernetes…).
 */
export interface DeploySpec {
  environmentSlug: string;
  projectRef: string | null;          // engine-side project (one per client)
  resourceRef: string | null;         // engine-side resource (one per environment)
  dockerfile: string;
  imageTag: string;
  env: Record<string, string>;
  files: { path: string; content: string }[];
  domains: string[];
  git?: { repo: string; ref: string } | null;
  limits: { cpu: number; memoryMb: number };
  sleepAfterMin: number | null;
  /** Traefik middlewares built from the environment's web rules (see lib/webrules.ts). */
  middlewares?: { labels: Record<string, string>; chain: string[] };
}

export interface DeployHandle { resourceRef: string; deploymentRef: string }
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
      'Récupération du code…', 'Installation des dépendances…', 'Construction de l\'image…',
      'Démarrage du nouveau conteneur…', 'Contrôle de santé : HTTP 200', 'Bascule du trafic terminée',
    ];
    d.polls++;
    const n = Math.min(d.polls, script.length);
    d.logs = script.slice(0, n);
    if (d.fail && d.polls >= 3) { d.logs.push('ERREUR : la construction a échoué (code 1)'); return { status: 'failed', logs: d.logs }; }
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

  async ensureProject(clientSlug: string, existing: string | null) {
    if (existing) return existing;
    const r = await this.call<{ uuid: string }>('POST', '/projects', { name: `gsm-${clientSlug}`, description: 'managed-by=gsm' });
    return r.uuid;
  }

  async deploy(spec: DeploySpec): Promise<DeployHandle> {
    let resourceRef = spec.resourceRef;
    if (!resourceRef) {
      // [P-1] Dockerfile-based application. Field names follow the public API reference and must be re-checked.
      const created = await this.call<{ uuid: string }>('POST', '/applications/dockerfile', {
        project_uuid: spec.projectRef, server_uuid: this.opts.serverUuid, destination_uuid: this.opts.destinationUuid,
        environment_name: 'production', name: spec.environmentSlug, dockerfile: spec.dockerfile,
        domains: spec.domains.map((d) => `https://${d}`).join(','), limits_cpus: String(spec.limits.cpu),
        limits_memory: `${spec.limits.memoryMb}m`, instant_deploy: false,
      });
      resourceRef = created.uuid;
    } else {
      await this.call('PATCH', `/applications/${resourceRef}`, { dockerfile: spec.dockerfile, domains: spec.domains.map((d) => `https://${d}`).join(',') });
    }
    if (spec.middlewares?.chain.length) {
      // [P-1] Custom labels: Coolify renders them into a compose file, hence $ doubled. The field name, its
      // encoding, and how the chain is attached to the routers Coolify names itself must be checked.
      const lines = Object.entries(spec.middlewares.labels).map(([k, v]) => `${k}=${v.replace(/\$/g, '$$$$')}`);
      await this.call('PATCH', `/applications/${resourceRef}`, { custom_labels: Buffer.from(lines.join('\n')).toString('base64') });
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
