/**
 * Switch of the high-availability module. Off by default, on every edition: while it is off, an environment has one
 * placement, its primary, and nothing behaves differently from a one-server install. Turning it on only allows replica
 * and standby placements; the module that creates them comes later (docs/adr/0003-ha-ready-contracts.md).
 */
import type { Queryable } from '../db/index.js';

export const HA_META_KEY = 'ha_enabled';

export async function haEnabled(db: Queryable): Promise<boolean> {
  const r = (await db.query<{ value: string }>(`SELECT value FROM navirack_meta WHERE key=$1`, [HA_META_KEY])).rows[0];
  return r?.value === '1';
}

export async function setHaEnabled(db: Queryable, enabled: boolean): Promise<void> {
  await db.query(`INSERT INTO navirack_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [HA_META_KEY, enabled ? '1' : '0']);
}
