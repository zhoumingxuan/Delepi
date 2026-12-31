import iconv from 'iconv-lite';
import { diffFileLimit, type ProjectFiles, type ReadPath, type TextDraft, type TextEncoding } from '../../../shared/project-files';
import { listProjectDirectory, withProjectPath } from '../ssh/directory';
import { readSnapshot, replaceSnapshot } from '../ssh/project-file';
import { digest, editableTextLimit, fileOperation, ProjectFileError, requireVersion } from './common';
import { listLocal, readLocal, replaceLocal } from './local';
import { readPart } from './open';

const partSize = 256 * 1024;
const lookAhead = 4096;
const invalidText = '无法识别文本编码，或文件含有二进制内容';

function encodingOf(bytes: Buffer): TextEncoding {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return 'utf-8';
}

function decodeBytes(bytes: Buffer, encoding: TextEncoding, first = true) {
  const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: !first }).decode(bytes);
  if (text.includes('\0')) throw new ProjectFileError(invalidText);
  return text;
}

export function decode(bytes: Buffer, encoding = encodingOf(bytes), first = true) {
  let text: string;
  try {
    text = decodeBytes(bytes, encoding, first);
  } catch (error) {
    if (error instanceof ProjectFileError) throw error;
    if (encoding !== 'utf-8') throw new ProjectFileError(invalidText);
    // GBK 是 GB18030 的子集。保存时再核对原始字节能否无损往返。
    encoding = 'gb18030';
    try { text = decodeBytes(bytes, encoding, first); }
    catch { throw new ProjectFileError(invalidText); }
  }
  const lineBreak = text.match(/\r\n?|\n/)?.[0] ?? '\n';
  const mixed = lineBreak === '\n' ? text.includes('\r') : lineBreak === '\r'
    ? text.includes('\n') : /\r(?!\n)|(?<!\r)\n/.test(text);
  const bom = encoding.startsWith('utf-16') || bytes.subarray(0, 3).equals(Buffer.from('\uFEFF')) ? '\uFEFF' : '';
  return { text: lineBreak === '\n' && !mixed ? text : text.replace(/\r\n?/g, '\n'), lineBreak, bom, mixed, encoding };
}

type Snapshot = { bytes: Buffer; version: string; readOnly?: string };

// 相邻两段从相同的字节边界向后找换行，超长单行则对齐字符。可直接跳到末段，无需扫描前文。
function boundary(bytes: Buffer, offset: number, encoding: TextEncoding) {
  if (offset <= 0 || offset >= bytes.length) return Math.min(offset, bytes.length);
  const wide = encoding === 'utf-16le' || encoding === 'utf-16be';
  const unit = wide ? 2 : 1;
  const read = (i: number) => !wide ? bytes[i] : encoding === 'utf-16le' ? bytes.readUInt16LE(i) : bytes.readUInt16BE(i);
  if (bytes.length - offset >= lookAhead) {
    for (let i = offset; i < offset + lookAhead; i += unit) {
      if (read(i) === 10) return i + unit;
    }
  }
  if (offset + unit > bytes.length) return offset;
  // 文件尾剩余不足一个窗口时，仍不拆分 CRLF 和最后一个多字节字符。
  if (read(offset) === 10 && read(offset - unit) === 13) return offset - unit;
  if (wide) {
    if (read(offset) >= 0xdc00 && read(offset) <= 0xdfff) return offset - unit;
  } else if (encoding === 'utf-8') {
    while (offset > 0 && (bytes[offset] & 0xc0) === 0x80) offset--;
  } else {
    // GB18030 的尾字节可能看似首字节，从前一个明确的 ASCII 分隔符开始定位。
    let i = offset;
    while (i > 0 && bytes[i - 1] >= 0x30) i--;
    while (i < offset) {
      const width = bytes[i] < 0x81 ? 1 : bytes[i + 1] >= 0x30 && bytes[i + 1] <= 0x39 ? 4 : 2;
      if (i + width > offset) return i;
      i += width;
    }
  }
  return offset;
}

export const readText: ProjectFiles['readText'] = (file, page, encoding) => readTextPart(file, page, encoding);

export async function readTextPart(file: ReadPath, page: number | 'compare' = 0, previousEncoding?: TextEncoding, read = readPart) {
  const index = page === 'compare' ? 0 : page;
  let start = 0;
  const result = await read(file, size => {
    if (!Number.isInteger(index) || index < 0 || (index && index * partSize >= size)) {
      throw new ProjectFileError('文件大小已变化，请重新载入');
    }
    if (size <= editableTextLimit) return { start: 0, end: size };
    start = Math.max(0, index * partSize - lookAhead);
    return { start, end: Math.min(size, (index + 1) * partSize + lookAhead) };
  }, page === 'compare' ? diffFileLimit : file?.kind === 'upload' ? undefined : Number.MAX_SAFE_INTEGER);
  if ('error' in result) return result;
  const { bytes, size } = result;
  return fileOperation(invalidText, async () => {
    if (size > editableTextLimit) {
      const encoding = index ? previousEncoding ?? 'utf-8' : encodingOf(bytes);
      const from = index * partSize - start;
      const slice = (enc: TextEncoding) => bytes.subarray(boundary(bytes, from, enc), boundary(bytes, from + partSize, enc));
      let part = decode(slice(encoding), encoding, !index);
      if (part.encoding !== encoding) part = decode(slice(part.encoding), part.encoding, !index);
      return { text: part.text, size, encoding: part.encoding, version: size + ':' + result.modified, readOnly: '分段只读',
        page: { index, count: Math.ceil(size / partSize) } };
    }
    const { text, encoding, lineBreak, bom, mixed } = decode(bytes);
    const lineEndings = mixed ? decodeBytes(bytes, encoding).replace(/\r\n|[^\r\n]+/g, part => part === '\r\n' ? 'B' : '') : undefined;
    return { text, lineEndings, size, encoding, format: { encoding, lineBreak, bom }, version: digest(bytes), readOnly: result.readOnly };
  });
}

function restoreBreaks(text: string, endings?: string) {
  const invalid = '换行信息不完整，未覆盖原文件';
  if (typeof endings !== 'string' || /[^B\r\n]/.test(endings)) throw new ProjectFileError(invalid);
  let i = 0;
  const content = text.replace(/\n/g, (_, offset: number) => {
    const ending = endings[i++];
    if (!ending) throw new ProjectFileError(invalid);
    // 删除两行之间的正文后，独立的 CR 和 LF 不能合成一个换行。
    if (ending === '\n' && endings[i - 2] === '\r' && text[offset - 1] === '\n') return '\r\n';
    return ending === 'B' ? '\r\n' : ending;
  });
  if (i !== endings.length) throw new ProjectFileError(invalid);
  return content;
}

function encode(file: Snapshot, { text, version, lineEndings }: TextDraft) {
  requireVersion(file, version);
  const { lineBreak, bom, mixed, encoding } = decode(file.bytes);
  const content = mixed ? restoreBreaks(text, lineEndings) : text.replaceAll('\n', lineBreak);
  let bytes: Buffer;
  if (encoding === 'gb18030') {
    if (!iconv.encode(decodeBytes(file.bytes, encoding), encoding).equals(file.bytes)) {
      throw new ProjectFileError('原文件无法按 GB18030 无损写回，未覆盖原文件');
    }
    bytes = iconv.encode(content, encoding);
    if (decodeBytes(bytes, encoding) !== content) throw new ProjectFileError('新内容无法用 GB18030 表示，未覆盖原文件');
  } else {
    bytes = Buffer.from(bom + content, encoding === 'utf-8' ? 'utf8' : 'utf16le');
  }
  if (encoding === 'utf-16be') bytes.swap16();
  if (bytes.length > editableTextLimit) throw new ProjectFileError('修改后超过 16 MB，无法保存');
  return { bytes, format: { encoding, lineBreak, bom } };
}

export const list: ProjectFiles['list'] = location => {
  if (location?.kind === 'ssh') return listProjectDirectory(location.target, location.relative);
  return fileOperation('无法读取目录，请检查路径或权限', () => listLocal(location?.kind === 'local' && location.path));
};

export const saveText: ProjectFiles['saveText'] = async (location, draft) => {
  const { text, version } = draft ?? {};
  if (typeof text !== 'string' || /[\0\r]/.test(text) || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
    return { error: '无法保存，请检查文件内容或重新打开' };
  }
  if (text.length > editableTextLimit) return { error: '修改后超过 16 MB，无法保存' };
  const error = '保存失败，请检查文件位置和写入权限';
  if (location?.kind === 'ssh') return withProjectPath(location.target, location.relative, error, async (sftp, path) => {
    const file = await readSnapshot(sftp, path, editableTextLimit);
    const { bytes, format } = encode(file, draft);
    const saved = await replaceSnapshot(sftp, path, file, bytes, editableTextLimit);
    return { ...saved, size: bytes.length, format };
  });
  return fileOperation(error, async () => {
    const file = await readLocal(location?.kind === 'local' && location.path, editableTextLimit);
    const { bytes, format } = encode(file, draft);
    const saved = await replaceLocal(file, bytes, editableTextLimit);
    return { ...saved, size: bytes.length, format };
  });
};
