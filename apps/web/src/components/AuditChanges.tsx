/**
 * What an audit event changed, field by field ("before → after"), from `details.changes` (lib/audit-diff.ts on the
 * API side). Secrets arrive already masked. Third-party text is shown as text, never as markup.
 */
import { useState } from 'react';
import { t } from '../i18n';

export type AuditChange = { path: string; before: unknown; after: unknown };

const show = (v: unknown) => (v === null || v === undefined ? '∅' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** The changes of an event, or null when it has none. */
export const changesOf = (details: any): AuditChange[] | null => (Array.isArray(details?.changes) && details.changes.length ? details.changes : null);

/** Details other than the changes, as a short line (the old display). */
export const otherDetails = (details: any) => Object.entries(details ?? {}).filter(([k]) => k !== 'changes' && k !== 'truncated');

export function AuditChanges({ details, open: openAtStart = false }: { details: any; open?: boolean }) {
  const changes = changesOf(details);
  const [open, setOpen] = useState(openAtStart);
  if (!changes) return null;
  return (
    <div className="mt-1">
      <button type="button" className="text-xs text-brand-700 hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t('Hide the changes') : t('See the changes ({n})', { n: changes.length + (details.truncated ? '+' : '') })}
      </button>
      {open && (
        <table className="mt-1 w-full max-w-2xl text-left text-[11px]">
          <thead><tr className="text-stone-500"><th className="pr-3 font-normal">{t('Field')}</th><th className="pr-3 font-normal">{t('Before')}</th><th className="font-normal">{t('After')}</th></tr></thead>
          <tbody className="font-mono">{changes.map((c) => (
            <tr key={c.path} className="align-top">
              <td className="pr-3 text-stone-600">{c.path}</td>
              <td className="break-all pr-3 text-red-700"><del className="no-underline">{show(c.before)}</del></td>
              <td className="break-all text-emerald-700">{show(c.after)}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {open && details.truncated && <p className="text-[11px] text-stone-500">{t('Only the first changes are kept.')}</p>}
    </div>
  );
}
