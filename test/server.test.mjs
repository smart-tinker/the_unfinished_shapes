import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createWorldServer} from '../src/server.mjs';
import {emptyWorld,activateWorldCapability,applyCommand,createWorldBlueprint} from '../src/world.mjs';
const token='test-only-alice-token';
const adminToken='test-only-world-admin-token';
const users={[token]:{id:'alice',role:'builder'},'test-only-bob-token':{id:'bob',role:'viewer'},[adminToken]:{id:'world-admin',role:'admin'}};
const activationUsers=users;
const command={type:'build',objectType:'port',position:{x:1,y:0,z:1}};
async function fixture(t, options={}) {
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-test-')); const dataPath=path.join(dir,'world.json');
 const app=await createWorldServer({dataPath,users,port:0,...options});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();await rm(dir,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${app.address().port}`;
 const send=(body,auth=token)=>fetch(url+'/command',{method:'POST',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
 return {app,url,dataPath,send};
}
function managedClock(start=1000) {
 let time=start,id=0;const timers=new Map();
 return {
  now:()=>time,
  setTimeout(callback,delay) { const timer={id:++id,at:time+delay,callback};timers.set(timer.id,timer);return timer.id; },
  clearTimeout(handle) { timers.delete(handle); },
  pendingCount:()=>timers.size,
  async advance(milliseconds) {
   const target=time+milliseconds;let steps=0;
   while (true) {
    const due=[...timers.values()].filter(timer=>timer.at<=target).sort((a,b)=>a.at-b.at||a.id-b.id)[0];
    if (!due) break;
    if (++steps>100) throw new Error('Managed clock exceeded its timer-step guard.');
    time=due.at;timers.delete(due.id);await due.callback();
   }
   time=target;
  },
 };
}

async function activateLamp(f) {
 const catalog=await (await fetch(f.url+'/catalog',{headers:{Authorization:`Bearer ${adminToken}`}})).json();
 if(catalog.capabilities.find(entry=>entry.id==='lamp')?.actions.includes('build'))return;
 const response=await fetch(f.url+'/capabilities/activate',{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json'},
  body:JSON.stringify({operationId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,
   capabilityId:'lamp',action:'build',actionVersion:1})});
 assert.equal(response.status,200);
}
async function sendAndDropResponse(url,body,auth=token,route='/command'){
 await new Promise((resolve,reject)=>{
  const req=httpRequest(new URL(route,url),{method:'POST',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'}},res=>{
   res.on('error',()=>{});res.destroy();resolve();
  });
  req.on('error',error=>{if(['ECONNRESET','EPIPE'].includes(error.code))resolve();else reject(error);});
  req.end(JSON.stringify(body));
 });
}

test('new world identity is saved before listen and survives restart before a game command',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-world-id-')),dataPath=path.join(dir,'world.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const app=await createWorldServer({dataPath,users,port:0});t.after(async()=>{if(app.listening)await app.shutdown();});
 const savedBeforeListen=JSON.parse(await readFile(dataPath,'utf8'));
 assert.equal(savedBeforeListen.version,8);assert.equal(savedBeforeListen.catalogVersion,1);assert.deepEqual(savedBeforeListen.projects,[]);assert.deepEqual(savedBeforeListen.blueprints,[]);
 const worldId=savedBeforeListen.worldId;
 await app.start();
 const state=await (await fetch('http://127.0.0.1:'+app.address().port+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(state.worldId,worldId);assert.equal(state.revision,0);
 await app.shutdown();
 const restarted=await createWorldServer({dataPath,users,port:0});await restarted.start();
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restored=await (await fetch('http://127.0.0.1:'+restarted.address().port+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(restored.worldId,worldId);assert.equal(restored.revision,0);
});
test('legacy world migration is persisted before listen and preserves saved objects, players and revision',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-world-migrate-')),dataPath=path.join(dir,'world.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const legacy={version:1,revision:7,lighting:{version:2,ambientIntensity:1.4,sunIntensity:3.1},
  objects:[{id:'legacy-port',type:'port',position:{x:1,y:2,z:3},size:{x:12,y:1,z:8},color:'#abcdef',ownerId:'alice',blocksMovement:true,supportsPlayer:true}],
  players:[{id:'alice',position:{x:4,y:0,z:5},velocityY:0}]};
 await writeFile(dataPath,JSON.stringify(legacy));
 const app=await createWorldServer({dataPath,users,port:0});t.after(async()=>{if(app.listening)await app.shutdown();});
 const migrated=JSON.parse(await readFile(dataPath,'utf8')),worldId=migrated.worldId;
 assert.equal(migrated.version,8);assert.equal(migrated.catalogVersion,1);assert.equal(migrated.revision,7);assert.deepEqual(migrated.projects,[]);assert.deepEqual(migrated.blueprints,[]);
 assert.deepEqual(migrated.objects,legacy.objects);assert.deepEqual(migrated.players,legacy.players);assert.deepEqual(migrated.lighting,legacy.lighting);assert.equal(migrated.activations.length,1);assert.equal(migrated.activations[0].revision,7);
 await app.start();await app.shutdown();
 const restarted=await createWorldServer({dataPath,users,port:0});await restarted.start();
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restored=await (await fetch('http://127.0.0.1:'+restarted.address().port+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(restored.worldId,worldId);assert.equal(restored.revision,7);
 assert.deepEqual(restored.objects,legacy.objects);assert.deepEqual(restored.players,legacy.players);
});
test('version two migration is persisted before listen with identity and saved state intact',async t=>{
 const f=await fixture(t);
 const original=JSON.parse(await readFile(f.dataPath,'utf8'));await f.app.shutdown();
 const v2={...original,version:2};delete v2.projects;await writeFile(f.dataPath,JSON.stringify(v2));
 const migratedServer=await createWorldServer({dataPath:f.dataPath,users,port:0});
 t.after(async()=>{if(migratedServer.listening)await migratedServer.shutdown();});
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(saved.version,8);assert.equal(saved.worldId,original.worldId);assert.equal(saved.revision,original.revision);assert.deepEqual(saved.blueprints,[]);
 assert.deepEqual(saved.objects,original.objects);assert.deepEqual(saved.projects,[]);
 await migratedServer.start();
 const projects=await (await fetch('http://127.0.0.1:'+migratedServer.address().port+'/projects',{headers:{Authorization:'Bearer '+token}})).json();
 assert.deepEqual(projects,{projects:[]});
});
test('independent server worlds keep distinct IDs at the same catalog version',async t=>{
 const first=await fixture(t),second=await fixture(t);
 const [a,b]=await Promise.all([first.url,second.url].map(url=>fetch(url+'/catalog',{headers:{Authorization:'Bearer '+token}}).then(r=>r.json())));
 assert.equal(a.catalogVersion,b.catalogVersion);assert.notEqual(a.worldId,b.worldId);
});
test('world catalog schema and preview are read-only; Apply rechecks identity, version and server permissions',async t=>{
 const f=await fixture(t),read=(route,auth=token)=>fetch(f.url+route,{headers:{Authorization:'Bearer '+auth}}),
  post=(route,body,auth=token)=>fetch(f.url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const alice=await (await read('/state')).json(),bob=await (await read('/state','test-only-bob-token')).json();
 assert.equal(alice.worldId,bob.worldId);
 const catalog=await (await read('/catalog')).json(),binding={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'port',action:'build'};
 const schema=await (await post('/schema',binding)).json();
 assert.deepEqual(schema.inputSchema.required,['position','size','color']);
 const action={...binding,input:{position:{x:1,y:0,z:1},size:{x:12,y:1,z:8},color:'#c8a570'}};
 const previewResponse=await post('/preview',action);assert.equal(previewResponse.status,200);
 const preview=await previewResponse.json();
 assert.deepEqual(preview.preview,{objectType:'port',position:action.input.position,size:action.input.size,color:action.input.color});
 assert.deepEqual(preview.apply,action);assert.equal(JSON.stringify(preview).includes('ownerId'),false);assert.equal(JSON.stringify(preview).includes('"id"'),false);
 const before=JSON.parse(await readFile(f.dataPath,'utf8'));assert.equal(before.revision,0);assert.deepEqual(before.objects,[]);
 for(const [payload,auth,code,status] of [
  [{...preview.apply,worldId:'00000000-0000-4000-8000-000000000000'},token,'wrong_world',409],
  [{...preview.apply,catalogVersion:preview.apply.catalogVersion+1},token,'stale_version',409],
  [preview.apply,'test-only-bob-token','forbidden',403],
  [{...preview.apply,input:{...preview.apply.input,ownerId:'bob'}},token,'schema_mismatch',400],
 ]) {
  const response=await post('/action',payload,auth);assert.equal(response.status,status);assert.equal((await response.json()).error,code);
 }
 assert.deepEqual(JSON.parse(await readFile(f.dataPath,'utf8')),before);
 const appliedResponse=await post('/action',preview.apply);assert.equal(appliedResponse.status,200);
 const applied=await appliedResponse.json();assert.equal(applied.revision,1);assert.equal(applied.object.ownerId,'alice');
 const visible=await (await read('/state','test-only-bob-token')).json();
 assert.equal(visible.worldId,alice.worldId);assert.deepEqual(visible.objects,[applied.object]);
 await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restored=await (await fetch('http://127.0.0.1:'+restarted.address().port+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(restored.worldId,alice.worldId);assert.equal(restored.revision,1);assert.deepEqual(restored.objects,[applied.object]);
});
test('legacy default catalog migrates before listen and custom catalogs stay unchanged',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-catalog-migration-')),dataPath=path.join(dir,'world.json');
 let app=await createWorldServer({dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app?.listening)await app.shutdown();await rm(dir,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${app.address().port}`;
 const built=await fetch(url+'/command',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
  body:JSON.stringify({type:'build',objectType:'block',position:{x:2,y:1,z:0},size:{x:2,y:2,z:2}})});
 assert.equal(built.status,200);
 await activateLamp({url});
 const lampBuilt=await fetch(url+'/command',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
  body:JSON.stringify({type:'build',objectType:'lamp',position:{x:4,y:1,z:0},size:{x:.5,y:2,z:.5}})});
 assert.equal(lampBuilt.status,200);await app.shutdown();
 const saved=JSON.parse(await readFile(dataPath,'utf8')),identity=saved.worldId,revision=saved.revision,objects=saved.objects;
 saved.version=4;delete saved.blueprints;saved.catalogVersion=1;saved.catalog=saved.catalog.map(({id})=>({id,actions:['build']}));
 await writeFile(dataPath,JSON.stringify(saved));
 app=await createWorldServer({dataPath,users,port:0});
 let migrated=JSON.parse(await readFile(dataPath,'utf8'));
 assert.equal(migrated.worldId,identity);assert.equal(migrated.catalogVersion,2);
 assert.equal(migrated.revision,revision);assert.deepEqual(migrated.objects,objects);
 assert.ok(migrated.catalog.find(entry=>entry.id==='button').actions.includes('configure_lamp_rule'));
 await app.start();
 const state=await (await fetch(`http://127.0.0.1:${app.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(state.worldId,identity);assert.equal(state.revision,revision);assert.deepEqual(state.objects,objects);
 await app.shutdown();app=null;
 const custom={...saved,catalogVersion:12,catalog:[{id:'button',actions:['build']},{id:'lamp',actions:['build']}]};
 const customPath=path.join(dir,'custom.json');await writeFile(customPath,JSON.stringify(custom));
 const customApp=await createWorldServer({dataPath:customPath,users,port:0});
 t.after(async()=>{if(customApp.listening)await customApp.shutdown();});
 const migratedCustom=JSON.parse(await readFile(customPath,'utf8'));
  assert.equal(migratedCustom.version,8);assert.equal(migratedCustom.worldId,custom.worldId);assert.equal(migratedCustom.catalogVersion,12);
  assert.deepEqual(migratedCustom.catalog,custom.catalog);assert.deepEqual(migratedCustom.objects,custom.objects);
  assert.equal(migratedCustom.activations.length,1);assert.equal(migratedCustom.activations[0].catalogVersion,12);assert.equal(migratedCustom.activations[0].revision,custom.revision);
});

test('lamp build becomes available only in the activated world and replays after restart',async t=>{
 const first=await fixture(t,{users:activationUsers}),second=await fixture(t,{users:activationUsers});
 const read=(f,route,auth=token)=>fetch(f.url+route,{headers:{Authorization:'Bearer '+auth}}),
  post=(f,route,body,auth=adminToken)=>fetch(f.url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const [catalogA,catalogB]=await Promise.all([first,second].map(f=>read(f,'/catalog').then(r=>r.json())));
 assert.equal(catalogA.catalogVersion,catalogB.catalogVersion);assert.notEqual(catalogA.worldId,catalogB.worldId);
 for(const catalog of [catalogA,catalogB]) {
  assert.deepEqual(catalog.activations,[]);
  assert.equal(catalog.capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 }
 const binding={worldId:catalogA.worldId,catalogVersion:catalogA.catalogVersion,capabilityId:'lamp',action:'build'};
 const input={position:{x:1,y:1,z:0},size:{x:.5,y:2,z:.5},color:'#123456'};
 const beforeA=await readFile(first.dataPath,'utf8'),beforeB=await readFile(second.dataPath,'utf8');
 const initialState=await (await read(first,'/state')).json();
 assert.equal(initialState.catalog.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 const inactiveSchema=await post(first,'/schema',binding);
 assert.equal(inactiveSchema.status,409);assert.equal((await inactiveSchema.json()).error,'capability_not_activated');
 const inactivePreview=await post(first,'/preview',{...binding,input});
 assert.equal(inactivePreview.status,409);assert.equal((await inactivePreview.json()).error,'capability_not_activated');
 const inactiveAction=await post(first,'/action',{...binding,input});
 assert.equal(inactiveAction.status,409);assert.equal((await inactiveAction.json()).error,'capability_not_activated');
 const inactiveCommand=await first.send({type:'build',objectType:'lamp',...input});
 assert.equal(inactiveCommand.status,409);assert.equal((await inactiveCommand.json()).error,'capability_not_activated');
 const inactiveGroup=await first.send({type:'build_group',objects:[{objectType:'block',...input},{objectType:'lamp',...input}]});
 assert.equal(inactiveGroup.status,409);assert.equal((await inactiveGroup.json()).error,'capability_not_activated');
 assert.equal(await readFile(first.dataPath,'utf8'),beforeA);
 for (const auth of [token,'test-only-bob-token']) {
  const response=await post(first,'/capabilities/activate',{...binding,actionVersion:1,operationId:'11111111-1111-4111-8111-111111111120'},auth);
  assert.equal(response.status,403);assert.equal((await response.json()).error,'forbidden');
  assert.equal(await readFile(first.dataPath,'utf8'),beforeA);
 }
 const operation={operationId:'11111111-1111-4111-8111-111111111120',...binding,actionVersion:1};
 const wrongWorld=await post(second,'/capabilities/activate',operation);
 assert.equal(wrongWorld.status,409);assert.equal((await wrongWorld.json()).error,'wrong_world');
 assert.equal(await readFile(second.dataPath,'utf8'),beforeB);
 const stale=await post(first,'/capabilities/activate',{...operation,catalogVersion:catalogA.catalogVersion+1});
 const staleBody=await stale.json();assert.equal(stale.status,409);assert.equal(staleBody.error,'stale_version');
 assert.match(staleBody.message,/requires catalog version 1/i);assert.equal(await readFile(first.dataPath,'utf8'),beforeA);
 const wrongActionVersion=await post(first,'/capabilities/activate',{...operation,actionVersion:2});
 const versionBody=await wrongActionVersion.json();assert.equal(wrongActionVersion.status,409);assert.equal(versionBody.error,'incompatible_action_version');
 assert.match(versionBody.message,/lamp\/build requires action version 1/i);assert.equal(await readFile(first.dataPath,'utf8'),beforeA);
 await sendAndDropResponse(first.url,operation,adminToken,'/capabilities/activate');
 const committed=JSON.parse(await readFile(first.dataPath,'utf8'));
 assert.equal(committed.version,8);assert.equal(committed.catalogVersion,catalogA.catalogVersion);assert.equal(committed.revision,1);assert.equal(committed.activations.length,1);
 assert.equal(committed.activations[0].operationId,operation.operationId);assert.equal(committed.activations[0].catalogVersion,catalogA.catalogVersion);
 const [activeA,activeB,stateA,stateB]=await Promise.all([
  read(first,'/catalog').then(r=>r.json()),read(second,'/catalog').then(r=>r.json()),
  read(first,'/state').then(r=>r.json()),read(second,'/state').then(r=>r.json()),
 ]);
 assert.equal(activeA.catalogVersion,catalogA.catalogVersion);assert.equal(activeA.capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),true);
 assert.equal(activeB.capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 assert.equal(stateA.catalog.find(entry=>entry.id==='lamp').actions.includes('build'),true);
 assert.equal(stateB.catalog.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 assert.equal(stateA.revision,1);assert.equal(stateB.revision,0);
 assert.equal(JSON.stringify(stateA.activations).includes('operationId'),false);
 await first.app.shutdown();
 const restarted=await createWorldServer({dataPath:first.dataPath,users:activationUsers,port:0});
 await restarted.start();t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restartedFixture={app:restarted,url:'http://127.0.0.1:'+restarted.address().port,dataPath:first.dataPath};
 const receiptResponse=await post(restartedFixture,'/capabilities/activate',operation);
 assert.equal(receiptResponse.status,200);
 const expected={worldId:catalogA.worldId,activation:{activationId:committed.activations[0].id,capabilityId:'lamp',action:'build',
  actionVersion:1,catalogVersion:catalogA.catalogVersion,revision:committed.activations[0].revision}};
 assert.deepEqual(await receiptResponse.json(),expected);
 const schemaResponse=await post(restartedFixture,'/schema',binding,token);
 const schema=await schemaResponse.json();assert.equal(schemaResponse.status,200);assert.equal(schema.actionVersion,1);
 const previewResponse=await post(restartedFixture,'/preview',{...binding,input},token);
 assert.equal(previewResponse.status,200);const availablePreview=await previewResponse.json();
 assert.deepEqual(availablePreview.preview,{objectType:'lamp',...input});
 const beforeApply=await readFile(first.dataPath,'utf8');
 assert.equal(JSON.parse(beforeApply).objects.length,0);
 const appliedResponse=await post(restartedFixture,'/action',availablePreview.apply,token);
 assert.equal(appliedResponse.status,200);const applied=await appliedResponse.json();
 assert.equal(applied.object.type,'lamp');assert.equal(applied.revision,2);
 const [aliceState,bobState,visibleCatalog,untouchedCatalog,otherSchema]=await Promise.all([
  read(restartedFixture,'/state',adminToken).then(r=>r.json()),read(restartedFixture,'/state','test-only-bob-token').then(r=>r.json()),
  read(restartedFixture,'/catalog','test-only-bob-token').then(r=>r.json()),read(second,'/catalog','test-only-bob-token').then(r=>r.json()),
  post(second,'/schema',{...binding,worldId:catalogB.worldId},token),
 ]);
 assert.deepEqual(aliceState.activations,[expected.activation]);assert.deepEqual(bobState.activations,[expected.activation]);
 assert.equal(visibleCatalog.capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),true);
 assert.equal(untouchedCatalog.capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 assert.equal(aliceState.objects.length,1);assert.equal(bobState.objects.length,1);
 assert.equal(aliceState.catalogVersion,catalogA.catalogVersion);assert.equal(aliceState.revision,2);
 assert.equal((await otherSchema.json()).error,'capability_not_activated');assert.equal(otherSchema.status,409);
 const changedCatalog=[...activeA.capabilities,{id:'test-lamp',actions:['build']}];
 await assert.rejects(()=>restarted.replaceCatalog(changedCatalog),error=>error.code==='incompatible_activation'&&/catalog version 1/i.test(error.message));
 const beforeReplay=await readFile(first.dataPath,'utf8');
 const conflict=await post(restartedFixture,'/capabilities/activate',{...operation,actionVersion:2});
 assert.equal(conflict.status,409);assert.equal((await conflict.json()).error,'operation_conflict');
 const alreadyActive=await post(restartedFixture,'/capabilities/activate',{...operation,operationId:'22222222-2222-4222-8222-222222222120'});
 assert.equal(alreadyActive.status,409);assert.equal((await alreadyActive.json()).error,'already_active');
 assert.equal(await readFile(first.dataPath,'utf8'),beforeReplay);
});
test('incompatible saved activations name required versions and fail before startup writes',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-activation-incompatible-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const dataPath=path.join(dir,'world.json');
 await createWorldServer({dataPath,users:activationUsers,port:0});
 const base=JSON.parse(await readFile(dataPath,'utf8'));
 for (const [activation,pattern] of [
  [{id:'33333333-3333-4333-8333-333333333331',operationId:'33333333-3333-4333-8333-333333333332',
    capabilityId:'lamp',action:'build',actionVersion:2,catalogVersion:1,revision:1},/lamp\/build action version 2 and catalog version 1.*supports action version 1/i],
  [{id:'44444444-4444-4444-8444-444444444441',operationId:'44444444-4444-4444-8444-444444444442',
    capabilityId:'lamp',action:'build',actionVersion:1,catalogVersion:2,revision:1},/lamp\/build action version 1 and catalog version 2.*saved catalog is version 1/i],
 ]) {
  const incompatible={...base,revision:1,activations:[activation]},encoded=JSON.stringify(incompatible);
  await writeFile(dataPath,encoded);
  await assert.rejects(()=>createWorldServer({dataPath,users:activationUsers,port:0}),error=>{
   assert.equal(error.code,'incompatible_activation');assert.match(error.message,pattern);return true;
  });
  assert.equal(await readFile(dataPath,'utf8'),encoded);
 }
});
test('catalog button rule preview is read-only and Apply is versioned, durable, and shared',async t=>{
 const clock=managedClock(),samples=[],f=await fixture(t,{clock,onPersistenceSample:sample=>samples.push(sample)});
 let app=f.app,url=f.url;
 const read=(route,auth=token)=>fetch(url+route,{headers:{Authorization:`Bearer ${auth}`}}),
  post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
 await activateLamp(f);
 const lamp=(await (await f.send({type:'build',objectType:'lamp',position:{x:1.5,y:.5,z:0},size:{x:.5,y:.5,z:.5}})).json()).object;
 await f.send({type:'set_state',id:lamp.id,state:'off',expectedVersion:lamp.version});
 const sharedLamp=(await (await f.send({type:'update',id:lamp.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const sharedButton=(await (await f.send({type:'update',id:button.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}})).json()).object;
 const catalog=await (await read('/catalog')).json();
 assert.ok(catalog.capabilities.find(entry=>entry.id==='button').actions.includes('configure_lamp_rule'));
 const binding={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'button',action:'configure_lamp_rule'};
 const schema=await (await post('/schema',binding)).json();
 assert.deepEqual(schema.inputSchema.required,['buttonId','rule','expectedVersion','expectedTargetVersion','expected']);
 const action={...binding,input:{buttonId:sharedButton.id,rule:{lampId:sharedLamp.id,durationSeconds:10,enabled:true},
  expectedVersion:sharedButton.version,expectedTargetVersion:sharedLamp.version,expected:{rule:null}}};
 const before=JSON.parse(await readFile(f.dataPath,'utf8'));
 const previewResponse=await post('/preview',action);assert.equal(previewResponse.status,200);
 const preview=await previewResponse.json();
 assert.deepEqual(preview.preview,{kind:'button_lamp_rule',buttonId:sharedButton.id,rule:action.input.rule});
 assert.deepEqual(preview.apply,action);assert.deepEqual(JSON.parse(await readFile(f.dataPath,'utf8')),before);
 for(const [payload,auth,status,error] of [
  [{...preview.apply,worldId:'00000000-0000-4000-8000-000000000000'},token,409,'wrong_world'],
  [{...preview.apply,catalogVersion:preview.apply.catalogVersion+1},token,409,'stale_version'],
  [{...preview.apply,input:{...action.input,expectedVersion:action.input.expectedVersion+1}},token,409,'conflict'],
  [{...preview.apply,input:{...action.input,expectedTargetVersion:action.input.expectedTargetVersion+1}},token,409,'conflict'],
  [{...preview.apply,input:{...action.input,ownerId:'bob'}},token,400,'schema_mismatch'],
  [preview.apply,'test-only-bob-token',403,'forbidden'],
 ]) {
  const response=await post('/action',payload,auth);assert.equal(response.status,status);assert.equal((await response.json()).error,error);
 }
 assert.deepEqual(JSON.parse(await readFile(f.dataPath,'utf8')),before,'failed or preview-only actions do not mutate saved state');
 const appliedResponse=await post('/action',preview.apply);assert.equal(appliedResponse.status,200);
 const applied=await appliedResponse.json();
 assert.equal(applied.object.rule.lampId,lamp.id);assert.equal(applied.object.lastRun??null,null);
 assert.equal(applied.revision,before.revision+1);assert.equal(samples.at(-1).commandType,'update');
 const persisted=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.deepEqual(persisted.objects.find(object=>object.id===button.id),applied.object);
 await app.shutdown();app=await createWorldServer({dataPath:f.dataPath,users,port:0,clock});await app.start();url=`http://127.0.0.1:${app.address().port}`;
 t.after(async()=>{if(app.listening)await app.shutdown();});
 const restored=await (await read('/state')).json(),bob=await (await read('/state','test-only-bob-token')).json();
 const restoredButton=restored.objects.find(object=>object.id===button.id),restoredLamp=restored.objects.find(object=>object.id===lamp.id);
 assert.deepEqual(restoredButton.rule,action.input.rule);assert.deepEqual(bob.objects.find(object=>object.id===button.id).rule,action.input.rule);
 const use=await post('/command',{type:'use',id:restoredButton.id,expectedVersion:restoredButton.version,expectedTargetVersion:restoredLamp.version},'test-only-bob-token');
 assert.equal(use.status,200);const running=await use.json();assert.equal(running.run.status,'running');
 const [aliceRunning,bobRunning]=await Promise.all([(await read('/state')).json(),(await read('/state','test-only-bob-token')).json()]);
 for(const snapshot of [aliceRunning,bobRunning]){assert.equal(snapshot.objects.find(object=>object.id===lamp.id).on,true);assert.equal(snapshot.objects.find(object=>object.id===button.id).lastRun.status,'running');}
 await clock.advance(10_000);
 const [aliceDone,bobDone]=await Promise.all([(await read('/state')).json(),(await read('/state','test-only-bob-token')).json()]);
 for(const snapshot of [aliceDone,bobDone]){assert.equal(snapshot.objects.find(object=>object.id===lamp.id).on,false);assert.equal(snapshot.objects.find(object=>object.id===button.id).lastRun.status,'completed');}
});

test('optional private site notes validate, survive restart, and leave legacy v3 reads untouched',async t=>{
 const f=await fixture(t);let app=f.app,url=f.url;
 t.after(async()=>{if(app.listening)await app.shutdown();});
 const post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const read=(route,auth=token)=>fetch(url+route,{headers:{Authorization:'Bearer '+auth}});
 const legacyResponse=await post('/projects',{goal:'Legacy project',criteria:['Keep the old v3 shape']});
 assert.equal(legacyResponse.status,200);
 const legacy=await legacyResponse.json();assert.equal(legacy.siteNotes,'');
 let disk=await readFile(f.dataPath,'utf8'),saved=JSON.parse(disk);
 assert.equal(saved.version,8);
 assert.equal(Object.hasOwn(saved.projects.find(item=>item.id===legacy.id),'siteNotes'),false);
 const blankResponse=await post('/projects',{goal:'Blank notes',criteria:['No notes'],siteNotes:' \n '});
 assert.equal(blankResponse.status,200);
 const blank=await blankResponse.json();assert.equal(blank.siteNotes,'');
 saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(Object.hasOwn(saved.projects.find(item=>item.id===blank.id),'siteNotes'),false);

 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 url='http://127.0.0.1:'+app.address().port;
 const beforeRead=await readFile(f.dataPath,'utf8');
 assert.equal((await (await read('/projects/'+legacy.id)).json()).siteNotes,'');
 const legacyList=await (await read('/projects')).json();
 assert.deepEqual(legacyList.projects.map(project=>project.siteNotes),['','']);
 assert.equal(await readFile(f.dataPath,'utf8'),beforeRead,'reading old v3 projects must not rewrite storage');

 const noteText='<b>North ridge</b>\nLeave the shared land unchanged.';
 const createdResponse=await post('/projects',{goal:'A personal site plan',criteria:['One sheltered group'],siteNotes:noteText});
 assert.equal(createdResponse.status,200);
 const created=await createdResponse.json();assert.equal(created.siteNotes,noteText);
 assert.equal(JSON.parse(await readFile(f.dataPath,'utf8')).projects.find(item=>item.id===created.id).siteNotes,noteText);
 assert.deepEqual(await (await read('/projects','test-only-bob-token')).json(),{projects:[]});
 assert.equal((await read('/projects/'+created.id,'test-only-bob-token')).status,404);
 const catalog=await (await read('/catalog')).json(),world=await (await read('/state')).json();
 assert.equal(JSON.stringify(catalog).includes(noteText),false);
 assert.equal(JSON.stringify(world).includes(noteText),false);

 const maxText='🙂'.repeat(1000),maxResponse=await post('/projects',{goal:'Unicode boundary',criteria:['One criterion'],siteNotes:maxText});
 assert.equal(maxResponse.status,200);
 assert.equal([...(await maxResponse.json()).siteNotes].length,1000);
 for(const siteNotes of [3,'🙂'.repeat(1001),'bad\u0001','\t',' \t ']){
  const rejected=await post('/projects',{goal:'Invalid site notes',criteria:['One criterion'],siteNotes});
  assert.equal(rejected.status,400);assert.equal((await rejected.json()).error,'schema_mismatch');
 }

 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 url='http://127.0.0.1:'+app.address().port;
 const restored=await (await read('/projects')).json();
 assert.equal(restored.projects.find(project=>project.id===legacy.id).siteNotes,'');
 assert.equal(restored.projects.find(project=>project.id===created.id).siteNotes,noteText);
 assert.deepEqual(await (await read('/projects','test-only-bob-token')).json(),{projects:[]});
 assert.equal((await read('/projects/'+created.id,'test-only-bob-token')).status,404);
 const invalidSaved=JSON.parse(await readFile(f.dataPath,'utf8'));
 invalidSaved.projects.find(project=>project.id===created.id).siteNotes=' \t ';
 await app.shutdown();
 await writeFile(f.dataPath,JSON.stringify(invalidSaved));
 await assert.rejects(createWorldServer({dataPath:f.dataPath,users,port:0}),/Invalid saved project/);
});

test('private projects apply atomically, replay one receipt after restart, and remain owner-only',async t=>{
 let catalogSawPrivateData=false;
 const catalogReader=snapshot=>{
  catalogSawPrivateData ||= Object.hasOwn(snapshot,'projects');
  return snapshot.catalog;
 };
 const f=await fixture(t,{catalogReader});
 let url=f.url,app=f.app;
 const post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const read=(route,auth=token)=>fetch(url+route,{headers:{Authorization:'Bearer '+auth}});
 const created=await post('/projects',{goal:'Build the same arch twice',criteria:['two supports and a span']});
 assert.equal(created.status,200);
 const project=await created.json(),catalog=await (await read('/catalog')).json();
 assert.equal(project.ownerId,'alice');assert.equal(project.status,'active');assert.equal(project.worldId,catalog.worldId);
 assert.equal(JSON.stringify(catalog).includes(project.id),false);
 assert.deepEqual(await (await read('/projects','test-only-bob-token')).json(),{projects:[]});
 assert.equal((await read('/projects/'+project.id,'test-only-bob-token')).status,404);
 assert.equal(JSON.stringify(await (await read('/state')).json()).includes(project.id),false);
 const action=(capabilityId,x)=>({capabilityId,action:'build',input:{position:{x,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}});
 const preview={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'block',action:'build',input:action('block',0).input};
 assert.equal((await post('/preview',preview)).status,200);
 const beforePreview=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(beforePreview.objects.length,0);assert.equal(beforePreview.revision,0);
 const operation={operationId:'11111111-1111-4111-8111-111111111111',worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,
  actions:[action('block',0),action('bridge',5)]};
 for(const [payload,auth,code] of [
  [{...operation,worldId:'00000000-0000-4000-8000-000000000000'},token,'wrong_world'],
  [{...operation,catalogVersion:catalog.catalogVersion+1},token,'stale_version'],
  [operation,'test-only-bob-token','not_found'],
  [{...operation,extra:true},token,'schema_mismatch'],
 ]) {
  const denied=await post('/projects/'+project.id+'/apply',payload,auth);
  assert.equal(denied.status,auth==='test-only-bob-token'?404:code==='schema_mismatch'?400:409);
  assert.equal((await denied.json()).error,code);
 }
 await sendAndDropResponse(url,operation,token,'/projects/'+project.id+'/apply');
 const afterLostReply=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(afterLostReply.revision,1);assert.equal(afterLostReply.objects.length,2);assert.equal(afterLostReply.projects[0].operations.length,1);
 await app.replaceCatalog([...catalog.capabilities,{id:'test-lamp',actions:['build']}]);
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0,catalogReader});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const privateRead=await (await read('/projects/'+project.id)).json();
 assert.equal(privateRead.operations[0].id,operation.operationId);assert.equal(privateRead.operations[0].objectIds.length,2);
 assert.equal(privateRead.progress.phase,'designing','legacy Apply receipts without a criterion link are not proof of completion');
 assert.equal(privateRead.progress.criteria[0].status,'pending');
 assert.equal((await read('/projects/'+project.id,'test-only-bob-token')).status,404);
 assert.equal(catalogSawPrivateData,false);
 const replayed=await Promise.all(Array.from({length:3},()=>post('/projects/'+project.id+'/apply',operation)));
 assert.ok(replayed.every(response=>response.status===200));
 const receipts=await Promise.all(replayed.map(response=>response.json()));
 assert.deepEqual(receipts[0],receipts[1]);assert.deepEqual(receipts[1],receipts[2]);
 assert.equal(receipts[0].revision,1);assert.equal(receipts[0].objectIds.length,2);
 const changed={...operation,actions:[action('block',1),operation.actions[1]]};
 const conflict=await post('/projects/'+project.id+'/apply',changed);
 assert.equal(conflict.status,409);assert.equal((await conflict.json()).error,'conflict');
 const canceled=await post('/projects/'+project.id+'/cancel',{}),canceledBody=await canceled.json();
 assert.equal(canceledBody.status,'cancelled');assert.equal(canceledBody.progress.phase,'cancelled');
 const afterCancelReplay=await (await post('/projects/'+project.id+'/apply',operation)).json();
 assert.deepEqual(afterCancelReplay,receipts[0]);
 const newAfterCancel=await post('/projects/'+project.id+'/apply',{...operation,operationId:'22222222-2222-4222-8222-222222222222'});
 assert.equal(newAfterCancel.status,409);assert.equal((await newAfterCancel.json()).error,'project_cancelled');
 const sameText=await (await post('/projects',{goal:'Build the same arch twice',criteria:['two supports and a span']})).json();
 const nextCatalog=await (await read('/catalog')).json();
 const separateRequest={operationId:'33333333-3333-4333-8333-333333333333',worldId:nextCatalog.worldId,catalogVersion:nextCatalog.catalogVersion,
  actions:[action('block',10)]};
 const concurrent=await Promise.all(Array.from({length:3},()=>post('/projects/'+sameText.id+'/apply',separateRequest)));
 assert.ok(concurrent.every(response=>response.status===200));
 const separateResults=await Promise.all(concurrent.map(response=>response.json())),separate=separateResults[0];
 assert.deepEqual(separateResults[1],separate);assert.deepEqual(separateResults[2],separate);
 assert.equal(separate.objectIds.length,1);assert.equal(separate.revision,2);assert.notEqual(separate.objectIds[0],receipts[0].objectIds[0]);
 const cancelledBeforeApply=await (await post('/projects',{goal:'Cancelled before Apply',criteria:['no object']})).json();
 await post('/projects/'+cancelledBeforeApply.id+'/cancel',{});
 const refused=await post('/projects/'+cancelledBeforeApply.id+'/apply',{operationId:'44444444-4444-4444-8444-444444444444',
  worldId:nextCatalog.worldId,catalogVersion:nextCatalog.catalogVersion,actions:[action('block',20)]});
 assert.equal(refused.status,409);assert.equal((await refused.json()).error,'project_cancelled');
 const world=await (await read('/state','test-only-bob-token')).json();
 assert.equal(world.objects.length,3);assert.equal(world.revision,2);assert.equal(world.projects,undefined);
 assert.equal(JSON.stringify(world).includes('Build the same arch twice'),false);
});

test('project criteria follow explicitly linked Apply groups across restart and object removal',async t=>{
 let catalogSawPrivateData=false;
 const f=await fixture(t,{catalogReader:snapshot=>{catalogSawPrivateData ||= Object.hasOwn(snapshot,'projects');return snapshot.catalog;}});
 let app=f.app,url=f.url;
 const post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const read=(route,auth=token)=>fetch(url+route,{headers:{Authorization:'Bearer '+auth}});
 const created=await (await post('/projects',{goal:'Build an arch and a landing',criteria:['two supports and a span','landing block present']})).json();
 assert.equal(created.progress.phase,'designing');
 assert.deepEqual(created.progress.criteria.map(item=>item.status),['pending','pending']);
 const catalog=await (await read('/catalog')).json();
 const action=(capabilityId,x)=>({capabilityId,action:'build',input:{position:{x,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}});
 const first={operationId:'11111111-1111-4111-8111-111111111111',worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,criterionIndex:0,
  actions:[action('block',0),action('block',2),action('bridge',5)]};
 const rejected=await post('/projects/'+created.id+'/apply',{...first,operationId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',criterionIndex:2});
 assert.equal(rejected.status,400);assert.equal((await rejected.json()).error,'schema_mismatch');
 assert.equal(JSON.parse(await readFile(f.dataPath,'utf8')).revision,0);
 await sendAndDropResponse(url,first,token,'/projects/'+created.id+'/apply');
 const appliedSave=JSON.parse(await readFile(f.dataPath,'utf8')),savedProject=appliedSave.projects[0],savedReceipt=savedProject.operations[0];
 const firstReceipt={projectId:created.id,operationId:first.operationId,revision:savedReceipt.revision,objectIds:savedReceipt.objectIds};
 assert.equal(appliedSave.version,8);assert.equal(appliedSave.revision,1);assert.equal(savedProject.revision,1);
 assert.equal(savedReceipt.criterionIndex,0);assert.equal(savedReceipt.revision,appliedSave.revision);assert.equal(savedReceipt.objectIds.length,3);
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const alice=await (await read('/projects/'+created.id)).json();
 assert.equal(alice.worldId,catalog.worldId);assert.equal(alice.progress.phase,'executing');
 assert.deepEqual(alice.progress.criteria.map(item=>item.status),['verified','pending']);
 assert.deepEqual(alice.progress.steps.map(step=>({stepId:step.stepId,criterionIndex:step.criterionIndex,status:step.status})),
  [{stepId:first.operationId,criterionIndex:0,status:'verified'}]);
 assert.equal((await read('/projects/'+created.id,'test-only-bob-token')).status,404);
 const bob=await (await read('/state','test-only-bob-token')).json();
 assert.equal(bob.projects,undefined);assert.equal(bob.objects.length,3);assert.equal(JSON.stringify(bob).includes(created.id),false);
 assert.equal(catalogSawPrivateData,false);
 const replay=await (await post('/projects/'+created.id+'/apply',first)).json();
 assert.deepEqual(replay,firstReceipt);
 const remapped=await post('/projects/'+created.id+'/apply',{...first,criterionIndex:1});
 assert.equal(remapped.status,409);assert.equal((await remapped.json()).error,'conflict');
 const afterReplay=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(afterReplay.revision,appliedSave.revision);assert.deepEqual(afterReplay.objects,appliedSave.objects);
 assert.deepEqual(afterReplay.projects[0].operations,savedProject.operations);
 const second={operationId:'22222222-2222-4222-8222-222222222222',worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,criterionIndex:1,
  actions:[action('block',10)]};
 const secondReceipt=await (await post('/projects/'+created.id+'/apply',second)).json();
 const secondSave=JSON.parse(await readFile(f.dataPath,'utf8')),secondRecord=secondSave.projects[0].operations[1];
 assert.deepEqual(secondReceipt,{projectId:created.id,operationId:second.operationId,revision:secondRecord.revision,objectIds:secondRecord.objectIds});
 assert.equal(secondReceipt.revision,secondSave.revision);assert.equal(secondSave.version,8);
 const complete=await (await read('/projects/'+created.id)).json();
 assert.equal(complete.progress.phase,'completed');
 assert.deepEqual(complete.progress.criteria.map(item=>item.status),['verified','verified']);
 const beforeRemove=JSON.parse(await readFile(f.dataPath,'utf8'));
 const removed=await post('/command',{type:'remove',id:firstReceipt.objectIds[0]});
 assert.equal(removed.status,200);
 const afterRemove=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(afterRemove.revision,3);assert.equal(afterRemove.projects[0].revision,beforeRemove.projects[0].revision);
 assert.deepEqual(afterRemove.projects[0].operations,beforeRemove.projects[0].operations);
 assert.equal(afterRemove.objects.length,3);
 const waiting=await (await read('/projects/'+created.id)).json();
 assert.equal(waiting.status,'active');assert.equal(waiting.progress.phase,'waiting');
 assert.equal(waiting.progress.reason,'required_object_missing');
 assert.equal(waiting.progress.criteria[0].status,'waiting');
 assert.equal(waiting.progress.criteria[0].missingObjectIds.includes(firstReceipt.objectIds[0]),true);
 assert.equal(waiting.progress.criteria[1].status,'verified');
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const restored=await (await read('/projects/'+created.id)).json();
 assert.equal(restored.progress.phase,'waiting');
 const replayAfterRemoval=await (await post('/projects/'+created.id+'/apply',first)).json();
 assert.deepEqual(replayAfterRemoval,firstReceipt);
 const final=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(final.revision,3);assert.equal(final.objects.length,3);assert.deepEqual(final.projects[0].operations,afterRemove.projects[0].operations);
 assert.equal(catalogSawPrivateData,false);
});
test('project receipt capacity fails before a new world action is applied',async t=>{
 const f=await fixture(t);await f.app.shutdown();
 const saved=JSON.parse(await readFile(f.dataPath,'utf8')),uuid=(prefix,i)=>prefix+'-0000-4000-8000-'+i.toString(16).padStart(12,'0');
 const project={id:'99999999-9999-4999-8999-999999999999',worldId:saved.worldId,ownerId:'alice',goal:'Full project',criteria:['one more action'],
  status:'active',revision:0,steps:[],operations:Array.from({length:1000},(_,i)=>({id:uuid('00000000',i),fingerprint:'a'.repeat(64),revision:0,objectIds:[uuid('10000000',i)]}))};
 saved.projects=[project];await writeFile(f.dataPath,JSON.stringify(saved));
 const app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 const url='http://127.0.0.1:'+app.address().port,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 const catalog=await (await fetch(url+'/catalog',{headers})).json();
 const response=await fetch(url+'/projects/'+project.id+'/apply',{method:'POST',headers,body:JSON.stringify({
  operationId:'ffffffff-ffff-4fff-bfff-ffffffffffff',worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,
  actions:[{capabilityId:'block',action:'build',input:{position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}}],
 })});
 assert.equal(response.status,409);assert.equal((await response.json()).error,'project_capacity');
 const after=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(after.revision,0);assert.deepEqual(after.objects,[]);assert.equal(after.projects[0].operations.length,1000);
});
test('same live catalog interface sees updates, while unsupported capabilities remain unimplemented',async t=>{
 const f=await fixture(t),read=()=>fetch(f.url+'/catalog',{headers:{Authorization:'Bearer '+token}}).then(r=>r.json()),
  post=(route,body)=>fetch(f.url+route,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const before=await read(),state=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 const changed=await f.app.replaceCatalog([...before.capabilities,{id:'test-lamp',actions:['build']}]);
 assert.equal(changed.catalogVersion,before.catalogVersion+1);
 const live=await read();assert.equal(live.worldId,before.worldId);assert.equal(live.catalogVersion,changed.catalogVersion);
 assert.ok(live.capabilities.some(item=>item.id==='test-lamp'));
 const binding={worldId:live.worldId,catalogVersion:live.catalogVersion,capabilityId:'test-lamp',action:'build'};
 const schema=await (await post('/schema',binding)).json();assert.deepEqual(schema.inputSchema.required,['position','size','color']);
 const unsupported=await post('/preview',{...binding,input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}});
 assert.equal(unsupported.status,409);assert.equal((await unsupported.json()).error,'unsupported_capability');
 const stale=await post('/schema',{...binding,catalogVersion:before.catalogVersion});
 assert.equal(stale.status,409);assert.equal((await stale.json()).error,'stale_version');
 assert.equal((await f.app.replaceCatalog(live.capabilities)).catalogVersion,live.catalogVersion);
 const after=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(after.revision,state.revision);assert.deepEqual(after.objects,state.objects);
 const worldId=live.worldId,catalogVersion=live.catalogVersion;await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restored=await (await fetch('http://127.0.0.1:'+restarted.address().port+'/catalog',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(restored.worldId,worldId);assert.equal(restored.catalogVersion,catalogVersion);
 assert.ok(restored.capabilities.some(item=>item.id==='test-lamp'));
});
test('unavailable catalog fails closed without exposing provider details or changing the world',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-no-catalog-')),dataPath=path.join(dir,'world.json');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const app=await createWorldServer({dataPath,users,catalogReader:()=>{throw new Error('private provider detail');},port:0});
 await app.start();t.after(async()=>{if(app.listening)await app.shutdown();});
 const url='http://127.0.0.1:'+app.address().port,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'},
  binding={worldId:'00000000-0000-4000-8000-000000000000',catalogVersion:1,capabilityId:'block',action:'build',input:{position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}};
 const created=await fetch(url+'/projects',{method:'POST',headers,body:JSON.stringify({goal:'private goal',criteria:['first step']})});
 const project=await created.json();
 const projectApply={operationId:'55555555-5555-4555-8555-555555555555',worldId:project.worldId,catalogVersion:1,
  actions:[{capabilityId:'block',action:'build',input:binding.input}]};
 const responses=[await fetch(url+'/catalog',{headers:{Authorization:'Bearer '+token}}),...await Promise.all(['/schema','/preview','/action','/projects/'+project.id+'/apply','/blueprints'].map(route=>{
  const body=route==='/schema'?{worldId:binding.worldId,catalogVersion:binding.catalogVersion,capabilityId:binding.capabilityId,action:binding.action}:
   route.startsWith('/projects/')?projectApply:route==='/blueprints'?{worldId:binding.worldId,catalogVersion:1,expectedRevision:0,objectIds:['source-object']}:binding;
  return fetch(url+route,{method:'POST',headers,body:JSON.stringify(body)});
 }))];
 for(const response of responses){assert.equal(response.status,503);const result=await response.json();assert.equal(result.error,'catalog_unavailable');assert.equal(result.message,'World catalog is unavailable.');assert.equal(result.message.includes('private'),false);}
 const state=await (await fetch(url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(state.revision,0);assert.deepEqual(state.objects,[]);const saved=JSON.parse(await readFile(dataPath,'utf8'));
 assert.equal(saved.revision,0);assert.equal(saved.projects[0].operations.length,0);
});

test('auth, persisted builds, and concurrent updates',async t=>{
 const f=await fixture(t);
 assert.equal((await fetch(f.url+'/state')).status,401);
 assert.equal((await f.send(command,'test-only-bob-token')).status,403);
 const results=await Promise.all(Array.from({length:10},()=>f.send(command)));
 assert.ok(results.every(r=>r.status===200));
 const state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(state.revision,10);assert.equal(state.objects.length,10);assert.equal(state.me.id,'alice');
 assert.equal(JSON.parse(await readFile(f.dataPath,'utf8')).revision,10);
 await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();
 const saved=await (await fetch(`http://127.0.0.1:${restarted.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(saved.objects.length,10);await restarted.shutdown();
});
test('HTTP build_group is atomic, visible to another client, and survives restart',async t=>{
 const f=await fixture(t);
 const objects=[
  {objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'bridge',position:{x:8,y:1,z:0},size:{x:10,y:1,z:3},color:'#654321'},
 ];
 const response=await f.send({type:'build_group',objects});
 assert.equal(response.status,200);
 const applied=await response.json();assert.equal(applied.revision,1);assert.equal(applied.objects.length,2);
 assert.deepEqual(applied.objects.map(object=>object.ownerId),['alice','alice']);
 const visible=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}})).json();
 assert.deepEqual(visible.objects,applied.objects);assert.equal(visible.revision,1);
 const invalid=await f.send({type:'build_group',objects:[objects[0],{...objects[1],objectType:'unknown'}]});
 assert.equal(invalid.status,409);
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(saved.revision,1);assert.deepEqual(saved.objects,applied.objects);
 await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();
 try {
  const restored=await (await fetch('http://127.0.0.1:'+restarted.address().port+'/state',{headers:{Authorization:'Bearer '+token}})).json();
  assert.equal(restored.revision,1);assert.deepEqual(restored.objects,applied.objects);
 } finally {await restarted.shutdown();}
});

test('failed validation leaves revision unchanged',async t=>{
 const f=await fixture(t);const response=await f.send({...command,objectType:'not-implemented'});
 assert.equal(response.status,409);assert.equal((await response.json()).error,'new_mechanic_required');
 const state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();assert.equal(state.revision,0);
});
test('corrupt state is never recreated',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-corrupt-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const dataPath=path.join(dir,'world.json');await writeFile(dataPath,'corrupt');
 await assert.rejects(()=>createWorldServer({dataPath,users,port:0}));assert.equal(await readFile(dataPath,'utf8'),'corrupt');
});
test('invalid server role/token configuration rejected',async()=>{
 await assert.rejects(()=>createWorldServer({dataPath:'/tmp/not-written',users:{weak:{id:'a',role:'admin'}}}));
});
test('two authenticated clients see same world and ownership is enforced',async t=>{
 const f=await fixture(t);
 const built=await (await f.send(command)).json();
 const visible=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}})).json();
 assert.equal(visible.objects[0].id,built.object.id);assert.equal(visible.me.id,'bob');
 assert.equal((await f.send({type:'remove',id:built.object.id},'test-only-bob-token')).status,403);
 assert.equal((await f.send({type:'remove',id:built.object.id})).status,200);
});
test('storage failure does not publish an in-memory change',async t=>{
 const f=await fixture(t);
 // Turn the intended parent directory into a file after initialization.
 const parent=path.dirname(f.dataPath);await rm(parent,{recursive:true});await writeFile(parent,'not a directory');
 const response=await f.send(command);assert.equal(response.status,500);
 const state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();assert.equal(state.revision,0);assert.equal(state.objects.length,0);
});
test('HTTP update persists edits visible to other clients, denial leaves state unchanged',async t=>{
 const f=await fixture(t);const built=await (await f.send(command)).json();const edit={type:'update',id:built.object.id,position:{x:10,y:2,z:9},size:{x:4,y:2,z:7},color:'#aabbcc',blocksMovement:false,supportsPlayer:false,expected:{position:built.object.position,size:built.object.size,color:built.object.color,blocksMovement:true,supportsPlayer:true}};
 assert.equal((await f.send(edit,'test-only-bob-token')).status,403);
 assert.equal((await f.send({...edit,color:'invalid'})).status,400);
 const changed=await (await f.send(edit)).json();assert.equal(changed.revision,2);
 const visible=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}})).json();assert.deepEqual(visible.objects[0],changed.object);
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));assert.deepEqual(saved.objects[0],changed.object);assert.equal(saved.revision,2);
});
test('two clients racing edits cannot overwrite stale fields',async t=>{
 const f=await fixture(t);const built=await (await f.send(command)).json();
 const id=built.object.id, expected={color:built.object.color};
 const responses=await Promise.all(['#123456','#abcdef'].map(color=>f.send({type:'update',id,color,expected})));
 assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));assert.equal(saved.revision,2);
 const conflict=responses.find(r=>r.status===409);assert.equal((await conflict.json()).error,'conflict');
});


test('HTTP movement enforces collision and server-owned height for every caller',async t=>{
 const f=await fixture(t);
 const built=await (await f.send({type:'build',objectType:'block',position:{x:3,y:1,z:0},size:{x:2,y:2,z:2}})).json();
 const spawn=await (await f.send({type:'move',position:{x:0,y:999,z:0}})).json();
 assert.deepEqual(spawn.position,{x:0,y:0,z:0});
 const hit=await (await f.send({type:'move',position:{x:10,y:999,z:0}})).json();
 assert.ok(hit.position.x<1.7,JSON.stringify(hit.position));
 assert.equal(hit.position.y,0);
 assert.equal(hit.velocityY,0);
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.deepEqual(saved.players.find(player=>player.id==='alice').position,hit.position);
 const invalid=await f.send({type:'move',position:{x:0,y:0,z:0},jump:'true'});
 assert.equal(invalid.status,400);
 assert.equal((await invalid.json()).error,'invalid_command');
 assert.equal(JSON.parse(await readFile(f.dataPath,'utf8')).revision,hit.revision);
});


test('legacy out-of-bounds player and objects survive server restart without teleporting the player',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-legacy-edge-'));
 const dataPath=path.join(dir,'world.json');
 const legacy={version:1,revision:7,
  objects:[{id:'legacy-remote',type:'block',position:{x:500,y:1,z:-400},size:{x:2,y:2,z:2},color:'#c8a570',ownerId:'alice'}],
  players:[{id:'alice',position:{x:31,y:0,z:0},velocityY:0}]};
 await writeFile(dataPath,JSON.stringify(legacy));
 let app=await createWorldServer({dataPath,users,port:0}); await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();await rm(dir,{recursive:true,force:true});});
 let url=`http://127.0.0.1:${app.address().port}`;
 const state=async()=>{const r=await fetch(url+'/state',{headers:{Authorization:`Bearer ${token}`}});assert.equal(r.status,200);return r.json();};
 const sendMove=async x=>{const r=await fetch(url+'/command',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({type:'move',position:{x,y:0,z:0}})});assert.equal(r.status,200);return r.json();};
 let saved=await state();
 assert.deepEqual(saved.objects[0].position,{x:500,y:1,z:-400});
 assert.deepEqual(saved.players[0].position,{x:31,y:0,z:0});
 assert.deepEqual((await sendMove(32)).position,{x:31,y:0,z:0});
 await new Promise(resolve=>setTimeout(resolve,260));
 const recovered=await sendMove(29.5);
 assert.ok(recovered.position.x<31,JSON.stringify(recovered.position));
 assert.ok(recovered.position.x>=29.75-1e-6,JSON.stringify(recovered.position));
 await app.shutdown();
 app=await createWorldServer({dataPath,users,port:0}); await app.start(); url=`http://127.0.0.1:${app.address().port}`;
 saved=await state();
 assert.deepEqual(saved.objects[0].position,{x:500,y:1,z:-400});
 assert.deepEqual(saved.players.find(player=>player.id==='alice').position,recovered.position);
});

test('reports persistence phase timings only after the atomic world write when observed',async t=>{
 const samples=[];const f=await fixture(t,{onPersistenceSample:sample=>samples.push(sample)});
 const response=await f.send(command);assert.equal(response.status,200);
 assert.equal(samples.length,1);
 const sample=samples[0];
 assert.equal(sample.commandType,'build');assert.equal(sample.objects,1);assert.equal(sample.players,0);
 assert.equal(sample.bytes,Buffer.byteLength(await readFile(f.dataPath,'utf8')));
 for(const phase of ['serializeMs','writeMs','renameMs'])assert.ok(Number.isFinite(sample[phase])&&sample[phase]>=0,phase);
});


test('stair and ramp directions are shared by clients and survive a server restart',async t=>{
 const f=await fixture(t);
 const shapes=[
  {type:'build',objectType:'stairs',direction:'east',position:{x:10,y:1,z:0},size:{x:8,y:2,z:4}},
  {type:'build',objectType:'ramp',direction:'north',position:{x:0,y:1,z:10},size:{x:4,y:2,z:8}},
 ];
 const created=[];
 for(const shape of shapes){
  const response=await f.send(shape);assert.equal(response.status,200);
  created.push((await response.json()).object);
 }
 const read=async url=>fetch(url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}}).then(response=>response.json());
 const visible=await read(f.url);
 assert.deepEqual(visible.objects,created);
 assert.deepEqual(JSON.parse(await readFile(f.dataPath,'utf8')).objects,created);
 await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();
 try {
  const restored=await read(`http://127.0.0.1:${restarted.address().port}`);
  assert.deepEqual(restored.objects,created);
 } finally {await restarted.shutdown();}
});

test('HTTP group movement is atomic, persisted once, and visible to both clients',async t=>{
 const carolToken='test-only-carol-builder-token';
 const f=await fixture(t,{users:{...users,[carolToken]:{id:'carol',role:'builder'}}});
 const aliceA=await (await f.send({type:'build',objectType:'block',position:{x:0,y:1,z:0}})).json();
 const aliceB=await (await f.send({type:'build',objectType:'bridge',position:{x:4,y:.5,z:0}})).json();
 const bobObject=await (await f.send({type:'build',objectType:'block',position:{x:8,y:1,z:0}},carolToken)).json();
 const read=async auth=>fetch(f.url+'/state',{headers:{Authorization:'Bearer '+auth}}).then(response=>response.json());
 const before=await read(token);
 const changes=[aliceA.object,aliceB.object].map(object=>({
  id:object.id,
  position:{x:object.position.x+2,y:object.position.y,z:object.position.z-1},
  expectedPosition:object.position,
 }));
 const denied=await f.send({type:'move_group',changes:[...changes,{
  id:bobObject.object.id,position:{x:10,y:1,z:-1},expectedPosition:bobObject.object.position,
 }]});
 assert.equal(denied.status,403);
 const unchanged=await Promise.all([read(token),read('test-only-bob-token')]);
 for(const state of unchanged) {
  assert.equal(state.revision,before.revision);
  assert.deepEqual(state.objects.map(object=>object.position),before.objects.map(object=>object.position));
 }
 const accepted=await f.send({type:'move_group',changes});
 assert.equal(accepted.status,200);
 const result=await accepted.json();
 assert.equal(result.revision,before.revision+1);
 assert.equal(result.objects.length,2);
 const after=await Promise.all([read(token),read('test-only-bob-token')]);
 assert.deepEqual(after[0].objects,after[1].objects);
 assert.deepEqual(after[0].objects.filter(object=>[aliceA.object.id,aliceB.object.id].includes(object.id)).map(object=>object.position),[
  {x:2,y:1,z:-1},{x:6,y:.5,z:-1},
 ]);
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(saved.revision,before.revision+1);
 assert.deepEqual(saved.objects,after[0].objects);
});

test('v3 migration preserves a legacy button target and keeps it outside the new lamp rule',async t=>{
 const f=await fixture(t);
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:2,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const configured=await f.send({type:'update',id:button.id,targetId:door.id,targetState:'open',
  expected:{targetId:null,targetState:'open'}});
 const legacyButton=(await configured.json()).object;
 await f.app.shutdown();
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));saved.version=3;
 const savedButton=saved.objects.find(object=>object.id===button.id);delete savedButton.rule;delete savedButton.lastRun;
 await writeFile(f.dataPath,JSON.stringify(saved));
 const migrated=await createWorldServer({dataPath:f.dataPath,users,port:0});
 t.after(async()=>{if(migrated.listening)await migrated.shutdown();});
 const persisted=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(persisted.version,8);
 assert.deepEqual(persisted.objects.find(object=>object.id===button.id),savedButton);
 assert.equal(Object.hasOwn(persisted.objects.find(object=>object.id===button.id),'rule'),false);
 await migrated.start();
 const use=await fetch(`http://127.0.0.1:${migrated.address().port}/command`,{method:'POST',
  headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
  body:JSON.stringify({type:'use',id:button.id,expectedVersion:legacyButton.version,expectedTargetVersion:door.version})});
 assert.equal(use.status,200);
 const state=await (await fetch(`http://127.0.0.1:${migrated.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(state.objects.find(object=>object.id===door.id).state,'open');
});

test('button use checks both access policies, server position, idempotent target state, and never retargets',async t=>{
 const f=await fixture(t);
 const response=async body=>{const r=await f.send(body,'test-only-bob-token');return {r,value:await r.json()};};
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:4,y:1.5,z:0},size:{x:1.5,y:3,z:.25}})).json()).object;
 const second=(await (await f.send({type:'build',objectType:'gate',position:{x:6,y:1,z:0},size:{x:2,y:2,z:.5}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const configure=await f.send({type:'update',id:button.id,targetId:door.id,targetState:'open',usePolicy:'all_players',
  expected:{targetId:null,targetState:'open',usePolicy:'owner_admin'}});
 assert.equal(configure.status,200);
 const savedButton=await configure.json();
 const use={type:'use',id:button.id,expectedVersion:savedButton.object.version,expectedTargetVersion:0};
 let denied=await response(use);
 assert.equal(denied.r.status,403);assert.equal(denied.value.error,'forbidden','a public button cannot open a private target');
 const publicDoorUpdate=await f.send({type:'update',id:door.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
 const publicDoor=(await publicDoorUpdate.json()).object;
 const useAfterPolicy={...use,expectedTargetVersion:publicDoor.version};
 const first=await response(useAfterPolicy);
 assert.equal(first.r.status,200);assert.equal(first.value.object.state,'open');assert.equal(first.value.object.version,2);
 const duplicate=await response(useAfterPolicy);
 assert.equal(duplicate.r.status,200);assert.equal(duplicate.value.revision,first.value.revision);
 const remote=(await (await f.send({type:'build',objectType:'button',position:{x:8,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const remoteConfig=await f.send({type:'update',id:remote.id,targetId:door.id,targetState:'closed',usePolicy:'all_players',
  expected:{targetId:null,targetState:'open',usePolicy:'owner_admin'}});
 const remoteObject=(await remoteConfig.json()).object;
 const far=await response({type:'use',id:remote.id,expectedVersion:remoteObject.version,expectedTargetVersion:first.value.object.version});
 assert.equal(far.r.status,403);assert.equal(far.value.error,'out_of_range');
 const spoof=await response({type:'use',id:remote.id,expectedVersion:remoteObject.version,expectedTargetVersion:first.value.object.version,position:{x:8,y:0,z:0}});
 assert.equal(spoof.r.status,400);assert.equal(spoof.value.error,'invalid_command');
 await f.send({type:'remove',id:door.id});
 const missing=await response(useAfterPolicy);
 assert.equal(missing.r.status,404);assert.equal(missing.value.error,'not_found');
 const state=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}})).json();
 assert.equal(state.objects.find(o=>o.id===second.id).state,'closed');
 assert.equal(state.objects.find(o=>o.id===button.id).targetId,door.id);
});

 
test('object owners retain access configuration rights if their role becomes viewer',async t=>{
 const f=await fixture(t);
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:1,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:1},size:{x:.5,y:.5,z:.25}})).json()).object;
 await f.app.shutdown();
 const viewerApp=await createWorldServer({dataPath:f.dataPath,port:0,users:{
  'test-only-owner-viewer-token':{id:'alice',role:'viewer'},
  'test-only-bob-token':{id:'bob',role:'viewer'},
 }});
 await viewerApp.start();
 try{
  const url=`http://127.0.0.1:${viewerApp.address().port}`;
  const send=(body,auth='test-only-owner-viewer-token')=>fetch(url+'/command',{method:'POST',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const access=await send({type:'update',id:door.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
  assert.equal(access.status,200);
  const linked=await send({type:'update',id:button.id,targetId:door.id,targetState:'closed',usePolicy:'all_players',
   expected:{targetId:null,targetState:'open',usePolicy:'owner_admin'}});
  assert.equal(linked.status,200);
  const geometry=await send({type:'update',id:door.id,position:{x:4,y:1.5,z:0},expected:{position:door.position}});
  assert.equal(geometry.status,403);
  const stranger=await send({type:'update',id:door.id,usePolicy:'owner_admin',expected:{usePolicy:'all_players'}},'test-only-bob-token');
  assert.equal(stranger.status,403);
 }finally{await viewerApp.shutdown();}
});

test('concurrent opposite state requests serialize without toggling',async t=>{
 const f=await fixture(t);
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:2,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const publicAccess=await f.send({type:'update',id:door.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
 assert.equal(publicAccess.status,200);
 const policyObject=(await publicAccess.json()).object;
 const opened=await f.send({type:'set_state',id:door.id,state:'open',expectedVersion:policyObject.version});
 assert.equal(opened.status,200);
 const openedObject=(await opened.json()).object;
 const results=await Promise.all([
  f.send({type:'set_state',id:door.id,state:'closed',expectedVersion:openedObject.version}),
  f.send({type:'set_state',id:door.id,state:'open',expectedVersion:openedObject.version},'test-only-bob-token'),
 ]);
 const statuses=results.map(response=>response.status);
 assert.ok(statuses.every(status=>status===200||status===409));
 assert.ok(statuses.filter(status=>status===409).length<=1);
 const state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 const current=state.objects.find(object=>object.id===door.id);
 assert.equal(current.state,'closed');assert.equal(current.version,openedObject.version+1);assert.equal(state.revision,openedObject.version+2);
});

test('retry after a lost set_state response does not change the object twice',async t=>{
 const f=await fixture(t);
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:1,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const command={type:'set_state',id:door.id,state:'open',expectedVersion:0};
 await sendAndDropResponse(f.url,command);
 const persistedAfterLostAck=JSON.parse(await readFile(f.dataPath,'utf8'));
 const first=persistedAfterLostAck.objects.find(object=>object.id===door.id);
 assert.equal(first.state,'open');assert.equal(first.version,1);
 const retry=await f.send(command);
 assert.equal(retry.status,200);
 const result=await retry.json();
 assert.equal(result.revision,persistedAfterLostAck.revision);
 assert.equal(result.object.version,1);
 const persistedAfterRetry=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(persistedAfterRetry.revision,persistedAfterLostAck.revision);
 assert.equal(persistedAfterRetry.objects.find(object=>object.id===door.id).version,1);
});

test('button cannot close a door while an online player occupies the passage',async t=>{
 const f=await fixture(t);
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 await f.send({type:'set_state',id:door.id,state:'open',expectedVersion:0});
 const configured=await f.send({type:'update',id:button.id,targetId:door.id,targetState:'closed',
  expected:{targetId:null,targetState:'open'}});
 const configuredButton=(await configured.json()).object;
 const closed=await f.send({type:'use',id:button.id,expectedVersion:configuredButton.version,expectedTargetVersion:1});
 assert.equal(closed.status,409);
 assert.equal((await closed.json()).error,'occupied');
 const world=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(world.objects.find(object=>object.id===door.id).state,'open');
});

test('closing an open doorway is denied while an online player occupies the passage',async t=>{
 const f=await fixture(t);
 await f.send({type:'move',position:{x:0,y:0,z:0}});
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const open=await f.send({type:'set_state',id:door.id,state:'open',expectedVersion:0});
 assert.equal(open.status,200);
 const closed=await f.send({type:'set_state',id:door.id,state:'closed',expectedVersion:1});
 assert.equal(closed.status,409);assert.equal((await closed.json()).error,'occupied');
 await new Promise(resolve=>setTimeout(resolve,260));
 const moved=await f.send({type:'move',position:{x:2,y:0,z:0}});
 assert.equal(moved.status,200);
 const safe=await f.send({type:'set_state',id:door.id,state:'closed',expectedVersion:1});
 assert.equal(safe.status,200);assert.equal((await safe.json()).object.state,'closed');
});


test('closing a doorway also checks online players without a saved movement record',async t=>{
 const f=await fixture(t);
 await f.send({type:'move',position:{x:0,y:0,z:0}});
 await new Promise(resolve=>setTimeout(resolve,260));
 const moved=await f.send({type:'move',position:{x:5,y:0,z:0}});
 assert.equal(moved.status,200);
 const door=(await (await f.send({type:'build',objectType:'door',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25}})).json()).object;
 const opened=await f.send({type:'set_state',id:door.id,state:'open',expectedVersion:0});
 assert.equal(opened.status,200);
 const bobState=await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}});
 assert.equal(bobState.status,200);
 assert.equal((await bobState.json()).players.some(player=>player.id==='bob'),false,'Bob has no persisted position yet and is at the default spawn.');
 const closed=await f.send({type:'set_state',id:door.id,state:'closed',expectedVersion:1});
 assert.equal(closed.status,409);
 assert.equal((await closed.json()).error,'occupied');
});

test('free button lamp timer is shared, durable, and completes once across restart',async t=>{
 const clock=managedClock(),f=await fixture(t,{clock});
 await activateLamp(f);
 const lamp=(await (await f.send({type:'build',objectType:'lamp',position:{x:1.5,y:.5,z:0},size:{x:.5,y:.5,z:.5}})).json()).object;
 const turnedOff=await f.send({type:'set_state',id:lamp.id,state:'off',expectedVersion:lamp.version});
 const offLamp=(await turnedOff.json()).object;
 const lampPolicy=await f.send({type:'update',id:lamp.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
 const publicLamp=(await lampPolicy.json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const configured=await f.send({type:'update',id:button.id,usePolicy:'all_players',rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:button.version,expectedTargetVersion:publicLamp.version,expected:{usePolicy:'owner_admin',rule:null}});
 assert.equal(configured.status,200);
 const publicButton=(await configured.json()).object;
 const press={type:'use',id:button.id,expectedVersion:publicButton.version,expectedTargetVersion:publicLamp.version};
 await sendAndDropResponse(f.url,press,'test-only-bob-token');
 const committed=JSON.parse(await readFile(f.dataPath,'utf8'));
 const firstResult={run:committed.objects.find(object=>object.id===button.id).lastRun,
  object:committed.objects.find(object=>object.id===lamp.id)};
 assert.equal(firstResult.run.status,'running');assert.equal(firstResult.object.on,true);
 assert.equal(firstResult.run.sourceLampVersion,publicLamp.version);assert.equal(firstResult.run.lampVersion,publicLamp.version+1);
 assert.equal(clock.pendingCount(),1);
 const duplicate=await f.send(press,'test-only-bob-token');
 assert.equal(duplicate.status,200);
 const duplicateRun=await duplicate.json();
 assert.equal(duplicateRun.run.id,firstResult.run.id);
 const activePress={...press,expectedTargetVersion:firstResult.object.version};
 const activeRepeat=await f.send(activePress);
 assert.equal(activeRepeat.status,200);
 assert.equal((await activeRepeat.json()).run.dueAt,firstResult.run.dueAt);
 assert.equal(clock.pendingCount(),1);
 const alice=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 const bob=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}})).json();
 assert.equal(alice.objects.find(object=>object.id===lamp.id).on,true);
 assert.equal(bob.objects.find(object=>object.id===lamp.id).on,true);
 assert.equal(alice.objects.find(object=>object.id===button.id).lastRun.id,firstResult.run.id);
 assert.equal(bob.objects.find(object=>object.id===button.id).lastRun.id,firstResult.run.id);
 assert.deepEqual(committed.objects.find(object=>object.id===button.id).lastRun,firstResult.run);
 await f.app.shutdown();
 await clock.advance(9000);
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0,clock});
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 await restarted.start();
 const afterRestart=await (await fetch(`http://127.0.0.1:${restarted.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(afterRestart.objects.find(object=>object.id===button.id).lastRun.id,firstResult.run.id);
 assert.equal(afterRestart.objects.find(object=>object.id===button.id).lastRun.dueAt,firstResult.run.dueAt);
 await clock.advance(1000);
 const [completedAlice,completedBob]=await Promise.all(['alice','bob'].map(auth=>fetch(`http://127.0.0.1:${restarted.address().port}/state`,{headers:{Authorization:`Bearer ${auth==='alice'?token:'test-only-bob-token'}`}}).then(response=>response.json())));
 const completedLamp=completedAlice.objects.find(object=>object.id===lamp.id),completedButton=completedAlice.objects.find(object=>object.id===button.id);
 assert.equal(completedLamp.on,false);assert.equal(completedLamp.version,publicLamp.version+2);
 assert.equal(completedButton.lastRun.status,'completed');assert.equal(completedButton.lastRun.reason,'duration_elapsed');
 assert.equal(completedBob.objects.find(object=>object.id===lamp.id).on,false);
 assert.equal(completedBob.objects.find(object=>object.id===button.id).lastRun.id,firstResult.run.id);
 const completedRevision=completedAlice.revision;
 await restarted.shutdown();
 await clock.advance(5000);
 const secondRestart=await createWorldServer({dataPath:f.dataPath,users,port:0,clock});
 t.after(async()=>{if(secondRestart.listening)await secondRestart.shutdown();});
 await secondRestart.start();
 const final=await (await fetch(`http://127.0.0.1:${secondRestart.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(final.revision,completedRevision);
 assert.equal(final.objects.find(object=>object.id===lamp.id).version,completedLamp.version);
 assert.deepEqual(final.objects.find(object=>object.id===button.id).lastRun,completedButton.lastRun);
});
test('overdue lamp timer is saved before listening and is not applied again after restart',async t=>{
 const clock=managedClock(),f=await fixture(t,{clock});
 await activateLamp(f);
 const lamp=(await (await f.send({type:'build',objectType:'lamp',position:{x:1.5,y:.5,z:0},size:{x:.5,y:.5,z:.5}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const configured=await f.send({type:'update',id:button.id,usePolicy:'all_players',
  rule:{lampId:lamp.id,durationSeconds:10,enabled:true},expectedVersion:button.version,expectedTargetVersion:lamp.version,
  expected:{usePolicy:'owner_admin',rule:null}});
 const configuredButton=(await configured.json()).object;
 const press=await f.send({type:'use',id:button.id,expectedVersion:configuredButton.version,expectedTargetVersion:lamp.version});
 assert.equal(press.status,200);
 const activeRun=(await press.json()).run;
 await f.app.shutdown();
 await clock.advance(10_000);
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0,clock});
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const beforeListen=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(beforeListen.objects.find(object=>object.id===button.id).lastRun.status,'running');
 await restarted.start();
 const [alice,bob]=await Promise.all(['alice','bob'].map((_,index)=>fetch(`http://127.0.0.1:${restarted.address().port}/state`,
  {headers:{Authorization:`Bearer ${index===0?token:'test-only-bob-token'}`}}).then(response=>response.json())));
 const completed=alice.objects.find(object=>object.id===button.id).lastRun;
 assert.equal(completed.id,activeRun.id);assert.equal(completed.status,'completed');assert.equal(completed.reason,'duration_elapsed');
 assert.equal(alice.objects.find(object=>object.id===lamp.id).on,false);
 assert.equal(bob.objects.find(object=>object.id===lamp.id).on,false);
 const revision=alice.revision,lampVersion=alice.objects.find(object=>object.id===lamp.id).version;
 await restarted.shutdown();
 const second=await createWorldServer({dataPath:f.dataPath,users,port:0,clock});await second.start();
 t.after(async()=>{if(second.listening)await second.shutdown();});
 const final=await (await fetch(`http://127.0.0.1:${second.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(final.revision,revision);assert.equal(final.objects.find(object=>object.id===lamp.id).version,lampVersion);
 assert.deepEqual(final.objects.find(object=>object.id===button.id).lastRun,completed);
});

test('lamp rule updates require current button and lamp versions without side effects',async t=>{
 const clock=managedClock(),f=await fixture(t,{clock});
 await activateLamp(f);
 const lamp=(await (await f.send({type:'build',objectType:'lamp',position:{x:1.5,y:.5,z:0},size:{x:.5,y:.5,z:.5}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const config={type:'update',id:button.id,rule:{lampId:lamp.id,durationSeconds:10,enabled:true},expected:{rule:null}};
 async function rejectUnchanged(command,status,error) {
  const before=JSON.parse(await readFile(f.dataPath,'utf8'));
  const response=await f.send(command);
  assert.equal(response.status,status);assert.equal((await response.json()).error,error);
  assert.deepEqual(JSON.parse(await readFile(f.dataPath,'utf8')),before);
  assert.equal(clock.pendingCount(),0);
 }
 await rejectUnchanged(config,400,'invalid_command');
 await rejectUnchanged({...config,expectedVersion:button.version},400,'invalid_command');
 await rejectUnchanged({...config,expectedTargetVersion:lamp.version},400,'invalid_command');
 const legacyUpdate=await f.send({type:'update',id:button.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
 assert.equal(legacyUpdate.status,200);
 const currentButton=(await legacyUpdate.json()).object;
 await rejectUnchanged({...config,expectedVersion:button.version,expectedTargetVersion:lamp.version},409,'conflict');
 const lampChange=await f.send({type:'set_state',id:lamp.id,state:'off',expectedVersion:lamp.version});
 assert.equal(lampChange.status,200);
 const currentLamp=(await lampChange.json()).object;
 await rejectUnchanged({...config,expectedVersion:currentButton.version,expectedTargetVersion:lamp.version},409,'conflict');
 const configured=await f.send({...config,expectedVersion:currentButton.version,expectedTargetVersion:currentLamp.version});
 assert.equal(configured.status,200);
 const savedButton=(await configured.json()).object;
 assert.equal(savedButton.rule.lampId,lamp.id);assert.equal(savedButton.version,currentButton.version+1);
 assert.equal(clock.pendingCount(),0);
 const use=await f.send({type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:currentLamp.version});
 assert.equal(use.status,200);assert.equal(clock.pendingCount(),1);
});

test('deleting a lamp during its button run records lamp_missing for both clients',async t=>{
 const clock=managedClock(),f=await fixture(t,{clock});
 await activateLamp(f);
 const lamp=(await (await f.send({type:'build',objectType:'lamp',position:{x:1.5,y:.5,z:0},size:{x:.5,y:.5,z:.5}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const configured=await f.send({type:'update',id:button.id,rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:button.version,expectedTargetVersion:lamp.version,expected:{rule:null}});
 assert.equal(configured.status,200);
 const savedButton=(await configured.json()).object;
 const pressed=await f.send({type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:lamp.version});
 assert.equal(pressed.status,200);assert.equal((await pressed.json()).run.status,'running');
 assert.equal(clock.pendingCount(),1);
 const removed=await f.send({type:'remove',id:lamp.id});
 assert.equal(removed.status,200);
 await clock.advance(10_000);
 const [alice,bob]=await Promise.all(['alice','bob'].map(auth=>fetch(f.url+'/state',{
  headers:{Authorization:'Bearer '+(auth==='alice'?token:'test-only-bob-token')}}).then(response=>response.json())));
 for(const state of [alice,bob]) {
  assert.equal(state.objects.some(object=>object.id===lamp.id),false);
  const run=state.objects.find(object=>object.id===button.id).lastRun;
  assert.equal(run.status,'stale');assert.equal(run.reason,'lamp_missing');
 }
 assert.deepEqual(alice.objects.find(object=>object.id===button.id).lastRun,bob.objects.find(object=>object.id===button.id).lastRun);
 assert.equal(clock.pendingCount(),0);
});

test('lamp rule checks permissions and stale versions; owner and admin can stop safely',async t=>{
 const clock=managedClock(),adminToken='test-only-admin-token';
 const f=await fixture(t,{clock,users:{...users,[adminToken]:{id:'root',role:'admin'}}});
 await activateLamp(f);
 const lamp=(await (await f.send({type:'build',objectType:'lamp',position:{x:1.5,y:.5,z:0},size:{x:.5,y:.5,z:.5}})).json()).object;
 const button=(await (await f.send({type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}})).json()).object;
 const beforeInvalid=JSON.parse(await readFile(f.dataPath,'utf8')).revision;
 for(const [rule,status,error] of [
  [{lampId:lamp.id,durationSeconds:0,enabled:true},400,'invalid_command'],
  [{lampId:lamp.id,durationSeconds:1.5,enabled:true},400,'invalid_command'],
  [{lampId:lamp.id,durationSeconds:10,enabled:true,script:'ignored'},400,'invalid_command'],
  [{lampId:'missing-lamp',durationSeconds:10,enabled:true},409,'invalid_target'],
 ]) {
  const rejected=await f.send({type:'update',id:button.id,rule,expectedVersion:button.version,expectedTargetVersion:lamp.version,expected:{rule:null}});
  assert.equal(rejected.status,status);assert.equal((await rejected.json()).error,error);
 }
 const afterInvalid=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(afterInvalid.revision,beforeInvalid);assert.equal(afterInvalid.objects.find(object=>object.id===button.id).rule,undefined);
 assert.equal(clock.pendingCount(),0);
 let configured=await f.send({type:'update',id:button.id,usePolicy:'all_players',rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:button.version,expectedTargetVersion:lamp.version,expected:{usePolicy:'owner_admin',rule:null}});
 assert.equal(configured.status,200);
 let savedButton=(await configured.json()).object;
 const denied=await f.send({type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:lamp.version},'test-only-bob-token');
 assert.equal(denied.status,403);assert.equal((await denied.json()).error,'forbidden');
 const unchanged=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(unchanged.objects.find(object=>object.id===lamp.id).on,true);
 assert.equal(unchanged.objects.find(object=>object.id===button.id).lastRun,undefined);
 const lampPolicy=await f.send({type:'update',id:lamp.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
 const publicLamp=(await lampPolicy.json()).object;
 const stale=await f.send({type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:lamp.version},'test-only-bob-token');
 assert.equal(stale.status,409);assert.equal((await stale.json()).error,'conflict');
 let press={type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:publicLamp.version};
 const first=await f.send(press,'test-only-bob-token');assert.equal(first.status,200);
 const firstRun=(await first.json()).run;
 const changedRule={lampId:lamp.id,durationSeconds:11,enabled:true};
 const ruleUpdate=await f.send({type:'update',id:button.id,rule:changedRule,expectedVersion:savedButton.version,expectedTargetVersion:firstRun.lampVersion,
  expected:{rule:{lampId:lamp.id,durationSeconds:10,enabled:true}}});
 assert.equal(ruleUpdate.status,200);savedButton=(await ruleUpdate.json()).object;
 await clock.advance(10000);
 let state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 let currentButton=state.objects.find(object=>object.id===button.id),currentLamp=state.objects.find(object=>object.id===lamp.id);
 assert.equal(currentButton.lastRun.status,'stale');assert.equal(currentButton.lastRun.reason,'button_changed');
 assert.equal(currentLamp.on,true,'a changed rule must not be overwritten by its old timer');
 const restoreRule=await f.send({type:'update',id:button.id,rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:savedButton.version,expectedTargetVersion:currentLamp.version,expected:{rule:changedRule}});
 assert.equal(restoreRule.status,200);savedButton=(await restoreRule.json()).object;
 press={type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:currentLamp.version};
 const second=await f.send(press,'test-only-bob-token');assert.equal(second.status,200);
 const manualOff=await f.send({type:'set_state',id:lamp.id,state:'off',expectedVersion:currentLamp.version});
 assert.equal(manualOff.status,200);
 await clock.advance(10000);
 state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 currentButton=state.objects.find(object=>object.id===button.id);currentLamp=state.objects.find(object=>object.id===lamp.id);
 assert.equal(currentButton.lastRun.status,'stale');assert.equal(currentButton.lastRun.reason,'lamp_changed');
 assert.equal(currentLamp.on,false);
 press={type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:currentLamp.version};
 const third=await f.send(press,'test-only-bob-token');assert.equal(third.status,200);
 const forbiddenStop=await f.send({type:'stop_rule',id:button.id,expectedVersion:savedButton.version},'test-only-bob-token');
 assert.equal(forbiddenStop.status,403);
 const ownerStop=await f.send({type:'stop_rule',id:button.id,expectedVersion:savedButton.version});
 assert.equal(ownerStop.status,200);
 const ownerStopped=await ownerStop.json();
 let stopped=ownerStopped.run;
 assert.equal(stopped.status,'stopped');assert.equal(stopped.reason,'stopped_by_owner');
 state=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(state.objects.find(object=>object.id===lamp.id).on,false);
 assert.equal(state.objects.find(object=>object.id===button.id).rule.enabled,false);
 assert.equal(clock.pendingCount(),0);
 const afterOwnerStopRevision=state.revision;
 const reenable=await f.send({type:'update',id:button.id,rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:ownerStopped.button.version,expectedTargetVersion:ownerStopped.object.version,
  expected:{rule:{lampId:lamp.id,durationSeconds:10,enabled:false}}});
 assert.equal(reenable.status,200);savedButton=(await reenable.json()).object;
 press={type:'use',id:button.id,expectedVersion:savedButton.version,expectedTargetVersion:state.objects.find(object=>object.id===lamp.id).version};
 const fourth=await f.send(press,'test-only-bob-token');assert.equal(fourth.status,200);
 const adminStop=await f.send({type:'stop_rule',id:button.id,expectedVersion:savedButton.version},adminToken);
 assert.equal(adminStop.status,200);
 stopped=(await adminStop.json()).run;
 assert.equal(stopped.status,'stopped');assert.equal(stopped.reason,'stopped_by_admin');
 await clock.advance(10000);
 const final=await (await fetch(f.url+'/state',{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(final.objects.find(object=>object.id===lamp.id).on,false);
 assert.equal(final.objects.find(object=>object.id===button.id).lastRun.id,stopped.id);
 assert.ok(final.revision>afterOwnerStopRevision);
});

test('lamp state and changed world lighting are shared by clients and persist across server restart',async t=>{
 const adminToken='test-only-admin-token';
 const f=await fixture(t,{users:{...users,[adminToken]:{id:'root',role:'admin'}}});
 const initial=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 assert.deepEqual(initial.lighting,{version:0,ambientIntensity:2.6,sunIntensity:3.1});
 const applied=await f.send({type:'set_lighting',ambientIntensity:.4,sunIntensity:.7,expectedVersion:0},adminToken);
 assert.equal(applied.status,200);
 const lighting=(await applied.json()).lighting;
 assert.deepEqual(lighting,{version:1,ambientIntensity:.4,sunIntensity:.7});
 await activateLamp(f);
 const built=await f.send({type:'build',objectType:'lamp',position:{x:1,y:.5,z:0},size:{x:.5,y:.5,z:.5}});
 assert.equal(built.status,200);
 const lamp=(await built.json()).object;
 const switched=await f.send({type:'set_state',id:lamp.id,state:'off',expectedVersion:0});
 assert.equal(switched.status,200);
 const visible=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer test-only-bob-token'}})).json();
 assert.deepEqual(visible.lighting,lighting);
 assert.equal(visible.objects.find(object=>object.id===lamp.id).on,false);
 await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users:{...users,[adminToken]:{id:'root',role:'admin'}},port:0});
 await restarted.start();
 try {
  const url='http://127.0.0.1:'+restarted.address().port+'/state';
  const restored=await (await fetch(url,{headers:{Authorization:'Bearer '+token}})).json();
  const reconnectedBob=await (await fetch(url,{headers:{Authorization:'Bearer test-only-bob-token'}})).json();
  assert.deepEqual(restored.lighting,lighting);
  assert.deepEqual(reconnectedBob.lighting,lighting);
  assert.equal(restored.objects.find(object=>object.id===lamp.id).on,false);
  assert.equal(reconnectedBob.objects.find(object=>object.id===lamp.id).on,false);
 } finally {await restarted.shutdown();}
});

test('private blueprint preview and two atomic placements survive lost response and restart',async t=>{
 let catalogSawPrivateData=false;
 const f=await fixture(t,{catalogReader:snapshot=>{
  catalogSawPrivateData ||= Object.hasOwn(snapshot,'projects') || Object.hasOwn(snapshot,'blueprints');
  return snapshot.catalog;
 }});
 let app=f.app,url=f.url;
 const post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const read=(route,auth=token)=>fetch(url+route,{headers:{Authorization:'Bearer '+auth}});
 await activateLamp(f);
 const built=await f.send({type:'build_group',objects:[
  {objectType:'door',position:{x:0,y:0,z:0},size:{x:2,y:3,z:.25},color:'#123456'},
  {objectType:'button',position:{x:1,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#123456'},
  {objectType:'lamp',position:{x:1.5,y:1,z:0},size:{x:.5,y:2,z:.5},color:'#123456'},
  {objectType:'button',position:{x:2,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#654321'},
  {objectType:'stairs',direction:'north',position:{x:3,y:0,z:0},size:{x:4,y:2,z:8},color:'#abcdef'},
 ]});
 assert.equal(built.status,200);const sourceObjects=(await built.json()).objects;
 const [door,targetButton,lamp,ruleButton]=sourceObjects;
 const linked=await f.send({type:'update',id:targetButton.id,targetId:door.id,targetState:'closed',expected:{targetId:null,targetState:'open'}});
 assert.equal(linked.status,200);
 const catalogBefore=await (await read('/catalog')).json();
 const configured=await post('/action',{worldId:catalogBefore.worldId,catalogVersion:catalogBefore.catalogVersion,capabilityId:'button',
  action:'configure_lamp_rule',input:{buttonId:ruleButton.id,rule:{lampId:lamp.id,durationSeconds:30,enabled:true},
   expectedVersion:0,expectedTargetVersion:0,expected:{rule:null}}});
 assert.equal(configured.status,200);
 const running=await f.send({type:'use',id:ruleButton.id,expectedVersion:1,expectedTargetVersion:0});
 assert.equal(running.status,200);assert.equal((await running.json()).run.status,'running');
 const catalog=await (await read('/catalog')).json(),world=await (await read('/state')).json();
 const capture=await post('/blueprints',{worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,expectedRevision:world.revision,
  objectIds:sourceObjects.map(object=>object.id)});
 assert.equal(capture.status,200);const blueprint=await capture.json();
 assert.equal(blueprint.sourceWorldId,catalog.worldId);assert.equal(blueprint.ownerId,'alice');assert.equal(blueprint.version,1);
 for(const object of sourceObjects) assert.equal(JSON.stringify(blueprint.members).includes(object.id),false);
 assert.deepEqual((await (await read('/blueprints')).json()).blueprints.map(item=>item.id),[blueprint.id]);
 assert.deepEqual((await (await read('/blueprints','test-only-bob-token')).json()).blueprints,[]);
 assert.equal((await read('/blueprints/'+blueprint.id,'test-only-bob-token')).status,404);
 const publicState=await (await read('/state','test-only-bob-token')).json();
 assert.equal(Object.hasOwn(publicState,'blueprints'),false);
 assert.equal(Object.hasOwn(await (await read('/catalog')).json(),'blueprints'),false);
 const beforePreview=await readFile(f.dataPath,'utf8');
 const firstPreviewResponse=await post('/blueprints/'+blueprint.id+'/preview',{
  worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,blueprintVersion:blueprint.version,anchor:{x:10,y:0,z:10},rotation:0});
 assert.equal(firstPreviewResponse.status,200);const firstPreview=await firstPreviewResponse.json();
 assert.equal(await readFile(f.dataPath,'utf8'),beforePreview);
 assert.equal(firstPreview.preview.objects.length,5);assert.equal(firstPreview.apply.blueprintVersion,1);
 const firstRoute='/blueprints/'+blueprint.id+'/apply';
 await sendAndDropResponse(url,firstPreview.apply,token,firstRoute);
 const appliedSave=JSON.parse(await readFile(f.dataPath,'utf8')),firstRecord=appliedSave.blueprints[0].placements[0];
 assert.equal(appliedSave.revision,world.revision+1);assert.equal(firstRecord.objectIds.length,5);
 const firstReceipt={blueprintId:blueprint.id,operationId:firstPreview.apply.operationId,revision:firstRecord.revision,objectIds:firstRecord.objectIds};
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const replayResponse=await post(firstRoute,firstPreview.apply);assert.equal(replayResponse.status,200);
 assert.deepEqual(await replayResponse.json(),firstReceipt);
 assert.equal(JSON.parse(await readFile(f.dataPath,'utf8')).objects.length,sourceObjects.length+5);
 const conflict=await post(firstRoute,{...firstPreview.apply,anchor:{x:11,y:0,z:10}});
 assert.equal(conflict.status,409);assert.equal((await conflict.json()).error,'conflict');
 const secondPreviewResponse=await post('/blueprints/'+blueprint.id+'/preview',{
  worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,blueprintVersion:blueprint.version,anchor:{x:20,y:0,z:20},rotation:90});
 assert.equal(secondPreviewResponse.status,200);
 const secondPreview=await secondPreviewResponse.json(),secondApply=await post('/blueprints/'+blueprint.id+'/apply',secondPreview.apply);
 assert.equal(secondApply.status,200);const secondReceipt=await secondApply.json();
 assert.equal(secondReceipt.revision,firstReceipt.revision+1);
 assert.equal(new Set([...firstReceipt.objectIds,...secondReceipt.objectIds]).size,10);
 const saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 for(const ids of [firstReceipt.objectIds,secondReceipt.objectIds]){
  const group=ids.map(id=>saved.objects.find(object=>object.id===id));
  assert.equal(group[1].ownerId,'alice');assert.equal(group[1].targetId,group[0].id);assert.equal(group[1].version,0);
  assert.deepEqual(group[3].rule,{lampId:group[2].id,durationSeconds:30,enabled:true});
  assert.equal(group[3].lastRun,undefined);assert.equal(group[3].version,0);
  assert.equal(group[2].on,true);assert.equal(group[2].version,0);
 }
 const rotated=secondReceipt.objectIds.map(id=>saved.objects.find(object=>object.id===id));
 assert.deepEqual(rotated[4].position,{x:20,y:0,z:23});assert.equal(rotated[4].direction,'east');
 assert.deepEqual(rotated[4].size,{x:8,y:2,z:4});
 const bob=await (await read('/state','test-only-bob-token')).json();
 assert.equal(bob.objects.length,sourceObjects.length+10);assert.equal(bob.revision,secondReceipt.revision);
 assert.equal(Object.hasOwn(bob,'blueprints'),false);
 assert.deepEqual((await (await read('/blueprints','test-only-bob-token')).json()).blueprints,[]);
 assert.equal((await read('/blueprints/'+blueprint.id,'test-only-bob-token')).status,404);
 const saveBeforeSharedRestart=await readFile(f.dataPath,'utf8');
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 url='http://127.0.0.1:'+app.address().port;
 const firstAfterRestart=await post(firstRoute,firstPreview.apply),secondAfterRestart=await post(firstRoute,secondPreview.apply);
 assert.equal(firstAfterRestart.status,200);assert.deepEqual(await firstAfterRestart.json(),firstReceipt);
 assert.equal(secondAfterRestart.status,200);assert.deepEqual(await secondAfterRestart.json(),secondReceipt);
 assert.equal(await readFile(f.dataPath,'utf8'),saveBeforeSharedRestart);
 const afterSharedRestart=JSON.parse(saveBeforeSharedRestart);
 for(const receipt of [firstReceipt,secondReceipt]){
  const group=receipt.objectIds.map(id=>afterSharedRestart.objects.find(object=>object.id===id));
  assert.equal(group[1].targetId,group[0].id);
  assert.deepEqual(group[3].rule,{lampId:group[2].id,durationSeconds:30,enabled:true});
 }
 const bobAfterRestart=await (await read('/state','test-only-bob-token')).json();
 assert.equal(bobAfterRestart.objects.length,sourceObjects.length+10);
 assert.equal(bobAfterRestart.revision,secondReceipt.revision);
 assert.equal(catalogSawPrivateData,false);
});
test('blueprint v2 stays private, checks direct Apply capabilities, and survives viewer replay and restart',async t=>{
 const f=await fixture(t);
 let app=f.app,url=f.url;
 const read=(route,auth=token)=>fetch(url+route,{headers:{Authorization:'Bearer '+auth}}),
  post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const built=await f.send({type:'build_group',objects:[
  {objectType:'door',position:{x:0,y:0,z:0},size:{x:2,y:3,z:.25},color:'#123456'},
  {objectType:'button',position:{x:1,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#123456'},
 ]});
 const sourceObjects=(await built.json()).objects,[door,button]=sourceObjects;
 const linked=await f.send({type:'update',id:button.id,targetId:door.id,targetState:'open',expected:{targetId:null,targetState:'open'}});
 assert.equal(linked.status,200);
 const catalog=await (await read('/catalog')).json(),world=await (await read('/state')).json();
 const capture=await post('/blueprints',{worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,
  expectedRevision:world.revision,objectIds:sourceObjects.map(object=>object.id)});
 assert.equal(capture.status,200);const blueprint=await capture.json();
 const legacyKeys=Object.keys(blueprint).sort();
 assert.deepEqual(legacyKeys,['id','members','ownerId','placements','requiredCapabilities','sourceRevision','sourceWorldId','version'].sort());
 assert.equal(blueprint.version,1);
 const firstPreview=await (await post('/blueprints/'+blueprint.id+'/preview',{
  worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,blueprintVersion:1,anchor:{x:10,y:0,z:10},rotation:0})).json();
 const firstResponse=await post('/blueprints/'+blueprint.id+'/apply',firstPreview.apply);
 assert.equal(firstResponse.status,200);const firstReceipt=await firstResponse.json();
 const extra=(await (await f.send({type:'build',objectType:'block',position:{x:4,y:0,z:0}})).json()).object;
 const afterBuild=await (await read('/state')).json();
 const v2Request={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,expectedRevision:afterBuild.revision,
  expectedBlueprintVersion:1,objectIds:[door.id,button.id,extra.id]};
 const v2Response=await post('/blueprints/'+blueprint.id+'/versions',v2Request);
 assert.equal(v2Response.status,200);const version2=await v2Response.json();
 assert.equal(version2.version,2);assert.equal(version2.members.length,3);
 const legacyAfterV2=await (await read('/blueprints/'+blueprint.id)).json();
 assert.deepEqual(Object.keys(legacyAfterV2).sort(),legacyKeys);
 assert.equal(legacyAfterV2.version,1);assert.equal(legacyAfterV2.members.length,2);
 assert.equal(legacyAfterV2.placements.length,1);
 assert.equal(Object.hasOwn(legacyAfterV2.placements[0],'blueprintVersion'),false);
 const versionsAfterV2=await (await read('/blueprints/'+blueprint.id+'/versions')).json();
 assert.equal(versionsAfterV2.currentVersion,2);
 assert.deepEqual(versionsAfterV2.versions.map(item=>item.version),[1,2]);
 const staleVersionBefore=await readFile(f.dataPath,'utf8');
 const staleVersion=await post('/blueprints/'+blueprint.id+'/versions',{...v2Request,expectedBlueprintVersion:1});
 assert.equal(staleVersion.status,409);assert.equal((await staleVersion.json()).error,'stale_version');
 assert.equal(await readFile(f.dataPath,'utf8'),staleVersionBefore);
 const restricted=await f.app.replaceCatalog([{id:'door',actions:['build']},{id:'button',actions:['build']}]);
 const noCapabilityBody={operationId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',worldId:catalog.worldId,
  catalogVersion:restricted.catalogVersion,blueprintVersion:2,anchor:{x:20,y:0,z:20},rotation:0};
 const beforeRefusedApply=await readFile(f.dataPath,'utf8');
 const noCapability=await post('/blueprints/'+blueprint.id+'/apply',noCapabilityBody);
 assert.equal(noCapability.status,409);assert.equal((await noCapability.json()).error,'unsupported_capability');
 assert.equal(await readFile(f.dataPath,'utf8'),beforeRefusedApply);
 const restored=await f.app.replaceCatalog(catalog.capabilities);
 const viewerUsers={...users,[token]:{id:'alice',role:'viewer'}};
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users:viewerUsers,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const viewerBefore=await readFile(f.dataPath,'utf8');
 const viewerApply=await post('/blueprints/'+blueprint.id+'/apply',{...noCapabilityBody,
  operationId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',catalogVersion:restored.catalogVersion},token);
 assert.equal(viewerApply.status,403);assert.equal((await viewerApply.json()).error,'forbidden');
 assert.equal(await readFile(f.dataPath,'utf8'),viewerBefore);
 const viewerReplay=await post('/blueprints/'+blueprint.id+'/apply',firstPreview.apply,token);
 assert.equal(viewerReplay.status,200);assert.deepEqual(await viewerReplay.json(),firstReceipt);
 assert.equal(await readFile(f.dataPath,'utf8'),viewerBefore);
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const secondPreviewResponse=await post('/blueprints/'+blueprint.id+'/preview',{
  worldId:catalog.worldId,catalogVersion:restored.catalogVersion,blueprintVersion:2,anchor:{x:20,y:0,z:20},rotation:90});
 assert.equal(secondPreviewResponse.status,200);const secondPreview=await secondPreviewResponse.json();
 const secondResponse=await post('/blueprints/'+blueprint.id+'/apply',secondPreview.apply);
 assert.equal(secondResponse.status,200);const secondReceipt=await secondResponse.json();
 assert.equal(secondReceipt.objectIds.length,3);
 const beforeRestart=JSON.parse(await readFile(f.dataPath,'utf8'));
 const firstCopyBefore=firstReceipt.objectIds.map(id=>beforeRestart.objects.find(object=>object.id===id));
 assert.equal(firstCopyBefore[1].targetId,firstCopyBefore[0].id);
 await app.shutdown();
 app=await createWorldServer({dataPath:f.dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();});
 url='http://127.0.0.1:'+app.address().port;
 const savedBeforeReplay=await readFile(f.dataPath,'utf8');
 const replayV1=await post('/blueprints/'+blueprint.id+'/apply',firstPreview.apply);
 const replayV2=await post('/blueprints/'+blueprint.id+'/apply',secondPreview.apply);
 assert.equal(replayV1.status,200);assert.deepEqual(await replayV1.json(),firstReceipt);
 assert.equal(replayV2.status,200);assert.deepEqual(await replayV2.json(),secondReceipt);
 assert.equal(await readFile(f.dataPath,'utf8'),savedBeforeReplay);
 const afterRestart=JSON.parse(savedBeforeReplay);
 assert.deepEqual(firstReceipt.objectIds.map(id=>afterRestart.objects.find(object=>object.id===id)),firstCopyBefore);
 const restoredVersions=await (await read('/blueprints/'+blueprint.id+'/versions')).json();
 assert.equal(restoredVersions.currentVersion,2);
 assert.deepEqual(restoredVersions.versions.map(item=>item.version),[1,2]);
 assert.deepEqual(restoredVersions.versions.map(item=>item.verificationEvidence.length),[1,1]);
 assert.deepEqual(restoredVersions.versions[1].verificationEvidence[0],{
  blueprintVersion:2,operationId:secondReceipt.operationId,revision:secondReceipt.revision,objectIds:secondReceipt.objectIds});
 const bob=await (await read('/state','test-only-bob-token')).json();
 assert.equal(bob.objects.length,sourceObjects.length+1+firstReceipt.objectIds.length+secondReceipt.objectIds.length);
 assert.equal((await read('/blueprints/'+blueprint.id+'/versions','test-only-bob-token')).status,404);
});
test('version-five blueprint save migrates receipts to v8 without inventing evidence',async t=>{
 const f=await fixture(t);
 const built=await f.send({type:'build_group',objects:[
  {objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'block',position:{x:2,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
 ]});
 const sources=(await built.json()).objects,catalog=await (await fetch(f.url+'/catalog',{headers:{Authorization:'Bearer '+token}})).json(),
  world=await (await fetch(f.url+'/state',{headers:{Authorization:'Bearer '+token}})).json();
 const capture=await fetch(f.url+'/blueprints',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
  body:JSON.stringify({worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,expectedRevision:world.revision,objectIds:sources.map(object=>object.id)})});
 const blueprint=await capture.json();
 const preview=await (await fetch(f.url+'/blueprints/'+blueprint.id+'/preview',{method:'POST',
  headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
  body:JSON.stringify({worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,blueprintVersion:1,anchor:{x:10,y:0,z:10},rotation:0})})).json();
 const applied=await fetch(f.url+'/blueprints/'+blueprint.id+'/apply',{method:'POST',
  headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(preview.apply)});
 assert.equal(applied.status,200);const receipt=await applied.json();
 await f.app.shutdown();
 const legacy=JSON.parse(await readFile(f.dataPath,'utf8')),worldId=legacy.worldId,objects=structuredClone(legacy.objects),
  oldBlueprint=structuredClone(legacy.blueprints[0]);
 legacy.version=5;
 for(const item of legacy.blueprints){
  delete item.versions;delete item.verificationEvidence;
  item.placements=item.placements.map(({blueprintVersion,...placement})=>placement);
 }
 await writeFile(f.dataPath,JSON.stringify(legacy));
 const migratedServer=await createWorldServer({dataPath:f.dataPath,users,port:0});
 t.after(async()=>{if(migratedServer.listening)await migratedServer.shutdown();});
 const migrated=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(migrated.version,8);assert.equal(migrated.worldId,worldId);
 assert.deepEqual(migrated.objects,objects);
 assert.deepEqual(migrated.blueprints[0].members,oldBlueprint.members);
 assert.deepEqual(migrated.blueprints[0].versions,[]);
 assert.deepEqual(migrated.blueprints[0].verificationEvidence,[]);
 assert.deepEqual(migrated.blueprints[0].placements,[{blueprintVersion:1,...oldBlueprint.placements[0]}]);
 await migratedServer.start();
 const versions=await (await fetch('http://127.0.0.1:'+migratedServer.address().port+
  '/blueprints/'+blueprint.id+'/versions',{headers:{Authorization:'Bearer '+token}})).json();
 assert.equal(versions.currentVersion,1);assert.deepEqual(versions.versions[0].verificationEvidence,[]);
 assert.equal(versions.versions[0].members.length,2);assert.equal(receipt.objectIds.length,2);
});
test('blueprint failures leave the saved world unchanged and capture enforces source ownership',async t=>{
 const carolToken='test-only-carol-token',f=await fixture(t,{users:{...users,[carolToken]:{id:'carol',role:'builder'}}});
 const post=(route,body,auth=token)=>fetch(f.url+route,{method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const read=(route,auth=token)=>fetch(f.url+route,{headers:{Authorization:'Bearer '+auth}});
 const aliceBuilt=await f.send({type:'build_group',objects:[
  {objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'block',position:{x:2,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
 ]});
 const aliceObjects=(await aliceBuilt.json()).objects;
 const carolBuild=await post('/command',{type:'build',objectType:'block',position:{x:5,y:0,z:0}},carolToken);
 assert.equal(carolBuild.status,200);const carolObject=(await carolBuild.json()).object;
 const catalog=await (await read('/catalog')).json(),state=await (await read('/state')).json();
 const captureInput={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,expectedRevision:state.revision,objectIds:aliceObjects.map(object=>object.id)};
 const beforeCapture=await readFile(f.dataPath,'utf8');
 for(const [body,code,status] of [
  [{...captureInput,worldId:'33333333-3333-4333-8333-333333333333'},'wrong_world',409],
  [{...captureInput,expectedRevision:state.revision-1},'stale_version',409],
  [{...captureInput,objectIds:[aliceObjects[0].id,carolObject.id]},'forbidden',403],
  [{...captureInput,objectIds:[aliceObjects[0].id,'missing-object']},'not_found',404],
 ]){
  const refused=await post('/blueprints',body);assert.equal(refused.status,status);
  assert.equal((await refused.json()).error,code);assert.equal(await readFile(f.dataPath,'utf8'),beforeCapture);
 }
 const created=await post('/blueprints',captureInput);assert.equal(created.status,200);const blueprint=await created.json();
 const previewInput={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,blueprintVersion:blueprint.version,anchor:{x:10,y:0,z:10},rotation:0};
 const beforePreview=await readFile(f.dataPath,'utf8');
 for(const [body,code] of [
  [{...previewInput,worldId:'33333333-3333-4333-8333-333333333333'},'wrong_world'],
  [{...previewInput,catalogVersion:catalog.catalogVersion+1},'stale_version'],
  [{...previewInput,blueprintVersion:blueprint.version+1},'stale_version'],
  [{...previewInput,anchor:{x:1000,y:0,z:0}},'invalid_blueprint_geometry'],
 ]){
  const refused=await post('/blueprints/'+blueprint.id+'/preview',body);assert.equal(refused.status,409);
  assert.equal((await refused.json()).error,code);assert.equal(await readFile(f.dataPath,'utf8'),beforePreview);
 }
 assert.equal((await post('/blueprints/'+blueprint.id+'/preview',previewInput,'test-only-bob-token')).status,404);
 const preview=await (await post('/blueprints/'+blueprint.id+'/preview',previewInput)).json();
 const beforeApply=await readFile(f.dataPath,'utf8');
 for(const [body,code,status] of [
  [{...preview.apply,worldId:'33333333-3333-4333-8333-333333333333'},'wrong_world',409],
  [{...preview.apply,catalogVersion:catalog.catalogVersion+1},'stale_version',409],
  [{...preview.apply,blueprintVersion:blueprint.version+1},'stale_version',409],
 ]){
  const refused=await post('/blueprints/'+blueprint.id+'/apply',body);assert.equal(refused.status,status);
  assert.equal((await refused.json()).error,code);assert.equal(await readFile(f.dataPath,'utf8'),beforeApply);
 }
 const changed=await f.app.replaceCatalog([{id:'port',actions:['build']}]);
 const noCapability={...previewInput,catalogVersion:changed.catalogVersion};
 const unavailable=await post('/blueprints/'+blueprint.id+'/preview',noCapability);
 assert.equal(unavailable.status,409);assert.equal((await unavailable.json()).error,'unsupported_capability');
 assert.equal(JSON.parse(await readFile(f.dataPath,'utf8')).blueprints[0].placements.length,0);
});

test('private lamp build step waits for this world activation and applies once after restart',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-project-step-')),dataPath=path.join(dir,'world.json');
 const worldAdmin={id:'world-admin',role:'admin'},builder={id:'alice',role:'builder'};
 let seed=emptyWorld();
 seed=activateWorldCapability(seed,worldAdmin,{operationId:'66666666-6666-4666-8666-666666666666',
  worldId:seed.worldId,catalogVersion:seed.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1}).state;
 seed=applyCommand(seed,builder,{type:'build',objectType:'lamp',position:{x:1,y:0,z:1},
  size:{x:.5,y:2,z:.5},color:'#123456'}).state;
 const captured=createWorldBlueprint(seed,builder,{worldId:seed.worldId,catalogVersion:seed.catalogVersion,
  expectedRevision:seed.revision,objectIds:[seed.objects[0].id]});
 const blueprintId=captured.result.id;
 const inactive={...captured.state,activations:[]};
 await writeFile(dataPath,JSON.stringify(inactive));
 let catalogSawPrivateData=false;
 const catalogReader=snapshot=>{
  catalogSawPrivateData ||= Object.hasOwn(snapshot,'projects')||Object.hasOwn(snapshot,'blueprints');
  return snapshot.catalog;
 };
 let appA=await createWorldServer({dataPath,users,port:0,catalogReader});
 await appA.start();
 t.after(async()=>{if(appA.listening)await appA.shutdown();await rm(dir,{recursive:true,force:true});});
 let urlA='http://127.0.0.1:'+appA.address().port;
 const b=await fixture(t,{catalogReader});
 const request=(url,route,body,auth=token)=>fetch(url+route,{method:'POST',
  headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const read=(url,route,auth=token)=>fetch(url+route,{headers:{Authorization:'Bearer '+auth}});
 const actionDef=[{capabilityId:'lamp',action:'build',actionVersion:1}];
 const [catalogAResponse,catalogBResponse]=await Promise.all([read(urlA,'/catalog'),read(b.url,'/catalog')]);
 const catalogA=await catalogAResponse.json(),catalogB=await catalogBResponse.json();
 assert.deepEqual(catalogA.installedActions,actionDef);assert.deepEqual(catalogB.installedActions,actionDef);
 assert.equal(catalogA.capabilities.find(item=>item.id==='lamp').actions.includes('build'),false);
 assert.equal(catalogB.capabilities.find(item=>item.id==='lamp').actions.includes('build'),false);
 assert.equal(catalogA.catalogVersion,catalogB.catalogVersion);
 assert.notEqual(catalogA.worldId,catalogB.worldId);
 const created=await request(urlA,'/projects',{goal:'Build a lamp for the workshop',criteria:['A lamp exists']});
 assert.equal(created.status,200);
 const project=await created.json(),step={stepId:'77777777-7777-4777-8777-777777777777',worldId:catalogA.worldId,
  catalogVersion:catalogA.catalogVersion,criterionIndex:0,capabilityId:'lamp',action:'build',actionVersion:1,
  input:{position:{x:8,y:1,z:0},size:{x:.5,y:2,z:.5},color:'#abcdef'}};
 const beforeStep=await readFile(dataPath,'utf8');
 const wrongWorld=await request(urlA,'/projects/'+project.id+'/steps',{...step,
  stepId:'78777777-7777-4777-8777-777777777777',worldId:catalogB.worldId});
 assert.equal(wrongWorld.status,409);assert.equal((await wrongWorld.json()).error,'wrong_world');
 const staleCatalog=await request(urlA,'/projects/'+project.id+'/steps',{...step,
  stepId:'79777777-7777-4777-8777-777777777777',catalogVersion:catalogA.catalogVersion+1});
 assert.equal(staleCatalog.status,409);assert.equal((await staleCatalog.json()).error,'stale_version');
 const staleAction=await request(urlA,'/projects/'+project.id+'/steps',{...step,
  stepId:'70777777-7777-4777-8777-777777777777',actionVersion:2});
 assert.equal(staleAction.status,409);assert.equal((await staleAction.json()).error,'stale_version');
 const foreignOwner=await request(urlA,'/projects/'+project.id+'/steps',step,'test-only-bob-token');
 assert.equal(foreignOwner.status,404);assert.equal((await foreignOwner.json()).error,'not_found');
 assert.equal(await readFile(dataPath,'utf8'),beforeStep);
 const addStep=await request(urlA,'/projects/'+project.id+'/steps',step);
 assert.equal(addStep.status,200);
 const planned=JSON.parse(await readFile(dataPath,'utf8'));
 assert.equal(planned.revision,inactive.revision);assert.deepEqual(planned.objects,inactive.objects);
 assert.equal(planned.projects.find(item=>item.id===project.id).steps.length,1);
 const stepSaveBytes=await readFile(dataPath,'utf8');
 const savedStepReplay=await request(urlA,'/projects/'+project.id+'/steps',step);
 assert.equal(savedStepReplay.status,200);
 const conflictingStep=await request(urlA,'/projects/'+project.id+'/steps',
  {...step,input:{...step.input,position:{...step.input.position,x:9}}});
 assert.equal(conflictingStep.status,409);assert.equal((await conflictingStep.json()).error,'conflict');
 assert.equal(await readFile(dataPath,'utf8'),stepSaveBytes);
 let ownerProject=await (await read(urlA,'/projects/'+project.id)).json();
 assert.equal(ownerProject.steps[0].status,'waiting');assert.equal(ownerProject.steps[0].reason,'capability_not_activated');
 assert.deepEqual(await (await read(urlA,'/projects','test-only-bob-token')).json(),{projects:[]});
 assert.equal((await read(urlA,'/projects/'+project.id,'test-only-bob-token')).status,404);
 const publicState=JSON.stringify(await (await read(urlA,'/state')).json());
 assert.equal(publicState.includes(step.stepId),false);assert.equal(publicState.includes(project.id),false);
 assert.equal(JSON.stringify(catalogA).includes(project.id),false);
 const operation={operationId:'88888888-8888-4888-8888-888888888888',stepId:step.stepId,actionVersion:1,
  worldId:step.worldId,catalogVersion:step.catalogVersion,
  actions:[{capabilityId:'lamp',action:'build',input:step.input}]};
 const blueprintPreview={worldId:step.worldId,catalogVersion:step.catalogVersion,blueprintVersion:1,
  anchor:{x:12,y:0,z:12},rotation:0};
 const beforeDenied=await readFile(dataPath,'utf8');
 const stepPreview=await request(urlA,'/projects/'+project.id+'/steps/'+step.stepId+'/preview',{});
 assert.equal(stepPreview.status,409);assert.equal((await stepPreview.json()).error,'capability_not_activated');
 const stepApply=await request(urlA,'/projects/'+project.id+'/apply',operation);
 assert.equal(stepApply.status,409);assert.equal((await stepApply.json()).error,'capability_not_activated');
 const bpPreview=await request(urlA,'/blueprints/'+blueprintId+'/preview',blueprintPreview);
 assert.equal(bpPreview.status,409);assert.equal((await bpPreview.json()).error,'capability_not_activated');
 const bpApply=await request(urlA,'/blueprints/'+blueprintId+'/apply',
  {operationId:'99999999-9999-4999-8999-999999999999',...blueprintPreview});
 assert.equal(bpApply.status,409);assert.equal((await bpApply.json()).error,'capability_not_activated');
 assert.equal(await readFile(dataPath,'utf8'),beforeDenied);
 const bActivation=await request(b.url,'/capabilities/activate',{operationId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  worldId:catalogB.worldId,catalogVersion:catalogB.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1},adminToken);
 assert.equal(bActivation.status,200);
 const catalogBAfter=await (await read(b.url,'/catalog')).json();
 assert.deepEqual(catalogBAfter.installedActions,actionDef);
 assert.equal(catalogBAfter.capabilities.find(item=>item.id==='lamp').actions.includes('build'),true);
 ownerProject=await (await read(urlA,'/projects/'+project.id)).json();
 assert.equal(ownerProject.steps[0].status,'waiting');assert.equal(ownerProject.steps[0].reason,'capability_not_activated');
 const aActivation=await request(urlA,'/capabilities/activate',{operationId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  worldId:catalogA.worldId,catalogVersion:catalogA.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1},adminToken);
 assert.equal(aActivation.status,200);
 const catalogAAfter=await (await read(urlA,'/catalog')).json();
 assert.deepEqual(catalogAAfter.installedActions,actionDef);
 assert.equal(catalogAAfter.capabilities.find(item=>item.id==='lamp').actions.includes('build'),true);
 ownerProject=await (await read(urlA,'/projects/'+project.id)).json();
 assert.equal(ownerProject.steps[0].status,'ready');assert.equal(ownerProject.steps[0].reason,null);
 const beforePreview=await readFile(dataPath,'utf8');
 const fresh=await request(urlA,'/projects/'+project.id+'/steps/'+step.stepId+'/preview',{});
 assert.equal(fresh.status,200);
 const preview=await fresh.json();
 assert.equal(preview.actionVersion,1);assert.equal(preview.criterionIndex,0);
 assert.deepEqual(preview.apply,{stepId:step.stepId,actionVersion:step.actionVersion,worldId:step.worldId,
  catalogVersion:step.catalogVersion,actions:operation.actions});
 assert.equal(await readFile(dataPath,'utf8'),beforePreview);
 const mismatched={...operation,operationId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  actions:[{...operation.actions[0],input:{...step.input,position:{...step.input.position,x:9}}}]};
 const mismatch=await request(urlA,'/projects/'+project.id+'/apply',mismatched);
 assert.equal(mismatch.status,409);assert.equal((await mismatch.json()).error,'schema_mismatch');
 assert.equal(await readFile(dataPath,'utf8'),beforePreview);
 await appA.shutdown();
 appA=await createWorldServer({dataPath,users,port:0});
 await appA.start();urlA='http://127.0.0.1:'+appA.address().port;
 const persisted=JSON.parse(await readFile(dataPath,'utf8'));
 assert.equal(persisted.version,8);assert.equal(persisted.projects[0].steps[0].stepId,step.stepId);
 assert.deepEqual(persisted.projects[0].operations,[]);
 await sendAndDropResponse(urlA,{...preview.apply,operationId:operation.operationId},token,
  '/projects/'+project.id+'/apply');
 const applied=JSON.parse(await readFile(dataPath,'utf8'));
 const receipt=applied.projects[0].operations[0];
 assert.equal(applied.objects.filter(item=>item.type==='lamp').length,2);
 assert.equal(receipt.id,operation.operationId);assert.equal(receipt.stepId,step.stepId);
 assert.equal(receipt.criterionIndex,0);assert.equal(receipt.objectIds.length,1);
 ownerProject=await (await read(urlA,'/projects/'+project.id)).json();
 assert.equal(ownerProject.steps[0].stepId,step.stepId);assert.equal(ownerProject.steps[0].status,'applied');
 assert.deepEqual(ownerProject.progress.criteria[0].stepIds,[step.stepId]);
 assert.equal(ownerProject.progress.steps[0].stepId,step.stepId);
 const beforeReplay=await readFile(dataPath,'utf8');
 const replay=await request(urlA,'/projects/'+project.id+'/apply',{...preview.apply,operationId:operation.operationId});
 assert.equal(replay.status,200);assert.deepEqual(await replay.json(),{projectId:project.id,
  operationId:operation.operationId,revision:receipt.revision,objectIds:receipt.objectIds});
 const duplicate=await request(urlA,'/projects/'+project.id+'/apply',
  {...preview.apply,operationId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'});
 assert.equal(duplicate.status,409);assert.equal((await duplicate.json()).error,'step_already_applied');
 const usedStepPreview=await request(urlA,'/projects/'+project.id+'/steps/'+step.stepId+'/preview',{});
 assert.equal(usedStepPreview.status,409);assert.equal((await usedStepPreview.json()).error,'step_already_applied');
 assert.equal(await readFile(dataPath,'utf8'),beforeReplay);
 const cancel=await request(urlA,'/projects/'+project.id+'/cancel',{});
 assert.equal(cancel.status,200);
 const replayAfterCancel=await request(urlA,'/projects/'+project.id+'/apply',
  {...preview.apply,operationId:operation.operationId});
 assert.equal(replayAfterCancel.status,200);assert.deepEqual(await replayAfterCancel.json(),
  {projectId:project.id,operationId:operation.operationId,revision:receipt.revision,objectIds:receipt.objectIds});
 const newAfterCancel=await request(urlA,'/projects/'+project.id+'/apply',
  {...preview.apply,operationId:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'});
 assert.equal(newAfterCancel.status,409);assert.equal((await newAfterCancel.json()).error,'project_cancelled');
 ownerProject=await (await read(urlA,'/projects/'+project.id)).json();
 assert.equal(ownerProject.status,'cancelled');assert.equal(ownerProject.steps[0].status,'applied');
 assert.equal(catalogSawPrivateData,false);
});
