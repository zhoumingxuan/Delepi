'use strict';
// 同一个签名后的 win-unpacked 生成离线安装包和独立升级包。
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
const { digest, describe, fullInputs, fingerprint, readCache, matches, replaceArtifacts, validUpdate } = require('./package-files.cjs');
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
function diffFiles(sources, files) {
  const payload = new Set();
  const plans = sources.map(source => {
    const changed = Object.keys(files).filter(name=>files[name] !== source.files[name]);
    changed.forEach(name=>payload.add(name));
    const removed = Object.keys(source.files).filter(name=>!Object.hasOwn(files,name));
    const deleteHashes=Object.fromEntries(removed.map(name=>[name,source.files[name]]));
    return { id:source.id, version:source.version, changed, removed, deleteHashes };
  });
  return { plans, payload: [...payload] };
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
function signatureMessage(channel, version, item) {
  // 与客户端 update-http.ts 的验签原文逐字一致：channel/latestVersion/fileName/size/sha256
  return [channel, version, item.fileName, item.size, item.sha256].join('/');
}
function updateSources(plans) {
  // legacy 起点只用于 1.0.1 手动迁移，不参与 /check 的 buildId 命中
  return plans.filter(p => p.id !== 'legacy').map(p => p.id);
}
function removeScratch(dir) {
  if(path.dirname(dir)!==archive || !/^\.zip-[\w-]+$/.test(path.basename(dir)) ||
     fs.realpathSync(dir)!==dir) throw Error('非法暂存目录');
  fs.rmSync(dir,{recursive:true});
}
function zip(dir, output, entries, work) {
  const list = join(work,'files.txt');
  fs.writeFileSync(list,entries.join('\r\n')+'\r\n');
  const exe = join(root,'node_modules/electron-winstaller/vendor/7z-x64.exe');
  run(exe,['a','-tzip','-mx=5','-mmt=2','-scsUTF-8',output,'@'+list],{cwd:dir});
  run(exe,['t',output]);
}
function prepareComponent(name, work, unpacked, files = inventory(join(unpacked,'resources',name))) {
  const source = join(unpacked,'resources',name);
  // A preset rebuilt from identical inputs can have a different creation date.
  const stable = { ...files };
  for (const key of Object.keys(stable).filter(k=>k.endsWith('/.beez-preset'))) {
    const marker=read(join(source,key));
    delete marker.buildDate;
    stable[key]=hash(JSON.stringify(marker));
  }
  const id = hash(JSON.stringify(stable));
  const folder = join(archive,'components',name,id);
  const meta = join(folder,'package.json');
  const fileName = name+'-'+id+'.zip';
  const cached = readCache(meta);
  if (cached?.id === id && cached.fileName === fileName && matches(join(folder,fileName),cached)) {
    return cached;
  }
  fs.mkdirSync(folder,{recursive:true});
  const tmp = join(work,fileName);
  zip(source,tmp,Object.keys(files),work);
  fs.renameSync(tmp,join(folder,fileName));
  const info = { id, ...describe(folder,fileName), files };
  write(meta,info);
  return info;
}
function previousBuilds(parent, build) {
  return fs.readdirSync(parent).filter(n=>/^\d+\.\d+\.\d+$/.test(n) &&
    version.localeCompare(n,'en',{numeric:true})>0 && fs.existsSync(join(parent,n,'release.json')))
    .sort((a,b)=>b.localeCompare(a,'en',{numeric:true})).map(n=>read(join(parent,n,'managed-files.json')))
    .filter(b=>b.electron===build.electron && b.layout===build.layout && b.channel===build.channel &&
      b.publicKey===build.publicKey).slice(0,3);
}
async function publishLocal(channel, unpacked, setupFile, refreshComponents, lock, inventoryFiles) {
  const parent = join(archive,channel,'win10-x64');
  const output = join(parent,version);
  const receipt = read(join(unpacked,'resources/delepi-build.json'));
  if(receipt.channel!==channel || version!==receipt.version || receipt.id!==lock.id) throw Error('构建来源或版本不一致');
  fs.mkdirSync(parent,{recursive:true});
  const files = {};
  const resources = { python: {}, git: {} };
  for (const [file, sha] of Object.entries(inventoryFiles)) {
    const component = /^resources\/(python|git)\/(.+)$/.exec(file);
    if (component) resources[component[1]][component[2]] = sha;
    else files[file] = sha;
  }
  const builds = previousBuilds(parent,receipt);
  // 旧版没有构建号。迁移补丁携带全部应用文件，安装前核对产品、版本和原渠道。
  if(version==='1.0.2') builds.push({id:'legacy',version:'1.0.1',files:{}});
  const {plans,payload} = diffFiles(builds,files);
  const installerScript = join(__dirname, 'windows/update.nsi');
  if (plans.length && payload.length && !fs.existsSync(installerScript)) {
    throw Error('Windows 补丁需要 scripts/windows/update.nsi。请在有该脚本的 Windows 构建机上生成补丁。');
  }
  const work = fs.mkdtempSync(join(archive,'.zip-'));
  try {
    const components = {};
    const plan = { ...receipt, files, plans, components:{} };
    const existing = builds.find(b=>b.components);
    for (const name of ['python','git']) {
      const component = prepareComponent(name,work,unpacked,resources[name]);
      const {files:managed,...info} = component;
      const old = existing?.components[name];
      const refresh = refreshComponents.includes(name) || (!!old && old.id !== info.id);
      components[name]=info;
      plan.components[name]={...component,refresh};
    }
    const inputs = hash(JSON.stringify([lock.setup, lock.files, plans, components, Object.values(plan.components).map(c => c.refresh),
      fingerprint(root, ['scripts/windows/update.nsi','scripts/windows/worker.cjs','scripts/package-windows.cjs',
        'resources/icon.ico','cert/DelepiDev.pfx','node_modules/fflate/package.json','node_modules/esbuild/package.json'])]));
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
    write(join(staging,'managed-files.json'),{...receipt,files,components});
    let update = null;
    if (plans.length && payload.length) {
      const fileName='Delepi-Update-'+version+'.exe';
      const exe=join(staging,fileName);
      const payloadDir=join(work,'payload');
      for (const relative of payload) {
        const dest=join(payloadDir,'new',relative);
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.linkSync(join(unpacked,relative),dest);
      }
      write(join(payloadDir,'plan.json'),plan);
      require('esbuild').buildSync({ entryPoints:[join(__dirname,'windows/worker.cjs')],
        bundle:true,platform:'node',target:'node22',format:'cjs',outfile:join(payloadDir,'worker.cjs') });
      const nsis=await require('app-builder-lib/out/toolsets/windows').getMakeNsisPath();
      run(nsis.path,['/INPUTCHARSET','UTF8','/DOUTPUT='+exe,'/DPAYLOAD='+payloadDir,
        '/DICON='+join(root,'resources/icon.ico'),'/DVERSION='+version,installerScript],
        {env:{...process.env,...nsis.env}});
      const sign = join(root,'node_modules/@electron/windows-sign/vendor/signtool.exe');
      const stamp = process.env.ELECTRON_BUILDER_OFFLINE==='true' ? [] : ['/tr','http://timestamp.digicert.com','/td','sha256'];
      run(sign,['sign','/f','cert/DelepiDev.pfx','/fd','sha256',...stamp,exe]);
      update = describe(staging,fileName);
      update.sources = updateSources(plans);
      update.legacy = plans.some(p=>p.id==='legacy');
      if(update.size>=setup.size) throw Error('升级包不能节省下载量，请检查差异');
    }
    // 新 /check 分流要求 >=1.0.2 客户端拿升级包：有可用历史构建时必须同时产出全量包与升级包。
    if (!update && builds.length) {
      throw Error('存在可用历史构建但没有生成升级包（文件差异为空？）；请核对差异或递增版本号');
    }
    if (!update) console.warn('[package] 没有可用的历史构建：本次仅产出全量包，>=1.0.2 客户端将回退全量安装包');
    const release = {schemaVersion:2, channel, platform:'win10', version, id:receipt.id, setup,update,components};
    for (const item of [setup,update].filter(Boolean)) {
      const message = signatureMessage(channel, version, item);
      item.signature = signMetadata(message);
      if (!crypto.verify('sha256',Buffer.from(message),receipt.publicKey,Buffer.from(item.signature,'base64'))) {
        throw Error('清单签名验证失败');
      }
    }
    write(join(staging,'release.json'),release);
    lock.update = { inputs, manifest: digest(join(staging,'release.json')), managed: digest(join(staging,'managed-files.json')) };
    const stamp = join(work,'build.json');
    write(stamp,lock);
    replaceArtifacts([[staging,output],[stamp,join(archive,'.build',channel,version+'.json')]]);
    console.log('本地归档完成',output,'Setup',setup.size,'Update',update?.size);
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
function makeUpdate(channel, refreshComponents = [], full) {
  const output = paths(channel);
  const lock = full?.lock ?? readCache(output.stamp);
  const files = full?.files ?? verifyFull(output,lock);
  if (!files) throw Error('完整安装包或签名文件树缺失、校验失败。请在 Windows 构建机运行 npm run release:win10-'+channel);
  return publishLocal(channel,output.tree,output.setup,refreshComponents,lock,files);
}
module.exports={ makeFull, makeUpdate, diffFiles, inventory, prepareComponent, previousBuilds, signatureMessage, updateSources };
