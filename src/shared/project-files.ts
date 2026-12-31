import type { ProjectSsh } from './project-ssh';

export const officeLimit = 32 * 1024 * 1024;
export const openFileLimit = 1024 ** 3;
export const openSizeError = '文件超过 1 GB，无法打开';
export const diffFileLimit = 4 * 1024 * 1024;
export const diffSizeError = '文件超过 4 MB，无法对比';

export type DirectoryEntry = { name: string; type: 'directory' | 'file' | 'link' };
export type DirectoryListing = { directory: string; entries: DirectoryEntry[]; mtime?: number } | FileError;
export type DirectoryProbe = { relative: string; mtime?: number };

export type RemotePath = { kind: 'ssh'; target: ProjectSsh; relative: string };
export type ProjectPath = RemotePath | { kind: 'local'; path: string };
export type ReadPath = ProjectPath | { kind: 'upload'; conversationId: string; storageKey: string };
export type SearchRead = { file: RemotePath; directory: boolean; page?: number; encoding?: TextEncoding };
export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030';
// 混合换行文件按换行顺序记录，B 表示 CRLF，其余保留 CR 或 LF。
export type TextDraft = { text: string; version: string; lineEndings?: string };
export type WordDraft = { version: string; data: ArrayBuffer };
export type TextFormat = { encoding: TextEncoding; bom: string; lineBreak: string };

// 未保存内容按实际写入格式计算字节数，包括 BOM 与换行符。
export function exceedsDiffLimit(text: string, format?: TextFormat) {
  if (text.length > diffFileLimit) return true;
  const { encoding = 'utf-8', lineBreak = '\n', bom = '' } = format ?? {};
  const raw = bom + (lineBreak === '\n' ? text : text.replaceAll('\n', lineBreak));
  return (encoding.startsWith('utf-16') ? raw.length * 2 : new TextEncoder().encode(raw).byteLength) > diffFileLimit;
}
export type TextDocument = TextDraft & {
  format?: TextFormat;
  readOnly?: string;
  size: number;
  encoding: TextEncoding;
  page?: { index: number; count: number };
};
export type FileError = { error: string };
export type SaveResult = { version: string } | FileError;
export type OfficeCopy = { id: string; path: string; readOnly?: boolean };

export type VersionSource = { target: string | ProjectSsh; relative: string };
export type UploadSource = { path: string; name: string; size: number };
export type UploadFileVersion = { size: number; mtime: number; mode: number; uid: number; gid: number };
export type UploadCheck = { projectId: string; target: ProjectSsh; relative: string; names: string[] };
export type ProjectTransfer = { id: string; projectId: string; target: ProjectSsh; relative: string };
export type UploadConflict = { name: string; existing?: UploadFileVersion };
export type ProjectUpload = ProjectTransfer & {
  path: string; keepBoth?: boolean;
  overwrite?: UploadFileVersion;
};
export type UploadProgress = { id: string; sent: number; total: number };
export type UploadResult = { name: string; size?: number } | { conflict: true; existing?: UploadFileVersion } | { cancelled: true } | FileError;
// path 始终为本机路径，name 为目标文件名。旧记录缺省为上传。
export type TransferInfo = { direction?: 'upload' | 'download'; sourceName?: string; sizeKnown?: boolean };
export const uploadHistoryStates = ['done', 'failed', 'cancelled', 'skipped'] as const;
export type UploadHistoryEntry = UploadSource & TransferInfo & {
  id: string; projectId: string; projectName: string; directory: string;
  state: typeof uploadHistoryStates[number]; error?: string; finishedAt: number;
};
export type UploadHistoryChange = { put?: UploadHistoryEntry[]; remove?: string[]; clear?: boolean };

// 结束时间相同时保留写入顺序。超出 500 条的部分，最新一条也满三天才整批清理。
export function orderUploadHistory(rows: UploadHistoryEntry[]) {
  rows.sort((a, b) => b.finishedAt - a.finishedAt);
  const keep = 500;
  if (rows.length > keep && rows[keep].finishedAt <= Date.now() - 3 * 24 * 60 * 60 * 1000) {
    rows.length = keep;
  }
  return rows;
}

export type TreeAction = 'newFile' | 'newFolder' | 'rename' | 'delete';
export type TreeRequest = VersionSource & {
  action: TreeAction;
  directory: boolean;
  name?: string;
};
export type ProjectChange = { relative: string; status: 'A' | 'M' | 'D'; staged?: boolean; version?: string };
export type ChangeList = { files: ProjectChange[]; notice?: string; last: string };
export type GitItem = { relative: string; status: 'A' | 'M' | 'D' | 'U' | 'C'; staged: boolean };
export const canDiscard = (file: GitItem) =>
  !file.staged && (file.status === 'M' || file.status === 'D' || file.status === 'U');
export type GitState = {
  hasCache?: boolean;
  ignored?: string[];
  root: string; branch: string; head: string; prefix: string; index: string;
  files: GitItem[]; repositories: string[]; outside: boolean; conflicts: boolean;
  mergeHead?: string;
  upstream: string; remote: string; remotes: string[]; destination: string; ahead: number; behind: number;
};
export type GitAction = 'stage' | 'unstage' | 'restore' | 'commit' | 'fetch' | 'pull' | 'push' | 'sync' | 'publish' | 'merge' | 'abortMerge';
export type GitExpected = Pick<GitState, 'root' | 'branch' | 'head' | 'index' | 'remote' | 'destination' | 'mergeHead'> & { files?: GitItem[] };
export type GitConflict = {
  version: string; current: boolean; incoming: boolean; text?: string; notice?: string;
};
export type GitResolution = 'current' | 'incoming' | 'result' | 'working';
export type GitBranch = { name: string; remote: boolean; oid: string };
export type GitInitialization = { root: string; keepIgnore: boolean; confirmation: string };
export type GitCommit = { id: string; time: number; author: string; message: string };
type GitLocation = { target: VersionSource['target']; folder: string };
export type GitRequest = GitLocation & (
  | { action: 'init'; confirmation?: string }
  | { action: 'timeline'; root: string; head: string; offset: number; cache: boolean }
  | { action: 'restoreSnapshot'; root: string; head: string; branch: string; cache: boolean; revision: string; openFiles: string[] }
  | { action: 'status'; discover?: boolean }
  | { action: 'diff'; file: GitItem; root: string }
  | { action: 'branches'; root: string }
  | { action: 'switchBranch'; name: string; remoteBranch?: boolean; oid?: string; expected: GitExpected }
  | { action: 'createBranch'; name: string; remoteBranch?: boolean; oid?: string; expected: GitExpected }
  | { action: 'conflict'; path: string; expected: GitExpected }
  | { action: 'resolve'; path: string; expected: GitExpected; version: string; choice: GitResolution; text?: string }
  | { action: GitAction; expected: GitExpected;
      paths?: string[]; message?: string; remote?: string; restoreVersion?: string; revision?: string }
);
export type GitResult = GitState | FileError | { patch?: string; notice?: string } | { cache: true }
  | { done: true; worktreeChanged?: boolean; conflicts?: boolean; merged?: boolean; restored?: boolean } | { uninitialized: true }
  | { conflict: GitConflict } | { diverged: true; error: string } | { branches: GitBranch[] }
  | { initialization: GitInitialization } | { commits: GitCommit[]; more: boolean }
  | { restoreVersion: string; untracked: string[] };
export type VersionRequest =
  | { action: 'saveBatch'; target: VersionSource['target']; files: ProjectChange[]; last: string; message: string }
  | (VersionSource & { action: 'compare'; ref?: string })
  | (VersionSource & { action: 'save'; version: string; last: string; message: string });
export type VersionView = {
  history: { id: string; message: string; time: number }[];
  version: string;
  last: string;
  ref: string;
  changed: boolean;
  patch?: string;
  notice?: string;
};

export interface ProjectFiles {
  smartEdit(request: import('./smart-edit').EditRequest): Promise<import('./smart-edit').EditResponse>;
  git: (request: GitRequest) => Promise<GitResult>;
  watchDirectory: (directory: string, changed: () => void) => (() => void) | undefined;
  refreshRemote: (target: ProjectSsh, folders: DirectoryProbe[]) =>
    Promise<{ relative: string; listing?: DirectoryListing }[] | FileError>;
  checkRoot: (target: VersionSource['target']) => Promise<FileError | null>;
  modify: (request: TreeRequest) => Promise<{ ok: true } | FileError>;
  saveAs: (file: VersionSource) => Promise<{ path: string } | FileError | null>;
  selectDownload(request: ProjectTransfer): Promise<{ path: string; name: string } | FileError | null>;
  download(id: string): Promise<UploadResult>;
  revealDownload(id: string): Promise<FileError | null>;
  pathsForUpload(files: File[]): string[];
  selectUploadFiles(paths?: string[]): Promise<UploadSource[] | FileError>;
  checkUploads(request: UploadCheck): Promise<UploadConflict[] | FileError>;
  pasteFiles(): void;
  upload(request: ProjectUpload): Promise<UploadResult>;
  cancelUpload(id: string): Promise<void>;
  uploadHistory(change?: UploadHistoryChange): Promise<UploadHistoryEntry[]>;
  onUploadProgress(listener: (progress: UploadProgress) => void): () => void;
  changes: (target: VersionSource['target']) => Promise<ChangeList | (FileError & { uninitialized?: true })>;
  versions: (request: VersionRequest) => Promise<VersionView | FileError | null>;
  list: (file: ProjectPath) => Promise<DirectoryListing>;
  searchRead: (id: string, request?: SearchRead) => Promise<DirectoryListing | TextDocument | undefined>;
  readText: (file: ReadPath, page?: number | 'compare', encoding?: TextEncoding) => Promise<TextDocument | FileError>;
  saveText: (file: ProjectPath, draft: TextDraft) => Promise<{ version: string; size: number; format: TextFormat } | FileError>;
  preview: (file: ReadPath, offset?: number | 'size') => Promise<{ data: ArrayBuffer; size: number; modified: number } | FileError>;
  createCopy: (file: RemotePath) => Promise<OfficeCopy | FileError | null>;
  saveWord: (file: ProjectPath, draft: WordDraft) => Promise<{ data: ArrayBuffer } | FileError>;
  saveCopy: (id: string) => Promise<SaveResult>;
}
