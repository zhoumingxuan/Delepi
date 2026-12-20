import type { WordDraft } from '../../../shared/project-files';
import { wordProtected, wordTextRuns } from '../../../shared/word-paragraph';
import { ProjectFileError } from './common';
import { officeArchive } from './office-archive';

const documentPart = 'word/document.xml';
const invalid = () => new ProjectFileError('无法确认文字位置或原有格式，未保存。');

// 用 XML 解析器给出的行列定位原始 w:t。仅替换其中的文字，避免重新序列化审阅标记及格式。
export function updateWordText(bytes: Buffer, edits: WordDraft['edits']) {
  const zip = officeArchive(bytes);
  if (zip.entries['word/settings.xml'] && wordProtected(zip.parse('word/settings.xml'))) {
    throw new ProjectFileError('此文档已启用编辑保护');
  }
  const doc = zip.parse(documentPart, true);
  const original = Buffer.from(zip.entries[documentPart]);
  const source = original.toString('utf8');
  if (!Buffer.from(source).equals(original) || doc.documentElement.localName !== 'document') throw invalid();
  const lines = [source.startsWith('\uFEFF') ? 1 : 0];
  for (const match of source.matchAll(/\r\n?|\n/g)) lines.push(match.index + match[0].length);
  const pending = new Map(edits.map(({ id, text }) => [id, text]));
  if (pending.size !== edits.length) throw invalid();
  let offset = 0;
  const output: string[] = [];
  for (const paragraph of wordTextRuns(doc)) {
    for (const { id, node } of paragraph.runs) {
      const text = pending.get(id);
      if (text === undefined) continue;
      if (text.length > 32767 || /[^\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text)) {
        throw new ProjectFileError('请去掉换行和制表符，并将每处修改限制在 32767 个字符以内。');
      }
      const { lineNumber, columnNumber } = node as Element & { lineNumber: number; columnNumber: number };
      const start = lines[lineNumber - 1] + columnNumber - 1;
      const end = source.indexOf('>', start);
      const closing = source.indexOf('<', end + 1);
      const tag = source.slice(start, end + 1);
      if (start < offset || !tag.startsWith('<' + node.tagName) || tag.endsWith('/>') ||
          !source.startsWith('</' + node.tagName + '>', closing)) throw invalid();
      const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      const space = /^\s|\s$/.test(text);
      const opening = !space ? tag : tag.includes('xml:space')
        ? tag.replace(/xml:space\s*=\s*['"]default['"]/, 'xml:space="preserve"')
        : tag.slice(0, -1) + ' xml:space="preserve">';
      output.push(source.slice(offset, start), opening, escaped);
      offset = closing;
      pending.delete(id);
    }
  }
  if (pending.size) throw invalid();
  output.push(source.slice(offset));
  zip.entries[documentPart] = Buffer.from(output.join(''));
  const verified = new Map(wordTextRuns(zip.parse(documentPart)).flatMap(p => p.runs.map(r => [r.id, r.value] as const)));
  if (edits.some(({ id, text }) => verified.get(id) !== text)) throw invalid();
  return zip.save();
}
