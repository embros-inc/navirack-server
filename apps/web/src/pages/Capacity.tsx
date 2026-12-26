import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { Loading, useToast } from '../components/ui';
import { t } from '../i18n';

type Key = 'proxyMemoryMb' | 'proxyCpus' | 'uploadMinutes' | 'addressConns' | 'dbMemoryMb' | 'dbConnections' | 'backupMbps' | 'trackedConns';
type Field = { key: Key; label: string; hint: string; unit: string; min: number; step?: number; needs: 'proxy' | 'database' | null; unlimited?: boolean };

const FIELDS: Field[] = [
  { key: 'proxyMemoryMb', label: t('Web entrance: memory'), hint: t('Every visit goes through it. It is a ceiling: what is not used stays available to the sites.'), unit: t('MB'), min: 128, needs: 'proxy' },
  { key: 'proxyCpus', label: t('Web entrance: processors'), hint: t('Automatic: no limit, and priority over the sites.'), unit: '', min: 0.1, step: 0.1, needs: 'proxy' },
  { key: 'uploadMinutes', label: t('Longest upload'), hint: t('Time a visitor may take to send a large file to a site.'), unit: 'min', min: 1, needs: 'proxy' },
  { key: 'addressConns', label: t('Connections per address'), hint: t('Protects the sites from one machine opening thousands of connections. Cloudflare is never limited.'), unit: '', min: 20, needs: 'proxy', unlimited: true },
  { key: 'dbMemoryMb', label: t('Shared database: memory'), hint: t('More memory keeps more data at hand and speeds up the sites.'), unit: t('MB'), min: 256, needs: 'database' },
  { key: 'dbConnections', label: t('Shared database: connections'), hint: t('Pages that may query it at the same time, all sites together.'), unit: '', min: 10, needs: 'database' },
  { key: 'backupMbps', label: t('Backups: upload rate'), hint: t('Automatic: no limit. Set it if backups slow the connection of a small server.'), unit: 'Mbit/s', min: 1, needs: null },
  { key: 'trackedConns', label: t('Connections followed by the server'), hint: t('When this table is full, no site answers any more. Automatic: sized to the memory.'), unit: '', min: 65536, needs: null },
];
/** Navirack's own services, as the agent names them (agent/capacity_services.go). */
const SERVICES: Record<string, string> = {
  panel: t('Panel'), postgres: t('Panel database'), mail: t('Mail server'), mailGateway: t('Outgoing mail of the sites'),
  webmail: t('Webmail'), sftp: t('SFTP access'), dns: t('DNS server'), builder: t('Site builds'),
};
const nf = new Intl.NumberFormat();

/** A light page costs the proxy about 60 KB per connected visitor (measured with 5000 of them): counted 100 KB here. */
export const visitorsFor = (proxyMemoryMb: number) => Math.floor(Math.max(0, proxyMemoryMb * 0.85 - 65) * 1024 / 100 / 100) * 100;

/** What the server's shared parts may use: worked out from its size, adjustable one by one. */
export function CapacitySection({ serverId, canEdit }: { serverId: number; canEdit: boolean }) {
  const toast = useToast();
  const key = ['servers', String(serverId), 'capacity'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/servers/${serverId}/capacity`) });
  const [form, setForm] = useState<Record<string, any> | null>(null);
  const [trusted, setTrusted] = useState('');
  const load = (d: any) => { setForm(d.settings); setTrusted(d.settings.trustedAddresses.join('\n')); };
  useEffect(() => { if (q.data && !form) load(q.data); }, [q.data, form]);
  const save = useMutation({
    mutationFn: (body: Record<string, any>) => api('PUT', `/servers/${serverId}/capacity`, body),
    onSuccess: (r: any) => { load(r); queryClient.setQueryData(key, r); toast(t('Limits saved and in force')); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data || !form) return <Loading error={q.error} />;
  const d = q.data;
  const services: { key: string; minMb: number; autoMb: number; valueMb: number }[] = d.services ?? [];
  const servicesOf = (x: any): Record<string, number> => x.services ?? {};
  const shown = FIELDS.filter((f) => (!f.needs || d[f.needs]) && d.values[f.key] !== undefined);
  const text = (f: Field, v: number) => (f.key === 'proxyCpus' || f.key === 'backupMbps' ? v <= 0 : v < 0) ? t('no limit') : `${nf.format(v)} ${f.unit}`.trim();
  const addresses = trusted.split(/[\s,]+/).filter(Boolean);
  const flags = ['http3', 'bbrOff'];
  const changed = services.some((x) => (servicesOf(form)[x.key] ?? 0) !== (servicesOf(d.settings)[x.key] ?? 0)) || shown.some((f) => form[f.key] !== d.settings[f.key]) || flags.some((k) => !!form[k] !== !!d.settings[k]) || addresses.join() !== d.settings.trustedAddresses.join();
  const manual = shown.filter((f) => d.settings[f.key] !== 0).length + services.filter((x) => servicesOf(d.settings)[x.key]).length;
  const proxyRestart = d.proxy && (['proxyMemoryMb', 'proxyCpus', 'uploadMinutes'] as Key[]).some((k) => form[k] !== d.settings[k]) || d.proxy && flags.some((k) => !!form[k] !== !!d.settings[k]);
  return (
    <section className="card mb-6 p-4" aria-labelledby="capacity-title">
      <h3 id="capacity-title" className="text-sm font-semibold">{t('Capacity')}</h3>
      <p className="text-sm text-stone-600">{t('Navirack fits itself to this server: {cpus} processor(s), {memory} MB of memory. Nothing to set for most servers.', { cpus: d.host.cpus, memory: nf.format(d.host.memoryMb) })}</p>
      {d.warnings.map((w: string) => <p key={w} className="mt-2 rounded-lg bg-amber-50 p-2 text-sm text-amber-900" role="alert">{w}</p>)}
      <dl className="mt-4 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((f) => (
          <div key={f.key}>
            <dt className="text-stone-600">{f.label}</dt>
            <dd className="font-medium tabular-nums">{text(f, d.values[f.key])} <span className="font-normal text-xs text-stone-500">{d.settings[f.key] === 0 ? t('automatic') : t('set by hand')}</span></dd>
          </div>
        ))}
      </dl>
      {d.proxy && <p className="mt-4 text-sm text-stone-600">{t('The web entrance has the memory for about {n} visitors connected at once. How many pages per second a site can build depends on its plan.', { n: nf.format(visitorsFor(d.values.proxyMemoryMb)) })}</p>}
      <details className="mt-4 border-t border-stone-200 pt-3" open={manual > 0 || undefined}>
        <summary className="cursor-pointer text-sm font-medium">{t('Advanced: set the limits myself')}</summary>
        <form className="mt-3 space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate({ ...form, trustedAddresses: addresses }); }}>
          <fieldset disabled={!canEdit} className="grid gap-4 sm:grid-cols-2">
            {shown.map((f) => {
              const v = form[f.key], mode = v === 0 ? 'auto' : v < 0 ? 'none' : 'manual';
              const start = Math.max(f.min, d.values[f.key] > 0 ? d.values[f.key] : f.key === 'proxyCpus' ? d.host.cpus : 100);
              return (
                <div key={f.key} className="text-sm">
                  <label className="text-stone-700" htmlFor={`cap-${f.key}`}>{f.label}</label>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <select id={`cap-${f.key}`} className="input w-auto" value={mode} onChange={(e) => setForm({ ...form, [f.key]: e.target.value === 'auto' ? 0 : e.target.value === 'none' ? -1 : start })}>
                      <option value="auto">{t('Automatic ({value})', { value: text(f, d.auto[f.key]) })}</option>
                      <option value="manual">{t('Set by hand')}</option>
                      {f.unlimited && <option value="none">{t('No limit')}</option>}
                    </select>
                    {mode === 'manual' && <input className="input w-28" type="number" inputMode="decimal" aria-label={f.label} min={f.min} step={f.step ?? 1} required value={v}
                      onChange={(e) => setForm({ ...form, [f.key]: e.target.value === '' ? '' : Number(e.target.value) })} />}
                    {mode === 'manual' && <span className="text-xs text-stone-500">{f.unit}</span>}
                  </div>
                  <p className="mt-1 text-xs text-stone-500">{f.hint}</p>
                </div>
              );
            })}
            {d.proxy && <div className="text-sm">
              <label className="text-stone-700" htmlFor="cap-trusted">{t('Addresses never limited')}</label>
              <textarea id="cap-trusted" className="input mt-1 h-20 w-full font-mono" value={trusted} onChange={(e) => setTrusted(e.target.value)} placeholder="203.0.113.0/24" />
              <p className="mt-1 text-xs text-stone-500">{t('Load balancer, CDN other than Cloudflare, large office. One address or network per line.')}</p>
            </div>}
            {d.proxy && d.values.bbrOff !== undefined && <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={!form.bbrOff} onChange={(e) => setForm({ ...form, bbrOff: !e.target.checked })} />
              <span>{t('Better speed on unstable networks (BBR)')}
                <span className="block text-xs text-stone-500">{t('For visitors on mobile networks, which lose packets. Applies to the whole server, when its system offers it.')}</span></span>
            </label>}
            {d.proxy && d.values.http3 !== undefined && <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={!!form.http3} onChange={(e) => setForm({ ...form, http3: e.target.checked })} />
              <span>{t('Faster protocol for mobile visitors (HTTP/3)')}
                <span className="block text-xs text-stone-500">{t('Opens port 443 in UDP: allow it in the firewall too, and at your host. Browsers that cannot use it keep HTTP/2. Of no use behind Cloudflare, which already does it.')}</span></span>
            </label>}
          </fieldset>
          {services.length > 0 && <fieldset disabled={!canEdit} className="border-t border-stone-200 pt-3">
            <legend className="float-left w-full text-sm font-medium">{t("Memory of Navirack's own services")}</legend>
            <p className="clear-both text-xs text-stone-500">{t('Ceilings, not reservations: what a service does not use stays available to the sites. Changed without any interruption.')}</p>
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              {services.map((x) => {
                const v = servicesOf(form)[x.key] ?? 0;
                const set = (n: number | '') => setForm({ ...form, services: { ...servicesOf(form), [x.key]: n } });
                return (
                  <div key={x.key} className="text-sm">
                    <label className="text-stone-700" htmlFor={`cap-service-${x.key}`}>{SERVICES[x.key] ?? x.key}</label>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <select id={`cap-service-${x.key}`} className="input w-auto" value={v === 0 ? 'auto' : 'manual'} onChange={(e) => set(e.target.value === 'auto' ? 0 : x.valueMb)}>
                        <option value="auto">{t('Automatic ({value})', { value: `${nf.format(x.autoMb)} ${t('MB')}` })}</option>
                        <option value="manual">{t('Set by hand')}</option>
                      </select>
                      {v !== 0 && <input className="input w-28" type="number" inputMode="numeric" aria-label={SERVICES[x.key] ?? x.key} min={x.minMb} required value={v}
                        onChange={(e) => set(e.target.value === '' ? '' : Number(e.target.value))} />}
                      {v !== 0 && <span className="text-xs text-stone-500">{t('MB')}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          </fieldset>}
          {canEdit ? <>
            {proxyRestart && <p className="text-xs text-amber-800">{t('Saving restarts the web entrance: the sites do not answer for about a second.')}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn-primary" disabled={!changed || save.isPending}>{save.isPending ? t('Saving…') : t('Save')}</button>
              <button type="button" className="btn-ghost" onClick={() => { setForm(Object.fromEntries(Object.keys(form).map((k) => [k, k === 'trustedAddresses' ? form[k] : k === 'services' ? {} : k === 'http3' ? form[k] : k === 'bbrOff' ? false : 0]))); }}>{t('Everything automatic')}</button>
            </div>
          </> : <p className="text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
        </form>
      </details>
    </section>
  );
}
