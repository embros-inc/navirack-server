/** What the imports have in common: the place to drop a file, and the work step by step. */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, Loader2, X, type LucideIcon } from 'lucide-react';
import type { Sending } from '../pieces';
import { fmtBytes } from './ui';
import { t } from '../i18n';

export function FileSlot({ icon: Icon, title, hint, accept, pattern, wrong, file, onFile, optional }: { icon: LucideIcon; title: string; hint: string; accept: string; pattern: RegExp; wrong: string; file: File | null; onFile: (f: File | null) => void; optional?: boolean }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [bad, setBad] = useState(false);
  const take = (f: File | undefined) => { if (!f) return; const ok = pattern.test(f.name) && f.size > 0; setBad(!ok); onFile(ok ? f : null); };
  return (
    <div>
      <div onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files[0]); }}
        className={`flex min-h-32 items-start gap-3 rounded-lg border p-4 transition-colors duration-150 ${over ? 'border-brand-500 bg-brand-50' : file ? 'border-stone-300 bg-surface' : 'border-dashed border-stone-300 bg-stone-50'} ${optional && !file ? 'opacity-70' : ''}`}>
        <Icon aria-hidden className={`mt-0.5 h-5 w-5 shrink-0 ${file ? 'text-brand-700' : 'text-stone-400'}`} />
        <div className="min-w-0 flex-1">
          <label htmlFor={id} className="text-sm font-medium">{title}</label>
          <p id={`${id}-h`} className="mt-0.5 break-words text-sm text-stone-600">{file ? <><span className="break-all font-mono text-xs">{file.name}</span> · {fmtBytes(file.size)}</> : hint}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input ref={input} id={id} type="file" accept={accept} aria-describedby={`${id}-h`} className="sr-only" onChange={(e) => { take(e.target.files?.[0]); e.target.value = ''; }} />
            <button type="button" className="btn-ghost" onClick={() => input.current?.click()}>{file ? t('Choose another file') : t('Choose a file')}</button>
            {file ? <button type="button" className="inline-flex h-8 w-8 items-center justify-center rounded-md text-stone-500 hover:bg-stone-100 hover:text-stone-900" aria-label={t('Remove {name}', { name: file.name })} onClick={() => onFile(null)}><X aria-hidden className="h-4 w-4" /></button>
              : <span className="text-xs text-stone-500 max-sm:hidden">{t('or drop it here')}</span>}
          </div>
        </div>
      </div>
      {bad && <p role="alert" className="mt-1 text-sm text-red-700">{wrong}</p>}
    </div>
  );
}

export const elapsed = (from: string | number, now: number) => {
  const s = Math.max(0, Math.round((now - new Date(from).getTime()) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(s / 3600)} h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}`;
};

/** The phases of the operation that make this step, and its name. */
export type Step = [phases: string[], label: string];

export function WorkSteps({ steps, sending, item, source, onStop }: { steps: Step[]; sending?: Sending; item: any; source?: string; onStop: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const phase = item ? item.progress?.phase ?? null : 'send';
  const at = steps.findIndex(([keys]) => keys.includes(phase));
  const pct = item ? item.progress?.percent ?? null : sending && sending.total ? Math.floor((100 * sending.sent) / sending.total) : 0;
  const rate = sending && sending.sent > sending.startedWith ? (sending.sent - sending.startedWith) / Math.max(1, (now - sending.startedAt) / 1000) : 0;
  const left = rate ? (sending!.total - sending!.sent) / rate : null;
  const detail: ReactNode = !item && sending
    ? <>{fmtBytes(sending.sent)} / {fmtBytes(sending.total)}{sending.waiting ? ` · ${t('connection lost, new try soon')}` : left !== null && ` · ${t('about {time} left', { time: elapsed(now - left * 1000, now) })}`}</>
    : item?.progress?.since ? t('for {time}', { time: elapsed(item.progress.since, now) }) : null;
  const total = item?.created_at ? elapsed(item.started_at ?? item.created_at, now) : null;
  return (
    <section className="card max-w-2xl p-5" aria-labelledby="imp-run">
      <h2 id="imp-run" className="text-sm font-semibold">{t('Import in progress')}</h2>
      <p className="mt-0.5 break-all text-xs text-stone-500">{source ?? sending?.files.map((f) => f.name).join(' + ')}</p>
      {item?.status === 'queued' && <p className="mt-1 text-sm text-stone-600">{t('Waiting for its turn')}</p>}
      <ol className="mt-4 space-y-3">
        {steps.map(([keys, label], n) => {
          const done = n < at, on = n === at;
          return (
            <li key={keys[0]} className="flex gap-3 text-sm" aria-current={on ? 'step' : undefined}>
              <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center">{done ? <Check aria-label={t('Done')} className="h-4 w-4 text-emerald-700" /> : on ? <Loader2 aria-hidden className="h-4 w-4 animate-spin text-brand-700 motion-reduce:animate-none" /> : <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-stone-300" />}</span>
              <div className="min-w-0 flex-1">
                <div className={`flex justify-between gap-3 ${on ? 'font-medium text-stone-900' : done ? 'text-stone-600' : 'text-stone-500'}`}><span>{label}</span>{on && pct !== null && <span className="tabular-nums">{pct} %</span>}</div>
                {on && pct !== null && <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-stone-100" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><div className="h-full rounded-full bg-brand-600 transition-[width] duration-500 ease-out" style={{ width: `${pct}%` }} /></div>}
                {on && detail && <p className="mt-1 text-xs tabular-nums text-stone-500">{detail}</p>}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-stone-100 pt-3 text-xs text-stone-500">
        {item ? <p>{t('It goes on in the background: you can close this page.')}{total && item.status === 'running' && <> <span className="tabular-nums">{t('Started {time} ago.', { time: total })}</span></>}</p>
          : <><p className="flex-1">{t('You can visit the rest of the panel, but keep this browser tab open.')}</p>
            <button type="button" className="btn-ghost" onClick={onStop}>{t('Stop sending')}</button></>}
      </div>
    </section>
  );
}
