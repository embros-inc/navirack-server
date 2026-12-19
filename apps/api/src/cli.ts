/**
 * Maintenance commands run inside the panel container by the `navirack` command (no HTTP session needed):
 *   node dist/cli.js platform-backup [--wait]     queue a platform-wide backup (the running panel's worker executes it)
 *   node dist/cli.js restore-platform-sites       restore every site of the latest complete platform backup
 *   node dist/cli.js licence-install < file       verify and store a module licence read on stdin (never an argument)
 *   node dist/cli.js licence-status               state of the installed licence
 *   node dist/cli.js password-link <e-mail> [--hours N]  one-time link for this user to choose a password (default 24 h)
 * Output: one JSON line, exit code 0 on success.
 */
import './lib/legacy-env.js';
import type { Db } from './db/index.js';
import { t } from './lib/i18n.js';

export async function platformBackup(db: Db, note = 'Commande navirack backup --all') {
  if ((await db.query(`SELECT 1 FROM platform_backups WHERE status IN ('queued','running')`)).rows.length) throw new Error(t('a platform backup is already running'));
  const target = (await db.query(`SELECT id FROM backup_targets WHERE is_default`)).rows[0]?.id ?? null;
  const p = (await db.query(`INSERT INTO platform_backups (note, target_id) VALUES ($1,$2) RETURNING id`, [note, target])).rows[0];
  await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES (NULL,'platform-backup',$1)`, [JSON.stringify({ platformBackupId: p.id })]);
  return p.id as number;
}

/**
 * After the panel was put back on a new server: restores each site from its newest successful backup that lived off
 * the lost server (an S3-like destination), or else from the latest complete platform backup. The nightly backups of
 * the panel alone hold no site: they are never the set that is restored.
 */
export async function restorePlatformSites(db: Db) {
  const p = (await db.query(`SELECT id FROM platform_backups WHERE status IN ('succeeded','partial') AND scope='all' ORDER BY id DESC LIMIT 1`)).rows[0];
  const items = (await db.query(
    `SELECT DISTINCT ON (b.environment_id) b.id, b.environment_id FROM backups b
       JOIN environments e ON e.id=b.environment_id LEFT JOIN backup_targets t ON t.id=b.target_id
      WHERE b.status='succeeded' AND (b.platform_backup_id = $1 OR (t.id IS NOT NULL AND t.provider <> 'local'))
      ORDER BY b.environment_id, b.id DESC`, [p?.id ?? 0])).rows;
  if (!p && !items.length) throw new Error(t('no finished platform backup'));
  const pr = (await db.query(`INSERT INTO platform_restores (platform_backup_id) VALUES ($1) RETURNING id`, [p?.id ?? null])).rows[0];
  for (const it of items) {
    await db.query(`INSERT INTO operations (environment_id, kind, payload) VALUES ($1,'restore',$2)`, [it.environment_id, JSON.stringify({ backupId: it.id, platformRestoreId: pr.id })]);
  }
  return { platformBackupId: (p?.id ?? null) as number | null, platformRestoreId: pr.id as number, sites: items.length };
}

async function readStdin(max = 16 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of process.stdin) { n += (c as Buffer).length; if (n > max) throw new Error(t('licence file too large')); chunks.push(c as Buffer); }
  return Buffer.concat(chunks).toString('utf8');
}

const licenceSummary = (s: import('./extensions/licence.js').LicenceStatus) => ({
  state: s.state, message: s.message, error: s.error ?? null, servers_used: s.servers_used, grace_until: s.grace_until,
  licence: s.licence ? { id: s.licence.id, licensee: s.licence.licensee, edition: s.licence.edition, max_servers: s.licence.max_servers, features: s.licence.features, expires_at: s.licence.expires_at } : null,
});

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
    } else if (cmd === 'licence-install' || cmd === 'licence-status') {
      const { LicenceManager } = await import('./extensions/licence.js');
      const { LICENCE_PUBLIC_KEYS } = await import('./extensions/licence-keys.js');
      const { audit } = await import('./lib/core.js');
      const m = new LicenceManager(db, LICENCE_PUBLIC_KEYS);
      if (cmd === 'licence-install') {
        const r = await m.install(await readStdin());
        if (!r.ok) { console.log(JSON.stringify({ ok: false, error: r.error })); process.exitCode = 1; }
        else {
          const l = r.status.licence!;
          await audit(db, { action: 'licence.installed', details: { id: l.id, licensee: l.licensee, edition: l.edition, max_servers: l.max_servers, expires_at: l.expires_at, via: 'cli' } });
          console.log(JSON.stringify({ ok: true, ...licenceSummary(r.status) }));
        }
      } else {
        console.log(JSON.stringify({ ok: true, ...licenceSummary(await m.status()) }));
      }
    } else if (cmd === 'password-link') {
      const email = args.find((a) => !a.startsWith('--') && a.includes('@'));
      const h = Number(args[args.indexOf('--hours') + 1]);
      const hours = args.includes('--hours') && Number.isInteger(h) && h > 0 && h <= 168 ? h : 24;
      const u = email && (await db.query(`SELECT id, role FROM users WHERE lower(email)=lower($1) AND NOT disabled AND NOT is_service`, [email])).rows[0];
      if (!u) throw new Error(t('no active account with this address'));
      const { createPasswordLink } = await import('./services/password-links.js');
      const { audit } = await import('./lib/core.js');
      const link = await createPasswordLink(db, loadConfig().publicUrl, u.id, 'setup', hours);
      await audit(db, { action: 'auth.password_link_created', details: { email, hours, via: 'cli' } });
      console.log(JSON.stringify({ ok: true, url: link.url, hours }));
    } else if (cmd === 'restore-platform-sites') {
      console.log(JSON.stringify({ ok: true, ...(await restorePlatformSites(db)) }));
    } else {
      console.error('commandes : platform-backup [--wait] | restore-platform-sites | licence-install < fichier | licence-status | password-link <e-mail> [--hours N]');
      process.exitCode = 2;
    }
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: (e as Error).message }));
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
