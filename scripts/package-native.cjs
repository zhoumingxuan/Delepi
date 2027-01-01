'use strict';

// Mac 归档完整安装包和独立主程序更新包。Linux 沿用完整 AppImage。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { describe, replaceArtifacts } = require('./package-files.cjs');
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
  const archive = join(root, 'artifacts');
  const full = channel => join(archive, 'full', channel, target, version);

  function makeFull(channel, build) {
    const dir = full(channel);
    build(channel);
    const output = join(root, 'release-' + platform);
    const setup = describe(output, name);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const stage = fs.mkdtempSync(join(path.dirname(dir), '.full-'));
    try {
      archiveFile(join(output, name), join(stage, name));
      const receipt = { platform, arch, channel, version, setup };
      if (mac) {
        fs.mkdirSync(join(stage, 'slim'));
        fs.renameSync(join(output, updater), join(stage, 'slim', updater));
      }
      fs.writeFileSync(join(stage, 'build.json'), JSON.stringify(receipt));
      replaceArtifacts([[stage, dir]]);
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
    console.log('完整安装包已就绪', join(dir, name));
  }

  async function makeUpdate(channel) {
    const dir = full(channel);
    const { setup } = read(join(dir, 'build.json'));
    const parent = join(archive, channel, target);
    const dest = join(parent, version);
    fs.mkdirSync(parent, { recursive: true });
    const info = { schemaVersion: 3, platform, arch, channel, version, id: setup.sha256, setup };
    const stage = fs.mkdtempSync(join(parent, '.build-'));
    try {
      archiveFile(join(dir, name), join(stage, name));
      if (mac) {
        execFileSync('/usr/bin/hdiutil', ['create', '-volname', 'Delepi ' + version + ' 更新',
          '-srcfolder', join(dir, 'slim'), '-format', 'UDZO', join(stage, updateName)], { stdio: 'inherit' });
        info.update = { ...describe(stage, updateName), type: 'slim' };
      }
      fs.writeFileSync(join(stage, 'release.json'), JSON.stringify(info));
      replaceArtifacts([[stage, dest]]);
      console.log('更新归档已就绪', dest);
    } finally {
      if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  return { makeFull, makeUpdate };
}

module.exports = { createRelease };
