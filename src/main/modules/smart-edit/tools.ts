import { withDraftFile } from './temporary';
import { readFileTool } from '../../tools/read-file';
import { fsSearch } from '../../tools/fs-search';
import type { Draft } from './draft';

export async function executeEditTool(name: string, args: Record<string, unknown>, draft: Draft, signal: AbortSignal) {
  switch (name) {
    case 'read_file':
      return withDraftFile(draft.entries(), path => readFileTool({
        path, start_line: args.start_line, end_line: args.end_line, include_total_lines: true,
      }, { signal }));
    case 'fs_search':
      return withDraftFile(draft.entries(), file_path => fsSearch({
        file_path, content: args.content, case_sensitive: args.case_sensitive,
      }, { signal }));
    default:
      if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > 200) throw Error('需要提供 1 到 200 条 edits');
      draft.edit(name, args.edits);
      return { success: true, updated: args.edits.length, draft: true };
  }
}
