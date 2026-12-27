import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { X, AlertTriangle, Ban, CheckCircle2, CircleDashed, Clock, Info, Loader2, Moon, PauseCircle, Trash2, XCircle } from 'lucide-react';
import { ApiError } from '../api';
import { t } from '../i18n';

// ---------- status badges ----------
// Charter rule: a status is never shown by colour alone. Each one has a colour, an icon and a label.
type Tone = 'ok' | 'warn' | 'err' | 'info' | 'idle';
const TONE: Record<Tone, string> = {
  ok: 'text-emerald-700 border-emerald-700/45',
  warn: 'text-amber-700 border-amber-700/45',
  err: 'text-red-700 border-red-700/45',
  info: 'text-sky-700 border-sky-700/45',
  idle: 'text-stone-600 border-stone-300',
};
const ICON: Record<Tone, typeof CheckCircle2> = { ok: CheckCircle2, warn: AlertTriangle, err: XCircle, info: Info, idle: CircleDashed };
const STATUS: Record<string, [string, Tone, (typeof CheckCircle2)?]> = {
  running: ['En ligne', 'ok'],
  stopped: [t('Stopped'), 'idle', PauseCircle],
  sleeping: ['En veille', 'info', Moon],
  deploying: [t('Deploying…'), 'warn', Loader2],
  provisioning: [t('Creating…'), 'warn', Loader2],
  suspended: ['Suspendu', 'err', Ban],
  error: [t('Error'), 'err'],
  in_progress: ['En cours', 'warn', Loader2],
  queued: ['En file', 'idle', Clock],
  pending: ['En attente', 'idle', Clock],
  succeeded: [t('Succeeded'), 'ok'],
  failed: [t('Failed'), 'err'],
  not_installed: ['Non installé', 'idle'],
  installing: ['Installation…', 'warn', Loader2],
  installed: ['Installé', 'ok'],
  cancelled: [t('Cancelled'), 'idle', Ban],
  skipped: [t('Skipped'), 'idle', CircleDashed],
  active: ['Actif', 'ok'],
  managed: [t('Managed'), 'ok'],
  legacy: [t('Legacy'), 'warn'],
  eol: [t('End of life'), 'err'],
  candidate: ['Candidate', 'info'],
  declared: [t('Declared'), 'info'],
  removing: [t('Removing…'), 'warn', Loader2],
  expired: [t('Expired'), 'idle', Clock],
  deleted: [t('Deleted'), 'idle', Trash2],
};
export function Status({ value, task }: { value: string; task?: boolean }) {
  if (task && value === 'running') value = 'in_progress';
  const [label, tone, icon] = STATUS[value] ?? [value, 'idle' as Tone];
  const I = icon ?? ICON[tone];
  const spin = I === Loader2;
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-sm border bg-surface py-px pl-1.5 pr-2 text-xs font-semibold ${TONE[tone]}`}>
      <I aria-hidden className={`h-3.5 w-3.5 shrink-0 ${spin ? 'animate-spin motion-reduce:animate-none' : ''}`} />
      {label}
    </span>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-[22px] font-semibold leading-tight md:text-[28px]">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-stone-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-dashed border-stone-300 bg-surface/50 p-8 text-center text-sm text-stone-500">{children}</div>;
}

export function Loading({ error }: { error?: unknown } = {}) {
  if (error) return <ErrorBox error={error} />;
  return (
    <div className="space-y-3 py-2" aria-busy="true" aria-label={t('Loading')}>
      <div className="h-5 w-1/3 animate-pulse rounded bg-stone-200/70" />
      <div className="h-24 animate-pulse rounded-xl bg-stone-200/50" />
      <div className="h-24 animate-pulse rounded-xl bg-stone-200/40" />
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error as ApiError;
  const details: [string, string][] | null = Array.isArray(e.details)
    ? e.details.flatMap((d: any): [string, string][] => typeof d === 'string' ? [['', d]] : d?.message ? [[d.path ?? '', d.message]] : [])
    : e.details && typeof e.details === 'object' ? Object.entries(e.details).map(([k, v]) => [k, String(v)]) : null;
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
      {e.status === 403 && !e.details?.feature ? t('You do not have the rights for this action or page.') : e.status === 404 && !e.message ? t('Item not found.') : e.message}
      {details && details.length > 0 && <ul className="mt-1 list-disc pl-5">{details.map(([k, v], i) => <li key={k + i}>{v}{k && <span className="text-red-600/70"> ({k.split('.').pop()})</span>}</li>)}</ul>}
    </div>
  );
}

export const fmtDate = (d?: string | null) => d ? new Date(d).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'medium' }) : '—';
export const fmtBytes = (n?: number | null) => n == null ? '—' : n > 1e9 ? `${(n / 1e9).toFixed(1)} Go` : `${(n / 1e6).toFixed(1)} Mo`;
export function duration(a?: string | null, b?: string | null) {
  if (!a) return '—';
  const s = Math.max(0, Math.round(((b ? new Date(b) : new Date()).getTime() - new Date(a).getTime()) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

// ---------- toasts ----------
type Toast = { id: number; text: string; tone: 'ok' | 'error' };
const ToastCtx = createContext<(text: string, tone?: 'ok' | 'error') => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: 'ok' | 'error' = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="fixed bottom-4 left-4 right-4 z-50 flex flex-col items-end gap-2 sm:left-auto" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`rounded-lg px-4 py-2.5 text-sm shadow-pop ${toast.tone === 'ok' ? 'bg-inverse text-on-inverse' : 'bg-red-700 text-on-status'}`}>{toast.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- modal ----------
export function Modal({ open, onClose, title, children, size = 'md' }: { open: boolean; onClose: () => void; title: string; children: ReactNode;
  /** full: almost the whole screen (a catalogue to browse), its body fills the height; lg: a wider form. */ size?: 'md' | 'lg' | 'full' }) {
  if (!open) return null;
  const full = size === 'full';
  return (
    <div className={`fixed inset-0 z-40 flex items-end justify-center bg-scrim backdrop-blur-[2px] ${full ? 'sm:items-center sm:p-6' : 'sm:items-start sm:p-4 sm:pt-24'}`} onClick={onClose} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} className={`card w-full rounded-b-none p-5 shadow-pop sm:rounded-xl ${full ? 'flex h-[94vh] max-w-7xl flex-col overflow-hidden' : `max-h-[90vh] overflow-y-auto ${size === 'lg' ? 'max-w-2xl' : 'max-w-lg'}`}`} onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button className="rounded-md p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900" onClick={onClose} aria-label={t('Close')}><X className="h-4 w-4" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Displays a secret once, with a copy button. */
export function SecretOnce({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
      <div className="mb-1 font-medium text-amber-900">{label} — affiché une seule fois</div>
      <div className="flex items-center gap-2">
        <code className="flex-1 rounded bg-surface px-2 py-1 font-mono text-xs">{value}</code>
        <button className="btn-ghost" onClick={() => { navigator.clipboard.writeText(value); setCopied(true); }}>{copied ? t('Copied') : t('Copy')}</button>
      </div>
    </div>
  );
}

/** On or off, applied at once. */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}
      className="inline-grid h-8 w-11 place-items-center rounded-md align-middle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 disabled:opacity-50">
      <span aria-hidden className={`relative h-5 w-9 rounded-full transition-colors duration-150 ${checked ? 'bg-brand-600' : 'bg-stone-300'}`}>
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-[left] duration-150 motion-reduce:transition-none ${checked ? 'left-[18px]' : 'left-0.5'}`} />
      </span>
    </button>
  );
}

/** Underlined tab bar that scrolls horizontally on small screens. */
export function Tabs({ children }: { children: ReactNode }) {
  return <nav className="-mx-4 mb-6 flex gap-4 overflow-x-auto border-b border-stone-200 px-4 [scrollbar-width:none] lg:mx-0 lg:px-0">{children}</nav>;
}

/** Destructive action confirmed by typing a name (GitHub-style). */
export function ConfirmByName({ open, onClose, title, name, description, action, pending, error, onConfirm, ready = true, pendingLabel = 'Suppression…' }: {
  open: boolean; onClose: () => void; title: string; name: string; description: ReactNode; action: string; pending?: boolean; error?: unknown; onConfirm: () => void;
  /** Extra condition (e.g. a choice made in the description). */ ready?: boolean; pendingLabel?: string;
}) {
  const [typed, setTyped] = useState('');
  return (
    <Modal open={open} onClose={() => { setTyped(''); onClose(); }} title={title}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (typed === name && ready) onConfirm(); }}>
        <div className="text-sm text-stone-600">{description}</div>
        <div><label className="label" htmlFor="confirm-name">{t('To confirm, type')}{' '}<b className="font-mono text-stone-800">{name}</b></label>
          <input id="confirm-name" className="input" autoComplete="off" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} /></div>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn bg-red-700 text-on-status hover:bg-red-800" disabled={typed !== name || !ready || pending}>{pending ? pendingLabel : action}</button></div>
      </form>
    </Modal>
  );
}

export function DangerZone({ title, text, action, onClick }: { title: string; text: ReactNode; action: string; onClick: () => void }) {
  return (
    <section className="mt-8 rounded-xl border border-red-200 bg-red-50/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0"><h3 className="text-sm font-semibold text-red-800">{title}</h3><p className="text-sm text-stone-600">{text}</p></div>
        <button className="btn-danger" onClick={onClick}>{action}</button>
      </div>
    </section>
  );
}

/** Where a long piece of work is at. percent: of the step under way; done/total: steps, null when it has none. */
export interface WorkProgress { step: string; percent: number | null; done: number | null; total: number | null }

/** « Step 2 of 6: Unpacking the archive · 40 % », with a bar for the whole when its length is known. */
export function ProgressLine({ p, className = '' }: { p: WorkProgress; className?: string }) {
  const whole = p.total ? Math.min(100, (((p.done ?? 0) + (p.percent ?? 0) / 100) / p.total) * 100) : p.percent;
  const head = p.total ? t('Step {n} of {total}', { n: Math.min((p.done ?? 0) + 1, p.total), total: p.total }) : '';
  return (
    <span className={`block ${className}`}>
      <span className="block text-xs text-stone-600">{[head, p.step].filter(Boolean).join(' : ')}{p.percent !== null && <span className="tabular-nums">{` · ${p.percent} %`}</span>}</span>
      {whole !== null && (
        <span role="progressbar" aria-label={t('Progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(whole)} className="mt-1 block h-1 overflow-hidden rounded-full bg-stone-100">
          <span className="block h-full rounded-full bg-brand-600 transition-[width] duration-500 ease-out-quick motion-reduce:transition-none" style={{ width: `${Math.max(3, whole)}%` }} />
        </span>
      )}
    </span>
  );
}
