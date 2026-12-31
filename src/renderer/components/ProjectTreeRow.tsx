import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { App, Button, Dropdown, Input, Modal, type InputRef, type MenuProps } from 'antd';
import { BranchesOutlined, CheckOutlined, CloseOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, EyeOutlined, FileAddOutlined, FolderAddOutlined, MessageOutlined, MoreOutlined, SearchOutlined, SaveOutlined, UploadOutlined, SnippetsOutlined } from '@ant-design/icons';
import type { TreeAction, VersionSource } from '@shared/project-files';
import { EditingFiles } from '../lib/editing-files';

export const TreeContext = createContext<{
  target: VersionSource['target']; refresh: (parent: string, removed?: string, deletedName?: string) => void; actions?: HTMLElement | null;
  history: (relative: string) => void;
  repository: (relative: string) => void;
  find?: (relative: string) => void;
  upload?: (relative: string, files?: File[]) => void;
  download?: (relative: string) => Promise<void>;
}>({
  target: '', refresh: () => {}, history: () => {}, repository: () => {},
});

const labels = { newFile: '新建文件', newFolder: '新建文件夹', rename: '重命名', delete: '删除' };

export function ProjectTreeRow({ relative, directory, className, expand, children, link, onPreview, onQuote }: {
  onPreview?: () => void;
  onQuote?: () => void;
  relative: string; directory: boolean; className: string; expand?: () => void; children: ReactNode; link?: boolean;
}) {
  const { target, refresh, actions, history, repository, find, upload, download } = useContext(TreeContext);
  const { message } = App.useApp();
  const editors = useContext(EditingFiles);
  const [action, setAction] = useState<TreeAction>();
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [context, setContext] = useState(false);
  const input = useRef<InputRef>(null);
  const row = useRef<HTMLDivElement>(null);
  const name = relative.split('/').at(-1) ?? '';
  const root = !relative;
  const remote = typeof target !== 'string';
  const editable = !link && !relative.split('/').some(part => part.toLowerCase() === '.git');
  const base = remote ? target.directory || '~' : target;
  const path = (base.replace(/[\\/]$/, '') + '/' + relative).replaceAll('/', !remote && base.includes('\\') ? '\\' : '/');
  const inUse = useSyncExternalStore(editors.subscribe, () => editors.inUse(target, relative, directory));

  useLayoutEffect(() => {
    if (!action || action === 'delete') return;
    const field = input.current;
    field?.focus();
    const end = !directory && name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length;
    field?.setSelectionRange(0, end);
  }, [action, directory, name]);

  function start(next: TreeAction) {
    setContext(false);
    if (!editable || pending || ((next === 'delete' || next === 'rename') && (root || inUse))) return;
    setValue(next === 'rename' ? name : '');
    setError('');
    setAction(next);
  }
  function cancel() {
    setAction(undefined);
    row.current?.querySelector('button')?.focus();
  }
  async function submit() {
    if (!action || pending || (action !== 'delete' && !value.trim())) return;
    if (action === 'rename' && value === name) return cancel();
    if (inUse && (action === 'delete' || action === 'rename')) return setError('请先关闭相关编辑器');
    setPending(true);
    try {
      const result = await window.electronAPI.projectFiles.modify({
        target, relative, directory, action, ...(action === 'delete' ? {} : { name: value }),
      });
      if ('error' in result) return setError(result.error);
      if (action === 'newFile' || action === 'newFolder') {
        refresh(relative);
        expand?.();
      } else {
        refresh(relative.split('/').slice(0, -1).join('/'), relative, remote && action === 'delete' ? name : undefined);
      }
      setAction(undefined);
    } catch { setError('无法更新目录，请刷新后核对'); }
    finally { setPending(false); }
  }

  async function saveAs() {
    if (pending) return;
    setPending(true);
    try {
      if (download) return await download(relative);
      const result = await window.electronAPI.projectFiles.saveAs({ target, relative });
      if (!result) return;
      if ('error' in result) message.error(result.error);
      else message.success('已保存到本机');
    } catch (error) {
      message.error(download ? (error instanceof Error ? error.message : '无法开始下载，请重试') : '另存为失败，请重试');
    }
    finally { setPending(false); }
  }

  const items: MenuProps['items'] = [];
  if (onQuote) items.push({ key: 'quote', label: '引用到对话', icon: <MessageOutlined /> });
  if (editable) {
    if (onPreview) items.push({ key: 'preview', label: '预览', icon: <EyeOutlined /> });
    if (directory) items.push(
      { key: 'newFile', label: labels.newFile, icon: <FileAddOutlined /> },
      { key: 'newFolder', label: labels.newFolder, icon: <FolderAddOutlined /> },
      ...(upload ? [
        { key: 'upload', label: '上传文件…', icon: <UploadOutlined /> },
        { key: 'paste', label: '粘贴文件', icon: <SnippetsOutlined /> },
      ] : []),
      { key: 'find', label: '在文件夹中查找', icon: <SearchOutlined /> },
      { key: 'repository', label: '查看 Git 仓库', icon: <BranchesOutlined /> },
    );
    else items.push(
      { key: 'saveAs', label: remote ? '下载…' : '另存为…', icon: remote ? <DownloadOutlined /> : <SaveOutlined />, disabled: pending },
      { key: 'history', label: '版本记录', icon: <BranchesOutlined /> },
    );
    if (!root) items.push(
      { key: 'rename', label: labels.rename, icon: <EditOutlined />, extra: 'F2', disabled: inUse },
      { key: 'delete', label: labels.delete, icon: <DeleteOutlined />, danger: true, disabled: inUse },
    );
  }
  const menu: MenuProps = {
    items,
    onClick: ({ key }) => {
      setContext(false);
      if (key === 'quote') onQuote?.();
      else if (key === 'preview') onPreview?.();
      else if (key === 'saveAs') void saveAs();
      else if (key === 'find') find?.(relative);
      else if (key === 'history') history(relative);
      else if (key === 'repository') repository(relative);
      else if (key === 'upload') upload?.(relative);
      else if (key === 'paste') {
        row.current?.focus();
        window.electronAPI.projectFiles.pasteFiles();
      }
      else start(key as TreeAction);
    },
  };
  const form = action && action !== 'delete' && <div className="tree-form">
    <div>
      <Input ref={input} aria-label={labels[action]} placeholder={action === 'newFolder' ? '文件夹名称' : '文件名称'}
        size="small" value={value} disabled={pending} onChange={e => { setValue(e.target.value); setError(''); }}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') void submit();
          if (e.key === 'Escape') cancel();
        }} />
      <Button type="text" size="small" aria-label="确认名称" icon={<CheckOutlined />} disabled={!value.trim()}
        loading={pending} onClick={submit} />
      <Button type="text" size="small" aria-label="取消命名" icon={<CloseOutlined />} disabled={pending} onClick={cancel} />
    </div>
    {error && <small role="alert">{error}</small>}
  </div>;
  return <>
    <Dropdown trigger={['contextMenu']} menu={menu} disabled={!items.length || pending}
      open={context} onOpenChange={setContext}>
      <div ref={row} className={className} data-editing={directory ? undefined : inUse} hidden={action === 'rename'}
        tabIndex={upload && directory && editable ? -1 : undefined}
        data-upload-dir={upload && editable ? (directory ? relative : relative.split('/').slice(0, -1).join('/')) : undefined}
        onKeyDown={event => {
          if (!event.currentTarget.contains(event.target as Node)) return;
          if (event.key === 'F2') start('rename');
          else if (event.key === 'Delete') start('delete');
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}>
        {children}
        {items.length > 0 && (root ? actions && createPortal(<>
          <Button type="text" size="small" title="新建文件" aria-label="新建文件" onClick={() => start('newFile')} icon={<FileAddOutlined />} />
          <Button type="text" size="small" title="新建文件夹" aria-label="新建文件夹" onClick={() => start('newFolder')} icon={<FolderAddOutlined />} />
          {upload && <Button type="text" size="small" title="上传文件到远端根目录" aria-label="上传文件"
            onClick={() => upload('')} icon={<UploadOutlined />} />}
        </>, actions) : <Dropdown trigger={['click']} menu={menu} disabled={pending}>
          <Button type="text" size="small" className="remote-action" aria-label={name + '的文件操作'}
            title="更多操作" loading={pending && !action} icon={<MoreOutlined />} />
        </Dropdown>)}
      </div>
    </Dropdown>
    {form}
    {action === 'delete' && <Modal open centered title={remote ? '永久删除远端' + (directory ? '文件夹？' : '文件？') : '移到回收站？'}
      onOk={submit} okText={remote ? '永久删除' : '移到回收站'} okButtonProps={{ danger: true }} confirmLoading={pending}
      cancelText="取消" cancelButtonProps={{ disabled: pending }} closable={!pending} onCancel={() => { if (!pending) cancel(); }}>
      <p style={{ overflowWrap: 'anywhere' }}>{path}</p>
      {directory && <p>包含此文件夹中的所有文件和子文件夹。</p>}
      {remote && <p>删除后无法撤销。</p>}
      {error && <p role="alert">{error}</p>}
    </Modal>}
  </>;
}
