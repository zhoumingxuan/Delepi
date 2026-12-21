const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Git 会把非 ASCII 文件名写成一串 UTF-8 字节的八进制转义。只解码导航标题。
function patchPath(value: string) {
  const path = value.split('\t', 1)[0].trim();
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/\\\\|\\"|(?:\\[0-3][0-7]{2})+/g, part => part.length === 2 ? part[1] :
    new TextDecoder().decode(Uint8Array.from(part.slice(1).split('\\'), byte => parseInt(byte, 8))));
}

// 按原文偏移索引文件，保留前言、行尾和末尾换行。只在选中文件时切出它的补丁。
export function patchFiles(patch: string) {
  const files: { name: string; start: number; end: number }[] = [];
  let cursor = patch.startsWith('\uFEFF') ? 1 : 0;
  let old = 0, next = 0;
  let pending: 'git' | 'index' | undefined;
  function readLine() {
    const start = cursor;
    const lf = patch.indexOf('\n', start);
    const end = lf < 0 ? patch.length : lf;
    cursor = end + 1;
    return patch.slice(start, patch[end - 1] === '\r' ? end - 1 : end);
  }
  function begin(start: number, name: string) {
    if (files.length) files[files.length - 1].end = start;
    files.push({ name, start: files.length ? start : 0, end: patch.length });
  }
  while (cursor < patch.length) {
    const start = cursor;
    const line = readLine();
    // 正文恰好以 --- 和 +++ 相邻时仍属于当前块。无换行标记不占行数。
    if (old > 0 || next > 0) {
      if (line[0] === '\\') continue;
      if (line[0] === '+' || line[0] === '-' || line[0] === ' ') {
        if (line[0] !== '+') old--;
        if (line[0] !== '-') next--;
        continue;
      }
      old = next = 0;
    }
    const hunk = line.startsWith('@@') && header.exec(line);
    if (hunk) {
      old = Number(hunk[2] ?? 1);
      next = Number(hunk[4] ?? 1);
      pending = undefined;
    } else if (line.startsWith('Index: ')) {
      begin(start, patchPath(line.slice(7)));
      pending = 'index';
    } else if (line.startsWith('diff --git ')) {
      // IDE 导出的补丁可能在同一段同时带有 Index: 和 diff --git。
      const name = patchPath(line.slice(11).replace(/^.*? (?="?b\/)/, '')).replace(/^b\//, '');
      if (pending !== 'index' || files.at(-1)?.name !== name) begin(start, name);
      pending = 'git';
    } else if (line.startsWith('--- ') && patch.startsWith('+++ ', cursor)) {
      const from = patchPath(line.slice(4)), to = patchPath(readLine().slice(4));
      const name = to === '/dev/null' ? from.replace(/^a\//, '') :
        (from.startsWith('a/') || from === '/dev/null' ? to.replace(/^b\//, '') : to);
      if (pending) files[files.length - 1].name = name;
      else begin(start, name);
      pending = undefined;
    } else if (pending && /^(?:rename|copy) to /.test(line)) {
      files[files.length - 1].name = patchPath(line.slice(line.indexOf(' to ') + 4));
    } else if (pending && /^(?:Binary files |GIT binary patch|Cannot display: )/.test(line)) {
      pending = undefined;
    }
  }
  return files.length > 1 ? files : [];
}

// 只索引补丁已有的行。行号 0 表示该侧留空，文本仍引用原行，避免为大文件逐行创建视图对象。
export function diffLines(patch: string, full: boolean, split: boolean, compact = false) {
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const sourceLength = lines.length;
  const left = new Uint32Array(lines.length), right = new Uint32Array(lines.length);
  const before = new Uint32Array(lines.length), after = new Uint32Array(lines.length);
  const changes: number[] = [];
  let count = 0, additions = 0, removals = 0, digits = 1;
  let old = 1, next = 1, oldRemaining = 0, newRemaining = 0;
  let removing = 0, adding = 0, changing = false;
  let context = 0;
  let foldable = false;
  let fileCount = 0;
  const start = full ? lines.findIndex(line => header.test(line)) : -1;
  for (let i = Math.max(start, 0); i < sourceLength; i++) {
    const line = lines[i];
    context = line[0] === ' ' ? context + 1 : 0;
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
    if (!inside && (line.startsWith('diff --git ') || line.startsWith('Index: '))) {
      fileCount++;
      // 同一路径的普通修改只显示一次文件名。新增、删除、重命名和权限信息原样保留。
      const name = lines[i + 2]?.slice(6);
      if (name && line === 'diff --git a/' + name + ' b/' + name && lines[i + 1].startsWith('index ') &&
        lines[i + 2] === '--- a/' + name && lines[i + 3] === '+++ b/' + name) {
        foldable = true;
        if (compact) {
          before[count++] = lines.push(name) - 1;
          changing = false;
          i += 3;
          continue;
        }
      }
    }
    if (hunk || (!inside && /^(?:diff |index |Index: |===|--- |\+\+\+ |new file |deleted file |rename |similarity |old mode |new mode |Binary files )/.test(line))) {
      changing = false;
      before[count++] = i;
      continue;
    }
    // 全文补丁常只有一个 @@。每处改动前后各留三行，行号仍按原文推进。
    if (inside && (context === 4 || (full && !count && context === 1))) {
      let end = i + 1;
      while (end < sourceLength && lines[end][0] === ' ') end++;
      const skip = end - i - (full && end === sourceLength ? 0 : 3);
      if (skip > 1) {
        foldable = true;
        if (compact) {
          before[count++] = lines.push('⋯  ' + skip + ' 行未更改') - 1;
          old += skip;
          next += skip;
          oldRemaining -= skip;
          newRemaining -= skip;
          i += skip - 1;
          continue;
        }
      }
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
  return { lines, left, right, before, after, count, additions, removals, changes, digits, foldable, fileCount };
}
