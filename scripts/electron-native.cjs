'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

// electron-builder 会整目录复制 electronDist，只交给它运行文件，避免混入开发时生成的 data。
async function installedElectron({ packager, platformName, version, arch }) {
  if (platformName !== process.platform) return;
  const dist = path.join(packager.projectDir, 'node_modules', 'electron', 'dist');
  const binary = { win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron', linux: 'electron' };
  const exe = path.join(dist, binary[platformName]);
  if (!fs.existsSync(exe)) return;
  const actual = execFileSync(exe, ['-p', 'process.versions.electron + "/" + process.arch'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  }).trim();
  if (actual !== version + '/' + arch) {
    console.log(`[electron] 已安装 ${actual}，目标 ${version}/${arch}，改用打包器缓存`);
    return;
  }
  // macOS 的打包器只复制 Electron.app。Linux 会复制整个目录，不能带上开发数据。
  if (platformName === 'darwin') return dist;
  if (platformName === 'linux') {
    return fs.existsSync(path.join(dist, 'data')) ? undefined : dist;
  }
  const files = [
    'electron.exe', 'LICENSE', 'LICENSES.chromium.html', 'resources.pak', 'icudtl.dat',
    'chrome_100_percent.pak', 'chrome_200_percent.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin',
    'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll',
    'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll',
  ];
  const locales = fs.readdirSync(path.join(dist, 'locales')).filter(name => name.endsWith('.pak'));
  if (!locales.includes('en-US.pak')) return;
  const runtime = await packager.info.tempDirManager.createTempDir({ prefix: 'electron' });
  fs.mkdirSync(path.join(runtime, 'locales'));
  for (const file of [...files, ...locales.map(name => path.join('locales', name))]) {
    const source = path.join(dist, file);
    const dest = path.join(runtime, file);
    try {
      fs.linkSync(source, dest);
    } catch (error) {
      if (!['EXDEV', 'EPERM', 'ENOTSUP'].includes(error.code)) throw error;
      fs.copyFileSync(source, dest);
    }
  }
  console.log(`[electron] 复用已安装的 Electron ${actual}`);
  return runtime;
}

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
  require('./build-cache.cjs').configureBuildCache();
  packager.config.electronDist ??= installedElectron;
  packager.config.electronDownload ??= {};
  packager.config.electronDownload.cache ??= process.env.ELECTRON_CACHE;
  // macOS 和 Linux 保留 electron-builder 原有的原生依赖重建流程。
  if (electronPlatformName !== 'win32') return;
  await rebuildNative(packager.info.appDir, packager.info.framework.version, electronPlatformName, Arch[arch]);
};

if (require.main === module) {
  rebuildNative(path.resolve(__dirname, '..'), require('electron/package.json').version, process.platform, process.arch)
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
