export type ConflictBlock = {
  from: number; to: number; current: string; incoming: string; base?: string;
};

// 以工作区为准，保留 Git 自动合并的内容和用户已经手改的段落。兼容 diff3 和 zdiff3。
export function scanConflicts(text: string) {
  const blocks: ConflictBlock[] = [];
  let start: { from: number; content: number; width: number } | undefined;
  let base: number | undefined, baseContent = 0, divider: number | undefined, incoming = 0;
  let incomplete = false;
  const markers = /^(<{7,}|>{7,}|\|{7,}|={7,})(?:[ \t].*)?(?:\n|$)/gm;
  for (const match of text.matchAll(markers)) {
    const token = match[1], kind = token[0];
    const at = match.index, after = at + match[0].length;
    if (kind === '<') {
      if (start) incomplete = true;
      start = { from: at, content: after, width: token.length };
      base = divider = undefined;
    } else if (!start || token.length !== start.width) {
      if (kind === '>' || kind === '|') incomplete = true;
    } else if (kind === '|' && base === undefined && divider === undefined) {
      base = at;
      baseContent = after;
    } else if (kind === '=' && match[0].trim() === token && divider === undefined) {
      divider = at;
      incoming = after;
    } else if (kind === '>') {
      if (divider === undefined) incomplete = true;
      else blocks.push({
        from: start.from, to: after, current: text.slice(start.content, base ?? divider),
        base: base === undefined ? undefined : text.slice(baseContent, divider),
        incoming: text.slice(incoming, at),
      });
      start = undefined;
    }
  }
  return { blocks, incomplete: incomplete || !!start };
}
