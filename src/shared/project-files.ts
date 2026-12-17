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

export interface ProjectFiles {
  list: (file: ProjectPath) => Promise<DirectoryListing>;
  readText: (file: ProjectPath) => Promise<TextDocument | FileError>;
  saveText: (file: ProjectPath, draft: TextDraft) => Promise<SaveResult>;
  preview: (file: RemotePath) => Promise<{ data: ArrayBuffer } | FileError>;
  createCopy: (file: RemotePath) => Promise<OfficeCopy | FileError | null>;
  saveCopy: (id: string) => Promise<SaveResult>;
}
