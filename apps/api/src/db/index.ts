import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';
import { t } from '../lib/i18n.js';

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const here = dirname(fileURLToPath(import.meta.url));

export function schemaSql(): string {
  // schema.sql lives next to this file in src/, and is copied next to dist/db by the build script.
  for (const p of [join(here, 'schema.sql'), join(here, '../../src/db/schema.sql')]) {
    try { return readFileSync(p, 'utf8'); } catch { /* try next */ }
  }
  throw new Error('schema.sql not found');
}

/** PostgreSQL in production; embedded PGlite (in-memory or on-disk) for development and tests. */
export async function openDb(url: string): Promise<Db> {
  if (url.startsWith('pglite:')) {
    // Loaded only in dev/tests: production with PostgreSQL never pays for the embedded engine.
    const { PGlite } = await import('@electric-sql/pglite');
    const path = url.slice('pglite:'.length);
    if (path !== 'memory') mkdirSync(resolve(path), { recursive: true });
    const lite = new PGlite(path === 'memory' ? undefined : path);
    await lite.waitReady;
    let chain: Promise<unknown> = Promise.resolve();
    // PGlite is single-connection: serialize transactions so they never interleave.
    const serialize = <T>(fn: () => Promise<T>) => {
      const run = chain.then(fn, fn);
      chain = run.catch(() => undefined);
      return run;
    };
    return {
      query: (sql, params) => lite.query(sql, params as any[]) as any,
      tx: (fn) => serialize(() => lite.transaction((t) => fn({ query: (s, p) => t.query(s, p as any[]) as any }))),
      close: () => lite.close(),
    };
  }
  // Small pool, idle connections closed after 10 s: each PostgreSQL connection is a process with its own memory.
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.DB_POOL_MAX ?? 4), idleTimeoutMillis: 10_000, application_name: 'navirack' } as pg.PoolConfig);
  return {
    query: (sql, params) => pool.query(sql, params as any[]) as any,
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn({ query: (s, p) => c.query(s, p as any[]) as any });
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
    },
    close: () => pool.end(),
  };
}

/**
 * Schema version of this build. Bump it whenever schema.sql changes. Migrations are idempotent and only add
 * (CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS), so any older database is brought forward on start.
 */
export const SCHEMA_VERSION = 76;
export const APP_VERSION = process.env.NAVIRACK_VERSION ?? '1.0.0';

export class DowngradeError extends Error {}

export async function migrate(db: Db): Promise<{ from: number | null; to: number }> {
  // v33: the metadata table had the product's former name (gsm_meta) before the rename to Navirack.
  if ((await db.query(`SELECT to_regclass('public.gsm_meta') IS NOT NULL AND to_regclass('public.navirack_meta') IS NULL AS t`)).rows[0].t) {
    await db.query(`ALTER TABLE gsm_meta RENAME TO navirack_meta`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS navirack_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const row = (await db.query(`SELECT value FROM navirack_meta WHERE key='schema_version'`)).rows[0];
  const hasData = (await db.query(`SELECT to_regclass('public.users') IS NOT NULL AS t`)).rows[0].t;
  // Databases created before versioning existed are schema 3.
  const from = row ? Number(row.value) : hasData ? 3 : null;
  if (from !== null && from > SCHEMA_VERSION && process.env.NAVIRACK_ALLOW_DOWNGRADE !== '1') {
    throw new DowngradeError(t('The data was created by a newer version (schema {from}) than this one (schema {SCHEMA_VERSION}).', { from, SCHEMA_VERSION })
      + t('Install a version at least as recent, or restore a compatible backup.'));
  }
  // Server alerts got their own notification family together with notification_prefs.in_app: that column tells if it is
  // done (the 1.x line brought it with its schema 37, so the version alone does not say).
  const familiesSplit = (await db.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='notification_prefs' AND column_name='in_app') AS t`)).rows[0].t;
  const accountsKnown = (await db.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='service_instances' AND column_name='shared_clients') AS t`)).rows[0].t;
  const hadServices = (await db.query(`SELECT to_regclass('public.service_instances') IS NOT NULL AS t`)).rows[0].t;
  // Same for the grants of the database managers: the 1.x line brought them with its schema 42.
  const grantsKnown = (await db.query(`SELECT to_regclass('public.db_tool_grants') IS NOT NULL AS t`)).rows[0].t;
  // Automatic bans arrive with this version: on a server already in use, those that also cut the sites wait for the team.
  const bansKnown = (await db.query(`SELECT to_regclass('public.ip_bans') IS NOT NULL AS t`)).rows[0].t;
  // What this database still needs is written down before anything changes: the statements below commit one by one, so after
  // an interruption the tables would be there and these one-time steps would look done. It is erased once they are.
  const noted = from === null ? null : await pendingSteps(db);
  const due = (step: string, now: boolean) => from !== null && (now || !!noted?.includes(step));
  const steps = Object.entries({
    services: due('services', !hadServices), accounts: due('accounts', hadServices && !accountsKnown),
    families: due('families', !familiesSplit), grants: due('grants', !grantsKnown),
    bans: due('bans', !bansKnown),
  }).filter(([, d]) => d).map(([k]) => k);
  if (steps.length) {
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ('migration_pending', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify(steps)]);
  }
  const sql = schemaSql()
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n');
  // One statement per query() call keeps both drivers on the same path.
  for (const stmt of sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) {
    await db.query(stmt);
  }
  // v32: existing plans do not include AI agents until the team turns the option on (once, on upgrade).
  if (from !== null && from < 32) {
    await db.query(`UPDATE plans SET disabled_features = array_append(disabled_features, 'ai_agents') WHERE NOT ('ai_agents' = ANY(disabled_features))`);
  }
  // Services arrive with this version: the customers of existing plans get them once the team turns the option on.
  if (steps.includes('services')) {
    await db.query(`UPDATE plans SET disabled_features = array_append(disabled_features, 'services') WHERE NOT ('services' = ANY(disabled_features))`);
  }
  // v72: a service of the whole server was open to every customer. The accounts whose sites use it keep it; the others are chosen
  // by the team. Its address is the one its containers answer on.
  if (steps.includes('accounts')) {
    await db.query(`UPDATE service_instances i SET held_domains=array_remove(ARRAY[i.domain], NULL), shared_clients = CASE WHEN i.scope='server' THEN ARRAY(
      SELECT DISTINCT s.client_id FROM service_connections c JOIN environments e ON e.id=c.environment_id JOIN sites s ON s.id=e.site_id WHERE c.instance_id=i.id ORDER BY 1) ELSE '{}' END`);
  }
  // v59: server alerts left the "operations" family for their own: who had turned operations off keeps both off.
  if (steps.includes('families')) {
    await db.query(`INSERT INTO notification_prefs (user_id, family, email) SELECT user_id, 'server', email FROM notification_prefs WHERE family='operations' ON CONFLICT DO NOTHING`);
  }
  // The sites' mail gateway listens without TLS on the sites' private network: SMTP_SECURE "tls" made SMTP plugins
  // ask for STARTTLS, which it does not offer. Idempotent, so no schema version is needed.
  if (from !== null) {
    await db.query(`UPDATE environments SET env_vars = jsonb_set(env_vars, '{SMTP_SECURE}', '"none"') WHERE env_vars->>'SMTP_SECURE' = 'tls'`);
  }
  // An installed database manager used to be offered to every site. Only the sites where it was really opened keep it.
  if (steps.includes('grants')) await keepUsedDbTools(db);
  // An address banned there reaches none of the sites either: a load balancer or a CDN in front of them, an office.
  if (steps.includes('bans')) {
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ('ip-bans', $1) ON CONFLICT DO NOTHING`, [JSON.stringify({ wordpress: { on: false }, 'host-ssh': { on: false } })]);
  }
  // Pasted certificates marked otherwise while the panel was back on 1.2.0 or older (pasted_certs in deploy/navirack).
  await db.query(`UPDATE environment_certs SET kind='manual', provider_ref=NULL WHERE kind='cloudflare_origin' AND provider_ref='pasted'`);
  const to = Math.max(from ?? 0, SCHEMA_VERSION);
  for (const [k, v] of [['schema_version', String(to)], ['app_version', APP_VERSION]]) {
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [k, v]);
  }
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ('installed_at', now()::text) ON CONFLICT DO NOTHING`);
  await db.query(`DELETE FROM navirack_meta WHERE key='migration_pending'`);
  return { from, to };
}

/** The one-time steps an interrupted migration had not finished. */
async function pendingSteps(db: Db): Promise<string[]> {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key='migration_pending'`)).rows[0]?.value;
  try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}

/** A site keeps the manager opened there; its customer too when someone of the customer opened it. */
async function keepUsedDbTools(db: Db) {
  const raw = (await db.query(`SELECT value FROM navirack_meta WHERE key='db_tools'`)).rows[0]?.value;
  let enabled: string[] = [];
  try { enabled = raw ? JSON.parse(raw).enabled ?? [] : []; } catch { /* unreadable setting: nothing was offered */ }
  if (!enabled.length) return;
  await db.query(
    `INSERT INTO db_tool_grants (tool, scope, site_id, client_access)
       SELECT o.tool, 'site', o.site_id, bool_or(o.client) FROM (
         SELECT a.details->>'tool' AS tool, e.site_id, COALESCE(u.role = 'client' AND a.impersonator_id IS NULL, FALSE) AS client
           FROM audit_events a JOIN environments e ON e.id=a.environment_id LEFT JOIN users u ON u.id=a.actor_id
          WHERE a.action='database.manager_opened') o
        WHERE o.tool = ANY($1::text[]) GROUP BY o.tool, o.site_id
     ON CONFLICT DO NOTHING`, [enabled]);
}
