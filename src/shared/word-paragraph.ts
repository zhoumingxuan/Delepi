// 预览和写回按 document.xml 里的段落顺序定位，跳过的段落也占一个序号。
export function wordParagraph(p: Element, index: number) {
  const parts = Array.from(p.getElementsByTagNameNS('*', 't'));
  const value = parts.map(node => node.textContent).join('');
  const locked = Array.from(p.getElementsByTagNameNS('*', '*')).some(el =>
    /^(p|tab|br|cr|fldChar|fldSimple|del|ins|drawing|object|sdt|sym|hyperlink)$/.test(el.localName));
  return { id: 'P' + (index + 1), parts, value, locked };
}

export function wordProtected(settings: Document) {
  return Array.from(settings.getElementsByTagNameNS('*', 'documentProtection'))
    .some(e => /^(1|true|on)$/.test(e.getAttributeNS(e.namespaceURI, 'enforcement') || ''));
}

// 每段格式由原有的 w:r 决定。审阅范围可能跨段，范围内的中间段也保持只读。
export function wordTextRuns(doc: Document) {
  const ranges = new Set<string>();
  const protectedParagraphs = new Set<Element>();
  for (const el of Array.from(doc.getElementsByTagNameNS('*', '*'))) {
    if (el.localName === 'p' && ranges.size) protectedParagraphs.add(el);
    const marker = /^(commentRange|moveFromRange|moveToRange)(Start|End)$/.exec(el.localName);
    if (!marker) continue;
    const key = marker[1] + el.getAttributeNS(el.namespaceURI, 'id');
    if (marker[2] === 'Start') ranges.add(key);
    else ranges.delete(key);
  }
  return Array.from(doc.getElementsByTagNameNS('*', 'p'), (p, index) => {
    const { id, parts, value, locked } = wordParagraph(p, index);
    const blocked = { value, runs: [] };
    if (locked || protectedParagraphs.has(p) || !parts.length) return blocked;
    for (let parent = p.parentNode; parent?.nodeType === 1; parent = parent.parentNode) {
      if (!/^(body|document|tbl|tr|tc)$/.test((parent as Element).localName)) return blocked;
    }
    const descendants = Array.from(p.getElementsByTagNameNS('*', '*'));
    if (descendants.some(el => /^(comment|move|customXml|perm|instrText|delText|footnote|endnote)|Change$/.test(el.localName))) return blocked;
    if (parts.some(t => t.parentNode?.parentNode !== p || (t.parentNode as Element).localName !== 'r' ||
        (t.parentNode as Element).getElementsByTagNameNS('*', 't').length !== 1)) return blocked;
    return { value, runs: parts.map((node, i) => ({ id: id + '.' + (i + 1), node, value: node.textContent ?? '' })) };
  });
}
