'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const platforms = { win32: 'win10', darwin: 'mac', linux: 'linux' };
const architectures = { win10: ['x64'], mac: ['x64', 'arm64'], linux: ['x64'] };

function plan(args, host = process.platform, cpu = process.arch) {
  const [mode, ...rest] = args;
  const target = platforms[host];
  const options = rest.filter(arg => arg.startsWith('--'));
  const values = rest.filter(arg => !arg.startsWith('--'));
  if (!target || !['local', 'full', 'update', 'all'].includes(mode) || values.length > 1 ||
      options.some(arg => !/^--(platform|arch)=[a-z0-9]+$/.test(arg) &&
        !/^--update-type=(full|slim)$/.test(arg)) ||
      new Set(options.map(arg => arg.split('=')[0])).size !== options.length) {
    throw Error('请检查打包命令、平台和架构参数');
  }
  const option = name => options.find(arg => arg.startsWith('--' + name + '='))?.split('=')[1];
  const local = mode === 'local';
  const platform = option('platform') || (local && values[0]) || target;
  const arch = option('arch') || cpu;
  const channel = local ? 'local' : values[0] || 'internet';
  const updateType = option('update-type');
  if (updateType && (platform !== 'win10' || !['all', 'update'].includes(mode))) {
    throw Error('更新包型只适用于 Windows 更新包');
  }
  if (!Object.hasOwn(architectures, platform) || !architectures[platform].includes(arch)) {
    throw Error('暂不支持该打包目标 ' + platform + '-' + arch);
  }
  // 原生安装包依赖对应系统的构建和签名工具；只有 update 模式可以直接复用已归档的安装包。
  if ((mode !== 'update' || platform === 'win10') && (platform !== target || cpu !== arch)) {
    throw Error('请在 ' + platform + '-' + arch + ' 构建机上执行此命令');
  }
  if (!local && !['intranet', 'internet', 'both'].includes(channel)) {
    throw Error('渠道应为 intranet、internet 或 both');
  }
  const variant = local && platform === 'win10' && !values.length && !options.length ? '' : '-' + platform;
  // 更新包只有两种形态：full（含内置依赖与全部文件）或 slim（不含内置依赖，其余文件全部更新）。
  return { mode, platform, arch, variant, channels: channel === 'both' ? ['intranet', 'internet'] : [channel],
    updateType: updateType || 'slim' };
}

function buildLocal(target, channel) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  // Windows 渠道脚本调用 pack:win10 时已经选好了地址。其他平台共用同一份私有渠道表。
  if (channel !== 'local' || !env.DELEPI_UPDATE_BASE_URL?.trim()) {
    const config = path.join(__dirname, 'release-win10.cjs');
    if (!fs.existsSync(config)) throw Error('构建机缺少私有渠道配置 scripts/release-win10.cjs');
    const key = channel === 'local' ? 'internet' : channel;
    const address = require(config).TARGETS?.[key]?.url;
    if (!address || !/^https?:\/\//.test(address)) throw Error('请检查私有发布配置中的 ' + key + ' 更新地址');
    env.DELEPI_UPDATE_BASE_URL = address;
  }
  if (channel !== 'local') env.DELEPI_RELEASE_CHANNEL = channel;
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, env, windowsHide: true, stdio: 'inherit' });
  const output = path.join(root, 'release' + target.variant);
  if (!env.npm_execpath) throw Error('请通过 npm run 执行构建');
  run(env.npm_execpath, 'run', 'build');
  run('scripts/build-preset-python.ts', ...(target.variant ? ['--' + target.platform] : []));
  fs.rmSync(output, { recursive: true, force: true });
  // 系统文件版本使用数字，应用、安装包和更新清单保留完整的 RC 版本。
  const version = require('../package.json').version;
  const numeric = version.replace(/-rc(?:\.\d+)?$/, '');
  const versionArgs = [];
  if (numeric !== version && target.platform !== 'linux') {
    versionArgs.push('--config.buildVersion=' + numeric);
    if (target.platform === 'mac') versionArgs.push('--config.mac.bundleShortVersion=' + numeric);
  }
  run(require.resolve('electron-builder/cli.js'), '--config', 'electron-builder' + target.variant + '.yml',
    ...versionArgs, '--' + target.arch, '--publish', 'never');
}

async function main(args) {
  const target = plan(args);
  if (target.mode === 'local') return buildLocal(target, 'local');
  const adapter = target.platform === 'win10'
    ? require('./package-windows.cjs') : require('./package-native.cjs').createRelease(target);
  for (const channel of target.channels) {
    const full = target.mode === 'update' ? undefined : adapter.makeFull(channel, name => buildLocal(target, name));
    if (target.mode !== 'full') await adapter.makeUpdate(channel, target.updateType, full);
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { plan };
