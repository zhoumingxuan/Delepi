import { strFromU8, unzipSync } from 'fflate';
import { format } from 'ssf';

type Xml = Document | Element;
const list = (node: Xml, name: string) => Array.from(node.getElementsByTagNameNS('*', name));
const first = (node: Xml, name: string) => node.getElementsByTagNameNS('*', name).item(0);
const yes = (value?: string | null) => value === '1' || value === 'true';
const richText = (node: Element) => list(node, 't')
  .filter(t => t.parentElement?.localName !== 'rPh').map(t => t.textContent).join('');

function xml(bytes: Uint8Array, path: string, required = false) {
  const data = unzipSync(bytes, {
    filter(entry) {
      if (entry.name !== path) return false;
      if (entry.originalSize > 6 * 1024 * 1024) throw Error('工作表过大，请打开原文件');
      return true;
    },
  })[path];
  if (!data && !required) return;
  if (!data) throw Error();
  const doc = new DOMParser().parseFromString(strFromU8(data), 'application/xml');
  if (doc.querySelector('parsererror')) throw Error();
  return doc;
}

export function readWorkbook(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  const book = xml(bytes, 'xl/workbook.xml', true)!;
  const rels = xml(bytes, 'xl/_rels/workbook.xml.rels', true)!;
  const targets = new Map(list(rels, 'Relationship').filter(r =>
    r.getAttribute('Type')?.endsWith('/worksheet') && r.getAttribute('TargetMode') !== 'External')
    .map(r => [r.getAttribute('Id'), r.getAttribute('Target')]));
  const sheets = list(book, 'sheet').flatMap(sheet => {
    const state = sheet.getAttribute('state');
    if (state && state !== 'visible') return [];
    const id = Array.from(sheet.attributes).find(a => a.localName === 'id')?.value;
    const target = id && targets.get(id);
    const name = sheet.getAttribute('name');
    if (!name || !target) return [];
    return [{ name, path: target.startsWith('/') ? target.slice(1) : 'xl/' + target }];
  });
  if (!sheets.length) throw Error();
  const strings = xml(bytes, 'xl/sharedStrings.xml');
  const shared = strings ? list(strings, 'si').map(richText) : [];
  const styles = xml(bytes, 'xl/styles.xml');
  const formats = new Map<number, string>();
  if (styles) for (const fmt of list(styles, 'numFmt')) {
    const code = fmt.getAttribute('formatCode');
    if (code) formats.set(Number(fmt.getAttribute('numFmtId')), code);
  }
  const cellStyles = styles && first(styles, 'cellXfs');
  const numbers = cellStyles ? list(cellStyles, 'xf').map(x => Number(x.getAttribute('numFmtId'))) : [];
  const date1904 = yes(first(book, 'workbookPr')?.getAttribute('date1904'));
  return { bytes, sheets, shared, numbers, formats, date1904 };
}

export type Workbook = ReturnType<typeof readWorkbook>;
export interface Cell {
  address: string;
  raw: string;
  display: string;
  numeric: boolean;
  formula: string | undefined;
  missing: boolean;
}

function readCell(node: Element, address: string, book: Workbook): Cell {
  const type = node.getAttribute('t') || 'n';
  const value = first(node, 'v')?.textContent ?? '';
  const expression = first(node, 'f');
  const formula = expression ? (expression.textContent ? '=' + expression.textContent : '共享公式') : undefined;
  const missing = !!formula && value === '' && type !== 'str';
  const numeric = type === 'n' && value !== '' && Number.isFinite(Number(value));
  const raw = type === 's' ? book.shared[Number(value)] ?? '' : type === 'inlineStr' ? richText(node)
    : type === 'b' && value ? (yes(value) ? 'TRUE' : 'FALSE') : value;
  let display = raw;
  const style = book.numbers[Number(node.getAttribute('s'))];
  if (numeric && style) {
    try {
      const mask = book.formats.get(style) ?? style;
      display = format(mask, Number(raw), { date1904: book.date1904 }) || raw;
    } catch { /* 不支持的数字格式沿用存储值。 */ }
  }
  return { address, raw, display: missing ? '无缓存值' : display, numeric, formula, missing };
}

export function columnName(n: number): string {
  let name = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

// 根据坐标定位稀疏单元格，不按工作表声明的末行末列分配矩阵。
export function readSheet(book: Workbook, index: number) {
  const doc = xml(book.bytes, book.sheets[index]!.path, true)!;
  const hidden = new Set<number>();
  for (const c of list(doc, 'col')) {
    if (!yes(c.getAttribute('hidden'))) continue;
    const end = Math.min(128, Number(c.getAttribute('max')));
    for (let n = Math.max(1, Number(c.getAttribute('min'))); n <= end; n++) hidden.add(n);
  }
  let width = 0;
  let rowNumber = 0;
  const rows = [];
  for (const row of list(doc, 'row')) {
    rowNumber = Number(row.getAttribute('r')) || rowNumber + 1;
    if (yes(row.getAttribute('hidden'))) continue;
    const cells = new Map<number, Cell>();
    let col = 0;
    for (const cell of list(row, 'c')) {
      const name = cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0];
      col = name ? [...name].reduce((total, ch) => total * 26 + ch.charCodeAt(0) - 64, 0) : col + 1;
      if (hidden.has(col) || !cell.childElementCount) continue;
      if (col > 128) throw Error('列数超过预览范围，请打开原文件');
      const value = readCell(cell, columnName(col) + rowNumber, book);
      if (!value.raw && !value.formula) continue;
      width = Math.max(width, col);
      cells.set(col, value);
    }
    if (cells.size) rows.push({ rowNumber, cells });
  }
  const columns = Array.from({ length: width }, (_, i) => i + 1).filter(n => !hidden.has(n));
  return { rows, columns };
}
