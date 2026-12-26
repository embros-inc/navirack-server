import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import { get } from '../api';
import { useMe } from '../me';
import { t } from '../i18n';

const ITEMS: Record<string, { title: string; text: string; to: string; action: string }> = {
  smtp: {
    title: t('E-mail sending is not set up'),
    text: t('No notification goes out: alerts, invitations and lost passwords.'),
    to: '/settings/email', action: t('Set up e-mail sending'),
  },
  mail_port: {
    title: t('This server cannot send e-mail'),
    text: t('Your hosting provider blocks it (port 25). Ask them to open it, or use an SMTP provider.'),
    to: '/settings/email', action: t('See the two solutions'),
  },
  mail_sender: {
    title: t('The panel has no e-mail address to send from'),
    text: t('Alerts, invitations and lost passwords do not leave yet.'),
    to: '/settings/email', action: t('Choose the address'),
  },
  mail_dns: {
    title: t('Your e-mails may land in spam'),
    text: t('A few records to add to your domain prove that they come from you.'),
    to: '/settings/email', action: t('See the records'),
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
