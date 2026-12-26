import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { ConfirmByName, DangerZone, Empty, ErrorBox, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from '../components/ui';
import { hasFeature, isStaff, useMe } from '../me';
import { t } from '../i18n';
import { PlaceButtons } from '../view';
import { GitAccess } from '../components/GitAccess';
import { RegistryAccess } from '../components/RegistryAccess';
import { ForgeRepoPicker, type PreparedRepo } from '../components/ForgeRepoPicker';
import { ArrowRightLeft, Box, Braces, Code2, Coffee, Container, FileCode2, FilePen, FileText, Globe, Hexagon, LayoutGrid, Package, Zap } from 'lucide-react';
import { RepoAnalysis, type RepoAnalysisResult } from '../components/RepoAnalysis';
import { SiteTrail } from '../components/Crumbs';

/** Hard-to-guess administrator login suggested by default (the user can change it). */
export const suggestLogin = () => `gestion-${Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

export function SitesPage() {
  const me = useMe();
  // /sites?new=git: opened from the Services page (an application built from its code is a site); /sites?new=1 from Ctrl+K.
  const loc = useLocation();
  const asked = new URLSearchParams(loc.search).get('new');
  const fromCode = asked === 'git';
  const [open, setOpen] = useState(!!asked);
  useEffect(() => { if (asked) setOpen(true); }, [loc.key]);
  const [filter, setFilter] = useState('');
  const q = useQuery({ queryKey: ['sites'], queryFn: () => get('/sites') });
  const canCreate = isStaff(me) || me.clientRole === 'owner';
  const rows = useMemo(() => (q.data ?? []).filter((s: any) => `${s.name} ${s.client_name} ${s.environments.map((e: any) => e.domains.join(' ')).join(' ')}`.toLowerCase().includes(filter.toLowerCase())), [q.data, filter]);
  return (
    <>
      <PageHeader title="Sites" subtitle={`${q.data?.length ?? 0} site(s)`} actions={canCreate && <button className="btn-primary" onClick={() => setOpen(true)}>Nouveau site</button>} />
      <input className="input mb-4 max-w-xs" placeholder={t('Search a site, a domain…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
      {!q.data ? <Loading error={q.error} /> : rows.length === 0 ? <Empty>Aucun site.</Empty> : (
        <div className="card overflow-x-auto">
          <table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Site</th>{isStaff(me) && <th className="th">{t('Customer')}</th>}<th className="th">Technologie</th><th className="th">Environnements</th></tr></thead>
            <tbody>
              {rows.map((s: any) => (
                <tr key={s.id} className="hover:bg-stone-50">
                  <td className="td"><Link className="font-medium text-brand-700 hover:underline" to={`/sites/${s.id}`}>{s.name}</Link><div className="text-xs text-stone-500">{s.mode === 'git' ? 'Mode Git' : 'Mode fichiers'}</div></td>
                  {isStaff(me) && <td className="td">{s.client_name}</td>}
                  <td className="td">{s.runtime_pack}</td>
                  <td className="td">
                    <div className="flex flex-wrap gap-2">
                      {s.environments.map((e: any) => (
                        <Link key={e.id} to={`/environments/${e.id}`} className="inline-flex items-center gap-2 rounded-md border border-stone-200 px-2 py-1 text-xs hover:border-brand-500">
                          <span className="font-medium">{e.name}</span><span className="text-stone-500">{e.runtime_branch}</span><Status value={e.status} />
                        </Link>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <NewSiteModal open={open} onClose={() => setOpen(false)} git={fromCode} />
    </>
  );
}

export type WpForm = { on: boolean; title: string; admin_user: string; admin_email: string; locale: string };
export const LOCALES: [string, string][] = [['fr_FR', 'Français'], ['en_US', 'English'], ['es_ES', 'Español'], ['de_DE', 'Deutsch'], ['pt_PT', 'Português'], ['it_IT', 'Italiano']];

/** WordPress install fields (title, administrator, language), shared by the new site form and the install on an existing site. */
export function WordPressFields({ wp, setWp, titlePlaceholder }: { wp: WpForm; setWp: (f: (w: WpForm) => WpForm) => void; titlePlaceholder?: string }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2"><label className="label" htmlFor="wp-title">{t('Site title')}</label><input id="wp-title" className="input" placeholder={titlePlaceholder || 'Mon site'} value={wp.title} onChange={(e) => setWp((w) => ({ ...w, title: e.target.value }))} maxLength={100} /></div>
      <div><label className="label" htmlFor="wp-user">Identifiant administrateur</label><input id="wp-user" className="input" value={wp.admin_user} onChange={(e) => setWp((w) => ({ ...w, admin_user: e.target.value }))} required pattern="[A-Za-z0-9._\-]{4,40}" title={t('4 to 40 letters, digits, . _ - (not admin, root, test…)')} /></div>
      <div><label className="label" htmlFor="wp-email">E-mail administrateur</label><input id="wp-email" className="input" type="email" value={wp.admin_email} onChange={(e) => setWp((w) => ({ ...w, admin_email: e.target.value }))} required /></div>
      <div><label className="label" htmlFor="wp-locale">Langue</label>
        <select id="wp-locale" className="input" value={wp.locale} onChange={(e) => setWp((w) => ({ ...w, locale: e.target.value }))}>
          {LOCALES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select></div>
      <p className="text-xs text-stone-500 sm:col-span-2 sm:self-end">{t('A strong password is generated and shown only once.')}</p>
    </div>
  );
}

/** Shown once after a WordPress install was queued: administrator login, password (once), table prefix. */
export function WordPressCreated({ app, after, onDone, done }: { app: any; after: string; onDone: () => void; done: string }) {
  return (
    <>
      <p className="mb-3 text-sm text-stone-600">{after} {t('Then sign in at')} <span className="font-mono text-xs">{app.admin_url}</span> {t('with the login')} <strong>{app.admin_user}</strong>.</p>
      <SecretOnce label={t('Password of {admin_user}', { admin_user: app.admin_user })} value={app.admin_password} />
      <p className="mt-2 text-xs text-stone-500">{t('Database tables prefixed')}{' '}<span className="font-mono">{app.table_prefix}</span>{' '}{t('(not the default wp_ prefix). SFTP access: the site\'s Files tab.')}</p>
      <div className="flex justify-end pt-4"><button className="btn-primary" onClick={onDone}>{done}</button></div>
    </>
  );
}

/** What a new site is, picked first: WordPress, a technology of the catalogue, or the developer's own container (Dockerfile in the repository, ready-made image, Dockerfile written here). */
type Kind = 'wordpress' | 'dockerfile' | 'image' | 'inline' | string;
/** Kinds where the developer brings the whole container: no pack settings apply. */
const OWN_KINDS = ['dockerfile', 'image', 'inline'];
const isOwn = (k: Kind | null) => !!k && OWN_KINDS.includes(k);
const KIND_INFO: Record<string, { icon: typeof Globe; hint: string }> = {
  wordpress: { icon: Globe, hint: 'Blog, showcase site, WooCommerce shop' },
  php: { icon: FileCode2, hint: 'Laravel, Symfony or your own PHP code' },
  static: { icon: FileText, hint: 'HTML, CSS and JavaScript files' },
  node: { icon: Hexagon, hint: 'Next.js, Express, Nuxt…' },
  python: { icon: Braces, hint: 'Django, Flask, FastAPI' },
  go: { icon: Zap, hint: 'Compiled from your repository' },
  java: { icon: Coffee, hint: 'Spring Boot or an executable jar' },
  dockerfile: { icon: Container, hint: 'Your own image: you install everything' },
  image: { icon: Package, hint: 'A published image, run as is' },
  inline: { icon: FilePen, hint: 'Write the Dockerfile here, with or without a repository' },
};

/** Order of the cards: the most common needs first, the developer's own image last. */
const KIND_ORDER = ['wordpress', 'php', 'static', 'node', 'python', 'go', 'java'];
const kindRank = (k: Kind) => isOwn(k) ? 97 + OWN_KINDS.indexOf(k) : KIND_ORDER.includes(k) ? KIND_ORDER.indexOf(k) : 50;

/** First question of a new site: where it starts from. */
type Start = 'code' | 'app' | 'migrate';
const STARTS: { key: Start; icon: typeof Globe; label: string; hint: string }[] = [
  { key: 'code', icon: Code2, label: 'My code', hint: 'A Git repository, files sent by SFTP, an image or a Dockerfile' },
  { key: 'app', icon: LayoutGrid, label: 'Ready-made app', hint: 'WordPress, or an application of the catalogue' },
  { key: 'migrate', icon: ArrowRightLeft, label: 'Migrate', hint: 'A cPanel backup or the archive of an existing site' },
];
const ARCHIVE_LINK = /^https:\/\/[^\s]+\.(tar|tar\.gz|tgz|zip)(\?[^\s]*)?$/i;

/**
 * New site form, in two questions: where the site starts from (my code, a ready-made app, a migration), then how it is
 * built (only for one's own code). The customer first says what the site is; Navirack then installs what that needs and nothing more.
 * « Customise » lists the PHP extensions, the optional tools and system packages (developers), version, variant and mode.
 * With `wordpress`, the form opens on WordPress; with `git`, on the project's own Dockerfile.
 */
export function NewSiteModal({ open, onClose, wordpress = false, git = false }: { open: boolean; onClose: () => void; wordpress?: boolean; git?: boolean }) {
  const me = useMe();
  const nav = useNavigate();
  const toast = useToast();
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: () => get('/catalog'), enabled: open });
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: open && isStaff(me) });
  const canGit = hasFeature(me, 'git');
  const [kind, setKind] = useState<Kind | null>(wordpress ? 'wordpress' : git ? 'dockerfile' : null);
  const [start, setStart] = useState<Start>(wordpress ? 'app' : 'code');
  const [archive, setArchive] = useState('');
  const [f, setF] = useState<any>({ name: '', domain: '', git_repo: '', git_branch: 'main', git_credential_id: null, registry_credential_id: null, forge: null as PreparedRepo | null, runtime_branch: '', runtime_variant: '', preset: '', mode: '', dockerfile_path: 'Dockerfile', app_port: '', source_image: '', inline_dockerfile: 'FROM nginx:1.29-alpine\nCOPY . /usr/share/nginx/html\n' });
  // null: follow what the chosen kind and preset need; a list once the customer changes it.
  const [ext, setExt] = useState<string[] | null>(null);
  const [tools, setTools] = useState<string[] | null>(null);
  const [packages, setPackages] = useState('');
  const [custom, setCustom] = useState(false);
  const set = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  // Own containers keep a pack only as a label: node for a project Dockerfile and an image, static (files or Git) for a written Dockerfile.
  const packId = kind === 'wordpress' ? 'php' : kind === 'dockerfile' || kind === 'image' ? 'node' : kind === 'inline' ? 'static' : kind;
  const pack = catalog.data?.find((p: any) => p.id === packId);
  const branches = (pack?.branches ?? []).filter((b: any) => b.status === 'managed');
  const preset = kind === 'wordpress' ? 'wordpress' : f.preset;
  const modes: string[] = start === 'migrate' ? ['files'] : kind === 'wordpress' ? ['files'] : kind === 'dockerfile' ? ['git'] : kind === 'image' ? ['files'] : kind === 'inline' ? (canGit ? ['files', 'git'] : ['files']) : (pack?.modes ?? []).filter((mo: string) => mo !== 'git' || canGit);
  const mode = modes.includes(f.mode) ? f.mode : modes[0];
  const choice = pack?.choices?.[preset ?? ''] ?? pack?.choices?.[''] ?? { extensions: [], tools: [] };
  const extensions: string[] = ext ?? choice.extensions;
  const chosenTools: string[] = tools ?? choice.tools;
  const offeredExt: string[] = (pack?.extensions?.installed ?? []).filter((e: string) => me.role === 'superadmin' || !(pack?.extensions?.admin_only ?? []).includes(e));
  const [wp, setWp] = useState<WpForm>(() => ({ on: true, title: '', admin_user: suggestLogin(), admin_email: me.email ?? '', locale: 'fr_FR' }));
  const [from, setFrom] = useState<'computer' | 'link'>('computer');
  const [created, setCreated] = useState<any>(null);
  const goToDeployment = (r: any) => { onClose(); setCreated(null); nav(`/environments/${r.environment.id}/deployments/${r.environment.firstDeployment}`); };
  const pick = (k: Kind) => { setKind(k); setExt(null); setTools(null); setF((x: any) => ({ ...x, runtime_branch: '', runtime_variant: '', preset: '', mode: '' })); };
  // A migrated PHP site gets the WordPress set of extensions: most cPanel sites need it, and it can be changed later.
  const choose = (s: Start) => { setStart(s); setKind(s === 'migrate' ? 'php' : null); setExt(null); setTools(null); setF((x: any) => ({ ...x, runtime_branch: '', runtime_variant: '', preset: s === 'migrate' ? 'wordpress' : '', mode: '' })); };
  /** Applies what the repository analysis proposes: the project's Dockerfile, or the technology with its version and preset. */
  const applyAnalysis = ({ analysis: an }: RepoAnalysisResult) => {
    if (an.kind === 'dockerfile') { setKind('dockerfile'); setF((x: any) => ({ ...x, dockerfile_path: an.dockerfile_path ?? 'Dockerfile', app_port: an.port ? String(an.port) : x.app_port })); return; }
    if (an.kind !== 'pack' || !an.pack || !catalog.data?.some((p: any) => p.id === an.pack)) return;
    setKind(an.pack); setExt(null); setTools(null);
    const p = catalog.data.find((x: any) => x.id === an.pack);
    const managed = (p?.branches ?? []).some((b: any) => b.branch === an.runtime_branch && b.status === 'managed');
    const variant = p?.variants?.find((v: any) => v.key === an.runtime_variant);
    setF((x: any) => ({ ...x, mode: 'git', runtime_branch: managed ? an.runtime_branch : '', preset: p?.presets?.some((r: any) => r.key === an.preset) ? an.preset : '', runtime_variant: variant && !variant.default ? variant.key : '' }));
  };
  const kinds: Kind[] = ['wordpress', ...(catalog.data ?? []).map((p: any) => p.id), ...OWN_KINDS].filter((k) => start === 'code' ? k !== 'wordpress' : k === 'wordpress').filter((k) => {
    if (k === 'wordpress') return hasFeature(me, 'wordpress') && catalog.data?.some((p: any) => p.id === 'php');
    if (isOwn(k)) return canGit;
    const p = catalog.data?.find((x: any) => x.id === k);
    return p && (p.modes.includes('files') || canGit);
  }).sort((a, b) => kindRank(a) - kindRank(b));
  const m = useMutation({
    mutationFn: () => {
      const settings: Record<string, unknown> = {};
      if (!isOwn(kind)) {
        if (packId === 'php') settings['php.extensions'] = extensions;
        if (tools !== null || chosenTools.length) settings['build.tools'] = chosenTools;
        if (packages.trim()) settings['build.system_packages'] = packages.trim().split(/\s+/).join(' ');
      }
      return post('/sites', {
        client_id: isStaff(me) ? Number(f.client_id) : me.clientId,
        name: f.name, runtime_pack: packId, mode,
        runtime_branch: f.runtime_branch || undefined, runtime_variant: f.runtime_variant || undefined,
        preset: preset || undefined, domain: f.domain || undefined,
        git_repo: mode === 'git' ? f.git_repo : undefined, git_branch: mode === 'git' ? f.git_branch : undefined,
        git_credential_id: mode === 'git' && f.git_credential_id ? f.git_credential_id : undefined,
        ...(mode === 'git' && f.forge ? { forge_connection_id: f.forge.forge_connection_id, forge_repo: f.forge.forge_repo } : {}),
        ...(kind === 'dockerfile' ? { build_mode: 'dockerfile', dockerfile_path: f.dockerfile_path || 'Dockerfile' } : {}),
        ...(kind === 'image' ? { build_mode: 'image', source_image: f.source_image.trim() } : {}),
        ...(kind === 'inline' ? { build_mode: 'inline', inline_dockerfile: f.inline_dockerfile } : {}),
        ...(isOwn(kind) && f.app_port ? { app_port: Number(f.app_port) } : {}),
        ...(isOwn(kind) && f.registry_credential_id ? { registry_credential_id: f.registry_credential_id } : {}),
        settings: Object.keys(settings).length ? settings : undefined,
        app: kind === 'wordpress' ? { kind: 'wordpress', title: wp.title || f.name, admin_user: wp.admin_user, admin_email: wp.admin_email, locale: wp.locale } : undefined,
        import_source: start === 'migrate' && from === 'link' ? archive.trim() : undefined,
      });
    },
    onSuccess: (r: any) => {
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      toast(t('Site created: first deploy started'));
      if (r.import) toast(t('The archive is imported right after the first deploy: follow it in the Import tab'));
      if (r.webhook_warning) toast(t('Push webhook not added on the forge: {value}. Copy it from the overview of the environment.', { value: r.webhook_warning }), 'error');
      if (r.app) setCreated(r);
      else if (start === 'migrate' && from === 'computer') { onClose(); nav(`/environments/${r.environment.id}/import`); }
      else goToDeployment(r);
    },
  });
  if (created) return (
    <Modal open={open} onClose={() => goToDeployment(created)} title="WordPress en cours d'installation">
      <WordPressCreated app={created.app} after={t('The install starts right after the first deployment.')} onDone={() => goToDeployment(created)} done={t('I saved the password — follow the deployment')} />
    </Modal>
  );
  const nameOf = (k: Kind) => k === 'wordpress' ? 'WordPress' : k === 'dockerfile' ? t('My Dockerfile') : k === 'image' ? t('Docker image') : k === 'inline' ? t('Dockerfile written here') : catalog.data?.find((p: any) => p.id === k)?.name ?? k;
  const toggle = (list: string[], v: string) => list.includes(v) ? list.filter((x) => x !== v) : [...list, v].sort();
  const toolLabel = (id: string) => pack?.tools?.find((x: any) => x.value === id)?.label ?? id;
  const summary = [
    pack && !isOwn(kind) ? `${pack.name} ${f.runtime_branch || branches.find((b: any) => b.isDefault)?.branch || ''}`.trim() : null,
    packId === 'php' && !isOwn(kind) ? t('{n} PHP extensions', { n: extensions.length }) : null,
    !isOwn(kind) && (pack?.tools?.length ?? 0) > 0 ? (chosenTools.length ? chosenTools.map(toolLabel).join(', ') : t('no extra tool')) : null,
  ].filter(Boolean).join(' · ');
  return (
    <Modal open={open} onClose={onClose} size="lg" title={kind === 'wordpress' && wordpress ? t('New WordPress site') : 'Nouveau site'}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        {!wordpress && (
          <fieldset>
            <legend className="label">{t('Where does the site start from?')}</legend>
            <div className="grid gap-2 sm:grid-cols-3" role="radiogroup">
              {STARTS.map(({ key, icon: Icon, label, hint }) => {
                const on = start === key;
                return (
                  <button type="button" key={key} role="radio" aria-checked={on} onClick={() => choose(key)}
                    className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-[border-color,background-color,transform] duration-150 ease-out active:scale-[0.98] ${on ? 'border-brand-500 bg-brand-50' : 'border-stone-200 hover:border-stone-300'}`}>
                    <Icon className={`h-4 w-4 ${on ? 'text-brand-700' : 'text-stone-500'}`} aria-hidden />
                    <span className="text-sm font-medium">{t(label)}</span>
                    <span className="text-xs leading-snug text-stone-500">{t(hint)}</span>
                  </button>
                );
              })}
            </div>
          </fieldset>
        )}
        {start === 'migrate' ? (
          <fieldset className="space-y-3">
            <legend className="label">{t('What are you bringing?')}</legend>
            <div className="flex flex-wrap gap-4 text-sm" role="radiogroup" aria-label={t('What are you bringing?')}>
              <label className="flex items-center gap-1.5"><input type="radio" name="migrate-kind" checked={kind === 'php'} onChange={() => { setKind('php'); setExt(null); set('preset', 'wordpress'); }} />{t('A cPanel backup, a WordPress or PHP site')}</label>
              <label className="flex items-center gap-1.5"><input type="radio" name="migrate-kind" checked={kind === 'static'} onChange={() => { setKind('static'); setExt(null); set('preset', ''); }} />{t('A static site (HTML files)')}</label>
            </div>
            <div className="flex flex-wrap gap-4 text-sm" role="radiogroup" aria-label={t('Where is it?')}>
              <label className="flex items-center gap-1.5"><input type="radio" name="migrate-from" checked={from === 'computer'} onChange={() => setFrom('computer')} />{t('On my computer (ZIP and SQL)')}</label>
              <label className="flex items-center gap-1.5"><input type="radio" name="migrate-from" checked={from === 'link'} onChange={() => setFrom('link')} />{t('At a download link')}</label>
            </div>
            {from === 'computer' && <p className="text-sm text-stone-600">{t('Create the site first: the next page asks for its files.')}</p>}
            {from === 'link' && <div><label className="label" htmlFor="site-archive">{t('Download link of the archive')}</label>
              <input id="site-archive" className="input font-mono text-sm" type="url" spellCheck={false} placeholder="https://…/backup.tar.gz" value={archive} onChange={(e) => setArchive(e.target.value)}
                required />
              <p className="mt-1 text-xs text-stone-500">{t('.tar, .tar.gz, .tgz or .zip. A temporary link is best: it is stored encrypted and its parameters are never shown. A large archive can instead be sent by SFTP into /import, then imported from the site\'s Import tab.')}</p>
            </div>}
          </fieldset>
        ) : (
          <fieldset>
            <legend className="label">{start === 'app' ? t('Which application?') : t('How is it built?')}</legend>
            {!catalog.data ? <Loading error={catalog.error} /> : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {kinds.map((k) => {
                  const info = KIND_INFO[k] ?? { icon: Box, hint: '' };
                  const Icon = info.icon;
                  const on = kind === k;
                  return (
                    <button type="button" key={k} aria-pressed={on} onClick={() => pick(k)}
                      className={`flex min-h-[5.5rem] flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-[border-color,background-color,transform] duration-150 ease-out active:scale-[0.98] ${on ? 'border-brand-500 bg-brand-50' : 'border-stone-200 hover:border-stone-300'}`}>
                      <Icon className={`h-4 w-4 ${on ? 'text-brand-700' : 'text-stone-500'}`} aria-hidden />
                      <span className="text-sm font-medium">{nameOf(k)}</span>
                      {info.hint && <span className="text-xs leading-snug text-stone-500">{t(info.hint)}</span>}
                    </button>
                  );
                })}
                {start === 'app' && (
                  <Link to="/services" onClick={onClose}
                    className="flex min-h-[5.5rem] flex-col items-start gap-1 rounded-lg border border-dashed border-stone-300 px-3 py-2.5 text-left transition-colors duration-150 hover:border-stone-400">
                    <Package className="h-4 w-4 text-stone-500" aria-hidden />
                    <span className="text-sm font-medium">{t('Application catalogue')}</span>
                    <span className="text-xs leading-snug text-stone-500">{t('Ready-made apps, databases, or your Docker Compose file')}</span>
                  </Link>
                )}
              </div>
            )}
          </fieldset>
        )}
        {kind && <>
          {isStaff(me) && (
            <div><label className="label" htmlFor="site-client">{t('Customer')}</label>
              <select id="site-client" className="input" value={f.client_id ?? ''} onChange={(e) => set('client_id', e.target.value)} required>
                <option value="">Choisir…</option>
                {clients.data?.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className="label" htmlFor="site-name">{t('Site name')}</label><input id="site-name" className="input" value={f.name} onChange={(e) => set('name', e.target.value)} required minLength={2} /></div>
            <div><label className="label" htmlFor="site-domain">Domaine (facultatif)</label><input id="site-domain" className="input" placeholder="exemple.ci" value={f.domain} onChange={(e) => set('domain', e.target.value)} /></div>
          </div>
          {kind === 'wordpress' && <WordPressFields wp={wp} setWp={setWp} titlePlaceholder={f.name} />}
          {mode === 'git' && (
            <ForgeRepoPicker clientId={isStaff(me) ? (f.client_id ? Number(f.client_id) : null) : me.clientId} value={f.forge}
              onPick={(r) => setF((x: any) => ({ ...x, forge: r, git_repo: r.git_repo, git_branch: r.git_branch, git_credential_id: r.git_credential_id }))}
              onClear={() => setF((x: any) => ({ ...x, forge: null, git_repo: '', git_credential_id: null }))} />
          )}
          {mode === 'git' && (
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2"><label className="label" htmlFor="site-repo">{t('Git repository (URL)')}</label><input id="site-repo" className="input" type="text" inputMode="url" spellCheck={false} placeholder="https://github.com/organisation/depot.git" value={f.git_repo} onChange={(e) => set('git_repo', e.target.value)} required /></div>
              <div><label className="label" htmlFor="site-branch">Branche</label><input id="site-branch" className="input" value={f.git_branch} onChange={(e) => set('git_branch', e.target.value)} /></div>
              <GitAccess repo={f.git_repo} clientId={isStaff(me) ? (f.client_id ? Number(f.client_id) : null) : me.clientId} value={f.git_credential_id} onChange={(v) => set('git_credential_id', v)} />
              {kind !== 'inline' && <RepoAnalysis repo={f.git_repo} branch={f.git_branch} forge={f.forge} clientId={isStaff(me) ? (f.client_id ? Number(f.client_id) : null) : me.clientId} onApply={applyAnalysis} labelOf={nameOf} />}
            </div>
          )}
          {kind === 'dockerfile' && (
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2"><label className="label" htmlFor="site-dockerfile">{t('Dockerfile path')}</label><input id="site-dockerfile" className="input font-mono text-sm" value={f.dockerfile_path} onChange={(e) => set('dockerfile_path', e.target.value)} /></div>
              <div><label className="label" htmlFor="site-port">{t('Port of the application')}</label><input id="site-port" className="input" inputMode="numeric" pattern="[0-9]{1,5}" placeholder="3000" value={f.app_port} onChange={(e) => set('app_port', e.target.value)} /></div>
              <RegistryAccess className="col-span-3" clientId={isStaff(me) ? (f.client_id ? Number(f.client_id) : null) : me.clientId} value={f.registry_credential_id} onChange={(v) => set('registry_credential_id', v)} />
              <p className="col-span-3 text-xs text-stone-500">{t('Your Dockerfile installs exactly what your application needs. It still runs without privileges, behind the panel\'s HTTPS proxy.')}</p>
            </div>
          )}
          {kind === 'image' && (
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2"><label className="label" htmlFor="site-image">{t('Image')}</label><input id="site-image" className="input font-mono text-sm" spellCheck={false} placeholder="ghcr.io/organisation/appli:1.4.2" value={f.source_image} onChange={(e) => set('source_image', e.target.value)} required /></div>
              <div><label className="label" htmlFor="site-port">{t('Port of the application')}</label><input id="site-port" className="input" inputMode="numeric" pattern="[0-9]{1,5}" placeholder="3000" value={f.app_port} onChange={(e) => set('app_port', e.target.value)} /></div>
              <RegistryAccess className="col-span-3" image={f.source_image} clientId={isStaff(me) ? (f.client_id ? Number(f.client_id) : null) : me.clientId} value={f.registry_credential_id} onChange={(v) => set('registry_credential_id', v)} />
              <p className="col-span-3 text-xs text-stone-500">{t('Pin a version (a tag such as 1.4.2, or a digest): latest changes without warning. The image runs without privileges, behind the panel\'s HTTPS proxy.')}</p>
            </div>
          )}
          {kind === 'inline' && (
            <div className="space-y-3">
              {modes.length > 1 && (
                <div className="flex gap-4 text-sm" role="radiogroup" aria-label={t('Source of the files')}>
                  <label className="flex items-center gap-1.5"><input type="radio" name="inline-mode" checked={mode === 'files'} onChange={() => set('mode', 'files')} />{t('No repository')}</label>
                  <label className="flex items-center gap-1.5"><input type="radio" name="inline-mode" checked={mode === 'git'} onChange={() => set('mode', 'git')} />{t('With a Git repository as context')}</label>
                </div>
              )}
              <div><label className="label" htmlFor="site-inline">Dockerfile</label><textarea id="site-inline" className="input min-h-[9rem] font-mono text-sm" spellCheck={false} value={f.inline_dockerfile} onChange={(e) => set('inline_dockerfile', e.target.value)} required /></div>
              <RegistryAccess clientId={isStaff(me) ? (f.client_id ? Number(f.client_id) : null) : me.clientId} value={f.registry_credential_id} onChange={(v) => set('registry_credential_id', v)} />
              <div className="grid grid-cols-3 gap-3"><div><label className="label" htmlFor="site-port">{t('Port of the application')}</label><input id="site-port" className="input" inputMode="numeric" pattern="[0-9]{1,5}" placeholder="80" value={f.app_port} onChange={(e) => set('app_port', e.target.value)} /></div></div>
            </div>
          )}
          {!isOwn(kind) && pack && (
            <section className="rounded-lg border border-stone-200">
              <div className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-medium">{t('Installed on this site')}</div>
                  <div className="truncate text-xs text-stone-500">{summary}</div>
                </div>
                <button type="button" className="btn-ghost shrink-0" aria-expanded={custom} onClick={() => setCustom(!custom)}>{custom ? t('Hide') : t('Customise')}</button>
              </div>
              {custom && (
                <div className="space-y-4 border-t border-stone-200 px-3 py-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div><label className="label" htmlFor="site-version">Version</label>
                      <select id="site-version" className="input" value={f.runtime_branch} onChange={(e) => set('runtime_branch', e.target.value)}>
                        <option value="">Recommandée{branches.find((b: any) => b.isDefault) ? ` (${branches.find((b: any) => b.isDefault).branch})` : ''}</option>
                        {branches.map((b: any) => <option key={b.branch} value={b.branch}>{b.branch}{b.isNew ? ' — nouvelle' : ''}</option>)}
                      </select>
                    </div>
                    {pack.variants.length > 1 && (
                      <div><label className="label" htmlFor="site-variant">{t('Web server')}</label>
                        <select id="site-variant" className="input" value={f.runtime_variant} onChange={(e) => set('runtime_variant', e.target.value)}>
                          {pack.variants.map((v: any) => <option key={v.key} value={v.default ? '' : v.key}>{v.label}</option>)}
                        </select>
                      </div>
                    )}
                    {kind !== 'wordpress' && pack.presets.length > 0 && (
                      <div><label className="label" htmlFor="site-preset">{t('Preset')}</label>
                        <select id="site-preset" className="input" value={f.preset} onChange={(e) => {
                          // A preset may name its variant (FastAPI → Uvicorn): select it, '' standing for the default variant.
                          const pr = pack.presets.find((x: any) => x.key === e.target.value);
                          const v = pr?.variant ? pack.variants.find((x: any) => x.key === pr.variant) : null;
                          setF((x: any) => ({ ...x, preset: e.target.value, runtime_variant: v ? (v.default ? '' : v.key) : x.runtime_variant }));
                        }}>
                          <option value="">{t('None')}</option>
                          {pack.presets.filter((p: any) => p.key !== 'wordpress').map((p: any) => <option key={p.key} value={p.key}>{p.label}</option>)}
                        </select>
                      </div>
                    )}
                    {modes.length > 1 && (
                      <div><span className="label">Mode</span>
                        <div className="flex gap-2">
                          {modes.map((mo) => (
                            <button type="button" key={mo} aria-pressed={mode === mo} onClick={() => set('mode', mo)} title={mo === 'git' ? t('Deployed from a repository') : t('Changed through SFTP / file manager')}
                              className={`flex-1 rounded-md border px-3 py-2 text-sm ${mode === mo ? 'border-brand-500 bg-brand-50' : 'border-stone-200'}`}>{mo === 'git' ? 'Git' : 'Fichiers'}</button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                  {packId === 'php' && (
                    <div>
                      <div className="label flex items-baseline justify-between">{t('PHP extensions')}<span className="text-xs font-normal text-stone-500">{t('Only the ticked ones are installed')}</span></div>
                      <div className="flex flex-wrap gap-1.5">
                        {offeredExt.map((e) => {
                          const on = extensions.includes(e);
                          return <button type="button" key={e} aria-pressed={on} onClick={() => setExt(toggle(extensions, e))}
                            className={`rounded-full border px-2 py-0.5 font-mono text-xs ${on ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-stone-200 text-stone-500'}`}>{e}</button>;
                        })}
                      </div>
                    </div>
                  )}
                  {(pack.tools?.length ?? 0) > 0 && (
                    <div>
                      <div className="label">{t('Tools')}</div>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {pack.tools.map((o: any) => (
                          <label key={o.value} className="flex items-start gap-2 rounded-md border border-stone-200 px-2.5 py-2 text-sm">
                            <input type="checkbox" className="mt-0.5" checked={chosenTools.includes(o.value)} onChange={() => setTools(toggle(chosenTools, o.value))} />
                            <span><span className="font-medium">{o.label}</span>{o.help && <span className="block text-xs text-stone-500">{o.help}</span>}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                  {pack.system_pkg && (
                    <div><label className="label" htmlFor="site-packages">{t('Extra system packages (developers)')}</label>
                      <input id="site-packages" className="input font-mono text-sm" placeholder={t('e.g. {example}', { example: 'poppler-utils ghostscript' })} value={packages}
                        pattern="\s*[a-z0-9][a-z0-9.+\-]*(\s+[a-z0-9][a-z0-9.+\-]*)*\s*" onChange={(e) => setPackages(e.target.value)} />
                      <p className="mt-1 text-xs text-stone-500">{t('{os} package names separated by spaces. Installed while the site is built; it always runs without administrator rights.', { os: pack.system_pkg === 'apk' ? 'Alpine' : 'Debian' })}</p>
                    </div>
                  )}
                  <p className="text-xs text-stone-500">{t('All of this can be changed later in the site\'s Settings tab.')}</p>
                </div>
              )}
            </section>
          )}
        </>}
        <ErrorBox error={m.error} />
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn-primary" disabled={!kind || m.isPending || (start === 'migrate' && from === 'link' && !ARCHIVE_LINK.test(archive.trim()))}>{m.isPending ? t('Creating…') : t('Create and deploy')}</button>
        </div>
      </form>
    </Modal>
  );
}

export function SitePage() {
  const { id } = useParams();
  const toast = useToast();
  const q = useQuery({ queryKey: ['site', Number(id)], queryFn: () => get(`/sites/${id}`) });
  const [name, setName] = useState('staging');
  const addEnv = useMutation({
    mutationFn: () => post(`/sites/${id}/environments`, { name, clone_from: q.data?.environments[0]?.id }),
    onSuccess: () => { toast(t('Environment created')); queryClient.invalidateQueries({ queryKey: ['site', Number(id)] }); },
  });
  const nav = useNavigate();
  const me = useMe();
  const [deleting, setDeleting] = useState(false);
  const del = useMutation({
    mutationFn: () => api('DELETE', `/sites/${id}`, { confirm: q.data.name }),
    onSuccess: () => { toast(t('Site deleted. A final backup was kept.')); queryClient.invalidateQueries({ queryKey: ['sites'] }); nav('/sites'); },
  });
  const [moving, setMoving] = useState(false);
  const [target, setTarget] = useState('');
  const clients = useQuery({ queryKey: ['clients'], queryFn: () => get('/clients'), enabled: moving && isStaff(me) });
  const move = useMutation<any>({
    mutationFn: () => post(`/sites/${id}/transfer`, { client_id: Number(target), confirm: q.data.name }),
    onSuccess: (r) => {
      toast(`Site transféré${r.collaborator_access_removed ? ` (${r.collaborator_access_removed} accès collaborateur retiré(s))` : ''}`);
      setMoving(false); setTarget(''); queryClient.invalidateQueries({ queryKey: ['site', Number(id)] }); queryClient.invalidateQueries({ queryKey: ['sites'] });
    },
  });
  if (!q.data) return <Loading error={q.error} />;
  const canDelete = isStaff(me) || me.clientRole === 'owner';
  return (
    <>
      <SiteTrail siteId={q.data.id} />
      <PageHeader title={q.data.name} subtitle={`${q.data.client_name} · ${q.data.runtime_pack} · ${q.data.mode === 'git' ? 'mode Git' : 'mode fichiers'}`}
        actions={<PlaceButtons place="site" values={{ site: q.data.slug, site_id: q.data.id, environment: q.data.environments?.[0]?.slug, environment_id: q.data.environments?.[0]?.id, domain: q.data.environments?.[0]?.domains?.[0], client: q.data.client_slug, client_id: q.data.client_id }} />} />
      <div className="grid gap-3 md:grid-cols-2">
        {q.data.environments.map((e: any) => (
          <Link key={e.id} to={`/environments/${e.id}`} className="card block min-w-0 p-4 transition-colors duration-150 hover:border-line-strong">
            <div className="flex items-center justify-between"><span className="font-medium">{e.name}</span><Status value={e.status} /></div>
            <div className="mt-1 text-sm text-stone-500">{e.runtime_branch} · {e.runtime_variant}</div>
            <div className="mt-2 truncate text-xs text-stone-500">{e.domains.join(', ')}</div>
          </Link>
        ))}
        <form className="card flex min-w-0 flex-wrap items-end gap-2 border-dashed p-4" onSubmit={(ev) => { ev.preventDefault(); addEnv.mutate(); }}>
          <div className="min-w-0 flex-1 basis-48"><label className="label" htmlFor="new-env-name">Nouvel environnement (copie de la configuration de « {q.data.environments[0]?.name} »)</label><input id="new-env-name" className="input" value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z][a-z0-9-]{1,19}" /></div>
          <button className="btn-ghost" disabled={addEnv.isPending}>{t('Add')}</button>
        </form>
      </div>
      <div className="mt-3"><ErrorBox error={addEnv.error} /></div>
      {isStaff(me) && <DangerZone title={t('Transfer to another customer')} text={t('The site moves with its environments, domains, backups and history. The collaborators of the previous customer lose their access.')} action={t('Transfer…')} onClick={() => setMoving(true)} />}
      <ConfirmByName open={moving} onClose={() => { setMoving(false); setTarget(''); }} title={t('Transfer the site')} name={q.data.name} action={t('Transfer')} pendingLabel="Transfert…" ready={!!target}
        description={<>
          <p className="mb-3">{t('Currently with')}{' '}<b>{q.data.client_name}</b>{t('. Both owners will be told by e-mail.')}</p>
          <label className="label" htmlFor="transfer-client">Nouveau client</label>
          <select id="transfer-client" className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choisir…</option>
            {clients.data?.filter((c: any) => c.id !== q.data.client_id).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </>}
        pending={move.isPending} error={move.error} onConfirm={() => move.mutate()} />
      {canDelete && <DangerZone title={t('Delete the site')} text={t('All its environments, files and databases are deleted. A final backup of each one is kept.')} action={t('Delete the site')} onClick={() => setDeleting(true)} />}
      <ConfirmByName open={deleting} onClose={() => setDeleting(false)} title={t('Delete the site')} name={q.data.name} action={t('Delete for good')}
        description={<>Les {q.data.environments.length} environnement(s) de <b>{q.data.name}</b>{' '}{t('will be stopped and deleted after a final backup.')}</>}
        pending={del.isPending} error={del.error} onConfirm={() => del.mutate()} />
    </>
  );
}
