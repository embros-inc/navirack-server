import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { useToast } from './ui';
import { Link } from 'react-router';
import { t } from '../i18n';

/** Databases of an environment created next to it by the engine (Redis/Valkey, PostgreSQL). */
export function ServicesSection({ envId, canEdit }: { envId: number; canEdit: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'services'], queryFn: () => get(`/environments/${envId}/services`) });
  const refresh = () => { queryClient.invalidateQueries({ queryKey: ['env', envId] }); };
  const add = useMutation({ mutationFn: (kind: string) => post(`/environments/${envId}/services`, { kind }), onSuccess: (r: any) => { toast(t('Database created, variable {env_var} added, redeploy started', { env_var: r.env_var })); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const del = useMutation({ mutationFn: ({ id, confirm }: { id: number; confirm: string }) => api('DELETE', `/environments/${envId}/services/${id}`, { confirm }), onSuccess: () => { toast(t('Database deleted')); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  // With the Navirack engine, databases and caches are services like any other (the Services tab): this section only
  // stays for the Coolify connector, whose one-click databases the services cannot replace.
  const svc = useQuery({ queryKey: ['service-catalog'], queryFn: () => get('/service-catalog') });
  if (svc.data?.available) return (
    <section className="card mt-6 flex flex-wrap items-center justify-between gap-3 p-4">
      <p className="text-sm text-stone-600">{t('Databases and caches (PostgreSQL, Redis…) are now added in the Services tab, with every other service.')}</p>
      <Link className="btn-ghost" to={`/environments/${envId}/services`}>{t('Open the Services tab')}</Link>
    </section>
  );
  if (!q.data || !q.data.available || !svc.data) return null;
  const used = new Set(q.data.services.map((s: any) => s.kind));
  return (
    <section className="card mt-6 space-y-3 p-4" aria-labelledby="svc-h">
      <h2 id="svc-h" className="text-sm font-semibold">{t('Databases and caches next to the site')}</h2>
      <p className="text-sm text-stone-600">{t('Created on the same server, with no public port: only this environment gets their address (variable below).')}</p>
      {q.data.services.map((s: any) => (
        <div key={s.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-stone-200 p-2 text-sm">
          <span className="font-medium">{s.label}</span><span className="font-mono text-xs text-stone-500">{s.env_var}</span>
          {canEdit && <button className="btn-ghost ml-auto text-red-700" onClick={() => { const c = prompt(t('The data will be lost. Type {env_var} to confirm:', { env_var: s.env_var })); if (c) del.mutate({ id: s.id, confirm: c }); }}>{t('Delete')}</button>}
        </div>
      ))}
      {canEdit && <div className="flex flex-wrap gap-2">{q.data.kinds.filter((k: any) => !used.has(k.kind)).map((k: any) => (
        <button key={k.kind} className="btn-ghost" disabled={add.isPending} onClick={() => add.mutate(k.kind)}>Ajouter {k.label}</button>
      ))}</div>}
    </section>
  );
}
