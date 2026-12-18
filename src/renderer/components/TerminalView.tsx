import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { ProjectSsh } from '@shared/project-ssh';
import type { TerminalRequest } from '@shared/ssh-terminal';
import { usePanelDocument } from './PanelWindow';
import '@xterm/xterm/css/xterm.css';

export default function TerminalView({ id, target, visible, restore }: {
  id: string; target: ProjectSsh; visible: boolean; restore?: ReactNode;
}) {
  const doc = usePanelDocument();
  const mount = useRef<HTMLDivElement>(null);
  const view = useRef<{ terminal: Terminal; resize: () => void; connect: () => void }>(null);
  const [status, setStatus] = useState({ ready: false, reason: '' });

  useEffect(() => {
    const host = mount.current!;
    const api = window.electronAPI.ssh.terminal;
    const send = (request: TerminalRequest) => api.send(id, request);
    const terminal = new Terminal({
      cursorBlink: true, disableStdin: true, scrollback: 5000, fontSize: 14, lineHeight: 1.2,
      fontFamily: 'Consolas, "Liberation Mono", Menlo, monospace',
      theme: {
        background: '#131c2b', foreground: '#e1eaf7', cursor: '#a3cbff', selectionBackground: '#335781',
        blue: '#7db1ff', green: '#65d9af', red: '#ff8f91', yellow: '#f7cf80', cyan: '#72d5eb',
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    let ready = false;
    let generation = 0;
    const resize = () => {
      // 跨窗口移动时容器会短暂失去尺寸，避免把远端终端压到两列，截断当前行。
      if (host.clientWidth < 80 || host.clientHeight < 30) return;
      const size = fit.proposeDimensions();
      if (size && size.cols > 2 && size.rows > 0) terminal.resize(size.cols, size.rows);
    };
    const connect = () => {
      setStatus({ ready: false, reason: '' });
      resize();
      send({ action: 'open', target, cols: terminal.cols, rows: terminal.rows });
    };
    view.current = { terminal, resize, connect };
    const unsubscribe = api.listen(id, event => {
      if (event.state === 'output') {
        const current = generation;
        terminal.write(event.data, () => {
          if (current === generation) send({ action: 'read', bytes: event.data.byteLength });
        });
        return;
      }
      ready = event.state === 'ready';
      terminal.options.disableStdin = !ready;
      if (!ready) generation++;
      else send({ action: 'resize', cols: terminal.cols, rows: terminal.rows });
      setStatus({ ready, reason: event.state === 'closed' ? event.reason : '' });
    });
    terminal.onData(data => { if (ready) send({ action: 'input', data }); });
    terminal.onResize(({ cols, rows }) => { if (ready) send({ action: 'resize', cols, rows }); });
    terminal.attachCustomKeyEventHandler(e => {
      if ((!e.ctrlKey && !e.metaKey) || e.altKey) return true;
      const key = e.key.toLowerCase();
      const clipboard = host.ownerDocument.defaultView!.navigator.clipboard;
      if (key === 'c' && terminal.hasSelection()) {
        if (e.type === 'keydown') void clipboard.writeText(terminal.getSelection());
        return false;
      }
      if (key === 'v' && e.shiftKey) {
        if (e.type === 'keydown' && ready) {
          e.preventDefault();
          const current = generation;
          void clipboard.readText().then(text => {
            if (current === generation && ready) terminal.paste(text);
          });
        }
        return false;
      }
      return true;
    });
    // StrictMode 的首次试挂载结束后才建立连接。
    const start = setTimeout(connect, 0);
    return () => {
      clearTimeout(start);
      generation++;
      unsubscribe();
      terminal.dispose();
      view.current = null;
      send({ action: 'close' });
    };
  }, [id, target]);

  useEffect(() => {
    const host = mount.current!;
    const instance = view.current;
    if (!visible || !instance || host.ownerDocument !== doc) return;
    instance.terminal.open(host);
    const observer = new doc.defaultView!.ResizeObserver(instance.resize);
    observer.observe(host);
    instance.resize();
    instance.terminal.focus();
    return () => observer.disconnect();
  }, [doc, visible]);

  function retry() {
    view.current?.terminal.write('\x1b[?1049l\x1b[!p\x1b[0m\r\n\x1b[90m── 新连接 ──\x1b[0m\r\n');
    view.current?.connect();
    view.current?.terminal.focus();
  }
  return <section className="terminal-view" hidden={!visible} onKeyDown={e => e.stopPropagation()}>
    {(restore || !status.ready) && <div className="terminal-state" role="status">
      {restore && <span title={target.directory}>{target.directory}</span>}
      {!status.ready && (status.reason || '正在连接')}
      {status.reason && <button type="button" onClick={retry}>重新连接</button>}
      {restore}
    </div>}
    <div className="terminal-mount" ref={mount} />
  </section>;
}
