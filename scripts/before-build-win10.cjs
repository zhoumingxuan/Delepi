'use strict';
/**
 * electron-builder beforeBuild 钩子（Windows 打包链使用）
 * ---------------------------------------------------------------
 * 为什么需要：electron-builder 打包前会调用 @electron/rebuild 遍历生产依赖树，
 * 对所有含 binding.gyp 的模块执行重建。ssh2 的可选依赖 cpu-features 没有预编译
 * 产物，重建必须用 node-gyp 在本机编译（需要 Visual Studio / MSVC）；本机没有
 * 安装 Visual Studio 时该步骤直接抛 "Could not find any Visual Studio installation
 * to use"，整个打包链中断。
 *
 * 为什么可以忽略：ssh2 对 cpu-features 的引用被 try/catch 包裹
 * （ssh2/lib/protocol/constants.js），拿不到该可选模块时自动降级为纯 JS 实现，
 * 不影响 SSH 功能。故此处仅把 cpu-features 放入重建忽略名单，其余原生依赖
 * （如 better-sqlite3）仍按目标 Electron ABI 正常重建。
 *
 * 返回值 false：告知 electron-builder「依赖重建已在此完成」，跳过其默认重建，
 * 避免它再次尝试编译 cpu-features。
 */
const IGNORED_NATIVE_MODULES = ['cpu-features'];

exports.beforeBuild = async function beforeBuild({ appDir, electronVersion, platform, arch }) {
  const { rebuild } = await import('@electron/rebuild');
  await rebuild({
    buildPath: appDir,
    electronVersion,
    arch,
    platform,
    projectRootPath: appDir,
    mode: 'sequential',
    disablePreGypCopy: true,
    ignoreModules: IGNORED_NATIVE_MODULES,
  });
  return false;
};
