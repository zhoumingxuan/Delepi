import { useFileChanges } from '../hooks/useFileChanges';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Alert, Button, Spin, Upload } from 'antd';
import { CodeHighlighter } from '@ant-design/x';
import { copyText, fileKind, localUrl, type WorkspaceFile } from '../lib/workspace-files';
import { WordPreview } from './WordPreview';
import { notifySmartEdit, useSmartEdit } from './SmartEdit';
import { DiffView } from './DiffView';
import { PreviewImage } from './PreviewImage';

const SheetPreview = lazy(() => import('./SheetPreview'));
const PdfPages = lazy(() => import('./PdfPages'));
const maxBytes = 32 * 1024 * 1024;
const failure = '预览不可用，请打开原文件查看';

function readLocal(url: string, signal: AbortSignal) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onprogress = e => { if (e.loaded > maxBytes || e.total > maxBytes) xhr.abort(); };
    xhr.onload = () => xhr.response?.byteLength && xhr.response.byteLength <= maxBytes ? resolve(xhr.response) : reject();
    xhr.onerror = xhr.onabort = () => reject();
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send();
  });
}

function SourceFile({ data, name }: { data: ArrayBuffer; name: string }) {
  const [patch, setPatch] = useState<string | null>(null);
  const [warning, setWarning] = useState('');
  const lang = name.split('.').pop()?.toLowerCase();
  if (data.byteLength > 512 * 1024) return <Alert type="info" title="文件超过 512 KB，请用编辑器打开" />;
  const source = new TextDecoder().decode(data);
  if (lang === 'diff' || lang === 'patch') return <div data-quotable><DiffView patch={source} /></div>;
  return <>
    <div className="preview-actions">
      <Button onClick={() => copyText(source)}>复制原文</Button>
      <Upload showUploadList={false} beforeUpload={async file => {
        try {
          if (file.size > 512 * 1024) throw Error();
          const { structuredPatch, formatPatch } = await import('diff');
          const result = structuredPatch(name, file.name, source, await file.text(), '', '', {
            context: 4, timeout: 500, maxEditLength: 4000,
          });
          if (!result) throw Error();
          setPatch(result.hunks.length ? formatPatch(result) : '');
          setWarning('');
        } catch {
          setPatch(null);
          setWarning('文件过大或差异过多，请使用外部编辑器比较');
        }
        return Upload.LIST_IGNORE;
      }}><Button>与本机文件对比</Button></Upload>
      {patch !== null && <Button onClick={() => setPatch(null)}>查看原文</Button>}
    </div>
    {warning && <Alert type="warning" title={warning} />}
    <div data-quotable>{patch === '' ? '两份文件内容一致' : patch !== null ? <DiffView patch={patch} />
      : source.length > 60000 ? <pre>{source}</pre> :
        <CodeHighlighter lang={lang} prismLightMode={false}>{source}</CodeHighlighter>}</div>
  </>;
}

export default function FilePreview({ file, conversationId, onQuote, onDraftChange }: {
  onDraftChange?: (active: boolean) => void;
  file: WorkspaceFile; conversationId: string | null; onQuote?: (excerpt: string) => void;
}) {
  const kind = fileKind(file.name);
  const [content, setContent] = useState<React.ReactNode>(<Spin />);
  const [failed, setFailed] = useState('');
  const [external, setExternal] = useState<'save' | 'rename' | 'delete'>();
  const [officeData, setOfficeData] = useState<ArrayBuffer>();
  const [revision, setRevision] = useState(0);
  const smart = useSmartEdit({
    available: !!officeData && !file.uploaded && (kind === 'word' || kind === 'sheet'),
    scope: kind === 'word' ? 'Word 段落' : 'Excel 单元格',
    office: true, remote: !!file.remote,
    onDraftChange,
    async capture() {
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', officeData!));
      const version = Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
      return {
        source: { kind: kind === 'word' ? 'word' : 'sheet', name: file.name,
          file: file.remote ?? { kind: 'local', path: file.target }, version },
        apply() {
          notifySmartEdit(file.remote ?? { kind: 'local', path: file.target });
          setOfficeData(undefined);
          setContent(<Spin />);
          setRevision(n => n + 1);
        },
      };
    },
  });
  useFileChanges(file, setExternal);
  useEffect(() => {
    if (!smart.activeDraft && external === 'save') {
      setExternal(undefined);
      setContent(<Spin />);
      setRevision(n => n + 1);
    }
  }, [external, smart.activeDraft]);
  useEffect(() => {
    setFailed('');
    setOfficeData(undefined);
    let blob = '';
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      let url = file.remote ? undefined : localUrl(file.target);
      const media = kind === 'video' || kind === 'image';
      let data: ArrayBuffer | undefined;
      if (!url) {
        if (!file.remote && (!conversationId || !file.uploaded)) throw Error();
        const result = file.remote ? await window.electronAPI.projectFiles.preview(file.remote)
          : await window.electronAPI.file.read({ conversationId: conversationId!, storageKey: file.target });
        if ('error' in result) {
          if (!signal.aborted) setFailed(String(result.error));
          return;
        }
        if (signal.aborted || result.data.byteLength > maxBytes) throw Error();
        data = result.data;
        if (media && !signal.aborted) {
          const fallback = file.name.toLowerCase().endsWith('.webm') ? 'video/webm' : '';
          const type = 'contentType' in result && typeof result.contentType === 'string' && result.contentType && result.contentType !== 'application/octet-stream' ? result.contentType : fallback;
          url = blob = URL.createObjectURL(new Blob([data], { type }));
        }
      }
      if (signal.aborted) return;
      if (media) {
        if (!url) throw Error();
        setContent(kind === 'video' ? <video controls preload="metadata" src={url} onError={() => setFailed(file.remote ? '此文件暂时无法预览' : failure)} />
          : <PreviewImage src={url} alt={file.name} />);
        return;
      }
      data ??= await readLocal(url!, signal);
      if (signal.aborted) return;
      if (kind === 'word') {
        setOfficeData(data);
        setContent(<WordPreview data={data} />);
      } else if (kind === 'sheet') {
        setOfficeData(data);
        setContent(<Suspense fallback={<Spin />}><SheetPreview data={data} onQuote={onQuote} /></Suspense>);
      } else if (kind === 'pdf') {
        setContent(<Suspense fallback={<Spin />}><PdfPages data={data} onQuote={onQuote} /></Suspense>);
      } else setContent(<SourceFile name={file.name} data={data} />);
    }
    void load().catch(() => { if (!signal.aborted) setFailed(file.remote ? '此文件暂时无法预览' : failure); });
    return () => { controller.abort(); if (blob) URL.revokeObjectURL(blob); };
  }, [kind, file, conversationId, onQuote, revision]);
  return <div className="file-preview">
    {external && <Alert type="warning" title={external === 'save' ? '其他窗口已更新文件，结束当前草稿后刷新预览。'
      : external === 'rename' ? '文件或上级目录已改名，请从新位置打开。' : '文件已删除，当前显示的是此前的预览。'} />}
    {smart.visible && <div className="smart-office">{smart.panel}</div>}
    {failed ? <Alert type="warning" title={failed} /> : content}
  </div>;
}
