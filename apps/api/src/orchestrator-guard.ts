/**
 * Strict isolation from what already runs on the servers (Coolify's applications, the host's containers).
 * Every call that acts on an existing engine resource is refused unless Navirack created that resource itself
 * (its reference is recorded in the panel's database). Navirack never lists, changes, stops or deletes anything else.
 *  - Coolify connector: new projects carry the navirack- prefix and the "managed-by=navirack" description; combined with a
 *    Coolify token without the root and read:sensitive permissions (ideally in a team dedicated to Navirack), the panel
 *    cannot reach the applications that were there before it.
 *  - Native engine: references must also have the native shapes (navirack-<slug>, <slug>@<job>, navirackdb-<kind>-<slug>)
 *    and name an environment of the panel; on the server, the agent itself refuses any container that does not
 *    carry navirack.managed=true for that environment (second barrier, agent/engine.go).
 *  - Kubernetes engine: same rules with its shapes (<namespace>/<slug>, <namespace>/<slug>@<build>, <namespace>/navirackdb-…,
 *    namespaces navirack-<client>); a namespace is only used if recorded for a client of the panel, and the engine itself
 *    refuses any object without navirack.managed=true and the environment's navirack.env label (orchestrator-kubernetes.ts).
 */
import type { Queryable } from './db/index.js';
import type { Orchestrator } from './orchestrator.js';
import { NATIVE_DATABASE_RE, NATIVE_DEPLOYMENT_RE, NATIVE_RESOURCE_RE } from './orchestrator-native.js';
import { clientNamespace } from './k8s/manifests.js';
import { K8S_DATABASE_RE, K8S_DEPLOYMENT_RE, K8S_PROJECT_RE, K8S_RESOURCE_RE } from './orchestrator-kubernetes.js';
import { t } from './lib/i18n.js';

export class IsolationError extends Error {}

export function guardOrchestrator(orch: Orchestrator, db: () => Queryable): Orchestrator {
  const owned = async (sql: string, ref: string) => !!(await db().query(sql, [ref])).rows.length;
  const native = orch.name === 'native';
  const k8s = orch.name === 'kubernetes';
  // Engines whose references have a fixed shape (any other reference is refused before reaching the engine).
  const shapes = native ? { resource: NATIVE_RESOURCE_RE, deployment: NATIVE_DEPLOYMENT_RE, database: NATIVE_DATABASE_RE }
    : k8s ? { resource: K8S_RESOURCE_RE, deployment: K8S_DEPLOYMENT_RE, database: K8S_DATABASE_RE } : null;
  const shape = (re: RegExp | undefined, ref: string, what: string) => {
    if (re && !re.test(String(ref))) throw new IsolationError(t('Isolation: {what} {ref} is not a resource of the Navirack {value} engine', { what, ref, value: native ? 'natif' : 'Kubernetes' }));
  };
  const environment = async (slug: unknown) => {
    if (shapes && !(await owned(`SELECT 1 FROM environments WHERE slug=$1 LIMIT 1`, String(slug)))) throw new IsolationError(t('Isolation: the environment {slug} does not exist in Navirack', { slug: String(slug) }));
  };
  // Kubernetes: the namespace of a call must be the recorded namespace of a client of the panel.
  const namespace = async (ns: unknown) => {
    if (!k8s) return;
    if (!K8S_PROJECT_RE.test(String(ns)) || !(await owned(`SELECT 1 FROM clients WHERE orchestrator_ref=$1 LIMIT 1`, String(ns)))) throw new IsolationError(t('Isolation: the namespace {ns} does not belong to Navirack', { ns: String(ns) }));
  };
  const resource = async (ref: string, db_ = false) => {
    shape(db_ ? shapes?.database : shapes?.resource, ref, t('the resource'));
    if (!(await owned(`SELECT 1 FROM environments WHERE orchestrator_ref=$1 UNION ALL SELECT 1 FROM coolify_services WHERE orchestrator_ref=$1 LIMIT 1`, ref))) {
      throw new IsolationError(t('Isolation: the resource {ref} was not created by Navirack, it is not touched', { ref }));
    }
  };
  const deployment = async (ref: string) => {
    shape(shapes?.deployment, ref, t('the deploy'));
    if (!(await owned(`SELECT 1 FROM deployments WHERE orchestrator_ref=$1 LIMIT 1`, ref))) throw new IsolationError(t('Isolation: the deploy {ref} was not started by Navirack', { ref }));
  };
  return new Proxy(orch, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      switch (prop) {
        case 'start': case 'stop': case 'restart': case 'status': case 'remove': case 'rollback': case 'updateRoutes':
          return async (ref: string, ...rest: unknown[]) => { await resource(ref); return v.call(target, ref, ...rest); };
        case 'removeDatabase':
          return async (ref: string, ...rest: unknown[]) => { await resource(ref, true); return v.call(target, ref, ...rest); };
        case 'createDatabase':
          return async (spec: { environmentSlug?: string; projectRef?: string }) => { await environment(spec.environmentSlug); await namespace(spec.projectRef); return v.call(target, spec); };
        case 'getDeployment': case 'cancelDeployment':
          return async (ref: string, ...rest: unknown[]) => { await deployment(ref); return v.call(target, ref, ...rest); };
        case 'deploy':
          return async (spec: { resourceRef: string | null; environmentSlug: string; projectRef: string | null }) => {
            await environment(spec.environmentSlug);
            await namespace(spec.projectRef);
            // Native and Kubernetes engines: a reference left by another engine is not touched, the site starts afresh.
            if (spec.resourceRef && !(shapes && !shapes.resource.test(spec.resourceRef))) await resource(spec.resourceRef);
            return v.call(target, spec);
          };
        case 'ensureProject':
          return async (slug: string, existing: string | null) => {
            if (existing && !(await owned(`SELECT 1 FROM clients WHERE orchestrator_ref=$1 LIMIT 1`, existing))) throw new IsolationError(t('Isolation: the project {existing} does not belong to Navirack', { existing }));
            // Kubernetes: a namespace only ever comes from the client's own slug (navirack-<client>), never from elsewhere.
            if (k8s && existing && K8S_PROJECT_RE.test(existing) && existing !== clientNamespace(slug)) throw new IsolationError(t('Isolation: the namespace {existing} is not the one of customer {slug}', { existing, slug }));
            return v.call(target, slug, existing);
          };
        default:
          return v.bind(target);
      }
    },
  });
}
