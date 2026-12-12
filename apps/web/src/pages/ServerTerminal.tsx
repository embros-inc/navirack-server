import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { get, post, queryClient } from '../api';
import { ErrorBox, fmtBytes, fmtDate } from '../components/ui';
import { t } from '../i18n';

type State = 'idle' | 'connecting' | 'open' | 'closed';

/** Root terminal of a server, relayed by its agent: recorded, and switchable off on the server by its owner. */
export function ServerTerminal({ serverId }: { serverId: number }) {
  const box = useRef<HTMLDivElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const [state, setState] = useState<State>('idle');
  const [error, setError] = useState<string | null>(null);
  const key = ['servers', String(serverId), 'terminal-sessions'];
  const history = useQuery({ queryKey: key, queryFn: () => get(`/servers/${serverId}/terminal/sessions`) });
  const open = useMutation<any>({ mutationFn: () => post(`/servers/${serverId}/terminal`), onSuccess: (r) => connect(r.id) });

  const connect = (sid: string) => {
    setError(null); setState('connecting');
    const term = new Terminal({ fontSize: 13, cursorBlink: true,
      theme: { background: '#1A1D45', foreground: '#EEF0FA', cursor: '#F4A300', selectionBackground: '#3A4290' }, fontFamily: '"Azeret Mono Variable", ui-monospace, monospace' });
    const fit = new FitAddon();
    term.loadAddon(fit);
    box.current!.innerHTML = '';
    term.open(box.current!);
    fit.fit();
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/server-terminal/${sid}`);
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
    sock.onclose = () => { setState('closed'); term.write(`\r\n\x1b[90m— ${t('session ended')} —\x1b[0m\r\n`); queryClient.invalidateQueries({ queryKey: key }); };
    term.onData((d) => send({ t: 'd', d }));
    const ro = new ResizeObserver(() => { try { fit.fit(); send({ t: 'r', c: term.cols, r: term.rows }); } catch { /* detached */ } });
    ro.observe(box.current!);
    sock.addEventListener('close', () => ro.disconnect());
  };
  useEffect(() => () => ws.current?.close(), []);

  return (
    <section className="card mb-6 space-y-4 p-4" aria-label={t('Root terminal')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="max-w-2xl">
          <h3 className="text-sm font-semibold">{t('Root terminal')}</h3>
          <p className="text-sm text-stone-600">{t('A root shell on this server, relayed by its agent: no SSH port to open. Everything shown is recorded with who opened it. The server owner can switch it off on the server: AGENT_ROOT_TERMINAL=off, or the file root-terminal.off in the data folder.')}</p>
        </div>
        {state === 'open' || state === 'connecting'
          ? <button className="btn-ghost" onClick={() => ws.current?.close()}>{t('Close the terminal')}</button>
          : <button className="btn-primary" disabled={open.isPending} onClick={() => open.mutate()}>{state === 'closed' ? t('Reopen the terminal') : t('Open the terminal')}</button>}
      </div>
      <ErrorBox error={open.error ?? (error ? new Error(error) : null)} />
      <div className={`overflow-hidden rounded-lg bg-[#1A1D45] p-2 ${state === 'idle' ? 'hidden' : ''}`}>
        <div ref={box} className="h-[420px] w-full" data-testid="server-terminal" />
      </div>
      <div className="text-xs text-stone-500" role="status">{({ idle: '', connecting: t('Connecting…'), open: t('Connected as root: session recorded'), closed: t('Session ended') } as Record<State, string>)[state]}</div>
      {history.data?.length > 0 && (
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="bg-stone-50"><tr><th className="th">{t('Opened on')}</th><th className="th">{t('By')}</th><th className="th">{t('Duration')}</th><th className="th">{t('Transferred')}</th><th className="th">{t('End')}</th><th className="th">{t('Recording')}</th></tr></thead>
          <tbody>{history.data.map((s: any) => (
            <tr key={s.id}>
              <td className="td">{fmtDate(s.created_at)}</td><td className="td">{s.user_name ?? '—'}{s.ip ? <span className="text-xs text-stone-500"> · {s.ip}</span> : null}</td>
              <td className="td tabular-nums">{s.opened_at && s.closed_at ? `${Math.max(1, Math.round((Date.parse(s.closed_at) - Date.parse(s.opened_at)) / 60000))} min` : s.status === 'open' ? t('in progress') : '—'}</td>
              <td className="td tabular-nums">{fmtBytes(Number(s.bytes_in) + Number(s.bytes_out))}</td>
              <td className="td text-xs text-stone-500">{s.close_reason ?? s.status}</td>
              <td className="td">{s.has_transcript ? <a className="text-brand-700 hover:underline" href={`/api/servers/${serverId}/terminal/sessions/${s.id}/transcript`}>{t('Download')}{s.transcript_truncated ? ` (${t('first 4 MB')})` : ''}</a> : '—'}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}
