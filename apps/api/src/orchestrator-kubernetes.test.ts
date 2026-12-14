import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { FakeAgent } from './agent.js';
import { kubernetesAgent } from './k8s/agent.js';
import { KubeClient, loadKubeConnection } from './k8s/client.js';
import { dnsName, envKey, loadK8sConfig, type K8sConfig } from './k8s/manifests.js';
import { KubernetesOrchestrator } from './orchestrator-kubernetes.js';
import { guardOrchestrator } from './orchestrator-guard.js';
import type { DeploySpec } from './orchestrator.js';
import { buildApp } from './server.js';
import { seed } from './seed.js';
import { LogMailer } from './services/mail.js';
import { workOnce } from './services/operations.js';

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.super-secret-service-account-token';

// ---------------------------------------------------------------------------------------------
// Fake Kubernetes API server: generic object store (core and grouped APIs), server-side apply, merge and
// strategic merge patches, label selectors, pods/log and pods/exec (WebSocket, v5/v4 channel protocol).

type Exec = (a: { ns: string; pod: string; container: string; command: string[]; stdin: Buffer; protocol: string }) => { stdout?: string | Buffer; stderr?: string; exit?: number };

function deepMerge(a: any, b: any, strategic: boolean): any {
  if (b === null) return undefined;
  if (Array.isArray(b)) {
    if (strategic && Array.isArray(a) && b.every((x) => x && typeof x === 'object' && 'name' in x)) {
      const out = a.map((x: any) => ({ ...x }));
      for (const item of b) { const i = out.findIndex((x: any) => x.name === item.name); if (i >= 0) out[i] = deepMerge(out[i], item, true); else out.push(item); }
      return out;
    }
    return b;
  }
  if (b && typeof b === 'object') {
    const out = a && typeof a === 'object' && !Array.isArray(a) ? { ...a } : {};
    for (const [k, v] of Object.entries(b)) { const m = deepMerge(out[k], v, strategic); if (m === undefined) delete out[k]; else out[k] = m; }
    return out;
  }
  return b;
}

class FakeKube {
  store = new Map<string, any>();
  requests: { method: string; path: string; auth: string; body: string; contentType: string }[] = [];
  logs = new Map<string, string>();
  exec: Exec = () => ({ stdout: '' });
  execCalls: { command: string[]; stdin: Buffer; container: string; url: string; auth: string }[] = [];
  /** Jobs complete and Deployments roll out by themselves (panel flow). */
  auto = false;
  echoSecrets = false;
  echoAuth = false;
  server!: Server;
  url = '';
  private uid = 0;

  async start() {
    this.server = createServer((req, res) => this.handle(req, res));
    const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has('v5.channel.k8s.io') ? 'v5.channel.k8s.io' : p.has('v4.channel.k8s.io') ? 'v4.channel.k8s.io' : false) });
    this.server.on('upgrade', (req, sock, head) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
      wss.handleUpgrade(req, sock, head, (ws) => {
        const u = new URL(req.url!, 'http://x');
        const m = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/exec$/.exec(u.pathname)!;
        const command = u.searchParams.getAll('command');
        const container = u.searchParams.get('container') ?? '';
        const chunks: Buffer[] = [];
        const run = () => {
          const stdin = Buffer.concat(chunks);
          this.execCalls.push({ command, stdin, container, url: req.url!, auth: String(req.headers.authorization) });
          const r = this.exec({ ns: m[1], pod: m[2], container, command, stdin, protocol: ws.protocol });
          if (r.stdout?.length) ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(r.stdout)]));
          if (r.stderr) ws.send(Buffer.concat([Buffer.from([2]), Buffer.from(r.stderr)]));
          const exit = r.exit ?? 0;
          ws.send(Buffer.concat([Buffer.from([3]), Buffer.from(JSON.stringify(exit === 0 ? { status: 'Success' }
            : { status: 'Failure', reason: 'NonZeroExitCode', details: { causes: [{ reason: 'ExitCode', message: String(exit) }] } }))]));
          ws.close();
        };
        if (u.searchParams.get('stdin') !== '1') return run();
        ws.on('message', (d: Buffer) => { if (d[0] === 0) chunks.push(d.subarray(1)); else if (d[0] === 255) run(); });
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as any).port}`;
  }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }

  client() { return new KubeClient({ server: this.url, token: () => TOKEN, source: 'configured' }); }

  get(key: string) { return this.store.get(key); }
  put(key: string, obj: any) { this.store.set(key, obj); }
  /** Objects of a collection path. */
  all(coll: string) { return [...this.store.entries()].filter(([k]) => k.startsWith(coll + '/') && !k.slice(coll.length + 1).includes('/')).map(([, v]) => v); }

  private send(res: any, status: number, body: any) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); }
  private status(res: any, code: number, reason: string, message: string) { this.send(res, code, { kind: 'Status', status: 'Failure', reason, message, code }); }

  private parse(pathname: string) {
    const s = pathname.split('/').filter(Boolean);
    const prefix = s[0] === 'api' ? 2 : 3;
    const base = '/' + s.slice(0, prefix).join('/');
    const r = s.slice(prefix);
    if (r[0] !== 'namespaces') return { coll: `${base}/${r[0]}`, name: r[1], sub: r[2] };
    if (r.length <= 2) return { coll: `${base}/namespaces`, name: r[1], sub: undefined };
    return { coll: `${base}/namespaces/${r[1]}/${r[2]}`, name: r[3], sub: r[4], ns: r[1] };
  }

  private async handle(req: IncomingMessage, res: any) {
    const u = new URL(req.url!, 'http://x');
    const body = await new Promise<string>((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
    this.requests.push({ method: req.method!, path: req.url!, auth: String(req.headers.authorization), body, contentType: String(req.headers['content-type'] ?? '') });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return this.status(res, 401, 'Unauthorized', 'Unauthorized');
    if (u.pathname === '/version') {
      if (this.echoAuth) return this.status(res, 500, 'InternalError', `bad credentials: ${req.headers.authorization}`);
      return this.send(res, 200, { gitVersion: 'v1.31.2' });
    }
    if (u.pathname.startsWith('/apis/metrics.k8s.io/')) return this.status(res, 404, 'NotFound', 'metrics not installed');
    const { coll, name, sub, ns } = this.parse(u.pathname) as any;
    const key = `${coll}/${name}`;
    if (sub === 'log') {
      const t = this.logs.get(`${ns}/${name}/${u.searchParams.get('container')}`);
      if (t === undefined) return this.status(res, 400, 'BadRequest', 'container not started');
      res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(t);
    }
    const obj = body ? JSON.parse(body) : null;
    if (obj?.kind === 'Secret' && this.echoSecrets) return this.status(res, 422, 'Invalid', `Secret is invalid: data: ${JSON.stringify(obj.stringData)}`);
    if (req.method === 'GET') {
      if (name) { const o = this.store.get(key); if (!o) return this.status(res, 404, 'NotFound', `${name} not found`); if (this.auto) this.progress(key, o); return this.send(res, 200, this.store.get(key)); }
      const sel = (u.searchParams.get('labelSelector') ?? '').split(',').filter(Boolean).map((x) => x.split('='));
      return this.send(res, 200, { items: this.all(coll).filter((o) => sel.every(([k, v]) => o.metadata?.labels?.[k] === v)) });
    }
    if (req.method === 'POST') {
      const k = `${coll}/${obj.metadata.name}`;
      if (this.store.has(k)) return this.status(res, 409, 'AlreadyExists', `${obj.metadata.name} already exists`);
      const created = { ...obj, metadata: { ...obj.metadata, ...(ns ? { namespace: ns } : {}), uid: `uid-${++this.uid}`, generation: 1 } };
      this.store.set(k, created);
      return this.send(res, 201, created);
    }
    if (req.method === 'PATCH') {
      const cur = this.store.get(key);
      const ct = String(req.headers['content-type']);
      let next: any;
      if (ct.startsWith('application/apply-patch')) next = cur ? { ...obj, metadata: { ...obj.metadata, uid: cur.metadata.uid, generation: cur.metadata.generation + (JSON.stringify(cur.spec) === JSON.stringify(obj.spec) ? 0 : 1) }, status: cur.status }
        : { ...obj, metadata: { ...obj.metadata, uid: `uid-${++this.uid}`, generation: 1 } };
      else {
        if (!cur) return this.status(res, 404, 'NotFound', `${name} not found`);
        next = deepMerge(cur, obj, ct.startsWith('application/strategic-merge-patch'));
        if (JSON.stringify(cur.spec) !== JSON.stringify(next.spec)) next.metadata.generation = cur.metadata.generation + 1;
      }
      this.store.set(key, next);
      return this.send(res, 200, next);
    }
    if (req.method === 'DELETE') {
      if (!this.store.has(key)) return this.status(res, 404, 'NotFound', `${name} not found`);
      this.store.delete(key);
      return this.send(res, 200, { kind: 'Status', status: 'Success' });
    }
    return this.status(res, 405, 'MethodNotAllowed', 'no');
  }

  /** Simulated controllers. */
  completeJob(key: string, logs = 'step 1/3\npushing image\n') {
    const job = this.store.get(key);
    job.status = { succeeded: 1, conditions: [{ type: 'Complete', status: 'True' }] };
    const ns = job.metadata.namespace, pod = `${job.metadata.name}-x1`;
    this.store.set(`/api/v1/namespaces/${ns}/pods/${pod}`, { metadata: { name: pod, namespace: ns, labels: { 'job-name': job.metadata.name } },
      status: { phase: 'Succeeded', initContainerStatuses: [{ name: 'git', state: { terminated: { exitCode: 0, message: 'a1b2c3d4\nFix the cart\n' } } }] } });
    this.logs.set(`${ns}/${pod}/buildkit`, logs);
    this.logs.set(`${ns}/${pod}/git`, 'fatal: could not read from https://kone:ghp_tokenvalue123@github.com/kone/boutique.git\n');
  }
  failJob(key: string) { this.store.get(key).status = { failed: 1, conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }] }; }
  rollout(key: string, opts: { waiting?: string } = {}) {
    const d = this.store.get(key);
    const want = d.spec.replicas ?? 1;
    const ns = d.metadata.namespace;
    for (const k of [...this.store.keys()]) if (k.startsWith(`/api/v1/namespaces/${ns}/pods/${d.metadata.name}-`)) this.store.delete(k);
    if (opts.waiting) {
      this.store.set(`/api/v1/namespaces/${ns}/pods/${d.metadata.name}-new`, { metadata: { name: `${d.metadata.name}-new`, namespace: ns, labels: d.spec.template.metadata.labels }, spec: d.spec.template.spec,
        status: { phase: 'Pending', containerStatuses: [{ name: 'site', restartCount: 0, state: { waiting: { reason: opts.waiting } } }] } });
      d.status = { observedGeneration: d.metadata.generation, replicas: want + 1, updatedReplicas: 1, availableReplicas: want };
      return;
    }
    d.status = { observedGeneration: d.metadata.generation, replicas: want, updatedReplicas: want, availableReplicas: want, conditions: want ? [{ type: 'Available', status: 'True' }, { type: 'Progressing', status: 'True' }] : [] };
    for (let i = 0; i < want; i++) {
      this.store.set(`/api/v1/namespaces/${ns}/pods/${d.metadata.name}-p${i}`, { metadata: { name: `${d.metadata.name}-p${i}`, namespace: ns, labels: d.spec.template.metadata.labels }, spec: d.spec.template.spec,
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] } });
    }
  }
  private progress(key: string, o: any) {
    if (o.kind === 'Job' && !o.status?.conditions) this.completeJob(key);
    if (o.kind === 'Deployment') this.rollout(key);
  }
}

// ---------------------------------------------------------------------------------------------

const cfg = (over: Partial<K8sConfig> = {}): K8sConfig => ({
  ...loadK8sConfig({ K8S_REGISTRY: 'registry.example.ci/navirack', K8S_TLS_ISSUER: 'letsencrypt', K8S_STORAGE_CLASS: 'longhorn' }), ...over,
});

const spec = (over: Partial<DeploySpec> = {}): DeploySpec => ({
  environmentSlug: 'boutique-prod', projectRef: 'navirack-kone', resourceRef: null, dockerfile: 'FROM php:8.3-apache\n', imageTag: 'navirack/php:8.3.12-apache',
  env: { DB_PASSWORD: 'secret-value-42', PORT: '8080' }, files: [{ path: '/usr/local/etc/php/conf.d/99-navirack.ini', content: 'memory_limit=256M\n' }],
  domains: ['boutique.ci', 'www.boutique.ci'], git: { repo: 'https://kone:ghp_tokenvalue123@github.com/kone/boutique.git', ref: 'main' }, limits: { cpu: 1, memoryMb: 512 }, sleepAfterMin: null,
  middlewares: { labels: {}, chain: [] }, volumePath: '/var/www/html', port: 8080, runAsUser: 'www-data', ...over,
});

const NS = '/api/v1/namespaces/navirack-kone';
const DEP = '/apis/apps/v1/namespaces/navirack-kone/deployments/navirack-boutique-prod';
const jobKey = (ref: string) => `/apis/batch/v1/namespaces/navirack-build/jobs/navirack-build-${ref.split('@')[1]}`;

describe('Kubernetes engine (simulated API)', () => {
  let kube: FakeKube;
  let o: KubernetesOrchestrator;
  beforeEach(async () => {
    kube = new FakeKube(); await kube.start();
    kube.put('/api/v1/namespaces/navirack-build', { metadata: { name: 'navirack-build', labels: { 'navirack.managed': 'true' } } });
    o = new KubernetesOrchestrator(kube.client(), cfg());
  });
  afterEach(async () => { await kube.stop(); });

  async function deployed(over: Partial<DeploySpec> = {}) {
    await o.ensureProject('kone', null);
    const h = await o.deploy(spec(over));
    kube.completeJob(jobKey(h.deploymentRef));
    expect((await o.getDeployment(h.deploymentRef)).status).toBe('running');
    kube.rollout(DEP);
    return { h, d: await o.getDeployment(h.deploymentRef) };
  }

  it('project: labelled navirack-<client> namespace, quota, limits and default network isolation', async () => {
    expect(await o.ensureProject('kone', null)).toBe('navirack-kone');
    const ns = kube.get(NS);
    expect(ns.metadata.labels).toMatchObject({ 'navirack.managed': 'true', 'navirack.client': 'kone', 'pod-security.kubernetes.io/enforce': 'baseline' });
    expect(kube.get(`${NS}/resourcequotas/navirack-quota`).spec.hard).toMatchObject({ 'limits.cpu': '4', 'limits.memory': '8192Mi', 'requests.storage': '50Gi', pods: '30', 'services.loadbalancers': '0' });
    expect(kube.get(`${NS}/limitranges/navirack-limits`).spec.limits[0].type).toBe('Container');
    expect(kube.get('/apis/networking.k8s.io/v1/namespaces/navirack-kone/networkpolicies/navirack-default-deny').spec).toEqual({ podSelector: {}, policyTypes: ['Ingress'] });
    const rb = kube.get('/apis/rbac.authorization.k8s.io/v1/namespaces/navirack-kone/rolebindings/navirack-panel');
    expect(rb.roleRef).toEqual({ apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'navirack-tenant' });
    expect(rb.subjects).toEqual([{ kind: 'ServiceAccount', name: 'navirack-panel', namespace: 'navirack' }]);
    expect(await o.ensureProject('kone', 'navirack-kone')).toBe('navirack-kone'); // idempotent
    expect(await o.ensureProject('kone', 'coolify-project-uuid')).toBe('navirack-kone'); // another engine's reference is not reused
  });

  it('deployment: build in a low-priority Job pushed to the registry, then hardened Deployment, Service, Ingress, volume, network policies', async () => {
    await o.ensureProject('kone', null);
    const h = await o.deploy(spec());
    expect(h.resourceRef).toBe('navirack-kone/boutique-prod');
    expect(h.deploymentRef).toMatch(/^navirack-kone\/boutique-prod@b\d{10}-[0-9a-f]{6}$/);
    expect(h.imageTag).toBe(`registry.example.ci/navirack/boutique-prod:${h.deploymentRef.split('@')[1]}`);

    const job = kube.get(jobKey(h.deploymentRef));
    const pod = job.spec.template.spec;
    expect(job.metadata.labels).toMatchObject({ 'navirack.managed': 'true', 'navirack.env': 'boutique-prod', 'navirack.component': 'build' });
    expect(pod.priorityClassName).toBe('navirack-build-low');
    expect(pod.automountServiceAccountToken).toBe(false);
    const bk = pod.containers[0];
    expect(bk.image).toBe('moby/buildkit:rootless');
    expect(bk.args).toContain(`type=image,name=${h.imageTag},push=true`);
    expect(bk.securityContext).toMatchObject({ runAsUser: 1000, runAsNonRoot: true });
    expect(bk.resources.limits).toMatchObject({ cpu: '1000m', memory: '2048Mi' });
    expect(bk.resources.requests.cpu).toBe('50m');
    expect(job.spec).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 2700, ttlSecondsAfterFinished: 3600 });
    // Build context: Dockerfile with the COPY of the generated file, files mapped like the native engine.
    const cm = kube.get(`/api/v1/namespaces/navirack-build/configmaps/navirack-build-${h.deploymentRef.split('@')[1]}-ctx`);
    expect(cm.data['Dockerfile.navirack']).toContain('COPY navirack/files/usr/local/etc/php/conf.d/99-navirack.ini /usr/local/etc/php/conf.d/99-navirack.ini');
    expect(pod.volumes.find((v: any) => v.name === 'ctx').configMap.items).toContainEqual({ key: 'f0', path: 'navirack/files/usr/local/etc/php/conf.d/99-navirack.ini' });
    expect(cm.metadata.ownerReferences[0]).toMatchObject({ kind: 'Job', uid: job.metadata.uid });
    // Secrets: the variables only in their Secret, the Git address (token) only in the build's Secret.
    const everything = JSON.stringify([...kube.store.entries()].filter(([k]) => !k.includes('/secrets/')));
    expect(everything).not.toContain('secret-value-42');
    expect(everything).not.toContain('ghp_tokenvalue123');
    const envSecret = kube.all(`${NS}/secrets`).find((s) => s.metadata.labels['navirack.component'] === 'site-env');
    expect(envSecret.stringData.DB_PASSWORD).toBe('secret-value-42');
    expect(pod.initContainers[0].env).toContainEqual({ name: 'NAVIRACK_GIT_URL', valueFrom: { secretKeyRef: { name: `navirack-build-${h.deploymentRef.split('@')[1]}-git`, key: 'url' } } });

    // Objects applied before the build ends (the running version keeps serving).
    expect(kube.get(`${NS}/persistentvolumeclaims/navirack-boutique-prod-data`).spec).toMatchObject({ accessModes: ['ReadWriteOnce'], storageClassName: 'longhorn' });
    const ing = kube.get('/apis/networking.k8s.io/v1/namespaces/navirack-kone/ingresses/navirack-boutique-prod');
    expect(ing.spec.ingressClassName).toBe('traefik');
    expect(ing.metadata.annotations['cert-manager.io/cluster-issuer']).toBe('letsencrypt');
    expect(ing.spec.tls).toEqual([{ hosts: ['boutique.ci', 'www.boutique.ci'], secretName: 'navirack-boutique-prod-tls' }]);
    expect(ing.spec.rules.map((r: any) => r.host)).toEqual(['boutique.ci', 'www.boutique.ci']);
    const np = kube.get('/apis/networking.k8s.io/v1/namespaces/navirack-kone/networkpolicies/navirack-boutique-prod-site').spec;
    expect(np.ingress).toEqual([{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }], ports: [{ protocol: 'TCP', port: 8080 }] }]);
    expect(np.egress[2].to[0].ipBlock.except).toContain('169.254.0.0/16');
    expect(kube.get('/apis/networking.k8s.io/v1/namespaces/navirack-kone/networkpolicies/navirack-boutique-prod-db').spec.ingress[0].from[0].podSelector.matchLabels).toEqual({ 'navirack.env': 'boutique-prod', 'navirack.component': 'site' });
    expect(kube.get(DEP)).toBeUndefined();

    // Build in progress, then done: the Deployment is applied with the pushed image, then rolls out.
    expect((await o.getDeployment(h.deploymentRef)).status).toBe('queued');
    kube.completeJob(jobKey(h.deploymentRef));
    const mid = await o.getDeployment(h.deploymentRef);
    expect(mid.status).toBe('running');
    expect(mid.commitSha).toBe('a1b2c3d4');
    expect(mid.commitMessage).toBe('Fix the cart');
    expect(mid.logs.join('\n')).not.toContain('ghp_tokenvalue123');
    expect(mid.logs.join('\n')).toContain('pushing image');
    const d = kube.get(DEP);
    const tpl = d.spec.template.spec;
    const site = tpl.containers[0];
    expect(site.image).toBe(h.imageTag);
    expect(site.envFrom).toEqual([{ secretRef: { name: envSecret.metadata.name } }]);
    expect(site.resources.limits).toMatchObject({ cpu: '1000m', memory: '512Mi' });
    expect(site.resources.requests).toMatchObject({ cpu: '100m', memory: '256Mi' });
    expect(site.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, runAsNonRoot: true, runAsUser: 33 });
    expect(tpl.securityContext).toMatchObject({ seccompProfile: { type: 'RuntimeDefault' }, runAsNonRoot: true, fsGroup: 33 });
    expect(tpl.automountServiceAccountToken).toBe(false);
    expect(tpl.priorityClassName).toBe('navirack-site');
    expect(d.spec.replicas).toBe(1);
    expect(d.spec.strategy.rollingUpdate).toEqual({ maxSurge: 1, maxUnavailable: 0 });
    expect(JSON.stringify(d)).not.toContain('secret-value-42');
    kube.rollout(DEP);
    const fin = await o.getDeployment(h.deploymentRef);
    expect(fin.status).toBe('succeeded');
    expect(fin.logs.at(-1)).toMatch(/Bascule du trafic/);
    expect(await o.status(h.resourceRef)).toBe('running');
  });

  it('read-only file system for runtimes that allow it; image starting as root: minimal capabilities', async () => {
    await deployed({ runAsUser: 'node', volumePath: '/app/storage' });
    let c = kube.get(DEP).spec.template.spec;
    expect(c.containers[0].securityContext).toMatchObject({ readOnlyRootFilesystem: true, runAsUser: 1000 });
    expect(c.volumes.find((v: any) => v.name === 'tmp').emptyDir).toEqual({ sizeLimit: '256Mi' });
    const h2 = await o.deploy(spec({ runAsUser: 'nginx', volumePath: '/usr/share/nginx/html' }));
    kube.completeJob(jobKey(h2.deploymentRef));
    await o.getDeployment(h2.deploymentRef);
    c = kube.get(DEP).spec.template.spec;
    expect(c.containers[0].securityContext).toMatchObject({ readOnlyRootFilesystem: false, capabilities: { drop: ['ALL'], add: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'] } });
    expect(c.containers[0].securityContext.runAsNonRoot).toBeUndefined();
  });

  it('build failure: the previous version stays; start failure: automatic rollback to the previous image', async () => {
    const { h: first } = await deployed();
    const h = await o.deploy(spec());
    kube.failJob(jobKey(h.deploymentRef));
    const f = await o.getDeployment(h.deploymentRef);
    expect(f.status).toBe('failed');
    expect(f.logs.at(-1)).toMatch(/BackoffLimitExceeded.*version précédente/);
    expect(kube.get(DEP).spec.template.spec.containers[0].image).toBe(first.imageTag);

    const h3 = await o.deploy(spec());
    kube.completeJob(jobKey(h3.deploymentRef));
    await o.getDeployment(h3.deploymentRef);
    expect(kube.get(DEP).spec.template.spec.containers[0].image).toBe(h3.imageTag);
    kube.rollout(DEP, { waiting: 'ImagePullBackOff' });
    const r = await o.getDeployment(h3.deploymentRef);
    expect(r.status).toBe('failed');
    expect(r.logs.join('\n')).toMatch(/ImagePullBackOff/);
    const back = kube.get(DEP).spec.template.spec.containers[0];
    expect(back.image).toBe(first.imageTag);
    expect(kube.get(`${NS}/secrets/${back.envFrom[0].secretRef.name}`)).toBeTruthy(); // previous variables kept for the revert
  });

  it('rollback: the Deployment points back to a kept image; older ones are no longer offered', async () => {
    o = new KubernetesOrchestrator(kube.client(), cfg({ keepImages: 2 }));
    const { h: a } = await deployed();
    const { h: b } = await deployed();
    const { h: c } = await deployed();
    expect(JSON.parse(kube.get(DEP).metadata.annotations['navirack.images'])).toEqual([c.imageTag, b.imageTag]);
    await expect(o.rollback(a.resourceRef, a.imageTag!)).rejects.toThrow('non conservée');
    const rb = await o.rollback(a.resourceRef, b.imageTag!);
    expect(rb.deploymentRef).toMatch(/^navirack-kone\/boutique-prod@r\d{10}-[0-9a-f]{6}$/);
    expect(kube.get(DEP).spec.template.spec.containers[0].image).toBe(b.imageTag);
    expect((await o.getDeployment(rb.deploymentRef)).status).toBe('running');
    kube.rollout(DEP);
    expect((await o.getDeployment(rb.deploymentRef)).status).toBe('succeeded');
    // Only the variables of the current and previous versions are kept.
    expect(kube.all(`${NS}/secrets`).filter((s) => s.metadata.labels['navirack.component'] === 'site-env')).toHaveLength(2);
  });

  it('stop, start (scale 0/1, databases included), rolling restart, state', async () => {
    const { h } = await deployed();
    await o.createDatabase({ kind: 'redis', projectRef: 'navirack-kone', name: 'x', password: 'AbcdefGhijklmnop1234', memoryMb: 128, environmentSlug: 'boutique-prod' });
    const sts = `/apis/apps/v1/namespaces/navirack-kone/statefulsets/${dnsName('navirackdb-redis-boutique-prod', 52)}`;
    await o.stop(h.resourceRef);
    expect(kube.get(DEP).spec.replicas).toBe(0);
    expect(kube.get(sts).spec.replicas).toBe(0);
    kube.rollout(DEP);
    expect(await o.status(h.resourceRef)).toBe('stopped');
    await o.start(h.resourceRef);
    expect(kube.get(DEP).spec.replicas).toBe(1);
    expect(kube.get(sts).spec.replicas).toBe(1);
    kube.rollout(DEP);
    expect(await o.status(h.resourceRef)).toBe('running');
    await o.restart(h.resourceRef);
    expect(kube.get(DEP).spec.template.metadata.annotations['kubectl.kubernetes.io/restartedAt']).toMatch(/^\d{4}-/);
    kube.get(DEP).status = { availableReplicas: 0, conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }] };
    expect(await o.status(h.resourceRef)).toBe('error');
    expect(await o.status('navirack-kone/jamais-deploye')).toBe('unknown');
  });

  it('deletion: only the navirack.managed=true objects of this environment disappear', async () => {
    const { h } = await deployed();
    await o.createDatabase({ kind: 'postgresql', projectRef: 'navirack-kone', name: 'x', password: 'AbcdefGhijklmnop1234', memoryMb: 256, environmentSlug: 'boutique-prod' });
    kube.put(`${NS}/persistentvolumeclaims/data-navirackdb-pg-boutique-prod-0`, { kind: 'PersistentVolumeClaim', metadata: { name: 'data-navirackdb-pg-boutique-prod-0', labels: { 'navirack.managed': 'true', 'navirack.env': 'boutique-prod', 'navirack.component': 'db', 'navirack.db': 'navirackdb-pg-boutique-prod' } } });
    // Another environment of the client, and an object someone else labelled navirack.env without navirack.managed.
    kube.put(`${NS}/configmaps/autre`, { kind: 'ConfigMap', metadata: { name: 'autre', labels: { 'navirack.managed': 'true', 'navirack.env': 'blog-prod' } } });
    kube.put(`${NS}/configmaps/intrus`, { kind: 'ConfigMap', metadata: { name: 'intrus', labels: { 'navirack.env': 'boutique-prod' } } });
    await o.remove(h.resourceRef);
    // Pods are left to the cluster's garbage collector (they belong to the deleted ReplicaSets).
    const left = [...kube.store.keys()].filter((k) => (k.startsWith(NS + '/') || k.startsWith('/apis/') && k.includes('/namespaces/navirack-kone/')) && !k.includes('/pods/'));
    expect(left.sort()).toEqual([`${NS}/configmaps/autre`, `${NS}/configmaps/intrus`, `${NS}/limitranges/navirack-limits`, `${NS}/resourcequotas/navirack-quota`,
      '/apis/networking.k8s.io/v1/namespaces/navirack-kone/networkpolicies/navirack-default-deny', '/apis/rbac.authorization.k8s.io/v1/namespaces/navirack-kone/rolebindings/navirack-panel'].sort());
    expect(kube.all('/apis/batch/v1/namespaces/navirack-build/jobs')).toEqual([]);
    expect(kube.get(NS)).toBeTruthy(); // the client's namespace is never deleted with an environment
  });

  it('isolation: namespace or same-name object without Navirack labels rejected, foreign references rejected', async () => {
    kube.put('/api/v1/namespaces/navirack-autre', { metadata: { name: 'navirack-autre', labels: {} } });
    await expect(o.ensureProject('autre', null)).rejects.toThrow('Isolement');
    await o.ensureProject('kone', null);
    kube.put(`${NS}/services/navirack-boutique-prod`, { kind: 'Service', metadata: { name: 'navirack-boutique-prod', labels: { app: 'legacy' } }, spec: { selector: { app: 'legacy' } } });
    const before = kube.requests.length;
    await expect(o.deploy(spec())).rejects.toThrow(/Isolement.*Service/);
    expect(kube.requests.slice(before).filter((r) => r.path.startsWith(`${NS}/services/navirack-boutique-prod`) && r.method !== 'GET')).toEqual([]);
    expect(kube.get(`${NS}/services/navirack-boutique-prod`).spec.selector).toEqual({ app: 'legacy' });
    kube.put(DEP, { kind: 'Deployment', metadata: { name: 'navirack-boutique-prod', labels: { 'navirack.managed': 'true', 'navirack.env': 'blog-prod' } }, spec: { replicas: 1 } });
    await expect(o.stop('navirack-kone/boutique-prod')).rejects.toThrow('Isolement');
    expect(kube.get(DEP).spec.replicas).toBe(1);
    await expect(o.stop('navirack-boutique-prod')).rejects.toThrow('invalide');
    await expect(o.stop('kube-system/coredns')).rejects.toThrow('invalide');
    await expect(o.getDeployment('boutique-prod@j1764400000-abcdef')).rejects.toThrow('invalide');
    await expect(o.removeDatabase('navirack-kone/postgres')).rejects.toThrow('invalide');
    kube.put('/apis/apps/v1/namespaces/navirack-kone/statefulsets/navirackdb-pg-x', { metadata: { name: 'navirackdb-pg-x', labels: { app: 'pg' } } });
    await expect(o.removeDatabase('navirack-kone/navirackdb-pg-x')).rejects.toThrow('Isolement');
    expect(kube.get('/apis/apps/v1/namespaces/navirack-kone/statefulsets/navirackdb-pg-x')).toBeTruthy();
    await expect(o.deploy(spec({ projectRef: 'kube-system' }))).rejects.toThrow('espace de noms');
  });

  it('one-click databases: StatefulSet + volume in the client\'s namespace, reachable only from the environment, password in a Secret', async () => {
    await o.ensureProject('kone', null);
    const db = await o.createDatabase({ kind: 'postgresql', projectRef: 'navirack-kone', name: 'navirack-boutique-prod-postgresql', password: 'AbcdefGhijklmnop1234', memoryMb: 256, environmentSlug: 'boutique-prod' });
    expect(db).toEqual({ ref: 'navirack-kone/navirackdb-pg-boutique-prod', host: 'navirackdb-pg-boutique-prod' });
    const sts = kube.get('/apis/apps/v1/namespaces/navirack-kone/statefulsets/navirackdb-pg-boutique-prod');
    expect(sts.metadata.labels).toMatchObject({ 'navirack.managed': 'true', 'navirack.env': 'boutique-prod', 'navirack.component': 'db' });
    expect(sts.spec.volumeClaimTemplates[0].spec).toMatchObject({ accessModes: ['ReadWriteOnce'], storageClassName: 'longhorn', resources: { requests: { storage: '2Gi' } } });
    const c = sts.spec.template.spec.containers[0];
    expect(c.env).toContainEqual({ name: 'POSTGRES_PASSWORD', valueFrom: { secretKeyRef: { name: 'navirackdb-pg-boutique-prod-auth', key: 'password' } } });
    expect(c.env).toContainEqual({ name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' });
    expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    expect(JSON.stringify(sts)).not.toContain('AbcdefGhijklmnop1234');
    expect(kube.get(`${NS}/secrets/navirackdb-pg-boutique-prod-auth`).stringData.password).toBe('AbcdefGhijklmnop1234');
    expect(kube.get(`${NS}/services/navirackdb-pg-boutique-prod`).spec).toMatchObject({ type: 'ClusterIP', ports: [{ port: 5432 }] });
    const np = kube.get('/apis/networking.k8s.io/v1/namespaces/navirack-kone/networkpolicies/navirack-boutique-prod-db').spec;
    expect(np).toMatchObject({ policyTypes: ['Ingress', 'Egress'], egress: [] });
    const redis = await o.createDatabase({ kind: 'redis', projectRef: 'navirack-kone', name: 'r', password: 'Zyxwvutsrqponm98765', memoryMb: 128, environmentSlug: 'boutique-prod' });
    const rc = kube.get(`/apis/apps/v1/namespaces/navirack-kone/statefulsets/${redis.host}`).spec.template.spec.containers[0];
    expect(rc.command[2]).toContain('requirepass');
    expect(JSON.stringify(rc)).not.toContain('Zyxwvutsrqponm98765');
    await o.removeDatabase(db.ref);
    expect(kube.get('/apis/apps/v1/namespaces/navirack-kone/statefulsets/navirackdb-pg-boutique-prod')).toBeUndefined();
    expect(kube.get(`${NS}/secrets/navirackdb-pg-boutique-prod-auth`)).toBeUndefined();
    expect(kube.get(`/apis/apps/v1/namespaces/navirack-kone/statefulsets/${redis.host}`)).toBeTruthy();
  });

  it('secrets: never in errors (token, variable values, Git address), token only in the header', async () => {
    kube.echoAuth = true;
    const p = await o.ping();
    expect(p.ok).toBe(false);
    expect(p.detail).not.toContain('super-secret');
    kube.echoAuth = false;
    await o.ensureProject('kone', null);
    kube.echoSecrets = true;
    const err = await o.deploy(spec()).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('422');
    expect(err.message).not.toContain('secret-value-42');
    kube.echoSecrets = false;
    const err2 = await o.createDatabase({ kind: 'redis', projectRef: 'navirack-kone', name: 'x', password: 'AbcdefGhijklmnop1234', memoryMb: 64, environmentSlug: 'boutique-prod' })
      .then(() => { kube.echoSecrets = true; return o.createDatabase({ kind: 'redis', projectRef: 'navirack-kone', name: 'x', password: 'QwertyuiopAsdfgh5678', memoryMb: 64, environmentSlug: 'boutique-prod' }); })
      .catch((e) => e as Error);
    expect(String((err2 as Error).message)).not.toContain('QwertyuiopAsdfgh5678');
    kube.echoSecrets = false;
    for (const r of kube.requests) { expect(r.path).not.toContain('super-secret'); expect(r.auth).toBe(`Bearer ${TOKEN}`); }
    await expect(new KubeClient({ server: kube.url, token: () => 'wrong-token-value', source: 'configured' }).request('GET', '/version').catch((e) => e.message)).resolves.not.toContain('wrong-token-value');
  });

  it('ping: version, registry and build namespace', async () => {
    const p = await o.ping();
    expect(p).toEqual({ ok: true, detail: 'Kubernetes v1.31.2 (hors du cluster) · registre registry.example.ci/navirack · constructions dans navirack-build' });
    kube.store.delete('/api/v1/namespaces/navirack-build');
    expect((await o.ping()).detail).toContain('navirack-build absent');
  });

  it('long names: cut with a hash (labels ≤ 63, StatefulSet ≤ 52)', () => {
    const long = 'a'.repeat(70) + '-prod';
    expect(envKey(long)).toHaveLength(63);
    expect(envKey(long)).not.toBe(envKey('a'.repeat(70) + '-dev'));
    expect(dnsName(`navirackdb-redis-${long}`, 52)).toHaveLength(52);
  });

  it('connection: in-cluster or token and authority in files; never the token in a message', () => {
    const dir = mkdtempSync(join(tmpdir(), 'navirack-k8s-'));
    writeFileSync(join(dir, 'token'), `${TOKEN}\n`);
    writeFileSync(join(dir, 'ca.crt'), '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
    const c = loadKubeConnection({ K8S_API_URL: 'https://k8s.example.ci:6443/', K8S_TOKEN_FILE: join(dir, 'token'), K8S_CA_FILE: join(dir, 'ca.crt') });
    expect(c.server).toBe('https://k8s.example.ci:6443');
    expect(c.token()).toBe(TOKEN);
    expect(c.ca?.toString()).toContain('BEGIN CERTIFICATE');
    expect(() => loadKubeConnection({ K8S_API_URL: 'https://k8s.example.ci:6443' })).toThrow('K8S_TOKEN_FILE');
    expect(() => loadKubeConnection({ K8S_API_URL: 'http://k8s.example.ci', K8S_TOKEN: 'x', NODE_ENV: 'production' })).toThrow('https');
    expect(() => loadKubeConnection({})).toThrow('KUBERNETES_SERVICE_HOST');
    const k = loadK8sConfig({ K8S_BUILD_NODE_SELECTOR: 'navirack/role=build', K8S_BUILD_TOLERATIONS: 'navirack/build=yes:NoSchedule,dedicated' });
    expect(k.buildNodeSelector).toEqual({ 'navirack/role': 'build' });
    expect(k.buildTolerations).toEqual([{ key: 'navirack/build', operator: 'Equal', value: 'yes', effect: 'NoSchedule' }, { key: 'dedicated', operator: 'Exists' }]);
  });
});

describe('agent features on Kubernetes (pods/exec)', () => {
  let kube: FakeKube, o: KubernetesOrchestrator;
  const db = () => ({ query: async () => ({ rows: [{ slug: 'kone', orchestrator_ref: 'navirack-kone' }] }) }) as any;
  beforeAll(async () => {
    kube = new FakeKube(); await kube.start();
    kube.put('/api/v1/namespaces/navirack-build', { metadata: { name: 'navirack-build', labels: { 'navirack.managed': 'true' } } });
    o = new KubernetesOrchestrator(kube.client(), cfg());
    await o.ensureProject('kone', null);
    const h = await o.deploy(spec());
    kube.completeJob(jobKey(h.deploymentRef));
    await o.getDeployment(h.deploymentRef);
    kube.rollout(DEP);
  });
  afterAll(async () => { await kube.stop(); });

  it('file manager: paths passed as arguments, under the site volume, in the site\'s container', async () => {
    const agent = kubernetesAgent(new FakeAgent(), o, db);
    kube.exec = ({ command }) => {
      const [op] = command.slice(4);
      if (op === 'list') return { stdout: 'directory|4096|1764400000|wp-content\nregular file|12|1764400000|index.php\nregular file|3|1764400000|a|b.txt\n' };
      if (op === 'stat') return command[6].endsWith('/absent') ? { exit: 2 } : { stdout: 'regular file|12|1764400000\n' };
      if (op === 'read') return { stdout: Buffer.from([0, 1, 2, 255]) };
      if (op === 'rename') return { exit: 3, stderr: 'outside\n' };
      return {};
    };
    const list = await agent.fsList('boutique-prod', '/');
    expect(list).toEqual([
      { name: 'wp-content', type: 'dir', size: 4096, mtime: '2025-11-29T07:06:40.000Z' },
      { name: 'index.php', type: 'file', size: 12, mtime: '2025-11-29T07:06:40.000Z' },
      { name: 'a|b.txt', type: 'file', size: 3, mtime: '2025-11-29T07:06:40.000Z' },
    ]);
    const call = kube.execCalls.at(-1)!;
    expect(call.container).toBe('site');
    expect(call.command.slice(0, 2)).toEqual(['sh', '-c']);
    expect(call.command.slice(3)).toEqual(['navirack-fs', 'list', '/var/www/html', '/var/www/html/']);
    expect(call.url).not.toContain('super-secret');
    expect(call.auth).toBe(`Bearer ${TOKEN}`);
    expect(await agent.fsStat('boutique-prod', '/absent')).toBeNull();
    expect((await agent.fsStat('boutique-prod', '/index.php'))?.size).toBe(12);
    expect([...(await agent.fsRead('boutique-prod', '/index.php'))]).toEqual([0, 1, 2, 255]);
    const evil = '/x"; rm -rf / #$(id)';
    await agent.fsMkdir('boutique-prod', evil);
    expect(kube.execCalls.at(-1)!.command.slice(3)).toEqual(['navirack-fs', 'mkdir', '/var/www/html', `/var/www/html${evil}`]);
    await agent.fsWrite('boutique-prod', '/wp-config.php', Buffer.from('<?php // contenu'));
    const w = kube.execCalls.at(-1)!;
    expect(w.command.slice(3)).toEqual(['navirack-fs', 'write', '/var/www/html', '/var/www/html/wp-config.php', '16']);
    expect(w.stdin.toString()).toBe('<?php // contenu');
    await expect(agent.fsRename('boutique-prod', '/a', '/../../etc/passwd')).rejects.toThrow('hors du site');
  });

  it('time-limited commands, application log, features not yet available clearly rejected', async () => {
    const agent = kubernetesAgent(new FakeAgent(), o, db);
    kube.exec = ({ command }) => (command.includes('exit 3') ? { exit: 3, stderr: 'boom' } : { stdout: 'ok\n' });
    expect(await agent.exec('boutique-prod', 'php -v', 60)).toEqual({ exitCode: 0, output: 'ok\n' });
    expect(kube.execCalls.at(-1)!.command).toEqual(['timeout', '60', 'sh', '-c', 'php -v']);
    expect((await agent.exec('boutique-prod', 'exit 3', 10)).exitCode).toBe(3);
    const pod = kube.all(`${NS}/pods`)[0].metadata.name;
    kube.logs.set(`navirack-kone/${pod}/site`, '2026-11-29T10:00:00Z GET / 200\n');
    expect(await agent.logs('boutique-prod', 'app', 50)).toEqual(['2026-11-29T10:00:00Z GET / 200']);
    expect(await agent.healthCheck('boutique-prod')).toBe(true);
    await expect(agent.backup('boutique-prod', null)).rejects.toThrow('moteur Kubernetes');
    await expect(agent.wpInventory('boutique-prod')).rejects.toThrow('moteur Kubernetes');
    expect(await agent.systemStatus()).toEqual(await new FakeAgent().systemStatus()); // host-level calls unchanged
  });
});

describe('Kubernetes engine in the panel (full flow, isolation guard)', () => {
  let kube: FakeKube, app: any, ctx: any, envId = 0, envSlug = '', ns = '';
  let cookie = '';
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, payload, headers: { cookie } });
    const set = r.headers['set-cookie'];
    if (set) cookie = (Array.isArray(set) ? set : [set]).map((c: string) => c.split(';')[0]).join('; ');
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  const drain = async () => { for (let i = 0; i < 60 && (await workOnce(ctx)) > 0; i++); };

  beforeAll(async () => {
    kube = new FakeKube(); kube.auto = true; await kube.start();
    kube.put('/api/v1/namespaces/navirack-build', { metadata: { name: 'navirack-build', labels: { 'navirack.managed': 'true' } } });
    ({ app, ctx } = await buildApp({ cfg: { databaseUrl: 'pglite:memory', orchestrator: 'kubernetes' }, orch: new KubernetesOrchestrator(kube.client(), cfg()), mailer: new LogMailer(), pollMs: 0 }));
    await seed(ctx.db, { email: 'admin@navirack.test', password: 'admin-password-123' });
    await call('POST', '/api/auth/login', { email: 'admin@navirack.test', password: 'admin-password-123' });
    const plan = (await call('GET', '/api/plans')).body[0];
    const c = await call('POST', '/api/clients', { name: 'Imprimerie Koné', plan_id: plan.id, owner: { name: 'Awa', email: 'awa@kone.ci' } });
    ns = `navirack-${c.body.client.slug}`;
    const s = await call('POST', '/api/sites', { client_id: c.body.client.id, name: 'Catalogue', runtime_pack: 'php', mode: 'files' });
    envId = s.body.environment.id;
    envSlug = (await ctx.db.query(`SELECT slug FROM environments WHERE id=$1`, [envId])).rows[0].slug;
  });
  afterAll(async () => { await app.close(); await ctx.db.close(); await kube.stop(); });

  it('deployment from the panel: client namespace, <namespace>/<slug> reference, registry image on the deployment', async () => {
    expect((await call('GET', '/healthz')).body.orchestrator).toBe('kubernetes');
    await drain();
    const env = (await ctx.db.query(`SELECT orchestrator_ref, status FROM environments WHERE id=$1`, [envId])).rows[0];
    expect(env).toEqual({ orchestrator_ref: `${ns}/${envSlug}`, status: 'running' });
    expect((await ctx.db.query(`SELECT orchestrator_ref FROM clients WHERE slug=$1`, [ns.slice('navirack-'.length)])).rows[0].orchestrator_ref).toBe(ns);
    const dep = (await ctx.db.query(`SELECT status, image_tag FROM deployments WHERE environment_id=$1 ORDER BY id DESC LIMIT 1`, [envId])).rows[0];
    expect(dep.status).toBe('succeeded');
    expect(dep.image_tag).toMatch(new RegExp(`^registry\\.example\\.ci/navirack/${envSlug}:b`));
    const d = kube.get(`/apis/apps/v1/namespaces/${ns}/deployments/navirack-${envSlug}`);
    expect(d.spec.template.spec.containers[0].securityContext.runAsUser).toBe(33); // php pack: www-data
  });

  it('stop, start, rollback and Redis from the panel', async () => {
    const dpath = `/apis/apps/v1/namespaces/${ns}/deployments/navirack-${envSlug}`;
    expect((await call('POST', `/api/environments/${envId}/actions/stop`)).status).toBeLessThan(300);
    await drain();
    expect(kube.get(dpath).spec.replicas).toBe(0);
    expect((await call('POST', `/api/environments/${envId}/actions/start`)).status).toBeLessThan(300);
    await drain();
    expect(kube.get(dpath).spec.replicas).toBe(1);
    const first = (await ctx.db.query(`SELECT id, image_tag FROM deployments WHERE environment_id=$1 AND status='succeeded' ORDER BY id LIMIT 1`, [envId])).rows[0];
    await call('POST', `/api/environments/${envId}/deployments`, {});
    await drain();
    expect(kube.get(dpath).spec.template.spec.containers[0].image).not.toBe(first.image_tag);
    const rb = await call('POST', `/api/deployments/${first.id}/rollback`);
    expect(rb.status).toBe(200);
    await drain();
    expect((await call('GET', `/api/deployments/${rb.body.id}`)).body.status).toBe('succeeded');
    expect(kube.get(dpath).spec.template.spec.containers[0].image).toBe(first.image_tag);
    const r = await call('POST', `/api/environments/${envId}/services`, { kind: 'redis' });
    expect(r.status).toBe(200);
    const vars = (await ctx.db.query(`SELECT env_vars FROM environments WHERE id=$1`, [envId])).rows[0].env_vars;
    expect(vars.REDIS_URL).toMatch(/@navirackdb-redis-[a-z0-9-]+:6379\/0$/);
  });

  it('guard: only Kubernetes references recorded by Navirack pass', async () => {
    await expect(ctx.orch.stop('kube-system/coredns')).rejects.toThrow('Isolement');
    await expect(ctx.orch.stop(`navirack-${envSlug}`)).rejects.toThrow('moteur Kubernetes');
    await expect(ctx.orch.stop(`${ns}/inconnu`)).rejects.toThrow('Isolement');
    await expect(ctx.orch.getDeployment(`${ns}/${envSlug}@b1764400000-abcdef`)).rejects.toThrow('Isolement');
    await expect(ctx.orch.removeDatabase(`${ns}/navirackdb-pg-autre`)).rejects.toThrow('Isolement');
    await expect(ctx.orch.deploy({ ...spec(), environmentSlug: envSlug, projectRef: 'kube-system' })).rejects.toThrow('Isolement');
    await expect(ctx.orch.deploy({ ...spec(), environmentSlug: 'pas-dans-navirack', projectRef: ns })).rejects.toThrow('Isolement');
    await expect(ctx.orch.createDatabase({ kind: 'redis', projectRef: 'navirack-autre', name: 'x', password: 'AbcdefGhijklmnop1234', memoryMb: 64, environmentSlug: envSlug })).rejects.toThrow('Isolement');
    await expect(ctx.orch.ensureProject('autre-client', ns)).rejects.toThrow('Isolement');
    await expect(ctx.orch.status(`${ns}/${envSlug}`)).resolves.toBe('running');
    const guarded = guardOrchestrator(new KubernetesOrchestrator(kube.client(), cfg()), () => ctx.db);
    await expect(guarded.start('traefik')).rejects.toThrow('moteur Kubernetes');
  });

  it('environment deletion from the panel: environment objects removed, client namespace kept', async () => {
    await ctx.orch.remove(`${ns}/${envSlug}`);
    expect(kube.get(`/apis/apps/v1/namespaces/${ns}/deployments/navirack-${envSlug}`)).toBeUndefined();
    expect(kube.all(`/api/v1/namespaces/${ns}/secrets`).filter((s: any) => s.metadata.labels?.['navirack.env'] === envKey(envSlug))).toEqual([]);
    expect(kube.get(`/api/v1/namespaces/${ns}`)).toBeTruthy();
  });
});
