import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

function worldRequestHandlerSource(main) {
  const start = main.indexOf("  handle('world:request', async(");
  const end = main.indexOf("\n  handle('codex:disconnect'", start);
  assert.ok(start >= 0 && end > start, 'the registered world request handler is present');
  return main.slice(start, end);
}
function registerWorldRequest(source, fetchImpl) {
  let requestHandler;
  const timeouts=[];
  runInNewContext(source,{
    handle:(name,callback)=>{assert.equal(name,'world:request');requestHandler=callback;},
    serverUrl:value=>new URL(value).origin,fetch:fetchImpl,
    AbortSignal:{timeout:milliseconds=>{timeouts.push(milliseconds);return 'test-timeout';}},URL,
  });
  return {requestHandler,timeouts};
}
const request=(path,method='GET',body)=>({
  serverUrl:'https://world.example/',token:'ipc-test-token',path,method,body,
});
test('catalog, preview, Apply, and capability activation routes use only their fixed methods',async()=>{
  const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8'),calls=[];
  const {requestHandler}=registerWorldRequest(worldRequestHandlerSource(main),async(url,init)=>{
    calls.push({url,init});return {ok:true,status:200,json:async()=>({ok:true})};
  });
  const binding={worldId:'world-1',catalogVersion:1,capabilityId:'block',action:'build'};
  const activation={operationId:'11111111-1111-4111-8111-111111111111',worldId:binding.worldId,catalogVersion:binding.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1};
  const inputs=[
    request('/catalog'),
    request('/schema','POST',binding),
    request('/preview','POST',{...binding,input:{}}),
    request('/action','POST',{...binding,input:{}}),
    request('/capabilities/activate','POST',activation),
  ];
  for(const input of inputs)assert.deepEqual(JSON.parse(JSON.stringify(await requestHandler(input))),{ok:true});
  assert.deepEqual(calls.map(call=>[call.url,call.init.method]),[
    ['https://world.example/catalog','GET'],['https://world.example/schema','POST'],
    ['https://world.example/preview','POST'],['https://world.example/action','POST'],
    ['https://world.example/capabilities/activate','POST'],
  ]);
  assert.equal(calls[0].init.body,undefined);
  for(let index=1;index<inputs.length;index++)assert.deepEqual(JSON.parse(calls[index].init.body),inputs[index].body);
  for(const invalid of [request('/catalog','POST',{}),request('/schema'),request('/preview','GET'),request('/action','GET'),request('/capabilities/activate','GET')])
    await assert.rejects(requestHandler(invalid),/Unsupported world request/);
  assert.equal(calls.length,5,'invalid route/method pairs never reach the server');
});

test('personal project IPC allows only list, create, cancel, exact step and Apply routes',async()=>{
  const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8'),calls=[];
  const {requestHandler}=registerWorldRequest(worldRequestHandlerSource(main),async(url,init)=>{
    calls.push({url,init});return {ok:true,status:200,json:async()=>({ok:true})};
  });
  const id='11111111-1111-4111-8111-111111111111';
  const create={goal:'Make a sheltered plaza.',criteria:['A player can enter.']};
  const apply={operationId:'22222222-2222-4222-8222-222222222222',worldId:'world-1',catalogVersion:1,criterionIndex:0,actions:[{capabilityId:'block',action:'build',input:{position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}}]};
  for(const input of [request('/projects'),request('/projects','POST',create),request('/projects/'+id+'/cancel','POST',{}),request('/projects/'+id+'/apply','POST',apply),
    request('/projects/'+id+'/steps','POST',{}),request('/projects/'+id+'/steps/'+id+'/preview','POST',{})])
    assert.deepEqual(JSON.parse(JSON.stringify(await requestHandler(input))),{ok:true});
  assert.deepEqual(calls.map(({url,init})=>[url,init.method]),[
    ['https://world.example/projects','GET'],['https://world.example/projects','POST'],['https://world.example/projects/'+id+'/cancel','POST'],['https://world.example/projects/'+id+'/apply','POST'],
    ['https://world.example/projects/'+id+'/steps','POST'],['https://world.example/projects/'+id+'/steps/'+id+'/preview','POST'],
  ]);
  assert.equal(calls[0].init.body,undefined);assert.deepEqual(JSON.parse(calls[1].init.body),create);assert.deepEqual(JSON.parse(calls[2].init.body),{});assert.deepEqual(JSON.parse(calls[3].init.body),apply);
  for(const input of [request('/projects','DELETE'),request('/projects/11111111-1111-4111-8111-111111111111'),request('/projects/'+id+'/cancel'),request('/projects/'+id+'/apply'),request('/projects/'+id+'/apply','GET',apply),request('/projects/not-an-id/cancel','POST',{}),request('/projects/not-an-id/apply','POST',apply),
    request('/projects/'+id+'/steps'),request('/projects/'+id+'/steps/'+id+'/preview'),request('/projects/'+id+'/steps/bad/preview','POST',{}),
    request('/projects/'+id+'/steps/'+id+'/apply','POST',{})])
    await assert.rejects(requestHandler(input),/Unsupported world request/);
  assert.equal(calls.length,6,'unapproved project paths and methods never reach the server');
});

test('only an explicit client Remove HTTP 4xx becomes a structured refusal',async()=>{
  const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8'),calls=[];
  const {requestHandler,timeouts}=registerWorldRequest(worldRequestHandlerSource(main),async(url,init)=>{
    calls.push({url,init});
    return {ok:false,status:409,json:async()=>({error:'version_conflict',message:'The shape changed.'})};
  });
  const body={type:'remove',id:'shape-1'};
  assert.deepEqual(JSON.parse(JSON.stringify(await requestHandler(request('/command','POST',body)))),{
    commandRefused:true,error:'version_conflict',message:'The shape changed.',
  });
  assert.equal(calls.length,1);assert.equal(calls[0].url,'https://world.example/command');
  assert.equal(calls[0].init.method,'POST');assert.equal(calls[0].init.headers.Authorization,'Bearer ipc-test-token');
  assert.equal(calls[0].init.headers['Content-Type'],'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body),body);assert.equal(calls[0].init.redirect,'error');
  assert.equal(calls[0].init.signal,'test-timeout');assert.deepEqual(timeouts,[5000]);
});
test('storage_error, other commands, malformed refusals, and transport errors stay rejected',async()=>{
  const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8'),source=worldRequestHandlerSource(main);
  const cases=[
    {label:'storage_error',request:request('/command','POST',{type:'remove',id:'shape-1'}),response:{ok:false,status:500,json:async()=>({error:'storage_error',message:'Storage failed.'})},message:'Storage failed.'},
    {label:'other command',request:request('/command','POST',{type:'move',position:{x:1,y:0,z:1}}),response:{ok:false,status:409,json:async()=>({error:'version_conflict',message:'Move refused.'})},message:'Move refused.'},
    {label:'malformed refusal',request:request('/command','POST',{type:'remove',id:'shape-1'}),response:{ok:false,status:409,json:async()=>({message:'Refusal code missing.'})},message:'Refusal code missing.'},
    {label:'state failure',request:request('/state'),response:{ok:false,status:503,json:async()=>({error:'unavailable',message:'World is offline.'})},message:'World is offline.'},
  ];
  for(const item of cases){
    const {requestHandler}=registerWorldRequest(source,async()=>item.response);
    await assert.rejects(requestHandler(item.request),error=>error.message===item.message,item.label);
  }
  const transport=registerWorldRequest(source,async()=>{throw new Error('connection reset');});
  await assert.rejects(transport.requestHandler(request('/command','POST',{type:'remove',id:'shape-1'})),error=>error.message==='connection reset');
  const success=registerWorldRequest(source,async()=>({ok:true,status:200,json:async()=>({revision:12})}));
  assert.deepEqual(JSON.parse(JSON.stringify(await success.requestHandler(request('/command','POST',{type:'move',position:{x:1,y:0,z:1}})))),{revision:12});
});

test('blueprint IPC exposes only collection, version, preview, and apply routes and keeps refusals bounded',async()=>{
  const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8'),calls=[],id='11111111-1111-4111-8111-111111111111';
  const {requestHandler}=registerWorldRequest(worldRequestHandlerSource(main),async(url,init)=>{calls.push({url,init});return {ok:true,status:200,json:async()=>({accepted:true})};});
  const body={objectIds:['shape-1']},version={worldId:'world-1',catalogVersion:1,expectedRevision:1,expectedBlueprintVersion:1,objectIds:['shape-1']},
    placement={operationId:id,worldId:'world-1',catalogVersion:1,blueprintVersion:1,anchor:{x:0,y:0,z:0},rotation:90};
  for(const input of [request('/blueprints'),request('/blueprints','POST',body),request('/blueprints/'+id+'/versions'),request('/blueprints/'+id+'/versions','POST',version),
    request('/blueprints/'+id+'/preview','POST',placement),request('/blueprints/'+id+'/apply','POST',placement)])
    assert.deepEqual(JSON.parse(JSON.stringify(await requestHandler(input))),{accepted:true});
  for(const input of [request('/blueprints','DELETE'),request('/blueprints/'+id),request('/blueprints/not-an-id/preview','POST',placement),
    request('/blueprints/'+id+'/versions','DELETE'),request('/blueprints/not-an-id/versions'),request('/blueprints/'+id+'/preview'),
    request('/blueprints/'+id+'/apply','GET',placement),request('/blueprints/'+id+'/cancel','POST',{})])
    await assert.rejects(requestHandler(input),/Unsupported world request/);
  assert.equal(calls.length,6);
  const refusal=registerWorldRequest(worldRequestHandlerSource(main),async()=>({ok:false,status:409,json:async()=>({error:'stale_version',message:'private server text'})}));
  const result=await refusal.requestHandler(request('/blueprints/'+id+'/versions','POST',version));
  assert.deepEqual(JSON.parse(JSON.stringify(result)),{blueprintRefused:true,error:'stale_version'});
  assert.doesNotMatch(JSON.stringify(result),/private server text/);
  const failure=registerWorldRequest(worldRequestHandlerSource(main),async()=>({ok:false,status:500,json:async()=>({error:'storage_error'})}));
  await assert.rejects(failure.requestHandler(request('/blueprints/'+id+'/apply','POST',placement)),/storage_error/);
});

test('blueprint panel Apply returns the exact payload without a model follow-up turn',async()=>{
 const main=await readFile(new URL('../src/main.mjs',import.meta.url),'utf8');
 const start=main.indexOf("  handle('codex:build-preview-decision',async value=>{");
 const end=main.indexOf("\n  handle('codex:controls:read'",start);
 assert.ok(start>=0&&end>start,'build preview decision handler is present');
 let handler,sendCalls=0;
 const session={decide(id,decision,threadId){
   if(id==='blueprint-preview')return {blueprintApply:true,blueprintId:'11111111-1111-4111-8111-111111111111',memberCount:2,
     body:{operationId:'22222222-2222-4222-8222-222222222222',worldId:'33333333-3333-4333-8333-333333333333',catalogVersion:4,blueprintVersion:2,anchor:{x:5,y:0,z:6},rotation:90}};
   return {approved:true};
 }};
 const current={threadId:'thread-1',send:async text=>{sendCalls++;return {turn:{id:'turn-2'},text};}};
 runInNewContext(main.slice(start,end),{
   handle:(name,callback)=>{assert.equal(name,'codex:build-preview-decision');handler=callback;},
   controlAction:async(threadId,action)=>{assert.equal(threadId,'thread-1');return action(current);},
   gameToolSession:session,settings:async()=>({}),agentModelForThread:()=>({}),
 });
 const blueprint=await handler({previewId:'blueprint-preview',decision:'apply',threadId:'thread-1'});
 assert.equal(blueprint.blueprintApply,true);assert.equal(blueprint.body.operationId,'22222222-2222-4222-8222-222222222222');
 assert.equal(sendCalls,0,'blueprint Apply does not start a model turn');
 const regular=await handler({previewId:'ordinary-preview',decision:'apply',threadId:'thread-1'});
 assert.equal(regular.approved,true);assert.equal(sendCalls,1,'ordinary world_preview/world_apply flow remains intact');
});
