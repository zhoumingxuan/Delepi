import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { officeLimit, ProjectFileError } from './common';

export function officeArchive(bytes: Buffer) {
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
  function parse(name: string, positions = false) {
    const bytes = entries[name];
    if (!bytes || bytes.length > 12 * 1024 * 1024) throw new ProjectFileError('文件结构不完整或单个文档部件过大');
    const xml = strFromU8(bytes);
    const fail = () => { throw new ProjectFileError('文件的 XML 格式不受支持'); };
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) fail();
    return new DOMParser({ errorHandler: fail, locator: positions ? {} : undefined }).parseFromString(xml, 'application/xml');
  }
  function save() {
    for (const [name, doc] of dirty) entries[name] = strToU8(new XMLSerializer().serializeToString(doc));
    const buffer = Buffer.from(zipSync(entries, { level: 4 }));
    if (buffer.length > officeLimit) throw new ProjectFileError('生成文件过大，未保存');
    return buffer;
  }
  return { entries, dirty, parse, save };
}
