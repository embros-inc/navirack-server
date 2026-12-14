import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Info, Wrench, X } from 'lucide-react';
import { get } from '../api';
import { t } from '../i18n';

const KEY = 'navirack.dismissed-announcements';
/** Key used before the rename to Navirack: still read, so that dismissed announcements stay dismissed. */
const LEGACY_KEY = 'gsm.dismissed-announcements';
const readDismissed = (): number[] => { try { return JSON.parse(localStorage.getItem(KEY) ?? localStorage.getItem(LEGACY_KEY) ?? '[]'); } catch { return []; } };
const fmt = (d: string) => new Date(d).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
export const when = (a: { starts_at: string; ends_at?: string | null }) => {
  const started = new Date(a.starts_at) <= new Date();
  if (a.ends_at) return started ? t('until {value}', { value: fmt(a.ends_at) }) : t('from {value} to {value2}', { value: fmt(a.starts_at), value2: fmt(a.ends_at) });
  return started ? '' : t('from {value}', { value: fmt(a.starts_at) });
};
export const LEVELS: Record<string, { label: string; cls: string; Icon: typeof Info }> = {
  incident: { label: 'Incident', cls: 'bg-red-50 text-red-900 border-red-200', Icon: AlertTriangle },
  maintenance: { label: 'Maintenance', cls: 'bg-amber-50 text-amber-900 border-amber-200', Icon: Wrench },
  info: { label: 'Information', cls: 'bg-sky-50 text-sky-900 border-sky-200', Icon: Info },
};

/** Service announcements banner. Incidents cannot be hidden; others can be dismissed in this browser. */
export function AnnouncementBanner() {
  const q = useQuery({ queryKey: ['announcements', 'active'], queryFn: () => get('/announcements/active'), refetchInterval: 300_000 });
  const [dismissed, setDismissed] = useState<number[]>(readDismissed);
  const list = (q.data ?? []).filter((a: any) => a.level === 'incident' || !dismissed.includes(a.id));
  if (!list.length) return null;
  const hide = (id: number) => { const next = [...dismissed, id].slice(-50); setDismissed(next); try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage unavailable */ } };
  return (
    <div className="space-y-px">
      {list.map((a: any) => { const L = LEVELS[a.level]; return (
        <div key={a.id} role={a.level === 'incident' ? 'alert' : 'status'} className={`flex items-start gap-3 border-b px-4 py-2 text-sm lg:px-8 ${L.cls}`}>
          <L.Icon className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0 flex-1"><b>{a.title}</b>{when(a) && <span className="opacity-80"> — {when(a)}</span>}{a.body && <div className="whitespace-pre-line opacity-90">{a.body}</div>}</div>
          {a.level !== 'incident' && <button className="rounded p-1 opacity-60 hover:opacity-100" aria-label={`Masquer l'annonce ${a.title}`} onClick={() => hide(a.id)}><X className="h-4 w-4" /></button>}
        </div>
      ); })}
    </div>
  );
}
