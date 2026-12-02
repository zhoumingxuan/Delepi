/** core 层通用 MIME 解析：只依赖标准库，不引用第三方运行时依赖，也不引用项目内业务模块 */

/** 正文纯文本的默认截断上限（字符数） */
export const MAX_BODY_TEXT_CHARS = 25_000;

/** 一个 MIME 部分：已解析的头部与未解码的原始正文 */
export interface MimePart {
  headers: Record<string, string>;
  body: Buffer;
}

/** content-type 解析结果：主类型与参数表 */
export interface ParsedContentType {
  type: string;
  params: Record<string, string>;
}

/** 原始 MIME 字节的解析结果：头部、正文纯文本与根 content-type */
export interface ParsedMimeMessage {
  headers: Record<string, string>;
  bodyText: string;
  contentType: string;
}

const CHARSET_ALIASES: Record<string, string> = {
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  ascii: 'utf-8',
  'us-ascii': 'utf-8',
  gb2312: 'gb18030',
  'gb2312-80': 'gb18030',
  gbk: 'gb18030',
  gb18030: 'gb18030',
  big5: 'big5',
  'big-5': 'big5',
  latin1: 'iso-8859-1',
  'iso-8859-1': 'iso-8859-1',
  'windows-1252': 'windows-1252',
  'utf-16': 'utf-16le',
  'utf-16le': 'utf-16le',
  utf16: 'utf-16le',
};

const decoderSupportCache = new Map<string, boolean>();

/** 判断当前运行时是否内置该字符集解码器，结果按标签缓存 */
export function isCharsetDecodable(label: string): boolean {
  const cached = decoderSupportCache.get(label);
  if (cached !== undefined) {
    return cached;
  }
  let ok = false;
  try {
    new TextDecoder(label);
    ok = true;
  } catch {
    ok = false;
  }
  decoderSupportCache.set(label, ok);
  return ok;
}

/** 把字符集标签归一为解码器可直接使用的标准标签，空值按 utf-8 处理 */
export function normalizeCharset(charset: string | undefined): string {
  const raw = String(charset ?? '').trim().toLowerCase().replace(/^"|"$/g, '');
  if (!raw) {
    return 'utf-8';
  }
  return CHARSET_ALIASES[raw] ?? raw;
}

/** 按请求字符集、utf-8、iso-8859-1 的顺序尝试解码，全部不可用时回落 latin1 */
export function decodeBytesWithCharset(body: Buffer, charset: string | undefined): string {
  const requested = normalizeCharset(charset);
  const candidates = [requested];
  if (!candidates.includes('utf-8')) {
    candidates.push('utf-8');
  }
  if (!candidates.includes('iso-8859-1')) {
    candidates.push('iso-8859-1');
  }
  for (const label of candidates) {
    if (!isCharsetDecodable(label)) {
      continue;
    }
    try {
      return new TextDecoder(label, { fatal: false }).decode(body);
    } catch {
    }
  }
  return body.toString('latin1');
}

/** 把 Buffer 或字符串按 latin1 视图取回文本，作为传输编码解码前的统一入口 */
function toRawText(input: Buffer | string): string {
  return typeof input === 'string' ? input : input.toString('latin1');
}

/** 把头部令牌归一为空值安全的小写形式，并去掉首尾空白 */
function normalizeToken(value: string | undefined): string {
  return String(value ?? '').trim().toLowerCase();
}

/** 把 quoted-printable 文本逐字符还原为字节，不构成合法转义的 = 按原字符保留 */
function decodeQpTokenBytes(text: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '=') {
      const hex = text.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
      bytes.push(0x3d);
      continue;
    }
    const code = text.charCodeAt(i);
    bytes.push(code > 0xff ? 0x3f : code);
  }
  return Buffer.from(bytes);
}

/** 把 quoted-printable 内容解码为原始字节，先去掉软换行 */
export function decodeQuotedPrintable(input: Buffer | string): Buffer {
  const withoutSoftBreaks = toRawText(input).replace(/=\r\n/g, '').replace(/=\n/g, '');
  return decodeQpTokenBytes(withoutSoftBreaks);
}

/** 把 base64 内容解码为原始字节，不属于 base64 字母表的字符一律忽略 */
export function decodeBase64Body(input: Buffer | string): Buffer {
  const cleaned = toRawText(input).replace(/[^A-Za-z0-9+/=]/g, '');
  if (!cleaned) {
    return Buffer.alloc(0);
  }
  return Buffer.from(cleaned, 'base64');
}

/** 按 content-transfer-encoding 选择解码方式，未识别的编码原样返回 */
export function decodeTransferEncoding(body: Buffer, encoding: string | undefined): Buffer {
  const normalized = normalizeToken(encoding);
  if (normalized === 'base64') {
    return decodeBase64Body(body);
  }
  if (normalized === 'quoted-printable') {
    return decodeQuotedPrintable(body);
  }
  return body;
}

/** 解码 RFC 2047 编码字，相邻编码字之间的空白按规范合并 */
export function decodeEncodedWords(value: string): string {
  if (!value || !value.includes('=?')) {
    return value;
  }
  const joined = value.replace(/(\?=)\s+(=\?)/g, '$1$2');
  return joined.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g, (matched, charset: string, encoding: string, data: string) => {
    try {
      if (encoding.toUpperCase() === 'B') {
        return decodeBytesWithCharset(decodeBase64Body(data), charset);
      }
      const bytes = decodeQpTokenBytes(data.replace(/_/g, ' '));
      return decodeBytesWithCharset(bytes, charset);
    } catch {
      return matched;
    }
  });
}

/** 归一化头部值：解码编码字、压缩连续空白并裁剪首尾 */
export function decodeHeaderValue(value: string | undefined): string {
  const raw = String(value ?? '');
  if (!raw) {
    return '';
  }
  return decodeEncodedWords(raw).replace(/\s+/g, ' ').trim();
}

/** 以引号感知的方式按分号切分，引号内的分号不参与切分 */
function splitSemicolon(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '"' && value[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/** 解析 content-type 为类型与参数表，空值回落 text/plain */
export function parseContentType(value: string | undefined): ParsedContentType {
  const raw = String(value ?? '').trim();
  if (!raw) {
    return { type: 'text/plain', params: {} };
  }
  const segments = splitSemicolon(raw);
  const type = normalizeToken(segments.shift()) || 'text/plain';
  const params: Record<string, string> = {};
  for (const segment of segments) {
    const eq = segment.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = segment.slice(0, eq).trim().toLowerCase();
    let val = segment.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    if (key) {
      params[key] = val;
    }
  }
  return { type, params };
}

/** 解析头部行：展开折行、键名小写、同名键保留首值 */
export function parseHeaderLines(headerText: string): Record<string, string> {
  const unfolded = headerText.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ');
  const headers: Record<string, string> = {};
  for (const line of unfolded.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!name) {
      continue;
    }
    if (!(name in headers)) {
      headers[name] = value;
    }
  }
  return headers;
}

/** 以首个空行把原始字节切成头部与正文，兼容 CRLF、LF、CR 三种空行 */
export function splitHeaderBlock(raw: Buffer): MimePart {
  const patterns: Array<Buffer> = [Buffer.from('\r\n\r\n', 'latin1'), Buffer.from('\n\n', 'latin1'), Buffer.from('\r\r', 'latin1')];
  for (const pattern of patterns) {
    const index = raw.indexOf(pattern);
    if (index >= 0) {
      return {
        headers: parseHeaderLines(raw.subarray(0, index).toString('utf8')),
        body: raw.subarray(index + pattern.length),
      };
    }
  }
  return { headers: parseHeaderLines(raw.toString('utf8')), body: Buffer.alloc(0) };
}

/** 按 boundary 把 multipart 正文切分为若干 MIME 部分 */
export function splitMultipart(body: Buffer, boundary: string): MimePart[] {
  if (!boundary) {
    return [];
  }
  const text = body.toString('latin1');
  const normalized = text.startsWith(`--${boundary}`) ? `\r\n${text}` : text;
  const crlfDelimiter = `\r\n--${boundary}`;
  const lfDelimiter = `\n--${boundary}`;
  const delimiter = normalized.includes(crlfDelimiter) ? crlfDelimiter : lfDelimiter;
  if (!normalized.includes(delimiter)) {
    return [];
  }
  const chunks = normalized.split(delimiter);
  const parts: MimePart[] = [];
  for (let i = 1; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunk.startsWith('--')) {
      break;
    }
    const withoutLeadingNewline = chunk.replace(/^[ \t]*\r?\n/, '');
    const withoutTrailingNewline = withoutLeadingNewline.replace(/\r?\n$/, '');
    const parsed = splitHeaderBlock(Buffer.from(withoutTrailingNewline, 'latin1'));
    parts.push(parsed);
  }
  return parts;
}

/** 解码常见 HTML 实体与十进制数字实体 */
export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d{1,6});/g, (_m, code: string) => {
      const value = Number(code);
      return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : _m;
    });
}

/** 把 HTML 转为纯文本：去脚本与样式、去标签、解实体、压缩行内空白 */
export function htmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const withoutTags = withoutScripts.replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(withoutTags).replace(/[ \t\u00a0]+/g, ' ');
}

/** 首个 text/plain 与首个 text/html 正文的收集槽 */
interface CollectedText {
  plain: string | null;
  html: string | null;
}

/** 判断某个 MIME 部分是否为附件 */
function isAttachmentPart(headers: Record<string, string>): boolean {
  return String(headers['content-disposition'] ?? '').toLowerCase().includes('attachment');
}

/** 把非 multipart 部分解码为文本并标注其种类，非纯文本或 HTML 类型返回 null */
function readTextPart(headers: Record<string, string>, contentType: ParsedContentType, body: Buffer): { kind: 'plain' | 'html'; text: string } | null {
  if (contentType.type !== 'text/plain' && contentType.type !== 'text/html') {
    return null;
  }
  const decoded = decodeTransferEncoding(body, headers['content-transfer-encoding']);
  const text = decodeBytesWithCharset(decoded, contentType.params.charset);
  return { kind: contentType.type === 'text/plain' ? 'plain' : 'html', text };
}

/** 递归收集首个 text/plain 与首个 text/html 正文，附件一律跳过 */
function collectTextParts(headers: Record<string, string>, body: Buffer, collected: CollectedText): void {
  const contentType = parseContentType(headers['content-type']);
  if (contentType.type.startsWith('multipart/')) {
    const boundary = contentType.params.boundary ?? '';
    for (const part of splitMultipart(body, boundary)) {
      collectTextParts(part.headers, part.body, collected);
    }
    return;
  }
  if (isAttachmentPart(headers)) {
    return;
  }
  const part = readTextPart(headers, contentType, body);
  if (part === null) {
    return;
  }
  if (part.kind === 'plain') {
    if (collected.plain === null) {
      collected.plain = part.text;
    }
    return;
  }
  if (collected.html === null) {
    collected.html = part.text;
  }
}

/** 从收集槽取正文：优先纯文本，其次 HTML 转文本，都没有时为空串 */
function selectBodyText(collected: CollectedText): string {
  if (collected.plain !== null) {
    return collected.plain;
  }
  if (collected.html !== null) {
    return htmlToText(collected.html);
  }
  return '';
}

/** 解析原始 MIME 字节为头部、正文纯文本与根 content-type，正文超上限时截断 */
export function parseMimeMessage(raw: Buffer): ParsedMimeMessage {
  const root = splitHeaderBlock(raw);
  const collected: CollectedText = { plain: null, html: null };
  collectTextParts(root.headers, root.body, collected);
  let bodyText = selectBodyText(collected);
  if (bodyText.length > MAX_BODY_TEXT_CHARS) {
    bodyText = bodyText.slice(0, MAX_BODY_TEXT_CHARS);
  }
  return {
    headers: root.headers,
    bodyText,
    contentType: parseContentType(root.headers['content-type']).type,
  };
}

/** 从地址头部取第一个邮箱地址：优先尖括号内、去注释与引号、统一小写 */
export function parseFirstAddress(value: string | undefined): string {
  const raw = String(value ?? '');
  if (!raw) {
    return '';
  }
  const angle = /<([^<>]+)>/.exec(raw);
  let candidate = angle ? angle[1] : raw;
  candidate = candidate.replace(/\([^()]*\)/g, ' ');
  candidate = candidate.replace(/^[\s"']+|[\s"']+$/g, '');
  if (candidate.includes(',')) {
    candidate = candidate.split(',')[0];
  }
  const match = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.exec(candidate);
  return match ? match[0].toLowerCase() : '';
}
