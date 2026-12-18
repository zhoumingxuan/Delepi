(() => {
const date = (i=0) => new Date(Date.now()-i*86400000).toISOString()
const list = ['排查 Linux 构建报错','项目周报格式调整','检查数据导入逻辑','项目周报格式调整','比较两版合同差异','梳理项目目录','汇总本月销售数据'].map((title,i)=>({id:'c'+i,title,createdAt:date(i),updatedAt:date(i),isRunning:i===2}))
list.push({id:'old',title:'旧版会话',createdAt:'',isRunning:false})
const now = date()
const records = {}
const handlers = {}
const listeners = new Proxy({}, {get:(_,key)=>data=>handlers[key]?.forEach(fn=>fn(data))})
window.streamUpdate=()=>{
  listeners['chat:assistant-started']({conversationId:'c6',message:msg('last','assistant','正在汇总')})
  for (let i=0;i<30;i++) listeners['chat:chunk']({conversationId:'c6',delta:'进度'+i+' '})
}
const events = window.calls = []
const msg = (id,role,content,fields={})=>({id,role,content,createdAt:now,status:'success',...fields})
const tool = (callId,name,result,params={},rest={})=>msg('t'+callId,'tool','',{toolCall:{callId,name,arguments:JSON.stringify(params),result:typeof result==='string'?result:JSON.stringify(result),status:'success',...rest}})
const file = (name,key=name) => ({name,id:key,storageKey:'old/'+key,size:20549,contentType:'application/octet-stream'})
const delegate = (id,text)=>tool(id,'delegate_executor',{current_task_execution_result:{
  success:true,message:'处理完成',durationSeconds:72,data:{result:{权威简报内容:text}}
}},{task_name:'检查格式与标题层级',member_nickname:'小林'},{startedAt:date(1),finishedAt:now})
const base = [
 msg('u','user','检查这两份文档的格式，整理出修改建议。',{attachments:[file('项目周报.docx','first.docx'),file('项目周报.docx','second.docx')]}),
 delegate('a','第一份结果\n\n[修订版](/home/dev/report%20v2.docx)'),
 msg('m','assistant','## 检查结果\n\n已完成标题和正文的格式检查。\n\n[修订版周报](/home/dev/report%20v2.docx)\n\n~~~bash\nls -l /home/dev\n~~~\n\n|标题|检查项|\n|---|---|\n|第一章|通过|')
]
const memory = {id:7,type:'财务核对规则',title:'金额确认',content:'数据按月核对',created_at:now,applicable_scenes:'结账',related_memories:[]}
const data = {
 c0:base,
 c1:[delegate('b','报告甲'),delegate('c','报告乙'),tool('archive','delegate_executor','旧任务输出',{taskname:'旧版任务'}),tool('no-title','delegate_executor','')],
 c2:[msg('u2','user','请检查两个模块')],
 c3:[msg('ud','user','材料',{attachments:['原稿.docx','预览.pdf','test.py','video.webm'].map(n=>file(n))}),msg('d','assistant','~~~diff\n@@ -1 +1 @@\n-before\n+after\n~~~\n\n~~~txt\n[错误路径](/not-real.docx)\n~~~')],
 c4:[tool('q','query_memories',{success:true,data:{记忆数量:1,记忆列表:[{记忆ID:7,记忆标题:'金额确认',记忆内容:'数据按月核对'}]}}),
     tool('r','record_memories',{success:true,data:{count:1,memories:[memory]}}),
     tool('d','delete_memories',{success:true,data:{deleted_count:0,missing_ids:[38]}})],
 c5:[],old:[msg('l','user','历史内容仍在')]
}
const profiles = ['通用方案','日常办公'].map((name,i)=>({id:String(i+1),name,mainModelBaseUrl:'https://example.invalid',mainModelApiKey:'demo',mainModelName:'model'+i,executorModelName:'worker'+i,mainModelMultimodal:false,mainThinkingLevel:'',executorThinkingLevel:'',executorContextCompressionThreshold:'',visionLlmBaseUrl:'',visionLlmApiKey:'',visionLlmModel:''}))
let active='1', created=0, binding={old:'',c0:'1'}
const profileList = p=>({profiles,activeProfileId:active,conversationBoundProfileId:p?.conversationId ? (binding[p.conversationId]??'1') : ''})
const member = {rowId:1,nickname:'小林',roleType:1,roleLabel:'执行者',profession:'审校员',duty:'校对文档',enabled:true,isMultiTaskParallel:true,skillTags:['核对金额']}
let memories=[memory]
window.testSignal=(id,status='running',name='模块'+id,timing={})=>{
  const createdAt=timing.createdAt??records[id]?.createdAt??date()
  const finishedAt=status==='running'?undefined:timing.finishedAt??date()
  const r=records[id]={found:true,taskName:name,status,createdAt,finishedAt,entries:[{kind:'tool',seq:1,callId:'read'+id,name:'read_file',displayName:'读取文件',status:'completed',argsPreview:'{}',resultPreview:'文件已读取',startedAt:date(),finishedAt:date()}],latestSeq:(records[id]?.latestSeq??0)+1,reset:true}
  window.signal({conversationId:'c2',delegateCallId:id,latestSeq:r.latestSeq,status:r.status})
}
window.electronAPI={
 screenLock:{
  request:async input=>{
   const enabled=()=>sessionStorage.hasOwnProperty('passcode')
   const state=()=>({enabled:enabled(),locked:sessionStorage.locked==='1'})
   if(input.action==='configure'){
    if(enabled() && sessionStorage.passcode!==input.current)return {error:'原口令不正确'}
    if(input.next===null) sessionStorage.removeItem('passcode')
    else sessionStorage.passcode=input.next
   }
   if(input.action==='unlock'){
    if(sessionStorage.passcode!==input.password)return {error:'口令不正确，请重试'}
    sessionStorage.removeItem('locked')
   }
   return state()
  },
  onChange:listener=>{
   window.lockForTest=()=>{
    if(sessionStorage.passcode){ sessionStorage.locked='1'; listener({enabled:true,locked:true}) }
   }
   return ()=>{delete window.lockForTest}
  },
 },
 ssh:{check: async target=>{
   events.push({ssh: structuredClone(target)})
   if(window.pauseSsh) return new Promise(resolve=>{window.finishSsh=resolve})
   return window.sshResult || 'connected'
 }},
 projectFiles:{
  saveAs:async file=>{events.push({saveAs:structuredClone(file)});return window.saveAsResult??null},
  checkRoot:async target=>{
    events.push({rootCheck:structuredClone(target)})
    return window.rootProblem?{error:window.rootProblem}:null
  },
  changes:async target=>{
    events.push({changes:target})
    return {last:'abcd001',files:[{relative:'预算.json',status:'M'},{relative:'资料/说明.md',status:'A'},{relative:'旧版.txt',status:'D'}]}
  },
  versions:async request=>{
    events.push({versions:request})
    if(request.action==='init')return null
    const file=request.relative
    const history=[{id:'abcd001',time:Date.now(),message:'核对金额'},{id:'abcd000',time:Date.now()-3600000,message:'初稿'}]
    const view={history,ref:request.ref||history[0].id,version:'v1',last:'abcd001',changed:true}
    if(request.action==='save'||request.action==='saveBatch')return {...view,changed:false,notice:'已提交至本机仓库'}
    if(file.endsWith('.docx'))return {...view,notice:'已修改Word 文档，暂不支持内容对比'}
    return {...view,patch:'--- a/'+file+'\n+++ b/'+file+'\n@@ -1,1 +1,1 @@\n-'+(request.ref?'初稿':'上次内容')+'\n+'+file+' 当前内容\n'}
  },
  readText:async file=>{
    events.push({readText:structuredClone(file)})
    const path=file.relative||file.path
    if(window.failRead)return {error:'无法打开文件'}
    const ext=path.split('.').pop()
    const text=window.edited?.[path]?.text??({
       tsx:'import { useState } from "react";\n\ntype Props = { title: string; amount: number };\n\nexport function Budget({ title, amount }: Props) {\n  const [visible, setVisible] = useState(true);\n  const toggle = () => setVisible(value => !value);\n\n  return (\n    <section>\n      <h2>{title}</h2>\n      <button onClick={toggle}>查看明细</button>\n      {visible && <strong>{amount.toFixed(2)}</strong>}\n    </section>\n  );\n}\n',
       sql:'SELECT id FROM reports WHERE id = 3;',md:'# 本月计划',cpp:'int main() { return 0; }',cs:'public class Hello {}',
       java:'public class Hello {}',py:'def hello():\n    return True',go:'package main\nfunc main() {}',
       js:'const x = true;',mjs:'export const x = true;',cjs:'const x = true;',ts:'const x: boolean = true;',
       jsx:'const item = <div>Hello</div>;',vue:'<template><h1>Hi</h1></template>',json:'{"amount": 123.45}',
       xml:'<invoice id="1" />',html:'<html><h1>标题</h1></html>'
    })[ext]??'季度报告'
    return {text,version:window.edited?.[path]?.version??'initial',readOnly:window.readOnly?'只读文件':undefined}
  },
  saveText:async (file,draft)=>{
    events.push({savedText:{file:structuredClone(file),draft}})
    if(window.conflict)return {error:'原文件已更改，未覆盖。请先保留自己的修改，再重新打开。'}
    if(window.delaySave) await new Promise(resolve=>window.completeSave=resolve)
    const version='v'+events.length
    ;(window.edited??={})[file.relative||file.path]={text:draft.text,version}
    return {version}
  },
  preview:async file=>{
    const key=file.relative.endsWith('xlsx')?'月报.xlsx':'原稿.docx'
    return {data:Uint8Array.from(atob(window.blobs[key]),x=>x.charCodeAt(0)).buffer}
  },
  createCopy:async file=>{
    events.push({officeCopy:file.relative})
    return {id:'copy',path:'/home/test/'+file.relative.split('/').pop()}
  },
  saveCopy:async id=>{events.push({saveCopy:id});return {version:'next'}},
  list:async file=>{
   if(file.kind==='local'){
     events.push({localFolder:file.path})
     return {directory:file.path,entries:['预算.json','季度报告.docx','月报.xlsx'].map(name=>({name,type:'file'}))}
   }
   const {target,relative}=file
   events.push({directory:{target:structuredClone(target),relative}})
   if(window.holdDirectory) return new Promise(resolve=>{window.finishDirectory=resolve})
   const rows={
     '':['docs/','src/','tests/','assets/','示例/','README.md','package.json','tsconfig.json','.gitignore'],
     'src':['components/','hooks/','App.tsx','index.ts','settings.json'],
     'src/components':['ChatPanel.tsx','Editor.tsx','TreeView.tsx'],
     'docs':['使用说明.docx','版本记录.md','项目计划.xlsx','界面草图.png','项目需求和验收结果的超长文件名测试无需展开或横向滚动.pdf'],
     '示例':['sql','js','mjs','cjs','ts','md','cpp','cs','java','py','go','vue','jsx','tsx','json','xml','html','txt'].map(ext=>'sample.'+ext),
     'tests':Array.from({length:92},(_,i)=>'case-'+(i+1)+'.ts'),
   }
   if(relative==='assets' && !window.allowAssets) return {error:'无法读取目录，请检查路径或权限'}
   return {directory:target.directory+(relative?'/'+relative:''),
     entries:(rows[relative]||[]).map(n=>({name:n.replace(/\/$/,''),type:n.endsWith('/')?'directory':'file'}))}
 }},
 dialog:{showOpenDialog:async ({properties})=>({canceled:false,filePaths:[properties.includes('openDirectory')?'/home/test/project':'/home/test/demo.md']})},
 on:(key,fn)=>{const subs=handlers[key]??=new Set();subs.add(fn);return ()=>subs.delete(fn)},
 conversations:{
  getRestoreConversationId:async()=>null,list:async()=>structuredClone(list), createPrecheck:async()=>({needsProfileSelection:false,profiles}),
  create:async()=>{const item={id:'z'+(++created),title:'新对话',createdAt:now};list.unshift(item);return item},
  getMessages:async id=>{events.push({load:id});return id==='c6'?Array.from({length:10000},(_,i)=>msg('long'+i,'user','历史消息-'+i+'-正文')):data[id]??[]},
  rename:async p=>({...list.find(c=>c.id===p.id),title:p.title}),delete:async id=>events.push({deleted:id})},
 config:{
  get:async()=>({...profiles[0],visionEnabled:true,modelProfiles:profiles,activeProfileId:active}),
  listProfiles:async p=>structuredClone(profileList(p)),
  switchProfile:async p=>{events.push({switch:p});if(window.failSwitch)throw Error('fail')
    if(p.conversationId)binding[p.conversationId]=p.id;else active=p.id
    return {activeProfileId:active,conversationProfileId:p.id,profileName:profiles.find(x=>x.id===p.id).name}},
  getConversationReadiness:async p=>{const id=p?.conversationId?binding[p.conversationId]??'1':active;const profile=profiles.find(x=>x.id===id)
    return {profileResolved:!!profile,profileName:profile?.name||'',profilesAvailable:profiles.length,missing:profile?[]:['baseUrl']}},
  save:async p=>{events.push({save:p});if(window.failSave)throw Error('fail')
    if(p.profileId)profiles.find(x=>x.id===p.profileId)[p.key]=p.value},
  saveProfile:async p=>{profiles.push({id:'3',name:p.name});return profileList()},
  deleteProfile:async p=>{profiles.splice(profiles.findIndex(x=>x.id===p.id),1);if(active===p.id)active='';return profileList()}
 },
 roles:async()=>({roles:[{id:1,name:'执行者',members:[member.nickname],builtin:true,toolCount:0}],selected:1,tools:[]}),
 team:{list:async()=>({members:[member]}),listSkillTags:async()=>({tags:['核对金额']}),listMemberSkills:async()=>({skills:[]}),
   update:async p=>{events.push({member:p});Object.assign(member,p);return {member}}},
 executor:{onRecordSignal:fn=>{window.signal=fn;return ()=>{}},getTaskRecord:async p=>records[p.delegateCallId],
   sendTaskMessage:async p=>{events.push({note:p});return {accepted:true}},stopTask:async p=>{events.push({stop:p});return {stopped:true}}},
 file:{open:async target=>{events.push({open:target});if(target.endsWith('second.docx'))throw Error('missing')},
   read:async p=>{const b=window.blobs[p.storageKey.split('/').pop()];return {data:Uint8Array.from(atob(b),x=>x.charCodeAt(0)).buffer,contentType:p.storageKey.endsWith('.webm')?'video/webm':'application/octet-stream'}},
   upload:async f=>({file:{...f,id:'u1',storageKey:'folder/'+f.name}}),delete:async()=>{}},
 chat:{send:async p=>events.push({send:p}),abort:async id=>events.push({abort:id})}
}
window.streamThought=(conversationId,thinking,content='正文内容')=>listeners['chat:assistant-started']({
  conversationId,message:msg('working','assistant',content,{thinking})
})
window.electronAPI.update={
  getState:async()=>({phase:'idle'}),
  onStateChanged:fn=>window.electronAPI.on('update:state-changed',fn)
}
window.emitUpdate=state=>listeners['update:state-changed'](state)
window.emitChatError=(conversationId,error)=>listeners['chat:error']({conversationId,error})
if(sessionStorage.getItem('holdRestore')){
  window.electronAPI.conversations.getRestoreConversationId=()=>new Promise(resolve=>{
    window.restoreOld=()=>resolve('c0')
  })
}
if(sessionStorage.getItem('emptyHistory')) list.length=0
window.setRunning=(id,isRunning,updatedAt)=>{
  const conversation=list.find(c=>c.id===id)
  Object.assign(conversation,{isRunning},updatedAt?{updatedAt}:{})
  listeners['conv:updated']({conversation:structuredClone(conversation)})
}
window.finishRun=conversationId=>listeners['chat:done']({conversationId})
window.testData=data

window.electronAPI.memory={
 list:async p=>{events.push({memoryList:p});const rows=memories.filter(m=>(!p?.type||m.type===p.type)&&(!p?.keyword||m.title.includes(p.keyword)));return {ok:true,records:rows,total:rows.length}},
 record:async p=>{events.push({memoryRecord:p});const m={...memory,...p.memories[0],id:9};memories.unshift(m);return {ok:true,records:[m]}}
}
})()
