import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Dropdown } from 'antd';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import type { ProjectSsh } from '@shared/project-ssh';
import type { TerminalRequest } from '@shared/ssh-terminal';
import { usePanelDocument } from './PanelWindow';
import { highlightLimit, useTerminalTools } from './TerminalTools';
import '@xterm/xterm/css/xterm.css';

export default function TerminalView({ id, target, visible, restore, tools }: {
  id: string; target: ProjectSsh; visible: boolean; restore?: ReactNode; tools: HTMLDivElement | null;
}) {
  const doc = usePanelDocument();
  const mount = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ terminal: Terminal; search: SearchAddon; resize: () => void; connect: () => void }>();
  const [status, setStatus] = useState({ ready: false, reason: '' });
  const actions = useTerminalTools(view, doc, visible, status.ready);

  useEffect(() => {
    const host = mount.current!;
    const api = window.electronAPI.ssh.terminal;
    const send = (request: TerminalRequest) => api.send(id, request);
    const terminal = new Terminal({
      allowProposedApi: true, // 查找插件使用 xterm 的匹配高亮接口。
      cursorBlink: true, disableStdin: true, scrollback: 5000, fontSize: 14, lineHeight: 1.2,
      fontFamily: 'Consolas, "Liberation Mono", Menlo, monospace',
      theme: {
        background: '#131c2b', foreground: '#e1eaf7', cursor: '#a3cbff', selectionBackground: '#335781',
        blue: '#7db1ff', green: '#65d9af', red: '#ff8f91', yellow: '#f7cf80', cyan: '#72d5eb',
      },
    });
    const fit = new FitAddon();
    const search = new SearchAddon({ highlightLimit });
    terminal.loadAddon(fit);
    terminal.loadAddon(search);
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
    setView({ terminal, search, resize, connect });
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
    // StrictMode 的首次试挂载结束后才建立连接。
    const start = setTimeout(connect, 0);
    return () => {
      clearTimeout(start);
      generation++;
      unsubscribe();
      terminal.dispose();
      send({ action: 'close' });
    };
  }, [id, target]);

  useEffect(() => {
    const host = mount.current!;
    if (!visible || !view || host.ownerDocument !== doc) return;
    view.terminal.open(host);
    const observer = new doc.defaultView!.ResizeObserver(view.resize);
    observer.observe(host);
    view.resize();
    view.terminal.focus();
    return () => observer.disconnect();
  }, [doc, visible, view]);

  function retry() {
    if (!view) return;
    // 普通缓冲区也执行 1049l 会把光标移回旧位置，覆盖断开前的输出。
    const leaveAlt = view.terminal.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '';
    view.terminal.write(leaveAlt + '\x1b[!p\x1b[0m\r\n\x1b[90m── 新连接 ──\x1b[0m\r\n');
    view.connect();
    view.terminal.focus();
  }
  return <section className="terminal-view" hidden={!visible} onKeyDown={e => e.stopPropagation()}>
    {tools && createPortal(actions.buttons, tools)}
    {(restore || !status.ready) && <div className="terminal-state" role="status">
      {restore && <span title={target.directory}>{target.directory}</span>}
      {!status.ready && (status.reason || '正在连接')}
      {status.reason && <button type="button" onClick={retry}>重新连接</button>}
      {restore && <div className="terminal-actions">{actions.buttons}</div>}
      {restore}
    </div>}
    {actions.panel}
    <Dropdown trigger={['contextMenu']} menu={actions.menu} destroyOnHidden>
      <div className="terminal-mount" ref={mount} onKeyDownCapture={actions.keyDown} onPasteCapture={actions.pasteEvent} />
    </Dropdown>
  </section>;
}
