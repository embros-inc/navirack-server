/**
 * Maintenance commands run inside the panel container by the `gsm` script (no HTTP session needed):
 *   node dist/cli.js platform-backup [--wait]     queue a platform-wide backup (the running panel's worker executes it)
 *   node dist/cli.js restore-platform-sites       restore every site of the latest complete platform backup
 * Output: one JSON line, exit code 0 on success.
 */
import type { Db } from './db/index.js';

export async function platformBackup(db: Db, note = 'Commande gsm backup --all') {
  if ((await db.query(`SELECT 1 FROM platform_backups WHERE status IN ('queued','running')`)).rows.length) throw new Error('une sauvegarde globale est déjà en cours');
  const target = (await db.query(`SELECT id FROM backup_targets WHERE is_default`)).rows[0]?.id ?? null;
  const p = (await db.query(`INSERT INTO platform_backups (note, target_id) VALUES ($1,$2) RETURNING id`, [note, target])).rows[0];
  await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES (NULL,'platform-backup',$1)`, [JSON.stringify({ platformBackupId: p.id })]);
  return p.id as number;
}

export async function restorePlatformSites(db: Db) {
  const p = (await db.query(`SELECT id FROM platform_backups WHERE status IN ('succeeded','partial') ORDER BY id DESC LIMIT 1`)).rows[0];
  if (!p) throw new Error('aucune sauvegarde globale terminée');
  const items = (await db.query(`SELECT b.id, b.environment_id FROM backups b WHERE b.platform_backup_id=$1 AND b.status='succeeded'`, [p.id])).rows;
  const pr = (await db.query(`INSERT INTO platform_restores (platform_backup_id) VALUES ($1) RETURNING id`, [p.id])).rows[0];
  for (const it of items) {
    await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES ($1,'restore',$2)`, [it.environment_id, JSON.stringify({ backupId: it.id, platformRestoreId: pr.id })]);
  }
  return { platformBackupId: p.id as number, platformRestoreId: pr.id as number, sites: items.length };
}

if (process.argv[1]?.endsWith('cli.js') || process.argv[1]?.endsWith('cli.ts')) {
  const { loadConfig } = await import('./lib/core.js');
  const { openDb, migrate } = await import('./db/index.js');
  const db = await openDb(loadConfig().databaseUrl);
  const [cmd, ...args] = process.argv.slice(2);
  try {
    await migrate(db);
    if (cmd === 'platform-backup') {
      const id = await platformBackup(db);
      let status = 'queued';
      if (args.includes('--wait')) {
        for (let i = 0; i < 7200 && ['queued', 'running'].includes(status); i++) {
          await new Promise((r) => setTimeout(r, 2000));
          status = (await db.query(`SELECT status FROM platform_backups WHERE id=$1`, [id])).rows[0].status;
        }
      }
      console.log(JSON.stringify({ ok: !['failed'].includes(status), id, status }));
      process.exitCode = status === 'failed' ? 1 : 0;
    } else if (cmd === 'restore-platform-sites') {
      console.log(JSON.stringify({ ok: true, ...(await restorePlatformSites(db)) }));
    } else {
      console.error('commandes : platform-backup [--wait] | restore-platform-sites');
      process.exitCode = 2;
    }
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: (e as Error).message }));
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
