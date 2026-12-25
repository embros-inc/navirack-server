import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import { get } from '../api';
import { useMe } from '../me';
import { t } from '../i18n';

const ITEMS: Record<string, { title: string; text: string; to: string; action: string }> = {
  smtp: {
    title: t('E-mail sending is not set up'),
    text: t('Without an SMTP relay, no notification goes out: alerts, invitations and lost passwords.'),
    to: '/settings/email', action: t('Set up e-mail sending'),
  },
};

/** What the owner must still do. It blocks nothing, but it cannot be hidden: it leaves when the work is done. */
export function TodoBanner() {
  const me = useMe();
  const q = useQuery<{ items: string[] }>({ queryKey: ['server-todo'], queryFn: () => get('/server/todo'), enabled: me.role === 'superadmin' && !me.require2fa && !me.impersonatorId, staleTime: 60_000 });
  const items = (q.data?.items ?? []).filter((id) => ITEMS[id]);
  if (!items.length) return null;
  return (
    <section aria-label={t('Actions to complete')} className="border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 lg:px-8">
      {items.map((id) => { const i = ITEMS[id]; return (
        <div key={id} className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 basis-72 items-start gap-3">
            <ListChecks aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            <p><b>{t('Action to complete:')} {i.title}.</b> {i.text}</p>
          </div>
          <Link to={i.to} className="shrink-0 font-semibold underline underline-offset-2">{i.action}</Link>
        </div>
      ); })}
    </section>
  );
}
