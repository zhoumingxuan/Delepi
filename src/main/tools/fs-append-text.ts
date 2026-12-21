import { createHash } from 'node:crypto';
import { createTextDecoder, TextDecodingError } from './text-encoding';
import { fileTool, type FileStats, type ToolFileSystem } from './file-system';

import { buildToolResult, type ToolResult } from './result';
import { ensureErrorMessage, normalizeString } from '../utils/index';
import {
  ERR_ABORTED,
  ERR_APPEND_VERIFY_FAILED,
  ERR_FILE_NOT_FOUND,
  ERR_FILE_READ_ERROR,
  ERR_INVALID_ARGUMENT,
  ERR_NOT_TEXT_FILE,
  ERR_OK,
  ERR_PATH_NOT_FILE,
  ERR_UNSUPPORTED_ENCODING,
  ERR_WRITE_FILE_ERROR,
} from '../constants';

type FsAppendTextInput = {
  path?: unknown;
  content?: unknown;
  ensure_leading_newline?: unknown;
};

/** 单次全文件扫描的实测统计（行数按 CRLF / LF / 孤立 CR 三态口径统计） */
type FileTextStats = {
  /** 文件总字节数（实测） */
  size: number;
  /** 行数：空文件 0；非空 =（0x0A 个数 + 孤立 0x0D 个数）+（末字节非 0x0A/0x0D ? 1 : 0），只含 BOM 的文件计 1 行 */
  lineCount: number;
  /** 0x0A 总数 */
  newlineCount: number;
  /** 其中前一字节为 0x0D 的数量（CRLF 数量） */
  crlfCount: number;
  /** 孤立 0x0D 数量（其后一字节不是 0x0A；文件末尾的 0x0D 也计为孤立 CR） */
  crOnlyCount: number;
  /** 文件末字节；空文件为 null */
  lastByte: number | null;
};

type ScanOutcome =
  | { ok: true; stats: FileTextStats }
  | { ok: false; code: string; message: string; convert?: boolean };

class ScanError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** 解析布尔开关：未传/空 → undefined（走默认值）；true/false 及其字符串形式 → 布尔；其余 → null（非法） */
function parseBooleanOption(value: unknown): boolean | null | undefined {
  if (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return undefined;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();

    if (lower === 'true') {
      return true;
    }
    if (lower === 'false') {
      return false;
    }
  }
  return null;
}

// 常规 UTF-8 直接扫描原字节。转码时按相同口径扫描待写入的 UTF-8 字节。
async function scanTextFile(
  fs: ToolFileSystem,
  filePath: string,
  signal?: AbortSignal,
  convert?: (source: Buffer, utf8: Buffer) => Promise<void>,
): Promise<ScanOutcome> {
  const stream = fs.createReadStream(filePath, { highWaterMark: fs.scanChunkBytes });
  let decoder: ReturnType<typeof createTextDecoder> | undefined;
  let size = 0;
  let newlineCount = 0;
  let crlfCount = 0;
  let crOnlyCount = 0;
  let pendingCrAtChunkEnd = false;
  let lastByte: number | null = null;

  try {
    for await (const chunk of stream) {
      if (signal?.aborted) {
        stream.destroy();
        return { ok: false, code: ERR_ABORTED, message: '文本追加已取消' };
      }

      const source = chunk as Buffer;
      if (!source.length) continue;
      decoder ??= createTextDecoder(source, !!convert);
      if (!convert && decoder.converted) {
        return { ok: false, convert: true, code: ERR_UNSUPPORTED_ENCODING, message: '文件需要转码' };
      }
      const text = decoder.decode(source);
      if (text.includes('\0')) {
        return { ok: false, code: ERR_NOT_TEXT_FILE, message: '文件含二进制内容，无法追加文本' };
      }
      const buffer = convert ? Buffer.from(text) : source;
      if (convert) await convert(source, buffer);
      if (!buffer.length) continue;

      let newlineIndex = buffer.indexOf(0x0a);

      while (newlineIndex !== -1) {
        newlineCount += 1;

        const previousByte = newlineIndex > 0 ? buffer[newlineIndex - 1] : lastByte;

        if (previousByte === 0x0d) {
          crlfCount += 1;
        }

        newlineIndex = buffer.indexOf(0x0a, newlineIndex + 1);
      }

      if (pendingCrAtChunkEnd) {
        // 上一分块末字节为 0x0D：由本分块首字节判定其是 CRLF 还是孤立 CR
        if (buffer[0] !== 0x0a) {
          crOnlyCount += 1;
        }
        pendingCrAtChunkEnd = false;
      }

      let crIndex = buffer.indexOf(0x0d);

      while (crIndex !== -1) {
        if (crIndex === buffer.length - 1) {
          // 0x0D 落在分块末字节，延后到下一分块首字节判定。
          pendingCrAtChunkEnd = true;
        } else if (buffer[crIndex + 1] !== 0x0a) {
          crOnlyCount += 1;
        }

        crIndex = buffer.indexOf(0x0d, crIndex + 1);
      }

      lastByte = buffer[buffer.length - 1];
      size += buffer.length;
    }

    // 文件末字节为 0x0D（分块末字节延后判定且无后续分块）→ 计为孤立 CR
    if (pendingCrAtChunkEnd) {
      crOnlyCount += 1;
    }

    decoder?.decode();
  } catch (error) {
    if (error instanceof TextDecodingError) {
      return { ok: false, code: ERR_UNSUPPORTED_ENCODING, message: error.message, convert: error.retryAsGb18030 };
    }
    if (convert) throw error;
    const message = ensureErrorMessage(error);

    if (message === ERR_ABORTED) {
      return { ok: false, code: ERR_ABORTED, message: '文本追加已取消' };
    }

    return {
      ok: false,
      code: ERR_FILE_READ_ERROR,
      message: `目标文件读取失败：${message}`,
    };
  }

  return {
    ok: true,
    stats: {
      size,
      lineCount:
        size > 0
          ? newlineCount + crOnlyCount + (lastByte === 0x0a || lastByte === 0x0d ? 0 : 1)
          : 0,
      newlineCount,
      crlfCount,
      crOnlyCount,
      lastByte,
    },
  };
}

/**
 * 换行风格探测（三态多数决）：CRLF / 裸 LF / 孤立 CR 三者中严格多数者胜出，任一平票一律回退 LF；
 * 文件不含任何换行符（含 0 字节空文件）时按运行平台兜底（win32 → CRLF，其它 → LF），不写死单一换行符。
 */
function resolveTargetNewline(stats: FileTextStats, platform: NodeJS.Platform): string {
  if (stats.newlineCount === 0 && stats.crOnlyCount === 0) {
    return platform === 'win32' ? '\r\n' : '\n';
  }

  const bareLfCount = stats.newlineCount - stats.crlfCount;

  if (stats.crlfCount > bareLfCount && stats.crlfCount > stats.crOnlyCount) {
    return '\r\n';
  }

  if (stats.crOnlyCount > stats.crlfCount && stats.crOnlyCount > bareLfCount) {
    return '\r';
  }

  return '\n';
}

/** content 换行规范化：CRLF→LF → 剩余孤立 CR→LF → LF→目标换行符；不 trim、不补空格、不做转义 */
function normalizeAppendContent(content: string, targetNewline: string): string {
  const unified = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return targetNewline === '\n' ? unified : unified.replace(/\n/g, targetNewline);
}

/**
 * lines_added 精确算法（独立计算，不取 lines_after - lines_before，供写后恒等式校验使用）。
 * 记追加前字节串 B、本次实际写入字节串 A，行数函数
 *   L(P) = 0（P 为空）/（0x0A 个数 + 孤立 0x0D 个数）+（末字节非 0x0A 且非 0x0D ? 1 : 0）（P 非空）。
 * 当 |A| = 0 时 L 不变，增量为 0；当 |A| > 0 时 L(B||A) = N_B + N_A - M +（A 末字节为 0x0A 或 0x0D ? 0 : 1），
 *   M =（B 末字节为 0x0D 且 A 首字节为 0x0A ? 1 : 0，此时两者合并为 1 个 CRLF）；
 * 故增量 = L(A) -（B 为空 ? 0 :（B 末字节为 0x0A 或 0x0D ? 0 : 1））- M。
 */
function computeLinesAdded(options: {
  sizeBefore: number;
  lastByteBefore: number | null;
  appendedLength: number;
  appendedStartsWithLf: boolean;
  appendedNewlineCount: number;
  appendedEndsWithNewline: boolean;
}): number {
  if (options.appendedLength === 0) {
    return 0;
  }

  const appendedLineCount =
    options.appendedNewlineCount + (options.appendedEndsWithNewline ? 0 : 1);

  if (options.sizeBefore === 0) {
    return appendedLineCount;
  }

  const linesBeforeTail =
    options.lastByteBefore === 0x0a || options.lastByteBefore === 0x0d ? 0 : 1;
  // 追加前末字节为 0x0D 且追加首字节为 0x0A 时，拼接后合并为 1 个 CRLF：
  // 原末尾孤立 CR 不再独立成行，需扣除 1，否则写后恒等式必然失败
  const mergedCrlfCount =
    options.lastByteBefore === 0x0d && options.appendedStartsWithLf ? 1 : 0;

  return appendedLineCount - linesBeforeTail - mergedCrlfCount;
}

function prepareAppend(before: FileTextStats, platform: NodeJS.Platform, contentText: string, ensureLeadingNewline: boolean) {
  const targetNewline = resolveTargetNewline(before, platform);
  // 末尾为 0x0A 或孤立 0x0D 都视为「末尾已是换行」，避免补出 "\r\r\n" 之类的空行
  const fileEndsWithNewline = before.lastByte === 0x0a || before.lastByte === 0x0d;
  const needsLeadingNewline =
    ensureLeadingNewline &&
    before.size > 0 &&
    !fileEndsWithNewline &&
    !contentText.startsWith('\n') &&
    !contentText.startsWith('\r');
  const appendBuffer = Buffer.from(
    (needsLeadingNewline ? targetNewline : '') +
      normalizeAppendContent(contentText, targetNewline),
    'utf8',
  );
  const appendedNewlineByte = targetNewline === '\r' ? 0x0d : 0x0a;
  let appendedNewlineCount = 0;
  let appendNewlineIndex = appendBuffer.indexOf(appendedNewlineByte);

  while (appendNewlineIndex !== -1) {
    appendedNewlineCount += 1;
    appendNewlineIndex = appendBuffer.indexOf(appendedNewlineByte, appendNewlineIndex + 1);
  }

  const linesAdded = computeLinesAdded({
    sizeBefore: before.size,
    lastByteBefore: before.lastByte,
    appendedLength: appendBuffer.length,
    appendedStartsWithLf: appendBuffer.length > 0 && appendBuffer[0] === 0x0a,
    appendedNewlineCount,
    appendedEndsWithNewline:
      appendBuffer.length > 0 &&
      appendBuffer[appendBuffer.length - 1] === appendedNewlineByte,
  });

  return { before, appendBuffer, linesAdded };
}

/** 把 errno 错误码映射为工具错误码与文案（与 fs_stat 的只读分支口径一致） */
function buildFileAccessErrorResult(error: unknown): ToolResult {
  const errnoCode =
    error && typeof error === 'object' && typeof (error as NodeJS.ErrnoException).code === 'string'
      ? ((error as NodeJS.ErrnoException).code as string)
      : '';

  if (errnoCode === 'ENOENT' || errnoCode === 'ENOTDIR') {
    return buildToolResult({
      success: false,
      code: ERR_FILE_NOT_FOUND,
      message: '文件不存在,请确认输入的path参数是否存在问题',
    });
  }

  if (errnoCode === 'EACCES' || errnoCode === 'EPERM') {
    return buildToolResult({
      success: false,
      code: ERR_FILE_READ_ERROR,
      message: '无权限访问该路径,请确认当前运行环境的访问权限',
    });
  }

  return buildToolResult({
    success: false,
    code: ERR_FILE_READ_ERROR,
    message: `路径信息读取失败：${ensureErrorMessage(error)}`,
  });
}

/**
 * fs_append_text 主入口：把一段文本【只追加】到单个纯文本文件的末尾（不覆盖、不插入、不截断）。
 * - path 必填：已存在的普通文件绝对路径，写入时使用 realpath 解析后的绝对路径；
 * - content 必填：要追加的文本，写入前按目标换行风格规范化，不 trim、不补空格、不做转义；
 * - ensure_leading_newline（补齐换行开关）可选，默认 true：目标文件非空、末尾不是换行字节、
 *   且 content 开头第一个字符不是换行符时，写入前自动补一个目标换行符；文件为空（0 字节）时任何情况下都不补；
 * - UTF-8 直接追加。其他可识别编码与追加内容一并转存 UTF-8。
 * - 返回恰好四个字段：lines_before / lines_added / lines_after / file_path，且 lines_after 为写后重新完整扫描实测；
 *   若实测不满足 lines_before + lines_added = lines_after，返回 APPEND_VERIFY_FAILED 而不是破坏恒等式的数据。
 */
export const fsAppendText = fileTool(async (input, context, fs) => {
  const { stat, realpath, appendFile } = fs;
  const resolvedInput =
    input && typeof input === 'object' ? (input as FsAppendTextInput) : {};

  if (context.signal?.aborted) {
    return buildToolResult({
      success: false,
      code: ERR_ABORTED,
      message: '文本追加已取消',
    });
  }

  const pathRaw = normalizeString(resolvedInput.path);

  if (!pathRaw) {
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message: 'path 必填：要追加文本的【纯文本文件】绝对路径',
    });
  }

  if (!fs.isAbsolute(pathRaw)) {
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message:
        'path 必须为绝对路径：请提供当前运行平台可识别的绝对路径',
    });
  }

  const contentText =
    resolvedInput.content === undefined || resolvedInput.content === null
      ? ''
      : String(resolvedInput.content);

  if (/[\0\uD800-\uDFFF]/u.test(contentText)) {
    return buildToolResult({ success: false, code: ERR_INVALID_ARGUMENT, message: '追加内容必须是有效的纯文本' });
  }

  if (contentText.length === 0) {
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message: 'content 必填：要追加的文本不能为空',
    });
  }

  const parsedEnsureLeadingNewline = parseBooleanOption(
    resolvedInput.ensure_leading_newline,
  );

  if (parsedEnsureLeadingNewline === null) {
    return buildToolResult({
      success: false,
      code: ERR_INVALID_ARGUMENT,
      message: 'ensure_leading_newline 必须为布尔值（true/false）',
    });
  }

  const ensureLeadingNewline = parsedEnsureLeadingNewline ?? true;
  const targetPath = fs.resolve(pathRaw);
  let fileStat: FileStats;

  try {
    fileStat = await stat(targetPath);
  } catch (error) {
    return buildFileAccessErrorResult(error);
  }

  if (!fileStat.isFile()) {
    return buildToolResult({
      success: false,
      code: ERR_PATH_NOT_FILE,
      message: '路径不是文件,请确认输入的path参数是否存在问题',
    });
  }

  let realPath: string;

  try {
    realPath = await realpath(targetPath);
  } catch (error) {
    return buildToolResult({
      success: false,
      code: ERR_FILE_READ_ERROR,
      message: `目标文件路径解析失败：${ensureErrorMessage(error)}`,
    });
  }

  const { signal } = context;
  const scan = await scanTextFile(fs, realPath, signal);
  const prepare = (stats: FileTextStats) => prepareAppend(stats, fs.platform, contentText, ensureLeadingNewline);
  let plan: ReturnType<typeof prepare>;
  try {
    signal?.throwIfAborted();
    if (scan.ok) {
      plan = prepare(scan.stats);
      await appendFile(realPath, plan.appendBuffer, plan.before.size);
    } else if (scan.convert) {
      // 按块转存到同目录临时文件。提交前复核源文件，避免覆盖同时追加的日志。
      const source = createHash('sha256');
      plan = await fs.replaceFile(realPath, async write => {
        const converted = await scanTextFile(fs, realPath, signal, async (raw, utf8) => {
          source.update(raw);
          if (utf8.length) await write(utf8);
        });
        if (!converted.ok) throw new ScanError(converted.code, converted.message);
        const result = prepare(converted.stats);
        await write(result.appendBuffer);
        return result;
      }, async original => {
        if (fileStat.size !== original.size || fileStat.mtime?.getTime() !== original.mtime?.getTime()) {
          throw new Error('原文件已更改，未覆盖');
        }
        const current = createHash('sha256');
        for await (const chunk of fs.createReadStream(realPath, { highWaterMark: fs.scanChunkBytes })) {
          signal?.throwIfAborted();
          current.update(chunk);
        }
        if (!current.digest().equals(source.digest())) throw new Error('原文件已更改，未覆盖');
      }, signal);
    } else {
      return buildToolResult({ success: false, code: scan.code, message: scan.message });
    }
  } catch (error) {
    if (signal?.aborted) return buildToolResult({ success: false, code: ERR_ABORTED, message: '文本追加已取消' });
    if (error instanceof ScanError) {
      return buildToolResult({ success: false, code: error.code, message: error.message });
    }
    return buildToolResult({
      success: false,
      code: ERR_WRITE_FILE_ERROR,
      message: '文本追加写入失败：' + ensureErrorMessage(error),
    });
  }

  const { before, linesAdded } = plan;
  const afterScan = await scanTextFile(fs, realPath, context.signal);

  if (!afterScan.ok) {
    return buildToolResult({
      success: false,
      code: afterScan.code,
      message: afterScan.code === ERR_UNSUPPORTED_ENCODING ? '追加后文件编码已变化，请重新读取' : `追加后重新实测失败：${afterScan.message}`,
    });
  }

  const after = afterScan.stats;

  if (before.lineCount + linesAdded !== after.lineCount) {
    return buildToolResult({
      success: false,
      code: ERR_APPEND_VERIFY_FAILED,
      message:
        `追加后行数恒等式校验失败：lines_before(${before.lineCount}) + ` +
        `lines_added(${linesAdded}) ≠ lines_after(${after.lineCount})，` +
        '目标文件可能在追加期间被其它进程改写',
    });
  }

  return buildToolResult({
    success: true,
    code: ERR_OK,
    message: `文本追加完成：${before.lineCount} 行 → ${after.lineCount} 行（新增 ${linesAdded} 行）${scan.ok ? '' : '，已转存为 UTF-8'}`,
    data: {
      lines_before: before.lineCount,
      lines_added: linesAdded,
      lines_after: after.lineCount,
      file_path: realPath,
    },
  });
});
