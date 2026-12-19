'use strict';
// This script runs in the installed Electron's Node mode, outside the application tree.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { pipeline } = require('node:stream/promises');
const { Unzip, UnzipInflate } = require('fflate');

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
function sourceFor(root, plan, installedVersion) {
  const receipt=inside(root,'resources/delepi-build.json');
  if (exists(receipt)) {
    const build=read(receipt);
    check(build.channel===plan.channel && build.version===installedVersion, '安装渠道或版本不一致');
    return plan.plans.find(s=>s.id===build.id && s.version===build.version);
  }
  return plan.plans.find(s=>s.id==='legacy' && s.version===installedVersion);
}
async function extract(file, folder, files) {
  const zip=new Unzip();
  const seen=new Set();
  zip.register(UnzipInflate);
  zip.onfile=entry=>{
    const name=entry.name.replaceAll('\\','/');
    check(Object.hasOwn(files,name) && !seen.has(name), '组件包含意外文件');
    seen.add(name);
    const dest=inside(folder,name);
    mkdirFor(dest);
    const fd=fs.openSync(dest,'wx');
    entry.ondata=(err,bytes,last)=>{
      try { if(err) throw err; fs.writeFileSync(fd,bytes); }
      finally { if(last || err) fs.closeSync(fd); }
    };
    entry.start();
  };
  for await (const chunk of fs.createReadStream(file)) zip.push(chunk);
  zip.push(new Uint8Array(),true);
  for(const [name,sha] of Object.entries(files))
    check(await matches(inside(folder,name),sha),'组件内容校验失败 '+name);
}
async function acquire(meta, dir, work, plan, auth) {
  for (const file of [inside(dir,meta.fileName),inside(dir,'components/'+meta.fileName)]) {
    if(await matches(file,meta.sha256)) return file;
  }
  check(auth?.baseUrl && auth?.accessKey,'请将 '+meta.fileName+' 放到补丁旁或使用完整安装包');
  const url=new URL(auth.baseUrl.replace(/\/+$/,'')+'/download');
  url.search=new URLSearchParams({platform:'win10', version:plan.version,artifactId:meta.sha256});
  const response=await fetch(url,{headers:{'X-Delepi-Update-Key':auth.accessKey},redirect:'error',signal:AbortSignal.timeout(600000)});
  check(response.status===200 && Number(response.headers.get('content-length'))===meta.size,'组件不可用');
  const file=inside(work,meta.fileName);
  await pipeline(response.body,fs.createWriteStream(file,{flags:'wx'}));
  check(await matches(file,meta.sha256),'组件校验失败');
  return file;
}
async function prepare(root, work, dir, plan, source, auth) {
  if (source.id==='legacy') {
    check(plan.updateOrigin && await containsOrigin(inside(root,'resources/app.asar'),plan.updateOrigin),
      '旧版更新来源不同，请使用对应渠道的完整包');
  }
  const changed=new Set(source.changed);
  const remove=new Set(source.removed);
  for(const [file,sha] of Object.entries(plan.files)) {
    const actual=changed.has(file)?inside(work,'new/'+file):inside(root,file);
    check(await matches(actual,sha),'应用文件不匹配，请用完整包修复 '+file);
  }
  for(const [file,sha] of Object.entries(source.deleteHashes || {})) {
    const actual=inside(root,file);
    check(!exists(actual) || await matches(actual,sha),'原有文件被修改，请先备份 '+file);
  }
  for(const [name,meta] of Object.entries(plan.components)) {
    const base='resources/'+name+'/';
    const pending=[];
    for(const [file,sha] of Object.entries(meta.files)) {
      const current=inside(root,base+file);
      // The legacy preset marker includes a build timestamp.
      if(!meta.refresh && file.endsWith('/.beez-preset') && exists(current)) continue;
      if(!await matches(current,sha)) pending.push(base+file);
    }
    if(!pending.length) continue;
    console.log('正在补齐组件 '+name);
    const archive=await acquire(meta,dir,work,plan,auth);
    await extract(archive,inside(work,'new/resources/'+name),meta.files);
    for(const file of pending) changed.add(file);
  }
  const receipt='resources/delepi-build.json';
  if(changed.delete(receipt)) changed.add(receipt);
  return [...remove,...changed].map(file=>({file,replace:changed.has(file),existed:exists(inside(root,file))}));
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
async function run(root,dir,version) {
  const plan=read(path.join(__dirname,'plan.json'));
  const work=__dirname;
  const source=sourceFor(root,plan,version);
  check(source,'补丁不适用于当前版本，请使用完整安装包');
  const auth=await connect();
  try {
    console.log('正在校验补丁和本机组件');
    const ops=await prepare(root,work,dir,plan,source,auth);
    if(auth) {
      await new Promise(resolve=>auth.socket.end('READY\n',resolve));
      for(let i=0;i<120;i++) {
        let running=true;
        try { process.kill(auth.pid,0); } catch(error) { if(error.code==='ESRCH') running=false; }
        if(!running) break;
        check(i<119,'请先结束运行中的任务并退出 Delepi');
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    }
    check(sourceFor(root,plan,version)?.id===source.id,'安装版本发生变化');
    console.log('正在更新应用');
    await commit(root,work,ops);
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
module.exports={prepare,commit,restore,sourceFor,inside,digest,extract};
