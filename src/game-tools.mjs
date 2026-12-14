import { toolResult } from './codex.mjs';
import { legacyBuildInput } from './world.mjs';

const names = ['world_state', 'world_catalog', 'world_schema', 'world_action', 'world_build', 'world_command'];
function isRecord(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function exactKeys(value, keys) { return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)); }
async function request(route, method, body, { url, token }) {
  const response = await fetch(url + route,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:method==='GET'?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000),redirect:'error'});
  return { response, value: await response.json() };
}
async function catalog({ url, token }) {
  try {
    const { response, value } = await request('/catalog','GET',undefined,{url,token});
    if (!response.ok) return { failure: toolResult(false,value) };
    return { value };
  } catch(error) { return { failure: toolResult(false,{error:error.message}) }; }
}
async function legacyPreview(capabilityId, input, connection) {
  const found = await catalog(connection);
  if (found.failure) return found.failure;
  const { worldId, catalogVersion } = found.value;
  return send('/preview','POST',{worldId,catalogVersion,capabilityId,action:'build',input},connection);
}
async function send(route,method,body,connection) {
  try {
    const { response, value } = await request(route,method,body,connection);
    return toolResult(response.ok,value);
  } catch(error) { return toolResult(false,{error:error.message}); }
}
export async function executeGameTool(event,connection) {
  if(!names.includes(event.name)) return toolResult(false,{error:'Unknown game tool'});
  const args = event.arguments;
  if(event.name === 'world_state') return send('/state','GET',undefined,connection);
  if(event.name === 'world_catalog') return send('/catalog','GET',undefined,connection);
  if(event.name === 'world_schema') {
    if(!exactKeys(args,['worldId','catalogVersion','capabilityId','action'])) return toolResult(false,{error:'world_schema requires worldId, catalogVersion, capabilityId and action.'});
    return send('/schema','POST',args,connection);
  }
  if(event.name === 'world_action') {
    if(!exactKeys(args,['worldId','catalogVersion','capabilityId','action','input'])) return toolResult(false,{error:'world_action requires worldId, catalogVersion, capabilityId, action and input.'});
    return send('/preview','POST',args,connection);
  }
  if(event.name === 'world_build') {
    const fields=['objectType','position','size','color'];
    if(!exactKeys(args,fields) || fields.some(key => args[key] === undefined || args[key] === null)) return toolResult(false,{error:'world_build requires exactly objectType, position, size and color. Supply every requested design field explicitly.'});
    return legacyPreview(args.objectType,{position:args.position,size:args.size,color:args.color},connection);
  }
  const command = args?.command;
  const isBuild = command?.type === 'build';
  if(isBuild) {
    if(!isRecord(command) || Object.keys(command).some(key => !['type','objectType','position','size','color'].includes(key)) || !Object.hasOwn(command,'objectType') || !Object.hasOwn(command,'position')) return toolResult(false,{error:'Legacy build requires only objectType, position and optional size and color.'});
    return legacyPreview(command.objectType,legacyBuildInput(command),connection);
  }
  // Flat tool schemas cannot express conditional requirements; never drop edit guards.
  if(command?.type==='update' && (!command.expected || typeof command.expected!=='object' || Array.isArray(command.expected) || !Object.keys(command.expected).length)) return toolResult(false,{error:'Update requires expected original values from world_state for the edited fields. Refresh before editing.'});
  return send('/command','POST',command,connection);
}
