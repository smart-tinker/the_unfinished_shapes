import { randomUUID } from 'node:crypto';
import { movePlayer, playerOccupiesObject, SHAPE_TYPES, SHAPE_DIRECTIONS, SHAPE_DEFAULT_SIZES, shapeDimensionsValid } from './movement.mjs';

export const mechanics = ['block', 'bridge', 'port', 'sign', 'beacon', 'door', 'gate', 'button', 'lamp', ...SHAPE_TYPES];
const physicsDefaults = Object.fromEntries(mechanics.map(type => [type, { blocksMovement: !['sign','beacon','button','lamp'].includes(type), supportsPlayer: !['sign','beacon','button','door','gate','lamp'].includes(type) }]));
const usePolicies = ['owner_admin','all_players'];
function canUse(actor, object) { return actor.role === 'admin' || object.ownerId === actor.id || object.usePolicy === 'all_players'; }
function requireUseRange(state, actor, object) {
  const position = state.players.find(player => player.id === actor.id)?.position ?? {x:0,y:0,z:0};
  if (Math.hypot(position.x-object.position.x,position.y-object.position.y,position.z-object.position.z) > 3 + 1e-7) fail('out_of_range','Move within 3 world units to use this object.',403);
}
function passageOccupied(state, object, context) {
  const online = new Set(Array.isArray(context?.onlinePlayerIds) ? context.onlinePlayerIds : []);
  const players = new Map(state.players.filter(player => online.has(player.id)).map(player => [player.id,player]));
  for (const id of online) if (!players.has(id)) players.set(id,{id,position:{x:0,y:0,z:0}});
  return [...players.values()].some(player => playerOccupiesObject(player,object));
}
export class WorldError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
function fail(code, message, status) { throw new WorldError(code, message, status); }
const worldIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function defaultCatalog() { return mechanics.map(id => ({id,actions:id === 'button' ? ['build','configure_lamp_rule'] : ['build']})); }
function legacyDefaultCatalog() { return mechanics.map(id => ({id,actions:['build']})); }
function validCatalog(catalog) {
  if (!Array.isArray(catalog) || catalog.length > 100) return false;
  const ids = new Set();
  return catalog.every(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['id','actions'].includes(key)) ||
        typeof entry.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(entry.id) || ids.has(entry.id) || !Array.isArray(entry.actions)) return false;
    const allowedActions = entry.id === 'button' ? ['build','configure_lamp_rule'] : ['build'];
    if (entry.actions.some(action => !allowedActions.includes(action)) || new Set(entry.actions).size !== entry.actions.length) return false;
    ids.add(entry.id);
    return true;
  });
}
export function validateCatalog(catalog) {
  if (!validCatalog(catalog)) fail('catalog_unavailable','World catalog is unavailable.',503);
  return structuredClone(catalog);
}
export function vector(value, size = false) {
  if (!value || typeof value !== 'object' || !['x','y','z'].every(k => typeof value[k] === 'number' && Number.isFinite(value[k]) && (size ? value[k] >= 0.25 && value[k] <= 50 : Math.abs(value[k]) <= 1000))) fail('invalid_coordinates', size ? 'Size components must be 0.25–50.' : 'Coordinates must be finite and within ±1000.');
  return { x:value.x, y:value.y, z:value.z };
}
function exactKeys(value, keys) { return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)); }
const defaultLighting = () => ({version:0,ambientIntensity:2.6,sunIntensity:3.1});
const inRange = (value,min,max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const maxButtonRuleDurationSeconds = 86_400;
function validButtonRule(rule) {
  return exactKeys(rule,['lampId','durationSeconds','enabled']) && typeof rule.lampId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(rule.lampId) &&
    Number.isSafeInteger(rule.durationSeconds) && rule.durationSeconds >= 1 && rule.durationSeconds <= maxButtonRuleDurationSeconds && typeof rule.enabled === 'boolean';
}
function sameButtonRule(left,right) {
  const a=left??null,b=right??null;
  return a===null?b===null:b!==null && a.lampId===b.lampId && a.durationSeconds===b.durationSeconds && a.enabled===b.enabled;
}
const buttonRunReasons = ['duration_elapsed','stopped_by_owner','stopped_by_admin','button_changed','lamp_missing','lamp_changed','lamp_version_exhausted'];
function validButtonRun(run) {
  return exactKeys(run,['id','buttonVersion','sourceLampVersion','lampId','lampVersion','dueAt','status','reason']) &&
    typeof run.id === 'string' && worldIdPattern.test(run.id) &&
    Number.isSafeInteger(run.buttonVersion) && run.buttonVersion >= 0 &&
    Number.isSafeInteger(run.sourceLampVersion) && run.sourceLampVersion >= 0 &&
    typeof run.lampId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(run.lampId) &&
    Number.isSafeInteger(run.lampVersion) && run.lampVersion >= 0 &&
    Number.isSafeInteger(run.dueAt) && run.dueAt >= 0 &&
    ['running','completed','stopped','stale'].includes(run.status) &&
    (run.reason === null || buttonRunReasons.includes(run.reason));
}
function validateLighting(value) {
  if (!exactKeys(value,['version','ambientIntensity','sunIntensity']) || !Number.isSafeInteger(value.version) || value.version < 0 ||
      !inRange(value.ambientIntensity,0,4) || !inRange(value.sunIntensity,0,5)) fail('invalid_state','Invalid saved world lighting.',500);
}
export function emptyWorld() { return { version: 8, worldId: randomUUID(), catalogVersion: 1, catalog: defaultCatalog(), revision: 0, lighting:defaultLighting(), objects: [], players: [], projects: [], blueprints: [], activations: [] }; }
export function migrateWorld(state) {
  if (state?.version === 1) return migrateWorld(validateWorld({...state,version:2,worldId:randomUUID(),catalogVersion:1,catalog:defaultCatalog()}));
  if (state?.version === 2) return migrateWorld({...validateWorld(state),version:3,projects:[]});
  if (state?.version === 3) return migrateWorld({...validateWorld(state),version:4});
  if (state?.version === 4) {
    const migrated=validateWorld(state);
    if (migrated.catalogVersion === 1 && JSON.stringify(migrated.catalog) === JSON.stringify(legacyDefaultCatalog())) {
      migrated.catalog=defaultCatalog();
      migrated.catalogVersion++;
    }
    return migrateWorld({...migrated,version:5,blueprints:[]});
  }
  if (state?.version === 5) {
    const migrated=validateWorld(state);
    return migrateWorld(validateWorld({...migrated,version:6,blueprints:migrated.blueprints.map(blueprint=>({
      ...blueprint,
      placements:blueprint.placements.map(placement=>({blueprintVersion:1,...placement})),
      versions:[],
      verificationEvidence:[],
    }))}));
  }
  if (state?.version === 6) {
    const migrated=validateWorld(state);
    const activations=migrated.catalog.some(entry=>entry.id==='lamp' && entry.actions.includes('build'))
      ? [{id:randomUUID(),operationId:randomUUID(),capabilityId:'lamp',action:'build',actionVersion:1,
        catalogVersion:migrated.catalogVersion,revision:migrated.revision}]
      : [];
    return migrateWorld({...migrated,version:7,activations});
  }
  if (state?.version===7) {
    const migrated=validateWorld(state);
    return validateWorld({...migrated,version:8,projects:migrated.projects.map(project=>({...project,steps:[]}))});
  }
  return validateWorld(state);
}
function validLandmarkLabel(value, max, multiline = false) {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= max && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value) && (multiline || !/[\r\n]/.test(value));
}
function validProjectTaskUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password; }
  catch { return false; }
}
function validProjectStep(step,worldId,criteriaLength) {
  const keys=['stepId','worldId','catalogVersion','criterionIndex','capabilityId','action','actionVersion','input'];
  if ((!exactKeys(step,keys)&&!exactKeys(step,[...keys,'taskUrl'])) ||
      typeof step.stepId!=='string' || !worldIdPattern.test(step.stepId) || step.worldId!==worldId ||
      !Number.isSafeInteger(step.catalogVersion) || step.catalogVersion<1 ||
      !Number.isSafeInteger(step.criterionIndex) || step.criterionIndex<0 || step.criterionIndex>=criteriaLength ||
      step.capabilityId!=='lamp' || step.action!=='build' || step.actionVersion!==1 ||
      !exactKeys(step.input,['position','size','color']) || !exactKeys(step.input.position,['x','y','z']) ||
      !exactKeys(step.input.size,['x','y','z']) || typeof step.input.color!=='string' || !/^#[a-f0-9]{6}$/i.test(step.input.color) ||
      (Object.hasOwn(step,'taskUrl')&&!validProjectTaskUrl(step.taskUrl))) return false;
  try { vector(step.input.position); vector(step.input.size,true); return true; } catch { return false; }
}
function validateProject(project, worldId, worldRevision, saveVersion) {
  const uuid = worldIdPattern, versioned=saveVersion>=8;
  const projectKeys=['id','worldId','ownerId','goal','criteria','status','revision','operations',...(versioned?['steps']:[])];
  if ((!exactKeys(project,projectKeys)&&!exactKeys(project,[...projectKeys,'siteNotes'])) ||
      (Object.hasOwn(project,'siteNotes')&&(typeof project.siteNotes!=='string'||[...project.siteNotes].length>1000||/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(project.siteNotes)||(project.siteNotes.trim().length>0&&!validLandmarkLabel(project.siteNotes,1000,true)))) ||
      typeof project.id !== 'string' || !uuid.test(project.id) || project.worldId !== worldId ||
      typeof project.ownerId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(project.ownerId) ||
      !validLandmarkLabel(project.goal,2000,true) || !Array.isArray(project.criteria) || project.criteria.length < 1 || project.criteria.length > 32 ||
      project.criteria.some(item => !validLandmarkLabel(item,240)) || !['active','cancelled'].includes(project.status) ||
      !Number.isSafeInteger(project.revision) || project.revision < 0 || !Array.isArray(project.operations) || project.operations.length > 1000 ||
      (versioned&&(!Array.isArray(project.steps)||project.steps.length>1000)))
    fail('invalid_state','Invalid saved project.',500);
  const stepIds=new Set();
  if (versioned) for (const step of project.steps) {
    if (!validProjectStep(step,worldId,project.criteria.length) || stepIds.has(step.stepId))
      fail('invalid_state','Invalid saved project step.',500);
    stepIds.add(step.stepId);
  }
  const operationIds = new Set(), linkedStepIds=new Set();
  for (const operation of project.operations) {
    const hasCriterionIndex=Object.hasOwn(operation,'criterionIndex'),hasStepId=Object.hasOwn(operation,'stepId');
    const keys=['id','fingerprint','revision','objectIds',...(hasCriterionIndex?['criterionIndex']:[]),...(hasStepId?['stepId']:[])];
    if (!exactKeys(operation,keys) || typeof operation.id !== 'string' || !uuid.test(operation.id) ||
        operationIds.has(operation.id) || typeof operation.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(operation.fingerprint) ||
        !Number.isSafeInteger(operation.revision) || operation.revision < 0 || operation.revision > worldRevision ||
        !Array.isArray(operation.objectIds) || operation.objectIds.length < 1 || operation.objectIds.length > 32 ||
        operation.objectIds.some(id => typeof id !== 'string' || !uuid.test(id)) || new Set(operation.objectIds).size !== operation.objectIds.length ||
        (hasCriterionIndex&&(!Number.isSafeInteger(operation.criterionIndex)||operation.criterionIndex<0||operation.criterionIndex>=project.criteria.length)) ||
        (hasStepId&&(!versioned || !hasCriterionIndex || typeof operation.stepId!=='string' || !stepIds.has(operation.stepId) || linkedStepIds.has(operation.stepId) ||
          project.steps.find(step=>step.stepId===operation.stepId)?.criterionIndex!==operation.criterionIndex)))
      fail('invalid_state','Invalid saved project operation.',500);
    operationIds.add(operation.id);
    if(hasStepId)linkedStepIds.add(operation.stepId);
  }
}
function validWorldActivation(activation) {
  return exactKeys(activation,['id','operationId','capabilityId','action','actionVersion','catalogVersion','revision']) &&
    typeof activation.id==='string' && worldIdPattern.test(activation.id) &&
    typeof activation.operationId==='string' && worldIdPattern.test(activation.operationId) &&
    typeof activation.capabilityId==='string' && /^[a-z][a-z0-9_-]{0,63}$/.test(activation.capabilityId) &&
    typeof activation.action==='string' && /^[a-z][a-z0-9_-]{0,63}$/.test(activation.action) &&
    Number.isSafeInteger(activation.actionVersion) && activation.actionVersion>=1 &&
    Number.isSafeInteger(activation.catalogVersion) && activation.catalogVersion>=1 &&
    Number.isSafeInteger(activation.revision) && activation.revision>=0;
}
export function validateWorld(state) {
  if (!state || ![1,2,3,4,5,6,7,8].includes(state.version) || (state.version >= 2 && (typeof state.worldId !== 'string' || !worldIdPattern.test(state.worldId) || !Number.isSafeInteger(state.catalogVersion) || state.catalogVersion < 1 || !validCatalog(state.catalog))) ||
      (state.version >= 3 && (!Array.isArray(state.projects) || state.projects.length > 1000)) ||
      (state.version >= 5 && (!Array.isArray(state.blueprints) || state.blueprints.length > 1000)) ||
      (state.version >= 7 && (!Array.isArray(state.activations) || state.activations.length > 1000)) ||
      !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.objects) || state.objects.length > 5000 || !Array.isArray(state.players) || state.players.length > 1000) fail('invalid_state', 'Invalid saved world. Refusing to overwrite it.', 500);
  state = structuredClone(state);
  if (!Object.hasOwn(state,'lighting')) state.lighting = defaultLighting();
  else validateLighting(state.lighting);
  const ids = new Set();
  for (const o of state.objects) {
    if (!o || typeof o.id !== 'string' || ids.has(o.id) || !mechanics.includes(o.type) || typeof o.ownerId !== 'string' || !/^#[a-f0-9]{6}$/i.test(o.color)) fail('invalid_state', 'Invalid saved object.', 500);
    ids.add(o.id); vector(o.position); vector(o.size, true);
    if (SHAPE_TYPES.includes(o.type) ? (!SHAPE_DIRECTIONS.includes(o.direction) || !shapeDimensionsValid(o.type,o.direction,o.size)) : Object.hasOwn(o,'direction')) fail('invalid_state', 'Invalid saved shape direction or dimensions.', 500);
    if ((o.type === 'sign' && !validLandmarkLabel(o.text,240,true)) || (o.type === 'beacon' && !validLandmarkLabel(o.name,48))) fail('invalid_state','Invalid saved landmark label.',500);
    if (['door','gate'].includes(o.type)) {
      if (!Object.hasOwn(o,'state')) o.state = 'closed';
      if (!['open','closed'].includes(o.state)) fail('invalid_state','Invalid saved door state.',500);
      if (!Object.hasOwn(o,'version')) o.version = 0;
      if (!Number.isSafeInteger(o.version) || o.version < 0) fail('invalid_state','Invalid saved object version.',500);
      if (!Object.hasOwn(o,'usePolicy')) o.usePolicy = 'owner_admin';
      if (!['owner_admin','all_players'].includes(o.usePolicy)) fail('invalid_state','Invalid saved use policy.',500);
    }
    if (o.type === 'lamp') {
      if (!Object.hasOwn(o,'on')) o.on = true;
      if (typeof o.on !== 'boolean') fail('invalid_state','Invalid saved lamp state.',500);
      if (!Object.hasOwn(o,'intensity')) o.intensity = 2;
      if (!inRange(o.intensity,.25,4)) fail('invalid_state','Invalid saved lamp intensity.',500);
      if (!Object.hasOwn(o,'range')) o.range = 8;
      if (!inRange(o.range,2,16)) fail('invalid_state','Invalid saved lamp range.',500);
      if (!Object.hasOwn(o,'version')) o.version = 0;
      if (!Number.isSafeInteger(o.version) || o.version < 0) fail('invalid_state','Invalid saved lamp version.',500);
      if (!Object.hasOwn(o,'usePolicy')) o.usePolicy = 'owner_admin';
      if (!usePolicies.includes(o.usePolicy)) fail('invalid_state','Invalid saved lamp access policy.',500);
    }
    if (o.type === 'button') {
      if (!Object.hasOwn(o,'targetId')) o.targetId = null;
      if (o.targetId !== null && (typeof o.targetId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(o.targetId))) fail('invalid_state','Invalid saved button target.',500);
      if (!Object.hasOwn(o,'targetState')) o.targetState = 'open';
      if (!['open','closed'].includes(o.targetState)) fail('invalid_state','Invalid saved button target state.',500);
      if (!Object.hasOwn(o,'version')) o.version = 0;
      if (!Number.isSafeInteger(o.version) || o.version < 0) fail('invalid_state','Invalid saved object version.',500);
      if (!Object.hasOwn(o,'usePolicy')) o.usePolicy = 'owner_admin';
      if (!['owner_admin','all_players'].includes(o.usePolicy)) fail('invalid_state','Invalid saved use policy.',500);
      if (Object.hasOwn(o,'rule') && o.rule !== null && !validButtonRule(o.rule)) fail('invalid_state','Invalid saved button rule.',500);
      if (Object.hasOwn(o,'lastRun') && o.lastRun !== null && !validButtonRun(o.lastRun)) fail('invalid_state','Invalid saved button run.',500);
      if (o.rule && o.targetId !== null) fail('invalid_state','A programmed button cannot also have a legacy target.',500);
    }
    for (const [key, value] of Object.entries(physicsDefaults[o.type])) {
      if (!Object.hasOwn(o, key)) o[key] = ['door','gate'].includes(o.type) && key === 'blocksMovement' ? o.state !== 'open' : value;
      else if (typeof o[key] !== 'boolean') fail('invalid_state', 'Invalid saved object physics.', 500);
    }
    if ((o.type === 'door' || o.type === 'gate') && (o.blocksMovement !== (o.state === 'closed') || o.supportsPlayer)) fail('invalid_state','Door collision must match its saved state.',500);
    if (o.type === 'button' && (o.blocksMovement || o.supportsPlayer)) fail('invalid_state','Buttons cannot block or support player movement.',500);
    if (o.type === 'lamp' && (o.blocksMovement || o.supportsPlayer)) fail('invalid_state','Lamps cannot block or support player movement.',500);
  }
  const players = new Set();
  for (const p of state.players) {
    if (!p || typeof p.id !== 'string' || players.has(p.id)) fail('invalid_state', 'Invalid saved player.', 500);
    players.add(p.id); vector(p.position);
    if (!Object.hasOwn(p, 'velocityY')) { p.position.y = 0; p.velocityY = 0; }
    else if (typeof p.velocityY !== 'number' || !Number.isFinite(p.velocityY) || Math.abs(p.velocityY) > 20) fail('invalid_state', 'Invalid saved player movement.', 500);
  }
  if (state.version >= 3) {
    const projectIds = new Set();
    for (const project of state.projects) {
      validateProject(project,state.worldId,state.revision,state.version);
      if (projectIds.has(project.id)) fail('invalid_state','Duplicate saved project.',500);
      projectIds.add(project.id);
    }
  }
  if (state.version >= 5) {
    const blueprintIds = new Set();
    for (const blueprint of state.blueprints) {
      validateBlueprint(blueprint,state.worldId,state.revision,state.version);
      if (blueprintIds.has(blueprint.id)) fail('invalid_state','Duplicate saved blueprint.',500);
      blueprintIds.add(blueprint.id);
    }
  }
  if (state.version >= 7) {
    const activationIds=new Set(), operationIds=new Set(), actions=new Set();
    for (const activation of state.activations) {
      if (!validWorldActivation(activation) || activation.revision > state.revision || activationIds.has(activation.id) ||
          operationIds.has(activation.operationId) || actions.has(`${activation.capabilityId}/${activation.action}`))
        fail('invalid_state','Invalid saved capability activation.',500);
      activationIds.add(activation.id);operationIds.add(activation.operationId);actions.add(`${activation.capabilityId}/${activation.action}`);
    }
  }
  return state;
}
function actionError(message) { fail('schema_mismatch',message); }
function requireWorldBinding(state, request, keys) {
  if (!exactKeys(request,keys)) actionError('Request must match the current world action schema.');
  if (typeof request.worldId !== 'string') actionError('worldId is required.');
  if (request.worldId !== state.worldId) fail('wrong_world','Request targets a different world.',409);
  if (!Number.isSafeInteger(request.catalogVersion) || request.catalogVersion < 1) actionError('catalogVersion must be a positive integer.');
  if (request.catalogVersion !== state.catalogVersion) fail('stale_version','The world catalog changed. Read it again before applying.',409);
  if (typeof request.capabilityId !== 'string' || typeof request.action !== 'string') actionError('Capability and action are required.');
}
function vectorSchema(size = false) {
  const value = {type:'number'};
  if (size) { value.minimum = .25; value.maximum = 50; }
  else { value.minimum = -1000; value.maximum = 1000; }
  return {type:'object',properties:{x:{...value},y:{...value},z:{...value}},required:['x','y','z'],additionalProperties:false};
}
function buildInputSchema(capabilityId) {
  const properties = {
    position:vectorSchema(),
    size:{...vectorSchema(true),description:'Object dimensions; each component is 0.25–50.'},
    color:{type:'string',pattern:'^#[a-fA-F0-9]{6}$',description:'Hex object color.'},
  };
  const required = ['position','size','color'];
  if (SHAPE_TYPES.includes(capabilityId)) { properties.direction={type:'string',enum:SHAPE_DIRECTIONS}; required.push('direction'); }
  if (capabilityId === 'sign') { properties.text={type:'string',minLength:1,maxLength:240}; required.push('text'); }
  if (capabilityId === 'beacon') { properties.name={type:'string',minLength:1,maxLength:48}; required.push('name'); }
  return {type:'object',properties,required,additionalProperties:false};
}
function buttonLampRuleSchema() {
  return {type:'object',properties:{
    lampId:{type:'string',pattern:'^[a-zA-Z0-9_-]{1,128}$'},
    durationSeconds:{type:'integer',minimum:1,maximum:86_400},
    enabled:{type:'boolean'},
  },required:['lampId','durationSeconds','enabled'],additionalProperties:false};
}
function configureLampRuleInputSchema() {
  return {type:'object',properties:{
    buttonId:{type:'string',pattern:'^[a-zA-Z0-9_-]{1,128}$'},
    rule:buttonLampRuleSchema(),
    expectedVersion:{type:'integer',minimum:0,description:'Current button version from world_state.'},
    expectedTargetVersion:{type:'integer',minimum:0,description:'Current lamp version from world_state.'},
    expected:{type:'object',properties:{rule:{oneOf:[{type:'null'},buttonLampRuleSchema()]}},required:['rule'],additionalProperties:false},
  },required:['buttonId','rule','expectedVersion','expectedTargetVersion','expected'],additionalProperties:false};
}
export function worldActionVersion(capabilityId, action) {
  return capabilityId==='lamp' && action==='build' ? 1 : null;
}
export function worldActivationView(activation) {
  return {activationId:activation.id,capabilityId:activation.capabilityId,action:activation.action,
    actionVersion:activation.actionVersion,catalogVersion:activation.catalogVersion,revision:activation.revision};
}
function worldActionIsActive(state,capabilityId,action) {
  const version=worldActionVersion(capabilityId,action);
  return version===null || (state.activations??[]).some(item=>item.capabilityId===capabilityId && item.action===action &&
    item.actionVersion===version && item.catalogVersion===state.catalogVersion);
}
export function requireWorldActionActivation(state,capabilityId,action) {
  const version=worldActionVersion(capabilityId,action);
  if (version!==null && !worldActionIsActive(state,capabilityId,action))
    fail('capability_not_activated',`The world must activate ${capabilityId}/${action} action version ${version} for catalog version ${state.catalogVersion}.`,409);
}
export function worldCatalog(state, catalog = state.catalog) {
  const capabilities=structuredClone(catalog).map(entry=>({...entry,actions:entry.actions.filter(action=>worldActionIsActive(state,entry.id,action))}));
  const installedActions=catalog.flatMap(entry=>entry.actions.map(action=>({capabilityId:entry.id,action,actionVersion:worldActionVersion(entry.id,action)}))).filter(item=>item.actionVersion!==null);
  return {worldId:state.worldId,catalogVersion:state.catalogVersion,capabilities,installedActions,
    activations:(state.activations??[]).map(worldActivationView)};
}
export function worldSchema(state, request, catalog = state.catalog) {
  requireWorldBinding(state,request,['worldId','catalogVersion','capabilityId','action']);
  const capability = catalog.find(entry => entry.id === request.capabilityId);
  if (!capability || !capability.actions.includes(request.action)) fail('unsupported_capability','This world action is not available.',409);
  requireWorldActionActivation(state,request.capabilityId,request.action);
  const inputSchema=request.action==='build'?buildInputSchema(request.capabilityId):configureLampRuleInputSchema();
  const actionVersion=worldActionVersion(request.capabilityId,request.action);
  return {worldId:state.worldId,catalogVersion:state.catalogVersion,capabilityId:request.capabilityId,action:request.action,
    ...(actionVersion===null?{}:{actionVersion}),inputSchema};
}
export function activateWorldCapability(state, actor, request, catalog = state.catalog) {
  if (!exactKeys(request,['operationId','worldId','catalogVersion','capabilityId','action','actionVersion']))
    actionError('Activation must match the current world capability schema.');
  if (typeof request.worldId!=='string') actionError('worldId is required.');
  if (request.worldId!==state.worldId) fail('wrong_world','Request targets a different world.',409);
  if (!Number.isSafeInteger(request.catalogVersion) || request.catalogVersion<1) actionError('catalogVersion must be a positive integer.');
  if (typeof request.capabilityId!=='string' || typeof request.action!=='string') actionError('Capability and action are required.');
  if (!Number.isSafeInteger(request.actionVersion) || request.actionVersion<1) actionError('actionVersion must be a positive integer.');
  if (typeof request.operationId!=='string' || !worldIdPattern.test(request.operationId)) actionError('operationId must be a UUID.');
  if (actor.role!=='admin') fail('forbidden','Only a world admin may activate a capability.',403);
  const previous=state.activations.find(item=>item.operationId===request.operationId);
  if (previous) {
    if (previous.capabilityId!==request.capabilityId || previous.action!==request.action ||
        previous.actionVersion!==request.actionVersion || previous.catalogVersion!==request.catalogVersion)
      fail('operation_conflict','This activation operation ID was already used for different content.',409);
    return {state,result:{worldId:state.worldId,activation:worldActivationView(previous)}};
  }
  if (request.catalogVersion!==state.catalogVersion)
    fail('stale_version',`World activation requires catalog version ${state.catalogVersion}; request used ${request.catalogVersion}.`,409);
  const supportedVersion=worldActionVersion(request.capabilityId,request.action);
  if (supportedVersion===null) fail('unsupported_capability','This world action cannot be activated by this server.',409);
  if (request.actionVersion!==supportedVersion)
    fail('incompatible_action_version',`${request.capabilityId}/${request.action} requires action version ${supportedVersion}; request used ${request.actionVersion}.`,409);
  const capability=catalog.find(entry=>entry.id===request.capabilityId);
  if (!capability || !capability.actions.includes(request.action))
    fail('unsupported_capability',`${request.capabilityId}/${request.action} action version ${supportedVersion} is not present in catalog version ${state.catalogVersion}.`,409);
  const active=state.activations.find(item=>item.capabilityId===request.capabilityId && item.action===request.action);
  if (active) fail('already_active',`${request.capabilityId}/${request.action} is already active at action version ${active.actionVersion} and catalog version ${active.catalogVersion}.`,409);
  if (state.revision>=Number.MAX_SAFE_INTEGER) fail('revision_exhausted','World revision limit reached.',409);
  const activation={id:randomUUID(),operationId:request.operationId,capabilityId:request.capabilityId,action:request.action,
    actionVersion:request.actionVersion,catalogVersion:request.catalogVersion,revision:state.revision+1};
  const next={...state,revision:activation.revision,activations:[...state.activations,activation]};
  return {state:next,result:{worldId:state.worldId,activation:worldActivationView(activation)}};
}
function boundAction(state, payload, catalog) {
  requireWorldBinding(state,payload,['worldId','catalogVersion','capabilityId','action','input']);
  const capability = catalog.find(entry => entry.id === payload.capabilityId);
  if (!capability || !capability.actions.includes(payload.action) || !mechanics.includes(payload.capabilityId)) fail('unsupported_capability','This world action is not implemented.',409);
  if (payload.action === 'configure_lamp_rule') {
    const input=payload.input;
    if (payload.capabilityId !== 'button' || !exactKeys(input,['buttonId','rule','expectedVersion','expectedTargetVersion','expected']) ||
        typeof input.buttonId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.buttonId) ||
        !exactKeys(input.rule,['lampId','durationSeconds','enabled']) || !exactKeys(input.expected,['rule']) ||
        (input.expected.rule !== null && !exactKeys(input.expected.rule,['lampId','durationSeconds','enabled'])))
      actionError('Button lamp rule input does not match its schema.');
    return {type:'update',id:input.buttonId,rule:structuredClone(input.rule),expectedVersion:input.expectedVersion,
      expectedTargetVersion:input.expectedTargetVersion,expected:{rule:structuredClone(input.expected.rule)}};
  }
  if (payload.action !== 'build') fail('unsupported_capability','This world action is not implemented.',409);
  const input = payload.input;
  const keys = ['position','size','color'];
  if (SHAPE_TYPES.includes(payload.capabilityId)) keys.push('direction');
  if (payload.capabilityId === 'sign') keys.push('text');
  if (payload.capabilityId === 'beacon') keys.push('name');
  if (!exactKeys(input,keys) || !exactKeys(input.position,['x','y','z']) || !exactKeys(input.size,['x','y','z'])) actionError('Build input does not match its schema.');
  if ((SHAPE_TYPES.includes(payload.capabilityId) && typeof input.direction !== 'string') ||
      (payload.capabilityId === 'sign' && typeof input.text !== 'string') ||
      (payload.capabilityId === 'beacon' && typeof input.name !== 'string')) actionError('Build input does not match its schema.');
  return {type:'build',objectType:payload.capabilityId,position:vector(input.position),size:vector(input.size,true),color:input.color,
    ...(SHAPE_TYPES.includes(payload.capabilityId)?{direction:input.direction}:{}),
    ...(payload.capabilityId==='sign'?{text:input.text}:{}),
    ...(payload.capabilityId==='beacon'?{name:input.name}:{})};
}
export function validateProjectActionStep(state,step,criterionCount,catalog=state.catalog) {
  if (step?.worldId!==state.worldId) fail('wrong_world','Project step targets a different world.',409);
  if (!Number.isSafeInteger(step?.catalogVersion) || step.catalogVersion!==state.catalogVersion)
    fail('stale_version','The world catalog changed. Read it again before saving.',409);
  if (!Number.isSafeInteger(step?.actionVersion) || step.actionVersion!==worldActionVersion(step?.capabilityId,step?.action))
    fail('stale_version','The installed action version changed. Read the catalog again.',409);
  if (!validProjectStep(step,state.worldId,criterionCount))
    actionError('Project step does not match the installed lamp/build action version or project criterion.');
  boundAction(state,{worldId:step.worldId,catalogVersion:step.catalogVersion,capabilityId:step.capabilityId,action:step.action,input:step.input},catalog);
  return structuredClone(step);
}
export function previewWorldAction(state, actor, payload, catalog = state.catalog) {
  const command = boundAction(state,payload,catalog);
  const {result} = applyCommand(state,actor,command);
  const preview = command.type === 'update'
    ? {kind:'button_lamp_rule',buttonId:command.id,rule:structuredClone(command.rule)}
    : {objectType:command.objectType,position:result.object.position,size:result.object.size,color:result.object.color,
      ...(Object.hasOwn(command,'direction')?{direction:command.direction}:{}),
      ...(Object.hasOwn(command,'text')?{text:command.text}:{}),
      ...(Object.hasOwn(command,'name')?{name:command.name}:{})};
  return {preview,apply:{worldId:state.worldId,catalogVersion:state.catalogVersion,capabilityId:payload.capabilityId,action:payload.action,input:structuredClone(payload.input)}};
}
export function applyWorldAction(state, actor, payload, catalog = state.catalog) {
  return applyCommand(state,actor,boundAction(state,payload,catalog));
}
export function applyWorldActions(state, actor, payload, catalog = state.catalog) {
  if (!exactKeys(payload,['worldId','catalogVersion','actions']) || typeof payload.worldId !== 'string' ||
      !Number.isSafeInteger(payload.catalogVersion) || payload.catalogVersion < 1 || !Array.isArray(payload.actions) ||
      payload.actions.length < 1 || payload.actions.length > 32) actionError('Project Apply needs a world binding and 1–32 build actions.');
  if (payload.worldId !== state.worldId) fail('wrong_world','Request targets a different world.',409);
  if (payload.catalogVersion !== state.catalogVersion) fail('stale_version','The world catalog changed. Read it again before applying.',409);
  const commands = payload.actions.map(action => {
    if (!exactKeys(action,['capabilityId','action','input']) || action.action !== 'build') actionError('Project Apply supports build actions only.');
    return boundAction(state,{worldId:payload.worldId,catalogVersion:payload.catalogVersion,...action},catalog);
  });
  if (commands.length === 1) return applyCommand(state,actor,commands[0]);
  return applyCommand(state,actor,{type:'build_group',objects:commands.map(({objectType,position,size,color,direction,text,name}) =>
    ({objectType,position,size,color,...(direction === undefined ? {} : {direction}),...(text === undefined ? {} : {text}),...(name === undefined ? {} : {name})}))});
}
function blueprintRequirements(members) {
  const capabilities = new Map();
  const add = (id, action) => {
    if (!capabilities.has(id)) capabilities.set(id, new Set());
    capabilities.get(id).add(action);
  };
  for (const member of members) {
    add(member.objectType,'build');
    if (member.link?.kind === 'button_lamp_rule') add('button','configure_lamp_rule');
  }
  return [...capabilities].sort(([a],[b])=>a.localeCompare(b)).map(([id,actions])=>({id,actions:[...actions].sort()}));
}
function validBlueprintVector(value,min,max) {
  return exactKeys(value,['x','y','z']) && ['x','y','z'].every(axis=>typeof value[axis]==='number'&&Number.isFinite(value[axis])&&value[axis]>=min&&value[axis]<=max);
}
function validBlueprintMember(member) {
  if (!member || typeof member!=='object' || Array.isArray(member) || !mechanics.includes(member.objectType)) return false;
  const directional=SHAPE_TYPES.includes(member.objectType),keys=['localId','objectType','position','size','color'];
  if (directional) keys.push('direction');
  if (member.objectType==='sign') keys.push('text');
  if (member.objectType==='beacon') keys.push('name');
  if (Object.hasOwn(member,'link')) keys.push('link');
  return exactKeys(member,keys) && typeof member.localId==='string' && /^m(?:0|[1-9][0-9]?)$/.test(member.localId) &&
    validBlueprintVector(member.position,-2000,2000) && validBlueprintVector(member.size,.25,50) &&
    typeof member.color==='string' && /^#[a-f0-9]{6}$/i.test(member.color) &&
    (!directional || (SHAPE_DIRECTIONS.includes(member.direction)&&shapeDimensionsValid(member.objectType,member.direction,member.size))) &&
    (member.objectType!=='sign' || validLandmarkLabel(member.text,240,true)) &&
    (member.objectType!=='beacon' || validLandmarkLabel(member.name,48)) &&
    (!Object.hasOwn(member,'link') || (member.objectType==='button' &&
      ((exactKeys(member.link,['kind','targetLocalId','targetState']) && member.link.kind==='button_target' &&
        typeof member.link.targetLocalId==='string' && ['open','closed'].includes(member.link.targetState)) ||
       (exactKeys(member.link,['kind','targetLocalId','durationSeconds','enabled']) && member.link.kind==='button_lamp_rule' &&
        typeof member.link.targetLocalId==='string' && Number.isSafeInteger(member.link.durationSeconds) &&
        member.link.durationSeconds>=1 && member.link.durationSeconds<=maxButtonRuleDurationSeconds && typeof member.link.enabled==='boolean'))));
}
function blueprintVersionSnapshot(blueprint,version) {
  if (version===1) return {version:1,sourceRevision:blueprint.sourceRevision,requiredCapabilities:blueprint.requiredCapabilities,members:blueprint.members};
  return blueprint.versions?.find(snapshot=>snapshot.version===version)??null;
}
function validateBlueprintSnapshot(snapshot,worldId,worldRevision) {
  if (!snapshot || !Number.isSafeInteger(snapshot.sourceRevision) || snapshot.sourceRevision<0 || snapshot.sourceRevision>worldRevision ||
      !Array.isArray(snapshot.members) || snapshot.members.length<1 || snapshot.members.length>32 ||
      !Array.isArray(snapshot.requiredCapabilities))
    fail('invalid_state','Invalid saved blueprint version.',500);
  const localIds=new Set();
  for (const member of snapshot.members) {
    if (!validBlueprintMember(member) || localIds.has(member.localId)) fail('invalid_state','Invalid saved blueprint member.',500);
    localIds.add(member.localId);
  }
  for (const member of snapshot.members) if (member.link) {
    const target=snapshot.members.find(item=>item.localId===member.link.targetLocalId);
    const expected=member.link.kind==='button_lamp_rule'?'lamp':'door';
    if (!target || (expected==='lamp' ? target.objectType!=='lamp' : !['door','gate'].includes(target.objectType)))
      fail('invalid_state','Invalid saved blueprint link.',500);
  }
  if (JSON.stringify(snapshot.requiredCapabilities)!==JSON.stringify(blueprintRequirements(snapshot.members)))
    fail('invalid_state','Invalid saved blueprint capabilities.',500);
}
function validateBlueprint(blueprint,worldId,worldRevision,saveVersion) {
  const versioned=saveVersion>=6;
  const keys=['id','version','sourceWorldId','ownerId','sourceRevision','requiredCapabilities','members','placements',
    ...(versioned?['versions','verificationEvidence']:[])];
  if (!exactKeys(blueprint,keys) || typeof blueprint.id!=='string' || !worldIdPattern.test(blueprint.id) ||
      blueprint.version!==1 || blueprint.sourceWorldId!==worldId ||
      typeof blueprint.ownerId!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(blueprint.ownerId) ||
      !Array.isArray(blueprint.placements) || blueprint.placements.length>1000 ||
      (versioned&&(!Array.isArray(blueprint.versions)||blueprint.versions.length>999||
        !Array.isArray(blueprint.verificationEvidence)||blueprint.verificationEvidence.length>1000)))
    fail('invalid_state','Invalid saved blueprint.',500);
  validateBlueprintSnapshot(blueprint,worldId,worldRevision);
  const versions=new Set([1]);let previousVersion=1;
  if (versioned) for (const snapshot of blueprint.versions) {
    if (!exactKeys(snapshot,['version','sourceRevision','requiredCapabilities','members']) || snapshot.version!==previousVersion+1)
      fail('invalid_state','Invalid saved blueprint version.',500);
    validateBlueprintSnapshot(snapshot,worldId,worldRevision);
    versions.add(snapshot.version);previousVersion=snapshot.version;
  }
  const operationIds=new Map();
  for (const placement of blueprint.placements) {
    const blueprintVersion=versioned?placement.blueprintVersion:1;
    const snapshot=blueprintVersionSnapshot(blueprint,blueprintVersion);
    const placementKeys=versioned?['blueprintVersion','operationId','fingerprint','revision','objectIds']:
      ['operationId','fingerprint','revision','objectIds'];
    if (!exactKeys(placement,placementKeys) || !versions.has(blueprintVersion) ||
        typeof placement.operationId!=='string' || !worldIdPattern.test(placement.operationId) || operationIds.has(placement.operationId) ||
        typeof placement.fingerprint!=='string' || !/^[a-f0-9]{64}$/.test(placement.fingerprint) ||
        !Number.isSafeInteger(placement.revision) || placement.revision<1 || placement.revision>worldRevision ||
        !Array.isArray(placement.objectIds) || placement.objectIds.length!==snapshot.members.length ||
        placement.objectIds.some(id=>typeof id!=='string'||!worldIdPattern.test(id)) || new Set(placement.objectIds).size!==placement.objectIds.length)
      fail('invalid_state','Invalid saved blueprint placement.',500);
    operationIds.set(placement.operationId,placement);
  }
  if (versioned) {
    const evidenceIds=new Set();
    for (const evidence of blueprint.verificationEvidence) {
      const placement=operationIds.get(evidence.operationId);
      if (!exactKeys(evidence,['blueprintVersion','operationId','revision','objectIds']) ||
          typeof evidence.operationId!=='string' || evidenceIds.has(evidence.operationId) ||
          !placement || evidence.blueprintVersion!==placement.blueprintVersion || evidence.revision!==placement.revision ||
          JSON.stringify(evidence.objectIds)!==JSON.stringify(placement.objectIds))
        fail('invalid_state','Invalid saved blueprint verification evidence.',500);
      evidenceIds.add(evidence.operationId);
    }
  }
}
function requireBlueprintOwner(blueprint,actor) {
  if (!blueprint || blueprint.ownerId!==actor.id) fail('not_found','Blueprint not found.',404);
  if (actor.role==='viewer') fail('forbidden','Viewers cannot use blueprints.',403);
}
function requireBlueprintCapabilities(blueprint,catalog) {
  for (const requirement of blueprint.requiredCapabilities) {
    const capability=catalog.find(item=>item.id===requirement.id);
    if (!capability || requirement.actions.some(action=>!capability.actions.includes(action)))
      fail('unsupported_capability','The current catalog does not support this blueprint.',409);
  }
}
function blueprintLinkFor(state,object,selected) {
  if (object.rule) {
    const target=selected.get(object.rule.lampId);
    if (!target) {
      if (state.objects.some(item=>item.id===object.rule.lampId)) fail('unsupported_external_link','Blueprints cannot include links outside the selected group.',409);
      fail('invalid_target','The blueprint source lamp no longer exists.',409);
    }
    if (target.type!=='lamp') fail('invalid_target','A button lamp rule must target a lamp.',409);
    return {kind:'button_lamp_rule',targetLocalId:target.localId,durationSeconds:object.rule.durationSeconds,enabled:object.rule.enabled};
  }
  if (object.targetId!==null) {
    const target=selected.get(object.targetId);
    if (!target) {
      if (state.objects.some(item=>item.id===object.targetId)) fail('unsupported_external_link','Blueprints cannot include links outside the selected group.',409);
      fail('invalid_target','The blueprint source target no longer exists.',409);
    }
    if (!['door','gate'].includes(target.type)) fail('invalid_target','A button target must be a door or gate.',409);
    return {kind:'button_target',targetLocalId:target.localId,targetState:object.targetState};
  }
  return null;
}
function validateBlueprintCapture(state,actor,input) {
  if (!exactKeys(input,['worldId','catalogVersion','expectedRevision','objectIds']) ||
      typeof input.worldId!=='string' || !worldIdPattern.test(input.worldId) ||
      !Number.isSafeInteger(input.catalogVersion) || input.catalogVersion<1 ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision<0 ||
      !Array.isArray(input.objectIds) || input.objectIds.length<1 || input.objectIds.length>32 ||
      input.objectIds.some(id=>typeof id!=='string'||id.length<1||id.length>128||/[\u0000-\u001f\u007f]/.test(id)) ||
      new Set(input.objectIds).size!==input.objectIds.length)
    actionError('Blueprint capture request must bind a world, catalog, revision, and 1–32 unique objects.');
  if (actor.role==='viewer') fail('forbidden','Viewers cannot save blueprints.',403);
  if (input.worldId!==state.worldId) fail('wrong_world','Request targets a different world.',409);
  if (input.catalogVersion!==state.catalogVersion) fail('stale_version','The world catalog changed. Read it again before saving.',409);
  if (input.expectedRevision!==state.revision) fail('stale_version','The world changed. Read it again before saving.',409);
}
function captureBlueprintSnapshot(state,actor,objectIds,catalog) {
  if (!Array.isArray(objectIds) || objectIds.length<1 || objectIds.length>32 ||
      objectIds.some(id=>typeof id!=='string'||id.length<1||id.length>128||/[\u0000-\u001f\u007f]/.test(id)) ||
      new Set(objectIds).size!==objectIds.length)
    actionError('Blueprint capture request must select 1–32 unique objects.');
  const selectedObjects=objectIds.map(id=>state.objects.find(object=>object.id===id));
  if (selectedObjects.some(object=>!object)) fail('not_found','A blueprint source object was not found.',404);
  if (selectedObjects.some(object=>object.ownerId!==actor.id)) fail('forbidden','Blueprints can include only objects you own.',403);
  const selected=new Map(selectedObjects.map((object,index)=>[object.id,{type:object.type,localId:'m'+index}]));
  const anchor=selectedObjects[0].position;
  const members=selectedObjects.map((object,index)=>{
    const member={localId:'m'+index,objectType:object.type,
      position:{x:object.position.x-anchor.x,y:object.position.y-anchor.y,z:object.position.z-anchor.z},
      size:structuredClone(object.size),color:object.color,
      ...(SHAPE_TYPES.includes(object.type)?{direction:object.direction}:{}),
      ...(object.type==='sign'?{text:object.text}:{}),
      ...(object.type==='beacon'?{name:object.name}:{})};
    const link=object.type==='button'?blueprintLinkFor(state,object,selected):null;
    if (link) member.link=link;
    return member;
  });
  const snapshot={sourceRevision:state.revision,requiredCapabilities:blueprintRequirements(members),members};
  requireBlueprintCapabilities(snapshot,catalog);
  return snapshot;
}
export function createWorldBlueprint(state,actor,input,catalog=state.catalog) {
  validateBlueprintCapture(state,actor,input);
  if (state.blueprints.length>=1000) fail('blueprint_capacity','Blueprint capacity reached.',409);
  const snapshot=captureBlueprintSnapshot(state,actor,input.objectIds,catalog);
  const blueprint={id:randomUUID(),version:1,sourceWorldId:state.worldId,ownerId:actor.id,...snapshot,
    placements:[],versions:[],verificationEvidence:[]};
  const next=structuredClone(state);next.blueprints.push(blueprint);
  return {state:validateWorld(next),result:structuredClone(blueprint)};
}
export function createWorldBlueprintVersion(state,actor,blueprint,input,catalog=state.catalog) {
  if (!exactKeys(input,['worldId','catalogVersion','expectedRevision','expectedBlueprintVersion','objectIds']) ||
      typeof input.worldId!=='string' || !worldIdPattern.test(input.worldId) ||
      !Number.isSafeInteger(input.catalogVersion) || input.catalogVersion<1 ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision<0 ||
      !Number.isSafeInteger(input.expectedBlueprintVersion) || input.expectedBlueprintVersion<1 ||
      !Array.isArray(input.objectIds) || input.objectIds.length<1 || input.objectIds.length>32 ||
      input.objectIds.some(id=>typeof id!=='string'||id.length<1||id.length>128||/[\u0000-\u001f\u007f]/.test(id)) ||
      new Set(input.objectIds).size!==input.objectIds.length)
    actionError('Blueprint version request must bind a world, catalog, revision, blueprint version, and 1–32 unique objects.');
  const current=state.blueprints.find(item=>item.id===blueprint?.id);
  if (!current || current.ownerId!==actor.id) fail('not_found','Blueprint not found.',404);
  if (actor.role==='viewer') fail('forbidden','Viewers cannot save blueprint versions.',403);
  if (input.worldId!==state.worldId || current.sourceWorldId!==state.worldId) fail('wrong_world','Blueprint targets a different world.',409);
  if (input.catalogVersion!==state.catalogVersion) fail('stale_version','The world catalog changed. Read it again before saving.',409);
  if (input.expectedRevision!==state.revision) fail('stale_version','The world changed. Read it again before saving.',409);
  const currentVersion=current.versions.at(-1)?.version??1;
  if (input.expectedBlueprintVersion!==currentVersion) fail('stale_version','The blueprint changed. Read it again before saving.',409);
  if (currentVersion>=1000) fail('blueprint_capacity','Blueprint version capacity reached.',409);
  const snapshot=captureBlueprintSnapshot(state,actor,input.objectIds,catalog);
  const version={version:currentVersion+1,...snapshot};
  const next=structuredClone(state),stored=next.blueprints.find(item=>item.id===current.id);
  stored.versions.push(version);
  return {state:validateWorld(next),result:{blueprintId:current.id,...structuredClone(version)}};
}
export function validateBlueprintPlacementInput(input,withOperationId=false) {
  const keys=['worldId','catalogVersion','blueprintVersion','anchor','rotation'];
  if (withOperationId) keys.unshift('operationId');
  if (!exactKeys(input,keys) ||
      (withOperationId && (typeof input.operationId!=='string'||!worldIdPattern.test(input.operationId))) ||
      typeof input.worldId!=='string' || !worldIdPattern.test(input.worldId) ||
      !Number.isSafeInteger(input.catalogVersion) || input.catalogVersion<1 ||
      !Number.isSafeInteger(input.blueprintVersion) || input.blueprintVersion<1 ||
      !validBlueprintVector(input.anchor,-1000,1000) || ![0,90,180,270].includes(input.rotation))
    actionError('Blueprint placement request is invalid.');
  return structuredClone(input);
}
function blueprintPlacementDesigns(state,actor,blueprint,input,catalog,validateBuild=false) {
  requireBlueprintOwner(blueprint,actor);
  if (blueprint.sourceWorldId!==state.worldId || input.worldId!==state.worldId) fail('wrong_world','Blueprint targets a different world.',409);
  const snapshot=blueprintVersionSnapshot(blueprint,input.blueprintVersion);
  if (input.catalogVersion!==state.catalogVersion || !snapshot)
    fail('stale_version','The blueprint or world catalog changed. Read it again before applying.',409);
  requireBlueprintCapabilities(snapshot,catalog);
  const turns=input.rotation/90;
  const objects=snapshot.members.map(member=>{
    const {x,y,z}=member.position;
    const rotated=turns===0?{x,z}:turns===1?{x:-z,z:x}:turns===2?{x:-x,z:-z}:{x:z,z:-x};
    const position={x:input.anchor.x+rotated.x,y:input.anchor.y+y,z:input.anchor.z+rotated.z};
    if (!validBlueprintVector(position,-1000,1000)) fail('invalid_blueprint_geometry','The rotated blueprint exceeds world bounds.',409);
    const size=turns%2?{x:member.size.z,y:member.size.y,z:member.size.x}:structuredClone(member.size);
    const direction=member.direction===undefined?undefined:SHAPE_DIRECTIONS[(SHAPE_DIRECTIONS.indexOf(member.direction)+turns)%4];
    return {localId:member.localId,objectType:member.objectType,position,size,color:member.color,
      ...(direction===undefined?{}:{direction}),...(member.text===undefined?{}:{text:member.text}),
      ...(member.name===undefined?{}:{name:member.name}),...(member.link?{link:structuredClone(member.link)}:{})};
  });
  const actions=objects.map(({objectType,position,size,color,direction,text,name})=>({capabilityId:objectType,action:'build',
    input:{position,size,color,...(direction===undefined?{}:{direction}),...(text===undefined?{}:{text}),...(name===undefined?{}:{name})}}));
  if (validateBuild) applyWorldActions(state,actor,{worldId:state.worldId,catalogVersion:state.catalogVersion,actions},catalog);
  return objects;
}
function blueprintPlacementMatches(state,designs,created,actorId) {
  if (created.length!==designs.length || new Set(created.map(object=>object.id)).size!==created.length) return false;
  const ids=new Map(designs.map((design,index)=>[design.localId,created[index].id]));
  const sameVector=(a,b)=>a&&b&&['x','y','z'].every(axis=>a[axis]===b[axis]);
  return designs.every((design,index)=>{
    const actual=state.objects.find(object=>object.id===created[index].id);
    if (!actual || actual.ownerId!==actorId || actual.type!==design.objectType ||
        !sameVector(actual.position,design.position) || !sameVector(actual.size,design.size) || actual.color!==design.color ||
        Object.hasOwn(actual,'direction')!==Object.hasOwn(design,'direction') || actual.direction!==design.direction ||
        Object.hasOwn(actual,'text')!==Object.hasOwn(design,'text') || actual.text!==design.text ||
        Object.hasOwn(actual,'name')!==Object.hasOwn(design,'name') || actual.name!==design.name) return false;
    if (design.link?.kind==='button_target')
      return actual.targetId===ids.get(design.link.targetLocalId) && actual.targetState===design.link.targetState && actual.rule==null;
    if (design.link?.kind==='button_lamp_rule')
      return actual.targetId===null && actual.rule?.lampId===ids.get(design.link.targetLocalId) &&
        actual.rule.durationSeconds===design.link.durationSeconds && actual.rule.enabled===design.link.enabled;
    return design.objectType!=='button' || (actual.targetId===null && actual.rule==null);
  });
}
export function previewBlueprintPlacement(state,actor,blueprint,input,catalog=state.catalog) {
  const request=validateBlueprintPlacementInput(input,false);
  const objects=blueprintPlacementDesigns(state,actor,blueprint,request,catalog,true);
  return {preview:{blueprintId:blueprint.id,blueprintVersion:request.blueprintVersion,worldId:state.worldId,
    catalogVersion:state.catalogVersion,anchor:structuredClone(request.anchor),rotation:request.rotation,objects},
    apply:{operationId:randomUUID(),...request}};
}
export function applyBlueprintPlacement(state,actor,blueprint,input,catalog=state.catalog) {
  const request=validateBlueprintPlacementInput(input,true);
  const designs=blueprintPlacementDesigns(state,actor,blueprint,request,catalog,false);
  const snapshot=blueprintVersionSnapshot(blueprint,request.blueprintVersion);
  const actions=designs.map(({objectType,position,size,color,direction,text,name})=>({capabilityId:objectType,action:'build',
    input:{position,size,color,...(direction===undefined?{}:{direction}),...(text===undefined?{}:{text}),...(name===undefined?{}:{name})}}));
  const update=applyWorldActions(state,actor,{worldId:state.worldId,catalogVersion:state.catalogVersion,actions},catalog);
  const created=update.result.object?[update.result.object]:update.result.objects;
  const ids=new Map(snapshot.members.map((member,index)=>[member.localId,created[index].id]));
  for (let index=0;index<snapshot.members.length;index++) {
    const member=snapshot.members[index];
    if (!member.link) continue;
    const button=created[index],targetId=ids.get(member.link.targetLocalId);
    if (member.link.kind==='button_target') { button.targetId=targetId;button.targetState=member.link.targetState; }
    else button.rule={lampId:targetId,durationSeconds:member.link.durationSeconds,enabled:member.link.enabled};
  }
  if (!blueprintPlacementMatches(update.state,designs,created,actor.id))
    fail('invalid_state','The placed group did not match its blueprint version.',500);
  const evidence={blueprintVersion:request.blueprintVersion,operationId:request.operationId,
    revision:update.result.revision,objectIds:created.map(object=>object.id)};
  return {state:validateWorld(update.state),result:{blueprintId:blueprint.id,operationId:request.operationId,
    revision:update.result.revision,objectIds:evidence.objectIds},evidence};
}
function buildObject(actor, command, defaultsAllowed = true) {
  if (!mechanics.includes(command.objectType)) fail('new_mechanic_required','This mechanic is not implemented. Develop it in the repository and pass CI before deployment.',409);
  const directional = SHAPE_TYPES.includes(command.objectType);
  if (directional ? !SHAPE_DIRECTIONS.includes(command.direction) : Object.hasOwn(command,'direction')) fail('invalid_direction','Stairs and ramps need one cardinal uphill direction.');
  const defaults = {block:{x:2,y:2,z:2},bridge:{x:10,y:1,z:3},port:{x:12,y:1,z:8},sign:{x:3,y:2,z:.5},beacon:{x:1,y:4,z:1},lamp:{x:.5,y:2,z:.5},...SHAPE_DEFAULT_SIZES};
  const position = vector(command.position), size = vector(defaultsAllowed ? command.size ?? defaults[command.objectType] : command.size, true);
  if (directional && !shapeDimensionsValid(command.objectType,command.direction,size)) fail('invalid_shape_dimensions','Stairs need at least 0.5 units of run with rises no higher than 0.5; ramps are limited to 45 degrees.');
  const color = defaultsAllowed ? command.color ?? '#c8a570' : command.color;
  if (typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color)) fail('invalid_color','Use a hex color such as #c8a570.');
  const label = command.objectType === 'sign' ? {text:command.text} : command.objectType === 'beacon' ? {name:command.name} : {};
  if ((command.objectType === 'sign' && !validLandmarkLabel(label.text,240,true)) || (command.objectType === 'beacon' && !validLandmarkLabel(label.name,48))) fail('invalid_landmark_label','Sign text must be 1–240 characters; beacon names must be 1–48 single-line characters.');
  const object={id:randomUUID(),type:command.objectType,...(directional?{direction:command.direction}:{}),position,size,color,...label,ownerId:actor.id,...physicsDefaults[command.objectType],
    ...(['door','gate'].includes(command.objectType)?{state:'closed',usePolicy:'owner_admin',version:0}:{}),
    ...(command.objectType==='button'?{targetId:null,targetState:'open',usePolicy:'owner_admin',version:0}:{})};
  if(command.objectType==='lamp')Object.assign(object,{on:true,intensity:2,range:8,usePolicy:'owner_admin',version:0});
  return object;
}
export function applyCommand(state, actor, command, deltaSeconds = 0.25, context = {}) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) fail('invalid_command','Command must be an object.');
  if (!actor || !['viewer','builder','admin'].includes(actor.role)) fail('forbidden','Unknown role.',403);
  if ((command.type==='build' && command.objectType==='lamp') ||
      (command.type==='build_group' && Array.isArray(command.objects) && command.objects.some(object=>object?.objectType==='lamp')))
    requireWorldActionActivation(state,'lamp','build');
  const next = structuredClone(state);
  let result = {}, changed = true;
  switch (command.type) {
    case 'move': {
      if (Object.keys(command).some(key => !['type','position','jump'].includes(key)) || (Object.hasOwn(command,'jump') && typeof command.jump !== 'boolean')) fail('invalid_command','Move accepts only position and an optional boolean jump request.');
      const requested = vector(command.position);
      let player = next.players.find(p => p.id === actor.id);
      if (!player && next.players.length >= 1000) fail('world_full','Player capacity reached.',409);
      const moved = movePlayer(next,player ?? {position:{x:0,y:0,z:0},velocityY:0},{...command,position:requested},deltaSeconds);
      if (player) { player.position = moved.position; player.velocityY = moved.velocityY; }
      else { player = {id:actor.id,...moved}; next.players.push(player); }
      result = {position:player.position,velocityY:player.velocityY};
      break;
    }
    case 'build': {
      if (actor.role === 'viewer') fail('forbidden','Viewers cannot build.',403);
      if (next.objects.length >= 5000) fail('world_full','Object capacity reached.',409);
      const object = buildObject(actor, command);
      next.objects.push(object); result = {object}; break;
    }
    case 'build_group': {
      if (actor.role === 'viewer') fail('forbidden','Viewers cannot build.',403);
      if (!exactKeys(command, ['type','objects']) || !Array.isArray(command.objects) || command.objects.length < 1 || command.objects.length > 32) fail('invalid_command','Group construction requires 1–32 explicit object designs.');
      if (next.objects.length + command.objects.length > 5000) fail('world_full','Object capacity reached.',409);
      const objects = command.objects.map(design => {
        const directional = SHAPE_TYPES.includes(design?.objectType);
        const keys=['objectType','position','size','color'];
        if(directional)keys.push('direction');
        if(design?.objectType==='sign')keys.push('text');
        if(design?.objectType==='beacon')keys.push('name');
        if (!exactKeys(design, keys) || !exactKeys(design.position,['x','y','z']) || !exactKeys(design.size,['x','y','z'])) fail('invalid_command','Each design needs its mechanic fields and explicit position, size, and color.');
        return buildObject(actor, design, false);
      });
      next.objects.push(...objects); result = {objects}; break;
    }
    case 'move_group': {
      if (Object.keys(command).some(key => !['type','changes'].includes(key)) || !Array.isArray(command.changes) || command.changes.length < 2 || command.changes.length > 32) fail('invalid_command','Group movement requires 2–32 changes.');
      const ids = new Set(), changes = [];
      for (const change of command.changes) {
        if (!change || typeof change !== 'object' || Array.isArray(change) || Object.keys(change).length !== 3 || !['id','position','expectedPosition'].every(key => Object.hasOwn(change,key)) ||
            typeof change.id !== 'string' || !change.id || change.id.length > 128 || ids.has(change.id)) fail('invalid_command','Each group change needs a unique ID, position and expectedPosition.');
        ids.add(change.id);
        const object = next.objects.find(item => item.id === change.id);
        if (!object) fail('not_found',`Object ${change.id} not found.`,404);
        if (actor.role !== 'admin' && (actor.role !== 'builder' || object.ownerId !== actor.id)) fail('forbidden',`Only the owner or an admin may move object ${change.id}.`,403);
        const expectedPosition = vector(change.expectedPosition), position = vector(change.position);
        if (!['x','y','z'].every(axis => expectedPosition[axis] === object.position[axis])) fail('conflict',`Object ${change.id} changed since it was read. Refresh before moving the group.`,409);
        changes.push({object,position});
      }
      for (const {object,position} of changes) object.position = position;
      result = {objects:changes.map(({object})=>object)};
      break;
    }
    case 'update': {
      const object = next.objects.find(o => o.id === command.id);
      if (!object) fail('not_found','Object not found.',404);
      const lamp=object.type==='lamp',button=object.type==='button',interactive=['door','gate','button','lamp'].includes(object.type);
      const editable = ['position','size','color',...(interactive?[]:['blocksMovement','supportsPlayer']),...(object.type==='sign'?['text']:[]),...(object.type==='beacon'?['name']:[]),...(interactive?['usePolicy']:[]),...(lamp?['intensity','range']:[]),...(button?['targetId','targetState','rule']:[])];
      const configFields = ['usePolicy',...(lamp?['intensity','range']:[]),...(button?['targetId','targetState','rule']:[])];
      const hasButtonRule = button && Object.hasOwn(command,'rule');
      const ruleVersionFields = hasButtonRule ? (command.rule === null ? ['expectedVersion'] : ['expectedVersion','expectedTargetVersion']) : [];
      const updateFields = Object.keys(command).filter(key => !['type','id','expected','expectedVersion','expectedTargetVersion'].includes(key));
      const ownerConfigOnly = interactive && object.ownerId === actor.id && updateFields.length > 0 && updateFields.every(key => configFields.includes(key));
      if (actor.role !== 'admin' && !(object.ownerId === actor.id && (actor.role === 'builder' || ownerConfigOnly))) fail('forbidden','Only the owner or an admin may edit this object.',403);
      if (Object.keys(command).some(key => !['type','id','expected',...editable,...ruleVersionFields].includes(key)) || !editable.some(key => Object.hasOwn(command,key))) fail('invalid_command','Update requires editable object fields; identity, state and interactive physics cannot be changed.');
      if (hasButtonRule) {
        if (!Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 0 ||
            (command.rule !== null && (!Number.isSafeInteger(command.expectedTargetVersion) || command.expectedTargetVersion < 0))) fail('invalid_command','Button rule updates require the current button version and, for a lamp target, its current version.');
        if (command.expectedVersion !== object.version) fail('conflict','The button changed since it was read. Refresh before editing its lamp rule.',409);
      }
      if ([...configFields,'text','name',...(lamp?['color','position','size']:[])].some(key => Object.hasOwn(command,key)) && !Object.hasOwn(command,'expected')) fail('invalid_command','Changing lamp geometry, access, button links or landmark labels requires current values in expected.');
      if (Object.hasOwn(command,'expected')) {
        const expected = command.expected;
        const changed = editable.filter(key => Object.hasOwn(command,key));
        if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== changed.length || changed.some(key => !Object.hasOwn(expected,key))) fail('invalid_command','Expected values must cover exactly the edited fields.');
        for (const key of changed) {
          let matches;
          if (key === 'blocksMovement' || key === 'supportsPlayer') {
            if (typeof expected[key] !== 'boolean') fail('invalid_command','Expected physics values must be boolean.');
            matches = expected[key] === object[key];
          } else if (key === 'color') {
            if (typeof expected.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(expected.color)) fail('invalid_color','Expected color must be a hex color.');
            matches = expected.color.toLowerCase() === object.color.toLowerCase();
          } else if (key === 'text' || key === 'name') {
            if (!validLandmarkLabel(expected[key],key==='text'?240:48,key==='text')) fail('invalid_command','Expected landmark label is invalid.');
            matches = expected[key] === object[key];
          } else if (key === 'usePolicy') {
            if (!usePolicies.includes(expected[key])) fail('invalid_command','Expected access policy is invalid.');
            matches = expected[key] === object[key];
          } else if (key === 'intensity') {
            if (!inRange(expected[key],.25,4)) fail('invalid_command','Expected lamp intensity must be 0.25–4.');
            matches = expected[key] === object[key];
          } else if (key === 'range') {
            if (!inRange(expected[key],2,16)) fail('invalid_command','Expected lamp range must be 2–16.'); 
            matches = expected[key] === object[key];
          } else if (key === 'targetId') {
            if (expected[key] !== null && (typeof expected[key] !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(expected[key]))) fail('invalid_command','Expected button target is invalid.');
            matches = expected[key] === object[key];
          } else if (key === 'targetState') {
            if (!['open','closed'].includes(expected[key])) fail('invalid_command','Expected button state is invalid.');
            matches = expected[key] === object[key];
          } else if (key === 'rule') {
            if (expected[key] !== null && !validButtonRule(expected[key])) fail('invalid_command','Expected button rule is invalid.');
            matches = sameButtonRule(expected[key],object.rule);
          } else {
            const previous = vector(expected[key],key === 'size');
            matches = ['x','y','z'].every(axis => previous[axis] === object[key][axis]);
          }
          if (!matches) fail('conflict','The object changed since it was read. Refresh before editing.',409);
        }
      }
      if (Object.hasOwn(command,'usePolicy') && !usePolicies.includes(command.usePolicy)) fail('invalid_command','Access policy must be owner_admin or all_players.');
      if (Object.hasOwn(command,'intensity') && !inRange(command.intensity,.25,4)) fail('invalid_lamp','Lamp intensity must be 0.25–4.');
      if (Object.hasOwn(command,'range') && !inRange(command.range,2,16)) fail('invalid_lamp','Lamp range must be 2–16.');
      if (Object.hasOwn(command,'targetId') && command.targetId !== null) {
        if (typeof command.targetId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(command.targetId)) fail('invalid_target','Button target ID is invalid.');
        if (!next.objects.some(item => item.id === command.targetId && ['door','gate'].includes(item.type))) fail('invalid_target','A button must link to an existing door or gate.',409);
      }
      if (Object.hasOwn(command,'targetState') && !['open','closed'].includes(command.targetState)) fail('invalid_command','Button target state must be open or closed.');
      if (Object.hasOwn(command,'rule') && command.rule !== null) {
        if (!validButtonRule(command.rule)) fail('invalid_command','A button rule needs a lamp ID, an integer duration of 1–86400 seconds, and enabled.');
        const lampTarget=next.objects.find(item=>item.id===command.rule.lampId && item.type==='lamp');
        if (!lampTarget) fail('invalid_target','A button rule must reference an existing lamp.',409);
        if (!canUse(actor,lampTarget)) fail('forbidden','You do not have permission to configure the target lamp.',403);
        if (lampTarget.version !== command.expectedTargetVersion) fail('conflict','The lamp changed since it was read. Refresh before configuring the button.',409);
      }
      const nextTargetId=Object.hasOwn(command,'targetId')?command.targetId:object.targetId;
      const nextRule=Object.hasOwn(command,'rule')?command.rule:(object.rule??null);
      if (button && nextRule && nextTargetId !== null) fail('invalid_command','A button can use either its legacy door/gate target or a lamp rule.');
      const before = interactive ? {position:{...object.position},size:{...object.size},color:object.color,usePolicy:object.usePolicy,intensity:object.intensity,range:object.range,targetId:object.targetId,targetState:object.targetState,rule:object.rule??null} : null;
      if (Object.hasOwn(command,'position')) object.position = vector(command.position);
      if (Object.hasOwn(command,'size')) {
        const size = vector(command.size,true);
        if (SHAPE_TYPES.includes(object.type) && !shapeDimensionsValid(object.type,object.direction,size)) fail('invalid_shape_dimensions','Stairs need at least 0.5 units of run with rises no higher than 0.5; ramps are limited to 45 degrees.');
        object.size = size;
      }
      if (Object.hasOwn(command,'color')) {
        if (typeof command.color !== 'string' || !/^#[a-f0-9]{6}$/i.test(command.color)) fail('invalid_color','Use a hex color such as #c8a570.');
        object.color = command.color;
      }
      for (const key of ['blocksMovement','supportsPlayer']) {
        if (Object.hasOwn(command,key)) {
          if (typeof command[key] !== 'boolean') fail('invalid_command','Object physics values must be boolean.');
          object[key] = command[key];
        }
      }
      for (const key of ['text','name']) if (Object.hasOwn(command,key)) {
        if (!editable.includes(key) || !validLandmarkLabel(command[key],key==='text'?240:48,key==='text')) fail('invalid_landmark_label','Landmark text or name is invalid.');
        object[key] = command[key];
      }
      for (const key of ['usePolicy','targetId','targetState','intensity','range','rule']) if (Object.hasOwn(command,key)) object[key] = command[key];
      const versionedFields=lamp?['position','size','color','usePolicy','intensity','range']:['position','size','usePolicy',...(button?['targetId','targetState','rule']:[])];
      if (interactive && versionedFields.some(key => Object.hasOwn(command,key) && (key==='rule'?!sameButtonRule(object.rule,before.rule):JSON.stringify(object[key]) !== JSON.stringify(before[key])))) {
        if (object.version >= Number.MAX_SAFE_INTEGER) fail('revision_exhausted','Object version limit reached.',409);
        object.version++;
      }
      result = {object}; break;
    }
    case 'set_lighting': {
      if (!exactKeys(command,['type','ambientIntensity','sunIntensity','expectedVersion']) || !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 0 ||
          !inRange(command.ambientIntensity,0,4) || !inRange(command.sunIntensity,0,5)) fail('invalid_command','set_lighting requires ambient intensity 0–4, sun intensity 0–5 and current version.');
      if (actor.role !== 'admin') fail('forbidden','Only an admin may change shared world lighting.',403);
      if (command.expectedVersion !== next.lighting.version) fail('conflict','World lighting changed since it was read. Refresh before applying.',409);
      if (next.lighting.version >= Number.MAX_SAFE_INTEGER && (command.ambientIntensity !== next.lighting.ambientIntensity || command.sunIntensity !== next.lighting.sunIntensity)) fail('revision_exhausted','World lighting version limit reached.',409);
      if (command.ambientIntensity === next.lighting.ambientIntensity && command.sunIntensity === next.lighting.sunIntensity) changed = false;
      else next.lighting={version:next.lighting.version+1,ambientIntensity:command.ambientIntensity,sunIntensity:command.sunIntensity};
      result={lighting:next.lighting};break;
    }
    case 'set_state': {
      const idValid=typeof command.id==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(command.id);
      if (!exactKeys(command,['type','id','state','expectedVersion']) || !idValid || !['open','closed','on','off'].includes(command.state) || !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 0) fail('invalid_command','set_state requires an object ID, explicit state and current object version.');
      const object=next.objects.find(o=>o.id===command.id);
      if(!object||!['door','gate','lamp'].includes(object.type))fail('not_found','Interactive object not found.',404);
      if(!canUse(actor,object))fail('forbidden','You do not have permission to use this object.',403);
      requireUseRange(next,actor,object);
      const lamp=object.type==='lamp',desired=lamp?command.state==='on':command.state==='open',current=lamp?object.on:object.state==='open';
      if((lamp&&!['on','off'].includes(command.state))||(!lamp&&!['open','closed'].includes(command.state)))fail('invalid_command','State does not match this object type.');
      if(lamp?command.expectedVersion!==object.version:(command.expectedVersion>object.version||(current!==desired&&command.expectedVersion!==object.version)))fail('conflict','The object changed since it was read. Refresh before using it.',409);
      if(current===desired)changed=false;
      else{
        if(!lamp&&!desired&&passageOccupied(next,object,context))fail('occupied','Cannot close a door or gate while a player occupies its passage.',409);
        if(object.version>=Number.MAX_SAFE_INTEGER)fail('revision_exhausted','Object version limit reached.',409);
        if(lamp)object.on=desired;else{object.state=command.state;object.blocksMovement=command.state==='closed';}
        object.version++;
      }
      result={object};break;
    }
    case 'use': {
      if (!exactKeys(command,['type','id','expectedVersion','expectedTargetVersion']) || typeof command.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(command.id) ||
          !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion < 0 || !Number.isSafeInteger(command.expectedTargetVersion) || command.expectedTargetVersion < 0) fail('invalid_command','use requires a button ID and current button and target versions.');
      const button = next.objects.find(o => o.id === command.id);
      if (!button || button.type !== 'button') fail('not_found','Button not found.',404);
      if (!canUse(actor,button)) fail('forbidden','You do not have permission to use this button.',403);
      requireUseRange(next,actor,button);
      const previousRun=button.lastRun;
      if (previousRun && previousRun.buttonVersion === command.expectedVersion && previousRun.sourceLampVersion === command.expectedTargetVersion) {
        changed=false;result={button,object:next.objects.find(o=>o.id===previousRun.lampId)??null,run:previousRun};break;
      }
      if (command.expectedVersion !== button.version) fail('conflict','The button changed since it was read. Refresh before using it.',409);
      if (button.rule) {
        if (!button.rule.enabled) fail('rule_stopped','This button rule is stopped.',409);
        const lamp=next.objects.find(o=>o.id===button.rule.lampId);
        if (!lamp || lamp.type!=='lamp') fail('not_found','The button rule lamp no longer exists.',404);
        if (!canUse(actor,lamp)) fail('forbidden','You do not have permission to use the target lamp.',403);
        if (previousRun?.status==='running') {
          if (previousRun.buttonVersion!==button.version || previousRun.lampId!==button.rule.lampId) fail('conflict','The button rule changed while a run is active.',409);
          if (command.expectedTargetVersion !== previousRun.sourceLampVersion && command.expectedTargetVersion !== lamp.version) fail('conflict','The lamp changed since the active run began.',409);
          changed=false;result={button,object:lamp,run:previousRun};break;
        }
        if (lamp.version !== command.expectedTargetVersion) fail('conflict','The lamp changed since it was read. Refresh before using the button.',409);
        const now=Number.isSafeInteger(context?.now)?context.now:Date.now();
        const dueAt=now+button.rule.durationSeconds*1000;
        if (!Number.isSafeInteger(dueAt)) fail('invalid_rule','The timer deadline is outside the supported range.');
        if (!lamp.on) {
          if (lamp.version>=Number.MAX_SAFE_INTEGER) fail('revision_exhausted','Lamp version limit reached.',409);
          lamp.on=true;lamp.version++;
        }
        button.lastRun={id:randomUUID(),buttonVersion:button.version,sourceLampVersion:command.expectedTargetVersion,
          lampId:lamp.id,lampVersion:lamp.version,dueAt,status:'running',reason:null};
        result={button,object:lamp,run:button.lastRun};break;
      }
      if (!button.targetId) fail('invalid_target','The button has no configured target.',409);
      const object = next.objects.find(o => o.id === button.targetId);
      if (!object || !['door','gate'].includes(object.type)) fail('not_found','The button target no longer exists.',404);
      if (!canUse(actor,object)) fail('forbidden','You do not have permission to use the target door or gate.',403);
      if (object.version !== command.expectedTargetVersion && object.state !== button.targetState) fail('conflict','The target changed since it was read. Refresh before using the button.',409);
      if (object.state === button.targetState) changed = false;
      else {
        if (button.targetState === 'closed' && passageOccupied(next,object,context)) fail('occupied','Cannot close a door or gate while a player occupies its passage.',409);
        if (object.version >= Number.MAX_SAFE_INTEGER) fail('revision_exhausted','Object version limit reached.',409);
        object.state = button.targetState; object.version++; object.blocksMovement = button.targetState === 'closed';
      }
      result = {object,button}; break;
    }
    case 'stop_rule': {
      if (!exactKeys(command,['type','id','expectedVersion']) || typeof command.id!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(command.id) ||
          !Number.isSafeInteger(command.expectedVersion) || command.expectedVersion<0) fail('invalid_command','stop_rule requires a button ID and current version.');
      const button=next.objects.find(o=>o.id===command.id && o.type==='button');
      if (!button) fail('not_found','Button not found.',404);
      if (actor.role!=='admin' && actor.id!==button.ownerId) fail('forbidden','Only the button owner or an admin may stop its rule.',403);
      if (!button.rule) fail('invalid_target','The button has no lamp rule.',409);
      const replayStop=command.expectedVersion===button.lastRun?.buttonVersion && !button.rule.enabled && button.lastRun?.status==='stopped';
      if (replayStop) { changed=false;result={button,object:next.objects.find(o=>o.id===button.lastRun.lampId)??null,run:button.lastRun};break; }
      if (command.expectedVersion!==button.version) fail('conflict','The button changed since it was read. Refresh before stopping the rule.',409);
      const disableRule=button.rule.enabled;
      const run=button.lastRun;
      if (!disableRule && run?.status!=='running') { changed=false;result={button,object:null,run:run??null};break; }
      if (disableRule) {
        if (button.version>=Number.MAX_SAFE_INTEGER) fail('revision_exhausted','Button version limit reached.',409);
        button.rule.enabled=false;button.version++;
      }
      let lamp=null;
      if (run?.status==='running') {
        lamp=next.objects.find(o=>o.id===run.lampId)??null;
        if (lamp?.type==='lamp' && lamp.version===run.lampVersion && lamp.on) {
          if (lamp.version>=Number.MAX_SAFE_INTEGER) fail('revision_exhausted','Lamp version limit reached.',409);
          lamp.on=false;lamp.version++;run.status='stopped';run.reason=actor.role==='admin'?'stopped_by_admin':'stopped_by_owner';
        } else {
          run.status='stale';run.reason=!lamp||lamp.type!=='lamp'?'lamp_missing':lamp.version>=Number.MAX_SAFE_INTEGER?'lamp_version_exhausted':'lamp_changed';
        }
      }
      result={button,object:lamp,run:run??null};break;
    }
    case 'remove': {
      const index = next.objects.findIndex(o => o.id === command.id);
      if (index < 0) fail('not_found','Object not found.',404);
      if (actor.role !== 'admin' && (actor.role !== 'builder' || next.objects[index].ownerId !== actor.id)) fail('forbidden','Only the owner or an admin may remove this object.',403);
      next.objects.splice(index,1); break;
    }
    default: fail('invalid_command','Supported commands: move, move_group, build, build_group, update, set_lighting, set_state, use, stop_rule, remove.');
  }
  if (!changed) return {state:next,result:{revision:state.revision,...result}};
  if (state.revision >= Number.MAX_SAFE_INTEGER) fail('revision_exhausted','World revision limit reached.',409);
  next.revision++;
  return {state:next,result:{revision:next.revision,...result}};
}
