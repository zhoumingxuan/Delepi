import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parsePatch } from 'diff';

// 只处理简报中明确标注的差异。文件名由本机生成，永远不按补丁内的路径读写。
export async function deliverBriefDiff(markdown: string, directory: string): Promise<string> {
  const blocks = [...markdown.matchAll(/^(`{3}|~{3})(?:diff|patch)[ \t]*\r?\n([\s\S]*?)^\1[ \t]*\r?$/gmi)];
  if (!blocks.length) return markdown;
  const patch = blocks.map(block => block[2]).join('');
  try {
    const files = parsePatch(patch);
    if (!files.length || files.some(file => !file.oldFileName || !file.newFileName ||
      !file.hunks.some(hunk => hunk.lines.some(line => /^[+-]/.test(line))))) return markdown;

    await mkdir(directory, { recursive: true });
    const dest = path.join(directory, 'changes-' + randomUUID() + '.patch');
    await writeFile(dest, patch, { flag: 'wx', encoding: 'utf8' });
    const href = pathToFileURL(dest).href.replaceAll('(', '%28').replaceAll(')', '%29');
    let result = markdown;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const start = blocks[i].index!;
      result = result.slice(0, start) + (i === 0 ? '[查看变更](' + href + ')' : '') +
        result.slice(start + blocks[i][0].length);
    }
    return result;
  } catch {
    // 缺失原文、格式错误或无法落盘时保留原简报，已有阅读器仍可展示内联差异。
    return markdown;
  }
}
