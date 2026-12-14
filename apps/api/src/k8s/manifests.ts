/**
 * Pure builders of the Kubernetes objects of the Kubernetes engine (unit-tested without a cluster).
 *
 * Mapping (see README "Kubernetes (support no. 2)"):
 *  - one namespace per client, navirack-<client>, labelled navirack.managed=true, with a ResourceQuota, a LimitRange and a
 *    default-deny NetworkPolicy;
 *  - per environment: Deployment, Service, Ingress, PersistentVolumeClaim, Secret (variables) and NetworkPolicies,
 *    every object labelled navirack.managed=true and navirack.env=<environment key>;
 *  - per one-click database: StatefulSet + Service + Secret, reachable only from its environment;
 *  - builds: a Job in the build namespace (BuildKit rootless), low priority, pushing to the configured registry.
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { t } from '../lib/i18n.js';

export const L_MANAGED = 'navirack.managed';
export const L_ENV = 'navirack.env';
export const L_COMPONENT = 'navirack.component';
export const L_DB = 'navirack.db';
export const A_SLUG = 'navirack.env-slug';
export const A_DEPLOYMENT = 'navirack.deployment-ref';
export const A_IMAGES = 'navirack.images';
export const A_PREVIOUS = 'navirack.previous';
export const A_VOLUME_PATH = 'navirack.volume-path';
export const A_SLEEP = 'navirack.sleep-after-min';
export const SITE_CONTAINER = 'site';

export interface K8sConfig {
  ingressClass: string;
  /** Namespace of the ingress controller (the only source allowed to reach the sites). */
  ingressNamespace: string;
  /** cert-manager issuer for the sites' certificates; empty: no TLS section (the controller's default certificate). */
  tlsIssuer: string;
  tlsIssuerKind: 'cluster-issuer' | 'issuer';
  storageClass: string;
  volumeAccessMode: 'ReadWriteOnce' | 'ReadWriteMany';
  volumeSizeGb: number;
  dbVolumeSizeGb: number;
  /** Registry repository prefix the builds push to, e.g. registry.example.com/navirack. */
  registry: string;
  /** dockerconfigjson Secret of the build namespace, with push rights. */
  registryPushSecret: string;
  /** dockerconfigjson content (read from a file) copied into each client namespace as navirack-registry-pull; empty: public pulls. */
  registryPullConfig: string;
  buildNamespace: string;
  buildkitImage: string;
  gitImage: string;
  buildCpu: number;
  buildMemoryMb: number;
  buildPriorityClass: string;
  sitePriorityClass: string;
  buildNodeSelector: Record<string, string>;
  buildTolerations: { key: string; operator: 'Exists' | 'Equal'; value?: string; effect?: string }[];
  keepImages: number;
  quota: { cpu: number; memoryMb: number; storageGb: number; pods: number };
  cpuRequestRatio: number;
  memoryRequestRatio: number;
  /** Address ranges the sites may not reach (cluster networks, cloud metadata). */
  egressExcept: string[];
  redisImage: string;
  postgresImage: string;
  /** ClusterRole bound in each client namespace to the panel's service account ('' : rights granted otherwise). */
  tenantRole: string;
  serviceAccount: { namespace: string; name: string };
}

const num = (v: string | undefined, d: number) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n > 0 ? n : d; };

export function loadK8sConfig(env: NodeJS.ProcessEnv = process.env, readFile: (p: string) => string = () => ''): K8sConfig {
  const pairs = (s: string | undefined) => Object.fromEntries((s ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)]; }).filter(([k]) => k));
  const tolerations = (env.K8S_BUILD_TOLERATIONS ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((t) => {
    // key[=value][:Effect]
    const [kv, effect] = t.split(':');
    const [key, value] = kv.split('=');
    return value ? { key, operator: 'Equal' as const, value, ...(effect ? { effect } : {}) } : { key, operator: 'Exists' as const, ...(effect ? { effect } : {}) };
  });
  return {
    ingressClass: env.K8S_INGRESS_CLASS || 'traefik',
    ingressNamespace: env.K8S_INGRESS_NAMESPACE || 'traefik',
    tlsIssuer: env.K8S_TLS_ISSUER ?? '',
    tlsIssuerKind: env.K8S_TLS_ISSUER_KIND === 'issuer' ? 'issuer' : 'cluster-issuer',
    storageClass: env.K8S_STORAGE_CLASS ?? '',
    volumeAccessMode: env.K8S_VOLUME_ACCESS_MODE === 'ReadWriteMany' ? 'ReadWriteMany' : 'ReadWriteOnce',
    volumeSizeGb: num(env.K8S_VOLUME_SIZE_GB, 5),
    dbVolumeSizeGb: num(env.K8S_DB_VOLUME_SIZE_GB, 2),
    registry: (env.K8S_REGISTRY ?? '').replace(/\/+$/, ''),
    registryPushSecret: env.K8S_REGISTRY_PUSH_SECRET || 'navirack-registry-push',
    registryPullConfig: env.K8S_REGISTRY_PULL_CONFIG_FILE ? readFile(env.K8S_REGISTRY_PULL_CONFIG_FILE) : '',
    buildNamespace: env.K8S_BUILD_NAMESPACE || 'navirack-build',
    buildkitImage: env.K8S_BUILDKIT_IMAGE || 'moby/buildkit:rootless',
    gitImage: env.K8S_GIT_IMAGE || 'alpine/git:latest',
    buildCpu: num(env.K8S_BUILD_CPU, 1),
    buildMemoryMb: num(env.K8S_BUILD_MEMORY_MB, 2048),
    buildPriorityClass: env.K8S_BUILD_PRIORITY_CLASS || 'navirack-build-low',
    sitePriorityClass: env.K8S_SITE_PRIORITY_CLASS ?? 'navirack-site',
    buildNodeSelector: pairs(env.K8S_BUILD_NODE_SELECTOR),
    buildTolerations: tolerations,
    keepImages: Math.max(1, Math.floor(num(env.K8S_KEEP_IMAGES, 3))),
    quota: { cpu: num(env.K8S_QUOTA_CPU, 4), memoryMb: num(env.K8S_QUOTA_MEMORY_MB, 8192), storageGb: num(env.K8S_QUOTA_STORAGE_GB, 50), pods: Math.floor(num(env.K8S_QUOTA_PODS, 30)) },
    cpuRequestRatio: Math.min(1, num(env.K8S_CPU_REQUEST_RATIO, 0.1)),
    memoryRequestRatio: Math.min(1, num(env.K8S_MEMORY_REQUEST_RATIO, 0.5)),
    egressExcept: (env.K8S_EGRESS_EXCEPT ?? '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10').split(',').map((s) => s.trim()).filter(Boolean),
    redisImage: env.K8S_REDIS_IMAGE || 'valkey/valkey:8-alpine',
    postgresImage: env.K8S_POSTGRES_IMAGE || 'postgres:17-alpine',
    tenantRole: env.K8S_TENANT_ROLE ?? 'navirack-tenant',
    serviceAccount: (() => { const [namespace, name] = (env.K8S_SERVICE_ACCOUNT || 'navirack:navirack-panel').split(':'); return { namespace, name: name || 'navirack-panel' }; })(),
  };
}

// ---------------------------------------------------------------------------------------------
// Names

const hash8 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 8);
/** DNS-1123 label of at most `max` characters; longer names are cut and suffixed with a hash (stable, no collision). */
export function dnsName(base: string, max = 63): string {
  if (base.length <= max) return base;
  return `${base.slice(0, max - 9).replace(/-+$/, '')}-${hash8(base)}`;
}
/** Key of an environment in labels and names (label values are limited to 63 characters). */
export const envKey = (slug: string) => dnsName(slug, 63);
export const clientNamespace = (clientSlug: string) => dnsName(`navirack-${clientSlug}`, 63);
export const siteName = (slug: string) => dnsName(`navirack-${slug}`, 63);
export const dbName = (slug: string, kind: 'redis' | 'postgresql') => dnsName(`navirackdb-${kind === 'redis' ? 'redis' : 'pg'}-${slug}`, 52);
export const buildName = (id: string) => `navirack-build-${id}`;
export const envSecretName = (slug: string, id: string) => `${siteName(slug)}-env-${id}`;
export const PULL_SECRET = 'navirack-registry-pull';

export const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,98}[a-z0-9])?$/;
const HOST_RE = /^(?=.{1,253}$)(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,254}$/;

export const managedLabels = (slug: string, component: string, extra: Record<string, string> = {}) =>
  ({ [L_MANAGED]: 'true', [L_ENV]: envKey(slug), [L_COMPONENT]: component, 'app.kubernetes.io/managed-by': 'navirack', ...extra });
export const envSelector = (slug: string) => `${L_MANAGED}=true,${L_ENV}=${envKey(slug)}`;

// ---------------------------------------------------------------------------------------------
// Runtime user of the image: the kubelet can only enforce runAsNonRoot with a numeric user, so the
// user names of the Navirack packs are mapped to their uid. [P-1] uids of the base images to confirm.
export const PACK_UIDS: Record<string, number> = { node: 1000, app: 10001, 'www-data': 33, nobody: 65534 };
/** Root capabilities kept for images that start as root and drop to their own user (nginx, databases). */
export const ROOT_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'];

export function podUser(user: string | undefined): { uid: number | null; readOnlyRoot: boolean } {
  const uid = user && user in PACK_UIDS ? PACK_UIDS[user] : null;
  // Runtimes that only write to their volume and /tmp get a read-only root file system. [P-1] PHP images
  // (OpenLiteSpeed, FPM, Apache) write outside these paths, so they keep a writable one.
  return { uid, readOnlyRoot: uid !== null && (user === 'node' || user === 'app') };
}

const cpuQty = (cpu: number) => `${Math.max(1, Math.round(cpu * 1000))}m`;
const memQty = (mb: number) => `${Math.max(1, Math.round(mb))}Mi`;

// ---------------------------------------------------------------------------------------------
// Client namespace

export function namespaceManifest(ns: string, clientSlug: string) {
  return {
    apiVersion: 'v1', kind: 'Namespace',
    metadata: {
      name: ns,
      labels: {
        [L_MANAGED]: 'true', 'navirack.client': dnsName(clientSlug, 63), 'app.kubernetes.io/managed-by': 'navirack',
        // Images that start as root (nginx, databases) need "baseline"; "restricted" is reported as a warning.
        'pod-security.kubernetes.io/enforce': 'baseline', 'pod-security.kubernetes.io/warn': 'restricted', 'pod-security.kubernetes.io/audit': 'restricted',
      },
    },
  };
}

const nsLabels = { [L_MANAGED]: 'true', [L_COMPONENT]: 'namespace', 'app.kubernetes.io/managed-by': 'navirack' };

/** Gives the panel's service account the rights of the tenant ClusterRole in this namespace only. */
export function tenantRoleBindingManifest(ns: string, c: K8sConfig) {
  return {
    apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'navirack-panel', namespace: ns, labels: nsLabels },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: c.tenantRole },
    subjects: [{ kind: 'ServiceAccount', name: c.serviceAccount.name, namespace: c.serviceAccount.namespace }],
  };
}

export function quotaManifest(ns: string, c: K8sConfig) {
  return {
    apiVersion: 'v1', kind: 'ResourceQuota', metadata: { name: 'navirack-quota', namespace: ns, labels: nsLabels },
    spec: { hard: { 'limits.cpu': String(c.quota.cpu), 'limits.memory': memQty(c.quota.memoryMb), 'requests.storage': `${c.quota.storageGb}Gi`, pods: String(c.quota.pods), 'services.loadbalancers': '0', 'services.nodeports': '0' } },
  };
}

export function limitRangeManifest(ns: string) {
  return {
    apiVersion: 'v1', kind: 'LimitRange', metadata: { name: 'navirack-limits', namespace: ns, labels: nsLabels },
    spec: { limits: [{ type: 'Container', default: { cpu: '500m', memory: '256Mi' }, defaultRequest: { cpu: '50m', memory: '64Mi' }, max: { cpu: '8', memory: '32Gi' } }] },
  };
}

/** Nothing reaches a pod of the namespace unless a policy of its environment allows it. */
export function defaultDenyManifest(ns: string) {
  return { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'navirack-default-deny', namespace: ns, labels: nsLabels }, spec: { podSelector: {}, policyTypes: ['Ingress'] } };
}

export function pullSecretManifest(ns: string, dockerConfig: string) {
  return { apiVersion: 'v1', kind: 'Secret', type: 'kubernetes.io/dockerconfigjson', metadata: { name: PULL_SECRET, namespace: ns, labels: nsLabels }, stringData: { '.dockerconfigjson': dockerConfig } };
}

// ---------------------------------------------------------------------------------------------
// Environment

export interface SiteSpec {
  slug: string;
  ns: string;
  image: string;
  envSecret: string;
  port: number;
  volumePath: string;
  cpu: number;
  memoryMb: number;
  user?: string;
  domains: string[];
  sleepAfterMin: number;
  deploymentRef: string;
  images: string[];
  previous: { image: string; secret: string } | null;
  replicas: number;
}

export function validateSite(s: { slug: string; domains: string[]; port: number; volumePath: string; env: Record<string, string> }) {
  if (!SLUG_RE.test(s.slug)) throw new Error(`environnement invalide : ${s.slug}`);
  for (const d of s.domains) if (!HOST_RE.test(d)) throw new Error(`domaine invalide : ${d}`);
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error(`port invalide : ${s.port}`);
  if (!s.volumePath.startsWith('/') || posix.normalize(s.volumePath) !== s.volumePath || s.volumePath === '/' || /[\s"'`$\\]/.test(s.volumePath)) throw new Error(`dossier persistant invalide : ${s.volumePath}`);
  for (const k of Object.keys(s.env)) if (!ENV_KEY_RE.test(k)) throw new Error(t('invalid variable name: {k}', { k }));
}

export function envSecretManifest(slug: string, ns: string, name: string, env: Record<string, string>) {
  return { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name, namespace: ns, labels: managedLabels(slug, 'site-env'), annotations: { [A_SLUG]: slug } }, stringData: env };
}

export function pvcManifest(slug: string, ns: string, c: K8sConfig) {
  return {
    apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: `${siteName(slug)}-data`, namespace: ns, labels: managedLabels(slug, 'site'), annotations: { [A_SLUG]: slug } },
    spec: { accessModes: [c.volumeAccessMode], ...(c.storageClass ? { storageClassName: c.storageClass } : {}), resources: { requests: { storage: `${c.volumeSizeGb}Gi` } } },
  };
}

/**
 * Seeds an empty volume with what the image holds at the persistent path (Docker named volumes do it by
 * themselves, Kubernetes volumes do not): PHP and static packs serve their files from the volume. [P-1]
 */
const SEED_SCRIPT = 'if [ -z "$(ls -A /navirack-seed 2>/dev/null | grep -v \'^lost+found$\')" ] && [ -d "$NAVIRACK_VOLUME_PATH" ]; then cp -a "$NAVIRACK_VOLUME_PATH"/. /navirack-seed/ 2>/dev/null || cp -R "$NAVIRACK_VOLUME_PATH"/. /navirack-seed/; fi; exit 0';

export function deploymentManifest(s: SiteSpec, c: K8sConfig) {
  const name = siteName(s.slug);
  const labels = managedLabels(s.slug, 'site');
  const selector = { [L_ENV]: envKey(s.slug), [L_COMPONENT]: 'site' };
  const u = podUser(s.user);
  const root = u.uid === null;
  const caps = root ? { drop: ['ALL'], add: ROOT_CAPS } : { drop: ['ALL'] };
  const csc = { allowPrivilegeEscalation: false, privileged: false, capabilities: caps, readOnlyRootFilesystem: u.readOnlyRoot, ...(root ? {} : { runAsNonRoot: true, runAsUser: u.uid, runAsGroup: u.uid }) };
  const resources = {
    limits: { cpu: cpuQty(s.cpu), memory: memQty(s.memoryMb), 'ephemeral-storage': '1Gi' },
    requests: { cpu: cpuQty(s.cpu * c.cpuRequestRatio), memory: memQty(s.memoryMb * c.memoryRequestRatio), 'ephemeral-storage': '64Mi' },
  };
  return {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: {
      name, namespace: s.ns, labels,
      annotations: { [A_SLUG]: s.slug, [A_DEPLOYMENT]: s.deploymentRef, [A_IMAGES]: JSON.stringify(s.images), [A_PREVIOUS]: s.previous ? JSON.stringify(s.previous) : '',
        [A_VOLUME_PATH]: s.volumePath, [A_SLEEP]: String(s.sleepAfterMin) },
    },
    spec: {
      replicas: s.replicas,
      revisionHistoryLimit: c.keepImages,
      progressDeadlineSeconds: 600,
      selector: { matchLabels: selector },
      // The new pod starts next to the old one and takes traffic once ready: no interruption during a deployment.
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: { labels },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          ...(c.sitePriorityClass ? { priorityClassName: c.sitePriorityClass } : {}),
          ...(c.registryPullConfig ? { imagePullSecrets: [{ name: PULL_SECRET }] } : {}),
          securityContext: { seccompProfile: { type: 'RuntimeDefault' }, ...(root ? {} : { runAsNonRoot: true, runAsUser: u.uid, runAsGroup: u.uid, fsGroup: u.uid, fsGroupChangePolicy: 'OnRootMismatch' }) },
          // A ReadWriteOnce volume is attached to one node: the new pod is placed next to the running one. [P-1]
          ...(c.volumeAccessMode === 'ReadWriteOnce' ? { affinity: { podAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: selector }, topologyKey: 'kubernetes.io/hostname' }] } } } : {}),
          terminationGracePeriodSeconds: 30,
          initContainers: [{
            name: 'seed', image: s.image, command: ['sh', '-c', SEED_SCRIPT], env: [{ name: 'NAVIRACK_VOLUME_PATH', value: s.volumePath }],
            securityContext: csc, resources: { limits: { cpu: '500m', memory: '128Mi' }, requests: { cpu: '10m', memory: '16Mi' } },
            volumeMounts: [{ name: 'data', mountPath: '/navirack-seed' }],
          }],
          containers: [{
            name: SITE_CONTAINER, image: s.image, imagePullPolicy: 'IfNotPresent',
            ports: [{ name: 'http', containerPort: s.port, protocol: 'TCP' }],
            envFrom: [{ secretRef: { name: s.envSecret } }],
            resources, securityContext: csc,
            // TCP probes: an application answering 404 on / is still serving (the native engine accepts any status below 500).
            readinessProbe: { tcpSocket: { port: 'http' }, periodSeconds: 5, failureThreshold: 3 },
            livenessProbe: { tcpSocket: { port: 'http' }, initialDelaySeconds: 30, periodSeconds: 20, failureThreshold: 6 },
            volumeMounts: [{ name: 'data', mountPath: s.volumePath }, ...(u.readOnlyRoot ? [{ name: 'tmp', mountPath: '/tmp' }] : [])],
          }],
          volumes: [{ name: 'data', persistentVolumeClaim: { claimName: `${name}-data` } }, ...(u.readOnlyRoot ? [{ name: 'tmp', emptyDir: { sizeLimit: '256Mi' } }] : [])],
        },
      },
    },
  };
}

export function serviceManifest(slug: string, ns: string) {
  return {
    apiVersion: 'v1', kind: 'Service', metadata: { name: siteName(slug), namespace: ns, labels: managedLabels(slug, 'site') },
    spec: { type: 'ClusterIP', selector: { [L_ENV]: envKey(slug), [L_COMPONENT]: 'site' }, ports: [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }] },
  };
}

export function ingressManifest(slug: string, ns: string, domains: string[], c: K8sConfig) {
  const name = siteName(slug);
  const annotations: Record<string, string> = { [A_SLUG]: slug };
  if (c.tlsIssuer) annotations[`cert-manager.io/${c.tlsIssuerKind}`] = c.tlsIssuer;
  return {
    apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { name, namespace: ns, labels: managedLabels(slug, 'site'), annotations },
    spec: {
      ingressClassName: c.ingressClass,
      ...(c.tlsIssuer ? { tls: [{ hosts: domains, secretName: `${name}-tls` }] } : {}),
      rules: domains.map((host) => ({ host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name, port: { name: 'http' } } } }] } })),
    },
  };
}

/** Site: reachable only from the ingress controller; may reach DNS, its own databases and the Internet, never the cluster networks. */
export function siteNetworkPolicy(slug: string, ns: string, port: number, c: K8sConfig) {
  const key = envKey(slug);
  return {
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: `${siteName(slug)}-site`, namespace: ns, labels: managedLabels(slug, 'site') },
    spec: {
      podSelector: { matchLabels: { [L_ENV]: key, [L_COMPONENT]: 'site' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': c.ingressNamespace } } }], ports: [{ protocol: 'TCP', port }] }],
      egress: [
        { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }], ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] },
        { to: [{ podSelector: { matchLabels: { [L_ENV]: key, [L_COMPONENT]: 'db' } } }] },
        { to: [{ ipBlock: { cidr: '0.0.0.0/0', except: c.egressExcept } }] },
      ],
    },
  };
}

/** Databases of an environment: reachable only from that environment's site, no outgoing traffic. */
export function dbNetworkPolicy(slug: string, ns: string) {
  const key = envKey(slug);
  return {
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: `${siteName(slug)}-db`, namespace: ns, labels: managedLabels(slug, 'db') },
    spec: {
      podSelector: { matchLabels: { [L_ENV]: key, [L_COMPONENT]: 'db' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [{ from: [{ podSelector: { matchLabels: { [L_ENV]: key, [L_COMPONENT]: 'site' } } }] }],
      egress: [],
    },
  };
}

// ---------------------------------------------------------------------------------------------
// One-click databases

// Same start script as the native engine: the password goes to a private file, never on a command line.
export const REDIS_SCRIPT = `umask 077; s=valkey-server; command -v valkey-server >/dev/null 2>&1 || s=redis-server; ` +
  `u=valkey; id valkey >/dev/null 2>&1 || u=redis; printf 'requirepass "%s"\\nappendonly yes\\nmaxmemory %s\\nmaxmemory-policy allkeys-lru\\n' "$REDIS_PASSWORD" "$NAVIRACK_MAXMEMORY" > /tmp/navirack.conf; ` +
  `chown "$u" /tmp/navirack.conf; unset REDIS_PASSWORD; exec docker-entrypoint.sh "$s" /tmp/navirack.conf`;

export function dbManifests(slug: string, ns: string, kind: 'redis' | 'postgresql', password: string, memoryMb: number, c: K8sConfig) {
  const name = dbName(slug, kind);
  const labels = managedLabels(slug, 'db', { [L_DB]: name });
  const selector = { [L_ENV]: envKey(slug), [L_COMPONENT]: 'db', [L_DB]: name };
  const port = kind === 'redis' ? 6379 : 5432;
  const mount = kind === 'redis' ? '/data' : '/var/lib/postgresql/data';
  const secret = { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: `${name}-auth`, namespace: ns, labels, annotations: { [A_SLUG]: slug } }, stringData: { password } };
  const pw = { valueFrom: { secretKeyRef: { name: `${name}-auth`, key: 'password' } } };
  const container = kind === 'redis'
    ? { name: 'db', image: c.redisImage, command: ['sh', '-c', REDIS_SCRIPT], env: [{ name: 'REDIS_PASSWORD', ...pw }, { name: 'NAVIRACK_MAXMEMORY', value: `${Math.max(16, Math.floor(memoryMb * 0.8))}mb` }] }
    : { name: 'db', image: c.postgresImage, env: [{ name: 'POSTGRES_USER', value: 'app' }, { name: 'POSTGRES_DB', value: 'app' }, { name: 'POSTGRES_PASSWORD', ...pw }, { name: 'PGDATA', value: `${mount}/pgdata` }] };
  const statefulSet = {
    apiVersion: 'apps/v1', kind: 'StatefulSet', metadata: { name, namespace: ns, labels, annotations: { [A_SLUG]: slug } },
    spec: {
      replicas: 1, serviceName: name, selector: { matchLabels: selector },
      template: {
        metadata: { labels },
        spec: {
          automountServiceAccountToken: false, enableServiceLinks: false,
          ...(c.sitePriorityClass ? { priorityClassName: c.sitePriorityClass } : {}),
          securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
          terminationGracePeriodSeconds: 30,
          containers: [{
            ...container, ports: [{ name: kind, containerPort: port }],
            // The official images start as root and drop to their own user.
            securityContext: { allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ['ALL'], add: ROOT_CAPS } },
            resources: { limits: { cpu: '500m', memory: memQty(memoryMb) }, requests: { cpu: '25m', memory: memQty(memoryMb / 2) } },
            readinessProbe: { tcpSocket: { port }, periodSeconds: 5 },
            volumeMounts: [{ name: 'data', mountPath: mount }],
          }],
        },
      },
      volumeClaimTemplates: [{
        metadata: { name: 'data', labels },
        spec: { accessModes: ['ReadWriteOnce'], ...(c.storageClass ? { storageClassName: c.storageClass } : {}), resources: { requests: { storage: `${c.dbVolumeSizeGb}Gi` } } },
      }],
    },
  };
  const service = { apiVersion: 'v1', kind: 'Service', metadata: { name, namespace: ns, labels }, spec: { type: 'ClusterIP', selector, ports: [{ name: kind, port, targetPort: port }] } };
  return { secret, statefulSet, service, name, host: name };
}

// ---------------------------------------------------------------------------------------------
// Builds

/** Same rule as the native engine (agent/engine.go contextPath): relative paths go into the context as they are,
 *  absolute paths under navirack/files/ and are copied to that path in the image. */
export function contextPath(p: string): string {
  if (!p || p.length > 300 || /[\n\r\0 \t\\"'`$]/.test(p)) throw new Error(t('invalid file path: {p}', { p }));
  const clean = posix.normalize(p);
  if (p.startsWith('/')) { if (clean === '/') throw new Error(t('invalid file path: {p}', { p })); return `navirack/files${clean}`; }
  if (clean === '.' || clean.startsWith('..') || clean === 'Dockerfile.navirack') throw new Error(t('invalid file path: {p}', { p }));
  return clean.replace(/\/+$/, '');
}

export function buildDockerfile(dockerfile: string, files: { path: string }[]): string {
  const copies = files.filter((f) => f.path.startsWith('/')).map((f) => `COPY ${contextPath(f.path)} ${posix.normalize(f.path)}`);
  return copies.length ? `${dockerfile.replace(/\n+$/, '')}\n# Files generated by Navirack (per-environment configuration)\n${copies.join('\n')}\n` : dockerfile;
}

const GIT_REPO_RE = /^https:\/\/[^\s'"`$\\]+$/;
const GIT_REF_RE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,199}$/;

const GIT_SCRIPT = 'set -eu; cd /workspace; git init -q; ' +
  'git -c protocol.file.allow=never -c credential.helper= fetch -q --depth 1 -- "$NAVIRACK_GIT_URL" "$NAVIRACK_GIT_REF"; unset NAVIRACK_GIT_URL; ' +
  'git checkout -q FETCH_HEAD; git log -1 --format=\'%H%n%s\' > /dev/termination-log; rm -rf .git';
const CONTEXT_SCRIPT = 'set -eu; cp -RL /navirack-ctx/. /workspace/; rm -rf /workspace/..?*';

export interface BuildSpec {
  id: string;
  slug: string;
  targetNs: string;
  image: string;
  dockerfile: string;
  files: { path: string; content: string }[];
  git: { repo: string; ref: string } | null;
  /** Deployment to apply once the image is pushed (no secret in it: variables are in their own Secret). */
  plan: unknown;
}

export function buildManifests(b: BuildSpec, c: K8sConfig) {
  const name = buildName(b.id);
  const ns = c.buildNamespace;
  const labels = managedLabels(b.slug, 'build', { 'navirack.build': b.id });
  const annotations = { [A_SLUG]: b.slug, 'navirack.target-namespace': b.targetNs, 'navirack.image': b.image };
  if (b.git) {
    if (!GIT_REPO_RE.test(b.git.repo)) throw new Error(t('invalid Git repository: only https:// addresses are supported by the Kubernetes engine'));
    if (!GIT_REF_RE.test(b.git.ref)) throw new Error(t('invalid Git reference: {ref}', { ref: b.git.ref }));
  }
  const items = [{ key: 'Dockerfile.navirack', path: 'Dockerfile.navirack' }, ...b.files.map((f, i) => ({ key: `f${i}`, path: contextPath(f.path) }))];
  const configMap = {
    apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: `${name}-ctx`, namespace: ns, labels, annotations },
    data: { 'Dockerfile.navirack': buildDockerfile(b.dockerfile, b.files), ...Object.fromEntries(b.files.map((f, i) => [`f${i}`, f.content])), 'navirack-plan.json': JSON.stringify(b.plan) },
  };
  const gitSecret = b.git ? { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: `${name}-git`, namespace: ns, labels }, stringData: { url: b.git.repo } } : null;
  const small = { allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ['ALL'] }, runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } };
  const initRes = { limits: { cpu: '500m', memory: '512Mi', 'ephemeral-storage': '4Gi' }, requests: { cpu: '10m', memory: '32Mi' } };
  const initContainers: any[] = [];
  if (b.git) initContainers.push({
    name: 'git', image: c.gitImage, command: ['sh', '-c', GIT_SCRIPT], securityContext: small, resources: initRes,
    env: [{ name: 'HOME', value: '/tmp' }, { name: 'GIT_TERMINAL_PROMPT', value: '0' }, { name: 'NAVIRACK_GIT_REF', value: b.git.ref },
      { name: 'NAVIRACK_GIT_URL', valueFrom: { secretKeyRef: { name: `${name}-git`, key: 'url' } } }],
    volumeMounts: [{ name: 'workspace', mountPath: '/workspace' }, { name: 'tmp', mountPath: '/tmp' }],
  });
  initContainers.push({
    name: 'context', image: c.gitImage, command: ['sh', '-c', CONTEXT_SCRIPT], securityContext: small, resources: initRes,
    volumeMounts: [{ name: 'workspace', mountPath: '/workspace' }, { name: 'ctx', mountPath: '/navirack-ctx', readOnly: true }],
  });
  const job = {
    apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace: ns, labels, annotations },
    spec: {
      backoffLimit: 0, activeDeadlineSeconds: 45 * 60, ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels, annotations: { 'container.apparmor.security.beta.kubernetes.io/buildkit': 'unconfined' } },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          // Rule P0: a build never slows a hosted site. Lowest priority (never preempts), small requests (so a low CPU
          // weight under contention) and hard limits; optionally dedicated build nodes.
          priorityClassName: c.buildPriorityClass,
          ...(Object.keys(c.buildNodeSelector).length ? { nodeSelector: c.buildNodeSelector } : {}),
          ...(c.buildTolerations.length ? { tolerations: c.buildTolerations } : {}),
          securityContext: { fsGroup: 1000, runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true },
          initContainers,
          containers: [{
            name: 'buildkit', image: c.buildkitImage,
            command: ['buildctl-daemonless.sh'],
            args: ['build', '--frontend', 'dockerfile.v0', '--local', 'context=/workspace', '--local', 'dockerfile=/workspace', '--opt', 'filename=Dockerfile.navirack',
              '--progress', 'plain', '--output', `type=image,name=${b.image},push=true`],
            env: [{ name: 'BUILDKITD_FLAGS', value: '--oci-worker-no-process-sandbox' }, { name: 'DOCKER_CONFIG', value: '/home/user/.docker' }],
            // BuildKit rootless needs unconfined seccomp and AppArmor profiles (user namespaces); it still runs as uid 1000
            // without privilege, in the build namespace only, which holds no site and no panel credential.
            securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, seccompProfile: { type: 'Unconfined' }, appArmorProfile: { type: 'Unconfined' } },
            resources: { limits: { cpu: cpuQty(c.buildCpu), memory: memQty(c.buildMemoryMb), 'ephemeral-storage': '20Gi' }, requests: { cpu: '50m', memory: '256Mi', 'ephemeral-storage': '1Gi' } },
            volumeMounts: [{ name: 'workspace', mountPath: '/workspace', readOnly: true }, { name: 'buildkitd', mountPath: '/home/user/.local/share/buildkit' },
              { name: 'docker-config', mountPath: '/home/user/.docker', readOnly: true }],
          }],
          volumes: [
            { name: 'workspace', emptyDir: { sizeLimit: '4Gi' } }, { name: 'tmp', emptyDir: { sizeLimit: '256Mi' } }, { name: 'buildkitd', emptyDir: { sizeLimit: '20Gi' } },
            { name: 'ctx', configMap: { name: `${name}-ctx`, items } },
            { name: 'docker-config', secret: { secretName: c.registryPushSecret, items: [{ key: '.dockerconfigjson', path: 'config.json' }] } },
          ],
        },
      },
    },
  };
  return { configMap, gitSecret, job, name };
}
