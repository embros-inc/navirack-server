import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';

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
  const pool = new pg.Pool({ connectionString: url, max: 10 });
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

export async function migrate(db: Db): Promise<void> {
  const sql = schemaSql()
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n');
  // One statement per query() call keeps both drivers on the same path.
  for (const stmt of sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) {
    await db.query(stmt);
  }
}
