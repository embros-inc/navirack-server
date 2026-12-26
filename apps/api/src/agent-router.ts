/**
 * Sends each agent call to the server that hosts the environment concerned: the local agent for the
 * panel's own host, the remote-agent hub for the others. Host-level calls (panel backup, system
 * state, SSH events, archives, intrusion decisions, target checks) stay local. While there is no
 * secondary server, calls go straight through.
 */
import type { Agent } from './agent.js';
import type { Queryable } from './db/index.js';
import { HostAgent } from './agent-host.js';
import type { AgentHub } from './services/agent-hub.js';
import { t } from './lib/i18n.js';
import { PRIMARY_SERVER_JOIN } from './lib/placement.js';

const BY_ENV = new Set(['backup', 'restore', 'wpInventory', 'wpUpdate', 'wpRepairCore', 'scanMalware', 'quarantine', 'restoreQuarantined', 'healthCheck',
  'fsList', 'fsRead', 'fsReadStream', 'fsWrite', 'fsWriteFile', 'fsMkdir', 'fsRename', 'fsDelete', 'fsStat', 'exec', 'wpSearchReplace', 'usage', 'logs', 'wpAvailableUpdates',
  'wpMaintenance', 'wpSetPluginActive', 'wpAdmins', 'wpSetPassword', 'wpConfigList', 'wpConfigApply', 'wpConfigShuffleSalts', 'installApp', 'importSite', 'siteProgress', 'importCheck', 'importForget', 'checkDatabase', 'loadDatabase', 'uploadStart', 'uploadPiece', 'uploadDrop', 'moveStream', 'moveCerts', 'moveDump', 'moveVolume', 'movePull', 'moveDatabase', 'moveSettle', 'restorePath', 'snapshotTables', 'verifyBackup',
  // Native engine: each environment's containers live on its server.
  'engineDeploy', 'engineRollback', 'engineJob', 'engineCancel', 'engineAction', 'engineStatus', 'engineRoutes', 'engineCert', 'engineCertInfo', 'engineDbCreate', 'engineDbRemove']);
// Services: their containers live on the server recorded on the instance.
const BY_SVC = new Set(['engineSvcApply', 'engineSvcJob', 'engineSvcAction', 'engineSvcStatus', 'engineSvcLogs', 'engineSvcDisk', 'engineSvcConnect', 'engineSvcVolumes', 'engineSvcRoutes']);
// Also asked for a service brought from another server or given to one (services/server-move-apps.ts), by its slug.
const BY_BOTH = new Set(['moveStream', 'moveCerts', 'movePull', 'siteProgress', 'engineCert']);
const BY_DB = new Set(['createDatabase', 'dropDatabase', 'dumpDatabase', 'dumpDatabaseStream', 'importDatabase', 'importDatabaseFile', 'claimDatabase']);

interface Remote { id: number; name: string; is_local: boolean }

export function routeAgent(local: Agent, hub: AgentHub, db: () => Queryable): Agent {
  const remotes = new Map<number, Agent>();
  let anyRemote: { at: number; value: boolean } = { at: 0, value: false };
  const hasRemote = async () => {
    if (Date.now() - anyRemote.at > 15_000) {
      anyRemote = { at: Date.now(), value: !!(await db().query(`SELECT 1 FROM servers WHERE NOT is_local LIMIT 1`)).rows.length };
    }
    return anyRemote.value;
  };
  // Adding or removing a server resets the shortcut at once.
  hub.onServersChanged = () => { anyRemote = { at: 0, value: false }; };
  const agentFor = (s: Remote | undefined): Agent => {
    if (!s || s.is_local) return local;
    let a = remotes.get(s.id);
    if (!a) remotes.set(s.id, (a = HostAgent.over((m, args, t) => hub.call(s.id, s.name, m, args, t), (m, args) => hub.openStream(s.id, s.name, m, args), (m, args, file, t) => hub.upload(s.id, s.name, m, args, file, t))));
    return a;
  };
  const serverOfEnv = async (slug: string) =>
    (await db().query(`SELECT s.id, s.name, s.is_local FROM environments e ${PRIMARY_SERVER_JOIN} WHERE e.slug=$1`, [slug])).rows[0] as Remote | undefined;
  const serverOfSvc = async (slug: string) =>
    (await db().query(`SELECT s.id, s.name, s.is_local FROM service_instances i JOIN servers s ON s.id=i.server_id WHERE i.slug=$1`, [slug])).rows[0] as Remote | undefined;
  const serverOfDb = async (name: string) => {
    const r = (await db().query(`SELECT s.id, s.name, s.is_local FROM databases d JOIN environments e ON e.id=d.environment_id ${PRIMARY_SERVER_JOIN} WHERE d.name=$1`, [name])).rows[0];
    if (r) return r as Remote;
    // A database is created before its row exists; its name starts with navirack_<environment id>_.
    const m = /^navirack_(\d+)_/.exec(name);
    if (!m) return undefined;
    return (await db().query(`SELECT s.id, s.name, s.is_local FROM environments e ${PRIMARY_SERVER_JOIN} WHERE e.id=$1`, [Number(m[1])])).rows[0] as Remote | undefined;
  };

  return new Proxy(local, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof v !== 'function') return v;
      if (!BY_ENV.has(prop) && !BY_DB.has(prop) && !BY_SVC.has(prop) && prop !== 'scanMalwareMany' && prop !== 'syncEnvironment' && prop !== 'forget' && prop !== 'snapshotList') return v.bind(target);
      return async (...args: any[]) => {
        if (!(await hasRemote())) return v.apply(target, args);
        if (BY_ENV.has(prop)) return (agentFor(await serverOfEnv(args[0]) ?? (BY_BOTH.has(prop) ? await serverOfSvc(args[0]) : undefined)) as any)[prop](...args);
        if (BY_SVC.has(prop)) return (agentFor(await serverOfSvc(args[0])) as any)[prop](...args);
        if (BY_DB.has(prop)) return (agentFor(await serverOfDb(args[0])) as any)[prop](...args);
        // The caller groups the environments by server: the first one tells which.
        if (prop === 'scanMalwareMany') return args[0].length ? agentFor(await serverOfEnv(args[0][0])).scanMalwareMany(args[0]) : { results: {}, skipped: {} };
        if (prop === 'snapshotList') {
          const r = (await db().query(`SELECT s.id, s.name, s.is_local FROM backups b JOIN environments e ON e.id=b.environment_id ${PRIMARY_SERVER_JOIN} WHERE b.snapshot_ref=$1`, [args[0]])).rows[0];
          return (agentFor(r) as any).snapshotList(...args);
        }
        if (prop === 'syncEnvironment') {
          const [a, b] = [await serverOfEnv(args[0].slug), await serverOfEnv(args[1].slug)];
          if ((a?.id ?? null) !== (b?.id ?? null)) throw new Error(t('copy between environments on different servers not supported'));
          return (agentFor(a) as any).syncEnvironment(...args);
        }
        // forget: snapshots grouped by the server of their environment (panel snapshots are local).
        const refs: string[] = args[0];
        const rows = (await db().query(`SELECT b.snapshot_ref, s.id, s.name, s.is_local FROM backups b JOIN environments e ON e.id=b.environment_id ${PRIMARY_SERVER_JOIN} WHERE b.snapshot_ref = ANY($1)`, [refs])).rows;
        const groups = new Map<number | null, { s?: Remote; refs: string[] }>();
        for (const ref of refs) {
          const r = rows.find((x: any) => x.snapshot_ref === ref);
          const key = r && !r.is_local ? r.id : null;
          const g = groups.get(key) ?? { s: r && !r.is_local ? (r as Remote) : undefined, refs: [] as string[] };
          g.refs.push(ref); groups.set(key, g);
        }
        for (const g of groups.values()) await agentFor(g.s).forget(g.refs, args[1]);
      };
    },
  });
}
