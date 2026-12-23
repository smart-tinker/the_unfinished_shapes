import { randomUUID } from 'node:crypto';
import { toolResult } from './codex.mjs';
import { SHAPE_TYPES, SHAPE_DIRECTIONS, shapeDimensionsValid } from './movement.mjs';

// shortcut: cap scene context at 64 objects and 32 players; raise if model requests need a larger view within context limits.
const MAX_SCENE_OBJECTS = 64, MAX_SCENE_PLAYERS = 32;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
const validLandmarkLabel = (value,max,multiline=false) => typeof value==='string'&&value.trim().length>0&&[...value].length<=max&&!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)&&(multiline||!/[\r\n]/.test(value));
const inRange=(value,min,max)=>typeof value==='number'&&Number.isFinite(value)&&value>=min&&value<=max;
function vector(value, limit, minimum = -limit) {
  if (!exactKeys(value, ['x','y','z']) || !['x','y','z'].every(key => Number.isFinite(value[key]) && value[key] >= minimum && value[key] <= limit)) throw new Error('Scene context contains an invalid vector.');
  return { x:value.x, y:value.y, z:value.z };
}
function cameraView(value) {
  if (!exactKeys(value, ['position','target','fov','aspect','near','far','viewport'])) throw new Error('Scene context camera is invalid.');
  const viewport = value.viewport;
  let position, target;
  try { position = vector(value.position, 10000); target = vector(value.target, 10000); }
  catch { throw new Error('Scene context camera vectors must be finite and bounded.'); }
  if (!exactKeys(viewport, ['width','height']) || !Number.isSafeInteger(viewport.width) || viewport.width < 1 || viewport.width > 16384 ||
      !Number.isSafeInteger(viewport.height) || viewport.height < 1 || viewport.height > 16384 ||
      !Number.isFinite(value.fov) || value.fov <= 1 || value.fov >= 179 ||
      !Number.isFinite(value.aspect) || value.aspect < 0.01 || value.aspect > 100 ||
      !Number.isFinite(value.near) || value.near <= 0 ||
      !Number.isFinite(value.far) || value.far <= value.near || value.far > 10000 ||
      Math.hypot(target.x-position.x,target.y-position.y,target.z-position.z) < 1e-6) throw new Error('Scene context camera is invalid.');
  return {position,target,fov:value.fov,aspect:value.aspect,near:value.near,far:value.far,viewport:{...viewport}};
}
// shortcut: use object bounding spheres for frustum inclusion; replace if viewport-edge selections are visibly inaccurate.
function inCameraView(object, camera) {
  const dx=camera.target.x-camera.position.x,dy=camera.target.y-camera.position.y,dz=camera.target.z-camera.position.z;
  const length=Math.hypot(dx,dy,dz),forward={x:dx/length,y:dy/length,z:dz/length};
  const reference=Math.abs(forward.y)>0.999?{x:0,y:0,z:1}:{x:0,y:1,z:0};
  let right={x:forward.y*reference.z-forward.z*reference.y,y:forward.z*reference.x-forward.x*reference.z,z:forward.x*reference.y-forward.y*reference.x};
  const rightLength=Math.hypot(right.x,right.y,right.z);
  right={x:right.x/rightLength,y:right.y/rightLength,z:right.z/rightLength};
  const up={x:right.y*forward.z-right.z*forward.y,y:right.z*forward.x-right.x*forward.z,z:right.x*forward.y-right.y*forward.x};
  const relative={x:object.position.x-camera.position.x,y:object.position.y-camera.position.y,z:object.position.z-camera.position.z};
  const depth=relative.x*forward.x+relative.y*forward.y+relative.z*forward.z;
  const horizontal=relative.x*right.x+relative.y*right.y+relative.z*right.z;
  const vertical=relative.x*up.x+relative.y*up.y+relative.z*up.z;
  const radius=Math.hypot(object.size.x,object.size.y,object.size.z)/2,visibleDepth=Math.max(0,depth);
  const halfHeight=visibleDepth*Math.tan(camera.fov*Math.PI/360);
  return depth+radius>=camera.near&&depth-radius<=camera.far&&Math.abs(vertical)<=halfHeight+radius&&Math.abs(horizontal)<=halfHeight*camera.aspect+radius;
}

export function captureSceneSnapshot(state, view, worldConnectionId) {
  if(!record(state)||!Number.isSafeInteger(state.revision)||state.revision<0||!Array.isArray(state.objects)||state.objects.length>5000||!Array.isArray(state.players)||state.players.length>1000)throw new Error('World state is invalid.');
  const lighting=Object.hasOwn(state,'lighting')?state.lighting:{version:0,ambientIntensity:2.6,sunIntensity:3.1};
  if(!exactKeys(lighting,['version','ambientIntensity','sunIntensity'])||!Number.isSafeInteger(lighting.version)||lighting.version<0||!inRange(lighting.ambientIntensity,0,4)||!inRange(lighting.sunIntensity,0,5))throw new Error('World state contains invalid lighting.');
  if(!/^[a-zA-Z0-9_-]{1,128}$/.test(String(worldConnectionId||'')))throw new Error('World connection is invalid.');
  if(!exactKeys(view,['revision','selectedIds','camera'])||!Number.isSafeInteger(view.revision)||view.revision!==state.revision||
      !Array.isArray(view.selectedIds)||view.selectedIds.length>32||!view.selectedIds.every(validId)||new Set(view.selectedIds).size!==view.selectedIds.length)throw new Error('Scene revision or selected IDs are invalid; refresh the world before sending.');
  const camera=cameraView(view.camera),objectIds=new Set();
  const objects=state.objects.map(object=>{
    if(!record(object)||!validId(object.id)||objectIds.has(object.id)||typeof object.type!=='string'||object.type.length>64||
        !validId(object.ownerId)||typeof object.color!=='string'||!/^#[a-f0-9]{6}$/i.test(object.color)||
        typeof object.blocksMovement!=='boolean'||typeof object.supportsPlayer!=='boolean')throw new Error('World state contains an invalid object.');
    objectIds.add(object.id);
    if((object.type==='sign'&&!validLandmarkLabel(object.text,240,true))||(object.type==='beacon'&&!validLandmarkLabel(object.name,48)))throw new Error('World state contains an invalid landmark label.');
    const oriented=SHAPE_TYPES.includes(object.type),doorOrGate=['door','gate'].includes(object.type),lamp=object.type==='lamp',interactive=doorOrGate||object.type==='button'||lamp;
    if(oriented&&!SHAPE_DIRECTIONS.includes(object.direction))throw new Error('World state contains an invalid shape direction.');
    if(interactive&&(!Number.isSafeInteger(object.version)||object.version<0||!['owner_admin','all_players'].includes(object.usePolicy)))throw new Error('World state contains an invalid interactive object version or access policy.');
     if(lamp&&(typeof object.on!=='boolean'||!inRange(object.intensity,.25,4)||!inRange(object.range,2,16)||object.blocksMovement||object.supportsPlayer))throw new Error('World state contains invalid lamp lighting or physics.');
    if(doorOrGate&&!['open','closed'].includes(object.state))throw new Error('World state contains an invalid door or gate state.');
    if(object.type==='button'&&((object.targetId!==null&&(typeof object.targetId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(object.targetId)))||!['open','closed'].includes(object.targetState)))throw new Error('World state contains an invalid button target or state.');
    return {id:object.id,type:object.type,ownerId:object.ownerId,color:object.color,position:vector(object.position,1000),size:vector(object.size,50,0.25),blocksMovement:object.blocksMovement,supportsPlayer:object.supportsPlayer,...(oriented?{direction:object.direction}:{}),...(doorOrGate?{state:object.state}:{}),...(lamp?{on:object.on,intensity:object.intensity,range:object.range}:{}),...(interactive?{usePolicy:object.usePolicy,version:object.version}:{}),...(object.type==='button'?{targetId:object.targetId,targetState:object.targetState}:{}),...(object.type==='sign'?{text:object.text}:{}),...(object.type==='beacon'?{name:object.name}:{})};
  });
  const selectedSet=new Set(view.selectedIds);
  if(view.selectedIds.some(id=>!objectIds.has(id)))throw new Error('A selected object no longer exists; refresh the world before sending.');
  const selected=view.selectedIds.map(id=>objects.find(object=>object.id===id));
  const visible=objects.filter(object=>inCameraView(object,camera));
  const candidates=[...selected,...visible.filter(object=>!selectedSet.has(object.id))];
  const included=candidates.slice(0,MAX_SCENE_OBJECTS).map(object=>({...object,selected:selectedSet.has(object.id),inCameraView:inCameraView(object,camera)}));
  const online=Array.isArray(state.onlinePlayerIds)?new Set(state.onlinePlayerIds):null;
  const playerIds=new Set();
  const players=state.players.filter(player=>!online||online.has(player.id)).map(player=>{
    if(!record(player)||!validId(player.id)||playerIds.has(player.id))throw new Error('World state contains an invalid player.');
    playerIds.add(player.id);
    const result={id:player.id,position:vector(player.position,1000),isSelf:player.id===state.me?.id};
    if(player.velocityY!==undefined){if(!Number.isFinite(player.velocityY)||Math.abs(player.velocityY)>20)throw new Error('World state contains invalid player movement.');result.velocityY=player.velocityY;}
    return result;
  });
  const selfIndex=players.findIndex(player=>player.isSelf);
  if(selfIndex>0)players.unshift(players.splice(selfIndex,1)[0]);
  return {worldConnectionId,revision:state.revision,lighting:{...lighting},selectedIds:[...view.selectedIds],camera,objects:included,totalObjectCount:objects.length,
    includedObjectCount:included.length,objectsTruncated:candidates.length>MAX_SCENE_OBJECTS,players:players.slice(0,MAX_SCENE_PLAYERS),
    totalPlayerCount:players.length,includedPlayerCount:Math.min(players.length,MAX_SCENE_PLAYERS),playersTruncated:players.length>MAX_SCENE_PLAYERS};
}

const BUILD_TYPES = ['block','bridge','port','sign','beacon','door','gate','button','lamp',...SHAPE_TYPES];
function buildDesign(value) {
  if (!record(value)) throw new Error('Invalid object design.');
  const directional = SHAPE_TYPES.includes(value.objectType), labelField=value.objectType==='sign'?'text':value.objectType==='beacon'?'name':null;
  const keys=['objectType','position','size','color',...(directional?['direction']:[]),...(labelField?[labelField]:[])];
  if (!exactKeys(value, keys) || !BUILD_TYPES.includes(value.objectType) || !exactKeys(value.position,['x','y','z']) || !exactKeys(value.size,['x','y','z']) ||
      !['x','y','z'].every(key => Number.isFinite(value.position[key]) && Math.abs(value.position[key]) <= 1000 && Number.isFinite(value.size[key]) && value.size[key] >= .25 && value.size[key] <= 50) ||
      typeof value.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(value.color) ||
      (directional && (!SHAPE_DIRECTIONS.includes(value.direction) || !shapeDimensionsValid(value.objectType,value.direction,value.size))) ||
      (labelField && !validLandmarkLabel(value[labelField],labelField==='text'?240:48,labelField==='text'))) throw new Error('Object design is invalid.');
  return structuredClone(value);
}
async function sendWorldCommand(command, connection) {
  try {
    const response=await fetch(connection.url+'/command',{method:'POST',headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},body:JSON.stringify(command),signal:AbortSignal.timeout(5000),redirect:'error'});
    const value=await response.json(); return toolResult(response.ok,value);
  } catch(error) { return toolResult(false,{error:error.message}); }
}
const blueprintIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function blueprintVector(value,min,max){return exactKeys(value,['x','y','z'])&&['x','y','z'].every(axis=>inRange(value[axis],min,max));}
async function blueprintRequest(connection,path,body){
  const response=await fetch(connection.url+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000),redirect:'error'});
  if(!response.ok)throw new Error('Saved blueprint request was refused.');
  return response.json();
}
async function runBlueprintTool(event,connection){
  const args=event.arguments;
  if(typeof event.threadId!=='string'||!event.threadId||!record(args)||typeof args.action!=='string')return {result:toolResult(false,{error:'A saved blueprint action is required.'})};
  try{
    if(args.action==='list'&&(exactKeys(args,['action'])||exactKeys(args,['action','blueprintId']))){
      if(Object.hasOwn(args,'blueprintId')&&!blueprintIdPattern.test(args.blueprintId))throw new Error('Invalid saved blueprint ID.');
      if(!Object.hasOwn(args,'blueprintId')){
        const value=await blueprintRequest(connection,'/blueprints');
        if(!exactKeys(value,['blueprints'])||!Array.isArray(value.blueprints)||value.blueprints.length>1000)throw new Error('Invalid saved blueprint list.');
        const blueprints=value.blueprints.map(item=>{
          if(!record(item)||!blueprintIdPattern.test(item.id)||item.version!==1||!Array.isArray(item.members)||item.members.length<1||item.members.length>32)
            throw new Error('Invalid saved blueprint list.');
          return {blueprintId:item.id,version:item.version,memberCount:item.members.length};
        });
        return {result:toolResult(true,{action:'list',blueprints})};
      }
      const value=await blueprintRequest(connection,'/blueprints/'+args.blueprintId+'/versions');
      if(!exactKeys(value,['blueprintId','currentVersion','versions'])||value.blueprintId!==args.blueprintId||!Number.isSafeInteger(value.currentVersion)||
         value.currentVersion<1||!Array.isArray(value.versions)||value.versions.length!==value.currentVersion)
        throw new Error('Invalid saved blueprint versions.');
      const versions=value.versions.map(item=>{
        if(!record(item)||!Number.isSafeInteger(item.version)||item.version<1||item.version>value.currentVersion||!Array.isArray(item.members)||
           item.members.length<1||item.members.length>32)throw new Error('Invalid saved blueprint versions.');
        return {version:item.version,memberCount:item.members.length};
      });
      if(versions.some((item,index)=>item.version!==index+1))throw new Error('Invalid saved blueprint versions.');
      return {result:toolResult(true,{action:'list',blueprintId:value.blueprintId,currentVersion:value.currentVersion,versions})};
    }
    if(args.action!=='preview'||!exactKeys(args,['action','blueprintId','blueprintVersion','worldId','catalogVersion','anchor','rotation'])||
       !blueprintIdPattern.test(args.blueprintId)||!blueprintIdPattern.test(args.worldId)||!Number.isSafeInteger(args.blueprintVersion)||args.blueprintVersion<1||
       !Number.isSafeInteger(args.catalogVersion)||args.catalogVersion<1||!blueprintVector(args.anchor,-1000,1000)||![0,90,180,270].includes(args.rotation))
      throw new Error('Invalid saved blueprint preview request.');
    const body={worldId:args.worldId,catalogVersion:args.catalogVersion,blueprintVersion:args.blueprintVersion,anchor:args.anchor,rotation:args.rotation};
    const value=await blueprintRequest(connection,'/blueprints/'+args.blueprintId+'/preview',body);
    const preview=value?.preview,apply=value?.apply;
    if(!exactKeys(value,['preview','apply'])||!exactKeys(preview,['blueprintId','blueprintVersion','worldId','catalogVersion','anchor','rotation','objects'])||
       preview.blueprintId!==args.blueprintId||preview.blueprintVersion!==args.blueprintVersion||preview.worldId!==args.worldId||
       preview.catalogVersion!==args.catalogVersion||preview.rotation!==args.rotation||!blueprintVector(preview.anchor,-1000,1000)||
       !['x','y','z'].every(axis=>preview.anchor[axis]===args.anchor[axis])||!Array.isArray(preview.objects)||preview.objects.length<1||preview.objects.length>32||
       !exactKeys(apply,['operationId','worldId','catalogVersion','blueprintVersion','anchor','rotation'])||!blueprintIdPattern.test(apply.operationId)||
       apply.worldId!==args.worldId||apply.catalogVersion!==args.catalogVersion||apply.blueprintVersion!==args.blueprintVersion||apply.rotation!==args.rotation||
       !blueprintVector(apply.anchor,-1000,1000)||!['x','y','z'].every(axis=>apply.anchor[axis]===args.anchor[axis]))
      throw new Error('Invalid saved blueprint preview response.');
    const objects=preview.objects.map(item=>buildDesign({objectType:item?.objectType,position:item?.position,size:item?.size,color:item?.color,
      ...(Object.hasOwn(item||{},'direction')?{direction:item.direction}:{}),...(Object.hasOwn(item||{},'text')?{text:item.text}:{}),
      ...(Object.hasOwn(item||{},'name')?{name:item.name}:{})}));
    const previewId=randomUUID();
    return {result:toolResult(true,{action:'preview',previewId,blueprintId:args.blueprintId,blueprintVersion:args.blueprintVersion,
      worldId:args.worldId,catalogVersion:args.catalogVersion,anchor:preview.anchor,rotation:preview.rotation,objects}),
      pending:{previewId,threadId:event.threadId,blueprintId:args.blueprintId,memberCount:objects.length,body:structuredClone(apply),
        worldId:args.worldId,catalogVersion:args.catalogVersion,blueprintVersion:args.blueprintVersion,anchor:structuredClone(args.anchor),rotation:args.rotation}};
  }catch{return {result:toolResult(false,{error:'The saved blueprint request could not be confirmed.'})};}
}
export function createGameToolSession(connection) {
  let pending = null, pendingBlueprint = null;
  return {
    clear() { pending = null; pendingBlueprint = null; },
    decide(previewId, decision, threadId) {
      if (typeof previewId === 'string' && typeof threadId === 'string' && pendingBlueprint?.previewId === previewId && pendingBlueprint.threadId === threadId) {
        if (decision === 'cancel') { pendingBlueprint = null; return {cancelled:true}; }
        if (decision !== 'apply') throw new Error('Build preview decision is invalid or already used.');
        const current = pendingBlueprint; pendingBlueprint = null;
        return {blueprintApply:true,blueprintId:current.blueprintId,memberCount:current.memberCount,body:structuredClone(current.body)};
      }
      if (typeof previewId !== 'string' || typeof threadId !== 'string' || !pending || pending.previewId !== previewId || pending.threadId !== threadId || pending.attempted) throw new Error('Build preview is no longer available for this conversation.');
      if (decision === 'cancel') { pending = null; return {cancelled:true}; }
      if (decision !== 'apply' || pending.approved) throw new Error('Build preview decision is invalid or already used.');
      pending.approved = true; return {approved:true};
    },
    async execute(event) {
      if (event.name === 'world_blueprint') {
        const result=await runBlueprintTool(event,connection);
        if(result.pending)pendingBlueprint=result.pending;
        return result.result;
      }
      if (event.name === 'world_preview') {
        if (typeof event.threadId !== 'string' || !exactKeys(event.arguments,['objects']) || !Array.isArray(event.arguments.objects) || event.arguments.objects.length < 1 || event.arguments.objects.length > 32) return toolResult(false,{error:'world_preview requires 1–32 explicit object designs.'});
        try {
          const objects=event.arguments.objects.map(buildDesign), previewId=randomUUID();
          pending={previewId,threadId:event.threadId,objects,approved:false,attempted:false};
          return toolResult(true,{previewId,objects});
        } catch(error) { return toolResult(false,{error:error.message}); }
      }
      if (event.name === 'world_apply') {
        if (!exactKeys(event.arguments,['previewId']) || typeof event.arguments.previewId !== 'string') return toolResult(false,{error:'world_apply requires exactly one previewId.'});
        if (!pending || pending.previewId !== event.arguments.previewId || pending.threadId !== event.threadId) return toolResult(false,{error:'Build preview is missing or belongs to another conversation.'});
        if (!pending.approved) return toolResult(false,{error:'The player must explicitly approve this full preview in the game before Apply.'});
        if (pending.attempted) return toolResult(false,{error:'This approved preview was already attempted; inspect the world before making another proposal.'});
        const current=pending; current.attempted=true;
        try { return await sendWorldCommand({type:'build_group',objects:current.objects},connection); }
        finally { if (pending===current) pending=null; }
      }
      return executeGameTool(event,connection);
    },
  };
}
export async function executeGameTool(event,{url,token,connectionId}) {
  const routes={
    world_state:{path:'/state',method:'GET'},
    world_catalog:{path:'/catalog',method:'GET'},
    world_command:{path:'/command',method:'POST'},
    world_schema:{path:'/schema',method:'POST'},
    world_action:{path:'/preview',method:'POST'},
  };
  const route=routes[event.name];
  if(!route)return toolResult(false,{error:'Unknown game tool'});
  const isState=event.name==='world_state';
  const command=event.arguments?.command;
  if(event.name==='world_command'&&command?.type==='set_lighting')return toolResult(false,{error:'World lighting changes must use the in-game local preview and explicit Apply.'});
  if(event.name==='world_command'&&['build','build_group'].includes(command?.type))return toolResult(false,{error:'Agent construction must use the catalog preview and player Apply, or the atomic world_preview/world_apply group flow.'});
  if(event.name==='world_command'&&command?.type==='update'&&Object.hasOwn(command,'rule'))return toolResult(false,{error:'Button lamp rules must use the catalog preview and player Apply.'});
  // Flat tool schemas cannot express conditional requirements; never drop edit guards.
  if(event.name==='world_command'&&command?.type==='update'&&(!command.expected||typeof command.expected!=='object'||Array.isArray(command.expected)||!Object.keys(command.expected).length))return toolResult(false,{error:'Update requires expected original values from world_state for the edited fields. Refresh before editing.'});
  const body=event.name==='world_command'?command:event.arguments;
  try{
    const response=await fetch(url+route.path,{method:route.method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:route.method==='POST'?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000),redirect:'error'});
    const value=await response.json();
    if(!response.ok||!isState)return toolResult(response.ok,value);
    const online=Array.isArray(value.onlinePlayerIds)?new Set(value.onlinePlayerIds):null;
    return toolResult(true,{...value,...(online?{players:value.players.filter(player=>online.has(player.id))}:{}),worldConnectionId:connectionId});
  }catch(error){return toolResult(false,{error:error.message});}
}
