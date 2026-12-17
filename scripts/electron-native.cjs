'use strict';

const path = require('node:path');

// npm 安装与 Windows 打包共用。ssh2 在没有 cpu-features 时会自动回退。
async function rebuildNative(buildPath, electronVersion, platform, arch) {
  const { rebuild } = await import('@electron/rebuild');
  console.log(`[native] Electron ${electronVersion} ${platform}-${arch}，跳过可选的 cpu-features`);
  await rebuild({
    buildPath, projectRootPath: buildPath, electronVersion, platform, arch,
    ignoreModules: ['cpu-features'],
    disablePreGypCopy: true,
  });
}

exports.beforePack = async ({ packager, arch, electronPlatformName }) => {
  const { Arch } = require('electron-builder');
  await rebuildNative(packager.info.appDir, packager.info.framework.version, electronPlatformName, Arch[arch]);
};

if (require.main === module) {
  rebuildNative(path.resolve(__dirname, '..'), require('electron/package.json').version, process.platform, process.arch)
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
