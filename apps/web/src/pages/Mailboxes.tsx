import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, Copy, Download, ExternalLink, Inbox, Plus, Trash2 } from 'lucide-react';
import { api, get, post, queryClient } from '../api';
import { ConfirmByName, DangerZone, Empty, ErrorBox, Loading, Modal, PageHeader, Tabs, useToast } from '../components/ui';
import { isStaff, useMe } from '../me';
import { Gauge } from './Mail';
import { MailTabs } from './MailBackups';
import { MailboxTools } from './MailboxTools';
import { WildcardNotice } from '../components/SendingRecords';
import { t } from '../i18n';

const go = (mb: number) => (mb >= 1024 ? `${+(mb / 1024).toFixed(1)} Go` : `${mb} Mo`);

export function MailDomainsPage() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['mail-domains'], queryFn: () => get('/mail/domains') });
  const [open, setOpen] = useState(false);
  const clients = useQuery({ queryKey: ['clients', 'names'], queryFn: () => get('/clients?fields=name'), enabled: open && isStaff(me) });
  const [f, setF] = useState({ domain: '', client_id: 0 });
  const add = useMutation({
    mutationFn: () => post('/mail/domains', { domain: f.domain, client_id: isStaff(me) ? f.client_id : undefined }),
    onSuccess: () => { toast(t('Domain added. Now publish its DNS records.')); setOpen(false); setF({ domain: '', client_id: 0 }); queryClient.invalidateQueries({ queryKey: ['mail-domains'] }); },
  });
  if (!q.data) return <Loading error={q.error} />;
  return (
    <>
      <PageHeader title={t('Mail')} subtitle={t('Domains, mailboxes, aliases and mailing lists.')}
        actions={<>{isStaff(me) && <Link className="btn-ghost" to="/mail/import"><Download className="h-4 w-4" />{t('Import from cPanel')}</Link>}<button className="btn-primary" onClick={() => setOpen(true)}><Plus className="h-4 w-4" />{t('Add a domain')}</button></>} />
      <MailTabs active="domains" />
      {q.data.length === 0 ? <Empty>{t('No mail domain. Add your domain (e.g. monentreprise.ci) to create addresses such as contact@monentreprise.ci.')}</Empty> : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {q.data.map((d: any) => (
            <Link key={d.id} to={`/mail/${d.id}`} className="card flex items-center gap-3 p-4 transition-colors duration-150 hover:border-line-strong">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-shell/8 text-shell"><Inbox className="h-5 w-5" /></div>
              <div className="min-w-0"><div className="truncate font-medium">{d.domain}</div>
                <div className="text-xs text-stone-500">{d.mailboxes} boîte(s) · {d.aliases} alias{isStaff(me) ? ` · ${d.client}` : ''}</div></div>
            </Link>
          ))}
        </div>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title={t('Add a mail domain')}>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
          {isStaff(me) && (
            <div><label className="label" htmlFor="md-client">{t('Customer')}</label>
              <select id="md-client" className="input" value={f.client_id} onChange={(e) => setF({ ...f, client_id: Number(e.target.value) })} required>
                <option value={0} disabled>Choisir…</option>{(clients.data ?? []).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></div>
          )}
          <div><label className="label" htmlFor="md-domain">Domaine</label><input id="md-domain" className="input" placeholder="monentreprise.ci" value={f.domain} onChange={(e) => setF({ ...f, domain: e.target.value })} required /></div>
          <p className="text-xs text-stone-500">Les e-mails n'arriveront ici qu'après modification des enregistrements MX du domaine : les boîtes existantes ailleurs (Google, Microsoft…) continuent de fonctionner jusque-là.</p>
          <ErrorBox error={add.error} />
          <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setOpen(false)}>{t('Cancel')}</button><button className="btn-primary" disabled={add.isPending}>{t('Add')}</button></div>
        </form>
      </Modal>
    </>
  );
}

function CopyBtn({ text }: { text: string }) {
  const toast = useToast();
  return <button type="button" className="rounded p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-700" aria-label={t('Copy')} onClick={() => { navigator.clipboard?.writeText(text); toast(t('Copied')); }}><Copy className="h-3.5 w-3.5" /></button>;
}

export function MailDomainPage() {
  const id = Number(useParams().id);
  const toast = useToast();
  const [tab, setTab] = useState<'boxes' | 'aliases' | 'dns' | 'settings'>('boxes');
  const q = useQuery({ queryKey: ['mail-domain', id], queryFn: () => get(`/mail/domains/${id}`) });
  const inv = () => { queryClient.invalidateQueries({ queryKey: ['mail-domain', id] }); queryClient.invalidateQueries({ queryKey: ['mail-domains'] }); };
  const [newBox, setNewBox] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  const [del, setDel] = useState<any>(null);
  const [tools, setTools] = useState<any>(null);
  const [delDomain, setDelDomain] = useState(false);
  const [alias, setAlias] = useState<{ local: string; ids: number[] } | null>(null);
  const create = useMutation({ mutationFn: (b: any) => post(`/mail/domains/${id}/mailboxes`, b), onSuccess: (r: any) => { toast(t('{address} created', { address: r.address })); setNewBox(null); inv(); } });
  const patch = useMutation({ mutationFn: ({ mid, body }: any) => api('PATCH', `/mailboxes/${mid}`, body), onSuccess: () => { toast(t('Mailbox updated')); setEdit(null); inv(); }, onError: (e: any) => toast(e.message, 'error') });
  const remove = useMutation({ mutationFn: (m: any) => api('DELETE', `/mailboxes/${m.id}`, { confirm: m.address }), onSuccess: () => { toast(t('Mailbox deleted')); setDel(null); inv(); } });
  const addAlias = useMutation({ mutationFn: () => post(`/mail/domains/${id}/aliases`, { local: alias!.local, mailbox_ids: alias!.ids }), onSuccess: () => { toast(t('Alias created')); setAlias(null); inv(); } });
  const delAlias = useMutation({ mutationFn: (aid: number) => api('DELETE', `/mail/aliases/${aid}`), onSuccess: () => { toast(t('Alias deleted')); inv(); } });
  const catchAll = useMutation({ mutationFn: (mailbox_id: number | null) => api('PUT', `/mail/domains/${id}/catch-all`, { mailbox_id }), onSuccess: () => { toast(t('Catch-all address saved')); inv(); } });
  const dropDomain = useMutation({ mutationFn: () => api('DELETE', `/mail/domains/${id}`, { confirm: q.data.domain }), onSuccess: () => { toast(t('Domain deleted')); queryClient.invalidateQueries({ queryKey: ['mail-domains'] }); window.history.back(); } });
  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;
  const dnsOk = ['mx', 'spf', 'dkim', 'dmarc'].every((k) => d.dns[k].ok);
  const tabCls = (k: string) => `shrink-0 whitespace-nowrap border-b-2 px-1 pb-2.5 text-sm ${tab === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-stone-500 hover:text-stone-800'}`;
  return (
    <>
      <div className="mb-1 text-sm text-stone-500"><Link to="/mail" className="hover:underline">Messagerie</Link> /</div>
      <PageHeader title={d.domain} subtitle={<span className={`flex items-center gap-1.5 ${dnsOk ? 'text-emerald-700' : 'text-amber-700'}`}>{dnsOk ? <CheckCircle2 className="h-4 w-4" /> : <CircleAlert className="h-4 w-4" />}{dnsOk ? t('DNS correct: ready to receive') : t('DNS to complete before receiving e-mails')}</span>}
        actions={<button className="btn-primary" disabled={d.limits.used >= d.limits.mailboxes} onClick={() => setNewBox({ local: '', display_name: '', password: '', quota_mb: Math.min(1024, d.limits.quota_mb) })}><Plus className="h-4 w-4" />{t('New mailbox')}</button>} />
      {(!d.server.configured || d.server.driver === 'fake') && (
        <div role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {!d.server.configured ? t('The mail server name is not configured (MAIL_HOSTNAME): do not publish these DNS records yet.') : t('Mail server in simulation mode: mailboxes are saved but no e-mail is received until the server is linked (install with --with-mail).')}
        </div>
      )}
      <Tabs>
        {([['boxes', t('Mailboxes ({length})', { length: d.mailboxes.length })], ['aliases', t('Aliases and lists ({length})', { length: d.aliases.length })], ['dns', 'DNS'], ['settings', t('Connection and settings')]] as const).map(([k, l]) => (
          <button key={k} className={tabCls(k)} onClick={() => setTab(k)}>{l}</button>
        ))}
      </Tabs>

      {tab === 'boxes' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-stone-500">{d.limits.used} boîte(s) sur {d.limits.mailboxes} incluses dans le forfait · jusqu'à {go(d.limits.quota_mb)} par boîte.</p>
            {d.server.webmail && <a className="btn-ghost text-sm" href={d.server.webmail} target="_blank" rel="noreferrer"><ExternalLink className="h-4 w-4" />Webmail</a>}
          </div>
          {d.mailboxes.length === 0 ? <Empty>Aucune boîte. Créez par exemple contact@{d.domain}.</Empty> : (
            <div className="card divide-y divide-stone-100">
              {d.mailboxes.map((m: any) => (
                <div key={m.id} className={`flex flex-wrap items-center gap-4 p-4 ${m.active ? '' : 'opacity-60'}`}>
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="break-all font-medium">{m.address}{!m.active && <span className="ml-2 rounded bg-stone-100 px-1.5 text-xs font-normal text-stone-500">suspendue</span>}</div>
                    <div className="text-xs text-stone-500">{m.display_name || '—'}</div>
                  </div>
                  <div className="w-48">{m.used_mb !== null ? <Gauge label="Espace" used={m.used_mb} max={m.quota_mb} /> : <span className="text-xs text-stone-500">{go(m.quota_mb)}</span>}</div>
                  <div className="flex flex-wrap gap-1 text-xs">
                    <button className="btn-ghost" onClick={() => setTools(m)} aria-label={t('Manage {address}: export, import, autoresponder, filters, antispam', { address: m.address })}>{t('Manage')}</button>
                    <button className="btn-ghost" onClick={() => setEdit({ ...m, password: '' })}>{t('Edit')}</button>
                    <button className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={`Supprimer ${m.address}`} onClick={() => setDel(m)}><Trash2 className="h-4 w-4" /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'aliases' && (
        <div className="space-y-3">
          <p className="text-sm text-stone-600">Un alias avec une seule boîte est une adresse de plus pour elle ; avec plusieurs, c'est une liste de diffusion.</p>
          {d.aliases.length > 0 && (
            <div className="card divide-y divide-stone-100">
              {d.aliases.map((x: any) => (
                <div key={x.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div className="min-w-0"><div className="break-all font-medium">{x.address}</div><div className="text-xs text-stone-500">→ {(x.targets ?? []).join(', ')}</div></div>
                  <button className="rounded-md p-2 text-stone-400 hover:bg-red-50 hover:text-red-700" aria-label={`Supprimer ${x.address}`} onClick={() => { if (confirm(`Supprimer ${x.address} ?`)) delAlias.mutate(x.id); }}><Trash2 className="h-4 w-4" /></button>
                </div>
              ))}
            </div>
          )}
          {d.mailboxes.length === 0 ? <Empty>Créez d'abord une boîte.</Empty> : (
            <button className="btn-ghost" onClick={() => setAlias({ local: '', ids: [] })}><Plus className="h-4 w-4" />{t('New alias or list')}</button>
          )}
          <section className="card p-4">
            <h3 className="mb-1 text-sm font-semibold">{t('Catch-all address')}</h3>
            <p className="mb-2 text-sm text-stone-600">Reçoit les e-mails envoyés à une adresse qui n'existe pas. Attire beaucoup de spam : à éviter sauf besoin.</p>
            <select aria-label={t('Catch-all address')} className="input max-w-sm" value={d.mailboxes.find((m: any) => m.address === d.catch_all)?.id ?? ''} disabled={catchAll.isPending}
              onChange={(e) => catchAll.mutate(e.target.value ? Number(e.target.value) : null)}>
              <option value="">{t('Off (unknown addresses are refused)')}</option>
              {d.mailboxes.map((m: any) => <option key={m.id} value={m.id}>{m.address}</option>)}
            </select>
          </section>
        </div>
      )}

      {tab === 'dns' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {(['mx', 'spf', 'dkim', 'dmarc'] as const).map((k) => (
              <div key={k} className="card flex items-center gap-2 p-3 text-sm">
                {d.dns[k].ok ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : <CircleAlert className="h-5 w-5 text-amber-600" />}
                <span className="font-medium uppercase">{k}</span><span className="text-xs text-stone-500">{d.dns[k].ok ? 'correct' : d.dns[k].duplicate ? 'en double' : t('to publish')}</span>
              </div>
            ))}
          </div>
          {d.dns.wildcard && <WildcardNotice state={d.dns.wildcard} domain={d.domain} host={d.domain} />}
          <p className="text-sm text-stone-600">À créer chez le gestionnaire DNS du domaine. S'il existe déjà un enregistrement SPF, remplacez-le par la valeur ci-dessous (un seul SPF par domaine).</p>
          <div className="card overflow-x-auto"><table className="w-full">
            <thead className="bg-stone-50"><tr><th className="th">Type</th><th className="th">{t('Name')}</th><th className="th">Valeur</th><th className="th">{t('Role')}</th></tr></thead>
            <tbody>{d.records.map((r: any) => (
              <tr key={`${r.type}${r.name}`}>
                <td className="td font-mono text-xs">{r.type}</td><td className="td font-mono text-xs">{r.name}</td>
                <td className="td"><div className="flex items-start gap-1"><code className="max-w-md break-all font-mono text-[11px]">{r.value}</code><CopyBtn text={r.value} /></div></td>
                <td className="td text-xs text-stone-500">{r.purpose}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <button className="text-sm text-brand-700 hover:underline" onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? t('Checking…') : t('Check the DNS again')}</button>
        </div>
      )}

      {tab === 'settings' && (
        <div className="space-y-4">
          <section className="card p-4">
            <h3 className="mb-2 text-sm font-semibold">{t('Set up a mail app or a phone')}</h3>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-sm">
              <dt className="text-stone-500">Identifiant</dt><dd>l'adresse complète (ex. contact@{d.domain})</dd>
              <dt className="text-stone-500">{t('Incoming (IMAP)')}</dt><dd className="font-mono text-xs">{d.server.host} · port {d.server.imap} · SSL/TLS</dd>
              <dt className="text-stone-500">Envoi (SMTP)</dt><dd className="font-mono text-xs">{d.server.host} · port {d.server.smtp} · SSL/TLS</dd>
              {d.server.webmail && <><dt className="text-stone-500">Webmail</dt><dd><a className="text-brand-700 hover:underline" href={d.server.webmail} target="_blank" rel="noreferrer">{d.server.webmail}</a></dd></>}
            </dl>
            <p className="mt-2 text-xs text-stone-500">Avec les enregistrements autoconfig/autodiscover publiés, la plupart des logiciels se configurent seuls à partir de l'adresse et du mot de passe.</p>
          </section>
          <DangerZone title={t('Delete the mail domain')} text={t('Every mailbox, its messages and the aliases of this domain are deleted for good.')} action={t('Delete the domain')} onClick={() => setDelDomain(true)} />
        </div>
      )}

      <MailboxTools mailbox={tools} onClose={() => setTools(null)} />

      <Modal open={!!newBox} onClose={() => setNewBox(null)} title={t('New mailbox')}>
        {newBox && (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(newBox); }}>
            <div><label className="label" htmlFor="mb-local">Adresse</label>
              <div className="flex items-center gap-1"><input id="mb-local" className="input" placeholder="contact" value={newBox.local} onChange={(e) => setNewBox({ ...newBox, local: e.target.value.toLowerCase() })} required /><span className="shrink-0 text-sm text-stone-500">@{d.domain}</span></div></div>
            <div><label className="label" htmlFor="mb-name">{t('Display name')}</label><input id="mb-name" className="input" placeholder="Service client" value={newBox.display_name} onChange={(e) => setNewBox({ ...newBox, display_name: e.target.value })} /></div>
            <div><label className="label" htmlFor="mb-pw">{t('Password (12 characters min.)')}</label><input id="mb-pw" className="input" type="password" autoComplete="new-password" minLength={12} value={newBox.password} onChange={(e) => setNewBox({ ...newBox, password: e.target.value })} required /></div>
            <div><label className="label" htmlFor="mb-quota">Taille (max. {go(d.limits.quota_mb)})</label>
              <select id="mb-quota" className="input" value={newBox.quota_mb} onChange={(e) => setNewBox({ ...newBox, quota_mb: Number(e.target.value) })}>
                {[512, 1024, 2048, 5120, 10240, 20480, 51200].filter((x) => x <= d.limits.quota_mb).map((x) => <option key={x} value={x}>{go(x)}</option>)}
              </select></div>
            <ErrorBox error={create.error} />
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setNewBox(null)}>{t('Cancel')}</button><button className="btn-primary" disabled={create.isPending}>{t('Create')}</button></div>
          </form>
        )}
      </Modal>

      <Modal open={!!edit} onClose={() => setEdit(null)} title={`Modifier ${edit?.address ?? ''}`}>
        {edit && (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); patch.mutate({ mid: edit.id, body: { display_name: edit.display_name, quota_mb: edit.quota_mb, active: edit.active, ...(edit.password ? { password: edit.password } : {}) } }); }}>
            <div><label className="label" htmlFor="eb-name">{t('Display name')}</label><input id="eb-name" className="input" value={edit.display_name} onChange={(e) => setEdit({ ...edit, display_name: e.target.value })} /></div>
            <div><label className="label" htmlFor="eb-pw">{t('New password')}{' '}<span className="font-normal text-stone-400">{t('(leave empty to keep it)')}</span></label><input id="eb-pw" className="input" type="password" autoComplete="new-password" value={edit.password} onChange={(e) => setEdit({ ...edit, password: e.target.value })} /></div>
            <div><label className="label" htmlFor="eb-quota">Taille</label>
              <select id="eb-quota" className="input" value={edit.quota_mb} onChange={(e) => setEdit({ ...edit, quota_mb: Number(e.target.value) })}>
                {[...new Set([512, 1024, 2048, 5120, 10240, 20480, 51200, edit.quota_mb])].filter((x) => x <= d.limits.quota_mb || x === edit.quota_mb).sort((a, b) => a - b).map((x) => <option key={x} value={x}>{go(x)}</option>)}
              </select></div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} />{t('Mailbox active (unticking blocks sign-in and incoming mail)')}</label>
            <ErrorBox error={patch.error} />
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setEdit(null)}>{t('Cancel')}</button><button className="btn-primary" disabled={patch.isPending}>{t('Save')}</button></div>
          </form>
        )}
      </Modal>

      <Modal open={!!alias} onClose={() => setAlias(null)} title={t('New alias or mailing list')}>
        {alias && (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); addAlias.mutate(); }}>
            <div><label className="label" htmlFor="al-local">Adresse</label>
              <div className="flex items-center gap-1"><input id="al-local" className="input" placeholder="info" value={alias.local} onChange={(e) => setAlias({ ...alias, local: e.target.value.toLowerCase() })} required /><span className="shrink-0 text-sm text-stone-500">@{d.domain}</span></div></div>
            <fieldset><legend className="label">{t('Delivered to')}</legend>
              <div className="max-h-48 space-y-1 overflow-y-auto">{d.mailboxes.map((m: any) => (
                <label key={m.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={alias.ids.includes(m.id)} onChange={(e) => setAlias({ ...alias, ids: e.target.checked ? [...alias.ids, m.id] : alias.ids.filter((x) => x !== m.id) })} />{m.address}</label>
              ))}</div></fieldset>
            <ErrorBox error={addAlias.error} />
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setAlias(null)}>{t('Cancel')}</button><button className="btn-primary" disabled={addAlias.isPending || !alias.ids.length}>{t('Create')}</button></div>
          </form>
        )}
      </Modal>

      <ConfirmByName open={!!del} onClose={() => setDel(null)} title={t('Delete the mailbox')} name={del?.address ?? ''} action={t('Delete the mailbox and its messages')}
        description={<>{t('All messages of')}{' '}<b>{del?.address}</b>{' '}{t('will be erased. Aliases that pointed to it are updated.')}{' '}{t('Its backups are kept for a while: it can be brought back from the mail backups.')}</>} pending={remove.isPending} error={remove.error} onConfirm={() => remove.mutate(del)} />
      <ConfirmByName open={delDomain} onClose={() => setDelDomain(false)} title={t('Delete the mail domain')} name={d.domain} action={t('Delete everything')}
        description={<>{d.mailboxes.length} boîte(s) et {d.aliases.length} alias seront supprimés, avec tous les messages.</>} pending={dropDomain.isPending} error={dropDomain.error} onConfirm={() => dropDomain.mutate()} />
    </>
  );
}
