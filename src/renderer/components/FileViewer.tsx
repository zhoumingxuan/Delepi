import { createContext, lazy, Suspense, useCallback, useLayoutEffect, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { App, Button, Modal, Spin } from 'antd';
import { fileKind, openLocal, type LocalFile } from '../lib/workspace-files';

const FilePreview = lazy(() => import('./FilePreview'));
const Viewer = createContext<(file: LocalFile) => void>(file => void openLocal(file.target));
export const useFileViewer = () => useContext(Viewer);

function QuoteSelection({ onQuote }: { onQuote: (value: string) => void }) {
  const [text, setText] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const update = () => {
      const selection = window.getSelection();
      const viewer = button.current?.closest('.file-viewer');
      const container = selection?.anchorNode?.parentElement?.closest('[data-quotable]');
      if (!selection?.focusNode || !container || !viewer?.contains(container) || !container.contains(selection.focusNode)) {
        setText('');
        return;
      }
      setText(selection.toString().replace(/^\n+|\n+$/g, ''));
    };
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, []);
  const large = text.length > 8000;
  return <Button size="small" ref={button} type="primary" disabled={!text.trim() || large}
    title={large ? '每次最多引用 8000 个字符' : '选中原文，将文件名和选段放入当前草稿'}
    onMouseDown={event => event.preventDefault()}
    onClick={() => onQuote('\n' + text.split('\n').map(line => '> ' + line).join('\n'))}>
    {large ? '选段过长' : '引用选段'}
  </Button>;
}

interface Props {
  children: ReactNode;
  conversationId: string | null;
  onQuote: (file: LocalFile, excerpt: string) => void;
}

export function FileViewer({ children, conversationId, onQuote }: Props) {
  const { message } = App.useApp();
  const [active, setActive] = useState<LocalFile | null>(null);
  useLayoutEffect(() => setActive(null), [conversationId]);
  const latestQuote = useRef(onQuote);
  useLayoutEffect(() => { latestQuote.current = onQuote; }, [onQuote]);
  const quote = useCallback((value: string) => {
    if (!active) return;
    latestQuote.current(active, value);
    setActive(null);
  }, [active]);
  const open = useCallback((file: LocalFile) => {
    if (fileKind(file.name) === 'other') return void openLocal(file.target);
    if (file.size && file.size > 32 * 1024 * 1024) {
      message.info('文件较大，将使用系统应用打开');
      return void openLocal(file.target);
    }
    setActive(file);
  }, [message]);
  return <Viewer.Provider value={open}>
    {children}
    {active && <Modal open centered width={fileKind(active.name) === 'word' ? 'min(1240px, 94vw)' : 'min(1080px, 92vw)'}
      className="file-viewer" onCancel={() => setActive(null)}
      title={<div className="viewer-title"><span title={active.name}>{active.name}</span>
        {['code','word'].includes(fileKind(active.name)) && <QuoteSelection onQuote={quote} />}
        <Button size="small" onClick={() => openLocal(active.target)}>打开原文件</Button></div>} footer={null}>
      <Suspense fallback={<Spin />}><FilePreview file={active} onQuote={quote} conversationId={conversationId} /></Suspense>
    </Modal>}
  </Viewer.Provider>;
}
