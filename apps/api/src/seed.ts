/**
 * Creates the first super-administrator and default plans. The container runs it on every start with ADMIN_EMAIL: once
 * the panel has an active administrator nothing is created, otherwise an administrator who changed their address would
 * see the first one come back, with its first password, at the next restart.
 * Usage: ADMIN_EMAIL=… ADMIN_PASSWORD=… npm run seed -w apps/api
 */
import './lib/legacy-env.js';
import { migrate, openDb, type Queryable } from './db/index.js';
import { loadConfig } from './lib/core.js';
import { assertStrongPassword, hashPassword } from './services/auth.js';

export async function seed(q: Queryable, admin: { email: string; password: string; name?: string }) {
  await q.query(`INSERT INTO plans (name, max_sites, cpu_limit, memory_mb, disk_mb, php_memory_max, backup_retention_days, allow_sleep, mail_per_hour, mail_per_day, disabled_features)
                 VALUES ('Essentiel', 3, 0.5, 512, 5120, '256M', 7, TRUE, 50, 300, '{ai_agents,services}'), ('Pro', 10, 1, 1024, 20480, '512M', 14, TRUE, 200, 1000, '{ai_agents,services}'),
                        ('Business', 30, 2, 2048, 51200, '1G', 30, FALSE, 1000, 5000, '{ai_agents,services}')
                 ON CONFLICT (name) DO NOTHING`);
  const exists = (await q.query(`SELECT id FROM users WHERE lower(email)=lower($1)`, [admin.email])).rows[0];
  if (exists) return exists.id as number;
  const active = (await q.query(`SELECT id FROM users WHERE COALESCE(staff_role, role)='superadmin' AND NOT disabled AND NOT is_service ORDER BY id LIMIT 1`)).rows[0];
  if (active) return active.id as number;
  assertStrongPassword(admin.password);
  const r = await q.query(`INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,'superadmin') RETURNING id`,
    [admin.email, admin.name ?? 'Administrateur', await hashPassword(admin.password)]);
  return r.rows[0].id as number;
}

if (process.argv[1]?.endsWith('seed.ts') || process.argv[1]?.endsWith('seed.js')) {
  const cfg = loadConfig();
  const db = await openDb(cfg.databaseUrl);
  await migrate(db);
  const email = process.env.ADMIN_EMAIL, password = process.env.ADMIN_PASSWORD;
  if (!email || !password) { console.error('ADMIN_EMAIL and ADMIN_PASSWORD are required'); process.exit(1); }
  const id = await seed(db, { email, password });
  console.log(`Super-administrateur prêt (id ${id})`);
  await db.close();
}
