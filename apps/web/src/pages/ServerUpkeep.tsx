import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, CircleHelp } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ConfirmByName, fmtDate, useToast } from '../components/ui';
import { t } from '../i18n';

const fmtMb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go` : `${Math.round(mb).toLocaleString('fr-FR')} Mo`);

const FIELDS = { builds: ['build_concurrency', 'build_timeout_min'], cleanup: ['cleanup_enabled', 'cleanup_disk_pct', 'cleanup_build_cache_hours'] };

/** One server: its builds at the same time, or the automatic cleaning of its disk with the volumes no site owns any more. */
export function ServerUpkeep({ serverId, canEdit, part }: { serverId: number; canEdit: boolean; part: 'builds' | 'cleanup' }) {
  const toast = useToast();
  const key = ['servers', serverId, 'upkeep'];
  const q = useQuery({
    queryKey: key, queryFn: () => get(`/servers/${serverId}/upkeep`),
    refetchInterval: (query) => ((query.state.data as any)?.cleanups?.some((o: any) => ['queued', 'running'].includes(o.status)) ? 4_000 : 30_000),
  });
  const [form, setForm] = useState<any>(null);
  useEffect(() => { if (q.data && !form) setForm(q.data.settings); }, [q.data, form]);
  const save = useMutation({
    mutationFn: (b: any) => api('PUT', `/servers/${serverId}/upkeep`, b),
    onSuccess: () => { toast(t('Saved')); queryClient.invalidateQueries({ queryKey: key }); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  const clean = useMutation({
    mutationFn: () => post(`/servers/${serverId}/docker-cleanup`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data || !form) return null;
  const d = q.data;
  // An automatic one that waits for a quieter server does not prevent asking for it now.
  const busy = d.cleanups.some((o: any) => o.status === 'running' || (o.status === 'queued' && o.manual));
  const last = d.last_cleanup;
  const mine = Object.fromEntries(FIELDS[part].map((k) => [k, form[k]]));
  const changed = FIELDS[part].some((k) => form[k] !== d.settings[k]);
  const num = (k: string, min: number, max: number) => (
    <input id={`upkeep-${k}`} type="number" className="input w-24" min={min} max={max} disabled={!canEdit} value={form[k]}
      onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} />
  );
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="upkeep">
      {part === 'builds' ? (
        <div className="space-y-3">
          <div>
            <h3 id="upkeep" className="font-semibold">{t('Builds')}</h3>
            <p className="mt-0.5 text-stone-600">{t('How many sites this server builds at the same time.')}</p>
          </div>
          <p className="text-stone-600">{t('Right now: {running} running, {queued} waiting.', { running: d.builds.running, queued: d.builds.queued })}</p>
          <div className="flex flex-wrap items-end gap-4">
            <div><label className="label" htmlFor="upkeep-build_concurrency">{t('At the same time')}</label>{num('build_concurrency', 1, 16)}</div>
            <div><label className="label" htmlFor="upkeep-build_timeout_min">{t('Longest build (min)')}</label>{num('build_timeout_min', 5, 240)}</div>
          </div>
          <p className="text-xs text-stone-500">{t('Further builds wait their turn. A build past the limit is stopped and the previous version stays online.')}</p>
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <h3 id="upkeep" className="font-semibold">{t('Automatic cleaning')}</h3>
            <p className="mt-0.5 text-stone-600">{t('Navirack makes room by itself when the disk fills up.')}</p>
          </div>
          <label className="flex items-center gap-2"><input type="checkbox" disabled={!canEdit} checked={form.cleanup_enabled} onChange={(e) => setForm({ ...form, cleanup_enabled: e.target.checked })} />
            {t('Clean automatically (checked every hour)')}</label>
          <div className="flex flex-wrap items-end gap-4">
            <div><label className="label" htmlFor="upkeep-cleanup_disk_pct">{t('When the disk is over (%)')}</label>{num('cleanup_disk_pct', 50, 95)}</div>
            <div><label className="label" htmlFor="upkeep-cleanup_build_cache_hours">{t('Keep build cache (hours)')}</label>{num('cleanup_build_cache_hours', 1, 720)}</div>
          </div>
          <p className="text-xs text-stone-500">{t('Removes untagged images, old build cache and leftover tool containers. Never the images a site runs or can roll back to, never a volume.')}</p>
          <p className="text-stone-600">
            {!last ? t('No cleanup yet.') : last.skipped
              ? t('Last check {at}: disk at {pct} %, nothing to clean.', { at: fmtDate(last.at), pct: last.diskPctBefore })
              : t('Last cleanup {at}: {freed} freed, disk {before} % → {after} %.', { at: fmtDate(last.at), freed: fmtMb(last.reclaimedMb), before: last.diskPctBefore, after: last.diskPctAfter })}
          </p>
          {d.cleanups[0]?.status === 'failed' && <p className="text-xs text-red-700">{t('Last cleanup failed: {error}', { error: d.cleanups[0].error })}</p>}
          {canEdit && <button type="button" className="btn-ghost" disabled={busy || clean.isPending || !d.online} onClick={() => clean.mutate()}>{busy ? t('Cleaning…') : t('Clean now')}</button>}
        </div>
      )}
      {canEdit && <div className="mt-4 flex justify-end"><button type="button" className="btn" disabled={!changed || save.isPending} onClick={() => save.mutate(mine)}>{t('Save')}</button></div>}
      {part === 'cleanup' && <OrphanVolumes serverId={serverId} canEdit={canEdit} />}
    </section>
  );
}

function OrphanVolumes({ serverId, canEdit }: { serverId: number; canEdit: boolean }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<any>(null);
  const key = ['servers', serverId, 'volumes'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/servers/${serverId}/volumes`), enabled: open });
  const del = useMutation({
    mutationFn: (name: string) => api('DELETE', `/servers/${serverId}/volumes/${encodeURIComponent(name)}`, { confirm: name }),
    onSuccess: () => { toast(t('Volume removed')); setTarget(null); queryClient.invalidateQueries({ queryKey: key }); },
  });
  const orphans = (q.data?.volumes ?? []).filter((v: any) => v.orphan);
  return (
    <div className="mt-4 border-t border-stone-100 pt-3">
      <button type="button" className="text-sm font-medium text-brand-700 hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>{t('Volumes left without a site')}</button>
      {open && (!q.data ? <p className="mt-2 text-stone-500">{t('Loading…')}</p> : !q.data.available ? <p className="mt-2 text-stone-500">{q.data.error}</p> : (
        <div className="mt-2">
          <p className="text-xs text-stone-500">{t('{total} Navirack volumes on this server. Listed below: the ones of an environment the panel no longer knows, mounted by no container. They are never removed automatically.', { total: q.data.volumes.length })}</p>
          {orphans.length === 0 ? <p className="mt-2 text-stone-600">{t('None.')}</p> : (
            <ul className="mt-2 divide-y divide-stone-100">{orphans.map((v: any) => (
              <li key={v.name} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0"><div className="truncate font-mono text-xs">{v.name}</div><div className="text-xs text-stone-500">{t('environment {env}', { env: v.env })}{v.created && ` · ${fmtDate(v.created)}`}</div></div>
                {canEdit && <button type="button" className="btn-ghost text-red-700" onClick={() => setTarget(v)}>{t('Remove…')}</button>}
              </li>
            ))}</ul>
          )}
        </div>
      ))}
      {target && <ConfirmByName open onClose={() => setTarget(null)} title={t('Remove a volume')} name={target.name} action={t('Remove for good')}
        description={t('Its files are deleted from the server. Take a copy first if in doubt: this cannot be undone.')}
        pending={del.isPending} error={del.error} onConfirm={() => del.mutate(target.name)} />}
    </div>
  );
}

const CHECKS: Record<string, string> = { cpu: t('CPU'), load: t('Load'), memory: t('Memory'), disk: t('Disk'), 'disk-forecast': t('Disk trend') };

/** Health monitor of the panel's host: each check against its threshold, and the thresholds. */
export function HealthMonitor({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['server', 'health'], queryFn: () => get('/server/health'), refetchInterval: 60_000 });
  const [form, setForm] = useState<any>(null);
  useEffect(() => { if (q.data && !form) setForm(q.data.thresholds); }, [q.data, form]);
  const save = useMutation({
    mutationFn: (b: any) => api('PUT', '/server/health', b),
    onSuccess: (r: any) => { toast(t('Saved')); queryClient.setQueryData(['server', 'health'], r); setForm(r.thresholds); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data || !form) return null;
  const changed = JSON.stringify(form) !== JSON.stringify(q.data.thresholds);
  const field = (k: string, label: string, min: number, max: number, step = 1) => (
    <div><label className="label" htmlFor={`health-${k}`}>{label}</label>
      <input id={`health-${k}`} type="number" className="input w-24" min={min} max={max} step={step} disabled={!canEdit} value={form[k]} onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} /></div>
  );
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="health">
      <h3 id="health" className="font-semibold">{t('Health monitor')}</h3>
      <p className="mb-3 mt-0.5 text-stone-600">{t('The team gets an e-mail when a check passes its threshold (at most every 6 hours while it lasts), and when it is over.')}</p>
      <ul className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">{q.data.checks.map((c: any) => (
        <li key={c.kind} className={`rounded-lg border p-3 ${c.status === 'alert' ? 'border-red-200 bg-red-50' : 'border-stone-200'}`}>
          <div className="flex items-center gap-1.5 font-medium">
            {c.status === 'alert' ? <CircleAlert className="h-4 w-4 text-red-600" aria-hidden /> : c.status === 'ok' ? <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden /> : <CircleHelp className="h-4 w-4 text-stone-400" aria-hidden />}
            {CHECKS[c.kind] ?? c.kind}<span className="sr-only">{c.status === 'alert' ? t('alert') : c.status === 'ok' ? t('normal') : t('unknown')}</span>
          </div>
          <p className="mt-1 text-xs text-stone-600">{c.text}</p>
        </li>
      ))}</ul>
      <div className="flex flex-wrap items-end gap-4">
        {field('cpuPct', t('CPU (%)'), 50, 100)}
        {field('cpuMinutes', t('for (min)'), 2, 60)}
        {field('loadPerCpu', t('Load per processor'), 0.5, 20, 0.5)}
        {field('memPct', t('Memory (%)'), 50, 99)}
        {field('diskPct', t('Disk (%)'), 50, 99)}
        {field('diskForecastDays', t('Full within (days, 0 = off)'), 0, 90)}
        <label className="flex items-center gap-2 pb-2"><input type="checkbox" disabled={!canEdit} checked={form.notifyRecovery} onChange={(e) => setForm({ ...form, notifyRecovery: e.target.checked })} />{t('Say when it is over')}</label>
        {canEdit && <button type="button" className="btn ml-auto" disabled={!changed || save.isPending} onClick={() => save.mutate(form)}>{t('Save')}</button>}
      </div>
    </section>
  );
}

const CHECK_TONE: Record<string, string> = { ok: 'text-emerald-700', warn: 'text-amber-700', fail: 'text-red-700' };
const CHECK_LABEL: Record<string, string> = {
  docker: 'Docker', compose: 'Docker Compose', nftables: 'nftables', restic: 'restic', disk: t('Disk used'), memory: t('Memory'), swap: t('Swap'),
  time: t('Clock'), 'port-80': t('Port 80 (HTTP)'), 'port-443': t('Port 443 (HTTPS)'),
};

/** systemd services of the server and a validation run on the server itself. */
export function HostServices({ serverId, canEdit }: { serverId: number; canEdit: boolean }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const key = ['servers', serverId, 'services'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/servers/${serverId}/services`), enabled: open, retry: false });
  const v = useMutation({ mutationFn: () => get(`/servers/${serverId}/validation`), onError: (e: any) => toast(e.message, 'error') });
  const act = useMutation({
    mutationFn: ({ unit, action }: { unit: string; action: string }) => post(`/servers/${serverId}/services/${encodeURIComponent(unit)}/${action}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  const btn = (unit: string, action: string, label: string) => (
    <button type="button" className="btn-ghost px-2 py-1 text-xs" disabled={act.isPending} onClick={() => {
      if ((action === 'stop' || action === 'disable') && !confirm(t('{action} {unit}?', { action: label, unit }))) return;
      act.mutate({ unit, action });
    }}>{label}</button>
  );
  return (
    <section className="card mb-6 p-4 text-sm" aria-labelledby="host-services">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="host-services" className="font-semibold">{t('System and validation')}</h3>
          <p className="mt-0.5 text-stone-600">{t('The services of the server and a check of what Navirack needs on it.')}</p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn-ghost" disabled={v.isPending} onClick={() => { setOpen(true); v.mutate(); }}>{v.isPending ? t('Checking…') : t('Check the server')}</button>
          {!open && <button type="button" className="btn-ghost" onClick={() => setOpen(true)}>{t('Show the services')}</button>}
        </div>
      </div>
      {v.data && (
        <ul className="mt-3 grid gap-1 sm:grid-cols-2" aria-label={t('Validation')}>
          {v.data.checks.map((c: any) => (
            <li key={c.id}><span className={`mr-2 text-xs font-semibold uppercase ${CHECK_TONE[c.status]}`}>{c.status === 'ok' ? 'OK' : c.status === 'warn' ? t('Warning') : t('Problem')}</span>
              {CHECK_LABEL[c.id] ?? c.id} <span className="text-stone-500">· {c.detail}</span></li>
          ))}
        </ul>
      )}
      {open && q.error && <p className="mt-3 text-red-700">{(q.error as Error).message}</p>}
      {open && q.data && (
        <div className="mt-3 relative overflow-x-auto">
          <table className="w-full text-left">
            <thead className="text-xs text-stone-500"><tr><th className="py-1 pr-3">{t('Service')}</th><th className="pr-3">{t('State')}</th><th className="pr-3">{t('At start-up')}</th><th /></tr></thead>
            <tbody className="divide-y divide-stone-100">
              {q.data.services.map((s: any) => (
                <tr key={s.unit}>
                  <td className="py-1.5 pr-3"><span className="font-mono">{s.unit.replace(/\.service$/, '')}</span>{s.description && <div className="text-xs text-stone-500">{s.description}</div>}</td>
                  <td className={`pr-3 ${s.active === 'active' ? 'text-emerald-700' : s.active === 'failed' ? 'text-red-700' : 'text-stone-600'}`}>{s.active}{s.sub && s.sub !== s.active ? ` (${s.sub})` : ''}</td>
                  <td className="pr-3 text-stone-600">{s.enabled || '—'}</td>
                  <td className="whitespace-nowrap text-right">
                    {canEdit && (<>
                      {s.active === 'active' ? btn(s.unit, 'restart', t('Restart')) : btn(s.unit, 'start', t('Start'))}
                      {!s.protected && s.active === 'active' && btn(s.unit, 'stop', t('Stop'))}
                      {!s.protected && (s.enabled === 'enabled' ? btn(s.unit, 'disable', t('Disable')) : s.enabled === 'disabled' && btn(s.unit, 'enable', t('Enable')))}
                    </>)}
                    {s.protected && <span className="ml-1 text-xs text-stone-500" title={t('Needed by the server: never stopped from the panel')}>{t('essential')}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
