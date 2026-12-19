import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorldServer } from '../src/server.mjs';
import { emptyWorld } from '../src/world.mjs';
import { movePlayer, PLAYER_BOUNDARY, WALK_SPEED } from '../src/movement.mjs';
import { rendererHarness } from './support/renderer-harness.mjs';

const state = (revision, x) => ({
  revision,
  objects: [],
  players: [{ id: 'alice', position: { x, y: 0, z: 0 } }],
  me: { id: 'alice', role: 'builder' },
});

function syncHarness() {
  const h = rendererHarness();
  const sent = [];
  Object.assign(h.context, {
    scene: {}, bridge: { onQuitDialogVisibility(callback) { h.context.quitDialogVisibilityChanged = callback; } }, playerPosition: { x: 0, y: 0, z: 0 }, meId: null,
    movementFrameEpoch: 0, lastMovementSyncFrameEpoch: -1, lastMovementSyncAt: null, performance: { now: () => 0 }, clock: { getDelta: () => 0 }, keys: new Set(),
    settingsGeneration: 0, pollRunning: false, moveRunning: false, jumpRequested: false, playerVelocityY: 0, localMovementVersion: 0, latestStateRevision: -1, worldRevision: -1, objectSnapshot: '[]',
    role: 'viewer', selectedId: null, objectData: new Map(), meshes: new Map(), otherPlayers: new Map(),
    sceneRoot: {}, sent,
    request: async (...args) => { sent.push(args); return { revision: 10 }; },
  });
  h.element('connection').classList = { add() {}, remove() {} };
  h.context.document.hasFocus = () => true;
  h.load('let nativeQuitDialogOpen = false, lastNativeQuitRenderAt = -Infinity;', 'let isFullscreen = false;');
  h.load('function selectObject(', 'function renderWorld(');
  h.load('function renderWorld(', 'async function command(');
  return h;
}

test('a newer server position for the same player is adopted and the next manual step starts there', async () => {
  const h = syncHarness();
  h.context.initial = state(1, 0);
  h.context.agentMove = state(2, 12);
  h.run('renderWorld(initial)');
  h.run('renderWorld(agentMove)');
  assert.equal(h.run('playerPosition.x'), 12);

  h.run('playerPosition.x += 0.25; localMovementVersion++');
  await h.run('syncPosition()');
  const sent = JSON.parse(h.run('JSON.stringify(sent)'));
  assert.deepEqual(sent[0][2], { type: 'move', position: { x: 12.25, y: 0, z: 0 }, jump: false });
});

test('a delayed older world snapshot cannot undo a newer accepted position', () => {
  const h = syncHarness();
  h.context.initial = state(1, 0);
  h.context.agentMove = state(3, 12);
  h.context.delayed = state(2, 4);
  h.run('renderWorld(initial)');
  h.run('renderWorld(agentMove)');
  h.run('renderWorld(delayed)');
  assert.equal(h.run('playerPosition.x'), 12);
});

test('a poll that began before new local input does not overwrite that input', async () => {
  const h = syncHarness();
  h.context.initial = state(1, 0);
  h.run('renderWorld(initial)');
  let resolveState;
  h.context.request = () => new Promise(resolve => { resolveState = resolve; });
  const pending = h.run('poll()');
  h.run('playerPosition.x = 2; localMovementVersion++');
  resolveState(state(2, 1));
  await pending;
  assert.equal(h.run('playerPosition.x'), 2);
});


function activityHarness() {
  const h = syncHarness();
  Object.assign(h.context, { busy: true, latestStateRevision: 1 });
  h.load('const toolRows = new Map()', 'function notificationActivity(');
  h.run("activityThread('thread-1')");
  return h;
}

test('a confirmed agent move is adopted unless newer keyboard input arrived after it started', () => {
  const h = activityHarness();
  h.context.start = { type: 'tool-start', threadId: 'thread-1', turnId: 'turn-1', id: 'call-1', name: 'world_command', arguments: { command: { type: 'move', position: { x: 12, y: 0, z: 0 } } } };
  h.run('toolActivity(start)');
  assert.equal(h.run('moveStarts.size'), 1);
  h.context.result = { ...h.context.start, type: 'tool-result', result: { success: true, contentItems: [{ type: 'inputText', text: '{"revision":2}' }] } };
  h.run('toolActivity(result)');
  assert.equal(h.run('latestStateRevision'), 2);
  assert.equal(h.run('playerPosition.x'), 12);

  h.context.otherStart = { ...h.context.start, id: 'call-2', turnId: 'turn-2' };
  h.run('currentTurnId=null; toolActivity(otherStart)');
  h.run('playerPosition.x=14; localMovementVersion++');
  h.context.otherResult = { ...h.context.otherStart, type: 'tool-result', result: { success: true, contentItems: [{ type: 'inputText', text: '{"revision":3}' }] } };
  h.run('toolActivity(otherResult)');
  assert.equal(h.run('playerPosition.x'), 14);
  assert.equal(h.run('latestStateRevision'), 3);

  h.context.staleStart = { ...h.context.otherStart, id: 'call-3' };
  h.run('toolActivity(staleStart)');
  h.run('settingsGeneration++');
  h.context.staleResult = { ...h.context.staleStart, type: 'tool-result', result: { success: true, contentItems: [{ type: 'inputText', text: '{"revision":4}' }] } };
  h.run('toolActivity(staleResult)');
  assert.equal(h.run('playerPosition.x'), 14);
  assert.equal(h.run('latestStateRevision'), 3);
});


test('the latest server-accepted move wins when an earlier manual request replies later', async () => {
  const h = activityHarness();
  h.context.initial = state(1, 0);
  h.run('renderWorld(initial)');
  h.run('playerPosition.x=2; localMovementVersion++');
  let resolveMove;
  h.context.request = (...args) => new Promise(resolve => { h.context.manualRequest = args; resolveMove = resolve; });
  const pending = h.run('syncPosition()');
  h.context.start = { type: 'tool-start', threadId: 'thread-1', turnId: 'turn-1', id: 'agent-move', name: 'world_command', arguments: { command: { type: 'move', position: { x: 12, y: 0, z: 0 } } } };
  h.run('toolActivity(start)');
  h.context.result = { ...h.context.start, type: 'tool-result', result: { success: true, contentItems: [{ type: 'inputText', text: '{"revision":2}' }] } };
  h.run('toolActivity(result)');
  assert.equal(h.run('playerPosition.x'), 12);
  resolveMove({ revision: 3, position: { x: 2, y: 0, z: 0 }, velocityY: 0 });
  await pending;
  assert.equal(h.run('playerPosition.x'), 2);
});

test('a second client renders the latest server position of the moved player', () => {
  const h = syncHarness();
  h.context.scene = { add() {}, remove() {} };
  h.context.avatar = () => ({ position: { x: 0, y: 0, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); } } });
  h.context.observer = {
    revision: 3,
    objects: [],
    players: [
      { id: 'bob', position: { x: 0, y: 0, z: 0 } },
      { id: 'alice', position: { x: 12, y: 0, z: 0 } },
    ],
    me: { id: 'bob', role: 'builder' },
  };
  h.run('renderWorld(observer)');
  assert.equal(h.context.otherPlayers.get('alice').position.x, 12);

  h.context.observer = {
    ...h.context.observer,
    revision: 4,
    players: [
      { id: 'bob', position: { x: 0, y: 0, z: 0 } },
      { id: 'alice', position: { x: 13, y: 2, z: 0 } },
    ],
  };
  h.run('renderWorld(observer)');
  assert.equal(h.context.otherPlayers.get('alice').position.x, 13);
  assert.equal(h.context.otherPlayers.get('alice').position.y, 2, 'the second client renders the accepted height');
});

test('a poll received during an older move request is adopted after that request settles', async () => {
  const h = syncHarness();
  h.context.initial = state(10, 0);
  h.run('renderWorld(initial)');
  h.run('playerPosition.x = 2; localMovementVersion++');
  let resolveOldMove;
  const moveRequests = [];
  h.context.request = (...args) => {
    if (args[0] === '/command') {
      moveRequests.push(args);
      if (moveRequests.length === 1) return new Promise(resolve => { resolveOldMove = resolve; });
      return Promise.resolve({ revision: 13 });
    }
    return Promise.resolve(state(12, 12));
  };

  const pendingMove = h.run('syncPosition()');
  await h.run('poll()');
  assert.equal(h.run('latestStateRevision'), 12);
  assert.equal(h.run('playerPosition.x'), 2);

  resolveOldMove({ revision: 11 });
  await pendingMove;
  await h.run('syncPosition()');
  await h.run('poll()');

  assert.equal(moveRequests.length, 1, 'the stale local position is not sent again');
  assert.equal(h.run('playerPosition.x'), 12, 'the latest server snapshot replaces the superseded local position');
});


test('world revision follows player-only server updates with unchanged objects', () => {
  const h = syncHarness();
  h.context.initial = state(1, 0);
  h.context.moved = state(2, 4);
  h.run('renderWorld(initial)');
  assert.equal(h.run('worldRevision'), 1);
  h.run('renderWorld(moved)');
  assert.equal(h.run('worldRevision'), 2);
});


test('a grounded landing is synced when the server position differs below the two-decimal key precision', async () => {
  const h = syncHarness();
  Object.assign(h.context, {
    meId: 'alice',
    playerPosition: { x: 2, y: 1.85, z: 0 },
    playerVelocityY: -3.78,
    latestStateRevision: 10,
  });
  const responses = [
    { revision: 11, position: { x: 2, y: 2.0002596, z: 0 }, velocityY: -3.78 },
    { revision: 12, position: { x: 2, y: 2, z: 0 }, velocityY: 0 },
  ];
  h.context.request = async (...args) => { h.context.sent.push(args); return responses.shift(); };

  await h.run('syncPosition()');
  h.context.playerPosition = { x: 2, y: 2, z: 0 };
  h.context.playerVelocityY = 0;
  await h.run('syncPosition()');

  const sent = JSON.parse(h.run('JSON.stringify(sent)'));
  assert.equal(sent.length, 2, 'the grounded correction must reach the server');
  assert.equal(sent[1][2].position.y, 2);
});
test('position keys distinguish exact island edges without changing ordinary grounded dedupe', async () => {
  const h = syncHarness(), edge = PLAYER_BOUNDARY, offset = 0.001;
  const edgeCases = [
    [{ x: edge - offset, y: 0, z: 0 }, { x: edge, y: 0, z: 0 }],
    [{ x: -edge + offset, y: 0, z: 0 }, { x: -edge, y: 0, z: 0 }],
    [{ x: 0, y: 0, z: edge - offset }, { x: 0, y: 0, z: edge }],
    [{ x: 0, y: 0, z: -edge + offset }, { x: 0, y: 0, z: -edge }],
  ];
  for (const [inside, boundary] of edgeCases) {
    h.context.inside = inside;
    h.context.boundary = boundary;
    assert.notEqual(h.run('positionKey(inside)'), h.run('positionKey(boundary)'));
  }

  const ordinaryBefore = { x: 4.231, y: 0, z: 0 }, ordinaryAfter = { x: 4.234, y: 0, z: 0 };
  h.context.ordinaryBefore = ordinaryBefore;
  h.context.ordinaryAfter = ordinaryAfter;
  assert.equal(h.run('positionKey(ordinaryBefore)'), h.run('positionKey(ordinaryAfter)'));
  h.run('lastPosition = positionKey(ordinaryBefore); playerPosition = ordinaryAfter; meId = "alice"; jumpRequested = false; playerVelocityY = 0; moveRunning = false');
  await h.run('syncPosition()');
  assert.equal(h.context.sent.length, 0, 'ordinary grounded sub-centimetre updates remain deduplicated');
});

test('grounded D input posts the final clamped step to the island edge', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'shapes-island-edge-'));
  const dataPath = path.join(directory, 'world.json');
  let app;
  t.after(async () => {
    try { if (app?.listening) await app.shutdown(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });

  const aliceToken = 'test-only-alice-token', bobToken = 'test-only-bob-token';
  const users = {
    [aliceToken]: { id: 'alice', role: 'builder' },
    [bobToken]: { id: 'bob', role: 'viewer' },
  };
  const edgeX = 23.6785, world = emptyWorld();
  world.players.push(
    { id: 'alice', position: { x: edgeX, y: 0, z: 0 }, velocityY: 0 },
    { id: 'bob', position: { x: 0, y: 0, z: 0 }, velocityY: 0 },
  );
  await writeFile(dataPath, JSON.stringify(world));
  app = await createWorldServer({ dataPath, users, port: 0 });
  await app.start();
  const url = 'http://127.0.0.1:' + app.address().port;
  const send = async (body, token = aliceToken) => {
    const response = await fetch(url + '/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const readState = async token => {
    const response = await fetch(url + '/state', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return response.json();
  };

  const primed = await send({ type: 'move', position: { x: edgeX, y: 0, z: 0 } });
  assert.equal(primed.status, 200);
  assert.equal(primed.body.position.x, edgeX);
  await new Promise(resolve => setTimeout(resolve, 260));
  const initial = await readState(aliceToken);
  assert.equal(initial.players.find(player => player.id === 'alice').position.x, edgeX);

  const h = syncHarness(), posts = [], movementEvents = [];
  const frames = { active: true, startedAt: 0, captureRafFrames: true, rafFrames: [], droppedRafFrames: 0 };
  Object.assign(h.context, {
    Date, MAX_SMOKE_RAF_FRAMES: 512, smokeMovementFrameSequence: 0,
    smokeMoveRequestSequence: 0, latestSmokeMovementFrame: null, initial,
    clock: { getDelta: () => .25 }, performance: { now: () => 0 }, movePlayer, WALK_SPEED,
    keys: new Set(), scene: { add() {}, remove() {} }, camera: {}, controls: { update() {} },
    updateBeaconLabels() {}, player: { position: { set() {} } },
    companion: { position: { lerp() {} }, rotation: { y: 0 } },
    THREE: { Vector3: class { constructor(x, y, z) { Object.assign(this, { x, y, z }); } } },
    renderer: { setAnimationLoop(callback) { h.context.runRafFrame = callback; }, render() {} },
  });
  h.context.document.hasFocus = () => true;
  h.run('renderWorld(initial)');
  const saved = initial.players.find(player => player.id === 'alice');
  h.context.saved = saved;
  assert.equal(h.run('playerPosition.x'), edgeX);
  assert.equal(h.run('lastPosition'), h.run('positionKey(saved.position)'),
    'the renderer starts from the acknowledged rounded server position');

  h.context.window.__TUS_SMOKE_JUMP_TRACE_STATE = frames;
  h.context.window.__TUS_SMOKE_JUMP_TRACE = (event, value) => movementEvents.push({ event, value });
  h.context.request = async (...args) => {
    const [route, method, command] = args, response = await send(command);
    posts.push({ route, method, command, ...response });
    return response.body;
  };
  const rendererSource = readFileSync(new URL('../src/renderer.mjs', import.meta.url), 'utf8');
  const frameStart = rendererSource.indexOf('renderer.setAnimationLoop(() => {');
  const frameEndMarker = String.fromCharCode(10) + '  });';
  const frameEnd = rendererSource.indexOf(frameEndMarker, frameStart);
  assert.ok(frameStart >= 0 && frameEnd > frameStart, 'production renderer frame callback is available');
  h.run(rendererSource.slice(frameStart, frameEnd + frameEndMarker.length));
  h.load("window.addEventListener('keydown', event => {", "window.addEventListener('keyup', event =>");
  h.dispatchWindowEvent('keydown', { code: 'KeyD', key: 'd', repeat: false, preventDefault() {} });
  h.run('runRafFrame()');

  const frame = frames.rafFrames[0];
  assert.ok(frame, 'the production RAF callback records its frame');
  assert.equal(frame.focused, true);
  assert.equal(frame.dHeld, true);
  assert.equal(frame.typing, false);
  assert.equal(frame.inputX, 1);
  assert.equal(frame.before.x, edgeX);
  assert.equal(frame.resolved.x, 23.68);
  assert.equal(frame.resolved.y, 0);

  await h.run('syncPosition()');
  const alice = await readState(aliceToken), bob = await readState(bobToken);
  const aliceAtEdge = alice.players.find(player => player.id === 'alice');
  const bobAlice = bob.players.find(player => player.id === 'alice');
  const observed = {
    frame: { dHeld: frame.dHeld, inputX: frame.inputX, before: frame.before.x, desired: frame.desired.x, resolved: frame.resolved.x },
    skip: movementEvents.find(event => event.event === 'move.skip')?.value ?? null,
    posts: posts.map(({ route, method, command, status, body }) => ({ route, method, position: command.position, status, result: body.position })),
    serverX: aliceAtEdge.position.x,
  };
  assert.equal(posts.length, 1, 'the resolved grounded edge step must POST; observed ' + JSON.stringify(observed));
  assert.equal(posts[0].route, '/command');
  assert.equal(posts[0].method, 'POST');
  assert.ok(posts[0].body.position.x >= 23.679999);
  assert.ok(aliceAtEdge.position.x >= 23.679999);
  assert.equal(alice.revision, bob.revision);
  assert.deepEqual(bobAlice.position, aliceAtEdge.position);

  h.context.acknowledgedEdge = aliceAtEdge.position;
  assert.equal(h.run('lastPosition'), h.run('positionKey(acknowledgedEdge)'));
  await h.run('syncPosition()');
  await h.run('syncPosition()');
  assert.equal(posts.length, 1, 'the acknowledged edge does not post again');
  assert.deepEqual(movementEvents.slice(-2).map(event => [event.event, event.value]), [
    ['move.skip', 'stationary'], ['move.skip', 'stationary'],
  ]);

  const outward = await send({ type: 'move', position: { x: 30, y: 0, z: 0 } });
  assert.equal(outward.status, 200);
  assert.equal(outward.body.position.x, 23.68);
  const finalAlice = await readState(aliceToken), finalBob = await readState(bobToken);
  assert.equal(finalAlice.revision, finalBob.revision);
  assert.deepEqual(finalBob.players.find(player => player.id === 'alice').position,
    finalAlice.players.find(player => player.id === 'alice').position);
  assert.equal(finalAlice.players.find(player => player.id === 'alice').position.x, 23.68);
});

test('Space keydown links the jump POST response to whether the renderer applied it', async () => {
  const h = syncHarness();
  const response = { revision: 11, position: { x: 14.4, y: 0.2, z: 0 }, velocityY: 7.4 };
  h.context.request = async (...args) => { h.context.sent.push(args); return response; };
  Object.assign(h.context, {
    meId: 'alice',
    playerPosition: { x: 14.4, y: 0, z: 0 },
    playerVelocityY: 0,
    latestStateRevision: 0,
  });
  h.load("window.addEventListener('keydown', event => {", "window.addEventListener('keyup', event =>");
  h.dispatchWindowEvent('keydown', { code: 'Space', repeat: false, preventDefault() {} });
  assert.equal(h.run('jumpRequested'), true, 'the actual Space handler sets local jumpRequested');

  await h.run('syncPosition()');
  const sent = JSON.parse(h.run('JSON.stringify(sent)'));
  assert.deepEqual(sent[0][2], {
    type: 'move',
    position: { x: 14.4, y: 0, z: 0 },
    jump: true,
  });
  const trace = h.jumpTrace();
  assert.deepEqual(trace, {
    spaceKeydown: true,
    jumpRequested: true,
    firstMoveJump: true,
    firstMoveSkip: null,
    firstMoveResult: 'accepted',
    jumpPostResponse: {
      postAttempted: true, responseReceived: true, outcome: 'accepted',
      serverPosition: { x: 14.4, y: 0.2, z: 0 },
      serverVelocityY: 7.4, serverRevision: 11, clientApplied: true,
    },
  }, 'the jump response is tied to the jump POST and reports client application');
  assert.doesNotMatch(JSON.stringify(trace), /alice|token|private|https|home|tmp/i);
});

test('jump POST response is reported as unapplied when newer local input wins', async () => {
  const h = syncHarness();
  const response = { revision: 11, position: { x: 14.4, y: 0.2, z: 0 }, velocityY: 7.4 };
  h.context.request = async (...args) => {
    h.context.sent.push(args);
    h.context.localMovementVersion++;
    return response;
  };
  Object.assign(h.context, {
    meId: 'alice',
    playerPosition: { x: 14.4, y: 0, z: 0 },
    playerVelocityY: 0,
    latestStateRevision: 0,
  });
  h.load("window.addEventListener('keydown', event => {", "window.addEventListener('keyup', event =>");
  h.dispatchWindowEvent('keydown', { code: 'Space', repeat: false, preventDefault() {} });

  await h.run('syncPosition()');
  const trace = h.jumpTrace();
  assert.equal(h.run('playerPosition.y'), 0, 'the stale response does not replace newer local state');
  assert.deepEqual(trace.jumpPostResponse, {
    postAttempted: true, responseReceived: true, outcome: 'accepted',
    serverPosition: { x: 14.4, y: 0.2, z: 0 },
    serverVelocityY: 7.4, serverRevision: 11, clientApplied: false,
  });
});

test('jump trace captures a move-running skip and a failed request without its error text', async () => {
  const h = syncHarness();
  Object.assign(h.context, {
    meId: 'alice',
    playerPosition: { x: 14.4, y: 0, z: 0 },
    playerVelocityY: 0,
    latestStateRevision: 0,
    moveRunning: true,
  });
  h.load("window.addEventListener('keydown', event => {", "window.addEventListener('keyup', event =>");
  h.dispatchWindowEvent('keydown', { code: 'Space', repeat: false, preventDefault() {} });

  await h.run('syncPosition()');
  h.context.moveRunning = false;
  h.context.request = async () => { throw new Error('private request detail'); };
  await h.run('syncPosition()');

  const trace = h.jumpTrace();
  assert.deepEqual(trace, {
    spaceKeydown: true,
    jumpRequested: true,
    firstMoveJump: true,
    firstMoveSkip: 'move-running',
    firstMoveResult: 'request-failed',
    jumpPostResponse: { postAttempted: true, responseReceived: false, outcome: 'request-failed', serverPosition: undefined, serverVelocityY: undefined, serverRevision: undefined, clientApplied: false },
  });
  assert.doesNotMatch(JSON.stringify(trace), /private request detail|alice|token/i);
});

test('a delayed fallback ACK cannot overwrite a newer RAF or reset its clock', async () => {
  const h = syncHarness();
  let now = 1250, clockReads = 0;
  const clock = { getDelta() { clockReads++; return .25; } };
  const presentations = [];
  Object.assign(h.context, {
    Date, MAX_SMOKE_RAF_FRAMES: 512, smokeMovementFrameSequence: 0, latestSmokeMovementFrame: null,
    movementFrameEpoch: 4, lastMovementSyncFrameEpoch: 4, lastMovementSyncAt: 1000,
    performance: { now: () => now }, clock, keys: new Set(['d']), meId: 'alice',
    playerPosition: { x: 14.68, y: 1.775, z: 0 }, playerVelocityY: 5,
    localMovementVersion: 1, latestStateRevision: 10, movePlayer, WALK_SPEED,
    worldState: { objects: [] }, scene: {}, camera: {}, controls: { update() {} }, updateBeaconLabels() {},
    player: { position: { set(x, y, z) { presentations.push({ x, y, z }); } } },
    companion: { position: { lerp() {} }, rotation: { y: 0 } },
    THREE: { Vector3: class { constructor(x, y, z) { Object.assign(this, { x, y, z }); } } },
    renderer: { setAnimationLoop(callback) { h.context.runRafFrame = callback; }, render() {} },
  });
  let resolveMove;
  h.context.request = (...args) => {
    h.context.sent.push(args);
    return new Promise(resolve => { resolveMove = resolve; });
  };
  const rendererSource = readFileSync(new URL('../src/renderer.mjs', import.meta.url), 'utf8');
  const frameStart = rendererSource.indexOf('renderer.setAnimationLoop(() => {');
  const frameEndMarker = '\n  });';
  const frameEnd = rendererSource.indexOf(frameEndMarker, frameStart);
  assert.ok(frameStart >= 0 && frameEnd > frameStart);
  h.run(rendererSource.slice(frameStart, frameEnd + frameEndMarker.length));

  const pending = h.run('syncPosition()');
  assert.equal(h.context.sent[0][2].position.x, 15.93, 'one bounded target is sent');
  assert.equal(h.context.playerPosition.x, 14.68, 'the target is not locally applied before the ACK');
  now = 1529;
  h.run('runRafFrame()');
  const hudAfterRaf = h.element('coordinates').textContent;
  assert.equal(presentations.length, 1);
  assert.equal(h.context.movementFrameEpoch, 5);
  assert.equal(h.context.playerPosition.x, 15.93, 'the real RAF advances locally while the ACK is pending');
  resolveMove({ revision: 11, position: { x: 15.93, y: 2.425, z: 0 }, velocityY: .5 });
  await pending;
  assert.equal(h.context.playerPosition.x, 15.93, 'the newer RAF state wins over the delayed ACK');
  assert.equal(h.context.playerPosition.y, 2.425);
  assert.equal(presentations.length, 1, 'stale ACK does not update the avatar presentation');
  assert.equal(h.element('coordinates').textContent, hudAfterRaf, 'stale ACK does not update the HUD');
  assert.equal(clockReads, 1, 'a stale ACK does not consume the RAF clock again');
});

test('airborne syncs without a bounded held-axis step leave the RAF clock untouched', async () => {
  for (const mode of ['no-input', 'blur', 'typing', 'zero-dt']) {
    const h = syncHarness();
    let clockReads = 0;
    const presentations = [];
    const previousHud = 'X 14.7 · Y 1.8 · Z 0.0';
    h.element('coordinates').textContent = previousHud;
    Object.assign(h.context, {
      movementFrameEpoch: 4, lastMovementSyncFrameEpoch: 4,
      lastMovementSyncAt: mode === 'zero-dt' ? 1250 : 1000,
      performance: { now: () => 1250 },
      clock: { getDelta() { clockReads++; return .25; } },
      keys: new Set(mode === 'no-input' ? [] : ['d']),
      player: { position: { set(x, y, z) { presentations.push({ x, y, z }); } } },
      meId: 'alice',
      playerPosition: { x: 14.68, y: 1.775, z: 0 },
      playerVelocityY: 5, localMovementVersion: 1, latestStateRevision: 10,
    });
    h.context.document.hasFocus = () => mode !== 'blur';
    if (mode === 'typing') h.context.document.activeElement = { tagName: 'INPUT' };
    h.context.request = async (...args) => {
      h.context.sent.push(args);
      return {
        revision: 11,
        position: { x: 14.68, y: mode === 'zero-dt' ? 1.775 : 2.425, z: 0 },
        velocityY: mode === 'zero-dt' ? 5 : .5,
      };
    };

    await h.run('syncPosition()');
    const sent = JSON.parse(h.run('JSON.stringify(sent[0])'));
    assert.deepEqual(sent[2].position, { x: 14.68, y: 1.775, z: 0 }, mode + ' sends no X/Z step');
    assert.equal(h.context.playerPosition.y, mode === 'zero-dt' ? 1.775 : 2.425);
    assert.equal(clockReads, 0, mode + ' accepted ACK does not consume the RAF clock');
    assert.equal(h.element('coordinates').textContent, previousHud, mode + ' accepted ACK leaves HUD unchanged');
    assert.deepEqual(presentations, [], mode + ' accepted ACK leaves avatar presentation unchanged');
  }
});

test('held D reaches the platform when two server syncs precede the next renderer frame', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'shapes-jump-sync-'));
  const dataPath = path.join(directory, 'world.json');
  const originalNow = Date.now;
  let now = 1000, app, clockAt = 1000, clockReads = 0, loseFallbackAck = true;
  const clock = { getDelta() { clockReads++; const delta = (now - clockAt) / 1000; clockAt = now; return delta; } };
  t.after(async () => {
    Date.now = originalNow;
    try { if (app?.listening) await app.shutdown(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  Date.now = () => now;

  const users = {
    'test-only-alice-token': { id: 'alice', role: 'builder' },
    'test-only-bob-token': { id: 'bob', role: 'viewer' },
  };
  const initial = emptyWorld();
  initial.objects.push({
    id: 'jump-platform', type: 'block', position: { x: 16, y: 1, z: 0 },
    size: { x: 2, y: 2, z: 2 }, color: '#c8a570', ownerId: 'alice',
    blocksMovement: true, supportsPlayer: true,
  });
  initial.players.push({ id: 'alice', position: { x: 14.4, y: 0, z: 0 }, velocityY: 0 });
  await writeFile(dataPath, JSON.stringify(initial));
  app = await createWorldServer({ dataPath, users, port: 0 });
  await app.start();
  const url = `http://127.0.0.1:${app.address().port}`;
  const send = async (body, token = 'test-only-alice-token') => {
    const response = await fetch(`${url}/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const readState = async token => {
    const response = await fetch(`${url}/state`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    return response.json();
  };

  const setup = await send({ type: 'move', position: { x: 14.4, y: 0, z: 0 }, jump: false });
  assert.equal(setup.status, 200);
  const initialState = await readState('test-only-alice-token');
  const h = syncHarness(), calls = [], presentations = [];
  const jumpStartedAt = 1250;
  const trace = { active: true, startedAt: jumpStartedAt, captureRafFrames: true, rafFrames: [], droppedRafFrames: 0 };
  Object.assign(h.context, {
    Date, MAX_SMOKE_RAF_FRAMES: 512, smokeMovementFrameSequence: 0, smokeMoveRequestSequence: 0, latestSmokeMovementFrame: null,
    movementFrameEpoch: 0, lastMovementSyncFrameEpoch: -1, lastMovementSyncAt: null,
    clock, performance: { now: () => now },
    movePlayer, WALK_SPEED, worldState: initialState,
    playerPosition: { x: 14.4, y: 0, z: 0 }, playerVelocityY: 0, jumpRequested: false,
    localMovementVersion: 0, latestStateRevision: initialState.revision, meId: 'alice', lastPosition: '',
    keys: new Set(), scene: {}, camera: {}, controls: { update() {} }, updateBeaconLabels() {},
    player: { position: { set(x, y, z) { presentations.push({ x, y, z }); } } },
    companion: { position: { lerp() {} }, rotation: { y: 0 } },
    THREE: { Vector3: class { constructor(x, y, z) { Object.assign(this, { x, y, z }); } } },
    renderer: { setAnimationLoop(callback) { h.context.runRafFrame = callback; }, render() {} },
  });
  h.context.document.hasFocus = () => true;
  h.context.window.__TUS_SMOKE_JUMP_TRACE_STATE = trace;
  h.context.request = async (route, method, body) => {
    const response = await send(body);
    calls.push({ at: now, route, method, request: body, ...response });
    if (loseFallbackAck && now === jumpStartedAt + 250) { loseFallbackAck = false; throw new Error('test-only response loss'); }
    return response.body;
  };
  h.load("window.addEventListener('keydown', event => {", "window.addEventListener('keyup', event =>");
  h.dispatchWindowEvent('keydown', { code: 'KeyD', key: 'd', repeat: false, preventDefault() {} });
  h.dispatchWindowEvent('keydown', { code: 'Space', key: ' ', repeat: false, preventDefault() {} });

  const rendererSource = readFileSync(new URL('../src/renderer.mjs', import.meta.url), 'utf8');
  const frameStart = rendererSource.indexOf('renderer.setAnimationLoop(() => {');
  const frameEndMarker = '\n  });';
  const frameEnd = rendererSource.indexOf(frameEndMarker, frameStart);
  assert.ok(frameStart >= 0 && frameEnd > frameStart, 'production renderer frame callback is available');
  h.run(rendererSource.slice(frameStart, frameEnd + frameEndMarker.length));
  assert.equal(typeof h.context.runRafFrame, 'function', 'production renderer callback is installed');

  now = jumpStartedAt;
  h.run('runRafFrame()');
  await h.run('syncPosition()');
  const hudBeforeLostAck = h.element('coordinates').textContent;
  const jumpTrace = h.jumpTrace();
  assert.equal(jumpTrace.spaceKeydown, true);
  assert.equal(jumpTrace.firstMoveJump, true);
  assert.equal(jumpTrace.firstMoveResult, 'accepted');
  assert.equal(jumpTrace.jumpPostResponse.clientApplied, true);
  const firstFrame = trace.rafFrames[0];
  assert.equal(firstFrame.focused, true);
  assert.equal(firstFrame.dHeld, true);
  assert.equal(firstFrame.jumpRequested, true);
  assert.equal(firstFrame.inputX, 1);
  assert.ok(Math.abs(firstFrame.desired.x - 15.65) < 1e-9);
  assert.ok(Math.abs(firstFrame.resolved.x - 14.68) < 1e-9);
  assert.ok(Math.abs(jumpTrace.jumpPostResponse.serverPosition.x - 14.68) < 1e-9);
  assert.ok(Math.abs(jumpTrace.jumpPostResponse.serverPosition.y - 1.775) < 1e-9);
  assert.equal(firstFrame.at, jumpStartedAt);

  now = jumpStartedAt + 250;
  await h.run('syncPosition()');
  assert.equal(clockReads, 1, 'a failed fallback ACK does not reset the RAF clock');
  assert.equal(h.context.playerPosition.x, 14.68, 'the fallback target is not locally applied before an ACK');
  assert.equal(presentations.length, 1, 'lost ACK does not update the avatar presentation');
  assert.equal(h.element('coordinates').textContent, hudBeforeLostAck, 'lost ACK does not update the HUD');
  now = jumpStartedAt + 500;
  await h.run('syncPosition()');
  assert.equal(calls[1].request.position.x, calls[2].request.position.x, 'lost-ACK retry repeats the same absolute target');
  assert.equal(calls[1].body.position.x, calls[2].body.position.x, 'the repeated target does not double-step server X');
  assert.equal(clockReads, 2, 'only the applied fallback ACK consumes the idle RAF interval');
  assert.equal(presentations.length, 2, 'the accepted retry updates the avatar presentation');
  assert.equal(h.element('coordinates').textContent,
    `X ${h.context.playerPosition.x.toFixed(1)} · Y ${h.context.playerPosition.y.toFixed(1)} · Z ${h.context.playerPosition.z.toFixed(1)}`,
    'the accepted retry updates the HUD from its server ACK');
  now = jumpStartedAt + 529;
  h.run('runRafFrame()');
  const secondFrame = trace.rafFrames[1];
  assert.equal(secondFrame.focused, true);
  assert.equal(secondFrame.dHeld, true);
  assert.equal(secondFrame.inputX, 1);
  assert.ok(Math.abs(secondFrame.dt - .029) < 1e-9, 'the RAF uses only time after the applied fallback ACK');
  assert.ok(Math.abs(secondFrame.desired.x - secondFrame.before.x - WALK_SPEED * .029) < 1e-9,
    'the held-D step is limited to the remaining .029 seconds');
  assert.ok(Math.abs(secondFrame.resolved.x - secondFrame.desired.x) < 1e-9);
  assert.equal(secondFrame.resolved.y, 2);
  const [gateXPart, gateYPart] = h.element('coordinates').textContent.split(' · ');
  const gateX = Number(gateXPart.slice(2)), gateY = Number(gateYPart.slice(2));
  assert.ok(gateX >= 15 && gateX < 17 && gateY > 0, 'the accepted server response reaches the unchanged HUD gate');
  h.dispatchWindowEvent('keyup', { code: 'Space', key: ' ' });
  h.dispatchWindowEvent('keyup', { code: 'KeyD', key: 'd' });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(call => call.at - jumpStartedAt), [0, 250, 500]);
  assert.ok(calls.slice(1).every(call => call.at < jumpStartedAt + 529 && call.status === 200));
  assert.equal(clockReads, 3);
  assert.equal(secondFrame.at - jumpStartedAt, 529);

  now = jumpStartedAt + 750;
  await h.run('syncPosition()');
  now = jumpStartedAt + 1000;
  await h.run('syncPosition()');
  assert.ok(now - jumpStartedAt < 5000, 'the controlled schedule stays within the packaged smoke budget');
  assert.equal(calls.length, 4, 'the held-D frame is persisted once and the next stationary sync is skipped');
  assert.deepEqual(calls.map(call => call.at - jumpStartedAt), [0, 250, 500, 750]);
  assert.equal(calls[3].status, 200);
  assert.equal(calls[3].body.position.x, secondFrame.resolved.x);
  assert.equal(calls[3].body.position.y, 2);
  assert.ok(calls.every(call => call.route === '/command' && call.method === 'POST' &&
    call.status === 200 && !call.body.error && Number.isSafeInteger(call.body.revision)));
  assert.equal(trace.droppedRafFrames, 0);

  const aliceState = await readState('test-only-alice-token');
  const bobState = await readState('test-only-bob-token');
  const alice = aliceState.players.find(player => player.id === 'alice');
  const bobAlice = bobState.players.find(player => player.id === 'alice');
  const [xPart, yPart] = h.element('coordinates').textContent.split(' · ');
  const hudX = Number(xPart?.slice(2)), hudY = Number(yPart?.slice(2));
  const observed = {
    airborneHud: Number.isFinite(hudX) && hudX >= 15 && hudX < 17 && hudY > 0,
    serverLanding: alice?.position.y === 2,
    bobLanding: bobAlice?.position.y === 2,
    bobRevision: bobState.revision === aliceState.revision,
  };
  assert.deepEqual(observed, {
    airborneHud: true, serverLanding: true, bobLanding: true, bobRevision: true,
  }, JSON.stringify({
    frame2: { atMs: secondFrame.at - jumpStartedAt, before: secondFrame.before, desired: secondFrame.desired, resolved: secondFrame.resolved },
    responses: calls.map(({ at, request, status, body }) => ({
      atMs: at - jumpStartedAt, request, status, revision: body.revision, position: body.position, velocityY: body.velocityY,
    })),
    alice: alice?.position, bobAlice: bobAlice?.position,
  }));
});

test('an applied wall fallback presents the qualifying ACK before the next RAF retains the overshoot', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'shapes-jump-single-fallback-'));
  const dataPath = path.join(directory, 'world.json');
  const originalNow = Date.now;
  let now = 1000, app, clockAt = 1000, clockReads = 0, avatarPosition = null;
  const clock = { getDelta() { clockReads++; const delta = (now - clockAt) / 1000; clockAt = now; return delta; } };
  t.after(async () => {
    Date.now = originalNow;
    try { if (app?.listening) await app.shutdown(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  Date.now = () => now;

  const users = {
    'test-only-alice-token': { id: 'alice', role: 'builder' },
    'test-only-bob-token': { id: 'bob', role: 'viewer' },
  };
  const initial = emptyWorld();
  initial.revision = 20;
  initial.objects.push({
    id: 'jump-platform', type: 'block', position: { x: 16, y: 1, z: 0 },
    size: { x: 2, y: 2, z: 2 }, color: '#c8a570', ownerId: 'alice',
    blocksMovement: true, supportsPlayer: true,
  });
  initial.players.push({ id: 'alice', position: { x: 14.4, y: 0, z: 0 }, velocityY: 0 });
  await writeFile(dataPath, JSON.stringify(initial));
  app = await createWorldServer({ dataPath, users, port: 0 });
  await app.start();
  const url = 'http://127.0.0.1:' + app.address().port;
  const send = async (body, token = 'test-only-alice-token') => {
    const response = await fetch(url + '/command', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const readState = async token => {
    const response = await fetch(url + '/state', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return response.json();
  };

  const primed = await send({ type: 'move', position: { x: 14.4, y: 0, z: 0 }, jump: false });
  assert.equal(primed.status, 200);
  assert.equal(primed.body.revision, 21);
  const initialState = await readState('test-only-alice-token');
  const h = syncHarness(), calls = [];
  const jumpStartedAt = 1250;
  const trace = { active: true, startedAt: jumpStartedAt, captureRafFrames: true, rafFrames: [], droppedRafFrames: 0 };
  Object.assign(h.context, {
    Date, MAX_SMOKE_RAF_FRAMES: 512, smokeMovementFrameSequence: 0, smokeMoveRequestSequence: 0, latestSmokeMovementFrame: null,
    movementFrameEpoch: 0, lastMovementSyncFrameEpoch: -1, lastMovementSyncAt: null,
    clock, performance: { now: () => now },
    movePlayer, WALK_SPEED, worldState: initialState,
    playerPosition: { x: 14.4, y: 0, z: 0 }, playerVelocityY: 0, jumpRequested: false,
    localMovementVersion: 0, latestStateRevision: initialState.revision, meId: 'alice', lastPosition: '',
    keys: new Set(), scene: {}, camera: {}, controls: { update() {} }, updateBeaconLabels() {},
    player: { position: { set(x, y, z) { avatarPosition = { x, y, z }; } } },
    companion: { position: { lerp() {} }, rotation: { y: 0 } },
    THREE: { Vector3: class { constructor(x, y, z) { Object.assign(this, { x, y, z }); } } },
    renderer: { setAnimationLoop(callback) { h.context.runRafFrame = callback; }, render() {} },
  });
  h.context.document.hasFocus = () => true;
  h.context.window.__TUS_SMOKE_JUMP_TRACE_STATE = trace;
  h.context.request = async (route, method, body) => {
    const response = await send(body);
    calls.push({ at: now, route, method, request: body, ...response });
    return response.body;
  };
  h.load("window.addEventListener('keydown', event => {", "window.addEventListener('keyup', event =>");
  h.dispatchWindowEvent('keydown', { code: 'KeyD', key: 'd', repeat: false, preventDefault() {} });
  h.dispatchWindowEvent('keydown', { code: 'Space', key: ' ', repeat: false, preventDefault() {} });

  const rendererSource = readFileSync(new URL('../src/renderer.mjs', import.meta.url), 'utf8');
  const frameStart = rendererSource.indexOf('renderer.setAnimationLoop(() => {');
  const frameEndMarker = '\n  });';
  const frameEnd = rendererSource.indexOf(frameEndMarker, frameStart);
  assert.ok(frameStart >= 0 && frameEnd > frameStart, 'production renderer frame callback is available');
  h.run(rendererSource.slice(frameStart, frameEnd + frameEndMarker.length));
  assert.equal(typeof h.context.runRafFrame, 'function');

  now = jumpStartedAt;
  h.run('runRafFrame()');
  await h.run('syncPosition()');
  const jumpTrace = h.jumpTrace();
  assert.equal(jumpTrace.spaceKeydown, true);
  assert.equal(jumpTrace.firstMoveJump, true);
  assert.equal(jumpTrace.firstMoveResult, 'accepted');
  assert.equal(jumpTrace.jumpPostResponse.serverRevision, 22);
  assert.equal(jumpTrace.jumpPostResponse.clientApplied, true);
  assert.ok(Math.abs(jumpTrace.jumpPostResponse.serverPosition.x - 14.68) < 1e-9);
  assert.ok(Math.abs(jumpTrace.jumpPostResponse.serverPosition.y - 1.775) < 1e-9);

  now = jumpStartedAt + 249;
  await h.run('syncPosition()');
  const fallback = calls[1];
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.revision, 23);
  assert.ok(Math.abs(fallback.body.position.x - 15.915) < .02);
  assert.ok(fallback.body.position.y > 0);
  assert.ok(fallback.body.velocityY > 0);
  assert.equal(h.context.playerPosition.x, fallback.body.position.x);
  assert.deepEqual(avatarPosition, fallback.body.position, 'the accepted ACK immediately presents the server position on the avatar');
  const [ackXPart, ackYPart] = h.element('coordinates').textContent.split(' · ');
  const ackHudX = Number(ackXPart.slice(2)), ackHudY = Number(ackYPart.slice(2));
  assert.ok(ackHudX >= 15 && ackHudX < 17 && ackHudY > 0,
    'the actual HUD presents the qualifying ACK before the next RAF');
  assert.equal(clockReads, 2, 'the applied fallback ACK consumes the interval before the next RAF');

  const aliceAtFallback = await readState('test-only-alice-token');
  const bobAtFallback = await readState('test-only-bob-token');
  const alice = aliceAtFallback.players.find(player => player.id === 'alice');
  const bobAlice = bobAtFallback.players.find(player => player.id === 'alice');
  assert.equal(aliceAtFallback.revision, 23);
  assert.equal(bobAtFallback.revision, 23);
  assert.ok(Math.abs(alice.position.x - 15.915) < .02);
  assert.deepEqual(bobAlice.position, alice.position);

  now = jumpStartedAt + 249 + 230.1;
  h.run('runRafFrame()');
  const nextFrame = trace.rafFrames[1];
  assert.deepEqual(avatarPosition, nextFrame.resolved, 'the next RAF still presents its naturally overshooting frame');
  assert.ok(Math.abs(nextFrame.dt - .2301) < 1e-9);
  assert.equal(nextFrame.dHeld, true);
  assert.equal(nextFrame.inputX, 1);
  const expectedNextX = fallback.body.position.x + WALK_SPEED * nextFrame.dt;
  assert.ok(Math.abs(expectedNextX - 17.0655) < .02);
  assert.ok(Math.abs(nextFrame.desired.x - expectedNextX) < 1e-9);
  assert.ok(Math.abs(nextFrame.resolved.x - expectedNextX) < 1e-9);
  assert.ok(nextFrame.resolved.y > 0);

  await h.run('syncPosition()');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(call => call.body.revision), [22, 23, 24]);
  assert.ok(Math.abs(calls[2].request.position.x - expectedNextX) < 1e-9);
  assert.ok(Math.abs(calls[2].body.position.x - expectedNextX) < .02);
  assert.ok(calls.every(call => call.status === 200 && !call.body.error));
  assert.ok(now - jumpStartedAt < 5000);

  const [xPart, yPart] = h.element('coordinates').textContent.split(' · ');
  const hudX = Number(xPart.slice(2)), hudY = Number(yPart.slice(2));
  assert.equal(hudX, 17.1);
  assert.ok(hudY > 0);
  assert.ok(!(hudX >= 15 && hudX < 17 && hudY > 0),
    'the next RAF retains the overshoot outside the unchanged HUD gate: ' +
    JSON.stringify({ revision: fallback.body.revision, serverX: fallback.body.position.x, nextFrameX: nextFrame.resolved.x, hudX, hudY }));
});

test('a native quit dialog caps only WebGL draws while RAF simulation and controls continue', () => {
  const h = syncHarness();
  let now = 0, drawCount = 0, presentationCount = 0, controlUpdates = 0, beaconUpdates = 0;
  const scene = {}, camera = {};
  Object.assign(h.context, {
    scene, camera,
    renderer: {
      setAnimationLoop(callback) { h.context.runRafFrame = callback; },
      render(renderedScene, renderedCamera) { assert.equal(renderedScene, scene); assert.equal(renderedCamera, camera); drawCount++; },
    },
    clock: { getDelta: () => .016 }, performance: { now: () => now },
    movePlayer: (_world, current, { position }) => ({ position, velocityY: current.velocityY }), WALK_SPEED: 1,
    playerPosition: { x: 0, y: 0, z: 0 }, playerVelocityY: 0, jumpRequested: false,
    keys: new Set(['d']), worldState: { objects: [] },
    updatePlayerPresentation() { presentationCount++; },
    companion: { position: { lerp() {} }, rotation: { y: 0 } },
    controls: { update() { controlUpdates++; } }, updateBeaconLabels() { beaconUpdates++; },
    THREE: { Vector3: class { constructor(x, y, z) { Object.assign(this, { x, y, z }); } } },
  });
  assert.equal(typeof h.context.quitDialogVisibilityChanged, 'function', 'the production renderer registered the native-dialog signal');
  const rendererSource = readFileSync(new URL('../src/renderer.mjs', import.meta.url), 'utf8');
  const frameStart = rendererSource.indexOf('renderer.setAnimationLoop(() => {');
  const frameEndMarker = '\\n  });';
  const frameEnd = rendererSource.indexOf(frameEndMarker, frameStart);
  assert.ok(frameStart >= 0 && frameEnd > frameStart, 'the production RAF callback is available');
  h.run(rendererSource.slice(frameStart, frameEnd + frameEndMarker.length));
  const frameAt = at => { now = at; h.run('runRafFrame()'); };

  frameAt(0); frameAt(16);
  assert.equal(drawCount, 2, 'render cadence is unchanged when no native dialog is open');
  h.context.quitDialogVisibilityChanged(true);
  for (const at of [32, 100, 231, 232, 431, 432]) frameAt(at);
  assert.equal(drawCount, 5, 'an open native dialog permits only one WebGL draw per 200ms');
  h.context.quitDialogVisibilityChanged(false);
  frameAt(448); frameAt(464);
  assert.equal(drawCount, 7, 'normal WebGL cadence resumes immediately after the dialog closes');
  assert.equal(h.context.movementFrameEpoch, 10, 'RAF scheduling continues on every frame');
  assert.equal(presentationCount, 10, 'world and HUD presentation work continues on every frame');
  assert.equal(controlUpdates, 10, 'camera controls continue on every frame');
  assert.equal(beaconUpdates, 10, 'beacon labels continue on every frame');
  assert.equal(h.context.localMovementVersion, 10, 'keyboard movement continues on every frame');
  assert.ok(h.context.playerPosition.x > .15, 'the held movement input keeps advancing during the dialog');
});

