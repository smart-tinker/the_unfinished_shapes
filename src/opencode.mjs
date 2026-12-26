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
const workshopTools=[tools[0],{
  name:'world_preview',description:'Preview one complete workshop of 2–12 blocks, near the origin. Hex colors. No writes.',
  inputSchema:{type:'object',additionalProperties:false,required:['objects'],properties:{
    objects:{type:'array',minItems:2,maxItems:12,items:{type:'object',additionalProperties:false,
      required:['objectType','position','size','color'],properties:{
        objectType:{type:'string',enum:['block']},position:vector,size:vector,color:{type:'string'}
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

async function workshopPreview(session,threadId,args) {
  requireLab(Array.isArray(args?.objects) && args.objects.length>=2 && args.objects.length<=12);
  const result=await session.execute({threadId,name:'world_preview',arguments:args});
  requireLab(result.success);
  const {objects}=JSON.parse(result.contentItems[0].text);
  requireLab(objects.every(o=>o.objectType==='block' && o.position.y>=o.size.y/2 &&
    Object.values(o.position).every(n=>Math.abs(n)<=20) && Object.values(o.size).every(n=>n<=12)) &&
    new Set(objects.map(o=>[o.position.x,o.position.y,o.position.z].join(','))).size===objects.length);
  return objects;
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
    close(){server.close();server.closeAllConnections();}};
}

// One fresh ACP process, session and capability per click. No resume or agent text in the UI.
async function prompt({child,cwd}, turn, signal, expected) {
  const lines=createInterface({input:child.stdout});
  const iterator=lines[Symbol.asyncIterator]();
  const exited=new Promise(resolve=>child.once('exit',resolve).once('error',resolve));
  const send=message=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
  const stop=()=>{
    if (turn.sessionId && child.stdin.writable) send({method:'session/cancel',params:{sessionId:turn.sessionId}});
    child.stdin.end();
    child.kill();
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
        continue;
      }
      requireLab(msg.id===id && msg.result && !msg.error);
      return msg.result;
    }
  }
  try {
    const hello=await rpc(1,'initialize',{protocolVersion:1,clientCapabilities:{}});
    requireLab(hello.protocolVersion===1);
    const session=await rpc(2,'session/new',{cwd,mcpServers:[]});
    check(session.configOptions);
    requireLab(typeof session.sessionId==='string' && session.sessionId.length>0);
    turn.sessionId=session.sessionId;
    const result=await rpc(3,'session/prompt',{sessionId:session.sessionId,prompt:[{type:'text',
      text:turn.brief ?? 'Call tus_world_state first, then tus_world_action once, both with empty arguments, to preview the blue block at (3,1,4). Finish immediately after preview.'}]});
    requireLab(result.stopReason==='end_turn' && turn.proposal);
  } finally {
    signal.removeEventListener('abort',stop);
    turn.sessionId=null;
    lines.close();
    child.stdin.end();
    // The standalone server owns a lease on its parent pipe, including on forced exit.
    const timer=setTimeout(()=>child.kill(),2000);
    await exited;
    clearTimeout(timer);
  }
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
      t.catalogVersion===turn.state.catalogVersion && t.revision===turn.state.revision);
    const response=await fetch(connection.url+'/projects',{redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{Authorization:'Bearer '+connection.token}});
    requireLab(response.ok);
    const project=(await response.json()).projects.find(p=>p.id===t.projectId);
    requireLab(project?.status==='active' && project.worldId===t.worldId && project.ownerId===t.ownerId &&
      project.revision===t.projectRevision && Number.isSafeInteger(t.criterionIndex) &&
      t.criterionIndex>=0 && t.criterionIndex<project.criteria.length);
  }
  async function start(consent,workshop) {
    requireLab(consent===true && !current && !submitted);
    const turn=current={controller:new AbortController()};
    const signal=AbortSignal.any([turn.controller.signal,AbortSignal.timeout(90000)]);
    let mcp,process,success=false;
    try {
      turn.state=await empty();
      if (workshop!==undefined) {
        turn.brief=workshopPrompt(workshop.task);
        turn.target=structuredClone(workshop.target);
        await checkProject(turn);
        turn.session=createGameToolSession(connection);
      }
      mcp=await listenMcp(turn.target?workshopTools:tools,async ({name,arguments:args,_meta})=>{
        signal.throwIfAborted();
        requireLab(turn.sessionId && turn.sessionId===_meta?.['ai.opencode/sessionID'] &&
          !turn.requested);
        if (name==='world_state') {
          requireLab(isDeepStrictEqual(args,{}));
          requireLab(isDeepStrictEqual(turn.state,await empty()));
          turn.seen=true;
          return {empty:true};
        }
        if (turn.target) {
          requireLab(name==='world_preview' && turn.seen);
          turn.requested=true;
          const objects=await workshopPreview(turn.session,turn.sessionId,args);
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
      await prompt(process,turn,signal,expected);
      requireLab(isDeepStrictEqual(turn.state,await empty()));
      if (turn.target) await checkProject(turn);
      success=true;
    } finally {
      turn.session?.clear();
      mcp?.close();
      try { await process?.cleanup(); }
      catch (error) { current=null; throw error; }
      if (!success || signal.aborted) current=null;
    }
    signal.throwIfAborted();
    turn.ready=randomUUID();
    return {id:turn.ready,preview:turn.proposal.preview};
  }
  function stop() {
    current?.controller.abort();
    if (current?.ready) current=null;
  }
  async function decide(id,decision,target) {
    const turn=current;
    requireLab(turn?.ready && turn.ready===id && ['cancel',turn.target?'project':'apply'].includes(decision));
    turn.ready=null;
    try {
      if (decision==='cancel') return;
      requireLab(isDeepStrictEqual(turn.state,await empty()));
      if (turn.target) {
        requireLab(isDeepStrictEqual(target,turn.target));
        await checkProject(turn);
        turn.controller.signal.throwIfAborted();
        // Consume the preview here. Only the existing project flow persists and posts the operation.
        const {worldId,catalogVersion,criterionIndex,projectId}=turn.target;
        const actions=turn.proposal.preview.map(({objectType,...input})=>({capabilityId:objectType,action:'build',input}));
        const operationId=randomUUID();
        return {projectId,operationId,criterionIndex,body:{operationId,worldId,catalogVersion,criterionIndex,actions}};
      }
      turn.controller.signal.throwIfAborted();
      // An unknown POST outcome consumes this single-block lab too.
      submitted=true;
      const response=await fetch(connection.url+'/action',{method:'POST',redirect:'error',
        headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},
        body:JSON.stringify(turn.proposal.apply),signal:AbortSignal.timeout(5000)});
      requireLab(response.ok);
      const result=await response.json();
      requireLab(result.object.type==='block' && result.object.ownerId==='local-player');
      return result.object.id;
    } finally { current=null; }
  }
  return {start,stop,decide};
}
