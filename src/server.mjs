import http from 'node:http';
import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { applyCommand, applyWorldAction, applyWorldActions, applyBlueprintPlacement, activateWorldCapability, createWorldBlueprint, createWorldBlueprintVersion, emptyWorld, migrateWorld, validateBlueprintPlacementInput, validateCatalog, validateWorld, validateProjectActionStep, worldActionVersion, worldActivationView, worldCatalog, worldSchema, previewBlueprintPlacement, previewWorldAction, mechanics, WorldError } from './world.mjs';

const projectIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function exactKeys(value,keys) { return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key=>Object.hasOwn(value,key)); }
function publicWorld(state) { const {projects,blueprints,...world}=state; return {...world,activations:(world.activations??[]).map(worldActivationView)}; }
function incompatibleActivation(state,activation,detail,status=500) {
  return new WorldError('incompatible_activation',
    `World ${state.worldId} requires ${activation.capabilityId}/${activation.action} action version ${activation.actionVersion} and catalog version ${activation.catalogVersion}; ${detail}.`,status);
}
function stableJSON(value) {
  if (Array.isArray(value)) return '['+value.map(stableJSON).join(',')+']';
  if (value && typeof value === 'object') return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stableJSON(value[key])).join(',')+'}';
  return JSON.stringify(value);
}
function operationFingerprint(input) {
  const {operationId,...request}=input;
  return createHash('sha256').update(stableJSON(request)).digest('hex');
}
function projectText(value,max,multiline=false) {
  return typeof value === 'string' && value.trim().length > 0 && [...value].length <= max &&
    !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value) && (multiline || !/[\r\n]/.test(value));
}
function ownedProject(state,actor,id) {
  const project=state.projects.find(item=>item.id===id);
  if (!project || project.ownerId!==actor.id) throw new WorldError('not_found','Project not found.',404);
  return project;
}
function ownedBlueprint(state,actor,id) {
  const blueprint=state.blueprints.find(item=>item.id===id);
  if (!blueprint || blueprint.ownerId!==actor.id) throw new WorldError('not_found','Blueprint not found.',404);
  return blueprint;
}
function blueprintV1View(blueprint) {
  return {id:blueprint.id,version:1,sourceWorldId:blueprint.sourceWorldId,ownerId:blueprint.ownerId,
    sourceRevision:blueprint.sourceRevision,requiredCapabilities:structuredClone(blueprint.requiredCapabilities),
    members:structuredClone(blueprint.members),placements:blueprint.placements.filter(item=>(item.blueprintVersion??1)===1)
      .map(({operationId,fingerprint,revision,objectIds})=>({operationId,fingerprint,revision,objectIds:[...objectIds]}))};
}
function blueprintVersionsView(blueprint) {
  const versions=[{version:1,sourceRevision:blueprint.sourceRevision,
    requiredCapabilities:blueprint.requiredCapabilities,members:blueprint.members},...blueprint.versions];
  return {blueprintId:blueprint.id,currentVersion:versions.at(-1).version,
    versions:versions.map(version=>({...structuredClone(version),
      verificationEvidence:blueprint.verificationEvidence.filter(item=>item.blueprintVersion===version.version)}))};
}
function projectView(state,project) {
  const objects=new Set(state.objects.map(object=>object.id));
  const appliedSteps=project.operations.filter(operation=>Object.hasOwn(operation,'criterionIndex')).map(operation=>{
    const missingObjectIds=operation.objectIds.filter(id=>!objects.has(id));
    return {stepId:operation.stepId??operation.id,criterionIndex:operation.criterionIndex,objectIds:[...operation.objectIds],missingObjectIds,
      status:missingObjectIds.length?'waiting':'verified',reason:missingObjectIds.length?'required_object_missing':null};
  });
  const plannedSteps=(project.steps??[]).map(step=>{
    const operation=project.operations.find(item=>item.stepId===step.stepId);
    const missingObjectIds=operation?operation.objectIds.filter(id=>!objects.has(id)):[];
    const installed=state.catalog.find(item=>item.id===step.capabilityId)?.actions.includes(step.action);
    const stale=step.worldId!==state.worldId || step.catalogVersion!==state.catalogVersion ||
      step.actionVersion!==worldActionVersion(step.capabilityId,step.action) || !installed;
    const active=(state.activations??[]).some(item=>item.capabilityId===step.capabilityId && item.action===step.action &&
      item.actionVersion===step.actionVersion && item.catalogVersion===step.catalogVersion);
    const status=operation?'applied':project.status==='cancelled'?'cancelled':stale?'stale_version':active?'ready':'waiting';
    const reason=operation?(missingObjectIds.length?'required_object_missing':null):
      project.status==='cancelled'?'project_cancelled':stale?'stale_version':active?null:'capability_not_activated';
    return {...structuredClone(step),status,reason,objectIds:operation?[...operation.objectIds]:[],
      missingObjectIds,...(operation?{operationId:operation.id,revision:operation.revision}:{})};
  });
  const criteria=project.criteria.map((_,index)=>{
    const linked=appliedSteps.filter(step=>step.criterionIndex===index),verified=linked.some(step=>step.status==='verified');
    return {index,status:verified?'verified':linked.length?'waiting':'pending',stepIds:linked.map(step=>step.stepId),
      objectIds:[...new Set(linked.flatMap(step=>step.objectIds))],
      missingObjectIds:[...new Set(linked.flatMap(step=>step.missingObjectIds))],
      reason:!verified&&linked.length?'required_object_missing':null};
  });
  const planWaiting=plannedSteps.find(step=>step.status==='waiting'||step.status==='stale_version');
  const waiting=criteria.some(criterion=>criterion.status==='waiting')||!!planWaiting;
  const phase=project.status==='cancelled'?'cancelled':criteria.every(criterion=>criterion.status==='verified')?'completed':
    waiting?'waiting':appliedSteps.length?'executing':'designing';
  return {...structuredClone(project),steps:plannedSteps,siteNotes:project.siteNotes?.trim()?project.siteNotes:'',
    progress:{phase,reason:planWaiting?.reason??(phase==='waiting'?'required_object_missing':null),criteria,steps:appliedSteps}};
}
function validateProjectApply(input,criterionCount) {
  const keys=['operationId','worldId','catalogVersion','actions'];
  const shapes=[keys,[...keys,'criterionIndex'],[...keys,'stepId','actionVersion'],[...keys,'stepId','actionVersion','criterionIndex']];
  const hasCriterionIndex=input&&typeof input==='object'&&Object.hasOwn(input,'criterionIndex');
  const hasStepId=input&&typeof input==='object'&&Object.hasOwn(input,'stepId');
  if (!shapes.some(shape=>exactKeys(input,shape)) || typeof input.operationId !== 'string' ||
      !projectIdPattern.test(input.operationId) || typeof input.worldId !== 'string' || !Number.isSafeInteger(input.catalogVersion) ||
      input.catalogVersion < 1 || !Array.isArray(input.actions) || input.actions.length < 1 || input.actions.length > 32 ||
      (hasCriterionIndex&&(!Number.isSafeInteger(input.criterionIndex)||input.criterionIndex<0||input.criterionIndex>=criterionCount)) ||
      (hasStepId&&(typeof input.stepId!=='string'||!projectIdPattern.test(input.stepId)||!Number.isSafeInteger(input.actionVersion)||input.actionVersion<1)))
    throw new WorldError('schema_mismatch','Project Apply request is invalid.');
}
const defaultClock = {now:()=>Date.now(),setTimeout:(callback,delay)=>globalThis.setTimeout(callback,delay),clearTimeout:handle=>globalThis.clearTimeout(handle)};
export async function createWorldServer({dataPath, users, host = '127.0.0.1', port = 4174, onPersistenceSample, catalogReader = state => state.catalog, clock = defaultClock} = {}) {
  if (!dataPath || typeof dataPath !== 'string') throw new Error('dataPath is required.');
  if (onPersistenceSample !== undefined && typeof onPersistenceSample !== 'function') throw new Error('onPersistenceSample must be a function.');
  if (typeof catalogReader !== 'function') throw new Error('catalogReader must be a function.');
  if (!clock || typeof clock.now!=='function' || typeof clock.setTimeout!=='function' || typeof clock.clearTimeout!=='function') throw new Error('clock must provide now, setTimeout, and clearTimeout.');
  if (!users || typeof users !== 'object' || Array.isArray(users) || !Object.keys(users).length) throw new Error('Configure at least one user token.');
  const identities = new Set();
  for (const [token,user] of Object.entries(users)) {
    if (token.length < 16 || !user || typeof user.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(user.id) || !['viewer','builder','admin'].includes(user.role) || identities.has(user.id)) throw new Error('User tokens need 16+ characters, unique safe IDs, and a valid role.');
    identities.add(user.id);
  }
  users = structuredClone(users);
  let state, persistStartup = false;
  try {
    const saved = JSON.parse(await readFile(dataPath,'utf8'));
    state = migrateWorld(saved);
    persistStartup = saved.version !== 8 || state.catalogVersion !== saved.catalogVersion;
  } catch (error) { if (error.code === 'ENOENT') { state = emptyWorld(); persistStartup = true; } else throw error; }
  let queue = Promise.resolve();
  const limits = new Map();
  const presence = new Map();
  // shortcut: gravity advances on move requests only; add a server tick if falling must continue while disconnected or during server downtime.
  const movementTimes = new Map();
  const ruleTimers = new Map();
  async function save(next, commandType) {
    await mkdir(path.dirname(dataPath),{recursive:true});
    const temporary = `${dataPath}.${randomUUID()}.tmp`;
    const measure = typeof onPersistenceSample === 'function' && commandType !== undefined;
    const started = measure ? performance.now() : 0;
    try {
      const encoded = JSON.stringify(next);
      const serializedAt = measure ? performance.now() : 0;
      await writeFile(temporary,encoded,{flag:'wx',mode:0o600});
      const writtenAt = measure ? performance.now() : 0;
      await rename(temporary,dataPath);
      if (measure) {
        const sample = {commandType,objects:next.objects.length,players:next.players.length,bytes:Buffer.byteLength(encoded),serializeMs:serializedAt-started,writeMs:writtenAt-serializedAt,renameMs:performance.now()-writtenAt};
        // Metrics are advisory and cannot turn a committed write into a failed command.
        try { onPersistenceSample(sample); } catch {}
      }
    } catch(error) { await unlink(temporary).catch(()=>{}); throw error; }
  }
  async function currentCatalog(snapshot) {
    try { return validateCatalog(await catalogReader(structuredClone(publicWorld(snapshot)))); }
    catch { throw new WorldError('catalog_unavailable','World catalog is unavailable.',503); }
  }
  if (state.activations.length) {
    let catalog;
    try { catalog=await currentCatalog(state); }
    catch { throw incompatibleActivation(state,state.activations[0],'the installed catalog is unavailable on this server'); }
    for (const activation of state.activations) {
      if (activation.catalogVersion!==state.catalogVersion)
        throw incompatibleActivation(state,activation,`the saved catalog is version ${state.catalogVersion}`);
      const supportedVersion=worldActionVersion(activation.capabilityId,activation.action);
      if (supportedVersion!==activation.actionVersion)
        throw incompatibleActivation(state,activation,`this server supports action version ${supportedVersion??'none'}`);
      if (!catalog.some(entry=>entry.id===activation.capabilityId && entry.actions.includes(activation.action)))
        throw incompatibleActivation(state,activation,'the installed catalog does not provide this action');
    }
  }
  if (persistStartup) await save(state);
  function enqueue(operation) {
    const pending = queue.then(operation);
    queue = pending.catch(()=>{});
    return pending;
  }
  function clearRuleTimer(buttonId) {
    const scheduled=ruleTimers.get(buttonId);
    if (scheduled) { clock.clearTimeout(scheduled.handle); ruleTimers.delete(buttonId); }
  }
  function scheduleRuleTimer(buttonId, retryDelay = null) {
    const button=state.objects.find(object=>object.id===buttonId && object.type==='button');
    const run=button?.lastRun;
    if (!run || run.status!=='running') { clearRuleTimer(buttonId); return; }
    const existing=ruleTimers.get(buttonId);
    if (existing?.runId===run.id && existing.dueAt===run.dueAt) return;
    clearRuleTimer(buttonId);
    const remaining=Math.max(0,run.dueAt-clock.now());
    const delay=Math.min(retryDelay===null?remaining:retryDelay,2_147_483_647);
    const handle=clock.setTimeout(()=>{
      const scheduled=ruleTimers.get(buttonId);
      if (!scheduled || scheduled.runId!==run.id) return;
      ruleTimers.delete(buttonId);
      return processScheduledRun(buttonId,run.id).then(
        ()=>scheduleRuleTimer(buttonId),
        error=>{if(error.code!=='revision_exhausted')scheduleRuleTimer(buttonId,1000);},
      );
    },delay);
    ruleTimers.set(buttonId,{runId:run.id,dueAt:run.dueAt,handle});
  }
  function syncRuleTimers() {
    for (const object of state.objects) if (object.type==='button') scheduleRuleTimer(object.id);
    for (const buttonId of ruleTimers.keys()) if (!state.objects.some(object=>object.id===buttonId && object.type==='button')) clearRuleTimer(buttonId);
  }
  async function processScheduledRun(buttonId,runId) {
    return enqueue(async()=>{
      const currentButton=state.objects.find(object=>object.id===buttonId && object.type==='button');
      const currentRun=currentButton?.lastRun;
      if (!currentRun || currentRun.id!==runId || currentRun.status!=='running' || currentRun.dueAt>clock.now()) return;
      const next=structuredClone(state),button=next.objects.find(object=>object.id===buttonId && object.type==='button'),run=button.lastRun;
      let reason=null;
      if (button.version!==run.buttonVersion || !button.rule || !button.rule.enabled || button.rule.lampId!==run.lampId) reason='button_changed';
      const lamp=next.objects.find(object=>object.id===run.lampId);
      if (!reason && (!lamp || lamp.type!=='lamp')) reason='lamp_missing';
      if (!reason && (lamp.version!==run.lampVersion || !lamp.on)) reason='lamp_changed';
      if (!reason && lamp.version>=Number.MAX_SAFE_INTEGER) reason='lamp_version_exhausted';
      if (state.revision>=Number.MAX_SAFE_INTEGER) {
        const error=new Error('World revision limit reached while completing a button timer.');
        error.code='revision_exhausted';
        throw error;
      }
      if (reason) { run.status='stale'; run.reason=reason; }
      else { lamp.on=false; lamp.version++; run.status='completed'; run.reason='duration_elapsed'; }
      next.revision++;
      await save(next);
      state=next;
    });
  }
  function json(res,status,value) { res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}); res.end(JSON.stringify(value)); }
  const server = http.createServer(async (req,res) => {
    // Tokens are required even for loopback. No cookie authentication is used.
    res.setHeader('Access-Control-Allow-Origin','*');
    res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    try {
      const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
      const actor = Object.hasOwn(users,token) ? users[token] : null;
      if (!actor) throw new WorldError('unauthorized','A valid server-issued token is required.',401);
      const now = Date.now();
      let limit = limits.get(token);
      if (!limit || now-limit.time >= 1000) { limit = {time:now,count:0}; limits.set(token,limit); }
      if (++limit.count > 40) throw new WorldError('rate_limited','Maximum 40 requests per second.',429);
      if (req.url === '/state' && req.method === 'GET') {
        for (const [id, seenAt] of presence) if (now - seenAt >= 10_000) presence.delete(id);
        presence.set(actor.id, now);
        json(res,200,{...publicWorld(state),catalog:worldCatalog(state).capabilities,onlinePlayerIds:[...presence.keys()],mechanics,me:{id:actor.id,role:actor.role}});
        return;
      }
      if (req.url === '/projects' && req.method === 'GET') {
        json(res,200,{projects:state.projects.filter(project=>project.ownerId===actor.id).map(project=>projectView(state,project))});
        return;
      }
      const projectMatch=/^\/projects\/([0-9a-f-]{36})(?:\/(apply|cancel))?$/i.exec(req.url);
      const projectStepsMatch=/^\/projects\/([0-9a-f-]{36})\/steps$/i.exec(req.url);
      const projectStepPreviewMatch=/^\/projects\/([0-9a-f-]{36})\/steps\/([0-9a-f-]{36})\/preview$/i.exec(req.url);
      const blueprintMatch=/^\/blueprints\/([0-9a-f-]{36})(?:\/(preview|apply|versions))?$/i.exec(req.url);
      if (projectMatch && req.method === 'GET' && !projectMatch[2]) {
        json(res,200,projectView(state,ownedProject(state,actor,projectMatch[1])));
        return;
      }
      if (req.url === '/blueprints' && req.method === 'GET') {
        json(res,200,{blueprints:state.blueprints.filter(item=>item.ownerId===actor.id).map(blueprintV1View)});
        return;
      }
      if (blueprintMatch && req.method === 'GET' && blueprintMatch[2]==='versions') {
        json(res,200,blueprintVersionsView(ownedBlueprint(state,actor,blueprintMatch[1])));
        return;
      }
      if (blueprintMatch && req.method === 'GET' && !blueprintMatch[2]) {
        json(res,200,blueprintV1View(ownedBlueprint(state,actor,blueprintMatch[1])));
        return;
      }
      if (req.url === '/catalog' && req.method === 'GET') {
        const catalog = await enqueue(async()=>{const snapshot=state;return worldCatalog(snapshot,await currentCatalog(snapshot));});
        json(res,200,catalog);return;
      }
      const routes = {'/command':'POST','/schema':'POST','/preview':'POST','/action':'POST','/capabilities/activate':'POST'};
      const projectWrite=req.method==='POST'&&(req.url==='/projects'||(projectMatch&&['apply','cancel'].includes(projectMatch[2]))||projectStepsMatch||projectStepPreviewMatch);
      const blueprintWrite=req.method==='POST'&&(req.url==='/blueprints'||(blueprintMatch&&['preview','apply','versions'].includes(blueprintMatch[2])));
      if (routes[req.url] !== req.method && !projectWrite && !blueprintWrite) throw new WorldError('not_found','Unknown endpoint.',404);
      if (!req.headers['content-type']?.startsWith('application/json')) throw new WorldError('invalid_content_type','Use application/json.',415);
      let bytes=0, chunks=[];
      for await (const chunk of req) {
        bytes+=chunk.length;
        if(bytes>16384) throw new WorldError('body_too_large','Maximum command body is 16 KiB.',413);
        chunks.push(chunk);
      }
      let input;
      try { input=JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new WorldError('invalid_json','Malformed JSON.'); }
      const result = await enqueue(async()=>{
        if (req.url === '/blueprints') {
          const snapshot=state,catalog=await currentCatalog(snapshot),update=createWorldBlueprint(snapshot,actor,input,catalog);
          await save(update.state);state=update.state;return blueprintV1View(update.result);
        }
        if (blueprintMatch && blueprintMatch[2]==='versions') {
          const current=ownedBlueprint(state,actor,blueprintMatch[1]),snapshot=state,catalog=await currentCatalog(snapshot);
          const update=createWorldBlueprintVersion(snapshot,actor,current,input,catalog);
          await save(update.state);state=update.state;return update.result;
        }
        if (blueprintMatch && blueprintMatch[2]==='preview') {
          const current=ownedBlueprint(state,actor,blueprintMatch[1]),snapshot=state,catalog=await currentCatalog(snapshot);
          return previewBlueprintPlacement(snapshot,actor,current,input,catalog);
        }
        if (blueprintMatch && blueprintMatch[2]==='apply') {
          const current=ownedBlueprint(state,actor,blueprintMatch[1]);
          validateBlueprintPlacementInput(input,true);
          const fingerprint=operationFingerprint(input);
          const previous=current.placements.find(placement=>placement.operationId===input.operationId);
          if (previous) {
            if (previous.fingerprint!==fingerprint) throw new WorldError('conflict','This operation ID was already used for different content.',409);
            return {blueprintId:current.id,operationId:previous.operationId,revision:previous.revision,objectIds:[...previous.objectIds]};
          }
          if (actor.role==='viewer') throw new WorldError('forbidden','Viewers cannot place blueprints.',403);
          if (current.placements.length>=1000) throw new WorldError('blueprint_capacity','Blueprint placement capacity reached.',409);
          const snapshot=state,catalog=await currentCatalog(snapshot),update=applyBlueprintPlacement(snapshot,actor,current,input,catalog);
          const next=update.state,blueprint=next.blueprints.find(item=>item.id===current.id);
          // Persist the receipt with the group so a restart can replay the same IDs.
          blueprint.placements.push({blueprintVersion:input.blueprintVersion,operationId:input.operationId,fingerprint,revision:update.result.revision,objectIds:[...update.result.objectIds]});
          blueprint.verificationEvidence.push(update.evidence);
          const saved=validateWorld(next);
          await save(saved,'build_group');state=saved;
          return update.result;
        }
        if (req.url === '/projects') {
          const legacyShape=exactKeys(input,['goal','criteria']),notesShape=exactKeys(input,['goal','criteria','siteNotes']);
          if ((!legacyShape&&!notesShape) || !projectText(input.goal,2000,true) || !Array.isArray(input.criteria) ||
              input.criteria.length < 1 || input.criteria.length > 32 || input.criteria.some(item=>!projectText(item,240)) ||
              (notesShape&&(typeof input.siteNotes!=='string'||[...input.siteNotes].length>1000||/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(input.siteNotes)||
                (input.siteNotes.trim().length>0&&!projectText(input.siteNotes,1000,true)))))
            throw new WorldError('schema_mismatch','Project goal, criteria, or site notes are invalid.');
          if (state.projects.length >= 1000) throw new WorldError('project_capacity','Project capacity reached.',409);
          const next=structuredClone(state);
          const siteNotes=notesShape&&input.siteNotes.trim().length>0?input.siteNotes:undefined;
          const project={id:randomUUID(),worldId:state.worldId,ownerId:actor.id,goal:input.goal,criteria:input.criteria,...(siteNotes?{siteNotes}:{}),status:'active',revision:0,operations:[],steps:[]};
          next.projects.push(project);
          await save(next);
          state=next;
          return projectView(state,project);
        }
        if (projectStepsMatch) {
          const current=ownedProject(state,actor,projectStepsMatch[1]);
          if (!input || typeof input!=='object' || Array.isArray(input) || typeof input.stepId!=='string')
            throw new WorldError('schema_mismatch','Project step is invalid.');
          const previous=current.steps.find(step=>step.stepId===input.stepId);
          if (previous) {
            if (stableJSON(previous)!==stableJSON(input)) throw new WorldError('conflict','This project step ID was already used for different content.',409);
            return projectView(state,current);
          }
          if (current.status!=='active') throw new WorldError('project_cancelled','Cancelled projects cannot add steps.',409);
          if (current.steps.length>=1000) throw new WorldError('project_capacity','Project step capacity reached.',409);
          if (current.revision>=Number.MAX_SAFE_INTEGER) throw new WorldError('revision_exhausted','Project revision limit reached.',409);
          const snapshot=state,catalog=await currentCatalog(snapshot);
          const step=validateProjectActionStep(snapshot,input,current.criteria.length,catalog);
          const next=structuredClone(state),project=ownedProject(next,actor,current.id);
          project.steps.push(step);project.revision++;
          await save(next);state=next;
          return projectView(state,project);
        }
        if (projectStepPreviewMatch) {
          if (!exactKeys(input,[])) throw new WorldError('schema_mismatch','Project step preview accepts an empty object.');
          const current=ownedProject(state,actor,projectStepPreviewMatch[1]);
          if (current.status!=='active') throw new WorldError('project_cancelled','Cancelled projects cannot preview new actions.',409);
          const step=current.steps.find(item=>item.stepId===projectStepPreviewMatch[2]);
          if (!step) throw new WorldError('not_found','Project step not found.',404);
          if (current.operations.some(operation=>operation.stepId===step.stepId))
            throw new WorldError('step_already_applied','This project step already has an Apply receipt.',409);
          const snapshot=state,catalog=await currentCatalog(snapshot);
          validateProjectActionStep(snapshot,step,current.criteria.length,catalog);
          const result=previewWorldAction(snapshot,actor,{worldId:step.worldId,catalogVersion:step.catalogVersion,
            capabilityId:step.capabilityId,action:step.action,input:step.input},catalog);
          return {projectId:current.id,stepId:step.stepId,criterionIndex:step.criterionIndex,actionVersion:step.actionVersion,
            preview:result.preview,apply:{stepId:step.stepId,actionVersion:step.actionVersion,worldId:step.worldId,
              catalogVersion:step.catalogVersion,actions:[{capabilityId:step.capabilityId,action:step.action,input:structuredClone(step.input)}]}};
        }
        if (projectMatch && projectMatch[2]==='cancel') {
          if (!exactKeys(input,[])) throw new WorldError('schema_mismatch','Cancel accepts an empty object.');
          const current=ownedProject(state,actor,projectMatch[1]);
          if (current.status==='cancelled') return projectView(state,current);
          if (current.revision >= Number.MAX_SAFE_INTEGER) throw new WorldError('revision_exhausted','Project revision limit reached.',409);
          const next=structuredClone(state),project=ownedProject(next,actor,projectMatch[1]);
          project.status='cancelled';project.revision++;
          await save(next);
          state=next;
          return projectView(state,project);
        }
        if (projectMatch && projectMatch[2]==='apply') {
          const current=ownedProject(state,actor,projectMatch[1]);
          validateProjectApply(input,current.criteria.length);
          const fingerprint=operationFingerprint(input);
          const previous=current.operations.find(operation=>operation.id===input.operationId);
          if (previous) {
            if (previous.fingerprint!==fingerprint) throw new WorldError('conflict','This operation ID was already used for different content.',409);
            return {projectId:current.id,operationId:previous.id,revision:previous.revision,objectIds:[...previous.objectIds]};
          }
          if (current.status!=='active') throw new WorldError('project_cancelled','Cancelled projects cannot apply new actions.',409);
          if (current.operations.length >= 1000) throw new WorldError('project_capacity','Project operation capacity reached.',409);
          if (current.revision >= Number.MAX_SAFE_INTEGER) throw new WorldError('revision_exhausted','Project revision limit reached.',409);
          if (actor.role==='viewer') throw new WorldError('forbidden','Viewers cannot build.',403);
          if (input.worldId!==state.worldId) throw new WorldError('wrong_world','Request targets a different world.',409);
          if (input.catalogVersion!==state.catalogVersion) throw new WorldError('stale_version','The world catalog changed. Read it again before applying.',409);
          let step=null;
          if (Object.hasOwn(input,'stepId')) {
            step=current.steps.find(item=>item.stepId===input.stepId);
            if (!step) throw new WorldError('not_found','Project step not found.',404);
            if (step.worldId!==state.worldId) throw new WorldError('wrong_world','Project step targets a different world.',409);
            if (step.catalogVersion!==state.catalogVersion || step.actionVersion!==worldActionVersion(step.capabilityId,step.action) ||
                input.actionVersion!==step.actionVersion)
              throw new WorldError('stale_version','The project step or action version changed. Read it again before applying.',409);
            if (Object.hasOwn(input,'criterionIndex')&&input.criterionIndex!==step.criterionIndex)
              throw new WorldError('schema_mismatch','Project Apply criterion does not match the saved step.');
            if (input.actions.length!==1 || stableJSON(input.actions[0])!==stableJSON({capabilityId:step.capabilityId,action:step.action,input:step.input}))
              throw new WorldError('schema_mismatch','Project Apply actions must exactly match the saved step.');
            if (current.operations.some(operation=>operation.stepId===step.stepId))
              throw new WorldError('step_already_applied','This project step already has an Apply receipt.',409);
          }
          const snapshot=state,catalog=await currentCatalog(snapshot);
          const update=applyWorldActions(snapshot,actor,{worldId:input.worldId,catalogVersion:input.catalogVersion,actions:input.actions},catalog);
          const created=update.result.object ? [update.result.object] : update.result.objects;
          const objectIds=created.map(object=>object.id);
          const next=update.state,project=ownedProject(next,actor,current.id);
          project.operations.push({id:input.operationId,fingerprint,revision:update.result.revision,objectIds,
            ...((step||Object.hasOwn(input,'criterionIndex'))?{criterionIndex:step?.criterionIndex??input.criterionIndex}:{}),
            ...(step?{stepId:step.stepId}:{})});
          project.revision++;
          await save(next,created.length===1?'build':'build_group');
          state=next;
          return {projectId:project.id,operationId:input.operationId,revision:update.result.revision,objectIds};
        }
        if (req.url === '/command') {
          const movedAt=Date.now(), previousMove=movementTimes.get(actor.id);
          const deltaSeconds=input?.type==='move'&&previousMove!==undefined ? Math.min(.25,Math.max(0,(movedAt-previousMove)/1000)) : 0;
          for (const [id,seenAt] of presence) if (movedAt-seenAt>=10_000) presence.delete(id);
          presence.set(actor.id,movedAt);
          const update = applyCommand(state,actor,input,deltaSeconds,{onlinePlayerIds:[...presence.keys()],now:clock.now()});
          await save(update.state,input.type);
          state=update.state;
          if (input?.type==='remove') clearRuleTimer(input.id);
          else if (['use','stop_rule','update'].includes(input?.type) && state.objects.some(object=>object.id===input.id && object.type==='button')) scheduleRuleTimer(input.id);
          if(input?.type==='move')movementTimes.set(actor.id,movedAt);
          presence.set(actor.id,Date.now());
          return update.result;
        }
        const snapshot=state,catalog=await currentCatalog(snapshot);
        if (req.url === '/capabilities/activate') {
          const update=activateWorldCapability(snapshot,actor,input,catalog);
          if (update.state!==snapshot) { await save(update.state);state=update.state; }
          return update.result;
        }
        if (req.url === '/schema') return worldSchema(snapshot,input,catalog);
        if (req.url === '/preview') return previewWorldAction(snapshot,actor,input,catalog);
        const movedAt=Date.now();
        for (const [id,seenAt] of presence) if (movedAt-seenAt>=10_000) presence.delete(id);
        presence.set(actor.id,movedAt);
        const update=applyWorldAction(snapshot,actor,input,catalog);
        await save(update.state,input.action==='configure_lamp_rule'?'update':'build');
        state=update.state;
        if (input.action==='configure_lamp_rule') scheduleRuleTimer(input.input.buttonId);
        presence.set(actor.id,Date.now());
        return update.result;
      });
      json(res,200,result);
    } catch(error) {
      if (!res.destroyed) json(res,error instanceof WorldError ? error.status : 500,{error:error instanceof WorldError ? error.code : 'storage_error',message:error instanceof WorldError ? error.message : 'The command could not be saved. World state was not changed.'});
    }
  });
  server.replaceCatalog = capabilities => enqueue(async()=>{
    const catalog=validateCatalog(capabilities);
    if (JSON.stringify(catalog) === JSON.stringify(state.catalog)) return worldCatalog(state,catalog);
    if (state.activations.length) {
      const activation=state.activations[0];
      throw incompatibleActivation(state,activation,`catalog version ${state.catalogVersion+1} requires a new explicit activation`,409);
    }
    if (state.catalogVersion >= Number.MAX_SAFE_INTEGER) throw new WorldError('catalog_version_exhausted','World catalog version limit reached.',409);
    const next=structuredClone(state);next.catalog=catalog;next.catalogVersion++;
    await save(next);state=next;return worldCatalog(next,catalog);
  });
  server.requestTimeout=10000;
  server.headersTimeout=10000;
  server.start = async () => {
    for (const object of [...state.objects]) if (object.type==='button' && object.lastRun?.status==='running' && object.lastRun.dueAt<=clock.now()) await processScheduledRun(object.id,object.lastRun.id);
    await new Promise((resolve,reject)=>{ server.once('error',reject); server.listen(port,host,()=>{server.off('error',reject);resolve();}); });
    syncRuleTimers();
    return server.address();
  };
  server.shutdown = async () => {
    for (const buttonId of [...ruleTimers.keys()]) clearRuleTimer(buttonId);
    await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    await queue;
  };
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const world = await createWorldServer({dataPath:process.env.WORLD_DATA_PATH || path.resolve('data/world.json'),users:JSON.parse(process.env.WORLD_USERS_JSON || '{}'),host:process.env.WORLD_HOST || '127.0.0.1',port:Number(process.env.WORLD_PORT || 4174)});
    const address=await world.start();
    console.log(`World server listening on ${address.address}:${address.port}. Never expose unencrypted HTTP to the public Internet.`);
    for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>world.shutdown().then(()=>process.exit(0)));
  } catch(error) { console.error(error.message); process.exitCode=1; }
}
