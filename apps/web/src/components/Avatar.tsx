/** Initials of a person: first letters of the first two words of the name, or the first two of a single word. */
export function initials(name: string, email = '') {
  const words = (name.trim() || email.split('@')[0]).split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? words.slice(0, 2).map((w) => [...w][0]) : [...(words[0] ?? '?')].slice(0, 2);
  return letters.join('').toUpperCase();
}

const SIZE = { sm: 'h-8 w-8 text-[11px]', lg: 'h-14 w-14 text-lg' };
/** `quiet`: for lists of people, where only one's own avatar stands out. */
export function Avatar({ name, email, size = 'sm', quiet = false }: { name: string; email?: string; size?: keyof typeof SIZE; quiet?: boolean }) {
  return <span aria-hidden className={`grid shrink-0 select-none place-items-center rounded-full font-bold ${SIZE[size]} ${quiet ? 'bg-stone-100 text-stone-600' : 'bg-brand-600 text-brand-ink'}`}>{initials(name, email)}</span>;
}
