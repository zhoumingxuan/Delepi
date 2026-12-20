import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Dropdown } from 'antd';
import {
  CloudServerOutlined, HddOutlined, DownOutlined, CodeOutlined, CopyOutlined, FileExcelOutlined,
  FileImageOutlined, FileOutlined, FilePdfOutlined, FileWordOutlined, FolderFilled,
  FolderOpenFilled, LinkOutlined, LoadingOutlined, PlaySquareOutlined,
  ReloadOutlined, RightOutlined,
} from '@ant-design/icons';

import type { ProjectSsh } from '@shared/project-ssh';
import type { RootAccess } from '../hooks/useProjectRoot';
import { createDirectoryReader, type DirectoryReader } from '../lib/directory-reader';
import { useDirectoryRefresh } from '../hooks/useDirectoryRefresh';
import type { DirectoryEntry, DirectoryListing } from '@shared/project-files';
import { useFileViewer } from './FileViewer';
import { ProjectChanges } from './ProjectVersions';
import { ProjectTreeRow, TreeContext } from './ProjectTreeRow';
import { copyText, fileKind, previewFormat, type PreviewFormat } from '../lib/workspace-files';
import '../styles/remote-directory.css';

type BrowserProps = {
  projectId: string;
  projectName: string;
  target: ProjectSsh | string;
  onInsert?: (path: string) => void;
};

const icons = {
  code: CodeOutlined, image: FileImageOutlined, word: FileWordOutlined, pdf: FilePdfOutlined,
  sheet: FileExcelOutlined, video: PlaySquareOutlined, other: FileOutlined, link: LinkOutlined,
};

function QuoteIcon() {
  return (
    <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
      <path d="M3 5h7v7c0 4-2 6.5-6 8l-1-2.5c2.5-1 3.8-2.5 4-5H3zm11 0h7v7c0 4-2 6.5-6 8l-1-2.5c2.5-1 3.8-2.5 4-5h-4z" />
    </svg>
  );
}

const FileRow = memo(function FileRow({ projectId, projectName, name, type, ignored, path, onInsert, target, relative }: BrowserProps & {
  path: string; relative: string; ignored?: boolean;
} & DirectoryEntry) {
  const view = useFileViewer();
  const kind = type === 'link' ? 'link' : fileKind(name);
  const Icon = icons[kind];
  const versionSource = kind !== 'link' && !relative.split('/').includes('.git')
    ? { target, relative } : undefined;
  const format = previewFormat(name);
  const open = (preview?: PreviewFormat) => view({
    name, target: path, versionSource, preview, projectName,
    project: typeof target === 'string' ? { kind: 'local', projectId, projectDirectory: target }
      : { kind: 'ssh', projectId, ssh: target },
    remote: typeof target === 'string' ? undefined : { kind: 'ssh', target, relative },
    edit: (kind === 'other' || kind === 'code') && !/\.(patch|diff)$/i.test(name),
  });
  return <ProjectTreeRow className="remote-row remote-file" relative={relative} directory={false} link={kind === 'link'}
    onPreview={format ? () => open(format) : undefined}>
    <button className="remote-name" data-ignored={ignored || name === '.git'} title={kind === 'link' ? '链接仅支持复制路径或引用' : path}
      disabled={kind === 'link'} onClick={() => open()}>
      <Icon data-kind={kind} /><span dir="auto">{name}</span>
    </button>
    {onInsert && <Button type="text" size="small" className="remote-action" title="引用文件"
      aria-label={`引用文件 ${name}`} icon={<QuoteIcon />} onClick={() => onInsert(path)} />}
    <Button type="text" size="small" className="remote-action" title="复制路径" aria-label={`复制路径 ${name}`}
      icon={<CopyOutlined />} onClick={() => copyText(path)} />
  </ProjectTreeRow>;
});

type BranchProps = BrowserProps & {
  reader: DirectoryReader;
  subscribe: ReturnType<typeof useDirectoryRefresh>;
  onFailure?: () => void;
  relative: string;
  revision: number;
  folder?: string;
  path?: string;
  ignored?: boolean;
  ignoredPaths: ReadonlySet<string>;
};

const pageSize = 80;

const Branch = memo(function DirectoryBranch({
  projectId, projectName, target, onInsert, relative, revision, folder, path, ignored, ignoredPaths, onFailure, subscribe, reader,
}: BranchProps) {
  const [open, setOpen] = useState(!folder);
  const [limit, setLimit] = useState(pageSize);
  const current = () => {
    const data = reader.fresh(relative);
    return data && { revision, data };
  };
  const [result, setResult] = useState<{ revision: number; data: DirectoryListing } | undefined>(() => open ? current() : undefined);
  const expand = () => {
    if (open) return;
    setResult(current());
    setOpen(true);
  };
  const location = path ?? (typeof target === 'string' ? target : target.directory);
  const [generation, reload] = useState(0);
  const data = result?.data ?? (open ? reader.peek(relative) : undefined);
  useEffect(() => {
    if (!open) return;
    return reader.subscribe(relative, () => {
      setResult(previous => previous && { ...previous, revision: -1 });
      reload(n => n + 1);
    });
  }, [open, reader, relative]);
  const pending = open && result?.revision !== revision;

  useEffect(() => {
    if (!pending) return;
    let active = true;
    async function load() {
      try {
        const listing = await reader.load(relative, location);
        if (active) {
          setResult({ revision, data: listing });
          if ('error' in listing) onFailure?.();
        }
      } catch {
        if (active) setResult({ revision, data: { error: '无法读取目录' } });
      }
    }
    void load();
    return () => { active = false; };
  }, [reader, relative, revision, pending, location, generation]);

  useEffect(() => {
    if (!open || pending || !data || 'error' in data) return;
    return subscribe(relative, { path: data.directory, mtime: data.mtime, verified: () => reader.verified(relative), update: listing => {
      reader.remember(relative, listing);
      if ('error' in listing || (data.directory === listing.directory && data.entries.length === listing.entries.length &&
        data.entries.every((item, i) => item.name === listing.entries[i].name && item.type === listing.entries[i].type))) return;
      setResult({ revision, data: listing });
    } });
  }, [open, pending, data, subscribe, relative, revision, reader]);

  const directory = data && 'directory' in data ? data.directory : location;
  return <>
    {folder ? <ProjectTreeRow className="remote-row remote-folder" directory relative={relative} expand={expand}>
      <button className="remote-name" data-ignored={ignored} title={location} aria-expanded={open} onClick={() => {
        if (open) { setResult(undefined); setOpen(false); }
        else expand();
      }}>
        {pending && !data ? <LoadingOutlined className="remote-arrow" /> : <RightOutlined className="remote-arrow" rotate={open ? 90 : 0} />}
        {open ? <FolderOpenFilled /> : <FolderFilled />}<span dir="auto">{folder}</span>
      </button>
      {onInsert && <Button type="text" size="small" className="remote-action" icon={<QuoteIcon />}
        title="引用目录" aria-label={`引用目录 ${folder}`} onClick={() => onInsert(location)} />}
    </ProjectTreeRow> : <ProjectTreeRow className="remote-root" directory relative="">
      <FolderOpenFilled /><span dir="ltr" title={directory}>{directory || '~'}</span>
      {onInsert && data && 'directory' in data && <Button type="text" size="small" icon={<QuoteIcon />}
        aria-label="引用项目目录" title={`插入${typeof target === 'string' ? '本机' : '远端'}目录 ${directory}`} onClick={() => onInsert(directory)}>引用</Button>}
    </ProjectTreeRow>}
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
            ? <Branch projectId={projectId} projectName={projectName} key={item.name} target={target} onInsert={onInsert} folder={item.name} path={path} ignored={ignored || ignoredPaths.has(child) || item.name === '.git'}
                relative={child} ignoredPaths={ignoredPaths} reader={reader} revision={revision} onFailure={onFailure} subscribe={subscribe} />
            : <FileRow projectId={projectId} projectName={projectName} key={item.name} target={target} relative={child} name={item.name} type={item.type} ignored={ignored || ignoredPaths.has(child)} path={path} onInsert={onInsert} />;
        })}
        {limit < data.entries.length && <Button type="link" size="small" onClick={() => setLimit(n => n + pageSize)}>
          显示更多（剩余 {data.entries.length - limit}）
        </Button>}
      </>)}
    </div>}
  </>;
});

export const ProjectDirectoryPanel = memo(function ProjectDirectoryPanel({
  projectId, projectName, target, onSelectMode, onInsert, access, onEdit, remoteReader,
}: BrowserProps & { remoteReader?: DirectoryReader; onSelectMode?: (remote: boolean) => void; access: RootAccess; onEdit: () => void }) {
  const reader = useMemo(() => typeof target !== 'string' && remoteReader
    ? remoteReader : createDirectoryReader(target), [target, remoteReader]);
  const [revision, setRevision] = useState(0);
  const [ignoredPaths, setIgnoredPaths] = useState(() => new Set<string>());
  const updateIgnored = useCallback((paths: string[]) => {
    setIgnoredPaths(previous => paths.length === previous.size && paths.every(path => previous.has(path))
      ? previous : new Set(paths));
  }, []);
  const refresh = useCallback((parent?: string, removed?: string) => {
    reader.invalidate(parent, removed);
    if (parent === undefined) setRevision(n => n + 1);
  }, [reader]);
  const subscribe = useDirectoryRefresh(target, access);
  const offline = useRef(false);
  useEffect(() => {
    if (offline.current && !access.offline) refresh();
    offline.current = access.offline;
  }, [access.offline, refresh]);
  const [actions, setActions] = useState<HTMLSpanElement | null>(null);
  const [selection, select] = useState('');
  const [repository, setRepository] = useState<{ folder: string }>();
  const tree = useMemo(() => ({
    target, actions, history: select, repository: (folder: string) => setRepository({ folder }), refresh,
  }), [target, actions, refresh]);
  const local = typeof target === 'string';
  const host = local ? '' : target.host.includes(':') ? `[${target.host}]` : target.host;
  const address = local ? '本机目录' : `${target.username}@${host}${target.port === 22 ? '' : ':' + target.port}`;
  const label = <span className="remote-address" title={address}>{address}</span>;
  const [checking, setChecking] = useState(false);
  useEffect(() => { if (access.problem) select(''); }, [access.problem]);
  async function retry() {
    setChecking(true);
    try { await access.check(); }
    finally { setChecking(false); }
  }
  return <section className="remote-panel" ref={access.panel} aria-label={local ? '本机目录' : '远端目录'}>
    <header>
      {onSelectMode ? <Dropdown trigger={['click']} menu={{
        selectable: true, selectedKeys: [local ? 'local' : 'ssh'],
        items: [{ key: 'local', label: '本机目录', icon: <HddOutlined /> },
          { key: 'ssh', label: '远端目录', icon: <CloudServerOutlined /> }],
        onClick: ({ key }) => onSelectMode(key === 'ssh'),
      }}>
        <Button type="text" size="small" className="directory-mode" aria-label="切换浏览目录">
          {local ? <HddOutlined /> : <CloudServerOutlined />}{label}<DownOutlined />
        </Button>
      </Dropdown> : <>{local ? <HddOutlined /> : <CloudServerOutlined />}{label}</>}
      <span className="root-actions" ref={setActions} inert={access.offline} />
      {!access.problem && !access.offline && <Button type="text" size="small" aria-label="刷新目录" title="刷新目录" icon={<ReloadOutlined />}
        onClick={() => refresh()} />}
    </header>
    {access.problem ? <div className="root-problem" role="alert">
      <strong>{access.problem}</strong>
      <div dir="ltr">{local ? target : target.directory}</div>
      <Button size="small" aria-label="重试" loading={checking} onClick={retry}>重试</Button>
      <Button size="small" type="link" onClick={onEdit}>编辑项目</Button>
    </div> : <>
    <div className="directory-tree" inert={access.offline} onClickCapture={e => {
      if ((e.target as Element).closest('.remote-file, .remote-root, .remote-folder')) select('');
    }}>
      <TreeContext.Provider value={tree}>
        <Branch projectId={projectId} projectName={projectName} ignoredPaths={ignoredPaths} reader={reader} target={target} revision={revision} relative="" onInsert={onInsert} onFailure={access.check} subscribe={subscribe} />
      </TreeContext.Provider>
    </div>
    <ProjectChanges projectId={projectId} target={target} onIgnored={updateIgnored} selected={selection} select={select}
      repository={repository} refreshTree={refresh} />
    </>}
  </section>;
});
