/**
 * Modules (see conception/modules-extensions-et-feuille-de-route.md): separate services that extend the
 * panel through its API. This file holds the manifest format and the before-hooks: before some actions,
 * every enabled module that asked for the hook is called and may refuse the action.
 */
import { z } from 'zod';
import type { Ctx } from '../app-context.js';
import { decryptSecret, HttpError } from '../lib/core.js';
import { sign } from './webhooks.js';
import { t } from '../lib/i18n.js';

export const HOOKS = ['before:site.create', 'before:deploy', 'before:file.write'] as const;
export type Hook = (typeof HOOKS)[number];

export const manifestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/, t('Id: lowercase letters, digits and hyphens')),
  name: z.string().trim().min(2).max(60),
  version: z.string().regex(/^\d+\.\d+\.\d+([-+][\w.]+)?$/, t('Version in the 1.2.3 format')),
  description: z.string().max(500).optional(),
  /** Platform events received (same names as the audit log and webhooks; "site" covers "site.*"). */
  events: z.array(z.string().regex(/^(\*|[a-z_]+(\.[a-z_]+)*)$/)).max(50).default([]),
  hooks: z.array(z.enum(HOOKS)).max(HOOKS.length).default([]),
  /** API access of the module's service account. */
  api: z.enum(['none', 'read', 'write']).default('none'),
  /** Link to the module's own screens, shown to the hosting team. */
  ui: z.object({ label: z.string().trim().min(2).max(40), path: z.string().regex(/^\/[\w\-./?=&%]*$/) }).optional(),
});
export type Manifest = z.infer<typeof manifestSchema>;

const HOOK_TIMEOUT_MS = 3000;

/**
 * Asks the modules subscribed to a hook. A module answers {"allow": true} or {"allow": false, "reason": "…"}.
 * When a module fails or is too slow, its fail mode decides: "open" lets the action go (and records the
 * error), "closed" refuses it.
 */
export async function beforeHook(ctx: Ctx, hook: Hook, payload: Record<string, unknown>, fetcher: typeof fetch = ctx.moduleFetch ?? fetch) {
  const mods = (await ctx.db.query(`SELECT id, name, base_url, secret_enc, fail_mode FROM modules WHERE enabled AND manifest->'hooks' ? $1 ORDER BY id`, [hook])).rows;
  for (const m of mods) {
    const body = JSON.stringify({ hook, payload });
    let verdict = null as { allow?: unknown; reason?: string } | null;
    let failure: string | null = null;
    try {
      const r = await fetcher(`${m.base_url.replace(/\/$/, '')}/hooks/before`, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
        headers: { 'content-type': 'application/json', 'x-navirack-hook': hook, 'x-navirack-signature': sign(decryptSecret(ctx.cfg.appKey, m.secret_enc), body) } });
      if (r.status !== 200) failure = `HTTP ${r.status}`;
      else verdict = await r.json() as typeof verdict;
      if (verdict && typeof verdict.allow !== 'boolean') { failure = t('answer without an “allow” field'); verdict = null; }
    } catch (e) { failure = (e as Error).name === 'TimeoutError' ? t('no answer within {value} s', { value: HOOK_TIMEOUT_MS / 1000 }) : (e as Error).message.slice(0, 200); }
    if (failure) {
      await ctx.db.query(`UPDATE modules SET last_error=$2, last_error_at=now() WHERE id=$1`, [m.id, `${hook} : ${failure}`]);
      if (m.fail_mode === 'closed') throw new HttpError(503, t('Action suspended: the module “{name}” does not answer ({failure})', { name: m.name, failure }), { module: m.id });
      continue;
    }
    if (verdict?.allow === false) throw new HttpError(403, `Refusé par le module « ${m.name} »${verdict?.reason ? ` : ${String(verdict.reason).slice(0, 300)}` : ''}`, { module: m.id });
  }
}
