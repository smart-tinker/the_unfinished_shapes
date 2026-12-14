import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createWorldServer} from '../src/server.mjs';
import {executeGameTool} from '../src/game-tools.mjs';
test('legacy app-server build tool calls are preview-only and server enforces roles',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-tool-'));
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{'builder-secret-12345':{id:'one',role:'builder'},'viewer-secret-12345':{id:'two',role:'viewer'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const url=`http://127.0.0.1:${server.address().port}`;
 try {
 const event={name:'world_command',arguments:{command:{type:'build',objectType:'bridge',position:{x:0,y:1,z:0}}}};
 const result=await executeGameTool(event,{url,token:'builder-secret-12345'});assert.equal(result.success,true);
 const denied=await executeGameTool(event,{url,token:'viewer-secret-12345'});assert.equal(denied.success,false);
 const state=await executeGameTool({name:'world_state',arguments:{}},{url,token:'viewer-secret-12345'});
  assert.equal(JSON.parse(state.contentItems[0].text).objects.length,0);assert.equal(JSON.parse(state.contentItems[0].text).revision,0);
 assert.equal((await executeGameTool({name:'execute_code',arguments:{}},{url,token:'builder-secret-12345'})).success,false);
 } finally {await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('agent update requires expected values before any network request',async(t)=>{
 const fetch=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Network must not be reached.');});
 for(const expected of [undefined,null,[],{},'old']) {
  const result=await executeGameTool({name:'world_command',arguments:{command:{type:'update',id:'one',color:'#ffffff',expected}}},{url:'http://127.0.0.1:1',token:'unused'});
  assert.equal(result.success,false);assert.match(result.contentItems[0].text,/Update requires expected/);
 }
 assert.equal(fetch.mock.callCount(),0);
});

test('flat agent tools preserve server validation and optimistic edit conflicts',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-tool-edit-'));
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{'builder-secret-12345':{id:'one',role:'builder'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const connection={url:`http://127.0.0.1:${server.address().port}`,token:'builder-secret-12345'};
 const command=c=>executeGameTool({name:'world_command',arguments:{command:c}},connection);
 try {
  const invalid=await command({type:'build',position:{x:0,y:0,z:0}});assert.equal(invalid.success,false);
   const preview=await command({type:'build',objectType:'block',position:{x:0,y:0,z:0},color:'#112233'});assert.equal(preview.success,true);
   const action=JSON.parse(preview.contentItems[0].text).apply;
   const built=await (await fetch(connection.url+'/action',{method:'POST',headers:{Authorization:'Bearer builder-secret-12345','Content-Type':'application/json'},body:JSON.stringify(action)})).json();
   const object=built.object;
  const edited=await command({type:'update',id:object.id,color:'#334455',expected:{color:'#112233'}});assert.equal(edited.success,true);
  const stale=await command({type:'update',id:object.id,color:'#ffffff',expected:{color:'#112233'}});assert.equal(stale.success,false);assert.match(stale.contentItems[0].text,/conflict/);
  const forbidden=await command({type:'update',id:object.id,color:'#ffffff',ownerId:'other',expected:{color:'#334455'}});assert.equal(forbidden.success,false);
  const state=await executeGameTool({name:'world_state'},connection);
  assert.equal(JSON.parse(state.contentItems[0].text).objects[0].color,'#334455');
 } finally {await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});


test('catalog, schema and world_action agent tools only call read or preview routes',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-action-tool-'));
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{'builder-secret-12345':{id:'one',role:'builder'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`,connection={url,token:'builder-secret-12345'};
 try{
  const catalogResult=await executeGameTool({name:'world_catalog',arguments:{}},connection),catalog=JSON.parse(catalogResult.contentItems[0].text);
  const binding={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'bridge',action:'build'};
  const schema=await executeGameTool({name:'world_schema',arguments:binding},connection);assert.equal(schema.success,true);
  const action=await executeGameTool({name:'world_action',arguments:{...binding,input:{position:{x:0,y:1,z:0},size:{x:10,y:1,z:3},color:'#123456'}}},connection);
  assert.equal(action.success,true);assert.ok(JSON.parse(action.contentItems[0].text).apply);
  const state=await (await fetch(url+'/state',{headers:{Authorization:'Bearer builder-secret-12345'}})).json();assert.equal(state.revision,0);assert.deepEqual(state.objects,[]);
 }finally{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('world_build missing, null or extra design fields never fall back to server defaults',async(t)=>{
 const fetch=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Network must not be reached.');});
 const design={objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#3366cc'};
 for(const key of Object.keys(design)) {
  for(const value of [undefined,null]) {
   const result=await executeGameTool({name:'world_build',arguments:{...design,[key]:value}},{url:'http://127.0.0.1:1',token:'unused'});
   assert.equal(result.success,false);assert.match(result.contentItems[0].text,/requires exactly/);
  }
  const missing={...design};delete missing[key];
  assert.equal((await executeGameTool({name:'world_build',arguments:missing},{url:'http://127.0.0.1:1',token:'unused'})).success,false);
 }
 assert.equal((await executeGameTool({name:'world_build',arguments:{...design,type:'move'}},{url:'http://127.0.0.1:1',token:'unused'})).success,false);
 assert.equal(fetch.mock.callCount(),0);
});

test('world_build and legacy build return previews with server validation and never write',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-build-tool-'));
 const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{'builder-secret-12345':{id:'one',role:'builder'},'viewer-secret-12345':{id:'two',role:'viewer'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`;
 const connection={url,token:'builder-secret-12345'};
 const design={objectType:'block',position:{x:3,y:1,z:4},size:{x:2,y:2,z:2},color:'#3366cc'};
 try {
  const result=await executeGameTool({name:'world_build',arguments:design},connection);assert.equal(result.success,true);
   const built=JSON.parse(result.contentItems[0].text);assert.equal(built.preview.color,'#3366cc');assert.equal(built.preview.objectType,'block');assert.equal(Object.hasOwn(built.preview,'ownerId'),false);assert.ok(built.apply);
  const denied=await executeGameTool({name:'world_build',arguments:design},{url,token:'viewer-secret-12345'});assert.equal(denied.success,false);
  for(const invalid of [{...design,objectType:'unknown'},{...design,color:'invalid'},{...design,position:{x:1e9,y:0,z:0}},{...design,size:{x:0,y:2,z:2}}])assert.equal((await executeGameTool({name:'world_build',arguments:invalid},connection)).success,false);
   const legacy=await executeGameTool({name:'world_command',arguments:{command:{type:'build',objectType:'block',position:{x:0,y:0,z:0}}}},connection);assert.equal(legacy.success,true);const oldPreview=JSON.parse(legacy.contentItems[0].text);assert.equal(oldPreview.preview.color,'#c8a570');assert.deepEqual(oldPreview.preview.size,{x:2,y:2,z:2});
   const state=await (await fetch(url+'/state',{headers:{Authorization:'Bearer builder-secret-12345'}})).json();assert.equal(state.revision,0);assert.deepEqual(state.objects,[]);
 } finally {await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
