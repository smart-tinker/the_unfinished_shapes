import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = id => document.getElementById(id);
const bridge = window.tus;
let settings = { serverUrl: 'http://127.0.0.1:4317', token: '' };
let selectedKind = 'block', selectedId = null, worldRevision = -1, connected = false, busy = false;
let settingsGeneration = 0;
let pollRunning = false, moveRunning = false, playerPosition = { x: 0, y: 1, z: 0 }, meId = null, localMovementVersion = 0, latestStateRevision = -1;
let scene, renderer, camera, controls, player, companion, selectionBox;
let objectSnapshot = '';
let inspectorBase = null, inspectorDirty = false, editing = false, role = 'viewer';
const objectData = new Map();
const meshes = new Map(), otherPlayers = new Map(), keys = new Set();
const sceneRoot = new THREE.Group();
const clock = new THREE.Clock();
const feedback = (text, error = false) => { $('world-message').textContent = text; $('world-message').classList.toggle('error', error); };
function addMessage(text, kind = 'system') {
  const article = document.createElement('article'); article.className = `chat-message ${kind}`;
  article.textContent = text; $('chat').append(article); $('chat').scrollTop = $('chat').scrollHeight; return article;
}
function updateChatControls() {
  $('send').disabled = !connected || busy; $('prompt').disabled = !connected;
  $('interrupt').disabled = !connected || !busy;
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
function initScene() {
  scene = new THREE.Scene(); scene.background = new THREE.Color('#93b1b2'); scene.fog = new THREE.Fog('#93b1b2', 70, 150);
  camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, .1, 220); camera.position.set(33, 28, 38);
  renderer = new THREE.WebGLRenderer({ antialias: true }); renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap; renderer.outputColorSpace = THREE.SRGBColorSpace;
  $('viewport').append(renderer.domElement); controls = new OrbitControls(camera, renderer.domElement); controls.target.set(0, 0, 0); controls.maxPolarAngle = Math.PI / 2.1; controls.minDistance = 8; controls.maxDistance = 100; controls.enableDamping = true;
  scene.add(new THREE.HemisphereLight('#fff9df', '#4e7472', 2.6));
  const sun = new THREE.DirectionalLight('#ffe0a5', 3.1); sun.position.set(-20, 38, 18); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.camera.left = -45; sun.shadow.camera.right = 45; sun.shadow.camera.top = 45; sun.shadow.camera.bottom = -45; sun.shadow.normalBias = .04; scene.add(sun);
  const water = new THREE.Mesh(new THREE.PlaneGeometry(500, 500), new THREE.MeshStandardMaterial({ color: '#628d97', roughness: .3, metalness: .16 })); water.rotation.x = -Math.PI / 2; water.position.y = -1.1; water.receiveShadow = true; scene.add(water);
  const island = new THREE.Mesh(new THREE.BoxGeometry(48, 1.5, 48), new THREE.MeshStandardMaterial({ color: '#a9bca6', roughness: 1 })); island.position.y = -.85; island.receiveShadow = true; scene.add(island);
  const grid = new THREE.GridHelper(48, 24, '#738f7f', '#91aa95'); grid.position.y = -.08; grid.material.opacity = .45; grid.material.transparent = true; scene.add(grid);
  // The island is decoration. Authoritative object positions come only from the server.
  scene.add(sceneRoot); player = avatar('#f2e7cf'); scene.add(player);
  companion = new THREE.Mesh(new THREE.OctahedronGeometry(.46), new THREE.MeshStandardMaterial({ color: '#efbd61', roughness: .35, metalness: .3 })); companion.castShadow = true; scene.add(companion);
  renderer.domElement.addEventListener('pointerdown', event => { renderer.domElement.dataset.startX = event.clientX; renderer.domElement.dataset.startY = event.clientY; });
  renderer.domElement.addEventListener('pointerup', event => {
    if (Math.hypot(event.clientX - Number(renderer.domElement.dataset.startX), event.clientY - Number(renderer.domElement.dataset.startY)) > 5) return;
    const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2(event.clientX / innerWidth * 2 - 1, -(event.clientY / innerHeight) * 2 + 1), camera);
    const hit = ray.intersectObjects([...meshes.values()], true)[0]; let object = hit?.object;
    while (object && !object.userData.worldId) object = object.parent;
    selectObject(object?.userData.worldId ?? null);
  });
  window.addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), .05), typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) || $('settings').open;
    if (!typing) {
      let x = Number(keys.has('d')) - Number(keys.has('a')), z = Number(keys.has('s')) - Number(keys.has('w'));
      const length = Math.hypot(x, z); if (length) { x /= length; z /= length; const nextX = Math.max(-99, Math.min(99, playerPosition.x + x * dt * 5)), nextZ = Math.max(-99, Math.min(99, playerPosition.z + z * dt * 5)); if (nextX !== playerPosition.x || nextZ !== playerPosition.z) { playerPosition.x = nextX; playerPosition.z = nextZ; localMovementVersion++; } }
    }
    player.position.set(playerPosition.x, 0, playerPosition.z);
    companion.position.lerp(new THREE.Vector3(playerPosition.x + 1.5, 1.7 + Math.sin(performance.now() / 700) * .12, playerPosition.z + 1.2), .05); companion.rotation.y += dt * .4;
    $('coordinates').textContent = `X ${playerPosition.x.toFixed(1)} · Z ${playerPosition.z.toFixed(1)}`;
    controls.update(); renderer.render(scene, camera);
  });
}
function objectMesh(object) {
  const group = new THREE.Group(); group.userData.worldId = object.id;
  const { x, y, z } = object.size;
  const material = new THREE.MeshStandardMaterial({ color: object.color, roughness: .85 });
  const addBox = (w, h, d, px, py, pz, mat = material) => { const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); mesh.position.set(px, py, pz); mesh.castShadow = true; mesh.receiveShadow = true; group.add(mesh); };
  addBox(x, y, z, 0, 0, 0);
  if (object.type === 'bridge') {
    const rail = new THREE.MeshStandardMaterial({ color: '#615950', roughness: .8 });
    addBox(x, .18, .15, 0, y / 2 + .65, z / 2 - .15, rail); addBox(x, .18, .15, 0, y / 2 + .65, -z / 2 + .15, rail);
  }
  if (object.type === 'port') {
    const pole = new THREE.MeshStandardMaterial({ color: '#5b6259' });
    addBox(.18, 3, .18, -x / 2 + .6, y / 2 + 1.5, -z / 2 + .6, pole);
    addBox(1.2, .7, .06, -x / 2 + 1.2, y / 2 + 2.5, -z / 2 + .6, new THREE.MeshStandardMaterial({ color: '#eac16c' }));
  }
  group.position.set(object.position.x, object.position.y, object.position.z); return group;
}
function disposeGroup(group) { group.traverse(child => { child.geometry?.dispose(); if (child.material) child.material.dispose(); }); }
function fillInspector(object) {
  inspectorBase = object ? structuredClone(object) : null; inspectorDirty = false;
  $('edit-form').hidden = !object;
  if (!object) return;
  for (const field of ['position', 'size']) for (const axis of ['x', 'y', 'z']) $(`edit-${field}-${axis}`).value = object[field][axis];
  $('edit-color').value = object.color;
  const canEdit = role === 'admin' || (role === 'builder' && object.ownerId === meId);
  $('edit-fields').disabled = editing || !canEdit;
  $('edit-message').textContent = !canEdit ? 'Read-only: you do not have permission to edit this shape.' : 'Changes are checked by the world server.';
}
function selectObject(id, fromPoll = false) {
  if (!fromPoll && id !== selectedId && inspectorDirty && !window.confirm('Discard unapplied changes to this shape?')) return;
  const changed = id !== selectedId; selectedId = id;
  if (selectionBox) { scene.remove(selectionBox); selectionBox.geometry.dispose(); selectionBox.material.dispose(); selectionBox = null; }
  if (id && meshes.has(id)) { selectionBox = new THREE.BoxHelper(meshes.get(id), '#ffe5a1'); scene.add(selectionBox); }
  const object = objectData.get(id);
  $('selection-label').textContent = object ? `${object.type} · ${id.slice(0, 12)}` : 'No shape selected';
  $('remove').disabled = !object || !(role === 'admin' || (role === 'builder' && object.ownerId === meId));
  if (changed || !inspectorDirty || !object) fillInspector(object);
  else if (JSON.stringify(object) !== JSON.stringify(inspectorBase)) $('edit-message').textContent = 'This shape changed on the server. Your unapplied values are preserved; Reset reloads the current shape.';
}
function renderWorld(state, movementVersion = localMovementVersion) {
  if (state.revision < latestStateRevision) return;
  latestStateRevision = state.revision;
  const firstState = meId !== state.me.id, savedPlayer = state.players.find(p => p.id === state.me.id);
  if (savedPlayer && movementVersion === localMovementVersion && !moveRunning && (firstState || positionKey(playerPosition) === lastPosition)) { playerPosition = { ...savedPlayer.position }; lastPosition = positionKey(savedPlayer.position); }
  meId = state.me.id; role = state.me.role; $('role').textContent = `Role: ${state.me.role}`; $('revision').textContent = `REV ${state.revision}`;
  const nextSnapshot = JSON.stringify(state.objects);
  if (objectSnapshot !== nextSnapshot) {
    for (const mesh of meshes.values()) { sceneRoot.remove(mesh); disposeGroup(mesh); } meshes.clear();
    objectData.clear();
    for (const object of state.objects) { objectData.set(object.id, object); const mesh = objectMesh(object); meshes.set(object.id, mesh); sceneRoot.add(mesh); }
    selectObject(meshes.has(selectedId) ? selectedId : null, true); worldRevision = state.revision; objectSnapshot = nextSnapshot;
  }
  const live = new Set();
  for (const remote of state.players) {
    if (remote.id === meId) continue; live.add(remote.id);
    if (!otherPlayers.has(remote.id)) { const mesh = avatar('#8ba5c0'); otherPlayers.set(remote.id, mesh); scene.add(mesh); }
    otherPlayers.get(remote.id).position.set(remote.position.x, 0, remote.position.z);
  }
  for (const [id, mesh] of otherPlayers) if (!live.has(id)) { scene.remove(mesh); disposeGroup(mesh); otherPlayers.delete(id); }
}
async function poll() {
  if (pollRunning || !bridge) return; pollRunning = true;
  const generation = settingsGeneration, movementVersion = localMovementVersion;
  try { const state = await request('/state'); if (generation !== settingsGeneration) return; if (state.error) throw new Error(state.message || state.error); if (scene) renderWorld(state, movementVersion); $('connection').textContent = '● World connected'; $('connection').classList.remove('offline'); }
  catch (error) { if (generation !== settingsGeneration) return; $('connection').textContent = '○ World offline'; $('connection').classList.add('offline'); feedback(error.message, true); }
  finally { pollRunning = false; }
}
function positionKey(position) { return `${position.x.toFixed(2)},${position.z.toFixed(2)}`; }
let lastPosition = '';
async function syncPosition() {
  const position = { ...playerPosition }, key = positionKey(position), generation = settingsGeneration, movementVersion = localMovementVersion;
  if (moveRunning || key === lastPosition || !meId || !bridge) return; moveRunning = true;
  try {
    const result = await request('/command', 'POST', { type: 'move', position });
    if (generation === settingsGeneration && !result.error && Number.isSafeInteger(result.revision) && result.revision >= latestStateRevision) {
      latestStateRevision = result.revision;
      if (movementVersion === localMovementVersion) playerPosition = position;
      lastPosition = key;
    } else if (generation === settingsGeneration && !result.error && Number.isSafeInteger(result.revision) && movementVersion === localMovementVersion) {
      lastPosition = positionKey(playerPosition);
    }
  } catch { /* The status poll reports connectivity failures. */ } finally { moveRunning = false; }
}
async function command(body) { const result = await request('/command', 'POST', body); if (result.error) throw new Error(result.message || result.error); await poll(); return result; }

for (const button of document.querySelectorAll('[data-kind]')) button.addEventListener('click', () => { selectedKind = button.dataset.kind; document.querySelectorAll('[data-kind]').forEach(el => el.classList.toggle('selected', el === button)); });
$('build-form').addEventListener('submit', async event => { event.preventDefault(); const button = event.submitter; button.disabled = true; try { await command({ type: 'build', objectType: selectedKind, position: { x: Number($('build-x').value), y: selectedKind === 'block' ? 1 : .5, z: Number($('build-z').value) } }); feedback(`${selectedKind[0].toUpperCase() + selectedKind.slice(1)} placed in the shared world.`); } catch (error) { feedback(error.message, true); } finally { button.disabled = false; } });
$('remove').addEventListener('click', async () => { if (!selectedId) return; const id = selectedId; $('remove').disabled = true; try { await command({ type: 'remove', id }); feedback('Shape removed.'); } catch (error) { feedback(error.message, true); } finally { $('remove').disabled = !selectedId; } });
$('edit-form').addEventListener('input', () => { inspectorDirty = true; });
$('edit-reset').addEventListener('click', () => fillInspector(objectData.get(selectedId)));
$('edit-form').addEventListener('submit', async event => {
  event.preventDefault(); if (!selectedId || !inspectorBase || editing) return;
  const id = selectedId, baseline = inspectorBase, current = objectData.get(id), body = { type: 'update', id };
  for (const field of ['position', 'size']) {
    const value = Object.fromEntries(['x', 'y', 'z'].map(axis => [axis, Number($(`edit-${field}-${axis}`).value)]));
    if (JSON.stringify(value) !== JSON.stringify(baseline[field])) body[field] = value;
  }
  if ($('edit-color').value !== baseline.color) body.color = $('edit-color').value;
  const fields = Object.keys(body).filter(key => !['type', 'id'].includes(key));
  if (!fields.length) { $('edit-message').textContent = 'No changes to apply.'; return; }
  if (!current || fields.some(field => JSON.stringify(current[field]) !== JSON.stringify(baseline[field]))) { $('edit-message').textContent = 'A field you edited also changed on the server. Reset to reload it before applying.'; return; }
  body.expected = Object.fromEntries(fields.map(field => [field, structuredClone(baseline[field])]));
  inspectorDirty = true; editing = true; $('edit-fields').disabled = true; const generation = settingsGeneration;
  try {
    const result = await command(body);
    if (generation !== settingsGeneration) return;
    if (result.object) objectData.set(id, result.object);
    if (selectedId === id) { inspectorDirty = false; fillInspector(objectData.get(id)); $('edit-message').textContent = 'Changes saved on the server.'; }
    feedback('Shape updated on the server.');
  } catch (error) { if (generation === settingsGeneration) { await poll(); if (generation !== settingsGeneration) return; if (selectedId === id) $('edit-message').textContent = error.message + ' Your unapplied values are preserved. Reset to reload the server values.'; feedback(error.message, true); } }
  finally { editing = false; const object = objectData.get(selectedId); $('edit-fields').disabled = !object || !(role === 'admin' || (role === 'builder' && object.ownerId === meId)); }
});
window.addEventListener('keydown', event => { if (!['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) keys.add(event.key.toLowerCase()); });
window.addEventListener('keyup', event => keys.delete(event.key.toLowerCase())); window.addEventListener('blur', () => keys.clear());
$('find-codex').addEventListener('click', async () => {
  const button=$('find-codex'),results=$('codex-results');button.disabled=true;results.textContent='Looking in known installation locations…';
  try {
    const found=await bridge.findCodex();results.replaceChildren();
    if(!found.candidates.length){const note=document.createElement('p');note.textContent='No native Codex executable found. You can choose its file manually.';results.append(note);}
    for(const candidate of found.candidates){const choice=document.createElement('button');choice.type='button';choice.className='codex-candidate';const label=document.createElement('strong');label.textContent=candidate.label;const location=document.createElement('small');location.textContent=candidate.path;choice.append(label,location);choice.addEventListener('click',()=>{$('codex').value=candidate.path;$('settings-message').textContent='Selected '+candidate.label+'. Connect to use it.';});results.append(choice);}
    for(const tip of found.hints||[]){const note=document.createElement('p');note.className='muted small';note.textContent=tip;results.append(note);}
    if(found.incomplete){const note=document.createElement('p');note.textContent='Some locations could not be inspected. Manual selection is still available.';results.append(note);}
  }catch(error){results.textContent=error.message;}finally{button.disabled=false;}
});
for(const [button,kind,input] of [['browse-codex','codex','codex'],['browse-workspace','workspace','workspace']])$(button).addEventListener('click',async()=>{try{const selected=await bridge.choosePath(kind);if(selected)$(input).value=selected;}catch(error){$('settings-message').textContent=error.message;}});
$('settings-open').addEventListener('click', () => $('settings').showModal()); $('settings-close').addEventListener('click', () => $('settings').close());
function readSettings() { return { ...settings, workspacePath: $('workspace').value.trim(), codexPath: $('codex').value.trim(), serverUrl: $('server-url').value.trim(), token: $('token').value }; }
async function saveSettings() {
  const next = readSettings();
  const changed = ['workspacePath', 'codexPath', 'serverUrl', 'token'].some(key => next[key] !== settings[key]);
  if (next.workspacePath !== settings.workspacePath) next.threadId = '';
  if (changed) {
    await bridge.disconnectCodex(); connected = false; busy = false; updateChatControls();
    $('agent-status').textContent = 'Settings changed · reconnect Codex';
  }
  settings = next; settingsGeneration++;
  const { token, ...persisted } = settings; await bridge.saveSettings(persisted);
  worldRevision = -1; objectSnapshot = ''; meId = null; lastPosition = ''; latestStateRevision = -1; localMovementVersion++; moveStarts.clear();
  if (scene) { selectObject(null, true); objectData.clear(); for (const mesh of meshes.values()) { sceneRoot.remove(mesh); disposeGroup(mesh); } meshes.clear(); for (const mesh of otherPlayers.values()) { scene.remove(mesh); disposeGroup(mesh); } otherPlayers.clear(); }
  await poll();
}
$('save-world').addEventListener('click', async () => { try { await saveSettings(); $('settings-message').textContent = 'World settings saved. Access token is kept only for this session.'; } catch (error) { $('settings-message').textContent = error.message; } });
$('settings-form').addEventListener('submit', async event => { event.preventDefault(); $('connect').disabled = true; $('settings-message').textContent = 'Connecting to your Codex app-server…'; try { await saveSettings(); const result = await bridge.connectCodex({ ...settings, newGameThread: $('new-game-thread').checked }); settings.threadId = result.threadId; $('new-game-thread').checked = false; const { token, ...persisted } = settings; await bridge.saveSettings(persisted); connected = true; $('agent-status').textContent = 'Ready · responds only when asked'; updateChatControls(); $('settings').close(); addMessage(result.resumed ? 'Resumed your saved Codex conversation. It retains the tools registered when it was created. To use updated game commands, open Settings and explicitly select “Create a new game conversation”, then Connect. Your old conversation and its history are preserved. No request has been sent.' : 'Connected to your Codex workspace. No request has been sent.'); } catch (error) { $('settings-message').textContent = error.message; } finally { $('connect').disabled = false; } });
const toolRows = new Map(), itemRows = new Map(), moveStarts = new Map();
let stopRequested = false, acceptedThreadId = null, currentTurnId = null;
const retiredTurns = new Set();
function activityThread(threadId) {
  if (threadId !== acceptedThreadId) { retiredTurns.clear(); currentTurnId = null; moveStarts.clear(); }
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
  if (event.name === 'world_schema') return 'Read action schema';
  if (!['world_command', 'world_build', 'world_action'].includes(event.name)) return 'Requested tool';
  const args = toolArguments(event);
  if (!args) return ['world_build', 'world_action'].includes(event.name) ? 'Build shape (invalid design)' : 'World command';
  if (event.name === 'world_build') return constructionLabel(args) || 'Build shape (invalid design)';
  if (event.name === 'world_action') return constructionLabel({ objectType: args.capabilityId, position: args.input?.position }) || 'Build shape';
  const labels = { build: 'Build shape', update: 'Edit shape', remove: 'Remove shape', move: 'Move player' };
  return args?.command?.type === 'build' ? constructionLabel(args.command) || 'Build shape' : labels[args?.command?.type] || labels[args?.type] || 'World command';
}
function previewAction(response) {
  const action = response?.apply, preview = response?.preview;
  const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
  const vector = (value, size = false) => keys(value, ['x', 'y', 'z']) && ['x', 'y', 'z'].every(axis => Number.isFinite(value[axis]) && (size ? value[axis] >= .25 && value[axis] <= 50 : Math.abs(value[axis]) <= 1000));
  if (!keys(action, ['worldId', 'catalogVersion', 'capabilityId', 'action', 'input']) || typeof action.worldId !== 'string' || !Number.isSafeInteger(action.catalogVersion) || action.catalogVersion < 1 || !['block', 'bridge', 'port'].includes(action.capabilityId) || action.action !== 'build') return null;
  if (!keys(action.input, ['position', 'size', 'color']) || !keys(preview, ['objectType', 'position', 'size', 'color']) || preview.objectType !== action.capabilityId || !vector(action.input.position) || !vector(action.input.size, true) || typeof action.input.color !== 'string' || !/^#[a-fA-F0-9]{6}$/.test(action.input.color)) return null;
  if (JSON.stringify(preview.position) !== JSON.stringify(action.input.position) || JSON.stringify(preview.size) !== JSON.stringify(action.input.size) || preview.color !== action.input.color) return null;
  return action;
}
function offerPreview(row, label, response) {
  const action = previewAction(response);
  if (!action) return false;
  const generation = settingsGeneration;
  row.textContent = (constructionLabel(response.preview, 'Preview') || label) + ' · ready to apply';
  row.dataset.status = 'preview';
  const apply = document.createElement('button'); apply.type = 'button'; apply.textContent = 'Apply build';
  apply.addEventListener('click', async () => {
    if (apply.disabled) return;
    apply.disabled = true; cancel.disabled = true;
    if (generation !== settingsGeneration) { row.textContent = label + ' · preview expired after settings changed'; row.dataset.status = 'expired'; return; }
    row.dataset.status = 'applying'; apply.textContent = 'Applying…';
    try {
      const result = await request('/action', 'POST', action);
      if (generation !== settingsGeneration) { row.textContent = label + ' · Apply outcome unknown after settings changed'; row.dataset.status = 'unknown'; return; }
      if (!Number.isSafeInteger(result?.revision) || typeof result.object?.id !== 'string' || result.object.type !== action.capabilityId) throw new Error('unconfirmed');
      row.textContent = (constructionLabel(result.object, 'Built') || label) + ' · server confirmed · revision ' + result.revision;
      row.dataset.status = 'completed';
      await poll();
    } catch {
      if (generation === settingsGeneration) { row.textContent = label + ' · Apply was not confirmed. Refresh the world before retrying.'; row.dataset.status = 'unknown'; }
    }
  });
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel preview';
  cancel.addEventListener('click', () => { apply.disabled = true; row.textContent = label + ' · preview cancelled'; row.dataset.status = 'cancelled'; });
  row.append(apply); row.append(cancel);
  return true;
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
      const position = started.position;
      if (started.version === localMovementVersion && position && ['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]) && Math.abs(position[axis]) <= 1000)) { playerPosition = { x: position.x, y: position.y, z: position.z }; lastPosition = positionKey(playerPosition); }
    }
  }
  const revision = Number.isSafeInteger(response?.revision) && response.revision >= 0 ? ` · revision ${response.revision}` : '';
  const constructionRequest = event.name === 'world_action' || event.name === 'world_build' || (event.name === 'world_command' && toolArguments(event)?.command?.type === 'build');
  if (constructionRequest) {
    if (success && offerPreview(row, label, response)) return;
    row.textContent = label + (success ? ' · preview not confirmed' : ' · failed');
    row.dataset.status = success ? 'unconfirmed' : 'failed';
  } else {
    row.textContent = label + (success ? ' · completed' : ' · failed') + revision; row.dataset.status = success ? 'completed' : 'failed';
  }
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
let streamMessage = null;
$('chat-form').addEventListener('submit', async event => { event.preventDefault(); const text = $('prompt').value.trim(); if (!text || !connected || busy) return; busy = true; startActivity(); updateChatControls(); addMessage(text, 'user'); $('prompt').value = ''; streamMessage = null; try { await bridge.sendPrompt(text); } catch (error) { addMessage(error.message, 'error'); $('activity-state').textContent = 'Error'; $('agent-stop-reason').textContent = 'Request could not be confirmed: ' + error.message; busy = false; updateChatControls(); } });
$('interrupt').addEventListener('click', async () => { $('interrupt').disabled = true; try { stopRequested = true; $('activity-state').textContent = 'Stopping'; $('agent-stop-reason').textContent = 'Stop requested; waiting for Codex to confirm interruption.'; await bridge.interrupt(); } catch (error) { addMessage(error.message, 'error'); $('interrupt').disabled = !busy; } });
function codexEvent(event) {
  if (event.type === 'tool-start' || event.type === 'tool-result') toolActivity(event);
  if (event.type === 'connected') { activityThread(event.threadId); connected = true; settings.threadId = event.threadId; $('agent-status').textContent = 'Ready · responds only when asked'; }
  if (event.type === 'error') addMessage(event.message || 'Codex reported an error.', 'error');
  if (event.type === 'disconnected') { $('activity-state').textContent = 'Disconnected'; $('agent-stop-reason').textContent = busy ? 'Connection ended before turn completion was confirmed. Check the world before retrying.' : 'Codex connection ended.'; connected = false; busy = false; $('agent-status').textContent = 'Codex disconnected'; addMessage(event.message || 'Codex disconnected.', 'error'); }
  if (event.type === 'approval') {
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
    notificationActivity(event.method, p);
    if (event.method === 'turn/started') { busy = true; $('agent-status').textContent = 'Working on your request…'; }
    if (event.method === 'item/agentMessage/delta') { if (!streamMessage) streamMessage = addMessage('', 'assistant'); streamMessage.textContent += p.delta || ''; $('chat').scrollTop = $('chat').scrollHeight; }
    if (event.method === 'item/completed' && p.item?.type === 'agentMessage') { if (streamMessage) streamMessage.textContent = p.item.text || streamMessage.textContent; else if (p.item.text) addMessage(p.item.text, 'assistant'); streamMessage = null; }
    if (event.method === 'turn/completed') { busy = false; $('agent-status').textContent = 'Ready · responds only when asked'; if (p.turn?.error?.message) addMessage(p.turn.error.message, 'error'); }
    if (event.method === 'error') addMessage(p.error?.message || p.message || 'Codex reported an error.', 'error');
  }
  updateChatControls();
}
try { initScene(); } catch (error) { $('scene-error').hidden = false; $('scene-error').textContent = `3D rendering unavailable: ${error.message}. Check hardware acceleration and restart.`; }
if (!bridge) { feedback('Open this app through its desktop launcher.', true); $('settings-open').disabled = true; }
else {
  try { const saved = await bridge.loadSettings(); settings = { ...settings, ...saved }; $('workspace').value = settings.workspacePath || ''; $('codex').value = settings.codexPath || ''; $('server-url').value = settings.serverUrl; if (!/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(settings.serverUrl)) settings.token = ''; $('token').value = settings.token; } catch (error) { feedback(error.message, true); }
  bridge.onCodexEvent(codexEvent); await poll(); setInterval(poll, 1000); setInterval(syncPosition, 250);
}
