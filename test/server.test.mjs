import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createWorldServer} from '../src/server.mjs';
const token='test-only-alice-token';
const users={[token]:{id:'alice',role:'builder'},'test-only-bob-token':{id:'bob',role:'viewer'}};
const command={type:'build',objectType:'port',position:{x:1,y:0,z:1}};
async function fixture(t) {
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-test-')); const dataPath=path.join(dir,'world.json');
 const app=await createWorldServer({dataPath,users,port:0});await app.start();
 t.after(async()=>{if(app.listening)await app.shutdown();await rm(dir,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${app.address().port}`;
  const headers=auth=>({Authorization:`Bearer ${auth}`,'Content-Type':'application/json'});
  const send=(body,auth=token)=>fetch(url+'/command',{method:'POST',headers:headers(auth),body:JSON.stringify(body)});
  const read=(route='/state',auth=token)=>fetch(url+route,{headers:headers(auth)});
  const post=(route,body,auth=token)=>fetch(url+route,{method:'POST',headers:headers(auth),body:JSON.stringify(body)});
  return {app,url,dataPath,send,read,post};
}

test('new world identity is saved before first command and survives restart',async t=>{
 const f=await fixture(t);
 const before=await (await f.read()).json(),saved=JSON.parse(await readFile(f.dataPath,'utf8'));
 assert.equal(before.revision,0);assert.equal(before.worldId,saved.worldId);assert.equal(before.worldId.length,36);
 const worldId=before.worldId;await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();
 t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const state=await (await fetch(`http://127.0.0.1:${restarted.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(state.worldId,worldId);assert.equal(state.revision,0);
});
test('version-one saves migrate before listening without losing objects, players or revision',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-migrate-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const dataPath=path.join(dir,'world.json'),old={version:1,revision:7,objects:[{id:'old-port',type:'port',position:{x:1,y:2,z:3},size:{x:12,y:1,z:8},color:'#abcdef',ownerId:'alice'}],players:[{id:'alice',position:{x:4,y:0,z:5}}]};
 await writeFile(dataPath,JSON.stringify(old));
 const app=await createWorldServer({dataPath,users,port:0});await app.start();t.after(async()=>{if(app.listening)await app.shutdown();});
 const migrated=JSON.parse(await readFile(dataPath,'utf8')),worldId=migrated.worldId;
 assert.equal(migrated.version,2);assert.equal(migrated.catalogVersion,1);assert.equal(migrated.revision,7);assert.deepEqual(migrated.objects,old.objects);assert.deepEqual(migrated.players,old.players);
 await app.shutdown();
 const restarted=await createWorldServer({dataPath,users,port:0});await restarted.start();t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const state=await (await fetch(`http://127.0.0.1:${restarted.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(state.worldId,worldId);assert.equal(state.revision,7);assert.deepEqual(state.objects,old.objects);assert.deepEqual(state.players,old.players);
});
test('independent worlds have different IDs at the same catalog version',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-world-ids-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const a=await createWorldServer({dataPath:path.join(dir,'a.json'),users}),b=await createWorldServer({dataPath:path.join(dir,'b.json'),users});
 const first=JSON.parse(await readFile(path.join(dir,'a.json'),'utf8')),second=JSON.parse(await readFile(path.join(dir,'b.json'),'utf8'));
 assert.equal(first.catalogVersion,second.catalogVersion);assert.notEqual(first.worldId,second.worldId);
});
test('catalog, schema and preview are read-only; Apply binds world, version and actor',async t=>{
 const f=await fixture(t);
 const alice=await (await f.read()).json(),bob=await (await f.read('/state','test-only-bob-token')).json();
 assert.equal(alice.worldId,bob.worldId);
 const catalog=await (await f.read('/catalog')).json(),binding={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'port',action:'build'};
 const schema=await (await f.post('/schema',binding)).json();
 assert.equal(schema.worldId,catalog.worldId);assert.deepEqual(schema.inputSchema.required,['position','size','color']);
 const action={...binding,input:{position:{x:1,y:0,z:1},size:{x:12,y:1,z:8},color:'#c8a570'}};
 const previewResponse=await f.post('/preview',action);assert.equal(previewResponse.status,200);
 const preview=await previewResponse.json();
 assert.deepEqual(preview.preview,{objectType:'port',position:action.input.position,size:action.input.size,color:action.input.color});
 assert.deepEqual(Object.keys(preview),['preview','apply']);assert.equal(JSON.stringify(preview).includes('ownerId'),false);assert.equal(JSON.stringify(preview).includes('"id"'),false);
 const unchanged=await (await f.read()).json();assert.equal(unchanged.revision,0);assert.deepEqual(unchanged.objects,[]);
 assert.deepEqual(JSON.parse(await readFile(f.dataPath,'utf8')).objects,[]);
 for(const [body,auth,code,status] of [
  [{...preview.apply,worldId:'00000000-0000-4000-8000-000000000000'},token,'wrong_world',409],
  [{...preview.apply,catalogVersion:preview.apply.catalogVersion+1},token,'stale_version',409],
  [preview.apply,'test-only-bob-token','forbidden',403],
  [{...preview.apply,input:{...preview.apply.input,color:undefined}},token,'schema_mismatch',400],
 ]) {
  const response=await f.post('/action',body,auth);assert.equal(response.status,status);assert.equal((await response.json()).error,code);
 }
 const stillUnchanged=await (await f.read()).json();assert.equal(stillUnchanged.revision,0);assert.deepEqual(stillUnchanged.objects,[]);
 const applied=await (await f.post('/action',preview.apply)).json();assert.equal(applied.revision,1);assert.equal(applied.object.ownerId,'alice');
 const visible=await (await f.read('/state','test-only-bob-token')).json();assert.equal(visible.worldId,alice.worldId);assert.deepEqual(visible.objects,[applied.object]);
 await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restored=await (await fetch(`http://127.0.0.1:${restarted.address().port}/state`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(restored.worldId,alice.worldId);assert.equal(restored.revision,1);assert.deepEqual(restored.objects,[applied.object]);
});
test('catalog updates are visible on the same connection and do not authorize unimplemented code',async t=>{
 const f=await fixture(t),before=await (await f.read('/catalog')).json(),state=await (await f.read()).json();
 const changed=await f.app.replaceCatalog([...before.capabilities,{id:'test-lamp',actions:['build']}]);
 assert.equal(changed.catalogVersion,before.catalogVersion+1);
 const live=await (await f.read('/catalog')).json();assert.equal(live.worldId,before.worldId);assert.equal(live.catalogVersion,changed.catalogVersion);assert.ok(live.capabilities.some(item=>item.id==='test-lamp'));
 const schema=await (await f.post('/schema',{worldId:live.worldId,catalogVersion:live.catalogVersion,capabilityId:'test-lamp',action:'build'})).json();assert.deepEqual(schema.inputSchema.required,['position','size','color']);
 const payload={worldId:live.worldId,catalogVersion:live.catalogVersion,capabilityId:'test-lamp',action:'build',input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}};
 const rejected=await f.post('/preview',payload);assert.equal(rejected.status,409);assert.equal((await rejected.json()).error,'unsupported_capability');
 const stale=await f.post('/schema',{worldId:live.worldId,catalogVersion:before.catalogVersion,capabilityId:'test-lamp',action:'build'});assert.equal(stale.status,409);assert.equal((await stale.json()).error,'stale_version');
 const after=await (await f.read()).json();assert.equal(after.revision,state.revision);assert.deepEqual(after.objects,state.objects);
 const worldId=live.worldId,catalogVersion=live.catalogVersion;await f.app.shutdown();
 const restarted=await createWorldServer({dataPath:f.dataPath,users,port:0});await restarted.start();t.after(async()=>{if(restarted.listening)await restarted.shutdown();});
 const restored=await (await fetch(`http://127.0.0.1:${restarted.address().port}/catalog`,{headers:{Authorization:`Bearer ${token}`}})).json();
 assert.equal(restored.worldId,worldId);assert.equal(restored.catalogVersion,catalogVersion);assert.ok(restored.capabilities.some(item=>item.id==='test-lamp'));
});
test('unavailable catalog fails closed for catalog, schema, preview and Apply',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-no-catalog-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const app=await createWorldServer({dataPath:path.join(dir,'world.json'),users,catalogReader:()=>{throw new Error('private provider detail');},port:0});await app.start();t.after(async()=>{if(app.listening)await app.shutdown();});
 const url=`http://127.0.0.1:${app.address().port}`,headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json'},binding={worldId:'00000000-0000-4000-8000-000000000000',catalogVersion:1,capabilityId:'block',action:'build',input:{position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}};
 const extra=await Promise.all(['/schema','/preview','/action'].map(route=>fetch(url+route,{method:'POST',headers,body:JSON.stringify(binding)})));
 const responses=[await fetch(url+'/catalog',{headers}),...extra];
 for(const response of responses){assert.equal(response.status,503);const result=await response.json();assert.equal(result.error,'catalog_unavailable');assert.equal(result.message,'World catalog is unavailable.');assert.equal(result.message.includes('private'),false);}
 const state=await (await fetch(url+'/state',{headers})).json();assert.equal(state.revision,0);assert.deepEqual(state.objects,[]);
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
 const f=await fixture(t);const built=await (await f.send(command)).json();const edit={type:'update',id:built.object.id,position:{x:10,y:2,z:9},size:{x:4,y:2,z:7},color:'#aabbcc'};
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
