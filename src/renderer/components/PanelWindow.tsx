import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, ConfigProvider, message } from 'antd';
import { ExportOutlined, ImportOutlined } from '@ant-design/icons';

const PanelDocument = createContext(document);
export const usePanelDocument = () => useContext(PanelDocument);

export function separateWindow(title: string, editor = false) {
  const popup = window.open('about:blank', 'delepi-panel-' + (editor ? 'editor-' : '') + crypto.randomUUID(), 'popup,width=940,height=640');
  if (!popup) {
    void message.error('无法打开独立窗口');
    return;
  }
  popup.document.title = title + ' · Delepi';
  popup.document.documentElement.lang = 'zh-CN';
  return popup;
}

export function WindowButton({ popup, label, move, editor }: {
  editor?: boolean;
  popup?: Window; label: string; move: (popup?: Window) => void;
}) {
  const action = popup ? '放回主窗口' : '分离为独立窗口';
  return <Button type="text" size="small" title={action} aria-label={action}
    icon={popup ? <ImportOutlined /> : <ExportOutlined />} onClick={() => {
      if (popup) move();
      else {
        const next = separateWindow(label, editor);
        if (next) move(next);
      }
    }} />;
}

// 保持 Portal 容器不变，只移动它所在的文档，避免切换窗口时重新挂载编辑器和终端。
export function PanelWindow({ popup, children, onWindowClose, onBeforeClose }: {
  popup?: Window; children: ReactNode; onWindowClose: () => void; onBeforeClose?: () => void;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [container, setContainer] = useState(document);
  const [host] = useState(() => {
    const node = document.createElement('div');
    node.className = 'panel-host';
    node.style.display = 'contents';
    return node;
  });
  const close = useRef(onWindowClose);
  close.current = onWindowClose;
  const confirm = useRef(onBeforeClose);
  confirm.current = onBeforeClose;
  useLayoutEffect(() => {
    if (!popup) {
      anchor.current!.before(host);
      setContainer(document);
      return () => host.remove();
    }
    if (popup.closed) { close.current(); return; }
    const doc = popup.document;
    let styles = sharedStyles.get(popup);
    if (!styles) {
      styles = observeStyles(doc);
      sharedStyles.set(popup, styles);
    }
    doc.body.style.margin = '0';
    doc.body.className = 'panel-window';
    doc.body.append(host);
    setContainer(doc);
    const closed = () => close.current();
    function beforeClose(event: BeforeUnloadEvent) {
      if (!confirm.current || event.defaultPrevented) return;
      event.preventDefault();
      event.returnValue = true;
      confirm.current();
    }
    popup.addEventListener('beforeunload', beforeClose);
    popup.addEventListener('pagehide', closed, { once: true });
    return () => {
      popup.removeEventListener('beforeunload', beforeClose);
      popup.removeEventListener('pagehide', closed);
      host.remove();
      if (!doc.body.querySelector('.panel-host')) {
        styles.disconnect();
        sharedStyles.delete(popup);
        if (!popup.closed) popup.close();
      }
    };
  }, [host, popup]);
  return <><span hidden ref={anchor} />{createPortal(
    <ConfigProvider getPopupContainer={trigger => (trigger?.ownerDocument ?? host.ownerDocument).body}>
      <PanelDocument.Provider value={container}>{children}</PanelDocument.Provider>
    </ConfigProvider>, host,
  )}</>;
}

const sharedStyles = new WeakMap<Window, MutationObserver>();
function observeStyles(doc: Document) {
  const styles = new Map<Element, Node>();
  function syncStyles() {
    for (const [source, copy] of styles) {
      if (!source.isConnected) { copy.parentNode?.removeChild(copy); styles.delete(source); }
    }
    for (const source of document.head.querySelectorAll('style,link[rel=stylesheet]')) {
      if (styles.has(source)) continue;
      const copy = source.cloneNode(true);
      if (source instanceof HTMLLinkElement) (copy as HTMLLinkElement).href = source.href;
      doc.head.append(copy);
      styles.set(source, copy);
    }
  }
  syncStyles();
  const observer = new MutationObserver(syncStyles);
  observer.observe(document.head, { childList: true });
  return observer;
}
