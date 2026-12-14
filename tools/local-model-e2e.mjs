// Live CPU acceptance test, separate from npm test; no cloud provider or credentials.
import assert from 'node:assert/strict';
import { assertBuildAcceptance } from './build-acceptance.mjs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { CodexBridge } from '../src/codex.mjs';
import { createWorldServer } from '../src/server.mjs';
import { createGameToolSession } from '../src/game-tools.mjs';
import { createCpuEvidence } from './cpu-evidence.mjs';
import { createModelDiagnostics } from './model-diagnostics.mjs';
import { buildFailureEvidence, createPreFilterToolCounts, recordPreFilterToolCall, snapshotModelTurn, snapshotPreFilterToolCalls } from './model-turn-snapshot.mjs';

const codexPath=process.env.TUS_TEST_CODEX;
const model='qwen3-local-cpu';
const llamaPath=process.env.TUS_TEST_LLAMA;
const modelPath=process.env.TUS_TEST_GGUF;
const base=new URL('http://127.0.0.1:11445');
assert.ok(codexPath && path.isAbsolute(codexPath),'Set TUS_TEST_CODEX to the installed executable absolute path.');
assert.ok(llamaPath && path.isAbsolute(llamaPath),'Set TUS_TEST_LLAMA to the official llama-server executable absolute path.');
assert.ok(modelPath && path.isAbsolute(modelPath),'Set TUS_TEST_GGUF to the local GGUF file absolute path.');
assert.ok(base.protocol==='http:' && ['127.0.0.1','[::1]'].includes(base.hostname) && !base.username && !base.password,'Only literal loopback model endpoints are allowed.');
const timeoutMs=Number(process.env.TUS_TEST_TIMEOUT_MS || 300000);
const clientVersion=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version;
assert.ok(timeoutMs>=1000 && timeoutMs<=600000,'Timeout must be 1–600 seconds.');
const hash=createHash('sha256');
for await(const chunk of createReadStream(modelPath))hash.update(chunk);
const modelDigest=hash.digest('hex');
async function interruptAndWaitForTurn(bridge, turnId) {
 if (!turnId) return;
 let timer, listener;
 const completed = new Promise((resolve, reject) => {
  const finish = error => { clearTimeout(timer); bridge.off('event', listener); error ? reject(error) : resolve(); };
  listener = event => {
   if (event.type === 'disconnected') finish(new Error(event.message));
   if (event.type === 'notification' && event.method === 'turn/completed' && event.params?.turn?.id === turnId) finish();
  };
  timer = setTimeout(() => finish(new Error(`Timed out waiting for turn ${turnId} to stop.`)), 30000);
  bridge.on('event', listener);
  if (bridge.lastCompletedTurnId === turnId && !bridge.turnId) finish();
 });
 try { await bridge.interrupt(); await completed; }
 finally { clearTimeout(timer); bridge.off('event', listener); }
}

const dir=await mkdtemp(path.join(tmpdir(),'tus-local-e2e-'));
const workspace=path.join(dir,'workspace'),home=path.join(dir,'codex-home');
await mkdir(workspace,{mode:0o700});await mkdir(home,{mode:0o700});

const token=randomBytes(24).toString('hex'), observerToken=randomBytes(24).toString('hex');
const server=await createWorldServer({dataPath:path.join(dir,'world.json'),users:{[token]:{id:'cpu-test-builder',role:'builder'},[observerToken]:{id:'other-player',role:'builder'}},port:0});
let bridge,timer,modelProcess,codexProcess,gameToolSession;
const cpuEvidence=createCpuEvidence();
const diagnostics=createModelDiagnostics();
let proxy,stage='initializing';
const events=[];const started=Date.now();let failure;
let turnStatus='not_started',goalUpdates=[],goalCleared=false,historyEvents=[],turnStartedCount=0;
let firstTurnSnapshot=null,afterPauseSnapshot=null,followupTurnInterrupted=false;
const toolGateCounts={beforePause:createPreFilterToolCounts(),followup:createPreFilterToolCounts()};
let toolGatePhase='beforePause',beforePauseToolGateSnapshot=null,followupToolGateSnapshot=null;
try {
 modelProcess=spawn(llamaPath,['--model',modelPath,'--alias',model,'--host','127.0.0.1','--port','11445','--n-gpu-layers','0','--ctx-size','16384','--threads','4','--parallel','1','--jinja','--reasoning-budget','0','--temp','0','--seed','42','--log-verbosity','4','--log-colors','off'],{stdio:['ignore','pipe','pipe']});
 let modelExit;
 modelProcess.once('error',error=>{modelExit=error.message;});
 modelProcess.once('exit',code=>{modelExit=`exit ${code}`;});
 for(const stream of [modelProcess.stdout,modelProcess.stderr]) {
  const evidenceStream=cpuEvidence.stream();
  stream.setEncoding('utf8');
  let partial='';
  stream.on('data',chunk=>{
   evidenceStream.write(chunk);
   const lines=(partial+chunk).split('\n');partial=lines.pop().slice(-65536);
   for(const line of lines)diagnostics.logLine(line);
  });
  stream.on('end',()=>evidenceStream.end());
 }
 let ready=false;
 for(let i=0;i<120;i++) {
  if(modelExit)throw new Error(`CPU model server failed: ${modelExit}`);
  try{const r=await fetch(new URL('/health',base),{signal:AbortSignal.timeout(500),redirect:'error'});if(r.ok){ready=true;break;}}catch{}
  await new Promise(r=>setTimeout(r,500));
 }
 assert.ok(ready,'CPU model server did not become ready in 60 seconds.');
 stage='model_ready';
 proxy=http.createServer((req,res)=>{
  if(!['/v1/responses','/v1/models'].includes(req.url)){res.writeHead(404);res.end();return;}
  const observation=req.url==='/v1/responses'?diagnostics.request():null;
  const upstream=http.request(new URL(req.url,base),{method:req.method,headers:{'Content-Type':'application/json'}},response=>{
   observation?.status(response.statusCode);res.writeHead(response.statusCode,{'Content-Type':response.headers['content-type']||'application/json'});
   response.setEncoding('utf8');response.on('data',chunk=>observation?.data(chunk));response.on('end',()=>observation?.end());response.pipe(res);
  });
  req.on('data',chunk=>observation?.input(chunk));req.pipe(upstream);
  upstream.on('error',()=>{observation?.error();if(!res.headersSent)res.writeHead(502);res.end();});
  res.on('close',()=>upstream.destroy());
 });
 await new Promise((resolve,reject)=>{proxy.once('error',reject);proxy.listen(0,'127.0.0.1',resolve);});
 const providerBase=`http://127.0.0.1:${proxy.address().port}/v1`;
 await writeFile(path.join(home,'config.toml'),`model = ${JSON.stringify(model)}\nmodel_provider = "local_cpu"\n[model_providers.local_cpu]\nname = "Local CPU test only"\nbase_url = ${JSON.stringify(providerBase)}\nwire_api = "responses"\nrequires_openai_auth = false\n`);
 const address=await server.start();
 const connection={url:`http://127.0.0.1:${address.port}`,token,connectionId:randomBytes(16).toString('hex')};
 gameToolSession=createGameToolSession(connection);
 bridge=new CodexBridge({clientVersion,timeoutMs:30000,onToolCallGate:event=>recordPreFilterToolCall(toolGateCounts[toolGatePhase],event),spawnProcess:(exe,args,options)=>(codexProcess=spawn(exe,args,{...options,env:{PATH:process.env.PATH,HOME:dir,USERPROFILE:dir,TMPDIR:dir,TEMP:dir,TMP:dir,CODEX_HOME:home,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost'}}))});
 let resolveDone,rejectDone;
 const done=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;});
 // A handler is attached before any operation can reject the completion promise.
 done.catch(()=>{});
 bridge.on('event',event=>{
  if(event.type==='tool') {
   const record={name:event.name,arguments:event.arguments}; events.push(record);
   gameToolSession.execute(event).then(result=>{
    record.success=result.success;
    try {const text=result.contentItems?.find(item=>item.type==='inputText')?.text;if(text)record.value=JSON.parse(text);}catch{}
    try {bridge.respond(event.id,result);}catch(error){rejectDone(error);}
   },rejectDone);
  } else if(event.type==='approval') {
   rejectDone(new Error(`Live model requested unexpected approval: ${event.method}`));
  } else if(event.type==='disconnected') rejectDone(new Error(event.message));
  else if(event.type==='notification' && event.method==='thread/goal/updated') goalUpdates.push({threadId:event.params?.threadId,status:event.params?.goal?.status});
  else if(event.type==='notification' && event.method==='thread/goal/cleared') goalCleared=true;
  else if(event.type==='history') historyEvents.push(event);
  else if(event.type==='notification' && event.method==='turn/started') {turnStartedCount++;turnStatus=event.params?.turn?.status ?? 'inProgress';stage='turn_started';}
  else if(event.type==='notification' && event.method==='item/completed' && event.params?.item?.type==='agentMessage') {
   // Only synthetic test assistant output, never reasoning or arbitrary tool output.
   // Model response text is intentionally omitted from CI reports.
  } else if(event.type==='notification' && event.method==='turn/completed') {
   turnStatus=event.params?.turn?.status ?? 'unknown';
   if(event.params?.turn?.status==='failed') rejectDone(new Error(`Model turn failed: ${JSON.stringify(event.params.turn.error)}`));else resolveDone();
  }
 });
 stage='connecting_codex';
 await bridge.start({codexPath,workspacePath:workspace,newGameThread:true});
 stage='native_goal_lifecycle';
 timer=setTimeout(()=>rejectDone(new Error('Local model E2E exceeded its time budget.')),timeoutMs);
 const initialControls=await bridge.readControlState();
 assert.equal(initialControls.goalSupported,true,'the pinned Codex app-server must expose native Goals');
 assert.equal(initialControls.goal,null,'a new game conversation must start without a Goal');
 const design={objectType:'block',position:{x:3,y:1,z:4},size:{x:2,y:2,z:2},color:'#3366cc'};
 const objective=`Propose exactly one block matching this design: ${JSON.stringify(design)}. First call world_state once, then call world_preview once with {objects:[design]}. Show the complete preview and ask the player to approve it. Stop without calling world_apply; only an explicit in-game approval allows Apply.`;
 const completionCriteria='The complete matching set is shown as a local preview and awaits the player approval.';
 const createdGoal=await bridge.createGoal({objective,completionCriteria});
 assert.equal(createdGoal.threadId,initialControls.threadId);
 assert.equal(createdGoal.status,'active');
 assert.ok(createdGoal.objective.includes(`Completion criteria: ${completionCriteria}`));
 assert.equal((await bridge.readControlState()).goal.status,'active');
 await done;
 stage='turn_completed';
 assert.equal(turnStatus,'completed');
 firstTurnSnapshot=snapshotModelTurn({events,turnStatus,turnStartedCount});
 beforePauseToolGateSnapshot=snapshotPreFilterToolCalls(toolGateCounts).beforePause;
 assert.ok(goalUpdates.some(update=>update.threadId===initialControls.threadId&&update.status==='active'),'native Goal updates must be emitted for the active thread');
 toolGatePhase='followup';
 await bridge.pauseGoal();
 const followupTurnId=bridge.turnId;
 if(followupTurnId) {
  await interruptAndWaitForTurn(bridge,followupTurnId);
  followupTurnInterrupted=turnStatus==='interrupted';
 }
 const pausedState=await bridge.readControlState();
 afterPauseSnapshot=snapshotModelTurn({events,turnStatus,turnStartedCount,followupTurnInterrupted});
 followupToolGateSnapshot=snapshotPreFilterToolCalls(toolGateCounts).followup;
 assert.equal(pausedState.goal.status,'paused');
 assert.equal(pausedState.thread.status.type,'idle','pause plus stopping the current turn must leave the conversation idle');
 assert.equal(bridge.turnId,null,'no native turn may remain active before clearing the Goal');
 const threadId=initialControls.threadId, turnCountBeforeResume=turnStartedCount;
 bridge.stop();
 stage='codex_restart_resume_paused_goal';
 await bridge.start({codexPath,workspacePath:workspace,threadId});
 const resumedState=await bridge.readControlState();
 assert.equal(resumedState.thread.id,threadId,'restart must resume the same Codex conversation');
 assert.equal(resumedState.thread.status.type,'idle','resume must not start a hidden turn');
 assert.equal(resumedState.goal.status,'paused','native Goal state must survive app-server restart');
 assert.equal(bridge.turnId,null,'resume must not create a second turn');
 assert.equal(turnStartedCount,turnCountBeforeResume,'resume must not start another turn');
 const restoredHistory=historyEvents.at(-1);
 assert.equal(restoredHistory?.threadId,threadId);
 assert.equal(restoredHistory?.available,true,'saved native conversation history must be restored');
 assert.ok(restoredHistory.messages.length>0,'resumed history must contain prior conversation messages');
 await bridge.clearGoal();
 assert.equal((await bridge.readControlState()).goal,null);
 assert.equal(bridge.turnId,null,'native Goal acceptance must not leave an active follow-up turn after pause and clear');
 assert.ok(['completed','interrupted'].includes(turnStatus),'native Goal acceptance must finish without a hidden follow-up turn');
 assert.ok(goalUpdates.some(update=>update.status==='paused'),'pausing the Goal must emit its native status update');
 assert.equal(goalCleared,true,'clearing the Goal must emit the native cleared notification');
 stage='native_goal_lifecycle_verified';
 const previewRecord=events.find(event=>event.name==='world_preview'&&event.success);
 assert.ok(previewRecord,'The real model must produce a complete preview.');
 const beforeApply=await (await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(5000)})).json();
 assert.equal(beforeApply.objects.length,0,'The first model turn must leave the shared world unchanged.');
 assert.equal(beforeApply.revision,0,'A preview must not advance the world revision.');
 gameToolSession.decide(previewRecord.value.previewId,'apply',initialControls.threadId);
 const followupDone=new Promise((resolve,reject)=>{
  let waitTimer;
  const listener=event=>{
   if(event.type==='disconnected'){cleanup();reject(new Error(event.message));}
   if(event.type==='notification'&&event.method==='turn/completed'){
    cleanup();
    const status=event.params?.turn?.status||'unknown';
    status==='completed'?resolve(status):reject(new Error('Approved Apply turn ended with status '+status));
   }
  };
  const cleanup=()=>{clearTimeout(waitTimer);bridge.off('event',listener);};
  waitTimer=setTimeout(()=>{cleanup();reject(new Error('Timed out waiting for the agent to Apply the approved preview.'));},timeoutMs);
  bridge.on('event',listener);
 });
 stage='player_approved_preview';
 await bridge.send('The player explicitly approved the complete in-game build preview '+previewRecord.value.previewId+'. Call world_apply exactly once with only {previewId: '+JSON.stringify(previewRecord.value.previewId)+'}. Do not add, remove, or alter objects.');
 turnStatus=await followupDone;
 stage='approved_preview_applied';
 let savedWorld;
 try {savedWorld=await readFile(path.join(dir,'world.json'),'utf8');}
 catch(error){if(error.code!=='ENOENT')throw error;}
 assert.ok(savedWorld,'No world state was persisted: the model did not perform a successful game action.');
 const state=JSON.parse(savedWorld);
 assertBuildAcceptance({events,state,design,ownerId:'cpu-test-builder'});
 const worldInspectionIndex=events.findIndex(event=>event.name==='world_state'&&event.success);const previewIndex=events.findIndex(event=>event.name==='world_preview'&&event.success);const applyIndex=events.findIndex(event=>event.name==='world_apply'&&event.success);assert.ok(worldInspectionIndex>=0,'real agent must inspect the world');assert.ok(worldInspectionIndex<previewIndex&&previewIndex<applyIndex,'agent must inspect, propose and only then apply the approved design');
 const observerResponse=await fetch(connection.url+'/state',{headers:{Authorization:'Bearer '+observerToken},signal:AbortSignal.timeout(5000)});
 assert.equal(observerResponse.status,200);
 const observerState=await observerResponse.json();
 assert.equal(observerState.me.id,'other-player');
 assert.deepEqual(observerState.objects,state.objects,'independent player sees the real agent construction');
 assert.equal(cpuEvidence.result().cpuOnly,true,'Positive CPU allocation was not observed, or GPU allocation contradicts CPU-only execution.');
 const evidence={
  status:'passed',
  acceptance:'passed',
  nativeGoalStatus:'verified',
  nativeGoalResumeStatus:'verified',
  model,
  modelDigest,
  cpuOnly:cpuEvidence.result().cpuOnly,
  requestedGpuLayers:0,
  elapsedMs:Date.now()-started,
  turnStatus,
  stage,
  goalTurnTrace:{beforePause:firstTurnSnapshot,afterPause:afterPauseSnapshot,followupTurnInterrupted},
  diagnostics:diagnostics.result(),
  worldRevision:state.revision,
  objectCount:state.objects.length
 };
 console.log(JSON.stringify(evidence,null,2));
 if(process.env.TUS_TEST_REPORT) await writeFile(path.resolve(process.env.TUS_TEST_REPORT),JSON.stringify(evidence,null,2)+'\n');
} catch(error) {
 failure=error;
 const evidence=buildFailureEvidence({
  error,model,modelDigest,cpuEvidence,requestedGpuLayers:0,elapsedMs:Date.now()-started,
  turnStatus,stage,
  goalTurnTrace:{beforePause:firstTurnSnapshot,afterPause:afterPauseSnapshot,followupTurnInterrupted},
  diagnostics,
  toolGateCounts:{
   beforePause:beforePauseToolGateSnapshot??toolGateCounts.beforePause,
   followup:followupToolGateSnapshot??toolGateCounts.followup,
  }
 });
 console.error(JSON.stringify(evidence));
 if(process.env.TUS_TEST_REPORT) await writeFile(path.resolve(process.env.TUS_TEST_REPORT),JSON.stringify(evidence,null,2)+'\n');
}
finally {
 clearTimeout(timer);
 // Wait for child exit before deleting its home; cleanup must not mask test failure.
 let cleanupErrorCount=0;
 async function stopChild(child,stop) {
  if(!child || child.exitCode!==null || child.signalCode!==null)return;
  let closed=false;const ended=new Promise(resolve=>child.once('close',()=>{closed=true;resolve();}));
  stop();
  async function wait(ms){let timer;await Promise.race([ended,new Promise(resolve=>{timer=setTimeout(resolve,ms);})]);clearTimeout(timer);}
  await wait(5000);
  if(!closed){child.kill('SIGKILL');await wait(1000);}
  if(!closed)throw new Error('Child did not close within the cleanup budget.');
 }
 for(const action of [()=>stopChild(codexProcess,()=>bridge?.stop()),()=>stopChild(modelProcess,()=>modelProcess.kill()),()=>gameToolSession?.clear(),()=>server.shutdown(),async()=>{if(proxy){proxy.closeAllConnections();await new Promise(resolve=>proxy.close(resolve));}},()=>rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})]) {
  try{await action();}catch{cleanupErrorCount++;}
 }
 if(cleanupErrorCount){console.error(JSON.stringify({cleanupErrorCount}));if(!failure)failure=new Error('cleanup-failed');}
}
if(failure)process.exitCode=1;
