/**
 * Server agent: actions that run on the hosting server itself (backups with restic, database
 * provisioning on the shared MariaDB, WP-CLI, malware scans). v1 runs over SSH, v2 is a pull-based
 * Go agent (see conception/architecture §3.10). Only the fake implementation exists in this build;
 * the real one is part of the P-1 technical proofs.
 */
export interface WpComponent { type: 'core' | 'plugin' | 'theme'; slug: string; version: string; active: boolean; premium?: boolean }
export interface Detection { path: string; signature: string; sha256: string }
/** One antivirus run over several environments of a server: detections by environment slug, and those not scanned. */
export interface ManyScan { results: Record<string, Detection[]>; skipped: Record<string, string> }
export interface FileEntry { name: string; type: 'file' | 'dir'; size: number; mtime: string }

/** Panel self-update, run on the host by navirack-agent (agent/update.go): the "navirack update|rollback" command, outside
 *  the panel container it restarts. Steps, versions and result come from the command itself (NAVIRACK_PROGRESS). */
export interface PanelUpdateStep { key: string; title: string; detail?: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; startedAt?: number; endedAt?: number }
/** domain: new address of the panel; domain-forget: a former address stops answering (`navirack domain`). */
export type PanelRunAction = 'update' | 'rollback' | 'domain' | 'domain-forget';
export interface PanelUpdateRun {
  id: string; action: PanelRunAction; by: string; startedAt: number; finishedAt?: number; from: string; to: string;
  state: 'running' | 'succeeded' | 'failed' | 'interrupted'; exitCode?: number; message: string; steps: PanelUpdateStep[];
}
export interface PanelUpdateInfo {
  version: string; previousVersion: string; rollbackAvailable: boolean; mode: 'source' | 'image'; image: string;
  source: { dir: string; channel: 'tags' | 'branch'; tag: string; branch: string; remote: string; commit: string; subject: string; date: string } | null;
  running: PanelUpdateRun | null; runs: PanelUpdateRun[];
}
export interface PanelUpdateCheck {
  mode: 'source' | 'image'; channel?: 'tags' | 'branch'; branch: string; current: string; latest: string; behind: number; diverged: boolean; rewritten?: boolean;
  /** Tags channel: the release versions newer than the installed one, newest first. */
  releases?: { tag: string; version: string; date: string; subject: string }[];
  commits: { commit: string; subject: string; author: string; date: string }[]; checkedAt: string; note?: string;
}
export interface PanelUpdateRunDetail { run: PanelUpdateRun; log: string; offset: number; size: number }

/** Services (agent/services.go): containers on their own private network navirack_svc_<slug>, named volumes only. */
export interface SvcContainerSpec { name: string; image: string; env: Record<string, string>; command: string[]; volumes: { name: string; path: string }[]; memoryMb: number; cpu: number }
export interface SvcConnectionSpec { envSlug: string; container: string; alias: string }
export interface SvcSpec { containers: SvcContainerSpec[]; web: { container: string; port: number; domains: string[] } | null; connections: SvcConnectionSpec[]; /** Only downloads the images. */ pullOnly?: boolean; /** Uses the images already there as they are. */ localImages?: boolean }
export interface SvcContainerStatus { name: string; state: string; restarts: number; /** Of an image with a check of its own: the proxy sends nobody there before "healthy". */ health?: string }

/** What a restore puts back (see agent/backup.go restoreOpts). */
export type RestoreScope = 'all' | 'files' | 'database';
/** Result of a restore drill (agent/verify.go). */
export type VerifyResult = { files: number; bytes: number; dumpBytes: number; dumpTables: number; imported: boolean; tables: number; durationMs: number; detail: string };
export type RestoreOpts = { scope?: RestoreScope; tables?: string[]; create?: boolean };
/** One container of an environment, as docker stats measures it (network and block I/O in MiB since start). */
export interface ContainerUsage { name: string; role: string; cpuPct: number; memMb: number; netRxMb: number; netTxMb: number; blockReadMb: number; blockWriteMb: number }
export interface EnvUsage { cpuPct: number; memMb: number; diskMb: number; netRxMb?: number; netTxMb?: number; containers?: ContainerUsage[] }
export interface DockerCleanup { skipped: boolean; diskPctBefore: number; diskPctAfter: number; reclaimedMb: number; steps: string[] }
export interface DiskSpace { path: string; total: number; used: number; free: number }
/** One thing that takes room (agent/diskusage.go). env, svc: slug of its environment or application. */
export interface DiskItem {
  type: 'image' | 'image-shared' | 'build-cache' | 'container' | 'log' | 'volume' | 'database' | 'path' | 'swap';
  owner: 'navirack' | 'coolify' | 'other' | 'system'; name: string; bytes: number; disk: string; env?: string; svc?: string; role?: string; inUse: boolean;
}
export type DiskPartName = 'disks' | 'quick' | 'volumes' | 'files';
export interface DiskPart { disks: DiskSpace[]; items: DiskItem[]; cleanable: { key: string; bytes: number; count: number }[]; missed: string[] }
export interface DiskCleanResult { freed: number; failed: Record<string, string> }
export interface HostService { unit: string; description: string; active: string; sub: string; enabled: string; protected: boolean }
export type HostServiceAction = 'start' | 'stop' | 'restart' | 'enable' | 'disable';
export interface ValidationCheck { id: string; status: 'ok' | 'warn' | 'fail'; detail: string }
export interface WebAuthFailure { ip: string; count: number; host: string; last: string }
export interface ManagedVolume { name: string; env: string; role: string; inUse: boolean; created: string }
export interface SyncAccess { dbHost: string; dbUser: string; dbPassword: string; fromUrl: string; toUrl: string }

/** The account of a site on the database server: it reaches that site's database only. */
export interface DatabaseAccount { user: string; password: string }
export interface SiteDatabase extends DatabaseAccount { name: string }

/** Transfer of a site between two Navirack servers (services/server-move.ts, agent/movesource.go, agent/movedest.go). */
export type MoveStream = 'moveList' | 'moveFiles' | 'moveDumpRead';
/** Old server: how the answer is sealed (key in base64), and what is asked for. */
export interface MoveAnswer { /** A volume of a service, instead of the files of a site: the slug is then the service's. */ volume?: string; key: string; context: string; items?: unknown[]; dump?: string; offset?: number }
/** New server: where the agent reads from, and for how many seconds one call may work. */
export interface MoveFrom { volume?: string; key: string; url: string; id: string; peer: string; remote: number; sliceS: number }
export interface MoveDump { id: string; state: 'running' | 'ready' | 'failed' | 'none'; size: number; hash: string; error?: string }
export interface MovePull { done: boolean; files: number; bytes: number; copied: number; received: number; left: number; deleted: number; skipped: number; changed: number; unreadable: string[] }

/** The agent could not be reached (restarting, or its server away): nothing says the work itself is wrong. */
export class AgentUnreachable extends Error {}

export interface Agent {
  readonly name: string;
  createDatabase(name: string, user: string, password: string): Promise<void>;
  dropDatabase(name: string, user: string): Promise<void>;
  /** [P-1] `restic -r <repo> backup` of the volume + database dump (tags: navirack, env=<slug>). Target null: server default. */
  backup(envSlug: string, dbName: string | null, target?: TargetSpec | null): Promise<{ snapshotRef: string; sizeBytes: number; addedBytes?: number }>;
  /** Restore drill: restores the backup aside (the site is not touched), checks it, optionally imports its dump into a scratch database. */
  verifyBackup(envSlug: string, snapshotRef: string, importDatabase: boolean, target?: TargetSpec | null): Promise<VerifyResult>;
  /** `restic check` of a destination, reading `subset` percent of its data. */
  checkRepository(target: TargetSpec | null, subset: number): Promise<{ ok: boolean; detail: string; durationMs?: number }>;
  /** Puts a backup back: everything, the files only, or the database only (optionally some of its tables). */
  restore(envSlug: string, snapshotRef: string, database: SiteDatabase | null, target?: TargetSpec | null, opts?: RestoreOpts): Promise<void>;
  /** Tables of the database dump kept in a backup (empty when it holds no database). */
  snapshotTables(envSlug: string, snapshotRef: string, target?: TargetSpec | null): Promise<string[]>;
  /** [P-1] `restic -r <repo> forget <ids> --prune`: frees the space of expired snapshots. */
  forget(snapshotRefs: string[], target?: TargetSpec | null): Promise<void>;
  /** One directory of a backup (direct children): `restic ls --json <ref> <dir>`. */
  snapshotList(snapshotRef: string, path: string, target?: TargetSpec | null): Promise<FileEntry[]>;
  /** Puts one file or folder of a backup back in place; the rest of the site is untouched. */
  restorePath(envSlug: string, snapshotRef: string, path: string, target?: TargetSpec | null): Promise<void>;
  /** [P-1] `restic -r <repo> cat config` (or `init` when empty): credentials, bucket and repository password are valid. */
  checkTarget(target: TargetSpec): Promise<{ ok: boolean; detail: string; initialized?: boolean }>;
  /** [P-1] Panel: `pg_dump -Fc` of the panel database and $NAVIRACK_DATA/secrets.env, as one restic snapshot tagged navirack-panel
   *  (files navirack.dump and secrets.env) — what `navirack restore-platform` needs to rebuild a lost server. */
  backupPanel(target?: TargetSpec | null): Promise<{ snapshotRef: string; sizeBytes: number }>;
  /** Snapshot of the panel's copy of one mailbox: mail-work/backups/<archive>/ (manifest.json, messages/). */
  mailBackup(archive: number, address: string, target?: TargetSpec | null): Promise<{ snapshotRef: string; sizeBytes: number; addedBytes?: number }>;
  /** Brings messages of such a snapshot back into a new folder of mail-work (its relative path), to be deleted by the caller. */
  mailRestore(snapshotRef: string, hashes: string[], target?: TargetSpec | null): Promise<{ dir: string }>;
  /** `wp core version`, `wp plugin list`, `wp theme list` in a tool container on the environment volume. */
  wpInventory(envSlug: string): Promise<WpComponent[]>;
  /** `wp plugin|theme update <slug> --version=<v>` (or `install --force` for a same-version reinstall). */
  wpUpdate(envSlug: string, type: WpComponent['type'], slug: string, version: string): Promise<void>;
  /** `wp core verify-checksums` then `wp core download --force --skip-content --version=<current>`. */
  wpRepairCore(envSlug: string): Promise<void>;
  /** ClamAV + Linux Malware Detect + YARA rules on the volume (read-only). */
  scanMalware(envSlug: string): Promise<Detection[]>;
  /** Scans the environments (all on the same server) in one ClamAV run: the signatures are loaded once. */
  scanMalwareMany(envSlugs: string[]): Promise<ManyScan>;
  /** Moves a file out of the served tree into encrypted quarantine storage; returns its storage reference. */
  quarantine(envSlug: string, path: string): Promise<string>;
  restoreQuarantined(envSlug: string, storageRef: string, path: string): Promise<void>;
  healthCheck(envSlug: string): Promise<boolean>;
  // File manager. Paths are absolute inside the environment volume and already normalized by the panel;
  // the real agent must still resolve them under the volume root and refuse symlinks that escape it.
  fsList(envSlug: string, path: string): Promise<FileEntry[]>;
  fsRead(envSlug: string, path: string): Promise<Buffer>;
  /** Same bytes as fsRead, streamed: neither the agent nor the panel holds the whole file (downloads up to 10 GB). */
  fsReadStream(envSlug: string, path: string): Promise<Readable>;
  fsWrite(envSlug: string, path: string, data: Buffer): Promise<void>;
  /** Same as fsWrite with the bytes streamed from the panel's disk, checked by the agent before the file is replaced. */
  fsWriteFile(envSlug: string, path: string, file: SpooledFile): Promise<void>;
  fsMkdir(envSlug: string, path: string): Promise<void>;
  fsRename(envSlug: string, from: string, to: string): Promise<void>;
  /** Recursive for directories. */
  fsDelete(envSlug: string, path: string): Promise<void>;
  fsStat(envSlug: string, path: string): Promise<FileEntry | null>;
  /** Runs a command in a tool container (same image, volume and variables as the site), non-root, time-limited. */
  exec(envSlug: string, command: string, timeoutS: number): Promise<{ exitCode: number; output: string }>;
  /** Copies files (rsync, excluding the target's own config) and/or the database (dump → import) from one environment to another. */
  /** `access` lets a WordPress target without wp-config.php get one, with its own database and address. */
  syncEnvironment(from: { slug: string; db: string | null }, to: { slug: string; db: string | null }, what: { files: boolean; database: boolean }, access?: SyncAccess): Promise<void>;
  /** `wp search-replace <from> <to> --all-tables --precise` on the target (serialized-data safe). Returns the number of replacements. */
  wpSearchReplace(envSlug: string, from: string, to: string): Promise<number>;
  /** Live container usage (docker stats) and volume size (du). CPU in % of one core; network in MiB since start. */
  usage(envSlug: string): Promise<EnvUsage>;
  /** Frees Docker disk space (dangling images, old build cache, leftover tool containers) when the disk is at least minDiskPct full. */
  dockerCleanup(minDiskPct: number, buildCacheHours: number): Promise<DockerCleanup>;
  /** One part of what takes the room on the disks; "disks" only reads how full they are. */
  diskUsage(part: DiskPartName): Promise<DiskPart>;
  /** Deletes the kinds asked for among what is made again by itself; the bytes the disks gained. */
  diskClean(items: string[]): Promise<DiskCleanResult>;
  /** Volumes Navirack created, with their environment and whether a container mounts them. */
  dockerVolumes(): Promise<ManagedVolume[]>;
  /** Removes one Navirack volume no container mounts. */
  dockerVolumeRemove(name: string): Promise<void>;
  /** Failed web logins (WordPress) per address since a time, from the proxy's access log. */
  webAuthFailures(since: Date): Promise<WebAuthFailure[]>;
  /** Replaces the server's banned addresses (nftables set, each with its seconds left; 0 = until lifted). */
  applyBans(bans: { ip: string; seconds: number }[]): Promise<{ applied: boolean; count: number; reason?: string }>;
  /** systemd services of the host that matter to Navirack (listed units only). */
  hostServices(): Promise<HostService[]>;
  /** start, stop, restart, enable or disable a listed unit (Docker, SSH and the agent are never stopped or disabled). */
  hostServiceAction(unit: string, action: HostServiceAction): Promise<HostService>;
  /** What a Navirack server needs, checked on the server itself. */
  validateHost(): Promise<ValidationCheck[]>;
  /** `mysqldump --single-transaction | gzip` of the environment database. */
  dumpDatabase(dbName: string): Promise<Buffer>;
  /** Terminals: root shell of the host (termOpen, agent/hostterm_linux.go) or shell of a site (termOpenSite, agent/siteterm.go). */
  termCall(method: 'termAllowed' | 'termOpen' | 'termOpenSite' | 'termIO' | 'termClose', args: Record<string, unknown>, timeoutMs: number): Promise<any>;
  /** Same gzip dump as dumpDatabase, streamed. */
  dumpDatabaseStream(dbName: string): Promise<Readable>;
  /** Gives the site's account the views, triggers, routines and events of its database that belong to another one. Returns how many. */
  claimDatabase(database: SiteDatabase): Promise<number>;
  /** Runs a SQL file (plain or gzip) in the environment database, with the site's own account. */
  importDatabase(dbName: string, data: Buffer, account: DatabaseAccount, envSlug?: string): Promise<void>;
  /** Same as importDatabase, streamed. */
  importDatabaseFile(dbName: string, file: SpooledFile, account: DatabaseAccount, envSlug?: string): Promise<void>;
  /** Last lines of the site's access log, error log or application output (docker logs). */
  logs(envSlug: string, kind: 'access' | 'error' | 'app', lines: number): Promise<string[]>;
  /** WP-CLI: `wp core check-update`, `wp plugin|theme list --update=available`. */
  wpAvailableUpdates(envSlug: string): Promise<{ type: WpComponent['type']; slug: string; current: string; latest: string }[]>;
  /** WP-CLI: `wp maintenance-mode activate|deactivate|is-active` (WordPress answers 503 while active). */
  wpMaintenance(envSlug: string, on?: boolean): Promise<boolean>;
  wpSetPluginActive(envSlug: string, slug: string, active: boolean): Promise<void>;
  /** WP-CLI: `wp user list --role=administrator`. */
  wpAdmins(envSlug: string): Promise<{ login: string; email: string }[]>;
  /** WP-CLI: `wp user update <login> --user_pass=<password> --skip-email`. */
  wpSetPassword(envSlug: string, login: string, password: string): Promise<void>;
  /** WP-CLI: `wp config list` — constants and variables of wp-config.php; secrets come without their value. */
  wpConfigList(envSlug: string): Promise<WpConfigEntry[]>;
  /** WP-CLI: `wp config set|delete` for each change, all or nothing (the file is put back if WordPress can no longer read it). */
  wpConfigApply(envSlug: string, changes: WpConfigChange[]): Promise<WpConfigEntry[]>;
  /** WP-CLI: `wp config shuffle-salts` (new keys: everyone is signed out). */
  wpConfigShuffleSalts(envSlug: string): Promise<void>;
  /** [P-1] One-click install into the empty web root, as the site user, with WP-CLI:
   *  `wp core download --locale=<locale>` · `wp config create --dbhost --dbname --dbuser --dbpass --dbprefix=<random>` ·
   *  `wp core install --url --title --admin_user --admin_password --admin_email --skip-email`.
   *  Refuses when the web root already contains a site. */
  installApp(envSlug: string, spec: AppInstallSpec): Promise<{ version: string }>;
  /** Imports a cPanel full backup or a site archive (tar, tar.gz, zip) read from the site (path) or an https:// URL:
   *  safe extraction, web root replaced, SQL dump imported, wp-config.php pointed at the new database, URLs rewritten. */
  importSite(envSlug: string, spec: ImportSpec): Promise<ImportReport>;
  /** Extracts and checks the files of an import aside, before the site is saved and replaced; importSite goes on from there. */
  importCheck(envSlug: string, spec: ImportSpec): Promise<void>;
  /** An export sent from a browser (uploadStart) for the database of a site already here: read to its end before anything
   *  is touched, then loaded; WordPress follows its table prefix and its address. */
  checkDatabase(envSlug: string, load: DatabaseLoad): Promise<DatabaseCheck>;
  loadDatabase(envSlug: string, load: DatabaseLoad): Promise<DatabaseLoadReport>;
  /** Drops what importCheck prepared. */
  importForget(envSlug: string): Promise<void>;
  /** Files sent in pieces to the site's server, out of its web root; "upload:<id>" then names them as a source. A piece
   *  that does not follow the last one is not written: the size returned says where to go on from. */
  uploadStart(envSlug: string, id: string, size: number, purpose?: string): Promise<void>;
  uploadPiece(envSlug: string, id: string, offset: number, data: Buffer): Promise<number>;
  uploadDrop(envSlug: string, id: string): Promise<void>;
  /** Old server: files or export of a site, sealed for the new server. */
  moveStream(envSlug: string, method: MoveStream, move: MoveAnswer): Promise<Readable>;
  /** Old server: starts an export of the database (no dump given), says where it is at, or removes it (action drop). */
  moveDump(envSlug: string, o: { dbName: string | null; kind: string; action: string; dump: string }): Promise<MoveDump>;
  /** New server: the site's volume, then its files and database, taken from the old one; not done: to be called again. */
  /** Old server: the certificates its proxy obtained for these domains, keys included (sent on sealed). */
  moveCerts(envSlug: string, domains: string[], taken: string[]): Promise<SiteCertInput[]>;
  moveVolume(envSlug: string): Promise<void>;
  movePull(envSlug: string, from: MoveFrom): Promise<MovePull>;
  moveDatabase(envSlug: string, kind: string, db: SiteDatabase | null, from: MoveFrom & { dump?: string }): Promise<{ done: boolean; dump: string; bytes: number }>;
  /** New server: database settings of wp-config.php, and the address the site answers on until the switch ('' to remove it). */
  moveSettle(envSlug: string, o: { before: Record<string, string>; after: Record<string, string>; home: string }): Promise<{ config: string }>;
  /** Where the long call under way on a site is at (backup, restore, import); phase '' when there is none. */
  siteProgress(envSlug: string): Promise<{ phase: string; percent: number | null }>;
  /** [P-1] Host system state, read on the host (not in the panel container):
   *  /etc/os-release, `uname -r`; Debian/Ubuntu: `apt list --upgradable` (security = origin *-security),
   *  /var/run/reboot-required, /etc/apt/apt.conf.d/20auto-upgrades; Red Hat: `dnf check-update`,
   *  `dnf updateinfo list --security`, `needs-restarting -r`, `systemctl is-enabled dnf-automatic.timer`.
   *  null when no host agent is connected. */
  systemStatus(): Promise<SystemStatus | null>;
  /** SSH host keys of a Git server (ssh-keyscan on the host), checked and stored with a deploy key. */
  gitHostKeys(host: string, port: number): Promise<string[]>;
  /** Security tools of the host (ClamAV, CrowdSec and its firewall bouncer, fail2ban, automatic security updates). */
  securityTools(): Promise<SecurityTool[]>;
  /** Installs, removes, switches on or off one of them (package manager on the host: minutes). */
  securityToolAction(tool: SecurityToolId, action: SecurityToolAction): Promise<{ tool: SecurityTool; log: string }>;
  /** [P-1] Intrusion prevention (CrowdSec on the host, reading Traefik and SSH logs):
   *  `cscli decisions list -o json` / `cscli decisions delete --id <id>`. null when not installed. */
  intrusions(): Promise<IntrusionDecision[] | null>;
  /** [P-1] SSH events on the host since a time: `journalctl -u ssh -o json --since <t>` (or /var/log/auth.log, /var/log/secure
   *  on Red Hat), lines "Accepted <method> for <user> from <ip>", "Failed password for", "Invalid user". null without agent. */
  hostAuthEvents(since: Date): Promise<HostAuthEvent[] | null>;
  /** [P-1] Compresses the previous day's raw logs (SSH/auth, proxy access log, panel) with `zstd -19 -T1`
   *  into $NAVIRACK_DATA/archives/YYYY/MM/<name>-YYYY-MM-DD.log.zst on the host and returns what was written. */
  archiveLogs(day: string): Promise<LogArchive[]>;
  deleteArchives(names: { day: string; name: string }[]): Promise<void>;
  unblock(decisionId: string): Promise<void>;

  // Native engine (NativeOrchestrator): Docker on this server, without Coolify. Every container it creates carries
  // navirack.managed=true and navirack.env=<slug>; the agent refuses any other container.
  /** Builds the image (low priority) and swaps the site container navirack-<slug> in the background; returns the job. */
  engineDeploy(envSlug: string, spec: EngineSpec): Promise<{ jobId: string; container: string; image: string }>;
  /** Recreates the site container from a kept image (navirack-site/<slug>:<job>) with the stored settings. */
  engineRollback(envSlug: string, image: string): Promise<{ jobId: string; container: string; image: string }>;
  engineJob(envSlug: string, jobId: string): Promise<EngineJob>;
  engineCancel(envSlug: string, jobId: string): Promise<void>;
  /** start | stop | restart | remove (site container and the environment's databases). */
  engineAction(envSlug: string, action: 'start' | 'stop' | 'restart' | 'remove'): Promise<void>;
  engineStatus(envSlug: string): Promise<'running' | 'stopped' | 'error' | 'unknown'>;
  /** Live routes: new domains and web-rule middlewares served at once by Navirack's proxy, without restarting or
   *  rebuilding the site. applied=false (reason proxy | undeployed | legacy) means a redeployment is needed. */
  engineRoutes(envSlug: string, domains: string[], middlewares: EngineSpec['middlewares']): Promise<EngineRoutesResult>;
  /** Own certificates (Cloudflare Origin CA…): replaces the site's whole set (empty: removes them); their domains
   *  are then served with them instead of the proxy's Let's Encrypt resolver. Routes only, no restart. */
  engineCert(envSlug: string, certs: SiteCertInput[]): Promise<SiteCert[]>;
  /** Own certificates installed on the site's server (fingerprints: to compare with the panel's). */
  engineCertInfo(envSlug: string): Promise<SiteCert[] | null>;
  /** One-click database on the environment's private network navirack_net_<slug> (no published port). */
  engineDbCreate(envSlug: string, kind: 'redis' | 'postgresql', password: string, memoryMb: number): Promise<{ ref: string; host: string }>;
  engineDbRemove(envSlug: string, kind: 'redis' | 'postgresql'): Promise<void>;
  /** Docker version, proxy mode (navirack: navirack-proxy, "gsm" from an agent older than the rename; coolify: Coolify's proxy routes the sites) and state. */
  engineInfo(): Promise<EngineInfo>;
  /** Services: pulls the images, then (re)creates every container in the background; volumes are kept. */
  engineSvcApply(svcSlug: string, spec: SvcSpec): Promise<{ jobId: string }>;
  engineSvcJob(svcSlug: string, jobId: string): Promise<EngineJob>;
  /** remove: containers only (data kept); purge: containers, volumes and network. */
  engineSvcAction(svcSlug: string, action: 'start' | 'stop' | 'restart' | 'remove' | 'hold' | 'purge'): Promise<void>;
  engineSvcStatus(svcSlug: string): Promise<SvcContainerStatus[]>;
  engineSvcLogs(svcSlug: string, container: string, lines: number): Promise<string>;
  /** Megabytes held by its volumes. */
  engineSvcDisk(svcSlug: string): Promise<number>;
  /** Volumes of the service, by name. */
  engineSvcVolumes(svcSlug: string): Promise<string[]>;
  /** Answers for the domains of a service that no longer runs here (maintenance page, relay); without either, its containers answer again. */
  engineSvcRoutes(svcSlug: string, domains: string[], middlewares: EngineSpec['middlewares']): Promise<EngineRoutesResult>;
  /** Joins (connect=true) or leaves a site's private network under an alias. */
  engineSvcConnect(svcSlug: string, connection: SvcConnectionSpec, connect: boolean): Promise<void>;

  // Database managers (lib/db-tools.ts), on the panel's own host.
  /** Starts the container of an instance ("site-<id>", "client-<id>", "server") with this key (kept when it already
   *  runs with it): where the panel reaches it. */
  dbToolStart(tool: string, instance: string, key: string): Promise<{ host: string; port: number; started: boolean }>;
  /** Removes the container of an instance ("": the single container of 1.2.0). */
  dbToolStop(tool: string, instance: string): Promise<void>;
  /** Installs a tool: downloads its image, shared by all its instances. */
  dbToolPull(tool: string): Promise<void>;
  /** Uninstalls a tool nobody has any more: removes its containers and its image. */
  dbToolRemove(tool: string): Promise<void>;
  /** What the proxy, the shared database and the backups may use (lib/capacity.ts); changing it restarts the proxy (about a second). */
  capacityStatus(): Promise<CapacityStatus>;
  capacityApply(settings: CapacitySettings): Promise<CapacityStatus>;
  // Host firewall of the server (agent/firewall.go): nftables table inet navirack, change rolled back unless confirmed.
  firewallStatus(): Promise<FirewallStatus>;
  /** Applies the rules for timeoutS seconds (30-900); firewallConfirm with the returned token keeps them. Turning off applies at once. */
  firewallApply(config: FirewallConfig, callerIp: string, timeoutS: number, takeOver: boolean): Promise<FirewallApplyResult>;
  firewallConfirm(token: string): Promise<void>;
  firewallRollback(): Promise<void>;

  // Panel self-update (local host only).
  /** Installed version, followed branch and commit (installation from the sources), rollback possible, current and past runs. */
  panelUpdateInfo(): Promise<PanelUpdateInfo>;
  /** `git fetch origin <branch>` of the sources, then the commits an update would bring (nothing else changes). */
  panelUpdateCheck(): Promise<PanelUpdateCheck>;
  /** Starts `navirack update`, `rollback` or `domain` in its own systemd unit; refused while another run is going. */
  panelUpdateStart(action: PanelRunAction, by: string, domain?: string): Promise<PanelUpdateRun>;
  /** A run and its output from a byte offset (read again as it grows). */
  panelUpdateRun(id: string, offset: number): Promise<PanelUpdateRunDetail>;
}

export interface EngineSpec {
  dockerfile: string;
  /** Path of the project's own Dockerfile in the fetched repository (used instead of `dockerfile`). */
  projectDockerfile?: string;
  /** Absolute path: copied to that path in the image; relative path (navirack/…): written into the build context. */
  files: { path: string; content: string }[];
  /** sshKey/knownHosts: deploy key of a private repository over SSH (never logged; host keys always checked). */
  git: { repo: string; ref: string; sshKey?: string; knownHosts?: string } | null;
  /** Deploy commands: see agent/hooks.go. */
  releaseCommand?: string;
  postDeployCommand?: string;
  /** Private registries the build pulls from (written to a private Docker configuration for this build only). */
  registries?: { host: string; username: string; password: string }[];
  /** Written to a 0600 env file by the agent, never put on a command line. */
  env: Record<string, string>;
  domains: string[];
  cpu: number;
  memoryMb: number;
  port: number;
  volumePath?: string;
  healthPath?: string;
  middlewares: { labels: Record<string, string>; chain: string[]; blockSensitive?: boolean; maintenance?: { title: string; message: string; allow: string[]; lang: string } };
  sleepAfterMin: number;
  runtimeTag: string;
}
export interface EngineJob { status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'; logs: string[]; commitSha?: string; commitMessage?: string; image: string }
export interface SiteCertInput { cert: string; key: string; domains: string[] }
export interface SiteCert { domains: string[]; issuer: string; notAfter: string; fingerprint: string }
export interface EngineRoutesResult { applied: boolean; reason?: 'proxy' | 'undeployed' | 'legacy' }
export interface EngineInfo { docker: string; proxyMode: 'navirack' | 'gsm' | 'coolify' | 'none'; proxyRunning: boolean; edgeNetwork: string; builder: string; sites: number }

export interface DatabaseLoad { uploadId: string; replace: boolean; addresses: boolean; prefix: string; url: string; /** What the database may take; absent: no other limit than the disk. */ maxBytes?: number; db: SiteDatabase & { host: string } }
/** prefix: the one the site will use, '' when a person has to choose among `prefixes`. */
export interface DatabaseCheck { bytes: number; wordpress: boolean; prefixes: string[]; prefix: string }
export interface DatabaseLoadReport extends DatabaseCheck { tables: number; formerPrefix?: string; oldUrl?: string; replacements: number; sqlFile?: string }
export interface ImportSpec { source: string; dbSource?: string | null; url: string; /** What the site may take on the disk; absent: no other limit than the disk. */ maxBytes?: number; db: { host: string; name: string; user: string; password: string } | null }
export interface ImportReport { kind: 'cpanel' | 'wordpress' | 'files'; files: number; bytes: number; sqlFile?: string; tablePrefix?: string; oldUrl?: string; replacements: number; warnings: string[]; notes?: { code: string; value?: string }[] }
export interface HostAuthEvent { at: string; kind: 'success' | 'failure' | 'invalid_user'; user: string; ip: string; method?: string }
export interface LogArchive { name: string; originalBytes: number; compressedBytes: number; sha256: string }
export interface IntrusionDecision { id: string; ip: string; scenario: string; origin: string; until: string; events: number }

import type { SpooledFile } from './lib/spool.js';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { Readable } from 'node:stream';
import type { TargetSpec } from './lib/backup-targets.js';
import { FakeFirewall, type FirewallApplyResult, type FirewallConfig, type FirewallStatus } from './lib/firewall.js';
import { FakeCapacity, type CapacitySettings, type CapacityStatus } from './lib/capacity.js';
import { t } from './lib/i18n.js';
import { WP_LOCKED, wpConfigProblem, wpConfigSecret, type WpConfigChange, type WpConfigEntry, type WpConfigKind } from './lib/wp-config.js';

export interface SystemStatus {
  os: string; kernel: string; updates: number; security_updates: number;
  reboot_required: boolean; auto_security_updates: boolean | null; checked_at: string;
}

export interface AppInstallSpec {
  app: 'wordpress'; url: string; title: string; locale: string;
  adminUser: string; adminEmail: string; adminPassword: string; tablePrefix: string;
  db: { host: string; name: string; user: string; password: string };
}

const enoent = (p: string) => Object.assign(new Error(`introuvable : ${p}`), { code: 'ENOENT' });
const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** In-memory volume used by the fake agent (dev, tests, demo). */
class MemoryVolume {
  nodes = new Map<string, { type: 'file' | 'dir'; data: Buffer; mtime: Date }>();
  constructor() {
    this.nodes.set('/', { type: 'dir', data: Buffer.alloc(0), mtime: new Date() });
    const seed: Record<string, string> = {
      '/index.php': "<?php\ndefine('WP_USE_THEMES', true);\nrequire __DIR__ . '/wp-blog-header.php';\n",
      '/.htaccess': '# BEGIN WordPress\nRewriteEngine On\nRewriteRule ^index\\.php$ - [L]\n# END WordPress\n',
      '/wp-config.php': "<?php\ndefine('DB_NAME', getenv('DB_NAME'));\ndefine('DB_USER', getenv('DB_USER'));\ndefine('DB_PASSWORD', getenv('DB_PASSWORD'));\n$table_prefix = 'wp_';\nrequire_once ABSPATH . 'wp-settings.php';\n",
      '/wp-content/themes/vitrine/style.css': '/*\nTheme Name: Vitrine\n*/\nbody { font-family: system-ui; }\n',
      '/wp-content/uploads/2026/11/.keep': '',
    };
    for (const [p, c] of Object.entries(seed)) this.write(p, Buffer.from(c), true);
  }
  get(p: string) { return this.nodes.get(p); }
  mkdirp(p: string) {
    if (this.nodes.has(p)) return;
    this.mkdirp(parentOf(p));
    this.nodes.set(p, { type: 'dir', data: Buffer.alloc(0), mtime: new Date() });
  }
  write(p: string, data: Buffer, createParents = false) {
    const parent = this.nodes.get(parentOf(p));
    if (!parent) { if (!createParents) throw enoent(parentOf(p)); this.mkdirp(parentOf(p)); }
    else if (parent.type !== 'dir') throw new Error(t('{value} is not a folder', { value: parentOf(p) }));
    if (this.nodes.get(p)?.type === 'dir') throw new Error(t('{p} is a folder', { p }));
    this.nodes.set(p, { type: 'file', data, mtime: new Date() });
  }
  children(p: string) {
    const prefix = p === '/' ? '/' : `${p}/`;
    return [...this.nodes.keys()].filter((k) => k !== p && k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
  }
  subtree(p: string) { return [...this.nodes.keys()].filter((k) => k === p || k.startsWith(`${p}/`)); }
}

export const SECURITY_TOOLS = ['clamav', 'crowdsec', 'crowdsec-firewall-bouncer', 'fail2ban', 'security-updates'] as const;
export type SecurityToolId = typeof SECURITY_TOOLS[number];
export type SecurityToolAction = 'install' | 'uninstall' | 'enable' | 'disable';
export interface SecurityTool { id: SecurityToolId; installed: boolean; active: boolean; version: string; detail: string; requires?: string }

const mailWork = () => process.env.MAIL_WORK_DIR ?? joinPath(tmpdir(), 'navirack-mail');

export class FakeAgent implements Agent {
  readonly name = 'fake';
  /** Demo mode (dev server without a real agent): environments whose files contain wp-config.php get a WordPress. */
  constructor(private opts: { demo?: boolean } = {}) {}
  private demoWp(envSlug: string) {
    if (!this.opts.demo || this.inventory.has(envSlug) || !this.vol(envSlug).get('/wp-config.php')) return;
    this.inventory.set(envSlug, [
      { type: 'core', slug: 'wordpress', version: '6.8.1', active: true },
      { type: 'plugin', slug: 'woocommerce', version: '9.8.2', active: true },
      { type: 'plugin', slug: 'contact-form-7', version: '6.0.5', active: true },
      { type: 'plugin', slug: 'wordfence', version: '8.0.3', active: false },
      { type: 'theme', slug: 'astra', version: '4.8.0', active: true },
    ] as WpComponent[]);
    for (const [k, v] of [['core:wordpress', '6.8.3'], ['plugin:woocommerce', '9.8.5'], ['plugin:contact-form-7', '6.0.6']]) this.latest.set(k, v);
  }
  databases = new Set<string>();
  snapshots = new Map<string, string>();
  failNextBackup = false;
  /** Sites stop answering once changed (update, copy), until they are restored. */
  failHealth = false;
  private broken = new Set<string>();
  inventory = new Map<string, WpComponent[]>();
  infections = new Map<string, Detection[]>();
  quarantined = new Map<string, { env: string; path: string }>();
  updates: { env: string; slug: string; version: string }[] = [];

  async createDatabase(name: string) { this.databases.add(name); }
  async dropDatabase(name: string) { this.databases.delete(name); }
  async backup(envSlug: string) {
    if (this.failNextBackup) { this.failNextBackup = false; throw new Error(t('backup repository unreachable')); }
    const ref = `snap-${envSlug}-${Date.now().toString(36)}-${this.snapshots.size}`;
    const first = ![...this.snapshots.values()].includes(envSlug);
    this.snapshots.set(ref, envSlug);
    return { snapshotRef: ref, sizeBytes: 50_000_000 + this.snapshots.size * 1024, addedBytes: first ? 20_000_000 : 120_000 };
  }
  verified: { env: string; ref: string; importDatabase: boolean }[] = [];
  failVerify: string | null = null;
  async verifyBackup(envSlug: string, ref: string, importDatabase: boolean) {
    if (this.snapshots.get(ref) !== envSlug) throw new Error(t('snapshot not found for this environment'));
    this.verified.push({ env: envSlug, ref, importDatabase });
    if (this.failVerify) { const m = this.failVerify; this.failVerify = null; throw new Error(m); }
    return { files: 1200, bytes: 48_000_000, dumpBytes: importDatabase ? 2_000_000 : 0, dumpTables: importDatabase ? 12 : 0, imported: importDatabase, tables: importDatabase ? 12 : 0, durationMs: 4200, detail: 'simulation' };
  }
  repoChecks: { target: TargetSpec | null; subset: number }[] = [];
  failRepoCheck = false;
  async checkRepository(target: TargetSpec | null, subset: number) {
    this.repoChecks.push({ target, subset });
    return this.failRepoCheck ? { ok: false, detail: 'pack 3f2a… is damaged' } : { ok: true, detail: `Structure et ${subset} % des données vérifiées` };
  }
  forgotten: string[] = [];
  targetsChecked: TargetSpec[] = [];
  failTarget = false;
  pathRestores: { env: string; ref: string; path: string }[] = [];
  async snapshotList(ref: string, path: string): Promise<FileEntry[]> {
    if (!this.snapshots.has(ref)) throw new Error(t('snapshot not found'));
    const v = this.vol(this.snapshots.get(ref)!);
    const dir = path === '/' ? '' : path.replace(/\/+$/, '');
    return [...v.nodes.keys()].filter((p) => p !== '/' && p.slice(0, p.lastIndexOf('/')) === dir)
      .map((p) => ({ name: p.slice(p.lastIndexOf('/') + 1), type: v.get(p)!.type, size: v.get(p)!.data.length, mtime: v.get(p)!.mtime.toISOString() }) as FileEntry)
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  }
  async restorePath(envSlug: string, ref: string, path: string) {
    if (this.snapshots.get(ref) !== envSlug) throw new Error(t('snapshot not found for this environment'));
    if (path === '/' || path.includes('..')) throw new Error('chemin invalide');
    this.pathRestores.push({ env: envSlug, ref, path });
  }
  async forget(refs: string[]) { for (const r of refs) { this.snapshots.delete(r); this.forgotten.push(r); } }
  async checkTarget(target: TargetSpec) {
    this.targetsChecked.push(target);
    if (this.failTarget) return { ok: false, detail: t('Access refused (403): check the key and the bucket') };
    return { ok: true, detail: t('Repository {repository} reachable (simulation)', { repository: target.repository }), initialized: true };
  }
  async backupPanel() {
    const ref = `snap-panel-${Date.now().toString(36)}-${this.snapshots.size}`;
    this.snapshots.set(ref, '__panel__');
    return { snapshotRef: ref, sizeBytes: 2_000_000 };
  }
  /** Contents of the mailbox snapshots, by reference (files of the panel's copy, relative path → bytes). */
  mailSnapshots = new Map<string, Map<string, Buffer>>();
  mailRestores: { ref: string; hashes: string[] }[] = [];
  async mailBackup(archive: number, address: string) {
    if (this.failNextBackup) { this.failNextBackup = false; throw new Error(t('backup repository unreachable')); }
    const { readdir, readFile } = await import('node:fs/promises');
    const join = joinPath;
    const root = join(mailWork(), 'backups', String(archive));
    const files = new Map<string, Buffer>();
    for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const path = join(e.parentPath, e.name);
      files.set(path.slice(root.length + 1), await readFile(path));
    }
    const ref = `snap-mail-${address}-${this.snapshots.size}`;
    this.snapshots.set(ref, '__mail__');
    this.mailSnapshots.set(ref, files);
    return { snapshotRef: ref, sizeBytes: [...files.values()].reduce((n, b) => n + b.length, 0), addedBytes: 1000 };
  }
  async mailRestore(ref: string, hashes: string[]) {
    const files = this.mailSnapshots.get(ref);
    if (!files || !this.snapshots.has(ref)) throw new Error(t('snapshot not found'));
    this.mailRestores.push({ ref, hashes });
    const { mkdir, mkdtemp, writeFile } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    const join = joinPath;
    await mkdir(mailWork(), { recursive: true });
    const dir = await mkdtemp(join(mailWork(), 'restore-'));
    for (const [name, data] of files) {
      if (hashes.length && !hashes.some((h) => name.endsWith(`/${h}.eml.gz`))) continue;
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), data);
    }
    return { dir: dir.slice(mailWork().length + 1) };
  }
  restoredRefs: string[] = [];
  /** Sites whose files do not exist on the server (lost server): a restore with `create` brings them back. */
  lost = new Set<string>();
  scopedRestores: { env: string; ref: string; scope: RestoreScope; tables: string[] }[] = [];
  snapshotTableNames = ['wp_options', 'wp_postmeta', 'wp_posts', 'wp_users'];
  async restore(envSlug: string, snapshotRef: string, _database?: SiteDatabase | null, _t?: TargetSpec | null, opts?: RestoreOpts) {
    if (this.lost.has(envSlug)) { if (!opts?.create) throw new Error(`volume of ${envSlug} not found`); this.lost.delete(envSlug); }
    if (this.snapshots.get(snapshotRef) !== envSlug) throw new Error(t('snapshot not found for this environment'));
    const tables = opts?.tables ?? [];
    const missing = tables.filter((x) => !this.snapshotTableNames.includes(x));
    if (missing.length) throw new Error(`not in this backup: ${missing.join(', ')}`);
    this.restoredRefs.push(snapshotRef);
    this.broken.delete(envSlug);
    this.scopedRestores.push({ env: envSlug, ref: snapshotRef, scope: opts?.scope ?? 'all', tables });
  }
  async snapshotTables(envSlug: string, ref: string) {
    if (this.snapshots.get(ref) !== envSlug) throw new Error(t('snapshot not found for this environment'));
    return [...this.snapshotTableNames];
  }
  async wpInventory(envSlug: string) { this.demoWp(envSlug); return this.inventory.get(envSlug) ?? []; }
  async wpUpdate(envSlug: string, type: WpComponent['type'], slug: string, version: string) {
    this.updates.push({ env: envSlug, slug, version });
    if (this.failHealth) { this.broken.add(envSlug); return; }
    const inv = this.inventory.get(envSlug) ?? [];
    const c = inv.find((x) => x.type === type && x.slug === slug);
    if (c) c.version = version;
    this.infections.set(envSlug, (this.infections.get(envSlug) ?? []).filter((d) => !d.path.includes(`/${slug}/`)));
  }
  latest = new Map<string, string>(); // "plugin:slug" -> latest version (tests set it)
  maintenance = new Map<string, boolean>();
  passwords = new Map<string, string>();
  async wpAvailableUpdates(envSlug: string) {
    this.demoWp(envSlug);
    return (this.inventory.get(envSlug) ?? []).flatMap((c) => {
      const l = this.latest.get(`${c.type}:${c.slug}`);
      return l && l !== c.version ? [{ type: c.type, slug: c.slug, current: c.version, latest: l }] : [];
    });
  }
  async wpMaintenance(envSlug: string, on?: boolean) { if (on !== undefined) this.maintenance.set(envSlug, on); return this.maintenance.get(envSlug) ?? false; }
  async wpSetPluginActive(envSlug: string, slug: string, active: boolean) {
    const c = (this.inventory.get(envSlug) ?? []).find((x) => x.type === 'plugin' && x.slug === slug);
    if (!c) throw new Error(`extension introuvable : ${slug}`);
    c.active = active;
  }
  async wpAdmins(envSlug: string) { return this.inventory.has(envSlug) ? [{ login: 'admin', email: `admin@${envSlug}.test` }] : []; }
  async wpSetPassword(envSlug: string, login: string, password: string) { this.passwords.set(`${envSlug}:${login}`, password); }
  wpConfigs = new Map<string, Map<string, { value: unknown; type: WpConfigKind }>>();
  saltShuffles: string[] = [];
  private wpConfigOf(envSlug: string) {
    let m = this.wpConfigs.get(envSlug);
    if (!m) {
      m = new Map<string, { value: unknown; type: WpConfigKind }>([['table_prefix', { value: 'wp_', type: 'variable' }]]);
      for (const [k, v] of [['DB_NAME', `wp_${envSlug}`.slice(0, 30)], ['DB_USER', `wp_${envSlug}`.slice(0, 30)], ['DB_PASSWORD', 'demo'], ['DB_HOST', 'navirack-mariadb'], ['DB_CHARSET', 'utf8mb4'], ['DB_COLLATE', ''],
        ['AUTH_KEY', 'k'], ['SECURE_AUTH_KEY', 'k'], ['LOGGED_IN_KEY', 'k'], ['NONCE_KEY', 'k'], ['AUTH_SALT', 's'], ['SECURE_AUTH_SALT', 's'], ['LOGGED_IN_SALT', 's'], ['NONCE_SALT', 's'], ['WP_DEBUG', false]] as [string, unknown][]) m.set(k, { value: v, type: 'constant' });
      this.wpConfigs.set(envSlug, m);
    }
    return m;
  }
  async wpConfigList(envSlug: string): Promise<WpConfigEntry[]> {
    if (!this.inventory.has(envSlug) && !this.vol(envSlug).get('/wp-config.php')) throw new Error('wp-config.php not found at the root of the site');
    return [...this.wpConfigOf(envSlug)].map(([name, e]) => ({ name, type: e.type, ...(wpConfigSecret(name) ? { value: null, secret: true } : { value: e.value }), ...(WP_LOCKED.has(name) ? { locked: true } : {}) }));
  }
  async wpConfigApply(envSlug: string, changes: WpConfigChange[]) {
    const m = this.wpConfigOf(envSlug);
    for (const c of changes) { const p = wpConfigProblem(c); if (p) throw new Error(p); }
    const parse = (c: WpConfigChange): unknown => {
      if (!c.raw) return c.value;
      if (c.value === 'true' || c.value === 'false') return c.value === 'true';
      if (c.value === 'null') return null;
      if (/^-?\d+(\.\d+)?$/.test(c.value)) return Number(c.value);
      if (/[+\-*/&|^~]\s*$/.test(c.value)) throw new Error('WordPress could not read wp-config.php after the change, the previous file was put back');
      return c.value;
    };
    const next = new Map(m);
    for (const c of changes) { if (c.remove) next.delete(c.name); else next.set(c.name, { value: parse(c), type: c.type }); }
    this.wpConfigs.set(envSlug, next);
    return this.wpConfigList(envSlug);
  }
  async wpConfigShuffleSalts(envSlug: string) { this.saltShuffles.push(envSlug); }
  system: SystemStatus | null = null;
  tools = new Map<string, SecurityTool>(SECURITY_TOOLS.map((id) => [id, { id, installed: false, active: false, version: '', detail: '', ...(id === 'crowdsec-firewall-bouncer' ? { requires: 'crowdsec' } : {}) }]));
  toolActions: string[] = [];
  async securityTools() { return [...this.tools.values()].map((x) => ({ ...x })); }
  async securityToolAction(tool: SecurityToolId, action: SecurityToolAction) {
    this.toolActions.push(`${tool}:${action}`);
    const x = this.tools.get(tool);
    if (!x) throw new Error(`unknown security tool "${tool}"`);
    if (action === 'install' && x.requires && !this.tools.get(x.requires)?.installed) throw new Error('install CrowdSec first: the firewall bouncer applies its decisions');
    if ((action === 'enable' || action === 'disable') && !x.installed) throw new Error(`${tool} is not installed on this server`);
    if (action === 'install') Object.assign(x, { installed: true, active: true, version: '1.0' });
    if (action === 'uninstall') Object.assign(x, { installed: false, active: false, version: '' });
    if (action === 'enable' || action === 'disable') x.active = action === 'enable';
    return { tool: { ...x }, log: 'ok' };
  }
  /** Fake: one ed25519 key per host, or the keys set in gitKeys. */
  gitKeys: Record<string, string[]> = {};
  async gitHostKeys(host: string) { return this.gitKeys[host] ?? [`${host} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKeyForTestsOnly000000000000000000000`]; }
  async systemStatus() {
    if (this.system || !this.opts.demo) return this.system;
    return { os: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.0-demo', updates: 7, security_updates: 2, reboot_required: false, auto_security_updates: true, checked_at: new Date().toISOString() };
  }
  authEvents: HostAuthEvent[] | null = null;
  async hostAuthEvents(since: Date) { return this.authEvents ? this.authEvents.filter((e) => new Date(e.at) > since) : this.opts.demo ? demoAuth(since) : null; }
  archived: string[] = [];
  async archiveLogs(day: string) {
    if (!this.opts.demo && !this.authEvents) return [];
    this.archived.push(day);
    return [{ name: 'ssh', originalBytes: 2_400_000, compressedBytes: 182_000, sha256: 'demo'.padEnd(64, '0') },
      { name: 'proxy', originalBytes: 38_000_000, compressedBytes: 2_900_000, sha256: 'demo'.padEnd(64, '1') }];
  }
  deletedArchives: string[] = [];
  async deleteArchives(list: { day: string; name: string }[]) { this.deletedArchives.push(...list.map((x) => `${x.day}/${x.name}`)); }
  decisions: IntrusionDecision[] | null = null;
  async intrusions() {
    if (!this.decisions && this.opts.demo) {
      const h = (n: number) => new Date(Date.now() + n * 3600_000).toISOString();
      this.decisions = [
        { id: '101', ip: '203.0.113.45', scenario: 'crowdsecurity/http-wordpress-scan', origin: 'crowdsec', until: h(4), events: 38 },
        { id: '102', ip: '198.51.100.7', scenario: 'crowdsecurity/ssh-bf', origin: 'crowdsec', until: h(3), events: 12 },
        { id: '103', ip: '192.0.2.200', scenario: 'crowdsecurity/http-bad-user-agent', origin: 'CAPI', until: h(150), events: 1 },
      ];
    }
    return this.decisions;
  }
  async unblock(decisionId: string) {
    if (!this.decisions?.some((d) => d.id === decisionId)) throw new Error(t('decision not found'));
    this.decisions = this.decisions.filter((d) => d.id !== decisionId);
  }
  installs: { envSlug: string; spec: AppInstallSpec }[] = [];
  async installApp(envSlug: string, spec: AppInstallSpec) {
    if (this.installs.some((i) => i.envSlug === envSlug)) throw new Error(t('A site is already installed at the root'));
    const version = this.latest.get('core:wordpress') ?? '6.8.3';
    this.installs.push({ envSlug, spec });
    this.vol(envSlug).write('/wp-config.php', Buffer.from(`<?php\ndefine('DB_NAME', '${spec.db.name}');\n$table_prefix = '${spec.tablePrefix}';\n`), true);
    this.inventory.set(envSlug, [{ type: 'core', slug: 'wordpress', version, active: true }, { type: 'theme', slug: 'twentytwentyfive', version: '1.2', active: true }]);
    this.passwords.set(`${envSlug}:${spec.adminUser}`, spec.adminPassword);
    return { version };
  }
  uploads = new Map<string, Buffer>();
  async uploadStart(envSlug: string, id: string, _size: number) { this.uploads.set(`${envSlug}/${id}`, Buffer.alloc(0)); }
  async uploadPiece(envSlug: string, id: string, offset: number, data: Buffer) {
    const had = this.uploads.get(`${envSlug}/${id}`);
    if (!had) throw new Error(t('the file sent is no longer on the server: send it again'));
    if (offset !== had.length) return had.length;
    this.uploads.set(`${envSlug}/${id}`, Buffer.concat([had, data]));
    return offset + data.length;
  }
  async uploadDrop(envSlug: string, id: string) { this.uploads.delete(`${envSlug}/${id}`); }
  imports: { envSlug: string; spec: ImportSpec }[] = [];
  async importCheck(envSlug: string, spec: ImportSpec) {
    if (!spec.source.startsWith('upload:')) return;
    const [files, base] = [spec.source, spec.dbSource].map((x) => x && this.uploads.get(`${envSlug}/${x.slice(7)}`)?.toString());
    if (!files) throw new Error(t('the file sent is no longer on the server: send it again'));
    if (spec.dbSource && !/CREATE TABLE/.test(base ?? '')) throw new Error(t('the database file is not an SQL export: no table found in it'));
  }
  async checkDatabase(envSlug: string, load: DatabaseLoad): Promise<DatabaseCheck> {
    const sql = this.uploads.get(`${envSlug}/${load.uploadId}`)?.toString();
    if (sql === undefined) throw new Error(t('the file sent is no longer on the server: send it again'));
    if (!/CREATE TABLE/.test(sql)) throw new Error(t('the database file is not an SQL export: no table found in it'));
    const prefixes = [...sql.matchAll(/CREATE TABLE `(\w*)options`/g)].map((m) => m[1]!).filter((p) => sql.includes(`CREATE TABLE \`${p}posts\``)).sort();
    const own = /\$table_prefix = '(\w+)'/.exec(this.vol(envSlug).get('/wp-config.php')?.data?.toString() ?? '')?.[1];
    const prefix = own === undefined ? '' : load.prefix || (prefixes.includes(own) ? own : prefixes.length === 1 && load.replace ? prefixes[0]! : '');
    return { bytes: sql.length, wordpress: own !== undefined, prefixes, prefix };
  }
  async loadDatabase(envSlug: string, load: DatabaseLoad): Promise<DatabaseLoadReport> {
    const c = await this.checkDatabase(envSlug, load);
    const sql = this.uploads.get(`${envSlug}/${load.uploadId}`)!;
    await this.importDatabase(load.db.name, sql, load.db, envSlug);
    const had = /\$table_prefix = '(\w+)'/.exec(this.vol(envSlug).get('/wp-config.php')?.data?.toString() ?? '')?.[1];
    const changed = !!c.prefix && had !== c.prefix;
    if (changed) this.vol(envSlug).write('/wp-config.php', Buffer.from(`<?php\n$table_prefix = '${c.prefix}';\n`), true);
    return { ...c, tables: [...sql.toString().matchAll(/CREATE TABLE/g)].length, ...(changed ? { formerPrefix: had } : {}), replacements: 0 };
  }
  async importForget(_envSlug: string) { /* nothing kept */ }
  progress = new Map<string, { phase: string; percent: number | null }>();
  moves: { method: string; env: string; args: any }[] = [];
  /** Tests: called in place of a pull (result, or error to throw). */
  onMovePull: ((envSlug: string, from: MoveFrom) => Partial<MovePull>) | null = null;
  async moveStream(envSlug: string, method: MoveStream, move: MoveAnswer) { this.moves.push({ method, env: envSlug, args: move }); return Readable.from([Buffer.from(`${method} ${envSlug}`)]); }
  async moveDump(envSlug: string, o: { dbName: string | null; kind: string; action: string; dump: string }) { this.moves.push({ method: 'moveDump', env: envSlug, args: o }); return { id: o.dump || 'a'.repeat(32), state: 'ready' as const, size: 10, hash: 'h' }; }
  proxyCerts: SiteCertInput[] = [];
  async moveCerts(envSlug: string, domains: string[]) { this.moves.push({ method: 'moveCerts', env: envSlug, args: domains }); return this.proxyCerts.map((c) => ({ ...c, domains: c.domains.filter((d) => domains.includes(d)) })).filter((c) => c.domains.length); }
  async moveVolume(envSlug: string) { this.moves.push({ method: 'moveVolume', env: envSlug, args: null }); this.vol(envSlug); }
  async movePull(envSlug: string, from: MoveFrom) {
    this.moves.push({ method: 'movePull', env: envSlug, args: from });
    return { done: true, files: 3, bytes: 3000, copied: 3, received: 3000, left: 0, deleted: 0, skipped: 0, changed: 0, unreadable: [], ...this.onMovePull?.(envSlug, from) };
  }
  async moveDatabase(envSlug: string, kind: string, db: SiteDatabase | null, from: MoveFrom & { dump?: string }) {
    this.moves.push({ method: 'moveDatabase', env: envSlug, args: { kind, db, from } });
    if (db) this.databases.add(db.name);
    return { done: true, dump: 'a'.repeat(32), bytes: 1000 };
  }
  async moveSettle(envSlug: string, o: { before: Record<string, string>; after: Record<string, string>; home: string }) { this.moves.push({ method: 'moveSettle', env: envSlug, args: o }); return { config: 'changed' }; }
  async siteProgress(envSlug: string) { return this.progress.get(envSlug) ?? { phase: '', percent: null }; }
  async importSite(envSlug: string, spec: ImportSpec): Promise<ImportReport> {
    this.imports.push({ envSlug, spec });
    const v = this.vol(envSlug);
    const sent = spec.source.startsWith('upload:');
    if (sent) {
      await this.importCheck(envSlug, spec);
      spec = { ...spec, source: this.uploads.get(`${envSlug}/${spec.source.slice(7)}`)!.toString().includes('wp-content') ? '/wordpress.zip' : '/site.zip' };
    }
    const remote = spec.source.startsWith('https://');
    if (!sent && !remote && !v.get(spec.source.replace(/\/+$/, '') || '/')) throw new Error(t('archive not found in the site'));
    const name = spec.source.split('?')[0].split('/').pop() ?? '';
    if (!/\.(tar|tar\.gz|tgz|zip)$/i.test(name)) throw new Error(t('unknown archive format (expected: .tar, .tar.gz or .zip)'));
    const kind: ImportReport['kind'] = /^(cpmove-|backup-)/.test(name) ? 'cpanel' : /wp|wordpress/i.test(name) ? 'wordpress' : 'files';
    for (const p of [...v.nodes.keys()].filter((x) => x !== '/').sort((a, b) => b.length - a.length)) v.nodes.delete(p);
    v.write('/index.php', Buffer.from('<?php // imported'), true);
    if (kind !== 'files') {
      v.write('/wp-config.php', Buffer.from(`<?php\ndefine('DB_NAME', '${spec.db?.name ?? ''}');\n$table_prefix = 'bk_';\n`), true);
      v.write('/wp-content/uploads/2026/01/photo.jpg', Buffer.from('jpg'), true);
      this.inventory.set(envSlug, [{ type: 'core', slug: 'wordpress', version: '6.7.1', active: true }, { type: 'plugin', slug: 'woocommerce', version: '9.4.0', active: true }]);
    }
    const files = [...v.nodes.keys()].filter((p) => v.get(p)?.type === 'file');
    return { kind, files: files.length, bytes: files.length * 1000, sqlFile: kind === 'cpanel' ? `${name.replace(/\.tar\.gz$/, '')}/mysql/site.sql` : kind === 'wordpress' ? 'site.sql' : undefined,
      tablePrefix: kind === 'files' ? undefined : 'bk_', oldUrl: kind === 'files' ? undefined : 'http://ancien-site.ci', replacements: kind === 'files' ? 0 : 42, warnings: [] };
  }
  async wpRepairCore(envSlug: string) {
    this.infections.set(envSlug, (this.infections.get(envSlug) ?? []).filter((d) => !/^(wp-admin|wp-includes)\//.test(d.path)));
  }
  async scanMalware(envSlug: string) { return this.infections.get(envSlug) ?? []; }
  async scanMalwareMany(envSlugs: string[]) {
    return { results: Object.fromEntries(envSlugs.map((s) => [s, this.infections.get(s) ?? []])), skipped: {} };
  }
  async quarantine(envSlug: string, path: string) {
    const ref = `q-${this.quarantined.size + 1}`;
    this.quarantined.set(ref, { env: envSlug, path });
    this.infections.set(envSlug, (this.infections.get(envSlug) ?? []).filter((d) => d.path !== path));
    return ref;
  }
  async restoreQuarantined(envSlug: string, storageRef: string) {
    const q = this.quarantined.get(storageRef);
    if (!q || q.env !== envSlug) throw new Error(t('quarantine item not found'));
    this.quarantined.delete(storageRef);
  }
  async healthCheck(envSlug: string) { return !this.broken.has(envSlug); }

  execs: { env: string; command: string }[] = [];
  async exec(envSlug: string, command: string) {
    this.execs.push({ env: envSlug, command });
    if (/\bfail\b|exit 1/.test(command)) return { exitCode: 1, output: t('Simulated error for: {command}', { command }) };
    return { exitCode: 0, output: `$ ${command}\nTerminé.` };
  }

  syncs: { from: string; to: string; files: boolean; database: boolean }[] = [];
  replacements: { env: string; from: string; to: string }[] = [];
  async syncEnvironment(from: { slug: string; db: string | null }, to: { slug: string; db: string | null }, what: { files: boolean; database: boolean }) {
    this.syncs.push({ from: from.slug, to: to.slug, ...what });
    if (this.failHealth) this.broken.add(to.slug);
    if (what.files) {
      const src = this.vol(from.slug), dst = new MemoryVolume();
      dst.nodes = new Map([...src.nodes].map(([k, v]) => [k, { ...v, data: Buffer.from(v.data) }]));
      this.volumes.set(to.slug, dst);
    }
  }
  async wpSearchReplace(envSlug: string, from: string, to: string) { this.replacements.push({ env: envSlug, from, to }); return 42; }

  dumps = new Map<string, Buffer>();
  failNextImport = false;
  async dumpDatabase(dbName: string) {
    const { gzipSync } = await import('node:zlib');
    return gzipSync(this.dumps.get(dbName) ?? Buffer.from(`-- Dump de ${dbName}\nCREATE TABLE wp_options (option_id int);\n`));
  }
  /** A pretend shell: echoes what is typed, answers "ok" to each line, ends on "exit". */
  terms = new Map<string, { out: string; closed: boolean }>();
  termAllowed = true;
  siteTerms: { envSlug: string; wordpress: boolean; static: boolean }[] = [];
  async termCall(method: string, a: any) {
    if (method === 'termAllowed') return { allowed: this.termAllowed };
    if (method === 'termOpen') {
      if (!this.termAllowed) throw new Error('root terminal switched off on this server');
      this.terms.set(a.session, { out: 'root@fake:~# ', closed: false }); return null;
    }
    if (method === 'termOpenSite') {
      this.siteTerms.push({ envSlug: a.envSlug, wordpress: a.wordpress, static: a.static });
      this.terms.set(a.session, { out: `${a.envSlug}:/var/www/html$ `, closed: false }); return null;
    }
    const s = this.terms.get(a.session);
    if (method === 'termClose') { this.terms.delete(a.session); return null; }
    if (!s) return { output: '', closed: true, code: 0 };
    if (a.input) {
      const text = Buffer.from(a.input, 'base64').toString();
      s.out += text.replace(/\r/g, '\r\n');
      if (/exit\r/.test(text)) s.closed = true; else if (/\r/.test(text)) s.out += 'ok\r\nroot@fake:~# ';
    }
    if (a.writeOnly) return { output: '', closed: false, code: 0 };
    if (!s.out && !s.closed) await new Promise((r) => setTimeout(r, Math.min(a.waitMs ?? 0, 50)));
    const output = Buffer.from(s.out).toString('base64'); s.out = '';
    if (s.closed && !output) this.terms.delete(a.session);
    return { output, closed: s.closed && !output, code: 0 };
  }
  async dumpDatabaseStream(dbName: string) { return Readable.from([await this.dumpDatabase(dbName)]); }
  claimed: string[] = [];
  async claimDatabase(database: SiteDatabase) { this.claimed.push(database.name); return 0; }
  /** Account of the last import. */
  importedAs: DatabaseAccount | null = null;
  async importDatabase(dbName: string, data: Buffer, account: DatabaseAccount, _envSlug?: string) {
    this.importedAs = account;
    if (this.failNextImport) { this.failNextImport = false; throw new Error('ERROR 1064 (42000) at line 3: syntax error'); }
    const { gunzipSync } = await import('node:zlib');
    this.dumps.set(dbName, data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data) : data);
  }
  async importDatabaseFile(dbName: string, file: SpooledFile, account: DatabaseAccount, envSlug?: string) { return this.importDatabase(dbName, await file.read(), account, envSlug); }

  extraLogs: string[] = [];
  async logs(envSlug: string, kind: 'access' | 'error' | 'app', lines: number) {
    const t = (i: number) => new Date(Date.now() - (lines - i) * 37_000).toISOString();
    const out: string[] = [];
    for (let i = 0; i < Math.min(lines, 60); i++) {
      if (kind === 'access') out.push(`203.0.113.${(i * 7) % 250} - - [${t(i)}] "GET ${['/', '/contact', '/wp-login.php', '/boutique', '/favicon.ico'][i % 5]} HTTP/2" ${[200, 200, 403, 200, 404][i % 5]} ${1200 + i * 31} "-" "Mozilla/5.0"`);
      else if (kind === 'error') { if (i % 6 === 0) out.push(`${t(i)} [error] PHP Warning: Undefined array key "page" in /var/www/html/wp-content/themes/${envSlug}/functions.php on line ${40 + i}`); }
      else out.push(`${t(i)} ${['worker ready', 'cache warmed', 'GET /api/health 200 3ms'][i % 3]}`);
    }
    return [...out, ...this.extraLogs].slice(-lines);
  }

  diskOverride = new Map<string, number>();
  async usage(envSlug: string) {
    // Deterministic per environment so screens and tests are stable.
    let h = 0; for (const c of envSlug) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const minute = Math.floor(Date.now() / 60_000);
    const cpuPct = 2 + ((h + minute * 7) % 23), memMb = 90 + (h % 160);
    // Network counters grow with time, like docker's (MiB since the container started).
    const netRxMb = Math.round(((h % 50) + (minute % 1000) * 0.4) * 10) / 10, netTxMb = Math.round(((h % 30) + (minute % 1000) * 0.9) * 10) / 10;
    const containers: ContainerUsage[] = [{ name: `${envSlug}-app`, role: 'app', cpuPct, memMb, netRxMb, netTxMb, blockReadMb: 0, blockWriteMb: 0 }];
    return { cpuPct, memMb, diskMb: this.diskOverride.get(envSlug) ?? 150 + (h % 900), netRxMb, netTxMb, containers };
  }

  /** Docker disk fill rate the next cleanup sees (tests), then the result of cleaning. */
  dockerDiskPct = 50;
  dockerVolumeList: ManagedVolume[] = [];
  cleanups: { minDiskPct: number; buildCacheHours: number }[] = [];
  async dockerCleanup(minDiskPct: number, buildCacheHours: number): Promise<DockerCleanup> {
    this.cleanups.push({ minDiskPct, buildCacheHours });
    const before = this.dockerDiskPct;
    if (minDiskPct > 0 && before < minDiskPct) return { skipped: true, diskPctBefore: before, diskPctAfter: before, reclaimedMb: 0, steps: [] };
    this.dockerDiskPct = Math.max(0, before - 10);
    return { skipped: false, diskPctBefore: before, diskPctAfter: this.dockerDiskPct, reclaimedMb: 1024, steps: ['dangling images: 1024.0 MB', 'build cache: 0.0 MB', 'stopped tool containers: 0.0 MB'] };
  }
  /** What the disk page sees (tests); cleaning empties `cleanable`. */
  disk: Record<'quick' | 'volumes' | 'files', DiskItem[]> = {
    quick: [
      { type: 'build-cache', owner: 'navirack', name: 'navirack-builder', bytes: 6_400_000_000, disk: '/', inUse: true },
      { type: 'image', owner: 'navirack', name: 'navirack-local:1.4.0', bytes: 900_000_000, disk: '/', inUse: true },
      { type: 'image', owner: 'coolify', name: 'ghcr.io/coollabsio/coolify:4', bytes: 1_200_000_000, disk: '/', inUse: true },
    ],
    volumes: [], files: [
      { type: 'path', owner: 'system', name: '/usr', bytes: 3_800_000_000, disk: '/', inUse: true },
      { type: 'path', owner: 'system', name: '/var/log', bytes: 800_000_000, disk: '/', inUse: true },
      { type: 'path', owner: 'navirack', name: '/var/lib/navirack/backups', role: 'backups', bytes: 5_100_000_000, disk: '/', inUse: true },
    ],
  };
  diskCleanable = [{ key: 'build-cache', bytes: 6_100_000_000, count: 0 }, { key: 'packages', bytes: 210_000_000, count: 48 }];
  diskCleaned: string[][] = [];
  async diskUsage(part: DiskPartName): Promise<DiskPart> {
    const used = 28_000_000_000, total = 80_000_000_000;
    return { disks: [{ path: '/', total, used, free: total - used }], items: part === 'disks' ? [] : this.disk[part].map((i) => ({ ...i })),
      cleanable: part === 'quick' ? this.diskCleanable.map((c) => ({ ...c })) : [], missed: [] };
  }
  async diskClean(items: string[]): Promise<DiskCleanResult> {
    this.diskCleaned.push(items);
    const freed = this.diskCleanable.filter((c) => items.includes(c.key)).reduce((n, c) => n + c.bytes, 0);
    this.diskCleanable = this.diskCleanable.filter((c) => !items.includes(c.key));
    return { freed, failed: {} };
  }
  webFailures: WebAuthFailure[] = [];
  appliedBans: { ip: string; seconds: number }[] | null = null;
  async webAuthFailures(since: Date) { return this.webFailures.filter((f) => new Date(f.last) > since); }
  hostUnits: HostService[] = [
    { unit: 'docker.service', description: 'Docker', active: 'active', sub: 'running', enabled: 'enabled', protected: true },
    { unit: 'ssh.service', description: 'OpenSSH', active: 'active', sub: 'running', enabled: 'enabled', protected: true },
    { unit: 'fail2ban.service', description: 'Fail2Ban', active: 'active', sub: 'running', enabled: 'enabled', protected: false },
  ];
  validation: ValidationCheck[] = [{ id: 'docker', status: 'ok', detail: '27.3.1' }, { id: 'swap', status: 'warn', detail: 'no swap' }];
  async hostServices() { return this.hostUnits.map((s) => ({ ...s })); }
  async hostServiceAction(unit: string, action: HostServiceAction) {
    const s = this.hostUnits.find((x) => x.unit === unit);
    if (!s) throw new Error(`unknown service "${unit}"`);
    if (s.protected && (action === 'stop' || action === 'disable')) throw new Error(`${unit} cannot be stopped or disabled from the panel: the server would be cut off`);
    if (action === 'stop') { s.active = 'inactive'; s.sub = 'dead'; } else if (action === 'start' || action === 'restart') { s.active = 'active'; s.sub = 'running'; }
    else if (action === 'disable') { s.enabled = 'disabled'; s.active = 'inactive'; s.sub = 'dead'; } else { s.enabled = 'enabled'; s.active = 'active'; s.sub = 'running'; }
    return { ...s };
  }
  async validateHost() { return this.validation.map((c) => ({ ...c })); }
  async applyBans(bans: { ip: string; seconds: number }[]) { this.appliedBans = bans.map((b) => ({ ...b })); return { applied: true, count: bans.length }; }
  async dockerVolumes() { return this.dockerVolumeList.map((v) => ({ ...v })); }
  async dockerVolumeRemove(name: string) {
    const v = this.dockerVolumeList.find((x) => x.name === name);
    if (!v) throw new Error(`volume ${name} was not created by Navirack`);
    if (v.inUse) throw new Error(`volume ${name} is still mounted by a container`);
    this.dockerVolumeList = this.dockerVolumeList.filter((x) => x !== v);
  }

  // ---- native engine, simulated: same script as the fake orchestrator, image tags navirack-site/<slug>:<job>.
  engine = new Map<string, { state: 'running' | 'stopped'; image?: string; spec?: EngineSpec }>();
  engineJobs = new Map<string, { slug: string; polls: number; fail: boolean; cancelled: boolean; image: string; git: boolean; spec?: EngineSpec }>();
  engineDbs = new Map<string, { kind: string; memoryMb: number }>();
  /** Set to make the next native deployment fail (tests). */
  failNextEngineDeploy = false;
  private engineSeq = 0;
  private newEngineJob(slug: string, image: string | null, spec?: EngineSpec) {
    const jobId = `j${String(1764400000 + ++this.engineSeq).padStart(10, '0')}-${(this.engineSeq * 2654435).toString(16).slice(-6).padStart(6, '0')}`;
    const img = image ?? `navirack-site/${slug}:${jobId}`;
    const fail = this.failNextEngineDeploy; this.failNextEngineDeploy = false;
    this.engineJobs.set(jobId, { slug, polls: 0, fail, cancelled: false, image: img, git: !!spec?.git, spec });
    return { jobId, container: `navirack-${slug}`, image: img };
  }
  async engineDeploy(envSlug: string, spec: EngineSpec) {
    if (Object.values(spec.env).some((v) => /[\n\r]/.test(v))) throw new Error(t('multi-line variable not supported'));
    return this.newEngineJob(envSlug, null, spec);
  }
  async engineRollback(envSlug: string, image: string) {
    if (!image.startsWith(`navirack-site/${envSlug}:`) && !image.startsWith(`gsm-site/${envSlug}:`)) throw new Error(`image ${image} was not built by the native engine for ${envSlug}`);
    return this.newEngineJob(envSlug, image, this.engine.get(envSlug)?.spec);
  }
  async engineJob(envSlug: string, jobId: string): Promise<EngineJob> {
    const j = this.engineJobs.get(jobId);
    if (!j || j.slug !== envSlug) throw new Error(`unknown job ${jobId}`);
    if (j.cancelled) return { status: 'cancelled', logs: [t('Cancelled.')], image: j.image };
    const script = [t('Fetching the code…'), t('Building the image (low priority)…'), t('Starting the new container…'), t('Health check: HTTP response received'), t('Traffic switch done')];
    j.polls++;
    const logs = script.slice(0, Math.min(j.polls, script.length));
    if (j.fail && j.polls >= 3) return { status: 'failed', logs: [...logs, t('ERROR: the build failed (code 1)')], image: j.image };
    if (logs.length < script.length) return { status: 'running', logs, image: j.image };
    this.engine.set(envSlug, { state: 'running', image: j.image, spec: j.spec });
    return { status: 'succeeded', logs, image: j.image, commitSha: j.git ? 'a1b2c3d4e5f6' : undefined, commitMessage: j.git ? 'Simulated commit' : undefined };
  }
  async engineCancel(_envSlug: string, jobId: string) { const j = this.engineJobs.get(jobId); if (j) j.cancelled = true; }
  async engineAction(envSlug: string, action: 'start' | 'stop' | 'restart' | 'remove') {
    const c = this.engine.get(envSlug);
    if (action === 'remove') { this.engine.delete(envSlug); for (const k of [...this.engineDbs.keys()]) if (k.endsWith(`-${envSlug}`)) this.engineDbs.delete(k); return; }
    if (!c) { if (action === 'stop') return; throw new Error(`no container for ${envSlug}: deploy it first`); }
    c.state = action === 'stop' ? 'stopped' : 'running';
  }
  async engineStatus(envSlug: string) { return this.engine.get(envSlug)?.state ?? 'unknown'; }
  /** Calls of engineRoutes (tests). */
  routeChanges: { envSlug: string; domains: string[]; middlewares: EngineSpec['middlewares'] }[] = [];
  async engineRoutes(envSlug: string, domains: string[], middlewares: EngineSpec['middlewares']): Promise<EngineRoutesResult> {
    const c = this.engine.get(envSlug);
    if (!c?.spec) return { applied: false, reason: 'undeployed' };
    this.routeChanges.push({ envSlug, domains, middlewares });
    c.spec = { ...c.spec, domains, middlewares };
    return { applied: true };
  }
  /** Own certificates per site (tests), with the checks of the agent: key matches, every domain covered. */
  certs = new Map<string, SiteCert[]>();
  async engineCert(envSlug: string, certs: SiteCertInput[]): Promise<SiteCert[]> {
    const { X509Certificate, createPrivateKey } = await import('node:crypto');
    const out: SiteCert[] = [];
    for (const c of certs) {
      const x = new X509Certificate(c.cert);
      if (!x.checkPrivateKey(createPrivateKey(c.key))) throw new Error('certificate and key: private key does not match public key');
      for (const d of c.domains) if (!x.checkHost(d)) throw new Error(`certificate does not cover ${d}`);
      out.push({ domains: c.domains, issuer: /CN=([^\n]+)/.exec(x.issuer)?.[1] ?? '', notAfter: new Date(x.validTo).toISOString(), fingerprint: x.fingerprint256.replace(/:/g, '').toLowerCase() });
    }
    if (out.length) this.certs.set(envSlug, out); else this.certs.delete(envSlug);
    return out;
  }
  async engineCertInfo(envSlug: string) { return this.certs.get(envSlug) ?? null; }
  async engineDbCreate(envSlug: string, kind: 'redis' | 'postgresql', _password: string, memoryMb: number) {
    const ref = `navirackdb-${kind}-${envSlug}`; this.engineDbs.set(ref, { kind, memoryMb }); return { ref, host: ref };
  }
  async engineDbRemove(envSlug: string, kind: 'redis' | 'postgresql') { this.engineDbs.delete(`navirackdb-${kind}-${envSlug}`); }
  // ---- services, simulated: a job of three steps, then every container runs.
  services = new Map<string, { spec: SvcSpec; state: 'running' | 'exited' }>();
  svcConnections = new Map<string, Set<string>>();
  /** Set to make the next service apply fail (tests). */
  failNextSvcApply = false;
  private svcJobs = new Map<string, { slug: string; polls: number; fail: boolean; spec: SvcSpec }>();
  async engineSvcApply(svcSlug: string, spec: SvcSpec) {
    if (!/^svc-[a-z0-9][a-z0-9-]{0,60}$/.test(svcSlug)) throw new Error(`invalid service slug ${svcSlug}`);
    for (const c of spec.containers) for (const v of Object.values(c.env)) if (/[\n\r]/.test(v)) throw new Error(t('multi-line variable not supported'));
    const jobId = `j${String(1764500000 + ++this.engineSeq).padStart(10, '0')}-${(this.engineSeq * 2654435).toString(16).slice(-6).padStart(6, '0')}`;
    const fail = this.failNextSvcApply; this.failNextSvcApply = false;
    this.svcJobs.set(jobId, { slug: svcSlug, polls: 0, fail, spec });
    return { jobId };
  }
  async engineSvcJob(svcSlug: string, jobId: string): Promise<EngineJob> {
    const j = this.svcJobs.get(jobId);
    if (!j || j.slug !== svcSlug) throw new Error(`unknown job ${jobId}`);
    const script = [...j.spec.containers.map((c) => t('Downloading the image {image}…', { image: c.image })), ...j.spec.containers.map((c) => t('Starting the container {name}…', { name: c.name })), t('Service running.')];
    j.polls++;
    const logs = script.slice(0, Math.min(j.polls * 2, script.length));
    if (j.fail && j.polls >= 2) return { status: 'failed', logs: [...logs, t('ERROR: the container {name} does not stay running', { name: j.spec.containers.at(-1)!.name })], image: '' };
    if (logs.length < script.length) return { status: 'running', logs, image: '' };
    if (j.spec.pullOnly) return { status: 'succeeded', logs, image: '' };
    this.services.set(svcSlug, { spec: j.spec, state: 'running' });
    this.svcConnections.set(svcSlug, new Set(j.spec.connections.map((c) => `${c.envSlug}:${c.container}:${c.alias}`)));
    return { status: 'succeeded', logs, image: '' };
  }
  async engineSvcAction(svcSlug: string, action: 'start' | 'stop' | 'restart' | 'remove' | 'hold' | 'purge') {
    const s = this.services.get(svcSlug);
    if (['remove', 'hold', 'purge'].includes(action)) { this.services.delete(svcSlug); this.svcConnections.delete(svcSlug); return; }
    if (s) s.state = action === 'stop' ? 'exited' : 'running';
  }
  async engineSvcStatus(svcSlug: string): Promise<SvcContainerStatus[]> {
    const s = this.services.get(svcSlug);
    return s ? s.spec.containers.map((c) => ({ name: c.name, state: s.state, restarts: 0 })) : [];
  }
  async engineSvcLogs(svcSlug: string, container: string, _lines: number) {
    const s = this.services.get(svcSlug);
    if (!s?.spec.containers.some((c) => c.name === container)) throw new Error(`container ${container} of the service not found`);
    return `${new Date().toISOString()} ${container} started\n${new Date().toISOString()} ${container} listening\n`;
  }
  svcDisk = new Map<string, number>();
  svcVolumes = new Map<string, string[]>();
  async engineSvcVolumes(svcSlug: string) { return this.svcVolumes.get(svcSlug) ?? []; }
  svcRoutes = new Map<string, { domains: string[]; middlewares: EngineSpec['middlewares'] }>();
  async engineSvcRoutes(svcSlug: string, domains: string[], middlewares: EngineSpec['middlewares']) { this.svcRoutes.set(svcSlug, { domains, middlewares }); return { applied: true } as EngineRoutesResult; }
  async engineSvcDisk(svcSlug: string) { return this.svcDisk.get(svcSlug) ?? 1; }
  async engineSvcConnect(svcSlug: string, c: SvcConnectionSpec, connect: boolean) {
    // The real agent refuses a site never deployed (no private network); the simulation accepts any site.
    const set = this.svcConnections.get(svcSlug) ?? new Set<string>();
    const key = `${c.envSlug}:${c.container}:${c.alias}`;
    if (connect) set.add(key); else set.delete(key);
    this.svcConnections.set(svcSlug, set);
  }
  // Panel self-update, simulated: each step takes updateStepMs; the version changes once the run succeeds.
  updateStepMs = 1800;
  /** tags: production (release tags); branch: dev-env, every commit. */
  updateChannel: 'tags' | 'branch' = 'tags';
  updateVersion = '1.0.0';
  updateCommit = '5799361';
  updateReleases: NonNullable<PanelUpdateCheck['releases']> = [
    { tag: 'v1.1.0', version: '1.1.0', date: new Date(Date.now() - 3600_000).toISOString(), subject: 'Show the panel version and update it from the interface' },
    { tag: 'v1.0.1', version: '1.0.1', date: new Date(Date.now() - 26 * 3600_000).toISOString(), subject: 'Fix OpenLiteSpeed sites failing to start' },
  ];
  updatePrevious = '';
  updateBehind: PanelUpdateCheck['commits'] = [
    { commit: 'a1b2c3d', subject: 'Show the panel version and update it from the interface', author: 'Henoc Djabia', date: new Date(Date.now() - 3600_000).toISOString() },
    { commit: '9f8e7d6', subject: 'Check domains against public resolvers', author: 'Henoc Djabia', date: new Date(Date.now() - 7200_000).toISOString() },
    { commit: '5c4b3a2', subject: 'Fix OpenLiteSpeed sites failing to start', author: 'Henoc Djabia', date: new Date(Date.now() - 26 * 3600_000).toISOString() },
  ];
  updateFailAt: string | null = null;
  updateRuns: { run: PanelUpdateRun; t0: number; short: Record<string, string>; plan: { key: string; title: string; log: string[] }[] }[] = [];
  private simRun(x: FakeAgent['updateRuns'][number]): PanelUpdateRunDetail {
    const n = Math.floor((Date.now() - x.t0) / this.updateStepMs);
    const failIdx = this.updateFailAt ? x.plan.findIndex((p) => p.key === this.updateFailAt) : -1;
    const last = failIdx >= 0 ? failIdx : x.plan.length - 1;
    const r = x.run; const lines: string[] = [];
    r.steps = x.plan.map((p, i) => {
      const startedAt = Math.floor((x.t0 + i * this.updateStepMs) / 1000);
      if (i > last || i > n) return { key: p.key, title: x.short[p.key] ?? p.title, state: (n > last ? 'skipped' : 'pending') as PanelUpdateStep['state'] };
      lines.push(`\n[${i + 1}] ${p.title}`, ...p.log.slice(0, i < n ? p.log.length : 1));
      const ended = i < n;
      return { key: p.key, title: x.short[p.key] ?? p.title, detail: p.title, startedAt, ...(ended ? { endedAt: startedAt + Math.round(this.updateStepMs / 1000) } : {}),
        state: (ended ? (i === failIdx ? 'failed' : 'done') : 'running') as PanelUpdateStep['state'] };
    });
    if (n > last && r.state === 'running') {
      r.finishedAt = Math.floor((x.t0 + (last + 1) * this.updateStepMs) / 1000);
      if (failIdx >= 0) { r.state = 'failed'; r.exitCode = 1; r.message = r.action === 'domain' ? `https://${r.to} ne répond pas avec un certificat valable. L'ancienne adresse est remise en place, rien n'a changé.` : 'construction impossible : ' + r.from + ' reste en place.'; }
      else {
        r.state = 'succeeded'; r.exitCode = 0;
        if (r.action === 'domain' || r.action === 'domain-forget') r.message = r.action === 'domain' ? `Le panneau répond à https://${r.to}.` : "L'ancienne adresse ne mène plus au panneau.";
        else {
        r.message = r.action === 'update' ? `Mise à jour terminée : ${r.from} → ${r.to}.` : `Retour à ${r.to} terminé.`;
        this.updatePrevious = r.action === 'update' ? r.from : '';
        this.updateVersion = r.to;
        if (r.action === 'update') { this.updateBehind = []; this.updateReleases = []; }
        this.updateCommit = r.action === 'update' ? 'a1b2c3d' : '5799361';
        }
      }
    }
    if (r.state !== 'running') lines.push(r.state === 'succeeded' ? `✓ ${r.message}` : `Erreur : ${r.message}`);
    const log = lines.join('\n') + '\n';
    return { run: structuredClone(r), log, offset: Buffer.byteLength(log), size: Buffer.byteLength(log) };
  }
  async panelUpdateInfo(): Promise<PanelUpdateInfo> {
    const runs = this.updateRuns.map((x) => this.simRun(x).run).reverse();
    return { version: this.updateVersion, previousVersion: this.updatePrevious, rollbackAvailable: !!this.updatePrevious, mode: 'source', image: 'navirack-local',
      source: { dir: '/opt/navirack/src', channel: this.updateChannel, tag: this.updateChannel === 'tags' ? `v${this.updateVersion}` : '', branch: this.updateChannel === 'branch' ? 'dev-env' : '',
        remote: 'https://github.com/embros-inc/navirack-server.git', commit: this.updateCommit,
        subject: 'Rename every remaining gsm name to Navirack', date: new Date(Date.now() - 30 * 3600_000).toISOString() },
      running: runs.find((r) => r.state === 'running') ?? null, runs: runs.slice(0, 10) };
  }
  async panelUpdateCheck(): Promise<PanelUpdateCheck> {
    const cur = this.updateCommit;
    const tags = this.updateChannel === 'tags';
    return { mode: 'source', channel: this.updateChannel, branch: tags ? '' : 'dev-env', releases: tags ? this.updateReleases : [], current: cur,
      latest: tags ? this.updateReleases[0]?.version ?? this.updateVersion : this.updateBehind[0]?.commit ?? cur, behind: this.updateBehind.length, diverged: false,
      commits: this.updateBehind, checkedAt: new Date().toISOString() };
  }
  async panelUpdateStart(action: PanelRunAction, by: string, domain = ''): Promise<PanelUpdateRun> {
    if ((await this.panelUpdateInfo()).running) throw new Error('an update is already running');
    if (action === 'rollback' && !this.updatePrevious) throw new Error('no update to undo');
    if (action === 'domain' || action === 'domain-forget') return this.startAddressRun(action, by, domain);
    const to = action === 'rollback' ? this.updatePrevious : this.updateChannel === 'tags' ? this.updateReleases[0]?.version ?? this.updateVersion : `src-${this.updateBehind[0]?.commit ?? 'unchanged'}`;
    const short: Record<string, string> = { fetch: 'Récupération des sources', build: 'Construction de la nouvelle image', wait: 'Attente des opérations en cours', backup: 'Sauvegarde de la base du panneau', install: 'Installation des fichiers de la nouvelle version', restart: 'Redémarrage du panneau', verify: 'Vérification que le panneau répond', agent: "Mise à jour de l'agent serveur", revert: 'Retour à la version précédente' };
    const plan = action === 'update' ? [
      this.updateChannel === 'tags'
        ? { key: 'fetch', title: 'Récupération des versions publiées (tags) de /opt/navirack/src', log: ['From https://github.com/embros-inc/navirack-server', ` * [new tag] v${to} -> v${to}`, `    Version publiée la plus récente : v${to}`] }
        : { key: 'fetch', title: 'Récupération des sources (/opt/navirack/src, branche dev-env)', log: ['From https://github.com/embros-inc/navirack-server', ` * branch dev-env -> FETCH_HEAD`, `Fast-forward`] },
      { key: 'build', title: `Construction de l'image navirack-local:${to} (quelques minutes)`, log: ['#5 [deps 1/4] RUN npm ci', '#9 [build 3/4] RUN npm run build', '#14 exporting to image', '    Construction : fait en 2 min 41 s.'] },
      { key: 'wait', title: 'Attente des opérations en cours (déploiements, sauvegardes)', log: [] },
      { key: 'backup', title: 'Sauvegarde de la base avant mise à jour', log: [`✓ Sauvegarde d'avant mise à jour : /var/lib/navirack/backups/pre-update/navirack-${this.updateVersion}.sql.gz`] },
      { key: 'install', title: 'Installation des fichiers de la nouvelle version', log: [] },
      { key: 'restart', title: `Redémarrage du panneau en ${to}`, log: [' Container navirack-panel-1  Recreate', ' Container navirack-panel-1  Started', '    Démarrage des conteneurs : fait en 6 s.'] },
      { key: 'verify', title: "Vérification que le panneau répond (jusqu'à 2 min)", log: [`    Le panneau répond : {"ok":true,"version":"${to}"}`] },
      { key: 'agent', title: "Mise à jour de l'agent serveur", log: ['✓ Agent serveur mis à jour (0.1.0).'] },
    ] : [
      { key: 'backup', title: 'Sauvegarde des données actuelles du panneau', log: ['✓ Sauvegarde : /var/lib/navirack/backups/navirack-now.sql.gz'] },
      { key: 'wait', title: 'Attente des opérations en cours (déploiements, sauvegardes)', log: [] },
      { key: 'revert', title: `Retour à ${to} et restauration des données d'avant la mise à jour`, log: [' Container navirack-panel-1  Started'] },
      { key: 'verify', title: 'Vérification que le panneau répond', log: [`    Le panneau répond : {"ok":true,"version":"${to}"}`] },
      { key: 'agent', title: "Mise à jour de l'agent serveur", log: [] },
    ];
    const t0 = Date.now(); const id = new Date(t0).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + (this.updateRuns.length ? `-${this.updateRuns.length + 1}` : '');
    const run: PanelUpdateRun = { id, action, by, startedAt: Math.floor(t0 / 1000), from: this.updateVersion, to, state: 'running', message: '', steps: [] };
    this.updateRuns.push({ run, t0, plan, short });
    return this.simRun(this.updateRuns[this.updateRuns.length - 1]).run;
  }
  /** Simulated `navirack domain`: same steps, nothing changes. */
  private startAddressRun(action: 'domain' | 'domain-forget', by: string, domain: string) {
    const t0 = Date.now(); const id = `${new Date(t0).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}${this.updateRuns.length ? `-${this.updateRuns.length + 1}` : ''}`;
    const wait = { key: 'wait', title: 'Attente des opérations en cours (déploiements, sauvegardes)', log: [] };
    const plan = action === 'domain' ? [wait,
      { key: 'restart', title: `Réglage de ${domain} et redémarrage du panneau`, log: [' Container navirack-panel-1  Started'] },
      { key: 'verify', title: `Vérification de https://${domain} (le certificat peut prendre 2 min)`, log: [] },
    ] : [wait, { key: 'restart', title: `Retrait de ${domain} et redémarrage du panneau`, log: [' Container navirack-panel-1  Started'] }];
    const short = { wait: 'Attente des opérations en cours', restart: 'Redémarrage du panneau', verify: 'Vérification de la nouvelle adresse (certificat HTTPS)' };
    const run: PanelUpdateRun = { id, action, by, startedAt: Math.floor(t0 / 1000), from: '', to: action === 'domain' ? domain : '', state: 'running', message: '', steps: [] };
    this.updateRuns.push({ run, t0, plan, short });
    return this.simRun(this.updateRuns[this.updateRuns.length - 1]).run;
  }
  async panelUpdateRun(id: string, offset: number): Promise<PanelUpdateRunDetail> {
    const x = this.updateRuns.find((r) => r.run.id === id);
    if (!x) throw new Error(`run ${id} not found`);
    const d = this.simRun(x);
    const buf = Buffer.from(d.log);
    const from = offset >= 0 && offset <= buf.length ? offset : 0;
    return { ...d, log: buf.subarray(from).toString() };
  }

  /** Database managers: no Docker here. Tests (and development, NAVIRACK_DEMO_DBTOOLS="adminer=127.0.0.1:8080,…")
   *  point a tool at a server of their own. */
  dbTools = new Map<string, { host: string; port: number }>(
    (process.env.NAVIRACK_DEMO_DBTOOLS ?? '').split(',').map((x) => x.trim().split('=')).filter((x) => x.length === 2 && x[1].includes(':'))
      .map(([k, v]) => [k, { host: v.slice(0, v.lastIndexOf(':')), port: Number(v.slice(v.lastIndexOf(':') + 1)) }]));
  /** "tool" or "tool:instance" → its key. */
  dbToolRunning = new Map<string, string>();
  dbToolPulled = new Set<string>();
  async dbToolStart(tool: string, instance: string, key: string) {
    const target = this.dbTools.get(tool);
    if (!target) throw new Error(t('Database managers need Docker on the server (not available in demo mode)'));
    const name = instance ? `${tool}:${instance}` : tool;
    const started = this.dbToolRunning.get(name) !== key;
    this.dbToolRunning.set(name, key);
    return { ...target, started };
  }
  async dbToolStop(tool: string, instance: string) { this.dbToolRunning.delete(instance ? `${tool}:${instance}` : tool); }
  dbToolPullError: string | null = null;
  async dbToolPull(tool: string) { if (this.dbToolPullError) throw new Error(this.dbToolPullError); this.dbToolPulled.add(tool); }
  async dbToolRemove(tool: string) { for (const k of [...this.dbToolRunning.keys()]) if (k.split(':')[0] === tool) this.dbToolRunning.delete(k); this.dbToolPulled.delete(tool); }
  capacity = new FakeCapacity();
  async capacityStatus() { return this.capacity.status(); }
  async capacityApply(settings: CapacitySettings) { return this.capacity.apply(settings); }
  firewall = new FakeFirewall();
  async firewallStatus() { return this.firewall.status(); }
  async firewallApply(config: FirewallConfig, callerIp: string, timeoutS: number) { return this.firewall.apply(config, callerIp, timeoutS); }
  async firewallConfirm(token: string) { this.firewall.confirm(token); }
  async firewallRollback() { this.firewall.rollback(); }

  async engineInfo(): Promise<EngineInfo> {
    return { docker: 'simulation', proxyMode: 'navirack', proxyRunning: true, edgeNetwork: 'navirack-edge', builder: '', sites: [...this.engine.values()].filter((c) => c.state === 'running').length };
  }

  volumes = new Map<string, MemoryVolume>();
  vol(env: string) { let v = this.volumes.get(env); if (!v) this.volumes.set(env, (v = new MemoryVolume())); return v; }
  private entry(p: string, n: { type: 'file' | 'dir'; data: Buffer; mtime: Date }): FileEntry {
    return { name: baseOf(p) || '/', type: n.type, size: n.data.length, mtime: n.mtime.toISOString() };
  }
  async fsStat(env: string, p: string) { if (this.lost.has(env)) throw new Error(`volume of ${env} not found`); const n = this.vol(env).get(p); return n ? this.entry(p, n) : null; }
  async fsList(env: string, p: string) {
    const v = this.vol(env); const n = v.get(p);
    if (!n) throw enoent(p);
    if (n.type !== 'dir') throw new Error(t('{p} is not a folder', { p }));
    return v.children(p).map((c) => this.entry(c, v.get(c)!));
  }
  async fsRead(env: string, p: string) {
    const n = this.vol(env).get(p);
    if (!n) throw enoent(p);
    if (n.type !== 'file') throw new Error(t('{p} is a folder', { p }));
    return n.data;
  }
  async fsReadStream(env: string, p: string) { return Readable.from([await this.fsRead(env, p)]); }
  async fsWrite(env: string, p: string, data: Buffer) { this.vol(env).write(p, data); }
  async fsWriteFile(env: string, p: string, file: SpooledFile) { return this.fsWrite(env, p, await file.read()); }
  async fsMkdir(env: string, p: string) {
    const v = this.vol(env);
    if (v.get(p)) throw new Error(t('{p} already exists', { p }));
    if (v.get(parentOf(p))?.type !== 'dir') throw enoent(parentOf(p));
    v.mkdirp(p);
  }
  async fsRename(env: string, from: string, to: string) {
    const v = this.vol(env);
    if (!v.get(from)) throw enoent(from);
    if (v.get(to)) throw new Error(t('{to} already exists', { to }));
    if (v.get(parentOf(to))?.type !== 'dir') throw enoent(parentOf(to));
    if (to.startsWith(`${from}/`)) throw new Error(t('cannot move a folder into itself'));
    for (const k of v.subtree(from)) { const n = v.nodes.get(k)!; v.nodes.delete(k); v.nodes.set(to + k.slice(from.length), n); }
  }
  async fsDelete(env: string, p: string) {
    const v = this.vol(env);
    if (!v.get(p)) throw enoent(p);
    for (const k of v.subtree(p)) v.nodes.delete(k);
  }
}

/** Demo SSH traffic: a few brute-force attempts and the administrator's own logins. */
function demoAuth(since: Date): HostAuthEvent[] {
  const now = Date.now(), out: HostAuthEvent[] = [];
  const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
  for (let i = 0; i < 6; i++) out.push({ at: at(50 - i * 7), kind: 'failure', user: 'root', ip: '203.0.113.45' });
  out.push({ at: at(31), kind: 'invalid_user', user: 'oracle', ip: '198.51.100.7' }, { at: at(30), kind: 'invalid_user', user: 'test', ip: '198.51.100.7' });
  out.push({ at: at(12), kind: 'success', user: 'deploy', ip: '41.202.219.10', method: 'publickey' });
  return out.filter((e) => new Date(e.at) > since);
}
