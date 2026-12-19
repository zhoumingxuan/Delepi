'use strict';

const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');

// 以主进程的路径解析模块。构建目录通常在源码树内，不能借用上层的 node_modules。
function checkRuntime(root) {
  const load = createRequire(path.join(root, 'dist/main/index.js'));
  const before = new Set(Object.keys(require.cache));
  const allowed = [root, root + '.unpacked'].map(dir => path.join(dir, 'node_modules') + path.sep);
  const inApp = file => allowed.some(dir => file.startsWith(dir));
  function fromApp(name) {
    const entry = load.resolve(name);
    if (!inApp(entry)) throw new Error(`应用包缺少 ${name}，解析到了包外的 ${entry}`);
    return load(name);
  }

  // require 成功并不代表原生绑定的架构和 Electron ABI 正确。
  const Database = fromApp('better-sqlite3');
  const db = new Database(':memory:');
  try {
    if (db.prepare('SELECT 1').pluck().get() !== 1) throw new Error('SQLite 内存查询失败');
  } finally {
    db.close();
  }
  fromApp('ssh2');
  fromApp('sharp');
  for (const file of Object.keys(require.cache)) {
    if (!before.has(file) && !inApp(file)) {
      throw new Error(`运行时依赖来自应用包外：${file}`);
    }
  }
}

exports.checkRuntime = checkRuntime;
exports.afterPack = ({ appOutDir, packager, electronPlatformName }) => {
  if (electronPlatformName !== 'win32') return;
  const exe = path.join(appOutDir, packager.appInfo.productFilename + '.exe');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_NO_ASAR;
  // 用成品自身的 Electron 运行检查，不执行 Delepi 入口或打开用户库。
  execFileSync(exe, [__filename], { env, cwd: appOutDir, windowsHide: true, timeout: 60000, stdio: 'inherit' });
  const channel = process.env.DELEPI_RELEASE_CHANNEL;
  if (channel === 'intranet' || channel === 'internet') {
    const fs = require('node:fs');
    const resources = path.join(appOutDir, 'resources');
    const version = packager.appInfo.version;
    const id = require('node:crypto').createHash('sha256')
      .update([channel, version, packager.info.framework.version, 'win10-x64'].join('/'))
      .update(fs.readFileSync(path.join(resources, 'app.asar'))).digest('hex');
    const tls = require('node:tls').createSecureContext({
      pfx: fs.readFileSync(packager.config.win.signtoolOptions.certificateFile),
      passphrase: process.env.CSC_KEY_PASSWORD || '',
    });
    const publicKey = new (require('node:crypto').X509Certificate)(tls.context.getCertificate())
      .publicKey.export({ type: 'spki', format: 'pem' });
    fs.writeFileSync(path.join(resources, 'delepi-build.json'), JSON.stringify({
      publicKey, updateOrigin: process.env.DELEPI_UPDATE_BASE_URL,
      channel, version, id, electron: packager.info.framework.version, layout: 1,
    }));
  }
};

if (require.main === module) {
  checkRuntime(path.join(process.resourcesPath, 'app.asar'));
  console.log('[runtime] SQLite 内存查询、SSH 和图片模块加载通过');
}
