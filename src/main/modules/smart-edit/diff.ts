import { writeFile } from 'node:fs/promises';
import { withScratch } from './temporary';
import path from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import { gitAt } from '../project-files/version-store';
import { ProjectFileError } from '../project-files/common';

// Only the two snapshots are visible to Git. No repository, index, clean filters or hooks are needed.
export async function draftDiff(name: string, before: string, after: string, signal: AbortSignal) {
  const label = path.basename(name).replace(/[\r\n\t]/g, ' ');
  const left = 'a/' + label, right = 'b/' + label;
  try {
    const output = await withScratch(async dir => {
      await writeFile(path.join(dir, 'before'), before, { mode: 0o600, flag: 'wx' });
      await writeFile(path.join(dir, 'after'), after, { mode: 0o600, flag: 'wx' });
      return gitAt(dir, signal)(['diff', '--no-index', '--text', '--no-ext-diff',
        '--no-textconv', '--no-color', '--no-renames', '--', 'before', 'after']);
    });
    const patch = output.toString();
    const hunk = patch.indexOf('\n@@ ');
    if (hunk >= 0) return '--- ' + left + '\n+++ ' + right + patch.slice(hunk);
  } catch {
    signal.throwIfAborted();
  }
  const patch = structuredPatch(left, right, before, after, '', '', { context: 3, timeout: 300, maxEditLength: 4000 });
  if (!patch) throw new ProjectFileError('差异过大，请缩小编辑范围');
  return formatPatch(patch);
}
