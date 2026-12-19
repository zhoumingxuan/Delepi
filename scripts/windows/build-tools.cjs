'use strict';

const fs = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { getMakeNsisPath, getNsisElevatePath, getNsisPluginsPath } = require('app-builder-lib/out/toolsets/windows');
const { readCacheStateFile, validateCacheDirectory } = require('app-builder-lib/out/util/cacheState');
const { resolveEnvToolsetPath } = require('builder-util');
const { digest } = require('../package-files.cjs');

const root = resolve(__dirname, '../..');
const file = path => fs.statSync(path, { throwIfNoEntry: false })?.isFile();
const entries = dir => fs.existsSync(dir) ? fs.readdirSync(dir) : [];

// 对应锁定版本的 app-builder-lib/out/toolsets/windows。归档仍交给原下载器校验并解压。
const nsis = {
  id: 'nsis-3.0.4.1', key: 'ELECTRON_BUILDER_NSIS_DIR',
  hash: '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa',
  valid: dir => file(join(dir, 'Bin/makensis.exe')) && file(join(dir, 'elevate.exe')),
};
const resources = {
  id: 'nsis-resources-3.4.1', key: 'ELECTRON_BUILDER_NSIS_RESOURCES_DIR',
  hash: '593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103',
  valid: dir => entries(join(dir, 'plugins/x86-unicode')).some(name => /\.dll$/i.test(name)),
};

// 兼容旧版的固定目录和新版按下载地址区分的目录。跳过中断的解压任务。
async function cachedTool(roots, id, legacyGroup, valid) {
  for (const dir of roots) {
    const group = join(dir, id);
    const prefix = id === '7zip@1.0.0' ? '7zip-win-x64-' : id + '-';
    for (const name of entries(group)) {
      if (!name.startsWith(prefix) || !name.endsWith('.state')) continue;
      const tool = join(group, name.slice(0, -6));
      const state = await readCacheStateFile(tool);
      if (state?.state === 'complete' && valid(tool) && await validateCacheDirectory(tool, state.fileCount)) return tool;
    }
    if (legacyGroup) {
      const legacy = join(dir, legacyGroup, id);
      if (valid(legacy)) return legacy;
    }
  }
}

// 旧地址的下载缓存可能仅剩原始压缩包。只复用哈希一致的文件。
function importArchive(roots, tool) {
  const name = tool.id + '.7z';
  const dest = join(roots[0], tool.id, name);
  for (const dir of roots) {
    const downloads = join(dir, 'downloads');
    const paths = [join(dir, tool.id, name), join(dir, name),
      ...entries(downloads).map(key => join(downloads, key, name))];
    for (const source of paths) {
      if (!file(source) || digest(source) !== tool.hash) continue;
      if (source !== dest) {
        fs.mkdirSync(dirname(dest), { recursive: true });
        fs.copyFileSync(source, dest);
      }
      return true;
    }
  }
  return false;
}

async function prepareNsis(roots, tool) {
  const env = process.env;
  const name = tool.id + '.7z';
  try {
    if (!env[tool.key]) {
      const cached = await cachedTool(roots, tool.id, 'nsis', tool.valid);
      if (cached) env[tool.key] = cached;
      else if (!importArchive(roots, tool)) {
        if (env.ELECTRON_BUILDER_OFFLINE === 'true') throw Error('离线模式下缺少有效缓存');
        console.log('[构建工具] 缓存缺失，正在获取 ' + name);
      }
    }
    if (tool === nsis) {
      const compiler = await getMakeNsisPath();
      const elevate = await getNsisElevatePath();
      if (!file(compiler.path)) throw Error('找不到 makensis.exe');
      env[tool.key] ||= dirname(elevate);
    } else {
      const plugins = await getNsisPluginsPath();
      if (!entries(join(plugins, 'x86-unicode')).some(n => /\.dll$/i.test(n))) throw Error('缺少 x86-unicode 插件');
      env[tool.key] ||= dirname(plugins);
    }
    console.log('[构建工具]', tool.id, env[tool.key]);
  } catch (error) {
    throw Error(name + ' 准备失败。' + error.message + '\n请检查 ' + tool.key + '，或将原始压缩包放到 ' + join(roots[0], tool.id, name));
  }
}

async function prepareWindowsTools(roots, updateOnly = false) {
  const env = process.env;
  if (!env.ELECTRON_BUILDER_7ZIP_PATH) {
    const cached = await cachedTool(roots, '7zip@1.0.0', null, dir => file(join(dir, 'bin/7za.exe')));
    env.ELECTRON_BUILDER_7ZIP_PATH = cached ? join(cached, 'bin/7za.exe')
      : join(root, 'node_modules/electron-winstaller/vendor/7z-x64.exe');
  }
  if (!env.SIGNTOOL_PATH) {
    const exe = 'windows-10/x64/signtool.exe';
    const cached = await cachedTool(roots, 'winCodeSign-2.6.0', 'winCodeSign', dir => file(join(dir, exe)));
    env.SIGNTOOL_PATH = cached ? join(cached, exe) : join(root, 'node_modules/@electron/windows-sign/vendor/signtool.exe');
  }
  await resolveEnvToolsetPath('ELECTRON_BUILDER_7ZIP_PATH', 'file');
  await resolveEnvToolsetPath('SIGNTOOL_PATH', 'file');

  // Electron 的 electron_mirror 不管 NSIS。仅在解析这两项时使用项目已有镜像站。
  const useMirror = !env.ELECTRON_BUILDER_BINARIES_MIRROR && !env.npm_config_electron_builder_binaries_mirror
    && !env.NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR && !env.npm_package_config_electron_builder_binaries_mirror;
  if (useMirror) env.ELECTRON_BUILDER_BINARIES_MIRROR = 'https://registry.npmmirror.com/-/binary/electron-builder-binaries/';
  try {
    await prepareNsis(roots, nsis);
    if (!updateOnly) await prepareNsis(roots, resources);
  } finally {
    if (useMirror) delete env.ELECTRON_BUILDER_BINARIES_MIRROR;
  }
}

module.exports = { prepareWindowsTools };
