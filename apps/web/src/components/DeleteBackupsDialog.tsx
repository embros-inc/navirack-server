import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { MailCheck, ShieldCheck, TriangleAlert } from 'lucide-react';
import { api, post, queryClient } from '../api';
import { t } from '../i18n';
import { ErrorBox, Loading, Modal, useToast } from './ui';

/** Settings that keep fewer copies than what is stored, as their form sends them. */
export interface RetentionChange { kind: 'site' | 'rotation' | 'mail' | 'panel'; environmentId?: number; settings: object }
export interface BackupChoice { sites?: number[]; mail?: number[]; platform?: number[]; retention?: RetentionChange }
interface Plan { id: number; count: number; lines: string[]; last: string[]; can_mail: boolean; mail_doubt: 'changed' | 'hosted' | null; email: string; second_factor: boolean; minutes: number }
type Proof = 'email' | 'factor';

const WORD = 'SUPPRIMER';
const SHOWN = 8;

/**
 * Deletion of stored backups, for good. What goes is shown first; the person then proves who they are (code sent by e-mail,
 * or their second factor when no mail arrives) and types the word. Settings that would erase copies are confirmed here too.
 */
export function DeleteBackupsDialog({ choice, onClose, onDeleted }: { choice: BackupChoice; onClose: () => void; onDeleted?: () => void }) {
  const toast = useToast();
  const setting = !!choice.retention;
  const [word, setWord] = useState('');
  const [last, setLast] = useState(false);
  const [all, setAll] = useState(false);
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [chosen, setChosen] = useState<Proof | null>(null);
  const [factors, setFactors] = useState<{ totp: boolean; passkey: boolean; passkeyOptions?: any } | null>(null);
  const plan = useMutation<Plan, Error>({ mutationFn: () => post('/backup-deletions', choice) });
  const { mutate: ask } = plan;
  useEffect(() => { ask(); }, [ask]);
  const p = plan.data;
  const send = useMutation({ mutationFn: () => post(`/backup-deletions/${p!.id}/code`), onSuccess: () => { setSent(true); setCode(''); } });
  const confirm = useMutation<{ deleted: number }, any, 'email' | 'probe' | 'code' | 'passkey'>({
    mutationFn: async (how) => {
      const proof = how === 'email' ? { email_code: code } : how === 'code' ? { code }
        : how === 'passkey' ? { passkey: await startAuthentication({ optionsJSON: factors!.passkeyOptions }) } : {};
      return post(`/backup-deletions/${p!.id}/confirm`, { word, accept_last: last, ...proof });
    },
    onSuccess: (r) => {
      toast(setting && !r.deleted ? t('Settings saved') : setting ? t('Settings saved. {n} backup(s) will be erased.', { n: r.deleted }) : t('{n} backup(s) deleted. Their files are being erased.', { n: r.deleted }));
      for (const key of ['stored-backups', 'platform-backups', 'backup-policy', 'backup-targets', 'mail-backups', 'mail-archive', 'mail-archive-messages', 'env', 'activity']) queryClient.invalidateQueries({ queryKey: [key] });
      onDeleted?.();
      onClose();
    },
    onError: (e, how) => {
      if (e?.details?.secondFactor) setFactors({ totp: !!e.details.totp, passkey: !!e.details.passkey, passkeyOptions: e.details.passkeyOptions });
      else if (how === 'passkey') setFactors(null); // its challenge is used: “Continue” asks for another
    },
  });
  const close = () => { if (p && !confirm.isSuccess) void api('DELETE', `/backup-deletions/${p.id}`).catch(() => undefined); onClose(); };

  const proof: Proof = chosen ?? (p?.can_mail ? 'email' : 'factor');
  const ready = word === WORD && (!p?.last.length || last);
  const pick = (x: Proof) => { setChosen(x); setCode(''); setFactors(null); confirm.reset(); };
  // The answer to the first call is the question itself, not an error to show.
  const asking = confirm.variables === 'probe' && confirm.error?.details?.secondFactor;
  const digits = (id: string, label: string) => (
    <div><label className="label" htmlFor={id}>{label}</label>
      <input id={id} className="input w-40 font-mono" inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} /></div>
  );

  return (
    <Modal open onClose={close} size="lg" title={setting ? t('Keep fewer backups') : p ? t('Delete {n} backup(s) for good', { n: p.count }) : t('Delete backups')}>
      {!p ? (plan.error ? <div className="space-y-4"><ErrorBox error={plan.error} /><div className="flex justify-end"><button className="btn-ghost" onClick={onClose}>{t('Close')}</button></div></div> : <Loading />) : (
        <div className="space-y-4 text-sm">
          <div>
            {setting && p.count > 0 && <p className="mb-2">{t('This setting erases {n} backup(s) already stored, within the hour or in the coming days:', { n: p.count })}</p>}
            <ul className="max-h-56 divide-y divide-stone-100 overflow-y-auto rounded-lg border border-stone-200">
              {(all ? p.lines : p.lines.slice(0, SHOWN)).map((l, i) => <li key={i} className="break-words px-3 py-1.5">{l}</li>)}
            </ul>
            {p.lines.length > SHOWN && !all && <button className="mt-1 text-xs text-brand-700 hover:underline" onClick={() => setAll(true)}>{t('See all {n} lines', { n: p.lines.length })}</button>}
            {p.count > 0 && <p className="mt-2 text-stone-600">{t('Nothing can bring them back, on this server or elsewhere. The sites and the mailboxes themselves are not touched.')}</p>}
          </div>

          {p.last.length > 0 && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-red-900">
              <p className="flex items-start gap-2 font-medium"><TriangleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />{t('No backup will be left for:')}</p>
              <p className="mt-1 break-words pl-6">{p.last.slice(0, 20).join(', ')}{p.last.length > 20 && ` ${t('… and {n} more', { n: p.last.length - 20 })}`}</p>
              <label className="mt-2 flex items-start gap-2 pl-6"><input type="checkbox" className="mt-0.5" checked={last} onChange={(e) => setLast(e.target.checked)} /><span>{t('I understand: after a failure or an attack, nothing could be restored.')}</span></label>
            </div>
          )}

          <div><label className="label" htmlFor="delete-word">{t('Type {word} to confirm', { word: WORD })}</label>
            <input id="delete-word" className="input max-w-60" value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} /></div>

          <div className="rounded-lg bg-stone-50 p-4">
            {proof === 'email' ? (
              <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (sent) confirm.mutate('email'); else send.mutate(); }}>
                <p className="flex items-start gap-2"><MailCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-brand-700" />
                  <span className="min-w-0 break-words">{sent ? t('A code was sent to {email}. It is valid for {minutes} minutes, for this deletion only.', { email: p.email, minutes: p.minutes }) : t('A code will be sent to {email}, to make sure it is you.', { email: p.email })}</span></p>
                {sent && digits('delete-email-code', t('Code received by e-mail'))}
                <div className="flex flex-wrap items-center gap-2">
                  {sent ? <button className="btn-danger" disabled={!ready || code.length !== 6 || confirm.isPending}>{setting ? t('Confirm') : t('Delete for good')}</button>
                    : <button className="btn-primary" disabled={!ready || send.isPending}>{t('Send me the code')}</button>}
                  {sent && <button type="button" className="btn-ghost" disabled={send.isPending} onClick={() => send.mutate()}>{t('Send another code')}</button>}
                </div>
                {p.second_factor && <button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => pick('factor')}>{t('No e-mail? Confirm with two-factor authentication')}</button>}
              </form>
            ) : !p.second_factor ? (
              <p>{p.mail_doubt === 'hosted' ? t('The domain of your address is declared in this panel, so a code sent there would prove nothing: turn on two-factor authentication in your profile. It can confirm a deletion after 24 hours.') : p.mail_doubt ? t('Your address, or the way the panel sends its e-mails, has just changed: for safety, wait 24 hours, or confirm with a two-factor authentication already in place.') : t('The panel cannot send e-mail, and your account has no two-factor authentication: turn one of them on first.')}</p>
            ) : (
              <div className="space-y-3">
                <p className="flex items-start gap-2"><ShieldCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-brand-700" />{p.can_mail ? t('Confirm with your two-factor authentication.') : p.mail_doubt === 'hosted' ? t('The domain of your address is declared in this panel, so a code sent there would prove nothing: confirm with your two-factor authentication.') : p.mail_doubt ? t('Your address, or the way the panel sends its e-mails, has just changed: for safety, confirm with your two-factor authentication.') : t('The panel cannot send e-mail yet: confirm with your two-factor authentication.')}</p>
                {!factors && <button className="btn-primary" disabled={!ready || confirm.isPending} onClick={() => confirm.mutate('probe')}>{t('Continue')}</button>}
                {factors?.passkey && browserSupportsWebAuthn() && <button className="btn-danger" disabled={!ready || confirm.isPending} onClick={() => confirm.mutate('passkey')}>{setting ? t('Confirm with my passkey') : t('Delete with my passkey')}</button>}
                {factors?.totp && (
                  <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); confirm.mutate('code'); }}>
                    {digits('delete-factor', t('Two-factor code'))}
                    <button className="btn-danger" disabled={!ready || code.length !== 6 || confirm.isPending}>{setting ? t('Confirm') : t('Delete for good')}</button>
                  </form>
                )}
                {p.can_mail && <button type="button" className="block text-xs text-brand-700 hover:underline" onClick={() => pick('email')}>{t('Receive a code by e-mail instead')}</button>}
              </div>
            )}
          </div>

          {send.error ? <ErrorBox error={send.error} /> : confirm.error && !asking && (confirm.error.details?.secondFactor
            ? <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800">{confirm.error.message}</p> : <ErrorBox error={confirm.error} />)}
          <div className="flex justify-end"><button className="btn-ghost" onClick={close}>{t('Cancel')}</button></div>
        </div>
      )}
    </Modal>
  );
}
