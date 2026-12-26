/**
 * Access to a private container registry, for the images a build pulls: none (public images), one of the client's
 * accesses, or a new one typed on the spot (user name + password or token, never shown again). With a ready-made
 * image, only accesses for its registry are offered.
 */
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { get, post, queryClient } from '../api';
import { ErrorBox } from './ui';
import { t } from '../i18n';

/** Registry host of an image reference, as Docker reads it (first part with a dot, a port or localhost, else Docker Hub). */
export function registryOf(image: string): string | null {
  const s = image.trim();
  if (!s) return null;
  const slash = s.indexOf('/');
  if (slash < 0) return 'docker.io';
  const first = s.slice(0, slash);
  return first.includes('.') || first.includes(':') || first === 'localhost' ? first : 'docker.io';
}

export function RegistryAccess({ image, clientId, value, onChange, className = '' }: { image?: string; clientId: number | null; value: number | null; onChange: (id: number | null) => void; className?: string }) {
  const host = image !== undefined ? registryOf(image) : null;
  const list = useQuery({ queryKey: ['registry-credentials', clientId], queryFn: () => get(`/registry-credentials${clientId ? `?client_id=${clientId}` : ''}`), enabled: !!clientId });
  const [making, setMaking] = useState(false);
  const [f, setF] = useState({ name: '', host: '', username: '', password: '' });
  const create = useMutation({
    mutationFn: () => post('/registry-credentials', { name: f.name || host || f.host, client_id: clientId, host: host ?? f.host, username: f.username, password: f.password }),
    onSuccess: (r: any) => { setF({ name: '', host: '', username: '', password: '' }); setMaking(false); onChange(r.id); queryClient.invalidateQueries({ queryKey: ['registry-credentials'] }); },
  });
  if (image !== undefined && !host) return null;
  const fits = (list.data ?? []).filter((c: any) => !host || c.host === host);
  return (
    <div className={`space-y-2 rounded-md border border-stone-200 p-3 ${className}`}>
      <label className="label" htmlFor="registry-access">{t('Registry access')}</label>
      <select id="registry-access" className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
        <option value="">{t('Public images (no access needed)')}</option>
        {fits.map((c: any) => <option key={c.id} value={c.id}>{c.name} · {c.host} · {c.username}</option>)}
      </select>
      {!making && !value && (
        <button type="button" className="btn-ghost text-sm" onClick={() => setMaking(true)}>{host ? t('Add an access for {host}', { host }) : t('Add a registry access')}</button>
      )}
      {making && (
        <div className="grid gap-2 sm:grid-cols-2">
          <input aria-label={t('Name of the access')} className="input" placeholder={t('Name of the access')} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={60} />
          {!host && <input aria-label={t('Registry')} className="input font-mono text-sm" placeholder="ghcr.io" spellCheck={false} value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} />}
          <input aria-label={t('User name')} className="input" autoComplete="off" placeholder={t('User name')} value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} />
          <input aria-label={t('Password or token')} className="input font-mono text-xs" type="password" autoComplete="off" placeholder={t('Password or token')} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          <div className="sm:col-span-2"><ErrorBox error={create.error} /></div>
          <div className="flex gap-2 sm:col-span-2">
            <button type="button" className="btn-primary" disabled={create.isPending || !f.username || !f.password || (!host && !f.host)} onClick={() => create.mutate()}>{t('Save the access')}</button>
            <button type="button" className="btn-ghost" onClick={() => setMaking(false)}>{t('Cancel')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
