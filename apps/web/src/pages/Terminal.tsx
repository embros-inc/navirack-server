import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { get, post, queryClient } from '../api';
import { ErrorBox, fmtBytes, fmtDate } from '../components/ui';
import { t } from '../i18n';

type State = 'idle' | 'connecting' | 'open' | 'closed';

/** Terminal of an environment, opened by the agent of its server: nothing to configure, no password. */
export function TerminalTab({ envId, git }: { envId: number; git: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const [state, setState] = useState<State>('idle');
  const [error, setError] = useState<string | null>(null);
  const history = useQuery({ queryKey: ['env', envId, 'terminal-sessions'], queryFn: () => get(`/environments/${envId}/terminal/sessions`) });
  const open = useMutation<any>({ mutationFn: () => post(`/environments/${envId}/terminal`), onSuccess: (r) => connect(r.id) });

  const connect = (sid: string) => {
    setError(null); setState('connecting');
    const term = new Terminal({ fontSize: 13, cursorBlink: true, convertEol: false,
      theme: { background: '#1A1D45', foreground: '#EEF0FA', cursor: '#F4A300', selectionBackground: '#3A4290' }, fontFamily: '"Azeret Mono Variable", ui-monospace, monospace' });
    const fit = new FitAddon();
    term.loadAddon(fit);
    box.current!.innerHTML = '';
    term.open(box.current!);
    fit.fit();
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminal/${sid}`);
    sock.binaryType = 'arraybuffer';
    ws.current = sock;
    const send = (m: object) => { if (sock.readyState === 1) sock.send(JSON.stringify(m)); };
    sock.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        const m = JSON.parse(ev.data);
        if (m.t === 'ready') { setState('open'); send({ t: 'r', c: term.cols, r: term.rows }); term.focus(); }
        if (m.t === 'error') setError(m.message);
        return;
      }
      term.write(new Uint8Array(ev.data));
    };
    sock.onclose = () => { setState('closed'); term.write('\r\n\x1b[90m— session terminée —\x1b[0m\r\n'); queryClient.invalidateQueries({ queryKey: ['env', envId, 'terminal-sessions'] }); };
    term.onData((d) => send({ t: 'd', d }));
    const ro = new ResizeObserver(() => { try { fit.fit(); send({ t: 'r', c: term.cols, r: term.rows }); } catch { /* detached */ } });
    ro.observe(box.current!);
    sock.addEventListener('close', () => ro.disconnect());
  };
  useEffect(() => () => ws.current?.close(), []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-stone-600">{t("Type commands in this site's folder, with the same software as the site. No password and nothing to install. Each session is logged and closes after 15 minutes without activity.")}{git && <>{' '}{t('This site comes from a Git repository: files changed here are lost when the terminal closes, except those of the persistent folder.')}</>}</p>
        {state === 'open' || state === 'connecting'
          ? <button className="btn-ghost" onClick={() => ws.current?.close()}>{t('Close the terminal')}</button>
          : <button className="btn-primary" disabled={open.isPending} onClick={() => open.mutate()}>{state === 'closed' ? t('Reopen the terminal') : t('Open the terminal')}</button>}
      </div>
      <ErrorBox error={open.error ?? (error ? new Error(error) : null)} />
      <div className={`overflow-hidden rounded-lg bg-[#1A1D45] p-2 ${state === 'idle' ? 'hidden' : ''}`}>
        <div ref={box} className="h-[420px] w-full" data-testid="terminal" />
      </div>
      <div className="text-xs text-stone-500" role="status">{({ idle: '', connecting: t('Opening the terminal…'), open: t('Connected: session logged'), closed: t('Session ended') } as Record<State, string>)[state]}</div>
      {history.data?.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold">{t('Recent sessions')}</h3>
          <div className="card overflow-x-auto"><table className="w-full text-sm">
            <thead className="bg-stone-50"><tr><th className="th">{t('Opened on')}</th><th className="th">Par</th><th className="th">{t('Duration')}</th><th className="th">{t('Transferred')}</th><th className="th">Fin</th></tr></thead>
            <tbody>{history.data.map((s: any) => (
              <tr key={s.id}>
                <td className="td">{fmtDate(s.created_at)}</td><td className="td">{s.user_name ?? '—'}</td>
                <td className="td tabular-nums">{s.opened_at && s.closed_at ? `${Math.max(1, Math.round((Date.parse(s.closed_at) - Date.parse(s.opened_at)) / 60000))} min` : s.status === 'open' ? 'en cours' : '—'}</td>
                <td className="td tabular-nums">{fmtBytes(Number(s.bytes_in) + Number(s.bytes_out))}</td>
                <td className="td text-xs text-stone-500">{s.close_reason ?? (s.status === 'open' ? 'ouverte' : s.status)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </section>
      )}
    </div>
  );
}
