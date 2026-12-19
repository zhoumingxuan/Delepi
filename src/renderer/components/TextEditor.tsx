import { FileConflict } from './FileConflict';
import { useFileChanges } from '../hooks/useFileChanges';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from 'react';
import { App, Button, Spin } from 'antd';
import { CloseOutlined, ExpandOutlined, LayoutOutlined, MinusOutlined, CopyOutlined, RedoOutlined, ReloadOutlined, SearchOutlined, UndoOutlined } from '@ant-design/icons';
import { basicSetup } from 'codemirror';
import { DocumentPreview } from './DocumentPreview';
import { notifySmartEdit, useSmartEdit } from './SmartEdit';
import { DockTitle } from './DockLayout';
import { usePanelDocument } from './PanelWindow';
import { VersionButton } from './ProjectVersions';
import { acceptCompletion, autocompletion, startCompletion } from '@codemirror/autocomplete';
import { Compartment, EditorState, Prec, type Text } from '@codemirror/state';
import { EditorView, keymap, tooltips } from '@codemirror/view';
import { indentWithTab, isolateHistory, redo, undo, redoDepth, undoDepth } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import { editorLanguage, editorColors, plain } from '../lib/editor-language';
import { copyText, displayPath, type PreviewFormat, type WorkspaceFile } from '../lib/workspace-files';
import '../styles/text-editor.css';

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

type Props = {
  windowButton?: ReactNode;
  file: WorkspaceFile; onClose?: () => void; docked: boolean; wide: boolean; onToggle?: () => void;
  guard: RefObject<((action: () => void) => void) | null>;
  visible?: boolean; group?: number; tabs?: ReactNode; heading: ReactNode; preview?: PreviewFormat;
  onMinimize?: () => void; onActivate?: () => void; onDirty?: (value: boolean) => void;
};
export default function TextEditor({ file, onClose, guard, docked, wide, onToggle, visible = true, group,
  tabs, heading, preview, onMinimize, onActivate, onDirty, windowButton }: Props) {
  const panelDocument = usePanelDocument();
  const { modal } = App.useApp();
  const [written, setWritten] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [selected, setSelected] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const mount = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const saved = useRef<{ doc: Text; version: string } | null>(null);
  const saving = useRef(false);
  const smartChange = useRef(false);
  const notifyChange = () => notifySmartEdit(file.remote ?? { kind: 'local', path: file.target });
  const [revision, setRevision] = useState(0);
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
    if (visible && !loading && !preview) {
      editor.current?.requestMeasure();
      editor.current?.focus();
    }
  }, [panelDocument, visible, loading, preview]);
  const [draft, setDraft] = useState(false);
  const lastDirty = useRef(false);
  useLayoutEffect(() => {
    const changed = dirty || draft;
    if (lastDirty.current !== changed) {
      lastDirty.current = changed;
      onDirty?.(changed);
    }
  }, [dirty, draft, onDirty]);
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
      const [result, mode] = await Promise.all([
        window.electronAPI.projectFiles.readText(file.remote ?? { kind: 'local', path: file.target }),
        editorLanguage(file.name).catch(() => plain),
      ]);
      if (!active || !mount.current) return;
      if ('error' in result) return setError(result.error);
      const view = new EditorView({
        parent: mount.current, root: mount.current.ownerDocument, doc: result.text,
        extensions: [
          basicSetup, phrases, editorColors, mode.extension, keymap.of([indentWithTab]),
          result.readOnly || mode === plain ? noSuggestions : suggestions,
          mode.wrap ? EditorView.lineWrapping : [],
          EditorState.readOnly.of(!!result.readOnly), EditorView.editable.of(!result.readOnly),
          EditorView.contentAttributes.of({ 'aria-label': '文件内容', spellcheck: 'false' }),
          EditorView.updateListener.of(update => {
            if (update.selectionSet || update.docChanged) setSelected(!update.state.selection.main.empty);
            if (update.docChanged) {
              setCanUndo(undoDepth(update.state) > 0);
              setCanRedo(redoDepth(update.state) > 0);
              setDirty(!saved.current?.doc.eq(update.state.doc));
              setWritten(false);
            }
          }),
        ],
      });
      editor.current?.destroy();
      editor.current = view;
      saved.current = { doc: view.state.doc, version: result.version };
      setCanUndo(false);
      setSelected(false);
      setCanRedo(false);
      setLabel(mode.label);
      setWritten(false);
      setReadOnly(result.readOnly ?? '');
      setExternal(undefined);
      setDirty(false);
      setError('');
    }
    void load().catch(() => { if (active) setError('文件打开失败，请重试'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [file, revision]);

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
        { text: doc.toString(), version: version ?? saved.current.version });
      if ('error' in result) return setError(result.error);
      saved.current = { doc, version: result.version };
      setExternal(current => current === external ? undefined : current);
      setDirty(!view.state.doc.eq(doc));
      setWritten(true);
      // 文本草稿先进入编辑器，保存后 Git 才能看到磁盘上的变更。
      if (smartChange.current) {
        smartChange.current = false;
        notifyChange();
      }
    } catch {
      setError('保存失败，修改仍在窗口中');
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  function discard(action: () => void) {
    if (saving.current) return;
    if (!dirty && !smart.activeDraft) return action();
    const title = smart.activeDraft ? dirty ? '放弃智能编辑草稿和未保存的修改？' : '放弃智能编辑草稿？' : '放弃未保存的修改？';
    modal.confirm({ title, content: address + ' · ' + path, okText: '放弃修改', cancelText: '继续编辑',
      getContainer: panelDocument.body, okButtonProps: { danger: true }, autoFocusButton: 'cancel', onOk: action });
  }
  useLayoutEffect(() => {
    guard.current = discard;
    return () => { guard.current = null; };
  });
  const ready = !loading && !!editor.current;
  const smart = useSmartEdit({
    available: ready && !readOnly, suspended: !!preview, onDraftChange: setDraft,
    scope: selected ? '仅选区' : '当前文件',
    capture() {
      const view = editor.current!;
      const { doc, selection } = view.state;
      const { from, to, empty } = selection.main;
      const text = empty ? doc.toString() : doc.sliceString(from, to);
      return {
        source: { kind: 'text', name: file.name, text, selection: !empty },
        apply(next) {
          if (editor.current !== view || !view.state.doc.eq(doc) || next === undefined) {
            throw Error('编辑器内容已变化，未覆盖你的修改。请重新生成草稿');
          }
          view.dispatch({ changes: { from: empty ? 0 : from, to: empty ? doc.length : to, insert: next },
            userEvent: 'input.smart-edit', annotations: isolateHistory.of('full'), scrollIntoView: true });
          smartChange.current = true;
          notifyChange();
          view.focus();
        },
      };
    },
  });
  useFileChanges(file, action => {
    const view = editor.current;
    setWritten(false);
    if (action !== 'save' || saving.current || smart.activeDraft || (view && !saved.current?.doc.eq(view.state.doc))) {
      setExternal(previous => ({ action, revision: (previous?.revision ?? 0) + 1 }));
    } else {
      setLoading(true);
      setRevision(n => n + 1);
    }
  });
  const reload = () => discard(() => { setLoading(true); setRevision(n => n + 1); });
  const content = () => editor.current!.state.doc.toString();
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
      if (smart.visible && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
        e.preventDefault(); e.stopPropagation(); smart.show();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); }
    }}>
    <DockTitle pane="editor" className="editor-heading" disabled={!wide}>
      {heading}
      <span className="editor-language" role="status"
        title={!preview && !readOnly && label !== plain.label ? '语法提示 (Alt+/ 或 Ctrl+空格)' : undefined}>
        {readOnly || (preview ? '预览' : label)}
      </span>
      <span className="editor-status" data-dirty={dirty} aria-live="polite">
        {dirty ? '未保存' : written ? '已保存' : ''}
      </span>
      {!readOnly && <Button className="editor-save" type="primary" loading={pending} disabled={!ready || !dirty || !!external}
        title={/Mac/.test(navigator.platform) ? '⌘ S' : 'Ctrl S'} onClick={() => void save()}>
        {file.remote ? '保存到远端' : '保存'}</Button>}
      {wide && <Button type="text" title={docked ? '放大编辑区' : '与对话并排'} aria-label={docked ? '放大编辑区' : '与对话并排'}
        icon={docked ? <ExpandOutlined /> : <LayoutOutlined />} onClick={onToggle} />}
      {!wide && onMinimize && <Button type="text" title="收起编辑器" aria-label="收起编辑器"
        icon={<MinusOutlined />} onClick={onMinimize} />}
      {windowButton}
      {onClose && <Button type="text" icon={<CloseOutlined />} aria-label="关闭编辑器" disabled={pending} onClick={() => discard(onClose)} />}
    </DockTitle>
    {tabs}
    <div className="editor-bar" role="group" aria-label="编辑工具">
      <span title={address + ' · ' + path} dir="ltr">{address} · {path}</span>
      {file.versionSource && <VersionButton source={file.versionSource} disabled={!ready || pending || dirty} />}
      {!preview && <Button size="small" type="text" title="查找 (Ctrl+F)" aria-label="查找" disabled={!ready}
        icon={<SearchOutlined />} onClick={() => openSearchPanel(editor.current!)} />}
      {!preview && !readOnly && <>
        <Button size="small" type="text" title="撤销" aria-label="撤销" disabled={!ready || !canUndo}
          icon={<UndoOutlined />} onClick={() => undo(editor.current!)} />
        <Button size="small" type="text" title="重做" aria-label="重做" disabled={!ready || !canRedo}
          icon={<RedoOutlined />} onClick={() => redo(editor.current!)} />
      </>}
      {!external && <><Button size="small" type="text" title="复制全文" aria-label="复制全文" disabled={!ready}
        icon={<CopyOutlined />} onClick={() => copyText(editor.current!.state.doc.toString())} />
      <Button size="small" type="text" title="重新载入" aria-label="重新载入" disabled={loading || pending}
        icon={<ReloadOutlined />} onClick={reload} /></>}
    </div>
    {external && ready && <FileConflict key={external.revision} action={external.action}
      file={file.remote ?? { kind: 'local', path: file.target }} content={content}
      copy={() => void copyText(content())} reload={reload} replace={save} />}
    {error && <div role="alert" className="editor-error">{error}</div>}
    {smart.panel}
    <div className="editor-body">
      <div className="editor-mount" ref={mount} inert={loading} hidden={!!preview} />
      {preview && ready && <DocumentPreview format={preview} doc={editor.current!.state.doc} />}
      {loading && <Spin />}
    </div>
  </section>;
}
