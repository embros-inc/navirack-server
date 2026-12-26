import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { Loading, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

type Field = { key: string; label: string; hint: string; unit: string; min: number; max: number };

const GROUPS: { title: string; intro: string; fields: Field[] }[] = [
  { title: t('Background work'), intro: t('Longer pauses use less processor on a small server; shorter ones start operations sooner.'), fields: [
    { key: 'workerIntervalMs', label: t('Queue check'), hint: t('Pause between two looks at the operations queue.'), unit: 'ms', min: 250, max: 10_000 },
    { key: 'workerIdleMaxMs', label: t('Longest pause when idle'), hint: t('The pause doubles while nothing happens, up to this value.'), unit: 'ms', min: 1000, max: 60_000 },
    { key: 'schedulerTickSec', label: t('Periodic jobs check'), hint: t('How often the jobs below are looked at.'), unit: 's', min: 5, max: 300 },
  ] },
  { title: t('Heavy jobs'), intro: t('Backups, security scans, imports, copies and WordPress updates.'), fields: [
    { key: 'heavyConcurrency', label: t('At the same time'), hint: t('Raise it on a server with many processors.'), unit: '', min: 1, max: 16 },
    { key: 'busyCpuPct', label: t('Busy above (processor)'), hint: t('Automatic heavy jobs wait while the server is above this load.'), unit: '%', min: 50, max: 100 },
    { key: 'busyMemPct', label: t('Busy above (memory)'), hint: t('Same rule for the memory in use.'), unit: '%', min: 50, max: 100 },
    { key: 'transfersPerClient', label: t('Downloads per client'), hint: t('Large file downloads and database exports running at the same time for one client.'), unit: '', min: 1, max: 20 },
    { key: 'uploadMaxMb', label: t('Largest file sent'), hint: t('File manager. The file goes through the disk, not the memory.'), unit: 'MB', min: 1, max: 102_400 },
    { key: 'dbImportMaxMb', label: t('Largest database import'), hint: t('Size of the .sql or .sql.gz file. It is sent in pieces, so no other limit applies, not even the one of Cloudflare.'), unit: 'MB', min: 1, max: 10_485_760 },
    { key: 'updateWaitMin', label: t('Wait before an update of Navirack'), hint: t('An update lets the operations in progress finish, up to this long. Raise it for the import of very large sites.'), unit: 'min', min: 1, max: 10_080 },
  ] },
  { title: t('Periodic jobs'), intro: t('Each measurement and check costs a little processor and network on every run.'), fields: [
    { key: 'hostSampleMin', label: t('Server measurement'), hint: t('Processor, memory, disk and SSH access.'), unit: 'min', min: 1, max: 60 },
    { key: 'uptimeMin', label: t('Site availability'), hint: t('One HTTPS request per site. 0: never. Each site can have its own value.'), unit: 'min', min: 0, max: 1440 },
    { key: 'usageMin', label: t('Resource use per site'), hint: t('Disk and memory of each site, quota alerts.'), unit: 'min', min: 5, max: 1440 },
    { key: 'reconcileMin', label: t('Reconciliation with the engine'), hint: t('Compares the state of each site with its containers.'), unit: 'min', min: 1, max: 60 },
    { key: 'backupsCheckMin', label: t('Scheduled backups check'), hint: t('Looks for backups that are due.'), unit: 'min', min: 1, max: 60 },
    { key: 'wpUpdateHourUtc', label: t('Automatic WordPress updates'), hint: t('Hour, in UTC.'), unit: 'h UTC', min: 0, max: 23 },
  ] },
];

/** Resource settings of the panel: how hard it works in the background, to fit the machine. */
export function ResourcesSection() {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['server', 'resources'], queryFn: () => get('/server/resources') });
  const [form, setForm] = useState<Record<string, any> | null>(null);
  useEffect(() => { if (q.data && !form) setForm(q.data.settings); }, [q.data, form]);
  const save = useMutation({
    mutationFn: (body: Record<string, any>) => api('PUT', '/server/resources', body),
    onSuccess: (r: any) => { setForm(r.settings); queryClient.setQueryData(['server', 'resources'], r); toast(t('Resource settings saved')); },
    onError: (e: any) => toast(e.details?.length ? `${e.message} : ${e.details.map((d: any) => d.path).join(', ')}` : e.message, 'error'),
  });
  if (!q.data || !form) return <Loading error={q.error} />;
  const defaults = q.data.defaults;
  const changed = Object.keys(form).some((k) => form[k] !== q.data.settings[k]);
  return (
    <section className="card mb-6 p-4" aria-labelledby="resources-title">
      <h3 id="resources-title" className="text-sm font-semibold">{t('Resources')}</h3>
      <p className="mb-4 text-sm text-stone-500">{t('Adjust how hard the panel works in the background to the size of this server. Sites and their builds are limited separately, by their plan.')}</p>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(form); }} className="space-y-5">
        {GROUPS.map((g) => (
          <fieldset key={g.title} disabled={!editable}>
            <legend className="text-sm font-medium">{g.title}</legend>
            <p className="mb-2 text-xs text-stone-500">{g.intro}</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {g.fields.map((f) => (
                <label key={f.key} className="block text-sm">
                  <span className="text-stone-700">{f.label}</span>
                  <span className="mt-1 flex items-center gap-2">
                    <input className="input w-28" type="number" inputMode="numeric" min={f.min} max={f.max} required value={form[f.key]}
                      onChange={(e) => setForm({ ...form, [f.key]: e.target.value === '' ? '' : Number(e.target.value) })} />
                    <span className="text-xs text-stone-500">{f.unit}</span>
                  </span>
                  <span className="mt-1 block text-xs text-stone-500">{f.hint} {form[f.key] !== defaults[f.key] && <>{t('Default: {value}', { value: `${defaults[f.key]} ${f.unit}`.trim() })}</>}</span>
                </label>
              ))}
              {g.fields[0].key === 'heavyConcurrency' && (
                <label className="flex items-start gap-2 text-sm sm:col-span-2 lg:col-span-3">
                  <input type="checkbox" className="mt-1" checked={form.deferWhenBusy} onChange={(e) => setForm({ ...form, deferWhenBusy: e.target.checked })} />
                  <span>{t('Delay automatic heavy jobs while the server is busy')} <span className="block text-xs text-stone-500">{t('They wait up to 2 hours; jobs started by hand always run.')}</span></span>
                </label>
              )}
            </div>
          </fieldset>
        ))}
        {editable ? (
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn-primary" disabled={!changed || save.isPending}>{save.isPending ? t('Saving…') : t('Save')}</button>
            <button type="button" className="btn-ghost" onClick={() => setForm({ ...defaults })}>{t('Back to defaults')}</button>
          </div>
        ) : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
      </form>
    </section>
  );
}
