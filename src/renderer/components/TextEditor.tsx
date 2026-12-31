import { FileConflict } from './FileConflict';
import { useFileChanges } from '../hooks/useFileChanges';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from 'react';
import { Alert, App, Button } from 'antd';
import { ExpandOutlined, LayoutOutlined, MinusOutlined, CopyOutlined, ReloadOutlined, SaveOutlined, SearchOutlined } from '@ant-design/icons';
import { basicSetup, minimalSetup } from 'codemirror';
import { CompareFile } from './CompareFile';
import { FileLoading, FilePages } from './FileControls';
import type { TextDocument, TextEncoding } from '@shared/project-files';
import { DocumentPreview } from './DocumentPreview';
import { DockClose, DockTitle } from './DockLayout';
import { usePanelDocument } from './PanelWindow';
import { VersionButton } from './ProjectVersions';
import { acceptCompletion, autocompletion, startCompletion } from '@codemirror/autocomplete';
import { Compartment, EditorState, Prec, type Text } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, tooltips } from '@codemirror/view';
import { indentWithTab, redo, undo, redoDepth, undoDepth } from '@codemirror/commands';
import { EditorSymbols } from './EditorSymbols';
import { useEditorFind } from './EditorFind';
import { openSearchPanel, searchKeymap } from '@codemirror/search';
import { editorLanguage, editorColors, plain } from '../lib/editor-language';
import { copyText, displayPath, type PreviewFormat, type WorkspaceFile } from '../lib/workspace-files';
import '../styles/text-editor.css';

function hasLongLine(text: string) {
  let start = 0;
  while (start + 32768 < text.length) {
    const next = text.indexOf('\n', start);
    if (next === -1 || next - start > 32768) return true;
    start = next + 1;
  }
  return false;
}

const phrases = EditorState.phrases.of({
  Find: '查找', Replace: '替换', 'Replace all': '全部替换', 'Go to line': '跳至行', Go: '前往',
  next: '下一个', previous: '上一个', all: '全部', 'match case': '区分大小写',
  'by word': '全字匹配', regexp: '正则表达式', replace: '替换', 'replace all': '全部替换',
  close: '关闭', 'Fold line': '折叠', 'Unfold line': '展开', 'Toggle replace': '展开替换',
  Completions: '语法提示',
});

const noSuggestions = autocompletion({ override: [] });
const ime = new Compartment();
const suggestions = [
  autocompletion({ filterStrict: true, maxRenderedOptions: 40 }),
  ime.of([]),
  EditorView.domEventHandlers({
    compositionstart(_, view) { view.dispatch({ effects: ime.reconfigure(noSuggestions) }); },
    compositionend(_, view) { view.dispatch({ effects: ime.reconfigure([]) }); },
  }),
  tooltips({ tooltipSpace: view => view.dom.getBoundingClientRect() }),
  Prec.high(keymap.of([{ key: 'Tab', run: acceptCompletion }, { key: 'Alt-/', run: startCompletion }])),
];

function HistoryArrow({ forward = false }: { forward?: boolean }) {
  return <svg aria-hidden="true" width="1.15em" height="1.15em" viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path transform={forward ? 'translate(20 0) scale(-1 1)' : undefined}
      d="M7 3 2.5 7.5 7 12M3 7.5h8.5a5 5 0 0 1 5 5V16" />
  </svg>;
}

type Props = {
  windowButton?: ReactNode;
  jump?: WorkspaceFile['jump'];
  file: WorkspaceFile; onClose?: () => void; docked: boolean; wide: boolean; onToggle?: () => void;
  guard: RefObject<((action: () => void) => void) | null>;
  visible?: boolean; group?: number; tabs?: ReactNode; heading: ReactNode; preview?: PreviewFormat;
  onMinimize?: () => void; onActivate?: () => void; onDirty?: (value: boolean) => void;
};
export default function TextEditor({ file, jump, onClose, guard, docked, wide, onToggle, visible = true, group,
  tabs, heading, preview, onMinimize, onActivate, onDirty, windowButton }: Props) {
  const find = useEditorFind();
  const panelDocument = usePanelDocument();
  const { modal, message } = App.useApp();
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const mount = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const lineEndings = useRef<string | undefined>(undefined);
  const saved = useRef<{ doc: Text; version: string } | null>(null);
  const saving = useRef(false);
  const [position, setPosition] = useState<{ index: number; encoding?: TextEncoding }>(
    () => ({ index: jump?.page ?? 0, encoding: jump?.encoding }));
  const [info, setInfo] = useState<Pick<TextDocument, 'page' | 'size' | 'encoding' | 'format'>>();
  const page = info?.page;
  const showPreview = preview && !page;
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [external, setExternal] = useState<{ action: 'save' | 'rename' | 'delete'; revision: number }>();
  const [readOnly, setReadOnly] = useState('');
  const [label, setLabel] = useState('');
  const address = file.remote ? file.remote.target.username + '@' + file.remote.target.host + ':' + file.remote.target.port : '本机';
  const path = file.remote ? file.target : displayPath(file.target);

  useEffect(() => {
    editor.current?.setRoot(panelDocument);
    if (visible && !loading && !showPreview) {
      editor.current?.requestMeasure();
      editor.current?.focus();
    }
  }, [panelDocument, visible, loading, showPreview]);
  const visited = useRef<WorkspaceFile['jump']>(undefined);
  useEffect(() => {
    const view = editor.current;
    if (!visible || !view || loading || error || !jump || visited.current === jump) return;
    if (jump.page !== undefined && page && page.index !== jump.page) {
      setLoading(true);
      setPosition({ index: jump.page, encoding: jump.encoding });
      return;
    }
    visited.current = jump;
    if (saved.current?.version !== jump.version || !view.state.doc.eq(saved.current.doc) || jump.to > view.state.doc.length) {
      void message.warning('内容已变化，请重新查找');
      return;
    }
    view.dispatch({ selection: { anchor: jump.from, head: jump.to },
      effects: EditorView.scrollIntoView(jump.from, { y: 'center' }), userEvent: 'select.search' });
    view.focus();
  }, [visible, loading, error, jump, page, message]);
  const lastDirty = useRef(false);
  useLayoutEffect(() => {
    if (lastDirty.current !== dirty) {
      lastDirty.current = dirty;
      onDirty?.(dirty);
    }
  }, [dirty, onDirty]);
  useEffect(() => () => { editor.current?.destroy(); editor.current = null; }, []);
  useEffect(() => {
    if (!dirty && !pending) return;
    const protect = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [dirty, pending]);

  useEffect(() => {
    let active = true;
    async function load() {
      const result = await window.electronAPI.projectFiles.readText(
        file.remote ?? { kind: 'local', path: file.target }, position.index, position.encoding);
      if (!active || !mount.current) return;
      if ('error' in result) return setError(result.error);
      // 巨型单行和大文本只渲染可见行，不启用语法树、折叠和自动补全。
      const light = !!result.page || result.text.length > 1024 * 1024 || hasLongLine(result.text);
      const mode = light ? plain : await editorLanguage(file.name).catch(() => plain);
      if (!active || !mount.current) return;
      const fallback = result.format?.lineBreak === '\r\n' ? 'B' : result.format?.lineBreak ?? '\n';
      const view = new EditorView({
        parent: mount.current, root: mount.current.ownerDocument, doc: result.text,
        extensions: [
          find.extension, light ? [minimalSetup, lineNumbers(), keymap.of(searchKeymap)] : basicSetup,
          phrases, editorColors, mode.extension, keymap.of([indentWithTab]),
          result.readOnly || mode === plain ? noSuggestions : suggestions,
          mode.wrap && !light ? EditorView.lineWrapping : [],
          EditorState.readOnly.of(!!result.readOnly), EditorView.editable.of(!result.readOnly),
          EditorView.contentAttributes.of({ 'aria-label': '文件内容', spellcheck: 'false' }),
          EditorView.updateListener.of(update => {
            if (update.docChanged) {
              // 只跟踪混合换行文件。插入和删除行时，未改动行的换行符随正文移动。
              const endings = lineEndings.current;
              if (endings !== undefined) {
                let next = '', cursor = 0;
                update.changes.iterChanges((from, to, _a, _b, inserted) => {
                  const start = update.startState.doc.lineAt(from).number - 1;
                  const end = update.startState.doc.lineAt(to).number - 1;
                  const count = inserted.lines - 1;
                  next += endings.slice(cursor, start) + endings.slice(start, Math.min(end, start + count)).padEnd(count, fallback);
                  cursor = end;
                });
                lineEndings.current = next + endings.slice(cursor);
              }
              setCanUndo(undoDepth(update.state) > 0);
              setCanRedo(redoDepth(update.state) > 0);
              setDirty(!saved.current?.doc.eq(update.state.doc));
            }
          }),
        ],
      });
      editor.current?.destroy();
      editor.current = view;
      lineEndings.current = result.lineEndings;
      saved.current = { doc: view.state.doc, version: result.version };
      setCanUndo(false);
      setCanRedo(false);
      setInfo({ page: result.page, size: result.size, encoding: result.encoding, format: result.format });
      setLabel(mode.label);
      setReadOnly(result.readOnly ?? '');
      setExternal(undefined);
      setDirty(false);
      setError('');
    }
    void load().catch(() => { if (active) setError('文件打开失败，请重试'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [file, position]);

  async function save(version?: string, compared?: string) {
    const view = editor.current;
    if (!view || !saved.current || loading || saving.current || readOnly || (external && !version)) return;
    const doc = view.state.doc;
    if (version && compared !== doc.toString()) return setError('内容已改变，请重新比较。');
    if (!version && doc.eq(saved.current.doc)) return;
    saving.current = true;
    setPending(true);
    setError('');
    try {
      const result = await window.electronAPI.projectFiles.saveText(file.remote ?? { kind: 'local', path: file.target },
        { text: doc.toString(), version: version ?? saved.current.version, lineEndings: lineEndings.current });
      if ('error' in result) return setError(result.error);
      saved.current = { doc, version: result.version };
      setInfo({ size: result.size, encoding: result.format.encoding, format: result.format });
      setExternal(current => current === external ? undefined : current);
      setDirty(!view.state.doc.eq(doc));
    } catch {
      setError('保存失败，修改仍在窗口中');
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  function discard(action: () => void) {
    if (saving.current) return;
    if (!dirty) return action();
    const title = '放弃未保存的修改？';
    modal.confirm({ title, content: address + ' · ' + path, okText: '放弃修改', cancelText: '继续编辑',
      getContainer: panelDocument.body, okButtonProps: { danger: true }, autoFocusButton: 'cancel', onOk: action });
  }
  useLayoutEffect(() => {
    guard.current = discard;
    return () => { guard.current = null; };
  });
  const ready = !loading && !!editor.current;
  useFileChanges(file, action => {
    const view = editor.current;
    if (action !== 'save' || saving.current || (view && !saved.current?.doc.eq(view.state.doc))) {
      setExternal(previous => ({ action, revision: (previous?.revision ?? 0) + 1 }));
    } else {
      setLoading(true);
      setPosition({ index: 0 });
    }
  });
  const reload = () => discard(() => { setLoading(true); setPosition({ index: 0 }); });
  function switchPage(index: number) {
    if (!page || index === page.index || loading) return;
    setError('');
    setLoading(true);
    setPosition({ index, encoding: info?.encoding });
  }
  const content = () => editor.current!.state.doc.toString();
  const saveLabel = file.remote ? '保存到远端' : '保存';
  return <section aria-label="文件编辑" className="text-editor" data-docked={docked} hidden={!visible}
    data-group={group} onFocusCapture={onActivate} onPointerDownCapture={onActivate}
    onKeyDown={e => {
      if (onClose && e.currentTarget.contains(e.target as Node) && e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
        e.preventDefault();
        discard(onClose);
      }
    }}
    onKeyDownCapture={e => {
      if (!e.currentTarget.contains(e.target as Node)) return;
      if (!e.shiftKey && !showPreview && ready && !readOnly && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h'
        && mount.current?.contains(e.target as Node)) {
        e.preventDefault(); e.stopPropagation(); find.openReplace(editor.current!);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); }
    }}>
    <DockTitle pane="editor" className="editor-heading" disabled={!wide}>
      {heading}
      {onClose && !tabs && <DockClose label="关闭编辑器" disabled={pending} onClose={() => discard(onClose)} />}
      <span className="editor-language" role="status"
        title={!showPreview && !readOnly && label !== plain.label ? '语法提示 (Alt+/ 或 Ctrl+空格)' : undefined}>
        {page ? info?.encoding?.toUpperCase() : readOnly || (preview ? '预览' : label)}
        {!page && !readOnly && info?.encoding && info.encoding !== 'utf-8' && ' · ' + info.encoding.toUpperCase()}
      </span>
      {!readOnly && <Button className="editor-save" type="text" icon={<SaveOutlined />} loading={pending}
        disabled={!ready || !dirty || !!external} aria-label={saveLabel}
        title={`${saveLabel} (${/Mac/.test(navigator.platform) ? '⌘ S' : 'Ctrl+S'})`} onClick={() => void save()} />}
      {wide && <Button type="text" title={docked ? '放大编辑区' : '与对话并排'} aria-label={docked ? '放大编辑区' : '与对话并排'}
        icon={docked ? <ExpandOutlined /> : <LayoutOutlined />} onClick={onToggle} />}
      {!wide && onMinimize && <Button type="text" title="收起编辑器" aria-label="收起编辑器"
        icon={<MinusOutlined />} onClick={onMinimize} />}
      {windowButton}
    </DockTitle>
    {tabs}
    <div className="editor-surface">
      <div className="editor-file">
        <div className="editor-bar" role="group" aria-label="编辑工具">
          <span title={address + ' · ' + path} dir="ltr">{address} · {path}</span>
          {file.versionSource && <VersionButton source={file.versionSource} disabled={!ready || pending || dirty} />}
          {visible && ready && !showPreview && /^(TypeScript|JavaScript|React · [JT]SX|Python|C|C\+\+)$/.test(label)
            && <EditorSymbols view={editor.current!} />}
          {!showPreview && <Button size="small" type="text" title={page ? '查找本段 (Ctrl+F)' : '查找 (Ctrl+F)'} aria-label={page ? '查找本段' : '查找'} disabled={!ready}
            icon={<SearchOutlined />} onClick={() => openSearchPanel(editor.current!)} />}
          {!showPreview && !readOnly && <>
            <Button size="small" type="text" title="撤销" aria-label="撤销" disabled={!ready || !canUndo}
              icon={<HistoryArrow />} onClick={() => undo(editor.current!)} />
            <Button size="small" type="text" title="重做" aria-label="重做" disabled={!ready || !canRedo}
              icon={<HistoryArrow forward />} onClick={() => redo(editor.current!)} />
          </>}
          {ready && info && <CompareFile compact name={file.name} size={info.size} modified={dirty} format={info.format} source={content} disabled={pending} />}
          {!external && <><Button size="small" type="text" title={page ? '复制本段' : '复制全文'} aria-label={page ? '复制本段' : '复制全文'} disabled={!ready}
            icon={<CopyOutlined />} onClick={() => copyText(editor.current!.state.doc.toString())} />
          <Button size="small" type="text" title="重新载入" aria-label="重新载入" disabled={loading || pending}
            icon={<ReloadOutlined />} onClick={reload} /></>}
        </div>
        {external && ready && !page && <FileConflict key={external.revision} action={external.action}
          file={file.remote ?? { kind: 'local', path: file.target }} content={content}
          copy={() => void copyText(content())} reload={reload} replace={save} />}
        {page && external && <Alert type="warning" showIcon title="文件已变化，请重新载入。"
          action={<Button size="small" onClick={reload}>重新载入</Button>} />}
        {error && ready && <div role="alert" className="editor-error">{error}</div>}
        <div className="editor-body" aria-busy={loading}>
          {!loading && error && !ready && <div className="file-open-error" role="alert">
            <span>{error}</span><Button onClick={reload} icon={<ReloadOutlined />}>重试</Button>
          </div>}
          <div className="editor-mount" ref={mount} inert={loading} hidden={!!showPreview || (!ready && !!error)} />
          {find.content}
          {showPreview && preview && ready && <DocumentPreview format={preview} doc={editor.current!.state.doc} />}
          {loading && <FileLoading label={page ? '正在读取文件段…' : undefined} />}
        </div>
        {page && <FilePages page={page} size={info!.size} disabled={loading || !!external} onChange={switchPage} />}
      </div>
    </div>
  </section>;
}
