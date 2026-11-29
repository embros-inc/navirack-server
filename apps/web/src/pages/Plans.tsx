import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, Modal, PageHeader, useToast } from '../components/ui';
import { useMe } from '../me';

const FIELDS: [string, string, 'int' | 'num' | 'text' | 'bool', string?][] = [
  ['name', 'Nom', 'text'], ['max_sites', 'Sites maximum', 'int'], ['cpu_limit', 'Processeur (cœurs)', 'num'], ['memory_mb', 'Mémoire par site (Mo)', 'int'],
  ['disk_mb', 'Disque (Mo)', 'int'], ['php_memory_max', 'memory_limit PHP maximal', 'text', 'ex. 512M'], ['backup_retention_days', 'Rétention des sauvegardes (jours)', 'int'], ['backups_per_day_max', 'Sauvegardes par jour (maximum)', 'int'],
  ['mail_per_hour', 'E-mails envoyés par heure (sites)', 'int'], ['mail_per_day', 'E-mails envoyés par jour (sites)', 'int'],
  ['mailboxes_max', 'Boîtes mail', 'int'], ['mailbox_quota_mb', 'Taille max. d\'une boîte (Mo)', 'int'], ['allow_sleep', 'Mise en veille automatique autorisée', 'bool'],
];
const empty = { disabled_features: [] as string[], name: '', max_sites: 5, cpu_limit: 1, memory_mb: 1024, disk_mb: 10240, php_memory_max: '256M', backup_retention_days: 14, backups_per_day_max: 4, mail_per_hour: 100, mail_per_day: 500, mailboxes_max: 10, mailbox_quota_mb: 2048, allow_sleep: true };
const go = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} Go` : `${mb} Mo`);

export function PlansPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['plans'], queryFn: () => get('/plans') });
  const features = useQuery({ queryKey: ['features'], queryFn: () => get('/features') });
  const [form, setForm] = useState<any>(null);
  const save = useMutation({
    mutationFn: (f: any) => { const { id, clients, max_sites_used, created_at, ...body } = f; return id ? api('PUT', `/plans/${id}`, body) : post('/plans', body); },
    onSuccess: () => { toast('Forfait enregistré. Les nouvelles limites s\'appliquent au prochain déploiement de chaque site.'); setForm(null); queryClient.invalidateQueries({ queryKey: ['plans'] }); },
  });
  const admin = me.role === 'superadmin';
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title="Forfaits" subtitle="Limites appliquées aux sites de chaque client." actions={admin && <button className="btn-primary" onClick={() => setForm({ ...empty })}><Plus className="h-4 w-4" />Nouveau forfait</button>} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {q.data.map((p: any) => (
          <section key={p.id} className="card flex flex-col p-5">
            <div className="mb-3 flex items-start justify-between gap-2">
              <div><h2 className="text-lg font-semibold">{p.name}</h2><p className="text-xs text-stone-500">{p.clients} client(s)</p></div>
              {admin && <button className="rounded-md p-2 text-stone-500 hover:bg-stone-100" aria-label={`Modifier ${p.name}`} onClick={() => setForm({ ...p, cpu_limit: Number(p.cpu_limit) })}><Pencil className="h-4 w-4" /></button>}
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
              <dt className="text-stone-500">Sites</dt><dd className="tabular-nums">{p.max_sites}</dd>
              <dt className="text-stone-500">Processeur</dt><dd className="tabular-nums">{Number(p.cpu_limit)} cœur(s)</dd>
              <dt className="text-stone-500">Mémoire / site</dt><dd className="tabular-nums">{go(p.memory_mb)}</dd>
              <dt className="text-stone-500">Disque</dt><dd className="tabular-nums">{go(p.disk_mb)}</dd>
              <dt className="text-stone-500">PHP memory_limit max.</dt><dd className="font-mono text-xs">{p.php_memory_max}</dd>
              <dt className="text-stone-500">Sauvegardes</dt><dd className="tabular-nums">{p.backups_per_day_max}/jour · {p.backup_retention_days} j</dd>
              <dt className="text-stone-500">Boîtes mail</dt><dd className="tabular-nums">{p.mailboxes_max} × {go(p.mailbox_quota_mb)}</dd>
              <dt className="text-stone-500">Envois des sites</dt><dd className="tabular-nums">{p.mail_per_hour}/h · {p.mail_per_day}/j</dd>
              <dt className="text-stone-500">Mise en veille</dt><dd>{p.allow_sleep ? 'oui' : 'non'}</dd>
              <dt className="text-stone-500">Fonctionnalités</dt><dd>{p.disabled_features?.length ? `${(features.data?.length ?? 0) - p.disabled_features.length} / ${features.data?.length ?? '…'}` : 'toutes'}</dd>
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
            <fieldset className="sm:col-span-2"><legend className="label">Fonctionnalités incluses</legend>
              <div className="grid gap-1 sm:grid-cols-2">{features.data?.map((f: any) => (
                <label key={f.key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!(form.disabled_features ?? []).includes(f.key)}
                  onChange={(e) => { const off = (form.disabled_features ?? []).filter((k: string) => k !== f.key); setForm({ ...form, disabled_features: e.target.checked ? off : [...off, f.key] }); }} />{f.label}</label>
              ))}</div>
            </fieldset>
            <div className="sm:col-span-2"><ErrorBox error={save.error} /></div>
            <div className="flex justify-end gap-2 sm:col-span-2"><button type="button" className="btn-ghost" onClick={() => setForm(null)}>Annuler</button><button className="btn-primary" disabled={save.isPending}>Enregistrer</button></div>
          </form>
        )}
      </Modal>
    </>
  );
}
