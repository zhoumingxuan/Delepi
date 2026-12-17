// node --test scripts/verify-project-ssh.mjs
// 临时主目录 + 一次性密钥 + 内存文件系统。只监听回环地址，不启动 shell 或 Python。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ssh2 from 'ssh2';

const home = await mkdtemp(path.join(tmpdir(), 'delepi-sftp-'));
const { outputFiles } = await build({
  stdin: { resolveDir: fileURLToPath(new URL('../src/main/tools/', import.meta.url)),
    contents: `
      export {checkProjectSsh} from '../modules/ssh/client';
      export {fsList} from './fs-list';
      export {fsStat} from './fs-stat';
      export {fsSearch} from './fs-search';
      export {fsAppendText} from './fs-append-text';
      export {readFileTool} from './read-file';
    ` },
  bundle:true, platform:'node', format:'cjs', external:['ssh2'], write:false,
  define: { 'process.env.SSH_AUTH_SOCK': '""', 'process.platform': '"linux"' },
  plugins:[{name:'isolate-home', setup(b) {
    b.onResolve({filter:/^electron$/}, () => ({path:'electron', namespace:'fixture'}));
    b.onLoad({filter:/^electron$/,namespace:'fixture'}, () => ({contents:'export const app = {getPath: () => process.cwd()}'}));
    b.onResolve({filter:/^node:os$/}, () => ({path:'os', namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'}, () => ({contents:'export const homedir = () => '+JSON.stringify(home)}));
  }}],
});
const mod = {exports:{}};
new Function('module','require',outputFiles[0].text)(mod, createRequire(import.meta.url));
const {checkProjectSsh,fsList,fsStat,fsSearch,fsAppendText,readFileTool} = mod.exports;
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
let onRead, beforeAppend;
const target = { host:'127.0.0.1', username:'dev', port:0, directory:'~/项目 A' };
const context = {executionTarget:{kind:'ssh',projectId:'project',ssh:target}};
const attrs = name => ({
  size:files.get(name)?.length ?? 0, mode:dirs.has(name) ? 0o40755 : 0o100644,
  mtime:1700000000, atime:1700000000, uid:1001, gid:1002,
});
const entry = name => ({filename:name, longname:name, attrs:attrs(name)});
function serve(sftp, client) {
  const handles = new Map();
  const sendStat = (id,name) => dirs.has(name) || files.has(name) ?
    sftp.attrs(id,attrs(name)) : sftp.status(id,C.NO_SUCH_FILE);
  sftp.on('REALPATH',(id,name) => sftp.name(id,[entry(name==='.' ? '/home/dev' : name)]));
  sftp.on('STAT',sendStat).on('LSTAT',sendStat);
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
    if(!files.has(name)) return sftp.status(id,C.NO_SUCH_FILE);
    assert.equal(flags & (M.CREAT|M.TRUNC),0);
    if(flags & M.WRITE) beforeAppend?.(name);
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
    assert.equal(flags,M.WRITE|M.APPEND);
    assert.equal(offset,files.get(name).length);
    files.set(name, Buffer.concat([files.get(name),buf]));
    writes++;
    sftp.status(id,C.OK);
  });
  sftp.on('CLOSE',(id,h)=>{handles.delete(h.toString());sftp.status(id,C.OK);});
}
const server = new Server({hostKeys:[serverKey.private]}, client => {
  client.on('error',()=>{});
  client.on('authentication',ctx=>{
    if(ctx.method==='publickey' && ['dev','nosftp'].includes(ctx.username) &&
        ctx.key.data.equals(publicKey.getPublicSSH()) &&
        (!ctx.signature || publicKey.verify(ctx.blob,ctx.signature)===true)) {
      client.user=ctx.username;
      return ctx.accept();
    }
    ctx.reject(['publickey']);
  });
  client.on('ready',()=>{logins++;});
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
});
after(async()=>{
  server.close();
  await rm(home,{recursive:true,force:true});
});

test('无效目标、未知主机和变更的密钥不进入登录', async()=>{
  for(const fields of [{host:'bad@host'},{host:'host:22'},{port:0},{port:65536},{username:''},{directory:'C:/work'}])
    assert.equal(await checkProjectSsh({...target,...fields}),'invalid');
  assert.equal(await checkProjectSsh(target),'unknown');
  await trust(utils.generateKeyPairSync('ed25519').public);
  assert.equal(await checkProjectSsh(target),'changed');
  assert.equal(logins,0);
});

test('指定端口、散列主机名、账号及目录验证，共用一个连接', async()=>{
  await trust(serverKey.public,true);
  assert.equal(await checkProjectSsh({...target,username:'denied'}),'auth');
  assert.equal(await checkProjectSsh({...target,username:'nosftp'}),'sftp');
  assert.equal(await checkProjectSsh({...target,directory:'/missing'}),'directory');
  const count=logins;
  assert.equal(await checkProjectSsh(target),'connected');
  assert.equal(logins,count+1);
});

test('远端目录、详情与搜索共用 POSIX 路径，递归搜索只连接一次', async()=>{
  await trust(serverKey.public);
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
