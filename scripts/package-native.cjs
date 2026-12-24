'use strict';

// Mac 归档完整安装包和独立主程序更新包。Linux 沿用完整 AppImage。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { describe, digest, fingerprint, fullInputs, readCache, matches, replaceArtifacts, validUpdate } = require('./package-files.cjs');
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

function createRelease({ platform, arch }, root = path.resolve(__dirname, '..'), version = require('../package.json').version) {
  const target = platform + '-' + arch;
  const ext = platform === 'mac' ? 'dmg' : 'AppImage';
  const fileArch = platform === 'linux' && arch === 'x64' ? 'x86_64' : arch;
  const name = 'Delepi-' + version + '-' + platform + '-' + fileArch + '.' + ext;
  const mac = platform === 'mac';
  const updateName = 'Delepi-Update-' + version + '-mac-' + arch + '.dmg';
  const updater = '更新 Delepi.app';
  const validTree = (dir, receipt) => !mac || (fs.existsSync(join(dir, 'slim', updater)) &&
    receipt.slim === fingerprint(dir, ['slim']));
  const archive = join(root, 'artifacts');
  const full = channel => join(archive, 'full', channel, target, version);

  function makeFull(channel, build) {
    const dir = full(channel);
    const cached = readCache(join(dir, 'build.json'));
    if (cached?.version === version && cached.setup?.fileName === name &&
        cached.inputs === fullInputs(root, platform, arch, channel) && matches(join(dir, name), cached.setup) &&
        validTree(dir, cached)) {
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
      const receipt = { platform, arch, channel, version, setup, inputs };
      if (mac) {
        fs.mkdirSync(join(stage, 'slim'));
        fs.renameSync(join(output, updater), join(stage, 'slim', updater));
        receipt.slim = fingerprint(stage, ['slim']);
      }
      fs.writeFileSync(join(stage, 'build.json'), JSON.stringify(receipt));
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
    const info = { schemaVersion: 3, platform, arch, channel, version, id: setup.sha256, setup };
    if (!validTree(dir, built)) throw Error('Mac 更新器缺失或校验失败，请运行 npm run release:mac-' + channel);
    const inputs = JSON.stringify([setup.sha256, digest(__filename), ...(mac ? [built.slim] : [])]);
    if (validUpdate(dest, built.update, inputs)) {
      console.log('升级归档校验通过，复用', dest);
      return;
    }
    const stage = fs.mkdtempSync(join(parent, '.build-'));
    try {
      archiveFile(join(dir, name), join(stage, name));
      if (mac) {
        execFileSync('/usr/bin/hdiutil', ['create', '-volname', 'Delepi ' + version + ' 更新',
          '-srcfolder', join(dir, 'slim'), '-format', 'UDZO', join(stage, updateName)], { stdio: 'inherit' });
        info.update = { ...describe(stage, updateName), type: 'slim' };
        if (info.update.sha256 === setup.sha256 || !info.update.size) throw Error('Mac 更新包生成失败');
      }
      fs.writeFileSync(join(stage, 'release.json'), JSON.stringify(info));
      built.update = { inputs, manifest: digest(join(stage, 'release.json')) };
      replaceArtifacts([[stage, dest]]);
      fs.writeFileSync(receipt, JSON.stringify(built));
      console.log('更新归档已就绪', dest);
    } finally {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  return { makeFull, makeUpdate };
}

module.exports = { createRelease };
