const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// 只索引补丁已有的行。行号 0 表示该侧留空，文本仍引用原行，避免为大文件逐行创建视图对象。
export function diffLines(patch: string, full: boolean, split: boolean) {
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const left = new Uint32Array(lines.length), right = new Uint32Array(lines.length);
  const before = new Uint32Array(lines.length), after = new Uint32Array(lines.length);
  const changes: number[] = [];
  let count = 0, additions = 0, removals = 0, digits = 1;
  let old = 1, next = 1, oldRemaining = 0, newRemaining = 0;
  let removing = 0, adding = 0, changing = false;
  const start = full ? lines.findIndex(line => header.test(line)) : -1;
  for (let i = Math.max(start, 0); i < lines.length; i++) {
    const line = lines[i];
    const hunk = line.startsWith('@@') && header.exec(line);
    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
      digits = Math.max(digits, String(Math.max(old + oldRemaining - 1, next + newRemaining - 1)).length);
      if (i === start) continue;
    }
    // “文件末尾无换行”附在对应一侧，不能把同一次替换拆成两处更改。
    if (line.startsWith('\\ ')) {
      if (!full) before[count++] = i;
      continue;
    }
    // 块内的 --- / +++ 是正文，块外的文件头不能计入增删。
    const inside = oldRemaining > 0 || newRemaining > 0;
    if (hunk || (!inside && /^(?:diff |index |Index: |===|--- |\+\+\+ |new file |deleted file |rename |similarity |old mode |new mode |Binary files )/.test(line))) {
      changing = false;
      before[count++] = i;
      continue;
    }
    const del = line[0] === '-', add = line[0] === '+';
    if ((del || add) && !changing) {
      changes.push(count);
      removing = adding = count;
    }
    changing = del || add;
    // 同一连续改动中的删除和新增从相同位置排起，较短一侧留空。
    const row = split && changing ? (del ? removing++ : adding++) : count;
    if (!add) {
      left[row] = old++;
      before[row] = i;
      oldRemaining--;
    } else additions++;
    if (!del) {
      right[row] = next++;
      after[row] = i;
      newRemaining--;
    } else removals++;
    count = Math.max(count, row + 1);
  }
  digits = Math.max(digits, String(Math.max(old, next) - 1).length);
  return { lines, left, right, before, after, count, additions, removals, changes, digits };
}
