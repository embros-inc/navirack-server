/**
 * Native engine: Navirack drives Docker itself on each server through its agent, with no dependency on Coolify.
 * The agent router sends every environment-scoped call to the agent of the server hosting that environment
 * (local socket or remote-agent hub), so this class only names things:
 *   - resource of an environment: its site container `navirack-<slug>`;
 *   - deployment: `<slug>@<job id>` (build + swap job on the agent);
 *   - one-click database: `navirackdb-<kind>-<slug>` (also its host name on the environment's private network).
 * Isolation is enforced twice: the panel guard (orchestrator-guard.ts) only lets through references Navirack recorded
 * and that have these shapes, and the agent refuses any container without navirack.managed=true for that environment.
 */
import type { Agent } from './agent.js';
import type { DeployHandle, DeploySpec, EngineDeployment, Orchestrator } from './orchestrator.js';
import { t } from './lib/i18n.js';

const SLUG = '[a-z0-9][a-z0-9-]{0,99}';
export const NATIVE_RESOURCE_RE = new RegExp(`^navirack-(${SLUG})$`);
export const NATIVE_DEPLOYMENT_RE = new RegExp(`^(${SLUG})@(j[0-9]{10}-[0-9a-f]{6})$`);
export const NATIVE_DATABASE_RE = new RegExp(`^navirackdb-(redis|postgresql)-(${SLUG})$`);

export class NativeOrchestrator implements Orchestrator {
  readonly name = 'native';
  /** The agent is passed lazily: the panel builds it (with its router) after the orchestrator. */
  constructor(private agent: () => Agent) {}

  static resourceRef(slug: string) { return `navirack-${slug}`; }

  private slugOf(ref: string): string {
    const m = NATIVE_RESOURCE_RE.exec(ref);
    if (!m) throw new Error(t('invalid native engine reference: {ref} (resource of another engine?)', { ref }));
    return m[1];
  }

  private job(ref: string): [string, string] {
    const m = NATIVE_DEPLOYMENT_RE.exec(ref);
    if (!m) throw new Error(t('invalid native engine deployment: {ref}', { ref }));
    return [m[1], m[2]];
  }

  /** No project concept in Docker: the client's reference is only a name. */
  async ensureProject(clientSlug: string, existing: string | null) { return existing ?? `navirack-${clientSlug}`; }

  async deploy(spec: DeploySpec): Promise<DeployHandle> {
    // An environment previously deployed by another engine (Coolify uuid) starts afresh as navirack-<slug>; the old
    // application is left where it is (Navirack never removes what another engine runs).
    const resourceRef = NativeOrchestrator.resourceRef(spec.environmentSlug);
    const port = spec.port ?? spec.healthcheck?.port ?? (Number(spec.env.PORT) || 8080);
    const r = await this.agent().engineDeploy(spec.environmentSlug, {
      dockerfile: spec.dockerfile, ...(spec.projectDockerfile ? { projectDockerfile: spec.projectDockerfile } : {}), files: spec.files, git: spec.git ?? null, ...(spec.registries?.length ? { registries: spec.registries } : {}), ...(spec.releaseCommand ? { releaseCommand: spec.releaseCommand } : {}), ...(spec.postDeployCommand ? { postDeployCommand: spec.postDeployCommand } : {}), env: spec.env, domains: spec.domains,
      cpu: spec.limits.cpu, memoryMb: spec.limits.memoryMb, port, volumePath: spec.volumePath, healthPath: spec.healthcheck?.path ?? '/',
      middlewares: spec.middlewares ?? { labels: {}, chain: [] }, sleepAfterMin: spec.sleepAfterMin ?? 0, runtimeTag: spec.imageTag,
    });
    return { resourceRef, deploymentRef: `${spec.environmentSlug}@${r.jobId}`, imageTag: r.image };
  }

  async getDeployment(ref: string): Promise<EngineDeployment> {
    const [slug, id] = this.job(ref);
    const j = await this.agent().engineJob(slug, id);
    return { status: j.status, logs: j.logs, commitSha: j.commitSha || undefined, commitMessage: j.commitMessage || undefined };
  }

  async cancelDeployment(ref: string) { const [slug, id] = this.job(ref); await this.agent().engineCancel(slug, id); }

  /** imageTag is the engine image recorded on the deployment (navirack-site/<slug>:<job>); the last ones are kept. */
  async rollback(resourceRef: string, imageTag: string): Promise<DeployHandle> {
    const slug = this.slugOf(resourceRef);
    const r = await this.agent().engineRollback(slug, imageTag);
    return { resourceRef, deploymentRef: `${slug}@${r.jobId}`, imageTag: r.image };
  }

  async start(ref: string) { await this.agent().engineAction(this.slugOf(ref), 'start'); }
  async stop(ref: string) { await this.agent().engineAction(this.slugOf(ref), 'stop'); }
  async restart(ref: string) { await this.agent().engineAction(this.slugOf(ref), 'restart'); }
  async remove(ref: string) { await this.agent().engineAction(this.slugOf(ref), 'remove'); }
  async status(ref: string) { return this.agent().engineStatus(this.slugOf(ref)); }
  async updateRoutes(ref: string, environmentSlug: string, domains: string[], middlewares: { labels: Record<string, string>; chain: string[]; blockSensitive?: boolean }) {
    const slug = this.slugOf(ref);
    if (slug !== environmentSlug) throw new Error(t('reference {ref} of another environment than {environmentSlug}', { ref, environmentSlug }));
    return (await this.agent().engineRoutes(slug, domains, middlewares)).applied;
  }

  /** Docker and proxy of the panel's own server (secondary servers are shown on the Servers page). */
  async ping() {
    const agent = this.agent();
    try {
      const i = await agent.engineInfo();
      // "gsm": Navirack's own proxy as reported by an agent older than the rename.
      const proxy = i.proxyMode === 'navirack' || i.proxyMode === 'gsm' ? t('Navirack proxy (navirack-proxy) {value}', { value: i.proxyRunning ? 'actif' : 'arrêté' })
        : i.proxyMode === 'coolify' ? t('Coolify proxy (interconnection) {value}', { value: i.proxyRunning ? 'actif' : 'arrêté' }) : t('no proxy');
      const sim = agent.name === 'fake' ? t('simulation (agent not installed) ·') : '';
      return { ok: i.proxyMode === 'none' || i.proxyRunning, detail: `${sim}Docker ${i.docker} · ${proxy} · ${i.sites} site(s) en marche` };
    } catch (e) { return { ok: false, detail: (e as Error).message }; }
  }

  async createDatabase(spec: { kind: 'redis' | 'postgresql'; name: string; password: string; memoryMb: number; environmentSlug?: string }) {
    if (!spec.environmentSlug) throw new Error(t('unknown database environment'));
    return this.agent().engineDbCreate(spec.environmentSlug, spec.kind, spec.password, spec.memoryMb);
  }

  async removeDatabase(ref: string) {
    const m = NATIVE_DATABASE_RE.exec(ref);
    if (!m) throw new Error(t('invalid native engine database: {ref}', { ref }));
    await this.agent().engineDbRemove(m[2], m[1] as 'redis' | 'postgresql');
  }
}
