import type { RemoteDraft, RemoteReadResult, RemoteSaveResult } from '../../../shared/project-ssh';
import { ProjectFileError, withProjectPath } from './directory';
import { readSnapshot, replaceSnapshot, requireVersion, textLimit } from './project-file';

function decode(bytes: Buffer) {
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

export function readProjectText(input: unknown, relative: unknown): Promise<RemoteReadResult> {
  return withProjectPath(input, relative, '无法打开文件，请检查位置和读取权限', async (sftp, path) => {
    const file = await readSnapshot(sftp, path, textLimit);
    const { text, mixed } = decode(file.bytes);
    return { text, version: file.version, readOnly: mixed ? '换行格式不一致，仅供查看' : file.readOnly };
  });
}

export async function saveProjectText(input: unknown, relative: unknown, draft: unknown): Promise<RemoteSaveResult> {
  const { text, version } = (draft ?? {}) as Partial<RemoteDraft>;
  if (typeof text !== 'string' || /[\0\r]/.test(text) || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
    return { error: '无法保存，请检查文件内容或重新打开' };
  }
  if (Buffer.byteLength(text) > textLimit) return { error: '修改后超过 1 MB，无法保存' };
  return withProjectPath(input, relative, '保存失败，请检查连接和写入权限', async (sftp, path) => {
    const file = await readSnapshot(sftp, path, textLimit);
    requireVersion(file, version);
    const { lineBreak, bom, mixed } = decode(file.bytes);
    if (mixed) throw new ProjectFileError('换行格式不一致，仅供查看');
    const bytes = Buffer.from(bom + text.replaceAll('\n', lineBreak));
    return replaceSnapshot(sftp, path, file, bytes, textLimit);
  });
}
