'use strict';
// 安装期由 electron.exe 以 ELECTRON_RUN_AS_NODE=1 运行：关闭 Electron 的 asar 拦截，
// 否则对 resources/app.asar 的读取（digest/containsOrigin）会被当归档解析并报 ENOENT。
process.noAsar = true;
// This script runs in the installed Electron's Node mode, outside the application tree.
// 更新包只有两种形态（plan.json 的 packageType）：
//   full —— 含内置依赖（resources/python、resources/git）与全部应用文件；
//   slim —— 不含内置依赖，其余应用文件全部更新。
// 两种形态都携带本版本完整的应用文件集合（不是差集），因此不需要上一版本基线。
// 这里只做三件事：校验更新包与当前安装；按上一版文件台账清理不再随包提供的旧文件；
// 用日志式提交替换文件，失败按日志回滚。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawnSync } = require('node:child_process');

// 由更新程序维护的自有文件台账：记录本版本安装后 Delepi 拥有的文件（不含台账自身）。
const LEDGER = 'resources/delepi-files.json';

function check(ok, message) { if (!ok) throw Error(message); }
function inside(root, file) {
  let dest = root;
  for (const part of file.split('/')) {
    check(part && !/[\\:*?"<>|]|[. ]$/.test(part), '非法文件路径');
    dest = path.join(dest, part);
    check(!fs.lstatSync(dest, { throwIfNoEntry:false })?.isSymbolicLink(), '路径包含链接 '+file);
  }
  return dest;
}
function exists(file) { return fs.existsSync(file); }
function mkdirFor(file) { fs.mkdirSync(path.dirname(file),{recursive:true}); }
async function digest(file) {
  const sha=crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}
async function matches(file, hash) {
  return exists(file) && (await digest(file))===hash;
}
function read(file) { return JSON.parse(fs.readFileSync(file,'utf8')); }
async function containsOrigin(file, origin) {
  const needle=Buffer.from(origin);
  let tail=Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(file)) {
    const part=Buffer.concat([tail,chunk]);
    if(part.includes(needle)) return true;
    tail=part.subarray(Math.max(0,part.length-needle.length+1));
  }
  return false;
}
function installedIdentity(root) {
  const file=inside(root,'resources/delepi-build.json');
  if(!exists(file)) return 'legacy';
  const build=read(file);
  return [build.channel,build.version,build.id].join('/');
}
function isDependency(file, dependencies) {
  return file.startsWith('resources/') && dependencies.has(file.split('/')[1]);
}
function readLedger(root) {
  const file=inside(root,LEDGER);
  if(!exists(file)) return null;
  try {
    const ledger=read(file);
    check(ledger.schemaVersion===1 && ledger.files && typeof ledger.files==='object','文件台账格式无效');
    return ledger;
  } catch(error) {
    console.log('文件台账不可用，跳过旧文件清理：'+error.message);
    return null;
  }
}
function writeLedger(root, plan, previous) {
  const dependencies=new Set(plan.dependencies);
  const files={...plan.files};
  if(plan.packageType==='slim' && previous) {
    // 单纯包不触碰内置依赖：把上一版台账里的依赖条目原样沿用到新台账。
    for(const [file,sha] of Object.entries(previous.files))
      if(isDependency(file,dependencies) && !Object.hasOwn(files,file)) files[file]=sha;
  }
  const ledger={schemaVersion:1, version:plan.version, packageType:plan.packageType, dependencies:[...dependencies], files};
  const file=inside(root,LEDGER);
  mkdirFor(file);
  fs.writeFileSync(file+'.tmp', JSON.stringify(ledger));
  fs.renameSync(file+'.tmp', file);
}
async function prepare(root, work, plan, installedVersion) {
  check(plan.schemaVersion===3 && (plan.packageType==='full' || plan.packageType==='slim'), '更新包格式不符，请使用完整安装包');
  check(Array.isArray(plan.dependencies) && plan.dependencies.every(name=>/^[a-z][a-z0-9-]*$/.test(name)), '更新包依赖声明无效');
  if(exists(inside(root,'resources/delepi-build.json'))) {
    const build=read(inside(root,'resources/delepi-build.json'));
    // NSIS GetDLLVersion 只读取三段数字，构建记录保留完整的候选版后缀。
    const sameVersion=typeof build.version==='string' &&
      (build.version===installedVersion || build.version.replace(/-rc(?:\.\d+)?$/, '')===installedVersion);
    check(build.channel===plan.channel && sameVersion, '安装渠道或版本不一致');
  } else {
    check(plan.updateOrigin && await containsOrigin(inside(root,'resources/app.asar'),plan.updateOrigin),
      '旧版更新来源不同，请使用对应渠道的完整包');
  }
  for(const [file,sha] of Object.entries(plan.files))
    check(await matches(inside(work,'new/'+file),sha),'更新包内容校验失败 '+file);
  const ops=Object.keys(plan.files).map(file=>({file,replace:true,existed:exists(inside(root,file))}));
  const dependencies=new Set(plan.dependencies);
  const ledger=readLedger(root);
  if(ledger) {
    // 旧文件清理：只删「上一版台账有、本包没有、内容仍是台账记录值」的文件；被用户改过的跳过。
    for(const [file,sha] of Object.entries(ledger.files)) {
      if(Object.hasOwn(plan.files,file) || file===LEDGER) continue;
      if(plan.packageType==='slim' && isDependency(file,dependencies)) continue;
      const actual=inside(root,file);
      if(!exists(actual) || !await matches(actual,sha)) continue;
      ops.push({file,replace:false,existed:true});
    }
  } else {
    console.log('没有上一版文件台账，跳过旧文件清理');
  }
  return {ops,ledger};
}
function restore(root,work) {
  const log=inside(work,'pending.json');
  if(!exists(log)) return;
  const journal=read(log);
  check(journal.root===root,'原安装目录已变更');
  for(const {file,existed,replace} of journal.ops.reverse()) {
    const dest=inside(root,file);
    const backup=inside(work,'old/'+file);
    if(exists(backup)) {
      if(exists(dest)) fs.unlinkSync(dest);
      fs.renameSync(backup,dest);
    } else if(!existed && replace && !exists(inside(work,'new/'+file)) && exists(dest)) {
      fs.unlinkSync(dest);
    }
  }
  fs.unlinkSync(log);
}
async function commit(root,work,ops) {
  const log=inside(work,'pending.json');
  const fd=fs.openSync(log+'.part','wx');
  try { fs.writeFileSync(fd,JSON.stringify({root,ops})); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(log+'.part',log);
  try {
    for(const {file,existed,replace} of ops) {
      const dest=inside(root,file);
      const backup=inside(work,'old/'+file);
      if(existed) {
        mkdirFor(backup);
        fs.renameSync(dest,backup);
      } else check(!exists(dest),'目标文件发生变化 '+file);
      if(replace) {
        mkdirFor(dest);
        fs.renameSync(inside(work,'new/'+file),dest);
      }
    }
    fs.unlinkSync(log);
  } catch(error) {
    restore(root,work);
    throw error;
  }
}
function connect() {
  const name=process.env.DELEPI_UPDATE_PIPE;
  if(!name) return Promise.resolve(null);
  return new Promise((resolve,reject)=>{
    const socket=net.connect(name);
    socket.write(process.env.DELEPI_UPDATE_NONCE+'\n');
    let data='';
    socket.setEncoding('utf8');
    socket.once('error',reject);
    socket.once('end',()=>reject(Error('更新连接已关闭')));
    socket.on('data',part=>{
      data+=part;
      if(data.includes('\n')) {
        try { resolve({...JSON.parse(data), socket}); }
        catch(error) { reject(error); }
      }
    });
  });
}
function stopInstalledProcesses(root) {
  // 更新器也由 Delepi.exe 运行，且可能是主程序的后代。只匹配本次安装的应用和内置程序。
  const powershell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const result=spawnSync(powershell,['-NoProfile','-NonInteractive','-Command',String.raw`
    $ErrorActionPreference = 'Stop'
    $root = [Environment]::CurrentDirectory
    $app = [IO.Path]::Combine($root, 'Delepi.exe')
    $resources = [IO.Path]::Combine($root, 'resources\')
    for ($i = 0; $i -le 5; $i++) {
      $running = Get-CimInstance Win32_Process -Property ProcessId,ExecutablePath | Where-Object {
        $exe = $_.ExecutablePath
        $_.ProcessId -ne ${process.ppid} -and ($exe -eq $app -or ($exe -and $exe.StartsWith($resources, [StringComparison]::OrdinalIgnoreCase)))
      }
      if (!$running) { exit 0 }
      if ($i -eq 5) { exit 1 }
      foreach ($item in $running) {
        $proc = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
        if ($proc.Path -eq $item.ExecutablePath) { $proc | Stop-Process -Force -ErrorAction SilentlyContinue }
      }
      Start-Sleep -Milliseconds 250
    }
  `],{cwd:root,windowsHide:true,timeout:15000});
  check(result.status===0,'无法结束 Delepi 相关进程，请退出 Delepi 后重试。');
}
async function run(root,dir,version) {
  const plan=read(path.join(__dirname,'plan.json'));
  const work=__dirname;
  const auth=await connect();
  try {
    console.log('正在校验更新包内容');
    const {ops,ledger}=await prepare(root,work,plan,version);
    const identity=installedIdentity(root);
    if(auth) await new Promise(resolve=>auth.socket.end('READY\n',resolve));
    stopInstalledProcesses(root);
    check(installedIdentity(root)===identity,'安装版本发生变化');
    console.log('正在更新应用');
    await commit(root,work,ops);
    writeLedger(root,plan,ledger);
  } finally { auth?.socket.destroy(); }
}
if(require.main===module) {
  const [root,dir,version]=process.argv.slice(2);
  run(root,dir,version).catch(error=>{
    console.error(error.message);
    fs.writeFileSync(path.join(__dirname,'failure.txt'),'\uFEFF'+error.message,'utf16le');
    process.exitCode=1;
  });
}
module.exports={prepare,commit,restore,inside,digest,writeLedger};
