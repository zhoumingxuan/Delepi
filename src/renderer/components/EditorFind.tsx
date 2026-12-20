import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Flex, Input, type InputRef } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, CloseOutlined, RightOutlined, UnorderedListOutlined } from '@ant-design/icons';
import type { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceAll, replaceNext,
  search, SearchQuery, selectMatches, setSearchQuery,
} from '@codemirror/search';

type Panel = { view: EditorView; dom: HTMLElement; state: EditorState };

export function useEditorFind() {
  const [panel, setPanel] = useState<Panel>();
  const [replace, setReplace] = useState(false);
  const extension = useMemo(() => search({
    top: true,
    createPanel(view) {
      const dom = view.dom.ownerDocument.createElement('div');
      dom.className = 'editor-find-host';
      return {
        dom, top: true,
        mount() { setPanel({ view, dom, state: view.state }); },
        update(update) {
          if (update.selectionSet || update.docChanged || getSearchQuery(update.state) !== getSearchQuery(update.startState)) {
            setPanel({ view, dom, state: update.state });
          }
        },
        destroy() {
          setPanel(old => old?.dom === dom ? undefined : old);
          setReplace(false);
        },
      };
    },
  }), []);
  return {
    extension,
    openReplace(view: EditorView) {
      openSearchPanel(view);
      setReplace(true);
    },
    content: panel && createPortal(<FindBar {...panel} replace={replace} toggle={setReplace} />, panel.dom),
  };
}

function FindBar({ view, state, dom, replace, toggle }: Panel & { replace: boolean; toggle: (show: boolean) => void }) {
  const input = useRef<InputRef>(null);
  const replacement = useRef<InputRef>(null);
  const query = getSearchQuery(state);
  const { search: value, caseSensitive, regexp, wholeWord, valid } = query;
  const { from, to } = state.selection.main;
  // 与 CodeMirror 的全选上限一致，切换命中项或输入替换文本时复用结果。
  const matches = useMemo(() => {
    const hits: { from: number; to: number }[] = [];
    if (!valid) return hits;
    const cursor = query.getCursor(state);
    for (let hit = cursor.next(); !hit.done && hits.length <= 1000; hit = cursor.next()) hits.push(hit.value);
    return hits;
  }, [state.doc, value, valid, caseSensitive, regexp, wholeWord]);
  const index = matches.findIndex(hit => hit.from === from && hit.to === to);
  const overflow = matches.length > 1000;
  const empty = !matches.length;
  const status = !value ? '' : !valid ? '表达式无效' : empty ? '未找到' :
    (index < 0 ? '' : (index + 1) + ' / ') + (overflow ? '1000+' : matches.length);
  useLayoutEffect(() => {
    const field = replace ? replacement.current : input.current;
    field?.focus({ cursor: 'all' });
  }, [replace]);

  // 首屏长行的命中项可能落在浮窗下面。只在实际重叠时为查找栏留出空间。
  const measure = useCallback(() => {
    view.requestMeasure({
      key: dom,
      read(editor) {
        const selection = editor.state.selection.main;
        const start = editor.coordsAtPos(selection.from);
        const end = editor.coordsAtPos(selection.to);
        const box = dom.getBoundingClientRect();
        const top = editor.scrollDOM.getBoundingClientRect().top;
        return !!start && !!end && start.top < top + box.height && end.bottom >= top &&
          (end.right >= box.left || start.left >= box.left || end.top > start.top);
      },
      write(covered) { dom.toggleAttribute('data-reserve', covered); },
    });
  }, [view, dom]);
  useLayoutEffect(measure, [measure, from, to, replace]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      if (dom.contains(view.root.activeElement) && !view.state.selection.main.empty) {
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main) });
      }
      measure();
    });
    observer.observe(view.dom);
    return () => observer.disconnect();
  }, [view, dom, measure]);

  function change(patch: Partial<SearchQuery>) {
    const next = new SearchQuery({ ...query, ...patch });
    const effects = setSearchQuery.of(next);
    if (!next.valid || patch.replace !== undefined) return view.dispatch({ effects });
    const start = next.getCursor(state, from).next();
    const hit = start.done && from ? next.getCursor(state).next() : start;
    if (hit.done) return view.dispatch({ effects });
    const { from: anchor, to: head } = hit.value;
    view.dispatch({ effects, selection: { anchor, head }, scrollIntoView: true, userEvent: 'select.search' });
  }
  const navigate = (back: boolean) => (back ? findPrevious : findNext)(view);
  const options = [
    ['caseSensitive', '区分大小写', 'Aa'], ['wholeWord', '全字匹配', <span className="find-word">ab</span>],
    ['regexp', '正则表达式', '.*'],
  ] as const;
  return <div className="editor-find" role="search" aria-label="在文件中查找" onKeyDown={e => {
    if (e.nativeEvent.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') closeSearchPanel(view);
    else if (mod && e.key.toLowerCase() === 'f') input.current?.focus({ cursor: 'all' });
    else if (e.key === 'F3' || (mod && e.key.toLowerCase() === 'g')) navigate(e.shiftKey);
    else if (e.key === 'Enter' && e.target === input.current?.input) navigate(e.shiftKey);
    else if (e.key === 'Enter' && e.target === replacement.current?.input) (mod ? replaceAll : replaceNext)(view);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }}>
    {!state.readOnly && <Button type="text" size="small" className="find-toggle" title={replace ? '收起替换' : '展开替换'}
      aria-expanded={replace} aria-label={replace ? '收起替换' : '展开替换'} onClick={() => toggle(!replace)}
      icon={<RightOutlined rotate={replace ? 90 : 0} />} />}
    <Input ref={input} className="find-field" main-field="true" placeholder="查找" aria-label="查找" spellCheck={false}
      value={value} aria-invalid={!!value && !valid} status={value && !valid ? 'error' : undefined}
      onChange={e => change({ search: e.target.value })}
      suffix={options.map(([key, title, icon]) => <Button key={key} size="small" title={title} aria-label={title}
        aria-pressed={query[key]} color={query[key] ? 'primary' : 'default'} variant={query[key] ? 'filled' : 'text'}
        onClick={() => { change({ [key]: !query[key] }); input.current?.focus(); }}>{icon}</Button>)} />
    <Flex className="find-actions" align="center">
      <output aria-live="polite" data-empty={empty}>{status}</output>
      <Button type="text" size="small" title="上一个匹配 (Shift+Enter)" aria-label="上一个匹配" disabled={empty}
        onClick={() => navigate(true)} icon={<ArrowUpOutlined />} />
      <Button type="text" size="small" title="下一个匹配 (Enter)" aria-label="下一个匹配" disabled={empty}
        onClick={() => navigate(false)} icon={<ArrowDownOutlined />} />
      <Button type="text" size="small" title={overflow ? '最多可选中 1000 处匹配' : '选中所有匹配'} aria-label="选中所有匹配"
        disabled={empty || overflow} icon={<UnorderedListOutlined />} onClick={() => { if (selectMatches(view)) view.focus(); }} />
      <Button type="text" size="small" title="关闭查找 (Esc)" aria-label="关闭查找" onClick={() => closeSearchPanel(view)}
        icon={<CloseOutlined />} />
    </Flex>
    {replace && !state.readOnly && <>
      <Input className="find-field" ref={replacement} placeholder="替换为" aria-label="替换为" spellCheck={false}
        value={query.replace} onChange={e => change({ replace: e.target.value })} />
      <Flex className="find-actions find-replace" align="center">
        <Button type="text" size="small" disabled={empty} onClick={() => replaceNext(view)}
          title="替换 (Enter)" aria-label="替换" icon={<ReplaceIcon />} />
        <Button type="text" size="small" disabled={empty} onClick={() => replaceAll(view)}
          title="全部替换" aria-label="全部替换" icon={<ReplaceIcon all />} />
      </Flex>
    </>}
  </div>;
}

function ReplaceIcon({ all = false }: { all?: boolean }) {
  return <svg viewBox="0 0 20 20" width="1.3em" height="1.3em" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 3.5C4 2.4 8 2 8 5v4M8 6c-7-2-7 6 0 2M4 12v4h5m-2.5-2.5L9 16l-2.5 2.5" />
    <path d="M12 9v8m0-4c7-4 7 7 0 3" />
    {all && <path d="M12 4h6m-3 3h3" />}
  </svg>;
}
