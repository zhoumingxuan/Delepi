import { posix } from 'node:path';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { officeLimit, ProjectFileError } from '../project-files/common';
import type { Draft } from './draft';

const elements = (node: Element | Document, name: string) => Array.from(node.getElementsByTagNameNS('*', name));
const children = (node: Element, name: string) => Array.from(node.childNodes)
  .filter((child): child is Element => child.nodeType === 1 && (child as Element).localName === name);
const text = (node: Element) => elements(node, 't').map(n => n.textContent).join('');
const invalidXml = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const xmlSpace = 'http://www.w3.org/XML/1998/namespace';

function archive(bytes: Buffer) {
  let total = 0;
  let files = 0;
  const entries = unzipSync(bytes, { filter(entry) {
    total += entry.originalSize;
    if (total > 80 * 1024 * 1024 || ++files > 4096 ||
        /(^|\/)(?:_xmlsignatures|vbaProject\.bin|\.\.|__proto__)(\/|$)/i.test(entry.name)) {
      throw new ProjectFileError('暂不支持超大、含宏或带数字签名的文档');
    }
    return true;
  } });
  const dirty = new Map<string, Document>();
  function parse(name: string) {
    const bytes = entries[name];
    if (!bytes || bytes.length > 12 * 1024 * 1024) throw new ProjectFileError('文件结构不完整或单个文档部件过大');
    const xml = strFromU8(bytes);
    const fail = () => { throw new ProjectFileError('文件的 XML 格式不受支持'); };
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) fail();
    return new DOMParser({ errorHandler: fail }).parseFromString(xml, 'application/xml');
  }
  function save() {
    for (const [name, doc] of dirty) entries[name] = strToU8(new XMLSerializer().serializeToString(doc));
    const buffer = Buffer.from(zipSync(entries, { level: 4 }));
    if (buffer.length > officeLimit) throw new ProjectFileError('生成文件过大，未保存');
    return buffer;
  }
  return { entries, dirty, parse, save };
}

type Archive = ReturnType<typeof archive>;
type Value = { type: string; value: string };
type Target = { label: string; location?: string; original: Value; write: (value: Value) => void; locked?: boolean };
const blank = { type: 'clear', value: '' };

// Keep unchanged prefix/suffix in the original runs. Insert replacement at the first changed character.
function writeParagraph(parts: Element[], before: string, after: string) {
  let start = 0, end = 0;
  const limit = Math.min(before.length, after.length);
  while (start < limit && before[start] === after[start]) start++;
  while (end < limit - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  let offset = 0, inserted = false;
  parts.forEach((part, i) => {
    const old = part.textContent ?? '';
    const right = offset + old.length;
    const insert = !inserted && (right > start || i === parts.length - 1);
    const next = old.slice(0, Math.max(0, start - offset)) +
      (insert ? after.slice(start, after.length - end) : '') +
      old.slice(Math.max(0, before.length - end - offset));
    if (insert) inserted = true;
    if (old !== next) {
      part.textContent = next;
      part.setAttributeNS(xmlSpace, 'xml:space', 'preserve');
    }
    offset = right;
  });
}

function paragraphs(zip: Archive, items: Map<string, Target>) {
  const name = 'word/document.xml';
  const doc = zip.parse(name);
  if (!elements(doc, 'body').length || elements(doc, 'documentProtection').length) throw Error();
  if (zip.entries['word/settings.xml'] && elements(zip.parse('word/settings.xml'), 'documentProtection')
    .some(e => /^(1|true|on)$/.test(e.getAttributeNS(e.namespaceURI, 'enforcement') || ''))) {
    throw new ProjectFileError('此文档已启用编辑保护');
  }
  zip.dirty.set(name, doc);
  const cells = new Map<Node, string>();
  elements(doc, 'tbl').forEach((table, t) => {
    children(table, 'tr').forEach((row, r) => {
      children(row, 'tc').forEach((cell, c) => cells.set(cell, `表${t + 1} 行${r + 1} 单元格${c + 1}`));
    });
  });
  elements(doc, 'p').forEach((p, index) => {
    const id = 'P' + (index + 1);
    const parts = elements(p, 't');
    const value = text(p);
    if (!parts.length) return;
    const locked = elements(p, '*').some(el =>
      /^(p|tab|br|cr|fldChar|fldSimple|del|ins|drawing|object|sdt|sym|hyperlink)$/.test(el.localName));
    let location: string | undefined;
    for (let parent = p.parentNode; parent && !location; parent = parent.parentNode) location = cells.get(parent);
    const label = (location ? location + ' · ' : '') + '段落 ' + (index + 1);
    items.set(id, { label, location, original: { type: 'text', value }, locked,
      write: next => writeParagraph(parts, value, next.value) });
  });
  return { directory: '正文与表格段落，复杂段落只读', locate: (id: string) => items.get(id) };
}

function column(address: string) {
  return [...address.match(/^[A-Z]+/)?.[0] ?? ''].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
}

function child(parent: Element, tag: string, before?: Element) {
  const el = parent.ownerDocument!.createElementNS(parent.namespaceURI, parent.prefix ? parent.prefix + ':' + tag : tag);
  parent.insertBefore(el, before ?? null);
  return el;
}

function readValue(c: Element, strings: string[]): Value {
  const type = c.getAttribute('t');
  const formula = children(c, 'f')[0];
  const value = children(c, 'v')[0]?.textContent ?? '';
  if (formula) return { type: 'formula', value: '=' + formula.textContent };
  if (type === 's') return { type: 'text', value: strings[Number(value)] ?? '' };
  if (type === 'inlineStr') return { type: 'text', value: text(c) };
  if (!value) return blank;
  return { type: type || 'n', value };
}

function writeValue(c: Element, next: Value) {
  for (const tag of ['f', 'v', 'is']) children(c, tag).forEach(n => c.removeChild(n));
  c.removeAttribute('t');
  const tail = children(c, 'extLst')[0];
  if (next.type === 'text') {
    c.setAttribute('t', 'inlineStr');
    const t = child(child(c, 'is', tail), 't');
    t.setAttributeNS(xmlSpace, 'xml:space', 'preserve');
    t.textContent = next.value;
  } else if (next.type === 'formula') child(c, 'f', tail).textContent = next.value.slice(1);
  else if (next.type === 'n') child(c, 'v', tail).textContent = next.value;
}

function worksheet(zip: Archive, items: Map<string, Target>) {
  const book = zip.parse('xl/workbook.xml');
  const rels = elements(zip.parse('xl/_rels/workbook.xml.rels'), 'Relationship');
  const strings = zip.entries['xl/sharedStrings.xml'] ? elements(zip.parse('xl/sharedStrings.xml'), 'si').map(text) : [];
  const sheets = new Map<string, (address: string, cell?: Element) => Target>();
  const directory: string[] = [];
  elements(book, 'sheet').forEach((sheet, i) => {
    const key = 'S' + (i + 1);
    const title = sheet.getAttribute('name');
    const ref = Array.from(sheet.attributes).find(a => a.localName === 'id')?.value;
    const rel = rels.find(r => r.getAttribute('Id') === ref);
    if (!rel || rel.getAttribute('TargetMode') === 'External' || /hidden/i.test(sheet.getAttribute('state') ?? '')) return;
    const path = posix.resolve('/xl', rel.getAttribute('Target') ?? '').slice(1);
    if (!path.startsWith('xl/worksheets/')) return;
    const doc = zip.parse(path);
    const data = elements(doc, 'sheetData')[0];
    if (!data) return;
    directory.push(key + ' = ' + title);
    const locked = !!elements(doc, 'sheetProtection').length;
    const ranges = elements(doc, 'mergeCell').map(node => (node.getAttribute('ref') ?? '').split(':'));
    const locate = (address: string, cell?: Element): Target => {
      const rowNumber = Number(address.match(/\d+$/)?.[0]);
      const col = column(address);
      const merged = ranges.some(([a, b]) => b && address !== a && col >= column(a) && col <= column(b)
        && rowNumber >= Number(a.match(/\d+$/)?.[0]) && rowNumber <= Number(b.match(/\d+$/)?.[0]));
      return {
        label: title + ' · ' + address, original: cell ? readValue(cell, strings) : blank,
        locked: locked || merged || !!cell && (children(cell, 'f').some(f => !!f.getAttribute('t')) || elements(cell, 'r').length > 0),
        write(next) {
          zip.dirty.set(path, doc);
          if (!cell) {
            const rows = children(data, 'row');
            const row = rows.find(r => Number(r.getAttribute('r')) === rowNumber) ??
              child(data, 'row', rows.find(r => Number(r.getAttribute('r')) > rowNumber));
            row.setAttribute('r', String(rowNumber));
            row.removeAttribute('spans');
            cell = child(row, 'c', children(row, 'c').find(c => column(c.getAttribute('r') ?? '') > col) ?? children(row, 'extLst')[0]);
            cell.setAttribute('r', address);
            // Optional used-range metadata would otherwise exclude new cells.
            for (const dim of elements(doc, 'dimension')) dim.parentNode?.removeChild(dim);
          }
          writeValue(cell, next);
        },
      };
    };
    sheets.set(key, locate);
    for (const c of elements(data, 'c')) {
      const address = c.getAttribute('r');
      if (!address || items.size >= 100000) throw new ProjectFileError('仅支持带坐标且不超过 10 万个单元格的工作簿');
      items.set(key + '!' + address, locate(address, c));
    }
  });
  const calc = elements(book, 'calcPr')[0];
  if (calc) {
    calc.setAttribute('fullCalcOnLoad', '1');
    zip.dirty.set('xl/workbook.xml', book);
  }
  return {
    directory: directory.join('\n'),
    locate(id: string) {
      const match = /^(S\d+)!([A-Z]{1,3})([1-9]\d{0,6})$/.exec(id);
      if (!match || column(match[2]) > 16384 || Number(match[3]) > 1048576) return;
      return items.get(id) ?? sheets.get(match[1])?.(match[2] + match[3]);
    },
  };
}

function cellValue({ type, value }: Record<string, string>): Value {
  if (type === 'clear') return blank;
  if (type === 'number' && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value))) {
    return { type: 'n', value };
  }
  if (type === 'text') return { type, value };
  if (type === 'formula' && /^=[a-z0-9$()+*/^%.,: =<>-]+$/i.test(value) && value.length <= 8192 &&
      !value.slice(1).replace(/\b(?:SUM|AVERAGE|MIN|MAX|COUNT|COUNTA|ROUND|IF|ABS)(?= *\()/gi, '')
        .replace(/\$?[A-Z]{1,3}\$?[1-9]\d*/gi, '').match(/[a-z]/i)) return { type, value };
  throw Error('请检查值类型。公式只支持本表四则运算及 SUM、AVERAGE、MIN、MAX、COUNT、COUNTA、ROUND、IF、ABS');
}

export function officeDraft(kind: 'word' | 'sheet', bytes: Buffer): Draft {
  const zip = archive(bytes);
  const items = new Map<string, Target>();
  const word = kind === 'word';
  const { directory, locate } = word ? paragraphs(zip, items) : worksheet(zip, items);
  let changes = new Map<string, Value>();
  return {
    directory,
    entries: () => Array.from(items, ([id, item]) => {
      const current = changes.get(id) ?? item.original;
      return id + (item.location ? ' [' + item.location + ']' : '') + (item.locked ? ' [只读]' : '') + ' ' + current.value;
    }),
    edit(tool, edits) {
      if (tool !== (word ? 'edit_paragraphs' : 'edit_cells')) throw Error('不支持该操作');
      const next = new Map(changes);
      const additions = new Map<string, Target>();
      for (const edit of edits) {
        const id = word ? edit.id : edit.address;
        const target = locate(id);
        if (!target || target.locked) throw Error('位置无效或为只读：' + id);
        const value = word ? edit.text : edit.value;
        if (typeof value !== 'string' || value.length > 32767 || invalidXml.test(value) || word && /[\r\n\t]/.test(value)) {
          throw Error('内容无效，请保留段落边界并检查长度');
        }
        const updated = word ? { type: 'text', value } : cellValue(edit);
        if (!items.has(id)) additions.set(id, target);
        if (updated.type === target.original.type && updated.value === target.original.value) next.delete(id);
        else next.set(id, updated);
      }
      if (next.size > 500) throw Error('单次编辑最多支持 500 处修改');
      additions.forEach((target, id) => items.set(id, target));
      changes = next;
    },
    result: () => changes.size ? { changes: Array.from(changes, ([id, next]) => {
      const { original, label } = items.get(id)!;
      const display = (v: Value) => word ? v.value : ({
        n: '数值', text: '文本', formula: '公式', clear: '空白', b: '布尔', d: '日期', e: '错误',
      }[v.type] ?? v.type) + '  ' + v.value;
      return { label, before: display(original), after: display(next) };
    }) } : undefined,
    serialize() {
      changes.forEach((value, id) => items.get(id)!.write(value));
      return zip.save();
    },
  };
}
