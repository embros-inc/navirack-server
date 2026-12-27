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

  it('services stay off for the plans of an installation from before them, once', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    await db.query(`INSERT INTO plans (name, disabled_features) VALUES ('Ancien', '{ai_agents}')`);
    const off = async () => (await db.query(`SELECT disabled_features AS d FROM plans WHERE name='Ancien'`)).rows[0].d;
    await migrate(db);
    expect(await off()).toEqual(['ai_agents']);
    await db.query(`DROP TABLE service_instances CASCADE`);
    await db.query(`UPDATE navirack_meta SET value='41' WHERE key='schema_version'`);
    await migrate(db);
    expect(await off()).toEqual(['ai_agents', 'services']);
    await db.query(`UPDATE plans SET disabled_features='{ai_agents}' WHERE name='Ancien'`);
    await migrate(db);
    expect(await off()).toEqual(['ai_agents']);
    await db.close();
  });

  it('an interrupted migration still does its one-time steps the next time', async () => {
    for (const stop of [30, 300, 100000]) {
      const db = await openDb('pglite:memory');
      await migrate(db);
      await db.query(`INSERT INTO plans (name, disabled_features) VALUES ('Ancien', '{ai_agents}')`);
      await db.query(`DROP TABLE service_instances, ip_bans, db_tool_grants CASCADE`);
      await db.query(`UPDATE navirack_meta SET value='43' WHERE key='schema_version'`);
      let n = 0;
      const cut = { ...db, query: (sql: string, p?: unknown[]) => { if (++n > stop || (stop === 100000 && sql.startsWith('UPDATE plans'))) throw new Error('cut'); return db.query(sql, p); } } as typeof db;
      await expect(migrate(cut)).rejects.toThrow('cut');
      await migrate(db);
      expect((await db.query(`SELECT disabled_features AS d FROM plans WHERE name='Ancien'`)).rows[0].d).toEqual(['ai_agents', 'services']);
      const meta = async (k: string) => (await db.query(`SELECT value FROM navirack_meta WHERE key=$1`, [k])).rows[0]?.value;
      expect(JSON.parse(await meta('ip-bans'))).toEqual({ wordpress: { on: false }, 'host-ssh': { on: false } });
      expect(await meta('migration_pending')).toBeUndefined();
      await db.close();
    }
  });

  it('a service of the whole server stays with the customers whose sites use it, and keeps its address', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    const id = async (sql: string) => (await db.query(`${sql} RETURNING id`)).rows[0].id;
    const plan = await id(`INSERT INTO plans (name) VALUES ('P')`);
    const server = (await db.query(`SELECT id FROM servers LIMIT 1`)).rows[0]?.id ?? await id(`INSERT INTO servers (name, is_local) VALUES ('Main', TRUE)`);
    const env = async (n: string) => {
      const client = await id(`INSERT INTO clients (name, slug, plan_id) VALUES ('${n}','${n}',${plan})`);
      const site = await id(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) VALUES (${client},'S','s','php','files')`);
      return { client, env: await id(`INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant) VALUES (${site},'production','${n}-s','8.3','fpm-nginx')`) };
    };
    const user = await env('user'); await env('other');
    const svc = await id(`INSERT INTO service_instances (slug, server_id, name, source, template, values_enc, scope, domain, status) VALUES ('svc-x',${server},'X','image','{}','','server','x.navirack.test','running')`);
    await db.query(`INSERT INTO service_connections (instance_id, environment_id, alias) VALUES (${svc},${user.env},'x')`);
    await db.query(`ALTER TABLE service_instances DROP COLUMN shared_clients, DROP COLUMN held_domains`);
    await db.query(`UPDATE navirack_meta SET value='70' WHERE key='schema_version'`);
    const row = async () => (await db.query(`SELECT shared_clients, held_domains FROM service_instances WHERE id=${svc}`)).rows[0];
    await migrate(db);
    expect(await row()).toEqual({ shared_clients: [user.client], held_domains: ['x.navirack.test'] });
    await db.query(`UPDATE service_instances SET shared_clients='{}'`);
    await migrate(db);
    expect((await row()).shared_clients).toEqual([]);
    await db.close();
  });

  it('starts again with a certificate of each kind', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    const id = async (sql: string) => (await db.query(`${sql} RETURNING id`)).rows[0].id;
    const plan = await id(`INSERT INTO plans (name) VALUES ('P')`);
    const client = await id(`INSERT INTO clients (name, slug, plan_id) VALUES ('C','c',${plan})`);
    const site = await id(`INSERT INTO sites (client_id, name, slug, runtime_pack, mode) VALUES (${client},'S','s','php','files')`);
    const env = await id(`INSERT INTO environments (site_id, name, slug, runtime_branch, runtime_variant) VALUES (${site},'production','c-s','8.3','fpm-nginx')`);
    const check = (await db.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='environment_certs_kind_check'`)).rows[0].d as string;
    const kinds = [...check.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(kinds).toContain('manual');
    for (const k of kinds) await db.query(`INSERT INTO environment_certs (environment_id, kind, domains, cert_pem, key_enc, fingerprint, not_after) VALUES ($1,$2,'[]','c','k','f',now())`, [env, k]);
    await expect(migrate(db)).resolves.toMatchObject({ to: SCHEMA_VERSION });
    // Back from 1.2.0, where a pasted certificate had to be marked as a Cloudflare one: that one only is put right.
    await db.query(`UPDATE environment_certs SET provider_ref = CASE kind WHEN 'manual' THEN 'pasted' ELSE 'cf-1' END, kind = CASE kind WHEN 'manual' THEN 'cloudflare_origin' ELSE kind END`);
    await migrate(db);
    expect((await db.query(`SELECT kind, provider_ref FROM environment_certs ORDER BY id`)).rows).toEqual(kinds.map((k) => ({ kind: k, provider_ref: k === 'manual' ? null : 'cf-1' })));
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

describe('notification families', () => {
  it('server alerts leave the operations family once: a later upgrade keeps what the person chose since', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    await db.query(`INSERT INTO users (id, email, name, password_hash, role) VALUES (901, 'a@a.test', 'A', 'x', 'superadmin')`);
    await db.query(`INSERT INTO notification_prefs (user_id, family, email) VALUES (901, 'operations', FALSE)`);
    const server = async () => (await db.query(`SELECT email FROM notification_prefs WHERE user_id=901 AND family='server'`)).rows;
    // Before the split: no in_app column.
    await db.query(`ALTER TABLE notification_prefs DROP COLUMN in_app`);
    await db.query(`UPDATE navirack_meta SET value='36' WHERE key='schema_version'`);
    await migrate(db);
    expect(await server()).toEqual([{ email: false }]);
    await db.query(`DELETE FROM notification_prefs WHERE family='server'`);
    await db.query(`UPDATE navirack_meta SET value='36' WHERE key='schema_version'`);
    await migrate(db);
    expect(await server()).toEqual([]);
    await db.close();
  });
});
