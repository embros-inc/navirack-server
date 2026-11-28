import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { ApiError } from '../api';

// ---------- status badges ----------
const STATUS: Record<string, [string, string]> = {
  running: ['En ligne', 'bg-emerald-50 text-emerald-700 ring-emerald-200'],
  stopped: ['Arrêté', 'bg-stone-100 text-stone-600 ring-stone-200'],
  sleeping: ['En veille', 'bg-sky-50 text-sky-700 ring-sky-200'],
  deploying: ['Déploiement…', 'bg-amber-50 text-amber-700 ring-amber-200'],
  provisioning: ['Création…', 'bg-amber-50 text-amber-700 ring-amber-200'],
  suspended: ['Suspendu', 'bg-red-50 text-red-700 ring-red-200'],
  error: ['Erreur', 'bg-red-50 text-red-700 ring-red-200'],
  in_progress: ['En cours', 'bg-amber-50 text-amber-700 ring-amber-200'],
  queued: ['En file', 'bg-stone-100 text-stone-600 ring-stone-200'],
  pending: ['En attente', 'bg-stone-100 text-stone-500 ring-stone-200'],
  succeeded: ['Réussi', 'bg-emerald-50 text-emerald-700 ring-emerald-200'],
  failed: ['Échec', 'bg-red-50 text-red-700 ring-red-200'],
  cancelled: ['Annulé', 'bg-stone-100 text-stone-500 ring-stone-200'],
  skipped: ['Sautée', 'bg-stone-100 text-stone-400 ring-stone-200'],
  active: ['Actif', 'bg-emerald-50 text-emerald-700 ring-emerald-200'],
  managed: ['Gérée', 'bg-emerald-50 text-emerald-700 ring-emerald-200'],
  legacy: ['Héritage', 'bg-amber-50 text-amber-700 ring-amber-200'],
  eol: ['Fin de vie', 'bg-red-50 text-red-700 ring-red-200'],
  candidate: ['Candidate', 'bg-sky-50 text-sky-700 ring-sky-200'],
};
export function Status({ value, task }: { value: string; task?: boolean }) {
  if (task && value === 'running') value = 'in_progress';
  const [label, cls] = STATUS[value] ?? [value, 'bg-stone-100 text-stone-600 ring-stone-200'];
  const live = value === 'running' || value === 'deploying' || value === 'provisioning' || value === 'in_progress';
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${cls}`}>
      {live && <span className={`h-1.5 w-1.5 rounded-full ${value === 'running' ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'}`} />}
      {label}
    </span>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight md:text-2xl">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-stone-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-dashed border-stone-300 bg-white/50 p-8 text-center text-sm text-stone-500">{children}</div>;
}

export function Loading({ error }: { error?: unknown } = {}) {
  if (error) return <ErrorBox error={error} />;
  return (
    <div className="space-y-3 py-2" aria-busy="true" aria-label="Chargement">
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
    ? e.details.filter((d: any) => d?.message).map((d: any) => [d.path ?? '', d.message])
    : e.details && typeof e.details === 'object' ? Object.entries(e.details).map(([k, v]) => [k, String(v)]) : null;
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
      {e.status === 403 && !e.details?.feature ? "Vous n'avez pas les droits pour cette action ou cette page." : e.status === 404 && !e.message ? 'Élément introuvable.' : e.message}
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
        {toasts.map((t) => (
          <div key={t.id} className={`rounded-lg px-4 py-2.5 text-sm shadow-lg ${t.tone === 'ok' ? 'bg-stone-900 text-white' : 'bg-red-600 text-white'}`}>{t.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- modal ----------
export function Modal({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-stone-900/40 backdrop-blur-[2px] sm:items-start sm:p-4 sm:pt-24" onClick={onClose} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} className="card max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-b-none p-5 shadow-xl sm:rounded-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-semibold">{title}</h2>
          <button className="text-stone-400 hover:text-stone-700" onClick={onClose} aria-label="Fermer">✕</button>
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
        <code className="flex-1 rounded bg-white px-2 py-1 font-mono text-xs">{value}</code>
        <button className="btn-ghost" onClick={() => { navigator.clipboard.writeText(value); setCopied(true); }}>{copied ? 'Copié' : 'Copier'}</button>
      </div>
    </div>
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
        <div><label className="label" htmlFor="confirm-name">Pour confirmer, saisissez <b className="font-mono text-stone-800">{name}</b></label>
          <input id="confirm-name" className="input" autoComplete="off" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} /></div>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={onClose}>Annuler</button>
          <button className="btn bg-red-600 text-white hover:bg-red-700" disabled={typed !== name || !ready || pending}>{pending ? pendingLabel : action}</button></div>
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
