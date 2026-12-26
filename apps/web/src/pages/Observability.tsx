import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Download, Search, WifiOff } from 'lucide-react';
import { get } from '../api';
import { useCan } from '../can';
import { Empty, fmtDate, Loading } from '../components/ui';
import { t } from '../i18n';
import { every } from './Monitoring';

const KINDS: [string, string][] = [['error', 'Erreurs'], ['access', t('Access')], ['app', 'Application']];

export function SiteLogs({ envId }: { envId: number }) {
  const can = useCan();
  const [kind, setKind] = useState('error');
  const [q, setQ] = useState('');
  const [applied, setApplied] = useState('');
  const logs = useQuery({ queryKey: ['env', envId, 'logs', kind, applied], queryFn: () => get(`/environments/${envId}/logs?kind=${kind}&lines=500${applied ? `&q=${encodeURIComponent(applied)}` : ''}`), enabled: can('logs'), refetchInterval: 15_000 });
  if (!can('logs')) return <div className="card p-6 text-sm text-stone-600">Vous n'avez pas le droit de consulter les logs de cet environnement.</div>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border border-stone-200 bg-surface p-0.5" role="tablist">
          {KINDS.map(([k, l]) => <button key={k} role="tab" aria-selected={kind === k} className={`rounded-md px-3 py-1 text-sm ${kind === k ? 'bg-inverse text-on-inverse' : 'text-stone-600 hover:bg-stone-100'}`} onClick={() => setKind(k)}>{l}</button>)}
        </div>
        <form className="flex min-w-0 flex-1 basis-56 items-center gap-1" onSubmit={(e) => { e.preventDefault(); setApplied(q.trim()); }}>
          <div className="relative min-w-0 flex-1"><Search className="absolute left-2.5 top-2.5 h-4 w-4 text-stone-400" /><input aria-label={t('Filter the logs')} className="input pl-8" placeholder="Filtrer (ex. 500, wp-login, Fatal)" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </form>
        <a className="btn-ghost" href={`/api/environments/${envId}/logs?kind=${kind}&lines=2000&download=1`}><Download className="h-4 w-4" />{t('Download')}</a>
      </div>
      {!logs.data ? <Loading error={logs.error} /> : logs.data.lines.length === 0 ? <Empty>{applied ? `Aucune ligne contenant « ${applied} ».` : t('Nothing for now.')}</Empty> : (
        <pre className="max-h-[60vh] overflow-auto rounded-xl bg-code p-4 font-mono text-[11.5px] leading-5 text-code-ink" aria-label={t('Log lines')}>
          {logs.data.lines.map((l: string, i: number) => <div key={i} className={/\b(error|fatal|critical)\b|" 5\d\d /i.test(l) ? 'text-red-300' : /\bwarn(ing)?\b|" 4\d\d /i.test(l) ? 'text-amber-200' : ''}>{l}</div>)}
        </pre>
      )}
      <p className="text-xs text-stone-500">500 dernières lignes, actualisées toutes les 15 s. Les valeurs des variables d'environnement sont masquées.</p>
    </div>
  );
}

/** Where the response time goes, so that a slow page is not taken for a slow network. */
function ResponseSteps({ steps }: { steps: { dns: number; connect: number; tls: number; wait: number } }) {
  const parts = [
    { ms: steps.dns, label: t('Domain name'), color: 'bg-sky-400' }, { ms: steps.connect, label: t('Connection'), color: 'bg-violet-400' },
    { ms: steps.tls, label: t('Encryption'), color: 'bg-amber-400' }, { ms: steps.wait, label: t('Page built by the site'), color: 'bg-emerald-500' },
  ];
  const total = Math.max(1, parts.reduce((n, p) => n + p.ms, 0));
  return (
    <div className="mb-3">
      <div className="flex h-2 overflow-hidden rounded-full bg-stone-100" aria-hidden="true">{parts.map((p) => <div key={p.label} className={p.color} style={{ width: `${(p.ms / total) * 100}%` }} />)}</div>
      <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-stone-600">{parts.map((p) => (
        <li key={p.label} className="flex items-center gap-1.5"><span className={`h-2 w-2 rounded-full ${p.color}`} aria-hidden="true" />{p.label} <b className="font-medium tabular-nums">{p.ms} ms</b></li>
      ))}</ul>
      {steps.wait > 300 && steps.wait > total / 2 && <p className="mt-1.5 text-xs text-stone-500">{t('Most of this time is the site building its page. A page cache makes it much shorter.')}</p>}
      {steps.wait <= total / 2 && total > 300 && <p className="mt-1.5 text-xs text-stone-500">{t('Most of this time is the network: a check opens a new connection each time, a visitor only on the first page.')}</p>}
    </div>
  );
}

export function UptimeCard({ env }: { env: any }) {
  const q = useQuery({ queryKey: ['env', env.id, 'uptime'], queryFn: () => get(`/environments/${env.id}/uptime`), refetchInterval: 60_000 });
  if (!q.data) return null;
  const u = q.data;
  const off = u.interval_min === 0;
  const badge = off ? [t('Monitoring off'), 'bg-stone-100 text-stone-500'] : { up: ['En ligne', 'bg-emerald-50 text-emerald-700'], down: ['Injoignable', 'bg-red-50 text-red-700'], unknown: [t('Not checked yet'), 'bg-stone-100 text-stone-500'] }[u.state as 'up' | 'down' | 'unknown'];
  return (
    <section className="card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('Availability')}</h3>
        <span className="flex items-center gap-3"><Link to={`/environments/${env.id}/monitoring`} className="text-xs text-brand-700 hover:underline">{t('Checked {every} · settings and alerts', { every: every(u.interval_min) })}</Link>
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge[1]}`}>{badge[0]}</span></span>
      </div>
      {u.history.length === 0 ? <p className="text-sm text-stone-500">{off ? t('This site is not watched.') : t('The site is checked {every}, as soon as it has a public domain.', { every: every(u.interval_min) })}</p> : (
        <>
          <div className="mb-3 grid grid-cols-3 gap-3 text-center">
            <div><div className="text-xl font-semibold tabular-nums">{u.uptime24h ?? '—'} %</div><div className="text-xs text-stone-500">24 heures</div></div>
            <div><div className="text-xl font-semibold tabular-nums">{u.uptime7d ?? '—'} %</div><div className="text-xs text-stone-500">7 jours</div></div>
            <div><div className="text-xl font-semibold tabular-nums">{u.avg_ms ?? '—'} ms</div><div className="text-xs text-stone-500">{t('response time')}</div></div>
          </div>
          {u.steps && <ResponseSteps steps={u.steps} />}
          <div className="flex h-6 items-end gap-px" role="img" aria-label={t('Checks over the last 24 hours')}>
            {u.history.slice(-96).map((h: any, i: number) => <div key={i} title={`${fmtDate(h.at)} — ${h.ok ? `${h.ms} ms` : h.error}`} className={`h-full flex-1 rounded-sm ${h.ok ? 'bg-emerald-400' : 'bg-red-500'}`} />)}
          </div>
          {u.incidents.length > 0 && <p className="mt-2 text-xs text-stone-500">Dernier incident : {fmtDate(u.incidents[0].at)} ({u.incidents[0].error})</p>}
        </>
      )}
    </section>
  );
}

export function DownSitesAlert() {
  const q = useQuery({ queryKey: ['uptime-down'], queryFn: () => get('/uptime/down'), refetchInterval: 60_000 });
  if (!q.data?.length) return null;
  return (
    <div role="alert" className="mb-6 rounded-xl border border-red-200 bg-red-50 p-4">
      <div className="mb-1 flex items-center gap-2 font-medium text-red-800"><WifiOff className="h-4 w-4" />{q.data.length} site(s) injoignable(s)</div>
      <ul className="text-sm text-red-700">{q.data.map((s: any) => <li key={s.id}><Link className="underline" to={`/environments/${s.id}/journal`}>{s.site} › {s.environment}</Link> {s.client && <span className="text-red-600/70">({s.client})</span>}</li>)}</ul>
    </div>
  );
}

/** On-demand HTTPS diagnostic: certificate, HTTP/2, HTTP/3 advertisement, redirect, headers. */
export function HttpCheckCard({ env }: { env: any }) {
  const real = (env.domains ?? []).filter((d: string) => !d.endsWith('.localhost'));
  const [run, setRun] = useState(0);
  const q = useQuery({ queryKey: ['env', env.id, 'http-check', run], queryFn: () => get(`/environments/${env.id}/http-check`), enabled: run > 0, staleTime: Infinity });
  const yes = (v: boolean | null, good = true) => v == null ? <span className="text-stone-400">inconnu</span> : <span className={v === good ? 'text-emerald-700' : 'text-amber-700'}>{v ? 'oui' : 'non'}</span>;
  return (
    <section className="card p-4 text-sm">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="font-semibold">Diagnostic HTTPS</h3>
        {real.length > 0 && <button className="btn-ghost" disabled={q.isFetching} onClick={() => setRun((n) => n + 1)}>{q.isFetching ? 'Analyse…' : run ? 'Relancer' : t('Run the diagnosis')}</button>}
      </div>
      {real.length === 0 ? <p className="text-stone-500">{t('Add a public domain to check the certificate and protocols.')}</p>
        : !q.data ? <p className="text-stone-500">Certificat, HTTP/2, annonce HTTP/3, redirection vers HTTPS et en-têtes de sécurité. Les certificats sont aussi vérifiés chaque jour : alerte 14 jours avant l'expiration.</p>
        : <div className="space-y-3">{q.data.results.map((r: any) => (
          <div key={r.domain}>
            <div className="font-medium">{r.domain} {r.error ? <span className="text-red-700">— {r.error}</span> : <span className={r.ok ? 'text-emerald-700' : 'text-red-700'}>— {r.ok ? 'OK' : t('to fix')}</span>}</div>
            {!r.error && (
              <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs sm:grid-cols-4">
                <div><dt className="text-stone-500">Certificat</dt><dd>{r.cert ? <span className={r.cert.trusted && r.cert.days_left >= 14 ? 'text-emerald-700' : 'text-red-700'}>{r.cert.trusted ? r.cert.issuer : 'non reconnu'} · {r.cert.days_left} j</span> : '—'}</dd></div>
                <div><dt className="text-stone-500">HTTP/2</dt><dd>{yes(r.h2)}</dd></div>
                <div><dt className="text-stone-500">{t('HTTP/3 advertised')}</dt><dd>{yes(r.h3_advertised)}</dd></div>
                <div><dt className="text-stone-500">http → https</dt><dd>{yes(r.redirects_to_https)}</dd></div>
                <div><dt className="text-stone-500">{t('Response')}</dt><dd>{r.status ?? '—'}</dd></div>
                <div><dt className="text-stone-500">HSTS</dt><dd>{yes(r.hsts)}</dd></div>
                <div><dt className="text-stone-500">{t('Not indexed')}</dt><dd>{r.noindex ? 'oui' : 'non'}</dd></div>
              </dl>
            )}
          </div>
        ))}</div>}
    </section>
  );
}
