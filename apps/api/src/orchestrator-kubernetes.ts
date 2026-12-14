/**
 * Kubernetes engine (ORCHESTRATOR=kubernetes), the second supported engine after the native Docker one: for
 * operators who run a cluster. Navirack talks to the API server directly (k8s/client.ts), with a service account whose
 * rights are limited to Navirack's namespaces (deploy/kubernetes/rbac.yaml).
 *
 * References:
 *   - client project: its namespace navirack-<client>;
 *   - environment resource: <namespace>/<environment slug> (Deployment, Service, Ingress, PVC, Secret, NetworkPolicies);
 *   - deployment: <namespace>/<slug>@b<…> (build Job, then rollout) or @r<…> (rollback: rollout only);
 *   - one-click database: <namespace>/<StatefulSet name>.
 * Isolation is enforced twice, as with the native engine: the panel guard (orchestrator-guard.ts) only lets through
 * references Navirack recorded and that have these shapes, and this class refuses to change or delete any object that
 * does not carry navirack.managed=true and the navirack.env label of the environment concerned (or a namespace without
 * navirack.managed=true). Removal lists objects by these labels: nothing else is ever deleted.
 *
 * [P-1] Everything here is tested against a fake API server; the behaviour on a real cluster (server-side apply,
 * rollout conditions, BuildKit rootless, NetworkPolicy enforcement by the CNI, cert-manager) remains to be checked.
 */
import { randomBytes } from 'node:crypto';
import { KubeClient, KubeError, maskAll } from './k8s/client.js';
import {
  A_DEPLOYMENT, A_IMAGES, A_PREVIOUS, A_VOLUME_PATH, buildManifests, buildName, clientNamespace, dbManifests, dbNetworkPolicy, defaultDenyManifest,
  deploymentManifest, envKey, envSecretManifest, envSelector, ingressManifest, L_COMPONENT, L_DB, L_ENV, L_MANAGED, limitRangeManifest, namespaceManifest,
  pullSecretManifest, pvcManifest, quotaManifest, tenantRoleBindingManifest, serviceManifest, siteName, siteNetworkPolicy, SLUG_RE, validateSite, type K8sConfig, type SiteSpec,
} from './k8s/manifests.js';
import type { DeployHandle, DeploySpec, EngineDeployment, Orchestrator } from './orchestrator.js';
import { t } from './lib/i18n.js';

const NS = 'navirack-[a-z0-9]([a-z0-9-]{0,57}[a-z0-9])?';
const SLUG = '[a-z0-9]([a-z0-9-]{0,98}[a-z0-9])?';
export const K8S_PROJECT_RE = new RegExp(`^${NS}$`);
export const K8S_RESOURCE_RE = new RegExp(`^(${NS})/(${SLUG})$`);
export const K8S_DEPLOYMENT_RE = new RegExp(`^(${NS})/(${SLUG})@([br][0-9]{10}-[0-9a-f]{6})$`);
export const K8S_DATABASE_RE = new RegExp(`^(${NS})/(navirackdb-(redis|pg)-[a-z0-9-]{1,46})$`);

export class K8sIsolationError extends Error {}

type Obj = { metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; uid?: string; generation?: number }; [k: string]: any };

const P = {
  ns: (n: string) => `/api/v1/namespaces/${n}`,
  core: (ns: string, kind: string, name = '') => `/api/v1/namespaces/${ns}/${kind}${name ? `/${name}` : ''}`,
  apps: (ns: string, kind: string, name = '') => `/apis/apps/v1/namespaces/${ns}/${kind}${name ? `/${name}` : ''}`,
  net: (ns: string, kind: string, name = '') => `/apis/networking.k8s.io/v1/namespaces/${ns}/${kind}${name ? `/${name}` : ''}`,
  batch: (ns: string, name = '') => `/apis/batch/v1/namespaces/${ns}/jobs${name ? `/${name}` : ''}`,
};

/** Kinds an environment owns, in deletion order. */
const ENV_KINDS: [(ns: string, n?: string) => string, string][] = [
  [(ns, n) => P.net(ns, 'ingresses', n), 'Ingress'], [(ns, n) => P.apps(ns, 'deployments', n), 'Deployment'], [(ns, n) => P.apps(ns, 'statefulsets', n), 'StatefulSet'],
  [(ns, n) => P.core(ns, 'services', n), 'Service'], [(ns, n) => P.net(ns, 'networkpolicies', n), 'NetworkPolicy'], [(ns, n) => P.core(ns, 'secrets', n), 'Secret'],
  [(ns, n) => P.core(ns, 'configmaps', n), 'ConfigMap'], [(ns, n) => P.core(ns, 'persistentvolumeclaims', n), 'PersistentVolumeClaim'],
];

const newId = (kind: 'b' | 'r') => `${kind}${Math.floor(Date.now() / 1000).toString().padStart(10, '0')}-${randomBytes(3).toString('hex')}`;

function owned(o: Obj | null, slug: string): boolean {
  return !!o && o.metadata?.labels?.[L_MANAGED] === 'true' && o.metadata?.labels?.[L_ENV] === envKey(slug);
}

export class KubernetesOrchestrator implements Orchestrator {
  readonly name = 'kubernetes';
  constructor(private k: KubeClient, private c: K8sConfig) {}

  static resourceRef(ns: string, slug: string) { return `${ns}/${slug}`; }

  private parseResource(ref: string): [string, string] {
    const m = K8S_RESOURCE_RE.exec(ref);
    if (!m) throw new K8sIsolationError(t('invalid Kubernetes engine reference: {ref} (resource of another engine?)', { ref }));
    return [m[1], m[3]];
  }

  private parseDeployment(ref: string): [string, string, string] {
    const m = K8S_DEPLOYMENT_RE.exec(ref);
    if (!m) throw new K8sIsolationError(t('invalid Kubernetes engine deployment: {ref}', { ref }));
    return [m[1], m[3], m[5]];
  }

  /** The namespace exists and Navirack created it (second barrier: never act in a namespace without navirack.managed=true). */
  private async managedNamespace(ns: string): Promise<Obj | null> {
    const n = await this.k.get<Obj>(P.ns(ns));
    if (n && n.metadata?.labels?.[L_MANAGED] !== 'true') throw new K8sIsolationError(t('Isolation: the namespace {ns} was not created by Navirack, it is not touched', { ns }));
    return n;
  }

  /** Server-side apply of an environment object, refused when an object of that name exists without Navirack's labels. */
  private async ensure(path: string, obj: Obj, slug: string | null, secrets?: string[]) {
    const cur = await this.k.get<Obj>(path);
    if (cur) {
      const ok = slug === null ? cur.metadata?.labels?.[L_MANAGED] === 'true' : owned(cur, slug);
      if (!ok) throw new K8sIsolationError(t('Isolation: {kind} {namespace}/{name} exists without the Navirack labels, it is not touched', { kind: obj.kind, namespace: obj.metadata?.namespace, name: obj.metadata?.name }));
    }
    return this.k.apply(path, obj, secrets);
  }

  /** Created once, never re-applied (a PersistentVolumeClaim's spec is immutable). */
  private async ensureOnce(path: string, obj: Obj, slug: string) {
    const cur = await this.k.get<Obj>(path);
    if (cur) { if (!owned(cur, slug)) throw new K8sIsolationError(t('Isolation: {kind} {name} exists without the Navirack labels', { kind: obj.kind, name: obj.metadata?.name })); return cur; }
    return this.k.create(path.slice(0, path.lastIndexOf('/')), obj);
  }

  private async siteDeployment(ns: string, slug: string): Promise<Obj | null> {
    const d = await this.k.get<Obj>(P.apps(ns, 'deployments', siteName(slug)));
    if (d && !owned(d, slug)) throw new K8sIsolationError(t('Isolation: the Deployment {ns}/{value} was not created by Navirack', { ns, value: siteName(slug) }));
    return d;
  }

  // -------------------------------------------------------------------------------------------
  async ensureProject(clientSlug: string, existing: string | null): Promise<string> {
    if (!SLUG_RE.test(clientSlug)) throw new Error(`client invalide : ${clientSlug}`);
    // A reference of another engine (Coolify project uuid) is not reused: the client gets its namespace.
    const ns = existing && K8S_PROJECT_RE.test(existing) ? existing : clientNamespace(clientSlug);
    const cur = await this.managedNamespace(ns);
    if (!cur) await this.k.create('/api/v1/namespaces', namespaceManifest(ns, clientSlug));
    // Rights of the panel in this namespace only (deploy/kubernetes/rbac.yaml): bound before anything else is created.
    if (this.c.tenantRole) await this.ensure(`/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/navirack-panel`, tenantRoleBindingManifest(ns, this.c), null);
    // A new RoleBinding can take a moment to reach the API server's authorizer: refusals (403) are retried. [P-1]
    await afterBinding(() => this.ensure(P.core(ns, 'resourcequotas', 'navirack-quota'), quotaManifest(ns, this.c), null));
    await this.ensure(P.core(ns, 'limitranges', 'navirack-limits'), limitRangeManifest(ns), null);
    await this.ensure(P.net(ns, 'networkpolicies', 'navirack-default-deny'), defaultDenyManifest(ns), null);
    if (this.c.registryPullConfig) await this.ensure(P.core(ns, 'secrets', 'navirack-registry-pull'), pullSecretManifest(ns, this.c.registryPullConfig), null, [this.c.registryPullConfig]);
    return ns;
  }

  async deploy(spec: DeploySpec): Promise<DeployHandle> {
    if (!this.c.registry) throw new Error(t('K8S_REGISTRY missing: the Kubernetes engine builds images into a registry'));
    const slug = spec.environmentSlug;
    const ns = spec.projectRef && K8S_PROJECT_RE.test(spec.projectRef) ? spec.projectRef : null;
    if (!ns) throw new Error(t('unknown customer namespace ({projectRef})', { projectRef: spec.projectRef }));
    await this.requireNamespace(ns);
    const port = spec.port ?? spec.healthcheck?.port ?? (Number(spec.env.PORT) || 8080);
    const volumePath = spec.volumePath ?? '/app/storage';
    validateSite({ slug, domains: spec.domains, port, volumePath, env: spec.env });
    const id = newId('b');
    const ref = `${ns}/${slug}@${id}`;
    const image = `${this.c.registry}/${envKey(slug)}:${id}`;
    const secrets = Object.values(spec.env);
    const current = await this.siteDeployment(ns, slug);
    const images: string[] = parseList(current?.metadata?.annotations?.[A_IMAGES]);
    const curPod = current?.spec?.template?.spec?.containers?.find((x: any) => x.name === 'site');
    const curSecret = curPod?.envFrom?.[0]?.secretRef?.name;

    // Objects that do not depend on the new image: applied now (the running version keeps serving).
    const envSecret = `${siteName(slug)}-env-${id}`;
    await this.ensure(P.core(ns, 'secrets', envSecret), envSecretManifest(slug, ns, envSecret, spec.env), slug, secrets);
    await this.ensureOnce(P.core(ns, 'persistentvolumeclaims', `${siteName(slug)}-data`), pvcManifest(slug, ns, this.c), slug);
    await this.ensure(P.core(ns, 'services', siteName(slug)), serviceManifest(slug, ns), slug);
    await this.ensure(P.net(ns, 'networkpolicies', `${siteName(slug)}-site`), siteNetworkPolicy(slug, ns, port, this.c), slug);
    await this.ensure(P.net(ns, 'networkpolicies', `${siteName(slug)}-db`), dbNetworkPolicy(slug, ns), slug);
    if (spec.domains.length) await this.ensure(P.net(ns, 'ingresses', siteName(slug)), ingressManifest(slug, ns, spec.domains, this.c), slug);
    else await this.deleteOwned(P.net(ns, 'ingresses', siteName(slug)), slug);

    // The Deployment applied once the image is pushed (getDeployment). It keeps no secret: variables are in envSecret.
    const site: SiteSpec = {
      slug, ns, image, envSecret, port, volumePath, cpu: spec.limits.cpu, memoryMb: spec.limits.memoryMb, user: spec.runAsUser, domains: spec.domains,
      sleepAfterMin: spec.sleepAfterMin ?? 0, deploymentRef: ref, images: [image, ...images.filter((i) => i !== image)].slice(0, this.c.keepImages),
      previous: curPod?.image && curSecret ? { image: curPod.image, secret: curSecret } : null, replicas: 1,
    };
    const plan = deploymentManifest(site, this.c);
    const b = buildManifests({ id, slug, targetNs: ns, image, dockerfile: spec.dockerfile, files: spec.files, git: spec.git ?? null, plan }, this.c);
    const bns = this.c.buildNamespace;
    await this.k.create(P.core(bns, 'configmaps'), b.configMap);
    if (b.gitSecret) await this.k.create(P.core(bns, 'secrets'), b.gitSecret, spec.git ? [spec.git.repo] : []);
    const job = await this.k.create<Obj>(P.batch(bns), b.job);
    // The build's ConfigMap and Secret go away with the Job (garbage collector, ttlSecondsAfterFinished).
    const owner = { metadata: { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: b.name, uid: job.metadata?.uid, blockOwnerDeletion: false }] } };
    if (job.metadata?.uid) {
      await this.k.mergePatch(P.core(bns, 'configmaps', `${b.name}-ctx`), owner);
      if (b.gitSecret) await this.k.mergePatch(P.core(bns, 'secrets', `${b.name}-git`), owner);
    }
    return { resourceRef: KubernetesOrchestrator.resourceRef(ns, slug), deploymentRef: ref, imageTag: image };
  }

  private async requireNamespace(ns: string) {
    if (!(await this.managedNamespace(ns))) throw new Error(t('the namespace {ns} does not exist (customer project to recreate)', { ns }));
  }

  /** Build Job → apply the Deployment → rollout; derived from the cluster's objects (no state in the panel). */
  async getDeployment(ref: string): Promise<EngineDeployment> {
    const [ns, slug, id] = this.parseDeployment(ref);
    const logs: string[] = [];
    let commitSha: string | undefined, commitMessage: string | undefined;
    if (id.startsWith('b')) {
      const bns = this.c.buildNamespace;
      const job = await this.k.get<Obj>(P.batch(bns, buildName(id)));
      if (job && !owned(job, slug)) throw new K8sIsolationError(t('Isolation: the build {value} was not started by Navirack', { value: buildName(id) }));
      const dep = await this.siteDeployment(ns, slug);
      const applied = dep?.metadata?.annotations?.[A_DEPLOYMENT] === ref;
      if (!job && !applied) return { status: 'cancelled', logs: [t('Build not found (cancelled or expired)')] };
      if (job) {
        const pod = (await this.k.list<Obj>(P.core(bns, 'pods'), `job-name=${buildName(id)}`))[0];
        if (pod) {
          const git = (pod.status?.initContainerStatuses ?? []).find((s: any) => s.name === 'git');
          const msg: string = git?.state?.terminated?.message ?? '';
          if (msg) { const [sha, ...rest] = msg.trim().split('\n'); commitSha = sha || undefined; commitMessage = rest.join(' ') || undefined; }
          for (const ctr of ['git', 'context', 'buildkit']) {
            try {
              const text = await this.k.request<string>('GET', `${P.core(bns, 'pods', pod.metadata!.name!)}/log`, undefined, { text: true, query: { container: ctr, tailLines: 2000 } });
              for (const line of text.split('\n')) if (line.trim()) logs.push(maskAll(line, []));
            } catch { /* container not started yet, or no such container (no git step) */ }
          }
          if (pod.status?.phase === 'Pending' && (pod.status?.conditions ?? []).some((x: any) => x.type === 'PodScheduled' && x.status === 'False')) {
            logs.push(t('Waiting for resources for the build (low priority: sites come first)…'));
          }
        } else logs.push(t('Build queued (low priority)…'));
        const cond = (t: string) => (job.status?.conditions ?? []).find((x: any) => x.type === t && x.status === 'True');
        const failed = cond('Failed');
        if (failed) { logs.push(`ERREUR : la construction a échoué (${failed.reason ?? 'échec'}${failed.message ? ` : ${maskAll(failed.message, [])}` : ''}) ; la version précédente reste en ligne`); return { status: 'failed', logs, commitSha, commitMessage }; }
        if (!cond('Complete')) return { status: job.status?.active ? 'running' : 'queued', logs, commitSha, commitMessage };
      }
      if (!applied) {
        logs.push(t('Image pushed to the registry; updating the site…'));
        const cm = await this.k.get<Obj>(P.core(bns, 'configmaps', `${buildName(id)}-ctx`));
        const planJson = cm?.data?.['navirack-plan.json'] ?? cm?.data?.['navirack-plan.json']; // jobs started before the rename
        const plan = planJson ? JSON.parse(planJson) : null;
        if (!plan || !owned(cm, slug)) { logs.push(t('ERROR: deployment plan not found')); return { status: 'failed', logs, commitSha, commitMessage }; }
        await this.ensure(P.apps(ns, 'deployments', siteName(slug)), plan, slug);
        await this.pruneEnvSecrets(ns, slug, plan);
      }
    }
    const r = await this.rollout(ns, slug, ref, logs);
    return { status: r, logs, commitSha, commitMessage };
  }

  /** Rollout of the Deployment at `ref`; on failure the previous image and variables are put back. */
  private async rollout(ns: string, slug: string, ref: string, logs: string[]): Promise<EngineDeployment['status']> {
    const d = await this.siteDeployment(ns, slug);
    if (!d) { logs.push('ERREUR : Deployment introuvable'); return 'failed'; }
    if (d.metadata?.annotations?.[A_DEPLOYMENT] !== ref) { logs.push(t('A more recent deploy replaced this one')); return 'cancelled'; }
    const st = d.status ?? {};
    const want = d.spec?.replicas ?? 1;
    const progressing = (st.conditions ?? []).find((x: any) => x.type === 'Progressing');
    // Pods of the new version stuck on an error that will not resolve by itself.
    const pods = await this.k.list<Obj>(P.core(ns, 'pods'), `${L_ENV}=${envKey(slug)},${L_COMPONENT}=site`);
    const image = d.spec?.template?.spec?.containers?.find((x: any) => x.name === 'site')?.image;
    const stuck = pods.filter((p) => p.spec?.containers?.find((x: any) => x.name === 'site')?.image === image).flatMap((p) => [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])])
      .map((s: any) => ({ reason: s.state?.waiting?.reason as string | undefined, restarts: s.restartCount ?? 0 }))
      .find((s) => s.reason && (['ErrImagePull', 'ImagePullBackOff', 'CreateContainerConfigError', 'InvalidImageName'].includes(s.reason) || (s.reason === 'CrashLoopBackOff' && s.restarts >= 3)));
    if (stuck || (progressing?.status === 'False' && progressing?.reason === 'ProgressDeadlineExceeded')) {
      logs.push(t('ERROR: the new version does not start ({value})', { value: stuck?.reason ?? 'délai de déploiement dépassé' }));
      await this.revert(ns, slug, d, logs);
      return 'failed';
    }
    const done = (st.observedGeneration ?? 0) >= (d.metadata?.generation ?? 0) && (st.updatedReplicas ?? 0) >= want && (st.availableReplicas ?? 0) >= want && (st.replicas ?? 0) <= want;
    if (!done) { logs.push(t('Starting the new version ({value}/{want} up to date, {value2} ready)…', { value: st.updatedReplicas ?? 0, want, value2: st.availableReplicas ?? 0 })); return 'running'; }
    logs.push(t('Traffic switch done'));
    return 'succeeded';
  }

  private async revert(ns: string, slug: string, d: Obj, logs: string[]) {
    const prev = parsePrevious(d.metadata?.annotations?.[A_PREVIOUS]);
    if (!prev) { logs.push(t('No previous version: the site stays stopped on this version')); return; }
    await this.patchSite(ns, slug, prev.image, prev.secret, `${ns}/${slug}@reverted`);
    logs.push(t('The previous version stays online'));
  }

  private async patchSite(ns: string, slug: string, image: string, secret: string | null, ref: string) {
    const pod: any = { containers: [{ name: 'site', image, ...(secret ? { envFrom: [{ secretRef: { name: secret } }] } : {}) }], initContainers: [{ name: 'seed', image }] };
    // Strategic merge patch: containers are merged by name.
    await this.k.request('PATCH', P.apps(ns, 'deployments', siteName(slug)), { metadata: { annotations: { [A_DEPLOYMENT]: ref } }, spec: { replicas: 1, template: { spec: pod } } },
      { contentType: 'application/strategic-merge-patch+json' });
  }

  /** Keeps the variables of the current version and of the previous one (revert); the older Secrets are deleted. */
  private async pruneEnvSecrets(ns: string, slug: string, plan: any) {
    const keep = new Set<string>();
    keep.add(plan?.spec?.template?.spec?.containers?.[0]?.envFrom?.[0]?.secretRef?.name);
    const prev = parsePrevious(plan?.metadata?.annotations?.[A_PREVIOUS]);
    if (prev) keep.add(prev.secret);
    for (const s of await this.k.list<Obj>(P.core(ns, 'secrets'), `${envSelector(slug)},${L_COMPONENT}=site-env`)) {
      if (owned(s, slug) && !keep.has(s.metadata!.name!)) await this.k.delete(P.core(ns, 'secrets', s.metadata!.name!));
    }
  }

  async cancelDeployment(ref: string) {
    const [, slug, id] = this.parseDeployment(ref);
    if (!id.startsWith('b')) return;
    const path = P.batch(this.c.buildNamespace, buildName(id));
    const job = await this.k.get<Obj>(path);
    if (job && owned(job, slug)) await this.k.delete(path);
  }

  /** Re-points the Deployment to one of the last images kept (K8S_KEEP_IMAGES), with the current variables. */
  async rollback(resourceRef: string, imageTag: string): Promise<DeployHandle> {
    const [ns, slug] = this.parseResource(resourceRef);
    const d = await this.siteDeployment(ns, slug);
    if (!d) throw new Error(t('environment never deployed on Kubernetes'));
    const images = parseList(d.metadata?.annotations?.[A_IMAGES]);
    if (!images.includes(imageTag)) throw new Error(t('image {imageTag} not kept (only the last {keepImages} are)', { imageTag, keepImages: this.c.keepImages }));
    const ref = `${ns}/${slug}@${newId('r')}`;
    await this.patchSite(ns, slug, imageTag, null, ref);
    return { resourceRef, deploymentRef: ref, imageTag };
  }

  /** start/stop scale the site and its databases to 1/0: a stopped site uses no CPU or memory (its volumes stay). */
  private async scale(ref: string, replicas: number) {
    const [ns, slug] = this.parseResource(ref);
    await this.requireNamespace(ns);
    const d = await this.siteDeployment(ns, slug);
    if (!d) throw new Error(t('environment never deployed on Kubernetes'));
    for (const s of await this.k.list<Obj>(P.apps(ns, 'statefulsets'), envSelector(slug))) {
      if (owned(s, slug)) await this.k.mergePatch(P.apps(ns, 'statefulsets', s.metadata!.name!), { spec: { replicas } });
    }
    await this.k.mergePatch(P.apps(ns, 'deployments', siteName(slug)), { spec: { replicas } });
  }

  async start(ref: string) { await this.scale(ref, 1); }
  async stop(ref: string) { await this.scale(ref, 0); }

  /** Same annotation as `kubectl rollout restart`: pods replaced one by one, the site stays online. */
  async restart(ref: string) {
    const [ns, slug] = this.parseResource(ref);
    if (!(await this.siteDeployment(ns, slug))) throw new Error(t('environment never deployed on Kubernetes'));
    await this.k.mergePatch(P.apps(ns, 'deployments', siteName(slug)), { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } });
  }

  async status(ref: string): Promise<'running' | 'stopped' | 'error' | 'unknown'> {
    const [ns, slug] = this.parseResource(ref);
    if (!(await this.managedNamespace(ns))) return 'unknown';
    const d = await this.siteDeployment(ns, slug);
    if (!d) return 'unknown';
    if ((d.spec?.replicas ?? 1) === 0) return 'stopped';
    const conds = d.status?.conditions ?? [];
    if ((d.status?.availableReplicas ?? 0) >= 1 && conds.some((x: any) => x.type === 'Available' && x.status === 'True')) return 'running';
    if (conds.some((x: any) => (x.type === 'Progressing' && x.status === 'False') || (x.type === 'ReplicaFailure' && x.status === 'True'))) return 'error';
    return (d.status?.availableReplicas ?? 0) >= 1 ? 'running' : 'unknown';
  }

  /** Deletes every object of the environment carrying navirack.managed=true and its navirack.env label (volumes and builds included). */
  async remove(ref: string) {
    const [ns, slug] = this.parseResource(ref);
    if (!(await this.managedNamespace(ns))) return;
    for (const [path] of ENV_KINDS) {
      for (const o of await this.k.list<Obj>(path(ns), envSelector(slug))) {
        if (owned(o, slug)) await this.k.delete(path(ns, o.metadata!.name!));
      }
    }
    for (const j of await this.k.list<Obj>(P.batch(this.c.buildNamespace), `${envSelector(slug)},${L_COMPONENT}=build`)) {
      if (owned(j, slug) && j.metadata?.annotations?.['navirack.target-namespace'] === ns) await this.k.delete(P.batch(this.c.buildNamespace, j.metadata!.name!));
    }
  }

  private async deleteOwned(path: string, slug: string) {
    const o = await this.k.get<Obj>(path);
    if (o && owned(o, slug)) await this.k.delete(path);
  }

  async ping() {
    try {
      const v = await this.k.request<{ gitVersion?: string }>('GET', '/version');
      const b = await this.k.get<Obj>(P.ns(this.c.buildNamespace));
      const problems = [!this.c.registry && 'K8S_REGISTRY manquant', !b && t('namespace {buildNamespace} missing (deploy/kubernetes/build.yaml)', { buildNamespace: this.c.buildNamespace })].filter(Boolean);
      const where = this.k.conn.source === 'in-cluster' ? t('in the cluster') : t('outside the cluster');
      return { ok: problems.length === 0, detail: `Kubernetes ${v.gitVersion ?? '?'} (${where}) · registre ${this.c.registry || '—'} · constructions dans ${this.c.buildNamespace}${problems.length ? ` · ${problems.join(', ')}` : ''}` };
    } catch (e) { return { ok: false, detail: (e as Error).message }; }
  }

  async createDatabase(spec: { kind: 'redis' | 'postgresql'; projectRef: string; name: string; password: string; memoryMb: number; environmentSlug?: string }) {
    const slug = spec.environmentSlug;
    if (!slug || !SLUG_RE.test(slug)) throw new Error(t('unknown database environment'));
    const ns = spec.projectRef;
    if (!K8S_PROJECT_RE.test(ns)) throw new Error(t('invalid customer namespace: {ns}', { ns }));
    await this.requireNamespace(ns);
    const m = dbManifests(slug, ns, spec.kind, spec.password, spec.memoryMb, this.c);
    await this.ensure(P.net(ns, 'networkpolicies', `${siteName(slug)}-db`), dbNetworkPolicy(slug, ns), slug);
    await this.ensure(P.core(ns, 'secrets', `${m.name}-auth`), m.secret, slug, [spec.password]);
    await this.ensure(P.core(ns, 'services', m.name), m.service, slug);
    await this.ensure(P.apps(ns, 'statefulsets', m.name), m.statefulSet, slug);
    return { ref: `${ns}/${m.name}`, host: m.host };
  }

  async removeDatabase(ref: string) {
    const m = K8S_DATABASE_RE.exec(ref);
    if (!m) throw new K8sIsolationError(t('invalid Kubernetes engine database: {ref}', { ref }));
    const [ns, name] = [m[1], m[3]];
    if (!(await this.managedNamespace(ns))) return;
    const sts = await this.k.get<Obj>(P.apps(ns, 'statefulsets', name));
    const isOurs = (o: Obj | null) => !!o && o.metadata?.labels?.[L_MANAGED] === 'true' && o.metadata?.labels?.[L_COMPONENT] === 'db' && o.metadata?.labels?.[L_DB] === name;
    if (sts && !isOurs(sts)) throw new K8sIsolationError(t('Isolation: the database {ref} was not created by Navirack', { ref }));
    for (const [path, kind] of ENV_KINDS) {
      if (!['StatefulSet', 'Service', 'Secret', 'PersistentVolumeClaim'].includes(kind)) continue;
      for (const o of await this.k.list<Obj>(path(ns), `${L_MANAGED}=true,${L_DB}=${name}`)) if (isOurs(o)) await this.k.delete(path(ns, o.metadata!.name!));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Helpers for the agent features on Kubernetes (k8s/agent.ts).

  /** A ready pod of the environment's site, and where its volume is mounted. */
  async sitePod(ns: string, slug: string): Promise<{ pod: string; volumePath: string }> {
    const d = await this.siteDeployment(ns, slug);
    if (!d) throw new Error(t('environment never deployed on Kubernetes'));
    if ((d.spec?.replicas ?? 1) === 0) throw new Error(t('the site is stopped: start it to reach its files'));
    const pods = (await this.k.list<Obj>(P.core(ns, 'pods'), `${L_ENV}=${envKey(slug)},${L_COMPONENT}=site`)).filter((p) => owned(p, slug));
    const ready = pods.find((p) => p.status?.phase === 'Running' && (p.status?.conditions ?? []).some((x: any) => x.type === 'Ready' && x.status === 'True'))
      ?? pods.find((p) => p.status?.phase === 'Running');
    if (!ready) throw new Error(t('no site container running'));
    return { pod: ready.metadata!.name!, volumePath: d.metadata?.annotations?.[A_VOLUME_PATH] || '/app/storage' };
  }

  get client() { return this.k; }
  get config() { return this.c; }
}

async function afterBinding<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) { if (!(e instanceof KubeError && e.status === 403) || i >= 5) throw e; await new Promise((r) => setTimeout(r, 300 * (i + 1))); }
  }
}

function parseList(s: string | undefined): string[] {
  try { const v = JSON.parse(s ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; }
}
function parsePrevious(s: string | undefined): { image: string; secret: string } | null {
  try { const v = s ? JSON.parse(s) : null; return v && typeof v.image === 'string' && typeof v.secret === 'string' ? v : null; } catch { return null; }
}

