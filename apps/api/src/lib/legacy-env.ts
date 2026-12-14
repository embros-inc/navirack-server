/**
 * Before the product was renamed Navirack, its settings were named GSM_*. A panel installed earlier, or deployed
 * with an environment written then, may still pass them: each one is read under its current NAVIRACK_* name unless
 * that name is already set. Imported first by every entry point, before any module reads process.env.
 */
const LEGACY_PREFIX = 'GSM_';
for (const [k, v] of Object.entries(process.env)) {
  if (!k.startsWith(LEGACY_PREFIX) || v === undefined) continue;
  const name = `NAVIRACK_${k.slice(LEGACY_PREFIX.length)}`;
  if (process.env[name] === undefined) process.env[name] = v;
}
export {};
