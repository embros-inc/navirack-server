import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, Loading, PageHeader, useToast } from '../components/ui';
import { LEVELS } from '../components/Announcements';
import { t } from '../i18n';

const empty = { level: 'maintenance', title: '', body: '', starts_at: '', ends_at: '', notify: false };

export function AnnouncementsPage() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['announcements'], queryFn: () => get('/announcements') });
  const [f, setF] = useState(empty);
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['announcements'] }); };
  const create = useMutation<any>({
    mutationFn: () => post('/announcements', { level: f.level, title: f.title, body: f.body, notify: f.notify,
      starts_at: f.starts_at ? new Date(f.starts_at).toISOString() : undefined, ends_at: f.ends_at ? new Date(f.ends_at).toISOString() : null }),
    onSuccess: (r) => { toast(r.notified ? t('Announcement published, e-mail sent to {notified} customer(s)', { notified: r.notified }) : t('Announcement published')); setF(empty); refresh(); },
  });
  const end = useMutation({ mutationFn: (id: number) => post(`/announcements/${id}/end`), onSuccess: () => { toast(t('Announcement ended')); refresh(); } });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/announcements/${id}`), onSuccess: () => { toast(t('Announcement deleted')); refresh(); } });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title="Annonces" subtitle={t('Planned maintenance and incidents, shown as a banner to every panel user.')} />
      <form className="card mb-6 grid max-w-3xl gap-3 p-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <div><label className="label" htmlFor="an-level">Type</label>
          <select id="an-level" className="input" value={f.level} onChange={(e) => setF({ ...f, level: e.target.value })}>
            <option value="maintenance">{t('Planned maintenance')}</option><option value="incident">Incident en cours</option><option value="info">Information</option>
          </select></div>
        <div><label className="label" htmlFor="an-title">Titre</label><input id="an-title" className="input" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} required minLength={3} maxLength={140} /></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="an-body">{t('Details (optional)')}</label><textarea id="an-body" className="input min-h-20" value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} maxLength={2000} /></div>
        <div><label className="label" htmlFor="an-start">{t('Start (empty: now)')}</label><input id="an-start" type="datetime-local" className="input" value={f.starts_at} onChange={(e) => setF({ ...f, starts_at: e.target.value })} /></div>
        <div><label className="label" htmlFor="an-end">Fin (vide : jusqu'à ce que vous la terminiez)</label><input id="an-end" type="datetime-local" className="input" value={f.ends_at} onChange={(e) => setF({ ...f, ends_at: e.target.value })} /></div>
        <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={f.notify} onChange={(e) => setF({ ...f, notify: e.target.checked })} />{' '}{t('Also send by e-mail to the owners of customer accounts')}</label>
        <div className="sm:col-span-2"><ErrorBox error={create.error} /></div>
        <div className="sm:col-span-2"><button className="btn-primary" disabled={create.isPending}>Publier</button></div>
      </form>
      <ErrorBox error={end.error ?? del.error} />
      {q.data.length === 0 ? <p className="text-sm text-stone-500">{t('No announcement published.')}</p> : (
        <div className="card divide-y divide-stone-100">{q.data.map((a: any) => { const L = LEVELS[a.level]; return (
          <div key={a.id} className="flex flex-wrap items-start justify-between gap-3 p-3 text-sm">
            <div className="min-w-0">
              <div className="font-medium"><span className={`mr-2 rounded border px-1.5 py-0.5 text-xs ${L.cls}`}>{L.label}</span>{a.title}{a.ended && <span className="ml-2 text-xs text-stone-500">{t('ended')}</span>}</div>
              <div className="text-xs text-stone-500">{fmtDate(a.starts_at)} → {a.ends_at ? fmtDate(a.ends_at) : t('no planned end')} · par {a.author ?? '—'}</div>
            </div>
            <div className="flex gap-1">
              {!a.ended && <button className="btn-ghost" onClick={() => end.mutate(a.id)}>Terminer</button>}
              <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Supprimer l'annonce « ${a.title} » ?`)) del.mutate(a.id); }}>{t('Delete')}</button>
            </div>
          </div>
        ); })}</div>
      )}
    </>
  );
}
