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
const buf = Buffer.allocUnsafe(256 * 1024);
function digest(file) {
  const sha = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) sha.update(buf.subarray(0, n));
    return sha.digest('hex');
  } finally { fs.closeSync(fd); }
}
function describe(dir, fileName) {
  const file = join(dir, fileName);
  return { fileName, size: fs.statSync(file).size, sha256: digest(file) };
}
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
function prepareComponent(name, work, unpacked) {
  const source = join(unpacked,'resources',name);
  const files = inventory(source);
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
  if (fs.existsSync(meta)) {
    const cached = read(meta);
    if (digest(join(folder,cached.fileName)) !== cached.sha256) throw Error('组件归档校验失败 '+name);
    return cached;
  }
  fs.mkdirSync(folder,{recursive:true});
  const fileName = name+'-'+id+'.zip';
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
async function publishLocal(channel, unpacked, setupFile) {
  const parent = join(archive,channel,'win10-x64');
  const output = join(parent,version);
  if(fs.existsSync(output)) throw Error('归档已存在，请保留旧版本并核对版本号 '+output);
  const receipt = read(join(unpacked,'resources/delepi-build.json'));
  if(receipt.channel!==channel || version!==receipt.version) throw Error('构建来源或版本不一致');
  fs.mkdirSync(parent,{recursive:true});
  const staging = fs.mkdtempSync(join(parent,'.build-'));
  const work = fs.mkdtempSync(join(archive,'.zip-'));
  const setupName = 'Delepi-Setup-'+version+'.exe';
  // Keep the GitHub installer available for legacy clients without a second copy.
  fs.linkSync(setupFile,join(staging,setupName));
  const setup = describe(staging,setupName);
  const files = inventory(unpacked,new Set(['resources/python','resources/git']));
  const builds = previousBuilds(parent,receipt);
  // 旧版没有构建号。迁移补丁携带全部应用文件，安装前核对产品、版本和原渠道。
  if(version==='1.0.2') builds.push({id:'legacy',version:'1.0.1',files:{}});
  const {plans,payload} = diffFiles(builds,files);
  const components = {};
  const plan = { ...receipt, files, plans, components:{} };
  const existing = builds.find(b=>b.components);
  for (const name of ['python','git']) {
    const component = prepareComponent(name,work,unpacked);
    const {files:managed,...info} = component;
    const old = existing?.components[name];
    const refresh = (process.env.DELEPI_REFRESH_COMPONENTS || '').split(',').includes(name);
    if(old && !refresh && old.id!==info.id) {
      throw Error(name+' 组件发生变化。请使用原组件构建，确需更新时显式设置 DELEPI_REFRESH_COMPONENTS='+name);
    }
    components[name]=info;
    plan.components[name]={...component,refresh};
  }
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
      '/DICON='+join(root,'resources/icon.ico'),'/DVERSION='+version,join(__dirname,'windows/update.nsi')],
      {env:{...process.env,...nsis.env}});
    const sign = join(root,'node_modules/@electron/windows-sign/vendor/signtool.exe');
    const stamp = process.env.ELECTRON_BUILDER_OFFLINE==='true' ? [] : ['/tr','http://timestamp.digicert.com','/td','sha256'];
    run(sign,['sign','/f','cert/DelepiDev.pfx','/fd','sha256',...stamp,exe]);
    update = describe(staging,fileName);
    update.sources = plans.filter(p=>p.id!=='legacy').map(p=>p.id);
    update.legacy = plans.some(p=>p.id==='legacy');
    if(update.size>=setup.size) throw Error('升级包不能节省下载量，请检查差异');
  }
  const release = {schemaVersion:2, channel, platform:'win10', version, id:receipt.id, setup,update,components};
  for (const item of [setup,update].filter(Boolean)) {
    const message = [channel,version,item.fileName,item.size,item.sha256].join('/');
    item.signature = signMetadata(message);
    if (!crypto.verify('sha256',Buffer.from(message),receipt.publicKey,Buffer.from(item.signature,'base64'))) {
      throw Error('清单签名验证失败');
    }
  }
  write(join(staging,'release.json'),release);
  fs.renameSync(staging,output);
  removeScratch(work);
  console.log('本地归档完成',output,'Setup',setup.size,'Update',update?.size);
}
// Public Setup and the private update service are separate delivery directories.
// A cached tree is sealed when Setup is built, before the next channel reuses release-win10.
function makeFull(channel) {
  const name='Delepi-Setup-'+version+'.exe';
  const base=join(archive,'full',channel,version);
  const setup=join(base,name);
  const tree=join(archive,'.build',channel,version);
  if (fs.existsSync(setup) || fs.existsSync(tree)) throw Error('同版本全量产物已存在，禁止覆盖 '+setup);
  const env={...process.env,DELEPI_RELEASE_CHANNEL:channel,PYTHONDONTWRITEBYTECODE:'1'};
  if(fs.existsSync(join(__dirname,'release-win10.cjs'))) {
    run(process.execPath,['scripts/release-win10.cjs',channel],{env});
  } else {
    // Private target lists are intentionally not committed.
    const address=env['DELEPI_UPDATE_BASE_URL_'+channel.toUpperCase()];
    if(!address || !/^https?:\/\//.test(address)) throw Error('请配置 DELEPI_UPDATE_BASE_URL_'+channel.toUpperCase());
    env.DELEPI_UPDATE_BASE_URL=address;
    run(process.execPath,[process.env.npm_execpath,'run','pack:win10'],{env});
  }
  const receipt=read(join(buildOutput,'resources/delepi-build.json'));
  if(receipt.channel!==channel || version!==receipt.version) throw Error('构建来源或版本不一致');
  fs.mkdirSync(base,{recursive:true});
  fs.mkdirSync(path.dirname(tree),{recursive:true});
  if(fs.realpathSync(buildOutput)!==buildOutput || fs.realpathSync(path.dirname(tree))!==path.dirname(tree))
    throw Error('构建目录不能指向项目外部');
  fs.renameSync(buildOutput,tree);
  fs.linkSync(join(root,'release-win10',name),setup);
  write(join(archive,'.build',channel,version+'.json'),{
    setup:digest(setup), id:receipt.id, files:hash(JSON.stringify(inventory(tree))),
  });
  console.log('完整安装包已就绪',setup);
}
function makeUpdate(channel) {
  const tree=join(archive,'.build',channel,version);
  const setup=join(archive,'full',channel,version,'Delepi-Setup-'+version+'.exe');
  if(!fs.existsSync(setup)) throw Error('找不到对应版本的完整构建，请先执行 npm run pack:full -- '+channel);
  const lock=read(join(archive,'.build',channel,version+'.json'));
  if(lock.setup!==digest(setup) || lock.files!==hash(JSON.stringify(inventory(tree))))
    throw Error('完整包或其构建文件已变更，拒绝生成不匹配的补丁');
  return publishLocal(channel,tree,setup);
}
async function main() {
  const mode=process.argv[2];
  const selection=process.argv[3] || 'internet';
  const channels=selection==='both'?['intranet','internet']:[selection];
  if(!['full','update','all'].includes(mode)) throw Error('需要 full、update 或 all');
  const temp=join(archive,'.cache','temp');
  fs.mkdirSync(temp,{recursive:true});
  Object.assign(process.env,{TEMP:temp,TMP:temp,TMPDIR:temp,
    ELECTRON_BUILDER_CACHE:join(archive,'.cache','electron-builder'),
    ELECTRON_CACHE:join(archive,'.cache','electron'),
    npm_config_cache:join(archive,'.cache','npm')});
  for(const channel of channels) {
    if(!['intranet','internet'].includes(channel)) throw Error('需要 intranet、internet 或 both');
    if(mode!=='update') makeFull(channel);
    if(mode==='update' || mode==='all') await makeUpdate(channel);
  }
}
if(require.main===module) main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={ diffFiles, inventory, prepareComponent, previousBuilds };
