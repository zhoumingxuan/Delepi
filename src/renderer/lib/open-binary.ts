import type { ReadPath } from '@shared/project-files';

export async function openBinary(location: ReadPath, signal: AbortSignal) {
  const first = await window.electronAPI.projectFiles.preview(location, 0);
  signal.throwIfAborted();
  if ('error' in first) throw Error(first.error);
  const { size, modified, data } = first;
  if (!size || !data.byteLength) throw Error('文件为空，无法预览');

  // 顺序读取，关闭预览后不再请求下一块。拒绝拼接读取期间被替换的文件。
  async function* chunks(start: number, end: number, progress?: (value: number) => void) {
    for (let offset = start; offset < end;) {
      signal.throwIfAborted();
      const part = offset === 0 ? first : await window.electronAPI.projectFiles.preview(location, offset);
      signal.throwIfAborted();
      if ('error' in part) throw Error(part.error);
      if (part.size !== size || part.modified !== modified || !part.data.byteLength) {
        throw Error('文件已变化，请重新打开');
      }
      const length = Math.min(end - offset, part.data.byteLength);
      yield new Uint8Array(part.data, 0, length);
      offset += length;
      progress?.(offset / size);
    }
  }

  async function read(start: number, end: number, progress?: (value: number) => void) {
    signal.throwIfAborted();
    if (start === 0 && end === data.byteLength) return data;
    const dest = new Uint8Array(end - start);
    let offset = 0;
    for await (const chunk of chunks(start, end, progress)) {
      dest.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return dest.buffer;
  }

  // 远端媒体交给浏览器分块存储，避免额外分配一个与文件等大的连续缓冲区。
  async function mediaBlob(type: string, progress: (value: number) => void) {
    const parts: Blob[] = [];
    for await (const chunk of chunks(0, size, progress)) parts.push(new Blob([chunk]));
    return new Blob(parts, { type });
  }

  return { data, size, read, mediaBlob };
}

export type BinarySource = Awaited<ReturnType<typeof openBinary>>;
