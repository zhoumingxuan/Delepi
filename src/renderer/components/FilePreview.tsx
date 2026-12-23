import { useFileChanges } from '../hooks/useFileChanges';
import { lazy, Suspense, useEffect, useState, useRef } from 'react';
import { Alert, Button } from 'antd';
import { CodeHighlighter } from '@ant-design/x';
import { copyText, fileKind, localUrl, type WorkspaceFile } from '../lib/workspace-files';
import type { WordMode, WordEditor } from './WordPreview';
import { notifyFileSaved, EditorAssistant } from './SmartEdit';
import { DiffView } from './DiffView';
import { CompareFile } from './CompareFile';
import { FileLoading, FilePages } from './FileControls';
import { openBinary, type BinarySource } from '../lib/open-binary';
import { diffFileLimit, diffSizeError, type ReadPath, type TextDocument, type TextEncoding } from '@shared/project-files';
import { PreviewImage } from './PreviewImage';

const WordPreview = lazy(() => import('./WordPreview'));
const SheetPreview = lazy(() => import('./SheetPreview'));
const PdfPages = lazy(() => import('./PdfPages'));
const failure = '预览不可用，请打开原文件查看';

function SourceFile({ location, name }: { location: ReadPath; name: string }) {
  const [doc, setDoc] = useState<TextDocument>();
  const [position, setPosition] = useState<{ index: number; encoding?: TextEncoding }>({ index: 0 });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    window.electronAPI.projectFiles.readText(location, position.index, position.encoding).then(result => {
      if (!live) return;
      if ('error' in result) setError(result.error);
      else setDoc(result);
    }).catch(() => { if (live) setError('无法读取文件，请重试'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [location, position]);
  const lang = name.split('.').pop()?.toLowerCase();
  const patch = lang === 'diff' || lang === 'patch';
  if (loading) return <FileLoading />;
  if (!doc || error) return <Alert type="warning" title={error || failure}
    action={<Button size="small" onClick={() => setPosition({ index: 0 })}>重试</Button>} />;
  if (patch && doc.size <= diffFileLimit) return <div data-quotable><DiffView patch={doc.text} /></div>;
  return <>
    {patch && <Alert type="info" title={diffSizeError + '，已显示原文'} />}
    <div className="preview-actions">
      <Button size="small" onClick={() => copyText(doc.text)}>{doc.page ? '复制本段' : '复制原文'}</Button>
      <CompareFile size={doc.size} name={name} source={() => doc.text} />
    </div>
    <div data-quotable className="source-content">{doc.text.length > 60000 || !doc.text
      ? <pre>{doc.text}</pre> : <CodeHighlighter lang={lang} prismLightMode={false}>{doc.text}</CodeHighlighter>}</div>
    {doc.page && <FilePages page={doc.page} size={doc.size} disabled={loading}
      onChange={index => setPosition({ index, encoding: doc.encoding })} />}
  </>;
}

async function versionOf(data: ArrayBuffer) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}

export default function FilePreview({ file, conversationId, onQuote, editor, wordMode, onWordMode, onWordSelection, copyOpen }: {
  onWordSelection?: (text: string) => void;
  wordMode: WordMode; onWordMode: (mode: WordMode) => void; copyOpen: boolean;
  editor: boolean;
  file: WorkspaceFile; conversationId: string | null; onQuote?: (excerpt: string) => void;
}) {
  const kind = fileKind(file.name);
  const [content, setContent] = useState<React.ReactNode>();
  const [progress, setProgress] = useState<number>();
  const [failed, setFailed] = useState('');
  const [external, setExternal] = useState<'save' | 'rename' | 'delete'>();
  const [officeData, setOfficeData] = useState<ArrayBuffer>();
  const [pdfSource, setPdfSource] = useState<BinarySource>();
  const [revision, setRevision] = useState(0);
  const word = useRef<WordEditor | null>(null);
  function captureWord() {
    if (!word.current) return;
    const selection = word.current.query({ type: 'selectedText' });
    return selection ? { text: selection, selection: true } :
      { text: word.current.query({ type: 'paragraphs' }).map(p => p.text).join('\n'), selection: false };
  }
  async function saveWord(data: ArrayBuffer) {
    const target = file.remote ?? { kind: 'local' as const, path: file.target };
    const result = await window.electronAPI.projectFiles.saveWord(target, { version: await versionOf(officeData!), data });
    if ('error' in result) return result.error;
    setOfficeData(result.data);
    notifyFileSaved(target);
  }
  useFileChanges(file, setExternal);
  useEffect(() => {
    if (wordMode === 'view' && external === 'save') {
      setExternal(undefined);
      setContent(undefined);
      setRevision(n => n + 1);
    }
  }, [external, wordMode]);
  useEffect(() => {
    setFailed('');
    setOfficeData(undefined);
    setPdfSource(undefined);
    let blob = '';
    const controller = new AbortController();
    const { signal } = controller;
    setProgress(undefined);
    setContent(undefined);
    async function load() {
      const location: ReadPath = file.remote ?? (file.uploaded && conversationId
        ? { kind: 'upload', conversationId, storageKey: file.target }
        : { kind: 'local', path: file.target });
      if (kind === 'code' || kind === 'other') {
        setContent(<SourceFile name={file.name} location={location} />);
        return;
      }
      const media = kind === 'video' || kind === 'image';
      let url = media && location.kind === 'local' ? localUrl(location.path) : undefined;
      if (url) {
        const metadata = await window.electronAPI.projectFiles.preview(location, 'size');
        if ('error' in metadata) throw Error(metadata.error);
      } else {
        const source = await openBinary(location, signal);
        if (signal.aborted) return;
        if (kind === 'pdf') {
          setPdfSource(source);
          return;
        }
        if (kind === 'word' || kind === 'sheet') {
          const data = await source.read(0, source.size, setProgress);
          if (signal.aborted) return;
          setOfficeData(data);
          return;
        }
        const type = /\.webm$/i.test(file.name) ? 'video/webm' : '';
        const mediaData = await source.mediaBlob(type, setProgress);
        if (signal.aborted) return;
        url = blob = URL.createObjectURL(mediaData);
      }
      if (signal.aborted) return;
      setContent(kind === 'video'
        ? <video controls preload="metadata" src={url} onError={() => setFailed(failure)} />
        : <PreviewImage src={url} alt={file.name} />);
    }
    void load().catch(error => {
      if (!signal.aborted) setFailed(error instanceof Error && !error.message.includes('IPC') ? error.message : failure);
    });
    return () => { controller.abort(); if (blob) URL.revokeObjectURL(blob); };
  }, [kind, file, conversationId, revision]);
  // 切换项目只改变引用入口，保留当前页、选区和未保存的文档。
  function preview() {
    if (failed) return <Alert type="warning" title={failed}
      action={<Button size="small" onClick={() => setRevision(n => n + 1)}>重试</Button>} />;
    if (kind === 'pdf' && pdfSource) return <PdfPages source={pdfSource} onQuote={onQuote} />;
    if (kind === 'sheet' && officeData) return <SheetPreview data={officeData} onQuote={onQuote} />;
    if (kind === 'word' && officeData) return <WordPreview editorRef={word} onSelection={onWordSelection}
      data={officeData} mode={wordMode} onMode={onWordMode} remote={!!file.remote}
      onSave={file.uploaded || copyOpen || external ? undefined : saveWord} />;
    return content ?? <FileLoading progress={progress} />;
  }
  const view = <div className="file-preview">
    {external && <Alert type="warning" title={external === 'save' ? '文件已在其他窗口更改。请先复制要保留的修改，退出编辑后将刷新预览。'
      : external === 'rename' ? '文件或上级目录已改名，请从新位置打开。' : '文件已删除，当前显示的是此前的预览。'} />}
    <Suspense fallback={<FileLoading />}>{preview()}</Suspense>
  </div>;
  return editor ? <div className="editor-surface">{view}<EditorAssistant file={file} capture={kind === 'word' ? captureWord : undefined} /></div> : view;
}
