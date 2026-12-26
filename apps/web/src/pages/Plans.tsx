import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, Modal, PageHeader, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

const FIELDS: [string, string, 'int' | 'num' | 'text' | 'bool', string?][] = [
  ['name', t('Name'), 'text'], ['max_sites', 'Sites maximum', 'int'], ['cpu_limit', t('CPU (cores)'), 'num'], ['memory_mb', t('Memory per site (MB)'), 'int'],
  ['disk_mb', 'Disque (Mo)', 'int'], ['php_memory_max', 'memory_limit PHP maximal', 'text', 'ex. 512M'], ['backup_retention_days', t('Backup retention (days)'), 'int'], ['backups_per_day_max', t('Backups per day (maximum)'), 'int'],
  ['mail_per_hour', t('E-mails sent per hour (sites)'), 'int'], ['mail_per_day', t('E-mails sent per day (sites)'), 'int'],
  ['mailboxes_max', t('Mailboxes'), 'int'], ['mailbox_quota_mb', t('Max mailbox size (MB)'), 'int'], 
  ['services_max', t('Services (maximum)'), 'int'], ['services_cpu', t('Services: processor cores in all'), 'num'], ['services_memory_mb', t('Services: memory in all (MB)'), 'int'], ['services_disk_mb', t('Services: disk in all (MB)'), 'int'],
  ['allow_sleep', t('Automatic sleep allowed'), 'bool'],
];
const empty = { disabled_features: ['services'] as string[], services_max: 10, services_cpu: 2, services_memory_mb: 2048, services_disk_mb: 10240, name: '', max_sites: 5, cpu_limit: 1, memory_mb: 1024, disk_mb: 10240, php_memory_max: '256M', backup_retention_days: 14, backups_per_day_max: 4, mail_per_hour: 100, mail_per_day: 500, mailboxes_max: 10, mailbox_quota_mb: 2048, allow_sleep: true };
const go = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} Go` : `${mb} Mo`);

export function PlansPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans') });
  const features = useQuery({ queryKey: ['features'], queryFn: () => get('/features') });
  const [form, setForm] = useState<any>(null);
  const save = useMutation({
    mutationFn: (f: any) => { const { id, clients, max_sites_used, created_at, ...body } = f; return id ? api('PUT', `/plans/${id}`, body) : post('/plans', body); },
    onSuccess: () => { toast(t('Plan saved. The new limits apply at each site\'s next deploy.')); setForm(null); queryClient.invalidateQueries({ queryKey: ['plans'] }); },
  });
  const admin = me.role === 'superadmin';
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title="Forfaits" subtitle={t('Limits applied to each customer\'s sites.')} actions={admin && <button className="btn-primary" onClick={() => setForm({ ...empty })}><Plus className="h-4 w-4" />Nouveau forfait</button>} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {q.data.map((p: any) => (
          <section key={p.id} className="card flex flex-col p-5">
            <div className="mb-3 flex items-start justify-between gap-2">
              <div><h2 className="text-lg font-semibold">{p.name}</h2><p className="text-xs text-stone-500">{p.clients} client(s)</p></div>
              {admin && <button className="rounded-md p-2 text-stone-500 hover:bg-stone-100" aria-label={`Modifier ${p.name}`} onClick={() => setForm({ ...p, cpu_limit: Number(p.cpu_limit), services_cpu: Number(p.services_cpu) })}><Pencil className="h-4 w-4" /></button>}
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
              <dt className="text-stone-500">Sites</dt><dd className="tabular-nums">{p.max_sites}</dd>
              <dt className="text-stone-500">Processeur</dt><dd className="tabular-nums">{Number(p.cpu_limit)} cœur(s)</dd>
              <dt className="text-stone-500">{t('Memory / site')}</dt><dd className="tabular-nums">{go(p.memory_mb)}</dd>
              <dt className="text-stone-500">Disque</dt><dd className="tabular-nums">{go(p.disk_mb)}</dd>
              <dt className="text-stone-500">PHP memory_limit max.</dt><dd className="font-mono text-xs">{p.php_memory_max}</dd>
              <dt className="text-stone-500">Sauvegardes</dt><dd className="tabular-nums">{p.backups_per_day_max}/jour · {p.backup_retention_days} j</dd>
              <dt className="text-stone-500">{t('Mailboxes')}</dt><dd className="tabular-nums">{p.mailboxes_max} × {go(p.mailbox_quota_mb)}</dd>
              <dt className="text-stone-500">{t('Site sending')}</dt><dd className="tabular-nums">{p.mail_per_hour}/h · {p.mail_per_day}/j</dd>
              {!p.disabled_features?.includes('services') && <><dt className="text-stone-500">{t('Services')}</dt><dd className="tabular-nums">{p.services_max} · {go(p.services_memory_mb)} · {t('{n} core(s)', { n: Number(p.services_cpu) })} · {go(p.services_disk_mb)}</dd></>}
              <dt className="text-stone-500">Mise en veille</dt><dd>{p.allow_sleep ? 'oui' : 'non'}</dd>
              <dt className="text-stone-500">{t('Features')}</dt><dd>{p.disabled_features?.length ? `${(features.data?.length ?? 0) - p.disabled_features.length} / ${features.data?.length ?? '…'}` : 'toutes'}</dd>
            </dl>
            {p.disabled_features?.length > 0 && <p className="mt-2 text-xs text-stone-500">Non incluses : {p.disabled_features.map((k: string) => features.data?.find((f: any) => f.key === k)?.label ?? k).join(', ')}</p>}
          </section>
        ))}
      </div>
      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? `Modifier « ${form.name} »` : 'Nouveau forfait'}>
        {form && (
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(form); }}>
            {FIELDS.map(([k, label, type, ph]) => type === 'bool' ? (
              <label key={k} className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={!!form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.checked })} />{label}</label>
            ) : (
              <div key={k} className={k === 'name' ? 'sm:col-span-2' : ''}>
                <label className="label" htmlFor={`plan-${k}`}>{label}</label>
                <input id={`plan-${k}`} className="input" placeholder={ph} type={type === 'text' ? 'text' : 'number'} step={type === 'num' ? '0.25' : '1'} value={form[k] ?? ''}
                  onChange={(e) => setForm({ ...form, [k]: type === 'text' ? e.target.value : Number(e.target.value) })} required />
                {(save.error as any)?.details?.find?.((d: any) => d.path === k) && <p className="mt-1 text-xs text-red-600">{(save.error as any).details.find((d: any) => d.path === k).message}</p>}
                {(save.error as any)?.details?.[k] && typeof (save.error as any).details[k] === 'string' && <p className="mt-1 text-xs text-red-600">{(save.error as any).details[k]}</p>}
              </div>
            ))}
            <fieldset className="sm:col-span-2"><legend className="label">{t('Included features')}</legend>
              <div className="grid gap-1 sm:grid-cols-2">{features.data?.map((f: any) => (
                <label key={f.key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!(form.disabled_features ?? []).includes(f.key)}
                  onChange={(e) => { const off = (form.disabled_features ?? []).filter((k: string) => k !== f.key); setForm({ ...form, disabled_features: e.target.checked ? off : [...off, f.key] }); }} />{f.label}</label>
              ))}</div>
            </fieldset>
            <div className="sm:col-span-2"><ErrorBox error={save.error} /></div>
            <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={() => setForm(null)}>{t('Cancel')}</button><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button></div>
          </form>
        )}
      </Modal>
    </>
  );
}
