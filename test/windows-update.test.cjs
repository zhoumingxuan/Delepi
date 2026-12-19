'use strict';
// Mock files only. Does not invoke electron-builder, NSIS or an installed Delepi.
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {diffFiles,inventory}=require('../scripts/package-windows.cjs');
const {sourceFor,inside,prepare,commit,restore,extract}=require('../scripts/windows/worker.cjs');
const {zipSync}=require('fflate');
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const put=(file,data)=>{ fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data); };
function fixture(t) {
  const parent=__dirname;
  const dir=fs.mkdtempSync(path.join(parent,'.windows-update-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync(dir)),fs.realpathSync(parent));
    assert.match(path.basename(dir),/^\.windows-update-[a-zA-Z0-9_-]+$/);
    fs.rmSync(dir,{recursive:true});
  });
  const root=path.join(dir,'app'),work=path.join(dir,'stage');
  put(path.join(root,'resources/delepi-build.json'),JSON.stringify({id:'src',version:'1.0.2',channel:'internet'}));
  put(path.join(root,'first'),'old');
  put(path.join(root,'remove'),'owned');
  put(path.join(root,'resources/python/py.exe'),'stable');
  put(path.join(root,'resources/python/extra'),'user package');
  put(path.join(root,'resources/git/cmd/git.exe'),'git');
  put(path.join(work,'new/first'),'new');
  const source={id:'src',version:'1.0.2',changed:['first'],removed:['remove'],deleteHashes:{remove:sha('owned')}};
  const plan={channel:'internet',files:{first:sha('new')},plans:[source],
    components:{python:{files:{'py.exe':sha('stable')}},git:{files:{'cmd/git.exe':sha('git')}}}};
  return {dir,root,work,source,plan};
}
test('three independent starting releases produce one cumulative payload',()=>{
  let count=0;
  const values=[null,'a','b'];
  const files=v=>v?{file:v}:{};
  for(const a of values) for(const b of values) for(const c of values) for(const x of values) {
    const src=[a,b,c].map(k=>({files:files(k)}));
    const {plans,payload}=diffFiles(src,files(x));
    assert.ok(payload.length<=1);
    plans.forEach(({changed,removed},i)=>{
      const result={...src[i].files};
      for(const name of changed) result[name]=files(x)[name];
      for(const name of removed) delete result[name];
      assert.deepEqual(result,files(x)); count++;
    });
  }
  assert.equal(count,243);
});
test('untouched Python, Git, and user extensions survive application update',async t=>{
  const {root,work,dir,plan,source}=fixture(t);
  const old=fs.statSync(path.join(root,'resources/git/cmd/git.exe'));
  assert.equal(sourceFor(root,plan,'1.0.2'),source);
  assert.throws(()=>sourceFor(root,{...plan,channel:'intranet'},'1.0.2'));
  assert.deepEqual(Object.keys(inventory(root,new Set(['resources/python','resources/git']))).sort(),
    ['first','remove','resources/delepi-build.json']);
  const ops=await prepare(root,work,dir,plan,source);
  assert.equal(ops.length,2);
  await commit(root,work,ops);
  assert.equal(fs.readFileSync(path.join(root,'first'),'utf8'),'new');
  assert.equal(fs.existsSync(path.join(root,'remove')),false);
  assert.equal(fs.statSync(path.join(root,'resources/git/cmd/git.exe')).ino,old.ino);
  assert.equal(fs.readFileSync(path.join(root,'resources/python/extra'),'utf8'),'user package');
});
test('only missing Git is repaired, mismatched archive is never installed',async t=>{
  const {root,work,dir,plan,source}=fixture(t);
  const git=path.join(root,'resources/git/cmd/git.exe');
  fs.unlinkSync(git);
  const bytes=zipSync({'cmd/git.exe':Buffer.from('git')});
  Object.assign(plan.components.git,{fileName:'git.zip',size:bytes.length,sha256:sha(bytes)});
  put(path.join(dir,'git.zip'),'wrong');
  await assert.rejects(prepare(root,work,dir,plan,source));
  put(path.join(dir,'git.zip'),bytes);
  const ops=await prepare(root,work,dir,plan,source);
  assert.equal(ops.length,3);
  await commit(root,work,ops);
  assert.equal(fs.readFileSync(git,'utf8'),'git');
});
test('mid-commit error restores both deleted and replaced files',async t=>{
  const {root,work,dir,plan,source}=fixture(t);
  const ops=await prepare(root,work,dir,plan,source);
  ops.push({file:'last',replace:true,existed:false});
  await assert.rejects(commit(root,work,ops));
  restore(root,work);
  assert.equal(fs.readFileSync(path.join(root,'first'),'utf8'),'old');
  assert.equal(fs.readFileSync(path.join(root,'remove'),'utf8'),'owned');
});
test('installer requests only the missing component and pins the target release',async t=>{
  const {root,work,dir,plan,source}=fixture(t);
  const git=path.join(root,'resources/git/cmd/git.exe');
  fs.unlinkSync(git);
  const bytes=zipSync({'cmd/git.exe':Buffer.from('git')});
  const id=sha(bytes);
  Object.assign(plan.components.git,{fileName:'git.zip',size:bytes.length,sha256:id});
  plan.version='1.0.3';
  const request=t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.pathname,'/custom/download');
    assert.equal(url.searchParams.get('artifactId'),id);
    assert.equal(url.searchParams.get('version'),'1.0.3');
    assert.equal(options.headers['X-Delepi-Update-Key'],'test-only');
    assert.equal(options.redirect,'error');
    return new Response(bytes,{headers:{'content-length':String(bytes.length)}});
  });
  const ops=await prepare(root,work,dir,plan,source,{baseUrl:'https://example.invalid/custom',accessKey:'test-only'});
  assert.equal(request.mock.callCount(),1);
  assert.equal(fs.existsSync(git),false);
  await commit(root,work,ops);
  assert.equal(fs.readFileSync(git,'utf8'),'git');
});
test('legacy migration rejects a different release origin',async t=>{
  const {root,work,dir,plan,source}=fixture(t);
  fs.unlinkSync(path.join(root,'resources/delepi-build.json'));
  put(path.join(root,'resources/app.asar'),'fixture with https://example.invalid/api');
  source.id='legacy';
  source.version='1.0.1';
  plan.updateOrigin='https://invalid.invalid/api';
  assert.equal(sourceFor(root,plan,'1.0.1'),source);
  await assert.rejects(prepare(root,work,dir,plan,source),/更新来源/);
  plan.updateOrigin='https://example.invalid/api';
  assert.equal((await prepare(root,work,dir,plan,source)).length,2);
});
test('modified obsolete file and zip traversal stop before commit',async t=>{
  const {root,work,dir,plan,source}=fixture(t);
  put(path.join(root,'remove'),'mine');
  await assert.rejects(prepare(root,work,dir,plan,source));
  for (const name of ['../test','/abs','a\\..\\b','C:/other']) assert.throws(()=>inside(root,name));
  const file=path.join(dir,'bad.zip');
  put(file,zipSync({'../escaped':Buffer.from('bad')}));
  await assert.rejects(extract(file,work,{}));
  assert.equal(fs.existsSync(path.join(dir,'escaped')),false);
});
