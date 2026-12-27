/**
 * Real agent driver: calls navirack-agent (Go, on the host) through its unix socket, mounted into the
 * panel container at AGENT_SOCKET. Every call carries the shared AGENT_TOKEN.
 */
import http from 'node:http';
import { Readable } from 'node:stream';
import { AgentUnreachable } from './agent.js';
import type { Agent, DatabaseAccount, SiteDatabase, HostService, HostServiceAction, ValidationCheck, RestoreOpts, VerifyResult, DiskCleanResult, DiskPart, DiskPartName, DockerCleanup, WebAuthFailure, EnvUsage, ManagedVolume, SecurityTool, SecurityToolAction, SecurityToolId, AppInstallSpec, Detection, ManyScan, EngineInfo, EngineJob, EngineRoutesResult, EngineSpec, SiteCert, SiteCertInput, FileEntry, HostAuthEvent, DatabaseCheck, DatabaseLoad, DatabaseLoadReport, ImportReport, ImportSpec, IntrusionDecision, LogArchive, PanelRunAction, PanelUpdateCheck, PanelUpdateInfo, PanelUpdateRun, PanelUpdateRunDetail, SyncAccess, SystemStatus, SvcConnectionSpec, SvcContainerStatus, SvcSpec, WpComponent, MoveAnswer, MoveDump, MoveFrom, MovePull, MoveStream } from './agent.js';
import type { TargetSpec } from './lib/backup-targets.js';
import type { FirewallApplyResult, FirewallConfig, FirewallStatus } from './lib/firewall.js';
import type { CapacitySettings, CapacityStatus } from './lib/capacity.js';
import { t } from './lib/i18n.js';
import type { SpooledFile } from './lib/spool.js';
import type { WpConfigChange, WpConfigEntry } from './lib/wp-config.js';

/** Delivers one call to an agent and returns its result (unix socket here, the remote-agent hub for other servers). */
export interface HostInfo {
  hostname: string; cpus: number; load: number[]; mem_total_mb: number; mem_free_mb: number; uptime_h: number;
  disk: { total_gb: number; free_gb: number } | null;
  /** DNS servers of the machine as last checked (agent/resolver.go); sites: the agent's own, in front of them. Absent on an older agent. */
  dns?: { address: string; ok: boolean; ms: number; sites: boolean }[];
}

/** One line for the panel: all good, or which server is silent. null: an older agent, or nothing checked yet. */
export function dnsSummary(h: HostInfo | null): { ok: boolean; detail: string } | null {
  const list = h?.dns ?? [];
  if (!list.length) return null;
  const silent = list.filter((d) => !d.ok).map((d) => d.address);
  if (silent.length) return { ok: false, detail: t('{servers} not answering', { servers: silent.join(', ') }) };
  return { ok: true, detail: list.map((d) => (d.sites ? d.address : `${d.address} (${d.ms} ms)`)).join(', ') };
}

export type AgentTransport = (method: string, args: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
/** Opens the bytes of a streamable call; null when the agent is too old to stream (the caller falls back to a plain call). */
export type StreamMethod = 'fsRead' | 'dumpDatabase' | MoveStream;
export type StreamTransport = (method: StreamMethod, args: Record<string, unknown>) => Promise<Readable | null>;

/** Runs a call whose data is a file of the panel; false when the agent is too old to take it (the caller falls back). */
export type UploadTransport = (method: 'fsWrite' | 'importDatabase', args: Record<string, unknown>, file: SpooledFile, timeoutMs: number) => Promise<boolean>;
/** Largest file still sent inside a JSON call, to an agent from before uploads. */
const INLINE_MAX = 50 * 1024 * 1024;
const importArgs = (s: ImportSpec) => ({ source: s.source, dbSource: s.dbSource ?? '', url: s.url, maxBytes: s.maxBytes ?? 0, db: s.db ?? { host: '', name: '', user: '', password: '' } });

export class HostAgent implements Agent {
  readonly name: string = 'host';
  constructor(private socketPath: string, private token: string, private transport?: AgentTransport, private streams?: StreamTransport, private uploads?: UploadTransport) {}

  /** Same driver over another transport (a secondary server's agent). */
  static over(transport: AgentTransport, streams?: StreamTransport, uploads?: UploadTransport): HostAgent { const h = new HostAgent('', '', transport, streams, uploads); (h as { name: string }).name = 'remote'; return h; }

  /** Streamed call: the local socket's /v1/stream, or the remote transport. Null: the agent predates streams. */
  private stream(method: StreamMethod, args: Record<string, unknown>): Promise<Readable | null> {
    if (this.transport) return this.streams ? this.streams(method, args) : Promise.resolve(null);
    const body = JSON.stringify({ method, args });
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socketPath, path: '/v1/stream', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${this.token}` } }, (res) => {
        if (res.statusCode === 200) {
          // An idle transfer (agent stuck) is cut after 5 minutes without a byte.
          res.socket.setTimeout(300_000, () => res.destroy(new Error(t('agent: timed out ({method})', { method }))));
          res.once('end', () => res.socket?.setTimeout(0));
          return resolve(res);
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode === 404) return resolve(null);
          if (res.statusCode === 401) return reject(new Error(t('agent: token refused (AGENT_TOKEN)')));
          let msg = Buffer.concat(chunks).toString('utf8').slice(0, 2000);
          try { msg = JSON.parse(msg).error ?? msg; } catch { /* plain text */ }
          reject(new Error(`agent : ${msg}`));
        });
      });
      req.setTimeout(120_000, () => req.destroy(new Error(t('agent: timed out ({method})', { method }))));
      req.on('response', () => req.setTimeout(0));
      req.on('error', (e) => reject(new AgentUnreachable(`agent injoignable (${this.socketPath}) : ${e.message}`)));
      req.end(body);
    });
  }

  /** Call whose data is streamed from a file of the panel: the local socket's /v1/upload, or the remote transport. */
  private upload(method: 'fsWrite' | 'importDatabase', args: Record<string, unknown>, file: SpooledFile, timeoutMs: number): Promise<boolean> {
    if (this.transport) return this.uploads ? this.uploads(method, args, file, timeoutMs) : Promise.resolve(false);
    const head = Buffer.from(JSON.stringify({ method, args: { ...args, size: file.size, sha256: file.sha256 } })).toString('base64url');
    return new Promise((resolve, reject) => {
      // The agent answers before the body when it does not know uploads (404) or refuses the token.
      const req = http.request({ socketPath: this.socketPath, path: '/v1/upload', method: 'POST', agent: false, // its own connection, closed at the end
        headers: { 'content-type': 'application/octet-stream', 'content-length': file.size, expect: '100-continue', 'x-navirack-call': head, authorization: `Bearer ${this.token}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (!req.writableEnded) req.destroy(); // answered without (all) the body: nothing more to send
          if (res.statusCode === 404) return resolve(false);
          if (res.statusCode === 401) return reject(new Error(t('agent: token refused (AGENT_TOKEN)')));
          try {
            const r = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (r.ok) resolve(true); else reject(new Error(`agent : ${t(String(r.error))}`));
          } catch (e) { reject(new Error(t('agent: unreadable answer ({value})', { value: (e as Error).message }))); }
        });
      });
      let body: Readable | undefined;
      req.on('continue', () => { body = file.open(); body.on('error', (e) => req.destroy(e)); body.pipe(req); });
      req.on('close', () => body?.destroy());
      req.setTimeout(timeoutMs, () => req.destroy(new Error(t('agent: timed out ({method})', { method }))));
      req.on('error', (e) => reject(new Error(`agent injoignable (${this.socketPath}) : ${e.message}`)));
      req.flushHeaders();
    });
  }

  private async inline(file: SpooledFile): Promise<Buffer> {
    if (file.size > INLINE_MAX) throw new Error(t('The agent of this server is too old for a file over {value} MB: update it', { value: INLINE_MAX / 1048576 }));
    return file.read();
  }

  /** Raw call; throws with the agent's message on failure. */
  call<T>(method: string, args: Record<string, unknown> = {}, timeoutMs = 6 * 3600_000): Promise<T> {
    if (this.transport) return this.transport(method, args, timeoutMs) as Promise<T>;
    const body = JSON.stringify({ method, args });
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socketPath, path: '/v1/call', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${this.token}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const r = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode === 401) return reject(new Error(t('agent: token refused (AGENT_TOKEN)')));
            if (!r.ok) return reject(new Error(`agent : ${t(String(r.error))}`)); // fixed agent messages have a translation
            resolve((r.result ?? null) as T);
          } catch (e) { reject(new Error(t('agent: unreadable answer ({value})', { value: (e as Error).message }))); }
        });
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(t('agent: timed out ({method})', { method }))));
      req.on('error', (e) => reject(new AgentUnreachable(`agent injoignable (${this.socketPath}) : ${e.message}`)));
      req.end(body);
    });
  }

  health(): Promise<{ version: string }> {
    return new Promise((resolve, reject) => {
      http.get({ socketPath: this.socketPath, path: '/v1/health' }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d).result); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
  }

  createDatabase(name: string, user: string, password: string) { return this.call<void>('createDatabase', { name, user, password }); }
  dropDatabase(name: string, user: string) { return this.call<void>('dropDatabase', { name, user }); }
  backup(envSlug: string, dbName: string | null, target?: TargetSpec | null) { return this.call<{ snapshotRef: string; sizeBytes: number; addedBytes?: number }>('backup', { envSlug, dbName: dbName ?? '', target: target ?? null }); }
  verifyBackup(envSlug: string, snapshotRef: string, importDatabase: boolean, target?: TargetSpec | null) { return this.call<VerifyResult>('verifyBackup', { envSlug, snapshotRef, database: importDatabase, target: target ?? null }, 7 * 3600_000); }
  checkRepository(target: TargetSpec | null, subset: number) { return this.call<{ ok: boolean; detail: string; durationMs?: number }>('checkRepository', { target, subset }, 13 * 3600_000); }
  restore(envSlug: string, snapshotRef: string, database: SiteDatabase | null, target?: TargetSpec | null, opts?: RestoreOpts) {
    return this.call<void>('restore', { envSlug, snapshotRef, dbName: database?.name ?? '', dbUser: database?.user ?? '', dbPassword: database?.password ?? '', target: target ?? null, scope: opts?.scope ?? 'all', tables: opts?.tables ?? [], create: opts?.create ?? false });
  }
  snapshotTables(envSlug: string, snapshotRef: string, target?: TargetSpec | null) { return this.call<string[]>('snapshotTables', { envSlug, snapshotRef, target: target ?? null }, 30 * 60_000); }
  forget(refs: string[], target?: TargetSpec | null) { return this.call<void>('forget', { refs, target: target ?? null }); }
  snapshotList(snapshotRef: string, path: string, target?: TargetSpec | null) { return this.call<FileEntry[]>('snapshotList', { snapshotRef, path, target: target ?? null }, 300_000); }
  restorePath(envSlug: string, snapshotRef: string, path: string, target?: TargetSpec | null) { return this.call<void>('restorePath', { envSlug, snapshotRef, path, target: target ?? null }, 3 * 3600_000); }
  checkTarget(target: TargetSpec) { return this.call<{ ok: boolean; detail: string; initialized?: boolean }>('checkTarget', { target }, 300_000); }
  mailBackup(mailbox: number, address: string, target?: TargetSpec | null) { return this.call<{ snapshotRef: string; sizeBytes: number; addedBytes?: number }>('mailBackup', { mailbox, address, target: target ?? null }); }
  mailRestore(snapshotRef: string, hashes: string[], target?: TargetSpec | null) { return this.call<{ dir: string }>('mailRestore', { snapshotRef, hashes, target: target ?? null }); }
  backupPanel(target?: TargetSpec | null) { return this.call<{ snapshotRef: string; sizeBytes: number }>('backupPanel', { target: target ?? null }); }
  wpInventory(envSlug: string) { return this.call<WpComponent[]>('wpInventory', { envSlug }); }
  wpUpdate(envSlug: string, type: WpComponent['type'], slug: string, version: string) { return this.call<void>('wpUpdate', { envSlug, type, slug, version }); }
  wpRepairCore(envSlug: string) { return this.call<void>('wpRepairCore', { envSlug }); }
  scanMalware(envSlug: string) { return this.call<Detection[]>('scanMalware', { envSlug }); }
  scanMalwareMany(envSlugs: string[]) { return this.call<ManyScan>('scanMalwareMany', { envSlugs }); }
  quarantine(envSlug: string, path: string) { return this.call<string>('quarantine', { envSlug, path }); }
  restoreQuarantined(envSlug: string, storageRef: string, path: string) { return this.call<void>('restoreQuarantined', { envSlug, storageRef, path }); }
  healthCheck(envSlug: string) { return this.call<boolean>('healthCheck', { envSlug }, 120_000); }
  fsList(envSlug: string, path: string) { return this.call<FileEntry[]>('fsList', { envSlug, path }, 60_000); }
  async fsRead(envSlug: string, path: string) { return Buffer.from(await this.call<string>('fsRead', { envSlug, path }, 120_000), 'base64'); }
  async fsReadStream(envSlug: string, path: string) { return (await this.stream('fsRead', { envSlug, path })) ?? Readable.from([await this.fsRead(envSlug, path)]); }
  fsWrite(envSlug: string, path: string, data: Buffer) { return this.call<void>('fsWrite', { envSlug, path, data: data.toString('base64') }, 120_000); }
  async fsWriteFile(envSlug: string, path: string, file: SpooledFile) {
    if (!(await this.upload('fsWrite', { envSlug, path }, file, 3600_000))) await this.fsWrite(envSlug, path, await this.inline(file));
  }
  fsMkdir(envSlug: string, path: string) { return this.call<void>('fsMkdir', { envSlug, path }, 60_000); }
  fsRename(envSlug: string, from: string, to: string) { return this.call<void>('fsRename', { envSlug, from, to }, 60_000); }
  fsDelete(envSlug: string, path: string) { return this.call<void>('fsDelete', { envSlug, path }, 300_000); }
  fsStat(envSlug: string, path: string) { return this.call<FileEntry | null>('fsStat', { envSlug, path }, 60_000); }
  exec(envSlug: string, command: string, timeoutS: number) { return this.call<{ exitCode: number; output: string }>('exec', { envSlug, command, timeoutS }, (timeoutS + 60) * 1000); }
  syncEnvironment(from: { slug: string; db: string | null }, to: { slug: string; db: string | null }, what: { files: boolean; database: boolean }, access?: SyncAccess) {
    return this.call<void>('syncEnvironment', { syncFrom: { slug: from.slug, db: from.db ?? '', url: access?.fromUrl ?? '' },
      syncTo: { slug: to.slug, db: to.db ?? '', dbHost: access?.dbHost ?? '', dbUser: access?.dbUser ?? '', dbPassword: access?.dbPassword ?? '', url: access?.toUrl ?? '' }, files: what.files, database: what.database });
  }
  wpSearchReplace(envSlug: string, from: string, to: string) { return this.call<number>('wpSearchReplace', { envSlug, from, to }); }
  usage(envSlug: string) { return this.call<EnvUsage>('usage', { envSlug }, 180_000); }
  dockerCleanup(minDiskPct: number, buildCacheHours: number) { return this.call<DockerCleanup>('dockerCleanup', { minDiskPct, buildCacheHours }, 50 * 60_000); }
  diskUsage(part: DiskPartName) { return this.call<DiskPart>('diskUsage', { kind: part }, part === 'disks' ? 60_000 : 4 * 3600_000); }
  diskClean(items: string[]) { return this.call<DiskCleanResult>('diskClean', { items }, 90 * 60_000); }
  webAuthFailures(since: Date) { return this.call<WebAuthFailure[]>('webAuthFailures', { since: since.toISOString() }, 120_000); }
  hostServices() { return this.call<HostService[]>('hostServices', {}, 60_000); }
  hostServiceAction(unit: string, action: HostServiceAction) { return this.call<HostService>('hostServiceAction', { unit, action }, 3 * 60_000); }
  validateHost() { return this.call<ValidationCheck[]>('validateHost', {}, 2 * 60_000); }
  applyBans(bans: { ip: string; seconds: number }[]) { return this.call<{ applied: boolean; count: number; reason?: string }>('applyBans', { bans }, 120_000); }
  dockerVolumes() { return this.call<ManagedVolume[]>('dockerVolumes', {}, 120_000); }
  dockerVolumeRemove(name: string) { return this.call<void>('dockerVolumeRemove', { name }, 6 * 60_000); }
  async dumpDatabase(dbName: string) { return Buffer.from(await this.call<string>('dumpDatabase', { dbName }), 'base64'); }
  termCall(method: 'termAllowed' | 'termOpen' | 'termOpenSite' | 'termIO' | 'termClose', args: Record<string, unknown>, timeoutMs: number) { return this.call<any>(method, args, timeoutMs); }
  async dumpDatabaseStream(dbName: string) { return (await this.stream('dumpDatabase', { dbName })) ?? Readable.from([await this.dumpDatabase(dbName)]); }
  claimDatabase(d: SiteDatabase) { return this.call<number>('claimDatabase', { dbName: d.name, dbUser: d.user, dbPassword: d.password }, 30 * 60_000); }
  importDatabase(dbName: string, data: Buffer, account: DatabaseAccount, envSlug?: string) { return this.call<void>('importDatabase', { dbName, dbUser: account.user, dbPassword: account.password, envSlug, data: data.toString('base64') }); }
  async importDatabaseFile(dbName: string, file: SpooledFile, account: DatabaseAccount, envSlug?: string) {
    if (!(await this.upload('importDatabase', { dbName, dbUser: account.user, dbPassword: account.password, envSlug }, file, 6 * 3600_000))) await this.importDatabase(dbName, await this.inline(file), account, envSlug);
  }
  logs(envSlug: string, kind: 'access' | 'error' | 'app', lines: number) { return this.call<string[]>('logs', { envSlug, kind, lines }, 60_000); }
  wpAvailableUpdates(envSlug: string) { return this.call<{ type: WpComponent['type']; slug: string; current: string; latest: string }[]>('wpAvailableUpdates', { envSlug }); }
  wpMaintenance(envSlug: string, on?: boolean) { return this.call<boolean>('wpMaintenance', on === undefined ? { envSlug } : { envSlug, on }); }
  wpSetPluginActive(envSlug: string, slug: string, active: boolean) { return this.call<void>('wpSetPluginActive', { envSlug, slug, active }); }
  wpAdmins(envSlug: string) { return this.call<{ login: string; email: string }[]>('wpAdmins', { envSlug }); }
  wpSetPassword(envSlug: string, login: string, password: string) { return this.call<void>('wpSetPassword', { envSlug, login, password }); }
  wpConfigList(envSlug: string) { return this.call<WpConfigEntry[]>('wpConfigList', { envSlug }, 180_000); }
  wpConfigApply(envSlug: string, changes: WpConfigChange[]) { return this.call<WpConfigEntry[]>('wpConfigApply', { envSlug, changes }, 600_000); }
  wpConfigShuffleSalts(envSlug: string) { return this.call<void>('wpConfigShuffleSalts', { envSlug }, 180_000); }
  installApp(envSlug: string, spec: AppInstallSpec) { return this.call<{ version: string }>('installApp', { envSlug, spec }); }
  async moveStream(envSlug: string, method: MoveStream, move: MoveAnswer) {
    const s = await this.stream(method, { ...(move.volume ? { svcSlug: envSlug } : { envSlug }), move });
    if (!s) throw new Error(t('Update the agent of this server first: it is too old for a transfer'));
    return s;
  }
  moveDump(envSlug: string, o: { dbName: string | null; kind: string; action: string; dump: string }) {
    return this.call<MoveDump>('moveDump', { envSlug, dbName: o.dbName ?? '', kind: o.kind, action: o.action, move: { dump: o.dump } }, 60_000);
  }
  moveCerts(envSlug: string, domains: string[], taken: string[]) { return this.call<SiteCertInput[]>('moveCerts', { envSlug, domains, taken }, 60_000); }
  async moveVolume(envSlug: string) { await this.call('moveVolume', { envSlug }, 60_000); }
  movePull(envSlug: string, from: MoveFrom) { return this.call<MovePull>('movePull', { ...(from.volume ? { svcSlug: envSlug } : { envSlug }), move: from }); }
  moveDatabase(envSlug: string, kind: string, db: SiteDatabase | null, from: MoveFrom & { dump?: string }) {
    return this.call<{ done: boolean; dump: string; bytes: number }>('moveDatabase', { envSlug, kind, dbName: db?.name ?? '', dbUser: db?.user ?? '', dbPassword: db?.password ?? '', move: from }, 12 * 3600_000);
  }
  moveSettle(envSlug: string, o: { before: Record<string, string>; after: Record<string, string>; home: string }) { return this.call<{ config: string }>('moveSettle', { envSlug, move: o }); }
  siteProgress(envSlug: string) { return this.call<{ phase: string; percent: number | null }>('siteProgress', { envSlug }, 10_000); }
  uploadStart(envSlug: string, uploadId: string, size: number, purpose?: string) { return this.call<void>('uploadStart', { envSlug, uploadId, size, purpose }, 60_000); }
  uploadPiece(envSlug: string, uploadId: string, offset: number, data: Buffer) { return this.call<number>('uploadPiece', { envSlug, uploadId, offset, data: data.toString('base64') }, 120_000); }
  uploadDrop(envSlug: string, uploadId: string) { return this.call<void>('uploadDrop', { envSlug, uploadId }, 60_000); }
  importSite(envSlug: string, spec: ImportSpec) { return this.call<ImportReport>('importSite', { envSlug, import: importArgs(spec) }, 24 * 3600_000); }
  importCheck(envSlug: string, spec: ImportSpec) { return this.call<void>('importCheck', { envSlug, import: importArgs(spec) }, 24 * 3600_000); }
  checkDatabase(envSlug: string, load: DatabaseLoad) { return this.call<DatabaseCheck>('checkDatabase', { envSlug, load }, 24 * 3600_000); }
  loadDatabase(envSlug: string, load: DatabaseLoad) { return this.call<DatabaseLoadReport>('loadDatabase', { envSlug, load }, 24 * 3600_000); }
  importForget(envSlug: string) { return this.call<void>('importForget', { envSlug }, 300_000); }
  systemStatus() { return this.call<SystemStatus | null>('systemStatus', {}, 600_000); }
  gitHostKeys(host: string, port: number) { return this.call<string[]>('gitHostKeys', { gitHost: host, gitPort: port }, 45_000); }
  securityTools() { return this.call<SecurityTool[]>('securityTools', {}, 120_000); }
  securityToolAction(tool: SecurityToolId, action: SecurityToolAction) { return this.call<{ tool: SecurityTool; log: string }>('securityToolAction', { tool, action }, 45 * 60_000); }
  /** Live resources of the agent's machine (used for secondary servers; the panel reads its own host directly). */
  hostInfo() { return this.call<HostInfo>('hostInfo', {}, 30_000); }
  intrusions() { return this.call<IntrusionDecision[] | null>('intrusions', {}, 60_000); }
  hostAuthEvents(since: Date) { return this.call<HostAuthEvent[] | null>('hostAuthEvents', { since: since.toISOString().replace(/\.\d{3}Z$/, 'Z') }, 180_000); }
  archiveLogs(day: string) { return this.call<LogArchive[]>('archiveLogs', { day }); }
  deleteArchives(names: { day: string; name: string }[]) { return this.call<void>('deleteArchives', { names }); }
  unblock(decisionId: string) { return this.call<void>('unblock', { decisionId }, 60_000); }
  // Native engine: the build itself runs in the background on the agent; these calls return quickly.
  engineDeploy(envSlug: string, spec: EngineSpec) { return this.call<{ jobId: string; container: string; image: string }>('engineDeploy', { envSlug, engine: spec }, 120_000); }
  engineRollback(envSlug: string, image: string) { return this.call<{ jobId: string; container: string; image: string }>('engineRollback', { envSlug, image }, 120_000); }
  engineJob(envSlug: string, jobId: string) { return this.call<EngineJob>('engineJob', { envSlug, jobId }, 60_000); }
  engineCancel(envSlug: string, jobId: string) { return this.call<void>('engineCancel', { envSlug, jobId }, 60_000); }
  engineAction(envSlug: string, action: 'start' | 'stop' | 'restart' | 'remove') { return this.call<void>('engineAction', { envSlug, action }, 600_000); }
  engineRoutes(envSlug: string, domains: string[], middlewares: EngineSpec['middlewares']) { return this.call<EngineRoutesResult>('engineRoutes', { envSlug, domains, middlewares }, 60_000); }
  engineStatus(envSlug: string) { return this.call<'running' | 'stopped' | 'error' | 'unknown'>('engineStatus', { envSlug }, 60_000); }
  engineDbCreate(envSlug: string, kind: 'redis' | 'postgresql', password: string, memoryMb: number) {
    return this.call<{ ref: string; host: string }>('engineDbCreate', { envSlug, kind, password, memoryMb }, 900_000);
  }
  engineCert(envSlug: string, certs: SiteCertInput[]) { return this.call<SiteCert[]>('engineCert', { envSlug, certs }, 60_000); }
  engineCertInfo(envSlug: string) { return this.call<SiteCert[] | null>('engineCertInfo', { envSlug }, 30_000); }
  engineDbRemove(envSlug: string, kind: 'redis' | 'postgresql') { return this.call<void>('engineDbRemove', { envSlug, kind }, 300_000); }
  engineInfo() { return this.call<EngineInfo>('engineInfo', {}, 60_000); }
  engineSvcApply(svcSlug: string, spec: SvcSpec) { return this.call<{ jobId: string }>('engineSvcApply', { svcSlug, svc: spec }, 120_000); }
  engineSvcJob(svcSlug: string, jobId: string) { return this.call<EngineJob>('engineSvcJob', { svcSlug, jobId }, 60_000); }
  engineSvcAction(svcSlug: string, action: 'start' | 'stop' | 'restart' | 'remove' | 'hold' | 'purge') { return this.call<void>('engineSvcAction', { svcSlug, action }, 600_000); }
  engineSvcStatus(svcSlug: string) { return this.call<SvcContainerStatus[]>('engineSvcStatus', { svcSlug }, 60_000); }
  engineSvcLogs(svcSlug: string, container: string, lines: number) { return this.call<string>('engineSvcLogs', { svcSlug, container, lines }, 60_000); }
  engineSvcVolumes(svcSlug: string) { return this.call<string[]>('engineSvcVolumes', { svcSlug }, 60_000); }
  engineSvcRoutes(svcSlug: string, domains: string[], middlewares: EngineSpec['middlewares']) { return this.call<EngineRoutesResult>('engineSvcRoutes', { svcSlug, domains, middlewares }, 60_000); }
  engineSvcDisk(svcSlug: string) { return this.call<number>('engineSvcDisk', { svcSlug }, 600_000); }
  engineSvcConnect(svcSlug: string, connection: SvcConnectionSpec, connect: boolean) { return this.call<void>('engineSvcConnect', { svcSlug, connection, connect }, 60_000); }
  // The first start may download the image.
  dbToolStart(tool: string, instance: string, key: string) { return this.call<{ host: string; port: number; started: boolean }>('dbToolStart', { tool, instance, key }, 660_000); }
  dbToolStop(tool: string, instance: string) { return this.call<void>('dbToolStop', { tool, instance }, 90_000); }
  dbToolPull(tool: string) { return this.call<void>('dbToolPull', { tool }, 960_000); }
  dbToolRemove(tool: string) { return this.call<void>('dbToolRemove', { tool }, 180_000); }
  capacityStatus() { return this.call<CapacityStatus>('capacityStatus', {}, 60_000); }
  capacityApply(settings: CapacitySettings) { return this.call<CapacityStatus>('capacityApply', { capacity: settings }, 5 * 60_000); }
  firewallStatus() { return this.call<FirewallStatus>('firewallStatus', {}, 60_000); }
  firewallApply(config: FirewallConfig, callerIp: string, timeoutS: number, takeOver: boolean) {
    // Installing nftables when missing can take a few minutes.
    return this.call<FirewallApplyResult>('firewallApply', { firewall: config, callerIp, timeoutS, takeOver }, 12 * 60_000);
  }
  firewallConfirm(token: string) { return this.call<void>('firewallConfirm', { token }, 60_000); }
  firewallRollback() { return this.call<void>('firewallRollback', {}, 3 * 60_000); }
  panelUpdateInfo() { return this.call<PanelUpdateInfo>('panelUpdateInfo', {}, 60_000); }
  panelUpdateCheck() { return this.call<PanelUpdateCheck>('panelUpdateCheck', {}, 180_000); }
  panelUpdateStart(action: PanelRunAction, by: string, domain = '') { return this.call<PanelUpdateRun>('panelUpdateStart', { action, by, domain }, 60_000); }
  panelUpdateRun(id: string, offset: number) { return this.call<PanelUpdateRunDetail>('panelUpdateRun', { id, offset }, 30_000); }
}
