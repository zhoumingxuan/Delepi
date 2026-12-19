import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

export interface NativeDelta {
  size: number;
  sha256: string;
  baseSha256: string;
}

export async function matchesBase(file: string, expected: string, signal: AbortSignal): Promise<boolean> {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest('hex') === expected;
  } catch {
    return false;
  }
}

async function readAt(file: FileHandle, offset: number, buf: Buffer) {
  let pos = 0;
  while (pos < buf.length) {
    const { bytesRead } = await file.read(buf, pos, buf.length - pos, offset + pos);
    if (!bytesRead) throw Error('安装文件不完整');
    pos += bytesRead;
  }
}

// 补丁只描述源文件中的字节范围，不包含目标路径、命令或可执行脚本。
export async function restoreInstaller(
  basePath: string, patchPath: string, output: string, expectedSize: number, signal: AbortSignal,
): Promise<{ receivedBytes: number; sha256: string }> {
  const handles: FileHandle[] = [];
  try {
    const patch = await open(patchPath, 'r');
    handles.push(patch);
    const length = Buffer.alloc(4);
    await readAt(patch, 0, length);
    const headerSize = length.readUInt32BE();
    const patchSize = (await patch.stat()).size;
    if (headerSize > 8 * 1024 * 1024 || headerSize + 4 > patchSize) throw Error('差分索引长度无效');
    const header = Buffer.alloc(headerSize);
    await readAt(patch, 4, header);
    const ranges: unknown = JSON.parse(header.toString('utf8'));
    if (!Array.isArray(ranges)) throw Error('差分索引无效');
    const base = await open(basePath, 'r');
    handles.push(base);
    const baseSize = (await base.stat()).size;
    const dest = await open(output, 'wx');
    handles.push(dest);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(256 * 1024);
    let literal = 4 + headerSize;
    let total = 0;
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)) {
        throw Error('差分索引无效');
      }
      const [start, count] = range;
      const fromPatch = start === -1;
      const offset = fromPatch ? literal : start;
      if (count < 1 || offset < 0 || count > expectedSize - total ||
          count > (fromPatch ? patchSize : baseSize) - offset) throw Error('差分区间越界');
      for (let n = 0; n < count; n += buf.length) {
        signal.throwIfAborted();
        const chunk = buf.subarray(0, Math.min(buf.length, count - n));
        await readAt(fromPatch ? patch : base, offset + n, chunk);
        hash.update(chunk);
        await dest.writeFile(chunk);
      }
      if (fromPatch) literal += count;
      total += count;
    }
    if (literal !== patchSize || total !== expectedSize) throw Error('差分文件大小不符');
    return { receivedBytes: total, sha256: hash.digest('hex') };
  } finally {
    await Promise.all(handles.map(file => file.close()));
  }
}
