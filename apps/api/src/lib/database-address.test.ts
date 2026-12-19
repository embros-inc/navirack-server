import { describe, expect, it } from 'vitest';
import { databaseHostOf, LEGACY_DATABASE_HOST, newDatabaseHost, STABLE_DATABASE_HOST } from './database-address.js';

describe('database address (high-availability groundwork, step 1)', () => {
  it('new sites keep the former address until every agent sets the stable name', () => {
    expect(newDatabaseHost()).toBe(LEGACY_DATABASE_HOST);
    expect(STABLE_DATABASE_HOST).toBe('db.svc.internal'); // must match databaseAlias in agent/engine.go
  });
  it('an environment keeps the address it was given', () => {
    expect(databaseHostOf({ env_vars: { DB_HOST: 'db.svc.internal' } })).toBe('db.svc.internal');
    expect(databaseHostOf({ env_vars: { DB_HOST: '' } })).toBe('mariadb');
    expect(databaseHostOf({ env_vars: null })).toBe('mariadb');
    expect(databaseHostOf({})).toBe('mariadb');
  });
});
