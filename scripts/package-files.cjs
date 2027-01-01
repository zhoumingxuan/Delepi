'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { join, dirname, resolve } = require('node:path');

const buf = Buffer.allocUnsafe(256 * 1024);
function digest(file) {
  const sha = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) sha.update(buf.subarray(0, n));
    return sha.digest('hex');
  } finally { fs.closeSync(fd); }
}
function describe(dir, fileName) {
  const file = join(dir, fileName);
  return { fileName, size: fs.statSync(file).size, sha256: digest(file) };
}

function readCache(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

// Windows 在签名和扫描 EXE 时可能短时占用目录，换版和回滚使用相同的移动逻辑。
function move(source, dest) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.renameSync(source, dest); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM','EBUSY','EACCES'].includes(error.code) || attempt >= 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
  }
}

// 构建完成后切换产物。多个目录中任意一步失败，按相反顺序恢复原归档。
function replaceArtifacts(entries) {
  const changes = [];
  try {
    for (const [source, dest] of entries) {
      const parent = dirname(dest);
      fs.mkdirSync(parent, { recursive: true });
      if (fs.realpathSync(parent) !== resolve(parent) || fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw Error('归档路径不能指向其他目录 ' + dest);
      }
      const backup = fs.existsSync(dest) ? join(parent, '.previous-' + crypto.randomUUID()) : null;
      if (backup) move(dest, backup);
      const change = { source, dest, backup, moved: false };
      changes.push(change);
      move(source, dest);
      change.moved = true;
    }
  } catch (error) {
    for (const entry of changes.reverse()) {
      if (entry.moved) move(entry.dest, entry.source);
      if (entry.backup) move(entry.backup, entry.dest);
    }
    throw error;
  }
  for (const { backup } of changes) {
    if (backup) fs.rmSync(backup, { recursive: true, force: true, maxRetries: 5 });
  }
}

module.exports = { digest, describe, readCache, replaceArtifacts };
