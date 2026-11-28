/**
 * Server agent: actions that run on the hosting server itself (backups with restic, database
 * provisioning on the shared MariaDB, WP-CLI, malware scans). v1 runs over SSH, v2 is a pull-based
 * Go agent (see conception/architecture §3.10). Only the fake implementation exists in this build;
 * the real one is part of the P-1 technical proofs.
 */
export interface WpComponent { type: 'core' | 'plugin' | 'theme'; slug: string; version: string; active: boolean; premium?: boolean }
export interface Detection { path: string; signature: string; sha256: string }

export interface Agent {
  readonly name: string;
  createDatabase(name: string, user: string, password: string): Promise<void>;
  dropDatabase(name: string, user: string): Promise<void>;
  backup(envSlug: string, dbName: string | null): Promise<{ snapshotRef: string; sizeBytes: number }>;
  restore(envSlug: string, snapshotRef: string, dbName: string | null): Promise<void>;
  /** `wp core version`, `wp plugin list`, `wp theme list` in a tool container on the environment volume. */
  wpInventory(envSlug: string): Promise<WpComponent[]>;
  /** `wp plugin|theme update <slug> --version=<v>` (or `install --force` for a same-version reinstall). */
  wpUpdate(envSlug: string, type: WpComponent['type'], slug: string, version: string): Promise<void>;
  /** `wp core verify-checksums` then `wp core download --force --skip-content --version=<current>`. */
  wpRepairCore(envSlug: string): Promise<void>;
  /** ClamAV + Linux Malware Detect + YARA rules on the volume (read-only). */
  scanMalware(envSlug: string): Promise<Detection[]>;
  /** Moves a file out of the served tree into encrypted quarantine storage; returns its storage reference. */
  quarantine(envSlug: string, path: string): Promise<string>;
  restoreQuarantined(envSlug: string, storageRef: string, path: string): Promise<void>;
  healthCheck(envSlug: string): Promise<boolean>;
}

export class FakeAgent implements Agent {
  readonly name = 'fake';
  databases = new Set<string>();
  snapshots = new Map<string, string>();
  failNextBackup = false;
  failHealth = false;
  inventory = new Map<string, WpComponent[]>();
  infections = new Map<string, Detection[]>();
  quarantined = new Map<string, { env: string; path: string }>();
  updates: { env: string; slug: string; version: string }[] = [];

  async createDatabase(name: string) { this.databases.add(name); }
  async dropDatabase(name: string) { this.databases.delete(name); }
  async backup(envSlug: string) {
    if (this.failNextBackup) { this.failNextBackup = false; throw new Error('dépôt de sauvegarde injoignable'); }
    const ref = `snap-${envSlug}-${Date.now().toString(36)}-${this.snapshots.size}`;
    this.snapshots.set(ref, envSlug);
    return { snapshotRef: ref, sizeBytes: 50_000_000 + this.snapshots.size * 1024 };
  }
  async restore(envSlug: string, snapshotRef: string) {
    if (this.snapshots.get(snapshotRef) !== envSlug) throw new Error('instantané introuvable pour cet environnement');
  }
  async wpInventory(envSlug: string) { return this.inventory.get(envSlug) ?? []; }
  async wpUpdate(envSlug: string, type: WpComponent['type'], slug: string, version: string) {
    this.updates.push({ env: envSlug, slug, version });
    if (this.failHealth) return;
    const inv = this.inventory.get(envSlug) ?? [];
    const c = inv.find((x) => x.type === type && x.slug === slug);
    if (c) c.version = version;
    this.infections.set(envSlug, (this.infections.get(envSlug) ?? []).filter((d) => !d.path.includes(`/${slug}/`)));
  }
  async wpRepairCore(envSlug: string) {
    this.infections.set(envSlug, (this.infections.get(envSlug) ?? []).filter((d) => !/^(wp-admin|wp-includes)\//.test(d.path)));
  }
  async scanMalware(envSlug: string) { return this.infections.get(envSlug) ?? []; }
  async quarantine(envSlug: string, path: string) {
    const ref = `q-${this.quarantined.size + 1}`;
    this.quarantined.set(ref, { env: envSlug, path });
    this.infections.set(envSlug, (this.infections.get(envSlug) ?? []).filter((d) => d.path !== path));
    return ref;
  }
  async restoreQuarantined(envSlug: string, storageRef: string) {
    const q = this.quarantined.get(storageRef);
    if (!q || q.env !== envSlug) throw new Error('élément de quarantaine introuvable');
    this.quarantined.delete(storageRef);
  }
  async healthCheck() { return !this.failHealth; }
}
