import type { ProjectSsh } from './project-ssh';

export type DirectoryEntry = { name: string; type: 'directory' | 'file' | 'link' };
export type DirectoryListing = { directory: string; entries: DirectoryEntry[]; mtime?: number } | FileError;
export type DirectoryProbe = { relative: string; mtime?: number };

export type RemotePath = { kind: 'ssh'; target: ProjectSsh; relative: string };
export type ProjectPath = RemotePath | { kind: 'local'; path: string };
export type TextDraft = { text: string; version: string };
export type TextDocument = TextDraft & { readOnly?: string };
export type FileError = { error: string };
export type SaveResult = { version: string } | FileError;
export type OfficeCopy = { id: string; path: string };

export type VersionSource = { target: string | ProjectSsh; relative: string };
export type TreeAction = 'newFile' | 'newFolder' | 'rename' | 'delete';
export type TreeRequest = VersionSource & {
  action: TreeAction;
  directory: boolean;
  name?: string;
};
export type ProjectChange = { relative: string; status: 'A' | 'M' | 'D'; staged?: boolean; version?: string };
export type ChangeList = { files: ProjectChange[]; notice?: string; last: string };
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
  watchDirectory: (directory: string, changed: () => void) => (() => void) | undefined;
  refreshRemote: (target: ProjectSsh, folders: DirectoryProbe[]) =>
    Promise<{ relative: string; listing: DirectoryListing }[] | FileError>;
  checkRoot: (target: VersionSource['target']) => Promise<FileError | null>;
  modify: (request: TreeRequest) => Promise<{ ok: true } | FileError>;
  saveAs: (file: VersionSource) => Promise<{ path: string } | FileError | null>;
  changes: (target: VersionSource['target']) => Promise<ChangeList | FileError>;
  versions: (request: VersionRequest) => Promise<VersionView | FileError | null>;
  list: (file: ProjectPath) => Promise<DirectoryListing>;
  readText: (file: ProjectPath) => Promise<TextDocument | FileError>;
  saveText: (file: ProjectPath, draft: TextDraft) => Promise<SaveResult>;
  preview: (file: RemotePath) => Promise<{ data: ArrayBuffer } | FileError>;
  createCopy: (file: RemotePath) => Promise<OfficeCopy | FileError | null>;
  saveCopy: (id: string) => Promise<SaveResult>;
}
