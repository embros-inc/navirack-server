/**
 * Strict isolation from what already runs on the servers (Coolify's applications, the host's containers).
 * Every call that acts on an existing engine resource is refused unless GSM created that resource itself
 * (its reference is recorded in the panel's database). GSM never lists, changes, stops or deletes anything else.
 *  - Coolify connector: new projects carry the gsm- prefix and the "managed-by=gsm" description; combined with a
 *    Coolify token without the root and read:sensitive permissions (ideally in a team dedicated to GSM), the panel
 *    cannot reach the applications that were there before it.
 *  - Native engine: references must also have the native shapes (gsm-<slug>, <slug>@<job>, gsmdb-<kind>-<slug>)
 *    and name an environment of the panel; on the server, the agent itself refuses any container that does not
 *    carry gsm.managed=true for that environment (second barrier, agent/engine.go).
 */
import type { Queryable } from './db/index.js';
import type { Orchestrator } from './orchestrator.js';
import { NATIVE_DATABASE_RE, NATIVE_DEPLOYMENT_RE, NATIVE_RESOURCE_RE } from './orchestrator-native.js';

export class IsolationError extends Error {}

export function guardOrchestrator(orch: Orchestrator, db: () => Queryable): Orchestrator {
  const owned = async (sql: string, ref: string) => !!(await db().query(sql, [ref])).rows.length;
  const native = orch.name === 'native';
  const shape = (re: RegExp, ref: string, what: string) => {
    if (native && !re.test(String(ref))) throw new IsolationError(`Isolement : ${what} ${ref} n'est pas une ressource du moteur natif de GSM`);
  };
  const environment = async (slug: unknown) => {
    if (native && !(await owned(`SELECT 1 FROM environments WHERE slug=$1 LIMIT 1`, String(slug)))) throw new IsolationError(`Isolement : l'environnement ${slug} n'existe pas dans GSM`);
  };
  const resource = async (ref: string, db_ = false) => {
    shape(db_ ? NATIVE_DATABASE_RE : NATIVE_RESOURCE_RE, ref, 'la ressource');
    if (!(await owned(`SELECT 1 FROM environments WHERE orchestrator_ref=$1 UNION ALL SELECT 1 FROM coolify_services WHERE orchestrator_ref=$1 LIMIT 1`, ref))) {
      throw new IsolationError(`Isolement : la ressource ${ref} n'a pas été créée par GSM, elle n'est pas touchée`);
    }
  };
  const deployment = async (ref: string) => {
    shape(NATIVE_DEPLOYMENT_RE, ref, 'le déploiement');
    if (!(await owned(`SELECT 1 FROM deployments WHERE orchestrator_ref=$1 LIMIT 1`, ref))) throw new IsolationError(`Isolement : le déploiement ${ref} n'a pas été lancé par GSM`);
  };
  return new Proxy(orch, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      switch (prop) {
        case 'start': case 'stop': case 'restart': case 'status': case 'remove': case 'rollback':
          return async (ref: string, ...rest: unknown[]) => { await resource(ref); return v.call(target, ref, ...rest); };
        case 'removeDatabase':
          return async (ref: string, ...rest: unknown[]) => { await resource(ref, true); return v.call(target, ref, ...rest); };
        case 'createDatabase':
          return async (spec: { environmentSlug?: string }) => { await environment(spec.environmentSlug); return v.call(target, spec); };
        case 'getDeployment': case 'cancelDeployment':
          return async (ref: string, ...rest: unknown[]) => { await deployment(ref); return v.call(target, ref, ...rest); };
        case 'deploy':
          return async (spec: { resourceRef: string | null; environmentSlug: string }) => {
            await environment(spec.environmentSlug);
            // Native engine: a reference left by another engine (Coolify uuid) is not touched, the site restarts as gsm-<slug>.
            if (spec.resourceRef && !(native && !NATIVE_RESOURCE_RE.test(spec.resourceRef))) await resource(spec.resourceRef);
            return v.call(target, spec);
          };
        case 'ensureProject':
          return async (slug: string, existing: string | null) => {
            if (existing && !(await owned(`SELECT 1 FROM clients WHERE orchestrator_ref=$1 LIMIT 1`, existing))) throw new IsolationError(`Isolement : le projet ${existing} n'appartient pas à GSM`);
            return v.call(target, slug, existing);
          };
        default:
          return v.bind(target);
      }
    },
  });
}
