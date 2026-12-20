'use strict';

// macOS / Linux 按原始安装文件分块，客户端还原的文件保留原始签名、文件系统和权限信息。
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { describe, digest, fullInputs, readCache, matches, replaceArtifacts, validUpdate } = require('./package-files.cjs');
const { join } = path;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function archiveFile(source, target) {
  try {
    fs.linkSync(source, target);
  } catch (error) {
    if (!['EXDEV', 'ENOTSUP', 'EPERM', 'EOPNOTSUPP'].includes(error.code)) throw error;
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  }
}

function blocks(file, size) {
  const map = JSON.parse(gunzipSync(fs.readFileSync(file)));
  const [entry] = map.files;
  if (map.version !== '2' || map.files.length !== 1 || entry.offset !== 0 ||
      entry.checksums.length !== entry.sizes.length || entry.sizes.some(n => !Number.isSafeInteger(n) || n <= 0) ||
      entry.sizes.reduce((a, b) => a + b, 0) !== size) throw Error('安装包分块索引无效');
  return entry;
}

// 连续区间合并为一次复制。-1 表示从补丁中顺序读取，其余值为旧安装包内的偏移。
function ranges(base, next) {
  const offsets = new Map();
  let offset = 0;
  base.checksums.forEach((key, index) => {
    offsets.set(key, offset);
    offset += base.sizes[index];
  });
  const result = [];
  next.checksums.forEach((key, index) => {
    const source = offsets.get(key) ?? -1;
    const length = next.sizes[index];
    const last = result.at(-1);
    if (last && (last[0] === -1 ? source === -1 : source === last[0] + last[1])) last[1] += length;
    else result.push([source, length]);
  });
  return result;
}

function baseline(parent, info) {
  const previous = fs.readdirSync(parent).filter(v => /^\d+\.\d+\.\d+$/.test(v) &&
    v.localeCompare(info.version, 'en', { numeric: true }) < 0 && fs.existsSync(join(parent, v, 'release.json')))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (!previous) return null;
  const old = read(join(parent, previous, 'release.json'));
  const oldMap = join(parent, previous, 'setup.blockmap');
  if (old.channel !== info.channel || old.platform !== info.platform || old.arch !== info.arch ||
      old.version !== previous || digest(oldMap) !== old.blockMapSha256) throw Error('上一版的发行信息或分块索引不匹配');
  return { old, oldMap, previous };
}

async function makeDelta(stage, info, base) {
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
  const source = join(stage, info.setup.fileName);
  const index = join(stage, 'setup.blockmap');
  await buildBlockMap(source, 'gzip', index);
  info.blockMapSha256 = digest(index);
  if (!base) return null;
  const { old, oldMap, previous } = base;
  const plan = ranges(blocks(oldMap, old.setup.size), blocks(index, info.setup.size));
  const header = Buffer.from(JSON.stringify(plan));
  const changed = plan.reduce((bytes, [start, count]) => start === -1 ? bytes + count : bytes, 0);
  if (header.length > 8 * 1024 * 1024 || changed + header.length + 4 >= info.setup.size) return null;

  const name = info.setup.fileName + '.delta';
  const output = fs.openSync(join(stage, name), 'wx');
  try {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    fs.writeFileSync(output, length);
    fs.writeFileSync(output, header);
    const input = fs.openSync(source, 'r');
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      let offset = 0;
      for (const [start, size] of plan) {
        if (start === -1) {
          for (let n = 0; n < size; n += buf.length) {
            const count = Math.min(buf.length, size - n);
            if (fs.readSync(input, buf, 0, count, offset + n) !== count) throw Error('安装包读取不完整');
            fs.writeFileSync(output, buf.subarray(0, count));
          }
        }
        offset += size;
      }
    } finally { fs.closeSync(input); }
  } finally { fs.closeSync(output); }
  return { ...describe(stage, name), baseVersion: previous, baseSha256: old.setup.sha256 };
}

function createRelease({ platform, arch }, root = path.resolve(__dirname, '..'), version = require('../package.json').version) {
  const target = platform + '-' + arch;
  const ext = platform === 'mac' ? 'dmg' : 'AppImage';
  const fileArch = platform === 'linux' && arch === 'x64' ? 'x86_64' : arch;
  const name = 'Delepi-' + version + '-' + platform + '-' + fileArch + '.' + ext;
  const archive = join(root, 'artifacts');
  const full = channel => join(archive, 'full', channel, target, version);

  function makeFull(channel, build) {
    const dir = full(channel);
    const cached = readCache(join(dir, 'build.json'));
    if (cached?.version === version && cached.setup?.fileName === name &&
        cached.inputs === fullInputs(root, platform, arch, channel) && matches(join(dir, name), cached.setup)) {
      console.log('构建输入未变，复用完整安装包', join(dir, name));
      return;
    }
    build(channel);
    const output = join(root, 'release-' + platform);
    const setup = describe(output, name);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const stage = fs.mkdtempSync(join(path.dirname(dir), '.full-'));
    try {
      archiveFile(join(output, name), join(stage, name));
      const inputs = fullInputs(root, platform, arch, channel);
      fs.writeFileSync(join(stage, 'build.json'), JSON.stringify({ platform, arch, channel, version, setup, inputs }));
      replaceArtifacts([[stage, dir]]);
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    console.log('完整安装包已就绪', join(dir, name));
  }

  async function makeUpdate(channel) {
    const dir = full(channel);
    const receipt = join(dir, 'build.json');
    if (!fs.existsSync(receipt)) {
      const command = platform === 'mac' ? 'release:mac-' + channel : 'release -- ' + channel;
      throw Error('缺少 ' + target + ' 构建，请在对应平台运行 npm run ' + command);
    }
    const built = read(receipt);
    const { setup } = built;
    if (built.channel !== channel || built.version !== version || built.platform !== platform || built.arch !== arch ||
        setup.fileName !== name || setup.size !== fs.statSync(join(dir, name)).size ||
        setup.sha256 !== digest(join(dir, name))) throw Error('平台、架构、渠道或安装包校验失败');
    const parent = join(archive, channel, target);
    const dest = join(parent, version);
    fs.mkdirSync(parent, { recursive: true });
    const info = { schemaVersion: 2, platform, arch, channel, version, id: setup.sha256, setup };
    const base = baseline(parent, info);
    const inputs = JSON.stringify([setup.sha256, base?.previous, base?.old.setup.sha256,
      base?.old.blockMapSha256, digest(__filename)]);
    const index = join(dest, 'setup.blockmap');
    if (validUpdate(dest, built.update, inputs) && fs.existsSync(index) && digest(index) === built.update.index) {
      console.log('升级归档校验通过，复用', dest);
      return;
    }
    const stage = fs.mkdtempSync(join(parent, '.build-'));
    try {
      archiveFile(join(dir, name), join(stage, name));
      info.update = await makeDelta(stage, info, base);
      fs.writeFileSync(join(stage, 'release.json'), JSON.stringify(info));
      built.update = { inputs, manifest: digest(join(stage, 'release.json')), index: info.blockMapSha256 };
      replaceArtifacts([[stage, dest]]);
      fs.writeFileSync(receipt, JSON.stringify(built));
      console.log('更新归档已就绪', dest, info.update ? '差分字节数 ' + info.update.size : '无可用差分，使用完整安装包');
    } finally {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  return { makeFull, makeUpdate };
}

module.exports = { createRelease };
