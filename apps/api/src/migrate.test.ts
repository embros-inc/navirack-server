import { describe, expect, it } from 'vitest';
import { DowngradeError, migrate, openDb, SCHEMA_VERSION } from './db/index.js';

describe('migrations and recovery', () => {
  it('creates, replays with no effect, picks up an unversioned database (old install)', async () => {
    const db = await openDb('pglite:memory');
    expect(await migrate(db)).toEqual({ from: null, to: SCHEMA_VERSION });
    expect(await migrate(db)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    await db.query(`DELETE FROM navirack_meta`); // as written by a build from before versioning
    expect(await migrate(db)).toEqual({ from: 3, to: SCHEMA_VERSION });
    await db.close();
  });

  it('refuses to start an older version on newer data', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    await db.query(`UPDATE navirack_meta SET value=$1 WHERE key='schema_version'`, [String(SCHEMA_VERSION + 1)]);
    await expect(migrate(db)).rejects.toBeInstanceOf(DowngradeError);
    process.env.NAVIRACK_ALLOW_DOWNGRADE = '1';
    await expect(migrate(db)).resolves.toEqual({ from: SCHEMA_VERSION + 1, to: SCHEMA_VERSION + 1 });
    delete process.env.NAVIRACK_ALLOW_DOWNGRADE;
    await db.close();
  });

  it('moves the private module settings from the old "hebergeurs" id to "hosting"', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    await db.query(`INSERT INTO navirack_meta (key, value) VALUES ('ext:hebergeurs:schema_version', '2'), ('ext:hebergeurs:brand', '"x"')`);
    await migrate(db);
    const keys = (await db.query(`SELECT key, value FROM navirack_meta WHERE key LIKE 'ext:%' ORDER BY key`)).rows;
    expect(keys).toEqual([{ key: 'ext:hosting:brand', value: '"x"' }, { key: 'ext:hosting:schema_version', value: '2' }]);
    await db.close();
  });
});
