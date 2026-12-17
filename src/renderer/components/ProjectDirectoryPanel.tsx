import { memo, useEffect, useState } from 'react';
import { Button } from 'antd';
import {
  CloudServerOutlined, HddOutlined, CloseOutlined, CodeOutlined, CopyOutlined, FileExcelOutlined,
  FileImageOutlined, FileOutlined, FilePdfOutlined, FileWordOutlined, FolderFilled,
  FolderOpenFilled, LinkOutlined, LoadingOutlined, PlaySquareOutlined, PlusOutlined,
  ReloadOutlined, RightOutlined,
} from '@ant-design/icons';

import type { ProjectSsh } from '@shared/project-ssh';
import type { DirectoryEntry, DirectoryListing } from '@shared/project-files';
import { useFileViewer } from './FileViewer';
import { copyText, fileKind } from '../lib/workspace-files';
import '../styles/remote-directory.css';

type BrowserProps = {
  target: ProjectSsh | string;
  onInsert?: (path: string) => void;
};

const icons = {
  code: CodeOutlined, image: FileImageOutlined, word: FileWordOutlined, pdf: FilePdfOutlined,
  sheet: FileExcelOutlined, video: PlaySquareOutlined, other: FileOutlined, link: LinkOutlined,
};

function FileRow({ entry, path, onInsert, target, relative }: BrowserProps & {
  entry: DirectoryEntry; path: string; relative: string;
}) {
  const view = useFileViewer();
  const kind = entry.type === 'link' ? 'link' : fileKind(entry.name);
  const Icon = icons[kind];
  const open = () => view({
    name: entry.name, target: path,
    remote: typeof target === 'string' ? undefined : { kind: 'ssh', target, relative },
    edit: (kind === 'other' || kind === 'code') && !/\.(patch|diff)$/i.test(entry.name),
  });
  return <div className="remote-row remote-file">
    <button className="remote-name" title={kind === 'link' ? '链接仅支持复制路径或引用' : path}
      disabled={kind === 'link'} onClick={open}>
      <Icon data-kind={kind} /><span dir="auto">{entry.name}</span>
    </button>
    {onInsert && <Button type="text" size="small" className="remote-action" title="引用文件"
      aria-label={`引用文件 ${entry.name}`} icon={<PlusOutlined />} onClick={() => onInsert(path)} />}
    <Button type="text" size="small" className="remote-action" title="复制路径" aria-label={`复制路径 ${entry.name}`}
      icon={<CopyOutlined />} onClick={() => copyText(path)} />
  </div>;
}

type BranchProps = BrowserProps & {
  relative: string;
  revision: number;
  folder?: { name: string; path: string };
};

const pageSize = 80;

// 收起时保留这一层的结果，切换目标或关闭面板时由 React 卸载整棵树。
function Branch({ target, onInsert, relative, revision, folder }: BranchProps) {
  const [open, setOpen] = useState(!folder);
  const [limit, setLimit] = useState(pageSize);
  const [result, setResult] = useState<{ revision: number; data: DirectoryListing }>();
  const location = folder?.path ?? (typeof target === 'string' ? target : target.directory);
  const data = result?.data;
  const pending = open && result?.revision !== revision;

  useEffect(() => {
    if (!pending) return;
    let active = true;
    async function load() {
      try {
        const listing = await window.electronAPI.projectFiles.list(typeof target === 'string'
          ? { kind: 'local', path: location } : { kind: 'ssh', target, relative });
        if (active) setResult({ revision, data: listing });
      } catch {
        if (active) setResult({ revision, data: { error: '无法读取目录' } });
      }
    }
    void load();
    return () => { active = false; };
  }, [target, relative, revision, pending, location]);

  const directory = data && 'directory' in data ? data.directory : location;
  return <>
    {folder ? <div className="remote-row remote-folder">
      <button className="remote-name" title={folder.path} aria-expanded={open} onClick={() => setOpen(!open)}>
        {pending ? <LoadingOutlined className="remote-arrow" /> : <RightOutlined className="remote-arrow" rotate={open ? 90 : 0} />}
        {open ? <FolderOpenFilled /> : <FolderFilled />}<span dir="auto">{folder.name}</span>
      </button>
      {onInsert && <Button type="text" size="small" className="remote-action" icon={<PlusOutlined />}
        title="引用目录" aria-label={`引用目录 ${folder.name}`} onClick={() => onInsert(folder.path)} />}
    </div> : <div className="remote-root">
      <FolderOpenFilled /><span dir="ltr" title={directory}>{directory || '~'}</span>
      {onInsert && data && 'directory' in data && <Button type="text" size="small" icon={<PlusOutlined />}
        aria-label="引用项目目录" title={`插入${typeof target === 'string' ? '本机' : '远端'}目录 ${directory}`} onClick={() => onInsert(directory)}>引用</Button>}
    </div>}
    {open && <div className={folder ? 'remote-children' : 'remote-list'} aria-busy={pending}>
      {pending && !data && <div className="remote-state" role="status">正在读取…</div>}
      {data && ('error' in data ? <div className="remote-state" role="alert">
        <span>{data.error}</span>
        <Button type="link" size="small" loading={pending} onClick={() => setResult(undefined)}>重试</Button>
      </div> : <>
        {!data.entries.length && <div className="remote-state">空目录</div>}
        {data.entries.slice(0, limit).map(item => {
          const separator = typeof target === 'string' && data.directory.includes('\\') ? '\\' : '/';
          const path = data.directory + (data.directory.endsWith(separator) ? '' : separator) + item.name;
          const child = relative ? `${relative}/${item.name}` : item.name;
          return item.type === 'directory'
            ? <Branch key={item.name} target={target} onInsert={onInsert} folder={{ name: item.name, path }}
                relative={child} revision={revision} />
            : <FileRow key={item.name} target={target} relative={child} entry={item} path={path} onInsert={onInsert} />;
        })}
        {limit < data.entries.length && <Button type="link" size="small" onClick={() => setLimit(n => n + pageSize)}>
          显示更多（剩余 {data.entries.length - limit}）
        </Button>}
      </>)}
    </div>}
  </>;
}

export const ProjectDirectoryPanel = memo(function ProjectDirectoryPanel({
  target, onClose, onInsert,
}: BrowserProps & { onClose: () => void }) {
  const [revision, setRevision] = useState(0);
  const local = typeof target === 'string';
  const host = local ? '' : target.host.includes(':') ? `[${target.host}]` : target.host;
  const address = local ? '本机目录' : `${target.username}@${host}${target.port === 22 ? '' : ':' + target.port}`;
  return <aside className="workspace-inspector remote-panel" aria-label={local ? '本机目录' : '远端目录'}>
    <header>
      {local ? <HddOutlined /> : <CloudServerOutlined />}
      <span className="remote-address" title={address}>{address}</span>
      <Button type="text" aria-label="刷新目录" title="刷新目录" icon={<ReloadOutlined />}
        onClick={() => setRevision(n => n + 1)} />
      <Button type="text" aria-label="关闭面板" title="关闭面板" icon={<CloseOutlined />} onClick={onClose} />
    </header>
    <Branch target={target} revision={revision} relative="" onInsert={onInsert} />
  </aside>;
});
