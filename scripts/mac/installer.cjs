'use strict';

const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { copyFileSync, cpSync, existsSync, writeFileSync } = require('node:fs');

// 全量安装器保留原应用。更新器单独复制主程序，在签名之前排除两个内置环境。
function copyMainApp(app, dest) {
  const resources = join(app, 'Contents', 'Resources');
  const excluded = new Set(['git', 'python'].map(name => join(resources, name)));
  cpSync(app, dest, { recursive: true, verbatimSymlinks: true, filter: file => !excluded.has(file) });
  writeFileSync(join(dest, 'Contents', 'Resources', '.delepi-slim'), '');
}

exports.afterSign = async ({ appOutDir, outDir, packager, targets, arch }) => {
  if (!targets.some(target => target.name === 'dmg')) return;
  const app = join(appOutDir, 'Delepi.app');
  const run = (name, ...args) => execFileSync('/usr/bin/' + name, args, { stdio: 'inherit' });
  for (const name of ['git', 'python']) {
    if (!existsSync(join(app, 'Contents', 'Resources', name))) throw Error('Mac 全量包缺少 ' + name);
  }
  const config = packager.platformSpecificBuildOptions;
  const { keychainFile } = await packager.codeSigningInfo.value;
  const identity = config.identity === null ? null : await packager.helper.findSigningIdentity(
    false, config.type === 'development', config.identity, keychainFile, config);
  const signer = identity?.hash || identity?.name || '-';
  async function createInstaller(installer, slim) {
    const resources = join(installer, 'Contents', 'Resources');
    const info = join(installer, 'Contents', 'Info.plist');
    run('osacompile', '-l', 'JavaScript', '-o', installer, join(__dirname, 'install.js'));
    copyFileSync(join(__dirname, 'install-worker.js'), join(resources, 'install-worker.js'));
    run('plutil', '-replace', 'CFBundleIdentifier', '-string', slim ? 'com.delepi.updater' : 'com.delepi.installer', info);
    run('plutil', '-replace', 'CFBundleIconFile', '-string', 'applet.icns', info);
    copyFileSync(join(app, 'Contents', 'Resources', 'icon.icns'), join(resources, 'applet.icns'));
    const payload = join(resources, 'Delepi.app');
    if (slim) {
      copyMainApp(app, payload);
      if (signer === '-') run('codesign', '--force', '--deep', '--sign', '-', payload);
      else if (!await packager.sign(payload, null, null, arch)) throw Error('Mac 更新包签名失败');
    } else {
      run('ditto', app, payload);
    }
    run('codesign', '--force', '--sign', signer, ...(keychainFile ? ['--keychain', keychainFile] : []),
      ...(signer === '-' ? [] : ['--options', 'runtime']), installer);
    if (signer !== '-') await packager.helper.notarizeIfProvided(installer);
  }
  await createInstaller(join(outDir, '安装 Delepi.app'), false);
  if (process.env.DELEPI_RELEASE_CHANNEL) await createInstaller(join(outDir, '更新 Delepi.app'), true);
};
