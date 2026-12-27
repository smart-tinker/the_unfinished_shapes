import { rendererHarness } from './support/renderer-harness.mjs';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir, readFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLab, labConfig } from '../src/opencode.mjs';
import { environment, launchWindows, newLabProfile } from '../src/opencode-windows.mjs';
import { movePlayer } from '../src/movement.mjs';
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
  return {get connection(){return connection;},state,restart};
}

// Exercise actual NDJSON and loopback transport, including attempts outside the turn.
const agent=String.raw`
const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const {url,headers}=config.mcp.servers.tus;
const mode=process.argv[1], sessionId=process.env.SESSION_ID;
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
    if (tools.map(t=>t.name).join()!==(mode==='copy'?'world_preview':mode==='group'?'world_state,world_preview':'world_state,world_action')) throw Error();
    const value=mode==='fallback'?'other/model':config.model;
    result={sessionId,configOptions:[{id:'model',currentValue:value,options:[{value}]}]};
  }
  if (method==='session/prompt' && mode==='copy') {
    const input={anchor:{x:8,y:0.5,z:5},rotation:90};
    if (id!==3 || await call('world_state') || await call('world_preview',sessionId,{...input,blueprintId:'foreign'}) ||
        await call('world_preview',sessionId,{...input,rotation:45}) || !await call('world_preview',sessionId,input) ||
        await call('world_preview',sessionId,input)) throw Error();
    result={stopReason:'end_turn'};
  } else if (method==='session/prompt' && id===6) {
    if(await call('world_state') || await call('world_preview',sessionId,{durationSeconds:1}))throw Error();
    const status=process.env.RAIN==='inactive'?'inactive':'absent';
    const answer='The rain sensor is '+status+' in this catalog. A button timer can control the lamp but cannot detect rain.';
    const text=process.env.RAIN==='wrong'?'Rain enabled.':answer;
    for(const chunk of [text.slice(0,6),text.slice(6)]) console.log(JSON.stringify({
      jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:chunk}}}
    }));
    result={stopReason:process.env.RAIN==='cancelled'?'cancelled':'end_turn'};
  } else if (method==='session/prompt' && id===5) {
    if (await call('world_state') || await call('world_preview',sessionId,{durationSeconds:0}) ||
        await call('world_preview',sessionId,{durationSeconds:1,buttonId:'wrong'})) throw Error();
    const reply=await call('world_preview',sessionId,{durationSeconds:1});
    if (reply.content[0].text!==JSON.stringify({durationSeconds:1})) throw Error();
    result={stopReason:'end_turn'};
  } else if (method==='session/prompt') {
    if (mode==='permission') {
      console.log(JSON.stringify({jsonrpc:'2.0',id:4,method:'session/request_permission'}));
      continue;
    }
    if (mode==='wait') continue;
    if (await call('world_action') || await call('world_state','old') || await call('world_command')) throw Error();
    const state=await call('world_state');
    const more=id===4;
    if (state.content[0].text!==JSON.stringify(more?{workshop:JSON.parse(process.env.GROUP)}:{empty:true})) throw Error();
    if (await call('world_action',sessionId,{token:'extra'})) throw Error();
    const action=mode==='group'?await call('world_preview',sessionId,{objects:JSON.parse(more?process.env.PAIR:process.env.GROUP)}):await call('world_action');
    if (!action || /apply|worldId|token|ownerId/.test(action.content[0].text) || await call('world_action')) throw Error();
    result={stopReason:'end_turn'};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`;
function fixture(mode='',started=()=>{},group=objects,sessionId=randomUUID(),rain='') {
  return async config=>{
    const cwd=os.tmpdir();
    const child=spawn(process.execPath,['--input-type=module','-e',agent,mode],{
      cwd,env:{RAIN:rain,SESSION_ID:sessionId,OPENCODE_CONFIG_CONTENT:JSON.stringify(config),GROUP:JSON.stringify(group),PAIR:JSON.stringify(pair)},stdio:['pipe','pipe','ignore']});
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

const objects=[{objectType:'block',position:{x:4,y:1,z:4},size:{x:1,y:2,z:1},color:'#224488'},
  {objectType:'block',position:{x:4,y:2.5,z:4},size:{x:4,y:1,z:2},color:'#775533'}];
const brief='Build a small blue workshop with bench';

async function workshopGame(game,lab,lose=false) {
  const data=new Map(),posts=[],meshes=new Set(),handlers={};
  const localStorage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
  const source=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8');
  const {url:localUrl,token:localToken}=game.connection;
  const ipc={handle:(key,fn)=>{handlers[key]=fn;},lab,bridge:null,localUrl,localToken,fetch,AbortSignal,serverUrl:value=>value};
  for(const [from,to] of [['opencode:lab','settings:load'],['world:request','codex:disconnect']])
    runInNewContext(source.slice(source.indexOf("handle('"+from+"'"),source.indexOf("handle('"+to+"'")),ipc);
  async function request(path,method='GET',body) {
    if(path.startsWith('/projects/') && path.endsWith('/apply')) posts.push(structuredClone(body));
    const result=await handlers['world:request']({serverUrl:game.connection.url,token:localToken,path,method,body});
    if(lose && posts.length===1 && path.endsWith('/apply')) throw Error('lost after commit');
    return result;
  }
  const project=await request('/projects','POST',{goal:'PRIVATE_GOAL',criteria:['PRIVATE_A','PRIVATE_B'],siteNotes:'PRIVATE_NOTE'});
  const other=await request('/projects','POST',{goal:'Other',criteria:['Other']});
  async function open() {
    const h=rendererHarness();
    Object.assign(h.context,{movePlayer,playerPosition:{x:0,y:0,z:0},playerVelocityY:0,
      localStorage,request,worldState:await game.state(),connected:false,busy:false,
      settings:{serverUrl:localUrl,token:localToken},updateAgentBuildPreviewControls(){},
      scene:{remove:m=>meshes.delete(m)},disposeGroup(){},buildGhost:mesh=>{meshes.add(mesh);return {mesh};},
      bridge:{openCode:(action,value)=>handlers['opencode:lab'](action,structuredClone(value))}});
    h.load('const personalProjectIdPattern=','const positionKeyCoordinate');
    await h.run('syncPersonalProjectContext(worldState)');
    h.context.poll=async()=>{h.context.worldState=await game.state();h.run('syncOpenCodeProject()');};
    h.load('function setupOpenCode()', 'try { initScene();');
    h.run('resetOpenCode=setupOpenCode()');
    return h;
  }
  const h=await open(),el=h.element;
  function select(id) {
    el('personal-project-select').value=id;
    el('personal-project-select').listeners.change();
  }
  select(project.id);
  const target={ownerId:'local-player',projectId:project.id,projectRevision:project.revision,
    criterionIndex:1,worldId:project.worldId,catalogVersion:h.context.worldState.catalogVersion,revision:h.context.worldState.revision};
  async function requestPreview(index) {
    el('oc-task').value=brief;el('oc-task').oninput();
    el('oc-criterion').value=String(index);el('oc-criterion').onchange();
    assert.equal(el('oc-send').disabled,true);
    el('oc-consent').checked=true;el('oc-consent').onchange();
    assert.equal(el('oc-send').disabled,false);
    await el('oc-send').onclick();
  }
  async function propose(index=1) {
    await requestPreview(index);
    assert.equal(el('oc-apply').hidden,false,el('oc-status').textContent);
    assert.deepEqual([...meshes],objects);
    assert.equal((await game.state()).objects.length,0);
    assert.equal((await request('/projects')).projects[0].operations.length,0);
    assert.equal(posts.length,0);
  }
  async function apply() {
    const pending=el('oc-apply').onclick();
    await el('oc-apply').onclick();
    await pending;
    assert.equal(posts.length,1,el('oc-status').textContent);
    assert.equal(posts[0].criterionIndex,1);
    assert.equal(meshes.size,0);
    assert.equal(Boolean(h.run('readPendingPersonalProjectApply()')),lose);
    await game.restart();
    const next=await open();
    assert.equal(next.run('readPendingPersonalProjectApply()'),null);
    assert.equal(next.element('personal-project-select').value,project.id);
    const saved=(await request('/projects')).projects.find(p=>p.id===project.id);
    assert.equal(saved.operations.length,1);
    const [receipt]=saved.operations;
    assert.equal(receipt.id,posts[0].operationId);
    assert.equal(receipt.criterionIndex,1);
    const state=await game.state();
    assert.deepEqual(receipt.objectIds,state.objects.map(o=>o.id));
    assert.deepEqual(state.objects.map(({type,position,size,color,ownerId})=>{
      assert.equal(ownerId,'local-player');return {objectType:type,position,size,color};
    }),objects);
    assert.equal(posts.length,1);
  }
  return {h,el,project,other,posts,select,propose,requestPreview,apply,target,open,request,meshes};
}

test('workshop refuses private input, wrong binding and stopped previews',async t=>{
  const game=await world(t);
  const lab=createLab(game.connection,fixture('group'));
  const {target}=await workshopGame(game,lab);
  for(const task of ['workshop PRIVATE_GOAL','/run workshop','workshop alice@example.com'])
    await assert.rejects(lab.start(true,{task,target}));
  for(const change of [{ownerId:'other'},{worldId:'foreign'},{projectRevision:7},{criterionIndex:10},{revision:42}])
    await assert.rejects(lab.start(true,{task:brief,target:{...target,...change}}));
  const old=await lab.start(true,{task:brief,target});
  await assert.rejects(lab.decide(old.id,'apply'));
  await assert.rejects(lab.decide(old.id,'project',{...target,criterionIndex:0}));
  await assert.rejects(lab.decide(old.id,'project',target));
  const stopped=await lab.start(true,{task:brief,target});
  lab.stop();
  await assert.rejects(lab.decide(stopped.id,'project',target));
});

// Give independent cases their own world and token to respect the 40 requests/s limit.
test('workshop cancellation and changing projects discard the preview',async t=>{
  const game=await world(t);
  const {el,select,project,other,posts,propose}=await workshopGame(game,createLab(game.connection,fixture('group')));
  await propose();
  await el('oc-cancel').onclick();
  await el('oc-apply').onclick();
  await propose();
  select(other.id);select(project.id);
  assert.equal(el('oc-apply').hidden,true);
  await el('oc-apply').onclick();
  assert.equal(posts.length,0);
});

test('switching projects during approval discards the late result; lost receipt recovers after restart',async t=>{
  const game=await world(t);
  const {h,el,select,project,other,posts,propose,apply}=await workshopGame(game,createLab(game.connection,fixture('group')),true);
  await propose();
  const invoke=h.context.bridge.openCode;
  const released=Promise.withResolvers(),started=Promise.withResolvers();
  h.context.bridge.openCode=async(action,value)=>{
    const result=await invoke(action,value);
    if(action==='project'){started.resolve();await released.promise;}
    return result;
  };
  const approving=el('oc-apply').onclick();
  try {
    await Promise.race([started.promise,approving.then(()=>{throw Error('No project proposal');})]);
    select(other.id);select(project.id);
  } finally {released.resolve();await approving;h.context.bridge.openCode=invoke;}
  assert.equal(posts.length,0);
  assert.equal(h.run('readPendingPersonalProjectApply()'),null);
  await propose();
  await apply();
});

const pair=[
  {objectType:'button',position:{x:2,y:0.5,z:2},size:{x:1,y:1,z:1},color:'#aa6633'},
  {objectType:'lamp',position:{x:3,y:1,z:2},size:{x:1,y:2,z:1},color:'#ffff88'}
];

async function twoReceipts(game,lab,checkModel,timer,newChat=false) {
  const {h,el,request,project,propose,open,posts,meshes}=await workshopGame(game,lab);
  await propose(0);
  await el('oc-apply').onclick();
  assert.equal(el('oc-follow').hidden,false,el('oc-status').textContent);
  const first=(await request('/projects')).projects[0].operations[0];
  assert.equal(first.criterionIndex,0);
  assert.equal(first.id,posts[0].operationId);
  assert.equal(el('oc-more').disabled,true);
  await el('oc-more').onclick();
  assert.equal((await game.state()).activations.length,0);
  await request('/capabilities/activate','POST',{operationId:randomUUID(),worldId:project.worldId,
    catalogVersion:1,capabilityId:'lamp',action:'build',actionVersion:1});
  await h.context.poll();
  assert.equal(el('oc-more').disabled,true);
  el('oc-again').checked=true;el('oc-again').onchange();
  if(newChat){
    await delay(1050); // Separate the two groups under the server request limit.
    const choice=el('oc-new-chat');
    assert.equal(choice.disabled,false);
    choice.checked=true;choice.onchange();
    assert.equal(el('oc-again').checked,false);
    assert.equal(el('oc-more').disabled,true);
    await el('oc-more').onclick();
    assert.equal(posts.length,1);
    el('oc-again').checked=true;el('oc-again').onchange();
  }
  assert.equal(el('oc-more').disabled,false,el('oc-status').textContent);
  const proposal=el('oc-more').onclick();
  await el('oc-more').onclick();
  await proposal;
  assert.equal(el('oc-apply').hidden,false,el('oc-status').textContent);
  assert.deepEqual([...meshes],pair);
  assert.equal(posts.length,1);
  assert.deepEqual((await game.state()).objects.map(o=>o.id),first.objectIds);
  checkModel([game.connection.token,project.id,project.worldId,first.id,...first.objectIds]);
  assert.equal(el('oc-timer-offer').hidden,false);
  el('oc-keep-timer').checked=!!timer;
  const submission=el('oc-apply').onclick();
  await el('oc-apply').onclick();
  await submission;
  assert.match(el('oc-status').textContent,/Two receipts/);
  assert.equal(meshes.size,0);
  assert.equal(posts.length,2);
  const proceed=!timer?.rain || await exerciseRain(timer.t,game,h,el,request,timer.rain);
  const configured=timer && proceed && await exerciseTimer(timer.t,game,h,el,request,project,timer.mode,timer.check);
  if (!timer) assert.equal(el('oc-timer').hidden,true);
  if(newChat || timer?.mode!=='success')assert.equal(el('oc-copy').hidden,true);
  let copy=timer?.copy && await exerciseCopy(game,h,el,request,timer.copy,timer.checkCopy);

  await game.restart();
  const restored=await open();
  assert.equal(restored.run('readPendingPersonalProjectApply()'),null);
  if(copy?.lost){
    await restored.run('syncPersonalBlueprintContext(worldState)');
    const pending=restored.run('readPendingPersonalBlueprint()');
    assert.deepEqual(structuredClone(pending.body),copy.body);
    const sent=[];
    restored.context.request=(path,method,body)=>{
      if(method==='POST')sent.push({path,body:structuredClone(body)});
      return request(path,method,body);
    };
    const path='/blueprints/'+copy.id+'/apply';
    if(['before-version','before-pair'].includes(copy.mode)){
      assert.equal(await restored.run('resumePendingPersonalBlueprint()'),false);
      assert.equal(await restored.run('resumePendingPersonalBlueprint()'),false);
      assert.deepEqual(sent,[]);
      assert.equal((await game.state()).objects.length,4);
      assert.deepEqual(structuredClone(restored.run('readLabReceiptPending().body')),copy.body);
      const select=restored.element('personal-blueprint-select');
      select.value=copy.id;
      await select.listeners.change();
      assert.equal(restored.element('personal-blueprint-preview').disabled,false);
      if(copy.mode==='before-version'){
        // Simulate the original in-flight POST finally reaching the server.
        const late=await request(path,'POST',copy.body);
        assert.equal(late.operationId,copy.body.operationId);
      }else copy=null;
    }
    if(copy){
      assert.ok(await restored.run('resumePendingPersonalBlueprint()'));
      assert.deepEqual(sent,[{path,body:copy.body}]);
      assert.equal(restored.run('readLabReceiptPending()'),null);
    }
    assert.equal(restored.run('readPendingPersonalBlueprint()'),null);
  }
  assert.equal(restored.element('personal-project-select').value,project.id);
  const saved=(await request('/projects')).projects.find(p=>p.id===project.id);
  assert.equal(saved.operations.length,2);
  assert.deepEqual(saved.progress.criteria.map(c=>c.status),['verified','verified']);
  assert.match(restored.element('personal-project-progress').textContent,/2\/2 criteria verified/);
  assert.deepEqual(saved.operations[0],first);
  const second=saved.operations[1];
  assert.equal(second.criterionIndex,1);
  assert.equal(second.id,posts[1].operationId);
  const state=await game.state();
  if(copy){
    const {versions}=await request('/blueprints/'+copy.id+'/versions');
    const [evidence]=versions[0].verificationEvidence;
    assert.equal(versions[0].verificationEvidence.length,1);
    assert.equal(versions[0].version,1);
    assert.equal(evidence.blueprintVersion,1);
    assert.equal(evidence.operationId,copy.body.operationId);
    const [button,lamp]=state.objects.slice(4);
    assert.deepEqual(evidence.objectIds,[button.id,lamp.id]);
    assert.deepEqual(button.position,{x:8,y:0.5,z:5});
    assert.deepEqual(lamp.position,{x:8,y:1,z:6});
    assert.deepEqual(button.rule,{lampId:lamp.id,durationSeconds:1,enabled:true});
    assert.ok(evidence.objectIds.every(id=>!second.objectIds.includes(id)));
  }
  assert.equal(state.objects.length,copy?6:4);
  const originals=state.objects.slice(0,4);
  assert.deepEqual(originals.map(o=>o.id),[...first.objectIds,...second.objectIds]);
  assert.deepEqual(originals.map(({ownerId,type,position,size,color})=>{
    assert.equal(ownerId,'local-player');return {objectType:type,position,size,color};
  }),[...objects,...pair]);
  assert.equal(state.objects[2].targetId,null);
  if(timer?.copy==='before-pair')assert.equal(state.objects[3].intensity,3);
  else if(configured){
    await useTwice(game,request,state,saved);
    if(copy)assert.deepEqual((await game.state()).objects.slice(4),state.objects.slice(4));
  }
  else assert.equal(state.objects[2].rule,undefined);
  assert.equal(posts.length,2);
}

async function exerciseRain(t,game,h,el,request,mode) {
  await delay(1050);
  const before=await game.state(),projects=await request('/projects');
  const original=globalThis.fetch,writes=[];
  let catalogs=0;
  const mock=t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(options?.method==='POST')writes.push(url);
    const result=await original(url,options);
    if(url!==game.connection.url+'/catalog')return result;
    catalogs++;
    const data=await result.json();
    if(mode==='inactive'){
      data.capabilities.push({id:'rain_sensor',actions:[]});
      data.installedActions.push({capabilityId:'rain_sensor',action:'build',actionVersion:1});
    }
    if(mode==='stale' && catalogs===2)await original(game.connection.url+'/command',{
      method:'POST',headers:{Authorization:'Bearer '+game.connection.token,'Content-Type':'application/json'},
      body:JSON.stringify({type:'update',id:before.objects[3].id,intensity:3,expected:{intensity:2}})});
    return Response.json(data);
  });
  try {
    const ask=el('oc-rain-request'),consent=el('oc-rain-consent'),timer=el('oc-timer-consent');
    assert.equal(el('oc-rain').hidden,false);
    await ask.onclick();
    assert.equal(catalogs,0);
    timer.checked=true;timer.onchange();
    consent.checked=true;consent.onchange();
    const pending=ask.onclick();
    if(mode==='stop')el('oc-stop').onclick();
    await ask.onclick();
    await el('oc-timer-request').onclick();
    await pending;
    assert.equal(timer.checked,false);
    assert.equal(el('oc-timer-request').disabled,true);
    assert.equal(el('oc-apply').hidden,true);
    assert.deepEqual(writes,[]);
    assert.deepEqual(await request('/projects'),projects);
    if(mode==='stale')assert.equal((await game.state()).objects[3].intensity,3);
    else assert.deepEqual(await game.state(),before);
    if(['wrong','cancelled','stale','stop'].includes(mode)){
      assert.equal(el('oc-timer').hidden,true);
      assert.doesNotMatch(el('oc-status').textContent,/OpenCode:|Rain enabled/);
      if(mode!=='stop')assert.match(el('oc-status').textContent,/unconfirmed/);
      return false;
    }
    assert.equal(catalogs,2);
    assert.equal(el('oc-rain').hidden,true);
    assert.equal(timer.disabled,false);
    assert.ok(el('oc-status').textContent.includes('OpenCode: The rain sensor is '+mode+
      ' in this catalog. A button timer can control the lamp but cannot detect rain.'),el('oc-status').textContent);
    return true;
  } finally {mock.mock.restore();}
}

for(const rain of ['absent','inactive','wrong','cancelled','stale','stop'])test('rain question before timer: '+rain,async t=>{
  const game=await world(t);
  const lab=createLab(game.connection,fixture('group',undefined,objects,randomUUID(),rain));
  try { await twoReceipts(game,lab,()=>{},{t,mode:'success',rain}); }
  finally { await lab.stop(); }
});

async function exerciseTimer(t,game,h,el,request,project,mode,check) {
  // The fast ACP fixture can reach the server's per-token limit in one second.
  await delay(1050);
  const before=await game.state();
  const saved=(await request('/projects')).projects.find(p=>p.id===project.id);
  const second=saved.operations[1];
  const button=before.objects.find(o=>o.type==='button'),lamp=before.objects.find(o=>o.type==='lamp');
  const input={buttonId:button.id,rule:{lampId:lamp.id,durationSeconds:1,enabled:true},
    expectedVersion:0,expectedTargetVersion:0,expected:{rule:null}};
  const body={worldId:project.worldId,catalogVersion:1,capabilityId:'button',action:'configure_lamp_rule',input};
  const actions=[],previews=[],original=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url===game.connection.url+'/preview')previews.push(JSON.parse(options.body));
    if(url!==game.connection.url+'/action')return original(url,options);
    actions.push(JSON.parse(options.body));
    const result=await original(url,options);
    if(mode==='lost'){await result.arrayBuffer();throw Error('lost after commit');}
    return result;
  });
  assert.equal(el('oc-timer').hidden,false);
  const send=el('oc-timer-request'),consent=el('oc-timer-consent');
  await send.onclick();
  assert.equal(previews.length,0);
  consent.checked=true;consent.onchange();
  const pending=send.onclick();
  await send.onclick();
  await pending;
  assert.equal(el('oc-apply').hidden,false,el('oc-status').textContent);
  assert.deepEqual(previews,[body]);
  assert.equal(actions.length,0);
  assert.deepEqual(await game.state(),before);
  check?.([second.id,...second.objectIds]);
  if(mode==='stop')el('oc-stop').onclick();
  if(mode==='cancel')await el('oc-cancel').onclick();
  if(mode==='stale')await request('/command','POST',{type:'update',id:lamp.id,intensity:3,expected:{intensity:2}});
  const applying=el('oc-apply').onclick();
  await el('oc-apply').onclick();
  await applying;
  await el('oc-apply').onclick();
  assert.deepEqual((await request('/projects')).projects.find(p=>p.id===project.id),saved);
  assert.equal(el('oc-timer').hidden,true);
  if(['stop','cancel','stale'].includes(mode)){
    assert.equal(actions.length,0);
    assert.equal((await game.state()).objects.find(o=>o.id===button.id).rule,undefined);
    return false;
  }
  assert.deepEqual(actions,[body]);
  assert.match(el('oc-status').textContent,mode==='lost'?/unconfirmed/:/timer saved/);
  return true;
}

async function useTwice(game,request,state,project) {
  const button=state.objects.find(o=>o.type==='button');
  const lamp=state.objects.find(o=>o.type==='lamp');
  assert.equal(button.version,1);
  assert.equal(lamp.version,0);
  assert.equal(lamp.on,true);
  assert.deepEqual(button.rule,{lampId:lamp.id,durationSeconds:1,enabled:true});
  let previous=null;
  for (const version of [0,1]) {
    const body={type:'use',id:button.id,expectedVersion:button.version,expectedTargetVersion:version};
    const start=await request('/command','POST',body);
    assert.equal(start.run.status,'running');
    assert.notEqual(start.run.id,previous);
    previous=start.run.id;
    assert.equal(start.object.on,true);
    assert.equal(start.object.version,version===0?0:2);
    const replay=await request('/command','POST',body);
    assert.equal(replay.run.id,start.run.id);
    assert.equal(replay.run.dueAt,start.run.dueAt);
    let observed,run;
    for(let i=0;i<20;i++){
      await delay(150);
      observed=await game.state();
      run=observed.objects.find(o=>o.id===button.id).lastRun;
      if(run.status==='completed')break;
    }
    assert.equal(run.id,start.run.id);
    assert.equal(run.status,'completed');
    assert.equal(run.reason,'duration_elapsed');
    const off=observed.objects.find(o=>o.id===lamp.id);
    assert.equal(off.on,false);
    assert.equal(off.version,version===0?1:3);
  }
  assert.deepEqual((await request('/projects')).projects.find(p=>p.id===project.id),project);
}

for (const mode of ['stop','cancel','stale','lost','success']) test('third prompt and exact rule Apply: '+mode,async t=>{
  const game=await world(t);
  let launches=0;
  const lab=createLab(game.connection,config=>{launches++;return fixture('group')(config);});
  try {
    await twoReceipts(game,lab,()=>assert.equal(launches,1),{t,mode});
    assert.equal(launches,1);
  } finally {await lab.stop();}
});

test('one live session verifies both groups and closes before restart',async t=>{
  const game=await world(t);
  let launches=0;
  const lab=createLab(game.connection,config=>{launches++;return fixture('group')(config);});
  t.after(()=>lab.stop());
  await twoReceipts(game,lab,()=>assert.equal(launches,1));
});

for (const x of [6,0]) test('stationary workshop continuation with floor at x='+x,async t=>{
  const game=await world(t);
  const group=[{...objects[0],position:{x,y:0.25,z:0},size:{x:4,y:0.5,z:4}},objects[1]];
  const lab=createLab(game.connection,fixture('group',undefined,group));
  t.after(()=>lab.stop());
  const {h,el,request,requestPreview,posts,meshes,project}=await workshopGame(game,lab);
  const origin={x:0,y:0,z:0};
  Object.assign(h.context,{playerPosition:origin,playerVelocityY:0,meId:'local-player',performance,
    movementFrameEpoch:1,lastMovementSyncFrameEpoch:-1,lastMovementSyncAt:null,jumpRequested:false,moveRunning:false});
  h.load('const positionKeyCoordinate','async function command(body)');
  await h.run('syncPosition()');
  await h.context.poll();
  const before=await game.state();
  assert.deepEqual(before.players[0].position,origin);
  await requestPreview(0);
  if (x===0 && el('oc-apply').hidden) {
    assert.match(el('oc-status').textContent,/would move the player/i);
    assert.equal(el('oc-follow').hidden,true);
    assert.equal(el('oc-consent').checked,false);
    assert.equal(el('oc-send').disabled,true);
    await el('oc-apply').onclick();
    assert.equal(meshes.size,0);
    assert.equal(posts.length,0);
    assert.equal((await game.state()).revision,before.revision);
    assert.equal((await request('/projects')).projects[0].operations.length,0);
    return;
  }
  assert.deepEqual([...meshes],group);
  await el('oc-apply').onclick();
  assert.equal(el('oc-follow').hidden,false,el('oc-status').textContent);
  const built=await game.state();
  const moved=movePlayer(built,built.players[0],{position:origin,jump:false},1/60);
  assert.deepEqual(moved.position,{...origin,y:x===0?0.5:0});
  Object.assign(h.context,{playerPosition:moved.position,playerVelocityY:moved.velocityY,movementFrameEpoch:2});
  await h.run('syncPosition()');
  const after=await game.state();
  assert.deepEqual(after.players[0].position,moved.position);
  assert.equal(after.revision,built.revision+(x===0?1:0));
  await h.context.poll();
  assert.equal(posts.length,1);
  const saved=(await request('/projects')).projects.find(p=>p.id===project.id);
  assert.deepEqual(saved.operations[0].objectIds,after.objects.map(o=>o.id));
  if (x===0) assert.match(el('oc-status').textContent,/Context changed/);
  assert.equal(el('oc-follow').hidden,false,
    'idle physics moved the player to y='+moved.position.y+' after Apply, revision '+built.revision+' -> '+after.revision+' closed continuation despite the saved receipt');
});

for(const reason of ['lost','stop','changed','exit','extra']) test('no follow-up after '+reason,async t=>{
  const game=await world(t);
  let child,launches=0;
  const lab=createLab(game.connection,async config=>{
    launches++;
    const process=await fixture('group')(config);
    child=process.child;
    return process;
  });
  t.after(()=>lab.stop());
  const {h,el,request,select,other,project,propose,posts}=await workshopGame(game,lab,reason==='lost');
  await propose(0);
  await el('oc-apply').onclick();
  assert.equal(el('oc-follow').hidden,reason==='lost');
  if(reason==='stop') el('oc-stop').onclick();
  if(reason==='changed') {select(other.id);select(project.id);}
  if(reason==='exit') await new Promise(resolve=>{child.once('exit',resolve);child.kill();});
  if(reason==='extra') await request('/command','POST',{type:'build',...objects[0],position:{x:10,y:1,z:2}});
  await request('/capabilities/activate','POST',{operationId:randomUUID(),worldId:project.worldId,
    catalogVersion:1,capabilityId:'lamp',action:'build',actionVersion:1});
  await h.context.poll();
  el('oc-again').checked=true;el('oc-again').onchange();
  await el('oc-more').onclick();
  assert.equal(el('oc-apply').hidden,true);
  assert.equal(posts.length,1);
  assert.equal(launches,1);
  assert.equal(el('oc-follow').hidden,true);
});

test('fresh chat uses the original deadline, new authority and exactly three explicit prompts',async t=>{
  const game=await world(t),agents=[],prompts=[],deadlines=[];
  const schedule=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    const handle=schedule(fn,ms,...args);
    if(ms===180000)deadlines.push(handle);
    return handle;
  });
  const lab=createLab(game.connection,async config=>{
    const previous=agents[0];
    if(previous){
      assert.ok(previous.cleaned);
      assert.notEqual(config.mcp.servers.tus.headers.Authorization,previous.key);
    }
    const p=await fixture('group')(config);
    const info={key:config.mcp.servers.tus.headers.Authorization};
    agents.push(info);
    const write=p.child.stdin.write.bind(p.child.stdin);
    p.child.stdin.write=line=>{
      const {method,params}=JSON.parse(line);
      if(method==='session/prompt')prompts.push(params);
      return write(line);
    };
    return {...p,cleanup(){p.cleanup();info.cleaned=true;}};
  });
  try {
    await twoReceipts(game,lab,()=>assert.equal(agents.length,2),{t,mode:'success'},true);
    assert.equal(agents.length,2);
    assert.ok(agents.every(a=>a.cleaned));
    assert.equal(deadlines.length,1);
    assert.equal(prompts.length,3);
    assert.notEqual(prompts[0].sessionId,prompts[1].sessionId);
    assert.equal(prompts[1].sessionId,prompts[2].sessionId);
    assert.ok(!JSON.stringify(prompts.slice(1)).includes(brief.toLowerCase()));
  } finally {await lab.stop();}
});

for(const fault of ['cleanup','stop','same session','changed world']) test('new chat refuses '+fault,async t=>{
  const game=await world(t);
  let launches=0,secondPrompts=0;
  const lab=createLab(game.connection,async config=>{
    const first=++launches===1;
    const p=await fixture('group',undefined,objects,first||fault==='same session'?'first':'second')(config);
    if(!first){
      const write=p.child.stdin.write.bind(p.child.stdin);
      p.child.stdin.write=line=>{
        if(JSON.parse(line).method==='session/prompt')secondPrompts++;
        return write(line);
      };
      return p;
    }
    return {...p,async cleanup(){
      p.cleanup();
      if(fault==='cleanup')throw Error('cleanup failed');
      if(fault==='stop')el('oc-stop').onclick();
      if(fault==='changed world')await request('/command','POST',{type:'build',...objects[0],position:{x:10,y:1,z:2}});
    }};
  });
  t.after(()=>lab.stop());
  const {h,el,request,project,propose,posts}=await workshopGame(game,lab);
  await propose(0);
  await el('oc-apply').onclick();
  await request('/capabilities/activate','POST',{operationId:randomUUID(),worldId:project.worldId,
    catalogVersion:1,capabilityId:'lamp',action:'build',actionVersion:1});
  await h.context.poll();
  el('oc-new-chat').checked=true;el('oc-new-chat').onchange();
  el('oc-again').checked=true;el('oc-again').onchange();
  assert.equal(el('oc-more').disabled,false);
  await el('oc-more').onclick();
  await el('oc-more').onclick();
  assert.equal(el('oc-apply').hidden,true);
  assert.equal(el('oc-follow').hidden,true);
  assert.equal(posts.length,1);
  assert.equal(secondPrompts,0);
  assert.equal(launches,['stop','cleanup'].includes(fault)?1:2);
});

async function exerciseCopy(game,h,el,request,mode,check) {
  await delay(1050);
  await h.run('syncPersonalBlueprintContext(worldState)');
  const before=await game.state();
  const [, ,button,lamp]=before.objects;
  const capture={worldId:before.worldId,catalogVersion:before.catalogVersion,
    expectedRevision:before.revision,objectIds:[button.id,lamp.id]};
  const other=await request('/blueprints','POST',capture);
  if(mode==='selection')assert.ok(await h.run('refreshPersonalBlueprints()'));
  const calls=[],rpc=h.context.bridge.openCode;
  h.context.bridge.openCode=(action,value)=>{
    if(action==='pair-preview' && mode==='substitution')value.blueprintId=other.id;
    return rpc(action,value);
  };
  h.context.request=async(path,method,body)=>{
    if(path.endsWith('/apply')){
      calls.push(structuredClone(body));
      if(mode.startsWith('before-'))throw Error('lost before placement');
    }
    const result=await request(path,method,body);
    if(path.endsWith('/apply')&&mode==='lost')throw Error('lost after placement');
    return result;
  };
  h.context.objectMesh=o=>({o,traverse(){}});
  h.context.scene.add=()=>{};
  const save=el('oc-copy-save'),consent=el('oc-copy-consent'),ask=el('oc-copy-request');
  assert.equal(el('oc-copy').hidden,false,el('oc-status').textContent);
  const saving=save.onclick();await save.onclick();await saving;
  assert.equal(consent.disabled,false,el('oc-status').textContent);
  const list=(await request('/blueprints')).blueprints;
  assert.equal(list.length,2);
  const saved=list.find(b=>b.id!==other.id);
  assert.equal(h.run('selectedPersonalBlueprintId'),saved.id);
  assert.deepEqual(saved.members[0].link,{kind:'button_lamp_rule',targetLocalId:'m1',durationSeconds:1,enabled:true});
  await ask.onclick();
  assert.equal(h.run('personalBlueprintPreview'),null);
  consent.checked=true;consent.onchange();
  const pending=ask.onclick();
  await ask.onclick();
  await pending;
  assert.equal(calls.length,0);
  assert.equal((await game.state()).revision,before.revision);
  const preview=h.run('personalBlueprintPreview');
  if(mode==='substitution'){
    assert.equal(preview,null);
    assert.equal(el('oc-copy').hidden,true);
    return;
  }
  assert.ok(preview,el('oc-status').textContent);
  assert.equal(preview.blueprintId,saved.id);
  assert.equal(preview.meshes.length,2);
  assert.equal(preview.apply.rotation,90);
  check?.([saved.id,other.id,preview.apply.operationId]);
  if(mode==='cancel')await h.run('cancelPersonalBlueprintPlacement()');
  if(mode==='stop')el('oc-stop').onclick();
  if(mode==='selection'){
    el('personal-blueprint-select').value=other.id;
    await el('personal-blueprint-select').listeners.change();
    assert.equal(h.run('selectedPersonalBlueprintId'),other.id);
    assert.equal(el('personal-blueprint-select').value,other.id);
    assert.equal(h.run('personalBlueprintVersionsBlueprintId'),other.id);
  }
  if(mode==='version-selection'){
    await request('/blueprints/'+saved.id+'/versions','POST',{...capture,expectedBlueprintVersion:1});
    assert.ok(await h.run('refreshPersonalBlueprintVersions(selectedPersonalBlueprintId,1)'));
    el('personal-blueprint-version-select').value='2';
    el('personal-blueprint-version-select').listeners.change();
    assert.equal(h.run('selectedPersonalBlueprintVersionRecord().version'),2);
    assert.equal(el('personal-blueprint-version-select').value,'2');
  }
  if(mode==='version')await request('/blueprints/'+saved.id+'/versions','POST',{...capture,expectedBlueprintVersion:1});
  if(mode==='stale')await request('/command','POST',{type:'move',position:{x:0,y:0,z:0}});
  const apply=h.run('applyPersonalBlueprintPlacement()');
  await h.run('applyPersonalBlueprintPlacement()');
  await apply;
  assert.equal(h.run('personalBlueprintPreview'),null);
  if(!['success','lost'].includes(mode)&&!mode.startsWith('before-')){
    assert.equal(calls.length,0);
    return;
  }
  assert.deepEqual(calls,[structuredClone(preview.apply)]);
  if(mode==='before-pair')await request('/command','POST',{type:'update',id:lamp.id,intensity:3,expected:{intensity:2}});
  if(mode==='before-version'||mode==='lost'){
    const next=await request('/blueprints/'+saved.id+'/versions','POST',{
      ...capture,expectedRevision:(await game.state()).revision,expectedBlueprintVersion:1});
    assert.equal(next.version,2);
  }
  return {id:saved.id,body:calls[0],lost:mode!=='success',mode};
}

for(const copy of ['substitution','cancel','stop','selection','version-selection','version','stale','lost','before-unchanged','before-pair','before-version']) test('saved pair placement: '+copy,async t=>{
  const game=await world(t);
  let launches=0;
  const lab=createLab(game.connection,config=>fixture(++launches===1?'group':'copy')(config));
  try {
    await twoReceipts(game,lab,()=>assert.equal(launches,1),{t,mode:'success',copy});
    assert.equal(launches,copy==='substitution'?1:2);
  } finally {await lab.stop();}
});

let pinnedZip;
for(const route of ['same','pair','copy']) test('Windows Actions: pinned ACP with a loopback-only provider, no title or fallback, second chat='+route, {
  skip:process.platform!=='win32' || process.env.GITHUB_ACTIONS!=='true',timeout:180000
},async t=>{
  const root='C:\\TUS-Lab-'+randomBytes(6).toString('hex');
  await mkdir(root);
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10}));
  const directory=path.join(root,'profile');
  assert.ok(newLabProfile(directory));
  assert.equal(newLabProfile(directory),false);
  if(!pinnedZip){
    const zip=await fetch('https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-windows-x64.zip',
      {signal:AbortSignal.timeout(60000)});
    assert.equal(zip.status,200);
    pinnedZip=new Uint8Array(await zip.arrayBuffer());
  }
  await writeFile(path.join(root,'opencode-windows-x64.zip'),pinnedZip);
  const newChat=route==='pair',askRain=route!=='same';
  if(route==='copy')pinnedZip=undefined;
  const requests=[],payloads=[];
  let group=false,privateLeak=false,briefSeen=false;
  const provider=createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    payloads.push(raw);
    const names=body.tools?.map(tool=>tool.function.name).sort();
    requests.push({path:req.url,model:body.model,names});
    privateLeak ||= /PRIVATE_|local-player/.test(raw);
    briefSeen ||= raw.includes(brief.toLowerCase());
    const rain=askRain && requests.length===7;
    // The single text answer adds one provider request before the timer and copy.
    const index=requests.length-(askRain && requests.length>=7?1:0);
    const name=index===7||index===9?'tus_world_preview':['tus_world_state',group?'tus_world_preview':'tus_world_action'][index<=3?index-1:index-4];
    const send=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
      id:'chatcmpl-'+index,object:'chat.completion.chunk',created:1720000000,model:'fixture',
      choices:[{index:0,delta,finish_reason}]
    })+'\n\n');
    res.writeHead(200,{'content-type':'text/event-stream'});
    send({role:'assistant'});
    if (name) send({tool_calls:[{index:0,id:'call_'+index,type:'function',function:{name,arguments:index===9?JSON.stringify({anchor:{x:8,y:0.5,z:5},rotation:90}):index===7?JSON.stringify({durationSeconds:1}):name==='tus_world_preview'?JSON.stringify({objects:index===5?pair:objects}):'{}'}}]});
    else send({content:rain?'The rain sensor is absent in this catalog. A button timer can control the lamp but cannot detect rain.':'Preview ready.'});
    send({},name?'tool_calls':'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(()=>{provider.close();provider.closeAllConnections();});
  const {connection,state}=await world(t);
  const launch=(config,signal)=>{
    config.model='lab/fixture';
    config.providers={lab:{package:'@opencode/ai/providers/openai-compatible',
      settings:{baseURL:'http://127.0.0.1:'+provider.address().port+'/v1',apiKey:'synthetic'},
      models:{fixture:{capabilities:{tools:true}}}}};
    for (const rule of config.policies) if (rule.resource==='opencode') rule.resource='lab';
    return launchWindows(directory,config,signal);
  };
  if(route==='same'){
    const lab=createLab(connection,launch,'lab/fixture');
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

    requests.length=0;group=true;
    const game=await world(t);
    const workshop=await workshopGame(game,createLab(game.connection,launch,'lab/fixture'));
    await workshop.propose();
    assert.equal(privateLeak,false);
    assert.equal(briefSeen,true);
    assert.deepEqual(requests,Array(3).fill({path:'/v1/chat/completions',model:'fixture',
      names:['tus_world_preview','tus_world_state']}));
    await workshop.apply();

  }
  group=true;
  requests.length=payloads.length=0;
  const next=await world(t);
  let launches=0;
  let firstRun;
  const persistent=createLab(next.connection,async(config,signal)=>{
    launches++;
    if(firstRun){
      assert.ok(firstRun.child.exitCode!==null || firstRun.child.signalCode);
      await assert.rejects(stat(path.dirname(firstRun.cwd)),{code:'ENOENT'});
      assert.notEqual(config.mcp.servers.tus.headers.Authorization,firstRun.key);
    }
    const p=await launch(config,signal);
    firstRun??={...p,key:config.mcp.servers.tus.headers.Authorization};
    return p;
  },'lab/fixture');
  t.after(()=>persistent.stop());
  try {
    const protectedValues=[];
    await twoReceipts(next,persistent,privateValues=>{
      protectedValues.push(...privateValues);
      assert.equal(launches,newChat?2:1);
      assert.equal(privateLeak,false);
      assert.equal(payloads.some(payload=>privateValues.some(value=>payload.includes(value))),false);
      assert.deepEqual(requests,Array(6).fill({path:'/v1/chat/completions',model:'fixture',
        names:['tus_world_preview','tus_world_state']}));
      assert.ok(payloads[0].includes(brief.toLowerCase()));
      assert.equal(payloads[3].includes(brief.toLowerCase()),!newChat);
      assert.ok(payloads[3].includes('Continue this workshop'));
    },{t,mode:'success',rain:askRain?'absent':null,check:ids=>{
      assert.equal(launches,newChat?2:1);
      assert.equal(privateLeak,false);
      assert.equal(payloads.some(payload=>[...protectedValues,...ids].some(value=>payload.includes(value))),false);
      protectedValues.push(...ids);
      assert.equal(requests.length,askRain?9:8);
      if(askRain){
        assert.ok(payloads[6].includes('Can rain trigger this lamp? Catalog check: rain sensor absent'));
        assert.ok(!payloads[6].includes('Propose a short timer'));
        assert.ok(payloads[7].includes('The rain sensor is absent'));
        assert.equal(payloads[7].includes(brief.toLowerCase()),!newChat);
        assert.ok(payloads[7].includes('Continue this workshop'));
      }
      if(newChat)for(const raw of payloads.slice(3)){
        assert.ok(!raw.includes(brief.toLowerCase()) && !raw.includes('Synthetic design brief:'));
        assert.ok(!raw.includes(path.basename(path.dirname(firstRun.cwd))) && !raw.includes(firstRun.key));
      }
      assert.equal(payloads[6].includes(brief.toLowerCase()),!newChat);
      assert.ok(payloads[6].includes('Continue this workshop') &&
        payloads[askRain?7:6].includes('Propose a short timer'));
    },copy:route==='copy'?'success':null,checkCopy:ids=>{
      assert.equal(launches,2);
      assert.equal(privateLeak,false);
      assert.equal(requests.length,11);
      for(const event of requests.slice(9))assert.deepEqual(event,{path:'/v1/chat/completions',model:'fixture',names:['tus_world_preview']});
      assert.ok(payloads[9].includes('Relative shapes'));
      for(const raw of payloads.slice(9)){
        assert.doesNotMatch(raw,/Can rain trigger|rain sensor|cannot detect rain/i);
        for(const value of [...protectedValues,...ids,brief.toLowerCase(),'Synthetic design brief','Continue this workshop',
          'Propose a short timer',firstRun.key,path.basename(path.dirname(firstRun.cwd))])assert.ok(!raw.includes(value));
      }
    }},newChat);
  } finally {await persistent.stop();}
});
