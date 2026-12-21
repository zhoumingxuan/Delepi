import { useLayoutEffect, useRef } from 'react';
import { paneSize, usePaneSide } from './DockLayout';

const panes = {
  sidebar: { label: '对话导航宽度', min: 210, max: 420 },
  inspector: { label: '详情栏宽度', min: 280, max: 740 },
  editor: { label: '编辑区宽度', min: 440, max: 1800 },
  terminal: { label: '终端宽度', min: 300, max: 1800 },
  uploads: { label: '上传队列宽度', min: 300, max: 1800 },
};

export function PaneDivider({ pane, side: override }: { pane: keyof typeof panes; side?: ReturnType<typeof usePaneSide> }) {
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<{ start: number; width: number } | null>(null);
  const preferred = usePaneSide(pane);
  const side = override ?? preferred;
  const vertical = side === 'top' || side === 'bottom';
  const before = side === 'left' || side === 'top';
  const { variable, key } = paneSize(pane, vertical);
  const { label, min, max } = vertical
    ? { label: panes[pane].label.replace('宽度', '高度'), min: pane === 'uploads' ? 90 : 200, max: 1800 } : panes[pane];
  const coordinate = vertical ? 'clientY' : 'clientX';
  const positive = vertical ? 'ArrowDown' : 'ArrowRight';
  const negative = vertical ? 'ArrowUp' : 'ArrowLeft';

  useLayoutEffect(() => {
    const node = divider.current!;
    const panel = pane === 'sidebar' ? node.previousElementSibling
      : node.nextElementSibling;
    if (!panel) return;
    try {
      const width = Number(localStorage.getItem(key));
      if (width >= min && width <= max) document.documentElement.style.setProperty(variable, width + 'px');
    } catch { /* 本机存储不可用时仅本次有效 */ }
    const observer = new ResizeObserver(() => {
      const rect = panel.getBoundingClientRect();
      node.setAttribute('aria-valuenow', String(Math.round(vertical ? rect.height : rect.width)));
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [key, pane, vertical, max, min, variable]);

  function apply(width?: number, persist = false) {
    const root = document.documentElement.style;
    const node = divider.current!;
    const frame = pane === 'uploads' ? node.closest('.upload-layout') : node.parentElement;
    const rect = frame!.getBoundingClientRect();
    const limit = Math.min(max, vertical ? (pane === 'editor' ? rect.height - 340 : rect.height * .5) :
      pane === 'editor' ? rect.width - 500 : pane === 'sidebar' ? innerWidth * .3 : rect.width * .5);
    const value = Math.round(Math.max(min, Math.min(limit, width ?? 0)));
    if (width === undefined) root.removeProperty(variable);
    else root.setProperty(variable, value + 'px');
    if (persist) {
      try {
        if (width === undefined) localStorage.removeItem(key);
        else localStorage.setItem(key, String(value));
      } catch { /* 不影响当前布局 */ }
    }
  }

  return <div className="pane-divider" ref={divider} role="separator" tabIndex={0} aria-label={label}
    aria-orientation={vertical ? 'horizontal' : 'vertical'} aria-valuemin={min} aria-valuemax={max} title="拖动调整大小，双击恢复"
    onDoubleClick={() => apply(undefined, true)}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { start: e[coordinate], width: Number(e.currentTarget.getAttribute('aria-valuenow')) };
    }}
    onPointerMove={e => {
      if (drag.current) apply(drag.current.width + (before ? 1 : -1) * (e[coordinate] - drag.current.start));
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onPointerUp={e => {
      if (drag.current) apply(drag.current.width + (before ? 1 : -1) * (e[coordinate] - drag.current.start), true);
      drag.current = null;
    }}
    onKeyDown={e => {
      if (e.key === 'Enter') apply(undefined, true);
      else if (e.key === positive || e.key === negative) {
        const move = (e.key === positive) === before ? 24 : -24;
        apply(Number(e.currentTarget.getAttribute('aria-valuenow')) + move, true);
      } else return;
      e.preventDefault();
    }} />;
}
