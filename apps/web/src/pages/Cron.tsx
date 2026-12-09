import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Clock, History, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { useCan } from '../can';
import { Empty, ErrorBox, fmtDate, Loading, Modal, Status, useToast } from '../components/ui';
import { t } from '../i18n';

const FREQUENCIES: [string, string][] = [
  ['*/5 * * * *', t('Every 5 minutes')], ['*/15 * * * *', t('Every 15 minutes')], ['0 * * * *', t('Every hour')],
  ['0 */6 * * *', t('Every 6 hours')], ['0 3 * * *', t('Every night at 3:00 (UTC)')], ['0 4 * * 1', t('Every Monday at 4:00 (UTC)')], ['0 2 1 * *', t('On the 1st of the month at 2:00 (UTC)')],
];
const PRESETS: { label: string; name: string; schedule: string; command: string }[] = [
  { label: t('WordPress: scheduled tasks (wp-cron)'), name: 'WP-Cron', schedule: '*/15 * * * *', command: 'wp cron event run --due-now' },
  { label: 'Laravel : planificateur', name: 'Laravel scheduler', schedule: '*/5 * * * *', command: 'php artisan schedule:run' },
  { label: t('PHP script every night'), name: 'Script nocturne', schedule: '0 3 * * *', command: 'php scripts/nightly.php' },
];
type Form = { id?: number; name: string; schedule: string; custom: boolean; command: string; enabled: boolean; timeout_s: number };
const empty: Form = { name: '', schedule: '*/15 * * * *', custom: false, command: '', enabled: true, timeout_s: 300 };

export function CronTab({ envId }: { envId: number }) {
  const can = useCan();
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'cron'], queryFn: () => get(`/environments/${envId}/cron`), refetchInterval: 15_000 });
  const [form, setForm] = useState<Form | null>(null);
  const [history, setHistory] = useState<any>(null);
  const inv = () => queryClient.invalidateQueries({ queryKey: ['env', envId, 'cron'] });
  const save = useMutation({
    mutationFn: (f: Form) => {
      const body = { name: f.name, schedule: f.schedule, command: f.command, enabled: f.enabled, timeout_s: f.timeout_s };
      return f.id ? api('PUT', `/cron/${f.id}`, body) : post(`/environments/${envId}/cron`, body);
    },
    onSuccess: (r: any) => { toast(t('Task saved: {value}', { value: r.description.toLowerCase() })); setForm(null); inv(); },
  });
  const run = useMutation({
    mutationFn: (id: number) => post(`/cron/${id}/run`),
    onSuccess: (r: any, id) => { toast(r.status === 'succeeded' ? t('Run succeeded') : r.status === 'skipped' ? r.output : t('Run failed'), r.status === 'failed' ? 'error' : 'ok'); inv(); setHistory((h: any) => h?.id === id ? { ...h } : h); queryClient.invalidateQueries({ queryKey: ['cron-runs', id] }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const toggle = useMutation({ mutationFn: (j: any) => api('PUT', `/cron/${j.id}`, { name: j.name, schedule: j.schedule, command: j.command, timeout_s: j.timeout_s, enabled: !j.enabled }), onSuccess: inv });
  const del = useMutation({ mutationFn: (id: number) => api('DELETE', `/cron/${id}`), onSuccess: () => { toast(t('Task deleted')); inv(); } });
  if (!q.data) return <Loading error={q.error} />;
  const jobs: any[] = q.data.jobs;
  const edit = (j: any) => setForm({ id: j.id, name: j.name, schedule: j.schedule, custom: !FREQUENCIES.some(([v]) => v === j.schedule), command: j.command, enabled: j.enabled, timeout_s: j.timeout_s });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-stone-600">{t('Commands run automatically in the site container (same files and variables). Times in UTC. Skipped if the site is stopped.')}</p>
        {can('settings') && jobs.length < q.data.max && <button className="btn-primary shrink-0" onClick={() => setForm({ ...empty })}><Plus className="h-4 w-4" />{t('New task')}</button>}
      </div>
      {jobs.length === 0 ? <Empty>{t('No scheduled task. For WordPress, replacing wp-cron with a real scheduled task makes the site faster and more reliable.')}</Empty> : (
        <div className="card divide-y divide-stone-100">
          {jobs.map((j) => (
            <div key={j.id} className={`flex flex-wrap items-center gap-3 p-4 ${j.enabled ? '' : 'opacity-60'}`}>
              <div className="min-w-0 flex-1 basis-72">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{j.name}</span>
                  {!j.enabled && <span className="rounded bg-stone-100 px-1.5 text-xs text-stone-500">en pause</span>}
                  {j.last_run && <Status task value={j.last_run.status === 'skipped' ? 'skipped' : j.last_run.status} />}
                  {j.failures > 1 && <span className="text-xs text-red-700">{j.failures} échecs de suite</span>}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-stone-500">
                  <span className="flex items-center gap-1"><Clock className="h-3 w-3" />{j.description}</span>
                  {j.enabled && j.next_run_at && <span>prochaine : {fmtDate(j.next_run_at)}</span>}
                </div>
                <code className="mt-1 block break-all font-mono text-xs text-stone-700">{j.command}</code>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {can('settings') && <button className="btn-ghost" disabled={run.isPending} onClick={() => run.mutate(j.id)} title={t('Run now')}><Play className="h-4 w-4" /><span className="sr-only sm:not-sr-only">{t('Run')}</span></button>}
                {can('logs') && <button className="rounded-md p-2 text-stone-500 hover:bg-stone-100" aria-label={t('History of {name}', { name: j.name })} onClick={() => setHistory(j)}><History className="h-4 w-4" /></button>}
                {can('settings') && <>
                  <label className="mx-1 flex cursor-pointer items-center gap-1.5 text-xs text-stone-600"><input type="checkbox" checked={j.enabled} onChange={() => toggle.mutate(j)} />active</label>
                  <button className="rounded-md p-2 text-stone-500 hover:bg-stone-100" aria-label={`Modifier ${j.name}`} onClick={() => edit(j)}><Pencil className="h-4 w-4" /></button>
                  <button className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={`Supprimer ${j.name}`} onClick={() => { if (confirm(t('Delete the task “{name}”?', { name: j.name }))) del.mutate(j.id); }}><Trash2 className="h-4 w-4" /></button>
                </>}
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? t('Edit the task') : t('New scheduled task')}>
        {form && (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(form); }}>
            {!form.id && (
              <div><label className="label" htmlFor="cron-preset">Partir d'un modèle</label>
                <select id="cron-preset" className="input" defaultValue="" onChange={(e) => { const p = PRESETS[Number(e.target.value)]; if (p) setForm({ ...form, name: p.name, schedule: p.schedule, command: p.command, custom: false }); }}>
                  <option value="">— Aucun —</option>{PRESETS.map((p, i) => <option key={p.label} value={i}>{p.label}</option>)}
                </select></div>
            )}
            <div><label className="label" htmlFor="cron-name">{t('Name')}</label><input id="cron-name" className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required minLength={2} /></div>
            <div><label className="label" htmlFor="cron-freq">{t('Frequency')}</label>
              <select id="cron-freq" className="input" value={form.custom ? 'custom' : form.schedule} onChange={(e) => setForm(e.target.value === 'custom' ? { ...form, custom: true } : { ...form, custom: false, schedule: e.target.value })}>
                {FREQUENCIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}<option value="custom">{t('Custom (cron expression)…')}</option>
              </select>
              {form.custom && <input aria-label="Expression cron" className="input mt-2 font-mono" placeholder="min heure jour mois jour-semaine, ex. 30 2 * * 1-5" value={form.schedule} onChange={(e) => setForm({ ...form, schedule: e.target.value })} />}
              <p className="mt-1 text-xs text-stone-500">Toutes les {q.data.minInterval} minutes au plus souvent.</p></div>
            <div><label className="label" htmlFor="cron-cmd">Commande</label><textarea id="cron-cmd" rows={2} className="input font-mono text-xs" placeholder="php artisan schedule:run" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} required /></div>
            <div className="flex flex-wrap items-end gap-4">
              <div><label className="label" htmlFor="cron-timeout">{t('Maximum duration')}</label>
                <select id="cron-timeout" className="input w-40" value={form.timeout_s} onChange={(e) => setForm({ ...form, timeout_s: Number(e.target.value) })}>
                  {[60, 300, 900, 1800, 3600].map((s) => <option key={s} value={s}>{s < 3600 ? `${s / 60} min` : '1 heure'}</option>)}
                </select></div>
              <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />Active</label>
            </div>
            <ErrorBox error={save.error} />
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setForm(null)}>{t('Cancel')}</button><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button></div>
          </form>
        )}
      </Modal>
      {history && <RunsModal job={history} onClose={() => setHistory(null)} />}
    </div>
  );
}

function RunsModal({ job, onClose }: { job: any; onClose: () => void }) {
  const q = useQuery({ queryKey: ['cron-runs', job.id], queryFn: () => get(`/cron/${job.id}/runs`) });
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Modal open onClose={onClose} title={`Historique — ${job.name}`}>
      {!q.data ? <Loading error={q.error} /> : q.data.length === 0 ? <Empty>{t('Not run yet.')}</Empty> : (
        <ul className="max-h-[60vh] divide-y divide-stone-100 overflow-auto text-sm">
          {q.data.map((r: any) => (
            <li key={r.id} className="py-2">
              <button className="flex w-full items-center justify-between gap-2 text-left" onClick={() => setOpen(open === r.id ? null : r.id)}>
                <span>{fmtDate(r.started_at)} <span className="text-xs text-stone-500">{r.trigger === 'manual' ? '· manuelle' : ''}{r.exit_code != null && r.exit_code !== 0 ? ` · code ${r.exit_code}` : ''}</span></span>
                <Status task value={r.status} />
              </button>
              {open === r.id && <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-code p-3 font-mono text-[11px] text-code-ink">{r.output || '(aucune sortie)'}</pre>}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
