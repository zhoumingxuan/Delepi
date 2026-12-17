import type { ProjectFiles, TextDraft } from '../../../shared/project-files';
import { listProjectDirectory, withProjectPath } from '../ssh/directory';
import { readSnapshot, replaceSnapshot } from '../ssh/project-file';
import { fileOperation, ProjectFileError, requireVersion, textLimit } from './common';
import { listLocal, readLocal, replaceLocal } from './local';

export function decode(bytes: Buffer) {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error();
  } catch {
    throw new ProjectFileError('无法作为文本打开。请选择 UTF-8 文本文件。');
  }
  const lineBreak = text.match(/\r\n?|\n/)?.[0] ?? '\n';
  const mixed = /[\r\n]/.test(text.replaceAll(lineBreak, ''));
  const bom = bytes.subarray(0, 3).equals(Buffer.from('\uFEFF')) ? '\uFEFF' : '';
  return { text: text.replace(/\r\n?/g, '\n'), lineBreak, bom, mixed };
}

type Snapshot = { bytes: Buffer; version: string; readOnly?: string };

function document(file: Snapshot) {
  const { text, mixed } = decode(file.bytes);
  return { text, version: file.version, readOnly: mixed ? '换行格式不一致，仅供查看' : file.readOnly };
}

function encode(file: Snapshot, { text, version }: TextDraft) {
  requireVersion(file, version);
  const { lineBreak, bom, mixed } = decode(file.bytes);
  if (mixed) throw new ProjectFileError('换行格式不一致，仅供查看');
  const bytes = Buffer.from(bom + text.replaceAll('\n', lineBreak));
  if (bytes.length > textLimit) throw new ProjectFileError('修改后超过 1 MB，无法保存');
  return bytes;
}

export const list: ProjectFiles['list'] = location => {
  if (location?.kind === 'ssh') return listProjectDirectory(location.target, location.relative);
  return fileOperation('无法读取目录，请检查路径或权限', () => listLocal(location?.kind === 'local' && location.path));
};

export const readText: ProjectFiles['readText'] = location => {
  const error = '无法打开文件，请检查位置和读取权限';
  if (location?.kind === 'ssh') return withProjectPath(location.target, location.relative, error,
    async (sftp, path) => document(await readSnapshot(sftp, path, textLimit)));
  return fileOperation(error, async () => document(await readLocal(location?.kind === 'local' && location.path, textLimit)));
};

export const saveText: ProjectFiles['saveText'] = async (location, draft) => {
  const { text, version } = draft ?? {};
  if (typeof text !== 'string' || /[\0\r]/.test(text) || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
    return { error: '无法保存，请检查文件内容或重新打开' };
  }
  if (Buffer.byteLength(text) > textLimit) return { error: '修改后超过 1 MB，无法保存' };
  const error = '保存失败，请检查文件位置和写入权限';
  if (location?.kind === 'ssh') return withProjectPath(location.target, location.relative, error, async (sftp, path) => {
    const file = await readSnapshot(sftp, path, textLimit);
    return replaceSnapshot(sftp, path, file, encode(file, draft), textLimit);
  });
  return fileOperation(error, async () => {
    const file = await readLocal(location?.kind === 'local' && location.path, textLimit);
    return replaceLocal(file, encode(file, draft));
  });
};
