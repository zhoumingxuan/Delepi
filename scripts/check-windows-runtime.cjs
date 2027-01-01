'use strict';

const path = require('node:path');

// 生成安装和更新时读取的构建信息，不启动打包中的应用。
exports.afterPack = ({ appOutDir, packager, electronPlatformName }) => {
  if (electronPlatformName !== 'win32') return;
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
