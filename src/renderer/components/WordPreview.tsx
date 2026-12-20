import { useEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { Alert, App, Button, Flex, Input, type InputRef } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, EditOutlined, LockOutlined, SaveOutlined, SearchOutlined } from '@ant-design/icons';
import { composeFontConfiguration } from '@docx-editor.dev/core';
import { DocxEditor, LocaleProvider, useChromeTranslate, useDocumentSearch } from '@docx-editor.dev/react';
import zhCN from '@docx-editor.dev/i18n/zh-CN';
import '@docx-editor.dev/core/styles/editor.css';
import { wordReadOnlyReason } from '@shared/word-document';

export type WordMode = 'view' | 'editing' | 'dirty' | 'saving';
export type WordEditor = Parameters<NonNullable<ComponentProps<typeof DocxEditor.Root>['onReady']>>[0];

type WordProps = {
  data: ArrayBuffer;
  mode: WordMode;
  onMode: (mode: WordMode) => void;
  onSave?: (data: ArrayBuffer) => Promise<string | undefined>;
  remote: boolean;
  editorRef: RefObject<WordEditor | null>;
  onSelection?: (text: string) => void;
};

const fit = { type: 'fit', fit: 'pageWidth', maxZoom: 1 } as const;
const actualSize = { type: 'fixed' } as const;
const fonts = composeFontConfiguration({ defaultFont: { family: 'SimSun', sizeHalfPoints: 22 } });
const song = new FontFace('DelepiSong', 'local("SimSun"), local("宋体")');

// 只为组件确认缺失的字体提供本机字形，不修改 DOCX 中的字体和主题。
function MissingFonts({ names }: { names: readonly string[] }) {
  // Windows 上同一字体可能只以英文名 SimSun 被浏览器识别。
  const [hasSong, setHasSong] = useState(song.status === 'loaded');
  useEffect(() => { void song.load().then(() => setHasSong(true), () => setHasSong(false)); }, []);
  const missing = names.filter(name => !hasSong || !/^(宋体|SimSun)$/i.test(name));
  return <>
    <style>{names.map(name =>
      '@font-face { font-family: "' + CSS.escape(name) + '"; src: local("SimSun"), local("宋体"), local("Songti SC"), local("STSong"); }'
    ).join('\n')}</style>
    {missing.length > 0 && <span className="word-font-note" role="note" title={'缺少字体：' + missing.join('、')}>
      {hasSong ? '部分字体已用宋体显示' : '部分字体已用系统字体显示'}
    </span>}
  </>;
}

function WordSearch({ input }: { input: RefObject<InputRef | null> }) {
  const { query: term, setQuery: change, matches, truncated: more, activeIndex: current,
    isPending, goTo, previous, next } = useDocumentSearch();
  const count = matches.length;
  useEffect(() => {
    if (!isPending && count && current < 0) goTo(0);
  }, [goTo, count, current, isPending]);
  return <div className="word-search" role="search" aria-label="在文档中查找">
    <Input ref={input} allowClear prefix={<SearchOutlined />} placeholder="查找原文" aria-label="查找原文" value={term}
      onChange={e => change(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter' || e.key === 'F3') {
          e.preventDefault();
          if (e.shiftKey) previous(); else next();
        }
        if (e.key === 'Escape' && term) { e.preventDefault(); e.stopPropagation(); change(''); }
      }} />
    {term.trim() && <>
      <output aria-live="polite" data-empty={!count}>{count ? (current + 1) + ' / ' + count + (more ? '+' : '') : '未找到'}</output>
      <Button type="text" size="small" icon={<ArrowUpOutlined />} title="上一个匹配 (Shift+Enter)" aria-label="上一个匹配"
        disabled={count < 2} onClick={previous} />
      <Button type="text" size="small" icon={<ArrowDownOutlined />} title="下一个匹配 (Enter)" aria-label="下一个匹配"
        disabled={count < 2} onClick={next} />
    </>}
  </div>;
}

function FormatToolbar() {
  const t = useChromeTranslate();
  return <DocxEditor.Toolbar t={t}>
    <DocxEditor.Toolbar.EditingMode hidden />
    <DocxEditor.Toolbar.AddComment hidden />
    <DocxEditor.Toolbar.Comments hidden />
  </DocxEditor.Toolbar>;
}

export default function WordPreview({ data, mode, onMode, onSave, remote, editorRef, onSelection }: WordProps) {
  const { message, modal } = App.useApp();
  const container = useRef<HTMLDivElement>(null);
  const input = useRef<InputRef>(null);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<WordEditor>();
  const [actual, setActual] = useState(false);
  const [error, setError] = useState('');
  const reason = useMemo(() => wordReadOnlyReason(new Uint8Array(data)), [data]);
  const editing = !reason && mode !== 'view';
  const saving = mode === 'saving';

  useEffect(() => {
    if (!editor) return;
    editorRef.current = editor;
    const unsubscribe = onSelection && editor.on('selectionChange', () => {
      onSelection(editor.query({ type: 'selectedText' }).replace(/^\n+|\n+$/g, ''));
    });
    return () => {
      unsubscribe?.();
      editorRef.current = null;
      onSelection?.('');
    };
  }, [editor, editorRef, onSelection]);

  function cancel() {
    const discard = () => {
      setError('');
      onMode('view');
      // 丢弃编辑器内部的修改和撤销记录，重新打开磁盘快照。
      if (mode === 'dirty') {
        setEditor(undefined);
        setRevision(n => n + 1);
      }
    };
    if (mode !== 'dirty') return discard();
    modal.confirm({ title: '放弃未保存的修改？', okText: '放弃修改', cancelText: '继续编辑',
      getContainer: container.current?.ownerDocument.body, autoFocusButton: 'cancel',
      okButtonProps: { danger: true }, onOk: discard });
  }

  async function save() {
    if (!editor || !onSave || !editing || mode !== 'dirty') return;
    onMode('saving');
    setError('');
    try {
      const result = await editor.save();
      const failed = result ? await onSave(result) : '文档无法保存，修改仍保留在编辑器中。';
      if (failed) {
        setError(failed);
        onMode('dirty');
        return;
      }
      onMode('view');
      void message.success(remote ? '已保存到远端' : '已保存');
    } catch {
      setError('保存失败，修改仍保留在编辑器中。');
      onMode('dirty');
    }
  }

  return <LocaleProvider i18n={zhCN}>
    <div className="word-document" ref={container} onKeyDownCapture={e => {
      if (!(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
      const key = e.key.toLowerCase();
      if (key !== 'f' && key !== 's') return;
      e.preventDefault();
      e.stopPropagation();
      if (key === 'f') input.current?.focus({ cursor: 'all' });
      else void save();
    }}>
      <DocxEditor.Root key={revision} document={data} fonts={fonts} locale="zh-CN" colorMode="light"
        zoomMode={actual ? actualSize : fit} zoom={1} mode={editing ? 'edit' : 'view'}
        onReady={setEditor} onChange={change => {
          if (!change.source && mode === 'editing' && editing) onMode('dirty');
        }}>
        <div className="preview-actions word-find">
          <Flex className="word-tools" align="center" wrap>
            {reason ? <span role="note"><LockOutlined /> {reason}</span> : editing ? <>
              <Button type="primary" icon={<SaveOutlined />} autoInsertSpace={false} loading={saving} disabled={!onSave || mode === 'editing'}
                aria-label={remote ? '保存到远端' : '保存'} onClick={save}>{remote ? '保存到远端' : '保存'}</Button>
              <Button autoInsertSpace={false} disabled={saving} onClick={cancel}>取消</Button>
              {mode === 'dirty' && <small>未保存</small>}
            </> : onSave && <Button aria-label="编辑文档" icon={<EditOutlined />} disabled={!editor}
              onClick={() => onMode('editing')}>编辑文档</Button>}
            <DocxEditor.FontNotice>{({ fonts }) => <MissingFonts names={fonts} />}</DocxEditor.FontNotice>
            <Button className="word-zoom" type="text" onClick={() => setActual(v => !v)}>
              {actual ? '适应宽度' : '实际大小'}
            </Button>
          </Flex>
          <WordSearch input={input} />
        </div>
        {error && <Alert type="error" title={error} />}
        <div className="word-pages docx-editor" inert={saving}>
          {editing && <FormatToolbar />}
          <DocxEditor.RefusalNotice />
          <DocxEditor.Viewport className="word-scroll">
            <DocxEditor.Content />
            <DocxEditor.Loading />
            <DocxEditor.OpenFailure />
            {editing && <DocxEditor.ContextMenu />}
          </DocxEditor.Viewport>
          <DocxEditor.PageNumber />
        </div>
      </DocxEditor.Root>
    </div>
  </LocaleProvider>;
}
