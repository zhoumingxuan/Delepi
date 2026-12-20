import type { ProjectSsh } from './project-ssh';

export type DirectoryEntry = { name: string; type: 'directory' | 'file' | 'link' };
export type DirectoryListing = { directory: string; entries: DirectoryEntry[]; mtime?: number } | FileError;
export type DirectoryProbe = { relative: string; mtime?: number };

export type RemotePath = { kind: 'ssh'; target: ProjectSsh; relative: string };
export type ProjectPath = RemotePath | { kind: 'local'; path: string };
export type TextDraft = { text: string; version: string };
export type WordDraft = { version: string; data: ArrayBuffer };
export type TextDocument = TextDraft & { readOnly?: string };
export type FileError = { error: string };
export type SaveResult = { version: string } | FileError;
export type OfficeCopy = { id: string; path: string; readOnly?: boolean };

export type VersionSource = { target: string | ProjectSsh; relative: string };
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
  upstream: string; remote: string; remotes: string[]; destination: string; ahead: number; behind: number;
};
export type GitAction = 'stage' | 'unstage' | 'restore' | 'commit' | 'fetch' | 'pull' | 'push' | 'sync' | 'publish';
type GitLocation = { target: VersionSource['target']; folder: string };
export type GitRequest = GitLocation & (
  | { action: 'status'; discover?: boolean }
  | { action: 'diff'; file: GitItem; root: string }
  | { action: GitAction; expected: Pick<GitState, 'root' | 'branch' | 'head' | 'index' | 'remote' | 'destination'>;
      paths?: string[]; message?: string; remote?: string; restoreVersion?: string }
);
export type GitResult = GitState | FileError | { patch?: string; notice?: string } | { cache: true } | { done: true; worktreeChanged?: boolean } | { uninitialized: true }
  | { restoreVersion: string; untracked: string[] };
export type VersionRequest =
  | { action: 'init'; target: string | ProjectSsh }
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
  changes: (target: VersionSource['target']) => Promise<ChangeList | (FileError & { uninitialized?: true })>;
  versions: (request: VersionRequest) => Promise<VersionView | FileError | null>;
  list: (file: ProjectPath) => Promise<DirectoryListing>;
  readText: (file: ProjectPath) => Promise<TextDocument | FileError>;
  saveText: (file: ProjectPath, draft: TextDraft) => Promise<SaveResult>;
  preview: (file: RemotePath) => Promise<{ data: ArrayBuffer } | FileError>;
  createCopy: (file: RemotePath) => Promise<OfficeCopy | FileError | null>;
  saveWord: (file: ProjectPath, draft: WordDraft) => Promise<{ data: ArrayBuffer } | FileError>;
  saveCopy: (id: string) => Promise<SaveResult>;
}
