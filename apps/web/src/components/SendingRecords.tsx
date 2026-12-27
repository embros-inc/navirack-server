import { useState } from 'react';
import { Check, CheckCircle2, CircleAlert, Copy } from 'lucide-react';
import { t } from '../i18n';

export type SendingRecord = { id: 'spf' | 'dkim' | 'dmarc'; type: string; name: string; host: string; value: string; ok: boolean; found: string | null; replace: boolean };
export type SendingDns = { domain: string; zone: string | null; records: SendingRecord[]; ready: boolean; wildcard?: 'maybe' | 'lost' | null };

const ROLE: Record<SendingRecord['id'], [string, string]> = {
  spf: [t('Allow this server to send'), 'SPF'],
  dkim: [t('Sign your e-mails'), 'DKIM'],
  dmarc: [t('Protect your name against imitations'), 'DMARC'],
};

function CopyField({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  const copy = () => { void navigator.clipboard.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 2000); }); };
  return (
    <div className="min-w-0">
      <div className="text-xs text-stone-500">{label}</div>
      <div className="mt-1 flex items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded-md bg-stone-50 px-2 py-1.5 font-mono text-xs text-stone-800">{value}</code>
        <button type="button" className="btn-ghost shrink-0 px-2 py-1 text-xs" onClick={copy} aria-label={t('Copy: {label}', { label })}>
          {done ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{done ? t('Copied') : t('Copy')}
        </button>
      </div>
    </div>
  );
}

/** The domain only has the address of the "*" record of its zone: any record added under its name takes it away. */
export function WildcardNotice({ state, domain, host, managed = false }: { state: 'maybe' | 'lost'; domain: string; host: string; managed?: boolean }) {
  return (
    <div role={state === 'lost' ? 'alert' : undefined} className={`mb-4 max-w-prose rounded-lg border p-3 text-sm ${state === 'lost' ? 'border-red-200 bg-red-50 text-red-800' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
      <p className="font-medium">{state === 'lost' ? t('{domain} has no address any more: it cannot be opened', { domain }) : t('First, check that {domain} has its own address', { domain })}</p>
      <p className="mt-1">{state === 'lost' ? t('It used the “*” record of your DNS, which stops working for a name as soon as another record is added to it.')
        : t('It seems to use the “*” record of your DNS. That record stops working for a name as soon as another one is added to it: {domain} could no longer be opened.', { domain })}</p>
      <p className="mt-1">{managed ? `${t('The button above gives it its own address.')} ${t('It can take up to 30 minutes to be seen everywhere.')}`
        : t('In your DNS, add a record of type A named {host}, with the same value as the “*” record (and the same proxy setting at Cloudflare). If it is already there, there is nothing to do.', { host })}</p>
    </div>
  );
}

/** The records that prove a domain's e-mails come from here: done, or what to copy and where. `managed`: the panel can add them, so they are folded. */
export function SendingRecords({ dns, managed = false }: { dns: SendingDns; managed?: boolean }) {
  const missing = dns.records.filter((r) => !r.ok);
  const host = dns.zone && dns.domain.endsWith(`.${dns.zone}`) ? dns.domain.slice(0, -dns.zone.length - 1) : dns.domain;
  if (managed && (missing.length || dns.wildcard === 'lost')) {
    return <>{dns.wildcard === 'lost' && <WildcardNotice state="lost" domain={dns.domain} host={host} managed />}<details><summary className="cursor-pointer text-sm text-stone-600">{t('See the records')}</summary><div className="mt-3"><RecordList dns={dns} /></div></details></>;
  }
  const notice = dns.wildcard === 'lost' || (dns.wildcard === 'maybe' && missing.length) ? dns.wildcard : null;
  return <>{notice && <WildcardNotice state={notice} domain={dns.domain} host={host} />}<RecordList dns={dns} help={missing.length > 0} /></>;
}

function RecordList({ dns, help = false }: { dns: SendingDns; help?: boolean }) {
  return (
    <div>
      {help && (
        <p className="mb-3 max-w-prose text-sm text-stone-600">
          {t('Open the site where you bought {domain}, find its DNS page, and add these records of type TXT. They can take up to an hour to be seen.', { domain: dns.zone ?? dns.domain })}
        </p>
      )}
      <ul className="divide-y divide-stone-100">
        {dns.records.map((r) => (
          <li key={r.id} className="py-3 first:pt-0 last:pb-0">
            <div className="flex items-center gap-2 text-sm">
              {r.ok ? <CheckCircle2 aria-hidden className="h-4 w-4 shrink-0 text-emerald-600" /> : <CircleAlert aria-hidden className="h-4 w-4 shrink-0 text-amber-600" />}
              <span className="font-medium">{ROLE[r.id][0]}</span>
              <span className="text-xs text-stone-500">{ROLE[r.id][1]} · {r.ok ? t('in place') : r.replace ? t('to replace') : t('to add')}</span>
            </div>
            {!r.ok && (
              <div className="mt-2 space-y-2 sm:pl-6">
                {r.replace && <p className="text-sm text-amber-800">{t('A {name} record already exists: replace its value, do not add a second one.', { name: ROLE[r.id][1] })}</p>}
                <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  <CopyField label={t('Name')} value={r.host} />
                  <CopyField label={t('Value')} value={r.value} />
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
