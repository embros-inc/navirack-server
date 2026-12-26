/** What is left to do at the registrar of a domain once its site or application is in service here (an import, Settings > Change of server). */
import type { UseQueryResult } from '@tanstack/react-query';
import { ErrorBox } from '../components/ui';
import { t } from '../i18n';

export interface DnsLine { domain: string; target: string | null; status: 'ok' | 'cloudflare' | 'mismatch' | 'unresolved' | 'unknown' | 'preview'; found: string[] }
const DNS_STATE: Record<DnsLine['status'], string> = {
  ok: t('Leads here'), preview: t('Leads here'), cloudflare: t('Behind Cloudflare: change the address there'), mismatch: t('Still leads elsewhere'), unresolved: t('No record found'), unknown: t('Could not be checked'),
};

export function DnsLines({ q, report }: { q: UseQueryResult<DnsLine[]>; report: { relay?: boolean; bare?: string[]; dns?: string[] } }) {
  if (!q.data) return q.error ? <ErrorBox error={q.error} /> : <p className="text-xs text-stone-500">{t('Checking the DNS…')}</p>;
  if (!q.data.length) return null;
  const right = q.data.every((d) => d.status === 'ok');
  return (
    <div className="space-y-2 rounded-md bg-stone-50 p-3 text-xs">
      <p className="text-stone-700">{right ? t('The DNS leads here: nothing more to do. Keep the old server one more day, until the change is known everywhere.')
        : report.relay ? t('Visitors already see the site from this server: the old one hands them over. Keep it running until each domain below leads here.')
          : t('The old server cannot hand the visitors over: they see the site again once each domain below leads here.')}</p>
      <ul className="space-y-1.5">
        {q.data.map((d) => (
          <li key={d.domain} className="flex flex-wrap items-baseline justify-between gap-x-4">
            <span className="min-w-0 break-all font-medium">{d.domain}</span>
            <span className={`break-all ${d.status === 'ok' ? 'text-emerald-700' : 'text-amber-800'}`}>{DNS_STATE[d.status]}{d.status === 'mismatch' && ` (${d.found.join(', ')})`}</span>
            {d.status !== 'ok' && d.target && <span className="w-full text-stone-600">{t('Record {type} to set to', { type: d.target.includes(':') ? 'AAAA' : 'A' })} <code className="select-all font-mono">{d.target}</code></span>}
          </li>
        ))}
      </ul>
      {!!report.bare?.length && !right && <p className="text-amber-800">{t('No certificate could be brought for {names}: visitors who use https get an error there until its DNS leads here.', { names: report.bare.join(', ') })}</p>}
      {!!report.dns?.length && !right && <p className="text-stone-600">{t('Already changed by the old server, soon visible: {names}', { names: report.dns.join(', ') })}</p>}
    </div>
  );
}
