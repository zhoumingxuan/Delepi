import path from 'node:path';
import { formatPatch } from 'diff';
import {
  ERR_ABORTED, ERR_FILE_NOT_FOUND, ERR_FILE_READ_ERROR, ERR_INVALID_ARGUMENT, ERR_NOT_TEXT_FILE,
  ERR_OK, ERR_UNSUPPORTED_ENCODING, ERR_WRITE_FILE_ERROR, MAX_OUTPUT_LENGTH,
} from '../constants';
import { editableTextLimit } from '../modules/project-files/common';
import { readLocal, replaceLocal } from '../modules/project-files/local';
import { projectDirectoryPath, withProjectSftp } from '../modules/ssh/client';
import { readSnapshot, replaceSnapshot } from '../modules/ssh/project-file';
import { decodeForEdit, TextDecodingError } from './text-encoding';
import { buildToolResult, type ToolResult } from './result';
import type { ToolRuntimeContext } from './runtime-context';

type Edit = { path: string; start_line: number; end_line?: number; new_content?: string };
const fields = new Set(['path', 'start_line', 'end_line', 'new_content']);
const fail = (code: string, message: string) => buildToolResult({ success: false, code, message });
const invalid = (message: string) => fail(ERR_INVALID_ARGUMENT, message);

function parseEdit(input: unknown): Edit | ToolResult {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !fields.has(key))) return invalid('仅接受 path、start_line、end_line 和 new_content');
  const args = input as Edit;
  const { path: file, start_line: start, end_line: end, new_content: content } = args;
  if (typeof file !== 'string' || !file.trim() || /[\0\r\n]/.test(file)) return invalid('请指定有效的文件路径');
  if (!Number.isSafeInteger(start) || start < 1) return invalid('start_line 必须为正整数');
  if ('end_line' in args && (typeof end !== 'number' || !Number.isSafeInteger(end) || end < start)) return invalid('end_line 必须为不小于 start_line 的整数');
  if ('new_content' in args && (typeof content !== 'string' || /[\0\uD800-\uDFFF]/u.test(content))) {
    return invalid('new_content 必须是有效的纯文本字符串');
  }
  if (end === undefined && !content) return invalid('插入时必须提供非空 new_content，删除时请指定 end_line');
  return args;
}

// 编辑行号兼容 LF、CRLF、独立 CR。只记录两个切点，不为每一行分配对象。
function locate(text: string, start: number, end: number) {
  let count = 0, from = 0, to = 0;
  let eol = '\n';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r' || text[i] === '\n') {
      const crlf = text[i] === '\r' && text[i + 1] === '\n';
      if (count < start) eol = crlf ? '\r\n' : text[i];
      if (crlf) i++;
    } else if (i + 1 < text.length) continue;
    count++;
    if (count === start - 1) from = i + 1;
    if (count === end) to = i + 1;
  }
  return { count, from, to, eol };
}

function lineStart(text: string, pos: number) {
  return pos <= 0 ? 0 : text.lastIndexOf('\n', pos - 1) + 1;
}

function nextLine(text: string, pos: number) {
  const index = text.indexOf('\n', pos);
  return index < 0 ? text.length : index + 1;
}

function patchLines(text: string) {
  let count = Number(!!text && !text.endsWith('\n'));
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++;
  return count;
}

function previewLine(line: string) {
  if (line.length <= 512) return line;
  const head = line.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '');
  const tail = line.slice(-256).replace(/^[\uDC00-\uDFFF]/, '');
  return head + '… 行内省略 …' + tail;
}

// Unified diff 以 LF 划分物理行。按已知切点对齐，重复行不会让变更位置漂移。
// 起止位置位于物理行内时，将整行纳入变更，保留 BOM、独立 CR 和末行换行状态。
function editDiff(name: string, before: string, after: string, from: number, to: number) {
  const delta = after.length - before.length;
  const start = lineStart(before, from);
  const end = lineStart(before, to) === to && lineStart(after, to + delta) === to + delta
    ? to : nextLine(before, to);
  let left = start, right = end;
  for (let i = 0; i < 3; i++) {
    left = lineStart(before, left - 1);
    right = nextLine(before, right);
  }
  const first = patchLines(before.slice(0, left)) + 1;
  const blocks = [
    [' ', before.slice(left, start)], ['-', before.slice(start, end)],
    ['+', after.slice(start, end + delta)], [' ', before.slice(end, right)],
  ].map(([sign, text]) => ({ sign, text, count: patchLines(text) }));
  const context = blocks[0].count + blocks[3].count;
  const header = {
    oldStart: first, oldLines: context + blocks[1].count,
    newStart: first, newLines: context + blocks[2].count,
  };
  const render = (compact: boolean) => {
    const lines: string[] = [];
    for (const { sign, text, count } of blocks) {
      let offset = 0;
      for (let i = 0; i < count; i++) {
        if (compact && i === 4 && count > 8) {
          lines.push('… 省略 ' + (count - 8) + ' 行 …');
          offset = text.length;
          for (let j = 0; j < 4; j++) offset = lineStart(text, offset - 1);
          i = count - 4;
        }
        const next = nextLine(text, offset);
        const line = text.slice(offset, text[next - 1] === '\n' ? next - 1 : next);
        lines.push(sign + (compact ? previewLine(line) : line));
        offset = next;
      }
      if (text && !text.endsWith('\n')) lines.push('\\ No newline at end of file');
    }
    return formatPatch({
      oldFileName: 'a/' + name, newFileName: 'b/' + name, oldHeader: undefined, newHeader: undefined,
      hunks: [{ ...header, lines }],
    });
  };
  // 不生成或保存超长补丁。预览始终保留原始行号范围、切点两侧的上下文和增删内容首尾。
  if (blocks.reduce((n, b) => n + b.text.length, 0) <= MAX_OUTPUT_LENGTH) {
    const diff = render(false);
    if (diff.length <= MAX_OUTPUT_LENGTH) return { diff, diff_truncated: false };
  }
  return { diff: render(true), diff_truncated: true };
}

async function editFile(file: string, name: string, args: Edit, original: { bytes: Buffer; readOnly?: string },
  save: (bytes: Buffer) => Promise<unknown>, signal?: AbortSignal): Promise<ToolResult> {
  const { bytes, readOnly } = original;
  if (readOnly) return fail(ERR_WRITE_FILE_ERROR, readOnly);
  let decoded;
  try {
    decoded = decodeForEdit(bytes);
  } catch (error) {
    if (!(error instanceof TextDecodingError)) throw error;
    return fail(ERR_UNSUPPORTED_ENCODING, error.message);
  }
  const { text, bom, converted } = decoded;
  if (text.includes('\0')) return fail(ERR_NOT_TEXT_FILE, '文件含二进制内容，无法按行编辑');
  const { start_line: start, end_line: end, new_content: content } = args;
  const last = end ?? start - 1;
  const { from, to, count, eol } = locate(text, start, last);
  if (last > count) return invalid(`文件共 ${count} 行，${end === undefined ? '插入位置最多为第 ' + (count + 1) + ' 行' : '删除或替换范围超出文件'}`);
  const terminated = /[\r\n]$/.test(text);
  const append = start === count + 1 && count > 0 && !terminated;
  let replacement = (content ?? '').replace(/\r\n|[\r\n]/g, eol);
  if (replacement && (last < count || terminated) && !replacement.endsWith(eol)) replacement += eol;
  const inserted = locate(replacement, 1, 0).count;
  if (append) replacement = eol + replacement;
  // 切点两侧的独立 CR 和 LF 不能拼成一个换行符，否则会吞掉空行。
  if (text[from - 1] === '\r' && replacement.startsWith('\n')) replacement = '\r' + replacement;
  if (text[to] === '\n' && (replacement ? replacement.endsWith('\r') : text[from - 1] === '\r')) replacement += '\r';
  const next = text.slice(0, from) + replacement + text.slice(to);
  const operation = end === undefined ? 'insert' : content === undefined ? 'delete' : 'replace';
  const base = { operation, file_path: file, start_line: start, lines_before: count };
  signal?.throwIfAborted();
  if (Buffer.byteLength(next) + (bom ? 3 : 0) > editableTextLimit) return invalid('编辑后文件超过 16 MiB');
  if (next === text) {
    if (converted) await save(Buffer.from(next));
    return buildToolResult({ success: true, code: ERR_OK, message: converted ? '正文未变化，已转存为 UTF-8' : '文件内容未变化',
      data: { ...base, lines_deleted: 0, lines_added: 0, lines_after: count, diff: '', diff_truncated: false } });
  }

  const deleted = last - start + 1;
  const after = count - deleted + inserted;
  const patch = editDiff(name, bom + text, bom + next, bom.length + from, bom.length + to);
  signal?.throwIfAborted();
  await save(Buffer.from(bom + next));
  return buildToolResult({
    success: true, code: ERR_OK,
    message: `第 ${start} 行起删除 ${deleted} 行，插入 ${inserted} 行${converted ? '，已转存为 UTF-8' : ''}${patch.diff_truncated ? '。差异仅显示节选' : ''}`,
    data: { ...base, lines_deleted: deleted, lines_added: inserted, lines_after: after, ...patch },
  });
}

export async function fsEditText(input: unknown, context: ToolRuntimeContext): Promise<ToolResult> {
  const args = parseEdit(input);
  if ('success' in args) return args;
  const { executionTarget: target, signal } = context;
  let writing = false;
  try {
    signal?.throwIfAborted();
    if (target?.kind === 'ssh') {
      if (/^(?:[a-z]:|\\)/i.test(args.path)) return invalid('请提供目标环境中的文件路径');
      return await withProjectSftp(target.ssh, async (sftp, beginWrite) => {
        const root = await projectDirectoryPath(sftp, target.ssh.directory);
        const file = args.path.startsWith('~/') ? await projectDirectoryPath(sftp, args.path) : path.posix.resolve(root, args.path);
        const original = await readSnapshot(sftp, file, editableTextLimit);
        return editFile(file, patchName(path.posix, file, root), args, original, bytes => {
          beginWrite();
          writing = true;
          return replaceSnapshot(sftp, file, original, bytes, editableTextLimit, signal);
        }, signal);
      }, signal);
    }
    const root = target?.projectDirectory;
    if (!path.isAbsolute(args.path) && !root) return invalid('未绑定项目时请提供本机绝对路径');
    const file = path.resolve(root ?? '', args.path);
    const original = await readLocal(file, editableTextLimit);
    return await editFile(file, patchName(path, file, root), args, original, bytes => {
      writing = true;
      return replaceLocal(original, bytes, editableTextLimit, signal);
    }, signal);
  } catch (error) {
    if (signal?.aborted) return fail(ERR_ABORTED, '文本编辑已取消');
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 2) return fail(ERR_FILE_NOT_FOUND, '目标文件不存在');
    return fail(writing ? ERR_WRITE_FILE_ERROR : ERR_FILE_READ_ERROR, error instanceof Error ? error.message : '文本编辑失败');
  }
}

function patchName(paths: typeof path, file: string, root?: string) {
  const relative = root && paths.relative(root, file);
  return relative && relative.length <= 1024 && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative)
    ? relative.split(paths.sep).join('/') : paths.basename(file);
}
