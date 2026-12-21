import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, CopyOutlined } from '@ant-design/icons';
import { copyText } from '../lib/workspace-files';
import { diffLines, patchFiles } from '../lib/diff-lines';
import { DiffFileNav } from './DiffFileNav';
import '../styles/diff-view.css';

type Props = {
  patch: string;
  full?: boolean;
  leftLabel?: string;
  rightLabel?: string;
};

// Chromium 有单个滚动区域的高度上限。空行很多时，按比例映射滚动位置，仍可到达末行。
const maxHeight = 16_000_000;
const overscan = 10;

// 用有序行号找当前可见的更改，滚动时不扫描整份补丁。
function changeAt(changes: number[], row: number) {
  let low = 0, high = changes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changes[mid] <= row) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}

export const DiffView = memo(function DiffView(props: Props) {
  // Git 已按单文件读取。独立补丁保留原文，只为当前文件构造行索引。
  const { patch, full } = props;
  const files = useMemo(() => full ? [] : patchFiles(patch), [patch, full]);
  const paths = useMemo(() => files.map(file => file.name), [files]);
  const [selected, select] = useState(0);
  if (!files.length) return <DiffContent {...props} />;
  const index = Math.min(selected, files.length - 1);
  const file = files[index];
  return <DiffContent key={index} patch={patch.slice(file.start, file.end)} original={patch}
    navigation={<DiffFileNav paths={paths} index={index} select={select} />} />;
});

function DiffContent({ patch, full = false, leftLabel = '原版本', rightLabel = '当前版本', original, navigation }: Props & {
  original?: string; navigation?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const leftPane = useRef<HTMLDivElement>(null);
  const rightPane = useRef<HTMLDivElement>(null);
  const previous = useRef(patch);
  const synced = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ height: 0, line: 22, narrow: false, gutter: 0 });
  const [top, setTop] = useState(0);
  const [current, setCurrent] = useState(0);
  const [compact, setCompact] = useState(true);
  const requested = useRef<number | undefined>(undefined);
  const split = full && !size.narrow;
  const model = useMemo(() => diffLines(patch, full, split, compact), [patch, full, split, compact]);
  const { lines, left, right, before, after, count, additions, removals, changes } = model;
  // Windows 非覆盖式滚动条会占用正文高度，末行需要留出对应的空间。
  const height = Math.min(maxHeight, count * size.line + size.gutter);
  const available = Math.max(0, size.height - size.gutter);
  const scale = height === maxHeight ? (count * size.line - available) / (height - size.height) : 1;
  const start = Math.max(0, Math.floor(top / size.line) - overscan);
  const stop = Math.min(count, Math.ceil((top + size.height) / size.line) + overscan);
  const position = (index: number) => Math.max(0, (changes[index] ?? 0) - Math.floor(available / size.line / 3)) * size.line / scale;

  useLayoutEffect(() => {
    const node = scroller.current!;
    const measure = () => {
      const css = getComputedStyle(node);
      const line = parseFloat(css.lineHeight);
      const narrow = node.clientWidth < 42 * parseFloat(css.fontSize);
      const height = node.clientHeight;
      const gutter = Math.max(node.offsetWidth - node.clientWidth, ...panes.map(pane => pane.offsetHeight - pane.clientHeight));
      setSize(old => old.height === height && old.narrow === narrow && old.line === line && old.gutter === gutter
        ? old : { height, narrow, line, gutter });
    };
    const panes = [...node.querySelectorAll<HTMLElement>('.diff-pane')];
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const pane of panes) observer.observe(pane);
    return () => observer.disconnect();
  }, [split]);

  function moveTo(index: number) {
    const node = scroller.current!;
    setCurrent(index);
    node.scrollTop = position(index);
    requested.current = node.scrollTop;
  }

  useLayoutEffect(() => {
    if (!size.height) return;
    const root = scroller.current!;
    const update = () => {
      const y = Math.max(0, Math.min(root.scrollTop, height - size.height));
      setTop(y * scale);
      if (!changes.length || requested.current === root.scrollTop) return;
      requested.current = undefined;
      const index = y <= 0 ? 0 : y >= height - size.height - 1 ? changes.length - 1 :
        changeAt(changes, (y * scale + available / 3) / size.line);
      setCurrent(index);
    };
    update();
    root.addEventListener('scroll', update, { passive: true });
    return () => root.removeEventListener('scroll', update);
  }, [model, size, height, scale]);

  useLayoutEffect(() => {
    if (!size.height) return;
    const changed = previous.current !== patch;
    previous.current = patch;
    if (changed || (compact && !current)) {
      scroller.current!.scrollTop = 0;
      setCurrent(0);
      setTop(0);
    } else moveTo(current);
    if (leftPane.current) leftPane.current.scrollLeft = 0;
    if (rightPane.current) rightPane.current.scrollLeft = 0;
  }, [model, !!size.height, size.line]);

  function jump(direction: number) {
    moveTo((current + changes.length + direction) % changes.length);
  }

  function pane(side: 'left' | 'right' | 'both') {
    const first = side !== 'right';
    const rows = [];
    for (let i = start; i < stop; i++) {
      const meta = !left[i] && !right[i];
      const number = first ? left[i] : right[i];
      const source = meta || (first && left[i]) ? before[i] : after[i];
      const line = lines[source];
      const empty = split && !meta && !number;
      const kind = meta ? 'diff-meta' : empty ? 'diff-gap' : line[0] === '+' ? 'diff-add' : line[0] === '-' ? 'diff-remove' : '';
      const active = changes[current] === i;
      rows.push(<div key={i} className={'diff-line ' + kind} data-current={active || undefined}>
        <span className="diff-gutter" aria-hidden="true">
          {first && <span>{left[i] || ''}</span>}
          {side !== 'left' && <span>{right[i] || ''}</span>}
        </span>
        {!empty && (split && !meta ? line.slice(1) : line)}
        {full && !empty && !meta && lines[source + 1]?.startsWith('\\ ') &&
          <small className="diff-eof">末尾无换行</small>}
      </div>);
    }
    return <div className="diff-pane" key={side} ref={first ? leftPane : rightPane}
      onScroll={event => {
        // 两侧最长行可能不同，较短一侧滚到尽头后不能反过来把另一侧拉回。
        if (synced.current === event.currentTarget) { synced.current = null; return; }
        const other = first ? rightPane.current : leftPane.current;
        if (other) {
          const x = Math.min(event.currentTarget.scrollLeft, other.scrollWidth - other.clientWidth);
          if (other.scrollLeft !== x) {
            synced.current = other;
            other.scrollLeft = x;
          }
        }
      }}>
      <div className="diff-lines" style={{ top: start * size.line - top }}>{rows}</div>
    </div>;
  }

  const copyLabel = original ? '复制完整补丁' : '复制补丁';
  return <section className="diff-view" data-full={full} data-split={split} aria-label="文件差异"
    style={{ '--diff-digits': Math.max(2, model.digits) + 'ch', '--diff-height': height + 'px',
      '--diff-gutter': size.gutter + 'px' } as CSSProperties}>
    {navigation}
    <div className="diff-toolbar">
      {!navigation && <strong>{full ? '文件对比' : '代码差异'}</strong>}
      <span className="diff-counts"><b title="新增行数">+{additions}</b><b title="删除行数">−{removals}</b></span>
      {model.foldable && <Button size="small" type="text" onClick={() => setCompact(!compact)}>
        {compact ? (full ? '显示全文' : navigation ? '显示原始差异' : '完整补丁') : '只看差异'}
      </Button>}
      {!!changes.length && <div className="diff-nav">
        <span aria-live="polite" aria-label={'第 ' + (current + 1) + ' 处，共 ' + changes.length + ' 处更改'}>
          {current + 1} / {changes.length}
        </span>
        <Button size="small" type="text" title="上一处更改" aria-label="上一处更改" icon={<ArrowUpOutlined />} onClick={() => jump(-1)} />
        <Button size="small" type="text" title="下一处更改" aria-label="下一处更改" icon={<ArrowDownOutlined />} onClick={() => jump(1)} />
      </div>}
      <Button size="small" type="text" title={copyLabel} aria-label={copyLabel} icon={<CopyOutlined />}
        onClick={() => copyText(original ?? patch)}><span className="diff-copy">{copyLabel}</span></Button>
    </div>
    {full && <div className="diff-labels">
      <span title={leftLabel}>{leftLabel}</span><span title={rightLabel}>{rightLabel}</span>
    </div>}
    <div className="diff-scroll" ref={scroller} tabIndex={0} aria-label="文件差异内容">
      <div className="diff-window">{split ? [pane('left'), pane('right')] : pane('both')}</div>
      <div className="diff-rest" />
    </div>
  </section>;
}
