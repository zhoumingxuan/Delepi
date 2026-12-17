import { useLayoutEffect, useRef } from 'react';

const panes = {
  sidebar: { label: '对话导航宽度', min: 210, max: 420 },
  inspector: { label: '详情栏宽度', min: 280, max: 740 },
  editor: { label: '编辑区宽度', min: 440, max: 1800 },
};

export function PaneDivider({ pane }: { pane: keyof typeof panes }) {
  const divider = useRef<HTMLDivElement>(null);
  const drag = useRef<{ start: number; width: number } | null>(null);
  const left = pane === 'sidebar';
  const variable = '--' + pane + '-width';
  const key = 'delepi.layout.' + pane;
  const { label, min, max } = panes[pane];

  useLayoutEffect(() => {
    const node = divider.current!;
    const panel = left ? node.previousElementSibling : node.nextElementSibling;
    if (!panel) return;
    try {
      const width = Number(localStorage.getItem(key));
      if (width >= min && width <= max) document.documentElement.style.setProperty(variable, width + 'px');
    } catch { /* 本机存储不可用时仅本次有效 */ }
    const observer = new ResizeObserver(() => {
      node.setAttribute('aria-valuenow', String(Math.round(panel.getBoundingClientRect().width)));
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [key, left, max, min, variable]);

  function apply(width?: number, persist = false) {
    const root = document.documentElement.style;
    const limit = Math.min(max, pane === 'editor' ? innerWidth - 500 : innerWidth * (left ? .3 : .5));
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
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} title="拖动调整宽度，双击恢复"
    onDoubleClick={() => apply(undefined, true)}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { start: e.clientX, width: Number(e.currentTarget.getAttribute('aria-valuenow')) };
    }}
    onPointerMove={e => {
      if (drag.current) apply(drag.current.width + (left ? 1 : -1) * (e.clientX - drag.current.start));
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onPointerUp={e => {
      if (drag.current) apply(drag.current.width + (left ? 1 : -1) * (e.clientX - drag.current.start), true);
      drag.current = null;
    }}
    onKeyDown={e => {
      if (e.key === 'Enter') apply(undefined, true);
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const move = (e.key === 'ArrowRight') === left ? 24 : -24;
        apply(Number(e.currentTarget.getAttribute('aria-valuenow')) + move, true);
      } else return;
      e.preventDefault();
    }} />;
}
