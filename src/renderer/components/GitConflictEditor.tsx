import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Drawer, Flex, Modal, Spin } from 'antd';
import { CheckOutlined, DownOutlined, MergeOutlined, UndoOutlined, UpOutlined } from '@ant-design/icons';
import { minimalSetup } from 'codemirror';
import { undo, undoDepth } from '@codemirror/commands';
import { Decoration, EditorView, lineNumbers, highlightActiveLine, MatchDecorator, ViewPlugin } from '@codemirror/view';
import type { GitConflict, GitExpected, GitResolution, VersionSource } from '@shared/project-files';
import { scanConflicts } from '@shared/git-conflicts';
import { EditingFiles } from '../lib/editing-files';
import { usePaneSide } from './DockLayout';
import '../styles/git-conflict.css';

type Props = {
  target: VersionSource['target']; folder: string; path: string; expected: GitExpected;
  busy: boolean; setBusy: (value: boolean) => void; close: (saved: boolean) => void;
};

// 只为视口中的标记着色。Git 恢复未提交内容时，传入侧是原来的本地修改。
const markers = new MatchDecorator({
  regexp: /^(<{7,}|>{7,}|\|{7,}|={7,}).*$/g,
  decoration: match => Decoration.mark({ class: 'merge-marker ' +
    (match[1][0] === '<' ? 'merge-current' : match[1][0] === '>' ? 'merge-incoming' : '') }),
});
const markerColors = ViewPlugin.define(view => ({
  decorations: markers.createDeco(view),
  update(update) { this.decorations = markers.updateDeco(update, this.decorations); },
}), { decorations: plugin => plugin.decorations });

function ConflictSide({ incoming, value, accept, restored }: { incoming?: boolean; value: string; accept: () => void; restored: boolean }) {
  const name = incoming ? '传入更改' : '当前更改';
  return <section className="merge-side" data-incoming={!!incoming} aria-label={name}>
    <div className="merge-tools">
      <strong>{name}</strong>
      {restored && <span>{incoming ? '本地修改' : '合并后版本'}</span>}
      <Button type="link" size="small" icon={<CheckOutlined />} onClick={accept}>{'接受' + name}</Button>
    </div>
    <pre tabIndex={0}>{value || <em>此处无内容</em>}</pre>
  </section>;
}

function MergeText({ initial, busy, save, dirty }: {
  initial: string; busy: boolean; save: (text: string) => void; dirty: (value: boolean) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const [text, setText] = useState(initial);
  const [cursor, setCursor] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const { blocks, incomplete } = useMemo(() => scanConflicts(text), [text]);
  const restored = useMemo(() => /^<{7,} Updated upstream$/m.test(initial) && /^>{7,} Stashed changes$/m.test(initial), [initial]);
  const first = useRef(blocks[0]?.from);
  const index = Math.min(cursor, blocks.length - 1);
  const block = blocks[index];
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!, doc: initial,
      extensions: [minimalSetup, lineNumbers(), highlightActiveLine(), markerColors,
        EditorView.contentAttributes.of({ 'aria-label': '合并结果', spellcheck: 'false' }),
        EditorView.updateListener.of(update => {
          if (!update.docChanged) return;
          const next = update.state.doc.toString();
          setText(next);
          setCanUndo(undoDepth(update.state) > 0);
          dirty(next !== initial);
        })],
    });
    editor.current = view;
    return () => { view.destroy(); editor.current = null; };
  }, [initial, dirty]);
  function locate(from: number) {
    editor.current?.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: 'center' }) });
  }
  useEffect(() => {
    if (first.current !== undefined) locate(first.current);
  }, [initial]);
  function jump(to: number) {
    const next = (to + blocks.length) % blocks.length;
    setCursor(next);
    locate(blocks[next].from);
  }
  function accept(insert: string) {
    const view = editor.current;
    if (!view || busy || !block) return;
    const { from, to } = block;
    const next = blocks[index + 1];
    const anchor = next ? next.from - (to - from) + insert.length : blocks[index - 1]?.from ?? from;
    view.dispatch({
      changes: { from, to, insert }, selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }), userEvent: 'input.merge',
    });
    setCursor(next ? index : Math.max(0, index - 1));
  }
  return <div className="merge-text" inert={busy}>
    {block && <>
      <div className="merge-tools">
        <strong>冲突 {index + 1} / {blocks.length}</strong>
        <Button size="small" type="text" title="上一处冲突" aria-label="上一处冲突" disabled={blocks.length < 2} icon={<UpOutlined />} onClick={() => jump(index - 1)} />
        <Button size="small" type="text" title="下一处冲突" aria-label="下一处冲突" disabled={blocks.length < 2} icon={<DownOutlined />} onClick={() => jump(index + 1)} />
        <Button size="small" type="link" title="先保留当前更改，再追加传入更改" onClick={() => accept(block.current + block.incoming)}>保留双方</Button>
      </div>
      <div className="merge-sides" key={block.from + ':' + blocks.length}>
        <ConflictSide value={block.incoming} incoming restored={restored} accept={() => accept(block.incoming)} />
        <ConflictSide value={block.current} restored={restored} accept={() => accept(block.current)} />
      </div>
    </>}
    <div className="merge-tools">
      <strong>合并结果</strong>
      <Button type="text" size="small" icon={<UndoOutlined />} disabled={!canUndo} onClick={() => editor.current && undo(editor.current)}>撤销</Button>
      <span role="status">{incomplete ? '冲突标记不完整，请手动修正' : blocks.length ? '剩余 ' + blocks.length + ' 处冲突' : '已无冲突标记'}</span>
      <Button type="primary" size="small" loading={busy} disabled={!!blocks.length || incomplete} onClick={() => save(text)}>保存并暂存</Button>
    </div>
    <div ref={host} className="merge-result" />
  </div>;
}

export function GitConflictEditor({ target, folder, path, expected, busy, setBusy, close }: Props) {
  const { modal } = App.useApp();
  const editors = useContext(EditingFiles);
  const sidebar = usePaneSide('sidebar');
  const [data, setData] = useState<GitConflict>();
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    let active = true;
    window.electronAPI.projectFiles.git({ action: 'conflict', target, folder, path, expected }).then(result => {
      if (!active) return;
      if ('conflict' in result) setData(result.conflict);
      else setError('error' in result ? result.error : '无法读取冲突文件');
    }, () => { if (active) setError('无法读取冲突文件，请重新打开'); });
    return () => { active = false; };
  }, [target, folder, path, expected]);

  async function dismiss() {
    if (busy) return;
    if (dirty && !await modal.confirm({
      title: '放弃未保存的合并结果？', okText: '放弃', cancelText: '继续编辑',
      okButtonProps: { danger: true }, autoFocusButton: 'cancel',
    })) return;
    close(false);
  }
  async function apply(choice: GitResolution, text?: string) {
    if (!data || busy) return;
    if (choice === 'current' || choice === 'incoming') {
      const keep = data[choice];
      const side = choice === 'current' ? '当前' : '传入';
      if (!await modal.confirm({
        title: keep ? '使用' + side + '版本并暂存？' : '删除文件并暂存？',
        content: <div className="merge-confirm">{path}<br />{keep ? '将替换整个文件，工作区内的修改会丢失。' : '该文件将从工作区删除。'}</div>,
        okText: '确定', cancelText: '取消', okButtonProps: { danger: !keep }, autoFocusButton: 'cancel',
      })) return;
    }
    if (editors.inUse(target, folder ? folder + '/' + path : path)) {
      setError('请先关闭编辑器中打开的同名文件，再保存合并结果');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await window.electronAPI.projectFiles.git({
        action: 'resolve', target, folder, path, expected, version: data.version, choice, text,
      });
      if ('done' in result) {
        close(true);
      } else setError('error' in result ? result.error : '未能暂存合并结果');
    } catch { setError('保存失败，请检查仓库和连接'); }
    finally { setBusy(false); }
  }

  if (!data && !error) return <Spin fullscreen delay={200} />;
  const title = <div className="version-heading"><MergeOutlined />解决合并冲突<span title={path}>{path}</span></div>;
  const choices = <>
    {error && <Alert type="error" showIcon title={error} />}
    {data && (data.text === undefined || !data.current || !data.incoming) && <div className="merge-whole">
      {data.current !== data.incoming && <strong>{data.current ? '传入版本已删除此文件' : '当前版本已删除此文件'}</strong>}
      {data.notice && <div>{data.notice}</div>}
      <Flex gap="small" wrap justify="end">
        {(['current', 'incoming'] as const).map(choice => {
          const side = choice === 'current' ? '当前' : '传入';
          return <Button key={choice} danger={!data[choice]} disabled={busy} title={side + '版本' + (data[choice] ? '' : '已删除此文件')}
            onClick={() => apply(choice)}>{data[choice] ? '使用' + side + '版本' : '接受删除'}</Button>;
        })}
      </Flex>
    </div>}
  </>;
  if (data?.text === undefined) return <Modal open centered title={title} footer={null} onCancel={dismiss} closable={!busy}>
    {choices}
  </Modal>;
  return <Drawer open className="git-conflict-editor" placement={sidebar === 'right' ? 'left' : 'right'}
    size="min(100vw, max(76vw, 48rem))" onClose={dismiss} closable={{ placement: 'end', disabled: busy }} title={title}>
    {choices}
    <MergeText initial={data.text} busy={busy} dirty={setDirty}
      save={text => apply(text === data.text ? 'working' : 'result', text)} />
  </Drawer>;
}
