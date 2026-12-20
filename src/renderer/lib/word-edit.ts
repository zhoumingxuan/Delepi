import { strFromU8, unzipSync } from 'fflate';
import { wordProtected, wordTextRuns } from '@shared/word-paragraph';

function parse(bytes: Uint8Array) {
  const xml = new DOMParser().parseFromString(strFromU8(bytes), 'application/xml');
  if (xml.querySelector('parsererror')) throw Error();
  return xml;
}

// 只在进入编辑时读取原文。预览器可能拆分分页段落，不能用页面上的行号猜测原文位置。
export function editableRuns(data: ArrayBuffer, doc: Document) {
  const entries = unzipSync(new Uint8Array(data), { filter(entry) {
    if (/(^|\/)(_xmlsignatures|vbaProject\.bin)(\/|$)/i.test(entry.name)) throw Error();
    return /^word\/(document|settings)\.xml$/.test(entry.name) && entry.originalSize <= 12 * 1024 * 1024;
  } });
  if (entries['word/settings.xml'] && wordProtected(parse(entries['word/settings.xml']))) throw Error();
  const xml = parse(entries['word/document.xml']);
  const source = wordTextRuns(xml);
  const pages = Array.from(doc.querySelectorAll<HTMLElement>('section.docx article p:not(.docx-comment-popover p)'));
  const runs = new Map<HTMLElement, { id: string; value: string }>();
  if (source.length !== pages.length) return runs;
  pages.forEach((page, i) => {
    const entry = source[i];
    if (!entry.runs.length || page.textContent !== entry.value) return;
    const spans = Array.from(page.querySelectorAll<HTMLElement>(':scope > span'));
    if (spans.length !== entry.runs.length || spans.some((span, j) =>
      span.childElementCount || span.textContent !== entry.runs[j].value)) return;
    spans.forEach((span, j) => {
      const { id, value } = entry.runs[j];
      runs.set(span, { id, value });
    });
  });
  return runs;
}
