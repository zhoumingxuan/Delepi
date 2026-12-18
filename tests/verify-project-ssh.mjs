// node --test tests/verify-project-ssh.mjs
// 临时主目录 + 一次性密钥 + 内存文件系统。只监听回环地址，不启动 shell 或 Python。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ssh2 from 'ssh2';
import { zipSync } from 'fflate';

const home = await mkdtemp(path.join(tmpdir(), 'delepi-sftp-'));
const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL('../src/main/tools/', import.meta.url)),
    contents: `
      export {saveCredentials,forgetCredentials} from '../modules/ssh/credentials';
      export {checkProjectSsh,selectProjectSsh} from '../modules/ssh/client';
      export {listProjectDirectory,refreshRemote} from '../modules/ssh/directory';
      export {list,readText,saveText} from '../modules/project-files/text';
      export {officeCopies,preview} from '../modules/project-files/office';
      export {saveAs} from '../modules/project-files/save-as';
      export {versions,changes} from '../modules/project-files/versions';
      export {projectGit} from '../modules/project-files/git';
      export {modify} from '../modules/project-files/tree';
      export {checkRoot} from '../modules/project-files/root';
      export {openStore} from '../modules/project-files/version-store';
      export {gitTool} from './git';
      export {fsList} from './fs-list';
      export {fsStat} from './fs-stat';
      export {fsSearch} from './fs-search';
      export {fsAppendText} from './fs-append-text';
      export {readFileTool} from './read-file';
    ` },
  bundle:true, platform:'node', format:'cjs', external:['ssh2','dugite/*'], write:false,
  define: { 'process.env.SSH_AUTH_SOCK': '""', 'process.platform': '"linux"' },
  plugins:[{name:'isolate-home', setup(b) {
    b.onResolve({filter:/^electron$/}, () => ({path:'electron', namespace:'fixture'}));
    b.onLoad({filter:/^electron$/,namespace:'fixture'}, () => ({contents:`
      export const app = {getPath: () => ${JSON.stringify(home)}};
      export const safeStorage = {
        isAsyncEncryptionAvailable: async()=>true, getSelectedStorageBackend: ()=>'test',
        encryptStringAsync: async s=>Buffer.from(s), decryptStringAsync: async b=>({result:b.toString()}),
      };
      export const dialog={showMessageBox: async()=>({response:globalThis.gitResponse??0})};
      export const shell={trashItem:p=>globalThis.testTrash(p)};
    `}));
    b.onResolve({filter:/utils\/storage-paths$/}, () => ({path:'storage',namespace:'fixture'}));
    b.onLoad({filter:/^storage$/,namespace:'fixture'}, () => ({contents:'export const resolveClientBinDir = () => '+JSON.stringify(home)}));
    b.onResolve({filter:/^node:os$/}, () => ({path:'os', namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'}, () => ({contents:'export const homedir = () => '+JSON.stringify(home)}));
  }}],
});
const mod = {exports:{}};
new Function('module','require',outputFiles[0].text)(mod, createRequire(import.meta.url));
const {checkProjectSsh,listProjectDirectory,fsList,fsStat,fsSearch,fsAppendText,readFileTool} = mod.exports;
const {list,readText,saveText,officeCopies,preview} = mod.exports;
const {versions,changes,openStore,gitTool,modify,checkRoot} = mod.exports;
const {Server, utils} = ssh2;
const {STATUS_CODE: C, OPEN_MODE: M} = utils.sftp;
const serverKey = utils.generateKeyPairSync('ed25519');
const clientKey = utils.generateKeyPairSync('ed25519');
const publicKey = utils.parseKey(clientKey.public);
const root = '/home/dev/项目 A';
const doc = root+'/文档.txt';
const files = new Map([
  [doc,Buffer.from('第一行\r\n😀Test test\r\n三')],
  [root+'/sub/second.txt',Buffer.from('test')],
  [root+'/binary',Buffer.from([1,0,2])],
]);
const dirs = new Set(['/home/dev',root,root+'/sub']);
let logins = 0, opens = 0, writes = 0;
let onRead, beforeAppend, afterStage, refuseRename;
const modes=new Map();
const tempFile = name => /\/.delepi-[\da-f-]+\.tmp$/.test(name);
const target = { host:'127.0.0.1', username:'dev', port:0, directory:'~/项目 A' };
const context = {executionTarget:{kind:'ssh',projectId:'project',ssh:target}};
const attrs = name => ({
  size:files.get(name)?.length ?? 0, mode:dirs.has(name) ? 0o40755 : (modes.get(name) ?? 0o100644),
  mtime:1700000000, atime:1700000000, uid:1001, gid:1002,
});
const entry = name => ({filename:name, longname:name, attrs:attrs(name)});
function serve(sftp, client) {
  const handles = new Map();
  const sendStat = (id,name) => dirs.has(name) || files.has(name) ?
    sftp.attrs(id,attrs(name)) : sftp.status(id,C.NO_SUCH_FILE);
  sftp.on('REALPATH',(id,name) => sftp.name(id,[entry(name==='.' ? '/home/dev' : name)]));
  sftp.on('STAT',sendStat).on('LSTAT',sendStat);
  sftp.on('MKDIR',(id,name)=>{
    if(!name.startsWith(root+'/临时')||dirs.has(name)||files.has(name)) return sftp.status(id,C.FAILURE);
    dirs.add(name);
    sftp.status(id,C.OK);
  });
  sftp.on('RMDIR',(id,name)=>{
    if(!name.startsWith(root+'/临时') || [...dirs,...files.keys()].some(x=>x.startsWith(name+'/'))) return sftp.status(id,C.FAILURE);
    dirs.delete(name);
    sftp.status(id,C.OK);
  });
  sftp.on('FSTAT',(id,h)=>sendStat(id, handles.get(h.toString()).name));
  sftp.on('OPENDIR',(id,name)=>{
    if(!dirs.has(name)) return sftp.status(id,C.NO_SUCH_FILE);
    handles.set(String(id), {name});
    sftp.handle(id,Buffer.from(String(id)));
  });
  sftp.on('READDIR',(id,h)=>{
    const dir=handles.get(h.toString());
    if(dir.sent) return sftp.status(id,C.EOF);
    dir.sent=true;
    const children=[...dirs,...files.keys()].filter(n=>path.posix.dirname(n)===dir.name);
    if(!children.length) return sftp.status(id,C.EOF);
    sftp.name(id,children.map(n=>({...entry(n),filename:path.posix.basename(n)})));
  });
  sftp.on('OPEN',(id,name,flags)=>{
    if((tempFile(name) || name.startsWith(root+'/临时')) && flags & M.CREAT) {
      assert.equal(flags,M.WRITE|M.CREAT|M.EXCL|M.TRUNC);
      assert.ok(!files.has(name));
      files.set(name,Buffer.alloc(0));
    } else {
      if(!files.has(name)) return sftp.status(id,C.NO_SUCH_FILE);
      assert.equal(flags & (M.CREAT|M.TRUNC),0);
      if(flags & M.WRITE) beforeAppend?.(name);
    }
    handles.set(String(id), {name,flags});
    sftp.handle(id,Buffer.from(String(id)));
  });
  sftp.on('READ',(id,h,offset,len)=>{
    if (onRead && offset > 0) return onRead(client);
    const buf=files.get(handles.get(h.toString()).name);
    if(offset>=buf.length) sftp.status(id,C.EOF);
    else sftp.data(id,buf.subarray(offset,offset+len));
  });
  sftp.on('WRITE',(id,h,offset,buf)=>{
    const {name,flags}=handles.get(h.toString());
    if (!tempFile(name)) assert.equal(flags,M.WRITE|M.APPEND);
    assert.equal(offset,files.get(name).length);
    files.set(name, Buffer.concat([files.get(name),buf]));
    writes++;
    sftp.status(id,C.OK);
  });
  sftp.on('FSETSTAT',(id,h,attrs)=>{
    const {name}=handles.get(h.toString());
    modes.set(name,0o100000|attrs.mode);
    afterStage?.();
    sftp.status(id,C.OK);
  });
  sftp.on('RENAME',(id,from,to)=>{
    if(refuseRename) return sftp.status(id,C.FAILURE);
    if(from.startsWith(root+'/临时') && to.startsWith(root+'/临时')) {
      if (dirs.has(to)||files.has(to)) return sftp.status(id,C.FAILURE);
      if (dirs.delete(from)) dirs.add(to);
      for (const [name,buf] of [...files]) if (name===from || name.startsWith(from+'/')) {
        files.set(to+name.slice(from.length),buf);files.delete(name);
      }
      return sftp.status(id,C.OK);
    }
    assert.ok(tempFile(from) && files.has(to));
    files.set(to,files.get(from)); files.delete(from);
    modes.set(to,modes.get(from)); modes.delete(from);
    sftp.status(id,C.OK);
  });
  sftp.on('REMOVE',(id,name)=>{
    assert.ok(tempFile(name)||name.startsWith(root+'/临时'));
    files.delete(name); modes.delete(name);
    sftp.status(id,C.OK);
  });
  sftp.on('CLOSE',(id,h)=>{handles.delete(h.toString());sftp.status(id,C.OK);});
}
let lastClient;
const server = new Server({hostKeys:[serverKey.private]}, client => {
  client.on('error',()=>{});
  client.on('authentication',ctx=>{
    if(ctx.method==='publickey' && ['dev','nosftp'].includes(ctx.username) &&
        ctx.key.data.equals(publicKey.getPublicSSH()) &&
        (!ctx.signature || publicKey.verify(ctx.blob,ctx.signature)===true)) {
      client.user=ctx.username;
      return ctx.accept();
    }
    if (ctx.method==='password' && ctx.username==='dev' && ctx.password==='fixture-pass') return ctx.accept();
    ctx.reject(['publickey','password']);
  });
  client.on('ready',()=>{logins++; lastClient=client;});
  client.on('session',accept=>{
    accept().on('sftp',(open,reject)=>{
      if(client.user==='nosftp') return reject();
      opens++;
      serve(open(), client);
    });
  });
});
const known=path.join(home,'.ssh','known_hosts');
function trust(key,hashed=false) {
  const name='[127.0.0.1]:'+target.port;
  const salt=randomBytes(20);
  const host=hashed ? '|1|'+salt.toString('base64')+'|'+createHmac('sha1',salt).update(name).digest('base64') : name;
  return writeFile(known,host+' '+key+'\n');
}
before(async()=>{
  await mkdir(path.join(home,'.ssh'));
  await writeFile(path.join(home,'.ssh','id_ed25519'),clientKey.private,{mode:0o600});
  await new Promise(resolve=>server.listen(0,target.host,resolve));
  target.port=server.address().port;
  Object.assign(target,await mod.exports.saveCredentials(target, {type:'privateKey',privateKey:clientKey.private}));
  assert.ok(target.authId);
});
after(async()=>{
  server.close();
  await rm(home,{recursive:true,force:true});
});

test('无效目标、未知主机和变更的密钥不进入登录', async()=>{
  for(const fields of [{host:'bad@host'},{host:'host:22'},{port:0},{port:65536},{username:''},{directory:'C:/work'}])
    assert.equal(await checkProjectSsh({...target,...fields}),'invalid');
  const first=await checkProjectSsh(target);
  assert.match(first.fingerprint,/^SHA256:/);
  assert.equal(logins,0);
  await trust(utils.generateKeyPairSync('ed25519').public);
  assert.equal(await checkProjectSsh(target),'changed');
  assert.equal(logins,0);
});

test('指定端口、散列主机名、账号及目录验证，共用一个连接', async()=>{
  await trust(serverKey.public,true);
  const draft={type:'privateKey',privateKey:clientKey.private};
  // 即使临时主目录有可登录的 id_ed25519，缺失凭据或密码错误也不得自动回退。
  assert.equal(await checkProjectSsh({...target,authId:undefined}),'credentials');
  assert.equal(await checkProjectSsh({...target,username:'denied'}),'credentials');
  assert.equal(await checkProjectSsh({...target,username:'denied'},draft),'auth');
  assert.equal(await checkProjectSsh(target,{type:'password',password:'wrong'}),'auth');
  assert.equal(await checkProjectSsh(target,{type:'privateKey',privateKey:clientKey.public}),'key');
  const password={...target,...await mod.exports.saveCredentials(target,{type:'password',password:'fixture-pass'})};
  assert.equal(await checkProjectSsh(password),'connected');
  await mod.exports.forgetCredentials(password);
  assert.equal(await checkProjectSsh(password),'credentials');
  assert.equal(await checkProjectSsh({...target,username:'nosftp'},draft),'sftp');
  assert.equal(await checkProjectSsh({...target,directory:'/missing'}),'directory');
  const count=logins;
  assert.equal(await checkProjectSsh(target),'connected');
  assert.equal(logins,count+1);
});

test('选中项目复用 SSH，批量刷新展开目录，断线重连、取消选择后释放', {timeout:15000}, async()=>{
  const {selectProjectSsh,refreshRemote}=mod.exports;
  await trust(serverKey.public);
  const before=logins;
  const file=root+'/sub/新增.txt';
  try {
    selectProjectSsh(target);
    const [parent,sub]=await Promise.all(['','sub'].map(dir=>listProjectDirectory(target,dir)));
    assert.equal(parent.directory,root);
    assert.equal(sub.directory,root+'/sub');
    const probes=[{relative:''},{relative:'sub'}];
    const first=await refreshRemote(target,probes);
    const stamps=first.map(({relative,listing})=>({relative,mtime:listing.mtime}));
    assert.equal(stamps.length,2);
    assert.deepEqual(await refreshRemote(target,stamps),[]);
    files.set(file,Buffer.from('new'));
    const changed=await refreshRemote(target,[stamps[0],{relative:'sub',mtime:0},{relative:'../other'}]);
    assert.equal(changed.length,1);
    assert.ok(changed[0].listing.entries.some(e=>e.name==='新增.txt'));
    assert.equal(logins,before+1);
    const closed=new Promise(resolve=>lastClient.once('close',resolve));
    lastClient.end();
    await closed;
    assert.equal(await checkRoot(target),null);
    assert.equal(logins,before+2);
    const released=new Promise(resolve=>lastClient.once('close',resolve));
    selectProjectSsh();
    await released;
  } finally {files.delete(file);selectProjectSsh();}
});

test('远端目录、详情与搜索共用 POSIX 路径，递归搜索只连接一次', async()=>{
  await trust(serverKey.public);
  const initial = opens;
  for (const relative of ['..', '/etc', 'sub/../file', 'a//b', 'x\0y', 42]) {
    assert.ok((await listProjectDirectory(target,relative)).error);
  }
  assert.equal(opens,initial);
  const tree=await listProjectDirectory(target,'');
  assert.equal(tree.directory,root);
  assert.equal(tree.entries.length,3);
  assert.deepEqual(tree.entries[0],{name:'sub',type:'directory'});
  assert.ok(tree.entries.some(e=>e.name==='文档.txt'&&e.type==='file'));
  const child=await listProjectDirectory(target,'sub');
  assert.equal(child.directory,root+'/sub');
  assert.deepEqual(child.entries,[{name:'second.txt',type:'file'}]);
  assert.ok((await listProjectDirectory(target,'missing')).error);
  assert.equal(writes,0);
  const list=await fsList({directory:'.',depth:1},context);
  assert.ok(list.success,list.message);
  assert.equal(list.data.file_count,3);
  assert.ok(list.data.entries.some(item=>item.path===doc));
  const info=await fsStat({path:'~/项目 A/文档.txt'},context);
  assert.equal(info.data.platform,'linux');
  assert.equal(info.data.size_bytes,files.get(doc).length);
  assert.equal(info.data.created_time,null);
  assert.equal(info.data.uid,1001);
  const count=opens;
  const hits=await fsSearch({directory:'~/项目 A',depth:1,regex:true,content:'t.st'},context);
  assert.ok(hits.success,hits.message);
  assert.equal(opens,count+1);
  assert.equal(hits.data.total_content_match_count,3);
  assert.equal(hits.data.skipped_content_files[0].reason,'binary');
  const line=hits.data.content_results.find(hit=>hit.file_path===doc).matches[0];
  assert.deepEqual([line.line_index,line.match_start_index,line.match_end_index],[2,3,6]);
});

test('远端分段读取、跨块总行数、UTF-16 与超长行',async()=>{
  const read=await readFileTool({path:'文档.txt',start_line:2,end_line:2,include_total_lines:true},context);
  assert.ok(read.success,read.message);
  assert.equal(read.data.read_content,'2| 😀Test test');
  assert.equal(read.data.total_lines,3);
  const large=root+'/长文件';
  files.set(large,Buffer.from('上\n'.repeat(40000),'utf16le').swap16());
  const section=await readFileTool({path:large,start_line:1,end_line:1,encoding:'utf-16be',include_total_lines:true},context);
  assert.equal(section.data.read_content,'1| 上');
  assert.equal(section.data.total_lines,40000);
  files.set(large,Buffer.alloc(20000,65));
  assert.equal((await readFileTool({path:large,start_line:1},context)).success,false);
});

test('已有文本只追加，保留 CRLF，空文件用 LF，拒绝二进制和不存在的路径',async()=>{
  const add=await fsAppendText({path:doc,content:'追加\n末行'},context);
  assert.ok(add.success,add.message);
  assert.deepEqual(add.data,{lines_before:3,lines_added:2,lines_after:5,file_path:doc});
  assert.equal(files.get(doc).toString(),'第一行\r\n😀Test test\r\n三\r\n追加\r\n末行');
  const empty=root+'/empty';
  files.set(empty,Buffer.alloc(0));
  assert.ok((await fsAppendText({path:empty,content:'a\r\nb'},context)).success);
  assert.equal(files.get(empty).toString(),'a\nb');
  const n=writes;
  assert.equal((await fsAppendText({path:root+'/binary',content:'x'},context)).code,'NOT_TEXT_FILE');
  assert.equal((await fsAppendText({path:root+'/missing',content:'x'},context)).code,'FILE_NOT_FOUND');
  assert.equal(writes,n);
});

test('目标失效或取消不切换本机，本机模式不连接远端',async()=>{
  const file=path.join(home,'only-local.txt');
  await writeFile(file,'local');
  const failed={executionTarget:{...context.executionTarget,ssh:{...target,username:'denied'}}};
  assert.equal((await fsAppendText({path:file,content:'oops'},failed)).success,false);
  assert.equal((await readFileTool({path:file,start_line:1},failed)).success,false);
  assert.equal((await readFileTool({path:'C:/local.txt',start_line:1},context)).code,'INVALID_ARGUMENT');
  const count=opens;
  assert.equal((await fsSearch({directory:root,content:'test'},{...context,signal:AbortSignal.abort()})).code,'ABORTED');
  assert.equal(await readFile(file,'utf8'),'local');
  assert.ok((await fsAppendText({path:file,content:' more',ensure_leading_newline:false},{})).success);
  assert.equal((await readFileTool({path:file,start_line:1},{})).data.read_content,'1| local more');
  assert.equal((await fsSearch({file_path:file,content:'local'},{})).data.match_file_count,1);
  assert.equal((await fsStat({path:file},{})).data.type,'file');
  assert.ok((await fsList({directory:home},{})).success);
  assert.equal(opens,count);
});

test('读取中止立即关闭当前连接，另一个任务仍可访问自己的目录',{timeout:10000},async()=>{
  const controller=new AbortController();
  const big=root+'/progress';
  files.set(big,Buffer.from('abc\n'.repeat(60000)));
  let disconnected;
  const closed=new Promise(resolve=>{disconnected=resolve});
  const started=new Promise(resolve=>{
    onRead=client=>{
      client.once('close',disconnected);
      onRead=undefined;
      resolve();
    };
  });
  const read=readFileTool({path:big,start_line:55000},{...context,signal:controller.signal});
  await started;
  const second=readFileTool({path:'second.txt',start_line:1},{
    executionTarget:{...context.executionTarget,ssh:{...target,directory:root+'/sub'}},
  });
  controller.abort();
  assert.equal((await read).code,'ABORTED');
  await closed;
  assert.equal((await second).data.read_content,'1| test');
});

test('追加前被其他进程改动时拒绝写入',{timeout:10000},async()=>{
  const file=root+'/race';
  files.set(file,Buffer.from('initial'));
  const n=writes;
  beforeAppend=name=>files.set(name,Buffer.from('other process'));
  try {
    const result=await fsAppendText({path:'~/项目 A/race',content:'new'},context);
    assert.equal(result.success,false);
    assert.match(result.message,/文件大小已变化/);
    assert.equal(writes,n);
    assert.equal(files.get(file).toString(),'other process');
  } finally { beforeAppend=undefined; }
});

const remote = relative => ({kind:'ssh', target, relative});
test('项目文件另存为：本机、远端、取消、原件保护和传输中断', {timeout:15000}, async()=>{
  await trust(serverKey.public);
  const folder=await mkdtemp(path.join(home,'save-as-'));
  const relative='演示.bin', source=path.join(folder,relative), output=path.join(folder,'副本.bin');
  const local={target:folder,relative}, ssh={target,relative};
  const bytes=Buffer.from([0,255,2,129]);
  await writeFile(source,bytes);
  const save=mod.exports.saveAs(async name=>{assert.equal(name,relative);return output});
  const before=logins;
  assert.equal(await mod.exports.saveAs(async()=>undefined)(ssh),null);
  assert.ok((await mod.exports.saveAs(async()=>source)(local)).error);
  assert.ok((await save({...local,relative:'../演示.bin'})).error);
  assert.deepEqual(await save(local),{path:output});
  assert.deepEqual(await readFile(output),bytes);
  assert.equal(logins,before);
  const key=root+'/'+relative, data=randomBytes(140000), originalWrites=writes;
  files.set(key,data);
  try {
    onRead=client=>client.end();
    assert.ok((await save(ssh)).error);
    onRead=undefined;
    assert.deepEqual(await readFile(output),bytes);
    assert.deepEqual(await save(ssh),{path:output});
    assert.deepEqual(await readFile(output),data);
    assert.deepEqual(await readFile(source),bytes);
    assert.equal(writes,originalWrites);
    assert.deepEqual((await readdir(folder)).sort(),[relative,'副本.bin'].sort());
  } finally { onRead=undefined; files.delete(key); }
});
test('在本机项目打开并保存，保留换行和 BOM，拦截同长度冲突', async()=>{
  const file={kind:'local',path:path.join(home,'财务 计划.csv')};
  await writeFile(file.path,'\uFEFF原文\r\n');
  const dir=await list({kind:'local',path:home});
  assert.ok(dir.entries.some(e=>e.name==='财务 计划.csv'));
  const doc=await readText(file);
  assert.equal(doc.text,'原文\n');
  const next=await saveText(file,{...doc,text:'新文\n'});
  assert.ok(next.version,next.error);
  assert.equal(await readFile(file.path,'utf8'),'\uFEFF新文\r\n');
  assert.match((await saveText(file,doc)).error,/已更改/);
  assert.equal(await readFile(file.path,'utf8'),'\uFEFF新文\r\n');
  assert.ok((await readText({kind:'local',path:'relative.txt'})).error);
  assert.ok((await readText({kind:'invalid',path:file.path})).error);
});

test('SSH 文本读取与写回保留 BOM、换行和执行位，可清空文件', {timeout:18000},async()=>{
  const name=root+'/script.sh',file=remote('script.sh');
  modes.set(name,0o100755);
  files.set(name,Buffer.from('\uFEFFecho first\r\n'));
  const doc=await readText(file);
  assert.equal(doc.text,'echo first\n',doc.error);
  const next=await saveText(file,{...doc,text:'echo 数据\n'});
  assert.ok(next.version,next.error);
  assert.equal(modes.get(name),0o100755);
  assert.equal(files.get(name).toString(),'\uFEFFecho 数据\r\n');
  const empty=await saveText(file,{...next,text:''});
  assert.ok(empty.version,empty.error);
  assert.equal(files.get(name).toString(),'\uFEFF');
  assert.equal([...files.keys()].filter(tempFile).length,0);
});

test('同长度冲突、写入途中变更及替换失败均保留原件', {timeout:18000},async()=>{
  const file=remote('notes.txt'),name=root+'/notes.txt';
  files.set(name,Buffer.from('123'));
  const doc=await readText(file);
  files.set(name,Buffer.from('456'));
  const draft={...doc,text:'abc'};
  assert.match((await saveText(file,draft)).error,/已更改/);
  files.set(name,Buffer.from('123'));
  afterStage=()=>files.set(name,Buffer.from('789'));
  try { assert.match((await saveText(file,draft)).error,/已更改/); }
  finally { afterStage=undefined; }
  assert.equal(files.get(name).toString(),'789');
  files.set(name,Buffer.from('123'));
  refuseRename=true;
  try { assert.ok((await saveText(file,draft)).error); }
  finally { refuseRename=false; }
  assert.equal(files.get(name).toString(),'123');
  assert.equal([...files.keys()].filter(tempFile).length,0);
});

test('文本大小边界、二进制、错误编码、混合换行与只读文件', {timeout:18000},async()=>{
  const file=remote('edge'),name=root+'/edge';
  for (const buf of [Buffer.from([0xff,1]),Buffer.alloc(1048577,1),Buffer.from('A\0B')]) {
    files.set(name,buf);
    assert.ok((await readText(file)).error);
  }
  files.set(name,Buffer.alloc(1048576,65));
  const doc=await readText(file);
  assert.equal(doc.text.length,1048576);
  assert.ok((await saveText(file,{...doc,text:doc.text+'B'})).error);
  for(const [str,mode] of [['a\nb\r\n',0o100644],['a',0o100444]]) {
    modes.set(name,mode);
    files.set(name,Buffer.from(str));
    const ro=await readText(file);
    assert.ok(ro.readOnly);
    assert.ok((await saveText(file,{...ro,text:'changed'})).error);
  }
  assert.ok((await readText(remote('../escape'))).error);
  assert.ok((await readText(remote('sub'))).error);
});

test('Word 和 Excel 仅在选择副本并主动保存后写回，冲突时保留双方文件', {timeout:25000},async()=>{
  for (const ext of ['docx','xlsx']) {
    const file=remote('文书.'+ext), name=root+'/'+file.relative;
    const make=value=>Buffer.from(zipSync({
      '[Content_Types].xml':Buffer.from('<Types/>'),
      [ext==='xlsx'?'xl/workbook.xml':'word/document.xml']:Buffer.from('<data>'+value+'</data>'),
    }));
    const original=make('original'),changed=make('changed');
    files.set(name,original);
    const {createCopy,saveCopy}=officeCopies(async suggested=>path.join(home,suggested));
    assert.deepEqual(Buffer.from((await preview(file)).data),original);
    const copy=await createCopy(file);
    assert.ok(copy.id,copy.error);
    assert.deepEqual(await readFile(copy.path),original);
    assert.ok((await createCopy(file)).error);
    assert.ok((await saveCopy('other')).error);
    await writeFile(copy.path,'');
    assert.ok((await saveCopy(copy.id)).error);
    await writeFile(copy.path,zipSync({'wrong.xml':Buffer.from('abc')}));
    assert.ok((await saveCopy(copy.id)).error);
    await writeFile(copy.path,changed);
    assert.deepEqual(files.get(name),original);
    const result=await saveCopy(copy.id);
    assert.ok(result.version,result.error);
    assert.deepEqual(files.get(name),changed);
    files.set(name,original);
    assert.match((await saveCopy(copy.id)).error,/已更改/);
    assert.deepEqual(await readFile(copy.path),changed);
    assert.deepEqual(files.get(name),original);
  }
});

test('内置 Git 无系统 PATH 可建仓、保存与核对，提交需确认且不带其他暂存文件', {timeout:60000}, async()=>{
  const project=path.join(home,'Git 项目');
  await mkdir(project);
  const src={target:project,relative:'报 表.txt'};
  const file=path.join(project,src.relative);
  const ctx={executionTarget:{kind:'local',projectDirectory:project}};
  const run=command=>gitTool.execute({command},ctx);
  const oldPath=process.env.PATH;
  try {
    process.env.PATH='';
    assert.equal(await versions({action:'init',target:project}),null);
    const repo=await openStore(project);
    assert.equal(repo.head,'');
    assert.match(await repo.text('--version'),/git version/);
    await writeFile(file,'第一版\n');
    await writeFile(path.join(project,'unrelated.txt'),'不能一起提交');
    await repo.git(['add','--','unrelated.txt']);
    const v=await versions({...src,action:'compare'});
    assert.ok(v.patch?.includes('+第一版'),JSON.stringify(v));
    assert.equal((await run('git commit -m "自动" -- "报 表.txt"')).success,false);
    assert.equal((await openStore(project)).head,'');
    const save=await versions({...src,action:'save',version:v.version,last:v.last,message:'第一版'});
    assert.ok(save.last,JSON.stringify(save));
    assert.equal(await repo.text('ls-tree','--name-only','HEAD'),src.relative);
    assert.equal(await repo.text('diff','--cached','--name-only'),'unrelated.txt');
    await writeFile(file,'第二版\n');
    const changed=await changes(project);
    assert.ok(changed.files?.some(x=>x.relative===src.relative&&x.status==='M'),JSON.stringify(changed));
    for (const cmd of ['git status --short','git diff -- "报 表.txt"','git log --oneline','git show HEAD','git ls-files']) {
      const r=await run(cmd);
      assert.equal(r.success,true,JSON.stringify(r));
      assert.ok(r.data.stdout);
    }
    for(const cmd of ['git push','git commit -am abc','git -c x=y status','git reset --hard','git diff -- ../x','git branch x','git status && git commit','git log --output=x']) {
      assert.equal((await run(cmd)).success,false,cmd);
    }
    const stale=await versions({...src,action:'compare'});
    await writeFile(file,'第三版\n');
    assert.ok((await versions({...src,action:'save',version:stale.version,last:stale.last,message:'过期'})).error);
    globalThis.gitResponse=1;
    const ok=await run('git commit -m "用户确认" -- "报 表.txt"');
    assert.ok(ok.success,JSON.stringify(ok));
    const older=await versions({...src,action:'compare',ref:save.last});
    assert.ok(older.patch?.includes('-第一版')&&older.patch?.includes('+第三版'),JSON.stringify(older));
    await rm(file);
    const deleted=await versions({...src,action:'compare'});
    assert.ok(deleted.patch?.includes('-第三版'),JSON.stringify(deleted));
    assert.ok((await changes(project)).files.some(f=>f.status==='D'));
    assert.equal(await versions({action:'init',target:project}),null);
    assert.equal((await openStore(project)).head,ok.data.stdout);
    assert.ok((await versions({...src,relative:'../x',action:'compare'})).error);
  } finally { process.env.PATH=oldPath; delete globalThis.gitResponse; }
});

test('项目未建仓时查询无副作用，明确建仓后复用父仓库，损坏的仓库不自动重建',async()=>{
  const local=await mkdtemp(path.join(home,'no-repo-'));
  const status=target=>mod.exports.projectGit({action:'status',folder:'',target});
  const init=target=>versions({action:'init',target});
  assert.deepEqual(await status(local),{uninitialized:true});
  assert.ok((await versions({action:'compare',target:local,relative:'示例.md'})).error);
  assert.ok((await changes(local)).uninitialized);
  assert.deepEqual(await readdir(local),[]);
  assert.equal(await init(local),null);
  const sub=path.join(local,'sub');
  await mkdir(sub);
  assert.equal(await init(sub),null);
  assert.equal((await status(sub)).prefix,'sub/');
  assert.deepEqual(await readdir(sub),[]);
  const broken=await mkdtemp(path.join(home,'broken-'));
  await mkdir(path.join(broken,'.git'));
  assert.ok((await status(broken)).error);
  assert.ok((await init(broken)).error);
  assert.deepEqual(await readdir(path.join(broken,'.git')),[]);
});

test('SSH 仅支持 SFTP 时按需建缓存，认证失败或目录失效不提示建仓',async()=>{
  await trust(serverKey.public);
  const status=target=>mod.exports.projectGit({action:'status',folder:'',target});
  const init=target=>versions({action:'init',target});
  const invalid={...target,directory:'/not-available'};
  assert.ok((await status({...target,authId:undefined})).error);
  assert.ok((await status(invalid)).error);
  assert.ok((await init(invalid)).error);
  assert.ok((await changes(invalid)).uninitialized);
  const fresh={...target,directory:'/home/dev'};
  assert.deepEqual(await status(fresh),{uninitialized:true});
  assert.ok((await versions({action:'compare',target:fresh,relative:'文件.txt'})).error);
  assert.ok((await changes(fresh)).uninitialized);
  assert.equal(await init(fresh),null);
  assert.deepEqual(await status(fresh),{cache:true});
});

test('Word 版本变更仅报告状态，正文不作为代码差异，已有版本与原文件均保留', {timeout:30000}, async()=>{
  const project=path.join(home,'文档版本');
  await mkdir(project);
  assert.equal(await versions({action:'init',target:project}),null);
  const source={target:project,relative:'合同.docx'};
  const file=path.join(project,source.relative);
  const make=value=>Buffer.from(zipSync({'[Content_Types].xml':Buffer.from('<Types/>'),
    'word/document.xml':Buffer.from('<w:document><w:body><w:p><w:r><w:t>'+value+'</w:t></w:r></w:p></w:body></w:document>')}));
  const original=make('调整前'), updated=make('调整后');
  await writeFile(file,original);
  const view=await versions({...source,action:'compare'});
  assert.match(view.notice,/新增Word 文档，暂不支持内容对比/);
  assert.equal(view.patch,undefined);
  const saved=await versions({...source,action:'save',version:view.version,last:view.last,message:'初稿'});
  assert.ok(saved.last,JSON.stringify(saved));
  await writeFile(file,updated);
  const changed=await versions({...source,action:'compare'});
  assert.match(changed.notice,/已修改Word 文档，暂不支持内容对比/);
  assert.equal(changed.patch,undefined);
  assert.equal(changed.changed,true);
  assert.deepEqual(await (await openStore(project)).read(source.relative,saved.last),original);
  assert.deepEqual(await readFile(file),updated);
});

test('本机与 SSH 勾选多项只生成一次提交，不带入其他暂存文件', {timeout:45000},async()=>{
  await trust(serverKey.public);
  const folder=await mkdtemp(path.join(home,'batch-'));
  const names=['文件 1.txt','文件 2.txt'];
  const before=writes;
  for(const project of [folder,{...target,directory:target.directory+'/sub'}]) {
    const repo=await openStore(project,true);
    const local=typeof project==='string';
    if(local) {
      await writeFile(path.join(folder,'other'),'保留暂存');
      await repo.git(['add','--','other']);
    }
    try {
      for (const name of names) {
        if(local) await writeFile(path.join(folder,name),name);
        else files.set(root+'/sub/'+name,Buffer.from(name));
      }
      const list=await changes(project);
      const request={action:'saveBatch',target:project,last:list.last,message:'一起提交',
        files:list.files.filter(f=>names.includes(f.relative))};
      assert.equal(request.files.length,2);
      const saved=await versions(request);
      assert.ok(saved?.last,JSON.stringify(saved));
      assert.deepEqual((await repo.text('diff-tree','--root','-r','--no-commit-id','--name-only',saved.last)).split('\n'),names);
      assert.equal(await repo.text('rev-list','--count',repo.head?repo.head+'..HEAD':'HEAD'),'1');
      if(local) assert.equal(await repo.text('diff','--cached','--name-only'),'other');
      assert.ok((await versions(request)).error);
    } finally { if(!local) for(const name of names) files.delete(root+'/sub/'+name); }
  }
  assert.equal(writes,before);
});

test('子项目复用父仓库，确认后的改写和已有暂存均不会进入新提交', {timeout:30000}, async()=>{
  const parent=path.join(home,'已有项目'), folder=path.join(parent,'子项目');
  await mkdir(folder,{recursive:true});
  const repo=await openStore(parent,true);
  const store=await openStore(folder,true);
  const file='测试.md', name=path.join(folder,file);
  const data=Buffer.from('# 测试\n');
  await writeFile(name,'与核对时不同');
  await assert.rejects(store.save(file,data,'旧稿'),/文件已变化/);
  assert.equal((await openStore(folder)).head,'');
  await writeFile(name,data);
  const id=await store.save(file,data,'项目初稿');
  assert.equal((await openStore(parent)).head,id);
  assert.equal(await repo.text('ls-tree','-r','--name-only','HEAD'),'子项目/'+file);
  await writeFile(name,'新内容\n');
  await store.git(['add','--',file]);
  await assert.rejects((await openStore(folder)).save(file,Buffer.from('新内容\n'),'新稿'),/已有暂存/);
  assert.equal((await openStore(folder)).head,id);
  assert.equal(await repo.text('diff','--cached','--name-only'),'子项目/'+file);
});

test('SSH 版本库只在本机，实时查看新增、修改、删除和断线，零远端写入', {timeout:60000},async()=>{
  await trust(serverKey.public);
  const name='sub/git.txt', full=root+'/'+name, source={target,relative:name};
  const before=writes;
  files.set(full,Buffer.from('alpha\n'));
  assert.equal(await versions({action:'init',target}),null);
  const repo=await openStore(target);
  assert.ok(repo.cwd.startsWith(home));
  assert.equal(await repo.text('rev-parse','--is-bare-repository'),'true');
  const first=await versions({...source,action:'compare'});
  assert.ok(first.patch?.includes('+alpha'),JSON.stringify(first));
  const saved=await versions({...source,action:'save',version:first.version,last:first.last,message:'基准'});
  assert.ok(saved.last,JSON.stringify(saved));
  assert.ok(!(await changes(target)).files.some(f=>f.relative===name));
  files.set(full,Buffer.from('beta\n'));
  const list=await changes(target);
  assert.ok(list.files?.some(f=>f.relative===name&&f.status==='M'),JSON.stringify(list));
  const diff=await gitTool.execute({command:'git diff -- sub/git.txt'},context);
  assert.ok(diff.data.stdout?.includes('-alpha')&&diff.data.stdout?.includes('+beta'),JSON.stringify(diff));
  files.set(full,Buffer.alloc(1024*1024+1));
  const incomplete=await changes(target);
  assert.match(incomplete.notice,/仅显示已核对/);
  assert.equal(incomplete.files.some(f=>f.status==='D'),false);
  files.delete(full);
  assert.ok((await changes(target)).files.some(f=>f.relative===name&&f.status==='D'));
  const del=await versions({...source,action:'compare'});
  assert.ok(del.patch?.includes('-alpha'),JSON.stringify(del));
  const removed=await versions({...source,action:'save',last:del.last,version:del.version,message:'移除'});
  assert.ok(removed.last,JSON.stringify(removed));
  assert.ok((await changes({...target,directory:'/not-available'})).error);
  assert.equal(writes,before);
  assert.ok(![...files.keys()].some(n=>n.includes('/.git/')));
});

test('本机和 SSH 已打开项目目录被外部移走、同名文件占用、恢复、失联',async()=>{
  await trust(serverKey.public);
  const local=path.join(home,'可移走的目录'), moved=local+'-已改名';
  const {rename}=await import('node:fs/promises');
  await mkdir(local);
  assert.equal(await checkRoot(local),null);
  await rename(local,moved);
  assert.match((await checkRoot(local)).error,/本机项目目录不存在/);
  await writeFile(local,'占用路径');
  assert.match((await checkRoot(local)).error,/本机项目目录不存在/);
  await rm(local);
  await rename(moved,local);
  assert.equal(await checkRoot(local),null);
  assert.equal(await checkRoot(target),null);
  dirs.delete(root);
  try {
    assert.match((await checkRoot(target)).error,/远端项目目录不存在/);
    assert.equal(dirs.has(root),false);
    assert.ok((await modify({target,relative:'',directory:true,action:'newFile',name:'不会写入.txt'})).error);
    assert.equal(files.has(root+'/不会写入.txt'),false);
  } finally { dirs.add(root); }
  assert.equal(await checkRoot(target),null);
  const offline=await checkRoot({...target,port:1});
  assert.ok(offline?.error && !offline.error.includes('不存在'));
});

test('放弃更改只删除选中的未跟踪文件，确认后发生变化时停止整批操作', async()=>{
  const parent=await mkdtemp(path.join(await (await import('node:fs/promises')).realpath(home),'discard-'));
  const repo=await openStore(parent,true);
  const folder=path.join(parent,'子目录');
  await mkdir(folder);
  const fresh='-新 文件.txt';
  const kept='保留.txt';
  const tracked='已暂存.txt';
  const file=name=>path.join(folder,name);
  await writeFile(file(tracked),'staged');
  await repo.git(['add','--','子目录/'+tracked]);
  await writeFile(file(tracked),'edited');
  await writeFile(file(kept),'keep');
  await writeFile(file(fresh),'new');
  const git=req=>mod.exports.projectGit({target:folder,folder:'',...req});
  const expected=await git({action:'status'});
  const req={action:'restore',expected,paths:[tracked,fresh]};
  const trashed=[];
  globalThis.testTrash=async item=>{
    assert.equal(item,file(fresh));
    trashed.push(item);
    await (await import('node:fs/promises')).rename(item,path.join(parent,'trash'));
  };
  try {
    const preview=await git(req);
    assert.deepEqual(preview.untracked,[fresh]);
    assert.equal(trashed.length,0);
    await writeFile(file(fresh),'updated');
    assert.ok((await git({...req,restoreVersion:preview.restoreVersion})).error);
    assert.equal(trashed.length,0);
    assert.equal(await readFile(file(tracked),'utf8'),'edited');
    const {restoreVersion}=await git(req);
    assert.deepEqual(await git({...req,restoreVersion}),{done:true});
    assert.deepEqual(trashed,[file(fresh)]);
    assert.equal(await readFile(file(tracked),'utf8'),'staged');
    assert.equal(await readFile(file(kept),'utf8'),'keep');
    assert.equal(await readFile(path.join(parent,'trash'),'utf8'),'updated');
  } finally { delete globalThis.testTrash; }
});

test('项目树本机和 SSH 逐层新建、重名保护、重命名、删除和边界', {timeout:60000},async()=>{
  await trust(serverKey.public);
  const local=path.join(await (await import('node:fs/promises')).realpath(home),'本机目录');
  await mkdir(local);
  const trashed=[];
  globalThis.testTrash=async file=>{
    assert.ok(file.startsWith(local+path.sep));
    trashed.push(file);
    await (await import('node:fs/promises')).rename(file,path.join(home,'trash-'+trashed.length));
  };
  try {
    for (const location of [local,target]) {
      const run=(action,relative,directory,name)=>modify({target:location,action,relative,directory,name});
      const check=async(...args)=>assert.deepEqual(await run(...args),{ok:true});
      const read=async relative=>list(typeof location==='string'
        ? {kind:'local',path:path.join(local,relative)} : {kind:'ssh',target,relative});
      for (const name of ['','..','../x','a/b','.git','a\\b']) assert.ok((await run('newFile','',true,name)).error);
      assert.ok((await run('delete','',true)).error);
      assert.ok((await run('delete','../x',true)).error);
      await check('newFolder','',true,'临时 01');
      await check('newFile','临时 01',true,'a.txt');
      await check('newFile','临时 01',true,'b.txt');
      assert.ok((await run('newFile','临时 01',true,'a.txt')).error);
      assert.ok((await run('rename','临时 01/a.txt',false,'b.txt')).error);
      assert.ok((await run('delete','临时 01/a.txt',true)).error);
      await check('rename','临时 01/a.txt',false,'文档.md');
      await check('rename','临时 01',true,'临时目录');
      assert.deepEqual((await read('临时目录')).entries.map(e=>e.name).sort(),['b.txt','文档.md']);
      await check('delete','临时目录/b.txt',false);
      await check('newFolder','临时目录',true,'子目录');
      await check('newFile','临时目录/子目录',true,'sub.txt');
      await check('delete','临时目录',true);
      assert.ok(!(await read('')).entries.some(e=>e.name.startsWith('临时')));
    }
    assert.equal(trashed.length,2);
    assert.ok(![...files.keys()].some(k=>k.startsWith(root+'/临时')));
  } finally { delete globalThis.testTrash; }
});
