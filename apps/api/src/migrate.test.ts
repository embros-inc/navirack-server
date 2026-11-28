import { describe, expect, it } from 'vitest';
import { DowngradeError, migrate, openDb, SCHEMA_VERSION } from './db/index.js';

describe('migrations et reprise', () => {
  it('crée, rejoue sans effet, reprend une base sans version (ancienne installation)', async () => {
    const db = await openDb('pglite:memory');
    expect(await migrate(db)).toEqual({ from: null, to: SCHEMA_VERSION });
    expect(await migrate(db)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    await db.query(`DELETE FROM gsm_meta`); // as written by a build from before versioning
    expect(await migrate(db)).toEqual({ from: 3, to: SCHEMA_VERSION });
    await db.close();
  });

  it('refuse de démarrer une version plus ancienne sur des données plus récentes', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    await db.query(`UPDATE gsm_meta SET value=$1 WHERE key='schema_version'`, [String(SCHEMA_VERSION + 1)]);
    await expect(migrate(db)).rejects.toBeInstanceOf(DowngradeError);
    process.env.GSM_ALLOW_DOWNGRADE = '1';
    await expect(migrate(db)).resolves.toEqual({ from: SCHEMA_VERSION + 1, to: SCHEMA_VERSION + 1 });
    delete process.env.GSM_ALLOW_DOWNGRADE;
    await db.close();
  });
});
