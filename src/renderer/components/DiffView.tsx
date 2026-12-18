import { useMemo, useState } from 'react';
import { Button, Pagination } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { copyText } from '../lib/workspace-files';

const pageSize = 400;

function parseLines(patch: string) {
  let left = 1, right = 1, additions = 0, removals = 0;
  let oldRemaining = 0, newRemaining = 0;
  const rows = patch.replace(/\r?\n$/, '').split(/\r?\n/).map(line => {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      left = Number(hunk[1]);
      right = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
    }
    // 块内的 "--- " 和 "+++ " 可以是实际改动，只有块外才是文件头。
    const inside = oldRemaining > 0 || newRemaining > 0;
    const meta = !!hunk || /^(?:diff |index |\\ |===)/.test(line)
      || (!inside && /^(?:--- |\+\+\+ |new file |deleted file |rename |similarity )/.test(line));
    const add = !meta && line.startsWith('+');
    const remove = !meta && line.startsWith('-');
    if (add) additions++;
    if (remove) removals++;
    if (inside && !meta) {
      if (!add) oldRemaining--;
      if (!remove) newRemaining--;
    }
    return { line, old: !meta && !add ? left++ : '', next: !meta && !remove ? right++ : '',
      kind: meta ? 'diff-meta' : add ? 'diff-add' : remove ? 'diff-remove' : '' };
  });
  return { rows, additions, removals };
}

export function DiffView({ patch, compact = false }: { patch: string; compact?: boolean }) {
  const { rows, additions, removals } = useMemo(() => parseLines(patch), [patch]);
  const [page, setPage] = useState(1);
  const current = Math.min(page, Math.ceil(rows.length / pageSize));
  const firstHunk = compact ? rows.findIndex(row => row.line.startsWith('@@ ')) : -1;
  return <section className="diff-view">
    <div className="preview-actions"><strong>代码差异</strong><span>+{additions}　−{removals}</span>
      <Button type="text" size="small" icon={<CopyOutlined />} onClick={() => copyText(patch)}>复制补丁</Button>
    </div>
    <pre key={current}>{rows.slice((current - 1) * pageSize, current * pageSize).map((row, i) =>
      compact && row.kind === 'diff-meta' && /^(--- |\+\+\+ |===|Index:|@@ )/.test(row.line) ?
      (row.line.startsWith('@@ ') && (current - 1) * pageSize + i > firstHunk ? <div key={i} className="diff-meta">…</div> : null) :
      <div key={i} className={row.kind}><span>{row.old}</span><span>{row.next}</span>{row.line}</div>
    )}</pre>
    {rows.length > pageSize && <Pagination size="small" simple current={current} pageSize={pageSize}
      onChange={setPage} total={rows.length} showSizeChanger={false} />}
  </section>;
}
