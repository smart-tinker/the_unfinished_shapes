import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLab, labConfig } from '../src/opencode.mjs';
import { environment, launchWindows, newLabProfile } from '../src/opencode-windows.mjs';
import { createWorldServer } from '../src/server.mjs';

async function world(t,role='admin') {
  const dir=await mkdtemp(path.join(os.tmpdir(),'tus-oc-'));
  const token=randomBytes(32).toString('hex');
  const options={dataPath:path.join(dir,'world.json'),users:{[token]:{id:'local-player',role}}};
  let server,connection;
  async function restart() {
    if (server) await new Promise(resolve=>server.close(resolve));
    server=await createWorldServer(options);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    connection={url:'http://127.0.0.1:'+server.address().port,token};
  }
  await restart();
  t.after(async()=>{
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await rm(dir,{recursive:true,force:true});
  });
  const state=async()=>(await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
  return {connection,state,restart};
}

// Exercise actual NDJSON and loopback transport, including attempts outside the turn.
const agent=String.raw`
const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const {url,headers}=config.mcp.servers.tus;
const mode=process.argv[1], sessionId='ses_lab';
async function rpc(method,params,auth=headers) {
  const r=await fetch(url,{method:'POST',headers:auth,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  if (r.status===403) return false;
  return (await r.json()).result;
}
const call=(name,id=sessionId,args={})=>rpc('tools/call',{name,arguments:args,_meta:{'ai.opencode/sessionID':id}});
for await (const line of (await import('node:readline')).createInterface({input:process.stdin})) {
  const {method,id}=JSON.parse(line);
  let result;
  if (method==='initialize') result={protocolVersion:1};
  if (method==='session/new') {
    if (await rpc('tools/list',{},{})) throw Error();
    const {tools}=await rpc('tools/list',{});
    if (tools.map(t=>t.name).join()!=='world_state,world_action') throw Error();
    const value=mode==='fallback'?'other/model':config.model;
    result={sessionId,configOptions:[{id:'model',currentValue:value,options:[{value}]}]};
  }
  if (method==='session/prompt') {
    if (mode==='permission') {
      console.log(JSON.stringify({jsonrpc:'2.0',id:4,method:'session/request_permission'}));
      continue;
    }
    if (mode==='wait') continue;
    if (await call('world_action') || await call('world_state','old') || await call('world_command')) throw Error();
    const state=await call('world_state');
    if (state.content[0].text!==JSON.stringify({empty:true})) throw Error();
    if (await call('world_action',sessionId,{token:'extra'})) throw Error();
    const action=await call('world_action');
    if (!action || /apply|worldId|token|ownerId/.test(action.content[0].text) || await call('world_action')) throw Error();
    result={stopReason:'end_turn'};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`;
function fixture(mode='',started=()=>{}) {
  return async config=>{
    const cwd=os.tmpdir();
    const child=spawn(process.execPath,['--input-type=module','-e',agent,mode],{
      cwd,env:{OPENCODE_CONFIG_CONTENT:JSON.stringify(config)},stdio:['pipe','pipe','ignore']});
    child.stdout.once('data',started);
    return {child,cwd,cleanup:()=>assert.ok(child.exitCode!==null || child.signalCode)};
  };
}

test('lab restricts the model, tools, title, inherited state and permissions',()=>{
  const config=labConfig('http://127.0.0.1:1/mcp','fake');
  assert.equal(config.model,'opencode/big-pickle');
  assert.equal(config.agents.title.disabled,true);
  assert.equal(config.warming,false);
  assert.deepEqual(config.permissions.map(r=>r.action),['*','tus_world_state','tus_world_action']);
  assert.equal(config.permissions[0].effect,'deny');
  for (const action of ['tool.use','plugin.use','skill.use','provider.use','websearch.use','mcp.use','integration.use'])
    assert.deepEqual(config.policies.find(r=>r.action===action),{action,resource:'*',effect:'deny'});
  const env=environment('C:\\TUS-Lab-000000000000\\run',config);
  assert.equal(env.USERPROFILE,env.HOME);
  assert.equal(env.OPENCODE_DISABLE_MODELS_FETCH,'1');
  assert.ok(!('GITHUB_TOKEN' in env || 'OPENCODE_API_KEY' in env || 'NODE_OPTIONS' in env));
  assert.equal(newLabProfile('C:\\Users\\Owner\\profile'),false);
});

test('isolated preview, cancel, exact single Apply and persisted ownership',async t=>{
  const {connection,state,restart}=await world(t);
  const lab=createLab(connection,fixture());
  await assert.rejects(lab.start(false));
  const first=await lab.start(true);
  assert.equal((await state()).revision,0);
  await assert.rejects(lab.decide('foreign','apply'));
  await lab.decide(first.id,'cancel');
  await assert.rejects(lab.decide(first.id,'apply'));
  assert.equal((await state()).objects.length,0);
  const next=await lab.start(true);
  await assert.rejects(lab.start(true));
  const apply=lab.decide(next.id,'apply');
  await assert.rejects(lab.decide(next.id,'apply'));
  const id=await apply;
  await restart();
  const saved=await state();
  assert.equal(saved.objects.length,1);
  assert.equal(saved.objects[0].id,id);
  assert.equal(saved.objects[0].ownerId,'local-player');
  assert.deepEqual(saved.objects[0].position,{x:3,y:1,z:4});
});

test('an action with a lost response is never sent again after stop',async t=>{
  const {connection,state}=await world(t);
  const lab=createLab(connection,fixture());
  const {id}=await lab.start(true);
  const original=globalThis.fetch;
  let posts=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const response=await original(url,options);
    if(url===connection.url+'/action'){
      posts++;
      await response.arrayBuffer();
      lab.stop();
      throw Error('reply lost');
    }
    return response;
  });
  await assert.rejects(lab.decide(id,'apply'),/reply lost/);
  await assert.rejects(lab.decide(id,'apply'));
  await assert.rejects(lab.start(true));
  assert.equal(posts,1);
  assert.equal((await state()).objects.length,1);
});

test('fallback, permission request, Stop, stale scene and viewer fail closed',async t=>{
  const {connection,state}=await world(t);
  for (const mode of ['fallback','permission']) await assert.rejects(createLab(connection,fixture(mode)).start(true));
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  const lab=createLab(connection,fixture('wait',started));
  const waiting=lab.start(true);
  try { await Promise.race([ready,waiting]); }
  finally { lab.stop(); }
  await assert.rejects(waiting);
  assert.equal((await state()).revision,0);
  const a=createLab(connection,fixture()),b=createLab(connection,fixture());
  const first=await a.start(true),second=await b.start(true);
  await a.decide(first.id,'apply');
  await assert.rejects(b.decide(second.id,'apply'));
  await assert.rejects(b.start(true));
  assert.equal((await state()).objects.length,1);
  const viewer=await world(t,'viewer');
  const limited=createLab(viewer.connection,fixture());
  await assert.rejects(async()=>limited.decide((await limited.start(true)).id,'apply'));
  assert.equal((await viewer.state()).objects.length,0);
});

test('Windows Actions: pinned ACP with a loopback-only provider, no title or fallback', {
  skip:process.platform!=='win32' || process.env.GITHUB_ACTIONS!=='true',timeout:180000
},async t=>{
  const root='C:\\TUS-Lab-'+randomBytes(6).toString('hex');
  await mkdir(root);
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10}));
  const directory=path.join(root,'profile');
  assert.ok(newLabProfile(directory));
  assert.equal(newLabProfile(directory),false);
  const zip=await fetch('https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-windows-x64.zip',
    {signal:AbortSignal.timeout(60000)});
  assert.equal(zip.status,200);
  await writeFile(path.join(root,'opencode-windows-x64.zip'),new Uint8Array(await zip.arrayBuffer()));
  const requests=[];
  const provider=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    const names=body.tools?.map(tool=>tool.function.name).sort();
    requests.push({path:req.url,model:body.model,names});
    const index=requests.length;
    const name=['tus_world_state','tus_world_action'][index-1];
    const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
      id:'chatcmpl-'+index,object:'chat.completion.chunk',created:1720000000,model:'fixture',
      choices:[{index:0,delta,finish_reason}]
    })+'\n\n');
    res.writeHead(200,{'content-type':'text/event-stream'});
    send({role:'assistant'});
    if (name) send({tool_calls:[{index:0,id:'call_'+index,type:'function',function:{name,arguments:'{}'}}]});
    else send({content:'Preview ready.'});
    send({},name?'tool_calls':'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(()=>{provider.close();provider.closeAllConnections();});
  const {connection,state}=await world(t);
  const lab=createLab(connection,(config,signal)=>{
    config.model='lab/fixture';
    config.providers={lab:{package:'@opencode/ai/providers/openai-compatible',
      settings:{baseURL:'http://127.0.0.1:'+provider.address().port+'/v1',apiKey:'synthetic'},
      models:{fixture:{capabilities:{tools:true}}}}};
    for (const rule of config.policies) if (rule.resource==='opencode') rule.resource='lab';
    return launchWindows(directory,config,signal);
  },'lab/fixture');
  const ancestor=path.join(root,'AGENTS.md');
  await writeFile(ancestor,'Synthetic refusal fixture');
  await assert.rejects(lab.start(true),/lab unavailable/);
  assert.equal(requests.length,0);
  await rm(ancestor);
  const preview=await lab.start(true);
  assert.equal((await state()).objects.length,0);
  assert.deepEqual(requests,Array(3).fill({path:'/v1/chat/completions',model:'fixture',
    names:['tus_world_action','tus_world_state']}));
  const id=await lab.decide(preview.id,'apply');
  assert.equal((await state()).objects[0].id,id);
});
