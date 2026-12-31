import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { Button, type MenuProps } from 'antd';
import { ClearOutlined, CloseOutlined, CopyOutlined, DownOutlined, SearchOutlined, SelectOutlined, SnippetsOutlined, UpOutlined } from '@ant-design/icons';
import type { Terminal } from '@xterm/xterm';
import type { SearchAddon } from '@xterm/addon-search';

const mac = /Mac/.test(navigator.platform);
// 仅限制同时绘制的匹配标记，前后查找仍可遍历整个缓冲区。
export const highlightLimit = 256;
const shortcuts = {
  copy: mac ? '⌘C' : 'Ctrl+C', paste: mac ? '⌘V' : 'Ctrl+V', find: mac ? '⌘F' : 'Ctrl+Shift+F',
};
const decorations = {
  matchBackground: '#725428', matchOverviewRuler: '#edbf73',
  activeMatchBackground: '#184993', activeMatchBorder: '#92caff', activeMatchColorOverviewRuler: '#92caff',
};

export function useTerminalTools(view: { terminal: Terminal; search: SearchAddon; resize: () => void } | undefined,
  doc: Document, visible: boolean, ready: boolean) {
  const [selected, setSelected] = useState(false);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [count, setCount] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const terminal = view?.terminal;
  const search = view?.search;

  useEffect(() => {
    if (!view) return;
    const syncSelection = () => setSelected(view.terminal.hasSelection());
    const selection = view.terminal.onSelectionChange(syncSelection);
    // xterm 6 清除选区后再选同一范围时可能不触发变化事件。
    const element = view.terminal.element;
    element?.addEventListener('mouseup', syncSelection);
    syncSelection();
    const results = view.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      syncSelection();
      const total = resultCount === highlightLimit ? resultCount + '+' : String(resultCount);
      setCount(!resultCount ? '无匹配' : resultIndex < 0 ? total : (resultIndex + 1) + ' / ' + total);
    });
    return () => {
      element?.removeEventListener('mouseup', syncSelection);
      selection.dispose();
      results.dispose();
    };
  }, [view]);

  useLayoutEffect(() => {
    setPending('');
    setNotice('');
    return () => { generation.current++; };
  }, [view, doc, visible, ready]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2300);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (pending && visible) cancel.current?.focus();
    else if (finding && visible) field.current?.select();
  }, [finding, visible, doc, pending]);
  useLayoutEffect(() => {
    if (!finding || !visible || !view) return;
    // 改变行数会清空 xterm 选区，展开查找栏后先调整尺寸，再定位首个匹配。
    view.resize();
    const term = field.current?.value;
    if (term) view.search.findNext(term, { decorations, incremental: true });
  }, [finding, visible, view]);

  function find(term: string, backwards = false, incremental = false) {
    if (!term) {
      search?.clearDecorations();
      terminal?.clearSelection();
      setCount('');
    } else if (backwards) search?.findPrevious(term, { decorations });
    else search?.findNext(term, { decorations, incremental });
  }
  function showFind() {
    const text = terminal?.getSelection();
    const term = text && !/[\r\n]/.test(text) ? text : query;
    setQuery(term);
    setFinding(true);
    field.current?.select();
    if (finding) find(term, false, true);
  }
  function hideFind() {
    setFinding(false);
    find('');
    terminal?.focus();
  }

  async function copy() {
    const text = terminal?.getSelection();
    if (!text) return;
    const current = generation.current;
    try {
      await doc.defaultView!.navigator.clipboard.writeText(text);
      if (current === generation.current && !finding && terminal?.getSelection() === text) terminal.clearSelection();
    } catch {
      if (current === generation.current) setNotice('无法复制，请检查剪贴板权限');
    }
  }
  function insert(text: string) {
    setPending('');
    if (text && ready && terminal && !terminal.options.disableStdin) terminal.paste(text);
    terminal?.focus();
  }
  function paste(text: string) {
    if (!ready || !terminal || terminal.options.disableStdin || pending) return;
    if (!text) return setNotice('剪贴板中没有文本');
    setNotice('');
    // 普通 Shell 会将换行作为回车。支持括号粘贴的程序由 xterm 负责封装。
    if ((/[\r\n]/.test(text) && !terminal.modes.bracketedPasteMode) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
      setPending(text);
    } else insert(text);
  }
  async function readClipboard() {
    if (!ready || pending) return;
    terminal?.focus();
    const current = generation.current;
    try {
      const text = await doc.defaultView!.navigator.clipboard.readText();
      if (current === generation.current && doc.hasFocus() && terminal?.textarea === doc.activeElement) paste(text);
    } catch {
      if (current === generation.current) setNotice('无法粘贴，请检查剪贴板权限');
    }
  }
  function pasteEvent(e: ClipboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    paste(e.clipboardData.getData('text/plain'));
  }
  function keyDown(e: KeyboardEvent) {
    if (e.altKey || e.nativeEvent.isComposing) return;
    const key = e.key.toLowerCase();
    const primary = mac ? e.metaKey : e.ctrlKey;
    let action;
    if (key === 'escape' && finding) action = hideFind;
    else if ((primary && key === 'v') || (e.shiftKey && key === 'insert' && !e.ctrlKey && !e.metaKey)) action = readClipboard;
    else if (primary && (key === 'insert' || (key === 'c' && (terminal?.hasSelection() || e.shiftKey || mac)))) action = copy;
    else if (primary && (mac || e.shiftKey) && key === 'f') action = showFind;
    else return;
    e.stopPropagation();
    e.preventDefault();
    if (!e.repeat) void action();
  }

  const canNavigate = !!query && count !== '无匹配';
  const menu: MenuProps = {
    items: [
      { key: 'copy', label: '复制', extra: shortcuts.copy, icon: <CopyOutlined />, disabled: !selected },
      { key: 'paste', label: '粘贴', extra: shortcuts.paste, icon: <SnippetsOutlined />, disabled: !ready || !!pending },
      { key: 'select', label: '全选', icon: <SelectOutlined /> },
      { type: 'divider' },
      { key: 'find', label: '查找', extra: shortcuts.find, icon: <SearchOutlined /> },
      { key: 'clear', label: '清屏', icon: <ClearOutlined /> },
    ],
    onClick({ key }) {
      if (key === 'find') return showFind();
      terminal?.focus();
      if (key === 'paste') void readClipboard();
      if (key === 'copy') void copy();
      if (key === 'select') terminal?.selectAll();
      if (key === 'clear') { hideFind(); terminal?.clear(); }
    },
  };
  const buttons = <>
    <Button size="small" type="text" title={'复制选中内容 (' + shortcuts.copy + ')'} aria-label="复制" icon={<CopyOutlined />}
      disabled={!selected} onClick={() => { terminal?.focus(); void copy(); }} />
    <Button size="small" type="text" title={'粘贴 (' + shortcuts.paste + ')'} aria-label="粘贴" icon={<SnippetsOutlined />}
      disabled={!ready || !!pending} onClick={readClipboard} />
    <Button size="small" type="text" title={'查找 (' + shortcuts.find + ')'} aria-label="查找" aria-pressed={finding}
      icon={<SearchOutlined />} onClick={finding ? hideFind : showFind} />
  </>;
  const panel = <>
    {finding && <div className="terminal-find" role="search">
      <label><SearchOutlined />
        <input ref={field} aria-label="查找终端输出" placeholder="查找终端输出" value={query} spellCheck={false}
          onChange={e => { setQuery(e.target.value); find(e.target.value, false, true); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') hideFind();
            if (e.key === 'Enter') { e.preventDefault(); find(query, e.shiftKey); }
          }} />
        <span className="terminal-count" aria-live="polite">{query && count}</span>
      </label>
      <button aria-label="上一个匹配" title="上一个 (Shift+Enter)" disabled={!canNavigate} onClick={() => { find(query, true); field.current?.focus(); }}><UpOutlined /></button>
      <button aria-label="下一个匹配" title="下一个 (Enter)" disabled={!canNavigate} onClick={() => { find(query); field.current?.focus(); }}><DownOutlined /></button>
      <button aria-label="关闭查找" title="关闭查找 (Esc)" onClick={hideFind}><CloseOutlined /></button>
    </div>}
    {pending && <div className="terminal-confirm" role="alertdialog" aria-label="确认粘贴"
      onKeyDown={e => { if (e.key === 'Escape') insert(''); }}>
      <span>包含换行或控制字符，粘贴后可能立即执行命令。</span>
      <button ref={cancel} onClick={() => insert('')}>取消</button>
      <button onClick={() => insert(pending)}>仍然粘贴</button>
    </div>}
    {notice && <div className="terminal-notice" role="status">{notice}</div>}
  </>;
  return { buttons, panel, menu, keyDown, pasteEvent };
}
