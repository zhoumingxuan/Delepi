import type { TextEncoding } from '@shared/project-files';
import type { Hit, ReadReply, ReadRequest, SearchOptions, SearchUpdate } from './project-search';

const limit = 2000;
const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');

function filter(patterns: string) {
  const rules = patterns.split(/[,，]/).map(s => s.trim().replaceAll('\\', '/')).filter(Boolean).map(glob => {
    const path = glob.replace(/^\.\//, '').replace(/\/(\*\*)?$/, '');
    const pattern = path.split(/(\*\*\/|\*\*|\*|\?)/).map(part => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part === '?' ? '[^/]' : escape(part);
    }).join('');
    return new RegExp((path.includes('/') ? '^' : '(?:^|/)') + pattern + '(?:/|$)', 'i');
  });
  return (relative: string) => rules.some(rule => rule.test(relative));
}

let id = 0;
const pending = new Map<number, (data: ReadReply['data']) => void>();
function read(relative: string, directory: boolean, page?: number, encoding?: TextEncoding) {
  return new Promise<ReadReply['data']>(resolve => {
    pending.set(++id, resolve);
    postMessage({ id, directory, relative, page, encoding } satisfies ReadRequest);
  });
}

type Request = SearchOptions & { parallel: number; folder?: string };
async function scan(options: Request) {
  const include = filter(options.include);
  const exclude = filter(options.exclude);
  const pattern = options.regex ? options.query : escape(options.query);
  const boundary = '[\\p{L}\\p{N}_]';
  const rx = new RegExp(options.word ? '(?<!' + boundary + ')(?:' + pattern + ')(?!' + boundary + ')' : pattern,
    options.exactCase ? 'gu' : 'giu');
  const report: SearchUpdate = { scanned: 0, skipped: 0, failed: 0, limited: false, done: false, files: [] };
  let last = 0, count = 0, stored = 0;
  const flush = () => {
    if (!report.done && performance.now() - last < 100) return;
    postMessage(report);
    report.files = [];
    last = performance.now();
  };
  // 每页记录解码后的位置。跨页匹配以起始页定位，行号按整个文件累计。
  async function content(relative: string) {
    const hits: Hit[] = [];
    const pages: { start: number; end: number; index: number; encoding: TextEncoding }[] = [];
    let offset = 0, line = 1, carry = '', next = 0;
    const partialLine: string[] = [];
    let partialLength = 0;
    let page = 0, encoding: TextEncoding | undefined, version: string | undefined;
    const matchRow = (row: string, start: number, complete: boolean) => {
      rx.lastIndex = Math.max(0, next - start);
      for (let m; (m = rx.exec(row));) {
        if (!m[0]) {
          if (m.index === row.length) break;
          rx.lastIndex += row.codePointAt(m.index)! > 0xffff ? 2 : 1;
          continue;
        }
        const pos = m.index, tail = pos + m[0].length;
        if (!complete && tail === row.length) break;
        const groups = options.regex ? m.slice(1) : undefined;
        const cost = m[0].length + (groups?.reduce((sum, s) => sum + (s?.length ?? 0), 0) ?? 0);
        if (count >= limit || stored + cost > 2 * 1024 * 1024) report.limited = true;
        // 达到展示上限后仍检索后续文件，各保留首个命中。
        if (report.limited && hits.length) return;
        const at = start + pos;
        const part = pages.find(p => at >= p.start && at < p.end);
        const from = at - (part?.start ?? 0);
        hits.push({ from, line, before: row.slice(Math.max(0, pos - 40), pos),
          value: report.limited ? m[0].slice(0, 200) : m[0], after: row.slice(tail, tail + 70),
          groups: report.limited ? undefined : groups, page: part?.index, encoding: part?.encoding,
          end: Math.min(start + tail, part?.end ?? Infinity) - (part?.start ?? 0) });
        count++;
        stored += cost;
        next = start + tail;
        if (report.limited) return;
      }
    };
    for (;;) {
      const doc = await read(relative, false, page, encoding);
      if ('error' in doc) {
        if (/二进制|编码/.test(doc.error)) report.skipped++;
        else report.failed++;
        return;
      }
      if (!('text' in doc) || (page && (!doc.page || doc.version !== version))) {
        report.failed++;
        return;
      }
      version = doc.version;
      encoding = doc.encoding;
      const lastPage = !doc.page || page + 1 === doc.page.count;
      if (doc.page) pages.push({ start: offset, end: offset + doc.text.length, index: page, encoding });
      offset += doc.text.length;
      // 正则需整行语义。长行中间的页只入队一次，遇到换行才合并，避免反复复制前缀。
      if (options.regex && !lastPage && !doc.text.includes('\n')) {
        partialLine.push(doc.text);
        partialLength += doc.text.length;
        page++;
        flush();
        continue;
      }
      const start = offset - doc.text.length - carry.length - partialLength;
      const chunk = carry + partialLine.join('') + doc.text;
      partialLine.length = partialLength = 0;
      let from = 0;
      while (from <= chunk.length) {
        const end = chunk.indexOf('\n', from);
        if (end < 0) {
          carry = chunk.slice(from);
          if (lastPage || !options.regex) matchRow(carry, start + from, lastPage);
          // 普通文本只保留跨段可能用到的前文，正则按完整行匹配。
          if (!options.regex && carry.length > options.query.length + 44) {
            carry = carry.slice(-options.query.length - 44);
            next = Math.max(next, offset - options.query.length);
          }
          break;
        }
        matchRow(chunk.slice(from, end), start + from, true);
        if (report.limited && hits.length) break;
        from = end + 1;
        line++;
      }
      if (lastPage || (report.limited && hits.length)) {
        const readOnly = doc.readOnly || (relative.split('/').includes('.git') ? '版本库元数据' : undefined);
        if (hits.length) report.files.push({ relative, hits, version, readOnly });
        return;
      }
      while (pages.length && pages[0].end <= offset - carry.length) pages.shift();
      page++;
      flush();
    }
  }
  const folders = [options.folder ?? ''];
  for (let i = 0; i < folders.length; i++) {
    const dir = folders[i];
    const listing = await read(dir, true);
    if ('error' in listing) {
      if (!i) throw new Error(listing.error);
      report.failed++;
      continue;
    }
    if (!('entries' in listing)) continue;
    const files: string[] = [];
    for (const entry of listing.entries) {
      const { name, type } = entry;
      if ((type === 'link' && !options.names) || name === '.' || name === '..' || /[/\\]/.test(name)) continue;
      const relative = dir ? dir + '/' + name : name;
      const path = options.folder ? relative.slice(options.folder.length + 1) : relative;
      if (exclude(path)) continue;
      if (type === 'directory') folders.push(relative);
      else if (!options.include.trim() || include(path)) files.push(relative);
    }
    let index = 0;
    async function consume() {
      while (index < files.length) {
        const relative = files[index++];
        report.scanned++;
        if (options.names) {
          rx.lastIndex = 0;
          if (rx.test(relative)) report.files.push({ relative, version: '', hits: [] });
        } else await content(relative);
        flush();
      }
    }
    await Promise.all(Array.from({ length: options.parallel }, consume));
    flush();
  }
  report.done = true;
  flush();
}

self.onmessage = ({ data }: MessageEvent<ReadReply | Request>) => {
  if ('id' in data) {
    pending.get(data.id)?.(data.data);
    pending.delete(data.id);
  } else {
    void scan(data).catch(error => postMessage({ error: error instanceof SyntaxError ? '正则表达式无效' : error.message, done: true }));
  }
};
