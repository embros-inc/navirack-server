import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, Loading, PageHeader, SecretOnce, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { t } from '../i18n';

const PRESETS: [string, string][] = [['*', t('All events')], ['site', 'Sites'], ['deployment', t('Deploys')], ['backup', 'Sauvegardes'], ['security', t('Security')], ['wordpress', 'WordPress'], ['environment', 'Environnements']];

export function WebhooksPage({ embedded = false }: { embedded?: boolean }) {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['webhooks'], queryFn: () => get('/webhooks') });
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>(['*']);
  const [created, setCreated] = useState<any>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['webhooks'] });
  const create = useMutation<any>({ mutationFn: () => post('/webhooks', { url, events }), onSuccess: (w) => { setCreated(w); setUrl(''); setEvents(['*']); refresh(); } });
  const test = useMutation({ mutationFn: (id: number) => post(`/webhooks/${id}/test`), onSuccess: () => { toast(t('Test event sent (within a few seconds)')); setTimeout(refresh, 6000); } });
  const toggle = useMutation({ mutationFn: (w: any) => api('PATCH', `/webhooks/${w.id}`, { active: !w.active }), onSuccess: refresh });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/webhooks/${id}`), onSuccess: () => { toast(t('Webhook deleted')); refresh(); } });
  const pick = (k: string) => setEvents((ev) => k === '*' ? ['*'] : ev.includes(k) ? (ev.filter((x) => x !== k).length ? ev.filter((x) => x !== k) : ['*']) : [...ev.filter((x) => x !== '*'), k]);
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      {!embedded && <PageHeader title={t('Integrations')} subtitle={isStaff(me) ? t('Platform webhooks: every event of every customer.') : t('Receive the events of your sites in your own tool (Slack, n8n, Zapier, script…).')} />}
      <form className="card mb-4 max-w-3xl space-y-3 p-4" onSubmit={(e) => { e.preventDefault(); setCreated(null); create.mutate(); }}>
        <div><label className="label" htmlFor="wh-url">{t('Receiving address')}</label><input id="wh-url" className="input" type="url" placeholder="https://exemple.ci/webhooks/navirack" value={url} onChange={(e) => setUrl(e.target.value)} required /></div>
        <div><div className="label">{t('Events')}</div><div className="flex flex-wrap gap-2">{PRESETS.map(([k, label]) => (
          <button type="button" key={k} onClick={() => pick(k)} className={`rounded-full border px-3 py-1 text-xs ${events.includes(k) ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-stone-200 text-stone-600'}`}>{label}</button>
        ))}</div></div>
        <ErrorBox error={create.error} />
        <button className="btn-primary" disabled={create.isPending}>{t('Add')}</button>
      </form>
      {created && <div className="mb-4 max-w-3xl"><SecretOnce label={t('Signing secret (header X-Navirack-Signature: sha256=HMAC of the body)')} value={created.secret} /></div>}
      <ErrorBox error={test.error ?? toggle.error ?? del.error} />
      {q.data.length === 0 ? <p className="text-sm text-stone-500">Aucun webhook.</p> : (
        <div className="card max-w-3xl divide-y divide-stone-100">{q.data.map((w: any) => (
          <div key={w.id} className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
            <div className="min-w-0">
              <div className="truncate font-mono text-xs">{w.url}</div>
              <div className="text-xs text-stone-500">{w.events.map((e: string) => PRESETS.find(([k]) => k === e)?.[1] ?? e).join(', ')} · {w.active ? 'actif' : 'en pause'}
                {w.last_delivery_at && <> · dernier envoi {fmtDate(w.last_delivery_at)} <span className={w.last_status >= 200 && w.last_status < 300 ? 'text-emerald-700' : 'text-red-700'}>({w.last_status || 'erreur'})</span></>}
                {w.failed > 0 && <span className="text-red-700"> · {w.failed} échec(s) définitif(s)</span>}{w.queued > 0 && <> · {w.queued} en attente</>}</div>
            </div>
            <div className="flex gap-1">
              <button className="btn-ghost" onClick={() => test.mutate(w.id)}>Tester</button>
              <button className="btn-ghost" onClick={() => toggle.mutate(w)}>{w.active ? 'Pause' : 'Reprendre'}</button>
              <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Delete the webhook to {url}?', { url: w.url }))) del.mutate(w.id); }}>{t('Delete')}</button>
            </div>
          </div>
        ))}</div>
      )}
    </>
  );
}
