import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, ConfigProvider, message } from 'antd';
import { showPanel } from './WorkspaceViews';
import { applyDocumentTheme, useAppearance } from './Appearance';
import { ExportOutlined, ImportOutlined, HolderOutlined, MinusOutlined } from '@ant-design/icons';

const PanelDocument = createContext(document);
export const usePanelDocument = () => useContext(PanelDocument);

export function separateWindow(title: string, editor = false) {
  const name = 'delepi-panel-' + (editor ? 'editor-' : '') + crypto.randomUUID();
  const popup = window.open('about:blank', name, 'popup,width=940,height=640');
  if (!popup) {
    void message.error('无法打开独立窗口');
    return;
  }
  popup.name = name;
  popup.document.title = title + ' · Delepi';
  popup.document.documentElement.lang = 'zh-CN';
  return popup;
}

// 只在当前宿主发起拖动期间接收回拖，不能让文件上传或其他应用的拖动误触发。
export function dragBack(e: React.DragEvent, move: () => void, label = '放回主窗口') {
  const type = 'application/x-delepi-return';
  const token = crypto.randomUUID();
  const target = e.currentTarget;
  const popup = target.ownerDocument.defaultView!;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData(type, token);
  const tip = document.createElement('div');
  tip.className = 'editor-return';
  tip.textContent = '松开以' + label;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  function end() {
    controller.abort();
    tip.remove();
  }
  function hover(event: DragEvent) {
    if (!event.dataTransfer?.types.includes(type)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    if (!tip.isConnected) document.body.append(tip);
  }
  window.addEventListener('dragover', hover, options);
  window.addEventListener('dragleave', event => { if (!event.relatedTarget) tip.remove(); }, options);
  window.addEventListener('drop', event => {
    if (event.dataTransfer?.getData(type) !== token) return;
    hover(event);
    end();
    move();
    window.focus();
  }, options);
  popup.addEventListener('dragend', end, options);
  popup.addEventListener('pagehide', end, options);
}

export function WindowButton({ popup, label, move, editor, returnLabel = '放回主窗口' }: {
  editor?: boolean; returnLabel?: string;
  popup?: Window; label: string; move: (popup?: Window) => void;
}) {
  const action = popup ? returnLabel : '分离为独立窗口';
  return <>
    {popup && <>
      <button type="button" className="window-grip" aria-label="拖回主窗口" title="拖回主窗口" draggable
        onDragStart={e => dragBack(e, () => move(), returnLabel)} onClick={() => move()}><HolderOutlined /></button>
      <Button type="text" size="small" aria-label="隐藏独立窗口" title="隐藏独立窗口，可从主窗口的视图菜单找回"
        icon={<MinusOutlined />} onClick={() => showPanel(popup, false)} />
    </>}
    <Button type="text" size="small" title={action} aria-label={action}
    icon={popup ? <ImportOutlined /> : <ExportOutlined />} onClick={() => {
      if (popup) move();
      else {
        const next = separateWindow(label, editor);
        if (next) move(next);
      }
    }} /></>;
}

// 保持 Portal 容器不变，只移动它所在的文档，避免切换窗口时重新挂载编辑器和终端。
export function PanelWindow({ popup, children, onWindowClose, onBeforeClose }: {
  popup?: Window; children: ReactNode; onWindowClose: () => void; onBeforeClose?: () => void;
}) {
  const { theme } = useAppearance();
  useLayoutEffect(() => {
    if (popup && !popup.closed) applyDocumentTheme(popup.document, theme);
  }, [popup, theme]);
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
      // 交换两个编辑区时先移除旧宿主，本次提交结束后再判断原窗口是否仍被使用。
      queueMicrotask(() => {
        if (popup.closed || doc.body.querySelector('.panel-host')) return;
        styles.disconnect();
        sharedStyles.delete(popup);
        popup.close();
      });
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
