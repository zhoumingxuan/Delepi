'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function populated(dir) {
  return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
}

// 直接打包、双渠道发版和补丁生成使用同一份工具缓存。缓存不随发行目录清理。
function configureBuildCache(env = process.env, root = path.resolve(__dirname, '..'), platform = process.platform) {
  const home = env.HOME || os.homedir();
  function systemCache(name) {
    if (platform === 'win32') return env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, name, 'Cache');
    if (platform === 'darwin') return path.join(home, 'Library', 'Caches', name);
    const xdg = env.XDG_CACHE_HOME;
    return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.cache'), name);
  }
  const shared = env.DELEPI_BUILD_CACHE?.trim();
  function candidates(name) {
    const local = path.join(root, 'scripts', 'cache', name);
    const old = path.join(root, 'artifacts', '.cache', name);
    const system = systemCache(name);
    return [shared && path.resolve(shared, name), local, old, system].filter(Boolean);
  }
  function cache(name) {
    const dirs = candidates(name);
    return shared ? dirs[0] : dirs.find(populated) || dirs[0];
  }
  env.ELECTRON_BUILDER_CACHE ||= cache('electron-builder');
  env.ELECTRON_CACHE ||= env.electron_config_cache || cache('electron');
  env.electron_config_cache ||= env.ELECTRON_CACHE;
  if (shared && !env.DUGITE_CACHE_DIR) {
    env.DUGITE_CACHE_DIR = path.resolve(shared, 'dugite');
    fs.mkdirSync(env.DUGITE_CACHE_DIR, { recursive: true });
  }
  // 临时文件不写入共享缓存。npm 继续使用构建机已有的配置。
  const temp = path.join(root, 'scripts', '.build', 'temp');
  fs.mkdirSync(temp, { recursive: true });
  Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp });
  // 签名、压缩、NSIS 主程序和插件可能分别位于不同缓存。
  return [...new Set([env.ELECTRON_BUILDER_CACHE, ...candidates('electron-builder')].map(dir => path.resolve(dir)))];
}

module.exports = { configureBuildCache };
