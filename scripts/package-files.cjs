'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { join, dirname, basename, resolve } = require('node:path');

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

function matches(file, item) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && item?.size === stat.size && item.sha256 === digest(file);
}

// 只读取本次构建的输入。dist、release、artifacts 和测试目录均不参与。
function fingerprint(root, inputs) {
  const hash = crypto.createHash('sha256');
  function visit(key) {
    const file = join(root, key);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    hash.update(key + '\0');
    if (!stat) return hash.update('missing\0');
    if (stat.isSymbolicLink()) return hash.update('link:' + fs.readlinkSync(file) + '\0');
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (name !== '__pycache__' && !name.endsWith('.pyc')) visit(key + '/' + name);
      }
    } else if (key.endsWith('/.beez-preset')) {
      const preset = readCache(file);
      if (preset) {
        delete preset.buildDate;
        hash.update(JSON.stringify(preset));
      } else hash.update(digest(file));
    } else if (stat.isFile()) hash.update(digest(file));
  }
  inputs.forEach(visit);
  return hash.digest('hex');
}

function fullInputs(root, platform, arch, channel) {
  const files = [
    'package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'node_modules/electron/package.json',
    'node_modules/dugite/git', 'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    'src', 'index.html', 'public', 'skills', 'main-skills', 'vite.config.ts', 'tsconfig.json', 'tsconfig.node.json',
    '.env', '.env.local', '.env.production', '.env.production.local',
    'electron-builder-' + platform + '.yml', 'resources/icon.png', 'resources/python-' + platform,
    'requirements/requirements-preset-' + platform + '.txt', 'scripts/build-preset-python.ts',
    'scripts/release-win10.cjs', 'scripts/electron-native.cjs', 'scripts/package.cjs',
  ];
  if (platform === 'mac') files.push('resources/icon-mac.icns', 'scripts/mac');
  if (platform === 'win10') files.push('resources/installer.nsh', 'resources/start-menu.nsh', 'resources/icon.ico', 'cert/DelepiDev.pfx',
    'scripts/check-windows-runtime.cjs', 'scripts/sign.cjs', 'scripts/windows/stop-installed.ps1');
  return [platform, arch, channel, fingerprint(root, files)].join('/');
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

// 新文件通过校验后再切换。多个目录中任意一步失败，按相反顺序恢复原归档。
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

function validUpdate(dir, stamp, inputs) {
  if (!stamp || stamp.inputs !== inputs) return false;
  const file = join(dir, 'release.json');
  if (!fs.existsSync(file) || digest(file) !== stamp.manifest) return false;
  const { setup, update } = readCache(file);
  return [setup, update].every(item => !item ||
    (basename(item.fileName) === item.fileName && matches(join(dir, item.fileName), item)));
}

module.exports = { digest, describe, readCache, matches, fingerprint, fullInputs, replaceArtifacts, validUpdate };
