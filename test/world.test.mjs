import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyWorld,applyCommand,applyWorldActions,applyBlueprintPlacement,createWorldBlueprint,createWorldBlueprintVersion,previewBlueprintPlacement,validateWorld,migrateWorld,validateCatalog,worldCatalog,worldSchema,previewWorldAction,applyWorldAction,activateWorldCapability,mechanics} from '../src/world.mjs';
const builder={id:'alice',role:'builder'};
const build={type:'build',objectType:'block',position:{x:0,y:1,z:0}};
function activeLampWorld(state=emptyWorld()) {
 if(worldCatalog(state).capabilities.find(entry=>entry.id==='lamp').actions.includes('build'))return state;
 return activateWorldCapability(state,{id:'root',role:'admin'},{operationId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  worldId:state.worldId,catalogVersion:state.catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1}).state;
}

test('version-three worlds have distinct persisted identity and migrate legacy mechanics without loss',()=>{
 const first=emptyWorld(),second=emptyWorld();
 assert.equal(first.version,8);assert.equal(first.catalogVersion,1);assert.deepEqual(first.projects,[]);assert.deepEqual(first.blueprints,[]);assert.deepEqual(first.activations,[]);assert.notEqual(first.worldId,second.worldId);
 assert.deepEqual(first.catalog.map(item=>item.id),mechanics);
 const objects=[
  ...['block','bridge','port','door','gate','button','lamp'].map(objectType=>({objectType,position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'})),
  {objectType:'sign',position:{x:0,y:1,z:0},size:{x:3,y:2,z:.5},color:'#123456',text:'Old sign'},
  {objectType:'beacon',position:{x:0,y:1,z:0},size:{x:1,y:4,z:1},color:'#123456',name:'Old beacon'},
  {objectType:'stairs',position:{x:0,y:1,z:0},size:{x:8,y:2,z:4},color:'#123456',direction:'east'},
  {objectType:'ramp',position:{x:0,y:1,z:0},size:{x:4,y:2,z:8},color:'#123456',direction:'north'},
 ];
 const world=applyCommand(activeLampWorld(first),builder,{type:'build_group',objects}).state;
 const withPlayer=applyCommand(world,builder,{type:'move',position:{x:3,y:0,z:4}}).state;
 const legacy={...withPlayer,version:1};delete legacy.worldId;delete legacy.catalogVersion;delete legacy.catalog;
 const migrated=migrateWorld(legacy);
 assert.equal(migrated.version,8);assert.equal(migrated.catalogVersion,1);assert.deepEqual(migrated.projects,[]);assert.deepEqual(migrated.blueprints,[]);assert.equal(migrated.activations.length,1);assert.equal(migrated.activations[0].capabilityId,'lamp');assert.equal(migrated.activations[0].revision,migrated.revision);assert.notEqual(migrated.worldId,first.worldId);
 assert.equal(migrated.revision,withPlayer.revision);assert.deepEqual(migrated.objects,withPlayer.objects);
 assert.deepEqual(migrated.players,withPlayer.players);assert.deepEqual(migrated.lighting,withPlayer.lighting);
 assert.equal(migrateWorld(migrated).worldId,migrated.worldId);validateWorld(migrated);
});
test('catalog schemas and previews preserve mechanic-specific fields and do not mutate the world',()=>{
 const world=emptyWorld(),catalog=worldCatalog(world);
 assert.equal(catalog.worldId,world.worldId);assert.equal(catalog.catalogVersion,1);
 const binding={worldId:world.worldId,catalogVersion:1,action:'build'};
 const stairs=worldSchema(world,{...binding,capabilityId:'stairs'});
 assert.deepEqual(stairs.inputSchema.required,['position','size','color','direction']);
 const sign=worldSchema(world,{...binding,capabilityId:'sign'});
 assert.deepEqual(sign.inputSchema.required,['position','size','color','text']);
 const beacon=worldSchema(world,{...binding,capabilityId:'beacon'});
 assert.deepEqual(worldCatalog(world).activations,[]);
 assert.equal(worldCatalog(world).capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 assert.throws(()=>worldSchema(world,{...binding,capabilityId:'lamp'}),{code:'capability_not_activated'});
 assert.deepEqual(beacon.inputSchema.required,['position','size','color','name']);
 const action={...binding,capabilityId:'stairs',input:{position:{x:0,y:1,z:0},size:{x:8,y:2,z:4},color:'#123456',direction:'east'}};
 const preview=previewWorldAction(world,builder,action);
 assert.deepEqual(preview.preview,{objectType:'stairs',position:action.input.position,size:action.input.size,color:action.input.color,direction:'east'});
 assert.deepEqual(preview.apply,action);assert.equal(world.revision,0);assert.equal(world.objects.length,0);
 assert.equal(JSON.stringify(preview).includes('ownerId'),false);assert.equal(JSON.stringify(preview).includes('"id"'),false);
 const applied=applyWorldAction(world,builder,preview.apply);
 assert.equal(applied.result.revision,1);assert.equal(applied.result.object.ownerId,'alice');
 assert.equal(applied.result.object.direction,'east');assert.equal(applied.state.objects.length,1);
 assert.throws(()=>previewWorldAction(world,builder,{...action,input:{...action.input,ownerId:'bob'}}),{code:'schema_mismatch'});
 assert.throws(()=>previewWorldAction(world,{id:'viewer',role:'viewer'},action),{code:'forbidden'});
});
test('lamp build catalog action is unavailable until activation and keeps its catalog version',()=>{
 const world=emptyWorld(),admin={id:'root',role:'admin'};
 const lamp={worldId:world.worldId,catalogVersion:world.catalogVersion,capabilityId:'lamp',action:'build'};
 const installed=[{capabilityId:'lamp',action:'build',actionVersion:1}];
 assert.deepEqual(worldCatalog(world).installedActions,installed);
 assert.equal(worldCatalog(world).capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),false);
 assert.throws(()=>worldSchema(world,lamp),{code:'capability_not_activated'});
 assert.throws(()=>applyCommand(world,builder,{type:'build',objectType:'lamp',position:{x:0,y:1,z:0},size:{x:.5,y:2,z:.5}}),{code:'capability_not_activated'});
 const update=activateWorldCapability(world,admin,{operationId:'55555555-5555-4555-8555-555555555555',...lamp,actionVersion:1});
 assert.equal(update.state.catalogVersion,world.catalogVersion);
 assert.equal(worldCatalog(update.state).capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),true);
 assert.deepEqual(worldCatalog(update.state).installedActions,installed);
 assert.equal(worldSchema(update.state,lamp).actionVersion,1);
 const preview=previewWorldAction(update.state,{id:'alice',role:'builder'},
  {...lamp,input:{position:{x:0,y:1,z:0},size:{x:.5,y:2,z:.5},color:'#123456'}});
 assert.equal(preview.preview.objectType,'lamp');assert.equal(update.state.objects.length,0);
 assert.equal(applyCommand(update.state,builder,{type:'build',objectType:'lamp',position:{x:0,y:1,z:0},size:{x:.5,y:2,z:.5}}).result.object.type,'lamp');
});

test('v6 migration keeps the catalog version and existing lamp build access',()=>{
 const source={...emptyWorld(),version:6,catalogVersion:23,revision:0,objects:[
  {id:'legacy-lamp',type:'lamp',position:{x:1,y:0,z:0},size:{x:.5,y:2,z:.5},color:'#123456',ownerId:'alice',
   blocksMovement:false,supportsPlayer:false,on:false,intensity:2,range:8,usePolicy:'owner_admin',version:3},
 ]};
 const migrated=migrateWorld(source);
 assert.equal(migrated.version,8);assert.equal(migrated.catalogVersion,23);assert.equal(migrated.revision,0);
 assert.deepEqual(migrated.objects,source.objects);assert.equal(migrated.activations.length,1);assert.equal(migrated.activations[0].revision,0);
 assert.equal(worldCatalog(migrated).capabilities.find(entry=>entry.id==='lamp').actions.includes('build'),true);
});

test('legacy default catalog gains the button action once while a custom catalog is preserved',()=>{
 const world=emptyWorld();world.version=4;delete world.blueprints;world.catalogVersion=1;world.revision=3;
 const legacy={...world,catalog:world.catalog.map(({id})=>({id,actions:['build']}))};
 const migrated=migrateWorld(legacy);
 assert.equal(migrated.worldId,world.worldId);assert.equal(migrated.catalogVersion,2);
 assert.equal(migrated.revision,3);assert.deepEqual(migrated.catalog,emptyWorld().catalog);
 assert.equal(migrateWorld(migrated).catalogVersion,2);
 const custom={...legacy,catalogVersion:7,catalog:[{id:'button',actions:['build']},{id:'lamp',actions:['build']}]};
 const preserved=migrateWorld(custom);
 assert.deepEqual(preserved.catalog,custom.catalog);assert.equal(preserved.catalogVersion,7);
 assert.equal(preserved.version,8);assert.deepEqual(preserved.blueprints,[]);assert.equal(preserved.activations.length,1);
});

test('button lamp rule uses a typed catalog preview and remains outside project Apply',()=>{
 let state=activeLampWorld();
 state=applyCommand(state,builder,{type:'build',objectType:'lamp',position:{x:1,y:0,z:0},size:{x:.5,y:.5,z:.5}}).state;
 state=applyCommand(state,builder,{type:'build',objectType:'button',position:{x:0,y:0,z:0},size:{x:.5,y:.5,z:.25}}).state;
 const button=state.objects.find(object=>object.type==='button'),lamp=state.objects.find(object=>object.type==='lamp');
 const binding={worldId:state.worldId,catalogVersion:state.catalogVersion,capabilityId:'button',action:'configure_lamp_rule'};
 const schema=worldSchema(state,binding);
 assert.deepEqual(schema.inputSchema.required,['buttonId','rule','expectedVersion','expectedTargetVersion','expected']);
 assert.equal(schema.inputSchema.additionalProperties,false);
 const action={...binding,input:{buttonId:button.id,rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:button.version,expectedTargetVersion:lamp.version,expected:{rule:null}}};
 const before=structuredClone(state),preview=previewWorldAction(state,builder,action);
 assert.deepEqual(preview.preview,{kind:'button_lamp_rule',buttonId:button.id,rule:action.input.rule});
 assert.deepEqual(preview.apply,action);assert.deepEqual(state,before);
 assert.throws(()=>previewWorldAction(state,builder,{...action,worldId:'00000000-0000-4000-8000-000000000000'}),{code:'wrong_world'});
 assert.throws(()=>previewWorldAction(state,builder,{...action,catalogVersion:state.catalogVersion+1}),{code:'stale_version'});
 assert.throws(()=>previewWorldAction(state,{id:'bob',role:'viewer'},action),{code:'forbidden'});
 const applied=applyWorldAction(state,builder,preview.apply);
 assert.equal(applied.result.object.rule.lampId,lamp.id);assert.equal(applied.result.object.lastRun??null,null);
 assert.equal(applied.state.revision,state.revision+1);assert.equal(state.objects.find(object=>object.id===button.id).rule,undefined);
 assert.throws(()=>applyWorldActions(state,builder,{worldId:state.worldId,catalogVersion:state.catalogVersion,
  actions:[{capabilityId:'button',action:'configure_lamp_rule',input:action.input}]}),{code:'schema_mismatch'});
});

test('project catalog actions apply a group in one revision and reject stale or unauthorized requests',()=>{
 const state=emptyWorld(),action=(capabilityId,x)=>({capabilityId,action:'build',input:{position:{x,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'}});
 const payload={worldId:state.worldId,catalogVersion:state.catalogVersion,actions:[action('block',0),action('bridge',4)]};
 const applied=applyWorldActions(state,builder,payload);
 assert.equal(applied.result.revision,1);assert.equal(applied.result.objects.length,2);assert.equal(applied.state.revision,1);
 assert.equal(state.objects.length,0);assert.deepEqual(applied.state.objects.map(object=>object.ownerId),['alice','alice']);
 assert.throws(()=>applyWorldActions(state,builder,{...payload,worldId:'00000000-0000-4000-8000-000000000000'}),{code:'wrong_world'});
 assert.throws(()=>applyWorldActions(state,builder,{...payload,catalogVersion:2}),{code:'stale_version'});
 assert.throws(()=>applyWorldActions(state,{id:'viewer',role:'viewer'},payload),{code:'forbidden'});
 assert.throws(()=>applyWorldActions(state,builder,{...payload,actions:[{...payload.actions[0],input:{...payload.actions[0].input,ownerId:'bob'}}]}),{code:'schema_mismatch'});
 assert.equal(state.revision,0);assert.deepEqual(state.objects,[]);
});
test('version two migration preserves its world identity and all existing shared state',()=>{
 const v2=emptyWorld();v2.version=2;delete v2.projects;
 v2.revision=4;v2.objects=[{id:'legacy',type:'port',position:{x:1,y:0,z:2},size:{x:12,y:1,z:8},color:'#abcdef',ownerId:'alice',blocksMovement:true,supportsPlayer:true}];
 const migrated=migrateWorld(v2);
 assert.equal(migrated.version,8);assert.equal(migrated.worldId,v2.worldId);assert.equal(migrated.catalogVersion,v2.catalogVersion);
 assert.equal(migrated.revision,4);assert.deepEqual(migrated.objects,v2.objects);assert.deepEqual(migrated.projects,[]);assert.deepEqual(migrated.blueprints,[]);assert.equal(migrated.activations.length,1);assert.equal(migrated.activations[0].catalogVersion,v2.catalogVersion);assert.equal(migrated.activations[0].revision,v2.revision);assert.equal(worldCatalog(migrated).capabilities.find(item=>item.id==='lamp').actions.includes('build'),true);
});
test('catalog validation rejects malformed and duplicate capabilities',()=>{
 const catalog=emptyWorld().catalog;
 assert.deepEqual(validateCatalog(catalog),catalog);
 assert.deepEqual(validateCatalog([{id:'button',actions:['build','configure_lamp_rule']}]),[{id:'button',actions:['build','configure_lamp_rule']}]);
 assert.throws(()=>validateCatalog([{id:'lamp',actions:['configure_lamp_rule']}]),{code:'catalog_unavailable'});
 assert.throws(()=>validateCatalog([...catalog,{id:'block',actions:['build']}]),{code:'catalog_unavailable'});
 assert.throws(()=>validateCatalog([{id:'future',actions:['execute']}]),{code:'catalog_unavailable'});
 assert.throws(()=>validateCatalog([{id:'../unsafe',actions:['build']}]),{code:'catalog_unavailable'});
});

test('build is immutable and ownership is server-derived',()=>{
 const original=emptyWorld(); const {state,result}=applyCommand(original,builder,{...build,ownerId:'bob'});
 assert.equal(original.objects.length,0); assert.equal(state.objects[0].ownerId,'alice'); assert.equal(result.revision,1); validateWorld(state);
});
test('build_group applies a complete approved set in one revision and rejects invalid sets atomically',()=>{
 const objects=[
  {objectType:'block',position:{x:0,y:1,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'stairs',direction:'east',position:{x:8,y:1,z:0},size:{x:8,y:2,z:4},color:'#654321'},
 ];
 const original=emptyWorld();
 const {state,result}=applyCommand(original,builder,{type:'build_group',objects});
 assert.equal(result.revision,1);assert.equal(result.objects.length,2);assert.equal(state.revision,1);
 assert.deepEqual(state.objects.map(object=>object.ownerId),['alice','alice']);
 assert.deepEqual(state.objects.map(object=>object.type),['block','stairs']);
 assert.equal(original.objects.length,0);validateWorld(state);
 const before=structuredClone(state);
 assert.throws(()=>applyCommand(state,builder,{type:'build_group',objects:[objects[0],{...objects[1],direction:'up'}]}),{code:'invalid_direction'});
 assert.deepEqual(state,before);
 assert.throws(()=>applyCommand(state,{id:'viewer',role:'viewer'},{type:'build_group',objects}),{code:'forbidden'});
 assert.deepEqual(state,before);
});

test('permissions and unknown mechanics fail closed',()=>{
 assert.throws(()=>applyCommand(emptyWorld(),{id:'x',role:'viewer'},build),{code:'forbidden'});
 assert.throws(()=>applyCommand(emptyWorld(),builder,{...build,objectType:'nuclear-port'}),{code:'new_mechanic_required'});
 const {state}=applyCommand(emptyWorld(),builder,build), remove={type:'remove',id:state.objects[0].id};
 assert.throws(()=>applyCommand(state,{id:'bob',role:'builder'},remove),{code:'forbidden'});
 assert.equal(applyCommand(state,{id:'root',role:'admin'},remove).state.objects.length,0);
});
test('vectors, colors and corrupt saved data are rejected',()=>{
 for(const x of [NaN,Infinity,1001,'1']) assert.throws(()=>applyCommand(emptyWorld(),builder,{...build,position:{x,y:0,z:0}}));
 assert.throws(()=>applyCommand(emptyWorld(),builder,{...build,size:{x:0,y:1,z:1}}));
 assert.throws(()=>applyCommand(emptyWorld(),builder,{...build,color:'red<script>'}));
 assert.throws(()=>validateWorld({version:2,revision:0,objects:[],players:[]}));
});
test('move updates only the authenticated player and keeps height server-owned',()=>{
 const state=applyCommand(emptyWorld(),builder,{type:'move',position:{x:.5,y:2,z:.5}}).state;
 assert.deepEqual(state.players,[{id:'alice',position:{x:.5,y:0,z:.5},velocityY:0}]);
});
test('update changes only supplied fields and preserves object identity',()=>{
 const {state}=applyCommand(emptyWorld(),builder,build), original=state.objects[0];
 const updated=applyCommand(state,builder,{type:'update',id:original.id,position:{x:4,y:2,z:5},size:{x:3,y:4,z:5},color:'#abcdef'});
 assert.equal(updated.result.revision,2);assert.equal(updated.result.object.id,original.id);assert.equal(updated.result.object.ownerId,'alice');assert.equal(updated.result.object.type,'block');
 assert.deepEqual(updated.result.object.position,{x:4,y:2,z:5});assert.deepEqual(updated.result.object.size,{x:3,y:4,z:5});assert.equal(updated.result.object.color,'#abcdef');assert.equal(state.objects[0].color,'#c8a570');
 const partial=applyCommand(updated.state,builder,{type:'update',id:original.id,color:'#123456'});
 assert.deepEqual(partial.result.object.position,updated.result.object.position);assert.deepEqual(partial.result.object.size,updated.result.object.size);validateWorld(partial.state);
});
test('update checks owner, admin, viewer and missing object',()=>{
 const {state}=applyCommand(emptyWorld(),builder,build), command={type:'update',id:state.objects[0].id,color:'#123456'};
 for (const actor of [{id:'bob',role:'builder'},{id:'alice',role:'viewer'}]) assert.throws(()=>applyCommand(state,actor,command),{code:'forbidden'});
 assert.equal(applyCommand(state,{id:'root',role:'admin'},command).result.object.color,'#123456');
 assert.throws(()=>applyCommand(state,builder,{...command,id:'missing'}),{code:'not_found'});
});
test('update rejects invalid or immutable fields without partial mutation',()=>{
 const {state}=applyCommand(emptyWorld(),builder,build), base={type:'update',id:state.objects[0].id};
 for(const patch of [{},{ownerId:'bob'},{objectType:'port'},{color:'red'},{color:null},{size:{x:0,y:1,z:1}},{position:{x:Infinity,y:1,z:1}},{position:null},{position:{x:2,y:3,z:4},color:'invalid'},{blocksMovement:'false'},{supportsPlayer:0}]) {
   const snapshot=structuredClone(state);assert.throws(()=>applyCommand(state,builder,{...base,...patch}));assert.deepEqual(state,snapshot);
 }
});
test('update preconditions reject stale fields atomically but allow unrelated edits',()=>{
 const {state}=applyCommand(emptyWorld(),builder,build), object=state.objects[0];
 const changed=applyCommand(state,builder,{type:'update',id:object.id,color:'#123456',expected:{color:object.color}}).state;
 assert.throws(()=>applyCommand(changed,builder,{type:'update',id:object.id,color:'#abcdef',position:{x:8,y:2,z:3},expected:{color:object.color,position:object.position}}),{code:'conflict',status:409});
 assert.deepEqual(changed.objects[0].position,object.position);
 const moved=applyCommand(changed,builder,{type:'update',id:object.id,position:{x:8,y:2,z:3},expected:{position:object.position}});
 assert.equal(moved.result.object.color,'#123456');assert.equal(moved.result.object.position.x,8);
 for(const expected of [null,{},[],{size:object.size},{color:object.color,size:object.size}]) assert.throws(()=>applyCommand(state,builder,{type:'update',id:object.id,color:'#abcdef',expected}),{code:'invalid_command'});
});

function move(world, position, jump = false) {
 return applyCommand(world,builder,{type:'move',position,jump}).state;
}
function physicsWorld({position={x:3,y:1,z:0},size={x:2,y:2,z:2},blocksMovement=true,supportsPlayer=true}={}) {
 let world=applyCommand(emptyWorld(),builder,{type:'build',objectType:'block',position,size}).state;
 const object=world.objects[0];
 if(!blocksMovement||!supportsPlayer) world=applyCommand(world,builder,{type:'update',id:object.id,blocksMovement,supportsPlayer,expected:{blocksMovement:true,supportsPlayer:true}}).state;
 return move(world,{x:0,y:0,z:0});
}
function player(world) { return world.players.find(item=>item.id==='alice'); }

test('each object type stores explicit collision and walkable-top defaults',()=>{
 const expected={block:{blocksMovement:true,supportsPlayer:true},bridge:{blocksMovement:true,supportsPlayer:true},port:{blocksMovement:true,supportsPlayer:true}};
 for(const [objectType,properties] of Object.entries(expected)) {
  const world=applyCommand(emptyWorld(),builder,{type:'build',objectType,position:{x:0,y:1,z:0}}).state;
  assert.deepEqual({blocksMovement:world.objects[0].blocksMovement,supportsPlayer:world.objects[0].supportsPlayer},properties);
 }
});

test('legacy saves gain deterministic physics defaults without losing world data',()=>{
 const legacy={version:1,revision:7,objects:[{id:'old-block',type:'block',position:{x:2,y:1,z:3},size:{x:2,y:2,z:2},color:'#c8a570',ownerId:'alice'}],players:[{id:'alice',position:{x:4,y:1,z:5}}]};
 const restored=validateWorld(legacy);
 assert.equal(restored.objects.length,1);
 assert.equal(restored.objects[0].id,'old-block');
 assert.deepEqual({blocksMovement:restored.objects[0].blocksMovement,supportsPlayer:restored.objects[0].supportsPlayer},{blocksMovement:true,supportsPlayer:true});
 assert.equal(restored.players[0].id,'alice');
 assert.equal(restored.players[0].position.y,0);
 assert.equal(restored.players[0].velocityY,0);
});

test('physics properties are boolean, editable with preconditions, and persisted in validated state',()=>{
 let world=applyCommand(emptyWorld(),builder,{type:'build',objectType:'block',position:{x:0,y:1,z:0}}).state;
 const object=world.objects[0];
 const changed=applyCommand(world,builder,{type:'update',id:object.id,blocksMovement:false,supportsPlayer:false,expected:{blocksMovement:true,supportsPlayer:true}});
 assert.equal(changed.result.object.blocksMovement,false);
 assert.equal(changed.result.object.supportsPlayer,false);
 assert.equal(validateWorld(changed.state).objects[0].supportsPlayer,false);
 assert.throws(()=>applyCommand(changed.state,builder,{type:'update',id:object.id,blocksMovement:'false',expected:{blocksMovement:false}}),{code:'invalid_command'});
 assert.throws(()=>validateWorld({...changed.state,objects:[{...changed.result.object,blocksMovement:0}]}),{code:'invalid_state'});
});

test('movement follows level ground and ignores arbitrary requested height',()=>{
 const world=move(emptyWorld(),{x:.5,y:99,z:0});
 assert.deepEqual(player(world).position,{x:.5,y:0,z:0});
});

test('a solid object blocks walking and repeated large requests cannot tunnel through it',()=>{
 let world=physicsWorld();
 for(let i=0;i<12;i++) world=move(world,{x:10,y:500,z:0});
 assert.ok(player(world).position.x<1.7,JSON.stringify(player(world).position));
 assert.equal(player(world).position.y,0);
});

test('a solid edge blocks one axis while allowing movement to slide along the other',()=>{
 let world=physicsWorld({position:{x:1,y:1,z:0},size:{x:1,y:2,z:8}});
 world=move(world,{x:2,y:0,z:1});
 assert.ok(player(world).position.x<.2);
 assert.ok(player(world).position.z>.4);
});

test('an object with collision disabled does not impede movement',()=>{
 let world=physicsWorld({blocksMovement:false});
 for(let i=0;i<8;i++) world=move(world,{x:10,y:0,z:0});
 assert.ok(player(world).position.x>4,JSON.stringify(player(world).position));
});

test('solid objects block a jump from passing through their underside',()=>{
 let world=physicsWorld({position:{x:0,y:3,z:0},size:{x:2,y:2,z:2}});
 world=move(world,{x:0,y:0,z:0},true);
 assert.ok(player(world).position.y<=0.38+1e-6,JSON.stringify(player(world)));
 assert.equal(player(world).velocityY,0);
});

test('jumping can land on an enabled top surface but not stand on a disabled one',()=>{
 let supported=physicsWorld();
 supported=move(supported,{x:1.25,y:0,z:0},true);
 supported=move(supported,{x:2.5,y:0,z:0});
 supported=move(supported,{x:2.5,y:0,z:0});
 assert.equal(player(supported).position.y,2);

 let unsupported=physicsWorld({supportsPlayer:false});
 unsupported=move(unsupported,{x:1.25,y:0,z:0},true);
 unsupported=move(unsupported,{x:2.5,y:0,z:0});
 unsupported=move(unsupported,{x:2.5,y:0,z:0});
 unsupported=move(unsupported,{x:2.5,y:0,z:0});
 unsupported=move(unsupported,{x:2.5,y:0,z:0});
 assert.equal(player(unsupported).position.y,0);
});

test('a jump from a blocked face can clear and land on a supported top',()=>{
 let world=applyCommand(emptyWorld(),builder,{type:'build',objectType:'block',position:{x:16,y:1,z:0}}).state;
 for(let i=0;i<12;i++) world=applyCommand(world,builder,{type:'move',position:{x:14.68,y:0,z:0}},.25).state;
 assert.ok(Math.abs(player(world).position.x-14.68)<1e-6,JSON.stringify(player(world)));

 world=applyCommand(world,builder,{type:'move',position:{x:15.93,y:0,z:0},jump:true},.25).state;
 assert.equal(player(world).position.x,14.68,'the solid side blocks horizontal movement until the jump clears it');
 assert.ok(player(world).position.y>0);
 world=applyCommand(world,builder,{type:'move',position:{x:17.18,y:0,z:0}},.25).state;
 assert.ok(player(world).position.x>15,JSON.stringify(player(world)));
 assert.ok(player(world).position.y>2,JSON.stringify(player(world)));
 world=applyCommand(world,builder,{type:'move',position:{x:17.18,y:0,z:0}},.25).state;
 assert.equal(player(world).position.y,2,JSON.stringify(player(world)));
});

test('jump cannot restart in the air and falling from an edge reaches lower ground',()=>{
 let airborne=move(emptyWorld(),{x:0,y:0,z:0},true);
 const firstHeight=player(airborne).position.y;
 airborne=move(airborne,{x:0,y:100,z:0},true);
 assert.ok(player(airborne).position.y>firstHeight);
 assert.ok(player(airborne).position.y<3.5);

 let platform=physicsWorld({position:{x:0,y:1,z:0},size:{x:2,y:2,z:2}});
 platform=move(platform,{x:0,y:0,z:0},true);
 platform=move(platform,{x:0,y:0,z:0});
 platform=move(platform,{x:0,y:0,z:0});
 assert.equal(player(platform).position.y,2);
 for(let i=0;i<8;i++) platform=move(platform,{x:10,y:0,z:0});
 assert.equal(player(platform).position.y,0);
});


test('manual and agent movement share a speed cap and stay on the island',()=>{
 const alice={id:'alice',role:'builder'}, bob={id:'bob',role:'builder'};
 const command={type:'move',position:{x:1000,y:99,z:1000}};
 const manual=applyCommand(emptyWorld(),alice,command,.25).state.players[0].position;
 const agent=applyCommand(emptyWorld(),bob,command,.25).state.players[0].position;
 assert.deepEqual(agent,manual);
 assert.ok(Math.hypot(manual.x,manual.z)<=1.25+1e-6,JSON.stringify(manual));

 let world=applyCommand(emptyWorld(),alice,{type:'move',position:{x:0,y:0,z:0}},.25).state;
 for(let i=0;i<50;i++) world=applyCommand(world,alice,command,.25).state;
 assert.ok(player(world).position.x<=23.68+1e-6,JSON.stringify(player(world).position));
 assert.ok(player(world).position.x>23.6,JSON.stringify(player(world).position));
 for(let i=0;i<50;i++) world=applyCommand(world,alice,{type:'move',position:{x:-1000,y:0,z:0}},.25).state;
 assert.ok(player(world).position.x>=-23.68-1e-6,JSON.stringify(player(world).position));
 assert.ok(player(world).position.x< -23.6,JSON.stringify(player(world).position));
});

test('legacy objects and players outside the island remain intact while the player can recover inward',()=>{
 const legacy={version:1,revision:7,
  objects:[{id:'old-remote-object',type:'block',position:{x:500,y:1,z:-400},size:{x:2,y:2,z:2},color:'#c8a570',ownerId:'alice'}],
  players:[{id:'alice',position:{x:31,y:0,z:0},velocityY:0}]};
 let world=validateWorld(legacy);
 assert.deepEqual(world.objects[0].position,{x:500,y:1,z:-400});
 assert.deepEqual(player(world).position,{x:31,y:0,z:0});
 world=applyCommand(world,builder,{type:'move',position:{x:32,y:0,z:0}},.25).state;
 assert.equal(player(world).position.x,31,'outward movement from a legacy position is blocked without teleporting it');
 world=applyCommand(world,builder,{type:'move',position:{x:29.5,y:0,z:0}},.25).state;
 assert.ok(player(world).position.x<31,JSON.stringify(player(world).position));
 assert.ok(player(world).position.x>=29.75-1e-6,JSON.stringify(player(world).position));
 assert.deepEqual(world.objects[0].position,{x:500,y:1,z:-400});
});

test('movement rejects non-numeric, non-finite, and out-of-range coordinates',()=>{
 for(const x of [NaN,Infinity,-Infinity,1001,-1001,'1',null]){
  assert.throws(()=>applyCommand(emptyWorld(),builder,{type:'move',position:{x,y:0,z:0}}));
 }
});


function groupMoveWorld() {
 let state=emptyWorld();
 for(const position of [{x:0,y:1,z:0},{x:4,y:1,z:0},{x:4,y:1,z:3}]) {
  state=applyCommand(state,builder,{type:'build',objectType:'block',position}).state;
 }
 return state;
}
function groupMove(objects,delta={x:2,y:0,z:-1}) {
 return {type:'move_group',changes:objects.map(object=>({
  id:object.id,
  position:{x:object.position.x+delta.x,y:object.position.y+delta.y,z:object.position.z+delta.z},
  expectedPosition:object.position,
 }))};
}
test('group move applies one shared delta in one revision without mutating the input',()=>{
 const state=groupMoveWorld(), before=structuredClone(state), objects=state.objects;
 const moved=applyCommand(state,builder,groupMove(objects));
 assert.equal(moved.result.revision,state.revision+1);
 assert.deepEqual(moved.result.objects.map(object=>object.id),objects.map(object=>object.id));
 assert.deepEqual(moved.result.objects.map(object=>object.position),[
  {x:2,y:1,z:-1},{x:6,y:1,z:-1},{x:6,y:1,z:2},
 ]);
 assert.deepEqual(state,before);
 assert.deepEqual(moved.state.objects.map(object=>object.ownerId),['alice','alice','alice']);
});
test('group move rejects mixed ownership, missing IDs, stale positions, duplicates and oversized groups atomically',()=>{
 const base=groupMoveWorld(), carol={id:'carol',role:'builder'};
 const state=applyCommand(base,carol,{type:'build',objectType:'block',position:{x:8,y:1,z:0}}).state;
 const original=structuredClone(state), foreign=state.objects.at(-1);
 const aliceObjects=base.objects;
 const cases=[
  [groupMove([...aliceObjects.slice(0,1),foreign]),builder,'forbidden'],
  [{type:'move_group',changes:[...groupMove(aliceObjects.slice(0,2)).changes,{...groupMove([aliceObjects[2]]).changes[0],id:'missing'}]},builder,'not_found'],
  [{type:'move_group',changes:[{...groupMove(aliceObjects.slice(0,2)).changes[0],expectedPosition:{x:99,y:1,z:0}},groupMove(aliceObjects.slice(0,2)).changes[1]]},builder,'conflict'],
  [{type:'move_group',changes:[groupMove(aliceObjects.slice(0,2)).changes[0],groupMove(aliceObjects.slice(0,2)).changes[0]]},builder,'invalid_command'],
  [{type:'move_group',changes:[]},builder,'invalid_command'],
  [{type:'move_group',changes:Array.from({length:33},(_,index)=>({id:'shape-'+index,position:{x:0,y:1,z:0},expectedPosition:{x:0,y:1,z:0}}))},builder,'invalid_command'],
  [{...groupMove(aliceObjects.slice(0,2)),unexpected:true},builder,'invalid_command'],
 ];
 for(const [command,actor,code] of cases) {
  const snapshot=structuredClone(original);
  assert.throws(()=>applyCommand(snapshot,actor,command),{code});
  assert.deepEqual(snapshot,original,code);
 }
});


test('stairs and ramps are explicit world mechanics with a saved uphill direction',()=>{
 for(const [objectType,direction] of [['stairs','north'],['ramp','east']]){
  const {state,result}=applyCommand(emptyWorld(),builder,{type:'build',objectType,direction,position:{x:0,y:1,z:0},size:{x:4,y:2,z:8}});
  assert.ok(mechanics.includes(objectType));
  assert.equal(result.object.direction,direction);
  assert.deepEqual({blocksMovement:result.object.blocksMovement,supportsPlayer:result.object.supportsPlayer},{blocksMovement:true,supportsPlayer:true});
  assert.equal(validateWorld(state).objects[0].direction,direction);
 }
});

test('stairs and ramps reject invalid or missing directions and corrupt saved directions',()=>{
 for(const objectType of ['stairs','ramp']){
  for(const direction of [undefined,'up','north-east',null,1]){
   const command={type:'build',objectType,position:{x:0,y:1,z:0},size:{x:4,y:2,z:8}};
   if(direction!==undefined)command.direction=direction;
   assert.throws(()=>applyCommand(emptyWorld(),builder,command),{code:'invalid_direction'});
  }
  const corrupt={version:1,revision:1,objects:[{id:objectType,type:objectType,direction:'up',position:{x:0,y:1,z:0},size:{x:4,y:2,z:8},color:'#c8a570',ownerId:'alice',blocksMovement:true,supportsPlayer:true}],players:[]};
  assert.throws(()=>validateWorld(corrupt),{code:'invalid_state'});
 }
});

test('stairs and ramps reject geometry too steep for shared walking physics',()=>{
 const base={type:'build',position:{x:0,y:1,z:0}};
 assert.throws(()=>applyCommand(emptyWorld(),builder,{...base,objectType:'stairs',direction:'north',size:{x:8,y:2.01,z:4}}),{code:'invalid_shape_dimensions'});
 assert.throws(()=>applyCommand(emptyWorld(),builder,{...base,objectType:'ramp',direction:'north',size:{x:4,y:8.01,z:8}}),{code:'invalid_shape_dimensions'});
});

test('a north-facing ramp carries manual and agent movement up its continuous slope',()=>{
 const ramp={type:'build',objectType:'ramp',direction:'north',position:{x:0,y:1,z:10},size:{x:4,y:2,z:8}};
 const base=applyCommand(emptyWorld(),builder,ramp).state;
 base.players.push({id:'alice',position:{x:0,y:0,z:15},velocityY:0},{id:'bob',position:{x:0,y:0,z:15},velocityY:0});
 let manual=structuredClone(base), agent=structuredClone(base);
 for(let z=13.75;z>=6.25;z-=1.25){
  manual=move(manual,{x:0,y:0,z});
  agent=applyCommand(agent,{id:'bob',role:'builder'},{type:'move',position:{x:0,y:0,z}}).state;
 }
 const manualPlayer=player(manual), agentPlayer=agent.players.find(item=>item.id==='bob');
 assert.ok(manualPlayer.position.y>1.5,JSON.stringify(manualPlayer.position));
 assert.ok(manualPlayer.position.y<=2+1e-6,JSON.stringify(manualPlayer.position));
 assert.deepEqual(agentPlayer.position,manualPlayer.position);
});
test('stairs provide four equal walkable rises toward their saved cardinal direction',()=>{
 const stair={type:'build',objectType:'stairs',direction:'east',position:{x:10,y:1,z:0},size:{x:8,y:2,z:4}};
 let world=applyCommand(emptyWorld(),builder,stair).state;
 world.players.push({id:'alice',position:{x:5,y:0,z:0},velocityY:0});
 const heights=[];
 for(const x of [6.25,7.5,8.5,9.5,10.5,11.5,12.5,13.5]){
  world=move(world,{x,y:0,z:0});
  if([7.5,9.5,11.5,13.5].includes(x))heights.push(player(world).position.y);
 }
 assert.deepEqual(heights,[.5,1,1.5,2]);
});

test('stairs and ramps are walkable in every cardinal direction and ignore client Y',()=>{
 for(const objectType of ['stairs','ramp'])for(const direction of ['north','east','south','west']){
  let world=applyCommand(emptyWorld(),builder,{type:'build',objectType,direction,position:{x:0,y:1,z:0},size:{x:8,y:2,z:8}}).state;
  const start={north:{x:0,z:5},east:{x:-5,z:0},south:{x:0,z:-5},west:{x:5,z:0}}[direction];
  const target={north:{x:0,z:-3.5},east:{x:3.5,z:0},south:{x:0,z:3.5},west:{x:-3.5,z:0}}[direction];
  world.players.push({id:'alice',position:{...start,y:0},velocityY:0});
  for(let i=0;i<10;i++)world=move(world,{...target,y:500});
  assert.ok(player(world).position.y>1.5,objectType+' '+direction+' '+JSON.stringify(player(world).position));
  assert.ok(player(world).position.y<=2+1e-6,objectType+' '+direction+' '+JSON.stringify(player(world).position));
 }
});

test('stairs keep the player below a low ceiling until it is cleared',()=>{
 let world=applyCommand(emptyWorld(),builder,{type:'build',objectType:'stairs',direction:'east',position:{x:10,y:1,z:0},size:{x:8,y:2,z:4}}).state;
 world.objects.push({id:'low-ceiling',type:'block',position:{x:11,y:3.9,z:0},size:{x:2,y:1,z:4},color:'#c8a570',ownerId:'alice',blocksMovement:true,supportsPlayer:true});
 world.players.push({id:'alice',position:{x:5,y:0,z:0},velocityY:0});
 for(const x of [6.25,7.5,8.5,9.5,10.5,11.5,12.01])world=move(world,{x,y:500,z:0});
 const underCeiling=player(world);
 assert.ok(underCeiling.position.x<12,JSON.stringify(underCeiling));
 assert.equal(underCeiling.position.y,1.5,JSON.stringify(underCeiling));
 assert.ok(underCeiling.position.y+1.62<=3.4+1e-6,JSON.stringify(underCeiling));
 world=move(world,{x:12.5,y:500,z:0});
 const beyondCeiling=player(world);
 assert.ok(beyondCeiling.position.x>=12.32,JSON.stringify(beyondCeiling));
 assert.equal(beyondCeiling.position.y,2,JSON.stringify(beyondCeiling));
});

test('stairs require enough run for each tread to be sampled by movement steps',()=>{
 for(const direction of ['north','east','south','west']){
  const size=direction==='east'||direction==='west'?{x:.25,y:2,z:4}:{x:4,y:2,z:.25};
  assert.throws(()=>applyCommand(emptyWorld(),builder,{type:'build',objectType:'stairs',direction,position:{x:0,y:1,z:0},size}),{code:'invalid_shape_dimensions'});
 }
});

test('stair and ramp size edits cannot persist geometry beyond their traversal limits',()=>{
 const cases=[
  {objectType:'stairs',direction:'east',size:{x:8,y:2,z:4},invalidSize:{x:8,y:2.5,z:4}},
  {objectType:'ramp',direction:'north',size:{x:4,y:2,z:8},invalidSize:{x:4,y:2,z:1.5}},
 ];
 for(const item of cases){
  const built=applyCommand(emptyWorld(),builder,{type:'build',objectType:item.objectType,direction:item.direction,position:{x:0,y:1,z:0},size:item.size});
  const before=structuredClone(built.state);
  assert.throws(()=>applyCommand(built.state,builder,{type:'update',id:built.result.object.id,size:item.invalidSize,expected:{size:item.size}}),{code:'invalid_shape_dimensions'});
  assert.deepEqual(built.state,before);
 }
});

test('doors and gates persist an explicit, versioned open state without toggling on retry',()=>{
 const world=emptyWorld();
 const door=applyCommand(world,builder,{type:'build',objectType:'door',position:{x:0,y:1.5,z:0},size:{x:1.5,y:3,z:.25}});
 const gate=applyCommand(door.state,builder,{type:'build',objectType:'gate',position:{x:8,y:1,z:0},size:{x:4,y:2,z:.5}});
 assert.ok(mechanics.includes('door'));assert.ok(mechanics.includes('gate'));
 for(const object of gate.state.objects){
  assert.equal(object.state,'closed');
  assert.equal(object.usePolicy,'owner_admin');
  assert.equal(object.version,0);
  assert.equal(object.blocksMovement,true);
  assert.equal(object.supportsPlayer,false);
 }
 const opened=applyCommand(gate.state,builder,{type:'set_state',id:door.result.object.id,state:'open',expectedVersion:0});
 assert.equal(opened.result.object.state,'open');
 assert.equal(opened.result.object.blocksMovement,false);
 assert.equal(opened.result.object.version,1);
 const retry=applyCommand(opened.state,builder,{type:'set_state',id:door.result.object.id,state:'open',expectedVersion:0});
 assert.equal(retry.result.revision,opened.result.revision);
 assert.equal(retry.result.object.version,1);
 assert.throws(()=>applyCommand(retry.state,builder,{type:'set_state',id:door.result.object.id,state:'closed',expectedVersion:0}),{code:'conflict',status:409});
 const closed=applyCommand(retry.state,builder,{type:'set_state',id:door.result.object.id,state:'closed',expectedVersion:1});
 assert.equal(closed.result.object.blocksMovement,true);
 assert.equal(closed.result.object.version,2);
 validateWorld(closed.state);
});

test('button links one stable target and access settings are owner/admin-controlled',()=>{
 let world=applyCommand(emptyWorld(),builder,{type:'build',objectType:'door',position:{x:2,y:1.5,z:0},size:{x:1.5,y:3,z:.25}}).state;
 const door=world.objects[0];
 world=applyCommand(world,builder,{type:'build',objectType:'button',position:{x:1,y:.25,z:0},size:{x:.5,y:.5,z:.25}}).state;
 const button=world.objects[1];
 assert.deepEqual({targetId:button.targetId,targetState:button.targetState,usePolicy:button.usePolicy,version:button.version},
  {targetId:null,targetState:'open',usePolicy:'owner_admin',version:0});
 world=applyCommand(world,builder,{type:'update',id:door.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}}).state;
 const linked=applyCommand(world,builder,{type:'update',id:button.id,targetId:door.id,targetState:'closed',usePolicy:'all_players',
  expected:{targetId:null,targetState:'open',usePolicy:'owner_admin'}});
 assert.equal(linked.result.object.targetId,door.id);
 assert.equal(linked.result.object.targetState,'closed');
 assert.equal(linked.result.object.usePolicy,'all_players');
 assert.equal(linked.result.object.version,1);
 const opened=applyCommand(linked.state,{id:'bob',role:'viewer'},{type:'set_state',id:door.id,state:'open',expectedVersion:1});
 assert.equal(opened.result.object.state,'open');
 assert.equal(opened.result.object.blocksMovement,false);
 assert.throws(()=>applyCommand(linked.state,{id:'bob',role:'viewer'},{type:'update',id:button.id,targetId:'another-door',expected:{targetId:door.id}}),{code:'forbidden'});
 assert.throws(()=>applyCommand(linked.state,builder,{type:'update',id:button.id,targetId:'missing',expected:{targetId:door.id}}),{code:'invalid_target'});
 validateWorld(linked.state);
});

test('closed doors block player movement and the open state makes the same passage traversable',()=>{
 let world=applyCommand(emptyWorld(),builder,{type:'build',objectType:'door',position:{x:2,y:1.5,z:0},size:{x:.5,y:3,z:.5}}).state;
 world=move(world,{x:0,y:0,z:0});
 for(let i=0;i<3;i++)world=move(world,{x:10,y:0,z:0});
 assert.ok(player(world).position.x<=1.43+1e-6,JSON.stringify(player(world).position));
 const opened=applyCommand(world,builder,{type:'set_state',id:world.objects[0].id,state:'open',expectedVersion:0});
 world=move(opened.state,{x:10,y:0,z:0});
 assert.ok(player(world).position.x>2,JSON.stringify(player(world).position));
});

test('legacy worlds receive the previous daylight values without changing saved objects',()=>{
 const saved={id:'legacy-block',type:'block',position:{x:2,y:1,z:3},size:{x:2,y:2,z:2},color:'#c8a570',ownerId:'alice'};
 const legacy=validateWorld({version:1,revision:7,objects:[saved],players:[]});
 assert.deepEqual(legacy.lighting,{version:0,ambientIntensity:2.6,sunIntensity:3.1});
 assert.deepEqual(emptyWorld().lighting,legacy.lighting);
 assert.deepEqual({id:legacy.objects[0].id,color:legacy.objects[0].color,position:legacy.objects[0].position},
  {id:saved.id,color:saved.color,position:saved.position});
 assert.equal(legacy.objects.length,1);
});

test('lamps are bounded, persistent world objects with explicit versioned access-controlled state',()=>{
 let state=activeLampWorld();
 const built=applyCommand(state,builder,{type:'build',objectType:'lamp',position:{x:1,y:.5,z:0},size:{x:.5,y:.5,z:.5}});
 state=built.state;
 const lamp=built.result.object;
 assert.ok(mechanics.includes('lamp'));
 assert.deepEqual({on:lamp.on,intensity:lamp.intensity,range:lamp.range,usePolicy:lamp.usePolicy,version:lamp.version,blocksMovement:lamp.blocksMovement,supportsPlayer:lamp.supportsPlayer},
  {on:true,intensity:2,range:8,usePolicy:'owner_admin',version:0,blocksMovement:false,supportsPlayer:false});
 const configured=applyCommand(state,builder,{type:'update',id:lamp.id,intensity:3,range:12,usePolicy:'all_players',expected:{intensity:2,range:8,usePolicy:'owner_admin'}});
 assert.deepEqual({intensity:configured.result.object.intensity,range:configured.result.object.range,usePolicy:configured.result.object.usePolicy,version:configured.result.object.version},
  {intensity:3,range:12,usePolicy:'all_players',version:1});
 const switched=applyCommand(configured.state,{id:'bob',role:'viewer'},{type:'set_state',id:lamp.id,state:'off',expectedVersion:1});
 assert.equal(switched.result.object.on,false);
 assert.equal(switched.result.object.version,2);
 assert.throws(()=>applyCommand(switched.state,{id:'bob',role:'viewer'},{type:'set_state',id:lamp.id,state:'on',expectedVersion:1}),{code:'conflict',status:409});
 const sharedUse=applyCommand(switched.state,{id:'carol',role:'builder'},{type:'set_state',id:lamp.id,state:'on',expectedVersion:2});
 assert.equal(sharedUse.result.object.on,true);
 assert.equal(sharedUse.result.object.version,3);
 for(const changes of [{intensity:0},{intensity:4.01},{range:1},{range:17},{color:'transparent'}]){
  assert.throws(()=>applyCommand(state,builder,{type:'update',id:lamp.id,...changes,expected:Object.fromEntries(Object.keys(changes).map(key=>[key,lamp[key]]))}));
 }
 validateWorld(switched.state);
});

test('lamp owner_admin access denies nearby nonowners and allows a nearby admin',()=>{
 const built=applyCommand(activeLampWorld(),builder,{type:'build',objectType:'lamp',position:{x:1,y:.5,z:0},size:{x:.5,y:.5,z:.5}});
 const lamp=built.result.object, actors=[{id:'bob',role:'viewer'},{id:'carol',role:'builder'},{id:'root',role:'admin'}];
 const state=validateWorld({...built.state,players:actors.map(actor=>({id:actor.id,position:{x:0,y:0,z:0},velocityY:0}))});
 const command={type:'set_state',id:lamp.id,state:'off',expectedVersion:lamp.version}, before=structuredClone(state);
 assert.equal(lamp.usePolicy,'owner_admin');
 for(const actor of actors.slice(0,2)){
  assert.throws(()=>applyCommand(state,actor,command),{code:'forbidden',status:403});
  assert.deepEqual(state,before);
 }
 const switched=applyCommand(state,actors[2],command);
 assert.equal(switched.result.object.on,false);
 assert.equal(switched.result.object.version,lamp.version+1);
 assert.equal(switched.result.object.usePolicy,'owner_admin');
 assert.deepEqual(state,before);
});

test('lamp position and size edits require exact expected values',()=>{
 const built=applyCommand(activeLampWorld(),builder,{type:'build',objectType:'lamp',position:{x:1,y:1,z:1},size:{x:.5,y:2,z:.5}});
 const lamp=built.result.object;
 assert.throws(()=>applyCommand(built.state,builder,{type:'update',id:lamp.id,position:{x:2,y:1,z:1}}),{code:'invalid_command'});
 assert.throws(()=>applyCommand(built.state,builder,{type:'update',id:lamp.id,size:{x:.75,y:2,z:.5}}),{code:'invalid_command'});
 const moved=applyCommand(built.state,builder,{type:'update',id:lamp.id,position:{x:2,y:1,z:1},expected:{position:lamp.position}});
 assert.equal(moved.result.object.position.x,2);
 const resized=applyCommand(moved.state,builder,{type:'update',id:lamp.id,size:{x:.75,y:2,z:.5},expected:{size:lamp.size}});
 assert.equal(resized.result.object.size.x,.75);
 assert.throws(()=>applyCommand(resized.state,builder,{type:'update',id:lamp.id,size:{x:1,y:2,z:.5},expected:{size:lamp.size}}),{code:'conflict',status:409});
});

test('only an admin can set versioned world lighting within the documented ranges',()=>{
 const state=emptyWorld();
 assert.throws(()=>applyCommand(state,builder,{type:'set_lighting',ambientIntensity:1.2,sunIntensity:2,expectedVersion:0}),{code:'forbidden',status:403});
 const admin={id:'root',role:'admin'};
 const changed=applyCommand(state,admin,{type:'set_lighting',ambientIntensity:1.2,sunIntensity:2,expectedVersion:0});
 assert.deepEqual(changed.state.lighting,{version:1,ambientIntensity:1.2,sunIntensity:2});
 assert.throws(()=>applyCommand(changed.state,admin,{type:'set_lighting',ambientIntensity:2,sunIntensity:1.2,expectedVersion:0}),{code:'conflict',status:409});
 for(const [ambientIntensity,sunIntensity] of [[-1,1],[4.1,1],[1,-1],[1,5.1],[NaN,1],[1,Infinity]]){
  assert.throws(()=>applyCommand(state,admin,{type:'set_lighting',ambientIntensity,sunIntensity,expectedVersion:0}));
 }
});


test('lamp interaction also checks the server-owned use range',()=>{
 const built=applyCommand(activeLampWorld(),builder,{type:'build',objectType:'lamp',position:{x:0,y:.5,z:0},size:{x:.5,y:1,z:.5}});
 const configured=applyCommand(built.state,builder,{type:'update',id:built.result.object.id,usePolicy:'all_players',expected:{usePolicy:'owner_admin'}});
 const far={...configured.state,players:[{id:'bob',position:{x:10,y:0,z:0},velocityY:0}]};
 assert.throws(()=>applyCommand(far,{id:'bob',role:'builder'},{type:'set_state',id:built.result.object.id,state:'off',expectedVersion:1}),{code:'out_of_range',status:403});
});

test('blueprint v1 copies internal button links with fresh IDs and rotated geometry',()=>{
 let state=activeLampWorld();
 const designs=[
  {objectType:'door',position:{x:0,y:0,z:0},size:{x:2,y:3,z:.25},color:'#123456'},
  {objectType:'button',position:{x:1,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#123456'},
  {objectType:'lamp',position:{x:1.5,y:1,z:0},size:{x:.5,y:2,z:.5},color:'#123456'},
  {objectType:'button',position:{x:2,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#654321'},
  {objectType:'stairs',direction:'north',position:{x:3,y:0,z:0},size:{x:4,y:2,z:8},color:'#abcdef'},
 ];
 state=applyCommand(state,builder,{type:'build_group',objects:designs}).state;
 const [door,targetButton,lamp,ruleButton]=state.objects;
 state=applyCommand(state,builder,{type:'update',id:targetButton.id,targetId:door.id,targetState:'closed',
  expected:{targetId:null,targetState:'open'}}).state;
 const configured=applyCommand(state,builder,{type:'update',id:ruleButton.id,
  rule:{lampId:lamp.id,durationSeconds:30,enabled:true},expectedVersion:0,expectedTargetVersion:0,expected:{rule:null}});
 state=configured.state;
 const active=applyCommand(state,builder,{type:'use',id:ruleButton.id,expectedVersion:1,expectedTargetVersion:0},.25,{now:1000});
 state=active.state;
 assert.equal(state.objects.find(object=>object.id===ruleButton.id).lastRun.status,'running');
 const before=structuredClone(state),captured=createWorldBlueprint(state,builder,{worldId:state.worldId,catalogVersion:state.catalogVersion,
  expectedRevision:state.revision,objectIds:state.objects.map(object=>object.id)});
 assert.deepEqual(state,before);assert.equal(captured.state.revision,state.revision);
 assert.equal(captured.result.sourceWorldId,state.worldId);assert.equal(captured.result.version,1);
 assert.equal(JSON.stringify(captured.result.members).includes(door.id),false);
 assert.deepEqual(captured.result.requiredCapabilities.find(item=>item.id==='button').actions,['build','configure_lamp_rule']);
 const afterCapture=structuredClone(captured.state);
 const firstPreview=previewBlueprintPlacement(captured.state,builder,captured.result,{worldId:state.worldId,catalogVersion:state.catalogVersion,
  blueprintVersion:1,anchor:{x:10,y:0,z:10},rotation:0});
 assert.deepEqual(captured.state,afterCapture);
 const first=applyBlueprintPlacement(captured.state,builder,captured.result,firstPreview.apply);
 const firstObjects=first.result.objectIds.map(id=>first.state.objects.find(object=>object.id===id));
 assert.deepEqual(firstObjects[1].targetId,firstObjects[0].id);
 assert.equal(firstObjects[1].targetState,'closed');
 assert.deepEqual(firstObjects[3].rule,{lampId:firstObjects[2].id,durationSeconds:30,enabled:true});
 assert.equal(firstObjects[3].lastRun,undefined);assert.equal(firstObjects[3].version,0);
 assert.equal(firstObjects[2].on,true);assert.equal(firstObjects[2].version,0);
 assert.equal(firstObjects[1].usePolicy,'owner_admin');
 const second=applyBlueprintPlacement(first.state,builder,first.state.blueprints[0],{
  operationId:'11111111-1111-4111-8111-111111111111',worldId:state.worldId,catalogVersion:state.catalogVersion,
  blueprintVersion:1,anchor:{x:20,y:0,z:20},rotation:90});
 const secondObjects=second.result.objectIds.map(id=>second.state.objects.find(object=>object.id===id));
 assert.equal(secondObjects[1].targetId,secondObjects[0].id);
 assert.equal(secondObjects[3].rule.lampId,secondObjects[2].id);
 assert.deepEqual(secondObjects[4].position,{x:20,y:0,z:23});
 assert.equal(secondObjects[4].direction,'east');
 assert.deepEqual(secondObjects[4].size,{x:8,y:2,z:4});
 assert.equal(new Set([...first.result.objectIds,...second.result.objectIds]).size,10);
 assert.equal(second.result.revision,first.result.revision+1);
 validateWorld(second.state);
});
test('blueprint v2 appends an immutable snapshot and returns version-scoped placement evidence',()=>{
 let state=emptyWorld();
 const built=applyCommand(state,builder,{type:'build_group',objects:[
  {objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'block',position:{x:2,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
 ]});
 state=built.state;
 const v1=createWorldBlueprint(state,builder,{worldId:state.worldId,catalogVersion:state.catalogVersion,
  expectedRevision:state.revision,objectIds:built.result.objects.map(object=>object.id)});
 const copy=applyBlueprintPlacement(v1.state,builder,v1.result,{operationId:'11111111-1111-4111-8111-111111111111',
  worldId:state.worldId,catalogVersion:state.catalogVersion,blueprintVersion:1,anchor:{x:10,y:0,z:10},rotation:0});
 const oldCopy=copy.result.objectIds.map(id=>copy.state.objects.find(object=>object.id===id));
 const withExtra=applyCommand(copy.state,builder,{type:'build',objectType:'block',position:{x:4,y:0,z:0}});
 const extra=withExtra.state.objects.at(-1);
 const beforeV1=structuredClone(withExtra.state.blueprints[0]);
 const v2=createWorldBlueprintVersion(withExtra.state,builder,withExtra.state.blueprints[0],{
  worldId:state.worldId,catalogVersion:state.catalogVersion,expectedRevision:withExtra.state.revision,
  expectedBlueprintVersion:1,objectIds:[...built.result.objects.map(object=>object.id),extra.id]});
 assert.equal(v2.result.version,2);assert.equal(v2.result.members.length,3);
 assert.deepEqual(v2.state.blueprints[0].members,beforeV1.members);
 assert.equal(v2.state.blueprints[0].versions.length,1);
 assert.equal(v2.state.blueprints[0].versions[0].version,2);
 assert.throws(()=>createWorldBlueprintVersion(v2.state,builder,v2.state.blueprints[0],{
  worldId:state.worldId,catalogVersion:state.catalogVersion,expectedRevision:v2.state.revision,
  expectedBlueprintVersion:1,objectIds:[...built.result.objects.map(object=>object.id),extra.id]}),{code:'stale_version'});
 const placed=applyBlueprintPlacement(v2.state,builder,v2.state.blueprints[0],{
  operationId:'22222222-2222-4222-8222-222222222222',worldId:state.worldId,catalogVersion:state.catalogVersion,
  blueprintVersion:2,anchor:{x:20,y:0,z:20},rotation:0});
 assert.equal(placed.result.objectIds.length,3);assert.equal(placed.evidence.blueprintVersion,2);
 assert.deepEqual(placed.evidence.objectIds,placed.result.objectIds);
 assert.deepEqual(placed.result.objectIds.slice(0,2).map(id=>placed.state.objects.find(object=>object.id===id).position),
  [{x:20,y:0,z:20},{x:22,y:0,z:20}]);
 assert.deepEqual(copy.result.objectIds.map(id=>placed.state.objects.find(object=>object.id===id)),oldCopy);
});
test('blueprint capture and placement fail closed for foreign sources, external links, stale data, and missing capabilities',()=>{
 let state=emptyWorld();
 const ownBuild=applyCommand(state,builder,{...build});state=ownBuild.state;const own=ownBuild.result.object;
 state=applyCommand(state,builder,{...build,position:{x:3,y:0,z:0}}).state;
 const bob={id:'bob',role:'builder'},foreignBuild=applyCommand(state,bob,{...build,position:{x:6,y:0,z:0}});state=foreignBuild.state;const foreign=foreignBuild.result.object;
 const mixed={worldId:state.worldId,catalogVersion:state.catalogVersion,expectedRevision:state.revision,objectIds:[own.id,foreign.id]};
 const before=structuredClone(state);
 assert.throws(()=>createWorldBlueprint(state,builder,{...mixed,unexpected:true}),{code:'schema_mismatch'});
 assert.deepEqual(state,before);
 assert.throws(()=>createWorldBlueprint(state,builder,mixed),{code:'forbidden',status:403});
 assert.deepEqual(state,before);
 assert.throws(()=>createWorldBlueprint(state,{id:'alice',role:'viewer'},{...mixed,objectIds:[own.id]}),{code:'forbidden',status:403});
 let linked=activeLampWorld();
 linked=applyCommand(linked,builder,{type:'build_group',objects:[
  {objectType:'button',position:{x:0,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#123456'},
  {objectType:'lamp',position:{x:1,y:0,z:0},size:{x:.5,y:2,z:.5},color:'#123456'},
 ]}).state;
 const [button,lamp]=linked.objects;
 linked=applyCommand(linked,builder,{type:'update',id:button.id,rule:{lampId:lamp.id,durationSeconds:10,enabled:true},
  expectedVersion:0,expectedTargetVersion:0,expected:{rule:null}}).state;
 const linkedBefore=structuredClone(linked),capture={worldId:linked.worldId,catalogVersion:linked.catalogVersion,
  expectedRevision:linked.revision,objectIds:[button.id]};
 assert.throws(()=>createWorldBlueprint(linked,builder,capture),{code:'unsupported_external_link',status:409});
 assert.deepEqual(linked,linkedBefore);
 let targeted=emptyWorld();
 targeted=applyCommand(targeted,builder,{type:'build_group',objects:[
  {objectType:'button',position:{x:0,y:0,z:0},size:{x:.5,y:.5,z:.25},color:'#123456'},
  {objectType:'door',position:{x:1,y:0,z:0},size:{x:2,y:3,z:.25},color:'#123456'},
 ]}).state;
 const [targetButton,targetDoor]=targeted.objects;
 targeted=applyCommand(targeted,builder,{type:'update',id:targetButton.id,targetId:targetDoor.id,targetState:'open',
  expected:{targetId:null,targetState:'open'}}).state;
 const targetBefore=structuredClone(targeted);
 assert.throws(()=>createWorldBlueprint(targeted,builder,{worldId:targeted.worldId,catalogVersion:targeted.catalogVersion,
  expectedRevision:targeted.revision,objectIds:[targetButton.id]}),{code:'unsupported_external_link',status:409});
 assert.deepEqual(targeted,targetBefore);
 let plain=emptyWorld();
 const plainBuilt=applyCommand(plain,builder,{type:'build_group',objects:[
  {objectType:'block',position:{x:0,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
  {objectType:'block',position:{x:2,y:0,z:0},size:{x:2,y:2,z:2},color:'#123456'},
 ]});plain=plainBuilt.state;
 const saved=createWorldBlueprint(plain,builder,{worldId:plain.worldId,catalogVersion:plain.catalogVersion,expectedRevision:plain.revision,objectIds:plainBuilt.result.objects.map(object=>object.id)});
 const previewInput={worldId:plain.worldId,catalogVersion:plain.catalogVersion,blueprintVersion:1,anchor:{x:0,y:0,z:0},rotation:0};
 const placement={operationId:'22222222-2222-4222-8222-222222222222',...previewInput};
 const plainBefore=structuredClone(saved.state);
 assert.throws(()=>previewBlueprintPlacement(saved.state,builder,saved.result,{...previewInput,unexpected:true}),{code:'schema_mismatch'});
 assert.throws(()=>previewBlueprintPlacement(saved.state,builder,saved.result,{...previewInput,worldId:'33333333-3333-4333-8333-333333333333'}),{code:'wrong_world'});
 assert.throws(()=>previewBlueprintPlacement(saved.state,builder,saved.result,{...previewInput,catalogVersion:2}),{code:'stale_version'});
 assert.throws(()=>previewBlueprintPlacement(saved.state,builder,saved.result,{...previewInput,blueprintVersion:2}),{code:'stale_version'});
 assert.throws(()=>previewBlueprintPlacement(saved.state,{id:'alice',role:'viewer'},saved.result,previewInput),{code:'forbidden'});
 assert.throws(()=>previewBlueprintPlacement(saved.state,builder,saved.result,{...previewInput,anchor:{x:1000,y:0,z:0}}),{code:'invalid_blueprint_geometry'});
 assert.throws(()=>previewBlueprintPlacement(saved.state,builder,saved.result,previewInput,[]),{code:'unsupported_capability'});
 assert.deepEqual(saved.state,plainBefore);
});

test('version-four migration preserves projects and world data while adding an empty private blueprint registry',()=>{
 const original=emptyWorld();original.version=4;delete original.blueprints;
 const built=applyCommand(original,builder,{...build});
 const project={id:'11111111-1111-4111-8111-111111111111',worldId:original.worldId,ownerId:'alice',goal:'Keep the saved project',
  criteria:['Keep the placed block'],status:'active',revision:0,operations:[]};
 const legacy={...built.state,projects:[project],players:[{id:'alice',position:{x:2,y:0,z:3},velocityY:0}]};
 const migrated=migrateWorld(legacy);
 assert.equal(migrated.version,8);assert.equal(migrated.worldId,legacy.worldId);assert.equal(migrated.revision,legacy.revision);
 assert.deepEqual(migrated.objects,legacy.objects);assert.deepEqual(migrated.players,legacy.players);
 assert.deepEqual(migrated.projects,[{...project,steps:[]}]);assert.deepEqual(migrated.blueprints,[]);assert.equal(migrated.activations.length,1);assert.equal(migrated.activations[0].catalogVersion,migrated.catalogVersion);assert.equal(migrated.activations[0].revision,migrated.revision);
});

test('v7 projects migrate to v8 without changing objects, revisions, or receipts',()=>{
 const built=applyCommand(emptyWorld(),builder,{type:'build',objectType:'block',position:{x:2,y:0,z:3},
  size:{x:2,y:2,z:2},color:'#123456'}).state;
 built.version=7;
 const objectId=built.objects[0].id;
 const project={id:'11111111-1111-4111-8111-111111111111',worldId:built.worldId,ownerId:'alice',
  goal:'Build a lamp',criteria:['Lamp is present'],status:'active',revision:1,
  operations:[{id:'22222222-2222-4222-8222-222222222222',fingerprint:'a'.repeat(64),
   revision:built.revision,objectIds:[objectId],criterionIndex:0}]};
 built.projects=[project];
 const before=structuredClone(built),migrated=migrateWorld(built);
 assert.equal(migrated.version,8);assert.equal(migrated.worldId,before.worldId);
 assert.equal(migrated.catalogVersion,before.catalogVersion);assert.equal(migrated.revision,before.revision);
 assert.deepEqual(migrated.objects,before.objects);assert.deepEqual(migrated.players,before.players);
 assert.deepEqual(migrated.blueprints,before.blueprints);assert.deepEqual(migrated.activations,before.activations);
 assert.deepEqual(migrated.projects,[{...project,steps:[]}]);
});
