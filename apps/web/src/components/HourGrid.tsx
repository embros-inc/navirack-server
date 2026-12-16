import { t } from '../i18n';

/** Hours stored in UTC, shown in the visitor's local time. */
export const localHour = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

/** 24 toggles to pick the hours (UTC) of a daily schedule; never lets the last hour go. */
export function HourGrid({ hours, onChange, disabled, max = 24, label }: { hours: number[]; onChange: (h: number[]) => void; disabled?: boolean; max?: number; label?: string }) {
  const toggle = (h: number) => {
    const next = hours.includes(h) ? hours.filter((x) => x !== h) : [...hours, h].sort((a, b) => a - b);
    if (next.length && next.length <= max) onChange(next);
  };
  return (
    <div>
      <div className="mb-1 text-xs text-stone-500">{label ?? t('Hours (your local time): click to add or remove')}</div>
      <div className="grid grid-cols-6 gap-1 sm:grid-cols-12">{Array.from({ length: 24 }, (_, h) => (
        <button key={h} type="button" disabled={disabled} aria-pressed={hours.includes(h)} onClick={() => toggle(h)}
          className={`rounded px-1 py-1 text-xs tabular-nums ${hours.includes(h) ? 'bg-brand-600 text-brand-ink' : 'bg-stone-100 text-stone-500 hover:bg-stone-200'}`}>{localHour(h)}</button>
      ))}</div>
    </div>
  );
}
