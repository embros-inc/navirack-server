/**
 * Strict isolation from what already runs in Coolify. Every call that acts on an existing engine
 * resource is refused unless GSM created that resource itself (its reference is recorded in the
 * panel's database). GSM never lists, changes, stops or deletes anything else; new projects carry
 * the gsm- prefix and the "managed-by=gsm" description. Combined with a Coolify token without the
 * root and read:sensitive permissions (ideally in a team dedicated to GSM), the panel cannot reach
 * the applications that were there before it.
 */
import type { Queryable } from './db/index.js';
import type { Orchestrator } from './orchestrator.js';

export class IsolationError extends Error {}

export function guardOrchestrator(orch: Orchestrator, db: () => Queryable): Orchestrator {
  const owned = async (sql: string, ref: string) => !!(await db().query(sql, [ref])).rows.length;
  const resource = async (ref: string) => {
    if (!(await owned(`SELECT 1 FROM environments WHERE orchestrator_ref=$1 UNION ALL SELECT 1 FROM coolify_services WHERE orchestrator_ref=$1 LIMIT 1`, ref))) {
      throw new IsolationError(`Isolement : la ressource ${ref} n'a pas été créée par GSM, elle n'est pas touchée`);
    }
  };
  const deployment = async (ref: string) => {
    if (!(await owned(`SELECT 1 FROM deployments WHERE orchestrator_ref=$1 LIMIT 1`, ref))) throw new IsolationError(`Isolement : le déploiement ${ref} n'a pas été lancé par GSM`);
  };
  return new Proxy(orch, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      switch (prop) {
        case 'start': case 'stop': case 'restart': case 'status': case 'remove': case 'rollback': case 'removeDatabase':
          return async (ref: string, ...rest: unknown[]) => { await resource(ref); return v.call(target, ref, ...rest); };
        case 'getDeployment': case 'cancelDeployment':
          return async (ref: string, ...rest: unknown[]) => { await deployment(ref); return v.call(target, ref, ...rest); };
        case 'deploy':
          return async (spec: { resourceRef: string | null }) => { if (spec.resourceRef) await resource(spec.resourceRef); return v.call(target, spec); };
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
