/**
 * Sub-accounts of a customer (collaborators). A collaborator's rights are read from site_permissions only, one row per
 * site, so every existing check (assertSitePermission, effectivePermissions, the site lists) keeps working unchanged.
 * This module adds what the customer manipulates on top of it:
 *  - role presets (read, deploy, files, mail, developer), and « custom » for a hand-picked set;
 *  - « all sites »: the same rights on every site, present and future (rows are written for new sites too);
 *  - mail access: the customer's mail domains and mailboxes, which belong to no site.
 * See docs/adr/0014-sub-accounts-and-support-access.md.
 */
import type { Queryable } from '../db/index.js';
import { PERMISSIONS, type Permission } from '../app-context.js';

export const MEMBER_PRESETS = ['read', 'deploy', 'files', 'mail', 'developer', 'custom'] as const;
export type MemberPreset = (typeof MEMBER_PRESETS)[number];

/** Site rights of each preset. « mail » gives no site right (mail access only); « custom » takes the rights it is given. */
export const PRESET_PERMISSIONS: Record<Exclude<MemberPreset, 'custom'>, Permission[]> = {
  read: ['view', 'logs', 'backups.read'],
  deploy: ['view', 'logs', 'control', 'deploy', 'backups.read'],
  files: ['view', 'logs', 'files'],
  mail: [],
  developer: ['view', 'control', 'deploy', 'settings', 'files', 'ssh', 'logs', 'backups.read', 'backups.restore', 'database'],
};

/** Presets that come with mail access unless told otherwise. */
const PRESET_MAIL: Record<MemberPreset, boolean> = { read: false, deploy: false, files: false, mail: true, developer: false, custom: false };

export interface MemberAccess {
  preset: MemberPreset;
  /** Rights for « custom »; ignored for the other presets. */
  permissions?: Permission[];
  /** true: every site of the customer, present and future. */
  allSites: boolean;
  /** Sites given when allSites is false; the others lose their rights. */
  siteIds?: number[];
  /** Defaults to the preset's (true for « mail »). */
  mail?: boolean;
}

export function presetPermissions(access: Pick<MemberAccess, 'preset' | 'permissions'>): Permission[] {
  const list = access.preset === 'custom' ? access.permissions ?? [] : PRESET_PERMISSIONS[access.preset];
  // Keep the canonical order and drop unknown values; any right implies seeing the site.
  const set = new Set<Permission>(list.filter((p): p is Permission => (PERMISSIONS as readonly string[]).includes(p)));
  if (set.size) set.add('view');
  return PERMISSIONS.filter((p) => set.has(p));
}

export function mailAccessOf(access: Pick<MemberAccess, 'preset' | 'mail'>): boolean {
  return access.mail ?? PRESET_MAIL[access.preset];
}

export interface AccessSnapshot { preset: string | null; allSites: boolean; mail: boolean; sites: Record<number, string[]> }

/** The current access of a collaborator, as the audit log and the dialog see it. */
export async function readAccess(q: Queryable, userId: number, clientId: number): Promise<AccessSnapshot> {
  const u = (await q.query(`SELECT member_preset, all_sites, mail_access FROM users WHERE id=$1`, [userId])).rows[0] ?? {};
  const rows = (await q.query(`SELECT sp.site_id, sp.permissions FROM site_permissions sp JOIN sites s ON s.id=sp.site_id WHERE sp.user_id=$1 AND s.client_id=$2 ORDER BY sp.site_id`, [userId, clientId])).rows;
  return { preset: u.member_preset ?? null, allSites: !!u.all_sites, mail: !!u.mail_access, sites: Object.fromEntries(rows.map((r: any) => [r.site_id, r.permissions])) };
}

/**
 * Writes a collaborator's access: the preset and flags on the user, then one site_permissions row per site that keeps
 * rights (rows of the customer's other sites are removed). Sites of another customer are ignored. Run inside a transaction.
 */
export async function applyAccess(q: Queryable, userId: number, clientId: number, access: MemberAccess): Promise<AccessSnapshot> {
  const perms = presetPermissions(access);
  const mail = mailAccessOf(access);
  await q.query(`UPDATE users SET member_preset=$2, all_sites=$3, all_sites_permissions=$4, mail_access=$5 WHERE id=$1`,
    [userId, access.preset, access.allSites, JSON.stringify(access.allSites ? perms : []), mail]);
  const own = (await q.query(`SELECT id FROM sites WHERE client_id=$1`, [clientId])).rows.map((r: any) => Number(r.id));
  const wanted = access.allSites ? own : own.filter((id) => (access.siteIds ?? []).includes(id));
  const keep = perms.length ? wanted : [];
  await q.query(`DELETE FROM site_permissions sp USING sites s WHERE s.id=sp.site_id AND sp.user_id=$1 AND s.client_id=$2 AND NOT (sp.site_id = ANY($3::int[]))`, [userId, clientId, keep]);
  for (const siteId of keep) {
    await q.query(`INSERT INTO site_permissions (user_id, site_id, permissions) VALUES ($1,$2,$3)
                   ON CONFLICT (user_id, site_id) DO UPDATE SET permissions=EXCLUDED.permissions`, [userId, siteId, JSON.stringify(perms)]);
  }
  return readAccess(q, userId, clientId);
}

/** A new site of the customer: collaborators with « all sites » get their rights on it at once. */
export async function grantNewSite(q: Queryable, siteId: number, clientId: number) {
  await q.query(`INSERT INTO site_permissions (user_id, site_id, permissions)
                 SELECT u.id, $1, u.all_sites_permissions FROM users u
                  WHERE u.client_id=$2 AND u.client_role='collaborator' AND u.all_sites AND jsonb_array_length(u.all_sites_permissions) > 0
                 ON CONFLICT (user_id, site_id) DO NOTHING`, [siteId, clientId]);
}
