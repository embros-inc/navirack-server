import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { get } from '../api';
import { t } from '../i18n';

/** Download of the histories (CSV for spreadsheets, or JSON). */
export function ExportsPanel() {
  const q = useQuery({ queryKey: ['exports'], queryFn: () => get('/exports') });
  const [kind, setKind] = useState('audit');
  const [days, setDays] = useState('90');
  const [format, setFormat] = useState('csv');
  if (!q.data) return null;
  const from = new Date(Date.now() - Number(days) * 86400_000).toISOString();
  const href = `/api/exports/${kind}?format=${format}&from=${encodeURIComponent(from)}`;
  return (
    <section className="card mb-4 flex flex-wrap items-end gap-2 p-3" aria-labelledby="exp-h">
      <h2 id="exp-h" className="w-full text-sm font-semibold">{t('Export a history')}</h2>
      <div><label className="label" htmlFor="exp-kind">Historique</label>
        <select id="exp-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value)}>{q.data.map((k: any) => <option key={k.kind} value={k.kind}>{k.label}</option>)}</select></div>
      <div><label className="label" htmlFor="exp-days">{t('Period')}</label>
        <select id="exp-days" className="input" value={days} onChange={(e) => setDays(e.target.value)}><option value="7">7 jours</option><option value="30">30 jours</option><option value="90">90 jours</option><option value="365">1 an</option></select></div>
      <div><label className="label" htmlFor="exp-format">Format</label>
        <select id="exp-format" className="input" value={format} onChange={(e) => setFormat(e.target.value)}><option value="csv">CSV (tableur)</option><option value="json">JSON</option></select></div>
      <a className="btn-primary" href={href} download>{t('Download')}</a>
    </section>
  );
}
