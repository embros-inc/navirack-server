import type { Palette } from '../theme';

/**
 * A miniature of the panel painted with a palette: menu (shell) with its active entry, page background, a card
 * with a title, a line of secondary text, a status and the main button. Drawn from the palette's own colours, so
 * it shows a theme exactly as it will look, whatever theme the page itself is using.
 */
export function ThemePreview({ p, label, className = '' }: { p: Palette; label: string; className?: string }) {
  return (
    <svg viewBox="0 0 160 96" role="img" aria-label={label} className={`block w-full rounded-md ring-1 ring-stone-200 ${className}`}>
      <rect width="160" height="96" fill={p.bg} />
      <rect width="40" height="96" fill={p.shell} />
      <rect x="7" y="9" width="20" height="5" rx="2" fill={p['shell-ink']} />
      <rect x="5" y="24" width="30" height="9" rx="3" fill={p.accent} />
      <rect x="9" y="27.5" width="16" height="2" rx="1" fill={p['accent-ink']} />
      <rect x="9" y="40" width="19" height="2" rx="1" fill={p['shell-muted']} />
      <rect x="9" y="49" width="15" height="2" rx="1" fill={p['shell-muted']} />
      <rect x="9" y="58" width="21" height="2" rx="1" fill={p['shell-muted']} />
      <rect x="50" y="10" width="44" height="5" rx="2" fill={p.ink} />
      <rect x="50" y="24" width="100" height="62" rx="5" fill={p.surface} stroke={p.line} />
      <rect x="58" y="32" width="38" height="4" rx="2" fill={p.ink} />
      <rect x="58" y="41" width="62" height="2.5" rx="1.25" fill={p['ink-muted']} />
      <rect x="58" y="47" width="48" height="2.5" rx="1.25" fill={p['ink-muted']} />
      <circle cx="61" cy="59" r="2.5" fill={p.ok} />
      <rect x="66" y="58" width="16" height="2.5" rx="1.25" fill={p.ok} />
      <circle cx="90" cy="59" r="2.5" fill={p.err} />
      <rect x="95" y="58" width="16" height="2.5" rx="1.25" fill={p.err} />
      <rect x="58" y="68" width="34" height="11" rx="3" fill={p.accent} />
      <rect x="64" y="72.5" width="22" height="2" rx="1" fill={p['accent-ink']} />
      <rect x="98" y="72.5" width="26" height="2" rx="1" fill={p['accent-text']} />
    </svg>
  );
}
