import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, post, queryClient } from '../api';
import { Empty, ErrorBox, fmtDate, Loading, Modal, PageHeader, SecretOnce, Status, useToast } from '../components/ui';
import { BrandMark } from '../components/Brand';

const FEATURE_LABELS = (list?: { key: string; label: string }[]) => Object.fromEntries((list ?? []).map((f) => [f.key, f.label]));

function Quota({ label, used, max }: { label: string; used: number; max: number | null }) {
  const pct = max ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <div className="card p-4">
      <div className="text-xs text-stone-500">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{used}<span className="text-sm font-normal text-stone-500"> / {max ?? 'illimité'}</span></div>
      {max != null && <div className="mt-2 h-1.5 rounded-full bg-stone-100" role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={max}><div className={`h-1.5 rounded-full ${pct >= 90 ? 'bg-amber-500' : 'bg-brand-500'}`} style={{ width: `${pct}%` }} /></div>}
    </div>
  );
}

/** Console of a reseller: its clients, quotas and brand. */
export function ResellerPage() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['reseller'], queryFn: () => get('/reseller') });
  const feats = useQuery({ queryKey: ['features'], queryFn: () => get('/features') });
  const labels = FEATURE_LABELS(feats.data);
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<any>(null);
  const [f, setF] = useState({ name: '', plan_id: '', owner_name: '', owner_email: '', withheld: [] as string[] });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['reseller'] });
  const create = useMutation({
    mutationFn: () => post('/reseller/clients', { name: f.name, plan_id: Number(f.plan_id), owner: { name: f.owner_name, email: f.owner_email }, disabled_features: f.withheld }),
    onSuccess: (r) => { setCreated(r); setOpen(false); setF({ name: '', plan_id: '', owner_name: '', owner_email: '', withheld: [] }); refresh(); },
  });
  const status = useMutation({
    mutationFn: ({ id, s }: { id: number; s: string }) => post(`/reseller/clients/${id}/status`, { status: s, reason: prompt('Motif (envoyé au client) :') || 'Non précisé' }),
    onSuccess: () => { toast('État du client mis à jour'); refresh(); }, onError: (e: any) => toast(e.message, 'error'),
  });
  const plan = useMutation({ mutationFn: ({ id, plan_id }: { id: number; plan_id: number }) => api('PATCH', `/reseller/clients/${id}`, { plan_id }), onSuccess: () => { toast('Forfait modifié'); refresh(); }, onError: (e: any) => toast(e.message, 'error') });
  const connect = useMutation({ mutationFn: (id: number) => post(`/reseller/clients/${id}/impersonate`), onSuccess: () => { queryClient.clear(); window.location.href = '/'; }, onError: (e: any) => toast(e.message, 'error') });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  return (
    <>
      <PageHeader title="Espace revendeur" subtitle="Vos clients, sous votre marque. Chacun ne voit que ses propres sites."
        actions={<button className="btn-primary" onClick={() => setOpen(true)} disabled={d.quotas.clients.max != null && d.quotas.clients.used >= d.quotas.clients.max}>Nouveau client</button>} />
      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <Quota label="Clients" {...d.quotas.clients} />
        <Quota label="Sites (vous et vos clients)" {...d.quotas.sites} />
        <div className="card p-4"><div className="text-xs text-stone-500">Forfaits proposables</div><div className="mt-1 text-sm">{d.plans.map((p: any) => p.name).join(', ')}</div></div>
      </div>
      {created && <div className="card mb-4 space-y-2 p-4"><div className="text-sm">Client <b>{created.client.name}</b> créé. Propriétaire : {created.owner.email}. Une invitation lui a été envoyée.</div><SecretOnce label="Mot de passe initial" value={created.initialPassword} /></div>}
      <h2 className="mb-2 text-sm font-semibold">Clients</h2>
      {d.clients.length === 0 ? <Empty>Aucun client pour l'instant.</Empty> : (
        <div className="card mb-8 overflow-x-auto"><table className="w-full">
          <thead className="bg-stone-50"><tr><th className="th">Client</th><th className="th">Forfait</th><th className="th">Sites</th><th className="th">État</th><th className="th">Créé le</th><th className="th" /></tr></thead>
          <tbody>{d.clients.map((c: any) => (
            <tr key={c.id} className="hover:bg-stone-50">
              <td className="td"><div className="font-medium">{c.name}</div><div className="text-xs text-stone-500">{c.owner_email}{c.disabled_features.length ? ` · sans ${c.disabled_features.map((k: string) => labels[k] ?? k).join(', ')}` : ''}</div></td>
              <td className="td"><select aria-label={`Forfait de ${c.name}`} className="rounded-md border border-stone-200 bg-white px-1.5 py-0.5 text-sm" value={c.plan_id}
                onChange={(e) => { const p = d.plans.find((x: any) => x.id === Number(e.target.value)); if (confirm(`Passer ${c.name} au forfait ${p.name} ?`)) plan.mutate({ id: c.id, plan_id: p.id }); }}>
                {d.plans.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></td>
              <td className="td tabular-nums">{c.sites}</td>
              <td className="td"><Status value={c.status} /></td>
              <td className="td text-stone-500">{fmtDate(c.created_at)}</td>
              <td className="td whitespace-nowrap text-right">
                <button className="btn-ghost" disabled={c.status !== 'active'} onClick={() => connect.mutate(c.id)}>Se connecter en tant que</button>{' '}
                {c.status === 'active'
                  ? <button className="btn-ghost text-red-700" onClick={() => { if (confirm(`Suspendre ${c.name} ? Ses sites seront arrêtés et ses accès coupés.`)) status.mutate({ id: c.id, s: 'suspended' }); }}>Suspendre</button>
                  : <button className="btn-ghost" onClick={() => status.mutate({ id: c.id, s: 'active' })}>Réactiver</button>}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <BrandingForm initial={d.branding} path="/reseller/branding" hostHelp />
      <Modal open={open} onClose={() => setOpen(false)} title="Nouveau client">
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <div><label className="label" htmlFor="rc-name">Nom du client</label><input id="rc-name" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></div>
          <div><label className="label" htmlFor="rc-plan">Forfait</label>
            <select id="rc-plan" className="input" value={f.plan_id} onChange={(e) => setF({ ...f, plan_id: e.target.value })} required>
              <option value="">Choisir…</option>
              {d.plans.map((p: any) => <option key={p.id} value={p.id}>{p.name} — {p.max_sites} sites, {p.memory_mb} Mo</option>)}
            </select></div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className="label" htmlFor="rc-on">Propriétaire — nom</label><input id="rc-on" className="input" value={f.owner_name} onChange={(e) => setF({ ...f, owner_name: e.target.value })} required /></div>
            <div><label className="label" htmlFor="rc-oe">Propriétaire — e-mail</label><input id="rc-oe" className="input" type="email" value={f.owner_email} onChange={(e) => setF({ ...f, owner_email: e.target.value })} required /></div>
          </div>
          <fieldset><legend className="label">Fonctionnalités incluses</legend>
            <div className="grid gap-1 sm:grid-cols-2">{d.features.map((k: string) => (
              <label key={k} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!f.withheld.includes(k)}
                onChange={(e) => setF({ ...f, withheld: e.target.checked ? f.withheld.filter((x) => x !== k) : [...f.withheld, k] })} />{labels[k] ?? k}</label>
            ))}</div>
            <p className="mt-1 text-xs text-stone-500">Seules les fonctionnalités de votre propre forfait peuvent être proposées.</p>
          </fieldset>
          <ErrorBox error={create.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Annuler</button><button className="btn-primary" disabled={create.isPending}>Créer</button></div>
        </form>
      </Modal>
    </>
  );
}

/** Brand form, shared by the reseller console and the platform settings. */
export function BrandingForm({ initial, path, hostHelp }: { initial: any; path: string; hostHelp?: boolean }) {
  const toast = useToast();
  const [b, setB] = useState({ product_name: '', logo: null as string | null, primary_color: '', support_email: '', support_url: '', hostnames: '' });
  useEffect(() => {
    if (initial) setB({ product_name: initial.product_name, logo: initial.logo, primary_color: initial.primary_color ?? '', support_email: initial.support_email ?? '', support_url: initial.support_url ?? '', hostnames: (initial.hostnames ?? []).join(', ') });
  }, [initial]);
  const save = useMutation({
    mutationFn: () => api('PUT', path, { product_name: b.product_name, logo: b.logo, primary_color: b.primary_color || null, support_email: b.support_email || null, support_url: b.support_url || null,
      hostnames: b.hostnames.split(/[\s,]+/).filter(Boolean) }),
    onSuccess: () => { toast('Marque enregistrée'); queryClient.invalidateQueries({ queryKey: ['branding'] }); queryClient.invalidateQueries({ queryKey: ['reseller'] }); },
  });
  const onLogo = (file?: File) => {
    if (!file) return;
    if (file.size > 100_000) { toast('Logo trop lourd (100 Ko au plus)', 'error'); return; }
    const r = new FileReader(); r.onload = () => setB((x) => ({ ...x, logo: String(r.result) })); r.readAsDataURL(file);
  };
  return (
    <section aria-labelledby="brand-h">
      <h2 id="brand-h" className="mb-2 text-sm font-semibold">Marque</h2>
      <form className="card grid gap-4 p-4 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div className="space-y-3">
          <div><label className="label" htmlFor="br-name">Nom affiché</label><input id="br-name" className="input" value={b.product_name} onChange={(e) => setB({ ...b, product_name: e.target.value })} required minLength={2} maxLength={40} /></div>
          <div><label className="label" htmlFor="br-color">Couleur principale</label>
            <div className="flex gap-2"><input id="br-color" className="input font-mono" placeholder="#17735a" value={b.primary_color} onChange={(e) => setB({ ...b, primary_color: e.target.value })} />
              <input type="color" aria-label="Choisir la couleur" className="h-9 w-12 rounded border border-stone-300" value={/^#[0-9a-f]{6}$/i.test(b.primary_color) ? b.primary_color : '#17735a'} onChange={(e) => setB({ ...b, primary_color: e.target.value })} /></div>
            <p className="mt-1 text-xs text-stone-500">Assez foncée pour que le texte blanc des boutons reste lisible.</p></div>
          <div><label className="label" htmlFor="br-logo">Logo (PNG, WebP ou SVG, 100 Ko au plus)</label>
            <input id="br-logo" type="file" accept="image/png,image/webp,image/svg+xml" className="text-sm" onChange={(e) => onLogo(e.target.files?.[0])} />
            {b.logo && <button type="button" className="btn-ghost ml-2" onClick={() => setB({ ...b, logo: null })}>Retirer</button>}</div>
        </div>
        <div className="space-y-3">
          <div><label className="label" htmlFor="br-mail">E-mail du support</label><input id="br-mail" type="email" className="input" value={b.support_email} onChange={(e) => setB({ ...b, support_email: e.target.value })} /></div>
          <div><label className="label" htmlFor="br-url">Page d'aide (https://…)</label><input id="br-url" type="url" className="input" value={b.support_url} onChange={(e) => setB({ ...b, support_url: e.target.value })} /></div>
          <div><label className="label" htmlFor="br-host">Noms d'hôte du panneau</label><input id="br-host" className="input font-mono" placeholder="panel.votre-agence.com" value={b.hostnames} onChange={(e) => setB({ ...b, hostnames: e.target.value })} />
            {hostHelp && <p className="mt-1 text-xs text-stone-500">La page de connexion affiche votre marque sur ces adresses. Faites-les pointer vers le panneau, puis demandez à l'hébergeur de les y rattacher.</p>}</div>
          <div className="flex items-center gap-2 rounded-lg border border-stone-200 p-2 text-sm">
            <span className="text-xs text-stone-500">Aperçu</span>
            <BrandMark b={{ product_name: b.product_name, logo: b.logo, primary_color: null, support_email: null, support_url: null }} size="sm" />
            <span className="font-semibold">{b.product_name || '—'}</span>
            <span className="ml-auto rounded-md px-2 py-0.5 text-xs text-white" style={{ background: /^#[0-9a-f]{6}$/i.test(b.primary_color) ? b.primary_color : 'var(--color-brand-600)' }}>Bouton</span>
          </div>
        </div>
        <div className="md:col-span-2"><ErrorBox error={save.error} /><button className="btn-primary" disabled={save.isPending}>Enregistrer la marque</button></div>
      </form>
    </section>
  );
}
