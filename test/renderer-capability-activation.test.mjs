import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { createWorldServer } from '../src/server.mjs';
import { WORLD_TOOLS } from '../src/codex.mjs';
import { rendererHarness } from './support/renderer-harness.mjs';

function worldRequestHandlerSource(main) {
  const start=main.indexOf("  handle('world:request', async("),end=main.indexOf("\n  handle('codex:disconnect'",start);
  assert.ok(start>=0&&end>start,'the main-process world request handler is present');
  return main.slice(start,end);
}
function waitForSignal(promise,label) {
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),5000);})]).finally(()=>clearTimeout(timer));
}
function registerWorldRequest(source,fetchImpl) {
  let requestHandler;
  runInNewContext(source,{
    handle:(name,callback)=>{assert.equal(name,'world:request');requestHandler=callback;},
    serverUrl:value=>new URL(value).origin,fetch:fetchImpl,AbortSignal,URL,
  });
  return requestHandler;
}
function activationUI(url,token,state,requestHandler) {
  const h=rendererHarness();
  h.run('let settings='+JSON.stringify({serverUrl:url,token})+';let worldState='+JSON.stringify(state)+';let role='+JSON.stringify(state.me.role)+';'+
    'let lampBuildCatalogKey=null,lampBuildCatalog=null,lampBuildCatalogLoading=false,lampBuildCatalogError=false,lampBuildCatalogPromise=null,lampBuildActivationPending=null,lampBuildAccessFeedback=null;');
  h.context.crypto={randomUUID:()=> '22222222-2222-4222-8222-222222222222'};
  h.context.bridge={request:requestHandler};
  h.load("function request(path, method = 'GET', body) {",'function avatar(');
  h.load('function lampBuildActionInstalled(','function labelTexture(');
  return h;
}
const operationId='11111111-1111-4111-8111-111111111120';
test('admin activation reaches the server once through UI and IPC; builder waits and a lost reply is reconciled without construction',{timeout:10000},async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tus-lamp-activation-')),dataPath=path.join(dir,'world.json');
  const users={'activation-admin-token':{id:'local-admin',role:'admin'},'activation-builder-token':{id:'builder',role:'builder'}};
  const server=await createWorldServer({dataPath,users});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let releaseAdminCatalog=()=>{};
  t.after(async()=>{releaseAdminCatalog();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});await rm(dir,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port,adminToken='activation-admin-token',builderToken='activation-builder-token',calls=[];
  let loseNextAdminActivationReply=false,holdNextAdminCatalog=false,markAdminCatalogStarted;
  const adminCatalogStarted=new Promise(resolve=>{markAdminCatalogStarted=resolve;});
  const adminCatalogGate=new Promise(resolve=>{releaseAdminCatalog=resolve;});
  const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8');
  const requestHandler=registerWorldRequest(worldRequestHandlerSource(main),async(target,init)=>{
    const route=new URL(target).pathname,token=init.headers.Authorization;
    calls.push({route,method:init.method,token,body:init.body?JSON.parse(init.body):undefined});
    const response=await fetch(target,init);
    if(holdNextAdminCatalog&&route==='/catalog'&&token==='Bearer '+adminToken){
      holdNextAdminCatalog=false;markAdminCatalogStarted();await adminCatalogGate;
    }
    if(loseNextAdminActivationReply&&route==='/capabilities/activate'&&token==='Bearer '+adminToken){
      loseNextAdminActivationReply=false;throw new Error('test reply dropped after server write');
    }
    return response;
  });
  const readState=async token=>(await fetch(url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
  const adminState=await readState(adminToken),builderState=await readState(builderToken);
  const builder=activationUI(url,builderToken,builderState,requestHandler);
  await builder.run('updateLampBuildAccess(worldState)');
  assert.match(builder.element('lamp-build-access-status').textContent,/waiting for a world admin/i);
  assert.equal(builder.element('lamp-build-access-action').hidden,true);
  const denied=await requestHandler({serverUrl:url,token:builderToken,method:'POST',path:'/capabilities/activate',body:{
    operationId,worldId:builderState.worldId,catalogVersion:builderState.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1,
  }});
  assert.deepEqual(JSON.parse(JSON.stringify(denied)),{activationRefused:true,error:'forbidden'});
  assert.equal((await readState(adminToken)).revision,0);
  const admin=activationUI(url,adminToken,adminState,requestHandler);
  await admin.run('updateLampBuildAccess(worldState)');
  assert.match(admin.element('lamp-build-access-status').textContent,/installed but inactive/i);
  assert.equal(admin.element('lamp-build-access-action').hidden,false);
  holdNextAdminCatalog=true;loseNextAdminActivationReply=true;
  const click=admin.element('lamp-build-access-action').listeners.click();
  await waitForSignal(adminCatalogStarted,'Timed out waiting for the controlled admin catalog request.');
  const duplicateClick=admin.element('lamp-build-access-action').listeners.click();
  assert.equal(admin.element('lamp-build-access-action').disabled,true);
  releaseAdminCatalog();
  await Promise.all([click,duplicateClick]);
  assert.match(admin.element('lamp-build-access-status').textContent,/enabled in this world/i);
  assert.equal(calls.filter(call=>call.route==='/capabilities/activate'&&call.method==='POST'&&call.token==='Bearer '+adminToken).length,1);
  const adminRequests=calls.filter(call=>call.token==='Bearer '+adminToken).map(call=>call.method+' '+call.route);
  assert.deepEqual(adminRequests,['GET /catalog','GET /catalog','POST /capabilities/activate','GET /catalog']);
  assert.equal(calls.some(call=>['/command','/action','/preview'].includes(call.route)),false);
  const after=await readState(adminToken);
  assert.equal(after.catalog.some(item=>item.id==='lamp'&&item.actions.includes('build')),true);
  assert.equal(after.objects.length,0,'activation never starts construction');
});

test('a stale catalog response after a world switch cannot activate either world',{timeout:10000},async t=>{
  const stateA={worldId:'world-a',catalogVersion:1,catalog:[],me:{id:'admin',role:'admin'}};
  const stateB={worldId:'world-b',catalogVersion:1,catalog:[],me:{id:'admin',role:'admin'}};
  const catalogA={worldId:'world-a',catalogVersion:1,installedActions:[{capabilityId:'lamp',action:'build',actionVersion:1}],capabilities:[{id:'lamp',actions:[]}],activations:[]};
  const catalogB={worldId:'world-b',catalogVersion:1,installedActions:[],capabilities:[{id:'lamp',actions:[]}],activations:[]};
  let releaseOldCatalog=()=>{},markOldCatalogStarted;
  const oldCatalogStarted=new Promise(resolve=>{markOldCatalogStarted=resolve;}),calls=[];
  t.after(()=>releaseOldCatalog(catalogA));
  const requestHandler=request=>{
    calls.push({serverUrl:request.serverUrl,path:request.path,method:request.method});
    if(request.path!=='/catalog')return Promise.reject(new Error('unexpected test request'));
    if(request.serverUrl==='http://world-a')return new Promise(resolve=>{releaseOldCatalog=resolve;markOldCatalogStarted();});
    return Promise.resolve(catalogB);
  };
  const h=activationUI('http://world-a','test-token',stateA,requestHandler);
  h.run('lampBuildCatalogKey=lampBuildAccessKey(worldState);lampBuildCatalog='+JSON.stringify(catalogA)+';');
  await waitForSignal(h.run('updateLampBuildAccess(worldState)'),'Initial world access render did not settle.');
  const click=h.element('lamp-build-access-action').listeners.click();
  await waitForSignal(oldCatalogStarted,'Timed out waiting for the stale catalog request.');
  h.run('settings.serverUrl="http://world-b";worldConnectionGeneration=1;worldState='+JSON.stringify(stateB)+';role="admin";');
  await waitForSignal(h.run('updateLampBuildAccess(worldState)'),'New-world catalog read did not settle within 5 seconds.');
  releaseOldCatalog(catalogA);
  await waitForSignal(click,'Stale-world activation did not settle after the old catalog was released.');
  assert.equal(calls.some(call=>call.method==='POST'),false);
  assert.match(h.element('lamp-build-access-status').textContent,/does not support lamp\/build v1/i);
  assert.equal(h.element('lamp-build-access-action').hidden,true);
});

test('changing only codexPath keeps a delayed or unknown activation read-only for the same player and world',{timeout:10000},async()=>{
  const state={worldId:'world-a',catalogVersion:1,catalog:[],me:{id:'admin',role:'admin'}};
  const catalog={worldId:state.worldId,catalogVersion:1,installedActions:[{capabilityId:'lamp',action:'build',actionVersion:1}],capabilities:[{id:'lamp',actions:[]}],activations:[]};
  const calls=[];
  let started,release;
  const sending=new Promise(resolve=>{started=resolve;}),reply=new Promise(resolve=>{release=resolve;});
  const h=activationUI('http://world-a','test-token',state,async request=>{
    calls.push(request.method+' '+request.path);
    if(request.path==='/catalog')return catalog;
    if(request.path==='/capabilities/activate'){started();await reply;throw new Error('lost response');}
    throw new Error('unexpected request');
  });
  h.run("Object.assign(settings,{workspacePath:'/workspace',codexPath:'/old'});let connected=false,busy=false,editing=false,inspectorDirty=false,scene=null,moveStarts=new Map();function updateChatControls(){}");
  h.load('function readSettings() {', "$('save-world').addEventListener");
  h.context.bridge.disconnectCodex=async()=>{};
  h.context.bridge.saveSettings=async()=>{};
  h.context.poll=()=>h.run('worldState='+JSON.stringify(state)+';updateLampBuildAccess(worldState)');
  h.element('workspace').value='/workspace';
  h.element('server-url').value='http://world-a';
  h.element('token').value='test-token';
  await h.context.poll();
  const button=h.element('lamp-build-access-action'),click=button.listeners.click();
  await waitForSignal(sending,'activation was not sent');
  for(const path of ['/new','/newer']){
    h.element('codex').value=path;
    await h.run('saveSettings()');
    assert.equal(h.run('settings.codexPath'),path);
    assert.equal(button.hidden,false);
    assert.equal(button.disabled,false);
    assert.equal(button.textContent,'Check activation');
    assert.match(h.element('lamp-build-access-status').textContent,/unknown/i);
    release();await click;
    const before=calls.length;
    await button.listeners.click();
    assert.deepEqual(calls.slice(before),['GET /catalog']);
  }
  assert.deepEqual(calls.filter(call=>call!=='GET /catalog'),['POST /capabilities/activate'],'one activation and no construction');
  await h.run("worldState.me.id='other-admin';updateLampBuildAccess(worldState)");
  assert.equal(button.textContent,'Enable lamp building');
});

test('world capability activation is not exposed to game agents',()=>{
  assert.equal(WORLD_TOOLS.some(tool=>tool.name==='world_capability_activate'),false);
});
