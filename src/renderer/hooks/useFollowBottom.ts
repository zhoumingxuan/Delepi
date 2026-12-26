import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

// 只移动所属的滚动区，避免连带滚动外层工作区。立即定位，连续更新时没有动画中间态。
export function alignInList(target: Element | null, block: 'start' | 'end') {
  const options = { block, inline: 'nearest', behavior: 'instant', container: 'nearest' } as const;
  target?.scrollIntoView(options);
}

/** 末尾留白本身就是定位目标。浏览器负责判断可见性，无需估算卡片高度或滚动距离。 */
export function useFollowBottom(
  viewport: RefObject<HTMLDivElement | null>,
  following: RefObject<boolean>,
  onChange: (follow: boolean) => void,
) {
  const contentRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<Element | null>(null);
  const scrollToBottom = useCallback(() => {
    targetRef.current = null;
    alignInList(endRef.current, 'end');
  }, []);
  const scrollToItem = useCallback((item: Element) => {
    // 表单可能嵌在气泡列表的多层滚动容器内，定位时需要越过内层。
    targetRef.current = item;
    item.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
  }, []);

  // 观察器随列表挂载一次，回调必须使用最近一次提交的分页范围。
  const changeRef = useRef(onChange);
  useLayoutEffect(() => {
    changeRef.current = onChange;
  }, [onChange]);

  useLayoutEffect(() => {
    const el = viewport.current;
    const content = contentRef.current;
    const end = endRef.current;
    if (!el || !content || !end) return;

    // 任务卡分批展开、图片加载、侧栏和输入框改变布局时，在绘制前重新对齐末尾。
    const resize = new ResizeObserver(() => {
      if (!following.current) return;
      // 离屏气泡重新排版时，仍然以用户选中的问题为目标。
      const target = targetRef.current;
      if (target && content.contains(target)) scrollToItem(target);
      else scrollToBottom();
    });
    const visibility = new IntersectionObserver(entries => {
      const visible = entries[entries.length - 1].isIntersecting;
      if (el.checkVisibility()) changeRef.current(visible);
    }, { root: el });
    resize.observe(el);
    resize.observe(content);
    visibility.observe(end);
    return () => {
      resize.disconnect();
      visibility.disconnect();
    };
  }, [viewport, following, scrollToBottom, scrollToItem]);

  return { contentRef, endRef, scrollToBottom, scrollToItem };
}
