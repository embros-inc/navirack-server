import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, Download, Trash2, Upload } from 'lucide-react';
import { ApiError, api, get, post, queryClient } from '../api';
import { ErrorBox, Loading, PageHeader, useToast } from '../components/ui';
import { ThemePreview } from '../components/ThemePreview';
import { useMe } from '../me';
import type { ThemeView } from '../theme';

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
    if (f.size > 16 * 1024) { setReadError(new ApiError(422, 'Le fichier dépasse 16 Ko : un thème ne contient que des couleurs.')); return; }
    try { install.mutate(JSON.parse(await f.text())); } catch { setReadError(new ApiError(422, `${f.name} n'est pas du JSON valide.`)); }
    if (file.current) file.current.value = '';
  };
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader
        title="Thèmes"
        subtitle="Les thèmes installés ici sont proposés à tous les utilisateurs, dans Mon profil. Chacun garde son mode : clair, sombre ou celui du système."
        actions={admin && (
          <>
            <a className="btn-ghost" href="/api/themes/navirack/file"><Download className="h-4 w-4" />Modèle de thème</a>
            <button className="btn-primary" onClick={() => file.current?.click()} disabled={install.isPending}><Upload className="h-4 w-4" />{install.isPending ? 'Vérification…' : 'Importer un thème'}</button>
            <input ref={file} type="file" accept=".json,application/json" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
          </>
        )}
      />
      {(readError || install.error) && <div className="mb-4"><ErrorBox error={readError ?? install.error} /></div>}
      <div className="grid gap-4 md:grid-cols-2">
        {q.data.map((t) => <ThemeCard key={t.slug} t={t} admin={admin} />)}
      </div>
      <details className="card mt-6 p-5 text-sm text-stone-600">
        <summary className="cursor-pointer font-semibold text-stone-900">Écrire un thème</summary>
        <p className="mt-3">Un thème est un fichier JSON de 16 Ko au plus, qui ne contient que des couleurs <code className="font-mono">#rrggbb</code>. Il n'est pas compilé et ne peut pas injecter de code. Partez du modèle et ne gardez que les couleurs que vous changez : les autres reprennent celles de Navirack.</p>
        <dl className="mt-3 grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
          <dt className="font-mono text-stone-900">bg, surface, line</dt><dd>Fond de page, cartes et champs, bordures.</dd>
          <dt className="font-mono text-stone-900">ink, ink-muted</dt><dd>Texte principal et texte secondaire.</dd>
          <dt className="font-mono text-stone-900">shell, shell-ink, shell-muted</dt><dd>Menu latéral et barre du haut, leur texte.</dd>
          <dt className="font-mono text-stone-900">accent, accent-ink, accent-text</dt><dd>Bouton principal et élément actif, le texte posé dessus, l'accent utilisé comme texte ou lien.</dd>
          <dt className="font-mono text-stone-900">ok, warn, err, info</dt><dd>Statuts : réussi, attention, erreur, information.</dd>
        </dl>
        <p className="mt-3">À l'import, chaque texte est mesuré sur chacun de ses fonds, dans les deux modes : un contraste inférieur à 4,5:1 (niveau AA) refuse le thème et dit quelle paire corriger.</p>
      </details>
    </>
  );
}

function ThemeCard({ t, admin }: { t: ThemeView; admin: boolean }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const def = useMutation({ mutationFn: () => post(`/themes/${t.slug}/default`), onSuccess: () => { refresh(); toast(`${t.name} est le thème par défaut`); } });
  const del = useMutation({ mutationFn: () => api('DELETE', `/themes/${t.slug}`), onSuccess: () => { refresh(); toast(`${t.name} supprimé`); } });
  return (
    <section className="card flex flex-col p-4" aria-label={t.name}>
      <div className="grid grid-cols-2 gap-2">
        <ThemePreview p={t.palettes.light} label={`${t.name}, mode clair`} />
        <ThemePreview p={t.palettes.dark} label={`${t.name}, mode sombre`} />
      </div>
      <div className="mt-3 flex flex-wrap items-baseline gap-x-2">
        <h2 className="font-semibold">{t.name}</h2>
        {t.version && <span className="font-mono text-xs text-stone-500">{t.version}</span>}
        {t.is_default && <span className="inline-flex items-center gap-1 rounded-sm border border-brand-700/45 px-1.5 text-xs font-semibold text-brand-700"><Check className="h-3 w-3" />Par défaut</span>}
        {t.builtin && <span className="rounded-sm border border-stone-300 px-1.5 text-xs text-stone-600">Intégré</span>}
      </div>
      <p className="mt-0.5 text-sm text-stone-500">{[t.author && `Par ${t.author}`, t.description].filter(Boolean).join(' · ') || ' '}</p>
      <div className="mt-auto flex flex-wrap gap-2 pt-4">
        {admin && !t.is_default && <button className="btn-ghost" onClick={() => def.mutate()} disabled={def.isPending}>Utiliser par défaut</button>}
        <a className="btn-ghost" href={`/api/themes/${t.slug}/file`}><Download className="h-4 w-4" />Fichier</a>
        {admin && !t.builtin && (confirm
          ? <button className="btn-danger" onClick={() => del.mutate()} disabled={del.isPending} onBlur={() => setConfirm(false)} autoFocus>Confirmer la suppression</button>
          : <button className="btn-ghost" onClick={() => setConfirm(true)} aria-label={`Supprimer ${t.name}`}><Trash2 className="h-4 w-4" /></button>)}
      </div>
      <ErrorBox error={def.error ?? del.error} />
    </section>
  );
}
