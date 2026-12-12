import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { rendererHarness } from './support/renderer-harness.mjs';

function selectionHarness() {
 const h=rendererHarness();
 const objects=[
  {id:'one',type:'block',ownerId:'alice',position:{x:-.5,y:0,z:0},size:{x:1,y:1,z:1}},
  {id:'two',type:'block',ownerId:'bob',position:{x:0,y:0,z:0},size:{x:1,y:1,z:1},occluded:true},
  {id:'outside',type:'block',ownerId:'alice',position:{x:.8,y:.8,z:0},size:{x:1,y:1,z:1}},
  {id:'behind',type:'block',ownerId:'alice',position:{x:0,y:0,z:2},size:{x:1,y:1,z:1}},
 ];
 const objectData=new Map(objects.map(object=>[object.id,object]));
 const meshes=new Map(objects.map(object=>[object.id,{id:object.id}]));
 Object.assign(h.context,{
  selectedId:null,selectedIds:new Set(),selectionBoxes:new Map(),selectionBox:null,
  editing:false,inspectorDirty:false,role:'builder',meId:'alice',objectData,meshes,
  scene:{add(){},remove(){}},window:{confirm:()=>true},clearMovePreview(){},
  refreshSelectionVisuals(){},fillInspector(){},MAX_GROUP_SELECTION:32,
  renderer:{domElement:{dataset:{startX:'0',startY:'0'},getBoundingClientRect:()=>({left:0,top:0,width:100,height:100})}},
  canEditObject:object=>Boolean(object&&(h.context.role==='admin'||(h.context.role==='builder'&&object.ownerId===h.context.meId))),
  camera:{},
  THREE:{BoxHelper:class {constructor(mesh,color){this.mesh=mesh;this.color=color;this.geometry={dispose(){}};this.material={dispose(){}};}}},
 });
 h.run('let movePreview=null,dragCandidate=null;');
 h.context.worldConnectionGeneration=0; h.context.pendingRemovals=new Map();
 h.load('function pendingRemovalKey(', 'function selectObject(');
 h.load('function selectObject(', 'function renderWorld(');
 h.context.objects=objects;
 h.context.pointerRay=()=>({intersectObjects:()=>[{object:{id:'one'}}]});
 h.context.objectIdForHit=hit=>hit.id;
 h.context.controls={enabled:true};
 h.context.boxSelectMode=false;
 h.load('function finishObjectDrag(', 'function disposeGroup(');
 return h;
}

test('selection uses stable IDs for click, modifier add/remove, and clear',()=>{
 const h=selectionHarness();
 h.run("selectObject('one')");
 h.run("selectObject('two',false,true)");
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),['one','two']);
 assert.equal(h.run('selectedId'),'two');
 h.run("selectObject('one',false,true)");
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),['two']);
 assert.equal(h.run('selectedId'),'two');
 h.run('selectObject(null)');
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),[]);
 assert.equal(h.run('selectedId'),null);
});

test('poll keeps valid selected IDs and drops IDs deleted from the world',()=>{
 const h=selectionHarness();
 h.run("selectObject('one');selectObject('two',false,true)");
 h.run("objectData.delete('one');meshes.delete('one');selectObject(null,true)");
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),['two']);
 assert.equal(h.run('selectedId'),'two');
 h.run('selectObject(null)');
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),[]);
});


function removalHarness() {
 const h=selectionHarness(),makeObject=(id,x)=>({
  id,type:'block',ownerId:'alice',position:{x,y:1,z:0},size:{x:1,y:1,z:1},
  color:'#8aa0b2',blocksMovement:true,supportsPlayer:false,usePolicy:'owner_admin',version:1,
 });
 const objects=[makeObject('one',0),makeObject('two',2),makeObject('outside',4)];
 const makeState=(revision,items)=>({
  revision,objects:items,me:{id:'alice',role:'builder'},
  players:[{id:'alice',position:{x:0,y:1,z:0},velocityY:0}],onlinePlayerIds:[],
 });
 const initial=makeState(40,objects),removed=makeState(41,objects.slice(1));
 const events=[];
 Object.assign(h.context,{
  bridge:{},settingsGeneration:0,worldConnectionGeneration:0,worldStateRequestSequence:0,
  pendingRemovals:new Map(),latestStateRevision:-1,
  meId:null,role:null,worldState:null,worldRevision:-1,objectSnapshot:null,
  playerPosition:{x:0,y:1,z:0},playerVelocityY:0,lastPosition:'',moveRunning:false,localMovementVersion:0,
  objectData:new Map(),meshes:new Map(),beaconLabels:new Map(),lampLights:new Map(),otherPlayers:new Map(),
  scene:{add(){},remove(){}},sceneRoot:{add(){},remove(){}},
  objectMesh:()=>({userData:{},position:{set(){}}}),disposeGroup(){},avatar:()=>({position:{set(){}}}),
  positionKey:position=>String(position.x)+','+String(position.y)+','+String(position.z),
  worldLightingPreview:null,feedback(message,isError=false){
   const revision=Number(h.element('revision').textContent.replace('REV ',''));
   events.push({message,isError,revision:Number.isFinite(revision)?revision:null});
  },
 });
 h.context.initial=initial;h.context.removed=removed;
 h.element('connection').classList={add(){},remove(){}};
 h.load('function renderWorld(state,','const positionKeyCoordinate');
 h.load('async function command(body)','async function applyInteractiveAction(');
 h.load('async function removeSelectedShape()',"$('move-grid-step').disabled");
 h.run('renderWorld(initial);selectObject("one")');
 events.length=0;
 return {h,initial,removed,objects,events};
}
test('Remove succeeds only after the same world renders the POST revision without the object',async()=>{
 const f=removalHarness(),{h,events}=f;let posts=0,reads=0;
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/command'){
   assert.equal(method,'POST');assert.equal(body?.type,'remove');assert.equal(body?.id,'one');
   posts++;return {revision:41};
  }
  assert.equal(path,'/state');reads++;return reads===1?f.initial:f.removed;
 };
 await h.element('remove').listeners.click();
 assert.equal(posts,1);assert.equal(reads,1);
 assert.equal(h.context.pendingRemovals.size,1);
 assert.equal(events.some(event=>event.message==='Shape removed.'),false);
 assert.ok(events.some(event=>event.message==='The server accepted removal, but the displayed world has not confirmed it. No retry was sent.'));
 assert.equal(h.element('remove').disabled,true);
 await h.run('poll()');
 assert.equal(posts,1);assert.equal(reads,2);assert.equal(h.context.pendingRemovals.size,0);
 const success=events.find(event=>event.message==='Shape removed.');
 assert.deepEqual(success,{message:'Shape removed.',isError:false,revision:41});
 assert.equal(h.run('worldState.revision'),41);
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...objectData.keys()])')),['two','outside']);
 assert.equal(h.run('selectedId'),null);assert.equal(h.run('selectedIds.size'),0);
 assert.equal(h.element('selection-label').textContent,'No shape selected');
 assert.equal(h.element('edit-form').hidden,true);assert.equal(h.element('edit-fields').disabled,true);
 assert.equal(h.element('edit-interaction-fields').disabled,true);assert.equal(h.element('remove').disabled,true);
});
test('accepted Remove joins an older poll and confirms only after one serialized fresh read',async()=>{
 const f=removalHarness(),{h,events}=f;
 let signalOldStarted,releaseOld,signalPost,signalFresh,releaseFresh;
 const oldStarted=new Promise(resolve=>{signalOldStarted=resolve;}),oldState=new Promise(resolve=>{releaseOld=resolve;});
 const postReturned=new Promise(resolve=>{signalPost=resolve;}),freshStarted=new Promise(resolve=>{signalFresh=resolve;});
 const freshState=new Promise(resolve=>{releaseFresh=resolve;});
 let stateReads=0,activeReads=0,maxReads=0,posts=0,removeSettled=false;
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/state'){
   stateReads++;activeReads++;maxReads=Math.max(maxReads,activeReads);
   try{if(stateReads===1){signalOldStarted();return await oldState;}signalFresh();return await freshState;}
   finally{activeReads--;}
  }
  assert.equal(path,'/command');assert.equal(method,'POST');assert.equal(body?.type,'remove');posts++;signalPost();return {revision:41};
 };
 const oldPoll=h.run('poll()');await oldStarted;
 const removal=h.element('remove').listeners.click().then(()=>{removeSettled=true;});
 await postReturned;await Promise.resolve();await Promise.resolve();
 assert.equal(stateReads,1);assert.equal(maxReads,1);assert.equal(removeSettled,false);
 assert.equal(events.some(event=>event.message==='Shape removed.'),false);
 releaseOld(f.initial);await oldPoll;await freshStarted;
 assert.equal(stateReads,2);assert.equal(maxReads,1);assert.equal(removeSettled,false);
 assert.equal(events.some(event=>event.message==='Shape removed.'),false);
 releaseFresh(f.removed);await removal;
 assert.equal(posts,1);assert.equal(stateReads,2);assert.equal(maxReads,1);
 assert.deepEqual(events.filter(event=>event.message==='Shape removed.'),[{message:'Shape removed.',isError:false,revision:41}]);
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...objectData.keys()])')),['two','outside']);
});
test('Remove readback preserves movement input captured before the POST await',async()=>{
 const f=removalHarness(),{h}=f;let signalPost,releasePost,signalState,releaseState,posts=0,reads=0;
 const postStarted=new Promise(resolve=>{signalPost=resolve;}),postResponse=new Promise(resolve=>{releasePost=resolve;});
 const stateStarted=new Promise(resolve=>{signalState=resolve;}),stateResponse=new Promise(resolve=>{releaseState=resolve;});
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/command'){posts++;signalPost();return postResponse;}
  assert.equal(path,'/state');reads++;signalState();return stateResponse;
 };
 const removal=h.element('remove').listeners.click();
 await postStarted;
 h.context.playerPosition={x:2,y:1,z:0};h.context.localMovementVersion=1;h.context.lastPosition='2,1,0';
 releasePost({revision:41});await stateStarted;
 h.context.playerPosition={x:3,y:1,z:0};h.context.localMovementVersion=2;h.context.lastPosition='3,1,0';
 releaseState(f.removed);await removal;
 assert.equal(posts,1);assert.equal(reads,1);
 assert.deepEqual(JSON.parse(h.run('JSON.stringify(playerPosition)')),{x:3,y:1,z:0});
});
test('a stale GET cannot clear unknown Remove; only a later same-world poll can',async()=>{
 const f=removalHarness(),{h}=f;let signalStart,releaseStale,reads=0,posts=0;
 const started=new Promise(resolve=>{signalStart=resolve;}),staleState=new Promise(resolve=>{releaseStale=resolve;});
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/state'){
   reads++;if(reads===1){signalStart();return staleState;}return f.removed;
  }
  assert.equal(path,'/command');assert.equal(method,'POST');assert.equal(body?.type,'remove');posts++;
  throw new Error('storage_error');
 };
 const oldPoll=h.run('poll()');await started;
 await h.element('remove').listeners.click();
 assert.equal(posts,1);assert.equal(h.context.pendingRemovals.size,1);
 assert.equal([...h.context.pendingRemovals.values()][0].status,'unknown');
 releaseStale(f.removed);await oldPoll;
 assert.equal(h.context.pendingRemovals.size,1,'the GET begun before the outcome cannot clear the per-ID unknown');
 await h.element('remove').listeners.click();
 assert.equal(posts,1,'unknown Remove is never submitted twice');
 await h.run('poll()');
 assert.equal(reads,2);assert.equal(h.context.pendingRemovals.size,0);
 assert.equal(posts,1);
});
function prepareSettingsSave(h, changes = {codexPath:'/new'}, onSaved = () => {}) {
 Object.assign(h.context,{
  settings:{workspacePath:'/workspace',codexPath:'/old',serverUrl:'https://world.example',token:'test-token',threadId:'',lightingQuality:'full'},
  connected:false,editing:false,inspectorDirty:false,movePreview:null,dragCandidate:null,busy:false,
  readSettings:()=>({...h.context.settings,...changes}),
  bridge:{disconnectCodex:async()=>{},saveSettings:async()=>{onSaved();}},
  clearAgentBuildPreview(){},cancelMovePreview(){},updateChatControls(){},setAgentStatus(){},
  objectSnapshot:h.context.objectSnapshot,lightingInputVersion:-1,meId:'alice',
  lampLights:new Map(),beaconLabels:new Map(),playerPosition:{x:0,y:1,z:0},playerVelocityY:0,jumpRequested:false,
  lastPosition:'0,1,0',moveStarts:new Map(),scene:h.context.scene,
 });
 h.load('async function saveSettings(', "$('save-world').addEventListener");
}
test('workspacePath-only save preserves unknown Remove through an older GET',async()=>{
 const f=removalHarness(),{h}=f;let signalStale,releaseStale,signalSaved,removePosts=0,reads=0;
 const staleStarted=new Promise(resolve=>{signalStale=resolve;}),staleState=new Promise(resolve=>{releaseStale=resolve;});
 const settingsSaved=new Promise(resolve=>{signalSaved=resolve;});
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/state'){
   reads++;
   if(reads===1){signalStale();return staleState;}
   if(reads===2)return {...f.initial,revision:42};
   assert.equal(reads,3);return {...f.removed,revision:43};
  }
  assert.equal(path,'/command');assert.equal(method,'POST');assert.equal(body?.type,'remove');removePosts++;
  throw new Error('storage_error');
 };
 const oldPoll=h.run('poll()');await staleStarted;
 await h.element('remove').listeners.click();
 assert.equal(removePosts,1);assert.equal(h.context.pendingRemovals.size,1);
 prepareSettingsSave(h,{workspacePath:'/workspace-next'},()=>signalSaved());
 const saving=h.run('saveSettings()');await settingsSaved;
 assert.equal(h.context.settingsGeneration,1);
 assert.equal(h.context.worldConnectionGeneration,0);
 assert.equal(h.context.pendingRemovals.size,1);
 assert.equal(h.run('settings.workspacePath'),'/workspace-next');
 assert.equal(h.run('settings.serverUrl'),'https://world.example');
 assert.equal(h.run('settings.token'),'test-token');
 releaseStale(f.removed);await oldPoll;await saving;
 assert.equal(reads,2);assert.equal(h.context.worldConnectionGeneration,0);
 assert.equal(h.context.pendingRemovals.size,1,'a stale absent-object response cannot clear an unknown Remove');
 h.run('selectObject("one")');
 await h.element('remove').listeners.click();
 assert.equal(removePosts,1,'the same unresolved object ID cannot be posted twice after workspace-only save');
 await h.run('poll()');
 assert.equal(reads,3);assert.equal(removePosts,1);
 assert.equal(h.context.pendingRemovals.size,0,'a later same-world state can resolve the pending Remove');
});


test('unknown Remove is per-ID, survives codexPath save, and does not block other commands or late commit',async()=>{
 const f=removalHarness(),{h}=f;let removePosts=0,movePosts=0,reads=0;
 const stillPresent=(revision)=>({...f.initial,revision});
 const lateRemoved={...f.removed,revision:43};
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/state'){reads++;return reads===1?stillPresent(41):reads===2?stillPresent(42):lateRemoved;}
  assert.equal(path,'/command');assert.equal(method,'POST');
  if(body?.type==='remove'){removePosts++;throw new Error('storage_error');}
  assert.equal(body?.type,'move');movePosts++;return {revision:41};
 };
 await h.element('remove').listeners.click();
 assert.equal(removePosts,1);assert.equal(h.context.pendingRemovals.size,1);
 await h.element('remove').listeners.click();
 assert.equal(removePosts,1,'the pending object ID cannot be removed again');
 await h.run('command({type:"move",position:{x:1,y:0,z:1}})');
 assert.equal(movePosts,1,'unrelated world commands remain available');
 assert.equal(h.context.pendingRemovals.size,1,'a newer state that still contains the shape does not clear unknown');
 prepareSettingsSave(h);
 await h.run('saveSettings()');
 assert.equal(h.context.settingsGeneration,1);assert.equal(h.context.worldConnectionGeneration,0);
 assert.equal(h.context.pendingRemovals.size,1,'a codexPath-only save does not change the world connection or clear unknown');
 await h.run('poll()');
 assert.equal(reads,3);assert.equal(removePosts,1);
 assert.equal(h.context.pendingRemovals.size,0,'the later committed state removes the per-ID guard');
});
test('poll starts its serialized state request synchronously',async()=>{
 const f=removalHarness(),{h}=f;let reads=0,releaseState;
 const stateResponse=new Promise(resolve=>{releaseState=resolve;});
 h.context.request=path=>{assert.equal(path,'/state');reads++;return stateResponse;};
 const pending=h.run('poll()');
 assert.equal(reads,1,'the first GET starts before poll yields');
 assert.equal(h.context.activeWorldPoll.sequence,1);
 releaseState(f.initial);
 await pending;
 assert.equal(h.context.activeWorldPoll,null);
});
test('a definite Remove refusal is recoverable only after a fresh state read',async()=>{
 const f=removalHarness(),{h,events}=f;let posts=0,reads=0;
 h.context.request=async(path,method='GET',body)=>{
  if(path==='/state'){reads++;return posts===1?f.initial:f.removed;}
  assert.equal(path,'/command');assert.equal(method,'POST');assert.equal(body?.type,'remove');posts++;
  if(posts===1)return {commandRefused:true,error:'version_conflict',message:'The shape version changed.'};
  return {revision:41};
 };
 await h.element('remove').listeners.click();
 assert.equal(posts,1);assert.equal(reads,0);assert.equal(h.context.pendingRemovals.size,1);
 assert.ok(events.some(event=>event.message==='The shape version changed.'&&event.isError));
 await h.element('remove').listeners.click();
 assert.equal(posts,1,'the refusal is not submitted again automatically');
 await h.run('poll()');
 assert.equal(reads,1);assert.equal(h.context.pendingRemovals.size,0);
 await h.element('remove').listeners.click();
 assert.equal(posts,2);assert.equal(reads,2);
 assert.ok(events.some(event=>event.message==='Shape removed.'&&event.revision===41));
});

test('a server URL or token change clears unresolved Remove state',async()=>{
 for(const changes of [{serverUrl:'https://next.example'},{token:'next-token'}]){
  const f=removalHarness(),{h}=f;prepareSettingsSave(h,changes);
  const key=h.run("pendingRemovalKey('one',0)");
  h.context.pendingRemovals.set(key,{id:'one',generation:0,beforeRevision:40,afterReadSequence:0,status:'unknown',revision:null,movementVersion:0});
  h.context.request=async path=>{assert.equal(path,'/state');return f.initial;};
  await h.run('saveSettings()');
  assert.equal(h.context.worldConnectionGeneration,1);
  assert.equal(h.context.pendingRemovals.size,0);
 }
});
test('box selection uses projected object centers and includes occluded objects',()=>{
 const h=selectionHarness();
 h.context.THREE.Vector3=class {
  constructor(x,y,z){this.x=x;this.y=y;this.z=z;}
  project(){return this;}
 };
 h.run('selectObjectsInBox({x:25,y:25},{x:75,y:75},false)');
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),['one','two']);
});

test('group move preview preserves relative positions and remains local until Apply',()=>{
 const h=rendererHarness();
 const first={id:'one',position:{x:0,y:1,z:0}};
 const second={id:'two',position:{x:3,y:1,z:2}};
 const positions={one:{...first.position},two:{...second.position}};
 h.context.positions=positions;
 h.context.ghosts=new Map([
  ['one',{position:{set(x,y,z){Object.assign(positions.one,{x,y,z});}}}],
  ['two',{position:{set(x,y,z){Object.assign(positions.two,{x,y,z});}}}],
 ]);
 h.context.placementPosition=()=>({x:5,y:1,z:3});
 h.context.first=first;h.context.second=second;
 h.element('move-snap-enabled').checked=false;
 h.context.inspectorDirty=false;
 h.load('function setMovePreviewPosition(', 'function refreshMovePreview(');
 h.run("let sends=[];function command(body){sends.push(body)};let movePreview={objectId:'one',object:first,objects:[first,second],ghost:ghosts.get('one'),ghosts,plane:'xz'}");
 h.run("setMovePreviewPosition(movePreview,{point:{x:5,y:1,z:3},surface:null})");
 assert.deepEqual(JSON.parse(h.run('JSON.stringify(positions)')),{one:{x:5,y:1,z:3},two:{x:8,y:1,z:5}});
 assert.deepEqual(JSON.parse(h.run('JSON.stringify(movePreview.changes)')),[
  {id:'one',position:{x:5,y:1,z:3},expectedPosition:{x:0,y:1,z:0}},
  {id:'two',position:{x:8,y:1,z:5},expectedPosition:{x:3,y:1,z:2}},
 ]);
 assert.equal(h.run('sends.length'),0);
});

test('multi-selection marks read-only members and caps selected stable IDs at 32',()=>{
 const h=selectionHarness();
 h.run("selectObject('one');selectObject('two',false,true)");
 assert.equal(h.element('selection-label').textContent,'2 shapes selected · 1 read-only');
 assert.equal(h.run("selectionBoxes.get('two').color"),'#aab7bd');
 assert.equal(h.element('remove').disabled,true);
 for(let i=1;i<=31;i++){
  const object={id:'extra-'+i,type:'block',ownerId:'alice',position:{x:i,y:0,z:0},size:{x:1,y:1,z:1}};
  h.context.objectData.set(object.id,object);h.context.meshes.set(object.id,{id:object.id});
  h.run("selectObject('"+object.id+"',false,true)");
 }
 assert.equal(h.run('selectedIds.size'),32);
 assert.equal(h.run("selectedIds.has('extra-31')"),false);
 assert.match(h.element('selection-label').textContent,/32 shapes selected/);
 assert.match(h.element('group-move-status').textContent,/limited to 32/);
});

test('Apply submits one atomic group command and waits for server confirmation',async()=>{
 const h=rendererHarness();
 h.run(`let movePreview={objects:[{id:'one'},{id:'two'}],changes:[
  {id:'one',position:{x:2,y:1,z:0},expectedPosition:{x:0,y:1,z:0}},
  {id:'two',position:{x:5,y:1,z:2},expectedPosition:{x:3,y:1,z:2}}
 ]},settingsGeneration=0,editing=false,commands=[];
 function clearMovePreview(){movePreview=null}
 async function command(body){commands.push(body);return {objects:body.changes.map(change=>({id:change.id,position:change.position}))}}
 async function request(){throw new Error('Unexpected refresh')}
 function renderWorld(){}
 function feedback(){}
`);
 h.load('async function applyGroupMove()', "$('group-move-apply').addEventListener");
 await h.run('applyGroupMove()');
 assert.equal(h.run('commands.length'),1);
 assert.equal(h.run('commands[0].type'),'move_group');
 assert.equal(h.run('commands[0].changes.length'),2);
 assert.equal(h.element('group-move-status').textContent,'The server confirmed all 2 shapes moved in one update.');
});

test('Apply does not retry when the group outcome is unconfirmed',async()=>{
 const h=rendererHarness();
 h.run(`const oldObjects=[{id:'one',position:{x:0,y:1,z:0}},{id:'two',position:{x:3,y:1,z:2}}];
 let movePreview={objects:oldObjects,changes:[
  {id:'one',position:{x:2,y:1,z:0},expectedPosition:oldObjects[0].position},
  {id:'two',position:{x:5,y:1,z:2},expectedPosition:oldObjects[1].position}
 ]},settingsGeneration=0,editing=false,commands=[];
 function clearMovePreview(){movePreview=null}
 async function command(body){commands.push(body);throw new Error('Object two changed since it was read.')}
 async function request(){return {revision:4,objects:oldObjects}}
 function renderWorld(){}
 function feedback(){}
`);
 h.load('async function applyGroupMove()', "$('group-move-apply').addEventListener");
 await h.run('applyGroupMove()');
 assert.equal(h.run('commands.length'),1);
 assert.match(h.element('group-move-status').textContent,/no retry was sent/i);
});


test('plain click on a selected group member collapses selection to that shape',()=>{
 const h=selectionHarness();
 h.run("selectObject('one');selectObject('two',false,true)");
 h.run("finishObjectDrag({pointerId:1,clientX:0,clientY:0,ctrlKey:false,metaKey:false})");
 assert.deepEqual(JSON.parse(h.run('JSON.stringify([...selectedIds])')),['one']);
 assert.equal(h.run('selectedId'),'one');
});

test('group move preview references only controls present in the renderer document',()=>{
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 const source=readFileSync(new URL('../src/renderer.mjs',import.meta.url),'utf8');
 const start=source.indexOf('function setMovePreviewPosition(');
 const end=source.indexOf('function refreshMovePreview(',start);
 assert.ok(start>=0&&end>start);
 const functionBody=source.slice(start,end);
 const documentIds=new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match=>match[1]));
 for(const [,id] of functionBody.matchAll(/\$\('([^']+)'\)/g)) {
  assert.ok(documentIds.has(id),`missing renderer element #${id}`);
 }
});
