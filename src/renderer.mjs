import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { movePlayer, WALK_SPEED, WORLD_SIZE, PLAYER_BOUNDARY, SHAPE_DEFAULT_SIZES, SHAPE_TYPES, SHAPE_DIRECTIONS } from './movement.mjs';
import { placementPosition, positionUpdateCommand } from './placement.mjs';

const $ = id => document.getElementById(id);
const bridge = window.tus;
let nativeQuitDialogOpen = false, lastNativeQuitRenderAt = -Infinity;
try {
  bridge?.onQuitDialogVisibility?.(visible => {
    nativeQuitDialogOpen = visible === true;
    lastNativeQuitRenderAt = -Infinity;
  });
} catch {}
function renderSceneIfDue() {
  if (nativeQuitDialogOpen) {
    const now = performance.now();
    if (now - lastNativeQuitRenderAt < 200) return;
    lastNativeQuitRenderAt = now;
  }
  renderer.render(scene, camera);
}
let isFullscreen = false;
let settings = { serverUrl: 'http://127.0.0.1:4317', token: '' };
let selectedKind = 'block', selectedPreset = 'block', buildPreview = null, agentBuildPreview = null, selectedId = null, worldRevision = -1, connected = false, busy = false;
let settingsGeneration = 0, ordinaryTurn = false;
let worldConnectionGeneration=0, worldStateRequestSequence=0;
let lampBuildCatalogKey=null,lampBuildCatalog=null,lampBuildCatalogLoading=false,lampBuildCatalogError=false,lampBuildCatalogPromise=null,lampBuildActivationPending=null,lampBuildAccessFeedback=null;
const pendingRemovals=new Map();
let activeWorldPoll=null;
let agentControlState = null, agentControlRead = 0, agentControlLoading = false, agentControlBusy = false, goalMessageContextId = null;
let moveRunning = false, playerPosition = { x: 0, y: 0, z: 0 }, playerVelocityY = 0, jumpRequested = false, meId = null, localMovementVersion = 0, latestStateRevision = -1;
const MAX_SMOKE_RAF_FRAMES = 512;
let movementFrameEpoch = 0, lastMovementSyncFrameEpoch = -1, lastMovementSyncAt = null;
let smokeMovementFrameSequence = 0, smokeMoveRequestSequence = 0, latestSmokeMovementFrame = null;
let worldState = { lighting:{version:0,ambientIntensity:2.6,sunIntensity:3.1}, objects: [] };
let scene, renderer, camera, controls, player, companion, ambientLight, sunLight, worldLightingPreview=null, lightingInputVersion=-1;
const lampLights = new Map();
const previewLampLights = new Map();
let dragCandidate = null, movePreview = null, boxCandidate = null, boxSelectMode = false;
const selectedIds = new Set(), selectionBoxes = new Map(), beaconLabels = new Map(), MAX_GROUP_SELECTION = 32;
const BEACON_LABEL_RANGE = 40, MAX_VISIBLE_BEACON_LABELS = 8;
let objectSnapshot = '';
let inspectorBase = null, inspectorDirty = false, editing = false, role = 'viewer', buttonRulePreview = null;
const objectData = new Map();
const meshes = new Map(), otherPlayers = new Map(), keys = new Set();
const sceneRoot = new THREE.Group();
const clock = new THREE.Clock();
const feedback = (text, error = false) => { $('world-message').textContent = text; $('world-message').classList.toggle('error', error); };
async function showBuildIdentity() {
  const label = $('build-version');
  try {
    const info = await bridge?.getBuildInfo();
    if (!info || typeof info.version !== 'string') throw new Error('Build metadata is unavailable.');
    const sourceSha = /^[a-f0-9]{40}$/.test(info.sourceSha || '') ? info.sourceSha : null;
    label.textContent = `v${info.version} · ${sourceSha ? sourceSha.slice(0, 7) : 'build unknown'}`;
    label.title = sourceSha
      ? `Version ${info.version}; source SHA ${sourceSha}`
      : `Version ${info.version}; source SHA unavailable. This build is not release-identified.`;
  } catch {
    label.textContent = 'Build unknown';
    label.title = 'Build metadata unavailable. This build is not release-identified.';
  }
}
void showBuildIdentity();
function addMessage(text, kind = 'system') {
  const article = document.createElement('article'); article.className = `chat-message ${kind}`;
  if (kind === 'goal') { const label = document.createElement('small'); label.className = 'goal-message-label'; label.textContent = 'Goal update'; const body = document.createElement('span'); body.className = 'chat-message-body'; body.textContent = text; article.append(label, body); }
  else article.textContent = text;
  $('chat').append(article); $('chat').scrollTop = $('chat').scrollHeight; return article;
}
function updateChatControls() {
  $('send').disabled = !connected || busy; $('prompt').disabled = !connected;
  $('interrupt').disabled = !connected || !busy;
}
function refreshAgentStatus() {
  const goalActive = agentControlState?.goal?.status === 'active' || Boolean(goalMessageContextId);
  const status = !connected ? 'Codex disconnected'
    : busy ? (goalActive ? 'Codex turn in progress' : 'Working on your request…')
    : agentControlState?.pendingApprovals ? 'Waiting for an approval decision'
    : agentControlState?.goal?.status === 'active' ? 'Native Goal active'
    : agentControlState?.goal?.status === 'paused' ? 'Native Goal paused'
    : agentControlState?.threadStatus === 'idle' ? 'Connected · idle'
    : agentControlState?.threadStatus === 'systemError' ? 'Codex reported an error'
    : 'Connected · activity unknown';
  const runtime = connected && agentControlState?.connected === true && settings?.threadId &&
    agentControlState.threadId === settings.threadId ? agentControlState.runtime : null;
  setAgentStatus(status, runtime);
}
function setAgentStatus(status, runtime = null) {
  $('agent-status').textContent = status;
  $('settings-codex-status').textContent = status;
  const hasRuntime = typeof runtime?.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(runtime.name) &&
    typeof runtime?.version === 'string' && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(runtime.version);
  const runtimeLabel = $('settings-codex-runtime');
  runtimeLabel.textContent = hasRuntime ? 'Runtime: ' + runtime.name + ' ' + runtime.version : '';
  runtimeLabel.hidden = !hasRuntime;
  const recovery = $('settings-codex-recovery');
  const activityUnknown = connected && status === 'Connected · activity unknown';
  const reportedError = connected && status === 'Codex reported an error';
  recovery.hidden = connected && !activityUnknown && !reportedError;
  recovery.textContent = activityUnknown
    ? 'Current Codex activity is unknown. TUS will not restart Codex or change its workspace until the conversation is confirmed idle; wait for it to finish, then retry Connect. Your conversation is preserved.'
    : reportedError
      ? 'Codex reported an error. Close Settings and open Agent Controls to review the conversation status. The saved conversation stays intact.'
      : 'Check the Codex executable path, then select Connect. The saved conversation stays intact.';
}
function updateAgentControlButtons() {
  const state = agentControlState, live = connected && state?.connected === true && state.threadId === settings.threadId;
  const goal = state?.goal, canChangeGoal = live && state.goalSupported === true && !agentControlBusy && !agentControlLoading;
  $('goal-create').disabled = !canChangeGoal || Boolean(goal) || !$('goal-objective-input').value.trim() || !$('goal-criteria-input').value.trim() || !$('goal-confirm-start').checked;
  $('goal-pause').disabled = !canChangeGoal || goal?.status !== 'active';
  $('goal-resume').disabled = !canChangeGoal || goal?.status !== 'paused';
  $('goal-clear').disabled = !canChangeGoal || !goal;
  $('goal-stop-turn').disabled = !live || !state.turnId;
  const hasModels = live && state.models.length > 0;
  $('agent-model').disabled = !hasModels || agentControlBusy || agentControlLoading;
  $('agent-effort').disabled = !hasModels || !$('agent-model').value || agentControlBusy || agentControlLoading;
  $('agent-model-save').disabled = !hasModels || agentControlBusy || agentControlLoading;
}
function populateAgentEfforts(modelId, selected = '') {
  const model = agentControlState?.models.find(item => item.id === modelId);
  const select = $('agent-effort'); select.replaceChildren();
  const defaultOption = document.createElement('option'); defaultOption.value = ''; defaultOption.textContent = 'Codex default'; select.append(defaultOption);
  for (const effort of model?.efforts ?? []) { const option = document.createElement('option'); option.value = effort; option.textContent = effort; select.append(option); }
  select.value = (model?.efforts ?? []).includes(selected) ? selected : '';
}
function renderAgentControls(state) {
  agentControlState = state;
  const goal = state.goal;
  $('agent-controls-context').textContent = `World: ${$('connection').textContent.trim()} · ${$('role').textContent} · Codex conversation ${state.threadId}`;
  $('agent-controls-status').textContent = state.pendingApprovals ? 'Waiting for an approval decision.' : state.turnId || state.threadStatus === 'active' ? 'Codex is working in this conversation.' : state.threadStatus === 'idle' ? 'Codex is idle.' : state.threadStatus === 'systemError' ? 'Codex reported a conversation error.' : 'Codex status is unknown.';
  $('agent-controls-runtime').textContent = state.runtime ? `${state.runtime.name || 'Codex'} ${state.runtime.version || 'version unknown'}` : 'Runtime version unknown';
  $('agent-controls-thread').textContent = state.threadId;
  $('agent-controls-turn').textContent = state.pendingApprovals ? 'Approval pending' : state.turnId ? 'Running' : state.threadStatus === 'idle' ? 'Idle' : state.threadStatus === 'active' ? 'Active; turn not identified' : 'Unknown';
  $('agent-controls-current-model').textContent = state.currentModel ? `${state.currentModel}${state.currentEffort ? ' · ' + state.currentEffort : ''}` : 'Codex did not report it';
  $('goal-support-status').textContent = state.goalSupported === true ? 'Native Goals are supported by this Codex conversation.' : state.goalSupported === false ? state.goalReason : 'Native Goal support could not be confirmed; actions are disabled.';
  $('active-goal').hidden = !goal; $('goal-status').textContent = goal ? `Native Goal · ${goal.status}` : ''; $('goal-objective').textContent = goal?.objective ?? '';
  $('agent-goal-summary').hidden = !goal || goal.status !== 'active'; $('agent-goal-summary-status').textContent = goal ? `Native Goal · ${goal.status}` : ''; $('agent-goal-summary-text').textContent = goal?.objective ?? '';
  if (goal?.status === 'active') goalMessageContextId = goal.id || state.threadId;
  else if (!busy) goalMessageContextId = null;
  const models = state.models;
  $('agent-model').replaceChildren();
  const defaultModel = document.createElement('option'); defaultModel.value = ''; defaultModel.textContent = 'Use Codex default'; $('agent-model').append(defaultModel);
  for (const model of models) { const option = document.createElement('option'); option.value = model.id; option.textContent = model.name; $('agent-model').append(option); }
  const savedModel = settings.agentControlThreadId === state.threadId ? settings.agentModelId : '';
  $('agent-model').value = models.some(model => model.id === savedModel) ? savedModel : '';
  populateAgentEfforts($('agent-model').value, settings.agentControlThreadId === state.threadId ? settings.agentEffort : '');
  updateAgentControlButtons();
  refreshAgentStatus();
}
async function refreshAgentControls() {
  const requestId = ++agentControlRead, threadId = settings.threadId;
  if (!connected || !threadId) {
    agentControlState = null; refreshAgentStatus(); $('agent-controls-status').textContent = 'Codex is disconnected.';
    $('agent-controls-context').textContent = `World: ${$('connection').textContent.trim()} · ${$('role').textContent} · No Codex conversation`;
    $('agent-controls-runtime').textContent = 'Unknown'; $('agent-controls-thread').textContent = 'Unknown'; $('agent-controls-turn').textContent = 'Unknown'; $('agent-controls-current-model').textContent = 'Unknown';
    $('goal-support-status').textContent = 'Connect Codex to check native Goal support.';
    $('active-goal').hidden = true; $('agent-goal-summary').hidden = true; $('agent-goal-summary-text').textContent = ''; $('agent-model').replaceChildren(); const option = document.createElement('option'); option.value = ''; option.textContent = 'Connect Codex to load models'; $('agent-model').append(option); populateAgentEfforts('', '');
    updateAgentControlButtons(); return null;
  }
  agentControlLoading = true; $('agent-controls-status').textContent = 'Reading current Codex state…'; updateAgentControlButtons();
  try {
    const state = await bridge.readAgentControls(threadId);
    if (requestId !== agentControlRead || !connected || settings.threadId !== threadId) return null;
    if (!state?.connected || state.threadId !== threadId) throw new Error('Codex conversation changed; refresh agent controls.');
    renderAgentControls(state);
    return state;
  } catch (error) {
    if (requestId !== agentControlRead || !connected || settings.threadId !== threadId) return null;
    agentControlState = null; refreshAgentStatus(); $('agent-controls-status').textContent = 'Codex is connected, but its current state is unknown.';
    $('goal-support-status').textContent = error.message; updateAgentControlButtons();
    return null;
  } finally {
    if (requestId === agentControlRead) { agentControlLoading = false; updateAgentControlButtons(); }
  }
}
async function runGoalAction(action, acceptedMessage) {
  const threadId = settings.threadId;
  if (!connected || !threadId || agentControlBusy) return;
  agentControlBusy = true; $('agent-controls-message').textContent = ''; updateAgentControlButtons();
  try {
    const result = await action(threadId);
    if (!connected || settings.threadId !== threadId) throw new Error('Codex conversation changed; refresh agent controls.');
    $('agent-controls-message').textContent = result ? acceptedMessage : 'Codex accepted the command without returning Goal state; checking the conversation.';
    await refreshAgentControls();
  } catch (error) { $('agent-controls-message').textContent = error.message; }
  finally { agentControlBusy = false; updateAgentControlButtons(); }
}
function request(path, method = 'GET', body) {
  return bridge.request({ serverUrl: settings.serverUrl, token: settings.token, path, method, body });
}
function avatar(color) {
  const group = new THREE.Group();
  const material = new THREE.MeshStandardMaterial({ color, roughness: .8 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(.32, .55, 4, 8), material); body.position.y = .67; body.castShadow = true;
  const head = new THREE.Mesh(new THREE.SphereGeometry(.26, 12, 10), material); head.position.y = 1.35; head.castShadow = true;
  group.add(body, head); return group;
}
function resizeRenderer() {
  const pixelRatio = Math.min(devicePixelRatio, 2);
  if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
}
function watchPixelRatio() {
  window.matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => {
    resizeRenderer();
    watchPixelRatio();
  }, { once: true });
}
function initScene() {
  scene = new THREE.Scene(); scene.background = new THREE.Color('#93b1b2'); scene.fog = new THREE.Fog('#93b1b2', 70, 150);
  camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, .1, 220); camera.position.set(33, 28, 38);
  renderer = new THREE.WebGLRenderer({ antialias: true }); resizeRenderer();
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap; renderer.outputColorSpace = THREE.SRGBColorSpace;
  $('viewport').append(renderer.domElement); controls = new OrbitControls(camera, renderer.domElement); controls.target.set(0, 0, 0); controls.maxPolarAngle = Math.PI / 2.1; controls.minDistance = 8; controls.maxDistance = 100; controls.enableDamping = true; controls.addEventListener('end',()=>updateWorldLighting(worldState));
  ambientLight = new THREE.HemisphereLight('#fff9df', '#4e7472', 2.6); scene.add(ambientLight);
  sunLight = new THREE.DirectionalLight('#ffe0a5', 3.1); sunLight.position.set(-20, 38, 18); sunLight.castShadow = true; sunLight.shadow.mapSize.set(2048, 2048); sunLight.shadow.camera.left = -45; sunLight.shadow.camera.right = 45; sunLight.shadow.camera.top = 45; sunLight.shadow.camera.bottom = -45; sunLight.shadow.normalBias = .04; scene.add(sunLight);
  const water = new THREE.Mesh(new THREE.PlaneGeometry(500, 500), new THREE.MeshStandardMaterial({ color: '#628d97', roughness: .3, metalness: .16 })); water.rotation.x = -Math.PI / 2; water.position.y = -1.1; water.receiveShadow = true; scene.add(water);
  const island = new THREE.Mesh(new THREE.BoxGeometry(WORLD_SIZE, 1.5, WORLD_SIZE), new THREE.MeshStandardMaterial({ color: '#a9bca6', roughness: 1 })); island.position.y = -.85; island.receiveShadow = true; scene.add(island);
  const grid = new THREE.GridHelper(WORLD_SIZE, WORLD_SIZE / 2, '#738f7f', '#91aa95'); grid.position.y = -.08; grid.material.opacity = .45; grid.material.transparent = true; scene.add(grid);
  // The island is decoration. Authoritative object positions come only from the server.
  scene.add(sceneRoot); player = avatar('#f2e7cf'); scene.add(player);
  companion = new THREE.Mesh(new THREE.OctahedronGeometry(.46), new THREE.MeshStandardMaterial({ color: '#efbd61', roughness: .35, metalness: .3 })); companion.castShadow = true; scene.add(companion);
  renderer.domElement.addEventListener('pointerdown', beginObjectDrag);
  renderer.domElement.addEventListener('pointermove', updateObjectDrag);
  renderer.domElement.addEventListener('pointerup', finishObjectDrag);
  renderer.domElement.addEventListener('pointercancel', event => {
    if (boxCandidate?.pointerId === event.pointerId) { cancelBoxSelection(); return; }
    if (dragCandidate?.pointerId !== event.pointerId) return;
    const draft = dragCandidate; dragCandidate = null; controls.enabled = !boxSelectMode;
    if (draft.started && draft.previewPosition) movePreview = draft;
    else { clearMovePreview(); }
  });
  window.addEventListener('resize', resizeRenderer); watchPixelRatio();
  renderer.setAnimationLoop(() => {
    movementFrameEpoch++;
    const dt = Math.min(clock.getDelta(), .25), typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || Boolean(document.querySelector('dialog[open]'));
    let x = typing ? 0 : Number(keys.has('d')) - Number(keys.has('a'));
    let z = typing ? 0 : Number(keys.has('s')) - Number(keys.has('w'));
    const length = Math.hypot(x, z);
    if (length) { x /= length; z /= length; }
    const before = { x: playerPosition.x, y: playerPosition.y, z: playerPosition.z }, velocityYBefore = playerVelocityY;
    const target = {
      x: before.x + x * dt * WALK_SPEED,
      y: before.y,
      z: before.z + z * dt * WALK_SPEED,
    };
    const moved = movePlayer(worldState,{position:playerPosition,velocityY:playerVelocityY},{position:target,jump:jumpRequested},dt);
    if (moved.position.x !== playerPosition.x || moved.position.y !== playerPosition.y || moved.position.z !== playerPosition.z || moved.velocityY !== playerVelocityY) {
      playerPosition = moved.position; playerVelocityY = moved.velocityY; localMovementVersion++;
    }
    const traceState = window.__TUS_SMOKE_JUMP_TRACE_STATE;
    if (traceState?.captureRafFrames === true) {
      latestSmokeMovementFrame = {
        frameId: ++smokeMovementFrameSequence, at: Date.now(), dt,
        focused: document.hasFocus(), dHeld: keys.has('d'), typing, inputX: x, jumpRequested,
        before, desired: target, resolved: moved.position, velocityYBefore, velocityYAfter: moved.velocityY,
        movementVersion: localMovementVersion,
      };
      if (traceState.rafFrames.length < MAX_SMOKE_RAF_FRAMES) traceState.rafFrames.push(latestSmokeMovementFrame);
      else traceState.droppedRafFrames++;
    }
    updatePlayerPresentation();
    companion.position.lerp(new THREE.Vector3(playerPosition.x + 1.5, playerPosition.y + 1.7 + Math.sin(performance.now() / 700) * .12, playerPosition.z + 1.2), .05); companion.rotation.y += dt * .4;
    controls.update(); updateBeaconLabels(); renderSceneIfDue();
  });
}
function updateWorldLighting(state=worldState) {
  if(!ambientLight||!sunLight||!renderer)return;
  const lighting=worldLightingPreview??state.lighting??{ambientIntensity:2.6,sunIntensity:3.1};
  ambientLight.intensity=lighting.ambientIntensity;
  sunLight.intensity=lighting.sunIntensity;
  const limit=settings.lightingQuality==='reduced'?4:8,target=controls?.target??{x:0,y:0,z:0};
  const lamps=[...lampLights.values(),...previewLampLights.values()];
  const active=lamps.filter(item=>item.object.on).sort((a,b)=>{
    const distance=item=>{const p=item.object.position;return (p.x-target.x)**2+(p.y-target.y)**2+(p.z-target.z)**2;};
    return distance(a)-distance(b)||a.object.id.localeCompare(b.object.id);
  }).slice(0,limit);
  const visible=new Set(active);
  for(const item of lamps){item.light.visible=visible.has(item);item.light.intensity=item.object.on?item.object.intensity:0;item.light.distance=item.object.range;if(item.light.color?.set)item.light.color.set(item.object.color);}
  const shadows=settings.lightingQuality!=='reduced';
  sunLight.castShadow=shadows;renderer.shadowMap.enabled=shadows;
}
function updateLightingControls(reset=false) {
  const panel=$('world-lighting-panel');
  if(!panel)return;
  panel.hidden=role!=='admin';
  const lighting=worldState.lighting??{version:0,ambientIntensity:2.6,sunIntensity:3.1};
  if(role==='admin'&&(worldLightingPreview||reset||lightingInputVersion!==lighting.version)){
    $('world-light-ambient').value=worldLightingPreview?.ambientIntensity??lighting.ambientIntensity;
    $('world-light-sun').value=worldLightingPreview?.sunIntensity??lighting.sunIntensity;
    if(!worldLightingPreview)lightingInputVersion=lighting.version;
  }
  const frozen=editing||Boolean(worldLightingPreview?.attempted);
  $('world-light-ambient').disabled=role!=='admin'||frozen;
  $('world-light-sun').disabled=role!=='admin'||frozen;
  $('world-light-preview').disabled=role!=='admin'||editing||Boolean(worldLightingPreview?.attempted);
  $('world-light-apply').disabled=role!=='admin'||editing||!worldLightingPreview||Boolean(worldLightingPreview.attempted);
  $('world-light-cancel').disabled=role!=='admin'||!worldLightingPreview||Boolean(worldLightingPreview.attempted);
}
function previewWorldLighting() {
  if(role!=='admin'||editing||worldLightingPreview?.attempted)return;
  const ambientIntensity=Number($('world-light-ambient').value),sunIntensity=Number($('world-light-sun').value);
  if($('world-light-ambient').value===''||$('world-light-sun').value===''||!Number.isFinite(ambientIntensity)||ambientIntensity<0||ambientIntensity>4||!Number.isFinite(sunIntensity)||sunIntensity<0||sunIntensity>5){
    $('world-light-message').textContent='Ambient must be 0–4 and sun must be 0–5.';return;
  }
  const current=worldState.lighting??{version:0,ambientIntensity:2.6,sunIntensity:3.1};
  const baseline=worldLightingPreview?.baseline??{version:current.version,ambientIntensity:current.ambientIntensity,sunIntensity:current.sunIntensity};
  worldLightingPreview={version:baseline.version,baseline,ambientIntensity,sunIntensity,attempted:false};
  updateWorldLighting(worldState);updateLightingControls();
  $('world-light-message').textContent='Local preview only. Apply to change the shared world.';
}
function cancelWorldLightingPreview() {
  if(!worldLightingPreview||worldLightingPreview.attempted)return;
  worldLightingPreview=null;updateWorldLighting(worldState);updateLightingControls(true);
  $('world-light-message').textContent='Local preview canceled; shared lighting was not changed.';
}
async function applyWorldLightingPreview() {
  const preview=worldLightingPreview;
  if(!preview||preview.attempted||role!=='admin'||editing)return;
  const generation=settingsGeneration;
  preview.attempted=true;updateLightingControls();
  const command={type:'set_lighting',ambientIntensity:preview.ambientIntensity,sunIntensity:preview.sunIntensity,expectedVersion:preview.version};
  try{
    const result=await request('/command','POST',command);
    if(generation!==settingsGeneration)return;
    if(result?.error)throw new Error(result.message||result.error);
    const baseline=preview.baseline??worldState.lighting??{ambientIntensity:2.6,sunIntensity:3.1};
    const expectedVersion=preview.version+(preview.ambientIntensity===baseline.ambientIntensity&&preview.sunIntensity===baseline.sunIntensity?0:1);
    if(!Number.isSafeInteger(result?.revision)||!result.lighting||result.lighting.version!==expectedVersion||
       result.lighting.ambientIntensity!==preview.ambientIntensity||result.lighting.sunIntensity!==preview.sunIntensity)throw new Error('The server response did not confirm the requested lighting.');
    if(result.revision<latestStateRevision)throw new Error('A newer world revision arrived while Apply was pending.');
    worldState={...worldState,revision:result.revision,lighting:result.lighting};worldRevision=result.revision;latestStateRevision=Math.max(latestStateRevision,result.revision);
    worldLightingPreview=null;updateWorldLighting(worldState);updateLightingControls(true);
    $('world-light-message').textContent='Shared world lighting saved.';
  }catch(error){
    if(generation!==settingsGeneration)return;
    $('world-light-message').textContent='Apply outcome is unknown or conflicted. No retry was sent; refreshing the server state before another attempt. '+error.message;
    try{
      const state=await request('/state');
      if(generation!==settingsGeneration)return;
      if(state?.error||!Number.isSafeInteger(state?.revision)||state.revision<latestStateRevision||!state.lighting)throw new Error(state?.message||'The server state could not be confirmed.');
      renderWorld(state);
      if(worldLightingPreview===preview){
        worldLightingPreview=null;updateWorldLighting(worldState);updateLightingControls(true);
        $('world-light-message').textContent='World state refreshed after Apply. Review current lighting before making another preview.';
      }
    }catch(refreshError){
      if(generation!==settingsGeneration)return;
      if(worldLightingPreview===preview)preview.needsReconcile=true;
      $('world-light-message').textContent='Apply outcome remains unknown. No retry was sent; reconnect or reload to refresh before trying again. '+error.message;
      updateLightingControls();
    }
  }
}
$('world-light-preview').addEventListener('click',previewWorldLighting);
$('world-light-apply').addEventListener('click',applyWorldLightingPreview);
$('world-light-cancel').addEventListener('click',cancelWorldLightingPreview);
function lampBuildActionInstalled(catalog) {
  return Array.isArray(catalog?.installedActions)&&catalog.installedActions.some(item=>item?.capabilityId==='lamp'&&item.action==='build'&&item.actionVersion===1);
}
function lampBuildActionActive(catalog) {
  return Array.isArray(catalog?.capabilities)&&catalog.capabilities.some(item=>item?.id==='lamp'&&Array.isArray(item.actions)&&item.actions.includes('build'))&&
    Array.isArray(catalog?.activations)&&catalog.activations.some(item=>item?.capabilityId==='lamp'&&item.action==='build'&&item.actionVersion===1&&item.catalogVersion===catalog.catalogVersion);
}
function lampBuildActionActiveInState(state) {
  return Array.isArray(state?.catalog)&&state.catalog.some(item=>item?.id==='lamp'&&Array.isArray(item.actions)&&item.actions.includes('build'));
}
function lampBuildAccessKey(state) {
  return JSON.stringify([worldConnectionGeneration,state.worldId,state.catalogVersion,state.me?.id]);
}
function updateLampBuildAccess(state=worldState,preservePending=false) {
  const status=$('lamp-build-access-status'),action=$('lamp-build-access-action');
  if(typeof state?.worldId!=='string'||!Number.isSafeInteger(state.catalogVersion)){
    lampBuildCatalogKey=null;lampBuildCatalog=null;lampBuildCatalogLoading=false;lampBuildCatalogError=false;lampBuildCatalogPromise=null;lampBuildAccessFeedback=null;
    // A settings refresh can interrupt a POST without changing the world connection.
    lampBuildActivationPending=preservePending&&lampBuildActivationPending?{...lampBuildActivationPending,phase:'unknown'}:null;
    status.textContent='Connect to a world to check lamp building.';action.hidden=true;action.disabled=true;return;
  }
  const key=lampBuildAccessKey(state);
  if(key!==lampBuildCatalogKey){
    lampBuildCatalogKey=key;lampBuildCatalog=null;lampBuildCatalogLoading=false;lampBuildCatalogError=false;lampBuildCatalogPromise=null;lampBuildAccessFeedback=null;
    if(lampBuildActivationPending?.key!==key)lampBuildActivationPending=null;
  }
  if(lampBuildActionActiveInState(state)){
    lampBuildActivationPending=null;lampBuildAccessFeedback=null;status.textContent='Lamp building is enabled in this world.';action.hidden=true;action.disabled=true;return;
  }
  if(!lampBuildCatalog&&!lampBuildCatalogLoading&&!lampBuildCatalogError){
    status.textContent='Checking lamp build support…';action.hidden=true;action.disabled=true;
    return refreshLampBuildCatalog(key);
  }
  const pending=lampBuildActivationPending?.key===key?lampBuildActivationPending:null;
  if(pending){
    status.textContent=pending.phase==='sending'?'Enabling lamp building…':(lampBuildAccessFeedback||'Activation outcome is unknown. Check status; no request will be repeated.');
    action.textContent='Check activation';action.hidden=false;action.disabled=pending.phase==='sending'||lampBuildCatalogLoading;return;
  }
  if(!lampBuildCatalog){
    status.textContent=lampBuildCatalogLoading?'Checking lamp build support…':'Lamp build support could not be confirmed.';
    action.textContent='Check status';action.hidden=!lampBuildCatalogError;action.disabled=lampBuildCatalogLoading;return;
  }
  if(!lampBuildActionInstalled(lampBuildCatalog)){
    status.textContent='This server does not support lamp/build v1.';action.hidden=true;action.disabled=true;return;
  }
  if(lampBuildActionActive(lampBuildCatalog)){
    lampBuildActivationPending=null;lampBuildAccessFeedback=null;status.textContent='Lamp building is enabled in this world.';action.hidden=true;action.disabled=true;return;
  }
  if(role==='admin'){
    status.textContent=lampBuildAccessFeedback||'Lamp building is installed but inactive. A world admin can enable it here.';
    action.textContent='Enable lamp building';action.hidden=false;action.disabled=lampBuildCatalogLoading;return;
  }
  status.textContent='Lamp building is installed but inactive. Waiting for a world admin to enable it.';
  action.hidden=true;action.disabled=true;
}
async function refreshLampBuildCatalog(key=lampBuildCatalogKey) {
  const state=worldState;
  if(!key||key!==lampBuildCatalogKey||typeof state?.worldId!=='string'||!Number.isSafeInteger(state.catalogVersion))return null;
  if(lampBuildCatalogLoading&&lampBuildCatalogPromise)return lampBuildCatalogPromise;
  const connectionGeneration=worldConnectionGeneration,worldId=state.worldId,catalogVersion=state.catalogVersion;
  let read;
  const isCurrent=()=>read===lampBuildCatalogPromise&&connectionGeneration===worldConnectionGeneration&&key===lampBuildCatalogKey&&worldState?.worldId===worldId&&worldState?.catalogVersion===catalogVersion;
  lampBuildCatalogLoading=true;lampBuildCatalogError=false;updateLampBuildAccess(worldState);
  read=(async()=>{
    try{
      const catalog=await request('/catalog');
      if(!isCurrent())return null;
      if(catalog?.worldId!==worldId||catalog.catalogVersion!==catalogVersion||!Array.isArray(catalog.installedActions)||!Array.isArray(catalog.capabilities)||!Array.isArray(catalog.activations))throw new Error('Catalog unavailable.');
      lampBuildCatalog=catalog;lampBuildCatalogError=false;return catalog;
    }catch{
      if(isCurrent()){lampBuildCatalog=null;lampBuildCatalogError=true;}
      return null;
    }finally{
      if(isCurrent()){
        lampBuildCatalogLoading=false;if(lampBuildCatalogPromise===read)lampBuildCatalogPromise=null;
        updateLampBuildAccess(worldState);
      }
    }
  })();
  lampBuildCatalogPromise=read;return read;
}
function lampBuildActivationRefusalMessage(code) {
  if(code==='forbidden')return 'Only a world admin can enable lamp building.';
  if(code==='stale_version'||code==='wrong_world')return 'The world changed before activation. Refresh its status before trying again.';
  if(code==='already_active')return 'Lamp building may already be active. Checking the current world status.';
  if(code==='unsupported_capability'||code==='incompatible_action_version')return 'This server does not support lamp/build v1.';
  return 'The server refused activation. Check the current world status.';
}
async function reconcileLampBuildActivation(operation,isCurrent) {
  if(!isCurrent()||lampBuildActivationPending!==operation)return;
  operation.phase='checking';lampBuildAccessFeedback=null;updateLampBuildAccess(worldState);
  const catalog=await refreshLampBuildCatalog(operation.key);
  if(!isCurrent()||lampBuildActivationPending!==operation)return;
  if(catalog&&lampBuildActionActive(catalog)){lampBuildActivationPending=null;lampBuildAccessFeedback=null;}
  else{operation.phase='unknown';lampBuildAccessFeedback='Activation outcome is unknown. No repeat was sent; Check activation only reads the world.';}
  updateLampBuildAccess(worldState);
}
async function activateLampBuildAccess() {
  const state=worldState;
  if(typeof state?.worldId!=='string'||!Number.isSafeInteger(state.catalogVersion))return;
  const key=lampBuildAccessKey(state);
  if(key!==lampBuildCatalogKey){updateLampBuildAccess(state);return;}
  const generation=worldConnectionGeneration,worldId=state.worldId,catalogVersion=state.catalogVersion;
  const isCurrent=()=>generation===worldConnectionGeneration&&key===lampBuildCatalogKey&&worldState?.worldId===worldId&&worldState?.catalogVersion===catalogVersion;
  const pending=lampBuildActivationPending?.key===key?lampBuildActivationPending:null;
  if(pending){await reconcileLampBuildActivation(pending,isCurrent);return;}
  if(lampBuildCatalogLoading)return;
  if(lampBuildCatalogError||!lampBuildCatalog){await refreshLampBuildCatalog(key);return;}
  if(role!=='admin')return;
  const catalog=await refreshLampBuildCatalog(key);
  if(!isCurrent()||!catalog||role!=='admin')return;
  if(!lampBuildActionInstalled(catalog)){updateLampBuildAccess(worldState);return;}
  if(lampBuildActionActive(catalog)||lampBuildActionActiveInState(worldState)){lampBuildAccessFeedback=null;updateLampBuildAccess(worldState);return;}
  const operation={key,worldId,catalogVersion,operationId:crypto.randomUUID(),phase:'sending'};
  lampBuildActivationPending=operation;lampBuildAccessFeedback=null;updateLampBuildAccess(worldState);
  let result=null;
  try{
    result=await request('/capabilities/activate','POST',{operationId:operation.operationId,worldId,catalogVersion,capabilityId:'lamp',action:'build',actionVersion:1});
  }catch{}
  if(!isCurrent()||lampBuildActivationPending!==operation)return;
  if(result?.activationRefused===true&&typeof result.error==='string'){
    lampBuildActivationPending=null;lampBuildAccessFeedback=lampBuildActivationRefusalMessage(result.error);updateLampBuildAccess(worldState);
    if(['already_active','stale_version','wrong_world'].includes(result.error))await refreshLampBuildCatalog(key);
    return;
  }
  const activation=result?.activation,hasLampCapability=Array.isArray(catalog.capabilities)&&catalog.capabilities.some(item=>item?.id==='lamp');
  if(result?.worldId===worldId&&hasLampCapability&&typeof activation?.activationId==='string'&&activation.capabilityId==='lamp'&&activation.action==='build'&&activation.actionVersion===1&&activation.catalogVersion===catalogVersion&&Number.isSafeInteger(activation.revision)){
    const capabilities=catalog.capabilities.map(item=>item.id==='lamp'?{...item,actions:item.actions.includes('build')?item.actions:[...item.actions,'build']}:item);
    lampBuildCatalog={...catalog,capabilities,activations:[...catalog.activations,activation]};
    lampBuildActivationPending=null;lampBuildAccessFeedback=null;updateLampBuildAccess(worldState);return;
  }
  operation.phase='unknown';await reconcileLampBuildActivation(operation,isCurrent);
}
$('lamp-build-access-action').addEventListener('click',activateLampBuildAccess);


function labelTexture(value, background) {
  const canvas=document.createElement('canvas');canvas.width=512;canvas.height=320;
  const context=canvas.getContext('2d');context.fillStyle=background;context.fillRect(0,0,canvas.width,canvas.height);
  const rows=[''];
  for(const character of Array.from(value)){
    if(character==='\n'||Array.from(rows.at(-1)).length>=30)rows.push(character==='\n'?'':character);
    else rows[rows.length-1]+=character;
  }
  // shortcut: six face lines; select the sign to read the full inscription in the inspector.
  if(rows.length>6){rows[5]=Array.from(rows[5]).slice(0,29).join('')+'…';rows.length=6;}
  const lineHeight=(canvas.height-28)/rows.length, fontSize=Math.max(10,Math.min(24,lineHeight*.68));
  context.font=fontSize+'px system-ui';context.fillStyle='#26312e';context.textAlign='center';context.textBaseline='middle';
  rows.forEach((line,index)=>context.fillText(line,canvas.width/2,14+lineHeight*(index+.5),canvas.width-28));
  const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace;return texture;
}
function objectMesh(object) {
  const group = new THREE.Group(); group.userData.worldId = object.id;
  const { x, y, z } = object.size;
  const material = new THREE.MeshStandardMaterial({ color: object.color, roughness: .85 });
  const addBox = (w, h, d, px, py, pz, mat = material, placementSurface = false) => { const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); mesh.position.set(px, py, pz); mesh.castShadow = true; mesh.receiveShadow = true; mesh.userData.placementSurface = placementSurface; group.add(mesh); };
  if (object.type === 'ramp' || object.type === 'stairs') {
    const eastWest = object.direction === 'east' || object.direction === 'west', run = eastWest ? x : z, width = eastWest ? z : x;
    const profile = new THREE.Shape();
    profile.moveTo(-run / 2, -y / 2);
    if (object.type === 'ramp') {
      profile.lineTo(run / 2, -y / 2); profile.lineTo(run / 2, y / 2);
    } else {
      profile.lineTo(run / 2, -y / 2); profile.lineTo(run / 2, y / 2);
      for (let level = 3; level >= 0; level--) {
        const edge = -run / 2 + run * level / 4;
        profile.lineTo(edge, -y / 2 + y * (level + 1) / 4); profile.lineTo(edge, -y / 2 + y * level / 4);
      }
    }
    profile.closePath();
    const geometry = new THREE.ExtrudeGeometry(profile, { depth: width, bevelEnabled: false }); geometry.translate(0, 0, -width / 2);
    const mesh = new THREE.Mesh(geometry, material); mesh.castShadow = true; mesh.receiveShadow = true; mesh.userData.placementSurface = true; group.add(mesh);
    group.rotation.y = ({ east: 0, south: -Math.PI / 2, west: Math.PI, north: Math.PI / 2 })[object.direction];
  } else {
    // The full-size body would cover the sign's text face.
    if (object.type !== 'sign') addBox(x, y, z, 0, 0, 0, material, true);
    if (object.type === 'bridge') {
      const rail = new THREE.MeshStandardMaterial({ color: '#615950', roughness: .8 });
      addBox(x, .18, .15, 0, y / 2 + .65, z / 2 - .15, rail); addBox(x, .18, .15, 0, y / 2 + .65, -z / 2 + .15, rail);
    }
    if (object.type === 'port') {
      const pole = new THREE.MeshStandardMaterial({ color: '#5b6259' });
      addBox(.18, 3, .18, -x / 2 + .6, y / 2 + 1.5, -z / 2 + .6, pole);
      addBox(1.2, .7, .06, -x / 2 + 1.2, y / 2 + 2.5, -z / 2 + .6, new THREE.MeshStandardMaterial({ color: '#eac16c' }));
    }
    if (object.type === 'sign') {
      const post=new THREE.MeshStandardMaterial({color:'#554533'}), board=new THREE.MeshStandardMaterial({color:object.color,roughness:.8});
      addBox(.16,y*.82,.16,0,-y*.08,0,post);addBox(x*.94,y*.58,.18,0,y*.1,0,board);
      const face=new THREE.Sprite(new THREE.SpriteMaterial({map:labelTexture(object.text,'#ead9ad'),depthTest:true}));
      face.position.set(0,y*.1,.096);face.scale.set(x*.84,y*.48,1);group.add(face);
    }
    if (object.type === 'lamp') {
      const emitterMaterial=new THREE.MeshStandardMaterial({color:object.color,emissive:object.on?object.color:'#000000',emissiveIntensity:object.on ? .9 : 0,roughness:.35});
      const radius=Math.max(.12,Math.min(x,z)*.34),emitterY=y/2+radius;
      const emitter=new THREE.Mesh(new THREE.SphereGeometry(radius,12,8),emitterMaterial);emitter.position.set(0,emitterY,0);group.add(emitter);
      const light=new THREE.PointLight(object.color,object.on?object.intensity:0,object.range,2);light.position.set(0,emitterY,0);light.castShadow=false;group.add(light);
      group.userData.lampEmitter=emitter;group.userData.lampLight=light;
    }
    if (object.type === 'beacon') {
      const dark=new THREE.MeshStandardMaterial({color:'#394449',roughness:.55}), signal=new THREE.MeshStandardMaterial({color:object.color,emissive:object.color,emissiveIntensity:.65,roughness:.35});
      addBox(x*.8,.22,z*.8,0,-y*.39,0,dark);addBox(x*.18,y*.68,z*.18,0,0,0,dark);
      addBox(x*.58,.18,z*.58,0,y*.28,0,signal);addBox(x*.42,.16,z*.42,0,y*.42,0,signal);
      const label=new THREE.Sprite(new THREE.SpriteMaterial({map:labelTexture(object.name,'#ead9ad'),transparent:false,depthTest:true}));
      label.position.set(0,y*.62,0);label.scale.set(4,1.1,1);label.visible=true;group.add(label);group.userData.beaconLabel=label;
    }
  }
  if (['door','gate'].includes(object.type) && object.state === 'open') group.rotation.y = Math.PI / 2;
  group.position.set(object.position.x, object.position.y, object.position.z); return group;
}
function updateBeaconLabels() {
  if(!camera)return;
  // shortcut: show eight nearby names; revisit if dense scenes still feel cluttered.
  for(const item of beaconLabels.values())item.label.visible=false;
  const nearby=[...beaconLabels.values()].map(({mesh,label})=>({label,distance:camera.position.distanceTo(mesh.position)})).filter(item=>item.distance<=BEACON_LABEL_RANGE).sort((a,b)=>a.distance-b.distance);
  for(const [index,item] of nearby.entries())if(index<MAX_VISIBLE_BEACON_LABELS)item.label.visible=true;
}
function clearBuildPreview() {
  if (buildPreview?.mesh) { scene?.remove(buildPreview.mesh); disposeGroup(buildPreview.mesh); }
  if(buildPreview?.lampId){previewLampLights.delete(buildPreview.lampId);updateWorldLighting();}
  buildPreview = null;
  $('build-save-step').hidden=true;
  $('build-preview-actions').hidden = true; $('build-project-target').hidden = true; $('build-project-criterion').replaceChildren();
  $('build-preview-status').hidden = true; $('build-preview-status').textContent = '';
  $('build-apply').textContent = 'Apply to world'; $('build-apply').disabled = false; $('build-cancel').disabled = false;
}
function clearAgentBuildPreview(message = 'Preview cleared. The shared world was not changed.') {
  const preview=agentBuildPreview;if(!preview)return;
  for(const mesh of preview.meshes){scene?.remove(mesh);disposeGroup(mesh);}
  clearPreviewLampLights(preview.lampIds);
  if(preview.saveButton)preview.saveButton.hidden=true;
  preview.applyButton.disabled=true;preview.cancelButton.disabled=true;
  preview.status.textContent=message;agentBuildPreview=null;
}
function clearPreviewLampLights(ids=[]) {
  if(!ids.length)return;
  for(const id of ids)previewLampLights.delete(id);
  updateWorldLighting();
}
function registerPreviewLampLight(id,object,mesh) {
  if(!mesh.userData.lampLight)return false;
  const lamp={...object,id,type:'lamp',on:true,intensity:object.intensity??2,range:object.range??8};
  previewLampLights.set(id,{object:lamp,light:mesh.userData.lampLight,emitter:mesh.userData.lampEmitter});
  return true;
}
function updateAgentBuildPreviewControls() {
  if(!agentBuildPreview)return;
  const current=agentBuildPreview,valid=connected&&settings.threadId===current.threadId&&!current.attempted;
  const pending=typeof readPendingPersonalProjectApply==='function'?readPendingPersonalProjectApply():null,choice=current.projectApplySelect?.value;
  const selectedProjectId=typeof selectedPersonalProjectId==='string'?selectedPersonalProjectId:null;
  const projectCurrent=!current.projectId||current.projectId===selectedProjectId;
  current.applyButton.disabled=!valid||busy||Boolean(pending)||!projectCurrent||(Boolean(current.projectApplySelect)&&!choice);
  current.cancelButton.disabled=!valid||busy;
  if(current.saveButton){
    current.saveButton.hidden=!projectCurrent||!choice?.startsWith('criterion:');
    current.saveButton.disabled=current.applyButton.disabled||!canSaveLampStep(current);
  }
  if(current.projectApplySelect)current.applyButton.textContent=choice?.startsWith('criterion:')?'Apply complete group to criterion':choice==='legacy'?'Approve and Apply unlinked':'Choose an Apply target';
}
function catalogActionMatchesPreview(design,apply) {
  const worldId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
  const vectorMatches=(a,b,size=false)=>exact(a,['x','y','z'])&&exact(b,['x','y','z'])&&['x','y','z'].every(axis=>Number.isFinite(a[axis])&&a[axis]===b[axis]&&(size?a[axis]>=.25&&a[axis]<=50:Math.abs(a[axis])<=1000));
  if(design?.kind==='button_lamp_rule'){
    const input=apply?.input,actor=worldState?.me;
    const button=worldState?.objects?.find(object=>object.id===design.buttonId);
    const lamp=worldState?.objects?.find(object=>object.id===design.rule?.lampId);
    const validRule=rule=>exact(rule,['lampId','durationSeconds','enabled'])&&/^[a-zA-Z0-9_-]{1,128}$/.test(rule.lampId)&&
      Number.isSafeInteger(rule.durationSeconds)&&rule.durationSeconds>=1&&rule.durationSeconds<=86400&&typeof rule.enabled==='boolean';
    return exact(design,['kind','buttonId','rule'])&&/^[a-zA-Z0-9_-]{1,128}$/.test(design.buttonId)&&validRule(design.rule)&&
      exact(apply,['worldId','catalogVersion','capabilityId','action','input'])&&typeof apply.worldId==='string'&&worldId.test(apply.worldId)&&
      Number.isSafeInteger(apply.catalogVersion)&&apply.catalogVersion>0&&apply.capabilityId==='button'&&apply.action==='configure_lamp_rule'&&
      worldState?.worldId===apply.worldId&&worldState?.catalogVersion===apply.catalogVersion&&
      exact(input,['buttonId','rule','expectedVersion','expectedTargetVersion','expected'])&&input.buttonId===design.buttonId&&
      validRule(input.rule)&&sameButtonLampRule(design.rule,input.rule)&&
      Number.isSafeInteger(input.expectedVersion)&&input.expectedVersion>=0&&Number.isSafeInteger(input.expectedTargetVersion)&&input.expectedTargetVersion>=0&&
      exact(input.expected,['rule'])&&(input.expected.rule===null||validRule(input.expected.rule))&&
      button?.type==='button'&&button.targetId==null&&button.version===input.expectedVersion&&sameButtonLampRule(button.rule??null,input.expected.rule)&&
      lamp?.type==='lamp'&&lamp.version===input.expectedTargetVersion&&actor?.id&&
      (actor.role==='admin'||button.ownerId===actor.id)&&
      (actor.role==='admin'||lamp.ownerId===actor.id||lamp.usePolicy==='all_players');
  }
  const type=design?.objectType;
  if(!['block','bridge','port','stairs','ramp','sign','beacon','door','gate','button','lamp'].includes(type))return false;
  const shape=SHAPE_TYPES.includes(type);
  const fields=['position','size','color',...(shape?['direction']:[]),...(type==='sign'?['text']:[]),...(type==='beacon'?['name']:[])];
  const previewKeys=['objectType',...fields];
  return exact(design,previewKeys)&&exact(apply,['worldId','catalogVersion','capabilityId','action','input'])&&
    worldId.test(apply.worldId)&&Number.isSafeInteger(apply.catalogVersion)&&apply.catalogVersion>0&&apply.capabilityId===type&&apply.action==='build'&&
    exact(apply.input,fields)&&vectorMatches(design.position,apply.input.position)&&vectorMatches(design.size,apply.input.size,true)&&
    typeof design.color==='string'&&/^#[a-f0-9]{6}$/i.test(design.color)&&apply.input.color===design.color&&
    (!shape||(SHAPE_DIRECTIONS.includes(design.direction)&&apply.input.direction===design.direction))&&
    (type!=='sign'||(typeof design.text==='string'&&[...design.text].length<=240&&apply.input.text===design.text))&&
    (type!=='beacon'||(typeof design.name==='string'&&[...design.name].length<=48&&apply.input.name===design.name));
}
async function applyPersonalProjectBuildPreview(preview,criterionIndex){
  const manual=preview.manual===true,ownerId=manual?preview.ownerId:personalProjectOwnerId,worldId=manual?preview.worldId:personalProjectWorldId,generation=manual?preview.generation:worldConnectionGeneration;
  const project=personalProjects.find(item=>item.id===preview.projectId),setStatus=message=>{if(manual)$('build-preview-status').textContent=message;else preview.status.textContent=message;};
  if(!project||project.status!=='active'||selectedPersonalProjectId!==project.id||personalProjectMutation||
     !Number.isSafeInteger(criterionIndex)||criterionIndex<0||criterionIndex>=project.criteria.length||
     !personalProjectContextIsCurrent(ownerId,worldId,generation)||worldState?.me?.id!==ownerId||worldState?.worldId!==worldId||!Number.isSafeInteger(worldState.catalogVersion)){
    setStatus('The selected project or world changed. No project Apply was sent.');
    preview.attempted=false;if(!manual)updateAgentBuildPreviewControls();return;
  }
  if(readPendingPersonalProjectApply(ownerId,worldId)){
    setStatus('A previous project Apply is unresolved. Resume or reconcile it before applying another build.');
    preview.attempted=false;if(!manual)updateAgentBuildPreviewControls();return;
  }
  let pending;
  try{
    const designs=manual?[preview.command]:preview.objects;
    const actions=designs.map(design=>{
      const input={position:design.position,size:design.size,color:design.color};
      if(design.direction!==undefined)input.direction=design.direction;
      if(design.text!==undefined)input.text=design.text;
      if(design.name!==undefined)input.name=design.name;
      return {capabilityId:design.objectType,action:'build',input};
    });
    const body={operationId:crypto.randomUUID(),worldId,catalogVersion:worldState.catalogVersion,criterionIndex,actions};
    pending={projectId:project.id,operationId:body.operationId,criterionIndex,body};
  }catch{setStatus('The project Apply could not be prepared. No shared-world change was sent.');preview.attempted=false;if(!manual)updateAgentBuildPreviewControls();return;}
  if(!manual){
    try{await bridge.decideBuildPreview(preview.previewId,'cancel',preview.threadId);}
    catch{setStatus('The old group Apply approval could not be cleared. No project Apply was sent.');preview.attempted=false;updateAgentBuildPreviewControls();return;}
    if(agentBuildPreview!==preview)return;
    if(!connected||busy||settings.threadId!==preview.threadId||preview.projectApplySelect.value!=='criterion:'+criterionIndex){
      clearAgentBuildPreview('The proposal changed. No project Apply was sent.');return;
    }
  }
  if(!personalProjectContextIsCurrent(ownerId,worldId,generation)||selectedPersonalProjectId!==project.id||
     !personalProjects.includes(project)||worldState?.me?.id!==ownerId||worldState.worldId!==worldId||worldState.catalogVersion!==pending.body.catalogVersion){
    setStatus('The project selection changed; no shared-world change was sent.');
    if(manual)preview.attempted=false;else clearAgentBuildPreview('The project selection changed; no shared-world change was sent.');
    return;
  }
  try{savePendingPersonalProjectApply(ownerId,worldId,pending);}
  catch{
    if(!manual&&(personalProjectMutation||readPendingPersonalProjectApply(ownerId,worldId))){
      clearAgentBuildPreview('Another project action is unresolved. This proposal was not sent.');return;
    }
    personalProjectMessage='The pending Apply could not be saved safely, so no project change was sent.';
    if(manual){setStatus('Recovery information could not be saved; no project Apply was sent.');preview.attempted=false;}
    else{clearAgentBuildPreview('Recovery information could not be saved; no shared-world change was sent.');renderPersonalProjects();}
    return;
  }
  if(manual)clearBuildPreview();
  else clearAgentBuildPreview('Submitting the complete group to the selected project criterion…');
  await submitPendingPersonalProjectApply(pending);
}
function showAgentBuildPreview(value, threadId = settings.threadId) {
  const applyPayload=value?.applyPayload,objects=value?.objects,ruleAction=applyPayload?.action==='configure_lamp_rule';
  if(!value||typeof value.previewId!=='string'||!Array.isArray(objects)||objects.length<1||objects.length>32||(applyPayload&&(objects.length!==1||!catalogActionMatchesPreview(objects[0],applyPayload)))||typeof threadId!=='string'||!scene) { addMessage('The agent preview could not be displayed, so it cannot be approved.','error');return false; }
  clearAgentBuildPreview('Replaced by a newer proposal. No shared-world changes were made.');
  const meshes=[],lampIds=[];
  try {
    if(!ruleAction)for(const [index,design] of objects.entries()){
      if(!design||!['block','bridge','port','stairs','ramp','sign','beacon','door','gate','button','lamp'].includes(design.objectType)||!design.position||!design.size)throw new Error('Invalid preview object.');
      const object={id:'agent-preview:'+value.previewId+':'+index,type:design.objectType,direction:design.direction,position:design.position,size:design.size,color:design.color,text:design.text,name:design.name,...(design.objectType==='lamp'?{on:true,intensity:2,range:8}:{})};
      const mesh=objectMesh(object);
      mesh.traverse(child=>{if(!child.material)return;child.material=child.material.clone();child.material.color.set('#efbd61');child.material.transparent=true;child.material.opacity=.48;child.material.depthWrite=false;});
      meshes.push(mesh);scene.add(mesh);
      if(object.type==='lamp'){if(!registerPreviewLampLight(object.id,object,mesh))throw new Error('Lamp preview light is unavailable.');lampIds.push(object.id);}
    }
  } catch(error){clearPreviewLampLights(lampIds);for(const mesh of meshes){scene.remove(mesh);disposeGroup(mesh);}addMessage('The agent preview could not be displayed: '+error.message,'error');return false;}
  const proposal=ruleAction?objects[0]:null;
  const card=addMessage(ruleAction
    ? 'The agent proposes: Button '+proposal.buttonId+' · Lamp '+proposal.rule.lampId+' · '+proposal.rule.durationSeconds+' seconds · rule '+(proposal.rule.enabled?'enabled':'disabled')+'. Apply this rule?'
    : 'The agent proposes '+objects.length+' shapes. Does the complete set look right?','system');
  const status=document.createElement('p');status.textContent=ruleAction
    ? 'Only the button rule is proposed; the lamp timer starts when a player uses the button. Nothing has changed yet.'
    : 'Amber shapes are local previews only; nothing has changed on the server.';card.append(status);
  const ownerId=typeof personalProjectOwnerId==='string'?personalProjectOwnerId:null,worldId=typeof personalProjectWorldId==='string'?personalProjectWorldId:null;
  const list=typeof personalProjects!=='undefined'?personalProjects:[],selectedId=typeof selectedPersonalProjectId==='string'?selectedPersonalProjectId:null;
  const project=!applyPayload?list.find(item=>item.id===selectedId&&item.status==='active'&&item.ownerId===ownerId&&item.worldId===worldId):null;
  let projectApplySelect=null;
  if(project){
    status.textContent='Amber shapes are local previews only. Choose an unlinked Apply or the project criterion this complete group will satisfy.';
    const label=document.createElement('label');label.textContent='Choose how to apply this complete group';
    projectApplySelect=document.createElement('select');projectApplySelect.setAttribute('aria-label','Apply target for the complete group');
    const choose=document.createElement('option');choose.value='';choose.textContent='Choose an Apply target';projectApplySelect.append(choose);
    const legacy=document.createElement('option');legacy.value='legacy';legacy.textContent='Apply without linking to a project';projectApplySelect.append(legacy);
    for(const [index,criterion] of project.criteria.entries()){const option=document.createElement('option');option.value='criterion:'+index;option.textContent='Criterion '+(index+1)+': '+criterion;projectApplySelect.append(option);}
    projectApplySelect.addEventListener('change',updateAgentBuildPreviewControls);
    card.append(label);card.append(projectApplySelect);
  }
  const applyButton=document.createElement('button');applyButton.type='button';applyButton.textContent=ruleAction?'Apply proposed lamp rule':'Approve and Apply';
  const cancelButton=document.createElement('button');cancelButton.type='button';cancelButton.textContent='Cancel';
  card.append(applyButton);card.append(cancelButton);
  const preview={previewId:value.previewId,threadId,meshes,lampIds,card,status,applyButton,cancelButton,applyPayload,projectId:project?.id||null,projectApplySelect,objects,attempted:false};agentBuildPreview=preview;
  if(project&&objects.length===1&&objects[0].objectType==='lamp'){
    Object.assign(preview,{ownerId,worldId,generation:worldConnectionGeneration,catalogVersion:worldState.catalogVersion});
    const save=preview.saveButton=document.createElement('button');
    save.type='button';save.dataset.action='save-lamp-step';save.textContent='Save lamp step without building';save.hidden=true;
    save.addEventListener('click',()=>saveLampStep(preview));card.append(save);
  }
  updateWorldLighting();
  cancelButton.addEventListener('click',async()=>{
    if(agentBuildPreview!==preview||preview.attempted)return;
    cancelButton.disabled=true;applyButton.disabled=true;
    if(preview.applyPayload){clearAgentBuildPreview('Canceled. No shared-world changes were made.');return;}
    try { await bridge.decideBuildPreview(preview.previewId,'cancel',preview.threadId);clearAgentBuildPreview('Canceled. No shared-world changes were made.'); }
    catch(error){status.textContent='Could not confirm cancellation: '+error.message;}
  });
  applyButton.addEventListener('click',async()=>{
    if(agentBuildPreview!==preview||preview.attempted||busy||!connected||settings.threadId!==preview.threadId)return;
    if(preview.projectApplySelect&&preview.projectApplySelect.value!==''&&preview.projectApplySelect.value!=='legacy'){
      const criterionIndex=Number(preview.projectApplySelect.value.slice('criterion:'.length));
      if(!preview.projectApplySelect.value.startsWith('criterion:')||!Number.isSafeInteger(criterionIndex)||criterionIndex<0)return;
      preview.attempted=true;updateAgentBuildPreviewControls();await applyPersonalProjectBuildPreview(preview,criterionIndex);return;
    }
    if(preview.projectApplySelect&&preview.projectApplySelect.value!=='legacy')return;
    if(typeof readPendingPersonalProjectApply==='function'&&readPendingPersonalProjectApply()){preview.status.textContent='A previous project Apply is unresolved. Reconcile it before applying another group.';updateAgentBuildPreviewControls();return;}
    preview.attempted=true;updateAgentBuildPreviewControls();
    if(preview.applyPayload){
      const generation=settingsGeneration;
      status.textContent='Applying the exact server preview once…';
      try {
        const result=await request('/action','POST',preview.applyPayload);
        if(generation!==settingsGeneration||agentBuildPreview!==preview)return;
        if(!Number.isSafeInteger(result?.revision)||result.revision<latestStateRevision||typeof result.object?.id!=='string'||!result.object.id||result.object.type!==preview.applyPayload.capabilityId)throw new Error('The server did not confirm this exact action.');
        clearAgentBuildPreview('Server confirmed 1 object · revision '+result.revision+'.');void poll();
      } catch(error) {
        if(generation!==settingsGeneration||agentBuildPreview!==preview)return;
        status.textContent='Apply outcome is unknown or conflicted. No retry was sent; inspect the shared world before another proposal.';
        addMessage(error.message,'error');
      }
      return;
    }
    ordinaryTurn=true;busy=true;startActivity();updateChatControls();
    addMessage('You approved the complete agent preview. Asking the agent to apply this exact set.','user');
    try { await bridge.decideBuildPreview(preview.previewId,'apply',preview.threadId);status.textContent='Approval sent. Waiting for the agent and server to confirm the result.'; }
    catch(error){status.textContent='Apply outcome is unknown. Check the Codex chat and shared world before taking further action.';addMessage(error.message,'error');ordinaryTurn=false;busy=false;updateChatControls();updateAgentBuildPreviewControls();}
  });
  updateAgentBuildPreviewControls();
  return true;
}
function buildDesign() {
  const presets = {
    block: { type: 'block', size: { x: 2, y: 2, z: 2 } },
    wall: { type: 'block', size: { x: 8, y: 4, z: 1 } },
    floor: { type: 'block', size: { x: 8, y: .5, z: 8 } },
    column: { type: 'block', size: { x: 1, y: 4, z: 1 } },
    bridge: { type: 'bridge', size: { x: 10, y: 1, z: 3 } },
    port: { type: 'port', size: { x: 12, y: 1, z: 8 } },
    door: { type: 'door', size: { x: 1, y: 3, z: .25 } },
    gate: { type: 'gate', size: { x: 4, y: 2, z: .5 } },
    button: { type: 'button', size: { x: .5, y: .5, z: .25 } },
    lamp: { type: 'lamp', size: { x: .5, y: 2, z: .5 } },
    stairs: { type: 'stairs', size: SHAPE_DEFAULT_SIZES.stairs },
    ramp: { type: 'ramp', size: SHAPE_DEFAULT_SIZES.ramp },
    sign: { type: 'sign', size: { x: 3, y: 2, z: .5 } },
    beacon: { type: 'beacon', size: { x: 1, y: 4, z: 1 } },
  };
  const preset = presets[selectedPreset] ?? presets.block;
  const directional = preset.type === 'stairs' || preset.type === 'ramp';
  return {
    type: 'build', objectType: preset.type, ...(directional ? { direction: $('build-direction').value } : {}),
    position: { x: Number($('build-x').value), y: preset.size.y / 2, z: Number($('build-z').value) },
    size: { ...preset.size }, color: '#c8a570',
    ...(preset.type==='sign'?{text:$('build-sign-text').value}:{}),...(preset.type==='beacon'?{name:$('build-beacon-name').value}:{}),
  };
}
function updateBuildProjectTarget(){
  const draft=typeof buildPreview==='undefined'?null:buildPreview,select=$('build-project-criterion'),target=$('build-project-target'),previous=select.value;
  select.replaceChildren();
  const ordinary=document.createElement('option');ordinary.value='';ordinary.textContent='Ordinary build (not linked)';select.append(ordinary);
  const ownerId=typeof personalProjectOwnerId==='string'?personalProjectOwnerId:null,worldId=typeof personalProjectWorldId==='string'?personalProjectWorldId:null;
  const selectedId=typeof selectedPersonalProjectId==='string'?selectedPersonalProjectId:null,projects=typeof personalProjects==='undefined'?[]:personalProjects;
  const project=projects.find(item=>item.id===selectedId&&item.id===draft?.projectId&&item.status==='active'&&item.ownerId===ownerId&&item.worldId===worldId&&
    draft.ownerId===ownerId&&draft.worldId===worldId&&draft.generation===worldConnectionGeneration);
  const pending=ownerId&&worldId&&typeof readPendingPersonalProjectApply==='function'?readPendingPersonalProjectApply(ownerId,worldId):null;
  if(project&&!pending)for(const [index,criterion] of project.criteria.entries()){
    const option=document.createElement('option');option.value='criterion:'+index;option.textContent='Criterion '+(index+1)+': '+criterion;select.append(option);
  }
  if(Array.from(select.children).some(option=>option.value===previous))select.value=previous;
  const isEditing=typeof editing==='boolean'&&editing,blocked=Boolean(pending);
  target.hidden=!draft;select.disabled=!draft||draft.attempted||isEditing||blocked;
  $('build-apply').disabled=!draft||draft.attempted||isEditing||blocked;
  $('build-cancel').disabled=!draft||isEditing;
  const save=$('build-save-step');
  save.hidden=!project||draft.command.objectType!=='lamp'||!select.value;
  save.disabled=save.hidden||select.disabled||!canSaveLampStep(draft);
  $('build-apply').textContent=select.value?'Apply to selected criterion':'Apply to world';
}
function buildGhost(design,id) {
  const object = { id, type: design.objectType, position: design.position, size: design.size, color: design.color, direction: design.direction, text: design.text, name: design.name, ...(design.objectType==='lamp'?{on:true,intensity:2,range:8}:{}) };
  const mesh = objectMesh(object);
  mesh.traverse(child => {
    if (!child.material) return;
    child.material = child.material.clone(); child.material.color.set('#f3c969'); child.material.transparent = true; child.material.opacity = .42; child.material.depthWrite = false;
  });
  scene.add(mesh);
  const lampId=object.type==='lamp'&&registerPreviewLampLight(object.id,object,mesh)?object.id:null;
  return {mesh,lampId};
}
function previewSelectedBuild() {
  if (editing) return;
  clearBuildPreview();
  if (!scene) { feedback('The 3D scene is not ready; the shared world was not changed.', true); return; }
  const design=buildDesign(),{mesh,lampId}=buildGhost(design,'build-preview');
  const ownerId=typeof personalProjectOwnerId==='string'?personalProjectOwnerId:null,worldId=typeof personalProjectWorldId==='string'?personalProjectWorldId:null;
  const selectedId=typeof selectedPersonalProjectId==='string'?selectedPersonalProjectId:null,projects=typeof personalProjects==='undefined'?[]:personalProjects;
  const project=projects.find(item=>item.id===selectedId&&item.status==='active'&&item.ownerId===ownerId&&item.worldId===worldId);
  buildPreview={manual:true,catalogVersion:typeof worldState==="undefined"?null:worldState.catalogVersion,command:design,mesh,lampId,ownerId,worldId,generation:worldConnectionGeneration,projectId:project?.id||null,attempted:false};
  updateWorldLighting();updateBuildProjectTarget();
  $('build-preview-actions').hidden = false; $('build-preview-status').hidden = false;
  const pending=ownerId&&worldId&&typeof readPendingPersonalProjectApply==='function'?readPendingPersonalProjectApply(ownerId,worldId):null;
  $('build-preview-status').textContent=pending?'A previous project Apply is unresolved. Resume or reconcile it before another build.':
    project?'Local preview only. Choose a project criterion to link this build, or apply it as an ordinary build.':
    'Local preview only. Select an active project before previewing to link this build, or apply it as an ordinary build.';
  feedback('Preview only — the shared world has not changed.');
}
async function applyBuildPreview() {
  const draft=buildPreview;
  if(!draft||draft.attempted||editing)return;
  if(typeof readPendingPersonalProjectApply==='function'&&readPendingPersonalProjectApply()){
    $('build-preview-status').textContent='A previous project Apply is unresolved. Resume or reconcile it before another build.';
    return;
  }
  const target=$('build-project-criterion').value;
  if(target&&!/^criterion:\d+$/.test(target)){
    $('build-preview-status').textContent='Select a valid project criterion or keep the ordinary build option.';
    return;
  }
  draft.attempted=true;editing=true;updateBuildProjectTarget();
  if(target){
    try{await applyPersonalProjectBuildPreview(draft,Number(target.slice('criterion:'.length)));}
    finally{editing=false;if(buildPreview===draft)updateBuildProjectTarget();}
    return;
  }
  const generation=settingsGeneration;
  try{
    const result=await command(draft.command);
    if(generation!==settingsGeneration)return;
    if(!result.object)throw new Error('The server did not confirm the new shape.');
    clearBuildPreview();feedback('Shape added to the shared world.');
  }catch(error){
    if(generation!==settingsGeneration)return;
    $('build-preview-status').textContent=error.message+' No automatic retry was sent; check the shared world before submitting again.';
    feedback(error.message,true);
  }finally{
    editing=false;
    if(buildPreview)updateBuildProjectTarget();
  }
}
function pointerRay(event) {
  const rect = renderer.domElement.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const pointer = new THREE.Vector2((event.clientX - rect.left) / rect.width * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
  const ray = new THREE.Raycaster(); ray.setFromCamera(pointer, camera); return ray;
}
function objectIdForHit(object) {
  while (object && !object.userData.worldId) object = object.parent;
  return object?.userData.worldId ?? null;
}
function canEditObject(object) {
  return Boolean(object && (role === 'admin' || (role === 'builder' && object.ownerId === meId)));
}
function placementHit(event, draft) {
  const ray = pointerRay(event); if (!ray) return null;
  const origin = draft.object.position;
  if (['x', 'y', 'z'].includes(draft.plane)) {
    const axis = draft.plane === 'x' ? new THREE.Vector3(1, 0, 0) : draft.plane === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
    const offset = ray.ray.origin.clone().sub(new THREE.Vector3(origin.x, origin.y, origin.z));
    const dot = axis.dot(ray.ray.direction), denominator = 1 - dot * dot;
    if (denominator < 1e-6) return null;
    const distance = (axis.dot(offset) - dot * ray.ray.direction.dot(offset)) / denominator;
    if (dot * distance - ray.ray.direction.dot(offset) < 0) return null;
    const point = new THREE.Vector3(origin.x, origin.y, origin.z).addScaledVector(axis, distance);
    return { point, surface: null };
  }
  const plane = draft.plane === 'xy'
    ? new THREE.Plane(new THREE.Vector3(0, 0, 1), -origin.z)
    : draft.plane === 'yz'
      ? new THREE.Plane(new THREE.Vector3(1, 0, 0), -origin.x)
      : new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const point = ray.ray.intersectPlane(plane, new THREE.Vector3());
  const target = point ? { point, surface: null } : null;
  if (!target || draft.plane !== 'xz') return target;
  const moving = new Set((draft.objects ?? []).map(object => object.id));
  const surfaces = [...meshes.entries()].filter(([id]) => id !== draft.objectId && !moving.has(id)).map(([, mesh]) => mesh);
  for (const hit of ray.intersectObjects(surfaces, true)) {
    const id = objectIdForHit(hit.object), surface = objectData.get(id);
    if (!surface?.supportsPlayer || !hit.object.userData.placementSurface) continue;
    const normal = hit.face?.normal?.clone().transformDirection(hit.object.matrixWorld);
    if (normal?.y > .5) return { point: hit.point, surface };
  }
  return target;
}
function clearMovePreview() {
  for (const draft of [dragCandidate, movePreview]) {
    const ghosts = draft?.ghosts ? [...draft.ghosts.values()] : draft?.ghost ? [draft.ghost] : [];
    for (const ghost of ghosts) { scene?.remove(ghost); disposeGroup(ghost); }
  }
  dragCandidate = null; movePreview = null;
  if (controls) controls.enabled = !boxSelectMode;
  $('move-preview-status').hidden = true; $('move-preview-status').textContent = '';
  $('move-cancel').hidden = true; $('group-move-apply').disabled = true;
  $('move-plane').disabled = false;
}
function cancelMovePreview() {
  const draft = movePreview ?? dragCandidate, id = draft?.objectId;
  clearMovePreview();
  if (id && selectedIds.size === 1 && id === selectedId) fillInspector(objectData.get(id));
  $('group-move-status').textContent = 'Move preview cancelled; the shared world was not changed.';
}
function setMovePreviewPosition(draft, target) {
  const step = $('move-snap-enabled').checked ? Number($('move-grid-step').value) : 0;
  if ($('move-snap-enabled').checked && (!Number.isFinite(step) || step < .25 || step > 10)) {
    $('move-preview-status').textContent = 'Grid step must be between 0.25 and 10.';
    return;
  }
  const anchor = placementPosition(target.point, draft.object, target.surface, step, draft.plane);
  const delta = { x:anchor.x-draft.object.position.x, y:anchor.y-draft.object.position.y, z:anchor.z-draft.object.position.z };
  const objects = draft.objects?.length ? draft.objects : [draft.object];
  draft.target = { point: { x: target.point.x, y: target.point.y, z: target.point.z }, surfaceId: target.surface?.id ?? null };
  draft.previewPosition = anchor; draft.manualPosition = false;
  draft.changes = objects.map(object => ({
    id:object.id,
    expectedPosition:structuredClone(object.position),
    position:{x:object.position.x+delta.x,y:object.position.y+delta.y,z:object.position.z+delta.z},
  }));
  for (const change of draft.changes) {
    const ghost = draft.ghosts?.get(change.id) ?? draft.ghost;
    ghost.position.set(change.position.x,change.position.y,change.position.z);
  }
  if (objects.length === 1) {
    for (const axis of ['x', 'y', 'z']) $('edit-position-' + axis).value = String(anchor[axis]);
    inspectorDirty = true;
    $('move-preview-status').hidden = false;
    $('move-preview-status').textContent = 'Local preview only. Apply changes to move the shared object; Cancel or Escape discards it.';
    $('edit-message').textContent = 'Preview only — nothing has been sent to the world server.';
  } else {
    $('group-move-status').textContent = 'Local preview for ' + objects.length + ' objects. Apply once to move the group; Cancel or Escape discards it.';
    $('group-move-apply').disabled = false;
  }
  $('move-cancel').hidden = false;
  $('move-preview-status').hidden = false;
  if (objects.length > 1) $('move-preview-status').textContent = 'Preview only — nothing has been sent to the world server.';
}
function refreshMovePreview() {
  const draft = movePreview ?? (dragCandidate?.started ? dragCandidate : null);
  if (!draft?.target || draft.manualPosition) return;
  try {
    const surface = draft.target.surfaceId ? objectData.get(draft.target.surfaceId) : null;
    setMovePreviewPosition(draft, { point: draft.target.point, surface });
  } catch (error) { $('move-preview-status').textContent = error.message; }
}
function setBoxSelectionMode(enabled) {
  boxSelectMode = enabled;
  const button = $('box-select-toggle');
  button.setAttribute('aria-pressed', String(enabled));
  button.textContent = enabled ? 'Exit box selection' : 'Box select';
  if (controls) controls.enabled = !enabled && !dragCandidate && !movePreview;
}
function updateSelectionRectangle(start, end) {
  const rectangle = $('selection-rectangle');
  rectangle.hidden = false;
  rectangle.style.left = Math.min(start.x,end.x) + 'px'; rectangle.style.top = Math.min(start.y,end.y) + 'px';
  rectangle.style.width = Math.abs(end.x-start.x) + 'px'; rectangle.style.height = Math.abs(end.y-start.y) + 'px';
}
function cancelBoxSelection() {
  boxCandidate = null; $('selection-rectangle').hidden = true;
  if (controls) controls.enabled = !boxSelectMode && !dragCandidate && !movePreview;
}
function beginObjectDrag(event) {
  renderer.domElement.dataset.startX = event.clientX; renderer.domElement.dataset.startY = event.clientY;
  if (event.button !== 0 || movePreview || editing || inspectorDirty) return;
  if (boxSelectMode) {
    boxCandidate = { pointerId:event.pointerId, start:{x:event.clientX,y:event.clientY}, end:{x:event.clientX,y:event.clientY} };
    controls.enabled = false; renderer.domElement.setPointerCapture(event.pointerId);
    updateSelectionRectangle(boxCandidate.start,boxCandidate.end); return;
  }
  const ray = pointerRay(event), hit = ray?.intersectObjects([...meshes.values()], true)[0];
  const objectId = hit ? objectIdForHit(hit.object) : null;
  if (!canEditObject(objectData.get(objectId))) return;
  controls.enabled = false;
  dragCandidate = { pointerId:event.pointerId, startX:event.clientX, startY:event.clientY, objectId, plane:$('move-plane').value, started:false, ghost:null, ghosts:null, objects:null };
  renderer.domElement.setPointerCapture(event.pointerId); $('move-plane').disabled = true;
}
function updateObjectDrag(event) {
  if (boxCandidate?.pointerId === event.pointerId) {
    boxCandidate.end = {x:event.clientX,y:event.clientY}; updateSelectionRectangle(boxCandidate.start,boxCandidate.end); return;
  }
  const draft = dragCandidate;
  if (!draft || draft.pointerId !== event.pointerId || (!draft.started && Math.hypot(event.clientX-draft.startX,event.clientY-draft.startY) <= 5)) return;
  const object = objectData.get(draft.objectId);
  if (!canEditObject(object) || editing || (!draft.started && selectedId === draft.objectId && inspectorDirty)) {
    const permissionLost = !canEditObject(object); clearMovePreview();
    if (permissionLost) $('group-move-status').textContent = 'Your permission to edit this shape changed; the local move preview was discarded.';
    return;
  }
  if (!draft.started) {
    if (!selectedIds.has(draft.objectId) && !selectObject(draft.objectId)) { clearMovePreview(); return; }
    const ids = selectedIds.has(draft.objectId) ? [...selectedIds] : [draft.objectId];
    const members = ids.map(id => objectData.get(id));
    if (members.some(member => !canEditObject(member))) {
      $('group-move-status').textContent = 'This group contains read-only shapes. Remove them from the selection before moving the group.';
      clearMovePreview(); return;
    }
    if (ids.length > 1 && ids.length > MAX_GROUP_SELECTION) { $('group-move-status').textContent = 'A group can contain at most ' + MAX_GROUP_SELECTION + ' shapes.'; clearMovePreview(); return; }
    draft.objects = members.map(member => structuredClone(member)); draft.object = draft.objects.find(member => member.id === draft.objectId);
    draft.ghosts = new Map();
    for (const member of draft.objects) {
      const ghost = objectMesh(member);
      ghost.traverse(child => {
        if (!child.material) return;
        child.material = child.material.clone(); child.material.color.set('#f3c969'); child.material.transparent = true; child.material.opacity = .42; child.material.depthWrite = false;
      });
      draft.ghosts.set(member.id,ghost); scene.add(ghost);
    }
    draft.ghost = draft.ghosts.get(draft.objectId); draft.started = true;
    $('move-preview-status').hidden = false; $('move-preview-status').textContent = 'Drag preview — the shared world has not changed.';
    $('move-cancel').hidden = false;
  }
  const target = placementHit(event,draft);
  if (target) setMovePreviewPosition(draft,target);
}
function finishObjectDrag(event) {
  if (boxCandidate?.pointerId === event.pointerId) {
    const box = boxCandidate; cancelBoxSelection();
    selectObjectsInBox(box.start,box.end,event.ctrlKey||event.metaKey); return;
  }
  const draft = dragCandidate;
  if (draft && draft.pointerId === event.pointerId) {
    dragCandidate = null; controls.enabled = !boxSelectMode;
    if (draft.started && draft.previewPosition) {
      movePreview = draft;
      if (draft.objects.length > 1) $('group-move-apply').disabled = false;
    } else clearMovePreview();
  }
  if (Math.hypot(event.clientX-Number(renderer.domElement.dataset.startX),event.clientY-Number(renderer.domElement.dataset.startY)) > 5) return;
  const ray = pointerRay(event), hit = ray?.intersectObjects([...meshes.values()],true)[0], id = hit ? objectIdForHit(hit.object) : null;
  if (event.ctrlKey||event.metaKey) selectObject(id,false,true);
  else selectObject(id);
}
function disposeGroup(group) { group.traverse(child => { child.geometry?.dispose(); if (child.material?.map) child.material.map.dispose(); if (child.material) child.material.dispose(); }); }
function clearButtonLampRulePreview(message='') {
  buttonRulePreview=null;
  $('edit-button-rule-preview').hidden=false;
  $('edit-button-rule-apply').hidden=true;
  $('edit-button-rule-cancel').hidden=true;
  $('edit-button-rule-preview-status').textContent=message;
}
function sameButtonLampRule(left,right) {
  if (!left || !right) return !left&&!right;
  return left.lampId===right.lampId&&left.durationSeconds===right.durationSeconds&&left.enabled===right.enabled;
}
function buttonLampRulePreviewCurrent(state,preview=buttonRulePreview) {
  if (!preview||preview.settingsGeneration!==settingsGeneration||preview.worldConnectionGeneration!==worldConnectionGeneration||
      preview.worldId!==state?.worldId||preview.actorId!==meId||preview.role!==role||selectedId!==preview.buttonId||selectedIds.size!==1) return false;
  const button=objectData.get(preview.buttonId),lamp=objectData.get(preview.lampId);
  return Boolean(button&&button.type==='button'&&button.targetId==null&&button.version===preview.buttonVersion&&
    sameButtonLampRule(button.rule??null,preview.expectedRule)&&lamp&&lamp.type==='lamp'&&lamp.version===preview.lampVersion);
}
function buttonLampRuleStatus(button) {
  if (!button.rule) return 'No lamp timer configured.';
  if (!button.rule.enabled) return 'Lamp timer stopped.';
  if (button.lastRun?.status==='running') return 'Lamp timer running.';
  if (button.lastRun?.status==='completed') return 'Last lamp timer completed.';
  if (button.lastRun?.status==='stale') return 'Last run ended because the lamp changed or is unavailable.';
  if (button.lastRun?.status==='stopped') return 'Last lamp timer stopped; the rule is ready.';
  return 'Lamp timer ready.';
}
function fillInspector(object) {
  inspectorBase = object ? structuredClone(object) : null; inspectorDirty = false;
  $('edit-form').hidden = !object;
  if (!object) return;
  for (const field of ['position', 'size']) for (const axis of ['x', 'y', 'z']) $(`edit-${field}-${axis}`).value = object[field][axis];
  $('edit-color').value = object.color;
  $('edit-sign-row').hidden=object.type!=='sign';$('edit-sign-text').disabled=object.type!=='sign';$('edit-sign-text').required=object.type==='sign';$('edit-sign-text').value=object.type==='sign'?object.text:'';
  $('edit-beacon-row').hidden=object.type!=='beacon';$('edit-beacon-name').disabled=object.type!=='beacon';$('edit-beacon-name').required=object.type==='beacon';$('edit-beacon-name').value=object.type==='beacon'?object.name:'';
  const lamp=object.type==='lamp';
  $('edit-lamp-row').hidden=!lamp;$('edit-lamp-intensity').disabled=!lamp;$('edit-lamp-range').disabled=!lamp;$('edit-lamp-intensity').value=lamp?object.intensity:'';$('edit-lamp-range').value=lamp?object.range:'';
  const interactive=['door','gate','button','lamp'].includes(object.type), doorway=['door','gate'].includes(object.type), button=object.type==='button';
  const canEdit=role==='admin'||(role==='builder'&&object.ownerId===meId),canManageInteraction=interactive&&(role==='admin'||object.ownerId===meId),canUse=item=>role==='admin'||item.ownerId===meId||item.usePolicy==='all_players';
  $('edit-use-policy').value=interactive?object.usePolicy:'owner_admin';
  $('edit-interaction-row').hidden=!interactive;$('edit-button-row').hidden=!button;$('edit-target-state-row').hidden=!button;
  const ruleRow=button&&(object.targetId==null||object.rule);$('edit-button-legacy-row').hidden=!button||Boolean(object.rule);$('edit-button-rule-row').hidden=!ruleRow;
  $('edit-physics-options').hidden=interactive;
  $('edit-interaction-fields').hidden=!interactive;$('edit-interaction-fields').disabled=editing||!canManageInteraction;
  $('edit-interaction-apply').hidden=!interactive;$('edit-apply').hidden=interactive;
  $('edit-reset').disabled=editing||(!canEdit&&!canManageInteraction);
  const targetSelect=$('edit-target-id'),targets=(typeof worldState==='undefined'?[]:worldState.objects||[]).filter(item=>['door','gate'].includes(item.type));
  targetSelect.replaceChildren();
  const none=document.createElement('option');none.value='';none.textContent='No target';targetSelect.append(none);
  for(const target of targets){const option=document.createElement('option');option.value=target.id;option.textContent=target.type+' '+target.id;targetSelect.append(option);}
  if(button&&object.targetId&&!targets.some(target=>target.id===object.targetId)){const option=document.createElement('option');option.value=object.targetId;option.textContent='Missing target · '+object.targetId;targetSelect.append(option);}
  targetSelect.value=button?(object.targetId??''):'';
  $('edit-target-state').value=button?object.targetState:'open';
  const lamps=(typeof worldState==='undefined'?[]:worldState.objects||[]).filter(item=>item.type==='lamp'),lampSelect=$('edit-button-rule-lamp');
  lampSelect.replaceChildren();const noLamp=document.createElement('option');noLamp.value='';noLamp.textContent='Choose a lamp';lampSelect.append(noLamp);
  for(const lamp of lamps){const option=document.createElement('option');option.value=lamp.id;option.textContent='Lamp '+lamp.id;lampSelect.append(option);}
  const rule=button?object.rule??null:null,ruleLamp=rule&&lamps.find(item=>item.id===rule.lampId);
  if(rule&&!ruleLamp){const option=document.createElement('option');option.value=rule.lampId;option.textContent='Unavailable lamp';lampSelect.append(option);}
  const previewForObject=buttonRulePreview?.buttonId===object.id;
  if(!previewForObject){lampSelect.value=rule&&ruleLamp?rule.lampId:'';$('edit-button-rule-duration').value=rule?rule.durationSeconds:'';}
  $('edit-button-rule-status').textContent=button?buttonLampRuleStatus(object):'';
  $('edit-button-rule-preview').hidden=!ruleRow||previewForObject;
  $('edit-button-rule-apply').hidden=!ruleRow||!previewForObject;
  $('edit-button-rule-cancel').hidden=!ruleRow||!previewForObject;
  $('edit-stop-button-rule').hidden=!button||!rule;
  $('edit-button-rule-preview').disabled=editing||!canManageInteraction;
  $('edit-button-rule-apply').disabled=editing||!canManageInteraction;
  $('edit-button-rule-cancel').disabled=editing||!canManageInteraction;
  $('edit-blocks-movement').checked = object.blocksMovement;
  $('edit-supports-player').checked = object.supportsPlayer;
  $('edit-fields').disabled = editing || !canEdit;
  $('interactive-actions').hidden=!interactive;
  $('edit-open').hidden=!doorway;$('edit-close').hidden=!doorway;$('edit-use-button').hidden=!button;$('edit-lamp-on').hidden=!lamp;$('edit-lamp-off').hidden=!lamp;
  $('edit-open').disabled=editing||!canUse(object);$('edit-close').disabled=editing||!canUse(object);$('edit-lamp-on').disabled=editing||!canUse(object)||object.on;$('edit-lamp-off').disabled=editing||!canUse(object)||!object.on;
  const target=button?(object.rule?lamps.find(item=>item.id===object.rule.lampId):targets.find(item=>item.id===object.targetId)):null;
  $('edit-use-button').disabled=editing||!canUse(object)||!target||!canUse(target)||(Boolean(object.rule)&&!object.rule.enabled);
  $('edit-stop-button-rule').disabled=editing||!canManageInteraction||!rule?.enabled;
  $('edit-message').textContent = !canEdit ? (canManageInteraction ? 'Geometry is read-only; you can manage interaction access.' : 'Read-only: you do not have permission to edit this object.') : 'Changes are checked by the world server.';
}
function updateMovePreviewFromInspector() {
  const draft = movePreview;
  if (!draft?.ghost) return;
  const values = ['x', 'y', 'z'].map(axis => $('edit-position-' + axis).value);
  if (values.some(value => value === '' || !Number.isFinite(Number(value)))) {
    $('move-preview-status').textContent = 'Enter a finite position for each axis.';
    return;
  }
  const position = Object.fromEntries(['x', 'y', 'z'].map((axis, index) => [axis, Number(values[index])]));
  draft.previewPosition = position; draft.manualPosition = true;
  draft.ghost.position.set(position.x, position.y, position.z);
  $('move-preview-status').textContent = 'Manual position preview. Apply changes to update the shared world.';
}
function pendingRemovalKey(id,generation=worldConnectionGeneration){return String(generation)+'\u0000'+String(id);}
function updateRemoveButton(){
  const selected=[...selectedIds].map(id=>objectData.get(id)).filter(Boolean);
  $('remove').disabled=selected.length!==1||!canEditObject(selected[0])||pendingRemovals.has(pendingRemovalKey(selected[0].id));
}
function confirmPendingRemovals(state,generation,sequence){
  if(generation!==worldConnectionGeneration||!Number.isSafeInteger(sequence)||!Number.isSafeInteger(state?.revision)||!Array.isArray(state.objects))return;
  for(const [key,pending] of pendingRemovals){
    if(pending.generation!==generation||sequence<=pending.afterReadSequence||state.revision<pending.beforeRevision||pending.status==='posting')continue;
    pending.movementVersion=null;
    const absent=!state.objects.some(object=>object.id===pending.id);
    if(pending.status==='refused')pendingRemovals.delete(key);
    else if(absent&&pending.status==='accepted'&&state.revision>=pending.revision){
      pendingRemovals.delete(key);
      feedback('Shape removed.');
    }else if(absent&&pending.status==='unknown'&&state.revision>pending.beforeRevision)pendingRemovals.delete(key);
  }
  updateRemoveButton();
}
function selectObject(id, fromPoll = false, additive = false) {
  if (fromPoll) return applySelection([...selectedIds],null,true);
  if (additive && !id) return true;
  const next = new Set(selectedIds); let primary = id;
  if (additive) {
    if (next.has(id)) { next.delete(id); primary = selectedId === id ? [...next].at(-1) ?? null : selectedId; }
    else if (next.size < MAX_GROUP_SELECTION) next.add(id);
    else { $('group-move-status').textContent = 'Selection is limited to ' + MAX_GROUP_SELECTION + ' shapes.'; return false; }
  } else if (id && next.has(id)) {
    if (next.size === 1) return true;
    next.clear(); next.add(id);
  } else { next.clear(); if (id) next.add(id); }
  return applySelection(next,primary);
}
function selectObjectsInBox(start,end,additive=false) {
  const rect = renderer.domElement.getBoundingClientRect(), left = Math.min(start.x,end.x), right = Math.max(start.x,end.x);
  const top = Math.min(start.y,end.y), bottom = Math.max(start.y,end.y), ids = [];
  camera.updateMatrixWorld?.();
  for (const object of objectData.values()) {
    const point = new THREE.Vector3(object.position.x,object.position.y,object.position.z).project(camera);
    if (point.z < -1 || point.z > 1) continue;
    const x = rect.left + (point.x+1)*rect.width/2, y = rect.top + (1-point.y)*rect.height/2;
    if (x >= left && x <= right && y >= top && y <= bottom) ids.push(object.id);
  }
  const next = new Set(additive ? selectedIds : []); let skipped = false;
  for (const id of ids) {
    if (next.has(id)) continue;
    if (next.size === MAX_GROUP_SELECTION) { skipped = true; break; }
    next.add(id);
  }
  applySelection(next,[...next].at(-1));
  if (skipped) $('group-move-status').textContent = 'Selection is limited to ' + MAX_GROUP_SELECTION + ' shapes; extra shapes were skipped.';
}
function refreshSelectionVisuals() {
  for (const box of selectionBoxes.values()) { scene.remove(box); box.geometry.dispose(); box.material.dispose(); }
  selectionBoxes.clear();
  for (const id of selectedIds) {
    const mesh = meshes.get(id), object = objectData.get(id); if (!mesh) continue;
    const editable = role === 'admin' || (role === 'builder' && object?.ownerId === meId);
    const box = new THREE.BoxHelper(mesh,editable?'#ffe5a1':'#aab7bd');
    selectionBoxes.set(id,box); scene.add(box);
  }
}
function previewObjectIds(draft) { return draft?.objects?.map(object => object.id) ?? (draft?.objectId ? [draft.objectId] : []); }
function applySelection(ids, primary = null, fromPoll = false) {
  const next = new Set([...ids].filter(id => objectData.has(id)).slice(0,MAX_GROUP_SELECTION));
  const old = [...selectedIds], changed = old.length !== next.size || old.some(id => !next.has(id));
  if (!changed && !fromPoll) return true;
  if (!fromPoll && inspectorDirty && !window.confirm('Discard unapplied changes to this shape?')) return false;
  const draft = movePreview ?? dragCandidate;
  if ((fromPoll && previewObjectIds(draft).some(id => !next.has(id))) || (!fromPoll && changed && (movePreview || dragCandidate?.started))) clearMovePreview();
  selectedIds.clear(); for (const id of next) selectedIds.add(id);
  const previousPrimary = selectedId;
  selectedId = next.has(primary) ? primary : next.has(previousPrimary) ? previousPrimary : [...next].at(-1) ?? null;
  if(changed&&typeof discardOpenCodeCopy==='function')discardOpenCodeCopy();
  if(changed&&typeof clearPersonalBlueprintPreview==='function')clearPersonalBlueprintPreview('Preview cleared because the selection changed. No world change was sent.');
  if (buttonRulePreview && (next.size!==1||selectedId!==buttonRulePreview.buttonId)) clearButtonLampRulePreview('Local timer preview discarded because the selection changed.');
  refreshSelectionVisuals();
  const selected = [...selectedIds].map(id => objectData.get(id)), readOnly = selected.filter(object => !canEditObject(object)).length;
  $('selection-label').textContent = selected.length === 0 ? 'No shape selected'
    : selected.length === 1 ? selected[0].type + ' · ' + selected[0].id.slice(0,12) + (readOnly ? ' · Read only' : '')
    : selected.length + ' shapes selected · ' + readOnly + ' read-only';
  $('move-options').hidden = !selected.length;
  $('group-controls').hidden = selected.length < 2;
  $('edit-form').hidden = selected.length !== 1;
  updateRemoveButton();
  if (selected.length === 1) {
    const object = selected[0];
    if (previousPrimary !== selectedId || !inspectorDirty || !object) fillInspector(object);
    else if (JSON.stringify(object) !== JSON.stringify(inspectorBase)) $('edit-message').textContent = 'This shape changed on the server. Your unapplied values are preserved; Reset reloads the current shape.';
  } else {
    inspectorBase = null; inspectorDirty = false; $('edit-fields').disabled = true; $('edit-interaction-fields').disabled = true;
    if (selected.length > 1) $('group-move-status').textContent = readOnly
      ? readOnly + ' read-only shape(s) selected. Remove them before moving this group.'
      : 'Drag any selected shape to preview one shared group move.';
  }
  $('group-move-apply').disabled = true;
  return true;
}
function renderWorld(state, movementVersion = localMovementVersion) {
  if (state.revision < latestStateRevision) return;
  latestStateRevision = state.revision; worldState = state; worldRevision = state.revision;
  if(typeof syncOpenCodeProject==='function')syncOpenCodeProject();
  const firstState = meId !== state.me.id, savedPlayer = state.players.find(p => p.id === state.me.id);
  if (savedPlayer && movementVersion === localMovementVersion && !moveRunning && (firstState || positionKey(playerPosition) === lastPosition)) { playerPosition = { ...savedPlayer.position }; playerVelocityY = savedPlayer.velocityY ?? 0; lastPosition = positionKey(savedPlayer.position); }
  const accessChanged = meId !== state.me.id || role !== state.me.role;
  meId = state.me.id; role = state.me.role; $('role').textContent = `Role: ${state.me.role}`; $('revision').textContent = `REV ${state.revision}`;
  const draft = movePreview ?? dragCandidate;
  if (accessChanged && previewObjectIds(draft).some(id => !objectData.has(id) || !canEditObject(objectData.get(id)))) {
    clearMovePreview(); $('group-move-status').textContent = 'Your permission to edit a selected shape changed; the local move preview was discarded.';
  }
  const nextSnapshot = JSON.stringify(state.objects);
  if (objectSnapshot !== nextSnapshot) {
    for (const mesh of meshes.values()) { sceneRoot.remove(mesh); disposeGroup(mesh); } meshes.clear();beaconLabels.clear();lampLights.clear();
    objectData.clear();
    for (const object of state.objects) { objectData.set(object.id, object); const mesh = objectMesh(object); meshes.set(object.id, mesh); sceneRoot.add(mesh);if(mesh.userData.beaconLabel)beaconLabels.set(object.id,{mesh,label:mesh.userData.beaconLabel});if(mesh.userData.lampLight)lampLights.set(object.id,{object,light:mesh.userData.lampLight,emitter:mesh.userData.lampEmitter}); }
    objectSnapshot = nextSnapshot; selectObject(null,true);
  } else if (accessChanged) selectObject(null,true);
  if(buttonRulePreview&&!buttonLampRulePreviewCurrent(state))clearButtonLampRulePreview('Local timer preview discarded because the button, lamp, permissions, or world changed.');
  if(accessChanged&&role!=='admin'&&worldLightingPreview){worldLightingPreview=null;$('world-light-message').textContent='Lighting preview discarded because admin access changed.';}
  updateWorldLighting(state);updateLightingControls(accessChanged);
  const online = Array.isArray(state.onlinePlayerIds) ? new Set(state.onlinePlayerIds) : null;
  const live = new Set();
  for (const remote of state.players) {
    if (remote.id === meId || (online && !online.has(remote.id))) continue; live.add(remote.id);
    if (!otherPlayers.has(remote.id)) { const mesh = avatar('#8ba5c0'); otherPlayers.set(remote.id, mesh); scene.add(mesh); }
    otherPlayers.get(remote.id).position.set(remote.position.x, remote.position.y, remote.position.z);
  }
  for (const [id, mesh] of otherPlayers) if (!live.has(id)) { scene.remove(mesh); disposeGroup(mesh); otherPlayers.delete(id); }
  if(typeof renderPersonalBlueprints==='function')renderPersonalBlueprints();
  if(typeof updateLampBuildAccess==='function')updateLampBuildAccess(state);
}
async function poll() {
  if(!bridge)return null;
  const generation=settingsGeneration,connectionGeneration=worldConnectionGeneration;
  if(activeWorldPoll){
    const active=activeWorldPoll;
    const state=await active.promise;
    if(generation!==settingsGeneration||connectionGeneration!==worldConnectionGeneration)return null;
    return active.generation===generation&&active.connectionGeneration===connectionGeneration?state:poll();
  }
  const reconciliationPreview=worldLightingPreview?.needsReconcile?worldLightingPreview:null;
  let movementVersion=localMovementVersion;
  for(const pending of pendingRemovals.values()){
    if(pending.generation===connectionGeneration&&Number.isSafeInteger(pending.movementVersion))movementVersion=Math.min(movementVersion,pending.movementVersion);
  }
  const active={generation,connectionGeneration,movementVersion,sequence:++worldStateRequestSequence,promise:null};
  let resolveActive;
  active.promise=new Promise(resolve=>{resolveActive=resolve;});
  activeWorldPoll=active;
  const finish=async()=>{
    let result=null;
    try{
      const state=await request('/state');
      if(generation!==settingsGeneration||connectionGeneration!==worldConnectionGeneration)return;
      if(state?.error)throw new Error(state.message||state.error);
      syncPersonalProjectContext(state);
      if(typeof syncPersonalBlueprintContext==='function')syncPersonalBlueprintContext(state);
      if(scene&&state.revision>=latestStateRevision){
        renderWorld(state,active.movementVersion);
        confirmPendingRemovals(state,connectionGeneration,active.sequence);
      }
      if(reconciliationPreview&&worldLightingPreview===reconciliationPreview&&worldState===state){
        worldLightingPreview=null;
        $('world-light-message').textContent='World state confirmed after the Apply outcome became unknown. Review current lighting before changing connections.';
        updateLightingControls(true);
      }
      $('connection').textContent='● World connected';$('connection').classList.remove('offline');
      result=state;
    }catch(error){
      if(generation===settingsGeneration&&connectionGeneration===worldConnectionGeneration){
        $('connection').textContent='○ World offline';$('connection').classList.add('offline');feedback(error.message,true);
      }
    }finally{
      if(activeWorldPoll===active)activeWorldPoll=null;
      resolveActive(result);
    }
  };
  void finish();
  return await active.promise;
}
async function pollAfterRemoval(afterSequence,generation) {
  while(generation===worldConnectionGeneration){
    const active=activeWorldPoll;
    if(active){
      const state=await active.promise;
      if(generation!==worldConnectionGeneration)return null;
      if(active.sequence>afterSequence&&active.generation===settingsGeneration&&active.connectionGeneration===generation)return state;
      continue;
    }
    const before=worldStateRequestSequence;
    const state=await poll();
    if(generation!==worldConnectionGeneration)return null;
    if(worldStateRequestSequence>afterSequence||worldStateRequestSequence===before)return state;
  }
  return null;
}
const personalProjectIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const personalProjectSelectionKey='tus.personal-project-selection';
const personalProjectApplyPrefix='tus.personal-project-apply:';
let personalProjects=[],personalProjectOwnerId=null,personalProjectWorldId=null,selectedPersonalProjectId=null;
let lampStepPreview=null,lampStepSave=null,lampProjectCatalog=null;
function lampProjectCurrent(project){
  return project?.status==='active'&&project.id===selectedPersonalProjectId&&personalProjects.includes(project)&&
    project.ownerId===worldState?.me?.id&&project.worldId===worldState.worldId&&['builder','admin'].includes(worldState.me.role)&&
    personalProjectContextIsCurrent(project.ownerId,project.worldId,worldConnectionGeneration);
}
function lampAction(step){
  return {capabilityId:'lamp',action:'build',input:step.input};
}
function lampMatches(step,action,design={objectType:'lamp',...step.input}){
  return step.capabilityId==='lamp'&&step.action==='build'&&step.actionVersion===1&&action?.capabilityId==='lamp'&&
    Object.keys(action).sort().join(',')==='action,capabilityId,input'&&
    catalogActionMatchesPreview(design,{worldId:step.worldId,catalogVersion:step.catalogVersion,...action})&&
    catalogActionMatchesPreview(design,{worldId:step.worldId,catalogVersion:step.catalogVersion,...lampAction(step)});
}
function lampStepReady(project,step){
  return lampProjectCurrent(project)&&step?.status==='ready'&&step.worldId===project.worldId&&
    step.catalogVersion===worldState.catalogVersion&&lampBuildActionActiveInState(worldState)&&
    personalProjectIdPattern.test(step.stepId)&&Number.isSafeInteger(step.criterionIndex)&&step.criterionIndex>=0&&
    step.criterionIndex<project.criteria.length&&lampMatches(step,lampAction(step));
}
function canSaveLampStep(draft){
  const project=personalProjects.find(p=>p.id===draft.projectId);
  return lampProjectCurrent(project)&&draft.worldId===project.worldId&&draft.ownerId===project.ownerId&&
    draft.generation===worldConnectionGeneration&&draft.catalogVersion===worldState.catalogVersion&&
    !lampStepSave&&!personalProjectMutation&&!personalProjectsLoading&&!readPendingPersonalProjectApply();
}
async function saveLampStep(draft){
  if(!draft||draft.attempted||!canSaveLampStep(draft))return;
  if(draft.manual?draft!==buildPreview||editing:draft!==agentBuildPreview||!connected||busy||settings.threadId!==draft.threadId||draft.applyPayload||draft.objects.length!==1)return;
  const choice=(draft.manual?$('build-project-criterion'):draft.projectApplySelect).value;
  if(!/^criterion:\d+$/.test(choice))return;
  const project=personalProjects.find(p=>p.id===draft.projectId),criterionIndex=Number(choice.slice(10));
  const design=draft.manual?draft.command:draft.objects[0];
  if(criterionIndex>=project.criteria.length||design.objectType!=='lamp')return;
  const {position,size,color}=design;
  const step={stepId:crypto.randomUUID(),worldId:project.worldId,catalogVersion:draft.catalogVersion,criterionIndex,
    capabilityId:'lamp',action:'build',actionVersion:1,input:{position,size,color}};
  if(!lampMatches(step,lampAction(step)))return;
  draft.attempted=true;
  if(draft.manual)clearBuildPreview();
  else{
    updateAgentBuildPreviewControls();
    try{await bridge.decideBuildPreview(draft.previewId,'cancel',draft.threadId);}
    catch{draft.status.textContent='Cannot release this proposal. No step saved.';draft.attempted=false;updateAgentBuildPreviewControls();return;}
    if(draft!==agentBuildPreview)return;
    clearAgentBuildPreview('Proposal released without building. Check Personal projects for the saved step.');
    if(!canSaveLampStep(draft)||!lampProjectCurrent(project)||settings.threadId!==draft.threadId)return;
  }
  lampStepSave={projectId:project.id,step};
  await submitLampStep();
}
async function submitLampStep(){
  const project=personalProjects.find(p=>p.id===lampStepSave?.projectId);
  if(!lampProjectCurrent(project)||personalProjectMutation||personalProjectsLoading||lampStepSave.step.catalogVersion!==worldState.catalogVersion)return;
  const {step}=lampStepSave,mutation={};
  personalProjectMutation=mutation;personalProjectMessage='Checking lamp support…';renderPersonalProjects();
  const current=()=>personalProjectMutation===mutation&&lampProjectCurrent(project)&&worldState.catalogVersion===step.catalogVersion;
  try{
    const catalog=await request('/catalog');
    if(!current())return;
    if(catalog?.worldId!==step.worldId||catalog.catalogVersion!==step.catalogVersion||!lampBuildActionInstalled(catalog)){
      lampStepSave=null;personalProjectMessage='This world does not support this lamp step. No build sent.';return;
    }
    const saved=await request('/projects/'+project.id+'/steps','POST',step);
    if(!current())return;
    if(saved?.stepRefused){lampStepSave=null;personalProjectMessage='Step refused. Refresh projects before continuing.';return;}
    const match=saved?.steps?.find(item=>item.stepId===step.stepId);
    if(!validPersonalProject(saved,project.ownerId,project.worldId)||saved.id!==project.id||match?.criterionIndex!==step.criterionIndex||
       match.worldId!==step.worldId||match.catalogVersion!==step.catalogVersion||!lampMatches(match,lampAction(step)))throw new Error('Invalid step');
    personalProjects=personalProjects.map(p=>p===project?saved:p);
    lampStepSave=null;personalProjectMessage='Lamp step saved privately. Nothing built.';
    renderPersonalProjects();$('project-lamp-step').value=step.stepId;
  }catch{
    if(current())personalProjectMessage='Save not confirmed. Refresh projects or retry the same step. No build sent.';
  }finally{
    if(personalProjectMutation===mutation){personalProjectMutation=null;renderPersonalProjects();}
  }
}
function discardLampPreview(){
  const ghost=lampStepPreview;lampStepPreview=null;
  if(ghost?.mesh){scene.remove(ghost.mesh);disposeGroup(ghost.mesh);if(ghost.lampId)clearPreviewLampLights([ghost.lampId]);}
}
function renderLampSteps(project,pending){
  const select=$('project-lamp-step'),previous=select.value,steps=project?.steps??[];
  const saved=personalProjects.find(p=>p.id===lampStepSave?.projectId);
  if(!personalProjectMutation&&saved&&(saved.status==='cancelled'||saved.steps?.some(s=>s.stepId===lampStepSave.step.stepId)))lampStepSave=null;
  $('project-lamp-retry').hidden=!saved||saved!==project;
  $('project-lamp-retry').disabled=Boolean(personalProjectMutation)||personalProjectsLoading;
  $('project-lamp').hidden=!steps.length;select.replaceChildren();
  for(const step of steps){
    const option=document.createElement('option');option.value=step.stepId;
    option.textContent='Criterion '+(step.criterionIndex+1)+' · '+step.status+' · '+step.stepId.slice(0,8);select.append(option);
  }
  const step=steps.find(s=>s.stepId===previous)??steps[0];select.value=step?.stepId??'';
  const ready=Boolean(step&&lampStepReady(project,step)&&!pending&&!personalProjectMutation&&!personalProjectsLoading);
  if(!ready||lampStepPreview?.step!==step)discardLampPreview();
  const visible=Boolean(lampStepPreview?.mesh);
  $('project-lamp-preview').disabled=!ready||Boolean(lampStepPreview);
  $('project-lamp-apply').hidden=!visible;$('project-lamp-cancel').hidden=!lampStepPreview;
  if(!step)return;
  $('project-lamp-status').textContent=visible?'Local preview only. Apply builds one lamp for this criterion.':
    lampStepPreview?'Loading a fresh preview…':step.status==='applied'?(step.missingObjectIds?.length?'Applied lamp is missing.':'Applied · '+step.objectIds.join(', ')):
    project.status==='cancelled'?'Project cancelled.':step.status==='waiting'?'Waiting for a world admin to enable lamp building here.':
    ready?'Ready. Preview before applying.':'Unavailable or stale. Refresh this world and project.';
}
async function previewLampStep(){
  const project=personalProjects.find(p=>p.id===selectedPersonalProjectId);
  const step=project?.steps?.find(s=>s.stepId===$('project-lamp-step').value);
  if(!lampStepReady(project,step)||lampStepPreview||personalProjectMutation||personalProjectsLoading||readPendingPersonalProjectApply()||!scene)return;
  const preview=lampStepPreview={project,step};renderPersonalProjects();
  try{
    const result=await request('/projects/'+project.id+'/steps/'+step.stepId+'/preview','POST',{});
    if(lampStepPreview!==preview)return;
    const apply=result?.apply;
    if(!lampStepReady(project,step)||result?.projectId!==project.id||result.stepId!==step.stepId||result.criterionIndex!==step.criterionIndex||
       result.actionVersion!==1||apply?.stepId!==step.stepId||apply.actionVersion!==1||apply.worldId!==step.worldId||
       apply.catalogVersion!==step.catalogVersion||!Array.isArray(apply.actions)||apply.actions.length!==1||!result.preview||
       !lampMatches(step,apply.actions[0],result.preview))throw new Error('Stale lamp preview');
    Object.assign(preview,buildGhost(result.preview,'project-lamp-preview'));updateWorldLighting();
    personalProjectMessage='Review the lamp in this world. Nothing built yet.';
  }catch{
    if(lampStepPreview!==preview)return;
    discardLampPreview();personalProjectMessage='Preview unavailable. Refresh the project and check this world.';
  }
  renderPersonalProjects();
}
async function applyLampStep(){
  if(!lampStepPreview?.mesh||personalProjectMutation||personalProjectsLoading||readPendingPersonalProjectApply())return;
  const {project,step}=lampStepPreview;
  if(!lampStepReady(project,step)||step.stepId!==$('project-lamp-step').value){discardLampPreview();renderPersonalProjects();return;}
  const {stepId,actionVersion,worldId,catalogVersion,criterionIndex}=step,operationId=crypto.randomUUID();
  const body={stepId,actionVersion,worldId,catalogVersion,criterionIndex,operationId,actions:[lampAction(step)]};
  const pending={projectId:project.id,operationId,criterionIndex,body};
  try{savePendingPersonalProjectApply(project.ownerId,worldId,pending);}
  catch{personalProjectMessage='Recovery unavailable. Apply was not sent.';renderPersonalProjects();return;}
  discardLampPreview();await submitPendingPersonalProjectApply(pending);
}
$('project-lamp-step').addEventListener('change',()=>{discardLampPreview();renderPersonalProjects();});
$('project-lamp-preview').addEventListener('click',previewLampStep);
$('project-lamp-apply').addEventListener('click',applyLampStep);
$('project-lamp-cancel').addEventListener('click',()=>{discardLampPreview();personalProjectMessage='Preview cancelled. Saved step kept.';renderPersonalProjects();});
$('project-lamp-retry').addEventListener('click',submitLampStep);
function personalProjectApplyKey(ownerId,worldId){return personalProjectApplyPrefix+encodeURIComponent(ownerId)+':'+encodeURIComponent(worldId);}
function validPendingPersonalProjectApply(value,ownerId,worldId){
  const body=value?.body,step=body&&Object.hasOwn(body,'stepId');
  if(step&&(!personalProjectIdPattern.test(body.stepId)||body.actionVersion!==1||!Array.isArray(body.actions)||body.actions.length!==1||
    !lampMatches({...body,capabilityId:'lamp',action:'build',input:body.actions[0]?.input},body.actions[0])))return false;
  return value&&Object.keys(value).sort().join(',')==='body,criterionIndex,operationId,projectId'&&
    typeof value.projectId==='string'&&personalProjectIdPattern.test(value.projectId)&&typeof value.operationId==='string'&&personalProjectIdPattern.test(value.operationId)&&
    Number.isSafeInteger(value.criterionIndex)&&value.criterionIndex>=0&&body&&Object.keys(body).sort().join(',')===(step?'actionVersion,actions,catalogVersion,criterionIndex,operationId,stepId,worldId':'actions,catalogVersion,criterionIndex,operationId,worldId')&&
    body.operationId===value.operationId&&body.worldId===worldId&&Number.isSafeInteger(body.catalogVersion)&&body.catalogVersion>0&&body.criterionIndex===value.criterionIndex&&
    Array.isArray(body.actions)&&body.actions.length>=1&&body.actions.length<=32&&body.actions.every(action=>action&&Object.keys(action).sort().join(',')==='action,capabilityId,input'&&
      typeof action.capabilityId==='string'&&action.action==='build'&&action.input&&typeof action.input==='object'&&!Array.isArray(action.input));
}
function readPendingPersonalProjectApply(ownerId=personalProjectOwnerId,worldId=personalProjectWorldId){
  if(typeof ownerId!=='string'||!ownerId||typeof worldId!=='string'||!worldId)return null;
  try{const raw=localStorage.getItem(personalProjectApplyKey(ownerId,worldId));if(!raw)return null;const value=JSON.parse(raw);return validPendingPersonalProjectApply(value,ownerId,worldId)?value:{invalid:true};}
  catch{return {invalid:true};}
}
function savePendingPersonalProjectApply(ownerId,worldId,value){
  const key=personalProjectApplyKey(ownerId,worldId);
  // An agent approval can yield to another Apply before this write.
  if(personalProjectMutation||personalProjectsLoading||localStorage.getItem(key)!=null)throw new Error('Project recovery is busy.');
  localStorage.setItem(key,JSON.stringify(value));
}
function clearPendingPersonalProjectApply(ownerId,worldId){try{localStorage.removeItem(personalProjectApplyKey(ownerId,worldId));}catch{}}
function personalProjectApplyReceiptMatches(result,pending){
  return result?.projectId===pending.projectId&&result.operationId===pending.operationId&&Number.isSafeInteger(result.revision)&&result.revision>=0&&
    Array.isArray(result.objectIds)&&result.objectIds.length===pending.body.actions.length&&result.objectIds.every(id=>typeof id==='string'&&id.length>0);
}
function personalProjectOperationMatches(project,pending){
  return project?.id===pending.projectId&&project.operations?.some(operation=>operation.id===pending.operationId&&operation.stepId===pending.body.stepId&&operation.criterionIndex===pending.criterionIndex&&operation.objectIds.length===pending.body.actions.length)===true;
}
function reconcilePendingPersonalProjectApply(projects,ownerId,worldId){
  const pending=readPendingPersonalProjectApply(ownerId,worldId);
  if(!pending||pending.invalid)return null;
  const project=projects.find(item=>item.id===pending.projectId&&item.ownerId===ownerId&&item.worldId===worldId);
  if(!project)return null;
  const operations=project.operations.filter(operation=>operation?.id===pending.operationId);
  if(operations.length){
    if(operations.length!==1||!personalProjectOperationMatches(project,pending))return null;
    if(pending.body.stepId){
      const step=project.steps?.find(s=>s.stepId===pending.body.stepId);
      if(step?.status!=='applied'||step.operationId!==pending.operationId||step.objectIds[0]!==operations[0].objectIds[0]||
         step.criterionIndex!==pending.criterionIndex||step.catalogVersion!==pending.body.catalogVersion||!lampMatches(step,pending.body.actions[0]))return null;
    }
    clearPendingPersonalProjectApply(ownerId,worldId);return 'confirmed';
  }
  if(pending.body.stepId&&project.steps?.some(s=>s.stepId===pending.body.stepId&&s.status==='applied')) {
    clearPendingPersonalProjectApply(ownerId,worldId);return 'alreadyApplied';
  }
  if(project.status!=='cancelled')return null;
  clearPendingPersonalProjectApply(ownerId,worldId);return 'stopped';
}
let personalProjectReadSequence=0,personalProjectsLoading=false,personalProjectLoadAttempted=false,personalProjectMutation=null;
let personalProjectGoalPreview=null,personalProjectGoalOperation=null,personalProjectGoalMessage='';
let personalProjectMessage='Connect to a world to view saved projects.';
function readPersonalProjectSelection(){
  try{
    const saved=JSON.parse(localStorage.getItem(personalProjectSelectionKey)||'null');
    return saved&&typeof saved.ownerId==='string'&&typeof saved.worldId==='string'&&typeof saved.projectId==='string'&&personalProjectIdPattern.test(saved.projectId)?saved:null;
  }catch{return null;}
}
function savePersonalProjectSelection(){
  try{
    if(selectedPersonalProjectId&&personalProjectOwnerId&&personalProjectWorldId)
      localStorage.setItem(personalProjectSelectionKey,JSON.stringify({ownerId:personalProjectOwnerId,worldId:personalProjectWorldId,projectId:selectedPersonalProjectId}));
    else localStorage.removeItem(personalProjectSelectionKey);
  }catch{}
}
function validPersonalProject(project,ownerId,worldId){
  return project&&typeof project.id==='string'&&personalProjectIdPattern.test(project.id)&&project.ownerId===ownerId&&project.worldId===worldId&&
    typeof project.goal==='string'&&Array.isArray(project.criteria)&&project.criteria.every(item=>typeof item==='string')&&
    (project.siteNotes===undefined||(typeof project.siteNotes==='string'&&[...project.siteNotes].length<=1000&&!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(project.siteNotes)))&&
    ['active','cancelled'].includes(project.status)&&Number.isSafeInteger(project.revision)&&Array.isArray(project.operations)&&
    (project.steps===undefined||Array.isArray(project.steps)&&project.steps.every(s=>s&&typeof s.stepId==='string'&&personalProjectIdPattern.test(s.stepId)&&
      Number.isSafeInteger(s.criterionIndex)&&s.criterionIndex>=0&&s.criterionIndex<project.criteria.length&&
      ['waiting','ready','stale_version','cancelled','applied'].includes(s.status)&&Array.isArray(s.objectIds)&&s.objectIds.every(id=>typeof id==='string')))&&
    project.operations.every(operation=>Array.isArray(operation?.objectIds)&&operation.objectIds.every(id=>typeof id==='string'));
}
function personalProjectContextIsCurrent(ownerId,worldId,generation){
  return generation===worldConnectionGeneration&&ownerId===personalProjectOwnerId&&worldId===personalProjectWorldId;
}
function clearPersonalProjectState(forgetSelection=false){
  discardLampPreview();lampStepSave=null;lampProjectCatalog=null;
  if(typeof clearBuildPreview==='function')clearBuildPreview();
  if(typeof clearPersonalBlueprintState==='function')clearPersonalBlueprintState();
  personalProjectReadSequence++;personalProjects=[];selectedPersonalProjectId=null;personalProjectOwnerId=null;personalProjectWorldId=null;
  personalProjectsLoading=false;personalProjectLoadAttempted=false;personalProjectMutation=null;
  personalProjectMessage='Connect to a world to view saved projects.';personalProjectGoalPreview=null;personalProjectGoalOperation=null;personalProjectGoalMessage='';
  $('personal-project-goal-confirm-start').checked=false;
  $('personal-project-goal').value='';$('personal-project-criteria').value='';$('personal-project-site-notes-input').value='';
  if(forgetSelection)try{localStorage.removeItem(personalProjectSelectionKey);}catch{}
  renderPersonalProjects();
}
function renderPersonalProjects(){
  const select=$('personal-project-select');
  select.replaceChildren();
  const empty=document.createElement('option');empty.value='';empty.textContent=personalProjects.length?'Select a saved project':'No saved projects';select.append(empty);
  for(const project of personalProjects){
    const option=document.createElement('option');option.value=project.id;
    option.textContent=project.goal.replace(/\s+/g,' ').slice(0,72)+' · '+project.status;select.append(option);
  }
  const selected=personalProjects.find(project=>project.id===selectedPersonalProjectId)||null;
  select.value=selected?.id||'';
  $('personal-project-count').textContent=personalProjectOwnerId?String(personalProjects.length)+' saved':'Not connected';
  $('personal-project-detail').hidden=!selected;
  if(selected){
    $('personal-project-status').textContent=selected.status;
    $('personal-project-goal-display').textContent=selected.goal;
    $('personal-project-site-notes-display').textContent=selected.siteNotes?.trim()?selected.siteNotes:'Not specified.';
    $('personal-project-criteria-display').replaceChildren(...selected.criteria.map(text=>{const item=document.createElement('li');item.textContent=text;return item;}));
    const operations=selected.operations.length,objects=selected.operations.reduce((total,operation)=>total+operation.objectIds.length,0);
    const legacy=selected.operations.filter(operation=>!Number.isSafeInteger(operation.criterionIndex)).length,progress=selected.progress;
    const phase=['designing','executing','waiting','completed','cancelled'].includes(progress?.phase)?progress.phase:null;
    const criteriaProgress=Array.isArray(progress?.criteria)&&progress.criteria.length===selected.criteria.length?progress.criteria:null;
    const steps=Array.isArray(progress?.steps)?progress.steps:null;
    if(phase&&criteriaProgress&&steps){
      const completeGroups=steps.filter(step=>step?.status==='verified').length,verified=criteriaProgress.filter(item=>item?.status==='verified').length;
      $('personal-project-progress').textContent=completeGroups+' complete linked group'+(completeGroups===1?'':'s')+'; '+verified+'/'+selected.criteria.length+' criteria verified; '+legacy+' legacy unlinked operation'+(legacy===1?'':'s')+' not counted; phase '+phase+'.';
    }else $('personal-project-progress').textContent=operations+' confirmed Apply operation'+(operations===1?'':'s')+'; '+objects+' shared object'+(objects===1?'':'s')+' created. Criteria completion is not reported by this server response.';
    $('personal-project-waiting').textContent=selected.status==='cancelled'?'This project is cancelled; no further project actions are accepted.':progress?.reason==='capability_not_activated'?'Lamp building is not enabled in this world.':progress?.reason==='stale_version'?'Saved step version is stale.':progress?.reason==='required_object_missing'?'A required object from a linked group is missing.':phase==='waiting'?'A complete linked group is still required.':'The server has not reported a waiting reason.';
  }else{
    $('personal-project-status').textContent='';$('personal-project-goal-display').textContent='';$('personal-project-site-notes-display').textContent='';
    $('personal-project-criteria-display').replaceChildren();$('personal-project-progress').textContent='';$('personal-project-waiting').textContent='';
  }
  const pending=readPendingPersonalProjectApply(),resume=$('personal-project-resume-apply');
  if(typeof syncOpenCodeProject==='function')syncOpenCodeProject();
  renderLampSteps(selected,pending);
  const pendingForSelected=Boolean(selected&&pending&&!pending.invalid&&pending.projectId===selected.id);
  if(selected&&pending?.invalid)$('personal-project-progress').textContent+=' Recovery data is unavailable; inspect the world before another Apply.';
  else if(pendingForSelected)$('personal-project-progress').textContent+=' Apply outcome is unknown; resume the same operation to reconcile safely.';
  resume.hidden=!pendingForSelected;resume.disabled=!pendingForSelected||selected?.status!=='active'||Boolean(personalProjectMutation);
  if(pendingForSelected)resume.textContent='Resume same Apply for criterion '+(pending.criterionIndex+1);
  $('personal-project-message').textContent=personalProjectMessage;
  $('personal-project-goal').disabled=Boolean(personalProjectMutation);
  $('personal-project-criteria').disabled=Boolean(personalProjectMutation);
  $('personal-project-site-notes-input').disabled=Boolean(personalProjectMutation);
  $('personal-project-create').disabled=!personalProjectOwnerId||!personalProjectWorldId||Boolean(personalProjectMutation);
  $('personal-project-refresh').disabled=!personalProjectOwnerId||!personalProjectWorldId||personalProjectsLoading||Boolean(personalProjectMutation);
  select.disabled=!personalProjectOwnerId||!personalProjects.length||Boolean(personalProjectMutation)||Boolean(personalProjectGoalOperation);
  $('personal-project-cancel').disabled=!selected||selected.status!=='active'||Boolean(personalProjectMutation)||Boolean(personalProjectGoalOperation);
  updateAgentBuildPreviewControls();
  renderPersonalProjectGoalPreview(selected);
  if(typeof updateBuildProjectTarget==='function')updateBuildProjectTarget();
}
async function refreshPersonalProjects(){
  const ownerId=personalProjectOwnerId,worldId=personalProjectWorldId,generation=worldConnectionGeneration;
  if(!ownerId||!worldId||personalProjectMutation)return false;
  const sequence=++personalProjectReadSequence;
  personalProjectLoadAttempted=true;personalProjectsLoading=true;personalProjectMessage='Loading saved projects…';renderPersonalProjects();
  const isCurrent=()=>sequence===personalProjectReadSequence&&personalProjectContextIsCurrent(ownerId,worldId,generation);
  try{
    const result=await request('/projects');
    if(!isCurrent())return false;
    if(!Array.isArray(result?.projects)||!result.projects.every(project=>validPersonalProject(project,ownerId,worldId)))
      throw new Error('invalid project response');
    const saved=readPersonalProjectSelection();
    const savedMatches=saved?.ownerId===ownerId&&saved?.worldId===worldId&&result.projects.some(project=>project.id===saved.projectId);
    const currentMatches=result.projects.some(project=>project.id===selectedPersonalProjectId);
    personalProjects=result.projects;
    selectedPersonalProjectId=savedMatches?saved.projectId:currentMatches?selectedPersonalProjectId:null;
    if(saved&&!savedMatches)try{localStorage.removeItem(personalProjectSelectionKey);}catch{}
    if(selectedPersonalProjectId)savePersonalProjectSelection();
    personalProjectMessage=personalProjects.length?'Saved projects loaded from the server.':'No saved projects yet.';
    const reconciliation=reconcilePendingPersonalProjectApply(result.projects,ownerId,worldId);
    if(reconciliation==='confirmed')personalProjectMessage='A previously submitted project Apply is confirmed by the server.';
    else if(reconciliation==='alreadyApplied')personalProjectMessage='This step was applied by another operation. No retry sent.';
    else if(reconciliation==='stopped')personalProjectMessage='Project cancellation stopped the pending Apply; it was not recorded and will not be retried.';
    return true;
  }catch{
    if(isCurrent())personalProjectMessage='Saved projects could not be loaded. Refresh to try again.';
    return false;
  }finally{
    if(sequence===personalProjectReadSequence){personalProjectsLoading=false;renderPersonalProjects();}
  }
}

async function submitPendingPersonalProjectApply(pending){
  const ownerId=personalProjectOwnerId,worldId=personalProjectWorldId,generation=worldConnectionGeneration;
  if(!ownerId||!worldId||pending?.invalid||!validPendingPersonalProjectApply(pending,ownerId,worldId)||personalProjectMutation)return;
  const mutation={};personalProjectMutation=mutation;personalProjectMessage='Submitting the approved complete group…';renderPersonalProjects();
  let confirmed=null;
  try{
    const result=await request('/projects/'+pending.projectId+'/apply','POST',pending.body);
    if(personalProjectMutation!==mutation||!personalProjectContextIsCurrent(ownerId,worldId,generation))return;
    if(pending.body.stepId&&result?.stepRefused){
      clearPendingPersonalProjectApply(ownerId,worldId);
      personalProjectMessage='Lamp Apply refused. Refresh projects to check the step.';return;
    }
    if(!personalProjectApplyReceiptMatches(result,pending))throw new Error('invalid project Apply receipt');
    confirmed=result;clearPendingPersonalProjectApply(ownerId,worldId);
    if(personalProjectContextIsCurrent(ownerId,worldId,generation))personalProjectMessage='The complete group was recorded for the selected criterion.';
  }catch{
    if(personalProjectContextIsCurrent(ownerId,worldId,generation)&&personalProjectMutation===mutation)
      personalProjectMessage='The Apply outcome is unknown. Refresh projects or resume the same Apply; no new operation was created.';
  }finally{
    if(personalProjectMutation===mutation){personalProjectMutation=null;if(personalProjectContextIsCurrent(ownerId,worldId,generation))renderPersonalProjects();}
  }
  if(confirmed&&personalProjectContextIsCurrent(ownerId,worldId,generation))await refreshPersonalProjects();
  return confirmed;
}
async function resumePendingPersonalProjectApply(){
  const pending=readPendingPersonalProjectApply(),project=personalProjects.find(item=>item.id===selectedPersonalProjectId);
  if(!pending||pending.invalid||!project||project.status!=='active'||pending.projectId!==project.id)return;
  if(pending.body.stepId){
    const step=project.steps?.find(s=>s.stepId===pending.body.stepId);
    if(!lampStepReady(project,step)||personalProjectsLoading||step.criterionIndex!==pending.criterionIndex||
       step.catalogVersion!==pending.body.catalogVersion||!lampMatches(step,pending.body.actions[0])||
       project.operations.some(op=>op.id===pending.operationId)){
      personalProjectMessage='Cannot resume safely. Refresh projects to check the receipt.';renderPersonalProjects();return;
    }
  }
  await submitPendingPersonalProjectApply(pending);
}
function syncPersonalProjectContext(state){
  const ownerId=state?.me?.id,worldId=state?.worldId;
  if(typeof ownerId!=='string'||!ownerId||typeof worldId!=='string'||!worldId){
    clearPersonalProjectState(true);return;
  }
  if(ownerId!==personalProjectOwnerId||worldId!==personalProjectWorldId){
    const switched=personalProjectOwnerId!==null||personalProjectWorldId!==null;
    clearPersonalProjectState(switched);personalProjectOwnerId=ownerId;personalProjectWorldId=worldId;
  }
  const saved=readPersonalProjectSelection();
  if(saved&&(saved.ownerId!==ownerId||saved.worldId!==worldId))try{localStorage.removeItem(personalProjectSelectionKey);}catch{}
  const catalog=JSON.stringify([state.catalogVersion,state.me.role,Array.isArray(state.catalog)&&state.catalog.some(c=>c.id==='lamp'&&c.actions?.includes('build'))]);
  const changed=catalog!==lampProjectCatalog;
  if(changed){
    discardLampPreview();
    if(lampStepSave&&lampStepSave.step.catalogVersion!==state.catalogVersion)lampStepSave=null;
  }
  if(!personalProjectsLoading&&!personalProjectMutation&&(!personalProjectLoadAttempted||changed)){
    lampProjectCatalog=catalog;return refreshPersonalProjects();
  }
}
function personalProjectGoalPreviewFor(project,context){
  const progress=project?.progress,criteria=project?.criteria,siteNotes=project?.siteNotes??'';
  if(!project||project.status!=='active'||!Number.isSafeInteger(project.revision)||typeof project.goal!=='string'||
     !project.goal.trim()||project.goal.length>2000||!Array.isArray(criteria)||criteria.length<1||criteria.length>32||
     !criteria.every(item=>typeof item==='string'&&item.length>0&&item.length<=240)||
     typeof siteNotes!=='string'||[...siteNotes].length>1000||/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(siteNotes)||
     !Array.isArray(project.operations)||project.operations.length>1000||
     !progress||!['designing','executing','waiting','completed'].includes(progress.phase)||
     !(progress.reason===null||progress.reason==='required_object_missing')||
     (progress.phase==='waiting')!==(progress.reason==='required_object_missing')||
     !Array.isArray(progress.criteria)||progress.criteria.length!==criteria.length||
     !progress.criteria.every((item,index)=>item?.index===index&&['pending','waiting','verified'].includes(item.status))||
     !Array.isArray(progress.steps)||progress.steps.length>1000||
     !progress.steps.every(step=>Number.isSafeInteger(step?.criterionIndex)&&step.criterionIndex>=0&&step.criterionIndex<criteria.length&&
       ['verified','waiting'].includes(step.status)&&Array.isArray(step.objectIds)&&step.objectIds.length<=32&&step.objectIds.every(id=>typeof id==='string')&&
       Array.isArray(step.missingObjectIds)&&step.missingObjectIds.length<=32&&step.missingObjectIds.every(id=>typeof id==='string')&&
       ((step.status==='verified'&&step.reason===null)||(step.status==='waiting'&&step.reason==='required_object_missing'))))return null;
  const waitingText=progress.reason==='required_object_missing'?'A required object from a confirmed group is missing.':
    progress.phase==='waiting'?'A complete linked group is still required.':'No current waiting reason was reported.';
  const stepText=progress.steps.length?progress.steps.map(step=>'Criterion '+(step.criterionIndex+1)+': '+
    (step.status==='verified'?'confirmed':'waiting')+'; '+step.objectIds.length+' shared object'+(step.objectIds.length===1?'':'s')+
    (step.reason==='required_object_missing'?'; required object missing':''))
    :['No confirmed linked steps.'];
  const progressSummary=criteria.map((_,index)=>{
    const steps=progress.steps.filter(step=>step.criterionIndex===index);
    const confirmed=steps.filter(step=>step.status==='verified').length,waiting=steps.filter(step=>step.status==='waiting').length;
    return (index+1)+': '+progress.criteria[index].status+'; '+confirmed+' confirmed group'+(confirmed===1?'':'s')+
      ', '+waiting+' waiting group'+(waiting===1?'':'s');
  }).join('\n');
  const objective='Continue personal project '+project.id+' in the current TUS world. Use current world state before planning more work; do not repeat confirmed steps.'+
    '\n\nProject goal:\n'+project.goal+'\n\nSite and constraints:\n'+(siteNotes.trim()?siteNotes:'Not specified.')+
    '\n\nCurrent phase: '+progress.phase+'.\nConfirmed progress by criterion:\n'+progressSummary+
    '\n\nCurrent waiting reason:\n'+waitingText;
  const completionCriteria=criteria.map((item,index)=>(index+1)+'. '+item).join('\n');
  if(objective.length>10000||completionCriteria.length>10000)return null;
  const snapshot=JSON.stringify({
    project:{id:project.id,ownerId:project.ownerId,worldId:project.worldId,status:project.status,revision:project.revision,
      goal:project.goal,siteNotes,criteria,operations:project.operations,progress},
    visible:{target:'Target Codex conversation: '+context.threadId,objective,completionCriteria,stepText,waitingText}
  });
  return {...context,projectId:project.id,revision:project.revision,snapshot,objective,completionCriteria,stepText,waitingText,attempted:false};
}
function renderPersonalProjectGoalPreview(selected){
  const preview=personalProjectGoalPreview;
  const visible=Boolean(preview&&selected&&selected.id===preview.projectId&&preview.ownerId===personalProjectOwnerId&&
    preview.worldId===personalProjectWorldId&&preview.generation===worldConnectionGeneration);
  const fresh=visible?personalProjectGoalPreviewFor(selected,preview):null;
  const snapshotCurrent=Boolean(fresh&&fresh.snapshot===preview.snapshot);
  const state=agentControlState;
  const threadCurrent=Boolean(visible&&connected&&settings.threadId===preview.threadId&&state?.connected===true&&state.threadId===preview.threadId);
  $('personal-project-goal-prepare').disabled=!selected||selected.status!=='active'||Boolean(personalProjectMutation)||
    Boolean(personalProjectGoalOperation)||agentControlBusy;
  $('personal-project-goal-preview').hidden=!visible;
  $('personal-project-goal-start').disabled=!visible||!snapshotCurrent||!threadCurrent||state?.goalSupported!==true||Boolean(state?.goal)||
    state?.threadStatus!=='idle'||Boolean(state?.turnId)||state?.pendingApprovals!==0||$('personal-project-goal-confirm-start').checked!==true||
    Boolean(preview?.attempted)||Boolean(personalProjectGoalOperation)||agentControlBusy;
  $('personal-project-goal-cancel').disabled=!visible||Boolean(personalProjectGoalOperation);
  if(!visible){
    $('personal-project-goal-target').textContent='';$('personal-project-goal-objective-preview').textContent='';
    $('personal-project-goal-criteria-preview').textContent='';$('personal-project-goal-steps-preview').replaceChildren();
    $('personal-project-goal-waiting-preview').textContent='';
    $('personal-project-goal-message').textContent=personalProjectGoalMessage;
    return;
  }
  $('personal-project-goal-target').textContent='Target Codex conversation: '+preview.threadId;
  $('personal-project-goal-objective-preview').textContent=preview.objective;
  $('personal-project-goal-criteria-preview').textContent=preview.completionCriteria;
  $('personal-project-goal-steps-preview').replaceChildren(...preview.stepText.map(text=>{const item=document.createElement('li');item.textContent=text;return item;}));
  $('personal-project-goal-waiting-preview').textContent=preview.waitingText;
  const message=personalProjectGoalMessage||(!snapshotCurrent?'Project data or live progress changed. Review and prepare the latest snapshot before Start.':
    !threadCurrent?'The target Codex conversation changed or is disconnected. Prepare again for the current conversation.':
    state.goal?'This conversation already has a Native Goal. It remains unchanged.':
    state.goalSupported!==true?'Native Goal support is unavailable or unknown; no Goal was started.':
    state.threadStatus!=='idle'||state.turnId||state.pendingApprovals!==0?'Wait until this conversation is idle with no pending approval.':
    preview.attempted?'The Start outcome is unconfirmed. Check this conversation; this preview will not retry automatically.':
    $('personal-project-goal-confirm-start').checked!==true?'Review the preview and confirm before Start.':
    'Review complete. Start affects only this conversation and sends no chat message.');
  $('personal-project-goal-message').textContent=message;
}
async function prepareSelectedPersonalProjectGoal(){
  const selectedId=selectedPersonalProjectId,ownerId=personalProjectOwnerId,worldId=personalProjectWorldId;
  const generation=worldConnectionGeneration,threadId=settings.threadId;
  if(personalProjectGoalOperation||agentControlBusy)return;
  if(!selectedId||!ownerId||!worldId||!connected||!threadId){
    personalProjectGoalMessage='Select an active project and connect the Codex conversation that should receive its Native Goal.';
    renderPersonalProjects();return;
  }
  const operation={kind:'prepare'};personalProjectGoalOperation=operation;personalProjectGoalPreview=null;
  personalProjectGoalMessage='Refreshing the project and current Codex conversation…';
  $('personal-project-goal-confirm-start').checked=false;renderPersonalProjects();
  try{
    const [projectsFresh,state]=await Promise.all([refreshPersonalProjects(),refreshAgentControls()]);
    if(personalProjectGoalOperation!==operation)return;
    if(!projectsFresh||!personalProjectContextIsCurrent(ownerId,worldId,generation)||selectedPersonalProjectId!==selectedId||
       !connected||settings.threadId!==threadId||!state?.connected||state.threadId!==threadId){
      personalProjectGoalMessage='The project or target conversation changed. No Native Goal was created.';
      return;
    }
    const current=personalProjects.find(project=>project.id===selectedId);
    const preview=personalProjectGoalPreviewFor(current,{ownerId,worldId,generation,threadId});
    if(!preview){
      personalProjectGoalMessage=current?.status==='cancelled'?'This project is cancelled. No Native Goal was created.':
        'The current project progress could not be verified. No Native Goal was prepared.';
      return;
    }
    personalProjectGoalPreview=preview;
    personalProjectGoalMessage=state.goal?'This conversation already has a Native Goal. It will not be changed.':
      state.goalSupported===true?'Review the current project snapshot before Start.':
      'Native Goal support is unavailable or unknown; the project remains unchanged.';
  }catch{
    if(personalProjectGoalOperation===operation)
      personalProjectGoalMessage='The project or Codex conversation could not be verified. No Native Goal was created.';
  }finally{
    if(personalProjectGoalOperation===operation){personalProjectGoalOperation=null;renderPersonalProjects();}
  }
}
async function startPreparedPersonalProjectGoal(){
  const preview=personalProjectGoalPreview;
  if(!preview||preview.attempted||personalProjectGoalOperation||agentControlBusy)return;
  const {ownerId,worldId,generation,threadId,projectId}=preview;
  if(!personalProjectContextIsCurrent(ownerId,worldId,generation)||selectedPersonalProjectId!==projectId||
     settings.threadId!==threadId||!connected){
    personalProjectGoalPreview=null;personalProjectGoalMessage='The project or target conversation changed. Prepare again; no Native Goal was started.';
    renderPersonalProjects();return;
  }
  if($('personal-project-goal-confirm-start').checked!==true)return;
  const operation={kind:'start'};personalProjectGoalOperation=operation;agentControlBusy=true;
  personalProjectGoalMessage='Rechecking the project and target Codex conversation before Start.';renderPersonalProjects();
  let attempted=false;
  const expectedObjective=preview.objective.trim()+'\n\nCompletion criteria: '+preview.completionCriteria.trim();
  try{
    const [projectsFresh,state]=await Promise.all([refreshPersonalProjects(),refreshAgentControls()]);
    if(personalProjectGoalOperation!==operation)return;
    if(!projectsFresh||!personalProjectContextIsCurrent(ownerId,worldId,generation)||selectedPersonalProjectId!==projectId||
       settings.threadId!==threadId||!connected){
      personalProjectGoalPreview=null;personalProjectGoalMessage='The project or target conversation changed. No Native Goal was started.';
      return;
    }
    const current=personalProjects.find(project=>project.id===projectId);
    const fresh=personalProjectGoalPreviewFor(current,{ownerId,worldId,generation,threadId});
    if(!fresh||fresh.snapshot!==preview.snapshot){
      personalProjectGoalPreview=null;$('personal-project-goal-confirm-start').checked=false;
      personalProjectGoalMessage='Project data or live progress changed (or the project was cancelled). Review the latest state and prepare again.';
      return;
    }
    if(!state?.connected||state.threadId!==threadId||state.goalSupported!==true||state.goal||
       state.threadStatus!=='idle'||state.turnId||state.pendingApprovals!==0){
      personalProjectGoalMessage=state?.goal?'This conversation already has a Native Goal. It was not changed.':
        state?.goalSupported!==true?'Native Goal support is unavailable or unknown; no Goal was started.':
        'The target conversation is no longer idle. No Goal was started.';
      return;
    }
    if(!personalProjectContextIsCurrent(ownerId,worldId,generation)||selectedPersonalProjectId!==projectId||
       settings.threadId!==threadId||!connected||personalProjectGoalOperation!==operation)return;
    attempted=true;personalProjectGoalPreview={...preview,attempted:true};
    personalProjectGoalMessage='Starting the Native Goal in the current conversation; no chat message is sent.';renderPersonalProjects();
    await bridge.createAgentGoal(threadId,{objective:preview.objective,completionCriteria:preview.completionCriteria});
    if(personalProjectGoalOperation!==operation)return;
    const after=await refreshAgentControls();
    if(personalProjectGoalOperation!==operation)return;
    if(personalProjectContextIsCurrent(ownerId,worldId,generation)&&settings.threadId===threadId&&
       after?.connected&&after.threadId===threadId&&after.goal?.threadId===threadId&&after.goal.objective===expectedObjective){
      personalProjectGoalPreview=null;personalProjectGoalMessage='Native Goal confirmed in the current conversation. No chat message or project Apply was sent.';
    }else{
      personalProjectGoalPreview={...preview,attempted:true};
      personalProjectGoalMessage='The Native Goal Start outcome could not be confirmed. Check this conversation; this preview will not retry automatically.';
    }
  }catch{
    if(personalProjectGoalOperation===operation&&attempted&&connected&&settings.threadId===threadId&&
       personalProjectContextIsCurrent(ownerId,worldId,generation)){
      const after=await refreshAgentControls();
      if(personalProjectGoalOperation!==operation)return;
      if(after?.connected&&after.threadId===threadId&&after.goal?.threadId===threadId&&after.goal.objective===expectedObjective){
        personalProjectGoalPreview=null;personalProjectGoalMessage='Native Goal confirmed in the current conversation. No chat message or project Apply was sent.';
      }else{
        personalProjectGoalPreview={...preview,attempted:true};
        personalProjectGoalMessage='The Native Goal Start outcome could not be confirmed. Check this conversation; this preview will not retry automatically.';
      }
    }else if(personalProjectGoalOperation===operation){
      personalProjectGoalMessage=attempted?'The Native Goal Start outcome is unconfirmed; no retry was sent.':
        'The project or current conversation could not be rechecked. No Native Goal was started.';
    }
  }finally{
    agentControlBusy=false;
    if(personalProjectGoalOperation===operation){personalProjectGoalOperation=null;renderPersonalProjects();}
    updateAgentControlButtons();
  }
}
function cancelPreparedPersonalProjectGoal(){
  if(personalProjectGoalOperation)return;
  personalProjectGoalPreview=null;$('personal-project-goal-confirm-start').checked=false;
  personalProjectGoalMessage='Preparation cancelled. The personal project and current Native Goal were not changed.';
  renderPersonalProjects();
}

async function createPersonalProject(event){
  event.preventDefault();
  if(!personalProjectOwnerId||!personalProjectWorldId||personalProjectMutation)return;
  const goal=$('personal-project-goal').value.trim();
  const criteria=$('personal-project-criteria').value.split(/\r?\n/).map(item=>item.trim()).filter(Boolean);
  const siteNotes=$('personal-project-site-notes-input').value;
  if(!goal||goal.length>2000||criteria.length<1||criteria.length>32||criteria.some(item=>item.length>240)||[...siteNotes].length>1000||/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(siteNotes)){
    personalProjectMessage='Enter a goal (up to 2,000 characters), 1–32 criteria (up to 240 characters each), and optional site and constraints text of up to 1,000 characters.';renderPersonalProjects();return;
  }
  const ownerId=personalProjectOwnerId,worldId=personalProjectWorldId,generation=worldConnectionGeneration,mutation={};
  personalProjectMutation=mutation;personalProjectMessage='Saving the personal project…';renderPersonalProjects();
  try{
    const body={goal,criteria};if(siteNotes.trim())body.siteNotes=siteNotes;
    const project=await request('/projects','POST',body);
    if(!personalProjectContextIsCurrent(ownerId,worldId,generation)||personalProjectMutation!==mutation)return;
    if(!validPersonalProject(project,ownerId,worldId))throw new Error('invalid project response');
    personalProjects=[...personalProjects.filter(item=>item.id!==project.id),project];selectedPersonalProjectId=project.id;
    personalProjectLoadAttempted=true;savePersonalProjectSelection();
    $('personal-project-goal').value='';$('personal-project-criteria').value='';$('personal-project-site-notes-input').value='';
    personalProjectMessage='Project saved privately on the server.';
  }catch{
    if(personalProjectContextIsCurrent(ownerId,worldId,generation)&&personalProjectMutation===mutation)
      personalProjectMessage='Creation could not be confirmed. Refresh the list before trying again.';
  }finally{
    if(personalProjectMutation===mutation){personalProjectMutation=null;renderPersonalProjects();}
  }
}
async function cancelSelectedPersonalProject(){
  const project=personalProjects.find(item=>item.id===selectedPersonalProjectId);
  if(!project||project.status!=='active'||personalProjectMutation)return;
  const ownerId=personalProjectOwnerId,worldId=personalProjectWorldId,generation=worldConnectionGeneration,mutation={};
  personalProjectMutation=mutation;personalProjectMessage='Cancelling the project…';renderPersonalProjects();
  try{
    const cancelled=await request('/projects/'+project.id+'/cancel','POST',{});
    if(!personalProjectContextIsCurrent(ownerId,worldId,generation)||personalProjectMutation!==mutation)return;
    if(!validPersonalProject(cancelled,ownerId,worldId)||cancelled.id!==project.id||cancelled.status!=='cancelled')throw new Error('invalid cancellation response');
    personalProjects=personalProjects.map(item=>item.id===project.id?cancelled:item);
    personalProjectGoalPreview=null;$('personal-project-goal-confirm-start').checked=false;personalProjectGoalMessage='';
    const reconciliation=reconcilePendingPersonalProjectApply([cancelled],ownerId,worldId);
    personalProjectMessage=reconciliation==='confirmed'?'Project cancelled. Its shared builds were kept; the previously submitted project Apply is confirmed by the server.':
      reconciliation==='stopped'?'Project cancelled before the pending Apply was recorded. No retry was sent; you can build normally.':
      'Project cancelled. Its shared builds were kept.';
  }catch{
    if(personalProjectContextIsCurrent(ownerId,worldId,generation)&&personalProjectMutation===mutation)
      personalProjectMessage='Cancellation could not be confirmed. Refresh the list to check; shared builds were not removed.';
  }finally{
    if(personalProjectMutation===mutation){personalProjectMutation=null;renderPersonalProjects();}
  }
}
$('personal-project-form').addEventListener('submit',createPersonalProject);
$('personal-project-select').addEventListener('change',()=>{
  const id=$('personal-project-select').value;
  selectedPersonalProjectId=personalProjects.some(project=>project.id===id)?id:null;
  personalProjectGoalPreview=null;personalProjectGoalMessage='';$('personal-project-goal-confirm-start').checked=false;
  savePersonalProjectSelection();personalProjectMessage='';renderPersonalProjects();
});
$('personal-project-refresh').addEventListener('click',refreshPersonalProjects);
$('personal-project-cancel').addEventListener('click',cancelSelectedPersonalProject);
$('personal-project-resume-apply').addEventListener('click',resumePendingPersonalProjectApply);
$('personal-project-goal-prepare').addEventListener('click',prepareSelectedPersonalProjectGoal);
$('personal-project-goal-start').addEventListener('click',startPreparedPersonalProjectGoal);
$('personal-project-goal-cancel').addEventListener('click',cancelPreparedPersonalProjectGoal);
$('personal-project-goal-confirm-start').addEventListener('change',renderPersonalProjects);
renderPersonalProjects();

const personalBlueprintPendingPrefix='tus.personal-blueprint-pending:';
const personalBlueprintTypes=['block','bridge','port','stairs','ramp','sign','beacon','door','gate','button','lamp'];
let personalBlueprints=[],personalBlueprintOwnerId=null,personalBlueprintWorldId=null,personalBlueprintRole=null,selectedPersonalBlueprintId=null;
let personalBlueprintReadSequence=0,personalBlueprintLoadAttempted=false,personalBlueprintLoading=false,personalBlueprintBusy=false;
let personalBlueprintVersions=[],personalBlueprintVersionsBlueprintId=null,personalBlueprintVersionsCurrent=0,selectedPersonalBlueprintVersion=1;
let personalBlueprintVersionReadSequence=0,personalBlueprintVersionLoading=false;
let personalBlueprintPreview=null,personalBlueprintMessage='Connect to a world to view saved blueprints.';
function personalBlueprintExact(value,keys){
  return value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
function personalBlueprintPendingKey(ownerId,worldId,receiptOnly=false){
  return personalBlueprintPendingPrefix+encodeURIComponent(ownerId)+':'+encodeURIComponent(worldId)+(receiptOnly?':receipt':'');
}
function personalBlueprintVector(value,min,max){
  return personalBlueprintExact(value,['x','y','z'])&&['x','y','z'].every(axis=>Number.isFinite(value[axis])&&value[axis]>=min&&value[axis]<=max);
}
function validPersonalBlueprintMember(member,index){
  const type=member?.objectType,keys=['localId','objectType','position','size','color'];
  if(!personalBlueprintTypes.includes(type))return false;
  if(['stairs','ramp'].includes(type))keys.push('direction');
  if(type==='sign')keys.push('text');
  if(type==='beacon')keys.push('name');
  if(Object.hasOwn(member,'link'))keys.push('link');
  return personalBlueprintExact(member,keys)&&member.localId==='m'+index&&personalBlueprintVector(member.position,-2000,2000)&&
    personalBlueprintVector(member.size,.25,50)&&typeof member.color==='string'&&/^#[a-f0-9]{6}$/i.test(member.color)&&
    (!['stairs','ramp'].includes(type)||['north','east','south','west'].includes(member.direction))&&
    (type!=='sign'||(typeof member.text==='string'&&[...member.text].length<=240))&&
    (type!=='beacon'||(typeof member.name==='string'&&[...member.name].length<=48))&&
    (!Object.hasOwn(member,'link')||(type==='button'&&member.link&&typeof member.link==='object'&&!Array.isArray(member.link)));
}
function validPersonalBlueprint(value,ownerId,worldId){
  return value&&personalProjectIdPattern.test(value.id)&&value.version===1&&value.sourceWorldId===worldId&&value.ownerId===ownerId&&
    Number.isSafeInteger(value.sourceRevision)&&value.sourceRevision>=0&&Array.isArray(value.requiredCapabilities)&&
    Array.isArray(value.members)&&value.members.length>=1&&value.members.length<=32&&value.members.every(validPersonalBlueprintMember)&&
    Array.isArray(value.placements)&&value.placements.length<=1000&&value.placements.every(item=>item&&personalProjectIdPattern.test(item.operationId)&&
      typeof item.fingerprint==='string'&&/^[a-f0-9]{64}$/.test(item.fingerprint)&&Number.isSafeInteger(item.revision)&&
      Array.isArray(item.objectIds)&&item.objectIds.length>=1&&item.objectIds.length<=32&&item.objectIds.every(id=>typeof id==='string'));
}
function validPersonalBlueprintVersionRecord(value,index){
  return personalBlueprintExact(value,['version','sourceRevision','requiredCapabilities','members','verificationEvidence'])&&value.version===index+1&&
    Number.isSafeInteger(value.sourceRevision)&&value.sourceRevision>=0&&Array.isArray(value.requiredCapabilities)&&value.requiredCapabilities.every(item=>
      personalBlueprintExact(item,['id','actions'])&&personalBlueprintTypes.includes(item.id)&&Array.isArray(item.actions)&&item.actions.length>0&&item.actions.every(action=>typeof action==='string'))&&
    Array.isArray(value.members)&&value.members.length>=1&&value.members.length<=32&&value.members.every(validPersonalBlueprintMember)&&
    Array.isArray(value.verificationEvidence)&&value.verificationEvidence.length<=1000&&value.verificationEvidence.every(item=>
      personalBlueprintExact(item,['blueprintVersion','operationId','revision','objectIds'])&&item.blueprintVersion===value.version&&
      personalProjectIdPattern.test(item.operationId)&&Number.isSafeInteger(item.revision)&&item.revision>=0&&Array.isArray(item.objectIds)&&
      item.objectIds.length===value.members.length&&item.objectIds.every(id=>personalProjectIdPattern.test(id)));
}
function validPersonalBlueprintVersions(value,blueprintId){
  return personalBlueprintExact(value,['blueprintId','currentVersion','versions'])&&value.blueprintId===blueprintId&&
    Number.isSafeInteger(value.currentVersion)&&value.currentVersion>=1&&value.currentVersion<=1000&&Array.isArray(value.versions)&&
    value.versions.length===value.currentVersion&&value.versions.every(validPersonalBlueprintVersionRecord);
}
function selectedPersonalBlueprintVersionRecord(){
  return personalBlueprintVersionsBlueprintId===selectedPersonalBlueprintId?personalBlueprintVersions.find(item=>item.version===selectedPersonalBlueprintVersion)||null:null;
}
function validPersonalBlueprintApplyBody(body,worldId){
  return body&&personalBlueprintExact(body,['operationId','worldId','catalogVersion','blueprintVersion','anchor','rotation'])&&
    personalProjectIdPattern.test(body.operationId)&&body.worldId===worldId&&Number.isSafeInteger(body.catalogVersion)&&body.catalogVersion>0&&
    Number.isSafeInteger(body.blueprintVersion)&&body.blueprintVersion>0&&personalBlueprintVector(body.anchor,-1000,1000)&&[0,90,180,270].includes(body.rotation);
}
function validPendingPersonalBlueprint(value,worldId){
  const lab=value?.lab;
  if(lab && (!personalBlueprintExact(lab,['projectId','revision','pairId','role']) ||
    !personalProjectIdPattern.test(lab.projectId)||!personalProjectIdPattern.test(lab.pairId)||
    !Number.isSafeInteger(lab.revision)||!['builder','admin'].includes(lab.role)||
    value.memberCount!==2||value.body?.blueprintVersion!==1))return false;
  return value&&personalBlueprintExact(value,lab?['blueprintId','memberCount','body','lab']:['blueprintId','memberCount','body'])&&personalProjectIdPattern.test(value.blueprintId)&&
    Number.isSafeInteger(value.memberCount)&&value.memberCount>=1&&value.memberCount<=32&&validPersonalBlueprintApplyBody(value.body,worldId);
}
function readPendingPersonalBlueprint(ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,receiptOnly=false){
  if(typeof ownerId!=='string'||!ownerId||typeof worldId!=='string'||!worldId)return null;
  try{const raw=localStorage.getItem(personalBlueprintPendingKey(ownerId,worldId,receiptOnly));if(!raw)return null;const value=JSON.parse(raw);return validPendingPersonalBlueprint(value,worldId)?value:{invalid:true};}
  catch{return {invalid:true};}
}
function clearPendingPersonalBlueprint(ownerId,worldId,receiptOnly=false){try{localStorage.removeItem(personalBlueprintPendingKey(ownerId,worldId,receiptOnly));}catch{}}
function readLabReceiptPending(){
  return readPendingPersonalBlueprint(personalBlueprintOwnerId,personalBlueprintWorldId,true);
}
function personalBlueprintContextIsCurrent(ownerId,worldId,generation){
  return generation===worldConnectionGeneration&&ownerId===personalBlueprintOwnerId&&worldId===personalBlueprintWorldId;
}
function clearPersonalBlueprintPreview(message=''){
  const preview=personalBlueprintPreview;personalBlueprintPreview=null;
  if(preview){
    preview.discardCopy?.();
    for(const mesh of preview.meshes){scene?.remove?.(mesh);disposeGroup(mesh);}
    if(preview.lampIds.length&&typeof clearPreviewLampLights==='function')clearPreviewLampLights(preview.lampIds);
  }
  if(message)personalBlueprintMessage=message;
  if(typeof renderPersonalBlueprints==='function')renderPersonalBlueprints();
}
function clearPersonalBlueprintState(){
  personalBlueprintReadSequence++;personalBlueprintVersionReadSequence++;clearPersonalBlueprintPreview();
  personalBlueprints=[];personalBlueprintVersions=[];personalBlueprintVersionsBlueprintId=null;personalBlueprintVersionsCurrent=0;selectedPersonalBlueprintVersion=1;
  selectedPersonalBlueprintId=null;personalBlueprintOwnerId=null;personalBlueprintWorldId=null;personalBlueprintRole=null;
  personalBlueprintLoadAttempted=false;personalBlueprintLoading=false;personalBlueprintVersionLoading=false;personalBlueprintBusy=false;
  personalBlueprintMessage='Connect to a world to view saved blueprints.';
  renderPersonalBlueprints();
}
function personalBlueprintRefusalMessage(code){
  if(code==='unsupported_external_link')return 'This group links outside the selected group. No blueprint was saved.';
  if(code==='forbidden')return 'Only shapes owned by this player can be saved or placed.';
  if(code==='stale_version')return 'The world or blueprint changed. Refresh and preview the placement again.';
  if(code==='wrong_world')return 'This blueprint belongs to another world. No placement was sent.';
  return 'The server refused this blueprint request. No world change was made.';
}
function renderPersonalBlueprints(){
  const select=$('personal-blueprint-select');select.replaceChildren();
  const empty=document.createElement('option');empty.value='';empty.textContent=personalBlueprints.length?'Select a blueprint':'No saved blueprints';select.append(empty);
  for(const blueprint of personalBlueprints){const option=document.createElement('option');option.value=blueprint.id;option.textContent='Blueprint '+blueprint.id.slice(0,8)+' · '+blueprint.members.length+' shapes';select.append(option);}
  const selected=personalBlueprints.find(item=>item.id===selectedPersonalBlueprintId)||null;select.value=selected?.id||'';
  const versionSelect=$('personal-blueprint-version-select'),versions=selectedPersonalBlueprintId===personalBlueprintVersionsBlueprintId?personalBlueprintVersions:[];
  versionSelect.replaceChildren();const emptyVersion=document.createElement('option');emptyVersion.value='';
  emptyVersion.textContent=!selected?'Select a blueprint first':personalBlueprintVersionLoading?'Loading versions…':versions.length?'Select a version':'Versions unavailable';versionSelect.append(emptyVersion);
  for(const version of versions){const option=document.createElement('option');option.value=String(version.version);option.textContent='Version '+version.version;versionSelect.append(option);}
  const selectedVersion=selectedPersonalBlueprintVersionRecord();versionSelect.value=selectedVersion?String(selectedVersion.version):'';
  const context=Boolean(personalBlueprintOwnerId&&personalBlueprintWorldId&&worldState?.me?.id===personalBlueprintOwnerId&&worldState?.worldId===personalBlueprintWorldId);
  const canPlace=context&&['builder','admin'].includes(personalBlueprintRole);
  const selectedObjects=[...selectedIds].map(id=>objectData.get(id));
  const ownsSelection=selectedIds.size>=1&&selectedIds.size<=32&&selectedObjects.length===selectedIds.size&&selectedObjects.every(object=>object?.ownerId===personalBlueprintOwnerId);
  const pending=readPendingPersonalBlueprint(),blocked=Boolean(pending),recovery=pending||readLabReceiptPending();
  $('personal-blueprint-count').textContent=personalBlueprintOwnerId?String(personalBlueprints.length)+' saved':'Not connected';
  $('personal-blueprint-save').textContent=selected?'Save selection as new version':'Save selected group as blueprint';
  $('personal-blueprint-save').disabled=!canPlace||!ownsSelection||personalBlueprintBusy||personalBlueprintLoading||Boolean(selected&&!selectedVersion);
  select.disabled=!context||!personalBlueprints.length||personalBlueprintBusy;
  versionSelect.disabled=!context||!selected||!selectedVersion||personalBlueprintVersionLoading||personalBlueprintBusy||blocked;
  $('personal-blueprint-refresh').disabled=!context||personalBlueprintLoading||personalBlueprintBusy;
  for(const id of ['personal-blueprint-anchor-x','personal-blueprint-anchor-y','personal-blueprint-anchor-z','personal-blueprint-rotation'])$(id).disabled=!canPlace||personalBlueprintBusy;
  $('personal-blueprint-preview').disabled=!canPlace||!selectedVersion||blocked||personalBlueprintBusy||personalBlueprintLoading;
  $('personal-blueprint-apply').disabled=!canPlace||!personalBlueprintPreview||blocked||personalBlueprintBusy||Boolean(personalBlueprintPreview?.claiming)||Boolean(personalBlueprintPreview?.agentPreviewId&&(!connected||settings.threadId!==personalBlueprintPreview.threadId));
  $('personal-blueprint-cancel').disabled=!personalBlueprintPreview||personalBlueprintBusy;
  $('personal-blueprint-resume').hidden=!recovery;
  $('personal-blueprint-resume').disabled=!context||(!canPlace&&!recovery?.lab)||personalBlueprintBusy||Boolean(recovery?.invalid)||Boolean(!pending&&personalBlueprintPreview);
  const verification=$('personal-blueprint-verification');
  verification.textContent=!selected?'Select a blueprint version to view its server placement record.':personalBlueprintVersionLoading?'Loading the selected version record…':!selectedVersion?'The selected version record is unavailable. Refresh blueprints to try again.':
    selectedVersion.verificationEvidence.length?'Version '+selectedVersion.version+': '+selectedVersion.verificationEvidence.length+' server-confirmed placement'+(selectedVersion.verificationEvidence.length===1?'':'s')+'.':
    'No server-confirmed placements for version '+selectedVersion.version+'.';
  let message=personalBlueprintMessage;
  if(pending?.invalid)message+=' Recovery data is unavailable; inspect the world before another placement.';
  else if(pending)message+=' A placement outcome is unresolved; resume the same operation before starting another.';
  else if(recovery)message+=' Lab context changed. Resume checks only for a late receipt. Inspect the world before a new manual placement.';
  $('personal-blueprint-message').textContent=message;
}
async function refreshPersonalBlueprintVersions(blueprintId=selectedPersonalBlueprintId,preferredVersion=null){
  const ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,generation=worldConnectionGeneration;
  if(!ownerId||!worldId||!personalBlueprints.some(item=>item.id===blueprintId))return false;
  const sequence=++personalBlueprintVersionReadSequence;personalBlueprintVersionLoading=true;personalBlueprintVersions=[];
  personalBlueprintVersionsBlueprintId=null;personalBlueprintVersionsCurrent=0;personalBlueprintMessage='Loading blueprint versions…';renderPersonalBlueprints();
  const current=()=>sequence===personalBlueprintVersionReadSequence&&selectedPersonalBlueprintId===blueprintId&&personalBlueprintContextIsCurrent(ownerId,worldId,generation)&&personalBlueprints.some(item=>item.id===blueprintId);
  try{
    const result=await request('/blueprints/'+blueprintId+'/versions');
    if(!current())return false;
    if(!validPersonalBlueprintVersions(result,blueprintId))throw new Error('invalid blueprint versions response');
    personalBlueprintVersions=result.versions;personalBlueprintVersionsBlueprintId=blueprintId;personalBlueprintVersionsCurrent=result.currentVersion;
    selectedPersonalBlueprintVersion=Number.isSafeInteger(preferredVersion)&&result.versions.some(item=>item.version===preferredVersion)?preferredVersion:result.currentVersion;
    if(personalBlueprintMessage==='Loading blueprint versions…')personalBlueprintMessage='Blueprint versions loaded.';
    return true;
  }catch{
    if(current()&&personalBlueprintMessage==='Loading blueprint versions…')personalBlueprintMessage='Blueprint versions could not be loaded. Refresh to try again.';
    return false;
  }finally{
    if(current()){personalBlueprintVersionLoading=false;renderPersonalBlueprints();}
  }
}
async function refreshPersonalBlueprints(){
  const ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,generation=worldConnectionGeneration;
  if(!ownerId||!worldId||personalBlueprintBusy)return false;
  const sequence=++personalBlueprintReadSequence;personalBlueprintLoading=true;personalBlueprintMessage='Loading saved blueprints…';renderPersonalBlueprints();
  const current=()=>sequence===personalBlueprintReadSequence&&personalBlueprintContextIsCurrent(ownerId,worldId,generation);
  try{
    const result=await request('/blueprints');
    if(!current())return false;
    if(!Array.isArray(result?.blueprints)||!result.blueprints.every(item=>validPersonalBlueprint(item,ownerId,worldId)))throw new Error('invalid blueprint response');
    const preferredVersion=selectedPersonalBlueprintVersion;
    personalBlueprints=result.blueprints;
    if(!personalBlueprints.some(item=>item.id===selectedPersonalBlueprintId)){
      selectedPersonalBlueprintId=null;personalBlueprintVersionReadSequence++;personalBlueprintVersionLoading=false;personalBlueprintVersions=[];personalBlueprintVersionsBlueprintId=null;personalBlueprintVersionsCurrent=0;selectedPersonalBlueprintVersion=1;
    }else await refreshPersonalBlueprintVersions(selectedPersonalBlueprintId,preferredVersion);
    personalBlueprintLoadAttempted=true;
    if(personalBlueprintMessage==='Loading saved blueprints…')personalBlueprintMessage=personalBlueprints.length?'Saved blueprints loaded from this world.':'No saved blueprints yet.';
    return true;
  }catch{
    if(current()){personalBlueprintLoadAttempted=true;personalBlueprintMessage='Saved blueprints could not be loaded. Refresh to try again.';}
    return false;
  }finally{
    if(current()){personalBlueprintLoading=false;renderPersonalBlueprints();}
  }
}
function syncPersonalBlueprintContext(state){
  const ownerId=state?.me?.id,worldId=state?.worldId,access=state?.me?.role;
  if(typeof ownerId!=='string'||!ownerId||typeof worldId!=='string'||!worldId||!['viewer','builder','admin'].includes(access)){
    clearPersonalBlueprintState();return;
  }
  if(ownerId!==personalBlueprintOwnerId||worldId!==personalBlueprintWorldId){
    clearPersonalBlueprintState();personalBlueprintOwnerId=ownerId;personalBlueprintWorldId=worldId;
  }
  personalBlueprintRole=access;
  if(personalBlueprintPreview&&(personalBlueprintPreview.ownerId!==ownerId||personalBlueprintPreview.worldId!==worldId||!['builder','admin'].includes(access)))
    clearPersonalBlueprintPreview('Preview cleared because the world or permissions changed.');
  if(!personalBlueprintLoadAttempted&&!personalBlueprintLoading)return refreshPersonalBlueprints();
  renderPersonalBlueprints();
}
function validPersonalBlueprintPreview(result,blueprint,input){
  const value=result?.preview,apply=result?.apply;
  return personalBlueprintExact(value,['blueprintId','blueprintVersion','worldId','catalogVersion','anchor','rotation','objects'])&&
    value.blueprintId===blueprint.id&&value.blueprintVersion===blueprint.version&&value.worldId===input.worldId&&
    value.catalogVersion===input.catalogVersion&&personalBlueprintVector(value.anchor,-1000,1000)&&
    ['x','y','z'].every(axis=>value.anchor[axis]===input.anchor[axis])&&value.rotation===input.rotation&&
    Array.isArray(value.objects)&&value.objects.length===blueprint.members.length&&value.objects.every((item,index)=>{
      const source=blueprint.members[index],keys=['localId','objectType','position','size','color'];
      if(source.direction!==undefined)keys.push('direction');if(source.text!==undefined)keys.push('text');if(source.name!==undefined)keys.push('name');if(source.link!==undefined)keys.push('link');
      return personalBlueprintExact(item,keys)&&item.localId===source.localId&&item.objectType===source.objectType&&personalBlueprintVector(item.position,-1000,1000)&&
        personalBlueprintVector(item.size,.25,50)&&typeof item.color==='string'&&/^#[a-f0-9]{6}$/i.test(item.color)&&
        (item.direction===undefined||['north','east','south','west'].includes(item.direction))&&
        (item.text===undefined||(typeof item.text==='string'&&[...item.text].length<=240))&&
        (item.name===undefined||(typeof item.name==='string'&&[...item.name].length<=48))&&
        (item.link===undefined||(item.link&&typeof item.link==='object'&&!Array.isArray(item.link)));
    })&&personalBlueprintExact(apply,['operationId','worldId','catalogVersion','blueprintVersion','anchor','rotation'])&&
    personalProjectIdPattern.test(apply.operationId)&&apply.worldId===input.worldId&&apply.catalogVersion===input.catalogVersion&&
    apply.blueprintVersion===blueprint.version&&apply.rotation===input.rotation&&personalBlueprintVector(apply.anchor,-1000,1000)&&
    ['x','y','z'].every(axis=>apply.anchor[axis]===input.anchor[axis]);
}
function showPersonalBlueprintPreview(value,blueprint,ownerId,worldId,generation){
  clearPersonalBlueprintPreview();
  const session={blueprintId:blueprint.id,blueprintVersion:blueprint.version,memberCount:blueprint.members.length,worldId,ownerId,generation,catalogVersion:value.preview.catalogVersion,
    anchor:value.preview.anchor,rotation:value.preview.rotation,apply:value.apply||null,agentPreviewId:value.agentPreviewId||null,threadId:value.threadId||null,claiming:false,meshes:[],lampIds:[]};
  personalBlueprintPreview=session;
  try{
    for(const item of value.preview.objects){
      const object={id:'blueprint-preview:'+blueprint.id+':'+item.localId,type:item.objectType,position:item.position,size:item.size,color:item.color,
        ...(item.direction===undefined?{}:{direction:item.direction}),...(item.text===undefined?{}:{text:item.text}),...(item.name===undefined?{}:{name:item.name}),
        ...(item.objectType==='lamp'?{on:true,intensity:2,range:8}:{})};
      const mesh=objectMesh(object);
      mesh.traverse(child=>{if(!child.material)return;child.material=child.material.clone();child.material.color.set('#efbd61');child.material.transparent=true;child.material.opacity=.48;child.material.depthWrite=false;});
      session.meshes.push(mesh);scene.add(mesh);
      if(object.type==='lamp'&&typeof registerPreviewLampLight==='function'){
        if(!registerPreviewLampLight(object.id,object,mesh))throw new Error('lamp preview unavailable');
        session.lampIds.push(object.id);
      }
    }
    return true;
  }catch{clearPersonalBlueprintPreview('The local placement preview could not be displayed. No world change was sent.');return false;}
}
function showAgentPersonalBlueprintPreview(value,threadId){
  const ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,generation=worldConnectionGeneration;
  if(!value||!personalBlueprintExact(value,['action','previewId','blueprintId','blueprintVersion','worldId','catalogVersion','anchor','rotation','objects'])||
     value.action!=='preview'||!personalProjectIdPattern.test(value.previewId)||!personalProjectIdPattern.test(value.blueprintId)||
     !Number.isSafeInteger(value.blueprintVersion)||value.blueprintVersion<1||value.worldId!==worldId||value.catalogVersion!==worldState?.catalogVersion||
     !personalBlueprintVector(value.anchor,-1000,1000)||![0,90,180,270].includes(value.rotation)||!Array.isArray(value.objects)||
     value.objects.length<1||value.objects.length>32||typeof threadId!=='string'||!connected||settings.threadId!==threadId||
     !ownerId||worldState?.me?.id!==ownerId||worldState?.worldId!==worldId||!['builder','admin'].includes(personalBlueprintRole))return false;
  const members=value.objects.map((object,index)=>{
    if(!object||typeof object!=='object'||Array.isArray(object))return null;
    const keys=['objectType','position','size','color'];
    if(['stairs','ramp'].includes(object.objectType))keys.push('direction');
    if(object.objectType==='sign')keys.push('text');
    if(object.objectType==='beacon')keys.push('name');
    const member={localId:'m'+index,...object};
    return personalBlueprintExact(object,keys)&&validPersonalBlueprintMember(member,index)?member:null;
  });
  if(members.some(member=>!member))return false;
  const blueprint={id:value.blueprintId,version:value.blueprintVersion,members};
  const uiValue={preview:{blueprintId:value.blueprintId,blueprintVersion:value.blueprintVersion,worldId:value.worldId,
    catalogVersion:value.catalogVersion,anchor:value.anchor,rotation:value.rotation,objects:members},agentPreviewId:value.previewId,threadId};
  if(!showPersonalBlueprintPreview(uiValue,blueprint,ownerId,worldId,generation))return false;
  $('personal-blueprints').open=true;
  personalBlueprintMessage='Agent preview: blueprint '+value.blueprintId.slice(0,8)+' version '+value.blueprintVersion+'. Amber shapes are local only; nothing has changed on the server.';
  renderPersonalBlueprints();
  return true;
}
async function saveSelectedPersonalBlueprint(){
  const ids=[...selectedIds],ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,generation=worldConnectionGeneration;
  const state=worldState,objects=ids.map(id=>objectData.get(id)),selected=personalBlueprints.find(item=>item.id===selectedPersonalBlueprintId)||null;
  if(personalBlueprintBusy||personalBlueprintLoading||personalBlueprintVersionLoading||!ownerId||!worldId||!['builder','admin'].includes(personalBlueprintRole)||
     state?.me?.id!==ownerId||state?.worldId!==worldId||!Number.isSafeInteger(state?.catalogVersion)||state.catalogVersion<1||
     !Number.isSafeInteger(state?.revision)||state.revision<0||ids.length<1||ids.length>32||
     objects.length!==ids.length||objects.some(object=>object?.ownerId!==ownerId)||
     (selected&&(personalBlueprintVersionsBlueprintId!==selected.id||!Number.isSafeInteger(personalBlueprintVersionsCurrent))))return false;
  const expectedBlueprintVersion=personalBlueprintVersionsCurrent;
  personalBlueprintBusy=true;personalBlueprintMessage=selected?'Saving a new version of the selected blueprint…':'Saving the selected group privately…';renderPersonalBlueprints();
  try{
    const route=selected?'/blueprints/'+selected.id+'/versions':'/blueprints';
    const body={worldId,catalogVersion:state.catalogVersion,expectedRevision:state.revision,...(selected?{expectedBlueprintVersion}:{}),objectIds:ids};
    const result=await request(route,'POST',body);
    if(!personalBlueprintContextIsCurrent(ownerId,worldId,generation))return false;
    if(result?.blueprintRefused){personalBlueprintMessage=personalBlueprintRefusalMessage(result.error);return false;}
    let blueprintId,version;
    if(selected){
      if(!personalBlueprintExact(result,['blueprintId','version','sourceRevision','requiredCapabilities','members'])||result.blueprintId!==selected.id||
         result.version!==expectedBlueprintVersion+1||!Number.isSafeInteger(result.sourceRevision)||result.sourceRevision!==state.revision||
         !Array.isArray(result.requiredCapabilities)||!Array.isArray(result.members)||result.members.length!==ids.length||!result.members.every(validPersonalBlueprintMember))
        throw new Error('invalid blueprint version response');
      blueprintId=selected.id;version=result.version;
    }else{
      if(!validPersonalBlueprint(result,ownerId,worldId))throw new Error('invalid blueprint response');
      personalBlueprints=[result,...personalBlueprints.filter(item=>item.id!==result.id)];blueprintId=result.id;version=result.version;
    }
    selectedPersonalBlueprintId=blueprintId;selectedPersonalBlueprintVersion=version;personalBlueprintLoadAttempted=true;
    const versionsLoaded=await refreshPersonalBlueprintVersions(blueprintId,version);
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation))personalBlueprintMessage=versionsLoaded?
      (selected?'New blueprint version saved privately on the server.':'Blueprint saved privately on the server.'):
      'The save was accepted; refresh the version record before previewing it.';
    return versionsLoaded;
  }catch{
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation))personalBlueprintMessage='The save outcome could not be confirmed. Refresh the list before trying again.';
    return false;
  }finally{
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation)){personalBlueprintBusy=false;renderPersonalBlueprints();}
  }
}
async function previewPersonalBlueprintPlacement(event){
  event.preventDefault();
  const savedBlueprint=personalBlueprints.find(item=>item.id===selectedPersonalBlueprintId),version=selectedPersonalBlueprintVersionRecord();
  const blueprint=savedBlueprint&&version?{...savedBlueprint,version:version.version,sourceRevision:version.sourceRevision,
    requiredCapabilities:version.requiredCapabilities,members:version.members}:null;
  const ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,generation=worldConnectionGeneration;
  if(personalBlueprintBusy||personalBlueprintLoading||personalBlueprintVersionLoading||readPendingPersonalBlueprint()||!blueprint||!worldState||!['builder','admin'].includes(personalBlueprintRole)||
     worldState.me?.id!==ownerId||worldState.worldId!==worldId||!Number.isSafeInteger(worldState.catalogVersion))return false;
  const values=['x','y','z'].map(axis=>$('personal-blueprint-anchor-'+axis).value);
  if(values.some(value=>value===''||!Number.isFinite(Number(value))||Number(value)<-1000||Number(value)>1000)){
    personalBlueprintMessage='Enter an anchor from -1,000 to 1,000 on each axis.';renderPersonalBlueprints();return false;
  }
  const input={worldId,catalogVersion:worldState.catalogVersion,blueprintVersion:blueprint.version,
    anchor:Object.fromEntries(['x','y','z'].map((axis,index)=>[axis,Number(values[index])])),rotation:Number($('personal-blueprint-rotation').value)};
  if(![0,90,180,270].includes(input.rotation)){personalBlueprintMessage='Choose a rotation of 0, 90, 180, or 270 degrees.';renderPersonalBlueprints();return false;}
  personalBlueprintBusy=true;personalBlueprintMessage='Checking a local placement preview…';renderPersonalBlueprints();
  try{
    const result=await request('/blueprints/'+blueprint.id+'/preview','POST',input);
    if(!personalBlueprintContextIsCurrent(ownerId,worldId,generation)||worldState?.catalogVersion!==input.catalogVersion)return false;
    if(result?.blueprintRefused){personalBlueprintMessage=personalBlueprintRefusalMessage(result.error);return false;}
    if(!validPersonalBlueprintPreview(result,blueprint,input))throw new Error('invalid preview response');
    if(!showPersonalBlueprintPreview(result,blueprint,ownerId,worldId,generation))return false;
    personalBlueprintMessage='Amber shapes are a local preview only. Nothing has changed on the server.';
    return true;
  }catch{
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation))personalBlueprintMessage='The server could not confirm a safe placement preview. No world change was sent.';
    return false;
  }finally{
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation)){personalBlueprintBusy=false;renderPersonalBlueprints();}
  }
}
function validPersonalBlueprintReceipt(result,pending){
  return personalBlueprintExact(result,['blueprintId','operationId','revision','objectIds'])&&result.blueprintId===pending.blueprintId&&
    result.operationId===pending.body.operationId&&Number.isSafeInteger(result.revision)&&result.revision>=0&&Array.isArray(result.objectIds)&&
    result.objectIds.length===pending.memberCount&&new Set(result.objectIds).size===pending.memberCount&&result.objectIds.every(id=>personalProjectIdPattern.test(id));
}
async function submitPendingPersonalBlueprint(pending,resuming=false,receiptOnly=false){
  const ownerId=personalBlueprintOwnerId,worldId=personalBlueprintWorldId,generation=worldConnectionGeneration;
  if(!ownerId||!worldId||(!(resuming&&pending?.lab)&&!['builder','admin'].includes(personalBlueprintRole))||worldState?.me?.id!==ownerId||
     worldState?.worldId!==worldId||pending?.invalid||!validPendingPersonalBlueprint(pending,worldId)||personalBlueprintBusy)return false;
  personalBlueprintBusy=true;personalBlueprintMessage='Submitting one placement operation…';renderPersonalBlueprints();
  try{
    if(resuming&&pending.lab){
      const {blueprintId,lab,body}=pending;
      const history=await request('/blueprints/'+blueprintId+'/versions');
      if(!validPersonalBlueprintVersions(history,blueprintId))throw Error();
      const [v1]=history.versions;
      const current=()=>personalBlueprintContextIsCurrent(ownerId,worldId,generation)&&
        worldState?.me?.id===ownerId&&worldState.worldId===worldId&&
        readPendingPersonalBlueprint(ownerId,worldId,receiptOnly)?.body?.operationId===body.operationId;
      if(!current())return false;
      // A matching receipt makes the exact POST a replay, even after a new version.
      if(!v1.verificationEvidence.some(item=>item.operationId===body.operationId)){
        if(receiptOnly){personalBlueprintMessage='No matching receipt yet. Nothing sent.';return false;}
        const [{projects},state]=await Promise.all([request('/projects'),request('/state')]);
        if(!current())return false;
        const project=projects.find(p=>p.id===lab.projectId);
        // Immutable v1 captured both objects at sourceRevision. Any edit advances the world revision.
        if(history.currentVersion!==1||v1.verificationEvidence.length||state.revision!==v1.sourceRevision||worldState.revision!==v1.sourceRevision||
           state.worldId!==worldId||state.me.id!==ownerId||state.me.role!==lab.role||personalBlueprintRole!==lab.role||
           state.catalogVersion!==body.catalogVersion||state.onlinePlayerIds.some(id=>id!==ownerId)||
           !state.activations.some(a=>a.capabilityId==='lamp'&&a.action==='build'&&a.actionVersion===1&&a.catalogVersion===body.catalogVersion)||
           !validPersonalProject(project,ownerId,worldId)||project.status!=='active'||project.revision!==lab.revision||
           project.operations.length!==2||project.operations[1].id!==lab.pairId||selectedPersonalProjectId!==lab.projectId){
          // Keep late receipt recovery separate so a stale proposal cannot lock manual placement.
          if(!readPendingPersonalBlueprint(ownerId,worldId,true)){
            localStorage.setItem(personalBlueprintPendingKey(ownerId,worldId,true),JSON.stringify(pending));
            clearPendingPersonalBlueprint(ownerId,worldId);
          }
          personalBlueprintMessage='Placement expired. Nothing sent.';
          return false;
        }
      }
    }
    const result=await request('/blueprints/'+pending.blueprintId+'/apply','POST',pending.body);
    if(!personalBlueprintContextIsCurrent(ownerId,worldId,generation))return false;
    if(result?.blueprintRefused){
      if(resuming)personalBlueprintMessage='The previous placement is still unconfirmed. Recovery was kept; inspect the world before trying again.';
      else{
        if(result.error!=='conflict')clearPendingPersonalBlueprint(ownerId,worldId);
        personalBlueprintMessage=result.error==='conflict'?'The operation ID conflicts with another request. Inspect the world before starting a placement.':personalBlueprintRefusalMessage(result.error);
      }
      clearPersonalBlueprintPreview();
      return false;
    }
    if(!validPersonalBlueprintReceipt(result,pending))throw new Error('invalid placement receipt');
    clearPendingPersonalBlueprint(ownerId,worldId,receiptOnly);clearPersonalBlueprintPreview();
    if(personalBlueprints.some(item=>item.id===pending.blueprintId)){
      selectedPersonalBlueprintId=pending.blueprintId;selectedPersonalBlueprintVersion=pending.body.blueprintVersion;
      const versionsLoaded=await refreshPersonalBlueprintVersions(pending.blueprintId,pending.body.blueprintVersion);
      if(!personalBlueprintContextIsCurrent(ownerId,worldId,generation))return false;
      personalBlueprintMessage=versionsLoaded?'The complete group placement is confirmed.':'The complete group placement is confirmed; its server version record could not be refreshed.';
    }else personalBlueprintMessage='The complete group placement is confirmed.';
    return true;
  }catch{
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation))
      personalBlueprintMessage='Placement outcome is unknown. Resume the same placement; no new operation was created.';
    return false;
  }finally{
    if(personalBlueprintContextIsCurrent(ownerId,worldId,generation)){personalBlueprintBusy=false;renderPersonalBlueprints();}
  }
}
async function applyPersonalBlueprintPlacement(){
  const preview=personalBlueprintPreview,pending=readPendingPersonalBlueprint();
  if(!preview||pending||personalBlueprintBusy||preview.claiming||!['builder','admin'].includes(personalBlueprintRole)||
     worldState?.me?.id!==preview.ownerId||worldState?.worldId!==preview.worldId)return false;
  if(!personalBlueprintContextIsCurrent(preview.ownerId,preview.worldId,preview.generation)||worldState?.catalogVersion!==preview.catalogVersion){
    clearPersonalBlueprintPreview('The world or catalog changed. Preview the placement again.');return false;
  }
  let body=preview.apply;
  if(preview.claimCopy){
    preview.claiming=true;renderPersonalBlueprints();
    try{
      if(!await preview.claimCopy()||personalBlueprintPreview!==preview||readPendingPersonalBlueprint()||
         personalBlueprintBusy||!['builder','admin'].includes(personalBlueprintRole)||
         !personalBlueprintContextIsCurrent(preview.ownerId,preview.worldId,preview.generation)){
        if(personalBlueprintPreview===preview)clearPersonalBlueprintPreview('Placement expired. No Apply sent.');
        return false;
      }
    }catch{
      if(personalBlueprintPreview===preview)clearPersonalBlueprintPreview('Placement could not be confirmed. No Apply sent.');
      return false;
    }
  }
  if(preview.agentPreviewId){
    if(!connected||settings.threadId!==preview.threadId){clearPersonalBlueprintPreview('The conversation changed. Request a fresh blueprint preview.');return false;}
    preview.claiming=true;renderPersonalBlueprints();
    try{
      const decision=await bridge.decideBuildPreview(preview.agentPreviewId,'apply',preview.threadId);
      if(personalBlueprintPreview!==preview||!connected||settings.threadId!==preview.threadId||
         !personalBlueprintContextIsCurrent(preview.ownerId,preview.worldId,preview.generation)||worldState?.me?.id!==preview.ownerId||
         worldState?.worldId!==preview.worldId||worldState?.catalogVersion!==preview.catalogVersion||!['builder','admin'].includes(personalBlueprintRole)||
         !personalBlueprintExact(decision,['blueprintApply','blueprintId','memberCount','body'])||decision.blueprintApply!==true||
         decision.blueprintId!==preview.blueprintId||decision.memberCount!==preview.memberCount||!validPersonalBlueprintApplyBody(decision.body,preview.worldId)||
         decision.body.blueprintVersion!==preview.blueprintVersion||decision.body.catalogVersion!==preview.catalogVersion||
         decision.body.rotation!==preview.rotation||!['x','y','z'].every(axis=>decision.body.anchor[axis]===preview.anchor[axis]))
        throw new Error('Stale or invalid blueprint decision.');
      body=decision.body;
    }catch{
      if(personalBlueprintPreview===preview)clearPersonalBlueprintPreview('The proposed Apply could not be prepared. No placement was sent; request a fresh preview.');
      return false;
    }finally{
      preview.claiming=false;if(personalBlueprintPreview===preview)renderPersonalBlueprints();
    }
  }
  const record={blueprintId:preview.blueprintId,memberCount:preview.memberCount,body};
  if(preview.claimCopy)record.lab=preview.lab;
  try{localStorage.setItem(personalBlueprintPendingKey(preview.ownerId,preview.worldId),JSON.stringify(record));}
  catch{
    if(preview.agentPreviewId||preview.claimCopy)clearPersonalBlueprintPreview('Recovery information could not be saved. No placement was sent; request a fresh preview.');
    else{personalBlueprintMessage='Recovery data could not be saved. No placement was sent.';renderPersonalBlueprints();}
    return false;
  }
  if(preview.claimCopy){
    preview.discardCopy=null;
    preview.submittedCopy();
  }
  clearPersonalBlueprintPreview();return submitPendingPersonalBlueprint(record);
}
async function resumePendingPersonalBlueprint(){
  const active=readPendingPersonalBlueprint(),pending=active||readLabReceiptPending(),receiptOnly=!active;
  if(!pending||pending.invalid||(receiptOnly&&(!pending.lab||personalBlueprintPreview)))return false;
  return submitPendingPersonalBlueprint(pending,true,receiptOnly);
}
async function cancelPersonalBlueprintPlacement(){
  const preview=personalBlueprintPreview;if(!preview)return;
  clearPersonalBlueprintPreview('Preview cancelled. No world change was sent.');
  if(preview.agentPreviewId&&settings.threadId===preview.threadId)try{await bridge?.decideBuildPreview(preview.agentPreviewId,'cancel',preview.threadId);}catch{}
}
$('personal-blueprint-save').addEventListener('click',saveSelectedPersonalBlueprint);
$('personal-blueprint-select').addEventListener('change',async()=>{
  const id=$('personal-blueprint-select').value;
  if(typeof discardOpenCodeCopy==='function')discardOpenCodeCopy();
  selectedPersonalBlueprintId=personalBlueprints.some(item=>item.id===id)?id:null;
  personalBlueprintVersionReadSequence++;personalBlueprintVersionLoading=false;
  selectedPersonalBlueprintVersion=1;personalBlueprintVersions=[];personalBlueprintVersionsBlueprintId=null;personalBlueprintVersionsCurrent=0;
  clearPersonalBlueprintPreview('Preview cleared because the selected blueprint changed.');renderPersonalBlueprints();
  if(selectedPersonalBlueprintId)await refreshPersonalBlueprintVersions(selectedPersonalBlueprintId);
});
$('personal-blueprint-version-select').addEventListener('change',()=>{
  const version=Number($('personal-blueprint-version-select').value);
  if(typeof discardOpenCodeCopy==='function')discardOpenCodeCopy();
  if(!personalBlueprintVersions.some(item=>item.version===version))return;
  selectedPersonalBlueprintVersion=version;clearPersonalBlueprintPreview('Preview cleared because the blueprint version changed.');renderPersonalBlueprints();
});
$('personal-blueprint-form').addEventListener('submit',previewPersonalBlueprintPlacement);
for(const id of ['personal-blueprint-anchor-x','personal-blueprint-anchor-y','personal-blueprint-anchor-z','personal-blueprint-rotation'])
  $(id).addEventListener('input',()=>{if(personalBlueprintPreview)clearPersonalBlueprintPreview('Preview cleared because the anchor or rotation changed.');});
$('personal-blueprint-apply').addEventListener('click',applyPersonalBlueprintPlacement);
$('personal-blueprint-cancel').addEventListener('click',cancelPersonalBlueprintPlacement);
$('personal-blueprint-resume').addEventListener('click',resumePendingPersonalBlueprint);
$('personal-blueprint-refresh').addEventListener('click',refreshPersonalBlueprints);

const positionKeyCoordinate = value => value === PLAYER_BOUNDARY ? 'edge+' : value === -PLAYER_BOUNDARY ? 'edge-' : value.toFixed(2);
function positionKey(position) { return `${positionKeyCoordinate(position.x)},${position.y.toFixed(8)},${positionKeyCoordinate(position.z)}`; }
let lastPosition = '';
// A failed smoke callback must never alter input or movement behavior.
function traceSmokeJump(event, value, details) {
  try { window.__TUS_SMOKE_JUMP_TRACE?.(event, value, details); } catch {}
}
function currentSmokeMovementFrame() {
  const trace = window.__TUS_SMOKE_JUMP_TRACE_STATE;
  if (trace?.active !== true || trace.captureRafFrames !== true) return null;
  const frame = latestSmokeMovementFrame;
  return frame && frame.at >= trace.startedAt ? frame : null;
}
function updatePlayerPresentation() {
  player.position.set(playerPosition.x, playerPosition.y, playerPosition.z);
  $('coordinates').textContent = `X ${playerPosition.x.toFixed(1)} · Y ${playerPosition.y.toFixed(1)} · Z ${playerPosition.z.toFixed(1)}`;
}
async function syncPosition() {
  const position = { ...playerPosition }, key = positionKey(playerPosition), generation = settingsGeneration, movementVersion = localMovementVersion, jump = jumpRequested;
  const requestAt = performance.now(), rafEpoch = movementFrameEpoch;
  const fallbackSync = lastMovementSyncFrameEpoch === rafEpoch && playerVelocityY !== 0;
  let fallbackStepApplied = false;
  if (fallbackSync) {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || Boolean(document.querySelector('dialog[open]'));
    let x = !typing && document.hasFocus() ? Number(keys.has('d')) - Number(keys.has('a')) : 0;
    let z = !typing && document.hasFocus() ? Number(keys.has('s')) - Number(keys.has('w')) : 0;
    const length = Math.hypot(x, z);
    if (length && lastMovementSyncAt !== null) {
      x /= length; z /= length;
      const dt = Math.min(.25, Math.max(0, (requestAt - lastMovementSyncAt) / 1000));
      if (dt > 0) {
        position.x += x * dt * WALK_SPEED;
        position.z += z * dt * WALK_SPEED;
        fallbackStepApplied = true;
      }
    }
  }
  const traceActive = window.__TUS_SMOKE_JUMP_TRACE_STATE?.active === true;
  if (moveRunning) { traceSmokeJump('move.skip', 'move-running', { movementFrame: currentSmokeMovementFrame() }); return; }
  if (key === lastPosition && !jump && playerVelocityY === 0) { traceSmokeJump('move.skip', 'stationary', { movementFrame: currentSmokeMovementFrame() }); return; }
  if (!meId) { traceSmokeJump('move.skip', 'no-player', { movementFrame: currentSmokeMovementFrame() }); return; }
  if (!bridge) { traceSmokeJump('move.skip', 'no-bridge', { movementFrame: currentSmokeMovementFrame() }); return; }
  const requestId = traceActive ? ++smokeMoveRequestSequence : null;
  const requestFrame = traceActive ? currentSmokeMovementFrame() : null;
  moveRunning = true;
  lastMovementSyncFrameEpoch = rafEpoch; lastMovementSyncAt = requestAt;
  let responseFrame = null;
  try {
    traceSmokeJump('move.jump', jump, {
      requestId, movementFrame: requestFrame,
      position: {
        x: Number.isFinite(position.x) ? position.x : null,
        y: Number.isFinite(position.y) ? position.y : null,
        z: Number.isFinite(position.z) ? position.z : null,
      },
    });
    const result = await request('/command', 'POST', { type: 'move', position, jump });
    responseFrame = currentSmokeMovementFrame();
    let responseOutcome, clientApplied = false;
    if (generation === settingsGeneration && !result.error && Number.isSafeInteger(result.revision) && result.revision >= latestStateRevision) {
      latestStateRevision = result.revision;
      if (movementVersion === localMovementVersion && result.position) {
        playerPosition = result.position;
        playerVelocityY = result.velocityY ?? 0;
        clientApplied = true;
        // This server fallback already advanced the idle RAF interval.
        if (fallbackStepApplied) {
          clock.getDelta();
          updatePlayerPresentation();
        }
      }
      if (jump) jumpRequested = false;
      lastPosition = positionKey(result.position ?? position);
      responseOutcome = 'accepted';
    } else if (generation === settingsGeneration && !result.error && Number.isSafeInteger(result.revision) && movementVersion === localMovementVersion) {
      lastPosition = positionKey(playerPosition);
      responseOutcome = 'stale';
    } else {
      responseOutcome = result.error ? 'rejected' : 'stale';
    }
    traceSmokeJump('move.result', responseOutcome, {
      requestId, requestFrameId: requestFrame?.frameId ?? null, responseFrameId: responseFrame?.frameId ?? null,
      requestMovementVersion: movementVersion, responseMovementVersion: localMovementVersion,
      revision: Number.isSafeInteger(result.revision) ? result.revision : null,
      position: {
        x: Number.isFinite(result.position?.x) ? result.position.x : null,
        y: Number.isFinite(result.position?.y) ? result.position.y : null,
        z: Number.isFinite(result.position?.z) ? result.position.z : null,
      },
      clientApplied,
    });
    if (jump) traceSmokeJump('move.jump-response', {
      requestId, requestFrameId: requestFrame?.frameId ?? null, responseFrameId: responseFrame?.frameId ?? null,
      postAttempted: true, responseReceived: true, outcome: responseOutcome, serverPosition: result.position,
      serverVelocityY: result.velocityY, serverRevision: result.revision, clientApplied,
    });
  } catch {
    responseFrame = currentSmokeMovementFrame();
    if (jump) traceSmokeJump('move.jump-response', {
      requestId, requestFrameId: requestFrame?.frameId ?? null, responseFrameId: responseFrame?.frameId ?? null,
      postAttempted: true, responseReceived: false, outcome: 'request-failed', clientApplied: false,
    });
    traceSmokeJump('move.result', 'request-failed', {
      requestId, requestFrameId: requestFrame?.frameId ?? null, responseFrameId: responseFrame?.frameId ?? null,
      requestMovementVersion: movementVersion, responseMovementVersion: localMovementVersion,
    });
    /* The status poll reports connectivity failures. */
  } finally { moveRunning = false; }
}
async function command(body) { const result = await request('/command', 'POST', body); if (result.error) throw new Error(result.message || result.error); await poll(); return result; }

async function applyInteractiveAction(object, body) {
  if (editing) return;
  editing = true;
  for (const id of ['edit-open','edit-close','edit-use-button','edit-lamp-on','edit-lamp-off','edit-button-rule-preview','edit-button-rule-apply','edit-button-rule-cancel','edit-stop-button-rule']) $(id).disabled = true;
  const generation = settingsGeneration;
  try {
    const result = await command(body);
    if (generation !== settingsGeneration) return false;
    if (result.object) objectData.set(result.object.id, result.object);
    if (result.button) objectData.set(result.button.id, result.button);
    feedback('Interactive action applied.');
    return true;
  } catch (error) {
    if (generation === settingsGeneration) feedback(error.message + ' Refresh world state before retrying.', true);
    return false;
  } finally {
    editing = false;
    if (inspectorBase?.id === object.id && generation === settingsGeneration) fillInspector(objectData.get(object.id) ?? object);
  }
}
$('edit-open').addEventListener('click', () => {
  const object=inspectorBase&&(objectData.get(inspectorBase.id)??inspectorBase);
  if(object&&['door','gate'].includes(object.type))return applyInteractiveAction(object,{type:'set_state',id:object.id,state:'open',expectedVersion:object.version});
});
$('edit-close').addEventListener('click', () => {
  const object=inspectorBase&&(objectData.get(inspectorBase.id)??inspectorBase);
  if(object&&['door','gate'].includes(object.type))return applyInteractiveAction(object,{type:'set_state',id:object.id,state:'closed',expectedVersion:object.version});
});
$('edit-use-button').addEventListener('click', () => {
  const button=inspectorBase&&(objectData.get(inspectorBase.id)??inspectorBase);
  if(!button||button.type!=='button')return;
  if(button.rule&&!button.rule.enabled){feedback('This lamp timer is stopped. Preview and apply it before using the button.',true);return;}
  const target=(worldState.objects||[]).find(item=>item.id===(button.rule?.lampId??button.targetId)&&(button.rule?item.type==='lamp':['door','gate'].includes(item.type)));
  if(!target){feedback('The button target is missing. Refresh the world before retrying.',true);return;}
  return applyInteractiveAction(button,{type:'use',id:button.id,expectedVersion:button.version,expectedTargetVersion:target.version});
});
function previewButtonLampRule() {
  const button=selectedId&&(objectData.get(selectedId)??inspectorBase),lampId=$('edit-button-rule-lamp').value;
  const lamp=(worldState.objects||[]).find(item=>item.id===lampId&&item.type==='lamp'),durationSeconds=Number($('edit-button-rule-duration').value);
  const canUse=item=>role==='admin'||item.ownerId===meId||item.usePolicy==='all_players';
  const status=$('edit-button-rule-preview-status');
  if(!button||button.type!=='button'||selectedIds.size!==1){status.textContent='Select one button before previewing a lamp timer.';return;}
  if(role!=='admin'&&button.ownerId!==meId){status.textContent='Only the button owner or an admin can configure its lamp timer.';return;}
  const baseline=inspectorBase?.id===button.id?inspectorBase:button;
  if($('edit-color').value!==baseline.color||$('edit-use-policy').value!==baseline.usePolicy||$('edit-target-state').value!==baseline.targetState||
      ['position','size'].some(field=>['x','y','z'].some(axis=>Number($('edit-'+field+'-'+axis).value)!==baseline[field][axis]))){
    status.textContent='Apply or reset the other button edits before previewing its lamp timer.';return;
  }
  if(button.targetId!=null||$('edit-target-id').value){status.textContent='A lamp timer can only be previewed for a button without a door or gate target.';return;}
  if(!lamp){status.textContent='Choose an existing lamp.';return;}
  if(!canUse(lamp)){status.textContent='You do not have permission to configure this lamp.';return;}
  if(!Number.isSafeInteger(durationSeconds)||durationSeconds<1||durationSeconds>86400){status.textContent='Enter a whole number of seconds from 1 to 86400.';return;}
  buttonRulePreview={buttonId:button.id,lampId,durationSeconds,buttonVersion:button.version,lampVersion:lamp.version,
    expectedRule:structuredClone(button.rule??null),worldId:worldState.worldId,actorId:meId,role,settingsGeneration,worldConnectionGeneration};
  $('edit-button-rule-preview').hidden=true;$('edit-button-rule-apply').hidden=false;$('edit-button-rule-cancel').hidden=false;
  status.textContent='Local preview only: the button will turn the selected lamp on for '+durationSeconds+' seconds. Apply uses button version '+button.version+' and lamp version '+lamp.version+'; the shared world is unchanged.';
}
async function applyButtonLampRulePreview() {
  const preview=buttonRulePreview;
  if(!preview||editing)return;
  const button=objectData.get(preview.buttonId),lamp=objectData.get(preview.lampId),durationSeconds=Number($('edit-button-rule-duration').value);
  if(!buttonLampRulePreviewCurrent(worldState,preview)||$('edit-button-rule-lamp').value!==preview.lampId||durationSeconds!==preview.durationSeconds||
      (role!=='admin'&&button?.ownerId!==meId)||(role!=='admin'&&lamp?.ownerId!==meId&&lamp?.usePolicy!=='all_players')){
    clearButtonLampRulePreview('The button, lamp, permissions, or world changed. Preview again before applying.');
    return;
  }
  const generation=settingsGeneration,connectionGeneration=worldConnectionGeneration;
  const body={type:'update',id:button.id,rule:{lampId:lamp.id,durationSeconds:preview.durationSeconds,enabled:true},
    expectedVersion:preview.buttonVersion,expectedTargetVersion:preview.lampVersion,expected:{rule:structuredClone(preview.expectedRule)}};
  buttonRulePreview=null;$('edit-button-rule-preview').hidden=false;$('edit-button-rule-apply').hidden=true;$('edit-button-rule-cancel').hidden=true;
  $('edit-button-rule-preview-status').textContent='Applying the versioned rule once…';
  const applied=await applyInteractiveAction(button,body);
  if(generation!==settingsGeneration||connectionGeneration!==worldConnectionGeneration)return;
  $('edit-button-rule-preview-status').textContent=applied?'Lamp timer rule saved.':'Apply response was not confirmed. The rule may have been saved; refresh world state before retrying.';
}
$('edit-button-rule-preview').addEventListener('click',previewButtonLampRule);
$('edit-button-rule-apply').addEventListener('click',applyButtonLampRulePreview);
$('edit-button-rule-cancel').addEventListener('click',()=>clearButtonLampRulePreview('Local preview cancelled; the shared world was not changed.'));
$('edit-stop-button-rule').addEventListener('click',()=>{
  const button=inspectorBase&&(objectData.get(inspectorBase.id)??inspectorBase);
  if(button?.type==='button'&&button.rule)return applyInteractiveAction(button,{type:'stop_rule',id:button.id,expectedVersion:button.version});
});

$('edit-lamp-on').addEventListener('click',()=>{const lamp=inspectorBase&&(objectData.get(inspectorBase.id)??inspectorBase);if(lamp?.type==='lamp')return applyInteractiveAction(lamp,{type:'set_state',id:lamp.id,state:'on',expectedVersion:lamp.version});});
$('edit-lamp-off').addEventListener('click',()=>{const lamp=inspectorBase&&(objectData.get(inspectorBase.id)??inspectorBase);if(lamp?.type==='lamp')return applyInteractiveAction(lamp,{type:'set_state',id:lamp.id,state:'off',expectedVersion:lamp.version});});

for (const button of document.querySelectorAll('[data-kind]')) button.addEventListener('click', () => {
  if (editing) return;
  selectedKind = button.dataset.kind; selectedPreset = button.dataset.preset || selectedKind;
  document.querySelectorAll('[data-kind]').forEach(el => el.classList.toggle('selected', el === button));
  const directional = selectedKind === 'stairs' || selectedKind === 'ramp';
  $('build-direction-row').hidden = !directional; $('build-direction').disabled = !directional;
  const sign=selectedKind==='sign',beacon=selectedKind==='beacon';
  $('build-sign-row').hidden=!sign;$('build-sign-text').disabled=!sign;$('build-sign-text').required=sign;
  $('build-beacon-row').hidden=!beacon;$('build-beacon-name').disabled=!beacon;$('build-beacon-name').required=beacon;
  clearBuildPreview();
});
$('build-form').addEventListener('submit', event => { event.preventDefault(); previewSelectedBuild(); });
$('build-project-criterion').addEventListener('change',updateBuildProjectTarget);
$('build-apply').addEventListener('click', applyBuildPreview);
$('build-save-step').addEventListener('click',()=>saveLampStep(buildPreview));
$('build-cancel').addEventListener('click', () => {
  if (editing) return;
  const attempted = buildPreview?.attempted === true;
  clearBuildPreview();
  feedback(attempted
    ? 'Only the local preview was cleared. The build may have been saved. Check the shared world before trying again.'
    : 'Build preview cancelled; the shared world was not changed.', attempted);
});
async function removeSelectedShape() {
  if(!selectedId||selectedIds.size!==1)return;
  const id=selectedId,generation=worldConnectionGeneration,key=pendingRemovalKey(id,generation),movementVersion=localMovementVersion;
  if(pendingRemovals.has(key))return;
  const beforeRevision=Number.isSafeInteger(worldState?.revision)?worldState.revision:latestStateRevision;
  const pending={id,generation,beforeRevision,afterReadSequence:worldStateRequestSequence,status:'posting',revision:null,movementVersion};
  pendingRemovals.set(key,pending);updateRemoveButton();
  try{
    const result=await request('/command','POST',{type:'remove',id});
    if(generation!==worldConnectionGeneration)return;
    if(result?.commandRefused===true&&typeof result.error==='string'){
      pending.status='refused';pending.afterReadSequence=worldStateRequestSequence;
      feedback(typeof result.message==='string'&&result.message?result.message:result.error,true);
      return;
    }
    if(result?.error)throw new Error('unconfirmed');
    if(!Number.isSafeInteger(result?.revision)||result.revision<0){
      pending.status='unknown';pending.afterReadSequence=worldStateRequestSequence;
      feedback('The remove outcome is unknown. No retry was sent; wait for a fresh world state before trying again.',true);
      return;
    }
    pending.status='accepted';pending.revision=result.revision;pending.afterReadSequence=worldStateRequestSequence;
    await pollAfterRemoval(pending.afterReadSequence,generation);
    if(generation!==worldConnectionGeneration)return;
    if(pendingRemovals.has(key))feedback('The server accepted removal, but the displayed world has not confirmed it. No retry was sent.');
  }catch{
    if(generation!==worldConnectionGeneration)return;
    if(pending.status==='posting'){pending.status='unknown';pending.afterReadSequence=worldStateRequestSequence;}
    feedback(pending.status==='accepted'
      ?'The server accepted removal, but the displayed world has not confirmed it. No retry was sent.'
      :'The remove outcome is unknown. No retry was sent; wait for a fresh world state before trying again.',pending.status!=='accepted');
  }finally{
    if(generation===worldConnectionGeneration)updateRemoveButton();
  }
}
$('remove').addEventListener('click',removeSelectedShape);
$('move-grid-step').disabled = !$('move-snap-enabled').checked;
$('move-snap-enabled').addEventListener('change', () => { $('move-grid-step').disabled = !$('move-snap-enabled').checked; refreshMovePreview(); });
$('move-grid-step').addEventListener('input', refreshMovePreview);
$('move-cancel').addEventListener('click', cancelMovePreview);
$('box-select-toggle').addEventListener('click', () => setBoxSelectionMode(!boxSelectMode));
async function applyGroupMove() {
  const draft = movePreview;
  if (!draft || draft.objects?.length < 2 || !draft.changes?.length || editing) return;
  const generation = settingsGeneration, button = $('group-move-apply');
  button.disabled = true; editing = true;
  const matches = objects => draft.changes.every(change => {
    const object = objects.find(item => item.id === change.id);
    return object && ['x','y','z'].every(axis => object.position[axis] === change.position[axis]);
  });
  try {
    const result = await command({type:'move_group',changes:draft.changes});
    if (generation !== settingsGeneration) return;
    if (!Array.isArray(result.objects) || !matches(result.objects)) throw new Error('The server response did not confirm every moved shape.');
    clearMovePreview(); $('group-move-status').textContent = 'The server confirmed all ' + draft.objects.length + ' shapes moved in one update.';
    feedback('Group move saved on the server.');
  } catch (error) {
    if (generation !== settingsGeneration) return;
    let confirmed = false, stateRead = false;
    try {
      const snapshot = await request('/state');
      if (generation !== settingsGeneration) return;
      if (snapshot.error) throw new Error(snapshot.message || snapshot.error);
      renderWorld(snapshot); stateRead = true; confirmed = matches(snapshot.objects);
    } catch { /* Do not retry an operation whose outcome is unknown. */ }
    clearMovePreview();
    $('group-move-status').textContent = confirmed
      ? 'The refreshed server state confirms every shape moved; no retry was sent.'
      : error.message + (stateRead ? ' The group was not confirmed at its target. Review the world and create a new preview; no retry was sent.' : ' The outcome is unknown. Refresh the world before trying again; no retry was sent.');
    feedback($('group-move-status').textContent,!confirmed);
  } finally {
    editing = false; button.disabled = !movePreview;
  }
}
$('group-move-apply').addEventListener('click', applyGroupMove);
$('edit-form').addEventListener('input', event => {
  const id = event?.target?.id;
  if (!id?.startsWith('edit-position-') && !id?.startsWith('edit-size-') && !['edit-color', 'edit-blocks-movement', 'edit-supports-player','edit-sign-text','edit-beacon-name','edit-use-policy','edit-target-id','edit-target-state','edit-lamp-intensity','edit-lamp-range','edit-button-rule-lamp','edit-button-rule-duration'].includes(id)) return;
  inspectorDirty = true;
  if(['edit-target-id','edit-button-rule-lamp','edit-button-rule-duration'].includes(id))clearButtonLampRulePreview('Local timer preview discarded because its settings changed.');
  if (id.startsWith('edit-position-')) updateMovePreviewFromInspector();
});
$('edit-reset').addEventListener('click', () => { if (movePreview || dragCandidate) cancelMovePreview(); else fillInspector(objectData.get(selectedId)); });
$('edit-form').addEventListener('submit', async event => {
  event.preventDefault(); if (!selectedId || !inspectorBase || editing) return;
  const id = selectedId, baseline = inspectorBase, current = objectData.get(id), body = { type: 'update', id };
  for (const field of ['position', 'size']) {
    const value = Object.fromEntries(['x', 'y', 'z'].map(axis => [axis, Number($(`edit-${field}-${axis}`).value)]));
    if (JSON.stringify(value) !== JSON.stringify(baseline[field])) body[field] = value;
  }
  if ($('edit-color').value !== baseline.color) body.color = $('edit-color').value;
  if(baseline.type==='sign'&&$('edit-sign-text').value!==baseline.text)body.text=$('edit-sign-text').value;
  if(baseline.type==='beacon'&&$('edit-beacon-name').value!==baseline.name)body.name=$('edit-beacon-name').value;
  if(baseline.type==='lamp')for(const field of ['intensity','range']){const value=Number($('edit-lamp-'+field).value);if(value!==baseline[field])body[field]=value;}
  if (!['door','gate','button','lamp'].includes(baseline.type)) for (const [field, input] of [['blocksMovement', 'edit-blocks-movement'], ['supportsPlayer', 'edit-supports-player']]) {
    const checked = $(input).checked;
    if (checked !== baseline[field]) body[field] = checked;
  }
  if(['door','gate','button','lamp'].includes(baseline.type)&&$('edit-use-policy').value!==baseline.usePolicy)body.usePolicy=$('edit-use-policy').value;
  if(baseline.type==='button'){
    const targetId=$('edit-target-id').value||null,targetState=$('edit-target-state').value;
    if(targetId!==baseline.targetId)body.targetId=targetId;
    if(targetState!==baseline.targetState)body.targetState=targetState;
  }
  const fields = Object.keys(body).filter(key => !['type', 'id'].includes(key));
  if (!fields.length) { $('edit-message').textContent = 'No changes to apply.'; return; }
  if (!current || fields.some(field => JSON.stringify(current[field]) !== JSON.stringify(baseline[field]))) { $('edit-message').textContent = 'A field you edited also changed on the server. Reset to reload it before applying.'; return; }
  const movePrecondition = Object.hasOwn(body, 'position') ? positionUpdateCommand(current, body.position).expected : {};
  body.expected = {
    ...Object.fromEntries(fields.filter(field => field !== 'position').map(field => [field, structuredClone(baseline[field])])),
    ...movePrecondition,
  };
  inspectorDirty = true; editing = true; $('edit-fields').disabled = true; $('edit-interaction-fields').disabled = true; $('edit-reset').disabled = true; const generation = settingsGeneration;
  try {
    const result = await command(body);
    if (generation !== settingsGeneration) return;
    if (result.object) objectData.set(id, result.object);
    clearMovePreview();
    if (selectedId === id) { inspectorDirty = false; fillInspector(objectData.get(id)); $('edit-message').textContent = 'Changes saved on the server.'; }
    feedback('Shape updated on the server.');
  } catch (error) {
    if (generation !== settingsGeneration) return;
    let confirmed = false;
    try {
      const snapshot = await request('/state');
      if (generation !== settingsGeneration) return;
      if (snapshot.error) throw new Error(snapshot.message || snapshot.error);
      renderWorld(snapshot);
      const latest = objectData.get(id);
      confirmed = Boolean(latest && fields.every(field => JSON.stringify(latest[field]) === JSON.stringify(body[field])));
    } catch { /* Preserve the draft when the server outcome cannot be confirmed. */ }
    if (generation !== settingsGeneration) return;
    if (confirmed) {
      clearMovePreview();
      if (selectedId === id) { inspectorDirty = false; fillInspector(objectData.get(id)); $('edit-message').textContent = 'Server state confirms the change; no retry was sent.'; }
      feedback('Shape update confirmed from server state.');
    } else {
      if (selectedId === id) $('edit-message').textContent = error.message + ' The outcome may be unknown. Check the server state before retrying; your local proposal is preserved.';
      $('move-preview-status').textContent = 'Server outcome not confirmed. Check the shared world before retrying.';
      feedback(error.message, true);
    }
  }
  finally { editing = false; const object = objectData.get(selectedId); $('edit-fields').disabled = !object || !(role === 'admin' || (role === 'builder' && object.ownerId === meId)); $('edit-interaction-fields').disabled = !object || !(role === 'admin' || object.ownerId === meId); $('edit-reset').disabled = !object || !(role === 'admin' || (role === 'builder' && object.ownerId === meId) || (['door','gate','button','lamp'].includes(object.type) && object.ownerId === meId)); if (selectedId === id && generation === settingsGeneration && !inspectorDirty) { const message = $('edit-message').textContent; fillInspector(objectData.get(id)); $('edit-message').textContent = message; } }
});
function setFullscreenState(value) {
  isFullscreen = value === true;
  const button = $('fullscreen-toggle');
  button.textContent = isFullscreen ? 'Exit full screen' : 'Full screen';
  button.setAttribute('aria-pressed', String(isFullscreen));
  button.title = isFullscreen ? 'Exit full screen (F11 or Escape)' : 'Enter full screen (F11)';
  $('fullscreen-status').textContent = '';
}
function requestFullscreenToggle() {
  bridge.toggleFullscreen().catch(error => { $('fullscreen-status').textContent = `Fullscreen failed: ${error.message}`; });
}
bridge.onFullscreenChange(setFullscreenState);
$('fullscreen-toggle').addEventListener('click', requestFullscreenToggle);
setFullscreenState(false);
window.addEventListener('keydown', event => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.querySelector('dialog[open]')) return;
  if (event.code === 'Escape' && boxCandidate) { event.preventDefault(); cancelBoxSelection(); setBoxSelectionMode(false); return; }
  if (event.code === 'Escape' && boxSelectMode) { event.preventDefault(); setBoxSelectionMode(false); return; }
  if (event.code === 'Escape' && (dragCandidate || movePreview)) { event.preventDefault(); cancelMovePreview(); return; }
  if (event.code === 'F11') { event.preventDefault(); if (!event.repeat) requestFullscreenToggle(); return; }
  if (event.code === 'Escape' && isFullscreen) { event.preventDefault(); requestFullscreenToggle(); return; }
  if (event.code === 'Space') { event.preventDefault(); if (!event.repeat) { jumpRequested = true; traceSmokeJump('jumpRequested', jumpRequested); } return; }
  keys.add(event.key.toLowerCase());
});
window.addEventListener('keyup', event => keys.delete(event.key.toLowerCase())); window.addEventListener('blur', () => keys.clear());
let pendingCodexSelection = null;
$('find-codex').addEventListener('click', async () => {
  const button=$('find-codex'),results=$('codex-results'),status=$('codex-search-status');button.disabled=true;results.replaceChildren();status.textContent='Searching known locations…';
  try {
    const found=await bridge.findCodex(),candidates=found.candidates;results.replaceChildren();
    status.textContent=found.incomplete
      ? (candidates.length?'Some locations could not be checked; results may be incomplete. Select a candidate or choose a file manually.':'Search incomplete; no candidate was confirmed. Choose a file manually.')
      : (candidates.length?candidates.length+' Codex candidate'+(candidates.length===1?'':'s')+' found. Select one or choose a file manually.':'No candidate was found in the searched locations. Choose a file manually.');
    for(const candidate of candidates){
      const choice=document.createElement('button');choice.type='button';choice.className='codex-candidate';const label=document.createElement('strong');label.textContent='Select '+candidate.label;choice.append(label);
      choice.addEventListener('click',()=>{
        const message=$('settings-message');
        if(!pendingCodexSelection)pendingCodexSelection={previous:message.textContent};
        pendingCodexSelection.message='Selected '+candidate.label+'. Connect to use it.';
        $('codex').value=candidate.path;message.textContent=pendingCodexSelection.message;
      });results.append(choice);
      const disclosure=document.createElement('details'),summary=document.createElement('summary'),location=document.createElement('small');summary.textContent='Show full local path';location.className='codex-result-path';location.textContent=candidate.path;disclosure.append(summary,location);results.append(disclosure);
    }
    for(const tip of found.hints||[]){const note=document.createElement('p');note.className='muted small';note.textContent=tip;results.append(note);}
  }catch{results.replaceChildren();status.textContent='Search could not finish. Choose a file manually or try again.';}finally{button.disabled=false;}
});
for(const [button,kind,input] of [['browse-codex','codex','codex'],['browse-workspace','workspace','workspace']])$(button).addEventListener('click',async()=>{try{const selected=await bridge.choosePath(kind);if(selected)$(input).value=selected;}catch(error){$('settings-message').textContent=error.message;}});
function openSettings() {
  if ($('settings-message').textContent === 'Connecting to your Codex app-server…') $('settings-message').textContent = '';
  refreshAgentStatus();
  $('settings').showModal();
}
function restoreSettingsForm() {
  $('workspace').value = settings.workspacePath || '';
  $('codex').value = settings.codexPath || '';
  if (pendingCodexSelection) {
    const message = $('settings-message');
    if (message.textContent === pendingCodexSelection.message) message.textContent = pendingCodexSelection.previous;
    pendingCodexSelection = null;
  }
  $('server-url').value = settings.serverUrl || 'http://127.0.0.1:4317';
  $('token').value = settings.token || '';
  $('lighting-quality').value = settings.lightingQuality || 'full';
  $('update-distribution').value = 'installer';
  $('new-game-thread').checked = false;
}
$('settings').addEventListener('close', restoreSettingsForm);
$('updates-notice').addEventListener('click', openSettings); $('settings-open').addEventListener('click', openSettings); $('settings-close').addEventListener('click', () => $('settings').close());
function readSettings() { return { ...settings, workspacePath: $('workspace').value.trim(), codexPath: $('codex').value.trim(), serverUrl: $('server-url').value.trim(), token: $('token').value, lightingQuality:$('lighting-quality').value }; }
async function saveSettings({ reconnecting = false } = {}) {
  if (editing) throw new Error('Finish the current world update before changing connection settings.');
  const next = readSettings();
  const changed = ['workspacePath', 'codexPath', 'serverUrl', 'token'].some(key => next[key] !== settings[key]);
  const worldSettingsChanged = ['workspacePath', 'serverUrl', 'token'].some(key => next[key] !== settings[key]);
  const worldConnectionChanged = ['serverUrl', 'token'].some(key => next[key] !== settings[key]);
  if(changed&&worldLightingPreview?.attempted)throw new Error('A shared lighting Apply is unresolved; resolve it before changing connection settings.');
  if (changed && !connected && settings.threadId && worldSettingsChanged) {
    throw new Error('Reconnect Codex before changing world or workspace settings; the saved conversation is preserved.');
  }
  if ((changed || reconnecting) && connected) {
    if (!settings.threadId) throw new Error('Cannot verify the current Codex conversation; reconnect before changing connection settings.');
    const state = await bridge.readAgentControls(settings.threadId);
    if (!state?.connected || state.threadId !== settings.threadId ||
        !['idle', 'active', 'systemError', 'unknown'].includes(state.threadStatus) ||
        (state.turnId !== null && typeof state.turnId !== 'string') ||
        !Number.isInteger(state.pendingApprovals) || state.pendingApprovals < 0 ||
        typeof state.goalSupported !== 'boolean' || !Object.hasOwn(state, 'goal')) {
      throw new Error('Cannot verify the current Codex conversation, so reconnection is blocked. The saved conversation is unchanged.');
    }
    if (state.threadStatus === 'unknown') {
      throw new Error('Codex activity could not be verified. Wait for it to finish before reconnecting or changing connection settings; the saved conversation is unchanged.');
    }
    if (busy || state.threadStatus !== 'idle' || state.turnId || state.pendingApprovals > 0 || state.goal) {
      throw new Error('Wait for Codex to become idle: finish its current turn, resolve pending approvals, and clear any active Goal before reconnecting or changing connection settings.');
    }
  }
  if (changed && (movePreview || dragCandidate || inspectorDirty) &&
      !window.confirm('Discard unapplied world changes before changing connection settings?')) {
    throw new Error('Connection settings were not changed; local world edits are preserved.');
  }
  if(!changed){if(typeof resetOpenCode==='function')resetOpenCode();settings=next;const {token,...persisted}=settings;await bridge.saveSettings(persisted);updateWorldLighting(worldState);return;}
  if (next.workspacePath !== settings.workspacePath) next.threadId = '';
  if (changed) {
    clearAgentBuildPreview('Connection settings changed; this preview is no longer available.');
    if (movePreview || dragCandidate) cancelMovePreview();
    inspectorDirty = false;
    await bridge.disconnectCodex(); connected = false; busy = false; updateChatControls();
    setAgentStatus('Settings changed · reconnect Codex');
  }
  if(typeof resetOpenCode==='function')resetOpenCode();
  settings = next; settingsGeneration++;clearButtonLampRulePreview('Local timer preview discarded because settings changed.');if(worldConnectionChanged){worldConnectionGeneration++;pendingRemovals.clear();clearPersonalProjectState();}$('lighting-quality').value=settings.lightingQuality||'full';updateWorldLighting(worldState);
  const { token, ...persisted } = settings; await bridge.saveSettings(persisted);
  worldRevision = -1; objectSnapshot = ''; worldState = { lighting:{version:0,ambientIntensity:2.6,sunIntensity:3.1}, objects: [] };if(typeof updateLampBuildAccess==='function')updateLampBuildAccess(worldState,!worldConnectionChanged);worldLightingPreview=null;lightingInputVersion=-1;lampLights.clear(); meId = null; playerPosition = { x: 0, y: 0, z: 0 }; playerVelocityY = 0; jumpRequested = false; lastPosition = ''; latestStateRevision = -1; localMovementVersion++; moveStarts.clear();
  if (scene) { selectObject(null); objectData.clear(); for (const mesh of meshes.values()) { sceneRoot.remove(mesh); disposeGroup(mesh); } meshes.clear(); beaconLabels.clear();lampLights.clear(); for (const mesh of otherPlayers.values()) { scene.remove(mesh); disposeGroup(mesh); } otherPlayers.clear(); }
  await poll();
}
$('save-world').addEventListener('click', async () => { try { await saveSettings(); $('world-message').textContent = 'World settings saved. Access token is kept only for this session.'; } catch (error) { $('world-message').textContent = error.message; } });
$('settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  const connect = $('connect');
  const restoreConnectFocus = document.activeElement === connect;
  let restoreConnectFocusOnFailure = false;
  connect.disabled = true;
  $('settings-message').textContent = 'Connecting to your Codex app-server…';
  try {
    await saveSettings({ reconnecting: true });
    const result = await bridge.connectCodex({ ...settings, newGameThread: $('new-game-thread').checked });
    settings.threadId = result.threadId;
    $('new-game-thread').checked = false;
    const { token, ...persisted } = settings;
    await bridge.saveSettings(persisted);
    connected = true;
    setAgentStatus('Ready · responds only when asked');
    updateChatControls();
    $('settings').close();
    if ($('agent-controls').open) void refreshAgentControls();
    addMessage(result.resumed ? 'Resumed your saved Codex conversation. It retains the tools registered when it was created. To use updated game commands, open Settings and explicitly select “Create a new game conversation”, then Connect. Your old conversation and its history are preserved. No request has been sent.' : 'Connected to your Codex workspace. No request has been sent.');
  } catch (error) {
    restoreConnectFocusOnFailure = true;
    const missingSavedThread = !$('new-game-thread').checked && settings.threadId && /thread not loaded/i.test(error.message);
    const connectionError = error.message.endsWith('Codex executable could not be accessed. Check the selected path and permissions.') ? 'Could not access Codex. Check the executable path and permissions, then select Connect again.' : error.message;
    $('settings-message').textContent = missingSavedThread ? 'This Codex profile cannot load the saved conversation. Check that TUS is using the profile where it was created, then retry, or explicitly select “Create a new game conversation” to start a separate one. The original conversation and its history are unchanged.' : connectionError;
    $('settings-message').scrollIntoView({ block: 'nearest' });
  } finally {
    connect.disabled = false;
    if (restoreConnectFocusOnFailure && restoreConnectFocus && $('settings').open &&
        document.activeElement === document.body) {
      connect.focus();
    }
  }
});
const updateStatus = text => { $('updates-status').textContent = text; };
function showStartupUpdateNotice(result) {
  const button = $('updates-notice');
  button.dataset.errorCode = '';
  if (result?.status === 'unavailable') {
    button.dataset.startupCheckState = 'unavailable';
    const errorCode = ['rate_limited', 'http_error', 'invalid_response', 'timeout', 'check_failed'].includes(result.errorCode)
      ? result.errorCode : 'check_failed';
    button.dataset.errorCode = errorCode;
    if (manualUpdateCheckStarted) return;
    showUpdateNotice('unavailable', null, errorCode);
    updateStatus(button.title); return;
  }
  const options = result?.status === 'checked' ? result.options : null;
  if (!options) { button.dataset.startupCheckState = 'unknown'; return; }
  button.dataset.startupCheckState = 'checked';
  if (manualUpdateCheckStarted) return;
  const stable = options.stable;
  if (!stable) showUpdateNotice('none');
  else if (stable.relation === 'update') showUpdateNotice('available', stable.release.tag_name);
  else if (stable.relation === 'downgrade') showUpdateNotice('downgrade', stable.release.tag_name);
  else showUpdateNotice('current');
  updateStatus(button.title);
}
function showUpdateNotice(status, version, errorCode) {
  const button = $('updates-notice');
  button.title = '';
  if (status === 'pending') {
    button.hidden = false; button.textContent = 'Checking for updates…';
    button.title = 'Checking GitHub releases…'; return;
  }
  if (status === 'none') {
    button.hidden = false; button.textContent = 'No stable release';
    button.title = 'No stable release has been published yet. Open Settings to check; nothing is installed automatically.'; return;
  }
  if (status === 'available') {
    button.hidden = false; button.textContent = 'Update available';
    button.title = 'Stable ' + version + ' is available. Open Settings to review; nothing is installed automatically.'; return;
  }
  if (status === 'downgrade') {
    button.hidden = false; button.textContent = 'Stable is older';
    button.title = 'Stable ' + version + ' is older than this version; installing it would be a downgrade.'; return;
  }
  if (status === 'unsupported') {
    button.hidden = false; button.textContent = 'Package unavailable';
    button.title = 'This stable release has no package for this device.'; return;
  }
  if (status === 'current') {
    button.hidden = true; button.textContent = ''; return;
  }
  button.hidden = false; button.textContent = 'Updates unavailable';
  button.title = errorCode === 'rate_limited'
    ? 'GitHub rate limit reached. Open Settings to retry later.'
    : 'The release check failed or timed out. Open Settings to retry.';
}
let manualUpdateCheckStarted = false;
let checkedUpdate = null, updateDownloaded = false, updateExtracted = false, updateBusy = false, updateDownloading = false;
function updateButtons() {
  const available = checkedUpdate?.status === 'available';
  $('updates-check').disabled = updateBusy;
  $('updates-download').disabled = updateBusy || !available || updateDownloaded;
  $('updates-cancel').disabled = !updateDownloading;
  $('updates-extract').disabled = updateBusy || !updateDownloaded || checkedUpdate?.distribution === 'installer' || updateExtracted;
  $('updates-launch').disabled = updateBusy || !updateDownloaded || (checkedUpdate?.distribution !== 'installer' && !updateExtracted);
  $('update-distribution').disabled = updateBusy;
}
$('updates-check').addEventListener('click', async () => {
  manualUpdateCheckStarted = true;
  showUpdateNotice('pending');
  updateBusy = true; checkedUpdate = null; updateDownloaded = false; updateExtracted = false; updateButtons();
  const status = $('updates-status');
  if (window.__tusUpdaterSmokeDiagnostic === true) status.dataset.updateCheckState = 'pending';
  updateStatus('Checking GitHub releases…');
  try {
    checkedUpdate = await bridge.checkUpdates($('update-distribution').value);
    const resultStatus = checkedUpdate?.status;
    const knownStatus = ['available', 'current', 'downgrade', 'unsupported', 'none'].includes(resultStatus);
    showUpdateNotice(knownStatus ? resultStatus : 'unavailable', checkedUpdate?.version);
    if (window.__tusUpdaterSmokeDiagnostic === true) status.dataset.updateCheckState = knownStatus ? resultStatus : 'unknown';
    if (resultStatus === 'available') updateStatus('Stable: ' + checkedUpdate.version + ' is available. Review and download it when ready.\n\nRelease notes:\n' + String(checkedUpdate.notes || 'No release notes were provided.').trim().slice(0, 1200));
    else if (resultStatus === 'current') updateStatus('No newer stable release is available.');
    else if (resultStatus === 'downgrade') updateStatus('This stable release is older than the installed version. It will not be downloaded or installed.');
    else if (resultStatus === 'unsupported') updateStatus('This stable release has no package for this device.');
    else if (resultStatus === 'none') updateStatus('No stable release has been published yet.');
    else updateStatus($('updates-notice').title);
  } catch {
    if (window.__tusUpdaterSmokeDiagnostic === true) status.dataset.updateCheckState = 'unavailable';
    showUpdateNotice('unavailable');
    updateStatus($('updates-notice').title);
  }
  finally { updateBusy = false; updateButtons(); }
});
$('update-distribution').addEventListener('change', () => { checkedUpdate = null; updateDownloaded = false; updateExtracted = false; updateStatus('Check again for the selected Windows package.'); updateButtons(); });
$('updates-download').addEventListener('click', async () => {
  const status = $('updates-status');
  delete status.dataset.updateFailure;
  delete status.dataset.updatePhase;
  delete status.dataset.verifierCode;
  delete status.dataset.verifierErrorType;
  delete status.dataset.updateFailureCode;
  delete status.dataset.updateHttpStatus;
  updateDownloading = true; updateBusy = true; updateButtons(); updateStatus('Downloading release package…');
  try {
    status.dataset.updateInvokeStatus = 'pending';
    const result = await bridge.downloadUpdate();
    status.dataset.updateInvokeStatus = 'fulfilled';
    if (result?.cancelled === true) {
      updateStatus('Download cancelled. You can try again.');
      return;
    }
    updateDownloaded = true;
    updateStatus('Verified ' + result.assetName + ' (SHA-256 ' + result.sha256.slice(0, 12) + '…).');
  } catch (error) {
    status.dataset.updateInvokeStatus = 'rejected';
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') updateStatus('Download cancelled. You can try again.');
    else updateStatus(String(error?.message || error).slice(0, 300));
  }
  finally { updateDownloading = false; updateBusy = false; updateButtons(); }
});
$('updates-cancel').addEventListener('click', async () => {
  try { if (await bridge.cancelUpdate()) updateStatus('Cancelling download…'); }
  catch (error) { updateStatus(String(error?.message || error).slice(0, 300)); }
});
$('updates-extract').addEventListener('click', async () => {
  const status = $('updates-status');
  delete status.dataset.updateExtractFailureCode;
  delete status.dataset.updateExtractStage;
  delete status.dataset.updateExtractOperation;
  status.dataset.updateExtractInvokeStatus = 'pending';
  updateBusy = true; updateButtons(); updateStatus('Choose a destination folder…');
  try {
    const result = await bridge.extractUpdate();
    status.dataset.updateExtractInvokeStatus = 'fulfilled';
    if (result.canceled) updateStatus('Folder selection cancelled.');
    else { updateExtracted = true; updateStatus('Verified archive extracted. You can now launch the new copy.'); }
  } catch (error) {
    status.dataset.updateExtractInvokeStatus = 'rejected';
    updateStatus(String(error?.message || error).slice(0, 300));
  }
  finally { updateBusy = false; updateButtons(); }
});
$('updates-launch').addEventListener('click', async () => {
  const status = $('updates-status');
  if (window.__tusUpdaterSmokeDiagnostic === true) {
    status.dataset.updateLaunchClickStatus = 'received';
    status.dataset.updateLaunchInvokeStatus = 'pending';
  }
  try {
    const result = await bridge.launchUpdate();
    if (window.__tusUpdaterSmokeDiagnostic === true) status.dataset.updateLaunchInvokeStatus = 'fulfilled';
    updateStatus(result.started ? 'Waiting for the quit confirmation…' : 'Update launch cancelled.');
  } catch (error) {
    if (window.__tusUpdaterSmokeDiagnostic === true) status.dataset.updateLaunchInvokeStatus = 'rejected';
    updateStatus(String(error?.message || error).slice(0, 300));
  }
});
bridge?.onUpdateProgress(progress => {
  if (progress?.state === 'downloading') {
    const received = (progress.received / 1048576).toFixed(1);
    const total = (progress.total / 1048576).toFixed(1);
    updateStatus('Downloading release package: ' + received + ' / ' + total + ' MB.');
  } else if (progress?.state === 'verifying') {
    updateStatus('Verifying release provenance…');
  } else if (progress?.state === 'failed') {
    const status = $('updates-status');
    status.dataset.updateFailure = 'true';
    status.dataset.updatePhase = progress.phase === 'provenance' ? 'provenance' : 'download';
    status.dataset.updateFailureCode = typeof progress.failureCode === 'string' ? progress.failureCode : 'OTHER';
    status.dataset.verifierCode = typeof progress.verifierCode === 'string' ? progress.verifierCode : 'OTHER';
    status.dataset.verifierErrorType = typeof progress.verifierErrorType === 'string' ? progress.verifierErrorType : 'OTHER';
    status.dataset.updateHttpStatus = Number.isInteger(progress.httpStatus) && progress.httpStatus >= 400 && progress.httpStatus <= 599 ? String(progress.httpStatus) : '';
  } else if (progress?.state === 'verified') {
    updateStatus('Verified ' + progress.assetName + ' (SHA-256 ' + progress.sha256.slice(0, 12) + '…).');
  } else if (progress?.state === 'extract-failed') {
    $('updates-status').dataset.updateExtractFailureCode = typeof progress.failureCode === 'string' ? progress.failureCode : 'OTHER';
    $('updates-status').dataset.updateExtractStage = typeof progress.extractStage === 'string' ? progress.extractStage : 'unknown';
    $('updates-status').dataset.updateExtractOperation = typeof progress.extractOperation === 'string' ? progress.extractOperation : 'unknown';
  } else if (progress?.state === 'extracted') {
    updateExtracted = true; updateStatus('Verified archive extracted. You can now launch the new copy.'); updateButtons();
  } else if (progress?.state === 'launch-cancelled') {
    updateStatus('Quit was cancelled. TUS is still open; the update remains available.');
  }
});
updateButtons();
const toolRows = new Map(), itemRows = new Map(), moveStarts = new Map();
let stopRequested = false, acceptedThreadId = null, currentTurnId = null;
const retiredTurns = new Set();
function activityThread(threadId) {
  if (threadId !== acceptedThreadId) { retiredTurns.clear(); currentTurnId = null; moveStarts.clear(); if(agentBuildPreview&&agentBuildPreview.threadId!==threadId)clearAgentBuildPreview('Conversation changed; this preview is no longer available.'); }
  acceptedThreadId = threadId;
}
function activityRow(text, status = 'running') {
  const row = document.createElement('li'); row.textContent = text; row.dataset.status = status; $('agent-actions').append(row);
  while ($('agent-actions').children.length > 40) $('agent-actions').firstElementChild.remove();
  return row;
}
function startActivity() {
  if (currentTurnId) retiredTurns.add(currentTurnId);
  if (retiredTurns.size > 100) retiredTurns.delete(retiredTurns.values().next().value);
  currentTurnId = null;
  stopRequested = false; toolRows.clear(); itemRows.clear(); moveStarts.clear(); $('agent-actions').replaceChildren(); $('agent-plan').replaceChildren(); $('agent-plan').hidden = true;
  $('activity-state').textContent = 'Requested'; $('agent-intent').textContent = 'Waiting for Codex to report its next action.'; $('agent-stop-reason').textContent = 'Request submitted; no completion reported yet.';
}
function constructionLabel(design, verb = 'Build') {
  if (!['block', 'bridge', 'port'].includes(design?.objectType || design?.type)) return null;
  const position = design.position;
  if (!position || !['x', 'y', 'z'].every(axis => typeof position[axis] === 'number' && Number.isFinite(position[axis]) && Math.abs(position[axis]) <= 1000)) return null;
  return `${verb} ${design.objectType || design.type} at (${position.x}, ${position.y}, ${position.z})`;
}
function toolArguments(event) {
  let args = event.arguments;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return null; } }
  return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
}
function toolLabel(event) {
  if (event.name === 'world_state') return 'Read world state';
  if (event.name === 'world_catalog') return 'Read world catalog';
  if (event.name === 'world_schema') return 'Read build schema';
  if (event.name === 'world_action') return 'Preview single action';
  if (event.name === 'world_preview') return 'Preview construction set';
  if (event.name === 'world_blueprint') return 'Preview saved blueprint';
  if (event.name === 'world_apply') return 'Apply approved construction';
  if (event.name !== 'world_command') return 'Requested tool';
  const args = toolArguments(event);
  const labels = { update: 'Edit shape', remove: 'Remove shape', move: 'Move player', move_group: 'Move object group' };
  return labels[args?.command?.type] || 'World command';
}
function toolActivity(event) {
  if (!busy || event.threadId !== acceptedThreadId || !event.turnId || event.id == null || retiredTurns.has(event.turnId)) return;
  if (!currentTurnId) currentTurnId = event.turnId;
  if (event.turnId !== currentTurnId) return;
  const label = toolLabel(event), key = JSON.stringify([event.threadId, event.turnId, event.id]);
  if (event.type === 'tool-start') {
    const command = toolArguments(event)?.command;
    if (event.name === 'world_command' && command?.type === 'move') moveStarts.set(key, { position: command.position, version: localMovementVersion, generation: settingsGeneration });
    $('agent-intent').textContent = label + ' requested.'; $('activity-state').textContent = 'Working';
    if (!toolRows.has(key)) toolRows.set(key, activityRow(label + ' · running')); return;
  }
  const row = toolRows.get(key) || activityRow(label); toolRows.set(key, row);
  const success = event.result?.success === true;
  let response; try { const text = event.result?.contentItems?.find(item => item.type === 'inputText')?.text; if (typeof text === 'string' && text.length < 2000000) response = JSON.parse(text); } catch { /* Only structured evidence is summarized. */ }
  if (event.name === 'world_command') {
    const started = moveStarts.get(key); moveStarts.delete(key);
    if (started && started.generation === settingsGeneration && success && Number.isSafeInteger(response?.revision) && response.revision >= latestStateRevision) {
      latestStateRevision = response.revision;
      const position = response?.position ?? started.position;
      if (started.version === localMovementVersion && position && ['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]) && Math.abs(position[axis]) <= 1000)) { playerPosition = { x: position.x, y: position.y, z: position.z }; playerVelocityY = response?.velocityY ?? 0; lastPosition = positionKey(playerPosition); }
    }
  }
  const revision = Number.isSafeInteger(response?.revision) && response.revision >= 0 ? ' · revision ' + response.revision : '';
  if (event.name === 'world_preview') {
    const shown=success&&typeof response?.previewId==='string'&&Array.isArray(response.objects)&&showAgentBuildPreview(response,event.threadId);
    row.textContent = shown ? 'Complete set previewed locally · waiting for your decision' : label + (success?' · preview not confirmed':' · failed');
    row.dataset.status = shown ? 'completed' : 'failed';
  } else if (event.name === 'world_action') {
    const shown=success&&response?.preview&&response?.apply&&showAgentBuildPreview({previewId:'catalog-action',objects:[response.preview],applyPayload:response.apply},event.threadId);
    row.textContent=shown?'Single action previewed locally · waiting for your decision':label+(success?' · preview not confirmed':' · failed');
    row.dataset.status=shown?'completed':'failed';
  } else if (event.name === 'world_blueprint') {
    const previewed=success&&response?.action==='preview'&&showAgentPersonalBlueprintPreview(response,event.threadId),listed=success&&response?.action==='list';
    row.textContent=previewed?'Saved blueprint previewed in the Personal Blueprints panel · waiting for your decision':
      listed?'Saved blueprint list returned':label+(success?' · preview not confirmed':' · failed');
    row.dataset.status=previewed||listed?'completed':'failed';
  } else if (event.name === 'world_apply') {
    const created = response?.objects;
    const confirmed = success && Array.isArray(created) && created.length > 0 && created.length <= 32 && created.every(object => typeof object?.id === 'string' && object.id.length > 0) && revision;
    if (confirmed) { clearAgentBuildPreview('Server confirmed ' + created.length + ' ' + (created.length===1?'object':'objects') + revision + '.'); void poll(); }
    else if (agentBuildPreview) agentBuildPreview.status.textContent = 'Apply failed or was not confirmed. The approved preview cannot be retried; inspect the world and ask the agent for a new proposal.';
    row.textContent = confirmed ? 'Server confirmed ' + created.length + ' approved ' + (created.length===1?'object':'objects') + revision : label + (success ? ' · result not confirmed' : ' · failed');
    row.dataset.status = confirmed ? 'completed' : 'failed';
  } else {
    row.textContent = label + (success ? ' · completed' : ' · failed') + revision; row.dataset.status = success ? 'completed' : 'failed';
  }
  updateAgentBuildPreviewControls();
  if (!success) $('agent-stop-reason').textContent = 'A tool failed. The turn may continue; wait for its final status.';
}
function notificationActivity(method, params) {
  if (params.threadId && acceptedThreadId && params.threadId !== acceptedThreadId) return;
  const turnId = params.turnId || params.turn?.id;
  if (turnId && (retiredTurns.has(turnId) || (currentTurnId && turnId !== currentTurnId))) return;
  if (method === 'turn/started' && turnId) currentTurnId = turnId;
  if (method === 'turn/started') { $('activity-state').textContent = 'Working'; $('agent-stop-reason').textContent = 'Turn in progress.'; }
  // Show an explicit user-facing plan, never reasoning or reasoning-summary events.
  if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
    $('agent-plan').replaceChildren();
    for (const step of params.plan.slice(0, 12)) { if (typeof step.step !== 'string') continue; const row = document.createElement('li'); row.textContent = step.step.slice(0, 500) + (['pending', 'inProgress', 'completed'].includes(step.status) ? ` (${step.status})` : ''); $('agent-plan').append(row); }
    $('agent-plan').hidden = !$('agent-plan').children.length;
  }
  if (['item/started', 'item/completed'].includes(method)) {
    const item = params.item, names = { commandExecution: 'Local command', fileChange: 'Workspace file changes', webSearch: 'Web search' };
    const name = names[item?.type];
    if (name && item.id) {
      if (method === 'item/started') { $('agent-intent').textContent = name + ' requested.'; itemRows.set(item.id, activityRow(name + ' · running')); }
      else {
        const row = itemRows.get(item.id) || activityRow(name);
        const failed = item.status === 'failed' || item.status === 'declined' || (Number.isInteger(item.exitCode) && item.exitCode !== 0);
        row.dataset.status = failed ? 'failed' : 'completed'; row.textContent = name + (failed ? ' · failed or declined' : ' · completed') + (Number.isInteger(item.exitCode) ? ` · exit ${item.exitCode}` : '');
      }
    }
  }
  if (method === 'turn/completed') {
    const status = params.turn?.status;
    const failed = status === 'failed' || Boolean(params.turn?.error);
    $('activity-state').textContent = failed ? 'Failed' : status === 'interrupted' ? 'Stopped' : status === 'completed' ? 'Completed' : 'Ended';
    $('agent-stop-reason').textContent = failed ? 'Stopped with an error reported by Codex.' : status === 'interrupted' ? (stopRequested ? 'Stopped at your request; completed actions remain in the world.' : 'Codex reported that the turn was interrupted.') : status === 'completed' ? 'Codex reported the turn complete. This does not mean code changes were deployed.' : 'Turn ended; Codex did not provide a recognized completion status.';
    $('agent-intent').textContent = 'No action currently running.';
  }
}
function openAgentControls() { keys.clear(); jumpRequested = false; $('agent-controls').showModal(); void refreshAgentControls(); }

let streamMessage = null;
$('agent-controls-open').addEventListener('click', openAgentControls);
$('agent-goal-manage').addEventListener('click', openAgentControls);
$('agent-controls-close').addEventListener('click', () => $('agent-controls').close());
for (const id of ['goal-objective-input', 'goal-criteria-input', 'goal-confirm-start']) $(id).addEventListener('input', updateAgentControlButtons);
$('goal-confirm-start').addEventListener('change', updateAgentControlButtons);
$('agent-model').addEventListener('change', () => { populateAgentEfforts($('agent-model').value); updateAgentControlButtons(); });
$('goal-create').addEventListener('click', () => runGoalAction(threadId => bridge.createAgentGoal(threadId, { objective: $('goal-objective-input').value, completionCriteria: $('goal-criteria-input').value }), 'Native Goal creation was accepted; checking its current state.'));
$('goal-pause').addEventListener('click', () => runGoalAction(threadId => bridge.pauseAgentGoal(threadId), 'Pause request accepted; confirming native Goal state.'));
$('goal-resume').addEventListener('click', () => runGoalAction(threadId => bridge.resumeAgentGoal(threadId), 'Resume request accepted; confirming native Goal state.'));
$('goal-clear').addEventListener('click', () => { if (window.confirm('Clear the native Goal from this Codex conversation?')) void runGoalAction(threadId => bridge.clearAgentGoal(threadId), 'Clear request accepted; confirming native Goal state.'); });
$('goal-stop-turn').addEventListener('click', async () => { $('goal-stop-turn').disabled = true; $('agent-controls-message').textContent = 'Stop requested for the current turn; waiting for Codex to confirm.'; try { await bridge.interrupt(); } catch (error) { $('agent-controls-message').textContent = error.message; } finally { if ($('agent-controls').open) void refreshAgentControls(); } });
$('agent-model-save').addEventListener('click', async () => {
  const threadId = settings.threadId, modelId = $('agent-model').value || null, effort = $('agent-effort').value;
  if (!connected || !threadId || agentControlBusy) return;
  agentControlBusy = true; updateAgentControlButtons(); $('agent-controls-message').textContent = '';
  try {
    const saved = await bridge.saveAgentModel({ threadId, modelId, effort });
    if (!connected || settings.threadId !== threadId) throw new Error('Codex conversation changed; refresh agent controls.');
    settings = { ...settings, agentControlThreadId: saved.modelId ? threadId : '', agentModelId: saved.modelId, agentEffort: saved.effort };
    $('agent-controls-message').textContent = 'Saved for future explicit chat requests. Provider access is not guaranteed by the catalog, and an active Goal was not restarted.';
    renderAgentControls(agentControlState);
  } catch (error) { $('agent-controls-message').textContent = error.message; }
  finally { agentControlBusy = false; updateAgentControlButtons(); }
});
function sceneContextForPrompt() {
  const point = value => ({ x:value.x, y:value.y, z:value.z });
  return {
    revision:worldRevision, selectedIds:[...selectedIds],
    camera:{position:point(camera.position),target:point(controls.target),fov:camera.fov,aspect:camera.aspect,near:camera.near,far:camera.far,
      viewport:{width:renderer.domElement.clientWidth,height:renderer.domElement.clientHeight}},
  };
}
$('chat-form').addEventListener('submit',async event=>{
  event.preventDefault();const text=$('prompt').value.trim();
  if(!text||!connected||busy)return;
  if(agentBuildPreview){const preview=agentBuildPreview;if(!preview.attempted&&!preview.applyPayload)void bridge.decideBuildPreview(preview.previewId,'cancel',preview.threadId).catch(()=>{});clearAgentBuildPreview('A new request replaced this local proposal. No shared-world changes were made.');}
  ordinaryTurn=true;busy=true;startActivity();updateChatControls();addMessage(text,'user');$('prompt').value='';streamMessage=null;
  try{
    const result=await bridge.sendPrompt(text,sceneContextForPrompt()),context=result?.sceneContext;
    $('scene-context-status').textContent=!context
      ? 'Scene context could not be confirmed for this request.'
      : context.connectionChangedAfterAcceptance
        ? 'Request accepted, but the Codex connection changed before confirmation. Check the conversation before retrying.'
        : `Scene context captured for this request: revision ${context.revision}, ${context.selectedCount} selected, ${context.includedObjectCount}/${context.totalObjectCount} objects${context.truncated?' (partial)':''}.`;
  }catch(error){
    $('scene-context-status').textContent=/^Turn outcome is unknown:/i.test(error.message)
      ? 'Turn outcome is unknown; check the Codex conversation before retrying.'
      : 'Scene context was not sent: '+error.message;
    addMessage(error.message,'error');$('activity-state').textContent='Error';
    $('agent-stop-reason').textContent='Request could not be confirmed: '+error.message;
    ordinaryTurn=false;busy=false;updateChatControls();
  }
});
$('interrupt').addEventListener('click', async () => { $('interrupt').disabled = true; try { stopRequested = true; $('activity-state').textContent = 'Stopping'; $('agent-stop-reason').textContent = 'Stop requested; waiting for Codex to confirm interruption.'; await bridge.interrupt(); } catch (error) { addMessage(error.message, 'error'); $('interrupt').disabled = !busy; } });
function codexEvent(event) {
  if (event.type === 'history') {
    if (event.threadId !== settings.threadId) return;
    $('chat').replaceChildren();
    if (event.available === true && Array.isArray(event.messages)) {
      for (const message of event.messages) {
        if (['user', 'assistant'].includes(message?.role) && typeof message.text === 'string' && message.text.trim()) addMessage(message.text, message.role);
      }
    } else addMessage('Saved Codex chat history is unavailable.', 'system');
    if (event.truncated === true) addMessage('Showing recent game chat; older messages remain in Codex.', 'system');
  }
  if (event.type === 'tool-start' || event.type === 'tool-result') toolActivity(event);
  if (event.type === 'connected') { clearAgentBuildPreview('Codex conversation changed; this preview is no longer available.'); activityThread(event.threadId); connected = true; settings.threadId = event.threadId; agentControlState = null; goalMessageContextId = null; refreshAgentStatus(); void refreshAgentControls(); }
  if (event.type === 'error') addMessage(event.message || 'Codex reported an error.', 'error');
  if (event.type === 'disconnected') { clearAgentBuildPreview('Codex disconnected; this preview is no longer available.'); const activityUnknown = busy || Boolean(agentControlState?.goal) || Boolean(goalMessageContextId); agentControlRead++; agentControlState = null; $('activity-state').textContent = 'Disconnected'; $('agent-stop-reason').textContent = busy ? 'Connection ended before turn completion was confirmed. Check the world before retrying.' : 'Codex connection ended.'; connected = false; ordinaryTurn = false; busy = false; setAgentStatus(activityUnknown ? 'Codex disconnected · activity unknown' : 'Codex disconnected'); $('agent-goal-summary').hidden = true; addMessage(event.message || 'Codex disconnected.', 'error'); if ($('agent-controls').open) void refreshAgentControls(); }
  if (event.type === 'approval') {
    if ($('agent-controls').open) void refreshAgentControls();
    $('activity-state').textContent = 'Needs decision'; $('agent-stop-reason').textContent = 'Waiting for your response to an approval request; no approval has been granted.';
    const entry = addMessage(`Codex requests approval: ${event.method}. This preview cannot grant elevated permissions.`, 'system');
    const denial = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(event.method) ? { decision: 'decline' } : event.method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : null;
    if (denial) {
      const button = document.createElement('button'); button.textContent = 'Deny request';
      button.addEventListener('click', async () => { button.disabled = true; try { await bridge.respond(event.id, denial); button.textContent = 'Denied'; } catch (error) { button.disabled = false; addMessage(error.message, 'error'); } });
      entry.append(document.createElement('br'), button);
    } else addMessage('Stop this turn to decline the pending request. No approval was granted.');
  }
  if (event.type === 'notification') {
    const p = event.params || {};
    if (p.threadId && settings.threadId && p.threadId !== settings.threadId) return;
    if (event.method === 'thread/goal/updated' && p.goal) {
      const goal = p.goal; agentControlState = agentControlState ? { ...agentControlState, goal } : agentControlState;
      if (goal.status === 'active') goalMessageContextId = goal.id || settings.threadId;
      else if (!busy) goalMessageContextId = null;
      addMessage(`Native Goal status: ${typeof goal.status === 'string' ? goal.status : 'updated'}.`, 'system');
      refreshAgentStatus(); void refreshAgentControls();
    }
    if (event.method === 'thread/goal/cleared') {
      if (agentControlState) agentControlState = { ...agentControlState, goal: null };
      if (!busy) goalMessageContextId = null; addMessage('Native Goal cleared.', 'system');
      refreshAgentStatus(); void refreshAgentControls();
    }
    notificationActivity(event.method, p);
    if (event.method === 'turn/started') { busy = true; refreshAgentStatus(); }
    if (event.method === 'item/agentMessage/delta') { if (!streamMessage) streamMessage = addMessage('', ordinaryTurn || !goalMessageContextId ? 'assistant' : 'goal'); const body = streamMessage.querySelector('.chat-message-body'); if (body) body.textContent += p.delta || ''; else streamMessage.textContent += p.delta || ''; $('chat').scrollTop = $('chat').scrollHeight; }
    if (event.method === 'item/completed' && p.item?.type === 'agentMessage') { if (streamMessage) { const body = streamMessage.querySelector('.chat-message-body'); if (body) body.textContent = p.item.text || body.textContent; else streamMessage.textContent = p.item.text || streamMessage.textContent; } else if (p.item.text) addMessage(p.item.text, ordinaryTurn || !goalMessageContextId ? 'assistant' : 'goal'); streamMessage = null; }
    if (event.method === 'turn/completed') { ordinaryTurn = false; busy = false; updateAgentBuildPreviewControls(); if (p.turn?.error?.message) addMessage(p.turn.error.message, 'error'); if (goalMessageContextId && agentControlState?.goal?.status !== 'active') goalMessageContextId = null; refreshAgentStatus(); if ($('agent-controls').open) void refreshAgentControls(); }
    if (event.method === 'error') addMessage(p.error?.message || p.message || 'Codex reported an error.', 'error');
  }
  updateChatControls();
}
function setupOpenCode() {
  const consent=$('oc-consent'), send=$('oc-send'), stop=$('oc-stop');
  const apply=$('oc-apply'), cancel=$('oc-cancel'), status=$('oc-status');
  const task=$('oc-task'), criterion=$('oc-criterion');
  let preview, target, generation=0, attempted=false, selection;
  const more=$('oc-more'),again=$('oc-again'),newChat=$('oc-new-chat'),lampIds=[];
  let follow,submitting,retained=false;
  const keepTimer=$('oc-keep-timer'),timerConsent=$('oc-timer-consent'),timerRequest=$('oc-timer-request');
  const rain=$('oc-rain'),rainConsent=$('oc-rain-consent'),rainRequest=$('oc-rain-request');
  let timer,copy;
  const saveCopy=$('oc-copy-save'),copyConsent=$('oc-copy-consent'),requestCopy=$('oc-copy-request');
  const meshes=[];
  $('oc-lab').hidden=false;

  function binding() {
    const project=personalProjects.find(p=>p.id===selectedPersonalProjectId);
    const index=Number(criterion.value);
    if (!project || project.status!=='active' || personalProjectsLoading || personalProjectMutation ||
        readPendingPersonalProjectApply() || !criterion.value || !Number.isSafeInteger(index) ||
        index<0 || index>=project.criteria.length || worldState?.objects?.length!==0 ||
        !personalProjectContextIsCurrent(project.ownerId,project.worldId,worldConnectionGeneration) ||
        project.ownerId!==worldState.me?.id || project.worldId!==worldState.worldId) return null;
    return {ownerId:project.ownerId,worldId:project.worldId,projectId:project.id,projectRevision:project.revision,
      criterionIndex:index,revision:worldState.revision,catalogVersion:worldState.catalogVersion};
  }
  function valid() {
    if (follow) return !!target && followCurrent() && lampReady() && !personalProjectsLoading;
    return target && JSON.stringify(binding())===JSON.stringify(target);
  }
  function enable() {
    const group=Boolean(task.value.trim());
    criterion.hidden=!group;
    send.textContent=group?'Request workshop preview':'Request blue block at (3, 1, 4)';
    send.disabled=attempted || !consent.checked || consent.disabled || (group && !binding());
  }
  function reset(message) {
    generation++;
    for (const mesh of meshes.splice(0)) { scene.remove(mesh); disposeGroup(mesh); }
    if (lampIds.length) clearPreviewLampLights(lampIds.splice(0));
    submitting=follow=null;retained=false;
    copy=null;
    $('oc-copy').hidden=$('oc-copy-offer').hidden=true;
    saveCopy.disabled=copyConsent.disabled=requestCopy.disabled=true;
    copyConsent.checked=false;
    if(typeof personalBlueprintPreview!=='undefined' && personalBlueprintPreview?.claimCopy)clearPersonalBlueprintPreview();
    timer=null;
    $('oc-timer-offer').hidden=$('oc-timer').hidden=true;
    hideRain();
    keepTimer.checked=timerConsent.checked=false;
    timerConsent.disabled=timerRequest.disabled=true;
    $('oc-follow').hidden=true;
    more.disabled=again.disabled=newChat.disabled=true;
    again.checked=newChat.checked=false;
    preview=target=null;
    apply.hidden=cancel.hidden=stop.hidden=true;
    consent.checked=false;
    task.disabled=criterion.disabled=consent.disabled=attempted;
    send.disabled=true;
    status.textContent=message;
  }
  function stillHere(first) {
    return personalProjectContextIsCurrent(first.ownerId,first.worldId,first.generation) &&
      selectedPersonalProjectId===first.projectId && worldState?.worldId===first.worldId &&
      worldState.me?.id===first.ownerId && worldState.catalogVersion===first.catalogVersion;
  }
  function lampReady() {
    return worldState.activations?.some(a=>a.capabilityId==='lamp' && a.action==='build' &&
      a.actionVersion===1 && a.catalogVersion===worldState.catalogVersion);
  }
  function followCurrent() {
    const p=personalProjects.find(p=>p.id===follow.projectId), receipt=p?.operations[0];
    const ids=follow.receipt.objectIds;
    return stillHere(follow) && p?.status==='active' && p.revision===follow.projectRevision+1 &&
      p.operations.length===1 && receipt.id===follow.receipt.operationId && receipt.criterionIndex===0 &&
      JSON.stringify(receipt.objectIds)===JSON.stringify(ids) && !readPendingPersonalProjectApply() &&
      worldState.objects.length===ids.length && worldState.objects.every(o=>ids.includes(o.id) && o.ownerId===follow.ownerId) &&
      (worldState.revision===follow.receipt.revision ||
        (worldState.revision===follow.receipt.revision+1 && worldState.activations?.some(a=>a.revision===worldState.revision && a.capabilityId==='lamp'))) &&
      (!target || target.revision===worldState.revision);
  }
  function endConversation(message) {
    follow=null;
    attempted=true;
    reset(message);
    void bridge.openCode('stop');
  }
  function syncFollow() {
    if (!followCurrent() || personalProjectMutation) return endConversation('Context changed. Conversation closed. Check Personal projects for receipts.');
    if (target) return;
    const ready=lampReady() && !personalProjectsLoading;
    more.disabled=!ready || !again.checked;
    again.disabled=newChat.disabled=!ready;
    const chat=newChat.checked?'a new Alice chat':'the same conversation';
    status.textContent=ready?'Workshop confirmed. Continue in '+chat+' for criterion 2.':
      'Workshop confirmed. Enable Lamp build manually and wait for the updated world.';
  }
  again.onchange=()=>{if(follow)syncFollow();};
  newChat.onchange=()=>{again.checked=false;if(follow)syncFollow();};
  more.onclick=async()=>{
    if (!follow || target || more.disabled || !again.checked || !lampReady() || !followCurrent()) return;
    const request=++generation;
    target={ownerId:follow.ownerId,worldId:follow.worldId,projectId:follow.projectId,projectRevision:follow.projectRevision+1,
      criterionIndex:1,revision:worldState.revision,catalogVersion:follow.catalogVersion};
    more.disabled=again.disabled=newChat.disabled=true;
    again.checked=false;
    status.textContent=newChat.checked?'Closing this chat and requesting the pair in a new Alice chat…':'Requesting one button and one lamp…';
    try {
      const result=await bridge.openCode('more',{id:follow.next,target,consent:true,newChat:newChat.checked,url:settings.serverUrl,token:settings.token});
      if (request!==generation) return;
      if (!valid()) return abort();
      show(result);
    } catch { if(request===generation) endConversation('Continuation unavailable. No pair Apply sent.'); }
  };
  function timerCurrent() {
    const project=personalProjects.find(p=>p.id===timer.projectId);
    return stillHere(timer) && project?.status==='active' && project.revision===timer.projectRevision+1 &&
      project.operations.length===2 && project.operations[1].id===timer.operationId &&
      !personalProjectMutation && !readPendingPersonalProjectApply() && lampReady() &&
      worldState.revision===timer.revision;
  }
  function hideRain() {
    rain.hidden=rainConsent.disabled=rainRequest.disabled=true;
    rainConsent.checked=false;
  }
  rainConsent.onchange=()=>{rainRequest.disabled=rain.hidden || !timer?.key || !rainConsent.checked;};
  rainRequest.onclick=async()=>{
    if (rain.hidden || !timer?.key || rainRequest.disabled || !rainConsent.checked) return;
    if (!timerCurrent()) return abort();
    const key=timer.key, request=++generation;
    timer.key=null;
    hideRain();
    timerConsent.checked=false;
    timerConsent.disabled=timerRequest.disabled=true;
    status.textContent='Checking the catalog and asking OpenCode…';
    try {
      const result=await bridge.openCode('ask-rain',{id:key,consent:true,url:settings.serverUrl,token:settings.token});
      if (request!==generation) return;
      if (!timerCurrent()) return abort();
      if (!result?.timerKey || !result.answer) throw Error();
      timer.key=result.timerKey;
      timerConsent.disabled=false;
      status.textContent='OpenCode: '+result.answer+' No changes made. Request a timer preview separately or Stop.';
    } catch { if (request===generation) endConversation('Rain sensor answer unconfirmed. No timer requested.'); }
  };
  timerConsent.onchange=()=>{timerRequest.disabled=!timer?.key || !timerConsent.checked;};
  timerRequest.onclick=async()=>{
    if (!timer?.key || timerRequest.disabled || !timerConsent.checked) return;
    if (!timerCurrent()) return abort();
    const key=timer.key, request=++generation;
    timer.key=null;
    timerConsent.checked=false;
    timerConsent.disabled=timerRequest.disabled=true;
    hideRain();
    status.textContent='Requesting a timer preview in this conversation…';
    try {
      const result=await bridge.openCode('timer-preview',{id:key,consent:true,url:settings.serverUrl,token:settings.token});
      if (request!==generation) return;
      if (!timerCurrent()) return abort();
      timer.preview=result.id;
      status.textContent='Preview only. Use on the new button will turn on the new lamp for '+result.durationSeconds+' seconds, then turn it off. The lamp is currently on.';
      apply.textContent='Apply lamp timer';
      apply.hidden=cancel.hidden=false;
    } catch { if (request===generation) endConversation('Timer preview unavailable. No rule sent.'); }
  };
  async function saveTimer() {
    if (!timer.preview) return;
    if (!timerCurrent()) return abort();
    const first=timer,id=timer.preview;
    reset('Applying the local lamp timer once…');
    const request=generation;
    submitting=first;
    stop.hidden=false;
    let result;
    try {
      result=await bridge.openCode('timer-apply',{id,url:settings.serverUrl,token:settings.token});
      if(!result?.confirmed)throw Error();
    } catch {
      if(request===generation)reset('Timer Apply unconfirmed. Inspect the local button and lamp. No retry.');
      await poll();
      return;
    }
    await poll();
    if(request!==generation)return;
    submitting=null;
    status.textContent='Local lamp timer saved. Use the button to start it. Both project receipts are unchanged.';
    stop.hidden=true;
    if(!result.key)return;
    copy={...first,key:result.key,revision:result.revision};
    if(!copyCurrent(copy))return discardOpenCodeCopy();
    $('oc-copy').hidden=saveCopy.disabled=stop.hidden=false;
    status.textContent+=' To ask a second chat for a copy, save the pair here before moving or using it.';
  }
  function copyCurrent(c) {
    const project=personalProjects.find(p=>p.id===c.projectId);
    return copy===c && stillHere(c) && worldState.revision===c.revision && lampReady() &&
      project?.status==='active' && project.revision===c.projectRevision+1 &&
      project.operations.length===2 && project.operations[1].id===c.operationId &&
      !personalProjectMutation && !readPendingPersonalProjectApply() && !readPendingPersonalBlueprint() &&
      (!c.saved || (selectedPersonalBlueprintId===c.saved.id && selectedPersonalBlueprintVersion===1));
  }
  discardOpenCodeCopy=()=>{
    if(copy)endConversation('Placement discarded. Check Personal Blueprints for any submitted save or placement.');
  };
  const copyAction=(action,c,extra={})=>bridge.openCode(action,{id:c.key,blueprintId:c.saved?.id,
    url:settings.serverUrl,token:settings.token,...extra});
  saveCopy.onclick=async()=>{
    const c=copy;
    if(!c || saveCopy.disabled || personalBlueprintBusy || personalBlueprintLoading ||
       personalBlueprintVersionLoading || personalBlueprintPreview)return;
    if(!copyCurrent(c))return discardOpenCodeCopy();
    saveCopy.disabled=true;
    personalBlueprintBusy=true;
    renderPersonalBlueprints();
    status.textContent='Saving the two confirmed objects locally…';
    try {
      const {key,saved}=await copyAction('pair-save',c);
      if(!copyCurrent(c) || !key || !validPersonalBlueprint(saved,c.ownerId,c.worldId) ||
        saved.sourceRevision!==c.revision)throw Error();
      c.saved=saved;c.key=key;
      personalBlueprints=[saved,...personalBlueprints.filter(item=>item.id!==saved.id)];
      selectedPersonalBlueprintId=saved.id;
      selectedPersonalBlueprintVersion=1;
      if(!await refreshPersonalBlueprintVersions(saved.id,1) || !copyCurrent(c))throw Error();
      $('oc-copy-offer').hidden=copyConsent.disabled=false;
      status.textContent='Pair saved as v1. A new chat can propose a copy. No request sent yet.';
    } catch {
      if(copy===c)endConversation('Check Personal Blueprints before saving again. No placement requested.');
    } finally {
      if(personalBlueprintContextIsCurrent(c.ownerId,c.worldId,c.generation)){
        personalBlueprintBusy=false;renderPersonalBlueprints();
      }
    }
  };
  copyConsent.onchange=()=>{requestCopy.disabled=copyConsent.disabled||!copyConsent.checked;};
  requestCopy.onclick=async()=>{
    const c=copy;
    if(!c?.saved || requestCopy.disabled || !copyConsent.checked || copyConsent.disabled)return;
    if(!copyCurrent(c) || personalBlueprintBusy || personalBlueprintLoading || personalBlueprintVersionLoading ||
       personalBlueprintPreview)return discardOpenCodeCopy();
    requestCopy.disabled=copyConsent.disabled=true;copyConsent.checked=false;
    status.textContent='Requesting one placement in a new Alice chat…';
    try {
      const {key,input,result}=await copyAction('pair-preview',c,{consent:true});
      if(!copyCurrent(c) || personalBlueprintBusy || personalBlueprintPreview || !key ||
         input.worldId!==c.worldId || input.catalogVersion!==c.catalogVersion ||
         !validPersonalBlueprintPreview(result,c.saved,input))throw Error();
      for(const axis of ['x','y','z'])$('personal-blueprint-anchor-'+axis).value=String(input.anchor[axis]);
      $('personal-blueprint-rotation').value=String(input.rotation);
      if(!showPersonalBlueprintPreview(result,c.saved,c.ownerId,c.worldId,c.generation))throw Error();
      c.key=key;
      const shown=personalBlueprintPreview;
      shown.lab={projectId:c.projectId,revision:c.projectRevision+1,pairId:c.operationId,role:personalBlueprintRole};
      shown.discardCopy=discardOpenCodeCopy;
      shown.submittedCopy=()=>reset('Check Personal Blueprints for the placement result.');
      shown.claimCopy=async()=>{
        if(!copyCurrent(c))return false;
        const confirmed=await copyAction('pair-claim',c,{body:shown.apply});
        return confirmed===true && copyCurrent(c);
      };
      $('personal-blueprints').open=true;
      status.textContent=personalBlueprintMessage='Chat closed. Review the amber v1 pair in Personal Blueprints. Apply or cancel there.';
      renderPersonalBlueprints();
    } catch { if(copy===c)endConversation('Placement unavailable. No Apply sent.'); }
  }
  function show(result) {
    const designs=target?result.preview:[result.preview];
    if (result.continuable) {
      // The first group contains only solid blocks. An idle step up would send a move and invalidate its receipt revision.
      const objects=designs.map(({position,size})=>({type:'block',position,size,blocksMovement:true,supportsPlayer:true}));
      const idle=movePlayer({objects},{position:playerPosition,velocityY:playerVelocityY},{position:playerPosition,jump:false},1/60);
      if (idle.position.y!==playerPosition.y) {
        abort();
        status.textContent='This workshop would move the player and end continuation. Nothing was built. Conversation closed. A new request needs your consent.';
        return;
      }
    }
    for (const design of designs) {
      const {mesh,lampId}=buildGhost(design,'opencode-preview-'+meshes.length);
      meshes.push(mesh);
      if (lampId) lampIds.push(lampId);
    }
    preview=result.id;
    retained=!!result.continuable || !!follow;
    stop.hidden=!retained;
    $('oc-timer-offer').hidden=!follow;
    apply.hidden=cancel.hidden=false;
    apply.textContent=follow?'Apply button and lamp to criterion 2':target?'Apply full workshop to criterion '+(target.criterionIndex+1):'Apply block';
    status.textContent=follow?'Preview only. One button and one lamp. No timer or link.':
      target?designs.length+' blocks. Preview only.':'Blue cube, side 2 at (3, 1, 4). Preview only.';
  }
  function abort() {
    if (attempted) return endConversation('Conversation stopped. Check Personal projects for submitted groups.');
    reset('Request discarded. No Apply sent.');
    void bridge.openCode('stop');
  }
  syncOpenCodeProject=()=>{
    if(copy){if(!copyCurrent(copy))discardOpenCodeCopy();return;}
    if (timer) {
      if (!timerCurrent()) endConversation('Context changed. Timer preview discarded.');
      return;
    }
    if (submitting && !stillHere(submitting)) return abort();
    if (follow) return syncFollow();
    if (attempted) return;
    const project=personalProjects.find(p=>p.id===selectedPersonalProjectId && p.status==='active');
    const key=JSON.stringify([project?.id,project?.revision,project?.criteria]);
    if (key!==selection) {
      selection=key;
      const option=(value,text)=>{const item=document.createElement('option');item.value=value;item.textContent=text;return item;};
      criterion.replaceChildren(option('',project?'Choose a project criterion':'Select an active personal project first'),
        ...(project?.criteria||[]).map((text,i)=>option(String(i),(i+1)+'. '+text)));
      criterion.value='';
      if (!consent.disabled) consent.checked=false;
    }
    if (target && !valid()) abort();
    enable();
  };
  if (typeof personalProjects!=='undefined') syncOpenCodeProject();
  task.oninput=criterion.onchange=()=>{consent.checked=false;enable();};
  consent.onchange=enable;
  stop.onclick=abort;
  send.onclick=async()=>{
    if (attempted || !consent.checked || send.disabled || consent.disabled) return;
    const brief=task.value.trim();
    target=brief?binding():null;
    if (brief && !target) return;
    const request=++generation;
    task.disabled=criterion.disabled=send.disabled=consent.disabled=true;
    stop.hidden=false;
    status.textContent='Checking isolation and requesting preview…';
    try {
      const result=await bridge.openCode('start',{consent:true,url:settings.serverUrl,token:settings.token,
        ...(target?{workshop:{target,task:brief}}:{})});
      if (generation!==request) return;
      if (target && !valid()) return abort();
      show(result);
    } catch {
      if (generation!==request) return;
      abort();
      status.textContent='No preview. Check the workshop vocabulary, pinned archive, isolation, empty local world, Codex disconnect and model availability.';
    }
  };
  async function approveGroup(id) {
    if (!valid()) return abort();
    const request=generation,retainTimer=!!follow && keepTimer.checked;
    $('oc-timer-offer').hidden=true;
    preview=null;
    cancel.hidden=apply.hidden=true;
    stop.hidden=false;
    status.textContent='Checking project and preview…';
    try {
      const pending=await bridge.openCode('project',{id,target,url:settings.serverUrl,token:settings.token});
      if (request!==generation) return;
      if (!valid() || pending.projectId!==target.projectId || pending.criterionIndex!==target.criterionIndex ||
          pending.body.catalogVersion!==target.catalogVersion || pending.body.actions.length!==meshes.length ||
          !validPendingPersonalProjectApply(pending,target.ownerId,target.worldId)) return abort();
      const first={...target,generation:worldConnectionGeneration};
      const keep=retained, pair=!!follow;
      savePendingPersonalProjectApply(target.ownerId,target.worldId,pending);
      attempted=true;
      reset('Submitting the entire local group once. See Personal projects for the receipt.');
      const savedGeneration=generation;
      if (keep) submitting=first;
      stop.hidden=!keep;
      const receipt=await submitPendingPersonalProjectApply(pending);
      await poll();
      if (generation!==savedGeneration) return;
      if (!receipt || readPendingPersonalProjectApply(first.ownerId,first.worldId)) {
        endConversation('Group Apply unconfirmed. Refresh Personal projects or resume the same Apply.');
        return;
      }
      if (!keep) { status.textContent='Check the local project for its workshop receipt.'; return; }
      if (!stillHere(first)) return endConversation('Context changed. Check the original local project for its receipt.');
      const result=await bridge.openCode('confirm',{id:pending.operationId,receipt,keepTimer:retainTimer,url:settings.serverUrl,token:settings.token});
      if (generation!==savedGeneration) return;
      if (pair && result.complete && result.timerKey && retainTimer) {
        submitting=null;
        timer={...first,operationId:pending.operationId,key:result.timerKey,revision:result.revision};
        if (!timerCurrent()) return abort();
        $('oc-timer').hidden=false;
        rain.hidden=rainConsent.disabled=false;
        timerConsent.disabled=false;
        status.textContent='Two receipts confirmed. Ask about rain, request a timer preview or Stop to finish.';
        return;
      }
      if (pair && result.complete) {
        reset('Workshop and button/lamp group confirmed. Two receipts. Conversation closed.');
        return;
      }
      if (!result.next || !stillHere(first)) return endConversation('Conversation closed. Check Personal projects.');
      submitting=null;
      follow={...first,receipt,next:result.next};
      $('oc-follow').hidden=false;
      $('oc-target').textContent=personalProjects.find(p=>p.id===first.projectId).criteria[1];
      syncFollow();
    } catch {
      if (attempted && !stop.hidden) endConversation('Conversation closed. Check Personal projects for the Apply result.');
      else if (!attempted && request===generation) abort();
    }
  }
  async function decide(decision) {
    if (timer) return decision==='apply'?saveTimer():endConversation('Timer cancelled. Both groups are unchanged.');
    if (!preview) return;
    if (target && decision==='apply') return approveGroup(preview);
    if (follow) return endConversation('Cancelled. The workshop is unchanged.');
    const id=preview;
    attempted=decision==='apply';
    reset(attempted?'Applying once in the local lab…':'Cancelling…');
    task.disabled=criterion.disabled=consent.disabled=true;
    const request=generation;
    try {
      const object=await bridge.openCode(decision,{id,url:settings.serverUrl,token:settings.token});
      if (request===generation) reset(object?'Built local block '+object:'Cancelled.');
    } catch {
      if (request===generation) reset(attempted?'Local Apply unconfirmed. Inspect the local world. No retry.':'Cancellation unconfirmed.');
    }
    await poll();
  }
  apply.onclick=()=>decide('apply');
  cancel.onclick=()=>decide('cancel');
  return ()=>{ if (!stop.hidden || preview) abort(); };
}
var syncOpenCodeProject;
var discardOpenCodeCopy;
let resetOpenCode;
try { initScene(); } catch (error) { $('scene-error').hidden = false; $('scene-error').textContent = `3D rendering unavailable: ${error.message}. Check hardware acceleration and restart.`; }
if (!bridge) { feedback('Open this app through its desktop launcher.', true); $('settings-open').disabled = true; }
else {
  $('update-distribution-setting').hidden = bridge.platform !== 'win32';
  try { const saved = await bridge.loadSettings(); settings = { ...settings, ...saved }; $('lighting-quality').value=settings.lightingQuality||'full'; $('workspace').value = settings.workspacePath || ''; $('codex').value = settings.codexPath || ''; $('server-url').value = settings.serverUrl; if (!/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(settings.serverUrl)) settings.token = ''; $('token').value = settings.token; } catch (error) { feedback(error.message, true); }
  void bridge.checkStartupUpdates().then(showStartupUpdateNotice).catch(() => showStartupUpdateNotice({ status: 'unavailable' }));
  bridge.onCodexEvent(codexEvent); await poll(); setInterval(poll, 1000); setInterval(syncPosition, 250);
  if (scene && bridge.platform==='win32' && await bridge.openCode?.('available')) resetOpenCode=setupOpenCode();
}
