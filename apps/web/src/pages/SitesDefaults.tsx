/**
 * Platform defaults for sites: the provisional address of new environments. With a wildcard domain pointing to the
 * servers (e.g. *.apps.agence.ci), every new site answers at once on <name>.apps.agence.ci with its own certificate.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, get, queryClient } from '../api';
import { ErrorBox, Loading, useToast } from '../components/ui';
import { useMe } from '../me';
import { t } from '../i18n';

export function SitesDefaults() {
  const me = useMe();
  const toast = useToast();
  const q = useQuery({ queryKey: ['preview-domain'], queryFn: () => get('/settings/preview-domain') });
  const [domain, setDomain] = useState('');
  useEffect(() => { if (q.data) setDomain(q.data.domain ?? ''); }, [q.data]);
  const save = useMutation({
    mutationFn: () => api('PUT', '/settings/preview-domain', { domain: domain.trim() || null }),
    onSuccess: () => { toast(t('Saved: applies to new environments')); queryClient.invalidateQueries({ queryKey: ['preview-domain'] }); },
  });
  if (!q.data) return <Loading error={q.error} />;
  const editable = me.role === 'superadmin';
  return (
    <section className="card max-w-2xl space-y-3 p-4">
      <h2 className="text-sm font-semibold">{t('Provisional address')}</h2>
      <p className="text-sm text-stone-600">{t('Point a wildcard DNS record (*.your-domain) to your servers and enter the domain here: each new environment answers at once on its own address, with a certificate, before its real domain is ready.')}</p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div className="min-w-0 flex-1"><label className="label" htmlFor="preview-domain">{t('Wildcard domain')}</label>
          <input id="preview-domain" className="input font-mono text-sm" placeholder="apps.agence.ci" spellCheck={false} disabled={!editable} value={domain} onChange={(e) => setDomain(e.target.value)} /></div>
        {editable && <button className="btn-primary" disabled={save.isPending}>{t('Save')}</button>}
      </form>
      <p className="text-xs text-stone-500">{domain.trim() ? t('Example: boutique-production.{domain}', { domain: domain.trim().toLowerCase() }) : t('Empty: new environments get a local address until you add their domain.')}</p>
      <ErrorBox error={save.error} />
    </section>
  );
}
