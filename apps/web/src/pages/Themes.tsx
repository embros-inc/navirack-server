import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, Download, Trash2, Upload } from 'lucide-react';
import { ApiError, api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, PageHeader, useToast } from '../components/ui';
import { ThemePreview } from '../components/ThemePreview';
import { useMe } from '../me';
import type { ThemeView } from '../theme';
import { t } from '../i18n';

const refresh = () => { queryClient.invalidateQueries({ queryKey: ['themes'] }); queryClient.invalidateQueries({ queryKey: ['appearance'] }); };

/** Installation themes: import a theme file, choose the default, share or remove a theme. */
export function ThemesPage() {
  const me = useMe();
  const admin = me.role === 'superadmin';
  const toast = useToast();
  const file = useRef<HTMLInputElement>(null);
  const [readError, setReadError] = useState<unknown>(null);
  const q = useQuery<ThemeView[]>({ queryKey: ['themes'], queryFn: () => get('/themes') });
  const install = useMutation({
    mutationFn: (body: unknown) => post<{ theme: ThemeView; updated: boolean; warnings: string[] }>('/themes', body),
    onSuccess: (r) => { refresh(); toast(`${r.theme.name} ${r.updated ? 'mis à jour' : 'installé'}${r.warnings.length ? `. ${r.warnings.join(' ')}` : ''}`); },
  });
  const onFile = async (f: File | undefined) => {
    setReadError(null); install.reset();
    if (!f) return;
    if (f.size > 16 * 1024) { setReadError(new ApiError(422, t('The file is over 16 KB: a theme only holds colours.'))); return; }
    try { install.mutate(JSON.parse(await f.text())); } catch { setReadError(new ApiError(422, t('{name} is not valid JSON.', { name: f.name }))); }
    if (file.current) file.current.value = '';
  };
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader
        title={t('Themes')}
        subtitle={t('Themes installed here are offered to every user, in My profile › Appearance. Each one keeps their mode: light, dark or the system one.')}
        actions={admin && (
          <>
            <a className="btn-ghost" href="/api/themes/navirack/file"><Download className="h-4 w-4" />{t('Theme template')}</a>
            <button className="btn-primary" onClick={() => file.current?.click()} disabled={install.isPending}><Upload className="h-4 w-4" />{install.isPending ? t('Checking…') : t('Import a theme')}</button>
            <input ref={file} type="file" accept=".json,application/json" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
          </>
        )}
      />
      {(readError || install.error) && <div className="mb-4"><ErrorBox error={readError ?? install.error} /></div>}
      <div className="grid gap-4 md:grid-cols-2">
        {q.data.map((theme) => <ThemeCard key={theme.slug} theme={theme} admin={admin} />)}
      </div>
      <details className="card mt-6 p-5 text-sm text-stone-600">
        <summary className="cursor-pointer font-semibold text-stone-900">{t('Write a theme')}</summary>
        <p className="mt-3">{t('A theme is a JSON file of at most 16 KB, holding only colours')}{' '}<code className="font-mono">#rrggbb</code>. Il n'est pas compilé et ne peut pas injecter de code. Partez du modèle et ne gardez que les couleurs que vous changez : les autres reprennent celles de Navirack.</p>
        <dl className="mt-3 grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
          <dt className="font-mono text-stone-900">bg, surface, line</dt><dd>{t('Page background, cards and fields, borders.')}</dd>
          <dt className="font-mono text-stone-900">ink, ink-muted</dt><dd>{t('Main text and secondary text.')}</dd>
          <dt className="font-mono text-stone-900">shell, shell-ink, shell-muted</dt><dd>{t('Side menu and top bar, and their text.')}</dd>
          <dt className="font-mono text-stone-900">accent, accent-ink, accent-text</dt><dd>Bouton principal et élément actif, le texte posé dessus, l'accent utilisé comme texte ou lien.</dd>
          <dt className="font-mono text-stone-900">ok, warn, err, info</dt><dd>{t('Statuses: success, warning, error, information.')}</dd>
        </dl>
        <p className="mt-3">À l'import, chaque texte est mesuré sur chacun de ses fonds, dans les deux modes : un contraste inférieur à 4,5:1 (niveau AA) refuse le thème et dit quelle paire corriger.</p>
      </details>
    </>
  );
}

function ThemeCard({ theme, admin }: { theme: ThemeView; admin: boolean }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const def = useMutation({ mutationFn: () => post(`/themes/${theme.slug}/default`), onSuccess: () => { refresh(); toast(t('{name} is the default theme', { name: theme.name })); } });
  const del = useMutation({ mutationFn: () => api('DELETE', `/themes/${theme.slug}`), onSuccess: () => { refresh(); toast(t('{name} deleted', { name: theme.name })); } });
  return (
    <section className="card flex flex-col p-4" aria-label={theme.name}>
      <div className="grid grid-cols-2 gap-2">
        <ThemePreview p={theme.palettes.light} label={`${theme.name}, mode clair`} />
        <ThemePreview p={theme.palettes.dark} label={`${theme.name}, mode sombre`} />
      </div>
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2">
        <h2 className="font-semibold">{theme.name}</h2>
        {theme.version && <span className="font-mono text-xs text-stone-500">{theme.version}</span>}
        {theme.is_default && <span className="inline-flex items-center gap-1 rounded-sm border border-brand-700/45 px-1.5 text-xs font-semibold text-brand-700"><Check className="h-3 w-3" />{t('Default')}</span>}
        {theme.builtin && <span className="rounded-sm border border-stone-300 px-1.5 text-xs text-stone-600">{t('Built-in')}</span>}
      </div>
      <p className="mt-0.5 text-sm text-stone-500">{[theme.author && t('By {author}', { author: theme.author }), theme.description].filter(Boolean).join(' · ') || ' '}</p>
      <div className="mt-auto flex flex-wrap gap-2 pt-4">
        {admin && !theme.is_default && <button className="btn-ghost" onClick={() => def.mutate()} disabled={def.isPending}>{t('Use as default')}</button>}
        <a className="btn-ghost" href={`/api/themes/${theme.slug}/file`}><Download className="h-4 w-4" />Fichier</a>
        {admin && !theme.builtin && (confirm
          ? <button className="btn-danger" onClick={() => del.mutate()} disabled={del.isPending} onBlur={() => setConfirm(false)} autoFocus>{t('Confirm the deletion')}</button>
          : <button className="btn-ghost" onClick={() => setConfirm(true)} aria-label={`Supprimer ${theme.name}`}><Trash2 className="h-4 w-4" /></button>)}
      </div>
      <ErrorBox error={def.error ?? del.error} />
    </section>
  );
}
