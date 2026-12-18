import type { OfficeChange } from '../../../shared/smart-edit';
import { ProjectFileError, textLimit } from '../project-files/common';

export interface Draft {
  directory?: string;
  entries(): string[];
  edit(tool: string, edits: Record<string, string>[]): void;
  result(): { text: string } | { changes: OfficeChange[] } | undefined;
  serialize?(): Buffer;
}

export function textDraft(original: string): Draft {
  let text = original;
  if (Buffer.byteLength(text) > textLimit) throw new ProjectFileError('编辑范围超过 1 MB，请选中需要修改的部分');
  return {
    entries: () => text.split('\n'),
    edit(tool, edits) {
      if (tool !== 'edit_file') throw Error('请调用 edit_file');
      let next = text;
      for (const { before, after } of edits) {
        if (typeof before !== 'string' || typeof after !== 'string' || (!before && next)) throw Error('请提供准确的 before 和 after');
        const i = next.indexOf(before);
        if (i < 0) throw Error('没有找到原文，重新读取后再替换');
        if (before && next.indexOf(before, i + 1) !== -1) throw Error('匹配多处，请补充前后文');
        next = next.slice(0, i) + after.replace(/\r\n?/g, '\n') + next.slice(i + before.length);
        if (Buffer.byteLength(next) > textLimit || next.includes('\0')) throw Error('修改结果超过文本限制');
      }
      text = next;
    },
    result: () => text === original ? undefined : { text },
  };
}

export function excerpt(draft: Draft) {
  const entries = draft.entries();
  const lines: string[] = [];
  let size = 0;
  for (const value of entries) {
    if (size >= 8000 || lines.length >= 60) break;
    const line = value.length > 4000 ? value.slice(0, 4000) + '…' : value;
    lines.push((lines.length + 1) + ' | ' + line);
    size += line.length;
  }
  return { total: entries.length, lines };
}
