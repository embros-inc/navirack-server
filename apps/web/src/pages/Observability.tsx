import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Download, Search, WifiOff } from 'lucide-react';
import { get } from '../api';
import { useCan } from '../can';
import { Empty, fmtDate, Loading } from '../components/ui';

const KINDS: [string, string][] = [['error', 'Erreurs'], ['access', 'Accès'], ['app', 'Application']];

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
        <div className="flex rounded-lg border border-stone-200 bg-white p-0.5" role="tablist">
          {KINDS.map(([k, l]) => <button key={k} role="tab" aria-selected={kind === k} className={`rounded-md px-3 py-1 text-sm ${kind === k ? 'bg-stone-900 text-white' : 'text-stone-600 hover:bg-stone-100'}`} onClick={() => setKind(k)}>{l}</button>)}
        </div>
        <form className="flex min-w-0 flex-1 basis-56 items-center gap-1" onSubmit={(e) => { e.preventDefault(); setApplied(q.trim()); }}>
          <div className="relative min-w-0 flex-1"><Search className="absolute left-2.5 top-2.5 h-4 w-4 text-stone-400" /><input aria-label="Filtrer les logs" className="input pl-8" placeholder="Filtrer (ex. 500, wp-login, Fatal)" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </form>
        <a className="btn-ghost" href={`/api/environments/${envId}/logs?kind=${kind}&lines=2000&download=1`}><Download className="h-4 w-4" />Télécharger</a>
      </div>
      {!logs.data ? <Loading error={logs.error} /> : logs.data.lines.length === 0 ? <Empty>{applied ? `Aucune ligne contenant « ${applied} ».` : 'Rien pour le moment.'}</Empty> : (
        <pre className="max-h-[60vh] overflow-auto rounded-xl bg-stone-950 p-4 font-mono text-[11.5px] leading-5 text-stone-200" aria-label="Lignes de log">
          {logs.data.lines.map((l: string, i: number) => <div key={i} className={/\b(error|fatal|critical)\b|" 5\d\d /i.test(l) ? 'text-red-300' : /\bwarn(ing)?\b|" 4\d\d /i.test(l) ? 'text-amber-200' : ''}>{l}</div>)}
        </pre>
      )}
      <p className="text-xs text-stone-500">500 dernières lignes, actualisées toutes les 15 s. Les valeurs des variables d'environnement sont masquées.</p>
    </div>
  );
}

export function UptimeCard({ env }: { env: any }) {
  const q = useQuery({ queryKey: ['env', env.id, 'uptime'], queryFn: () => get(`/environments/${env.id}/uptime`), refetchInterval: 60_000 });
  if (!q.data) return null;
  const u = q.data;
  const badge = { up: ['En ligne', 'bg-emerald-50 text-emerald-700'], down: ['Injoignable', 'bg-red-50 text-red-700'], unknown: ['Pas encore vérifié', 'bg-stone-100 text-stone-500'] }[u.state as 'up' | 'down' | 'unknown'];
  return (
    <section className="card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Disponibilité</h3>
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge[1]}`}>{badge[0]}</span>
      </div>
      {u.history.length === 0 ? <p className="text-sm text-stone-500">Le site est vérifié toutes les 5 minutes dès qu'il a un domaine public.</p> : (
        <>
          <div className="mb-3 grid grid-cols-3 gap-3 text-center">
            <div><div className="text-xl font-semibold tabular-nums">{u.uptime24h ?? '—'} %</div><div className="text-xs text-stone-500">24 heures</div></div>
            <div><div className="text-xl font-semibold tabular-nums">{u.uptime7d ?? '—'} %</div><div className="text-xs text-stone-500">7 jours</div></div>
            <div><div className="text-xl font-semibold tabular-nums">{u.avg_ms ?? '—'} ms</div><div className="text-xs text-stone-500">temps de réponse</div></div>
          </div>
          <div className="flex h-6 items-end gap-px" role="img" aria-label="Vérifications des dernières 24 heures">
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
