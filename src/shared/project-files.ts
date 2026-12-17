import type { ProjectSsh } from './project-ssh';

export type DirectoryEntry = { name: string; type: 'directory' | 'file' | 'link' };
export type DirectoryListing = { directory: string; entries: DirectoryEntry[] } | FileError;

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
export type ProjectChange = { relative: string; status: 'A' | 'M' | 'D' };
export type ChangeList = { files: ProjectChange[]; notice?: string };
export type VersionRequest =
  | { action: 'init'; target: string | ProjectSsh }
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
  checkRoot: (target: VersionSource['target']) => Promise<FileError | null>;
  modify: (request: TreeRequest) => Promise<{ ok: true } | FileError>;
  changes: (target: VersionSource['target']) => Promise<ChangeList | FileError>;
  versions: (request: VersionRequest) => Promise<VersionView | FileError | null>;
  list: (file: ProjectPath) => Promise<DirectoryListing>;
  readText: (file: ProjectPath) => Promise<TextDocument | FileError>;
  saveText: (file: ProjectPath, draft: TextDraft) => Promise<SaveResult>;
  preview: (file: RemotePath) => Promise<{ data: ArrayBuffer } | FileError>;
  createCopy: (file: RemotePath) => Promise<OfficeCopy | FileError | null>;
  saveCopy: (id: string) => Promise<SaveResult>;
}
