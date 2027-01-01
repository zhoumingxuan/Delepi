'use strict';
// 同一个签名后的 win-unpacked 生成离线安装包和更新包。
// 更新包只有两种形态，由打更新包时传入的 --update-type 决定：
//   full —— 含内置依赖（resources/python、resources/git）与全部应用文件；
//   slim —— 不含内置依赖，其余应用文件全部更新。
// 两种形态都是当前版本的完整文件集合，不依赖上一版本基线，也不是差集。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const version = require('../package.json').version;
const buildOutput = path.join(root, 'release-win10', 'win-unpacked');
const archive = path.join(root, 'artifacts');
const join = path.join;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj));
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const { digest, describe, fullInputs, fingerprint, readCache, replaceArtifacts, validUpdate } = require('./package-files.cjs');
const DEPENDENCIES = ['python', 'git'];
const UPDATE_TYPES = ['full', 'slim'];
function inventory(dir, exclude = new Set()) {
  const entries = {};
  function visit(base) {
    for (const e of fs.readdirSync(join(dir, base), {withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'en'))) {
      const key = base ? base + '/' + e.name : e.name;
      if (exclude.has(key) || e.name === '__pycache__' || e.name.endsWith('.pyc')) continue;
      if (e.isDirectory()) visit(key);
      else if (e.isFile()) entries[key] = digest(join(dir,key));
      else throw Error('不支持链接文件 ' + key);
    }
  }
  visit('');
  return entries;
}
function run(file, args, options={}) {
  execFileSync(file,args,{ cwd:root,windowsHide:true,stdio:'inherit',...options });
}
function signMetadata(message) {
  // Use the same Windows certificate as the installer. No private-key export.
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
  return execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{
    cwd:root,windowsHide:true,encoding:'utf8',env:{...process.env,DELEPI_METADATA:message},
  }).trim();
}
function removeScratch(dir) {
  if(path.dirname(dir)!==archive || !/^\.zip-[\w-]+$/.test(path.basename(dir)) ||
     fs.realpathSync(dir)!==dir) throw Error('非法暂存目录');
  fs.rmSync(dir,{recursive:true});
}
function splitDependencies(files) {
  const app = {};
  const dependencies = Object.fromEntries(DEPENDENCIES.map(name => [name, {}]));
  for (const [file, sha] of Object.entries(files)) {
    const match = /^resources\/(python|git)\/(.+)$/.exec(file);
    if (match) dependencies[match[1]][match[2]] = sha;
    else app[file] = sha;
  }
  return { app, dependencies };
}
function dependencyFiles(dependencies) {
  const files = {};
  for (const [name, entries] of Object.entries(dependencies))
    for (const [file, sha] of Object.entries(entries)) files['resources/' + name + '/' + file] = sha;
  return files;
}
async function publishLocal(channel, unpacked, setupFile, packageType, lock, inventoryFiles) {
  const parent = join(archive,channel,'win10-x64');
  const output = join(parent,version);
  const receipt = read(join(unpacked,'resources/delepi-build.json'));
  if(receipt.channel!==channel || version!==receipt.version || receipt.id!==lock.id) throw Error('构建来源或版本不一致');
  fs.mkdirSync(parent,{recursive:true});
  const { app: files, dependencies } = splitDependencies(inventoryFiles);
  // 两种包型都是整包文件集合：都带全部应用文件；full 另带内置依赖，slim 不含任何依赖项文件。
  const payload = packageType === 'full' ? { ...files, ...dependencyFiles(dependencies) } : files;
  const installerScript = join(__dirname, 'windows/update.nsi');
  if (!fs.existsSync(installerScript)) throw Error('生成 Windows 更新包需要 scripts/windows/update.nsi。');
  const work = fs.mkdtempSync(join(archive,'.zip-'));
  try {
    const plan = { schemaVersion: 3, ...receipt, packageType, dependencies: DEPENDENCIES, files: payload };
    const inputs = hash(JSON.stringify([lock.setup, lock.files, packageType,
      fingerprint(root, ['scripts/windows/update.nsi','scripts/windows/worker.cjs','scripts/windows/stop-installed.ps1','scripts/package-windows.cjs',
        'resources/start-menu.nsh','resources/icon.ico','cert/DelepiDev.pfx','node_modules/esbuild/package.json'])]));
    const managed = join(output, 'managed-files.json');
    if (validUpdate(output, lock.update, inputs) && fs.existsSync(managed) && digest(managed) === lock.update.managed) {
      console.log('升级归档校验通过，复用',output);
      return;
    }
    const staging = join(work,'release');
    fs.mkdirSync(staging);
    const setupName = 'Delepi-Setup-'+version+'.exe';
    fs.linkSync(setupFile,join(staging,setupName));
    const setup = { fileName: setupName, size: fs.statSync(setupFile).size, sha256: lock.setup };
    write(join(staging,'managed-files.json'),{...receipt, packageType, files, dependencyFiles: dependencies});
    const fileName='Delepi-Update-'+version+'.exe';
    const exe=join(staging,fileName);
    const payloadDir=join(work,'payload');
    for (const relative of Object.keys(payload)) {
      const dest=join(payloadDir,'new',relative);
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      fs.linkSync(join(unpacked,relative),dest);
    }
    write(join(payloadDir,'plan.json'),plan);
    fs.copyFileSync(join(__dirname,'windows/stop-installed.ps1'),join(payloadDir,'stop-installed.ps1'));
    require('esbuild').buildSync({ entryPoints:[join(__dirname,'windows/worker.cjs')],
      bundle:true,platform:'node',target:'node22',format:'cjs',outfile:join(payloadDir,'worker.cjs') });
    const { getMakeNsisPath, getNsisPluginsPath }=require('app-builder-lib/out/toolsets/windows');
    const nsis=await getMakeNsisPath();
    const plugins=join(await getNsisPluginsPath(),'x86-unicode');
    const uac=join(path.dirname(require.resolve('app-builder-lib/out/targets/nsis/NsisTarget')),
      '../../../templates/nsis/include/UAC.nsh');
    run(nsis.path,['/INPUTCHARSET','UTF8','/DOUTPUT='+exe,'/DPAYLOAD='+payloadDir,
      '/DPLUGINS='+plugins,'/DUAC_HEADER='+uac,'/DICON='+join(root,'resources/icon.ico'),'/DVERSION='+version,installerScript],
      {env:{...process.env,...nsis.env}});
    const sign = join(root,'node_modules/@electron/windows-sign/vendor/signtool.exe');
    const stamp = process.env.ELECTRON_BUILDER_OFFLINE==='true' ? [] : ['/tr','http://timestamp.digicert.com','/td','sha256'];
    run(sign,['sign','/f','cert/DelepiDev.pfx','/fd','sha256',...stamp,exe]);
    const update = { type: packageType, ...describe(staging,fileName) };
    const release = {schemaVersion:3, channel, platform:'win10', version, id:receipt.id, setup, update, dependencies: DEPENDENCIES};
    for (const item of [setup,update]) {
      const message = [channel,version,item.fileName,item.size,item.sha256].join('/');
      item.signature = signMetadata(message);
      if (!crypto.verify('sha256',Buffer.from(message),receipt.publicKey,Buffer.from(item.signature,'base64'))) {
        throw Error('清单签名验证失败');
      }
    }
    write(join(staging,'release.json'),release);
    lock.update = { inputs, manifest: digest(join(staging,'release.json')), managed: digest(join(staging,'managed-files.json')) };
    const lockFile = join(work,'build.json');
    write(lockFile,lock);
    replaceArtifacts([[staging,output],[lockFile,join(archive,'.build',channel,version+'.json')]]);
    console.log('本地归档完成',output,'Setup',setup.size,'Update('+packageType+')',update.size);
  } finally { removeScratch(work); }
}
function paths(channel) {
  const name = 'Delepi-Setup-'+version+'.exe';
  return {
    name,
    setup: join(archive,'full',channel,version,name),
    tree: join(archive,'.build',channel,version),
    stamp: join(archive,'.build',channel,version+'.json'),
  };
}

function verifyFull({ setup, tree }, lock) {
  if (!lock || !fs.existsSync(setup) || !fs.existsSync(join(tree,'resources/delepi-build.json')) ||
      digest(setup) !== lock.setup) return null;
  const files = inventory(tree);
  return hash(JSON.stringify(files)) === lock.files ? files : null;
}

function makeFull(channel, build) {
  const output = paths(channel);
  const { name, setup, tree, stamp } = output;
  const cached = readCache(stamp);
  if (cached?.inputs && cached.inputs === fullInputs(root,'win10','x64',channel)) {
    const files = verifyFull(output,cached);
    if (files) {
      console.log('构建输入未变，复用完整安装包',setup);
      return { lock: cached, files };
    }
  }
  const env={...process.env,DELEPI_RELEASE_CHANNEL:channel,PYTHONDONTWRITEBYTECODE:'1'};
  if(fs.existsSync(join(__dirname,'release-win10.cjs'))) {
    run(process.execPath,['scripts/release-win10.cjs',channel],{env});
  } else {
    build(channel);
  }
  const receipt=read(join(buildOutput,'resources/delepi-build.json'));
  if(receipt.channel!==channel || version!==receipt.version) throw Error('构建来源或版本不一致');
  if(fs.realpathSync(buildOutput)!==buildOutput) throw Error('构建目录不能指向项目外部');
  const release = join(root,'release-win10');
  const files = inventory(buildOutput);
  const lock = {
    setup: digest(join(release,name)), id: receipt.id, files: hash(JSON.stringify(files)),
    inputs: fullInputs(root,'win10','x64',channel),
  };
  const temp = fs.mkdtempSync(join(release,'.full-'));
  try {
    fs.linkSync(join(release,name),join(temp,name));
    write(join(temp,'build.json'),lock);
    replaceArtifacts([[buildOutput,tree],[join(temp,name),setup],[join(temp,'build.json'),stamp]]);
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
  console.log('完整安装包已就绪',setup);
  return { lock, files };
}
function makeUpdate(channel, updateType = 'slim', full) {
  if (!UPDATE_TYPES.includes(updateType)) throw Error('更新包型应为 full 或 slim');
  const output = paths(channel);
  const lock = full?.lock ?? readCache(output.stamp);
  const files = full?.files ?? verifyFull(output,lock);
  if (!files) throw Error('完整安装包或签名文件树缺失、校验失败。请在 Windows 构建机运行 npm run release:win10-'+channel);
  return publishLocal(channel,output.tree,output.setup,updateType,lock,files);
}
module.exports={ makeFull, makeUpdate, inventory, splitDependencies, dependencyFiles };
