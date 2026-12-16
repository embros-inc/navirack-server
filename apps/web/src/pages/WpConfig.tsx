import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Bug, CalendarClock, Code2, Gauge, Globe, KeyRound, Lock, Plus, RefreshCw, RotateCcw, Search, ShieldCheck, SlidersHorizontal, Trash2, Undo2 } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, useToast } from '../components/ui';
import { t } from '../i18n';

/** wp-config.php from the panel: guided settings for everyone, every constant and variable for developers. */

type Kind = 'constant' | 'variable';
type Typed = { kind: 'text'; value: string } | { kind: 'bool'; value: boolean } | { kind: 'number'; value: number } | { kind: 'php'; value: string } | { kind: 'null' };
interface Entry { name: string; value: unknown; type: Kind; secret?: boolean; locked?: boolean }
interface Pending { name: string; type: Kind; value?: Typed; remove?: boolean }

const keyOf = (type: Kind, name: string) => `${type}:${name}`;
const typedOf = (v: unknown): Typed => typeof v === 'boolean' ? { kind: 'bool', value: v } : typeof v === 'number' ? { kind: 'number', value: v } : v === null ? { kind: 'null' } : { kind: 'text', value: String(v ?? '') };
const plain = (v: Typed | undefined): unknown => !v ? undefined : v.kind === 'null' ? null : v.kind === 'php' ? v.value : v.value;
const show = (v: unknown) => v === true ? 'true' : v === false ? 'false' : v === null ? 'null' : typeof v === 'string' ? `'${v}'` : String(v);

/** One guided setting: what it does in plain words, and WordPress's own value when the file says nothing. */
interface Setting { name: string; label: string; help: string; control: 'bool' | 'select' | 'number' | 'text'; def: unknown; options?: [unknown, string][]; unit?: string; placeholder?: string }
const GROUPS: { id: string; title: string; icon: any; intro: string; items: Setting[] }[] = [
  { id: 'debug', title: t('Troubleshooting'), icon: Bug, intro: t('To find the cause of a white page or an error. Turn it off again once fixed.'), items: [
    { name: 'WP_DEBUG', label: t('Debug mode'), help: t('WordPress reports PHP errors and warnings.'), control: 'bool', def: false },
    { name: 'WP_DEBUG_LOG', label: t('Write errors to a log'), help: t('In wp-content/debug.log (visitors cannot open it: Navirack blocks .log files).'), control: 'bool', def: false },
    { name: 'WP_DEBUG_DISPLAY', label: t('Show errors on the pages'), help: t('Visitors would see them too: keep it off on a live site.'), control: 'bool', def: true },
    { name: 'SCRIPT_DEBUG', label: t('Uncompressed scripts'), help: t('Loads the readable versions of the JavaScript and CSS files.'), control: 'bool', def: false },
    { name: 'SAVEQUERIES', label: t('Record database queries'), help: t('For a profiler plugin. Slows the site down.'), control: 'bool', def: false },
  ] },
  { id: 'perf', title: t('Performance'), icon: Gauge, intro: t('Memory, cache and how much history WordPress keeps.'), items: [
    { name: 'WP_MEMORY_LIMIT', label: t('Memory for the site'), help: t('Raise it if a plugin reports “memory exhausted”. The plan limit of the site still applies.'), control: 'select', def: '40M', options: [['64M', '64 Mo'], ['128M', '128 Mo'], ['256M', '256 Mo'], ['512M', '512 Mo']] },
    { name: 'WP_MAX_MEMORY_LIMIT', label: t('Memory for the administration'), help: t('Imports, image resizing, updates.'), control: 'select', def: '256M', options: [['128M', '128 Mo'], ['256M', '256 Mo'], ['512M', '512 Mo'], ['1024M', '1 Go']] },
    { name: 'WP_CACHE', label: t('Page cache'), help: t('Needed by cache plugins (WP Super Cache, W3 Total Cache…). They usually turn it on themselves.'), control: 'bool', def: false },
    { name: 'WP_POST_REVISIONS', label: t('Revisions kept per article'), help: t('Each save keeps a copy. Fewer copies, lighter database.'), control: 'select', def: true, options: [[true, t('Unlimited')], [false, t('None')], [3, '3'], [5, '5'], [10, '10'], [25, '25']] },
    { name: 'AUTOSAVE_INTERVAL', label: t('Automatic save while writing'), help: t('Every how many seconds the editor saves a draft.'), control: 'number', def: 60, unit: 's' },
    { name: 'EMPTY_TRASH_DAYS', label: t('Days before the trash is emptied'), help: t('0 deletes at once, without a trash.'), control: 'number', def: 30, unit: t('days') },
  ] },
  { id: 'security', title: t('Security'), icon: ShieldCheck, intro: t('Limit what can be changed from the WordPress administration.'), items: [
    { name: 'DISALLOW_FILE_EDIT', label: t('Block the theme and plugin editor'), help: t('Recommended: a stolen account can no longer write PHP code from the administration.'), control: 'bool', def: false },
    { name: 'DISALLOW_FILE_MODS', label: t('Block installs and updates from WordPress'), help: t('Plugins and themes then change only through Navirack (its updates keep working).'), control: 'bool', def: false },
    { name: 'FORCE_SSL_ADMIN', label: t('Administration over HTTPS only'), help: t('Sign-in and administration always encrypted.'), control: 'bool', def: false },
  ] },
  { id: 'updates', title: t('WordPress’s own updates'), icon: RefreshCw, intro: t('Navirack already updates the site with a backup and automatic rollback (WordPress tab). These settings concern WordPress’s built-in updater.'), items: [
    { name: 'AUTOMATIC_UPDATER_DISABLED', label: t('Turn off WordPress’s own updater'), help: t('Leaves updates to Navirack alone.'), control: 'bool', def: false },
    { name: 'WP_AUTO_UPDATE_CORE', label: t('Core updates by WordPress'), help: t('Only while WordPress’s updater is on.'), control: 'select', def: 'minor', options: [['minor', t('Fixes only')], [true, t('All')], [false, t('None')]] },
  ] },
  { id: 'cron', title: t('Scheduled tasks'), icon: CalendarClock, intro: t('WordPress runs its tasks (publishing, e-mails, backups of plugins) when someone visits.'), items: [
    { name: 'DISABLE_WP_CRON', label: t('Do not run tasks on visits'), help: t('Faster pages. Then add a task “wp cron event run --due-now” every 5 minutes in the Tasks tab.'), control: 'bool', def: false },
  ] },
  { id: 'site', title: t('Addresses and environment'), icon: Globe, intro: t('Usually set in Settings › General of WordPress. Here they take over.'), items: [
    { name: 'WP_HOME', label: t('Site address'), help: t('What visitors type, e.g. https://www.example.com'), control: 'text', def: '', placeholder: 'https://' },
    { name: 'WP_SITEURL', label: t('WordPress address'), help: t('Where the WordPress files are. Usually the same as the site address.'), control: 'text', def: '', placeholder: 'https://' },
    { name: 'WP_ENVIRONMENT_TYPE', label: t('Kind of environment'), help: t('Some plugins behave differently outside production (e-mails, payments in test mode…).'), control: 'select', def: 'production', options: [['production', 'Production'], ['staging', t('Staging')], ['development', t('Development')], ['local', 'Local']] },
  ] },
];
const GUIDED = new Set(GROUPS.flatMap((g) => g.items.map((i) => i.name)));

export function WpConfigPanel({ envId }: { envId: number }) {
  const toast = useToast();
  const key = ['env', envId, 'wordpress', 'config'];
  const q = useQuery({ queryKey: key, queryFn: () => get(`/environments/${envId}/wordpress/config`), staleTime: 60_000 });
  const [mode, setMode] = useState<'guided' | 'all'>('guided');
  const [pending, setPending] = useState<Map<string, Pending>>(new Map());
  const entries: Entry[] = q.data?.entries ?? [];
  const byKey = useMemo(() => new Map(entries.map((e) => [keyOf(e.type, e.name), e])), [entries]);
  const stage = (p: Pending) => setPending((old) => {
    const next = new Map(old);
    const k = keyOf(p.type, p.name);
    const cur = byKey.get(k);
    // Back to what the file already says: nothing to save.
    const same = p.remove ? !cur : cur && !cur.secret && p.value && p.value.kind !== 'php' && JSON.stringify(plain(p.value)) === JSON.stringify(cur.value);
    if (same) next.delete(k); else next.set(k, p);
    return next;
  });
  const unstage = (k: string) => setPending((old) => { const next = new Map(old); next.delete(k); return next; });
  const save = useMutation({
    mutationFn: () => api('PUT', `/environments/${envId}/wordpress/config`, { changes: [...pending.values()].map((p) => p.remove ? { name: p.name, type: p.type, remove: true } : { name: p.name, type: p.type, value: p.value }) }),
    onSuccess: (r: any) => { queryClient.setQueryData(key, r); setPending(new Map()); toast(t('wp-config.php saved: WordPress reads it correctly')); },
  });
  const salts = useMutation({ mutationFn: () => post(`/environments/${envId}/wordpress/config/shuffle-salts`), onSuccess: () => toast(t('New security keys: everyone signs in again')), onError: (e: any) => toast(e.message, 'error') });

  if (!q.data) return <Loading error={q.error} />;
  /** Value WordPress will use, staged changes included: `undefined` when the file does not define it. */
  const effective = (name: string, type: Kind = 'constant'): { value: unknown; defined: boolean; staged: boolean } => {
    const p = pending.get(keyOf(type, name));
    if (p) return p.remove ? { value: undefined, defined: false, staged: true } : { value: plain(p.value), defined: true, staged: true };
    const e = byKey.get(keyOf(type, name));
    return e ? { value: e.value, defined: true, staged: false } : { value: undefined, defined: false, staged: false };
  };
  const others = entries.filter((e) => !GUIDED.has(e.name) && !e.locked).length;

  return (
    <div className="space-y-5 pb-20">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-base font-semibold">{t('WordPress configuration')} <span className="font-mono text-sm font-normal text-stone-500">wp-config.php</span></h2>
          <p className="mt-1 text-sm text-stone-600">{t('Each save is checked: if WordPress can no longer read the file, the previous one is put back at once. The database connection and the keys stay managed by Navirack.')}</p>
        </div>
        <div role="tablist" aria-label={t('Display')} className="inline-flex rounded-lg border border-stone-200 bg-surface p-0.5 text-sm">
          {([['guided', t('Guided settings'), SlidersHorizontal], ['all', t('All entries'), Code2]] as const).map(([k, label, Icon]) => (
            <button key={k} role="tab" aria-selected={mode === k} onClick={() => setMode(k)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 transition-colors duration-150 ${mode === k ? 'bg-shell text-shell-ink' : 'text-stone-600 hover:text-stone-900'}`}>
              <Icon className="h-4 w-4" />{label}{k === 'all' && <span className={`rounded px-1 text-[11px] tabular-nums ${mode === k ? 'bg-white/15' : 'bg-stone-100'}`}>{entries.length}</span>}
            </button>
          ))}
        </div>
      </div>

      {mode === 'guided' ? (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            {GROUPS.map((g) => (
              <section key={g.id} className="card p-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold"><g.icon className="h-4 w-4 text-brand-700" />{g.title}</h3>
                <p className="mt-1 text-xs text-stone-500">{g.intro}</p>
                <ul className="mt-3 divide-y divide-stone-100">
                  {g.items.map((s) => <SettingRow key={s.name} s={s} state={effective(s.name)} onChange={(v) => stage({ name: s.name, type: 'constant', value: v })}
                    onReset={() => { const k = keyOf('constant', s.name); if (pending.has(k) && !pending.get(k)!.remove && !byKey.has(k)) unstage(k); else stage({ name: s.name, type: 'constant', remove: true }); }} />)}
                </ul>
              </section>
            ))}
          </div>
          {others > 0 && <p className="text-sm text-stone-600">{t('The file also holds {count} other entries (plugins, custom code).', { count: others })} <button className="text-brand-700 hover:underline" onClick={() => setMode('all')}>{t('See all entries')}</button></p>}
        </>
      ) : <AllEntries entries={entries} pending={pending} stage={stage} unstage={unstage} />}

      <section className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="max-w-xl">
          <h3 className="flex items-center gap-2 text-sm font-semibold"><KeyRound className="h-4 w-4 text-brand-700" />{t('Security keys and salts')}</h3>
          <p className="mt-1 text-xs text-stone-500">{t('Renew them after a suspected intrusion or when someone leaves: every session ends, everyone signs in again.')}</p>
        </div>
        <button className="btn-ghost" disabled={salts.isPending} onClick={() => { if (confirm(t('Renew the keys? Everyone, you included, will have to sign in to WordPress again.'))) salts.mutate(); }}>
          <RotateCcw className="h-4 w-4" />{salts.isPending ? t('Renewing…') : t('Renew the keys')}</button>
      </section>
      <p className="text-xs text-stone-500">{t('Need something these screens do not cover (code, conditions)?')} <Link className="text-brand-700 hover:underline" to={`/environments/${envId}/files`}>{t('Edit wp-config.php in the file manager')}</Link></p>

      {pending.size > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-stone-200 bg-surface/95 px-4 py-3 shadow-lg backdrop-blur" role="region" aria-label={t('Unsaved changes')}>
          <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3">
            <span className="text-sm font-medium">{t('{count} unsaved change(s)', { count: pending.size })}</span>
            <span className="hidden min-w-0 flex-1 truncate font-mono text-xs text-stone-500 sm:block">{[...pending.values()].map((p) => p.remove ? `− ${p.name}` : p.name).join(' · ')}</span>
            <div className="ml-auto flex gap-2">
              <button className="btn-ghost" disabled={save.isPending} onClick={() => { setPending(new Map()); save.reset(); }}><Undo2 className="h-4 w-4" />{t('Cancel')}</button>
              <button className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? t('Checking and saving…') : t('Save')}</button>
            </div>
          </div>
          {save.error && <div className="mx-auto mt-2 max-w-6xl"><ErrorBox error={save.error} /></div>}
        </div>
      )}
    </div>
  );
}

function SettingRow({ s, state, onChange, onReset }: { s: Setting; state: { value: unknown; defined: boolean; staged: boolean }; onChange: (v: Typed) => void; onReset: () => void }) {
  const value = state.defined ? state.value : s.def;
  const id = `wpc-${s.name}`;
  const known = s.options?.some(([v]) => v === value);
  let control;
  if (s.control === 'bool') {
    const on = value === true || value === 1 || value === '1' || value === 'true';
    control = (
      <button id={id} type="button" role="switch" aria-checked={on} onClick={() => onChange({ kind: 'bool', value: !on })}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-150 ${on ? 'bg-emerald-700' : 'bg-stone-300'}`}>
        <span className={`h-4 w-4 rounded-full bg-surface shadow transition-transform duration-150 ease-out-quick ${on ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
      </button>
    );
  } else if (s.control === 'select') {
    control = (
      <select id={id} className="input !w-auto !py-1 text-sm" value={known ? JSON.stringify(value) : '__other'} onChange={(e) => { if (e.target.value !== '__other') onChange(typedOf(JSON.parse(e.target.value))); }}>
        {!state.defined && <option value={JSON.stringify(s.def)}>{t('Default ({value})', { value: s.options?.find(([v]) => v === s.def)?.[1] ?? String(s.def) })}</option>}
        {s.options!.filter(([v]) => state.defined || v !== s.def).map(([v, l]) => <option key={JSON.stringify(v)} value={JSON.stringify(v)}>{l}</option>)}
        {!known && <option value="__other">{show(value)}</option>}
      </select>
    );
  } else if (s.control === 'number') {
    control = <span className="flex items-center gap-1.5"><input id={id} type="number" min={0} className="input !w-24 !py-1 text-right text-sm tabular-nums" value={typeof value === 'number' ? value : String(value ?? '')}
      onChange={(e) => e.target.value !== '' && onChange({ kind: 'number', value: Number(e.target.value) })} />{s.unit && <span className="text-xs text-stone-500">{s.unit}</span>}</span>;
  } else {
    control = <input id={id} className="input !py-1 text-sm sm:!w-64" placeholder={s.placeholder} value={String(value ?? '')} onChange={(e) => onChange({ kind: 'text', value: e.target.value })} />;
  }
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1 basis-60">
        <label htmlFor={id} className="flex flex-wrap items-center gap-2 text-sm font-medium">
          {s.label}
          {state.staged && <span className="rounded bg-brand-100 px-1.5 text-[11px] font-medium text-brand-800">{t('changed')}</span>}
        </label>
        <p className="text-xs text-stone-500">{s.help}</p>
        <p className="mt-0.5 font-mono text-[11px] text-stone-400">{s.name}{state.defined
          ? <> · <button type="button" className="font-sans text-brand-700 hover:underline" onClick={onReset}>{t('back to the WordPress default')}</button></>
          : <span className="font-sans"> · {t('WordPress default')}</span>}</p>
      </div>
      {control}
    </li>
  );
}

function AllEntries({ entries, pending, stage, unstage }: { entries: Entry[]; pending: Map<string, Pending>; stage: (p: Pending) => void; unstage: (k: string) => void }) {
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const added = [...pending.values()].filter((p) => !p.remove && !entries.some((e) => keyOf(e.type, e.name) === keyOf(p.type, p.name)));
  const rows: Entry[] = [...entries, ...added.map((p): Entry => ({ name: p.name, type: p.type, value: plain(p.value) }))]
    .filter((e) => !filter || e.name.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => Number(!!a.locked) - Number(!!b.locked) || a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-stone-100 p-3">
        <label className="relative min-w-0 flex-1 basis-48"><Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
          <input className="input !pl-8" placeholder={t('Search a constant…')} value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={t('Search a constant…')} /></label>
        <button className="btn-ghost" onClick={() => { setAdding(true); setEditing(null); }}><Plus className="h-4 w-4" />{t('Add an entry')}</button>
      </div>
      {adding && <div className="border-b border-stone-100 bg-stone-50 p-3"><EntryEditor isNew onCancel={() => setAdding(false)} onDone={(p) => { stage(p); setAdding(false); }} /></div>}
      <div className="overflow-x-auto"><table className="w-full">
        <thead className="bg-stone-50"><tr><th className="th">{t('Name')}</th><th className="th">{t('Value')}</th><th className="th">Type</th><th className="th" /></tr></thead>
        <tbody>{rows.map((e) => {
          const k = keyOf(e.type, e.name);
          const p = pending.get(k);
          if (editing === k) return <tr key={k}><td colSpan={4} className="td bg-stone-50"><EntryEditor entry={e} initial={p?.value} onCancel={() => setEditing(null)} onDone={(np) => { stage(np); setEditing(null); }} /></td></tr>;
          const v = p && !p.remove ? plain(p.value) : e.value;
          return (
            <tr key={k} className={p?.remove ? 'opacity-50' : ''}>
              <td className="td font-mono text-xs"><span className={p?.remove ? 'line-through' : ''}>{e.type === 'variable' ? '$' : ''}{e.name}</span>
                {p && <span className="ml-2 rounded bg-brand-100 px-1.5 font-sans text-[11px] font-medium text-brand-800">{p.remove ? t('removed') : entries.some((x) => keyOf(x.type, x.name) === k) ? t('changed') : t('new')}</span>}</td>
              <td className="td max-w-md break-all font-mono text-xs">{e.secret && !p ? <span className="font-sans text-stone-500">•••••••• {t('(hidden)')}</span> : p?.value?.kind === 'php' ? <span className="text-brand-800">{String(v)}</span> : show(v)}</td>
              <td className="td text-xs text-stone-500">{e.type === 'constant' ? 'define()' : t('variable')}</td>
              <td className="td whitespace-nowrap text-right">
                {e.locked ? <span className="inline-flex items-center gap-1 text-xs text-stone-500" title={t('Managed by Navirack: changing it would cut the site from its database or its keys')}><Lock className="h-3.5 w-3.5" />{t('Navirack')}</span>
                  : p ? <button className="text-xs text-brand-700 hover:underline" onClick={() => unstage(k)}>{t('Undo')}</button>
                  : <span className="inline-flex gap-3">
                      <button className="text-xs text-brand-700 hover:underline" onClick={() => { setEditing(k); setAdding(false); }}>{e.secret ? t('Replace') : t('Edit')}</button>
                      <button className="text-stone-400 hover:text-red-700" aria-label={t('Remove {name}', { name: e.name })} onClick={() => stage({ name: e.name, type: e.type, remove: true })}><Trash2 className="h-4 w-4" /></button>
                    </span>}
              </td>
            </tr>
          );
        })}</tbody>
      </table></div>
    </section>
  );
}

const KINDS: [Typed['kind'], string][] = [['text', t('Text')], ['bool', t('Yes / no')], ['number', t('Number')], ['php', t('PHP expression')], ['null', 'null']];

function EntryEditor({ entry, initial, isNew, onCancel, onDone }: { entry?: Entry; initial?: Typed; isNew?: boolean; onCancel: () => void; onDone: (p: Pending) => void }) {
  const start: Typed = initial ?? (entry && !entry.secret ? typedOf(entry.value) : { kind: 'text', value: '' });
  const [name, setName] = useState(entry?.name ?? '');
  const [type, setType] = useState<Kind>(entry?.type ?? 'constant');
  const [kind, setKind] = useState<Typed['kind']>(start.kind);
  const [text, setText] = useState(start.kind === 'text' || start.kind === 'php' ? start.value : start.kind === 'number' ? String(start.value) : '');
  const [bool, setBool] = useState(start.kind === 'bool' ? start.value : true);
  const nameOk = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name);
  const value: Typed | null = kind === 'bool' ? { kind, value: bool } : kind === 'null' ? { kind } : kind === 'number' ? (text.trim() !== '' && Number.isFinite(Number(text)) ? { kind, value: Number(text) } : null) : kind === 'php' ? (text.trim() ? { kind, value: text.trim() } : null) : { kind: 'text', value: text };
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (value && nameOk) onDone({ name, type, value }); }}>
      {isNew ? <>
        <label className="text-xs text-stone-600">{t('Name')}<input autoFocus className={`input mt-1 font-mono !w-56 ${name && !nameOk ? '!border-red-400' : ''}`} value={name} onChange={(e) => setName(e.target.value)} placeholder="MY_CONSTANT" /></label>
        <label className="text-xs text-stone-600">{t('Kind')}<select className="input mt-1 !w-auto" value={type} onChange={(e) => setType(e.target.value as Kind)}><option value="constant">define()</option><option value="variable">{t('variable')} ($)</option></select></label>
      </> : <span className="self-center font-mono text-xs font-medium">{entry!.type === 'variable' ? '$' : ''}{entry!.name}</span>}
      <label className="text-xs text-stone-600">{t('Value type')}<select className="input mt-1 !w-auto" value={kind} onChange={(e) => setKind(e.target.value as Typed['kind'])}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      {kind === 'bool' ? <label className="text-xs text-stone-600">{t('Value')}<select className="input mt-1 !w-auto" value={String(bool)} onChange={(e) => setBool(e.target.value === 'true')}><option value="true">true</option><option value="false">false</option></select></label>
        : kind !== 'null' && <label className="min-w-0 flex-1 basis-56 text-xs text-stone-600">{t('Value')}
          <input autoFocus={!isNew} className="input mt-1 font-mono" type={kind === 'number' ? 'number' : 'text'} step="any" value={text} onChange={(e) => setText(e.target.value)}
            placeholder={kind === 'php' ? 'E_ALL & ~E_DEPRECATED' : entry?.secret ? t('New value (the current one stays hidden)') : ''} /></label>}
      <div className="flex gap-2">
        <button type="button" className="btn-ghost" onClick={onCancel}>{t('Cancel')}</button>
        <button className="btn-primary" disabled={!value || !nameOk}>{t('OK')}</button>
      </div>
      {kind === 'php' && <p className="basis-full text-xs text-stone-500">{t('Numbers, true/false/null, constants and operators only (no function calls, no variables). Text goes in “Text”.')}</p>}
    </form>
  );
}
