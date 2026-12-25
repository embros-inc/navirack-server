/** Settings > Address: the panel moves to another domain name. The host does the work and puts the former address back if it fails. */
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, CircleAlert } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, Modal } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';
import { RunPanel } from './Updates';

type Address = { url: string; host: string; former: string[]; server_ip: string | null };
type DnsCheck = { domain: string; status: 'ok' | 'cloudflare' | 'mismatch' | 'unresolved' | 'unknown' | 'preview'; found: string[]; target: string | null };

function DnsRecord({ name, ip }: { name: string; ip: string | null }) {
  return (
    <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md bg-stone-50 p-3 text-sm">
      <dt className="text-stone-500">{t('Type')}</dt><dd className="font-mono text-[13px]">A</dd>
      <dt className="text-stone-500">{t('Name')}</dt><dd className="break-all font-mono text-[13px]">{name}</dd>
      <dt className="text-stone-500">{t('Value')}</dt><dd className="font-mono text-[13px]">{ip ?? t('the IP address of this server')}</dd>
    </dl>
  );
}

function DnsVerdict({ c }: { c: DnsCheck }) {
  if (c.status === 'ok') return <p className="flex items-start gap-2 text-sm text-emerald-700"><Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{t('{domain} points to this server.', { domain: c.domain })}</p>;
  if (c.status === 'cloudflare') return <p className="flex items-start gap-2 text-sm text-amber-800"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{t('{domain} goes through Cloudflare. Check there that it points to this server. If the change fails, set the record to "DNS only" for the time of the change.', { domain: c.domain })}</p>;
  if (usable(c)) return <p className="flex items-start gap-2 text-sm text-amber-800"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{t('The DNS could not be checked from here. If the name is not ready, the current address is put back.')}</p>;
  return (
    <div className="text-sm text-red-700">
      <p className="flex items-start gap-2"><CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{c.status === 'mismatch' ? t('{domain} points to {found}, not to this server.', { domain: c.domain, found: c.found.join(', ') }) : t('{domain} does not exist yet.', { domain: c.domain })}</p>
      <p className="mt-2 text-stone-700">{t('Where you bought the domain name, create this record, wait a few minutes, then check again:')}</p>
      <div className="text-stone-900"><DnsRecord name={c.domain} ip={c.target} /></div>
    </div>
  );
}
/** The change may be started: only a clear "no" from the DNS stops it, as on the server. */
const usable = (c: DnsCheck) => c.status !== 'unresolved' && !(c.status === 'mismatch' && c.target);

export function PanelAddressSettings() {
  const admin = useMe().role === 'superadmin';
  const [params, setParams] = useSearchParams();
  const runId = params.get('run');
  const q = useQuery<Address>({ queryKey: ['panel-address'], queryFn: () => get('/server/address') });
  const [domain, setDomain] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [forget, setForget] = useState<string | null>(null);
  const started = (r: { id: string }) => { setConfirm(false); setForget(null); setParams({ run: r.id }); };
  const check = useMutation<DnsCheck>({ mutationFn: () => post('/server/address/check', { domain }) });
  const change = useMutation<{ id: string }>({ mutationFn: () => post('/server/address', { domain: check.data!.domain }), onSuccess: started });
  const remove = useMutation<{ id: string }, Error, string>({ mutationFn: (h) => api('DELETE', `/server/address/former/${h}`), onSuccess: started });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;

  return (
    <div className="space-y-6">
      {runId && <RunPanel key={runId} id={runId} admin={admin} onDone={() => { queryClient.invalidateQueries({ queryKey: ['panel-address'] }); check.reset(); setDomain(''); }} onClose={() => setParams({})} />}

      <section className="card p-5" aria-labelledby="address-title">
        <h2 id="address-title" className="text-base font-semibold">{t('Address of the panel')}</h2>
        <p className="mt-1 text-sm text-stone-600">{t('The panel answers at')} <span className="font-mono text-[13px] text-stone-900">{d.url}</span></p>
        {admin ? (
          <form className="mt-5 space-y-3 border-t border-stone-100 pt-5" onSubmit={(e) => { e.preventDefault(); check.mutate(); }}>
            <div>
              <label className="label" htmlFor="new-address">{t('New address')}</label>
              <div className="flex flex-wrap gap-2">
                <input id="new-address" className="input min-w-0 flex-1 basis-56 font-mono" placeholder="panel.exemple.com" autoComplete="off" autoCapitalize="none" spellCheck={false}
                  value={domain} onChange={(e) => { setDomain(e.target.value); check.reset(); }} required />
                <button className="btn-ghost" disabled={check.isPending || !domain.trim()}>{check.isPending ? t('Checking…') : t('Check')}</button>
              </div>
              <p className="mt-1.5 text-xs text-stone-500">{t('A domain name you own, for example panel.your-domain.com. The HTTPS certificate is created automatically.')}</p>
            </div>
            <ErrorBox error={check.error} />
            {check.data && <DnsVerdict c={check.data} />}
            {check.data && usable(check.data) && <button type="button" className="btn-primary" onClick={() => { change.reset(); setConfirm(true); }}>{t('Use this address')}</button>}
          </form>
        ) : <p className="mt-3 text-xs text-stone-500">{t('Only the platform owner can change these settings.')}</p>}
      </section>

      {d.former.length > 0 && (
        <section className="card p-5" aria-labelledby="former-title">
          <h2 id="former-title" className="text-base font-semibold">{t('Former addresses')}</h2>
          <p className="mt-1 text-sm text-stone-600">{t('They still lead to the panel, so that links already sent and Git webhooks keep working.')}</p>
          <ul className="mt-3 divide-y divide-stone-100 border-t border-stone-100">
            {d.former.map((h) => (
              <li key={h} className="flex items-center justify-between gap-3 py-2.5 text-sm"><span className="break-all font-mono text-[13px]">{h}</span>
                {admin && <button className="shrink-0 font-semibold text-red-700 hover:underline" onClick={() => { remove.reset(); setForget(h); }}>{t('Remove')}</button>}</li>
            ))}
          </ul>
        </section>
      )}

      {confirm && check.data && (
        <Modal open title={t('Move the panel to {domain}?', { domain: check.data.domain })} onClose={() => setConfirm(false)}>
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-stone-700">
            <li>{t('The panel restarts and does not answer for less than a minute. Your sites stay online.')}</li>
            <li>{t('The current address keeps working. If the new one does not answer over HTTPS, nothing changes.')}</li>
            <li>{t('You sign in again at the new address. Passkeys must be added again there: they only work at the address where they were created.')}</li>
          </ul>
          <div className="mt-4"><ErrorBox error={change.error} /></div>
          <div className="mt-5 flex justify-end gap-2">
            <button className="btn-ghost" onClick={() => setConfirm(false)}>{t('Cancel')}</button>
            <button className="btn-primary" disabled={change.isPending} onClick={() => change.mutate()}>{change.isPending ? t('Starting…') : t('Change the address')}</button>
          </div>
        </Modal>
      )}
      {forget && (
        <Modal open title={t('Remove {host}?', { host: forget })} onClose={() => setForget(null)}>
          <p className="text-sm text-stone-700">{t('Links, bookmarks and Git webhooks that use this address stop working. The panel restarts; your sites stay online.')}</p>
          <div className="mt-4"><ErrorBox error={remove.error} /></div>
          <div className="mt-5 flex justify-end gap-2">
            <button className="btn-ghost" onClick={() => setForget(null)}>{t('Cancel')}</button>
            <button className="btn-danger" disabled={remove.isPending} onClick={() => remove.mutate(forget)}>{t('Remove')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
