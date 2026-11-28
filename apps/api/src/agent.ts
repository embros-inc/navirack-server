/**
 * Server agent: actions that run on the hosting server itself (backups with restic, database
 * provisioning on the shared MariaDB, scans). v1 runs over SSH, v2 is a pull-based Go agent
 * (see conception/architecture §3.10). Only the fake implementation exists in this MVP build;
 * the real one is part of the P-1 technical proofs.
 */
export interface Agent {
  readonly name: string;
  createDatabase(name: string, user: string, password: string): Promise<void>;
  dropDatabase(name: string, user: string): Promise<void>;
  backup(envSlug: string, dbName: string | null): Promise<{ snapshotRef: string; sizeBytes: number }>;
  restore(envSlug: string, snapshotRef: string, dbName: string | null): Promise<void>;
}

export class FakeAgent implements Agent {
  readonly name = 'fake';
  databases = new Set<string>();
  snapshots = new Map<string, string>();
  failNextBackup = false;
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
}
