import { officeLimit } from './project-files';
import { DOMParser } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';

const reviewElements = new Set([
  'comment', 'commentReference', 'commentRangeStart', 'commentRangeEnd',
  'ins', 'del', 'delText', 'delInstrText', 'moveFrom', 'moveTo', 'conflictIns', 'conflictDel',
  'cellIns', 'cellDel', 'cellMerge', 'tblGridChange', 'numberingChange',
  'rPrChange', 'pPrChange', 'tblPrChange', 'tblPrExChange', 'trPrChange', 'tcPrChange', 'sectPrChange',
]);
for (const name of ['moveFrom', 'moveTo', 'customXmlIns', 'customXmlDel', 'customXmlMoveFrom',
  'customXmlMoveTo', 'customXmlConflictInsertion', 'customXmlConflictDeletion']) {
  reviewElements.add(name + 'RangeStart');
  reviewElements.add(name + 'RangeEnd');
}
const inspectTag = new RegExp('(?:<|:)(?:' + [...reviewElements, 'documentProtection'].join('|') + ')(?=[\\s/>])');
class UnsupportedWord extends Error {}
const invalid = '文档结构异常，仅支持预览';

// 预览和写回使用同一规则。批注可能只剩锚点，修订也可能只在页眉、脚注或表格属性中。
export function wordReadOnlyReason(data: Uint8Array): string | undefined {
  if (data.byteLength > officeLimit) return '文档超过 32 MB，仅支持预览';
  let total = 0;
  let count = 0;
  let types = false;
  try {
    const parts = unzipSync(data, { filter(entry) {
      total += entry.originalSize;
      if (total > 80 * 1024 * 1024 || ++count > 4096 ||
          /(^|\/)(?:_xmlsignatures|vbaProject\.bin|\.\.|__proto__)(\/|$)/i.test(entry.name)) {
        throw new UnsupportedWord('超大、含宏或带数字签名的文档仅支持预览');
      }
      if (entry.name === '[Content_Types].xml') types = entry.originalSize > 0;
      if (!/^word\/.*\.xml$/i.test(entry.name)) return false;
      if (entry.originalSize > 12 * 1024 * 1024) throw new UnsupportedWord('文档部件过大，仅支持预览');
      return true;
    } });
    if (!types || !parts['word/document.xml']) return invalid;
    const parser = new DOMParser({ errorHandler: () => { throw Error(invalid); } });
    for (const [name, bytes] of Object.entries(parts)) {
      const xml = new TextDecoder(bytes[0] === 255 ? 'utf-16le' : bytes[0] === 254 ? 'utf-16be' : 'utf-8',
        { fatal: true }).decode(bytes);
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return invalid;
      // 不为字体、主题、样式等没有审阅或保护标记的部件构建 DOM。
      const candidate = inspectTag.test(xml);
      if (!candidate && name !== 'word/document.xml') continue;
      const doc = parser.parseFromString(xml, 'application/xml');
      if (name === 'word/document.xml' && (doc.documentElement?.localName !== 'document' ||
          !doc.getElementsByTagNameNS('*', 'body').length)) return invalid;
      if (!candidate) continue;
      const nodes = doc.getElementsByTagNameNS('*', '*');
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (!/\/(?:wordprocessingml\/(?:2006\/)?main|word\/\d+\/wordml)$/.test(node.namespaceURI ?? '')) continue;
        if (reviewElements.has(node.localName)) {
          return '文档含批注或修订，仅支持预览';
        }
        if (node.localName === 'documentProtection' &&
            /^(1|true|on)$/i.test(node.getAttributeNS(node.namespaceURI, 'enforcement') ?? '')) {
          return '文档受保护，仅支持预览';
        }
      }
    }
  } catch (error) {
    return error instanceof UnsupportedWord ? error.message : invalid;
  }
}
