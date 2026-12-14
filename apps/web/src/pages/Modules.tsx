import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtDate, Loading, PageHeader, SecretOnce, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

const HOOK_LABEL: Record<string, string> = { 'before:site.create': t('before site creation'), 'before:deploy': t('before deploy'), 'before:file.write': t('before file write') };
const API_LABEL: Record<string, string> = { none: 'aucun', read: 'lecture', write: t('read and write') };

export function ModulesPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['modules'], queryFn: () => get('/modules') });
  const [url, setUrl] = useState('');
  const [installed, setInstalled] = useState<any>(null);
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['modules'] }); queryClient.invalidateQueries({ queryKey: ['modules-menu'] }); };
  const install = useMutation({ mutationFn: () => post('/modules', { base_url: url.trim() }), onSuccess: (r) => { setInstalled(r); setUrl(''); refresh(); } });
  const patch = useMutation({ mutationFn: ({ id, ...b }: any) => api('PATCH', `/modules/${id}`, b), onSuccess: () => { toast(t('Module updated')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const reread = useMutation({ mutationFn: (id: string) => post(`/modules/${id}/refresh`), onSuccess: (r: any) => { toast(r.disabled_for_review ? t('Version {version}: new rights requested, module turned off until you agree', { version: r.version }) : `Version ${r.version}`); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const remove = useMutation({ mutationFn: (id: string) => api('DELETE', `/modules/${id}`), onSuccess: () => { toast(t('Module removed')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const admin = me.role === 'superadmin';
  return (
    <>
      <PageHeader title="Modules" subtitle={t('Separate services that extend the panel: events, checks before an action, API access, screens.')} />
      {admin && (
        <form className="card mb-4 flex flex-wrap items-end gap-3 p-4" onSubmit={(e) => { e.preventDefault(); install.mutate(); }}>
          <div className="min-w-64 flex-1"><label className="label" htmlFor="mod-url">{t('Module address (it publishes navirack-module.json)')}</label>
            <input id="mod-url" className="input font-mono" placeholder="http://upload-guard:8080" value={url} onChange={(e) => setUrl(e.target.value)} required /></div>
          <button className="btn-primary" disabled={install.isPending}>Installer</button>
          <div className="w-full"><ErrorBox error={install.error} /></div>
        </form>
      )}
      {installed && (
        <div className="card mb-4 space-y-2 p-4 text-sm">
          <div>Module <b>{installed.module.name}</b> {installed.module.version} installé, <b>{t('off')}</b>{t('. Give it its secret (variable')}{' '}<span className="font-mono">NAVIRACK_MODULE_SECRET</span>{t('), then turn it on.')}</div>
          <SecretOnce label={t('Signing secret')} value={installed.secret} />
          {installed.token && <SecretOnce label={t('Module API token')} value={installed.token} />}
        </div>
      )}
      {!q.data ? <Loading error={q.error} /> : q.data.length === 0 ? <Empty>{t('No module installed. Example provided: modules/upload-guard in the repository.')}</Empty> : (
        <ul className="space-y-3">{q.data.map((m: any) => (
          <li key={m.id} className="card p-4">
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{m.name} <span className="text-xs font-normal text-stone-500">{m.id} · {m.version}</span></div>
                {m.description && <p className="mt-0.5 text-sm text-stone-600">{m.description}</p>}
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs text-stone-600 sm:grid-cols-2">
                  <div><dt className="inline text-stone-500">{t('Events:')}{' '}</dt><dd className="inline">{m.manifest.events.length ? m.manifest.events.join(', ') : 'aucun'}</dd></div>
                  <div><dt className="inline text-stone-500">{t('Checks:')}{' '}</dt><dd className="inline">{m.manifest.hooks.length ? m.manifest.hooks.map((h: string) => HOOK_LABEL[h] ?? h).join(', ') : 'aucun'}</dd></div>
                  <div><dt className="inline text-stone-500">API : </dt><dd className="inline">{API_LABEL[m.manifest.api]}</dd></div>
                  <div><dt className="inline text-stone-500">Adresse : </dt><dd className="inline break-all font-mono">{m.base_url}</dd></div>
                </dl>
                {m.last_error && <p className="mt-2 text-xs text-amber-800">Dernière erreur ({fmtDate(m.last_error_at)}) : {m.last_error}</p>}
              </div>
              {admin && (
                <div className="flex flex-col items-end gap-2">
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={m.enabled} onChange={(e) => patch.mutate({ id: m.id, enabled: e.target.checked })} />{t('On')}</label>
                  {m.manifest.hooks.length > 0 && (
                    <label className="text-xs text-stone-600">Si le module ne répond pas{' '}
                      <select aria-label={t('Failure mode of {name}', { name: m.name })} className="rounded border border-stone-200 px-1 py-0.5" value={m.fail_mode} onChange={(e) => patch.mutate({ id: m.id, fail_mode: e.target.value })}>
                        <option value="open">laisser passer</option><option value="closed">refuser l'action</option>
                      </select></label>
                  )}
                  <div className="flex gap-1">
                    <button className="btn-ghost" onClick={() => reread.mutate(m.id)}>{t('Read the manifest again')}</button>
                    <button className="btn-ghost text-red-700" onClick={() => { if (confirm(t('Remove the module {name}? Its service account and subscriptions are deleted.', { name: m.name }))) remove.mutate(m.id); }}>{t('Remove')}</button>
                  </div>
                </div>
              )}
            </div>
          </li>
        ))}</ul>
      )}
    </>
  );
}
