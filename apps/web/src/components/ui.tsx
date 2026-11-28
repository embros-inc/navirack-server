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
  skipped: ['Ignoré', 'bg-stone-100 text-stone-400 ring-stone-200'],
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
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-stone-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex gap-2">{actions}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-stone-300 p-8 text-center text-sm text-stone-500">{children}</div>;
}

export function Loading() { return <div className="p-6 text-sm text-stone-400">Chargement…</div>; }

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error as ApiError;
  const details = e.details && typeof e.details === 'object' && !Array.isArray(e.details) ? Object.entries(e.details) : null;
  return (
    <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
      {e.message}
      {details && <ul className="mt-1 list-disc pl-5">{details.map(([k, v]) => <li key={k}><code>{k}</code> : {String(v)}</li>)}</ul>}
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
      <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} className={`rounded-md px-4 py-2 text-sm shadow-lg ${t.tone === 'ok' ? 'bg-stone-900 text-white' : 'bg-red-600 text-white'}`}>{t.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- modal ----------
export function Modal({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center bg-stone-900/30 p-4 pt-24" onClick={onClose}>
      <div className="card w-full max-w-lg p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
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
