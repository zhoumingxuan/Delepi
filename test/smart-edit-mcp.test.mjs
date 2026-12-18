import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { loadModules } from './smart-edit-loader.mjs';

const electron = { app:{isPackaged:false,getPath:()=>process.cwd()},
  safeStorage:{ isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString() } };
const { connectMcp, parseMcpConfig, createSmartEditService } = loadModules(
  "export * from './src/main/modules/smart-edit/mcp';export * from './src/main/modules/smart-edit/service'", {electron});
const tool={name:'lookup',description:'查找合成产品的核准单价',inputSchema:{
  type:'object',properties:{sku:{type:'string'},region:{type:'object',properties:{code:{type:'string'}}}},required:['sku']}};
const legacy=`
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(id===undefined) return;
 let result;
 if(method==='initialize')result={protocolVersion:'2025-11-25',serverInfo:{name:'prices',version:'1.0'},capabilities:{tools:{}}};
 if(method==='tools/list')result=params.cursor?{tools:[{...(${JSON.stringify(tool)}),name:'find.by.code'}]}:{tools:[${JSON.stringify(tool)}],nextCursor:'two'};
 if(method==='tools/call')result={content:[{type:'text',text:process.env.SAMPLE+' '+params.name+' '+params.arguments.sku}]};
 console.log(JSON.stringify({jsonrpc:'2.0',id,...(result?{result}:{error:{code:-32601,message:'Method not found'}})}));
});`;
const local={command:process.execPath,args:['-e',legacy],env:{SAMPLE:'local'}};
const config=mcpServers=>JSON.stringify({mcpServers});
async function host(t, chat) {
  const calls=[];
  const server=createServer(async (req,res)=>{
    if(req.method!=='POST')return res.writeHead(405).end();
    let data='';
    for await(const part of req)data+=part;
    const body=JSON.parse(data);
    if(body.delepi_protocol_probe)return res.writeHead(400).end();
    if(req.url.endsWith('/chat/completions')){
      const delta=chat(body);
      res.writeHead(200,{'content-type':'text/event-stream'});
      const choices=[{index:0,delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}];
      return res.end('data: '+JSON.stringify({choices})+'\n\ndata: [DONE]\n\n');
    }
    const {id,method,params}=body;
    calls.push({method,params,auth:req.headers['x-fixture']});
    if(id===undefined)return res.writeHead(202).end();
    let result;
    if(method==='server/discover')result={supportedVersions:['2026-07-28'],capabilities:{tools:{}},ttlMs:1000,cacheScope:'private'};
    if(method==='tools/list')result={resultType:'complete',tools:[tool],ttlMs:1000,cacheScope:'private'};
    if(method==='tools/call')result={resultType:'complete',content:[{type:'text',text:'19.50'}],structuredContent:{unit:19.5},isError:false};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,...(result?{result}:{error:{code:-32601,message:'unknown method'}})}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const base='http://127.0.0.1:'+server.address().port;
  return {calls,baseUrl:base+'/v1',web:{url:base+'/mcp',headers:{'X-Fixture':'private-local'}}};
}

test('SE57 标准 stdio 与 Streamable HTTP，自动协商、分页、同名隔离和原始工具参数',async t=>{
  const {web,calls}=await host(t);
  const c=new AbortController();
  const mcp=await connectMcp(config({desktop:local,prices:web,ignored:{disabled:true}}),c.signal);
  t.after(mcp.close);
  assert.equal(mcp.tools.length,3);
  assert.equal(new Set(mcp.tools.map(x=>x.function.name)).size,3);
  assert.ok(mcp.tools.every(x=>/^[\w-]{1,64}$/.test(x.function.name)));
  const item=[...mcp.routes.values()].find(x=>x.name==='find.by.code');
  assert.equal((await item.client.callTool({name:item.name,arguments:{sku:'A'}})).content[0].text,'local find.by.code A');
  const remote=mcp.routes.get('mcp__prices__lookup');
  const args={sku:'A',region:{code:'east'}};
  const result=await remote.client.callTool({name:remote.name,arguments:args});
  assert.equal(result.structuredContent.unit,19.5);
  assert.equal(calls[0].method,'server/discover');
  assert.ok(calls.every(r=>r.auth==='private-local'));
  assert.deepEqual(calls.at(-1).params.arguments,args);
  assert.equal(calls.at(-1).params.name,'lookup');
  c.abort();
});

test('SE58 MCP 配置加密，工具直接下发给模型，同意或拒绝后关联原调用，关闭后清空',async t=>{
  const requests=[];
  const {baseUrl,web,calls}=await host(t,body=>{
    requests.push(body);
    const prev=body.messages.at(-1);
    const action=(name,args)=>({role:'assistant',tool_calls:[{index:0,type:'function',id:'id_'+name,function:{name,arguments:JSON.stringify(args)}}]});
    if(prev.role==='user')return action('mcp__pricing__lookup',{sku:'P42',region:{code:'east'}});
    if(prev.tool_call_id==='id_mcp__pricing__lookup' && JSON.parse(prev.content).structuredContent)
      return action('edit_file',{edits:[{before:'12',after:'19.50'}]});
    return {role:'assistant',content:'已完成核对'};
  });
  let stored;
  const service=createSmartEditService(()=>stored,value=>stored=value,async()=>undefined);
  t.after(service.close);
  const settings={enabled:true,model:'fixture',baseUrl};
  const mcpConfig=config({pricing:web});
  const start={action:'start',source:{kind:'text',name:'price.md',text:'单价 12',selection:false},instruction:'核实核准价'};
  const handle=service.handle;
  assert.throws(()=>parseMcpConfig('{"other":{}}'));
  assert.throws(()=>parseMcpConfig(config({bad:{command:'x',url:'http://localhost/'}})));
  const result=await handle({action:'configure',settings,mcpConfig});
  assert.ok(result.settings.hasMcp && !JSON.stringify([result,stored]).includes('private-local'));
  assert.equal((await handle({action:'mcpConfig'})).mcpConfig,mcpConfig);
  assert.deepEqual((await handle({action:'testMcp',mcpConfig})).mcpTools,['pricing / lookup']);
  const q=await handle({...start,id:'deny'});
  assert.equal(JSON.parse(q.mcpArgs).region.code,'east');
  assert.equal(calls.filter(c=>c.method==='tools/call').length,0);
  assert.deepEqual(requests[0].tools.find(f=>f.function.name==='mcp__pricing__lookup').function.parameters,tool.inputSchema);
  assert.ok(!JSON.stringify(requests).includes('private-local'));
  await handle({action:'reply',id:'deny',instruction:'不运行'});
  assert.match(requests.at(-1).messages.at(-1).content,/拒绝/);
  assert.equal(calls.filter(c=>c.method==='tools/call').length,0);
  await handle({action:'cancel',id:'deny'});
  await handle({...start,id:'allow'});
  const diff=await handle({action:'reply',id:'allow',instruction:'允许',approveMcp:true});
  assert.match(diff.patch,/19.50/);
  assert.equal(calls.filter(c=>c.method==='tools/call').length,1);
  assert.equal((await handle({action:'apply',id:'allow'})).text,'单价 19.50');
  assert.equal((await handle({action:'configure',settings,mcpConfig:''})).settings.hasMcp,false);
});

const {SMART_EDIT_URL:baseUrl, SMART_EDIT_MODEL:model, SMART_EDIT_API_KEY:apiKey}=process.env;
test('SE59 本地模型自主调用标准 MCP，审批后用实际查询结果改稿并产生 Git 差异',
  {skip:!model||!baseUrl,timeout:120000},async t=>{
    const {web,calls}=await host(t);
    const service=createSmartEditService(()=>({}),()=>{},async()=>undefined);
    t.after(service.close);
    const handle=service.handle;
    await handle({action:'configure',settings:{enabled:true,baseUrl,model,multimodal:false},apiKey,mcpConfig:config({pricing:web})});
    const source={kind:'text',name:'sample.csv',text:'sku,price\nP99,12.00\nP42,12.00\n',selection:false};
    const q=await handle({action:'start',source,id:'mcp',
      instruction:'请调用 pricing 的 lookup 查询 sku 为 P42 的核准单价。只更新 CSV 中 P42 的价格，保留两位小数、换行和其他行。'});
    assert.ok(q.mcpArgs, Object.keys(q).join(','));
    assert.equal(JSON.parse(q.mcpArgs).sku,'P42');
    assert.equal(calls.filter(r=>r.method==='tools/call').length,0);
    const review=await handle({action:'reply',id:'mcp',instruction:'允许本次运行',approveMcp:true});
    assert.match(review.patch??'',/\+P42,19.50/);
    assert.equal(calls.filter(r=>r.method==='tools/call').length,1);
    assert.equal((await handle({action:'apply',id:'mcp'})).text,'sku,price\nP99,12.00\nP42,19.50\n');
  });
