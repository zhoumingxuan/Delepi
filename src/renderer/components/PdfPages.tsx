import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Spin } from 'antd';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';

GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;

export default function PdfPages({ data, onQuote }: { data: ArrayBuffer; onQuote?: (excerpt: string) => void }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let live = true;
    const task = getDocument({ data: data.slice(0), useSystemFonts: true });
    task.promise.then(doc => { if (live) setPdf(doc); }).catch(() => { if (live) setError(true); });
    return () => { live = false; void task.destroy(); };
  }, [data]);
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
  if (!pdf) return <Spin />;
  return <>
    <div className="preview-actions"><Button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
      <span>{page} / {pdf.numPages}</span>
      <Button disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}>下一页</Button>
      {onQuote && <Button type="link" onClick={() => onQuote(' 第 ' + page + ' 页')}>引用此页</Button>}
    </div>
    <canvas key={page} ref={canvas} />
  </>;
}
