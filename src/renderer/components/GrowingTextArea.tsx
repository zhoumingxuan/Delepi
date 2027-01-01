import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type RefObject } from 'react';
import '../styles/growing-textarea.css';

type Props = Omit<ComponentPropsWithoutRef<'textarea'>, 'value' | 'defaultValue' | 'className' | 'style' | 'rows'> & {
  value: string;
  minRows: number;
  maxRows: number;
  ref?: RefObject<HTMLTextAreaElement | null>;
};

// 键入由浏览器处理。只在切换草稿、清空、恢复等外部更新时回写，保留选区和输入法状态。
export function GrowingTextArea({ ref, value, minRows, maxRows, ...props }: Props) {
  const local = useRef<HTMLTextAreaElement>(null);
  const field = ref ?? local;
  useLayoutEffect(() => {
    const node = field.current;
    if (node && node.value !== value) node.value = value;
  }, [field, value]);
  return <textarea {...props} ref={field} className="growing-textarea" rows={minRows}
    style={{
      minHeight: `calc(${minRows}lh + var(--field-inset))`,
      maxHeight: `calc(${maxRows}lh + var(--field-inset))`,
    }} />;
}
