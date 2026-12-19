/**
 * Settings > Links and buttons: help links of the account menu, and custom buttons (menu, site page, environment page)
 * pointing to the host's own tools. Addresses may carry placeholders filled for the page they show on.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api, get, queryClient } from '../api';
import { ErrorBox, Loading, useToast } from '../components/ui';
import { t } from '../i18n';
import { BUTTON_ICONS, type PanelButton, type PanelLinks } from '../view';

const PLACES: [PanelButton['place'], string][] = [['menu', t('Side menu')], ['site', t('Site page')], ['environment', t('Environment page')]];
const AUDIENCES: [string, string][] = [['everyone', t('Everyone')], ['customers', t('Customers only')], ['team', t('The team only')]];
const ICON_LABELS: Record<string, string> = { link: t('Link'), help: t('Help'), ticket: t('Ticket'), book: t('Documentation'), chart: t('Statistics'), mail: t('Mail'), shield: t('Security'), tool: t('Tool') };
const PLACEHOLDERS = '{site} {site_id} {environment} {environment_id} {domain} {client} {client_id}';

export function PanelLinksSettings() {
  const toast = useToast();
  const q = useQuery<PanelLinks>({ queryKey: ['settings', 'panel-links'], queryFn: () => get('/settings/panel-links') });
  const [v, setV] = useState<PanelLinks | null>(null);
  useEffect(() => { if (q.data) setV(q.data); }, [q.data]);
  const save = useMutation({
    mutationFn: () => api('PUT', '/settings/panel-links', v),
    onSuccess: () => { toast(t('Links and buttons saved')); queryClient.invalidateQueries({ queryKey: ['settings', 'panel-links'] }); queryClient.invalidateQueries({ queryKey: ['panel-links'] }); },
  });
  if (!v) return <Loading error={q.error} />;
  const setHelp = (i: number, patch: Partial<PanelLinks['help'][number]>) => setV({ ...v, help: v.help.map((h, j) => (j === i ? { ...h, ...patch } : h)) });
  const setBtn = (i: number, patch: Partial<PanelButton>) => setV({ ...v, buttons: v.buttons.map((b, j) => (j === i ? { ...b, ...patch } : b)) });
  const newId = () => { let n = v.buttons.length + 1; while (v.buttons.some((b) => b.id === `button-${n}`)) n++; return `button-${n}`; };
  return (
    <form className="space-y-6" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <section className="card space-y-3 p-5" aria-labelledby="help-h">
        <div>
          <h2 id="help-h" className="font-semibold">{t('Help links')}</h2>
          <p className="text-sm text-stone-600">{t('Shown in everyone\'s account menu: your documentation, your ticket desk, your status page.')}</p>
        </div>
        {v.help.map((h, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[12rem_minmax(0,1fr)_auto]">
            <input className="input" aria-label={t('Label')} placeholder={t('Help centre')} value={h.label} maxLength={40} required onChange={(e) => setHelp(i, { label: e.target.value })} />
            <input className="input" aria-label={t('Address')} placeholder="https://aide.example.com" value={h.url} required onChange={(e) => setHelp(i, { url: e.target.value })} />
            <button type="button" className="btn-ghost text-red-700" aria-label={t('Remove {name}', { name: h.label || t('this link') })} onClick={() => setV({ ...v, help: v.help.filter((_, j) => j !== i) })}><Trash2 className="h-4 w-4" aria-hidden /></button>
          </div>
        ))}
        {v.help.length < 8 && <button type="button" className="btn-ghost" onClick={() => setV({ ...v, help: [...v.help, { label: '', url: '' }] })}><Plus className="h-4 w-4" aria-hidden />{t('Add a link')}</button>}
      </section>

      <section className="card space-y-3 p-5" aria-labelledby="btn-h">
        <div>
          <h2 id="btn-h" className="font-semibold">{t('Custom buttons')}</h2>
          <p className="text-sm text-stone-600">{t('A button opens one of your tools in a new tab. On a site or environment page its address can carry: {list}.', { list: PLACEHOLDERS })}</p>
        </div>
        {v.buttons.map((b, i) => {
          const I = BUTTON_ICONS[b.icon];
          return (
            <fieldset key={b.id} className="space-y-2 rounded-lg border border-stone-200 p-3">
              <legend className="sr-only">{b.label || t('Button')}</legend>
              <div className="grid gap-2 sm:grid-cols-[12rem_minmax(0,1fr)]">
                <input className="input" aria-label={t('Label')} placeholder={t('Statistics')} value={b.label} maxLength={40} required onChange={(e) => setBtn(i, { label: e.target.value })} />
                <input className="input font-mono text-[13px]" aria-label={t('Address')} placeholder="https://stats.example.com/?site={domain}" value={b.url} required onChange={(e) => setBtn(i, { url: e.target.value })} />
              </div>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <select className="input w-auto" aria-label={t('Where')} value={b.place} onChange={(e) => setBtn(i, { place: e.target.value as PanelButton['place'] })}>{PLACES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                <select className="input w-auto" aria-label={t('For whom')} value={b.audience} onChange={(e) => setBtn(i, { audience: e.target.value })}>{AUDIENCES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                <select className="input w-auto" aria-label={t('Icon')} value={b.icon} onChange={(e) => setBtn(i, { icon: e.target.value })}>{Object.entries(ICON_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                {I && <I className="h-4 w-4 text-stone-500" aria-hidden />}
                <button type="button" className="btn-ghost ml-auto text-red-700" onClick={() => setV({ ...v, buttons: v.buttons.filter((_, j) => j !== i) })}><Trash2 className="h-4 w-4" aria-hidden />{t('Remove')}</button>
              </div>
            </fieldset>
          );
        })}
        {v.buttons.length < 20 && <button type="button" className="btn-ghost" onClick={() => setV({ ...v, buttons: [...v.buttons, { id: newId(), label: '', url: '', place: 'site', audience: 'everyone', icon: 'link' }] })}><Plus className="h-4 w-4" aria-hidden />{t('Add a button')}</button>}
      </section>
      <ErrorBox error={save.error} />
      <div className="flex justify-end"><button className="btn-primary" disabled={save.isPending}>{t('Save')}</button></div>
    </form>
  );
}
