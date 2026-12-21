#!/usr/bin/env node
'use strict';
/**
 * 从已发布的 Windows 完整安装包恢复差分更新基线。
 *
 * 背景：scripts/package-windows.cjs 的 publishLocal() 生成 Delepi-Update-<版本>.exe 时，
 * 需要上一版本的 artifacts/<channel>/win10-x64/<版本>/managed-files.json 作为 diff 基线。
 * artifacts/ 被 .gitignore 忽略，换机或清理后上一版本归档不在，release.json 的 update 会变成 null，
 * 发布后就只剩全量安装包。本脚本按构建时的同一套 inventory 规则，从旧版安装包重建这份基线。
 *
 * 用法：
 *   node scripts/restore-win10-baseline.cjs <internet|intranet> <Delepi-Setup-<版本>.exe> [--7z <7z.exe>] [--force]
 *
 * 注意：安装包里的 app-64.7z 可能带新版 7-Zip 的压缩参数，仓库自带的 7z 16.04 会报
 * "Unsupported Method"（仅 4 个 python 内的 arm64 文件）。此时用 --7z 指向 7-Zip 21+ / 7zr 24+。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const { digest, readCache } = require('./package-files.cjs');
const { inventory } = require('./package-windows.cjs');

function run(file, args) {
  try {
    execFileSync(file, args, { cwd: root, windowsHide: true, stdio: 'inherit' });
  } catch (error) {
    throw Error(path.basename(file) + ' 执行失败：' + (error.message || ''));
  }
}

// 与 scripts/package-windows.cjs 的 signMetadata 同口径：channel/version/fileName/size/sha256。
function signMetadata(message) {
  const command = `
    $ErrorActionPreference='Stop'
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
      (Resolve-Path -LiteralPath 'cert/DelepiDev.pfx').Path,[string]$env:CSC_KEY_PASSWORD,
      [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
    $key = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
    try {
      [Convert]::ToBase64String($key.SignData([Text.Encoding]::UTF8.GetBytes($env:DELEPI_METADATA),
        [Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1))
    } finally { $key.Dispose(); $cert.Dispose() }
  `;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    cwd: root, windowsHide: true, encoding: 'utf8', env: { ...process.env, DELEPI_METADATA: message },
  }).trim();
}

// 与 package-windows.cjs 的 prepareComponent 同算法：.beez-preset 去掉 buildDate 后再哈希。
function componentId(dir, files) {
  const stable = { ...files };
  for (const key of Object.keys(stable).filter(k => k.endsWith('/.beez-preset'))) {
    const marker = read(path.join(dir, key));
    delete marker.buildDate;
    stable[key] = hash(JSON.stringify(marker));
  }
  return hash(JSON.stringify(stable));
}

function restore(channel, installer, sevenZip, force) {
  const setupPath = path.resolve(installer);
  if (!fs.existsSync(setupPath)) throw Error('找不到安装包：' + setupPath);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'delepi-baseline-'));
  try {
    const nsisDir = path.join(work, 'nsis');
    const tree = path.join(work, 'tree');
    fs.mkdirSync(nsisDir);
    fs.mkdirSync(tree);
    // 第一层（NSIS 安装包 → $PLUGINSDIR\app-64.7z）需要能识别 NSIS 容器的 7z：
    // 优先用 --7z 指定的工具，识别不了时回退到仓库自带的 7z-x64.exe。
    const app7z = path.join(nsisDir, '$PLUGINSDIR', 'app-64.7z');
    for (const tool of [...new Set([sevenZip, path.join(root, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe')])]) {
      try { execFileSync(tool, ['x', '-y', '-o' + nsisDir, setupPath, '$PLUGINSDIR\\app-64.7z'], { cwd: root, windowsHide: true, stdio: 'pipe' }); } catch { /* 换下一个工具 */ }
      if (fs.existsSync(app7z)) break;
    }
    if (!fs.existsSync(app7z)) throw Error('安装包内未找到 $PLUGINSDIR\\app-64.7z');
    run(sevenZip, ['x', '-y', '-o' + tree, app7z]);

    const receiptFile = path.join(tree, 'resources', 'delepi-build.json');
    if (!fs.existsSync(receiptFile)) throw Error('安装包缺少 resources/delepi-build.json，无法确认版本与构建号');
    const receipt = read(receiptFile);
    if (receipt.channel !== channel) throw Error('安装包渠道 ' + receipt.channel + ' 与参数 ' + channel + ' 不一致');
    if (!receipt.id || !receipt.electron || !receipt.version) throw Error('delepi-build.json 字段不完整');

    const entries = inventory(tree);
    const files = {};
    const resourceFiles = { python: {}, git: {} };
    for (const [file, sha] of Object.entries(entries)) {
      const match = /^resources\/(python|git)\/(.+)$/.exec(file);
      if (match) resourceFiles[match[1]][match[2]] = sha;
      else files[file] = sha;
    }
    const components = {};
    for (const name of ['python', 'git']) {
      const id = componentId(path.join(tree, 'resources', name), resourceFiles[name]);
      const cached = readCache(path.join(root, 'artifacts', 'components', name, id, 'package.json'));
      const known = cached && cached.id === id;
      components[name] = known
        ? { id, fileName: cached.fileName, size: cached.size, sha256: cached.sha256 }
        : { id, fileName: name + '-' + id + '.zip' };
    }

    const target = path.join(root, 'artifacts', channel, 'win10-x64', receipt.version);
    const managedFile = path.join(target, 'managed-files.json');
    const releaseFile = path.join(target, 'release.json');
    if ((fs.existsSync(managedFile) || fs.existsSync(releaseFile)) && !force) {
      throw Error('基线已存在：' + target + '（如需覆盖请加 --force）');
    }

    const setup = { fileName: path.basename(setupPath), size: fs.statSync(setupPath).size, sha256: digest(setupPath) };
    try {
      setup.signature = signMetadata([channel, receipt.version, setup.fileName, setup.size, setup.sha256].join('/'));
    } catch (error) {
      console.warn('[restore] 跳过 setup 发布签名：' + error.message);
    }
    const record = { schemaVersion: 2, channel, platform: 'win10', version: receipt.version,
      id: receipt.id, setup, update: null, components };

    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(managedFile, JSON.stringify({ ...receipt, files, components }));
    fs.writeFileSync(releaseFile, JSON.stringify(record));
    console.log('已恢复 ' + receipt.version + ' 差分基线 → ' + target);
    console.log('  id=' + receipt.id);
    console.log('  files=' + Object.keys(files).length + ' python=' + components.python.id + ' git=' + components.git.id);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function main(argv) {
  let sevenZip = process.env.DELEPI_7Z || path.join(root, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe');
  let force = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--7z') sevenZip = argv[++i];
    else if (argv[i] === '--force') force = true;
    else rest.push(argv[i]);
  }
  const [channel, installer] = rest;
  if (!channel || !installer || rest.length !== 2 || !['internet', 'intranet'].includes(channel)) {
    throw Error('用法：node scripts/restore-win10-baseline.cjs <internet|intranet> <Delepi-Setup-<版本>.exe> [--7z <7z.exe>] [--force]');
  }
  restore(channel, installer, sevenZip || path.join(root, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe'), force);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
