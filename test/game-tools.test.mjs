import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createWorldServer} from '../src/server.mjs';
import {WORLD_TOOLS} from '../src/codex.mjs';
import * as gameTools from '../src/game-tools.mjs';
const {executeGameTool}=gameTools;
async function approvedBuild(session,objects,threadId='thread-1') {
 const preview=await session.execute({name:'world_preview',threadId,arguments:{objects}});
 const proposal=JSON.parse(preview.contentItems[0].text);session.decide(proposal.previewId,'apply',threadId);
 return session.execute({name:'world_apply',threadId,arguments:{previewId:proposal.previewId}});
}
test('agent builds only after an explicit in-game approval and server enforces roles',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-tool-'));
 const users={'builder-secret-12345':{id:'one',role:'builder'},'viewer-secret-12345':{id:'two',role:'viewer'}};
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const connection={url:'http://127.0.0.1:'+server.address().port,token:'builder-secret-12345'};
 const design={objectType:'bridge',position:{x:0,y:1,z:0},size:{x:10,y:1,z:3},color:'#123456'};
 const session=gameTools.createGameToolSession(connection);
 try {
  const preview=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:[design]}});assert.equal(preview.success,true);
  const id=JSON.parse(preview.contentItems[0].text).previewId;
  assert.equal((await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+connection.token}})).json()).objects.length,0);
  session.decide(id,'apply','thread-1');
  const result=await session.execute({name:'world_apply',threadId:'thread-1',arguments:{previewId:id}});assert.equal(result.success,true);
  const deniedSession=gameTools.createGameToolSession({...connection,token:'viewer-secret-12345'});
  const deniedPreview=await deniedSession.execute({name:'world_preview',threadId:'thread-2',arguments:{objects:[design]}});
  deniedSession.decide(JSON.parse(deniedPreview.contentItems[0].text).previewId,'apply','thread-2');
  assert.equal((await deniedSession.execute({name:'world_apply',threadId:'thread-2',arguments:{previewId:JSON.parse(deniedPreview.contentItems[0].text).previewId}})).success,false);
  assert.equal((await executeGameTool({name:'world_command',arguments:{command:{type:'build',...design}}},connection)).success,false);
  assert.equal((await executeGameTool({name:'execute_code',arguments:{}},connection)).success,false);
  const state=await executeGameTool({name:'world_state',arguments:{}},{...connection,token:'viewer-secret-12345'});
  assert.equal(JSON.parse(state.contentItems[0].text).objects.length,1);
 } finally {session.clear();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('catalog-bound single construction remains a preview until its exact server payload is applied',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-catalog-action-'));
 const token='builder-secret-12345',server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'alice',role:'builder'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const connection={url:'http://127.0.0.1:'+server.address().port,token};
 const call=(name,args={})=>executeGameTool({name,arguments:args},connection);
 const read=value=>JSON.parse(value.contentItems[0].text);
 try {
  const catalogResult=await call('world_catalog'),catalog=read(catalogResult);assert.equal(catalogResult.success,true);
  assert.ok(catalog.capabilities.some(capability=>capability.id==='block'&&capability.actions.includes('build')));
  const binding={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'block',action:'build'};
  const schemaResult=await call('world_schema',binding),schema=read(schemaResult);assert.equal(schemaResult.success,true);
  assert.deepEqual(schema.inputSchema.required,['position','size','color']);
  const input={position:{x:3,y:1,z:4},size:{x:2,y:2,z:2},color:'#3366cc'};
  const previewResult=await call('world_action',{...binding,input}),preview=read(previewResult);assert.equal(previewResult.success,true);
  assert.deepEqual(preview.apply,{...binding,input});
  assert.deepEqual(preview.preview,{objectType:'block',...input});
  const before=await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
  assert.equal(before.objects.length,0,'catalog, schema and preview do not persist a build');
  const applied=await fetch(connection.url+'/action',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(preview.apply),redirect:'error'});
  assert.equal(applied.status,200);const result=await applied.json();
  assert.equal(result.object.type,'block');assert.equal(result.revision,1);
  const after=await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
  assert.equal(after.objects.length,1);assert.equal(after.objects[0].ownerId,'alice');
 } finally {await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('agent update requires expected values and blocks direct button rules before any network request',async(t)=>{
 const fetch=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Network must not be reached.');});
 for(const expected of [undefined,null,[],{},'old']) {
  const result=await executeGameTool({name:'world_command',arguments:{command:{type:'update',id:'one',color:'#ffffff',expected}}},{url:'http://127.0.0.1:1',token:'unused'});
  assert.equal(result.success,false);assert.match(result.contentItems[0].text,/Update requires expected/);
 }
 const ruleResult=await executeGameTool({name:'world_command',arguments:{command:{type:'update',id:'button',rule:{lampId:'lamp',durationSeconds:10,enabled:true},expectedVersion:1,expectedTargetVersion:2,expected:{rule:null}}}},{url:'http://127.0.0.1:1',token:'unused'});
 assert.equal(ruleResult.success,false);assert.match(ruleResult.contentItems[0].text,/Button lamp rules must use the catalog preview and player Apply/);
 assert.equal(fetch.mock.callCount(),0);
});

test('agent edit tools preserve server validation and optimistic conflicts',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'tus-tool-edit-'));
  const token='builder-secret-12345';
  const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'one',role:'builder'}}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const connection={url:'http://127.0.0.1:'+server.address().port,token};
  const session=gameTools.createGameToolSession(connection);
  const command=c=>executeGameTool({name:'world_command',arguments:{command:c}},connection);
  try {
   const invalid=await command({type:'build',position:{x:0,y:0,z:0}});assert.equal(invalid.success,false);
   const built=await approvedBuild(session,[{objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#112233'}]);
   const object=JSON.parse(built.contentItems[0].text).objects[0];
   const edited=await command({type:'update',id:object.id,color:'#334455',expected:{color:'#112233'}});assert.equal(edited.success,true);
   const stale=await command({type:'update',id:object.id,color:'#ffffff',expected:{color:'#112233'}});assert.equal(stale.success,false);assert.match(stale.contentItems[0].text,/conflict/);
   const forbidden=await command({type:'update',id:object.id,color:'#ffffff',ownerId:'other',expected:{color:'#334455'}});assert.equal(forbidden.success,false);
   const state=await executeGameTool({name:'world_state'},connection);
   assert.equal(JSON.parse(state.contentItems[0].text).objects[0].color,'#334455');
  } finally {session.clear();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
 });

test('legacy group preview accepts 32 objects and rejects 33 without losing the valid pending group',async t=>{
 const fetchMock=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Network must not be reached.');});
 const session=gameTools.createGameToolSession({url:'http://127.0.0.1:1',token:'unused'});
 const design={objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#3366cc'};
 const group=Array.from({length:32},()=>({...design}));
 const accepted=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:group}});
 assert.equal(accepted.success,true);const previewId=JSON.parse(accepted.contentItems[0].text).previewId;
 assert.equal(JSON.parse(accepted.contentItems[0].text).objects.length,32);
 const oversized=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:[...group,design]}});
 assert.equal(oversized.success,false);assert.match(oversized.contentItems[0].text,/1–32 explicit object designs/);
 assert.equal(fetchMock.mock.callCount(),0);assert.doesNotThrow(()=>session.decide(previewId,'apply','thread-1'));session.clear();
});

test('world_preview rejects malformed designs without contacting the server',async t=>{
 const fetchMock=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Network must not be reached.');});
 const session=gameTools.createGameToolSession({url:'http://127.0.0.1:1',token:'unused'});
 const design={objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#3366cc'};
 const invalid=[
  {...design,position:{x:1e9,y:0,z:0}},{...design,size:{x:0,y:2,z:2}},{...design,color:'invalid'},
  {...design,extra:'field'},{...design,objectType:'unknown'},{...design,position:{x:0,y:0}},
  {...design,objectType:'stairs',direction:'up'},
 ];
 for(const object of invalid){
  const result=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:[object]}});
  assert.equal(result.success,false);
 }
 assert.equal((await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:[]}})).success,false);
 assert.equal((await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:[design],extra:true}})).success,false);
 assert.equal((await executeGameTool({name:'world_build',arguments:design},{url:'http://127.0.0.1:1',token:'unused'})).success,false);
 assert.equal(fetchMock.mock.callCount(),0);session.clear();
});

test('approved stair and ramp preview applies as one group with saved directions',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-oriented-build-'));
 const token='builder-secret-12345';
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'alice',role:'builder'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const connection={url:'http://127.0.0.1:'+server.address().port,token},session=gameTools.createGameToolSession(connection),threadId='thread-1';
 try {
  const designs=[['stairs','east'],['ramp','north']].map(([objectType,direction],index)=>({objectType,direction,position:{x:index*10,y:1,z:0},size:{x:8,y:2,z:4},color:'#3366cc'}));
  const preview=await session.execute({name:'world_preview',threadId,arguments:{objects:designs}});assert.equal(preview.success,true);
  const previewId=JSON.parse(preview.contentItems[0].text).previewId;
  assert.equal((await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token}})).json()).objects.length,0);
  assert.equal((await session.execute({name:'world_apply',threadId,arguments:{previewId}})).success,false);
  assert.throws(()=>session.decide(previewId,'apply','other-thread'),/thread|conversation/i);
  session.decide(previewId,'apply',threadId);
  const result=await session.execute({name:'world_apply',threadId,arguments:{previewId}});assert.equal(result.success,true);
  assert.deepEqual(JSON.parse(result.contentItems[0].text).objects.map(({type,direction})=>({type,direction})),[{type:'stairs',direction:'east'},{type:'ramp',direction:'north'}]);
  const missing={...designs[1]};delete missing.direction;
  assert.equal((await session.execute({name:'world_preview',threadId,arguments:{objects:[missing]}})).success,false);
  const state=JSON.parse((await executeGameTool({name:'world_state'},connection)).contentItems[0].text);
  assert.deepEqual(state.objects.map(({type,direction})=>({type,direction})),[{type:'stairs',direction:'east'},{type:'ramp',direction:'north'}]);
 } finally {session.clear();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('scene snapshots preserve uphill directions for stair and ramp context',()=>{
 const shapes=[['stairs','east'],['ramp','north']].map(([type,direction],index)=>({...sceneObject(type,{x:index*2,y:1,z:0}),type,direction}));
 const state=sceneWorld(shapes);
 const snapshot=gameTools.captureSceneSnapshot(state,sceneView(), 'connection-1');
 assert.deepEqual(snapshot.objects.map(({type,direction})=>({type,direction})),shapes.map(({type,direction})=>({type,direction})));
});

const sceneCamera = {
  position:{x:0,y:2,z:10}, target:{x:0,y:2,z:0},
  fov:42, aspect:1.5, near:0.1, far:220,
  viewport:{width:900,height:600},
};
const sceneObject = (id, position) => ({
  id, type:'block', ownerId:'alice', color:'#123456',
  position, size:{x:1,y:1,z:1}, blocksMovement:true, supportsPlayer:true,
});
const sceneWorld = (objects, players = []) => ({
  version:1, revision:7, objects,
  players:[{id:'alice',position:{x:0,y:0,z:0},velocityY:0},...players],
  me:{id:'alice',role:'builder'}, mechanics:['block','bridge','port'],
});
const sceneView = (revision=7, selectedIds=[]) => ({revision,selectedIds,camera:structuredClone(sceneCamera)});

test('scene snapshots distinguish camera-frustum objects from selected objects', () => {
  assert.equal(typeof gameTools.captureSceneSnapshot, 'function', 'scene snapshot helper must be implemented');
  const state = sceneWorld([
    sceneObject('visible', {x:0,y:0,z:0}),
    sceneObject('selected-behind-camera', {x:0,y:2,z:12}),
  ]);
  const snapshot = gameTools.captureSceneSnapshot(state, sceneView(7,['selected-behind-camera']), 'connection-1');
  assert.equal(snapshot.worldConnectionId, 'connection-1');
  assert.equal(snapshot.revision, 7);
  assert.deepEqual(snapshot.selectedIds, ['selected-behind-camera']);
  assert.equal(snapshot.objects.find(o => o.id === 'visible').inCameraView, true);
  assert.equal(snapshot.objects.find(o => o.id === 'selected-behind-camera').inCameraView, false);
  assert.equal(snapshot.objects.find(o => o.id === 'selected-behind-camera').selected, true);
  assert.equal(snapshot.totalObjectCount, 2);
  assert.equal(snapshot.objectsTruncated, false);
  assert.equal(JSON.stringify(snapshot).includes('token'), false);
});

test('scene snapshots bound context and never silently drop selected IDs', () => {
  assert.equal(typeof gameTools.captureSceneSnapshot, 'function', 'scene snapshot helper must be implemented');
  const visible = Array.from({length:70}, (_,i) => sceneObject(`visible-${i}`, {x:(i%5)*0.2,y:2,z:0}));
  const selected = sceneObject('selected-outside-view', {x:100,y:2,z:0});
  const players = Array.from({length:40}, (_,i) => ({id:`player-${i}`,position:{x:i,y:0,z:0}}));
  const snapshot = gameTools.captureSceneSnapshot(sceneWorld([...visible,selected],players), sceneView(7,['selected-outside-view']), 'connection-1');
  assert.equal(snapshot.objects.length, 64);
  assert.equal(snapshot.objectsTruncated, true);
  assert.equal(snapshot.totalObjectCount, 71);
  assert.equal(snapshot.objects.some(o => o.id === 'selected-outside-view' && o.selected), true);
  assert.equal(snapshot.players.length <= 32, true);
  assert.equal(snapshot.playersTruncated, true);
});

test('scene capture rejects stale revisions, invalid cameras, and missing selections', () => {
  assert.equal(typeof gameTools.captureSceneSnapshot, 'function', 'scene snapshot helper must be implemented');
  const state = sceneWorld([sceneObject('existing',{x:0,y:0,z:0})]);
  assert.throws(() => gameTools.captureSceneSnapshot(state, sceneView(6,[]), 'connection-1'), /revision/i);
  assert.throws(() => gameTools.captureSceneSnapshot(state, sceneView(7,['missing']), 'connection-1'), /selected/i);
  const invalid = sceneView();
  invalid.camera.position.x = Infinity;
  assert.throws(() => gameTools.captureSceneSnapshot(state, invalid, 'connection-1'), /camera|finite/i);
});

test('world_state returns the latest authoritative state and scopes it to this connection', async () => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'tus-tool-scene-'));
  const connection={url:'',token:'builder-secret-12345',connectionId:'connection-1'};
  const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[connection.token]:{id:'alice',role:'builder'}}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));connection.url=`http://127.0.0.1:${server.address().port}`;
  const session=gameTools.createGameToolSession(connection);
  try {
    await approvedBuild(session,[{objectType:'block',position:{x:0,y:1,z:0},size:{x:1,y:1,z:1},color:'#123456'}]);
    const before=JSON.parse((await executeGameTool({name:'world_state'},connection)).contentItems[0].text);
    assert.equal(before.worldConnectionId,'connection-1');
    assert.equal(before.objects.length,1);
    const later=await approvedBuild(session,[{objectType:'bridge',position:{x:3,y:1,z:0},size:{x:1,y:1,z:1},color:'#654321'}]);
    assert.equal(later.success,true);
    const current=JSON.parse((await executeGameTool({name:'world_state'},connection)).contentItems[0].text);
    assert.equal(current.worldConnectionId,'connection-1');
    assert.ok(current.revision>before.revision);
    assert.equal(current.objects.length,2);
    assert.equal(JSON.stringify(current).includes(connection.token),false);
    const otherWorld=JSON.parse((await executeGameTool({name:'world_state'},{...connection,connectionId:'connection-2'})).contentItems[0].text);
    assert.equal(otherWorld.worldConnectionId,'connection-2');
  } finally {session.clear();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});


test('agent construction remains local until a trusted approval applies the exact set once',async t=>{
 assert.equal(typeof gameTools.createGameToolSession,'function','game tools must expose a per-connection preview approval gate');
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-agent-preview-'));
 const token='builder-secret-preview-12345';
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'alice',role:'builder'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const connection={url:`http://127.0.0.1:${server.address().port}`,token,connectionId:'connection-1'};
 const session=gameTools.createGameToolSession(connection),threadId='thread-1';
 const objects=[
  {objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'bridge',position:{x:8,y:1,z:0},size:{x:10,y:1,z:3},color:'#654321'},
 ];
 try {
  const preview=await session.execute({name:'world_preview',threadId,arguments:{objects}});
  assert.equal(preview.success,true);
  const proposed=JSON.parse(preview.contentItems[0].text);
  assert.equal(typeof proposed.previewId,'string');assert.deepEqual(proposed.objects,objects);
  const state=await (await fetch(connection.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
  assert.equal(state.revision,0);assert.equal(state.objects.length,0);
  const early=await session.execute({name:'world_apply',threadId,arguments:{previewId:proposed.previewId}});
  assert.equal(early.success,false);assert.match(early.contentItems[0].text,/explicitly approve/i);
  assert.equal((await (await fetch(connection.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json()).objects.length,0);
  assert.throws(()=>session.decide(proposed.previewId,'apply','another-thread'),/thread|conversation/i);
  session.decide(proposed.previewId,'apply',threadId);
  const applied=await session.execute({name:'world_apply',threadId,arguments:{previewId:proposed.previewId}});
  assert.equal(applied.success,true);const result=JSON.parse(applied.contentItems[0].text);
  assert.equal(result.revision,1);assert.equal(result.objects.length,2);
  assert.deepEqual(result.objects.map(object=>object.ownerId),['alice','alice']);
  assert.equal((await session.execute({name:'world_apply',threadId,arguments:{previewId:proposed.previewId}})).success,false,'an approved preview is one-use');
  assert.equal((await executeGameTool({name:'world_build',arguments:objects[0]},connection)).success,false);
  assert.equal((await executeGameTool({name:'world_command',threadId,arguments:{command:{type:'build',...objects[0]}}},connection)).success,false);
  assert.equal((await executeGameTool({name:'world_command',threadId,arguments:{command:{type:'build_group',objects}}},connection)).success,false);
  const final=await (await fetch(connection.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
  assert.equal(final.revision,1);assert.equal(final.objects.length,2);
  const canceled=await session.execute({name:'world_preview',threadId,arguments:{objects:[objects[0]]}});
  const canceledId=JSON.parse(canceled.contentItems[0].text).previewId;
  session.decide(canceledId,'cancel',threadId);
  assert.equal((await session.execute({name:'world_apply',threadId,arguments:{previewId:canceledId}})).success,false);
  const unchanged=await (await fetch(connection.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
  assert.equal(unchanged.revision,1);assert.equal(unchanged.objects.length,2);
 } finally {session.clear();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});


test('agent schemas expose interactive objects and explicit versioned use commands',()=>{
 const preview=WORLD_TOOLS.find(tool=>tool.name==='world_preview').inputSchema.properties.objects.items.properties;
 for(const type of ['door','gate','button'])assert.ok(preview.objectType.enum.includes(type));
 const command=WORLD_TOOLS.find(tool=>tool.name==='world_command').inputSchema.properties.command;
 for(const type of ['set_state','use'])assert.ok(command.properties.type.enum.includes(type));
 for(const field of ['state','expectedVersion','expectedTargetVersion','usePolicy','targetId','targetState'])assert.ok(command.properties[field],field);
 for(const field of ['usePolicy','targetId','targetState'])assert.ok(command.properties.expected.properties[field],field);
});

test('approved interactive previews build doors, gates and unlinked buttons with private defaults',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-interactive-preview-'));
 const token='builder-secret-12345',server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'alice',role:'builder'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const connection={url:'http://127.0.0.1:'+server.address().port,token},session=gameTools.createGameToolSession(connection),threadId='interactive-preview';
 const designs=[
  {objectType:'door',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25},color:'#3366aa'},
  {objectType:'gate',position:{x:8,y:1,z:0},size:{x:4,y:2,z:.5},color:'#3366aa'},
  {objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25},color:'#3366aa'},
 ];
 try{
  const preview=await session.execute({name:'world_preview',threadId,arguments:{objects:designs}});
  assert.equal(preview.success,true);
  const {previewId}=JSON.parse(preview.contentItems[0].text);
  assert.equal((await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token}})).json()).objects.length,0);
  session.decide(previewId,'apply',threadId);
  assert.equal((await session.execute({name:'world_apply',threadId,arguments:{previewId}})).success,true);
  const world=await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
  assert.deepEqual(world.objects.map(object=>object.type),['door','gate','button']);
  for(const object of world.objects.filter(item=>item.type==='door'||item.type==='gate')){
   assert.equal(object.state,'closed');assert.equal(object.usePolicy,'owner_admin');assert.equal(object.version,0);
  }
  assert.equal(world.objects[2].targetId,null);assert.equal(world.objects[2].targetState,'open');assert.equal(world.objects[2].usePolicy,'owner_admin');
 }finally{session.clear();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('scene snapshots preserve validated interaction state and stable button targets',()=>{
 const door={...sceneObject('door-1',{x:0,y:1.5,z:0}),type:'door',supportsPlayer:false,state:'closed',usePolicy:'all_players',version:4};
 const button={...sceneObject('button-1',{x:1,y:.25,z:0}),type:'button',blocksMovement:false,supportsPlayer:false,targetId:'removed-door',targetState:'open',usePolicy:'owner_admin',version:3};
 const snapshot=gameTools.captureSceneSnapshot(sceneWorld([door,button]),sceneView(7,['door-1','button-1']),'connection-1');
 assert.deepEqual(snapshot.objects.map(({id,state,version,usePolicy,targetId,targetState})=>({id,state,version,usePolicy,targetId,targetState})),[
  {id:'door-1',state:'closed',version:4,usePolicy:'all_players',targetId:undefined,targetState:undefined},
  {id:'button-1',state:undefined,version:3,usePolicy:'owner_admin',targetId:'removed-door',targetState:'open'},
 ]);
});


test('lamp scene context and agent preview preserve shared lighting defaults',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-lamp-preview-'));
 const token='lamp-builder-token-12345',adminToken='lamp-admin-token-12345';
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'alice',role:'builder'},[adminToken]:{id:'root',role:'admin'}}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const connection={url:'http://127.0.0.1:'+server.address().port,token,connectionId:'alice-world'};
 const adminHeaders={Authorization:'Bearer '+adminToken,'Content-Type':'application/json'};
 const catalogResponse=await fetch(connection.url+'/catalog',{headers:adminHeaders});assert.equal(catalogResponse.status,200);
 const catalog=await catalogResponse.json();
 const activation=await fetch(connection.url+'/capabilities/activate',{method:'POST',headers:adminHeaders,body:JSON.stringify({
  operationId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,
  capabilityId:'lamp',action:'build',actionVersion:1,
 })});
 assert.equal(activation.status,200);
 const session=gameTools.createGameToolSession(connection),threadId='lamp-preview';
 const design={objectType:'lamp',position:{x:2,y:1,z:0},size:{x:1,y:2,z:1},color:'#ffcc66'};
 try{
  const before=JSON.parse((await executeGameTool({name:'world_state'},connection)).contentItems[0].text);
  assert.deepEqual(before.lighting,{version:0,ambientIntensity:2.6,sunIntensity:3.1});
  const preview=await session.execute({name:'world_preview',threadId,arguments:{objects:[design]}});
  assert.equal(preview.success,true);
  const proposal=JSON.parse(preview.contentItems[0].text);
  assert.equal(JSON.parse((await executeGameTool({name:'world_state'},connection)).contentItems[0].text).objects.length,0);
  session.decide(proposal.previewId,'apply',threadId);
  assert.equal((await session.execute({name:'world_apply',threadId,arguments:{previewId:proposal.previewId}})).success,true);
  const current=JSON.parse((await executeGameTool({name:'world_state'},connection)).contentItems[0].text);
  assert.deepEqual(current.lighting,before.lighting);
  assert.deepEqual({type:current.objects[0].type,on:current.objects[0].on,intensity:current.objects[0].intensity,range:current.objects[0].range,usePolicy:current.objects[0].usePolicy},
   {type:'lamp',on:true,intensity:2,range:8,usePolicy:'owner_admin'});
  const snapshot=gameTools.captureSceneSnapshot(current,sceneView(current.revision,[]),connection.connectionId);
  assert.deepEqual(snapshot.lighting,before.lighting);
  assert.deepEqual({on:snapshot.objects[0].on,intensity:snapshot.objects[0].intensity,range:snapshot.objects[0].range,version:snapshot.objects[0].version},
   {on:true,intensity:2,range:8,version:0});
 }finally{session.clear();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
});

test('lamp agent schema has explicit on/off state and global lighting cannot bypass local preview',async()=>{
 const preview=WORLD_TOOLS.find(tool=>tool.name==='world_preview').inputSchema.properties.objects.items.properties;
 assert.ok(preview.objectType.enum.includes('lamp'));
 const command=WORLD_TOOLS.find(tool=>tool.name==='world_command').inputSchema.properties.command;
 assert.ok(command.properties.state.enum.includes('on'));
 assert.ok(command.properties.state.enum.includes('off'));
 assert.ok(command.properties.intensity);
 assert.ok(command.properties.range);
 assert.ok(command.properties.expected.properties.intensity);
 assert.ok(command.properties.expected.properties.range);
 const result=await executeGameTool({name:'world_command',arguments:{command:{type:'set_lighting',ambientIntensity:1,sunIntensity:2,expectedVersion:0}}},
  {url:'http://127.0.0.1:1',token:'builder-secret-12345'});
 assert.equal(result.success,false);
 assert.match(result.contentItems[0].text,/local preview|in-game/i);
});

test('scene snapshots validate and preserve versioned lighting and lamp access',()=>{
 const lamp={...sceneObject('lamp-1',{x:0,y:1,z:0}),type:'lamp',blocksMovement:false,supportsPlayer:false,
  on:true,intensity:3,range:11,usePolicy:'all_players',version:4};
 const state={...sceneWorld([lamp]),lighting:{version:2,ambientIntensity:1.5,sunIntensity:2.4}};
 const snapshot=gameTools.captureSceneSnapshot(state,sceneView(7,['lamp-1']),'connection-1');
 assert.deepEqual(snapshot.lighting,state.lighting);
 assert.deepEqual({on:snapshot.objects[0].on,intensity:snapshot.objects[0].intensity,range:snapshot.objects[0].range,usePolicy:snapshot.objects[0].usePolicy,version:snapshot.objects[0].version},
  {on:true,intensity:3,range:11,usePolicy:'all_players',version:4});
 assert.throws(()=>gameTools.captureSceneSnapshot({...state,lighting:{version:-1,ambientIntensity:1,sunIntensity:2}},sceneView(),'connection-1'),/lighting/i);
 assert.throws(()=>gameTools.captureSceneSnapshot({...state,objects:[{...lamp,range:0}]},sceneView(),'connection-1'),/lamp|light/i);
});

test('saved blueprint tools only list and preview; the player handoff carries the exact body outside model output',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-blueprint-tool-')),dataPath=path.join(dir,'world.json');
 const token='builder-secret-12345',viewer='viewer-secret-12345',users={[token]:{id:'alice',role:'builder'},[viewer]:{id:'bob',role:'viewer'}};
 let server=await createWorldServer({dataPath,users}),url;
 t.after(async()=>{if(server?.listening)await server.shutdown();await rm(dir,{recursive:true,force:true});});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));url='http://127.0.0.1:'+server.address().port;
 const api=async(path,method='GET',body,auth=token)=>{
   const response=await fetch(url+path,{method,headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:method==='POST'?JSON.stringify(body):undefined,redirect:'error'});
   return {status:response.status,value:await response.json()};
 };
 const built=await api('/command','POST',{type:'build',objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'});
 assert.equal(built.status,200);
 const state=(await api('/state')).value;
 const saved=await api('/blueprints','POST',{worldId:state.worldId,catalogVersion:state.catalogVersion,expectedRevision:state.revision,objectIds:[built.value.object.id]});
 assert.equal(saved.status,200);const blueprint=saved.value,session=gameTools.createGameToolSession({url,token}),threadId='thread-1';
 try{
   const list=await session.execute({name:'world_blueprint',threadId,arguments:{action:'list'}});
   const listing=JSON.parse(list.contentItems[0].text);assert.equal(list.success,true);
   assert.deepEqual(listing,{action:'list',blueprints:[{blueprintId:blueprint.id,version:1,memberCount:1}]});
   const versions=await session.execute({name:'world_blueprint',threadId,arguments:{action:'list',blueprintId:blueprint.id}});
   assert.deepEqual(JSON.parse(versions.contentItems[0].text),{action:'list',blueprintId:blueprint.id,currentVersion:1,versions:[{version:1,memberCount:1}]});
   const previewArgs={action:'preview',blueprintId:blueprint.id,blueprintVersion:1,worldId:state.worldId,catalogVersion:state.catalogVersion,anchor:{x:10,y:0,z:10},rotation:90};
    const viewerSession=gameTools.createGameToolSession({url,token:viewer});
    const viewerPreview=await viewerSession.execute({name:'world_blueprint',threadId,arguments:previewArgs});
    assert.equal(viewerPreview.success,false,'the server remains the owner authorization boundary');
    assert.doesNotMatch(viewerPreview.contentItems[0].text,new RegExp(blueprint.id));
    viewerSession.clear();
    assert.equal((await session.execute({name:'world_blueprint',threadId,arguments:{action:'apply',blueprintId:blueprint.id}})).success,false,'world_blueprint has no agent Apply action');
   const before=(await api('/state')).value.objects.length;
   const result=await session.execute({name:'world_blueprint',threadId,arguments:previewArgs});
   assert.equal(result.success,true);const proposal=JSON.parse(result.contentItems[0].text);
   assert.deepEqual(Object.keys(proposal),['action','previewId','blueprintId','blueprintVersion','worldId','catalogVersion','anchor','rotation','objects']);
   assert.equal(Object.hasOwn(proposal,'operationId'),false);assert.equal(Object.hasOwn(proposal,'apply'),false);
   assert.doesNotMatch(result.contentItems[0].text,/operationId|objectIds|ownerId|placements|verificationEvidence|fingerprint/);
   assert.equal(Object.hasOwn(proposal.objects[0],'localId'),false);assert.equal(Object.hasOwn(proposal.objects[0],'link'),false);
   assert.equal((await api('/state')).value.objects.length,before,'server preview creates no objects');
   assert.equal((await session.execute({name:'world_apply',threadId,arguments:{previewId:proposal.previewId}})).success,false,'blueprint preview is not a world_apply preview');
   assert.throws(()=>session.decide(proposal.previewId,'apply','other-thread'),/conversation/);
   assert.deepEqual(session.decide(proposal.previewId,'cancel',threadId),{cancelled:true});
   assert.equal((await api('/state')).value.objects.length,before,'Cancel creates no objects');
   assert.throws(()=>session.decide(proposal.previewId,'apply',threadId),/no longer available/);
   const afterCancel=await session.execute({name:'world_blueprint',threadId,arguments:previewArgs});
   const second=JSON.parse(afterCancel.contentItems[0].text);
   const apply=session.decide(second.previewId,'apply',threadId);
   assert.equal(apply.blueprintApply,true);assert.equal(apply.blueprintId,blueprint.id);assert.equal(apply.memberCount,1);
   assert.equal(apply.body.blueprintVersion,1);assert.equal(apply.body.worldId,state.worldId);assert.equal(apply.body.rotation,90);
   assert.equal((await api('/state')).value.objects.length,before,'claiming the body for the renderer does not Apply');
   assert.throws(()=>session.decide(second.previewId,'apply',threadId),/no longer available/);
   assert.equal((await api('/blueprints','GET',undefined,viewer)).value.blueprints.length,0);
   assert.equal(WORLD_TOOLS.find(tool=>tool.name==='world_blueprint').inputSchema.properties.action.enum.includes('apply'),false);
 }finally{session.clear();}
});
