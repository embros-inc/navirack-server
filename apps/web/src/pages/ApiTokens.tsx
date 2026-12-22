import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, fmtDate, PageHeader, SecretOnce, useToast } from '../components/ui';
import { hasFeature, useMe } from '../me';
import { t } from '../i18n';

/** Personal API tokens, for scripts and tools. AI agents have their own page and their own, narrower, accesses. */
export function ApiTokensPage() {
  const me = useMe();
  return (
    <div className="max-w-3xl">
      <PageHeader title={t('API tokens')} subtitle={t('To drive the panel from your scripts and tools.')} />
      {hasFeature(me, 'api_tokens') ? <ApiTokens /> : <p className="card p-5 text-sm text-stone-600">{t('Your plan does not include API tokens.')}</p>}
    </div>
  );
}

function ApiTokens() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['tokens'], queryFn: () => get('/me/tokens') });
  const [name, setName] = useState('');
  const [write, setWrite] = useState(false);
  const [days, setDays] = useState('90');
  const [created, setCreated] = useState<any>(null);
  const create = useMutation<any>({
    mutationFn: () => post('/me/tokens', { name, read_only: !write, expires_days: days === 'never' ? null : Number(days) }),
    onSuccess: (t) => { setCreated(t); setName(''); setWrite(false); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  const resume = useMutation({
    mutationFn: (id: number) => post(`/me/tokens/${id}/resume`),
    onSuccess: () => { toast(t('Token reactivated')); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  const revoke = useMutation({
    mutationFn: (id: number) => api('DELETE', `/me/tokens/${id}`),
    onSuccess: () => { toast(t('Token revoked')); queryClient.invalidateQueries({ queryKey: ['tokens'] }); },
  });
  return (
    <section className="card p-5">
      <p className="mb-3 text-sm text-stone-600">{t('Send the token in the header')}{' '}<code className="text-xs">Authorization: Bearer nvk_pat_…</code>. {t('A token has your rights, never more, and cannot change your account. Its number of requests is limited, and it is suspended when it is refused too often.')}</p>
      {created && <div className="mb-3"><SecretOnce label={t('Token “{name}”: copy it now', { name: created.name })} value={created.token} /></div>}
      <form className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]" onSubmit={(e) => { e.preventDefault(); setCreated(null); create.mutate(); }}>
        <input className="input" placeholder={t('Token name (e.g. Monitoring script)')} value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={60} required aria-label={t('Token name')} />
        <select className="input" value={days} onChange={(e) => setDays(e.target.value)} aria-label={t('Validity')}>
          <option value="30">{t('30 days')}</option><option value="90">{t('90 days')}</option><option value="365">{t('1 year')}</option>{!write && <option value="never">{t('No expiry')}</option>}
        </select>
        <button className="btn-primary" disabled={create.isPending}>{t('Create')}</button>
        <label className="flex items-center gap-2 text-sm sm:col-span-3"><input type="checkbox" checked={write} onChange={(e) => { setWrite(e.target.checked); if (e.target.checked && days === 'never') setDays('90'); }} />{' '}{t('Allow changes (otherwise read-only; such a token always expires)')}</label>
      </form>
      <ErrorBox error={create.error ?? revoke.error ?? resume.error} />
      {q.data?.length ? (
        <ul className="divide-y divide-stone-100 text-sm">{q.data.map((tok: any) => (
          <li key={tok.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="font-medium">{tok.name} <span className="font-mono text-xs font-normal text-stone-400">{tok.prefix}…</span>
                <span className={`ml-2 rounded px-1.5 py-0.5 text-xs ${tok.read_only ? 'bg-stone-100 text-stone-600' : 'bg-amber-50 text-amber-800'}`}>{tok.read_only ? t('read-only') : t('read and write')}</span>
                {tok.expired && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">{t('expired')}</span>}
                {tok.suspended_at && <span className="ml-1 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700" title={tok.suspended_reason ?? undefined}>{t('suspended')}</span>}</div>
              <div className="text-xs text-stone-500">{tok.expires_at ? t('Expires on {value}', { value: fmtDate(tok.expires_at) }) : t('No expiry')} · {tok.last_used_at ? t('used on {value}', { value: fmtDate(tok.last_used_at) }) : t('never used')}</div>
            </div>
            <div className="flex shrink-0 gap-1">
            {tok.suspended_at && <button className="btn-ghost" disabled={resume.isPending} onClick={() => { if (confirm(t('Reactivate the token “{name}”? It was suspended on {value} ({value2}). Only reactivate it if you recognise this activity.', { name: tok.name, value: fmtDate(tok.suspended_at), value2: tok.suspended_reason ?? t('too many refusals') }))) resume.mutate(tok.id); }}>{t('Reactivate')}</button>}
            <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Revoke the token “{name}”? Scripts that use it will stop working.', { name: tok.name }))) revoke.mutate(tok.id); }}>{t('Revoke')}</button>
            </div>
          </li>
        ))}</ul>
      ) : <p className="text-sm text-stone-500">{t('No token yet.')}</p>}
    </section>
  );
}
