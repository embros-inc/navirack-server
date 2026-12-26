/** The customers of another Navirack (Settings > Change of server > an import > Customers): those without a site, the resellers, and the platform's own brand. */
import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import { CircleAlert, Info } from 'lucide-react';
import { post } from '../api';
import { Empty, ErrorBox, fmtDate, ProgressLine, Status, useToast } from '../components/ui';
import { t } from '../i18n';

export interface MoveCustomers {
  known: boolean; module: { there: boolean; here: boolean }; billed: number; cloud: boolean;
  list: { id: number; plan: string | null; people: number | null; brand: string | null; here: number | null; notes: string[]; error: string | null }[];
  platform: { brand: string | null; links: number; plans: number; brought: { at: string; notes: string[] } | null } | null;
}
export interface MoveClient { id: number; name: string; status: string; private: boolean; reseller: boolean; parent: number | null }
type Customer = MoveClient & MoveCustomers['list'][number];

/** Customers asked for at once: the server takes no more in one request. */
const BATCH = 25;

function Line({ warn, children }: { warn?: boolean; children: React.ReactNode }) {
  const I = warn ? CircleAlert : Info;
  return <p className={`flex items-start gap-2 text-xs ${warn ? 'text-amber-800' : 'text-stone-600'}`}><I aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span className="min-w-0 break-words">{children}</span></p>;
}

function Row({ c, under, checked, closed, busy, onToggle }: { c: Customer; under: boolean; checked: boolean; closed: boolean; busy: boolean; onToggle: (on: boolean) => void }) {
  const id = `move-customer-${c.id}`;
  return (
    <li className={`flex items-start gap-3 py-3 pr-5 text-sm ${under ? 'pl-12' : 'pl-5'}`}>
      {!closed && <input id={id} type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-brand-600" checked={checked} disabled={busy} onChange={(e) => onToggle(e.target.checked)} />}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <label htmlFor={closed ? undefined : id} className="min-w-0 break-words font-medium">{c.name}</label>
          {c.here && <Status value="succeeded" />}
        </div>
        <p className="break-words text-xs text-stone-500">{[c.reseller && t('Reseller'), c.plan, c.people !== null && t('{n} account(s)', { n: c.people }), c.brand && t('brand “{name}”', { name: c.brand }), c.status === 'suspended' && t('suspended')].filter(Boolean).join(' · ')}</p>
        {c.error && <p role="alert" className="break-words text-xs text-red-700">{c.error}</p>}
        {c.notes.map((n) => <Line key={n}>{n}</Line>)}
        {c.here && <Link className="inline-block text-brand-700 hover:underline" to={`/clients/${c.here}`}>{t('Open the customer here')}</Link>}
      </div>
    </li>
  );
}

export function MoveCustomersPart({ moveId, data, clients, closed, onChange }: { moveId: number; data: MoveCustomers; clients: MoveClient[]; closed: boolean; onChange: () => void }) {
  const toast = useToast();
  // What is not here yet is ticked at first; only what the person changes is kept here.
  const [choice, setChoice] = useState<Record<number, boolean>>({});
  const [own, setOwn] = useState<boolean | null>(null);
  const [done, setDone] = useState<{ n: number; total: number } | null>(null);
  const bring = useMutation<string[], Error, { ids: number[]; platform: boolean }>({
    mutationFn: async ({ ids, platform }) => {
      const failed: string[] = [];
      setDone({ n: 0, total: ids.length });
      for (let i = 0; i === 0 || i < ids.length; i += BATCH) {
        const r = await post<{ failed: string[] }>(`/server-moves/${moveId}/customers`, { clients: ids.slice(i, i + BATCH), platform: platform && i === 0 });
        failed.push(...r.failed);
        setDone({ n: Math.min(i + BATCH, ids.length), total: ids.length });
      }
      return failed;
    },
    onSuccess: (failed) => { setChoice({}); setOwn(null); if (!failed.length) toast(t('Done')); },
    onSettled: () => { setDone(null); onChange(); },
  });
  if (!data.known) return <Empty>{t('The list of this import does not say what each customer has: update the old server if needed, then read the list again.')}</Empty>;
  const more = new Map(data.list.map((c) => [c.id, c]));
  const all = clients.filter((c) => !c.private).map((c) => ({ ...c, ...more.get(c.id)! }));
  const known = new Set(all.map((c) => c.id));
  // A reseller's customers come right under it.
  const rows = all.filter((c) => c.parent === null || !known.has(c.parent)).flatMap((c) => [{ c, under: false }, ...all.filter((k) => k.parent === c.id).map((k) => ({ c: k, under: true }))]);
  const ticked = (c: Customer) => choice[c.id] ?? !c.here;
  const chosen = rows.map((r) => r.c).filter(ticked);
  const tick = (on: boolean) => setChoice(Object.fromEntries(all.map((c) => [c.id, on])));
  const p = data.platform;
  const platform = !!p && (own ?? !p.brought);
  const what = p && [p.brand && t('brand “{name}”', { name: p.brand }), p.links > 0 && t('{n} link(s) and button(s)', { n: p.links }), t('{n} plan(s)', { n: p.plans })].filter(Boolean).join(' · ');
  const branded = all.some((c) => c.reseller) || !!p?.brand;
  const again = [
    !data.module.here && (data.module.there || branded) && t('The hosting providers module and its licence: install them on this server too. Until then resellers keep their customers and limits, but cannot manage them, and the brands are not shown.'),
    data.billed > 0 && t('Your billing system (WHMCS or another): give it the address of this server and a new access token. The {n} customer(s) it follows keep their number.', { n: data.billed }),
    data.cloud && t('Navirack Cloud: this server has to be added there as a new one, then the old one removed.'),
  ].filter(Boolean);
  return (
    <div className="space-y-6">
      <section className="card p-5 text-sm text-stone-600" aria-labelledby="customers-how">
        <h2 id="customers-how" className="text-base font-semibold text-stone-900">{t('How the customers come here')}</h2>
        <p className="mt-2 max-w-prose">{t('A customer comes by itself with their first site, application or mailbox. Bring here those that have none yet. They keep their plan, their accounts and their passwords; a reseller also keeps its limits, its plans, its brand and its own customers. Nobody is written to.')}</p>
        {again.length > 0 && <><p className="mt-4 font-medium text-stone-700">{t('To connect again yourself')}</p>
          <ul className="mt-1 max-w-prose list-disc space-y-1 pl-5 marker:text-stone-300">{again.map((l) => <li key={String(l)}>{l}</li>)}</ul></>}
      </section>
      <section className="card" aria-labelledby="move-customers">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 px-5 py-3">
          <h2 id="move-customers" className="text-base font-semibold">{t('Customers')}</h2>
          {!closed && all.length > 0 && !bring.isPending && (
            <div className="flex gap-4 text-sm"><button className="text-brand-700 hover:underline" onClick={() => tick(true)}>{t('Tick all')}</button>
              <button className="text-brand-700 hover:underline" onClick={() => tick(false)}>{t('Untick all')}</button></div>
          )}
        </div>
        <ul className="divide-y divide-stone-100">
          {p && (
            <li className="flex items-start gap-3 bg-stone-50 px-5 py-3 text-sm">
              {!closed && <input id="move-platform" type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-brand-600" checked={platform} disabled={bring.isPending} onChange={(e) => setOwn(e.target.checked)} />}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <label htmlFor={closed ? undefined : 'move-platform'} className="min-w-0 break-words font-medium">{t('Your own brand, links and plans')}</label>
                  {p.brought && <Status value="succeeded" />}
                </div>
                <p className="break-words text-xs text-stone-500">{what}{p.brought && ` · ${fmtDate(p.brought.at)}`}</p>
                {p.brought?.notes.map((n) => <Line key={n}>{n}</Line>)}
              </div>
            </li>
          )}
          {rows.map(({ c, under }) => <Row key={c.id} c={c} under={under} checked={ticked(c)} closed={closed} busy={bring.isPending} onToggle={(v) => setChoice((x) => ({ ...x, [c.id]: v }))} />)}
        </ul>
        {!closed && (
          <div className="sticky bottom-0 space-y-3 rounded-b-xl border-t border-stone-200 bg-surface px-5 py-3">
            <ErrorBox error={bring.error} />
            {!!bring.data?.length && !bring.isPending && <p role="alert" className="break-words text-sm text-red-700">{t('Could not be brought, the reason is written under each one: {names}', { names: bring.data.join(', ') })}</p>}
            {done && <ProgressLine p={{ step: t('Creating the customers: stay on this page'), percent: done.total ? Math.round((done.n / done.total) * 100) : null, done: null, total: null }} />}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-stone-600">{chosen.length ? t('{n} customer(s) chosen', { n: chosen.length }) : t('No customer chosen')}</p>
              <button className="btn-primary" disabled={(!chosen.length && !platform) || bring.isPending} onClick={() => bring.mutate({ ids: chosen.map((c) => c.id), platform })}>{bring.isPending ? t('Bringing…') : t('Bring them here')}</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
