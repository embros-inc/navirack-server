/**
 * What another server says of a site is checked like what a person types in the panel, by the same rules, one piece at
 * a time: a piece this version refuses is left out and named in the report, the site comes all the same.
 */
import { z } from 'zod';
import { FORGE_PROVIDERS, isRepoFullName, normalizeForgeUrl } from '../lib/forges.js';
import { isImageRef, normalizeRegistryHost } from '../lib/image-ref.js';
import { webRulesSchema } from '../lib/webrules.js';
import { accountBody } from '../routes/access.js';
import { deployCommandSchema, dockerfilePathSchema, gitRepoSchema, inlineDockerfileSchema } from '../routes/api.js';
import { checkSchedule, jobBody } from '../routes/cron.js';
import { UPTIME_INTERVALS } from '../routes/monitoring.js';
import { CHANNEL_KINDS, checkTarget, NOTIFY_EVENTS } from './notifications.js';

/** An Argon2 hash that costs no more than ours by far: checking a password must not take gigabytes. */
export const passwordHash = z.string().max(500).refine((h) => {
  const m = /^\$argon2id?\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]{8,120}\$[A-Za-z0-9+/]{16,180}$/.exec(h);
  return !!m && Number(m[1]) <= 131_072 && Number(m[2]) <= 10 && Number(m[3]) <= 8;
});

const hour = z.number().int().min(0).max(23);
export const envColumns: Record<string, z.ZodType> = {
  version_policy: z.enum(['track', 'pin']), pinned_patch: z.string().regex(/^[0-9A-Za-z.+-]{1,40}$/), git_repo: gitRepoSchema,
  git_branch: z.string().regex(/^(?!-)[^\s~^:?*[\\\0]{1,200}$/), webhook_secret: z.string().regex(/^[A-Za-z0-9_-]{16,200}$/),
  backup_hour: hour, backup_hours: z.array(hour).max(24), backup_keep_last: z.number().int().min(1).max(1000), web_rules: webRulesSchema,
  dockerfile_path: dockerfilePathSchema, app_port: z.number().int().min(1).max(65535), uptime_interval_min: z.number().int().refine((n) => UPTIME_INTERVALS.includes(n)),
  uptime_fail_threshold: z.number().int().min(1).max(100), wp_auto_update_hour: hour, scan_mode: z.enum(['default', 'custom', 'off']), scan_hours: z.array(hour).max(24),
  source_image: z.string().max(300).refine(isImageRef), inline_dockerfile: inlineDockerfileSchema, forge_repo: z.string().refine(isRepoFullName),
  release_command: deployCommandSchema, post_deploy_command: deployCommandSchema,
};

/** The columns of an environment that pass, and the names of those that do not. */
export function checkedColumns(env: Record<string, unknown>, cols: readonly string[]): { values: Record<string, unknown>; refused: string[] } {
  const values: Record<string, unknown> = {}, refused: string[] = [];
  for (const c of cols) {
    if (env[c] === null || env[c] === undefined) continue;
    const r = envColumns[c]?.safeParse(env[c]);
    if (r?.success) values[c] = r.data; else refused.push(c);
  }
  return { values, refused };
}

/** The items of a list that pass; `said` receives the name of each one refused. */
export async function checkedList<T>(items: unknown[], schema: z.ZodType<T>, said: (name: string) => void, also?: (x: T) => unknown): Promise<T[]> {
  const out: T[] = [];
  for (const x of items) {
    const r = schema.safeParse(x);
    try {
      if (!r.success) throw r.error;
      await also?.(r.data);
      out.push(r.data);
    } catch { said(String((x as any)?.username ?? (x as any)?.name ?? (x as any)?.label ?? (x as any)?.kind ?? '?').slice(0, 80)); }
  }
  return out;
}

export const movedAccount = z.object({
  kind: accountBody.shape.kind, username: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/), label: z.string().max(60).nullable(), password_hash: passwordHash.nullable(),
  public_keys: accountBody.shape.public_keys, root_path: accountBody.shape.root_path.unwrap().nullable(), permission: accountBody.shape.permission.unwrap().nullable(),
  expires_at: z.string().datetime().nullable(), allowed_ips: accountBody.shape.allowed_ips, status: z.enum(['active', 'suspended']), is_primary: z.boolean(),
});
export const movedJob = jobBody;
export const checkJob = (j: z.infer<typeof movedJob>) => checkSchedule(j.schedule);
export const movedChannel = z.object({
  kind: z.enum(CHANNEL_KINDS), label: z.string().max(60).nullable(), target: z.string().min(1).max(1000), secret: z.string().max(2000).nullable(),
  events: z.array(z.enum(NOTIFY_EVENTS)).max(NOTIFY_EVENTS.length), active: z.boolean(),
});
export const checkChannel = (c: z.infer<typeof movedChannel>) => checkTarget(c.kind, c.target, false);

const id = z.number().int(), name = z.string().min(1).max(200), user = z.string().max(200).regex(/^[^\s:]+$/).nullable(), secret = z.string().min(1).max(20_000);
export const movedGit = z.object({
  id, own: z.boolean(), name, kind: z.enum(['ssh_key', 'https_token']), host: z.string().regex(/^[A-Za-z0-9.:[\]-]{1,260}$/), port: z.number().int().min(1).max(65535).nullable(), username: user,
  secret, public_key: z.string().max(4000).nullable(), known_hosts: z.string().max(20_000).nullable(), fingerprints: z.array(z.any()).max(20).nullable(), pinned: z.boolean().nullable(),
});
export const movedRegistry = z.object({ id, own: z.boolean(), name, host: z.string().max(260).refine((h) => normalizeRegistryHost(h) === h), username: user, secret });
export const movedForge = z.object({
  id, own: z.boolean(), provider: z.enum(FORGE_PROVIDERS as [string, ...string[]]), url: z.string().max(300).refine((u) => normalizeForgeUrl(u) !== null), account: z.string().max(200).nullable(), username: user, token: secret,
});

/** Names the panel gives to databases; anything else gets a name of this server (MariaDB's own must stay out of reach). */
export const ourDatabaseName = (v: string) => /^(navirack|gsm)_\d+_[A-Za-z0-9_]{0,50}$/.test(v);
export const ourDatabaseUser = (v: string) => /^u\d+_[A-Za-z0-9_]{0,50}$/.test(v);
