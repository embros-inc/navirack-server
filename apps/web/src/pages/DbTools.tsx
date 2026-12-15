import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { Loading, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

type Tool = { id: 'adminer' | 'phpmyadmin'; label: string; description: string; engines: string[]; running: boolean; openSessions: number };
type Settings = { enabled: Tool['id'][]; default: Tool['id']; idleMinutes: number };

/**
 * Server page: the database managers the hosting team offers (Adminer by default, phpMyAdmin as an option).
 * Nothing runs while nobody uses them: a tool starts when opened from a site and stops after the idle delay.
 */
export function DbToolsSection() {
  const me = useMe();
  const toast = useToast();
  const editable = me.role === 'superadmin';
  const q = useQuery({ queryKey: ['db-tools'], queryFn: () => get('/db-tools') });
  const [form, setForm] = useState<Settings | null>(null);
  useEffect(() => { if (q.data && !form) setForm(q.data.settings); }, [q.data, form]);
  const save = useMutation({
    mutationFn: (body: Settings) => api('PUT', '/db-tools', body),
    onSuccess: (s: Settings) => { setForm(s); queryClient.invalidateQueries({ queryKey: ['db-tools'] }); toast(t('Database managers saved')); },
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data || !form) return <Loading error={q.error} />;
  const tools: Tool[] = q.data.tools;
  const saved: Settings = q.data.settings;
  const changed = JSON.stringify(form) !== JSON.stringify(saved);
  const toggle = (id: Tool['id'], on: boolean) => {
    const enabled = on ? [...form.enabled, id] : form.enabled.filter((x) => x !== id);
    setForm({ ...form, enabled, default: enabled.includes(form.default) ? form.default : (enabled[0] ?? form.default) });
  };
  return (
    <section className="card mb-6 p-4" aria-labelledby="db-tools-title">
      <h3 id="db-tools-title" className="text-sm font-semibold">{t('Database managers')}</h3>
      <p className="mb-4 text-sm text-stone-500">{t('Opened from a site\'s Database card, through the panel: no port and no domain are opened. A manager only runs while someone uses it and stops after the idle delay.')}</p>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(form); }} className="space-y-4">
        <fieldset disabled={!editable} className="space-y-3">
          <legend className="sr-only">{t('Database managers')}</legend>
          {tools.map((tool) => (
            <label key={tool.id} className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-1" checked={form.enabled.includes(tool.id)} onChange={(e) => toggle(tool.id, e.target.checked)} />
              <span className="min-w-0">
                <span className="font-medium">{tool.label}</span>
                {tool.running && <span className="ml-2 text-xs text-emerald-700">{t('running · {n} open', { n: tool.openSessions })}</span>}
                <span className="block text-stone-500">{tool.description} <span className="text-stone-400">({tool.engines.join(', ')})</span></span>
              </span>
            </label>
          ))}
          <div className="flex flex-wrap gap-4">
            <label className="block text-sm">
              <span className="text-stone-700">{t('Default manager')}</span>
              <select className="input mt-1 block w-48" value={form.default} disabled={form.enabled.length < 2}
                onChange={(e) => setForm({ ...form, default: e.target.value as Tool['id'] })}>
                {(form.enabled.length ? tools.filter((x) => form.enabled.includes(x.id)) : tools).map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
              </select>
            </label>
            <label className="block text-sm">
              <span className="text-stone-700">{t('Stop after (minutes idle)')}</span>
              <input type="number" min={5} max={120} className="input mt-1 block w-32" value={form.idleMinutes}
                onChange={(e) => setForm({ ...form, idleMinutes: Number(e.target.value) || 15 })} />
            </label>
          </div>
        </fieldset>
        {editable && <button className="btn-primary" disabled={!changed || save.isPending}>{t('Save')}</button>}
        {!editable && <p className="text-xs text-stone-500">{t('Only a super administrator can change these settings.')}</p>}
      </form>
    </section>
  );
}

/**
 * Database card of an environment: opens the database manager in a new tab, already signed in to this
 * environment's database only. Several managers offered: the default one, and the others next to it.
 */
export function DbManagerButton({ envId }: { envId: number }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['env', envId, 'db-manager'], queryFn: () => get(`/environments/${envId}/database/manager`) });
  const open = useMutation({
    mutationFn: (tool: string) => api('POST', `/environments/${envId}/database/manager`, { tool }),
    onError: (e: any) => toast(e.message, 'error'),
  });
  if (!q.data?.available) return null;
  const tools: { id: string; label: string }[] = q.data.tools;
  const go = (tool: string) => {
    // The tab is opened right away (popup blockers), then sent to the session once the panel has made it.
    const w = window.open('about:blank', '_blank');
    open.mutate(tool, {
      onSuccess: (r: any) => { if (w) { w.opener = null; w.location.href = r.url; } else window.location.assign(r.url); },
      onError: () => w?.close(),
    });
  };
  const main = tools.find((x) => x.id === q.data.default) ?? tools[0];
  return (
    <>
      <button className="btn-ghost" onClick={() => go(main.id)} disabled={open.isPending}>{t('Open {tool}', { tool: main.label })}</button>
      {tools.filter((x) => x.id !== main.id).map((x) => (
        <button key={x.id} className="btn-ghost" onClick={() => go(x.id)} disabled={open.isPending}>{x.label}</button>
      ))}
    </>
  );
}
