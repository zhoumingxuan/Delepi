import { createReadStream, type Stats } from 'node:fs';
import { appendFile, lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { utils, type SFTPWrapper, type Stats as SftpStats } from 'ssh2';

import { ERR_ABORTED, ERR_EXECUTION_ERROR, ERR_INVALID_ARGUMENT } from '../constants';
import type { WriteReplacement } from '../modules/project-files/common';
import { writeLocalReplacement } from '../modules/project-files/local';
import { writeRemoteReplacement } from '../modules/ssh/project-file';
import { remotePath, withProjectSftp } from '../modules/ssh/client';
import { buildToolResult, type ToolResult } from './result';
import type { ToolRuntimeContext } from './runtime-context';

export type FileStats = Pick<Stats, 'size' | 'mode' | 'uid' | 'gid' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>
  & Partial<Pick<Stats, 'birthtime' | 'ctime' | 'mtime' | 'atime'>>;

interface Entry {
  name: string;
  isDirectory(): boolean;
  stats?: FileStats;
}

export interface ToolFileSystem {
  path: typeof path;
  platform: NodeJS.Platform;
  scanChunkBytes: number;
  isAbsolute(file: string): boolean;
  resolve(file: string): string;
  stat(file: string): Promise<FileStats>;
  lstat(file: string): Promise<FileStats>;
  realpath(file: string): Promise<string>;
  readlink(file: string): Promise<string>;
  readdir(file: string): Promise<Entry[]>;
  createReadStream(file: string, options?: { encoding?: BufferEncoding; highWaterMark?: number; end?: number }): Readable;
  appendFile(file: string, data: Buffer, size: number): Promise<void>;
  replaceFile<T>(file: string, produce: WriteReplacement<T>, verify: (original: FileStats) => Promise<void>, signal?: AbortSignal): Promise<T>;
}

const local: ToolFileSystem = {
  path, platform: process.platform, scanChunkBytes: 64 * 1024, resolve: path.resolve, isAbsolute: path.isAbsolute,
  stat, lstat, realpath, readlink, createReadStream,
  readdir: file => readdir(file, { withFileTypes: true }),
  appendFile: (file, data) => appendFile(file, data),
  async replaceFile(file, produce, verify, signal) {
    const original = await lstat(file);
    if (!original.isFile() || original.nlink > 1 || !(original.mode & 0o200) || (original.mode & 0o7000)) {
      throw new Error('文件只读或存在多个硬链接，未覆盖原件');
    }
    return writeLocalReplacement(file, original, produce, async () => {
      await verify(original);
      return lstat(file);
    }, signal);
  },
};

function fromSftp(attrs: SftpStats): FileStats {
  return {
    size: attrs.size, mode: attrs.mode, uid: attrs.uid, gid: attrs.gid,
    isDirectory: () => attrs.isDirectory(), isFile: () => attrs.isFile(),
    isSymbolicLink: () => attrs.isSymbolicLink(),
    mtime: attrs.mtime == null ? undefined : new Date(attrs.mtime * 1000),
    atime: attrs.atime == null ? undefined : new Date(attrs.atime * 1000),
  };
}

class InvalidPath extends Error {}

// 将 SFTP 状态映射为现有工具识别的文件错误。
function fileError(error: Error & { code?: number }): never {
  const { NO_SUCH_FILE, PERMISSION_DENIED } = utils.sftp.STATUS_CODE;
  if (error.code === NO_SUCH_FILE) throw Object.assign(new Error('路径不存在'), { code: 'ENOENT' });
  if (error.code === PERMISSION_DENIED) throw Object.assign(new Error('无权限访问该路径'), { code: 'EACCES' });
  throw error;
}

async function remoteFiles(sftp: SFTPWrapper, directory: string, beginWrite: () => void): Promise<ToolFileSystem> {
  const posix = path.posix;
  const realpath = promisify(sftp.realpath.bind(sftp));
  const home = await realpath('.');
  if (!posix.isAbsolute(home)) throw new Error('无法解析远端登录目录');
  return {
    path: posix, platform: 'linux',
    // 避免 ssh2 将一次预读拆成多次请求，在识别到旧编码并关闭流后继续读取旧句柄。
    scanChunkBytes: 16 * 1024,
    isAbsolute: file => posix.isAbsolute(file) || file === '~' || file.startsWith('~/'),
    resolve(file) {
      if (/^(?:[a-z]:|\\)/i.test(file) || file.includes('\0')) {
        throw new InvalidPath('请使用远端 Linux 路径');
      }
      return remotePath(home, directory, file);
    },
    realpath,
    readlink: promisify(sftp.readlink.bind(sftp)),
    stat: async file => fromSftp(await promisify(sftp.stat.bind(sftp))(file).catch(fileError)),
    lstat: async file => fromSftp(await promisify(sftp.lstat.bind(sftp))(file).catch(fileError)),
    async readdir(file) {
      const entries = await promisify(sftp.readdir.bind(sftp))(file);
      return entries.filter(({ filename }) => filename && filename !== '.' && filename !== '..' && !filename.includes('/'))
        .map(({ filename, attrs }) => ({
          name: filename,
          isDirectory: () => attrs.isDirectory(),
          // SFTP 的目录响应已含属性，只有符号链接需要另查指向对象。
          stats: attrs.isSymbolicLink() ? undefined : fromSftp(attrs),
        }));
    },
    createReadStream: (file, options) => sftp.createReadStream(file, options),
    async replaceFile(file, produce, verify, signal) {
      const inspect = promisify(sftp.lstat.bind(sftp));
      const original = await inspect(file);
      if (!original.isFile() || !(original.mode & 0o200) || (original.mode & 0o7000)) throw new Error('文件只读，未覆盖原件');
      beginWrite();
      return writeRemoteReplacement(sftp, file, original, produce, async () => {
        await verify(fromSftp(original));
        return inspect(file);
      }, signal);
    },
    async appendFile(file, data, size) {
      // 只追加，禁止隐式创建或截断。文件在扫描后被删除时由服务端拒绝。
      const { WRITE, APPEND } = utils.sftp.OPEN_MODE;
      const handle = await promisify(sftp.open.bind(sftp))(file, WRITE | APPEND);
      try {
        const current = await promisify(sftp.fstat.bind(sftp))(handle);
        if (current.size !== size) throw new Error('追加前文件大小已变化，请重新读取');
        await promisify(sftp.write.bind(sftp))(handle, data, 0, data.length, size);
      } finally {
        await promisify(sftp.close.bind(sftp))(handle);
      }
    },
  };
}

// 工具只实现一次参数、编码和结果规则。目标来自本次委派，远端错误不回落本机。
export function fileTool(run: (input: unknown, context: ToolRuntimeContext, fs: ToolFileSystem) => Promise<ToolResult>) {
  return async (input: unknown, context: ToolRuntimeContext): Promise<ToolResult> => {
    const target = context.executionTarget;
    if (target?.kind !== 'ssh') return run(input, context, local);
    try {
      return await withProjectSftp(target.ssh, async (sftp, beginWrite) => {
        const fs = await remoteFiles(sftp, target.ssh.directory, beginWrite);
        return run(input, context, fs);
      }, context.signal);
    } catch (error) {
      if (context.signal?.aborted) {
        return buildToolResult({ success: false, code: ERR_ABORTED, message: '远端文件操作已取消' });
      }
      return buildToolResult({
        success: false, code: error instanceof InvalidPath ? ERR_INVALID_ARGUMENT : ERR_EXECUTION_ERROR,
        message: error instanceof Error ? error.message : '远端文件操作失败',
      });
    }
  };
}
