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
    scene: {}, bridge: {}, playerPosition: { x: 0, y: 0, z: 0 }, meId: null,
    settingsGeneration: 0, pollRunning: false, moveRunning: false, jumpRequested: false, playerVelocityY: 0, localMovementVersion: 0, latestStateRevision: -1, worldRevision: -1, objectSnapshot: '[]',
    role: 'viewer', selectedId: null, objectData: new Map(), meshes: new Map(), otherPlayers: new Map(),
    sceneRoot: {}, sent,
    request: async (...args) => { sent.push(args); return { revision: 10 }; },
  });
  h.element('connection').classList = { add() {}, remove() {} };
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
