/**
 * Address a site uses to reach its database (DB_HOST). High-availability groundwork, see docs/adr/0002.
 *
 * Every agent now also gives the shared MariaDB a stable name on each environment's private network
 * (STABLE_DATABASE_HOST). Later that name can point to a proxy that follows the primary database, and the site
 * keeps the same DB_HOST. Step 1 (this release): sites use the container name, because a remote agent not yet
 * updated does not set the stable name. Step 2: once every agent sets it, newDatabaseHost() returns the stable
 * name and existing sites move at their next deployment.
 */
export const LEGACY_DATABASE_HOST = 'mariadb';
/**
 * The container name of the shared MariaDB, on every server. Never "mariadb" alone for a new site: next to Coolify the
 * sites also join its "coolify" network, where a service of that name would answer instead.
 */
export const SHARED_DATABASE_HOST = 'navirack-mariadb';
export const STABLE_DATABASE_HOST = 'db.svc.internal';

/** DB_HOST given to a new environment's database. */
export function newDatabaseHost(): string {
  return SHARED_DATABASE_HOST;
}

/** DB_HOST an environment uses today: its own system variable, else the former shared address. */
export function databaseHostOf(env: { env_vars?: Record<string, unknown> | null }): string {
  const v = env.env_vars?.DB_HOST;
  return typeof v === 'string' && v ? v : LEGACY_DATABASE_HOST;
}
