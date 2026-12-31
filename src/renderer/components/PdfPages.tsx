import { useEffect, useRef, useState } from 'react';
import { Alert, Button, ConfigProvider, theme } from 'antd';
import { FileLoading } from './FileControls';
import type { BinarySource } from '../lib/open-binary';
import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';

GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;

export default function PdfPages({ source, onQuote }: { source: BinarySource; onQuote?: (excerpt: string) => void }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let live = true;
    const { data, size } = source;
    const range = new PDFDataRangeTransport(size, new Uint8Array(data.slice(0)), true);
    range.requestDataRange = (begin, end) => {
      void source.read(begin, end).then(chunk => {
        if (live) range.onDataRange(begin, new Uint8Array(chunk));
      }).catch(() => {
        if (live) { setError(true); void task.destroy(); }
      });
    };
    const task = getDocument(size === data.byteLength ? { data: range.initialData!, useSystemFonts: true }
      : { range, rangeChunkSize: data.byteLength, disableStream: true, disableAutoFetch: true, useSystemFonts: true });
    task.promise.then(doc => { if (live) setPdf(doc); }).catch(() => { if (live) setError(true); });
    return () => { live = false; void task.destroy(); };
  }, [source]);
  useEffect(() => {
    if (!pdf) return;
    let live = true;
    let task: RenderTask | undefined;
    pdf.getPage(page).then(p => {
      const node = canvas.current;
      if (!live || !node) return;
      const original = p.getViewport({ scale: 1 });
      const scale = Math.min(2, 2200 / Math.max(original.width, original.height));
      const viewport = p.getViewport({ scale });
      node.width = viewport.width;
      node.height = viewport.height;
      task = p.render({ canvas: node, viewport });
      return task.promise;
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; task?.cancel(); };
  }, [pdf, page]);

  if (error) return <Alert type="warning" title="此 PDF 无法预览，请打开原文件" />;
  if (!pdf) return <FileLoading label="正在载入 PDF…" />;
  return <ConfigProvider theme={{ inherit: false, algorithm: theme.defaultAlgorithm }}>
    <div className="preview-actions"><Button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
      <span>{page} / {pdf.numPages}</span>
      <Button disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}>下一页</Button>
      {onQuote && <Button type="link" onClick={() => onQuote(' 第 ' + page + ' 页')}>引用此页</Button>}
    </div>
    <canvas key={page} ref={canvas} />
  </ConfigProvider>;
}
