import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Bell, ShieldAlert } from 'lucide-react';
import { get, post, queryClient } from '../api';
import { fmtDate } from './ui';
import { t } from '../i18n';

const FAMILY: Record<string, string> = { account: t('Account'), security: t('Security'), server: t('Servers'), operations: t('Operations'), sites: t('Sites') };

export function useNotifications() {
  return useQuery({ queryKey: ['notifications'], queryFn: () => get('/notifications'), refetchInterval: 30_000 });
}

/** `on`: drawn on the indigo shell (menu, phone bar) or on the light top bar; on the latter the panel opens leftwards. */
export function NotificationBell({ tone = 'dark', on = 'shell' }: { tone?: 'dark' | 'light'; on?: 'shell' | 'surface' }) {
  const q = useNotifications();
  const [open, setOpen] = useState(false);
  const read = useMutation({ mutationFn: () => post('/notifications/read', {}), onSuccess: () => queryClient.invalidateQueries({ queryKey: ['notifications'] }) });
  const unread = q.data?.unread ?? 0;
  const btnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  // The panel is drawn in a portal at the page level: inside the sidebar it was clipped by the sidebar's own
  // scroll area. It is placed under the bell and kept inside the window.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(320, window.innerWidth - 32);
      const left = tone === 'dark' && on === 'shell' ? r.left : r.right - width;
      setPos({ top: r.bottom + 8, left: Math.max(16, Math.min(left, window.innerWidth - width - 16)) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); window.removeEventListener('keydown', esc); };
  }, [open, tone, on]);
  const btn = on === 'shell' ? 'text-shell-muted hover:bg-white/10 hover:text-shell-ink' : 'text-stone-600 hover:bg-stone-100 hover:text-stone-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500';
  return (
    <div className="relative">
      <button ref={btnRef} className={`relative rounded-md p-1.5 ${btn}`} aria-label={`Notifications${unread ? ` (${unread} non lues)` : ''}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Bell className={on === 'shell' ? 'h-5 w-5' : 'h-[18px] w-[18px]'} />
        {unread > 0 && <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-brand-600 px-1 text-[10px] font-semibold text-brand-ink">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && pos && createPortal(
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div role="dialog" aria-label="Notifications" style={{ top: pos.top, left: pos.left }} className="fixed z-50 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl bg-surface text-stone-900 shadow-pop ring-1 ring-stone-200">
            <div className="flex items-center justify-between border-b border-stone-100 px-4 py-2.5">
              <span className="text-sm font-semibold">Notifications</span>
              {unread > 0 && <button className="text-xs text-brand-700 hover:underline" onClick={() => read.mutate()}>{t('Mark all as read')}</button>}
            </div>
            <ul className="max-h-[min(24rem,calc(100vh-8rem))] divide-y divide-stone-100 overflow-y-auto">
              {(q.data?.items ?? []).length === 0 && <li className="px-4 py-8 text-center text-sm text-stone-500">{t('Nothing new.')}</li>}
              {(q.data?.items ?? []).map((n: any) => (
                <li key={n.id} className={`px-4 py-3 ${n.read_at ? '' : 'bg-brand-50/40'}`}>
                  <div className="flex items-start gap-2">
                    {n.critical ? <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-600" /> : <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.read_at ? 'bg-transparent' : 'bg-brand-500'}`} />}
                    <div className="min-w-0">
                      <div className="text-sm font-medium leading-snug">{n.title}</div>
                      {n.body && <p className="mt-0.5 line-clamp-3 whitespace-pre-line text-xs text-stone-600">{n.body}</p>}
                      <div className="mt-1 text-[11px] text-stone-400">{FAMILY[n.family] ?? n.family} · {fmtDate(n.created_at)}</div>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            <Link to="/profile/notifications" onClick={() => setOpen(false)} className="block border-t border-stone-100 px-4 py-2.5 text-xs font-medium text-stone-600 hover:bg-stone-50 hover:text-stone-900">{t('Choose what you are told about')}</Link>
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}
