import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CodexBridge, WORLD_TOOLS } from '../src/codex.mjs';
import { createTurnBoundaryTrace } from '../tools/model-turn-snapshot.mjs';

const clientVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const cwd = await realpath(process.cwd());
function fixture(handler = () => undefined, timeoutMs = 500, onToolObservation) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; };
  const requests = [];
  const reply = (message) => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const m = JSON.parse(line); requests.push(m);
      if (!m.method || !('id' in m)) continue;
      const response = handler(m, reply);
      if (response === false) continue;
      const result = response ?? ({
        initialize: {}, 'thread/list': {data: [], nextCursor: null},
        'thread/start': { thread: {id: 'new-thread', cwd, status: {type: 'idle'}} },
        'thread/resume': { thread: {id: m.params.threadId, cwd, status: {type: 'idle'}} },
        'thread/read': { thread: {id: m.params.threadId, cwd, status: {type: 'idle'}} },
        'turn/start': {turn: {id: 'turn1', status: 'inProgress'}}, 'turn/interrupt': {},
      }[m.method]);
      queueMicrotask(() => reply({id: m.id, result}));
    }
  });
  let spawnOptions;
  const bridge = new CodexBridge({timeoutMs, clientVersion, onToolObservation, spawnProcess: (executable,args,options) => {
    assert.equal(executable, process.execPath); assert.deepEqual(args,['app-server']);
    spawnOptions = options; return child;
  }});
  return {bridge, requests, child, reply, options:()=>spawnOptions,
    start: (extra={}) => bridge.start({codexPath:process.execPath, workspacePath:cwd, ...extra})};
}

test('connect initializes, starts workspace without invoking a model, and whitelists environment', async () => {
  const f = fixture(); const events=[]; f.bridge.on('event',e=>events.push(e));
  const result = await f.start({newGameThread:true,env:{TUS_WORLD_URL:'http://localhost:1234',TUS_WORLD_TOKEN:'test',UNSAFE_SETTING:'x'}});
  assert.equal(result.threadId,'new-thread');
  assert.deepEqual(f.requests.map(x=>x.method),['initialize','initialized','thread/start']);
  assert.equal(f.requests.find(x=>x.method==='initialize').params.clientInfo.version, clientVersion);
  assert.equal(f.options().shell,false); assert.equal(f.options().env.TUS_WORLD_TOKEN,'test');
  assert.equal(f.options().env.UNSAFE_SETTING,undefined);
  assert.equal(events.at(-1).type,'connected');
  const params=f.requests.find(x=>x.method==='thread/start').params;
  assert.equal(params.sandbox,'workspace-write'); assert.equal(params.approvalPolicy,'on-request');
  assert.match(params.developerInstructions,/call world_state before acting/);
  assert.match(params.developerInstructions,/world_catalog.*world_schema.*world_action/);
  assert.match(params.developerInstructions,/button lamp timer.*configure_lamp_rule/);
  assert.match(params.developerInstructions,/world_blueprint.*only to list or preview.*player.*Apply.*must not call world_apply or world_command/);
  assert.match(params.developerInstructions,/never translate the blueprint to world_preview\/world_apply/);
  assert.match(params.developerInstructions,/atomic set of 1–32 ordinary objects.*world_preview/);
  f.bridge.stop(); assert.equal(f.child.killed,true);
});

function runtimeFixture(initialize) {
  return fixture(message => {
    if (message.method === 'initialize') return initialize;
    if (message.method === 'model/list') return { data: [] };
    if (message.method === 'thread/goal/get') return { goal: null };
  });
}

test('uses the Codex build version from the app-server userAgent suffix for this TUS client', async () => {
  const userAgent = `the_unfinished_shapes/0.167.0 (Windows; x86_64; Codex app-server) (the_unfinished_shapes; ${clientVersion})`;
  for (const [initialize, expected] of [
    [{ userAgent }, { name: 'Codex', version: '0.167.0' }],
    [{ serverInfo: { name: 'Codex Desktop', version: '0.166.0' }, userAgent }, { name: 'Codex Desktop', version: '0.166.0' }],
  ]) {
    const f = runtimeFixture(initialize);
    const result = await f.start({ newGameThread: true });
    const state = await f.bridge.readControlState();
    assert.equal(state.connected, true);
    assert.equal(state.threadId, result.threadId);
    assert.deepEqual(state.runtime, expected);
    assert.equal(f.requests.filter(request => request.method === 'initialize').length, 1);
    assert.equal(f.requests.some(request => request.method === 'turn/start'), false);
    f.bridge.stop();
    assert.equal(f.bridge.serverInfo, null);
  }
});

test('keeps runtime unknown for malformed or unbounded app-server userAgent values', async () => {
  for (const initialize of [
    {}, { userAgent: null }, { userAgent: 7 },
    { userAgent: 'the_unfinished_shapes/0.167.0 (Windows; x86_64; Codex app-server)' },
    { userAgent: `codex_cli_rs/0.167.0 (Windows; x86_64; Codex app-server) (the_unfinished_shapes; ${clientVersion})` },
    { userAgent: `the_unfinished_shapes/0.167.0 (Windows; x86_64; Codex app-server) (other; ${clientVersion})` },
    { userAgent: `the_unfinished_shapes/0.167.0 (Windows; x86_64; Codex app-server) (the_unfinished_shapes; ${clientVersion}.old)` },
    { userAgent: 'the_unfinished_shapes/v0.167.0 (Windows; x86_64; Codex app-server)' },
    { userAgent: `the_unfinished_shapes/0.167.0/other (Windows; x86_64; Codex app-server) (the_unfinished_shapes; ${clientVersion})` },
    { userAgent: `the_unfinished_shapes/0.167.0 (${'x'.repeat(2048)}) (the_unfinished_shapes; ${clientVersion})` },
  ]) {
    const f = runtimeFixture(initialize);
    const result = await f.start({ newGameThread: true });
    const state = await f.bridge.readControlState();
    assert.equal(state.connected, true, 'unknown runtime does not block a valid connection');
    assert.equal(state.threadId, result.threadId);
    assert.equal(state.runtime, null);
    f.bridge.stop();
  }
});

test('paginates and requests explicit fresh game thread rather than changing existing history',async()=>{
  const f=fixture(m=>m.method==='thread/list' ? (m.params.cursor ? {data:[{id:'idle',cwd,status:{type:'idle'}}]} : {data:[{id:'busy',cwd,status:{type:'active'}}],nextCursor:'page2'}) : undefined);
  await assert.rejects(f.start(),/New game conversation/);
  assert.equal(f.requests.some(x=>x.method==='thread/resume'),false);
  assert.equal(f.requests.filter(x=>x.method==='thread/list').length,2);
  assert.equal(f.requests.find(x=>x.method==='thread/list').params.sortKey,'updated_at');
  f.bridge.stop();
});

test('saved ID is stable and wrong workspace/active threads fail without fallback',async()=>{
  for (const bad of [{cwd:'/different',status:{type:'idle'}},{cwd,status:{type:'active'}}]) {
    const f=fixture(m=>m.method==='thread/read'?{thread:{id:'saved',...bad}}:undefined);
    await assert.rejects(f.start({threadId:'saved'}));
    assert.equal(f.requests.some(x=>x.method==='thread/start'),false);
    assert.equal(f.child.killed,true);
  }
  const f=fixture(); assert.equal((await f.start({threadId:'saved'})).threadId,'saved');
  assert.equal(f.requests.some(x=>x.method==='thread/list'),false);
  const resumed=f.requests.find(x=>x.method==='thread/resume');
  assert.match(resumed.params.developerInstructions,/call world_state before acting/);
  assert.equal(resumed.params.dynamicTools,undefined,'saved conversations are not silently given a new tool contract');
  f.bridge.stop();
});

test('resuming a game conversation restores recent user-facing history in chronological order', async () => {
  const pages = [
    { data: [
      { turnId: 'turn-2', item: { id: 'assistant-2', type: 'agentMessage', text: 'The bridge is wider.' } },
      { turnId: 'turn-2', item: { id: 'user-2', type: 'userMessage', content: [{ type: 'text', text: 'Widen it' }] } },
      { turnId: 'turn-1', item: { id: 'assistant-1', type: 'agentMessage', text: 'I will build it.' } },
      { turnId: 'turn-1', item: { id: 'tool-1', type: 'dynamicToolCall', tool: 'world_state', arguments: {} } },
    ], nextCursor: 'items-page-2' },
    { data: [
      { turnId: 'turn-1', item: { id: 'reasoning-1', type: 'reasoning', summary: 'Never display reasoning' } },
      { turnId: 'turn-1', item: { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'Build a bridge' }] } },
    ], nextCursor: null },
  ];
  const f = fixture(m => m.method === 'thread/items/list' ? (m.params.cursor === 'items-page-2' ? pages[1] : pages[0]) : undefined);
  const events = [];
  f.bridge.on('event', event => events.push(event));
  await f.start({ threadId: 'saved' });
  const history = events.find(event => event.type === 'history');
  assert.deepEqual(history, {
    type: 'history',
    threadId: 'saved',
    available: true,
    truncated: false,
    messages: [
      { role: 'user', text: 'Build a bridge' },
      { role: 'assistant', text: 'I will build it.' },
      { role: 'user', text: 'Widen it' },
      { role: 'assistant', text: 'The bridge is wider.' },
    ],
  });
  const resume = f.requests.find(request => request.method === 'thread/resume');
  assert.equal(resume.params.excludeTurns, true, 'paginated history is loaded without a deprecated full-thread response');
  const pagesRead = f.requests.filter(request => request.method === 'thread/items/list');
  assert.equal(pagesRead.length, 2);
  assert.ok(pagesRead.every(request => request.params.threadId === 'saved' && request.params.sortDirection === 'desc'));
  assert.equal(f.requests.some(request => request.method === 'turn/start'), false, 'restoring chat must not start another turn');
  f.bridge.stop();
});

test('restored chat history reads at most ten pages and flags older items as omitted', async () => {
  let pageIndex = 0;
  const f = fixture(m => {
    if (m.method !== 'thread/items/list') return undefined;
    const index = pageIndex++;
    return {
      data: Array.from({ length: 100 }, (_, itemIndex) => ({
        turnId: `turn-${index}`,
        item: { id: `page-${index}-item-${itemIndex}`, type: 'userMessage', content: [{ type: 'text', text: `page-${index}-item-${itemIndex}` }] },
      })),
      nextCursor: index < 9 ? `page-${index + 1}` : 'older-items',
    };
  });
  const events = [];
  f.bridge.on('event', event => events.push(event));
  await f.start({ threadId: 'saved' });
  const history = events.find(event => event.type === 'history');
  assert.equal(history.available, true);
  assert.equal(history.truncated, true);
  assert.equal(history.messages.length, 1000);
  assert.equal(history.messages[0].text, 'page-9-item-99');
  assert.equal(history.messages.at(-1).text, 'page-0-item-0');
  const pagesRead = f.requests.filter(request => request.method === 'thread/items/list');
  assert.equal(pagesRead.length, 10);
  assert.ok(pagesRead.every(request => request.params.limit === 100 && request.params.sortDirection === 'desc'));
  f.bridge.stop();
});
test('a history API error keeps the saved conversation connected and reports history unavailable', async () => {
  const f = fixture((message, reply) => {
    if (message.method === 'thread/items/list') {
      queueMicrotask(() => reply({ id: message.id, error: { code: -32601, message: 'Method not found' } }));
      return false;
    }
  });
  const events = [];
  f.bridge.on('event', event => events.push(event));
  const result = await f.start({ threadId: 'saved' });
  assert.equal(result.threadId, 'saved');
  assert.ok(f.bridge.process, 'history failure must not disconnect the conversation');
  assert.deepEqual(events.map(event => event.type), ['connected', 'history']);
  assert.deepEqual(events[1], { type: 'history', threadId: 'saved', available: false, messages: [] });
  assert.equal(f.requests.some(request => request.method === 'turn/start'), false);
  f.bridge.stop();
});

test('explicit send, duplicate send protection, interrupt, completion',async()=>{
  const f=fixture(); await f.start({newGameThread:true});
  await f.bridge.send('Build a bridge');
  await assert.rejects(f.bridge.send('duplicate'),/already running/);
  assert.equal(await f.bridge.interrupt(),true);
  f.reply({method:'turn/completed',params:{threadId:'new-thread',turn:{id:'turn1'}}});
  assert.equal(f.bridge.turnId,null);
  await f.bridge.send('Next request'); f.bridge.stop();
});

test('a scene snapshot is sent with its player request and is not carried into a later turn',async()=>{
  const f=fixture(); await f.start({newGameThread:true});
  const snapshot={worldConnectionId:'connection-1',revision:7,selectedIds:['shape-1']};
  await f.bridge.send('Build a bridge',{},snapshot);
  const first=f.requests.filter(request=>request.method==='turn/start').at(-1);
  assert.equal(first.params.input.length,1);
  assert.match(first.params.input[0].text,/Build a bridge/);
  assert.ok(first.params.input[0].text.includes(JSON.stringify(snapshot)));
  f.reply({method:'turn/completed',params:{threadId:'new-thread',turn:{id:'turn1'}}});
  await f.bridge.send('Next request');
  const second=f.requests.filter(request=>request.method==='turn/start').at(-1);
  assert.match(second.params.input[0].text,/Next request/);
  assert.equal(second.params.input[0].text.includes('connection-1'),false);
  f.bridge.stop();
});

test('server approvals stay pending until an explicit matching response',async()=>{
  const f=fixture(); await f.start({newGameThread:true}); const events=[]; f.bridge.on('event',e=>events.push(e));
  const before=f.requests.length;
  f.reply({id:77,method:'item/commandExecution/requestApproval',params:{command:'test'}});
  assert.equal(f.requests.length,before); assert.equal(events[0].type,'approval');
  assert.throws(()=>f.bridge.respond(99,{decision:'accept'}),/no longer pending/);
  f.bridge.respond(77,{decision:'decline'});
  assert.deepEqual(f.requests.at(-1),{id:77,result:{decision:'decline'}});
  assert.throws(()=>f.bridge.respond(77,{decision:'accept'})); f.bridge.stop();
});

test('malformed protocol, request timeout and exit reject pending requests and disconnect',async()=>{
  const malformed=fixture(()=>false); const p=malformed.start();
  await new Promise(r=>setTimeout(r,10)); malformed.child.stdout.write('not json\n');
  await assert.rejects(p,/malformed/); assert.equal(malformed.child.killed,true);
  const timed=fixture(()=>false,20); await assert.rejects(timed.start(),/timed out/);
  const exited=fixture(request=>{
    if(request.method==='initialize') queueMicrotask(()=>exited.child.emit('exit',1));
    return false;
  });
  await assert.rejects(exited.start(),/exited/);
});

test('invalid paths do not start a process',async()=>{
  const f=fixture(); await assert.rejects(f.start({codexPath:'codex'}),/absolute/);
  await assert.rejects(f.start({workspacePath:'/definitely-not-existing-tus'}));
  assert.equal(f.options(),undefined);
});

test('stop during connection does not resurrect a child process',async()=>{
  const f=fixture(); const promise=f.start(); f.bridge.stop();
  await assert.rejects(promise,/cancelled/); assert.equal(f.options(),undefined);
});

test('completion arriving before turn start response does not leave bridge busy',async()=>{
  const f=fixture((m,reply)=>{
    if(m.method==='turn/start') {
      reply({method:'turn/completed',params:{threadId:'new-thread',turn:{id:'turn1'}}});
      return {turn:{id:'turn1',status:'inProgress'}};
    }
  });
  await f.start({newGameThread:true}); await f.bridge.send('Hello'); assert.equal(f.bridge.turnId,null);
  await f.bridge.send('Again'); f.bridge.stop();
});

test('fresh game thread registers dynamic tools without selecting arbitrary history',async()=>{
  const f=fixture(); await f.start({newGameThread:true});
  assert.equal(f.requests.some(m=>m.method==='thread/list'),false);
  const init=f.requests.find(m=>m.method==='initialize'); assert.equal(init.params.capabilities.experimentalApi,true);
  const start=f.requests.find(m=>m.method==='thread/start');
  assert.deepEqual(start.params.dynamicTools.map(t=>t.name),['world_state','world_catalog','world_schema','world_action','world_preview','world_blueprint','world_apply','world_command']);
  const blueprintTool=start.params.dynamicTools.find(t=>t.name==='world_blueprint'),applyTool=start.params.dynamicTools.find(t=>t.name==='world_apply');
  assert.deepEqual(blueprintTool.inputSchema.properties.action.enum,['list','preview']);
  assert.match(applyTool.description,/ordinary.*never use this tool for a saved blueprint/);
  assert.ok(start.params.dynamicTools.every(t=>t.type==='function' && t.inputSchema.type==='object'));
  f.bridge.stop();
});


test('saved conversations keep legacy tools and cannot invoke world_blueprint',async()=>{
 const f=fixture(),events=[];await f.start({threadId:'saved-thread'});f.bridge.on('event',event=>events.push(event));
 const resume=f.requests.find(message=>message.method==='thread/resume');
 assert.ok(resume);assert.equal(resume.params.dynamicTools,undefined);
 await f.bridge.send('Read blueprint options');
 const common={threadId:'saved-thread',turnId:'turn1',arguments:{action:'list'}};
 f.reply({id:701,method:'item/tool/call',params:{...common,tool:'world_blueprint'}});
 assert.equal(f.requests.at(-1).result.success,false);assert.equal(events.filter(event=>event.type==='tool').length,0);
 f.reply({id:702,method:'item/tool/call',params:{...common,tool:'world_preview',arguments:{objects:[]}}});
 assert.equal(events.filter(event=>event.type==='tool'&&event.name==='world_preview').length,1,'legacy construction tools remain available');
 f.bridge.stop();
});

test('dynamic tools route separately with exact arguments and structured response',async()=>{
  const f=fixture(); await f.start({newGameThread:true}); await f.bridge.send('Build a port');
  const events=[];f.bridge.on('event',e=>events.push(e));
  const args={objects:[{objectType:'port',position:{x:0,y:0,z:0},size:{x:12,y:1,z:8},color:'#c8a570'}]};
  f.reply({id:88,method:'item/tool/call',params:{threadId:'new-thread',turnId:'turn1',callId:'call',tool:'world_preview',arguments:args}});
  assert.deepEqual(events[0],{type:'tool',id:88,name:'world_preview',arguments:args,threadId:'new-thread',turnId:'turn1'});
  f.bridge.respond(88,{success:true,contentItems:[{type:'inputText',text:'{"revision":1}'}]});
  assert.equal(f.requests.at(-1).result.success,true); f.bridge.stop();
});

test('tool calls cannot run outside an explicit turn, from another thread or namespace',async()=>{
  const f=fixture(); await f.start({newGameThread:true}); const events=[];f.bridge.on('event',e=>events.push(e));
  const params={threadId:'new-thread',turnId:'turn1',callId:'call',tool:'world_state',arguments:{}};
  f.reply({id:91,method:'item/tool/call',params});
  assert.equal(f.requests.at(-1).result.success,false); assert.equal(events.length,0);
  await f.bridge.send('Read the world');
  for(const overrides of [{threadId:'other'},{namespace:'other'},{tool:'exec_anything'},{turnId:'other'}]) {
    f.reply({id:92,method:'item/tool/call',params:{...params,...overrides}});
    assert.equal(f.requests.at(-1).result.success,false);
  }
  assert.equal(events.length,0);f.bridge.stop();
});

test('tool boundary observes fixed categories without affecting authorization', async () => {
  const seen=[]; const f=fixture(undefined,500,observation=>{seen.push(observation); throw Error('sentinel');});
  await f.start({newGameThread:true}); await f.bridge.send('Synthetic request');
  const events=[]; f.bridge.on('event',event=>events.push(event));
  const params={threadId:'new-thread',turnId:'turn1',tool:'world_preview',arguments:{private:'sentinel'}};
  for(const [index,overrides] of [{},{tool:'private-name'},{namespace:'private-namespace'},{threadId:'private-thread'},{turnId:'private-turn'}].entries())
    f.reply({id:93+index,method:'item/tool/call',params:{...params,...overrides}});
  assert.deepEqual(seen,[{name:'world_preview',outcome:'accepted'},{name:'other',outcome:'name'},
    {name:'world_preview',outcome:'namespace'},{name:'world_preview',outcome:'thread'},{name:'world_preview',outcome:'turn'}]);
  assert.equal(events.filter(e=>e.type==='tool' && e.id===93).length,1);
  for(let id=94;id<=97;id++) assert.equal(f.requests.find(m=>m.id===id)?.result?.success,false);
  f.reply({id:98,method:'item/tool/call',params:{...params,tool:'world_action'}});
  assert.deepEqual(seen.at(-1),{name:'world_action',outcome:'accepted'});
  assert.equal(events.filter(e=>e.type==='tool'&&e.id===98).length,1);
  f.reply({id:99,method:'item/tool/call',params:{...params,tool:'world_blueprint',arguments:{action:'list'}}});
  assert.deepEqual(seen.at(-1),{name:'world_blueprint',outcome:'accepted'});
  assert.equal(events.filter(e=>e.type==='tool'&&e.id===99).length,1);
  f.bridge.stop();
});

test('boundary snapshots precede the next start and tool in the same stdout chunk', async () => {
  const trace=createTurnBoundaryTrace(), f=fixture(undefined,500,trace.observe);
  await f.start({newGameThread:true}); await f.bridge.send('Synthetic request');
  let first;
  f.bridge.on('event',e=>{if(e.type==='notification') {const snapshot=trace.notification(e.method); if(snapshot)first=snapshot;}});
  const params={threadId:'new-thread',turnId:'turn1',tool:'world_preview',arguments:{}};
  const messages=[
    {id:101,method:'item/tool/call',params},
    {method:'turn/completed',params:{threadId:'new-thread',turn:{id:'turn1',status:'completed'}}},
    {method:'turn/started',params:{threadId:'new-thread',turn:{id:'turn2',status:'inProgress'}}},
    {id:102,method:'item/tool/call',params:{...params,turnId:'turn2'}}
  ];
  f.child.stdout.write(messages.map(m=>JSON.stringify(m)+'\n').join(''));
  assert.equal(first.world_preview.accepted,1);
  assert.equal(trace.snapshot().followup.world_preview.accepted,1);
  assert.equal(trace.snapshot().between.world_preview.accepted,0);
  f.bridge.stop();
});

test('world tool schema exposes explicit flat operations without ownership mutation',()=>{
 const command=WORLD_TOOLS.find(t=>t.name==='world_command').inputSchema.properties.command;
 assert.equal(command.type,'object');assert.equal(command.oneOf,undefined);assert.equal(command.anyOf,undefined);
 assert.deepEqual(command.properties.type.enum,['move','move_group','update','remove','set_state','use']);
 assert.match(command.properties.type.description,/move uses the same physics as manual movement/);
 assert.match(command.description,/Move changes only the player position and never builds anything/);assert.match(command.description,/manual movement speed, island boundary, collision and landing rules/);
 assert.match(command.properties.position.description,/5 units\/second.*island boundary/);
 assert.deepEqual(command.required,['type']);
 assert.equal(command.additionalProperties,false);assert.equal(command.properties.ownerId,undefined);
 assert.deepEqual(command.properties.expected.properties.position.properties.x,{type:'number'});
 assert.equal(command.properties.expected.additionalProperties,false);
 assert.match(command.properties.expected.description,/Required for update/);
 assert.equal(command.properties.objectType,undefined);
});

test('world construction is proposed as an explicit object set and apply takes only its preview ID',()=>{
 const preview=WORLD_TOOLS.find(t=>t.name==='world_preview').inputSchema;
 assert.deepEqual(preview.required,['objects']);assert.equal(preview.additionalProperties,false);
 assert.equal(preview.properties.objects.minItems,1);assert.equal(preview.properties.objects.maxItems,32);
 const item=preview.properties.objects.items;assert.deepEqual(item.required,['objectType','position','size','color']);assert.equal(item.additionalProperties,false);
 assert.deepEqual(item.properties.objectType.enum,['block','bridge','port','stairs','ramp','sign','beacon','door','gate','button','lamp']);assert.deepEqual(item.properties.direction.enum,['north','east','south','west']);assert.match(item.properties.direction.description,/required for stairs and ramps/i);
 const apply=WORLD_TOOLS.find(t=>t.name==='world_apply').inputSchema;assert.deepEqual(apply.required,['previewId']);assert.deepEqual(Object.keys(apply.properties),['previewId']);
 const command=WORLD_TOOLS.find(t=>t.name==='world_command').inputSchema.properties.command;
 assert.equal(command.properties.type.enum.includes('build'),false);
 assert.ok(WORLD_TOOLS.some(tool=>tool.name==='world_catalog'));
 assert.ok(WORLD_TOOLS.some(tool=>tool.name==='world_schema'));
 assert.ok(WORLD_TOOLS.some(tool=>tool.name==='world_action'));
});

test('single action tools expose only catalog-bound schema and preview inputs',()=>{
  const catalog=WORLD_TOOLS.find(tool=>tool.name==='world_catalog');
  assert.deepEqual(catalog.inputSchema,{type:'object',properties:{},additionalProperties:false});
  const schema=WORLD_TOOLS.find(tool=>tool.name==='world_schema').inputSchema;
  assert.deepEqual(schema.required,['worldId','catalogVersion','capabilityId','action']);
  assert.equal(schema.additionalProperties,false);
  assert.deepEqual(schema.properties.action.enum,['build','configure_lamp_rule']);
  const actionTool=WORLD_TOOLS.find(tool=>tool.name==='world_action');
  const action=actionTool.inputSchema;
  assert.deepEqual(action.required,['worldId','catalogVersion','capabilityId','action','input']);
  assert.equal(action.additionalProperties,false);
  assert.deepEqual(action.properties.action.enum,['build','configure_lamp_rule']);
  assert.match(actionTool.description,/button lamp-rule configuration/i);
  assert.equal(action.properties.input.additionalProperties,true,'the current world schema validates dynamic input on the server');
  assert.match(actionTool.description,/never applies or persists/i);
});
test('an accepted turn is returned if the conversation changes before its start response',async()=>{
  let f;
  f=fixture(request=>{
    if(request.method==='turn/start')f.bridge.threadId='replacement-thread';
  });
  await f.start({newGameThread:true});
  const result=await f.bridge.send('Build one thing');
  assert.equal(result.turn.id,'turn1');
  assert.equal(f.bridge.turnId,null);
  f.bridge.stop();
});

test('a turn-start timeout is uncertain and cannot be blindly retried',async()=>{
  const f=fixture(request=>request.method==='turn/start'?false:undefined,35);
  await f.start({newGameThread:true});
  await assert.rejects(f.bridge.send('Build one thing'),/Turn outcome is unknown.*check the conversation before retrying/i);
  assert.equal(f.requests.filter(request=>request.method==='turn/start').length,1);
  await assert.rejects(f.bridge.send('Retry build'),/Connect Codex first/);
  assert.equal(f.requests.filter(request=>request.method==='turn/start').length,1);
});


test('agent construction exposes preview and gated apply, never direct build',()=>{
 const preview=WORLD_TOOLS.find(tool=>tool.name==='world_preview')?.inputSchema;
 assert.ok(preview,'agent construction must start with a world_preview tool');
 assert.deepEqual(preview.required,['objects']);assert.equal(preview.additionalProperties,false);
 assert.equal(preview.properties.objects.type,'array');assert.equal(preview.properties.objects.minItems,1);assert.equal(preview.properties.objects.maxItems,32);
 assert.deepEqual(preview.properties.objects.items.required,['objectType','position','size','color']);
 assert.equal(preview.properties.objects.items.additionalProperties,false);
 const apply=WORLD_TOOLS.find(tool=>tool.name==='world_apply')?.inputSchema;
 assert.ok(apply,'agent must have a separate post-approval world_apply tool');
 assert.deepEqual(apply.required,['previewId']);assert.deepEqual(Object.keys(apply.properties),['previewId']);assert.equal(apply.additionalProperties,false);
 assert.equal(WORLD_TOOLS.some(tool=>tool.name==='world_build'),false);
 assert.ok(WORLD_TOOLS.some(tool=>tool.name==='world_catalog')&&WORLD_TOOLS.some(tool=>tool.name==='world_schema')&&WORLD_TOOLS.some(tool=>tool.name==='world_action'));
 assert.equal(WORLD_TOOLS.find(tool=>tool.name==='world_command').inputSchema.properties.command.properties.type.enum.includes('build'),false);
});


test('does not create a game conversation without explicit player choice', async () => {
  const f = fixture();
  await assert.rejects(f.start(), /Select New game conversation explicitly/);
  assert.deepEqual(f.requests.map(request => request.method), ['initialize', 'initialized', 'thread/list']);
  assert.equal(f.requests.some(request => request.method === 'thread/start'), false);
  assert.equal(f.bridge.threadId, null);
  assert.equal(f.child.killed, true);
});


test('a missing Codex executable reports guidance without exposing its local path', async () => {
  const f = fixture(), marker = 'tus-private-codex-error-marker';
  await assert.rejects(f.start({ codexPath: resolve(marker, 'codex.exe') }), error => {
    assert.match(error.message, /Codex executable .*Check the selected path/i);
    assert.equal(error.message.includes(marker), false);
    return true;
  });
  assert.equal(f.options(), undefined);
});

test('a missing workspace reports guidance without exposing its local path', async () => {
  const f = fixture(), marker = 'tus-private-workspace-error-marker';
  await assert.rejects(f.start({ workspacePath: resolve(marker) }), error => {
    assert.match(error.message, /workspace folder .*Check the selected path/i);
    assert.equal(error.message.includes(marker), false);
    return true;
  });
  assert.equal(f.options(), undefined);
});
test('reconnects the saved game conversation after app-server exit without starting a turn', async () => {
  const requests = [], children = [];
  const bridge = new CodexBridge({ timeoutMs: 500, clientVersion, spawnProcess: (executable, args) => {
    assert.equal(executable, process.execPath);
    assert.deepEqual(args, ['app-server']);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; };
    child.stdin.on('data', chunk => {
      for (const line of chunk.toString().trim().split('\n')) {
        const message = JSON.parse(line); requests.push(message);
        if (!message.method || !('id' in message)) continue;
        const result = ({
          initialize: {},
          'thread/read': { thread: { id: message.params.threadId, cwd, status: { type: 'idle' } } },
          'thread/resume': { thread: { id: message.params.threadId, cwd, status: { type: 'idle' } } },
          'thread/items/list': { data: [], nextCursor: null },
        })[message.method];
        queueMicrotask(() => child.stdout.write(JSON.stringify({ id: message.id, result }) + '\n'));
      }
    });
    children.push(child);
    return child;
  }});
  const events = [];
  bridge.on('event', event => events.push(event));
  const connection = { codexPath: process.execPath, workspacePath: cwd, threadId: 'saved' };

  assert.equal((await bridge.start(connection)).resumed, true);
  const firstChild = children[0];
  firstChild.emit('exit', 1);
  assert.equal(firstChild.killed, true);
  assert.equal(bridge.process, null);

  assert.equal((await bridge.start(connection)).threadId, 'saved');
  assert.equal(children.length, 2);
  assert.equal(bridge.process, children[1]);
  assert.equal(events.filter(event => event.type === 'disconnected').length, 1);
  assert.deepEqual(requests.filter(message => message.method === 'thread/resume').map(message => message.params.threadId), ['saved', 'saved']);
  assert.equal(requests.some(message => message.method === 'turn/start'), false);

  firstChild.emit('error', new Error('late exit from previous app-server'));
  assert.equal(bridge.process, children[1], 'a stale child cannot disconnect the retry');
  assert.equal(events.filter(event => event.type === 'disconnected').length, 1);
  bridge.stop();
});
