import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { createGameToolSession, executeGameTool } from './game-tools.mjs';

const model = 'opencode/big-pickle';
const input = {position:{x:3,y:1,z:4},size:{x:2,y:2,z:2},color:'#3366cc'};
const tools = [
  {name:'world_state',description:'Read the empty synthetic scene.'},
  {name:'world_action',description:'Preview the requested blue block at (3,1,4), size 2. Never builds.'}
].map(tool=>({...tool,inputSchema:{type:'object',properties:{},additionalProperties:false}}));

const vector={type:'object',additionalProperties:false,required:['x','y','z'],
  properties:{x:{type:'number'},y:{type:'number'},z:{type:'number'}}};
const placementTools=[{
  name:'world_preview',description:'Suggest one placement for the saved pair. No writes.',
  inputSchema:{type:'object',additionalProperties:false,required:['anchor','rotation'],
    properties:{anchor:vector,rotation:{type:'integer',enum:[0,90,180,270]}}}
}];
const workshopTools=[tools[0],{
  name:'world_preview',description:'Preview a requested group with objects, or only durationSeconds for the explicit timer request. No writes.',
  inputSchema:{type:'object',additionalProperties:false,properties:{
    durationSeconds:{type:'integer',minimum:1,maximum:86400},
    objects:{type:'array',minItems:2,maxItems:12,items:{type:'object',additionalProperties:false,
      required:['objectType','position','size','color'],properties:{
        objectType:{type:'string',enum:['block','button','lamp']},position:vector,size:vector,color:{type:'string'}
      }}}
  }}
}];

// Reconstruct a brief from game vocabulary. Never forward free text, project fields or IDs.
const vocabulary=new Set(('build make a small wide tall open red blue green brown white wooden workshop with and roof walls floor posts shelves bench workbench table windows entrance '+
  'построй сделай маленькую открытую красную синюю зелёную деревянную мастерскую мастерская с и крышей стенами полом окнами входом полками столом верстаком').split(' '));
function workshopPrompt(task) {
  requireLab(typeof task==='string' && task.length<=160);
  const words=task.trim().toLowerCase().split(/[ .,!?]+/).filter(Boolean);
  requireLab(words.length>=2 && words.length<=20 && words.every(word=>vocabulary.has(word)) &&
    words.some(word=>['workshop','мастерскую','мастерская'].includes(word)));
  return 'Synthetic design brief: '+words.join(' ')+'. Call tus_world_state first, then tus_world_preview once with the entire design. '+
    'Use 2 to 12 distinct blocks, centers within 20 units of origin, above ground, dimensions 0.25 to 12, #rrggbb colors. Finish after preview.';
}

async function workshopPreview(session,threadId,args,pair) {
  requireLab(Array.isArray(args?.objects) && args.objects.length>=2 && args.objects.length<=12);
  const result=await session.execute({threadId,name:'world_preview',arguments:args});
  requireLab(result.success);
  const {objects}=JSON.parse(result.contentItems[0].text);
  requireLab(pair ? objects.map(o=>o.objectType).sort().join(',')==='button,lamp' : objects.every(o=>o.objectType==='block'));
  requireLab(objects.every(o=>o.position.y>=o.size.y/2 &&
    Object.values(o.position).every(n=>Math.abs(n)<=20) && Object.values(o.size).every(n=>n<=12)) &&
    new Set(objects.map(o=>[o.position.x,o.position.y,o.position.z].join(','))).size===objects.length);
  return objects;
}

function reachable(p,q) {
  return Math.hypot(p.x-q.x,p.y-q.y,p.z-q.z)<=3+1e-7;
}

function requireLab(ok) {
  if (!ok) throw new Error('OpenCode lab request refused.');
}

export function labConfig(url, authorization, allowed=tools) {
  const allow = (action,resource)=>({action,resource,effect:'allow'});
  const deny = action=>({action,resource:'*',effect:'deny'});
  return {
    model, warming:false, snapshots:false, automations:false,
    agents:{title:{disabled:true}},
    mcp:{servers:{tus:{type:'remote',protocol:'legacy',url,headers:{Authorization:authorization},oauth:false,codemode:false}}},
    permissions:[deny('*'),...allowed.map(t=>allow('tus_'+t.name,'*'))],
    policies:[
      ...['tool.use','provider.use','mcp.use','plugin.use','skill.use','integration.connect',
        'integration.use','websearch.use','experimental.server.pair','experimental.permission.save'].map(deny),
      allow('provider.use','opencode'),allow('integration.use','opencode'),allow('mcp.use','tus'),
      ...allowed.map(t=>allow('tool.use','tus_'+t.name+':*'))
    ]
  };
}

async function listenMcp(tools,call) {
  const authorization = 'Bearer '+randomUUID();
  const server = createServer(async (req,res)=>{
    try {
      requireLab(req.headers.host===address() && !('origin' in req.headers) &&
        req.headers.authorization===authorization && req.url==='/mcp');
      if (req.method!=='POST') return res.writeHead(405).end();
      let body='';
      for await (const chunk of req) {
        body+=chunk;
        requireLab(body.length<=16384);
      }
      const {jsonrpc,id,method,params}=JSON.parse(body);
      requireLab(jsonrpc==='2.0');
      if (method==='notifications/initialized') return res.writeHead(202).end();
      requireLab(typeof id==='number'||typeof id==='string');
      const reply={jsonrpc,id};
      if (method==='initialize') reply.result={protocolVersion:params.protocolVersion,
        capabilities:{tools:{}},serverInfo:{name:'tus',version:'1'}};
      else if (method==='tools/list') reply.result={tools};
      else if (method==='tools/call') {
        const value=await call(params);
        reply.result={content:[{type:'text',text:JSON.stringify(value)}]};
      } else reply.error={code:-32601,message:'Unsupported method'};
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply));
    } catch { res.writeHead(403).end(); }
  });
  const address=()=>'127.0.0.1:'+server.address().port;
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  return {config:labConfig('http://'+address()+'/mcp',authorization,tools),
    close(){return new Promise((resolve,reject)=>{
      server.close(error=>error?reject(error):resolve());
      server.closeAllConnections();
    });}};
}

async function openSession({child,cwd}, turn, signal, expected) {
  const lines=createInterface({input:child.stdout});
  const iterator=lines[Symbol.asyncIterator]();
  const exited=new Promise(resolve=>child.once('exit',resolve).once('error',resolve));
  const send=message=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
  const stop=()=>{
    if (turn.asking && turn.sessionId && child.stdin.writable) send({method:'session/cancel',params:{sessionId:turn.sessionId}});
    child.stdin.end();
    if (turn.asking) child.kill();
    lines.close();
  };
  child.stdin.on('error',()=>lines.close());
  child.stdout.on('error',()=>lines.close());
  child.once('error',()=>lines.close());
  signal.addEventListener('abort',stop,{once:true});
  function check(options) {
    const selected=options.filter(o=>o.id==='model');
    requireLab(selected.length===1 && selected[0].currentValue===expected &&
      selected[0].options.some(o=>o.value===expected));
  }
  async function rpc(id,method,params) {
    signal.throwIfAborted();
    send({id,method,params});
    for (;;) {
      const {value,done}=await iterator.next();
      signal.throwIfAborted();
      requireLab(!done && value.length<2_000_000);
      const msg=JSON.parse(value);
      requireLab(msg.jsonrpc==='2.0');
      if (msg.method) {
        // No filesystem, terminal, permission grants or other client services.
        requireLab(msg.id===undefined);
        const update=msg.params?.update;
        if (update?.configOptions) check(update.configOptions);
        if (turn.answer!==undefined && update?.sessionUpdate==='agent_message_chunk') {
          requireLab(msg.method==='session/update' && msg.params.sessionId===turn.sessionId &&
            update.content?.type==='text' && typeof update.content.text==='string' &&
            turn.answer.length+update.content.text.length<=256);
          turn.answer+=update.content.text;
        }
        continue;
      }
      requireLab(msg.id===id && msg.result && !msg.error);
      return msg.result;
    }
  }
  turn.close=async()=>{
    signal.removeEventListener('abort',stop);
    turn.sessionId=null;
    lines.close();
    child.stdin.end();
    const timer=setTimeout(()=>child.kill(),2000);
    await exited;
    clearTimeout(timer);
    requireLab(child.exitCode!==null || child.signalCode);
  };
  turn.ask=async(id,text,expectedAnswer)=>{
    requireLab(!turn.asking && turn.sessionId && child.stdin.writable && child.exitCode===null && !child.signalCode);
    turn.asking=true;
    if (expectedAnswer) turn.answer='';
    try {
      const result=await rpc(id,'session/prompt',{sessionId:turn.sessionId,prompt:[{type:'text',text}]});
      requireLab(result.stopReason==='end_turn' && (expectedAnswer ? turn.answer.trim()===expectedAnswer : turn.proposal));
      return turn.answer?.trim();
    } finally { turn.asking=false; delete turn.answer; }
  };
  const hello=await rpc(1,'initialize',{protocolVersion:1,clientCapabilities:{}});
  requireLab(hello.protocolVersion===1);
  const session=await rpc(2,'session/new',{cwd,mcpServers:[]});
  check(session.configOptions);
  requireLab(typeof session.sessionId==='string' && session.sessionId.length>0);
  turn.sessionId=session.sessionId;
}

export function createLab(connection, launch, expected=model) {
  let current, submitted=false;
  async function read(name,args={}) {
    const result=await executeGameTool({name,arguments:args},connection);
    requireLab(result.success);
    return JSON.parse(result.contentItems[0].text);
  }
  async function empty() {
    const state=await read('world_state');
    requireLab(state.me.id==='local-player' && state.objects.length===0 &&
      state.onlinePlayerIds.every(id=>id==='local-player'));
    return {worldId:state.worldId,catalogVersion:state.catalogVersion,revision:state.revision,role:state.me.role};
  }
  async function checkProject(turn) {
    const t=turn.target;
    requireLab(['admin','builder'].includes(turn.state.role) && t.ownerId==='local-player' && t.worldId===turn.state.worldId &&
      t.catalogVersion===turn.state.catalogVersion && (turn.pair || t.revision===turn.state.revision));
    const response=await fetch(connection.url+'/projects',{redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{Authorization:'Bearer '+connection.token}});
    requireLab(response.ok);
    const project=(await response.json()).projects.find(p=>p.id===t.projectId);
    requireLab(project?.status==='active' && project.worldId===t.worldId && project.ownerId===t.ownerId &&
      project.revision===t.projectRevision && Number.isSafeInteger(t.criterionIndex) &&
      t.criterionIndex>=0 && t.criterionIndex<project.criteria.length);
    return project;
  }
  // Local-only evidence. Neither receipt data nor server object IDs enter MCP.
  async function verify(turn,active) {
    const state=await read('world_state'), t=turn.target;
    requireLab(state.me.id===t.ownerId && state.me.role===turn.state.role &&
      state.worldId===t.worldId && state.catalogVersion===t.catalogVersion &&
      state.onlinePlayerIds.every(id=>id===t.ownerId));
    const project=await checkProject(turn);
    requireLab(project.operations.length===turn.records.length);
    const ids=new Set();
    for (const [index,{receipt,designs}] of turn.records.entries()) {
      const op=project.operations[index];
      requireLab(op.id===receipt.operationId && op.revision===receipt.revision &&
        op.criterionIndex===index && !op.stepId && isDeepStrictEqual(op.objectIds,receipt.objectIds));
      for (const [i,id] of op.objectIds.entries()) {
        const object=state.objects.find(o=>o.id===id);
        requireLab(!ids.has(id) && object?.ownerId===t.ownerId && (object.version??0)===0);
        ids.add(id);
        const {type:objectType,position,size,color}=object;
        requireLab(isDeepStrictEqual({objectType,position,size,color},designs[i]));
      }
    }
    requireLab(ids.size===state.objects.length);
    turn.position=state.players.find(p=>p.id===t.ownerId)?.position??{x:0,y:0,z:0};
    if (turn.records.length===2) {
      const pair=state.objects.filter(o=>turn.records[1].receipt.objectIds.includes(o.id));
      const button=pair.find(o=>o.type==='button'), lamp=pair.find(o=>o.type==='lamp');
      requireLab(pair.length===2 && button?.targetId===null && button.rule===undefined &&
        lamp?.on===true && pair.every(o=>o.version===0 && o.usePolicy==='owner_admin') &&
        reachable(turn.position,button.position) && state.revision===turn.records[1].receipt.revision);
      const controls={button,lamp,objects:state.objects,project};
      if (turn.controls) requireLab(isDeepStrictEqual(turn.controls,controls));
      else turn.controls=controls;
    }

    const lamp=state.activations.find(a=>a.capabilityId==='lamp' && a.action==='build' &&
      a.catalogVersion===t.catalogVersion && a.actionVersion===1);
    const revision=turn.records.at(-1).receipt.revision;
    requireLab(state.revision===revision || (lamp?.revision===revision+1 && state.revision===lamp.revision));
    if (active) requireLab(lamp && ['lamp','button'].every(id=>state.catalog.some(c=>c.id===id && c.actions.includes('build'))));
    turn.controller.signal.throwIfAborted();
    return state.revision;
  }
  async function confirm(id,receipt,keepTimer) {
    const turn=current;
    requireLab(turn?.waiting && turn.waiting===id);
    turn.waiting=null;
    try {
      const t=turn.target, designs=turn.proposal.preview;
      requireLab(receipt?.projectId===t.projectId && receipt.operationId===id &&
        receipt.revision===t.revision+1 && receipt.objectIds?.length===designs.length);
      turn.records.push({receipt:structuredClone(receipt),designs});
      turn.target={...t,projectRevision:t.projectRevision+1};
      const revision=await verify(turn,turn.pair);
      if (turn.pair) {
        if (keepTimer===true) {
          turn.timerKey=randomUUID();
          return {complete:true,timerKey:turn.timerKey,revision};
        }
        await finish(turn);
        return {complete:true};
      }
      turn.next=randomUUID();
      return {next:turn.next,revision};
    } catch(error) { await finish(turn); throw error; }
  }
  async function more(id,target,consent,newChat=false) {
    let turn=current;
    requireLab(turn?.next && turn.next===id && consent===true && typeof newChat==='boolean');
    turn.next=null;
    const timer=setTimeout(()=>turn.controller.abort(),90000);
    try {
      const revision=await verify(turn,true);
      requireLab(isDeepStrictEqual(target,{...turn.target,criterionIndex:1,revision}));
      if (newChat) {
        const {controller,deadline,state,records,sessionId,child}=turn;
        requireLab(child.exitCode===null && !child.signalCode && child.stdin.writable);
        await turn.release();
        controller.signal.throwIfAborted();
        // Carry only local evidence and the original deadline across the process boundary.
        turn=current={controller,deadline,state,records,target:structuredClone(target),pair:true,switched:true};
        await connect(turn);
        requireLab(turn.sessionId!==sessionId);
        watch(turn);
        requireLab(await verify(turn,true)===revision);
      } else {
        turn.target=structuredClone(target);
        turn.pair=true;
      }
      turn.proposal=null;
      turn.seen=turn.requested=false;
      await turn.ask(4,'Continue this workshop. Call tus_world_state, then tus_world_preview once with exactly one button and one lamp near the workshop, no other objects. Keep the button center within three units of the origin. Use position, size and #rrggbb color. No timer or link. Finish after preview.');
      requireLab(await verify(turn,true)===revision);
      turn.ready=randomUUID();
      return {id:turn.ready,preview:turn.proposal.preview};
    } catch(error) { await finish(turn); throw error; }
    finally { clearTimeout(timer); }
  }
  async function rainStatus(turn) {
    const catalog=await read('world_catalog');
    const {worldId,catalogVersion}=turn.target;
    requireLab(catalog.worldId===worldId && catalog.catalogVersion===catalogVersion &&
      catalog.capabilities.some(c=>c.id==='button' && c.actions.includes('configure_lamp_rule')));
    const sensor=catalog.capabilities.find(c=>c.id==='rain_sensor');
    const installed=catalog.installedActions.some(a=>a.capabilityId==='rain_sensor' && a.action==='build');
    // A listed but disabled action is different from a missing capability.
    requireLab(!sensor || (installed && sensor.actions.length===0));
    requireLab(!installed || sensor);
    await verify(turn,true);
    return sensor?'inactive':'absent';
  }
  async function askRain(id,consent) {
    const turn=current;
    requireLab(turn?.timerKey && turn.timerKey===id && consent===true && !turn.askedRain);
    turn.timerKey=null;
    turn.askedRain=true;
    const timer=setTimeout(()=>turn.controller.abort(),90000);
    try {
      const state=await rainStatus(turn);
      const explanation=status=>'The rain sensor is '+status+' in this catalog. A button timer can control the lamp but cannot detect rain.';
      const answer=await turn.ask(6,'Can rain trigger this lamp? Catalog check: rain sensor '+state+
        ', button timer available. No tools. Reply with exactly the correct sentence pair, without quotes or formatting:\n'+
        explanation('absent')+'\n'+explanation('inactive'),explanation(state));
      requireLab(await rainStatus(turn)===state && current===turn);
      turn.timerKey=randomUUID();
      return {answer,timerKey:turn.timerKey};
    } catch(error) { await finish(turn); throw error; }
    finally { clearTimeout(timer); }
  }
  async function timerPreview(id,consent) {
    const turn=current;
    requireLab(turn?.timerKey && turn.timerKey===id && consent===true);
    turn.timerKey=null;
    const timer=setTimeout(()=>turn.controller.abort(),90000);
    try {
      await verify(turn,true);
      turn.proposal=null;
      turn.requested=false;
      turn.timing=true;
      await turn.ask(5,'Propose a short timer for the confirmed button and lamp. Call tus_world_preview once with only durationSeconds, a whole number from 1 to 86400. Finish after preview.');
      await verify(turn,true);
      const {button,lamp}=turn.controls;
      const {durationSeconds}=turn.proposal;
      const {worldId,catalogVersion}=turn.target;
      const rule={lampId:lamp.id,durationSeconds,enabled:true};
      const binding={worldId,catalogVersion,capabilityId:'button',action:'configure_lamp_rule'};
      const body={...binding,input:{buttonId:button.id,rule,expectedVersion:button.version,
        expectedTargetVersion:lamp.version,expected:{rule:null}}};
      const result=await read('world_action',body);
      requireLab(isDeepStrictEqual(result.preview,{kind:'button_lamp_rule',buttonId:button.id,rule}) &&
        isDeepStrictEqual(result.apply,body));
      await verify(turn,true);
      turn.timerApply={id:randomUUID(),body:result.apply};
      return {id:turn.timerApply.id,durationSeconds};
    } catch(error) { await finish(turn); throw error; }
    finally { clearTimeout(timer); }
  }
  async function applyTimer(id) {
    const turn=current;
    requireLab(turn?.timerApply && turn.timerApply.id===id);
    const {body}=turn.timerApply;
    turn.timerApply=null;
    try {
      const revision=await verify(turn,true);
      turn.controller.signal.throwIfAborted();
      const result=await postAction(body);
      const expected={...turn.controls.button,rule:body.input.rule,version:1};
      requireLab(result.revision===revision+1 && isDeepStrictEqual(result.object,expected));
      const state=await read('world_state');
      const after=turn.controls.objects.map(o=>o.id===expected.id?expected:o);
      requireLab(state.me.id===turn.target.ownerId && state.me.role===turn.state.role &&
        state.worldId===turn.target.worldId && state.catalogVersion===turn.target.catalogVersion &&
        state.revision===result.revision && isDeepStrictEqual(state.objects,after) &&
        isDeepStrictEqual(await checkProject(turn),turn.controls.project));
      if (turn.switched) return {confirmed:true};
      // Close and clean the first chat before offering any local capture.
      await turn.release();
      turn.controller.signal.throwIfAborted();
      const key=randomUUID();
      current={controller:new AbortController(),stage:'pair-save',key,pair:true,
        target:turn.target,state:turn.state,revision:state.revision,operations:turn.controls.project.operations,
        button:expected,lamp:turn.controls.lamp};
      submitted=true;
      return {confirmed:true,key,revision:state.revision};
    } finally { await finish(turn); }
  }
  async function blueprint(path,body) {
    const response=await fetch(connection.url+'/blueprints'+path,{redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    requireLab(response.ok);
    return response.json();
  }
  async function checkPair(p) {
    const {worldId,ownerId,catalogVersion}=p.target;
    requireLab(isDeepStrictEqual((await checkProject(p)).operations,p.operations));
    if (p.saved) {
      const {id,version,members,sourceRevision,requiredCapabilities}=p.saved;
      const versions=await blueprint('/'+id+'/versions');
      requireLab(isDeepStrictEqual(versions,{blueprintId:id,currentVersion:1,
        versions:[{version,members,sourceRevision,requiredCapabilities,verificationEvidence:[]}]}));
    }
    const state=await read('world_state');
    requireLab(state.worldId===worldId && state.me.id===ownerId && state.me.role===p.state.role &&
      state.onlinePlayerIds.every(id=>id===ownerId) && state.catalogVersion===catalogVersion &&
      state.revision===p.revision && state.activations.some(a=>a.capabilityId==='lamp' && a.action==='build' &&
        a.actionVersion===1 && a.catalogVersion===catalogVersion) &&
      [p.button,p.lamp].every(o=>isDeepStrictEqual(state.objects.find(item=>item.id===o.id),o)));
    requireLab(current===p && !p.controller.signal.aborted);
  }
  async function capturePair(p) {
    const {button,lamp,revision,target:{worldId,ownerId,catalogVersion}}=p;
    const before=await blueprint('');
    await checkPair(p);
    const saved=await blueprint('',{worldId,catalogVersion,expectedRevision:revision,objectIds:[button.id,lamp.id]});
    const members=[button,lamp].map(({type,position,size,color},i)=>({
      localId:'m'+i,objectType:type,size,color,
      position:{x:position.x-button.position.x,y:position.y-button.position.y,z:position.z-button.position.z}
    }));
    members[0].link={kind:'button_lamp_rule',targetLocalId:'m1',durationSeconds:button.rule.durationSeconds,enabled:true};
    requireLab(/^[a-f0-9-]{36}$/.test(saved.id) && !before.blueprints.some(item=>item.id===saved.id) &&
      isDeepStrictEqual(saved,{id:saved.id,version:1,sourceWorldId:worldId,ownerId,sourceRevision:revision,members,
        requiredCapabilities:[{id:'button',actions:['build','configure_lamp_rule']},{id:'lamp',actions:['build']}],placements:[]}));
    p.saved=saved;
    await checkPair(p);
    return saved;
  }
  async function suggestPlacement(p) {
    const turn={controller:p.controller,placing:true};
    const timeout=setTimeout(()=>turn.controller.abort(),90000);
    try {
      await checkPair(p);
      await connect(turn);
      await checkPair(p);
      const shapes=p.saved.members.map(({objectType,position,size})=>({objectType,position,size}));
      await turn.ask(3,'Suggest one nearby copy of this saved pair. Call tus_world_preview once with anchor {x,y,z} at the button center and rotation 0, 90, 180 or 270. Keep both above ground. Finish immediately. Relative shapes: '+JSON.stringify(shapes));
      requireLab(turn.child.exitCode===null && !turn.child.signalCode);
      return turn.proposal;
    } finally {
      try { await turn.release?.(); } finally { clearTimeout(timeout); }
    }
  }
  async function placement(action,{id,consent,blueprintId,body}) {
    const p=current;
    requireLab(p?.stage===action && p.key===id);
    p.stage=null;
    try {
      if (action==='pair-save') {
        const saved=await capturePair(p);
        p.stage='pair-preview';
        return {key:p.key=randomUUID(),saved};
      }
      requireLab(blueprintId===p.saved.id);
      if (action==='pair-preview') {
        requireLab(consent===true);
        const proposal=await suggestPlacement(p);
        await checkPair(p);
        const {worldId,catalogVersion}=p.target;
        const input={worldId,catalogVersion,blueprintVersion:1,...proposal};
        const result=await blueprint('/'+blueprintId+'/preview',input);
        requireLab(isDeepStrictEqual(result.apply,{...input,operationId:result.apply.operationId}) &&
          result.preview.blueprintId===blueprintId && result.preview.objects.length===2 &&
          isDeepStrictEqual(result.preview.objects[0].link,p.saved.members[0].link) && !result.preview.objects[1].link);
        await checkPair(p);
        p.body=structuredClone(result.apply);
        p.stage='pair-claim';
        return {key:p.key=randomUUID(),input,result};
      }
      requireLab(action==='pair-claim' && isDeepStrictEqual(body,p.body));
      await checkPair(p);
      return true;
    } finally { if (!p.stage) await finish(p); }
  }
  async function postAction(body) {
    const response=await fetch(connection.url+'/action',{method:'POST',redirect:'error',
      headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
    requireLab(response.ok);
    return response.json();
  }
  async function finish(turn) {
    if (current===turn) current=null;
    clearTimeout(turn.deadline);
    turn.controller.abort();
    await turn.release?.();
  }
  function watch(turn) {
    requireLab(turn.child.exitCode===null && !turn.child.signalCode && !turn.controller.signal.aborted);
    turn.lost=()=>{if (current===turn) void finish(turn).catch(()=>{});};
    turn.child.once('exit',turn.lost);
    turn.controller.signal.addEventListener('abort',turn.lost,{once:true});
  }
  async function connect(turn) {
    const {signal}=turn.controller;
    if (turn.target) turn.session=createGameToolSession(connection);
    let mcp,process,cleanup;
    try {
      mcp=await listenMcp(turn.placing?placementTools:turn.target?workshopTools:tools,async ({name,arguments:args,_meta})=>{
        signal.throwIfAborted();
        requireLab(turn.asking && turn.answer===undefined && turn.sessionId && turn.sessionId===_meta?.['ai.opencode/sessionID'] &&
          !turn.requested);
        if (turn.placing) {
          const {anchor,rotation}=args;
          requireLab(name==='world_preview' && isDeepStrictEqual(args,{anchor,rotation}) &&
            isDeepStrictEqual(anchor,{x:anchor.x,y:anchor.y,z:anchor.z}) &&
            Object.values(anchor).every(n=>Number.isFinite(n) && Math.abs(n)<=1000) &&
            [0,90,180,270].includes(rotation));
          turn.requested=true;
          turn.proposal={anchor,rotation};
          return {proposed:true};
        }
        if (turn.timing) {
          const seconds=args?.durationSeconds;
          requireLab(name==='world_preview' && isDeepStrictEqual(args,{durationSeconds:seconds}) &&
            Number.isSafeInteger(seconds) && seconds>=1 && seconds<=86400);
          turn.requested=true;
          turn.proposal={durationSeconds:seconds};
          return {durationSeconds:seconds};
        }
        if (name==='world_state') {
          requireLab(isDeepStrictEqual(args,{}));
          if (turn.pair) {
            requireLab(await verify(turn,true)===turn.target.revision);
            turn.seen=true;
            return {workshop:turn.records[0].designs};
          }
          requireLab(isDeepStrictEqual(turn.state,await empty()));
          turn.seen=true;
          return {empty:true};
        }
        if (turn.target) {
          requireLab(name==='world_preview' && turn.seen);
          turn.requested=true;
          const objects=await workshopPreview(turn.session,turn.sessionId,args,turn.pair);
          if (turn.pair) requireLab(reachable(turn.position,objects.find(o=>o.objectType==='button').position));
          turn.proposal={preview:objects};
          return {preview:objects};
        }
        requireLab(name==='world_action' && turn.seen && isDeepStrictEqual(args,{}));
        turn.requested=true;
        const catalog=await read('world_catalog');
        const {worldId,catalogVersion}=turn.state;
        requireLab(catalog.worldId===worldId && catalog.catalogVersion===catalogVersion &&
          catalog.capabilities.some(c=>c.id==='block' && c.actions.includes('build')));
        const binding={worldId,catalogVersion,capabilityId:'block',action:'build'};
        await read('world_schema',binding);
        const proposal=await read('world_action',{...binding,input});
        requireLab(isDeepStrictEqual(proposal.preview,{objectType:'block',...input}) &&
          isDeepStrictEqual(proposal.apply,{...binding,input}));
        turn.proposal=proposal;
        return {preview:proposal.preview};
      });
      signal.throwIfAborted();
      process=await launch(mcp.config,signal);
    } catch(error) {
      await mcp?.close();
      throw error;
    }
    turn.child=process.child;
    turn.release=()=>cleanup??=(async()=>{
      if (turn.lost) {
        turn.child.off('exit',turn.lost);
        signal.removeEventListener('abort',turn.lost);
      }
      turn.session?.clear();
      try { await mcp.close(); }
      finally {
        try { await turn.close(); }
        finally { await process.cleanup(); }
      }
    })();
    await openSession(process,turn,signal,expected);
  }
  async function start(consent,workshop) {
    requireLab(consent===true && !current && !submitted);
    const turn=current={controller:new AbortController()};
    const signal=turn.controller.signal;
    const timer=setTimeout(()=>turn.controller.abort(),90000);
    let success=false;
    try {
      turn.state=await empty();
      if (workshop!==undefined) {
        turn.brief=workshopPrompt(workshop.task);
        turn.target=structuredClone(workshop.target);
        const project=await checkProject(turn);
        if (turn.target.criterionIndex===0 && project.criteria.length>=2 && !project.operations.length) turn.records=[];
      }
      await connect(turn);
      await turn.ask(3,turn.brief ?? 'Call tus_world_state first, then tus_world_action once, both with empty arguments, to preview the blue block at (3,1,4). Finish immediately after preview.');
      requireLab(isDeepStrictEqual(turn.state,await empty()));
      if (turn.target) await checkProject(turn);
      if (turn.records) {
        watch(turn);
        const controller=turn.controller;
        turn.deadline=setTimeout(()=>controller.abort(),180000);
      }
      success=true;
    } finally {
      clearTimeout(timer);
      try { if (!success || signal.aborted || !turn.records) await turn.release?.(); }
      catch (error) { current=null; throw error; }
      if (!success || signal.aborted) current=null;
    }
    signal.throwIfAborted();
    turn.ready=randomUUID();
    return {id:turn.ready,preview:turn.proposal.preview,continuable:!!turn.records};
  }
  function stop() {
    if (current?.deadline || current?.key) return finish(current);
    current?.controller.abort();
    if (current?.ready) current=null;
  }
  async function decide(id,decision,target) {
    const turn=current;
    requireLab(turn?.ready && turn.ready===id && ['cancel',turn.target?'project':'apply'].includes(decision));
    turn.ready=null;
    try {
      if (decision==='cancel') return;
      if (turn.pair) requireLab(await verify(turn,true)===turn.target.revision);
      else requireLab(isDeepStrictEqual(turn.state,await empty()));
      if (turn.target) {
        requireLab(isDeepStrictEqual(target,turn.target));
        if (!turn.pair) await checkProject(turn);
        turn.controller.signal.throwIfAborted();
        // Consume the preview here. Only the existing project flow persists and posts the operation.
        const {worldId,catalogVersion,criterionIndex,projectId}=turn.target;
        const actions=turn.proposal.preview.map(({objectType,...input})=>({capabilityId:objectType,action:'build',input}));
        const operationId=randomUUID();
        if (turn.records) turn.waiting=operationId;
        return {projectId,operationId,criterionIndex,body:{operationId,worldId,catalogVersion,criterionIndex,actions}};
      }
      turn.controller.signal.throwIfAborted();
      // An unknown POST outcome consumes this single-block lab too.
      submitted=true;
      const result=await postAction(turn.proposal.apply);
      requireLab(result.object.type==='block' && result.object.ownerId==='local-player');
      return result.object.id;
    } finally { if (!turn.waiting) await finish(turn); }
  }
  return {start,stop,decide,confirm,more,askRain,timerPreview,applyTimer,placement};
}
