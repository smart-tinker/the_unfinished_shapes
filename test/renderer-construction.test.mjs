import test from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {rendererHarness} from './support/renderer-harness.mjs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createWorldServer} from '../src/server.mjs';
import {createGameToolSession} from '../src/game-tools.mjs';
import {applyCommand,emptyWorld,activateWorldCapability} from '../src/world.mjs';
import {runInNewContext} from 'node:vm';
import {toolResult} from '../src/codex.mjs';

function prepareProjectRenderer(h,{storage,request,bridge,worldId,ownerId,includeProjects=true}={}) {
 h.context.localStorage=storage||{getItem:()=>null,setItem(){},removeItem(){}};
 h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;
 h.context.settingsGeneration=0;h.context.worldConnectionGeneration=0;h.context.worldState={worldId,catalogVersion:1,me:{id:ownerId}};
 h.context.crypto={randomUUID:()=> '33333333-3333-4333-8333-333333333333'};
 h.context.scene={add(){},remove(){}};h.context.previewLampLights=new Map();
 h.context.objectMesh=object=>({object,userData:object.type==='lamp'?{lampLight:{},lampEmitter:{}}:{},traverse(callback){callback({material:{clone(){return {color:{set(){}},transparent:false,opacity:1,depthWrite:true};}}});}});
 h.context.disposeGroup=()=>{};h.context.updateWorldLighting=()=>{};
 h.context.addMessage=text=>{const card=h.context.document.createElement('article');card.textContent=text;h.element('chat').append(card);return card;};
 if(request)h.context.request=request;if(bridge)h.context.bridge=bridge;
 if(includeProjects)h.load('const personalProjectIdPattern=','const positionKeyCoordinate');
 h.load('function clearAgentBuildPreview(','function buildDesign()');
 return h;
}

test('construction palette exposes stairs, ramps, direction and preview/apply controls',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 for(const kind of ['stairs','ramp'])assert.match(html,new RegExp(`data-kind="${kind}"`));
 assert.match(html,/id="build-direction"/);
 assert.match(html,/id="build-preview"/);
 assert.match(html,/id="build-apply"/);
 assert.match(html,/id="build-cancel"/);
  assert.match(html,/details id="personal-blueprints"/);assert.match(html,/id="personal-blueprint-form"/);assert.match(html,/id="personal-blueprint-resume"/);
  assert.match(html,/id="personal-blueprint-version-select"/);assert.match(html,/id="personal-blueprint-verification"/);
 assert.match(html,/details id="personal-projects" class="activity-panel" open/);
 assert.match(html,/<label for="build-project-criterion">Apply to a personal project criterion \(optional\)<\/label>/);
 assert.match(html,/<select id="build-project-criterion" aria-describedby="build-project-help">/);
 assert.match(readFileSync(new URL('../src/style.css',import.meta.url),'utf8'),/select:focus-visible/);
});

test('block palette includes wall, floor and column size presets',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 for(const preset of ['wall','floor','column'])assert.match(html,new RegExp(`data-preset="${preset}"`));
});

test('every construction palette kind is unique for the packaged client controls',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 const kinds=[...html.matchAll(/data-kind="([^"]+)"/g)].map(match=>match[1]);
 assert.equal(new Set(kinds).size,kinds.length);
 for(const kind of ['wall','floor','column'])assert.ok(kinds.includes(kind));
});

test('personal projects create, restore selection from a server list, and show only confirmed progress',async()=>{
 assert.match(readFileSync(new URL('../src/index.html',import.meta.url),'utf8'),/id="personal-project-resume-apply"/);
 assert.match(readFileSync(new URL('../src/index.html',import.meta.url),'utf8'),/id="personal-project-site-notes-input"/);
 const h=rendererHarness(),stored=new Map(),calls=[];
 const noteText='<b>North ridge</b>\nLeave the shared land unchanged.';
 const project={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Build a sheltered plaza.',criteria:['A player can enter.','A light is installed.'],siteNotes:noteText,status:'active',revision:2,
  operations:[{id:'op-1',fingerprint:'opaque',revision:2,objectIds:['shape-1','lamp-1']}]};
 const storage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)};
 h.context.localStorage=storage;
 h.context.request=async(path,method='GET',body)=>{
  calls.push({path,method,body});
  if(method==='POST')return {...project,revision:0,operations:[]};
  return {projects:[]};
 };
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 h.element('personal-project-goal').value=project.goal;
 h.element('personal-project-criteria').value=project.criteria.join('\n');
 h.element('personal-project-site-notes-input').value=noteText;
 await h.element('personal-project-form').listeners.submit({preventDefault(){}});
 assert.deepEqual(calls.map(({path,method})=>[path,method]),[['/projects','GET'],['/projects','POST']]);
 assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)),{goal:project.goal,criteria:project.criteria,siteNotes:noteText});
 assert.equal(h.element('personal-project-site-notes-input').value,'');
 assert.equal(h.element('personal-project-select').value,project.id);
 const pointer=JSON.parse(stored.values().next().value);
 assert.deepEqual(Object.keys(pointer).sort(),['ownerId','projectId','worldId']);
 assert.doesNotMatch(JSON.stringify(pointer),/sheltered|criteria|North ridge|shared land/i);

 const restarted=rendererHarness();restarted.context.localStorage=storage;
 const legacyProject={...project,id:'22222222-2222-4222-8222-222222222222',goal:'Legacy project.'};delete legacyProject.siteNotes;
 restarted.context.request=async()=>({projects:[project,legacyProject]});
 restarted.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await restarted.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 assert.equal(restarted.element('personal-project-select').value,project.id);
 assert.equal(restarted.element('personal-project-detail').hidden,false);
 assert.equal(restarted.element('personal-project-status').textContent,'active');
 assert.equal(restarted.element('personal-project-goal-display').textContent,project.goal);
 assert.equal(restarted.element('personal-project-site-notes-display').textContent,noteText);
 assert.equal(restarted.element('personal-project-site-notes-display').children.length,0);
 assert.deepEqual(restarted.element('personal-project-criteria-display').children.map(item=>item.textContent),project.criteria);
 assert.match(restarted.element('personal-project-progress').textContent,/1 confirmed Apply operation; 2 shared objects created/);
 assert.match(restarted.element('personal-project-waiting').textContent,/server has not reported a waiting reason/i);
 assert.match(restarted.element('personal-project-progress').textContent,/completion is not reported/i);
 restarted.element('personal-project-select').value=legacyProject.id;restarted.element('personal-project-select').listeners.change();
 assert.equal(restarted.element('personal-project-site-notes-display').textContent,'Not specified.');
});

test('a saved project can be previewed and explicitly started as a native Goal in the current conversation',async()=>{
 const project={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Build a sheltered plaza.',
  criteria:['A player can enter.','A light is installed.'],siteNotes:'<b>Keep the ridge clear</b>\nDo not reserve land.',status:'active',revision:4,
  operations:[{id:'operation-1',objectIds:['shape-1']},{id:'operation-2',objectIds:['lamp-1']}],
  progress:{phase:'waiting',reason:'required_object_missing',criteria:[
   {index:0,status:'verified',stepIds:['step-1'],objectIds:['shape-1'],missingObjectIds:[],reason:null},
   {index:1,status:'waiting',stepIds:['step-2'],objectIds:['lamp-1'],missingObjectIds:['lamp-1'],reason:'required_object_missing'}],
   steps:[
    {stepId:'step-1',criterionIndex:0,objectIds:['shape-1'],missingObjectIds:[],status:'verified',reason:null},
    {stepId:'step-2',criterionIndex:1,objectIds:['lamp-1'],missingObjectIds:['lamp-1'],status:'waiting',reason:'required_object_missing'}]}};
 const h=rendererHarness(),stored=new Map(),requests=[],bridgeCalls=[];let goal=null;
 h.context.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)};
 h.context.settings={threadId:'new-conversation'};h.context.connected=true;h.context.busy=false;
 h.context.agentControlState=null;h.context.agentControlRead=0;h.context.agentControlLoading=false;h.context.agentControlBusy=false;h.context.goalMessageContextId=null;
 h.context.request=async(path,method='GET',body)=>{requests.push({path,method,body});return {projects:[structuredClone(project)]};};
 h.context.bridge={
  readAgentControls:async threadId=>{bridgeCalls.push({method:'read',threadId});return {connected:true,threadId,goalSupported:true,goal,threadStatus:'idle',turnId:null,pendingApprovals:0,models:[]};},
  createAgentGoal:async(threadId,value)=>{bridgeCalls.push({method:'goal',threadId,value});goal={threadId,objective:value.objective.trim()+'\n\nCompletion criteria: '+value.completionCriteria.trim(),status:'active'};return goal;}
 };
 h.load('function populateAgentEfforts(', 'async function refreshAgentControls(');
 h.load('async function refreshAgentControls(', 'async function runGoalAction(');
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 h.element('personal-project-select').value=project.id;h.element('personal-project-select').listeners.change();
 h.element('goal-objective-input').value='Keep this manual draft.';
 h.element('goal-criteria-input').value='Do not replace this criterion.';
 await h.element('personal-project-goal-prepare').listeners.click();
 assert.equal(h.element('personal-project-goal-preview').hidden,false);
 assert.match(h.element('personal-project-goal-target').textContent,/new-conversation/);
 assert.match(h.element('personal-project-goal-objective-preview').textContent,/Build a sheltered plaza/);
 assert.match(h.element('personal-project-goal-objective-preview').textContent,/<b>Keep the ridge clear<\/b>/);
 assert.match(h.element('personal-project-goal-criteria-preview').textContent,/A player can enter\.\n2\. A light is installed\./);
 assert.deepEqual(h.element('personal-project-goal-steps-preview').children.map(item=>item.textContent),[
  'Criterion 1: confirmed; 1 shared object','Criterion 2: waiting; 1 shared object; required object missing'
 ]);
 assert.match(h.element('personal-project-goal-waiting-preview').textContent,/required object from a confirmed group is missing/i);
 assert.equal(h.element('personal-project-goal-start').disabled,true);
 assert.equal(bridgeCalls.some(call=>call.method==='goal'),false,'preparation is read-only');
 assert.equal(h.element('goal-objective-input').value,'Keep this manual draft.');
 assert.equal(h.element('goal-criteria-input').value,'Do not replace this criterion.');
 await h.element('personal-project-goal-cancel').listeners.click();
 assert.equal(h.element('personal-project-goal-preview').hidden,true);
 assert.equal(h.element('personal-project-status').textContent,'active');
 assert.equal(h.element('goal-objective-input').value,'Keep this manual draft.');
 assert.equal(h.element('goal-criteria-input').value,'Do not replace this criterion.');
 await h.element('personal-project-goal-prepare').listeners.click();
 h.element('personal-project-goal-confirm-start').checked=true;h.element('personal-project-goal-confirm-start').listeners.change();
 assert.equal(h.element('personal-project-goal-start').disabled,false);
 const projectReadsBeforeStart=requests.filter(call=>call.path==='/projects').length;
 await h.element('personal-project-goal-start').listeners.click();
 assert.equal(requests.filter(call=>call.path==='/projects').length,projectReadsBeforeStart+1,'Start re-reads the project immediately before creating a Goal');
 const calls=bridgeCalls.filter(call=>call.method==='goal');
 assert.equal(calls.length,1);
 assert.equal(calls[0].threadId,'new-conversation');
 assert.match(calls[0].value.objective,/Project goal:\nBuild a sheltered plaza\./);
 assert.match(calls[0].value.objective,/Do not reserve land\./);
 assert.match(calls[0].value.objective,/Current phase: waiting/);
 assert.match(calls[0].value.objective,/1: verified; 1 confirmed group/);
 assert.match(calls[0].value.completionCriteria,/1\. A player can enter\.\n2\. A light is installed\./);
 assert.equal(bridgeCalls.some(call=>!['read','goal'].includes(call.method)),false);
 assert.equal(requests.every(call=>call.method==='GET'&&call.path==='/projects'),true);
 assert.equal(h.element('personal-project-goal-preview').hidden,true);
 assert.equal(goal.threadId,'new-conversation');
 assert.equal(h.element('personal-project-status').textContent,'active');
 assert.equal(h.element('goal-objective-input').value,'Keep this manual draft.');
 assert.equal(h.element('goal-criteria-input').value,'Do not replace this criterion.');
});

test('a changed live project snapshot blocks Start even when project revision is unchanged',async()=>{
 const initial={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Build a plaza.',
  criteria:['The entry stays open.'],siteNotes:'',status:'active',revision:7,operations:[{id:'operation-1',objectIds:['shape-1']}],
  progress:{phase:'completed',reason:null,criteria:[{index:0,status:'verified',stepIds:['step-1'],objectIds:['shape-1'],missingObjectIds:[],reason:null}],
   steps:[{stepId:'step-1',criterionIndex:0,objectIds:['shape-1'],missingObjectIds:[],status:'verified',reason:null}]}};
 const h=rendererHarness(),stored=new Map(),requests=[],bridgeCalls=[];let current=structuredClone(initial);
 h.context.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)};
 h.context.settings={threadId:'new-conversation'};h.context.connected=true;h.context.busy=false;
 h.context.agentControlState=null;h.context.agentControlRead=0;h.context.agentControlLoading=false;h.context.agentControlBusy=false;h.context.goalMessageContextId=null;
 h.context.request=async(path,method='GET')=>{requests.push({path,method});return {projects:[structuredClone(current)]};};
 h.context.bridge={
  readAgentControls:async threadId=>{bridgeCalls.push({method:'read',threadId});return {connected:true,threadId,goalSupported:true,goal:null,threadStatus:'idle',turnId:null,pendingApprovals:0,models:[]};},
  createAgentGoal:async(threadId,value)=>{bridgeCalls.push({method:'goal',threadId,value});return {threadId,objective:value.objective,status:'active'};}
 };
 h.load('function populateAgentEfforts(', 'async function refreshAgentControls(');
 h.load('async function refreshAgentControls(', 'async function runGoalAction(');
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 h.element('personal-project-select').value=initial.id;h.element('personal-project-select').listeners.change();
 await h.element('personal-project-goal-prepare').listeners.click();
 const displayedSnapshot=JSON.parse(await h.run('personalProjectGoalPreview.snapshot'));
 const displayedText={
  target:h.element('personal-project-goal-target').textContent,
  objective:h.element('personal-project-goal-objective-preview').textContent,
  completionCriteria:h.element('personal-project-goal-criteria-preview').textContent,
  stepText:h.element('personal-project-goal-steps-preview').children.map(item=>item.textContent),
  waitingText:h.element('personal-project-goal-waiting-preview').textContent
 };
 assert.equal(JSON.stringify(displayedSnapshot.visible),JSON.stringify(displayedText));
 assert.match(displayedText.stepText[0],/confirmed/);
 current={...initial,progress:{phase:'waiting',reason:'required_object_missing',
  criteria:[{index:0,status:'waiting',stepIds:['step-1'],objectIds:['shape-1'],missingObjectIds:['shape-1'],reason:'required_object_missing'}],
  steps:[{stepId:'step-1',criterionIndex:0,objectIds:['shape-1'],missingObjectIds:['shape-1'],status:'waiting',reason:'required_object_missing'}]}};
 assert.equal(current.revision,initial.revision);
 h.context.latestProject=structuredClone(current);
 const rechecked=await h.run("personalProjectGoalPreviewFor(latestProject,{ownerId:'alice',worldId:'world-a',generation:worldConnectionGeneration,threadId:'new-conversation'})");
 assert.notEqual(rechecked.snapshot,displayedSnapshot.snapshot,'a live object deletion changes the exact preview snapshot even when revision is unchanged');
 assert.match(rechecked.stepText[0],/waiting/);
 h.element('personal-project-goal-confirm-start').checked=true;h.element('personal-project-goal-confirm-start').listeners.change();
 const projectReadsBeforeStart=requests.filter(call=>call.path==='/projects').length;
 await h.element('personal-project-goal-start').listeners.click();
 assert.equal(requests.filter(call=>call.path==='/projects').length,projectReadsBeforeStart+1);
 assert.equal(bridgeCalls.some(call=>call.method==='goal'),false);
 assert.equal(h.element('personal-project-status').textContent,'active');
 assert.match(h.element('personal-project-waiting').textContent,/required object from a linked group is missing/i);
 assert.notEqual(h.element('personal-project-waiting').textContent,displayedText.waitingText);
 assert.match(h.element('personal-project-goal-message').textContent,/changed|latest snapshot/i);
 assert.equal(requests.every(call=>call.method==='GET'),true);
});

test('cancelled project, switched world or conversation, and an existing Goal cannot be replaced by project preparation',async()=>{
 const project={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Build a plaza.',
  criteria:['The entry stays open.'],siteNotes:'',status:'active',revision:1,operations:[],
  progress:{phase:'designing',reason:null,criteria:[{index:0,status:'pending',stepIds:[],objectIds:[],missingObjectIds:[],reason:null}],steps:[]}};
 const make=()=>{
  const h=rendererHarness(),stored=new Map(),requests=[],bridgeCalls=[];let current=structuredClone(project),goal=null;
  h.context.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)};
  h.context.settings={threadId:'new-conversation'};h.context.connected=true;h.context.busy=false;
  h.context.agentControlState=null;h.context.agentControlRead=0;h.context.agentControlLoading=false;h.context.agentControlBusy=false;h.context.goalMessageContextId=null;
  h.context.request=async(path,method='GET')=>{requests.push({path,method});return {projects:current.ownerId==='alice'&&current.worldId==='world-a'?[structuredClone(current)]:[]};};
  h.context.bridge={
   readAgentControls:async threadId=>{bridgeCalls.push({method:'read',threadId});return {connected:true,threadId,goalSupported:true,goal,threadStatus:'idle',turnId:null,pendingApprovals:0,models:[]};},
   createAgentGoal:async(threadId,value)=>{bridgeCalls.push({method:'goal',threadId,value});return null;}
  };
  h.load('function populateAgentEfforts(', 'async function refreshAgentControls(');
  h.load('async function refreshAgentControls(', 'async function runGoalAction(');
  h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
  return {h,requests,bridgeCalls,setProject:value=>current=value,setGoal:value=>goal=value};
 };
 const cancelled=make();await cancelled.h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 cancelled.h.element('personal-project-select').value=project.id;cancelled.h.element('personal-project-select').listeners.change();
 await cancelled.h.element('personal-project-goal-prepare').listeners.click();
 cancelled.setProject({...project,status:'cancelled',revision:2,progress:{phase:'cancelled',reason:null,criteria:project.progress.criteria,steps:[]}});
 cancelled.h.element('personal-project-goal-confirm-start').checked=true;
 await cancelled.h.element('personal-project-goal-start').listeners.click();
 assert.equal(cancelled.bridgeCalls.some(call=>call.method==='goal'),false);
 assert.equal(cancelled.h.element('personal-project-status').textContent,'cancelled');

 const existing=make();await existing.h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 existing.h.element('personal-project-select').value=project.id;existing.h.element('personal-project-select').listeners.change();
 existing.setGoal({threadId:'new-conversation',objective:'Previous Goal stays.',status:'active'});
 await existing.h.element('personal-project-goal-prepare').listeners.click();
 existing.h.element('personal-project-goal-confirm-start').checked=true;existing.h.element('personal-project-goal-confirm-start').listeners.change();
 assert.equal(existing.h.element('personal-project-goal-start').disabled,true);
 await existing.h.element('personal-project-goal-start').listeners.click();
 assert.equal(existing.bridgeCalls.some(call=>call.method==='goal'),false);
 assert.equal(existing.h.context.agentControlState.goal.objective,'Previous Goal stays.');

 const switched=make();await switched.h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 switched.h.element('personal-project-select').value=project.id;switched.h.element('personal-project-select').listeners.change();
 await switched.h.element('personal-project-goal-prepare').listeners.click();
 switched.h.context.settings.threadId='replacement-thread';switched.h.run('renderPersonalProjects()');
 switched.h.element('personal-project-goal-confirm-start').checked=true;
 await switched.h.element('personal-project-goal-start').listeners.click();
 assert.equal(switched.bridgeCalls.some(call=>call.method==='goal'),false);
 assert.equal(switched.h.element('personal-project-goal-preview').hidden,true);
 assert.match(switched.h.element('personal-project-goal-message').textContent,/changed/i);

 const changedWorld=make();await changedWorld.h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 changedWorld.h.element('personal-project-select').value=project.id;changedWorld.h.element('personal-project-select').listeners.change();
 await changedWorld.h.element('personal-project-goal-prepare').listeners.click();
 await changedWorld.h.run("syncPersonalProjectContext({worldId:'world-b',me:{id:'bob'}})");
 assert.equal(changedWorld.bridgeCalls.some(call=>call.method==='goal'),false);
 assert.equal(changedWorld.h.element('personal-project-detail').hidden,true);
 assert.equal(changedWorld.h.element('personal-project-goal-preview').hidden,true);
 assert.equal(changedWorld.h.element('personal-project-goal-display').textContent,'');
 assert.equal(changedWorld.h.element('personal-project-site-notes-display').textContent,'');
 assert.equal(changedWorld.h.element('personal-project-criteria-display').children.length,0);
 assert.equal(changedWorld.h.element('personal-project-goal-objective-preview').textContent,'');
});

test('project creation rejects too many criteria and site notes before sending',async()=>{
 const h=rendererHarness(),calls=[];
 h.context.localStorage={getItem:()=>null,setItem(){},removeItem(){}};
 h.context.request=async(path,method='GET')=>{calls.push([path,method]);return {projects:[]};};
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 h.element('personal-project-goal').value='A safe goal';
 h.element('personal-project-criteria').value=Array.from({length:33},(_,index)=>'criterion '+index).join('\n');
 await h.element('personal-project-form').listeners.submit({preventDefault(){}});
 assert.deepEqual(calls,[['/projects','GET']]);
 assert.match(h.element('personal-project-message').textContent,/1–32 criteria/);
 h.element('personal-project-criteria').value='one criterion';
 h.element('personal-project-site-notes-input').value='🙂'.repeat(1001);
 await h.element('personal-project-form').listeners.submit({preventDefault(){}});
 assert.deepEqual(calls,[['/projects','GET']]);
 assert.match(h.element('personal-project-message').textContent,/1,000 characters/);
 h.context.projectResponse={id:'33333333-3333-4333-8333-333333333333',ownerId:'alice',worldId:'world-a',goal:'A safe goal',criteria:['criterion'],siteNotes:'\t',status:'active',revision:0,operations:[]};
 assert.equal(h.run("validPersonalProject(projectResponse,'alice','world-a')"),false);
 h.context.projectResponse.siteNotes='one\ntwo';
 assert.equal(h.run("validPersonalProject(projectResponse,'alice','world-a')"),true);
 h.element('personal-project-site-notes-input').value=' \t ';
 await h.element('personal-project-form').listeners.submit({preventDefault(){}});
 assert.deepEqual(calls,[['/projects','GET']]);
});

test('project cancellation uses only the cancel endpoint and does not remove a world build',async()=>{
 const h=rendererHarness(),project={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Keep a plaza.',criteria:['A player can enter.'],status:'active',revision:0,operations:[]};
 h.context.localStorage={getItem:()=>null,setItem(){},removeItem(){}};
 h.context.worldState={objects:[{id:'shape-1',type:'block'}]};
 h.context.requests=[];
 h.context.request=async(path,method='GET',body)=>{
  h.context.requests.push({path,method,body});
  return method==='GET'?{projects:[project]}:{...project,status:'cancelled',revision:1};
 };
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 h.element('personal-project-select').value=project.id;
 h.element('personal-project-select').listeners.change();
 await h.element('personal-project-cancel').listeners.click();
 assert.deepEqual(h.context.requests.map(({path,method})=>[path,method]),[
  ['/projects','GET'],['/projects/'+project.id+'/cancel','POST'],
 ]);
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.requests[1].body)),{});
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.worldState.objects)),[{id:'shape-1',type:'block'}]);
 assert.equal(h.element('personal-project-status').textContent,'cancelled');
 assert.match(h.element('personal-project-message').textContent,/shared builds were kept/i);
 assert.equal(h.element('personal-project-cancel').disabled,true);
});

test('a late personal project list cannot cross an owner or world switch',async()=>{
 const h=rendererHarness(),stored=new Map(),key='tus.personal-project-selection';
 let resolveOld;
 const oldProject={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Alice private goal.',criteria:['Only Alice.'],status:'active',revision:0,operations:[]};
 const newProject={id:'22222222-2222-4222-8222-222222222222',worldId:'world-b',ownerId:'bob',goal:'Bob private goal.',criteria:['Only Bob.'],status:'active',revision:0,operations:[]};
 const oldOperationId='33333333-3333-4333-8333-333333333333',pendingKey='tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent('world-a');
 stored.set(key,JSON.stringify({ownerId:'alice',worldId:'world-a',projectId:oldProject.id}));
 stored.set(pendingKey,JSON.stringify({projectId:oldProject.id,operationId:oldOperationId,criterionIndex:0,body:{operationId:oldOperationId,worldId:'world-a',catalogVersion:1,criterionIndex:0,
  actions:[{capabilityId:'block',action:'build',input:{}}]}}));
 h.context.localStorage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)};
 let reads=0;
 h.context.request=async()=>{
  if(reads++===0)return new Promise(resolve=>{resolveOld=resolve;});
  return {projects:[newProject]};
 };
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 const oldRead=h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 await h.run("syncPersonalProjectContext({worldId:'world-b',me:{id:'bob'}})");
 resolveOld({projects:[oldProject]});await oldRead;
 assert.doesNotMatch(h.text(),/Alice private goal|Only Alice/);
 assert.match(h.text(),/Bob private goal/);
 assert.equal(stored.has(key),false,'the old selection pointer is removed on owner/world change');
 assert.equal(stored.has(pendingKey),true,'switching owner/world preserves the old context pending operation for isolated reconciliation');
});

test('project errors expose fixed status copy, not server response text',async()=>{
 const h=rendererHarness();
 h.context.localStorage={getItem:()=>null,setItem(){},removeItem(){}};
 h.context.request=async(path,method='GET')=>{
  if(method==='POST')throw new Error('private server detail sentinel');
  return {projects:[]};
 };
 h.load('const personalProjectIdPattern=', 'const positionKeyCoordinate');
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 h.element('personal-project-goal').value='A safe goal';
 h.element('personal-project-criteria').value='One criterion';
 await h.element('personal-project-form').listeners.submit({preventDefault(){}});
 assert.match(h.element('personal-project-message').textContent,/could not be confirmed/i);
 assert.doesNotMatch(h.text(),/private server detail sentinel/);
});

test('personal lamp steps wait in their own world, preview locally and recover once through IPC after restart',{timeout:15000},async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'shapes-step-'));
 const users={'test-alice-token':{id:'alice',role:'builder'},'test-admin-token':{id:'admin',role:'admin'},'test-viewer-token':{id:'viewer',role:'viewer'}};
 const servers=new Map(),calls=[],values=new Map(),applyBodies=[];
 t.after(async()=>{for(const server of servers.values())if(server.listening)await server.shutdown();await rm(dir,{recursive:true,force:true});});
 async function start(name){
  const server=await createWorldServer({dataPath:path.join(dir,name+'.json'),users,port:0});
  await server.start();servers.set(name,server);return 'http://127.0.0.1:'+server.address().port;
 }
 let a=await start('a'),b=await start('b'),handler,dropSave=true,dropApply=true,delayPreview;
 let releaseReply,markApplied;
 const replyGate=new Promise(resolve=>{releaseReply=resolve;}),applied=new Promise(resolve=>{markApplied=resolve;});
 const main=readFileSync(new URL('../src/main.mjs',import.meta.url),'utf8');
 runInNewContext(main.slice(main.indexOf("  handle('world:request', async("),main.indexOf("  handle('codex:disconnect'")),{
  handle:(_,fn)=>{handler=fn;},serverUrl:url=>url,AbortSignal,
  fetch:(url,init)=>{
   if(url.endsWith('/apply'))applyBodies.push(init.body);
   return fetch(url,init);
  },
 });
 const send=(serverUrl,path,method='GET',body,token='test-alice-token')=>handler({serverUrl,token,path,method,body});
 const request=async(path,method='GET',body)=>{
  calls.push({path,method,body});
  const result=await send(a,path,method,body);
  if(path.endsWith('/steps')&&dropSave){dropSave=false;throw new Error('save reply lost');}
  if(path.endsWith('/apply')&&dropApply){dropApply=false;markApplied();await replyGate;throw new Error('apply reply lost');}
  if(path.endsWith('/preview')&&delayPreview)await delayPreview();
  return result;
 };
 const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
 const project=await send(a,'/projects','POST',{goal:'Light the gate',criteria:['Gate','Lamp']});
 const root='/projects/'+project.id,read=async()=> (await send(a,'/projects')).projects[0];
 const session=createGameToolSession({url:a,token:'test-alice-token'}),decisions=[];
 const bridge={decideBuildPreview:(...args)=>{decisions.push(args);return session.decide(...args);}};
 const sync=async(h,state)=>{h.context.worldState=state;await h.run('syncPersonalProjectContext(worldState)');};
 async function client(){
  const h=prepareProjectRenderer(rendererHarness(),{storage,request,bridge,worldId:project.worldId,ownerId:'alice'});
  Object.assign(h.context,{buildPreview:null,editing:false,selectedPreset:'lamp',SHAPE_TYPES:['stairs','ramp'],feedback(){},crypto:{randomUUID}});
  h.context.document.querySelectorAll=()=>[];
  h.load('function lampBuildActionInstalled(','function lampBuildAccessKey(');
  h.load('function clearBuildPreview()','function clearAgentBuildPreview(');
  h.load('function buildDesign()','function pointerRay(');
  h.load("for (const button of document.querySelectorAll('[data-kind]'))","$('remove').addEventListener('click'");
  await sync(h,await send(a,'/state'));
  return h;
 }
 const activate=async url=>{
  const {worldId,catalogVersion}=await send(url,'/catalog');
  const result=await send(url,'/capabilities/activate','POST',{operationId:randomUUID(),worldId,catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1},'test-admin-token');
  assert.ok(result.activation);
 };
 let h=await client();
 const click=id=>h.element(id).listeners.click();
 const select=()=>{h.element('personal-project-select').value=project.id;h.element('personal-project-select').listeners.change();};
 select();
 h.element('build-x').value='6';h.element('build-z').value='4';
 h.element('build-form').listeners.submit({preventDefault(){}});
 h.element('build-project-criterion').value='criterion:1';h.element('build-project-criterion').listeners.change();
 assert.equal(h.element('build-save-step').disabled,false);
 await click('build-save-step');
 assert.equal(h.element('project-lamp-retry').hidden,false);
 await click('project-lamp-retry');
 const saves=calls.filter(c=>c.path.endsWith('/steps'));
 assert.equal(saves.length,2);assert.deepEqual(saves[0].body,saves[1].body);
 const waiting=await read(),step=waiting.steps[0];
 assert.equal(waiting.steps.length,1);assert.equal(step.status,'waiting');assert.equal(step.criterionIndex,1);
 assert.match(h.element('project-lamp-status').textContent,/waiting for a world admin/i);
 assert.equal((await send(a,'/state')).objects.length,0);
 for(const token of ['test-admin-token','test-viewer-token']){
  assert.equal((await send(a,'/projects','GET',undefined,token)).projects.length,0);
  assert.equal((await send(a,root+'/steps','POST',saves[0].body,token)).stepRefused,true);
 }
 await activate(b);await click('personal-project-refresh');
 assert.equal(h.element('project-lamp-preview').disabled,true);
 await click('project-lamp-preview');assert.equal(calls.some(c=>c.path.endsWith('/preview')),false);
 const lamp={objectType:'lamp',position:{x:9,y:1,z:2},size:{x:1,y:2,z:1},color:'#aabbcc'};
 for(const objects of [[lamp,lamp],[lamp]]){
  const tool=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects}});
  h.context.proposal=JSON.parse(tool.contentItems[0].text);
  assert.equal(h.run("showAgentBuildPreview(proposal,'thread-1')"),true);
  const preview=h.context.agentBuildPreview;
  if(objects.length===2){assert.equal(preview.saveButton,undefined);continue;}
  preview.projectApplySelect.value='criterion:0';preview.projectApplySelect.listeners.change();
  assert.equal(preview.saveButton.disabled,false);await preview.saveButton.listeners.click();
  assert.deepEqual(decisions,[[h.context.proposal.previewId,'cancel','thread-1']]);
 }
 assert.equal((await read()).steps.length,2);
 assert.equal((await read()).steps[1].input.position.x,9);
 await activate(a);const active=await send(a,'/state');await sync(h,active);
 assert.equal(active.objects.length,0);assert.equal(h.element('project-lamp-preview').disabled,false);
 h.element('project-lamp-step').value=step.stepId;h.element('project-lamp-step').listeners.change();
 await click('project-lamp-preview');
 assert.equal(h.run('lampStepPreview.mesh.object.position.x'),6);
 assert.equal(h.context.previewLampLights.size,1);
 await click('project-lamp-cancel');await click('project-lamp-apply');
 assert.equal(h.context.previewLampLights.size,0);
 assert.equal((await read()).operations.length,0);
 let release,started;
 const entered=new Promise(resolve=>{started=resolve;});
 delayPreview=()=>new Promise(resolve=>{release=resolve;started();});
 const late=click('project-lamp-preview');await entered;
 await sync(h,await send(b,'/state'));release();await late;delayPreview=null;
 assert.equal(h.run('lampStepPreview'),null);assert.equal(h.element('project-lamp-apply').hidden,true);
 await sync(h,active);select();await click('project-lamp-preview');
 await sync(h,{...active,catalogVersion:active.catalogVersion+1});await click('project-lamp-apply');
 assert.equal(h.run('lampStepPreview'),null);
 await sync(h,active);await click('project-lamp-preview');
 await sync(h,{...active,me:{id:'viewer',role:'viewer'}});await click('project-lamp-apply');
 assert.equal(h.run('lampStepPreview'),null);
 await sync(h,active);select();
 assert.equal((await read()).operations.length,0);
 await click('project-lamp-preview');
 assert.equal(h.element('project-lamp-apply').hidden,false);
 // B waits for IPC while the already previewed lamp A reaches the server.
 const block={...lamp,objectType:'block'};
 const proposal=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:[block]}});
 assert.equal(proposal.success,true);
 h.context.proposal=JSON.parse(proposal.contentItems[0].text);
 assert.equal(h.run("showAgentBuildPreview(proposal,'thread-1')"),true);
 let releaseDecision;
 const decisionGate=new Promise(resolve=>{releaseDecision=resolve;});
 bridge.decideBuildPreview=async(...args)=>{decisions.push(args);await decisionGate;return session.decide(...args);};
 const other=h.context.agentBuildPreview;
 other.projectApplySelect.value='criterion:0';other.projectApplySelect.listeners.change();
 assert.equal(other.applyButton.disabled,false);
 const applyingB=other.applyButton.listeners.click();
 assert.deepEqual(decisions.at(-1),[h.context.proposal.previewId,'cancel','thread-1']);
 assert.equal(h.element('project-lamp-apply').hidden,false);
 const applyingA=Promise.all([click('project-lamp-apply'),click('project-lamp-apply')]);
 await applied;
 const original=h.run('readPendingPersonalProjectApply()');
 assert.equal(original.body.stepId,step.stepId);
 assert.equal(applyBodies[0],JSON.stringify(original.body));
 releaseDecision();await applyingB;
 assert.equal(JSON.stringify(h.run('readPendingPersonalProjectApply()')),JSON.stringify(original),'late B must not overwrite A');
 releaseReply();await applyingA;
 const posts=()=>calls.filter(c=>c.path.endsWith('/apply'));
 assert.equal(posts().length,1);assert.equal(posts()[0].body.stepId,step.stepId);
 assert.match(h.element('personal-project-message').textContent,/unknown/i);
 const pending=h.run('readPendingPersonalProjectApply()');
 assert.equal(pending.operationId,posts()[0].body.operationId);
 await servers.get('a').shutdown();a=await start('a');
 // The first client still has its last ready snapshot. Only an explicit Resume may replay it.
 dropApply=true;
 await click('personal-project-resume-apply');
 assert.equal(posts().length,2);assert.deepEqual(applyBodies,[JSON.stringify(pending.body),JSON.stringify(pending.body)]);
 h=await client();
 assert.equal(h.run('readPendingPersonalProjectApply()'),null);assert.equal(posts().length,2);
 const saved=await read(),world=await send(a,'/state','GET',undefined,'test-admin-token');
 assert.equal(saved.operations.length,1);assert.equal(saved.steps[0].status,'applied');
 assert.equal(saved.operations[0].stepId,step.stepId);assert.equal(saved.operations[0].criterionIndex,1);
 assert.equal(world.objects.length,1);assert.equal(world.objects[0].type,'lamp');
 assert.equal(world.objects[0].id,saved.operations[0].objectIds[0]);assert.equal((await send(b,'/state')).objects.length,0);
 assert.equal(calls.some(c=>['/command','/action','/preview'].includes(c.path)),false);
 h.element('project-lamp-step').value=saved.steps[1].stepId;h.element('project-lamp-step').listeners.change();
 await click('project-lamp-preview');await click('personal-project-cancel');await click('project-lamp-apply');
 assert.equal((await read()).status,'cancelled');assert.equal(posts().length,2);
});

test('manual project Apply reconciles a lost response on cancellation and allows later ordinary building',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'shapes-manual-project-')),token='test-only-alice-token';
 let app;t.after(async()=>{if(app?.listening)await app.shutdown();await rm(directory,{recursive:true,force:true});});
 app=await createWorldServer({dataPath:path.join(directory,'world.json'),users:{[token]:{id:'alice',role:'builder'}},port:0});await app.start();
 const url='http://127.0.0.1:'+app.address().port,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 const api=async(path,method='GET',body)=>{
  const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined});
  return {status:response.status,value:await response.json()};
 };
 const state=(await api('/state')).value,created=await api('/projects','POST',{goal:'Build a sheltered plaza.',criteria:['A light is installed.','A complete group is installed.']});
 assert.equal(created.status,200);const project=created.value,values=new Map([
  ['tus.personal-project-selection',JSON.stringify({ownerId:'alice',worldId:state.worldId,projectId:project.id})],
 ]);
 const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
 let applyPosts=0,loseResponse=true;const requests=[];
 const request=async(path,method='GET',body)=>{
  requests.push({path,method,body});
  const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined}),value=await response.json();
  assert.equal(response.ok,true);
  if(method==='POST'&&path.endsWith('/apply')){applyPosts++;if(loseResponse){loseResponse=false;throw new Error('synthetic lost response');}}
  return value;
 };
 const h=prepareProjectRenderer(rendererHarness(),{storage,request,worldId:state.worldId,ownerId:'alice'});
 h.context.worldState=state;h.context.buildPreview=null;h.context.editing=false;h.context.selectedPreset='block';
 h.context.document.querySelectorAll=()=>[];h.context.feedback=()=>{};h.context.commands=[];
 h.context.command=async body=>{h.context.commands.push(body);return {object:{id:'unexpected',...body}};};
 h.load('function clearBuildPreview()','function clearAgentBuildPreview(');
 h.load('function buildDesign()','function pointerRay(');
 h.load("for (const button of document.querySelectorAll('[data-kind]'))","$('remove').addEventListener('click'");
 await h.run("syncPersonalProjectContext({worldId:"+JSON.stringify(state.worldId)+",me:{id:'alice'}})");
 h.element('build-x').value='6';h.element('build-z').value='4';
 await h.element('build-form').listeners.submit({preventDefault(){}});
 assert.equal(requests.filter(item=>item.method==='POST').length,0,'showing the local preview sends no write');
 assert.deepEqual(h.element('build-project-criterion').children.map(option=>option.value),['','criterion:0','criterion:1']);
 h.element('build-project-criterion').value='criterion:1';h.element('build-project-criterion').listeners.change();
 assert.equal(h.element('build-apply').textContent,'Apply to selected criterion');
 await h.element('build-apply').listeners.click();
 assert.equal(applyPosts,1,'the explicit project Apply sends once');
 assert.equal(h.context.commands.length,0,'project Apply does not also send a world command');
 assert.equal(values.has('tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(state.worldId)),true,'the shared recovery marker is saved before Apply');
 await h.element('build-form').listeners.submit({preventDefault(){}});
 assert.equal(h.element('build-apply').disabled,true,'an unresolved project Apply also blocks a new ordinary write');
 await h.element('build-apply').listeners.click();
 assert.equal(applyPosts,1,'the same pending project cannot be duplicated through ordinary Apply');
 await h.element('personal-project-cancel').listeners.click();
 assert.equal(values.has('tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(state.worldId)),false,'the authoritative cancellation reconciles the one pending operation');
 assert.equal(h.element('personal-project-status').textContent,'cancelled');
 assert.match(h.element('personal-project-message').textContent,/previously submitted project Apply is confirmed/i);
 h.element('build-project-criterion').value='';h.element('build-project-criterion').listeners.change();
 assert.equal(h.element('build-apply').textContent,'Apply to world','the cancelled criterion is no longer a build target');
 assert.equal(h.element('build-apply').disabled,false,'the same local preview can proceed as an ordinary build after cancellation');
 await h.element('build-apply').listeners.click();
 assert.equal(h.context.commands.length,1,'clearing only the project pending record allows a later ordinary build');
 assert.equal(applyPosts,1,'cancellation and later building do not replay the project Apply');
 const persisted=(await api('/projects')).value.projects[0],linked=persisted.operations.find(operation=>operation.criterionIndex===1);
 assert.ok(linked,'the world server saved the selected criterion');
 assert.equal(linked.objectIds.length,1,'the manual preview is recorded as one approved action');
 assert.equal((await api('/state')).value.objects.length,1,'one shared object was built');
 const postsBeforeRestart=applyPosts,restartedRequests=[];
 const restarted=prepareProjectRenderer(rendererHarness(),{storage,worldId:state.worldId,ownerId:'alice',request:async(path,method='GET',body)=>{
  restartedRequests.push({path,method,body});
  const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined});assert.equal(response.ok,true);return response.json();
 }});
 restarted.context.worldState=state;
 await restarted.run("syncPersonalProjectContext({worldId:"+JSON.stringify(state.worldId)+",me:{id:'alice'}})");
 assert.equal(applyPosts,postsBeforeRestart,'restart does not replay a project write');
 assert.equal(restartedRequests.filter(item=>item.method==='POST').length,0,'project recovery is read-only');
 assert.equal(values.has('tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(state.worldId)),false,'cancellation reconciliation leaves no pending marker after reload');
 assert.equal(restarted.element('personal-project-select').value,project.id);
 await app.shutdown();app=null;
});

test('a world switch clears a manual project preview before it can be applied',async()=>{
 const project={id:'11111111-1111-4111-8111-111111111111',worldId:'world-a',ownerId:'alice',goal:'Build a plaza.',criteria:['A light is installed.'],status:'active',revision:1,operations:[]};
 const requests=[],values=new Map([['tus.personal-project-selection',JSON.stringify({ownerId:'alice',worldId:'world-a',projectId:project.id})]]),storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
 const h=prepareProjectRenderer(rendererHarness(),{storage,ownerId:'alice',worldId:'world-a',request:async(path,method='GET',body)=>{
  requests.push({path,method,body});return path==='/projects'?{projects:requests.filter(item=>item.path==='/projects').length===1?[project]:[]}:{};
 }});
 h.context.document.querySelectorAll=()=>[];h.context.buildPreview=null;h.context.editing=false;h.context.selectedPreset='block';h.context.feedback=()=>{};
 h.context.command=async()=>{throw new Error('unlinked Apply must not occur in this test');};
 h.load('function clearBuildPreview()','function clearAgentBuildPreview(');
 h.load('function buildDesign()','function pointerRay(');
 h.load("for (const button of document.querySelectorAll('[data-kind]'))","$('remove').addEventListener('click'");
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 assert.equal(requests.filter(item=>item.path==='/projects').length,1,'the original world projects are read before Preview');
 await h.element('build-form').listeners.submit({preventDefault(){}});
 assert.deepEqual(h.element('build-project-criterion').children.map(option=>option.value),['','criterion:0']);
 h.context.worldConnectionGeneration=1;
 await h.run("syncPersonalProjectContext({worldId:'world-b',me:{id:'alice'}})");
 assert.equal(requests.filter(item=>item.path==='/projects').length,2,'projects are read again after switching worlds');
 assert.equal(h.context.buildPreview,null,'the stale local preview is discarded on a world switch');
 assert.equal(h.element('build-project-target').hidden,true);
 await h.element('build-apply').listeners.click();
 assert.equal(requests.filter(item=>item.method==='POST').length,0,'no Apply is sent from the old world preview');
});

test('build preview stays local until Apply and Cancel never sends a command',async()=>{
 class Shape { constructor(){this.points=[];} moveTo(x,y){this.points.push([x,y]);} lineTo(x,y){this.points.push([x,y]);} closePath(){} }
 class ExtrudeGeometry { constructor(shape,options){this.shape=shape;this.options=options;} translate(){return this;} }
 class BoxGeometry { constructor(...dimensions){this.dimensions=dimensions;} }
 class Group {
  constructor(){this.children=[];this.userData={};this.position={set(){}};this.rotation={y:0};}
  add(child){this.children.push(child);}
  traverse(callback){callback(this);for(const child of this.children)callback(child);}
 }
 class Material {
  constructor(options){this.color={value:options.color,set(value){this.value=value;}};this.roughness=options.roughness;}
  clone(){return new Material({color:this.color.value,roughness:this.roughness});}
 }
 class Mesh {
  constructor(geometry,material){this.geometry=geometry;this.material=material;this.userData={};this.position={set(){}};}
 }
 const h=rendererHarness(),commands=[],added=[],removed=[];
 h.context.THREE={Shape,ExtrudeGeometry,BoxGeometry,Group,Mesh,MeshStandardMaterial:Material};
 h.context.SHAPE_DEFAULT_SIZES={stairs:{x:8,y:2,z:4},ramp:{x:4,y:2,z:8}};
 h.context.document.querySelectorAll=()=>[];
 h.context.scene={add(mesh){added.push(mesh);},remove(mesh){removed.push(mesh);}};
 h.context.selectedKind='stairs';h.context.selectedPreset='stairs';h.context.buildPreview=null;
 h.context.settingsGeneration=0;h.context.editing=false;h.context.disposeGroup=()=>{};h.context.feedback=()=>{};
 h.context.command=async body=>{commands.push(structuredClone(body));return {object:{id:'server-shape',...body}};};
 h.load('function objectMesh(object)','function pointerRay(');
 h.load('function clearBuildPreview()','function clearMovePreview()');
 h.load("for (const button of document.querySelectorAll('[data-kind]'))","$('remove').addEventListener('click'");
 h.element('build-x').value='4';h.element('build-z').value='6';h.element('build-direction').value='east';
 await h.element('build-form').listeners.submit({preventDefault(){}});
 assert.equal(commands.length,0,'preview must not mutate the server');
 assert.equal(h.element('build-project-criterion').value,'','ordinary construction remains the default');
 assert.deepEqual(h.element('build-project-criterion').children.map(option=>option.value),['']);
 assert.equal(h.element('build-apply').textContent,'Apply to world');
 assert.equal(added.length,1,'preview geometry should appear locally');
 await h.element('build-apply').listeners.click();
 assert.equal(commands.length,1,'Apply sends one build command');
 assert.equal(commands[0].objectType,'stairs');assert.equal(commands[0].direction,'east');
 h.element('build-form').listeners.submit({preventDefault(){}});
 h.element('build-cancel').listeners.click();
 assert.equal(commands.length,1,'Cancel must stay local');
 assert.equal(removed.length,2,'Apply and Cancel each remove their preview');
});

test('a lost build response can still persist after local Cancel without false certainty',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'shapes-renderer-build-'));
 const token='test-only-alice-token';
 let app;
 t.after(async()=>{if(app?.listening)await app.shutdown();await rm(directory,{recursive:true,force:true});});
 app=await createWorldServer({dataPath:path.join(directory,'world.json'),users:{[token]:{id:'alice',role:'builder'}},port:0});
 await app.start();
 const url='http://127.0.0.1:'+app.address().port;
 const posts=[],messages=[];let released=0;
 const transport={
  async request(request){
   assert.equal(request.path,'/command');assert.equal(request.method,'POST');
   posts.push({path:request.path,method:request.method,body:structuredClone(request.body)});
   throw new Error('Connection lost before the response.');
  },
  async release(){
   assert.equal(released,0,'the held command can be released only once');released++;
   const pending=posts[0];
   const response=await fetch(url+pending.path,{method:pending.method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(pending.body)});
   assert.equal(response.status,200);await response.arrayBuffer();
  },
 };
 const h=rendererHarness(),added=[],removed=[];
 class Shape {constructor(){this.points=[];}moveTo(x,y){this.points.push([x,y]);}lineTo(x,y){this.points.push([x,y]);}closePath(){}}
 class ExtrudeGeometry {constructor(shape,options){this.shape=shape;this.options=options;}translate(){return this;}}
 class BoxGeometry {constructor(...dimensions){this.dimensions=dimensions;}}
 class Group {constructor(){this.children=[];this.userData={};this.position={set(){}};this.rotation={y:0};}add(child){this.children.push(child);}traverse(callback){callback(this);for(const child of this.children)callback(child);}}
 class Material {constructor(options){this.color={value:options.color,set(value){this.value=value;}};this.roughness=options.roughness;}clone(){return new Material({color:this.color.value,roughness:this.roughness});}}
 class Mesh {constructor(geometry,material){this.geometry=geometry;this.material=material;this.userData={};this.position={set(){}};}}
 h.context.THREE={Shape,ExtrudeGeometry,BoxGeometry,Group,Mesh,MeshStandardMaterial:Material};
 h.context.SHAPE_DEFAULT_SIZES={stairs:{x:8,y:2,z:4},ramp:{x:4,y:2,z:8}};
 h.context.document.querySelectorAll=()=>[];
 h.context.scene={add(mesh){added.push(mesh);},remove(mesh){removed.push(mesh);}};
 h.context.selectedKind='stairs';h.context.selectedPreset='stairs';h.context.buildPreview=null;
 h.context.settings={serverUrl:url,token};h.context.bridge=transport;h.context.settingsGeneration=0;h.context.editing=false;
 h.context.disposeGroup=()=>{};h.context.updateWorldLighting=()=>{};h.context.feedback=(message,error=false)=>messages.push({message,error});
 h.load("function request(path, method = 'GET', body)","function avatar(");
 h.load('async function command(body)','async function applyInteractiveAction(');
 h.load('function objectMesh(object)','function pointerRay(');
 h.load('function clearBuildPreview()','function clearMovePreview()');
 h.load("for (const button of document.querySelectorAll('[data-kind]'))","$('remove').addEventListener('click'");
 h.element('build-x').value='4';h.element('build-z').value='6';h.element('build-direction').value='east';
 const readState=async()=>{const response=await fetch(url+'/state',{headers:{Authorization:'Bearer '+token}});assert.equal(response.status,200);return response.json();};
 h.element('build-form').listeners.submit({preventDefault(){}});
 assert.equal(posts.length,0,'preview creation sends no command');
 h.element('build-cancel').listeners.click();
 assert.equal(posts.length,0,'Cancel before Apply sends no command');
 assert.match(messages.at(-1).message,/shared world was not changed/);
 h.element('build-form').listeners.submit({preventDefault(){}});
 assert.equal(posts.length,0);
 await h.element('build-apply').listeners.click();
 assert.equal(posts.length,1,'Apply sends exactly one command to the transport');
 assert.equal(h.context.buildPreview.attempted,true);
 await h.element('build-apply').listeners.click();
 assert.equal(posts.length,1,'the same attempted preview cannot be retried');
 h.element('build-cancel').listeners.click();
 assert.equal(posts.length,1,'Cancel does not retry the held build');
 assert.equal(h.context.buildPreview,null,'Cancel clears only the local preview');
 assert.equal(messages.at(-1).message,'Only the local preview was cleared. The build may have been saved. Check the shared world before trying again.');
 assert.equal(messages.at(-1).error,true);
 const beforeRelease=await readState();
 assert.equal(beforeRelease.revision,0);assert.equal(beforeRelease.objects.length,0);
 assert.equal(posts[0].body.type,'build');
 await transport.release();
 assert.equal(released,1);
 assert.equal(posts.length,1,'releasing the held command does not create a second renderer POST');
 const afterRelease=await readState();
 assert.equal(afterRelease.revision,1);assert.equal(afterRelease.objects.length,1);
 assert.equal(afterRelease.objects[0].type,'stairs');assert.equal(afterRelease.objects[0].ownerId,'alice');
});


test('canceling an agent preview clears only local ghosts and never calls Apply',async()=>{
 const h=rendererHarness(),removed=[],decisions=[],commands=[];
 h.context.agentBuildPreview=null;h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;
 h.context.scene={add(){},remove(mesh){removed.push(mesh);}};
 h.context.objectMesh=object=>({object,traverse(callback){callback({material:{clone(){return {color:{set(){}},transparent:false,opacity:1,depthWrite:true};}}});}});
 h.context.disposeGroup=()=>{};h.context.feedback=()=>{};h.context.updateChatControls=()=>{};h.context.startActivity=()=>{};
 h.context.command=async(...args)=>commands.push(args);
 h.context.bridge={decideBuildPreview:async(...args)=>decisions.push(args)};
 h.load('function addMessage(text, kind =', 'function updateChatControls()');
 h.load('function clearAgentBuildPreview(', 'function buildDesign()');
 h.run("showAgentBuildPreview({previewId:'preview-2',objects:[{objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}]})");
 const card=h.element('chat').children[0],cancel=card.children.find(node=>/cancel/i.test(node.textContent));
 await cancel.listeners.click();
 assert.deepEqual(decisions,[['preview-2','cancel','thread-1']]);
 assert.equal(removed.length,1);
 assert.equal(commands.length,0);
 assert.equal(h.context.agentBuildPreview,null);
});

test('project-linked Apply records the full selected group and restores a lost response without another POST',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'shapes-project-apply-')),token='test-only-alice-token';
 let app;t.after(async()=>{if(app?.listening)await app.shutdown();await rm(directory,{recursive:true,force:true});});
 app=await createWorldServer({dataPath:path.join(directory,'world.json'),users:{[token]:{id:'alice',role:'builder'}},port:0});await app.start();
 const url='http://127.0.0.1:'+app.address().port,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 const api=async(path,method='GET',body)=>{const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined});return {status:response.status,value:await response.json()};};
 const state=(await api('/state')).value,created=await api('/projects','POST',{goal:'Build a sheltered plaza.',criteria:['A player can enter.','A complete group is installed.']});
 assert.equal(created.status,200);const project=created.value;
 const legacy={operationId:'11111111-1111-4111-8111-111111111111',worldId:state.worldId,catalogVersion:state.catalogVersion,actions:[{capabilityId:'block',action:'build',input:{position:{x:-8,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}}]};
 assert.equal((await api('/projects/'+project.id+'/apply','POST',legacy)).status,200);
 const storageValues=new Map([['tus.personal-project-selection',JSON.stringify({ownerId:'alice',worldId:state.worldId,projectId:project.id})]]);
 const storage={getItem:key=>storageValues.get(key)??null,setItem:(key,value)=>storageValues.set(key,value),removeItem:key=>storageValues.delete(key)};
 let applyPosts=0,loseNextResponse=true;
 const request=async(path,method='GET',body)=>{
  const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined}),value=await response.json();
  assert.equal(response.ok,true);
  if(method==='POST'&&path.endsWith('/apply')){applyPosts++;if(loseNextResponse){loseNextResponse=false;throw new Error('synthetic lost response');}}
  return value;
 };
 const session=createGameToolSession({url,token}),decisions=[];
 const h=prepareProjectRenderer(rendererHarness(),{storage,request,bridge:{decideBuildPreview:(...args)=>{decisions.push(args);return session.decide(...args);}},worldId:state.worldId,ownerId:'alice'});
 await h.run("syncPersonalProjectContext({worldId:"+JSON.stringify(state.worldId)+",me:{id:'alice'}})");
 const designs=[
  {objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#654321'},
  {objectType:'stairs',direction:'east',position:{x:6,y:1,z:0},size:{x:8,y:2,z:4},color:'#abcdef'},
 ];
 const tool=await session.execute({name:'world_preview',threadId:'thread-1',arguments:{objects:designs}});
 assert.equal(tool.success,true);
 const value=JSON.parse(tool.contentItems[0].text);h.context.previewValue=value;
 assert.equal(h.run("showAgentBuildPreview(previewValue,'thread-1')"),true);
 const card=h.element('chat').children.at(-1),target=card.children.find(node=>node.tagName==='SELECT');
 assert.ok(target);assert.equal(target.value,'');
 const apply=card.children.find(node=>node.tagName==='BUTTON'&&node.textContent==='Choose an Apply target');
 assert.equal(apply.disabled,true);
 target.value='criterion:1';target.listeners.change();
 const applySelected=card.children.find(node=>node.tagName==='BUTTON'&&node.textContent==='Apply complete group to criterion');
 assert.equal(applySelected.disabled,false);
 await applySelected.listeners.click();
 assert.deepEqual(decisions,[[value.previewId,'cancel','thread-1']],'project Apply clears the old world_apply approval instead of approving it');
 assert.equal(applyPosts,1,'the initial project request is sent once');
 const pendingKey='tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(state.worldId);
 const pending=JSON.parse(storageValues.get(pendingKey));
 assert.equal(pending.criterionIndex,1);assert.equal(pending.body.actions.length,2);
 assert.doesNotMatch(storageValues.get(pendingKey),/test-only-alice-token|sheltered plaza|A player can enter/);
 const oldApply=await session.execute({name:'world_apply',threadId:'thread-1',arguments:{previewId:value.previewId}});
 assert.equal(oldApply.success,false,'the old world_apply cannot duplicate a linked project group');
 const persisted=(await api('/projects')).value.projects[0];
 assert.equal(persisted.operations.length,2);
 const linked=persisted.operations.find(operation=>operation.criterionIndex===1);
 assert.equal(linked.objectIds.length,2);assert.deepEqual(persisted.progress.criteria.map(item=>item.status),['pending','verified']);
 assert.equal(persisted.progress.steps.filter(step=>step.status==='verified').length,1);
 const after=(await api('/state')).value;assert.equal(after.objects.length,3);
 const restartCalls=[],restarted=prepareProjectRenderer(rendererHarness(),{storage,worldId:state.worldId,ownerId:'alice',request:async(path,method='GET',body)=>{restartCalls.push({path,method,body});const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined});assert.equal(response.ok,true);return response.json();}});
 await restarted.run("syncPersonalProjectContext({worldId:"+JSON.stringify(state.worldId)+",me:{id:'alice'}})");
 assert.equal(applyPosts,1,'reload does not replay a write');
 assert.equal(restartCalls.filter(call=>call.method==='POST').length,0,'restoration is read-only');
 assert.equal(storageValues.has(pendingKey),false,'the saved server receipt clears the local unknown marker');
 assert.match(restarted.element('personal-project-progress').textContent,/1 complete linked group; 1\/2 criteria verified; 1 legacy unlinked operation not counted; phase executing/);
 assert.match(restarted.element('personal-project-message').textContent,/previously submitted project Apply is confirmed/i);
 await app.shutdown();app=null;
});

test('a cancelled project clears an absent pending Apply only after a read-only reload and preserves other contexts',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'shapes-project-cancel-')),token='test-only-alice-token';
 let app;t.after(async()=>{if(app?.listening)await app.shutdown();await rm(directory,{recursive:true,force:true});});
 app=await createWorldServer({dataPath:path.join(directory,'world.json'),users:{[token]:{id:'alice',role:'builder'}},port:0});await app.start();
 const url='http://127.0.0.1:'+app.address().port,headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 const api=async(path,method='GET',body)=>{const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined});return {status:response.status,value:await response.json()};};
 const state=(await api('/state')).value,created=await api('/projects','POST',{goal:'Build a sheltered plaza.',criteria:['A player can enter.']});
 assert.equal(created.status,200);const project=created.value,operationId='55555555-5555-4555-8555-555555555555';
 const pending={projectId:project.id,operationId,criterionIndex:0,body:{operationId,worldId:state.worldId,catalogVersion:state.catalogVersion,criterionIndex:0,
  actions:[{capabilityId:'block',action:'build',input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}}]}};
 const key='tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(state.worldId),
  otherKey='tus.personal-project-apply:'+encodeURIComponent('bob')+':'+encodeURIComponent('other-world');
 const otherOperationId='66666666-6666-4666-8666-666666666666',otherPending={projectId:'77777777-7777-4777-8777-777777777777',operationId:otherOperationId,criterionIndex:0,
  body:{operationId:otherOperationId,worldId:'other-world',catalogVersion:1,criterionIndex:0,actions:[{capabilityId:'block',action:'build',input:{}}]}};
 const values=new Map([['tus.personal-project-selection',JSON.stringify({ownerId:'alice',worldId:state.worldId,projectId:project.id})],[key,JSON.stringify(pending)],[otherKey,JSON.stringify(otherPending)]]);
 const storage={getItem:name=>values.get(name)??null,setItem:(name,value)=>values.set(name,value),removeItem:name=>values.delete(name)};
 let applyAttempts=0,cancelPosts=0;
 const request=async(path,method='GET',body)=>{
  if(method==='POST'&&path.endsWith('/apply')){applyAttempts++;throw new Error('synthetic lost Apply before server receipt');}
  const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined}),value=await response.json();
  assert.equal(response.ok,true);
  if(method==='POST'&&path.endsWith('/cancel')){cancelPosts++;throw new Error('synthetic lost cancellation response after commit');}
  return value;
 };
 const h=prepareProjectRenderer(rendererHarness(),{storage,request,worldId:state.worldId,ownerId:'alice'});
 await h.run("syncPersonalProjectContext({worldId:"+JSON.stringify(state.worldId)+",me:{id:'alice'}})");
 assert.equal(h.element('personal-project-resume-apply').disabled,false,'the exact active pending operation is available for explicit resume before cancellation');
 await h.element('personal-project-resume-apply').listeners.click();
 assert.equal(applyAttempts,1);assert.equal(values.has(key),true,'an unknown Apply remains pending before cancellation is authoritative');
 await h.element('personal-project-cancel').listeners.click();
 assert.equal(cancelPosts,1);assert.equal(values.has(key),true,'a lost cancellation response cannot clear pending data');
 const reloadRequests=[],reloaded=prepareProjectRenderer(rendererHarness(),{storage,worldId:state.worldId,ownerId:'alice',request:async(path,method='GET',body)=>{
  reloadRequests.push({path,method,body});const response=await fetch(url+path,{method,headers,body:method==='POST'?JSON.stringify(body):undefined});
  assert.equal(response.ok,true);return response.json();
 }});
 await reloaded.run("syncPersonalProjectContext({worldId:"+JSON.stringify(state.worldId)+",me:{id:'alice'}})");
 assert.equal(values.has(key),false,'the fresh cancelled project with no matching operation is authoritative');
 assert.equal(values.has(otherKey),true,'reconciliation clears only the current owner/world pending record');
 assert.equal(reloaded.element('personal-project-status').textContent,'cancelled');
 assert.match(reloaded.element('personal-project-message').textContent,/not recorded and will not be retried/i);
 assert.equal(reloadRequests.some(call=>call.method==='POST'),false,'reload reconciles by read only');
 assert.equal(applyAttempts,1,'reload does not replay the uncertain Apply');
 const saved=(await api('/projects')).value.projects[0];assert.equal(saved.operations.length,0);
 assert.equal((await api('/state')).value.objects.length,0,'cancellation does not create or remove world objects');
 reloaded.context.worldState=state;reloaded.context.buildPreview=null;reloaded.context.editing=false;reloaded.context.selectedPreset='block';
 reloaded.context.document.querySelectorAll=()=>[];reloaded.context.feedback=()=>{};reloaded.context.commands=[];
 reloaded.context.command=async body=>{reloaded.context.commands.push(body);return {object:{id:'later-build',...body}};};
 reloaded.load('function clearBuildPreview()','function clearAgentBuildPreview(');
 reloaded.load('function buildDesign()','function pointerRay(');
 reloaded.load("for (const button of document.querySelectorAll('[data-kind]'))","$('remove').addEventListener('click'");
 reloaded.run('renderPersonalProjects()');reloaded.element('build-x').value='6';reloaded.element('build-z').value='4';
 await reloaded.element('build-form').listeners.submit({preventDefault(){}});
 assert.equal(reloaded.element('build-apply').disabled,false,'no matching operation after cancellation unlocks an ordinary build');
 await reloaded.element('build-apply').listeners.click();
 assert.equal(reloaded.context.commands.length,1,'the player can explicitly start another ordinary build');
 assert.equal(applyAttempts,1,'the later build does not retry the cancelled project Apply');
 await app.shutdown();app=null;
});
test('resuming an unknown project Apply is an explicit click with the same operation id and body',async()=>{
 const projectId='44444444-4444-4444-8444-444444444444',worldId='world-a',operationId='55555555-5555-4555-8555-555555555555';
 const body={operationId,worldId,catalogVersion:1,criterionIndex:0,actions:[{capabilityId:'block',action:'build',input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}}]};
 let project={id:projectId,worldId,ownerId:'alice',goal:'A private goal.',criteria:['A complete group exists.'],status:'active',revision:0,operations:[],progress:{phase:'designing',reason:null,criteria:[{index:0,status:'pending'}],steps:[]}};
 const pending={projectId,operationId,criterionIndex:0,body},calls=[];
 const storageValues=new Map([
  ['tus.personal-project-selection',JSON.stringify({ownerId:'alice',worldId,projectId})],
  ['tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(worldId),JSON.stringify(pending)],
 ]);
 const storage={getItem:key=>storageValues.get(key)??null,setItem:(key,value)=>storageValues.set(key,value),removeItem:key=>storageValues.delete(key)};
 const h=prepareProjectRenderer(rendererHarness(),{storage,worldId,ownerId:'alice',request:async(path,method='GET',value)=>{
  calls.push({path,method,body:value});
  if(method==='GET')return {projects:[project]};
  assert.deepEqual(value,body);
  project={...project,revision:1,operations:[{id:operationId,criterionIndex:0,objectIds:['shape-a']}],progress:{phase:'completed',reason:null,criteria:[{index:0,status:'verified'}],steps:[{stepId:operationId,criterionIndex:0,objectIds:['shape-a'],missingObjectIds:[],status:'verified',reason:null}]}};
  return {projectId,operationId,revision:1,objectIds:['shape-a']};
 }});
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 assert.equal(calls.filter(call=>call.method==='POST').length,0,'startup only reads; it never retries unknown work');
 const resume=h.element('personal-project-resume-apply');
 assert.equal(resume.hidden,false);
 await resume.listeners.click();
 assert.equal(calls.filter(call=>call.method==='POST').length,1,'the user click sends the single same-id resume');
 assert.equal(calls[1].path,'/projects/'+projectId+'/apply');
 assert.equal(calls[1].body.operationId,operationId);
 assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)),body);
 assert.equal(storageValues.has('tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(worldId)),false);
});

test('a cancelled project keeps pending recovery when its operation identity conflicts',async()=>{
 const projectId='11111111-1111-4111-8111-111111111111',worldId='world-a',operationId='33333333-3333-4333-8333-333333333333';
 const pending={projectId,operationId,criterionIndex:0,body:{operationId,worldId,catalogVersion:1,criterionIndex:0,
  actions:[{capabilityId:'block',action:'build',input:{}}]}};
 const project={id:projectId,worldId,ownerId:'alice',goal:'A private goal.',criteria:['Criterion one.','Criterion two.'],status:'cancelled',revision:2,
  operations:[{id:operationId,criterionIndex:1,objectIds:['shape-a']}]};
 const key='tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(worldId),values=new Map([[key,JSON.stringify(pending)]]);
 const storage={getItem:name=>values.get(name)??null,setItem:(name,value)=>values.set(name,value),removeItem:name=>values.delete(name)};
 const h=prepareProjectRenderer(rendererHarness(),{storage,worldId,ownerId:'alice',request:async()=>({projects:[project]})});
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 assert.equal(values.has(key),true,'the same operation ID with conflicting criterion data is ambiguous and must remain pending');
 assert.doesNotMatch(h.element('personal-project-message').textContent,/confirmed|not recorded/i);
});
test('an operation in a different project cannot reconcile a pending Apply',async()=>{
 const projectId='11111111-1111-4111-8111-111111111111',otherProjectId='22222222-2222-4222-8222-222222222222',worldId='world-a',operationId='33333333-3333-4333-8333-333333333333';
 const body={operationId,worldId,catalogVersion:1,criterionIndex:0,actions:[{capabilityId:'block',action:'build',input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}}]};
 const pending={projectId,operationId,criterionIndex:0,body};
 const otherProject={id:otherProjectId,worldId,ownerId:'alice',goal:'Another project.',criteria:['A complete group exists.'],status:'active',revision:1,
  operations:[{id:operationId,criterionIndex:0,objectIds:['shape-other']}]};
 const key='tus.personal-project-apply:'+encodeURIComponent('alice')+':'+encodeURIComponent(worldId);
 const values=new Map([
  ['tus.personal-project-selection',JSON.stringify({ownerId:'alice',worldId,projectId})],
  [key,JSON.stringify(pending)],
 ]);
 const storage={getItem:name=>values.get(name)??null,setItem:(name,value)=>values.set(name,value),removeItem:name=>values.delete(name)};
 const h=prepareProjectRenderer(rendererHarness(),{storage,worldId,ownerId:'alice',request:async()=>({projects:[otherProject]})});
 await h.run("syncPersonalProjectContext({worldId:'world-a',me:{id:'alice'}})");
 assert.equal(values.has(key),true,'a matching operation under another project cannot clear pending recovery');
 assert.doesNotMatch(h.element('personal-project-message').textContent,/previously submitted project Apply is confirmed/i);
});


test('a group preview without a selected project keeps the explicit legacy world_apply approval path',async()=>{
 const decisions=[];
 const h=rendererHarness();
 h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;
 h.context.scene={add(){},remove(){}};h.context.previewLampLights=new Map();h.context.objectMesh=object=>({object,userData:{},traverse(callback){callback({material:{clone(){return {color:{set(){}}};}}});}});
 h.context.disposeGroup=()=>{};h.context.updateWorldLighting=()=>{};h.context.startActivity=()=>{};h.context.updateChatControls=()=>{};
 h.context.addMessage=text=>{const card=h.context.document.createElement('article');card.textContent=text;h.element('chat').append(card);return card;};
 h.context.bridge={decideBuildPreview:async(...args)=>{decisions.push(args);}};
 h.load('function clearAgentBuildPreview(','function buildDesign()');
 h.context.previewValue={previewId:'preview-legacy',objects:[
  {objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'block',position:{x:4,y:1,z:0},size:{x:2,y:2,z:2},color:'#654321'},
 ]};
 assert.equal(h.run("showAgentBuildPreview(previewValue,'thread-1')"),true);
 const card=h.element('chat').children.at(-1),apply=card.children.find(node=>node.tagName==='BUTTON'&&node.textContent==='Approve and Apply');
 assert.ok(apply);assert.equal(card.children.some(node=>node.tagName==='SELECT'),false);
 await apply.listeners.click();
 assert.deepEqual(decisions,[['preview-legacy','apply','thread-1']]);
});
test('stairs and ramps render as four-step and continuous profiles in their saved direction',()=>{
 class Shape {
  constructor(){this.points=[];}
  moveTo(x,y){this.points.push([x,y]);}
  lineTo(x,y){this.points.push([x,y]);}
  closePath(){this.closed=true;}
 }
 class ExtrudeGeometry {
  constructor(shape,options){this.shape=shape;this.options=options;}
  translate(){return this;}
 }
 class BoxGeometry {constructor(...dimensions){this.dimensions=dimensions;}}
 class Group {
  constructor(){this.children=[];this.userData={};this.position={set(){}};this.rotation={y:0};}
  add(child){this.children.push(child);}
 }
 class Mesh {
  constructor(geometry,material){this.geometry=geometry;this.material=material;this.userData={};this.position={set(){}};}
 }
 const h=rendererHarness();
 h.context.THREE={Shape,ExtrudeGeometry,BoxGeometry,Group,Mesh,MeshStandardMaterial:class{constructor(options){this.options=options;}}};
 h.load('function objectMesh(object)','function pointerRay(');
 const ramp=h.run(`objectMesh({id:'ramp',type:'ramp',direction:'north',position:{x:0,y:1,z:0},size:{x:4,y:2,z:8},color:'#123456'})`);
 assert.ok(ramp.children[0].geometry instanceof ExtrudeGeometry);
 assert.deepEqual(ramp.children[0].geometry.shape.points.slice(0,3),[[-4,-1],[4,-1],[4,1]]);
 assert.equal(ramp.rotation.y,Math.PI/2);
 const stairs=h.run(`objectMesh({id:'stairs',type:'stairs',direction:'east',position:{x:0,y:1,z:0},size:{x:8,y:2,z:4},color:'#123456'})`);
 assert.ok(stairs.children[0].geometry instanceof ExtrudeGeometry);
 assert.deepEqual([...new Set(stairs.children[0].geometry.shape.points.map(point=>point[1]))].sort((a,b)=>a-b),[-1,-.5,0,.5,1]);
 assert.equal(stairs.rotation.y,0);
});

test('agent build preview is visible locally and only its approval button grants Apply',async()=>{
 const h=rendererHarness();
 assert.ok(h.has('function showAgentBuildPreview'), 'renderer must show agent proposals as a local preview');
 h.context.agentBuildPreview=null;h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;
 h.context.added=[];h.context.removed=[];h.context.decisions=[];h.context.commands=[];
 h.context.scene={add(mesh){h.context.added.push(mesh);},remove(mesh){h.context.removed.push(mesh);}};
 h.context.objectMesh=object=>({object,traverse(callback){callback({material:{clone(){return {color:{set(){}},transparent:false,opacity:1,depthWrite:true};}}});}});
 h.context.disposeGroup=()=>{};h.context.feedback=()=>{};h.context.updateChatControls=()=>{};h.context.startActivity=()=>{};
 h.context.command=async(...args)=>h.context.commands.push(args);
 h.context.bridge={decideBuildPreview:async(...args)=>h.context.decisions.push(args)};
 h.load('function addMessage(text, kind =', 'function updateChatControls()');
 h.load('function clearAgentBuildPreview(', 'function buildDesign()');
 const objects=[
  {objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'bridge',position:{x:8,y:1,z:0},size:{x:10,y:1,z:3},color:'#654321'},
  {objectType:'door',position:{x:12,y:1.5,z:0},size:{x:1,y:3,z:.25},color:'#886644'},
 ];
 h.context.preview={previewId:'preview-1',objects};
 h.run('showAgentBuildPreview(preview)');
 assert.equal(h.context.added.length,3);
 const card=h.element('chat').children[0];
 assert.match(card.textContent,/approve|look right/i);
 const apply=card.children.find(node=>/approve/i.test(node.textContent));
 assert.ok(apply);
 await apply.listeners.click();
 assert.deepEqual(h.context.decisions,[['preview-1','apply','thread-1']]);
 assert.equal(h.context.commands.length,0,'the renderer must ask the agent to apply, never write directly');
});


test('catalog preview sends only the exact returned action after one explicit Apply click',async()=>{
 const h=rendererHarness(),removed=[],requests=[];h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;
 h.context.settingsGeneration=4;h.context.latestStateRevision=0;h.context.agentBuildPreview=null;
 h.context.SHAPE_TYPES=['stairs','ramp'];h.context.SHAPE_DIRECTIONS=['north','east','south','west'];
 h.context.scene={add(){},remove(mesh){removed.push(mesh);}};
 h.context.objectMesh=object=>({object,traverse(callback){callback({material:{clone(){return {color:{set(){}},transparent:false,opacity:1,depthWrite:true};}}});}});
 h.context.disposeGroup=()=>{};h.context.updateWorldLighting=()=>{};h.context.request=async(...args)=>{requests.push(args);return {revision:1,object:{id:'server-object',type:'block'}};};
 h.context.poll=async()=>{};h.load('function addMessage(text, kind =','function updateChatControls()');h.load('function clearAgentBuildPreview(','function buildDesign()');
 const design={objectType:'block',position:{x:3,y:1,z:4},size:{x:2,y:2,z:2},color:'#3366cc'};
 const apply={worldId:'00000000-0000-4000-8000-000000000001',catalogVersion:1,capabilityId:'block',action:'build',
  input:{position:{x:3,y:1,z:4},size:{x:2,y:2,z:2},color:'#3366cc'}};
 h.context.proposal={previewId:'catalog-action',objects:[design],applyPayload:apply};
 assert.equal(h.run('showAgentBuildPreview(proposal)'),true);
 const card=h.element('chat').children[0],button=card.children.find(node=>/approve/i.test(node.textContent));
 assert.ok(button);assert.equal(requests.length,0,'showing a server preview never applies it');
 await button.listeners.click();
 assert.equal(requests.length,1);assert.equal(requests[0][0],'/action');assert.equal(requests[0][1],'POST');
 assert.strictEqual(requests[0][2],apply,'Apply sends the exact server-returned payload without rebuilding it');
 assert.equal(h.context.agentBuildPreview,null);assert.equal(removed.length,1);
 await button.listeners.click();assert.equal(requests.length,1,'the same preview cannot be submitted twice');
});

test('cancel is local and an uncertain catalog Apply cannot be retried',async()=>{
 const h=rendererHarness(),requests=[];h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;
 h.context.settingsGeneration=4;h.context.latestStateRevision=0;h.context.agentBuildPreview=null;
 h.context.SHAPE_TYPES=['stairs','ramp'];h.context.SHAPE_DIRECTIONS=['north','east','south','west'];
 h.context.scene={add(){},remove(){}};h.context.objectMesh=object=>({object,traverse(){}});
 h.context.disposeGroup=()=>{};h.context.updateWorldLighting=()=>{};
 h.context.request=async(...args)=>{requests.push(args);throw new Error('connection lost');};
 h.load('function addMessage(text, kind =','function updateChatControls()');h.load('function clearAgentBuildPreview(','function buildDesign()');
 const design={objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'};
 const apply={worldId:'00000000-0000-4000-8000-000000000001',catalogVersion:1,capabilityId:'block',action:'build',
  input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}};
 h.context.proposal={previewId:'catalog-action',objects:[design],applyPayload:apply};
 h.run('showAgentBuildPreview(proposal)');
 const card=h.element('chat').children[0],cancel=card.children.find(node=>/cancel/i.test(node.textContent));
 await cancel.listeners.click();assert.equal(requests.length,0);assert.equal(h.context.agentBuildPreview,null,'Cancel clears only the local preview');
 h.run('showAgentBuildPreview(proposal)');
 const secondCard=h.element('chat').children.at(-1),button=secondCard.children.find(node=>/approve/i.test(node.textContent));
 await button.listeners.click();await button.listeners.click();
 assert.equal(requests.length,1,'an uncertain Apply is not retried');
 assert.match(secondCard.textContent,/No retry was sent/);
});

test('a catalog preview whose apply payload differs from the visible design is rejected',()=>{
 const h=rendererHarness();h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.scene={add(){throw Error('should not render');},remove(){}};
 h.context.SHAPE_TYPES=['stairs','ramp'];h.context.SHAPE_DIRECTIONS=['north','east','south','west'];
 h.context.updateWorldLighting=()=>{};h.context.disposeGroup=()=>{};
 h.load('function addMessage(text, kind =','function updateChatControls()');h.load('function clearAgentBuildPreview(','function buildDesign()');
 h.context.proposal={previewId:'catalog-action',objects:[{objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'}],
  applyPayload:{worldId:'00000000-0000-4000-8000-000000000001',catalogVersion:1,capabilityId:'block',action:'build',
   input:{position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#654321'}}};
 assert.equal(h.run('showAgentBuildPreview(proposal)'),false);
 assert.equal(h.context.agentBuildPreview,null);
});

test('interactive object palette and inspector controls are present in the client',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 for(const kind of ['door','gate','button'])assert.match(html,new RegExp('data-kind="'+kind+'"'));
 for(const id of ['edit-use-policy','edit-target-id','edit-target-state','interactive-actions','edit-open','edit-close','edit-use-button','edit-button-rule-lamp','edit-button-rule-duration','edit-button-rule-preview','edit-button-rule-apply','edit-button-rule-cancel','edit-stop-button-rule','edit-button-rule-status','edit-button-rule-preview-status'])assert.match(html,new RegExp('id="'+id+'"'));
});

test('interactive palette designs use safe default dimensions',()=>{
 const h=rendererHarness();
 h.element('build-x').value='2';h.element('build-z').value='3';
 h.load('function buildDesign()','function previewSelectedBuild()');
 for(const [type,size] of [['door',{x:1,y:3,z:.25}],['gate',{x:4,y:2,z:.5}],['button',{x:.5,y:.5,z:.25}]]){
  h.context.selectedPreset=type;
  const design=h.run('buildDesign()');
  assert.equal(design.objectType,type);
  assert.deepEqual(JSON.parse(JSON.stringify(design.size)),size);
  assert.equal(design.position.y,size.y/2);
 }
});

test('open doors and gates render visibly different from closed objects',()=>{
 class Group{constructor(){this.children=[];this.userData={};this.position={set(){}};this.rotation={y:0};}add(child){this.children.push(child);}traverse(callback){callback(this);for(const child of this.children)callback(child);}}
 class BoxGeometry{constructor(...dimensions){this.dimensions=dimensions;}}
 class Material{constructor(options){this.color=options.color;this.roughness=options.roughness;}}
 class Mesh{constructor(geometry,material){this.geometry=geometry;this.material=material;this.userData={};this.position={set(){}};}}
 const h=rendererHarness();h.context.THREE={Group,BoxGeometry,Mesh,MeshStandardMaterial:Material};
 h.load('function objectMesh(object)','function pointerRay(');
 h.context.door={id:'door-1',type:'door',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25},color:'#886644',state:'closed'};
 const closed=h.run('objectMesh(door)');
 h.context.door={...h.context.door,state:'open'};
 const open=h.run('objectMesh(door)');
 assert.notEqual(open.rotation.y,closed.rotation.y);
});


test('inspector exposes each object policy and retains a missing button target',()=>{
 const h=rendererHarness();
 const door={id:'door-1',type:'door',ownerId:'alice',color:'#886644',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25},blocksMovement:true,supportsPlayer:false,state:'closed',usePolicy:'all_players',version:4};
 const button={id:'button-1',type:'button',ownerId:'alice',color:'#886644',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25},blocksMovement:false,supportsPlayer:false,targetId:'removed-door',targetState:'open',usePolicy:'owner_admin',version:2};
 const target={...door,id:'gate-1',type:'gate'};
 const freeButton={...button,id:'free-button',targetId:null,version:5};
 const lamp={id:'lamp-1',type:'lamp',ownerId:'alice',color:'#ffe3a1',position:{x:2,y:.5,z:0},size:{x:.5,y:.5,z:.5},blocksMovement:false,supportsPlayer:false,on:false,intensity:1,range:8,usePolicy:'owner_admin',version:7};
 h.context.role='admin';h.context.meId='alice';h.context.editing=false;h.context.buttonRulePreview=null;h.context.worldState={worldId:'world-1',objects:[door,target,button,freeButton,lamp]};
 h.load('function clearButtonLampRulePreview(','function updateMovePreviewFromInspector()');
 h.context.current=door;h.run('fillInspector(current)');
 assert.equal(h.element('edit-use-policy').value,'all_players');
 assert.equal(h.element('interactive-actions').hidden,false);
 assert.equal(h.element('edit-open').hidden,false);
 h.context.current=button;h.run('fillInspector(current)');
 assert.equal(h.element('edit-target-id').value,'removed-door');
 assert.ok(h.element('edit-target-id').children.some(option=>option.value==='removed-door'&&/missing/i.test(option.textContent)));
 assert.equal(h.element('edit-use-button').hidden,false);
 h.context.current=freeButton;h.run('fillInspector(current)');
 assert.equal(h.element('edit-button-rule-row').hidden,false);
 assert.equal(h.element('edit-button-legacy-row').hidden,false);
 assert.equal(h.element('edit-button-rule-duration').value,'');
 assert.equal(h.element('edit-button-rule-lamp').children.some(option=>option.value==='lamp-1'),true);
 assert.equal(h.element('edit-use-button').disabled,true);
 const programmed={...freeButton,rule:{lampId:'lamp-1',durationSeconds:10,enabled:true},lastRun:{status:'running'}};
 h.context.current=programmed;h.run('fillInspector(current)');
 assert.equal(h.element('edit-button-legacy-row').hidden,true);
 assert.equal(h.element('edit-button-rule-status').textContent,'Lamp timer running.');
 assert.equal(h.element('edit-use-button').disabled,false);
 assert.equal(h.element('edit-stop-button-rule').disabled,false);
 h.context.role='viewer';h.context.meId='bob';h.run('fillInspector(current)');
 assert.equal(h.element('edit-stop-button-rule').disabled,true);
 assert.equal(h.element('edit-use-button').disabled,true);
});
 
test('button lamp timer preview stays local and applies once with both current versions',async()=>{
 const h=rendererHarness(),sent=[];
 const button={id:'button-1',type:'button',ownerId:'alice',color:'#886644',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25},blocksMovement:false,supportsPlayer:false,targetId:null,targetState:'open',usePolicy:'owner_admin',version:4};
 const lamp={id:'lamp-1',type:'lamp',ownerId:'alice',color:'#ffe3a1',position:{x:2,y:.5,z:0},size:{x:.5,y:.5,z:.5},blocksMovement:false,supportsPlayer:false,on:false,intensity:1,range:8,usePolicy:'owner_admin',version:9};
 h.context.role='viewer';h.context.meId='alice';h.context.editing=false;h.context.inspectorDirty=false;h.context.buttonRulePreview=null;
 h.context.settingsGeneration=0;h.context.worldConnectionGeneration=0;h.context.worldState={worldId:'world-1',objects:[button,lamp]};
 h.context.objectData=new Map([[button.id,button],[lamp.id,lamp]]);h.context.inspectorBase=button;h.context.selectedId=button.id;h.context.selectedIds=new Set([button.id]);
 h.context.request=async(path,method,body)=>{sent.push(JSON.parse(JSON.stringify(body)));return {object:{...button,rule:body.rule,version:button.version+1}};};
 h.context.poll=async()=>{};h.context.feedback=()=>{};h.context.document.querySelectorAll=()=>[];
 h.load('function clearButtonLampRulePreview(','function updateMovePreviewFromInspector()');
 h.run('fillInspector(inspectorBase)');
 h.load('async function command(body)','for (const button of document.querySelectorAll(');
 h.element('edit-button-rule-lamp').value=lamp.id;h.element('edit-button-rule-duration').value='10';
 await h.element('edit-button-rule-preview').listeners.click();
 assert.equal(sent.length,0,'preview must not change shared state');
 assert.match(h.element('edit-button-rule-preview-status').textContent,/Local preview only: the button will turn the selected lamp on for 10 seconds/);
 assert.match(h.element('edit-button-rule-preview-status').textContent,/button version 4 and lamp version 9/);
 assert.equal(h.element('edit-button-rule-apply').hidden,false);
 await h.element('edit-button-rule-apply').listeners.click();
 assert.equal(sent.length,1);
 assert.deepEqual(sent[0],{type:'update',id:'button-1',rule:{lampId:'lamp-1',durationSeconds:10,enabled:true},expectedVersion:4,expectedTargetVersion:9,expected:{rule:null}});
 assert.equal(h.context.objectData.get('button-1').rule.enabled,true);
 assert.equal(h.element('edit-button-rule-preview-status').textContent,'Lamp timer rule saved.');
});

test('button timer preview does not discard other unapplied inspector edits',async()=>{
 const h=rendererHarness(),sent=[];
 const button={id:'button-1',type:'button',ownerId:'alice',color:'#886644',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25},targetId:null,targetState:'open',usePolicy:'owner_admin',version:2};
 const lamp={id:'lamp-1',type:'lamp',ownerId:'alice',usePolicy:'owner_admin',version:3};
 h.context.role='viewer';h.context.meId='alice';h.context.editing=false;h.context.buttonRulePreview=null;h.context.settingsGeneration=0;h.context.worldConnectionGeneration=0;
 h.context.worldState={worldId:'world-1',objects:[button,lamp]};h.context.objectData=new Map([[button.id,button],[lamp.id,lamp]]);
 h.context.inspectorBase=button;h.context.selectedId=button.id;h.context.selectedIds=new Set([button.id]);
 h.context.request=async(path,method,body)=>{sent.push(body);return {object:button};};h.context.poll=async()=>{};h.context.feedback=()=>{};h.context.document.querySelectorAll=()=>[];
 h.load('function clearButtonLampRulePreview(','function updateMovePreviewFromInspector()');h.run('fillInspector(inspectorBase)');
 h.load('async function command(body)','for (const button of document.querySelectorAll(');
 h.element('edit-use-policy').value='all_players';h.element('edit-button-rule-lamp').value=lamp.id;h.element('edit-button-rule-duration').value='10';
 await h.element('edit-button-rule-preview').listeners.click();
 assert.equal(sent.length,0);
 assert.equal(h.element('edit-button-rule-apply').hidden,true);
 assert.match(h.element('edit-button-rule-preview-status').textContent,/Apply or reset the other button edits/);
});

test('button lamp timer refuses stale target or changed world before posting',async()=>{
 for(const change of [
  h=>{const lamp=h.context.objectData.get('lamp-1');h.context.objectData.set('lamp-1',{...lamp,version:lamp.version+1});},
  h=>{h.context.worldConnectionGeneration++;},
 ]){
  const h=rendererHarness(),sent=[];
  const button={id:'button-1',type:'button',ownerId:'alice',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25},color:'#886644',blocksMovement:false,supportsPlayer:false,targetId:null,targetState:'open',usePolicy:'owner_admin',version:2};
  const lamp={id:'lamp-1',type:'lamp',ownerId:'alice',usePolicy:'owner_admin',version:3};
  h.context.role='viewer';h.context.meId='alice';h.context.editing=false;h.context.buttonRulePreview=null;h.context.settingsGeneration=0;h.context.worldConnectionGeneration=0;
  h.context.worldState={worldId:'world-1',objects:[button,lamp]};h.context.objectData=new Map([[button.id,button],[lamp.id,lamp]]);
  h.context.inspectorBase=button;h.context.selectedId=button.id;h.context.selectedIds=new Set([button.id]);
  h.context.request=async(path,method,body)=>{sent.push(body);return {object:button};};h.context.poll=async()=>{};h.context.feedback=()=>{};h.context.document.querySelectorAll=()=>[];
  h.load('function clearButtonLampRulePreview(','function updateMovePreviewFromInspector()');h.run('fillInspector(inspectorBase)');
  h.load('async function command(body)','for (const button of document.querySelectorAll(');
  h.element('edit-button-rule-lamp').value=lamp.id;h.element('edit-button-rule-duration').value='10';
  await h.element('edit-button-rule-preview').listeners.click();change(h);
  await h.element('edit-button-rule-apply').listeners.click();
  assert.equal(sent.length,0);
  assert.equal(h.context.buttonRulePreview,null);
 }
});

test('rule button Use sends the lamp version and Stop uses the current button version',async()=>{
 const h=rendererHarness(),sent=[];
 const button={id:'button-1',type:'button',ownerId:'alice',targetId:null,targetState:'open',usePolicy:'all_players',
  rule:{lampId:'lamp-1',durationSeconds:30,enabled:true},version:6};
 const lamp={id:'lamp-1',type:'lamp',ownerId:'alice',usePolicy:'all_players',on:false,version:8};
 h.context.role='viewer';h.context.meId='alice';h.context.editing=false;h.context.settingsGeneration=0;h.context.worldConnectionGeneration=0;
 h.context.worldState={worldId:'world-1',objects:[button,lamp]};h.context.objectData=new Map([[button.id,button],[lamp.id,lamp]]);
 h.context.inspectorBase=button;h.context.fillInspector=()=>{};h.context.selectedId=button.id;h.context.selectedIds=new Set([button.id]);
 h.context.request=async(path,method,body)=>{sent.push(JSON.parse(JSON.stringify(body)));
  if(body.type==='use')return {button,object:lamp,run:{status:'running'}};
  return {button:{...button,rule:{...button.rule,enabled:false},version:button.version+1},object:lamp,run:{status:'stopped'}};
 };
 h.context.poll=async()=>{};h.context.feedback=()=>{};h.context.document.querySelectorAll=()=>[];
 h.load('async function command(body)','for (const button of document.querySelectorAll(');
 await h.element('edit-use-button').listeners.click();
 await h.element('edit-stop-button-rule').listeners.click();
 assert.deepEqual(sent,[
  {type:'use',id:'button-1',expectedVersion:6,expectedTargetVersion:8},
  {type:'stop_rule',id:'button-1',expectedVersion:6},
 ]);
 assert.equal(h.context.objectData.get('button-1').rule.enabled,false);
});

test('viewer owner can manage interactive access without editing object geometry',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 assert.match(html,/<fieldset id="edit-interaction-fields"/);
 assert.match(html,/id="edit-interaction-apply"/);
 const h=rendererHarness();
 const door={id:'door-1',type:'door',ownerId:'alice',color:'#886644',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25},blocksMovement:true,supportsPlayer:false,state:'closed',usePolicy:'owner_admin',version:0};
 h.context.role='viewer';h.context.meId='alice';h.context.editing=false;h.context.buttonRulePreview=null;h.context.worldState={worldId:'world-1',objects:[door]};
 h.load('function clearButtonLampRulePreview(','function updateMovePreviewFromInspector()');
 h.context.current=door;h.run('fillInspector(current)');
 assert.equal(h.element('edit-fields').disabled,true);
 assert.equal(h.element('edit-interaction-fields').hidden,false);
 assert.equal(h.element('edit-interaction-fields').disabled,false);
 assert.equal(h.element('edit-open').disabled,false);
 h.context.meId='bob';h.run('fillInspector(current)');
 assert.equal(h.element('edit-interaction-fields').disabled,true);
 assert.equal(h.element('edit-open').disabled,true);
});

test('interactive controls send explicit state and button versions without client positions',async()=>{
 const h=rendererHarness(),sent=[];
 h.context.request=async(path,method,body)=>{sent.push(JSON.parse(JSON.stringify(body)));return body.type==='use'?{object:{id:'door-1',type:'door',state:'open',version:5},button:{id:'button-1',type:'button',targetId:'door-1',version:4}}:{object:{id:body.id,type:'door',state:body.state??'open',version:body.expectedVersion+1}};};
 h.context.poll=async()=>{};h.context.feedback=()=>{};h.context.editing=false;
 h.context.inspectorBase={id:'door-1',type:'door',version:4};
 h.context.worldState={objects:[{id:'button-1',type:'button',version:3,targetId:'door-1'},{id:'door-1',type:'door',version:4}]};
 h.context.selectedId='door-1';h.context.objectData=new Map([['door-1',{id:'door-1',type:'door',version:4}],['button-1',{id:'button-1',type:'button',version:3,targetId:'door-1'}]]);h.context.fillInspector=()=>{};
 h.context.document.querySelectorAll=()=>[];h.context.settingsGeneration=0;
 h.load('async function command(body)',"for (const button of document.querySelectorAll(");
 assert.equal(typeof h.element('edit-open').listeners.click,'function','open action must be wired');
 await h.element('edit-open').listeners.click();
 h.context.inspectorBase={id:'button-1',type:'button',version:3,targetId:'door-1'};
 await h.element('edit-use-button').listeners.click();
 assert.equal(sent.length,2);
 assert.equal(JSON.stringify(sent[0]),JSON.stringify({type:'set_state',id:'door-1',state:'open',expectedVersion:4}));
 assert.equal(JSON.stringify(sent[1]),JSON.stringify({type:'use',id:'button-1',expectedVersion:3,expectedTargetVersion:4}));
 assert.equal(h.context.objectData.get('door-1').version,5);
 assert.equal(h.context.objectData.get('button-1').type,'button');assert.equal(h.context.objectData.get('button-1').version,4);
 assert.ok(sent.every(command=>!Object.hasOwn(command,'position')));
});
 
test('interactive action does not retry when the response outcome is unknown',async()=>{
 const h=rendererHarness(),sent=[],messages=[];
 const door={id:'door-1',type:'door',version:0};
 h.context.settingsGeneration=0;h.context.editing=false;h.context.inspectorBase=door;h.context.objectData=new Map([[door.id,door]]);
 h.context.command=async body=>{sent.push(JSON.parse(JSON.stringify(body)));throw new Error('Connection timed out');};
 h.context.feedback=message=>messages.push(message);h.context.fillInspector=()=>{};
 h.context.object=door;h.context.body={type:'set_state',id:door.id,state:'open',expectedVersion:0};
 h.load('async function applyInteractiveAction(object, body)',"$('edit-open').addEventListener");
 await h.run('applyInteractiveAction(object, body)');
 assert.equal(sent.length,1);assert.match(messages[0],/Refresh world state before retrying/);
});

test('inspector submits access and button links with exact current values',async()=>{
 async function submit(baseline,changes,role='admin'){
  const h=rendererHarness(),sent=[];
  h.context.selectedId=baseline.id;h.context.inspectorBase=structuredClone(baseline);h.context.objectData=new Map([[baseline.id,structuredClone(baseline)]]);
  h.context.role=role;h.context.meId='alice';h.context.editing=false;h.context.settingsGeneration=0;h.context.inspectorDirty=false;
  h.context.command=async body=>{sent.push(JSON.parse(JSON.stringify(body)));return {object:{...baseline,...changes,version:baseline.version+1}};};
  h.context.clearMovePreview=()=>{};h.context.fillInspector=()=>{};h.context.feedback=()=>{};h.context.request=async()=>({error:'unexpected'});
  for(const field of ['position','size'])for(const axis of ['x','y','z'])h.element('edit-'+field+'-'+axis).value=String(baseline[field][axis]);
  h.element('edit-color').value=baseline.color;
  h.element('edit-blocks-movement').checked=baseline.blocksMovement;h.element('edit-supports-player').checked=baseline.supportsPlayer;
  h.element('edit-use-policy').value=changes.usePolicy??baseline.usePolicy;
  h.element('edit-target-id').value=changes.targetId??baseline.targetId??'';
  h.element('edit-target-state').value=changes.targetState??baseline.targetState??'open';
  h.load("$('edit-form').addEventListener('submit'","function setFullscreenState(");
  await h.element('edit-form').listeners.submit({preventDefault(){}});
  return sent[0];
 }
 const door={id:'door-1',type:'door',ownerId:'alice',color:'#886644',position:{x:0,y:1.5,z:0},size:{x:1,y:3,z:.25},blocksMovement:true,supportsPlayer:false,state:'closed',usePolicy:'owner_admin',version:0};
 const policy=await submit(door,{usePolicy:'all_players'});
 assert.ok(policy,'access policy changes must produce a server command');
 assert.equal(policy.usePolicy,'all_players');assert.deepEqual(policy.expected,{usePolicy:'owner_admin'});
 const button={id:'button-1',type:'button',ownerId:'alice',color:'#886644',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25},blocksMovement:false,supportsPlayer:false,targetId:null,targetState:'open',usePolicy:'owner_admin',version:0};
 const link=await submit(button,{targetId:'door-1',targetState:'closed'});
 assert.ok(link,'button link changes must produce a server command');
 assert.equal(link.targetId,'door-1');assert.equal(link.targetState,'closed');
 assert.deepEqual(link.expected,{targetId:null,targetState:'open'});
 const viewerPolicy=await submit(door,{usePolicy:'all_players'},'viewer');
 assert.deepEqual(viewerPolicy.expected,{usePolicy:'owner_admin'});
});


test('saving lamp access refreshes its selected action after the edit lock clears',async()=>{
 const h=rendererHarness(),sent=[];
 const lamp={id:'lamp-1',type:'lamp',ownerId:'alice',color:'#ffe3a1',position:{x:2,y:.5,z:0},size:{x:.5,y:.5,z:.5},blocksMovement:false,supportsPlayer:false,on:true,intensity:1,range:8,usePolicy:'owner_admin',version:1};
 h.context.role='viewer';h.context.meId='alice';h.context.editing=false;h.context.inspectorDirty=false;h.context.inspectorBase=structuredClone(lamp);
 h.context.selectedId=lamp.id;h.context.selectedIds=new Set([lamp.id]);h.context.objectData=new Map([[lamp.id,structuredClone(lamp)]]);
 h.context.worldState={objects:[lamp]};h.context.settingsGeneration=0;h.context.buttonLampRuleStatus=()=>'';
 h.context.command=async body=>{sent.push(structuredClone(body));return {object:{...lamp,usePolicy:body.usePolicy,version:lamp.version+1}};};
 h.context.clearMovePreview=()=>{};h.context.feedback=()=>{};
 h.load('function fillInspector(object)','function updateMovePreviewFromInspector()');
 h.run('fillInspector(inspectorBase)');h.element('edit-use-policy').value='all_players';
 h.load("$('edit-form').addEventListener('submit'",'function setFullscreenState(');
 await h.element('edit-form').listeners.submit({preventDefault(){}});
 assert.deepEqual(sent,[{type:'update',id:lamp.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}}]);
 assert.equal(h.element('edit-lamp-off').disabled,false);
});

test('lamp and lighting controls are exposed in the client',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 assert.match(html,/data-kind="lamp"/);
 for(const id of ['edit-lamp-intensity','edit-lamp-range','edit-lamp-on','edit-lamp-off','world-light-ambient','world-light-sun','world-light-preview','world-light-apply','world-light-cancel','world-light-message','lighting-quality'])
  assert.match(html,new RegExp('id="'+id+'"'));
});

test('lamp mesh has a visible on/off emitter and a bounded point light without shadows',()=>{
 class Group{constructor(){this.children=[];this.userData={};this.position={set(){}};this.rotation={y:0};}add(child){this.children.push(child);}traverse(callback){callback(this);for(const child of this.children)child.traverse?child.traverse(callback):callback(child);}}
 class BoxGeometry{constructor(...dimensions){this.dimensions=dimensions;}dispose(){}}
 class SphereGeometry{constructor(...dimensions){this.dimensions=dimensions;}dispose(){}}
 class Material{constructor(options){this.options=options;this.color={value:options.color,set(value){this.value=value;}};this.emissive=options.emissive;this.emissiveIntensity=options.emissiveIntensity??0;}dispose(){}}
 class Mesh{constructor(geometry,material){this.geometry=geometry;this.material=material;this.userData={};this.position={x:0,y:0,z:0,set(x,y,z){this.x=x;this.y=y;this.z=z;}};}}
 class PointLight{constructor(color,intensity,distance,decay){this.color=color;this.intensity=intensity;this.distance=distance;this.decay=decay;this.visible=true;this.castShadow=false;this.position={x:0,y:0,z:0,set(x,y,z){this.x=x;this.y=y;this.z=z;}};}}
 const h=rendererHarness();h.context.THREE={Group,BoxGeometry,SphereGeometry,Mesh,PointLight,MeshStandardMaterial:Material};
 h.load('function objectMesh(object)','function updateBeaconLabels()');
 h.context.lamp={id:'lamp-1',type:'lamp',position:{x:0,y:1,z:0},size:{x:1,y:2,z:1},color:'#ffcc66',on:true,intensity:3,range:11};
 const on=h.run('objectMesh(lamp)'),light=on.children.find(child=>child instanceof PointLight);
 assert.ok(light);assert.equal(light.intensity,3);assert.equal(light.distance,11);assert.equal(light.castShadow,false);
 assert.ok(on.userData.lampEmitter.material.emissiveIntensity>0);
 assert.ok(on.userData.lampEmitter.position.y-on.userData.lampEmitter.geometry.dimensions[0]>=h.context.lamp.size.y/2,'the complete emitter must sit above the opaque lamp body');
 assert.ok(light.position.y>h.context.lamp.size.y/2,'the point light must sit outside the opaque lamp body');
 h.context.lamp={...h.context.lamp,on:false};const off=h.run('objectMesh(lamp)');
 assert.equal(off.userData.lampLight.intensity,0);assert.equal(off.userData.lampEmitter.material.emissiveIntensity,0);
});

test('local quality caps nearest enabled lamps and reduced mode removes sun shadows',()=>{
 const h=rendererHarness();assert.ok(h.has('function updateWorldLighting('),'renderer must apply shared and local lighting settings');
 h.context.worldLightingPreview=null;h.context.role='admin';h.context.settings={lightingQuality:'full'};
 h.context.ambientLight={intensity:0};h.context.sunLight={intensity:0,castShadow:false};h.context.renderer={shadowMap:{enabled:false}};
 h.context.controls={target:{x:0,y:0,z:0}};h.context.lampLights=new Map();
 for(let i=0;i<10;i++){
  const id='lamp-'+i,object={id,type:'lamp',on:true,intensity:2,range:20,position:{x:i+1,y:0,z:0}};
  h.context.lampLights.set(id,{object,light:{visible:false},emitter:{material:{emissiveIntensity:0}}});
 }
 h.context.lampLights.get('lamp-0').object.on=false;
 h.context.worldState={lighting:{version:0,ambientIntensity:1.25,sunIntensity:2.5}};
 h.load('function updateWorldLighting(','function updateBeaconLabels()');
 h.run('updateWorldLighting(worldState)');
 assert.equal(h.context.ambientLight.intensity,1.25);assert.equal(h.context.sunLight.intensity,2.5);
 assert.equal([...h.context.lampLights].filter(([,item])=>item.light.visible).length,8);
 assert.equal(h.context.lampLights.get('lamp-0').light.visible,false);
 assert.deepEqual([...h.context.lampLights].filter(([,item])=>item.light.visible).map(([id])=>id),Array.from({length:8},(_,i)=>'lamp-'+(i+1)));
 assert.equal(h.context.sunLight.castShadow,true);assert.equal(h.context.renderer.shadowMap.enabled,true);
 h.context.settings.lightingQuality='reduced';h.run('updateWorldLighting(worldState)');
 assert.equal([...h.context.lampLights].filter(([,item])=>item.light.visible).length,4);
 assert.deepEqual([...h.context.lampLights].filter(([,item])=>item.light.visible).map(([id])=>id),['lamp-1','lamp-2','lamp-3','lamp-4']);
 assert.equal(h.context.sunLight.castShadow,false);assert.equal(h.context.renderer.shadowMap.enabled,false);
});

test('world lighting Preview and Cancel are local; Apply sends one versioned command',async()=>{
 const h=rendererHarness();assert.ok(h.has('function previewWorldLighting('),'lighting controls must support a local preview');
 h.context.worldLightingPreview=null;h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};
 h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1,castShadow:true};h.context.renderer={shadowMap:{enabled:true}};
 h.context.controls={target:{x:0,y:0,z:0}};h.context.lampLights=new Map();
 h.context.worldState={revision:7,lighting:{version:2,ambientIntensity:2.6,sunIntensity:3.1}};
 h.context.latestStateRevision=7;h.context.settingsGeneration=0;
 h.context.request=async(path,method,body)=>{h.context.requests.push({path,method,body});return {revision:8,lighting:{version:3,ambientIntensity:1.2,sunIntensity:2.4}};};
 h.context.requests=[];h.context.feedback=()=>{};h.context.updateLightingControls=()=>{};
 h.element('world-light-ambient').value='1.2';h.element('world-light-sun').value='2.4';
 h.load('function updateWorldLighting(','function updateBeaconLabels()');
 h.run('previewWorldLighting()');
 assert.equal(h.context.requests.length,0);assert.equal(h.context.ambientLight.intensity,1.2);assert.match(h.element('world-light-message').textContent,/preview/i);
 h.run('cancelWorldLightingPreview()');
 assert.equal(h.context.requests.length,0);assert.equal(h.context.ambientLight.intensity,2.6);
 h.element('world-light-ambient').value='1.2';h.element('world-light-sun').value='2.4';
 h.run('previewWorldLighting()');await h.run('applyWorldLightingPreview()');
 assert.equal(h.context.requests.length,1);
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.requests[0])),{path:'/command',method:'POST',body:{type:'set_lighting',ambientIntensity:1.2,sunIntensity:2.4,expectedVersion:2}});
 assert.deepEqual(h.context.worldState.lighting,{version:3,ambientIntensity:1.2,sunIntensity:2.4});
});

test('a later successful poll releases a lighting Apply locked after refresh fails',async()=>{
 const h=rendererHarness();
 h.context.worldLightingPreview={version:1,baseline:{version:1,ambientIntensity:2.6,sunIntensity:3.1},ambientIntensity:1,sunIntensity:2,attempted:false};
 h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};h.context.latestStateRevision=5;h.context.settingsGeneration=0;
 h.context.worldState={revision:5,lighting:{version:1,ambientIntensity:2.6,sunIntensity:3.1}};
 h.context.request=async(path,method)=>{throw new Error(method==='POST'?'timed out':'offline');};
 h.context.renderWorld=()=>{throw new Error('must not render unavailable state');};
 h.context.feedback=()=>{};h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1};h.context.renderer={shadowMap:{enabled:true}};h.context.controls={target:{x:0,y:0,z:0}};
 h.load('function updateLightingControls(','function labelTexture(');
 await h.run('applyWorldLightingPreview()');
 assert.equal(h.context.worldLightingPreview.attempted,true);
 assert.equal(h.element('world-light-cancel').disabled,true);
 h.context.bridge={};h.context.pollRunning=false;h.context.localMovementVersion=0;h.context.scene={};
 h.context.renderWorld=state=>{h.context.worldState=state;h.context.latestStateRevision=state.revision;};
 h.context.$('connection').classList={remove(){},add(){}};
 h.context.request=async()=>({revision:6,lighting:{version:2,ambientIntensity:1,sunIntensity:2},objects:[],players:[]});
 h.load('async function poll()','function positionKey(');
 await h.run('poll()');
 assert.equal(h.context.worldLightingPreview,null);
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.worldState.lighting)),{version:2,ambientIntensity:1,sunIntensity:2});
 assert.match(h.element('world-light-message').textContent,/confirmed|refreshed/i);
});

test('a poll begun before unknown Apply reconciliation cannot release the connection lock',async()=>{
 const h=rendererHarness();
 h.context.worldLightingPreview={version:1,baseline:{version:1,ambientIntensity:2.6,sunIntensity:3.1},ambientIntensity:1,sunIntensity:2,attempted:false};
 h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};h.context.latestStateRevision=5;h.context.settingsGeneration=0;
 h.context.worldState={revision:5,lighting:{version:1,ambientIntensity:2.6,sunIntensity:3.1}};
 h.context.bridge={};h.context.pollRunning=false;h.context.localMovementVersion=0;h.context.scene={};
 h.context.renderWorld=state=>{h.context.worldState=state;h.context.latestStateRevision=state.revision;};
 h.context.$('connection').classList={remove(){},add(){}};h.context.feedback=()=>{};
 let resolveOldPoll,stateCalls=0;
 h.context.request=(path,method)=>{
  if(path==='/state'&&stateCalls++===0)return new Promise(resolve=>{resolveOldPoll=resolve;});
  return Promise.reject(new Error(method==='POST'?'timed out':'offline'));
 };
 h.load('async function poll()','function positionKey(');
 const oldPoll=h.run('poll()');
 h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1};h.context.renderer={shadowMap:{enabled:true}};h.context.controls={target:{x:0,y:0,z:0}};
 h.load('function updateLightingControls(','function labelTexture(');
 await h.run('applyWorldLightingPreview()');
 assert.equal(h.context.worldLightingPreview.attempted,true);
 resolveOldPoll({revision:5,lighting:{version:1,ambientIntensity:2.6,sunIntensity:3.1},objects:[],players:[]});
 await oldPoll;
 assert.ok(h.context.worldLightingPreview?.attempted,'an older read cannot clear the unresolved Apply');
 h.context.request=async()=>({revision:6,lighting:{version:2,ambientIntensity:1,sunIntensity:2},objects:[],players:[]});
 await h.run('poll()');
 assert.equal(h.context.worldLightingPreview,null,'a poll begun after reconciliation is required to release the lock');
});

test('connection settings cannot change while a shared lighting Apply is unresolved',async()=>{
 const h=rendererHarness(),effects=[];
 h.context.editing=false;h.context.settingsGeneration=0;h.context.worldLightingPreview={attempted:true};
 h.context.settings={workspacePath:'old',codexPath:'codex',serverUrl:'http://old',token:'',threadId:'',lightingQuality:'full'};
 h.context.readSettings=()=>({...h.context.settings,serverUrl:'http://new'});
 h.context.connected=false;h.context.movePreview=null;h.context.dragCandidate=null;h.context.inspectorDirty=false;
 h.context.clearAgentBuildPreview=()=>effects.push('clear-preview');
 h.context.cancelMovePreview=()=>{};h.context.updateChatControls=()=>{};h.context.updateWorldLighting=()=>{};
 h.context.bridge={disconnectCodex:async()=>effects.push('disconnect'),saveSettings:async()=>effects.push('save-settings')};
 h.context.poll=async()=>effects.push('poll');h.context.worldState={lighting:{version:0,ambientIntensity:2.6,sunIntensity:3.1},objects:[]};
 h.context.worldRevision=0;h.context.objectSnapshot='';h.context.lightingInputVersion=-1;h.context.lampLights=new Map();
 h.context.meId=null;h.context.playerPosition={x:0,y:0,z:0};h.context.playerVelocityY=0;h.context.jumpRequested=false;h.context.lastPosition='';
 h.context.latestStateRevision=-1;h.context.localMovementVersion=0;h.context.moveStarts=new Map();h.context.scene=null;
 h.load('async function saveSettings(', "$('save-world').addEventListener");
 await assert.rejects(h.run('saveSettings()'),/shared lighting Apply.*resolve/i);
 assert.deepEqual(effects,[]);
});

test('late lighting Apply from an old connection cannot overwrite the new world',async()=>{
 const h=rendererHarness();h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};
 h.context.settingsGeneration=0;h.context.latestStateRevision=7;h.context.worldRevision=7;
 h.context.worldState={revision:7,lighting:{version:2,ambientIntensity:2.6,sunIntensity:3.1},objects:[]};
 h.context.worldLightingPreview={version:2,baseline:{version:2,ambientIntensity:2.6,sunIntensity:3.1},ambientIntensity:1.2,sunIntensity:2.4,attempted:false};
 h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1};h.context.renderer={shadowMap:{enabled:true}};h.context.controls={target:{x:0,y:0,z:0}};
 let resolveApply;h.context.requests=[];
 h.context.request=(path,method)=>{h.context.requests.push([path,method]);return new Promise(resolve=>{resolveApply=resolve;});};
 h.load('function updateLightingControls(','function labelTexture(');
 const pending=h.run('applyWorldLightingPreview()');
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.requests)),[['/command','POST']]);
 h.context.settingsGeneration=1;h.context.latestStateRevision=-1;h.context.worldRevision=-1;
 h.context.worldState={revision:0,lighting:{version:0,ambientIntensity:2.6,sunIntensity:3.1},objects:[]};
 h.context.worldLightingPreview=null;
 resolveApply({revision:8,lighting:{version:3,ambientIntensity:1.2,sunIntensity:2.4}});
 await pending;
 assert.equal(h.context.worldState.revision,0);
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.worldState.lighting)),{version:0,ambientIntensity:2.6,sunIntensity:3.1});
 assert.equal(h.context.worldRevision,-1);
 assert.equal(h.context.latestStateRevision,-1);
 assert.doesNotMatch(h.element('world-light-message').textContent,/shared world lighting saved/i);
});

test('unknown lighting Apply is reconciled from fresh server state before releasing its preview',async()=>{
 const h=rendererHarness();assert.ok(h.has('async function applyWorldLightingPreview('));
 h.context.worldLightingPreview={version:1,baseline:{version:1,ambientIntensity:2.6,sunIntensity:3.1},ambientIntensity:1,sunIntensity:2,attempted:false};
 h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};h.context.latestStateRevision=5;h.context.settingsGeneration=0;
 h.context.worldState={revision:5,lighting:{version:1,ambientIntensity:2.6,sunIntensity:3.1}};
 h.context.requests=[];
 h.context.request=async(path,method)=>{h.context.requests.push([path,method??'GET']);if(method==='POST')throw new Error('timed out');return {revision:6,lighting:{version:2,ambientIntensity:1,sunIntensity:2},objects:[],players:[]};};
 h.context.renderWorld=state=>{h.context.worldState=state;h.context.latestStateRevision=state.revision;};
 h.context.feedback=()=>{};h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1};h.context.renderer={shadowMap:{enabled:true}};h.context.controls={target:{x:0,y:0,z:0}};
 h.load('function updateLightingControls(','function labelTexture(');
 await h.run('applyWorldLightingPreview()');
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.requests)),[['/command','POST'],['/state','GET']]);
 assert.equal(h.context.worldLightingPreview,null);
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.worldState.lighting)),{version:2,ambientIntensity:1,sunIntensity:2});
 assert.match(h.element('world-light-message').textContent,/refreshed/i);
 assert.doesNotMatch(h.element('world-light-message').textContent,/shared lighting was not changed/i);
});

test('failed lighting refresh keeps attempted preview locked and never claims it was canceled',async()=>{
 const h=rendererHarness();assert.ok(h.has('function cancelWorldLightingPreview('));
 h.context.worldLightingPreview={version:1,baseline:{version:1,ambientIntensity:2.6,sunIntensity:3.1},ambientIntensity:1,sunIntensity:2,attempted:false};
 h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};h.context.latestStateRevision=5;h.context.settingsGeneration=0;
 h.context.worldState={revision:5,lighting:{version:1,ambientIntensity:2.6,sunIntensity:3.1}};
 h.context.requests=[];
 h.context.request=async(path,method)=>{h.context.requests.push([path,method]);throw new Error(method==='POST'?'timed out':'offline');};
 h.context.renderWorld=()=>{throw new Error('must not render unavailable state');};
 h.context.feedback=()=>{};h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1};h.context.renderer={shadowMap:{enabled:true}};h.context.controls={target:{x:0,y:0,z:0}};
 h.load('function updateLightingControls(','function labelTexture(');
 await h.run('applyWorldLightingPreview()');
 assert.equal(h.context.worldLightingPreview.attempted,true);
 assert.equal(h.element('world-light-cancel').disabled,true);
 h.run('cancelWorldLightingPreview()');
 assert.equal(h.context.worldLightingPreview.attempted,true);
 assert.match(h.element('world-light-message').textContent,/unknown|reconnect/i);
 assert.doesNotMatch(h.element('world-light-message').textContent,/shared lighting was not changed/i);
});

test('lighting quality cap is shared by world and local preview lamps',()=>{
 const h=rendererHarness();h.context.worldLightingPreview=null;h.context.role='admin';h.context.settings={lightingQuality:'full'};
 h.context.ambientLight={intensity:0};h.context.sunLight={intensity:0,castShadow:false};h.context.renderer={shadowMap:{enabled:false}};
 h.context.controls={target:{x:0,y:0,z:0}};h.context.lampLights=new Map();h.context.previewLampLights=new Map();
 const addLamp=(map,id,x)=>map.set(id,{object:{id,type:'lamp',on:true,intensity:2,range:20,color:'#fff',position:{x,y:0,z:0}},light:{visible:true,intensity:2,distance:20,color:{set(){}}},emitter:{material:{emissiveIntensity:1}}});
 for(let i=1;i<=10;i++)addLamp(i<=6?h.context.lampLights:h.context.previewLampLights,'lamp-'+i,i);
 h.context.worldState={lighting:{version:0,ambientIntensity:1.25,sunIntensity:2.5}};
 h.load('function updateWorldLighting(','function updateLightingControls(');
 h.run('updateWorldLighting(worldState)');
 const visible=()=>[...h.context.lampLights,...h.context.previewLampLights].filter(([,item])=>item.light.visible).map(([id])=>id);
 assert.deepEqual(visible(),Array.from({length:8},(_,i)=>'lamp-'+(i+1)));
 h.context.settings.lightingQuality='reduced';h.run('updateWorldLighting(worldState)');
 assert.deepEqual(visible(),['lamp-1','lamp-2','lamp-3','lamp-4']);
});

test('agent lamp preview registers its local light and clear releases the budget slot',()=>{
 const h=rendererHarness(),added=new Set(),removed=new Set();
 h.context.previewLampLights=new Map();h.context.agentBuildPreview=null;h.context.settings={threadId:'thread-1'};
 h.context.connected=true;h.context.busy=false;h.context.scene={add:mesh=>added.add(mesh),remove:mesh=>removed.add(mesh)};
 h.context.objectMesh=object=>({userData:{lampLight:{visible:true,intensity:object.intensity,distance:object.range},lampEmitter:{}},traverse(callback){callback(this);}});
 h.context.disposeGroup=()=>{};h.context.updateWorldLighting=()=>{};h.context.updateAgentBuildPreviewControls=()=>{};
 h.context.addMessage=()=>({append(){}});
 h.load('function clearAgentBuildPreview(','function buildDesign()');
 h.run("showAgentBuildPreview({previewId:'preview-1',objects:[{objectType:'lamp',position:{x:2,y:1,z:3},size:{x:1,y:2,z:1},color:'#fff'}]},'thread-1')");
 assert.equal(h.context.previewLampLights.size,1);
 const registered=[...h.context.previewLampLights.values()][0];
 assert.equal(registered.object.type,'lamp');assert.equal(registered.light.visible,true);
 assert.equal(added.size,1);
 h.run('clearAgentBuildPreview()');
 assert.equal(h.context.previewLampLights.size,0);
 assert.equal(removed.size,1);
});

test('late lighting Apply response cannot replace a newer polled world state',async()=>{
 const h=rendererHarness();h.context.worldLightingPreview={version:2,baseline:{version:2,ambientIntensity:2.6,sunIntensity:3.1},ambientIntensity:1.2,sunIntensity:2.4,attempted:false};
 h.context.role='admin';h.context.editing=false;h.context.settings={lightingQuality:'full'};h.context.latestStateRevision=7;h.context.settingsGeneration=0;
 h.context.worldRevision=7;h.context.worldState={revision:7,lighting:{version:2,ambientIntensity:2.6,sunIntensity:3.1},objects:[]};
 h.context.ambientLight={intensity:2.6};h.context.sunLight={intensity:3.1,castShadow:true};h.context.renderer={shadowMap:{enabled:true}};h.context.controls={target:{x:0,y:0,z:0}};
 h.context.feedback=()=>{};h.context.requests=[];let resolveApply;
 h.context.request=(path,method)=>{h.context.requests.push([path,method??'GET']);if(method==='POST')return new Promise(resolve=>{resolveApply=resolve;});return Promise.resolve({revision:9,lighting:{version:4,ambientIntensity:1.8,sunIntensity:2.2},objects:[]});};
 h.context.renderWorld=state=>{h.context.worldState=state;h.context.worldRevision=state.revision;h.context.latestStateRevision=state.revision;};
 h.load('function updateLightingControls(','function labelTexture(');
 const pending=h.run('applyWorldLightingPreview()');
 h.context.worldState={revision:9,lighting:{version:4,ambientIntensity:1.8,sunIntensity:2.2},objects:[]};h.context.worldRevision=9;h.context.latestStateRevision=9;
 resolveApply({revision:8,lighting:{version:3,ambientIntensity:1.2,sunIntensity:2.4}});
 await pending;
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.requests)),[['/command','POST'],['/state','GET']]);
 assert.equal(h.context.worldState.revision,9);
 assert.deepEqual(JSON.parse(JSON.stringify(h.context.worldState.lighting)),{version:4,ambientIntensity:1.8,sunIntensity:2.2});
 assert.doesNotMatch(h.element('world-light-message').textContent,/shared world lighting saved/i);
});

test('agent lamp-rule proposal reaches one exact UI Apply while cancel and stale outcomes stay safe',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'tus-agent-lamp-rule-'));
 const dataPath=path.join(dir,'world.json'),actor={id:'alice',role:'builder'};
 let initial=emptyWorld();
 initial=activateWorldCapability(initial,{id:'root',role:'admin'},{operationId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  worldId:initial.worldId,catalogVersion:initial.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1}).state;
 initial=applyCommand(initial,actor,{type:'build',objectType:'button',position:{x:0,y:.25,z:0},size:{x:.5,y:.5,z:.25},color:'#445566'}).state;
 initial=applyCommand(initial,actor,{type:'build',objectType:'lamp',position:{x:3,y:1,z:0},size:{x:.5,y:2,z:.5},color:'#667788'}).state;
 await writeFile(dataPath,JSON.stringify(initial));
 const token='builder-secret-12345',server=await createWorldServer({dataPath,users:{[token]:actor}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const connection={url:'http://127.0.0.1:'+server.address().port,token,connectionId:'test-world'};
 const session=createGameToolSession(connection),modelCalls=[],actionRequests=[],bridgeDecisions=[];
 const request=async(pathname,method='GET',body)=>{
  if(pathname==='/action')actionRequests.push({method,payload:structuredClone(body)});
  const response=await fetch(connection.url+pathname,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:method==='GET'?undefined:JSON.stringify(body),redirect:'error'});
  const value=await response.json();if(!response.ok)throw new Error(value.message||value.error);return value;
 };
 try{
  const h=rendererHarness();
  h.context.settings={threadId:'thread-1'};h.context.connected=true;h.context.busy=false;h.context.settingsGeneration=1;h.context.agentBuildPreview=null;
  h.context.latestStateRevision=-1;h.context.SHAPE_TYPES=['stairs','ramp'];h.context.SHAPE_DIRECTIONS=['north','east','south','west'];
  h.context.scene={add(){throw new Error('lamp-rule previews must not add ghost objects');},remove(){}};
  h.context.updateWorldLighting=()=>{};h.context.poll=async()=>{};
  h.context.bridge={decideBuildPreview(...args){bridgeDecisions.push(args);}};
  h.context.request=request;h.context.acceptedThreadId='thread-1';h.context.currentTurnId='turn-1';
  h.context.retiredTurns=new Set();h.context.toolRows=new Map();h.context.moveStarts=new Map();
  h.load('function sameButtonLampRule(', 'function buttonLampRulePreviewCurrent(');
  h.load('function addMessage(text, kind =','function updateChatControls()');
  h.load('function clearAgentBuildPreview(', 'function buildDesign()');
  h.load('function activityRow(', 'function startActivity()');
  h.load('function toolArguments(', 'function notificationActivity(');
  let eventId=0;
  const deliver=(result,state)=>{
   h.context.worldState=state;h.context.latestStateRevision=state.revision;h.context.busy=true;
   h.context.event={type:'tool-result',threadId:'thread-1',turnId:'turn-1',id:++eventId,name:'world_action',result};
   h.run('toolActivity(event)');
   h.context.busy=false;h.run('updateAgentBuildPreviewControls()');
   return h.element('chat').children.at(-1);
  };
  const modelProposal=async durationSeconds=>{
   const call=async(name,args={})=>{modelCalls.push(name);return session.execute({name,arguments:args});};
   const read=result=>JSON.parse(result.contentItems[0].text);
   const state=read(await call('world_state'));
   const catalog=read(await call('world_catalog'));
   assert.ok(catalog.capabilities.find(item=>item.id==='button')?.actions.includes('configure_lamp_rule'));
   const binding={worldId:catalog.worldId,catalogVersion:catalog.catalogVersion,capabilityId:'button',action:'configure_lamp_rule'};
   const schema=read(await call('world_schema',binding));
   assert.deepEqual(schema.inputSchema.required,['buttonId','rule','expectedVersion','expectedTargetVersion','expected']);
   const button=state.objects.find(item=>item.type==='button'),lamp=state.objects.find(item=>item.type==='lamp');
   const input={buttonId:button.id,rule:{lampId:lamp.id,durationSeconds,enabled:true},expectedVersion:button.version,
    expectedTargetVersion:lamp.version,expected:{rule:button.rule??null}};
   const result=await call('world_action',{...binding,input}),preview=read(result);
   assert.equal(result.success,true);assert.deepEqual(preview.apply,{...binding,input});
   return {state,result,preview};
  };
  const first=await modelProposal(10);
  const altered=JSON.parse(first.result.contentItems[0].text);
  altered.apply.input.rule.durationSeconds=11;
  const mismatched={...first.result,contentItems:first.result.contentItems.map(item=>item.type==='inputText'?{...item,text:JSON.stringify(altered)}:item)};
  await deliver(mismatched,first.state);
  assert.equal(h.context.agentBuildPreview,null,'a visible preview cannot disagree with the returned exact action');
  assert.equal(actionRequests.length,0);
  const firstCard=deliver(first.result,first.state);
  assert.ok(firstCard.textContent.includes(first.preview.preview.buttonId));
  assert.ok(firstCard.textContent.includes(first.preview.preview.rule.lampId));
  assert.match(firstCard.textContent,/10 seconds/);assert.match(firstCard.textContent,/timer starts when a player uses the button/i);
  const apply=firstCard.children.find(node=>node.textContent==='Apply proposed lamp rule');
  assert.ok(apply);assert.equal(apply.disabled,false);
  await apply.listeners.click();
  assert.equal(actionRequests.length,1);assert.equal(actionRequests[0].method,'POST');assert.deepEqual(actionRequests[0].payload,first.preview.apply);
  let persisted=await request('/state');
  assert.deepEqual(persisted.objects.find(item=>item.type==='button').rule,{lampId:first.preview.preview.rule.lampId,durationSeconds:10,enabled:true});
  assert.deepEqual(bridgeDecisions,[],'UI Apply does not send an approval, follow-up turn or world_apply call');

  const cancelled=await modelProposal(20),cancelCard=deliver(cancelled.result,cancelled.state);
  const cancel=cancelCard.children.find(node=>node.textContent==='Cancel');assert.ok(cancel);
  await cancel.listeners.click();
  assert.equal(actionRequests.length,1,'Cancel sends no /action');
  persisted=await request('/state');
  assert.equal(persisted.objects.find(item=>item.type==='button').rule.durationSeconds,10);

  const stale=await modelProposal(30),staleCard=deliver(stale.result,stale.state);
  await request('/command','POST',{type:'update',id:stale.preview.apply.input.rule.lampId,intensity:2.5,expected:{intensity:2}});
  const staleApply=staleCard.children.find(node=>node.textContent==='Apply proposed lamp rule');assert.ok(staleApply);
  await staleApply.listeners.click();await staleApply.listeners.click();
  assert.equal(actionRequests.length,2,'a stale one-shot Apply is not retried');
  persisted=await request('/state');
  assert.equal(persisted.objects.find(item=>item.type==='button').rule.durationSeconds,10);
  assert.equal(persisted.objects.find(item=>item.type==='lamp').intensity,2.5);
  assert.match(staleCard.textContent,/No retry was sent/);
  assert.deepEqual(bridgeDecisions,[]);
  assert.deepEqual(modelCalls,['world_state','world_catalog','world_schema','world_action','world_state','world_catalog','world_schema','world_action','world_state','world_catalog','world_schema','world_action']);
 }finally{session.clear();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
});

test('private blueprints preview locally, Cancel writes nothing, and lost Apply resumes the same operation',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'tus-blueprint-')),dataPath=path.join(directory,'world.json');
  const actor={id:'alice',role:'builder'},token='test-only-alice-token',bobToken='test-only-bob-token';
  let initial=applyCommand(emptyWorld(),actor,{type:'build',objectType:'button',position:{x:0,y:.25,z:0},size:{x:.5,y:.5,z:.25},color:'#445566'}).state;
  initial=applyCommand(initial,actor,{type:'build',objectType:'door',position:{x:3,y:1.5,z:0},size:{x:2,y:3,z:.5},color:'#667788'}).state;
  const sourceButton=initial.objects.find(item=>item.type==='button'),sourceDoor=initial.objects.find(item=>item.type==='door');
  initial=applyCommand(initial,actor,{type:'update',id:sourceButton.id,targetId:sourceDoor.id,expected:{targetId:null}}).state;
  await writeFile(dataPath,JSON.stringify(initial));
  const users={[token]:actor,[bobToken]:{id:'bob',role:'builder'}};let app=await createWorldServer({dataPath,users,port:0});
  t.after(async()=>{if(app?.listening)await app.shutdown();await rm(directory,{recursive:true,force:true});});
  await app.start();
  let url='http://127.0.0.1:'+app.address().port;const headersFor=value=>({Authorization:'Bearer '+value,'Content-Type':'application/json'});
  async function api(path,method='GET',body,auth=token){
    const response=await fetch(url+path,{method,headers:headersFor(auth),body:method==='POST'?JSON.stringify(body):undefined,redirect:'error'});
    return {status:response.status,value:await response.json()};
  }
  let activeToken=token,loseApply=true,refuseNextApply=false,applyPosts=0;const applyBodies=[];
  const request=async(path,method='GET',body)=>{
    if(method==='POST'&&path.endsWith('/apply')&&refuseNextApply){
      refuseNextApply=false;applyPosts++;applyBodies.push(structuredClone(body));return {blueprintRefused:true,error:'forbidden'};
    }
    const response=await fetch(url+path,{method,headers:headersFor(activeToken),body:method==='POST'?JSON.stringify(body):undefined,redirect:'error'});
    const value=await response.json();
    if(!response.ok&&response.status>=400&&response.status<500)return {blueprintRefused:true,error:value.error};
    assert.equal(response.ok,true);
    if(method==='POST'&&path.endsWith('/apply')){applyPosts++;applyBodies.push(structuredClone(body));if(loseApply){loseApply=false;throw new Error('synthetic lost response');}}
    return value;
  };
  const initialState=(await api('/state')).value,baseObjectCount=initialState.objects.length;
  const storageValues=new Map(),storage={getItem:key=>storageValues.get(key)??null,setItem:(key,value)=>storageValues.set(key,value),removeItem:key=>storageValues.delete(key)};
  function configured(state=initialState){
    const h=prepareProjectRenderer(rendererHarness(),{storage,request,worldId:initialState.worldId,ownerId:'alice'});
    const added=[],removed=[];
    h.context.worldState=state;h.context.role='builder';h.context.meId='alice';
    h.context.objectData=new Map(state.objects.map(object=>[object.id,object]));
    h.context.selectedIds=new Set();h.context.scene={add:mesh=>added.push(mesh),remove:mesh=>removed.push(mesh)};
    return {h,added,removed};
  }
  assert.deepEqual((await api('/blueprints')).value.blueprints,[]);
  assert.deepEqual((await api('/blueprints','GET',undefined,bobToken)).value.blueprints,[]);
  const first=configured(),h=first.h;
  await h.run('syncPersonalBlueprintContext(worldState)');
  h.context.selectedIds.add(sourceButton.id);await h.run('renderPersonalBlueprints()');
  await h.run('saveSelectedPersonalBlueprint()');
  assert.match(h.element('personal-blueprint-message').textContent,/links outside the selected group/);
  assert.deepEqual((await api('/blueprints')).value.blueprints,[],'an external link is refused without a partial blueprint');
  h.context.selectedIds.add(sourceDoor.id);await h.run('renderPersonalBlueprints()');
  await h.run('saveSelectedPersonalBlueprint()');
  const saved=(await api('/blueprints')).value.blueprints;
  assert.equal(saved.length,1);assert.equal(saved[0].members.length,2);assert.ok(saved[0].members[0].link);
  h.element('personal-blueprint-anchor-x').value='10';h.element('personal-blueprint-anchor-y').value='1';h.element('personal-blueprint-anchor-z').value='10';
  h.element('personal-blueprint-rotation').value='90';
  await h.element('personal-blueprint-form').listeners.submit({preventDefault(){}});
  assert.equal(first.added.length,2,'the server preview is visible locally before Apply');
  assert.equal(h.run('personalBlueprintPreview.apply.rotation'),90);assert.equal(h.run('personalBlueprintPreview.apply.anchor.x'),10);
  const beforeCancel=(await api('/state')).value.objects.length;
  await h.element('personal-blueprint-cancel').listeners.click();
  assert.equal(applyPosts,0,'Cancel never sends Apply');assert.equal((await api('/state')).value.objects.length,beforeCancel);
  await h.element('personal-blueprint-form').listeners.submit({preventDefault(){}});
  await h.element('personal-blueprint-apply').listeners.click();
  assert.equal(applyPosts,1);assert.match(h.element('personal-blueprint-message').textContent,/outcome is unknown/);
  const pendingKey='tus.personal-blueprint-pending:'+encodeURIComponent('alice')+':'+encodeURIComponent(initialState.worldId);
  const pending=JSON.parse(storageValues.get(pendingKey));assert.equal(pending.memberCount,2);
  assert.equal((await api('/state')).value.objects.length,baseObjectCount+2,'the first request applied the group once');
  const restarted=configured(),h2=restarted.h;
  await h2.run('syncPersonalBlueprintContext(worldState)');
  assert.equal(applyPosts,1,'reload does not replay an unresolved placement automatically');
  assert.equal(h2.element('personal-blueprint-resume').hidden,false);
  const viewerState={...initialState,me:{...initialState.me,role:'viewer'}};
  h2.context.worldState=viewerState;await h2.run('syncPersonalBlueprintContext(worldState)');
  assert.equal(h2.element('personal-blueprint-resume').disabled,true);
  await h2.element('personal-blueprint-resume').listeners.click();
  assert.equal(applyPosts,1,'a viewer cannot resume even through the direct handler');
  assert.deepEqual(JSON.parse(storageValues.get(pendingKey)),pending);
  h2.context.worldState=initialState;await h2.run('syncPersonalBlueprintContext(worldState)');
  refuseNextApply=true;await h2.element('personal-blueprint-resume').listeners.click();
  assert.equal(applyPosts,2);assert.match(h2.element('personal-blueprint-message').textContent,/Recovery was kept/);
  assert.deepEqual(JSON.parse(storageValues.get(pendingKey)),pending,'a refused retry cannot erase an unknown prior outcome');
  await h2.element('personal-blueprint-resume').listeners.click();
  assert.equal(applyPosts,3,'only explicit retries submit the same operation again');
  assert.deepEqual(applyBodies[1],applyBodies[0]);assert.deepEqual(applyBodies[2],applyBodies[0]);
  const placed=(await api('/state')).value.objects.slice(baseObjectCount);
  assert.equal(placed.length,2,'idempotent replay creates no duplicate objects');
  const placedButton=placed.find(item=>item.type==='button'),placedDoor=placed.find(item=>item.type==='door');
  assert.equal(placedButton.targetId,placedDoor.id,'the server remaps the internal link within the copied group');
  assert.equal((await api('/blueprints')).value.blueprints[0].placements.length,1);
  assert.deepEqual((await api('/blueprints','GET',undefined,bobToken)).value.blueprints,[],'blueprint lists stay private to the authenticated player');
  assert.equal((await api('/blueprints/'+saved[0].id+'/versions','GET',undefined,bobToken)).status,404,'version records stay private too');
  const extraBuild=await api('/command','POST',{type:'build',objectType:'block',position:{x:6,y:0,z:0}});
  assert.equal(extraBuild.status,200);
  const sourceExtra=extraBuild.value.object;
  const beforeVersionSave=(await api('/state')).value;h2.context.worldState=beforeVersionSave;
  h2.context.objectData=new Map(beforeVersionSave.objects.map(object=>[object.id,object]));h2.context.selectedIds=new Set([sourceButton.id,sourceDoor.id,sourceExtra.id]);
  h2.element('personal-blueprint-select').value=saved[0].id;await h2.element('personal-blueprint-select').listeners.change();
  assert.equal(h2.element('personal-blueprint-version-select').value,'1');
  assert.equal(h2.element('personal-blueprint-message').textContent,'Blueprint versions loaded.');
  assert.match(h2.element('personal-blueprint-verification').textContent,/Version 1: 1 server-confirmed placement/);
  assert.equal(await h2.run('saveSelectedPersonalBlueprint()'),true);
  const versionsAfterSave=(await api('/blueprints/'+saved[0].id+'/versions')).value;
  assert.equal(versionsAfterSave.currentVersion,2);assert.deepEqual(versionsAfterSave.versions.map(item=>item.members.length),[2,3]);
  h2.element('personal-blueprint-version-select').value='1';await h2.element('personal-blueprint-version-select').listeners.change();
  assert.match(h2.element('personal-blueprint-verification').textContent,/Version 1: 1 server-confirmed placement/);
  h2.element('personal-blueprint-version-select').value='2';await h2.element('personal-blueprint-version-select').listeners.change();
  assert.equal(h2.element('personal-blueprint-version-select').value,'2');
  assert.match(h2.element('personal-blueprint-verification').textContent,/No server-confirmed placements for version 2/);
  for(const [id,value] of [['personal-blueprint-anchor-x','20'],['personal-blueprint-anchor-y','1'],['personal-blueprint-anchor-z','20']])h2.element(id).value=value;
  h2.element('personal-blueprint-rotation').value='90';
  await h2.element('personal-blueprint-form').listeners.submit({preventDefault(){}});
  assert.equal(h2.run('personalBlueprintPreview.apply.blueprintVersion'),2,'preview is bound to the selected immutable version');
  const beforeVersionCancel=(await api('/state')).value.objects.length,postsBeforeVersionCancel=applyPosts;
  await h2.element('personal-blueprint-cancel').listeners.click();
  assert.equal(applyPosts,postsBeforeVersionCancel);assert.equal((await api('/state')).value.objects.length,beforeVersionCancel);
  await h2.element('personal-blueprint-form').listeners.submit({preventDefault(){}});loseApply=true;
  await h2.element('personal-blueprint-apply').listeners.click();
  assert.equal(applyPosts,4);assert.match(h2.element('personal-blueprint-message').textContent,/outcome is unknown/);
  const pendingV2=JSON.parse(storageValues.get(pendingKey));assert.equal(pendingV2.body.blueprintVersion,2);
  const beforeServerRestart=(await api('/state')).value,version2ApplyBody=applyBodies[3];
  const version2Evidence=(await api('/blueprints/'+saved[0].id+'/versions')).value.versions.find(item=>item.version===2).verificationEvidence[0];
  assert.equal(version2Evidence.operationId,version2ApplyBody.operationId);assert.equal(version2Evidence.objectIds.length,3);
  assert.equal(beforeServerRestart.objects.length,baseObjectCount+2+1+3,'the first v2 request persisted one three-shape group');
  await app.shutdown();app=await createWorldServer({dataPath,users,port:0});await app.start();url='http://127.0.0.1:'+app.address().port;
  const afterServerRestart=(await api('/state')).value,h3=configured(afterServerRestart).h;
  await h3.run('syncPersonalBlueprintContext(worldState)');
  assert.equal(applyPosts,4,'renderer restart does not replay the unresolved v2 Apply automatically');
  h3.element('personal-blueprint-select').value=saved[0].id;await h3.element('personal-blueprint-select').listeners.change();
  assert.equal(h3.element('personal-blueprint-version-select').value,'2');
  assert.match(h3.element('personal-blueprint-verification').textContent,/Version 2: 1 server-confirmed placement/);
  assert.doesNotMatch(h3.element('personal-blueprint-verification').textContent,/Version 1/,'the selected version never displays another version’s evidence');
  await h3.element('personal-blueprint-resume').listeners.click();
  assert.equal(applyPosts,5);assert.deepEqual(applyBodies[4],version2ApplyBody,'recovery resends the exact v2 body and operation ID');
  const afterV2Resume=(await api('/state')).value;assert.equal(afterV2Resume.objects.length,afterServerRestart.objects.length,'restart replay creates no duplicate group');
  const version2Copies=version2Evidence.objectIds.map(id=>afterV2Resume.objects.find(object=>object.id===id));
  assert.equal(version2Copies.find(item=>item.type==='button').targetId,version2Copies.find(item=>item.type==='door').id,
    'the copied v2 button remains linked to the copied v2 door after server restart');
  assert.match(h3.element('personal-blueprint-verification').textContent,/Version 2: 1 server-confirmed placement/);
  activeToken=bobToken;h2.context.worldConnectionGeneration++;
  const bobState=(await api('/state','GET',undefined,bobToken)).value;
  await h2.run('syncPersonalBlueprintContext('+JSON.stringify(bobState)+')');
  assert.equal(h2.element('personal-blueprint-select').children.length,1,'a player switch clears the previous player list');
  h2.context.role='admin';h2.context.meId='bob';h2.context.selectedIds=new Set([sourceButton.id]);
  await h2.run('renderPersonalBlueprints()');await h2.run('saveSelectedPersonalBlueprint()');
  assert.equal(h2.element('personal-blueprint-save').disabled,true,'admin cannot capture another player’s source objects');
});


test('blueprint version refresh keeps newer messages and ignores stale selection responses',async()=>{
  const firstId='11111111-1111-4111-8111-111111111111',secondId='22222222-2222-4222-8222-222222222222';
  const member={localId:'m0',objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#c8a570'};
  const makeBlueprint=id=>({id,version:1,sourceWorldId:'world-a',ownerId:'alice',sourceRevision:1,requiredCapabilities:[],members:[member],placements:[]});
  const blueprints=[makeBlueprint(firstId),makeBlueprint(secondId)];
  const h=prepareProjectRenderer(rendererHarness(),{worldId:'world-a',ownerId:'alice'});
  h.context.selectedIds=new Set();h.context.objectData=new Map();
  const pending=[];let resolveBlueprintList,notifyVersionStart=null;
  h.context.request=pathname=>{
    if(pathname==='/blueprints')return new Promise(resolve=>{resolveBlueprintList=resolve;});
    assert.ok(pathname==='/blueprints/'+firstId+'/versions'||pathname==='/blueprints/'+secondId+'/versions');
    return new Promise((resolve,reject)=>{
      pending.push({resolve,reject});
      if(notifyVersionStart){const notify=notifyVersionStart;notifyVersionStart=null;notify();}
    });
  };
  h.run("personalBlueprintOwnerId='alice';personalBlueprintWorldId='world-a';personalBlueprintRole='builder';personalBlueprintLoadAttempted=true;personalBlueprints="+JSON.stringify(blueprints)+";renderPersonalBlueprints();");
  const versionsFor=blueprintId=>({blueprintId,currentVersion:1,versions:[{version:1,sourceRevision:1,requiredCapabilities:[],members:[member],verificationEvidence:[]}]});
  const select=h.element('personal-blueprint-select');
  select.value=firstId;const oldRead=select.listeners.change();
  assert.equal(h.run('personalBlueprintVersionLoading'),true);
  select.value=secondId;const currentRead=select.listeners.change();
  assert.equal(pending.length,2);
  h.run("personalBlueprintMessage='A placement warning from another operation.';renderPersonalBlueprints();");
  pending[1].resolve(versionsFor(secondId));await currentRead;
  assert.equal(h.run('selectedPersonalBlueprintId'),secondId);
  assert.equal(h.run('personalBlueprintVersionsBlueprintId'),secondId);
  assert.equal(h.element('personal-blueprint-message').textContent,'A placement warning from another operation.');
  pending[0].resolve(versionsFor(firstId));await oldRead;
  assert.equal(h.run('selectedPersonalBlueprintId'),secondId);
  assert.equal(h.run('personalBlueprintVersionsBlueprintId'),secondId);

  const versionStarted=new Promise(resolve=>{notifyVersionStart=resolve;});
  const listRefresh=h.run('refreshPersonalBlueprints()');
  resolveBlueprintList({blueprints});await versionStarted;
  assert.equal(pending.length,3);
  pending[2].reject(new Error('private rejection detail'));await listRefresh;
  assert.equal(h.element('personal-blueprint-message').textContent,'Blueprint versions could not be loaded. Refresh to try again.');
  assert.doesNotMatch(h.element('personal-blueprint-message').textContent,/private rejection detail/);

  const staleRead=h.run('refreshPersonalBlueprintVersions()');
  assert.equal(pending.length,4);
  select.value='';await select.listeners.change();
  const clearedMessage='Preview cleared because the selected blueprint changed.';
  assert.equal(h.run('selectedPersonalBlueprintId'),null);
  assert.equal(h.run('personalBlueprintVersionLoading'),false);
  pending[3].resolve(versionsFor(secondId));await staleRead;
  assert.equal(h.run('selectedPersonalBlueprintId'),null);
  assert.equal(h.run('personalBlueprintVersionsBlueprintId'),null);
  assert.equal(h.run('personalBlueprintVersions.length'),0);
  assert.equal(h.element('personal-blueprint-version-select').value,'');
  assert.equal(h.element('personal-blueprint-message').textContent,clearedMessage);
});

test('agent blueprint preview uses the Personal Blueprints Apply and durable Resume path',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'tus-agent-blueprint-')),dataPath=path.join(directory,'world.json');
 const actor={id:'alice',role:'builder'},token='test-only-alice-token',users={[token]:actor};
 let server=await createWorldServer({dataPath,users}),url;
 t.after(async()=>{if(server?.listening)await server.shutdown();await rm(directory,{recursive:true,force:true});});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));url='http://127.0.0.1:'+server.address().port;
 const api=async(pathname,method='GET',body)=>{
   const response=await fetch(url+pathname,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:method==='POST'?JSON.stringify(body):undefined,redirect:'error'});
   return {status:response.status,value:await response.json()};
 };
 const built=await api('/command','POST',{type:'build',objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'});
 assert.equal(built.status,200);
 let state=(await api('/state')).value;
 const saved=await api('/blueprints','POST',{worldId:state.worldId,catalogVersion:state.catalogVersion,expectedRevision:state.revision,objectIds:[built.value.object.id]});
 assert.equal(saved.status,200);const blueprint=saved.value,session=createGameToolSession({url,token}),storageValues=new Map(),storage={getItem:key=>storageValues.get(key)??null,setItem:(key,value)=>storageValues.set(key,value),removeItem:key=>storageValues.delete(key)};
 let loseFirstApply=true,applyPosts=0,releaseCancel;const cancelGate=new Promise(resolve=>{releaseCancel=resolve;}),applyBodies=[],decisions=[];
 const request=async(pathname,method='GET',body)=>{
   const isApply=method==='POST'&&pathname.endsWith('/apply');
   if(isApply){applyPosts++;applyBodies.push(structuredClone(body));}
   const response=await fetch(url+pathname,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:method==='POST'?JSON.stringify(body):undefined,redirect:'error'});
   const value=await response.json();assert.equal(response.ok,true);
   if(isApply&&loseFirstApply){loseFirstApply=false;throw new Error('synthetic lost response');}
   return value;
 };
 const bridge={decideBuildPreview(id,decision,threadId){decisions.push([id,decision,threadId]);return decision==='cancel'?cancelGate.then(()=>session.decide(id,decision,threadId)):Promise.resolve(session.decide(id,decision,threadId));}};
 const prepare=async h=>{
   prepareProjectRenderer(h,{storage,request,bridge,worldId:state.worldId,ownerId:'alice'});
   h.context.worldState=state;h.context.role='builder';h.context.meId='alice';h.context.objectData=new Map(state.objects.map(object=>[object.id,object]));
   h.context.selectedIds=new Set();h.context.scene={add(){},remove(){}};h.context.acceptedThreadId='thread-1';h.context.currentTurnId='turn-1';
   h.context.retiredTurns=new Set();h.context.toolRows=new Map();h.context.moveStarts=new Map();
   h.load('function activityRow(', 'function startActivity()');h.load('function toolArguments(', 'function notificationActivity(');
   await h.run('syncPersonalBlueprintContext(worldState)');
   return h;
 };
 const previewArgs={action:'preview',blueprintId:blueprint.id,blueprintVersion:1,worldId:state.worldId,catalogVersion:state.catalogVersion,anchor:{x:10,y:0,z:10},rotation:90};
 const deliver=async(h,id)=>{
   const result=await session.execute({name:'world_blueprint',threadId:'thread-1',arguments:previewArgs});
   assert.equal(result.success,true);assert.doesNotMatch(result.contentItems[0].text,/operationId/);
   h.context.busy=true;h.context.event={type:'tool-result',threadId:'thread-1',turnId:'turn-1',id,name:'world_blueprint',arguments:previewArgs,result};
   h.run('toolActivity(event)');h.context.busy=false;
   assert.equal(h.element('personal-blueprints').open,true);assert.equal(h.element('personal-blueprint-apply').disabled,false);
 };
 const h=await prepare(rendererHarness());
 const before=(await api('/state')).value.objects.length;
 await deliver(h,1);
 const cancelling=h.element('personal-blueprint-cancel').listeners.click();
 assert.equal(h.run('personalBlueprintPreview'),null,'Cancel clears the local preview before its best-effort main-process acknowledgement');
 assert.equal(applyPosts,0,'Cancel never sends blueprint Apply');
 releaseCancel();await cancelling;
 assert.equal((await api('/state')).value.objects.length,before);
 await deliver(h,2);
 await h.element('personal-blueprint-apply').listeners.click();
 assert.deepEqual(decisions.map(item=>item[1]),['cancel','apply']);
 const message=h.element('personal-blueprint-message').textContent;
 const outcome=/Placement outcome is unknown/i.test(message)?'unknown':
   /The proposed Apply could not be prepared/i.test(message)?'decision-rejected':
   /Recovery information could not be saved/i.test(message)?'persistence-rejected':
   /world or catalog changed|conversation changed/i.test(message)?'stale-context':'other';
 assert.equal(outcome,'unknown',`unexpected safe Apply outcome: ${outcome}`);
 assert.equal(applyPosts,1);
 const pendingKey='tus.personal-blueprint-pending:'+encodeURIComponent('alice')+':'+encodeURIComponent(state.worldId);
 const pending=JSON.parse(storageValues.get(pendingKey));assert.equal(pending.blueprintId,blueprint.id);assert.equal(pending.memberCount,1);
 const exactBody=structuredClone(pending.body);assert.deepEqual(applyBodies[0],exactBody);
 const afterLost=(await api('/state')).value;assert.equal(afterLost.objects.length,before+1);
 await server.shutdown();server=await createWorldServer({dataPath,users});await server.start();url='http://127.0.0.1:'+server.address().port;
 state=(await api('/state')).value;
 const h2=await prepare(rendererHarness());
 assert.equal(applyPosts,1,'reload does not retry an unknown blueprint Apply automatically');
 assert.equal(h2.element('personal-blueprint-resume').hidden,false);
 await h2.element('personal-blueprint-resume').listeners.click();
 assert.equal(applyPosts,2);assert.deepEqual(applyBodies[1],exactBody,'Resume sends the exact stored operation ID and payload');
 assert.equal((await api('/state')).value.objects.length,before+1,'server receipt replay does not duplicate the blueprint group');
 session.clear();
});


test('main dispatch keeps blueprint geometry in the renderer and sends only status to Codex',async()=>{
 const main=readFileSync(new URL('../src/main.mjs',import.meta.url),'utf8');
 const start=main.indexOf("    bridge.on('event',async event=>{");
 const end=main.indexOf("\n    bridge.on('error'",start);
 assert.ok(start>=0&&end>start,'the real main-process event dispatcher is present');
 const geometry=[{objectType:'block',position:{x:42,y:2,z:17},size:{x:2,y:2,z:2},color:'#123456'}];
 const blueprintResult=toolResult(true,{action:'preview',previewId:'preview-1',blueprintId:'11111111-1111-4111-8111-111111111111',
   blueprintVersion:2,worldId:'22222222-2222-4222-8222-222222222222',catalogVersion:7,anchor:{x:40,y:0,z:15},rotation:90,objects:geometry});
 const ordinaryResult=toolResult(true,{previewId:'ordinary-1',objects:geometry});
 const session={execute:async event=>event.name==='world_blueprint'?blueprintResult:ordinaryResult};
 const sent=[],responded=[],order=[];let listener;
 const bridge={on:(name,callback)=>{assert.equal(name,'event');listener=callback;},
   respond:(id,result)=>{order.push('respond');responded.push({id,result});}};
 const win={webContents:{send:(channel,event)=>{order.push(event.type);sent.push({channel,event});}}};
 runInNewContext(main.slice(start,end),{bridge,currentBridge:bridge,session,win,toolResult});
 const rendererResults=()=>sent.filter(item=>item.event.type==='tool-result');
 await listener({type:'tool',id:1,name:'world_blueprint',arguments:{action:'preview'},threadId:'thread-1',turnId:'turn-1'});
 assert.deepEqual(JSON.parse(rendererResults()[0].event.result.contentItems[0].text),JSON.parse(blueprintResult.contentItems[0].text));
 assert.deepEqual(JSON.parse(responded[0].result.contentItems[0].text),{
   action:'preview',status:'awaiting_player_review_in_personal_blueprints_panel',
 });
 assert.deepEqual(order,['tool-start','tool-result','respond']);
 await listener({type:'tool',id:2,name:'world_preview',arguments:{objects:geometry},threadId:'thread-1',turnId:'turn-1'});
 assert.equal(rendererResults().length,2);
 assert.deepEqual(responded[1].result,ordinaryResult,'independent ordinary construction with the same geometry keeps its existing reply');
 assert.deepEqual(rendererResults()[1].event.result,ordinaryResult);
 assert.deepEqual(order,['tool-start','tool-result','respond','tool-start','tool-result','respond']);
});
