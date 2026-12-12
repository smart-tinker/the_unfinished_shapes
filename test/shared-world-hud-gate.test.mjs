import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../scripts/shared-world-smoke.mjs', import.meta.url), 'utf8');

function sourceFunction(startMarker, endMarker, window, globals = {}) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, 'jump gate source boundary missing');
  return vm.runInNewContext('(' + source.slice(start, end).trim() + ')', { window, ...globals });
}

function makeAttempt(window, attemptId) {
  let resolve;
  const attempt = {
    attemptId, baselineRevision: 10, gateAccepting: true, hudGate: null, serverGate: null, gateLatch: null,
    moveRequestIds: new Set([41]), captureRafFrames: true,
  };
  attempt.jumpGatePromise = new Promise(done => { resolve = done; });
  attempt.resolveJumpGate = resolve;
  window.__TUS_SMOKE_JUMP_TRACE_STATE = attempt;
  return { attempt, resolve };
}

function gateFunctions(window, attempt) {
  const globals = { trace: attempt, attemptId: attempt.attemptId };
  const resolveJumpGateIfReady = sourceFunction(
    'function resolveJumpGateIfReady() {',
    '\n    function recordHudGate',
    window,
    globals,
  );
  return {
    resolveJumpGateIfReady,
    recordHudGate: sourceFunction(
      'function recordHudGate(value) {',
      '\n    function recordServerGate',
      window,
      { ...globals, resolveJumpGateIfReady },
    ),
    recordServerGate: sourceFunction(
      'function recordServerGate(response, outcome, clientApplied) {',
      '\n    const coordinates = document.querySelector(\'#coordinates\');',
      window,
      { ...globals, resolveJumpGateIfReady },
    ),
  };
}

function response(overrides = {}) {
  return {
    requestId: 41, requestMovementVersion: 7, responseMovementVersion: 7,
    revision: 11, position: { x: 15.6385, y: 2.425, z: 0 }, ...overrides,
  };
}

test('jump gate waits for both signals in either order without a RAF', async () => {
  for (const order of ['server-first', 'hud-first']) {
    const window = {};
    const { attempt } = makeAttempt(window, 'expected');
    const helpers = gateFunctions(window, attempt);
    const waitForJumpGate = sourceFunction(
      'async function waitForJumpGate(attemptId) {',
      '\nasync function installJumpTrace',
      window,
    );
    const waiting = waitForJumpGate('expected');
    let settled = false;
    waiting.then(value => { settled = value; });

    const server = () => assert.equal(helpers.recordServerGate(response(), 'accepted', true), true);
    const hud = () => assert.equal(helpers.recordHudGate({ x: 15.6, y: 2.4, z: 0, uiRevision: 9 }), true);
    const first = order === 'server-first' ? server : hud;
    const second = order === 'server-first' ? hud : server;
    first();
    await Promise.resolve();
    assert.equal(settled, false, 'one signal alone cannot release the keys');
    second();

    assert.equal(await waiting, true);
    assert.equal(attempt.gateLatch.hud, attempt.hudGate);
    assert.equal(attempt.gateLatch.server, attempt.serverGate);
    assert.equal(attempt.gateLatch.hud.uiRevision, 9);
    assert.equal(attempt.gateLatch.server.revision, 11, 'HUD and server revisions need not be identical');
    assert.doesNotMatch(waitForJumpGate.toString(), /requestAnimationFrame/);
  }
});

test('server gate rejects foreign, stale, unapplied and out-of-range responses', () => {
  const invalid = [
    { response: response({ requestId: 42 }), outcome: 'accepted', applied: true },
    { response: response(), outcome: 'stale', applied: true },
    { response: response(), outcome: 'accepted', applied: false },
    { response: response({ revision: 10 }), outcome: 'accepted', applied: true },
    { response: response({ responseMovementVersion: 8 }), outcome: 'accepted', applied: true },
    { response: response({ position: { x: 14.99, y: 2, z: 0 } }), outcome: 'accepted', applied: true },
    { response: response({ position: { x: 17, y: 2, z: 0 } }), outcome: 'accepted', applied: true },
    { response: response({ position: { x: 15, y: 0, z: 0 } }), outcome: 'accepted', applied: true },
    { response: response({ position: { x: Number.NaN, y: 2, z: 0 } }), outcome: 'accepted', applied: true },
  ];
  for (const item of invalid) {
    const window = {};
    const { attempt } = makeAttempt(window, 'expected');
    const { recordServerGate } = gateFunctions(window, attempt);
    assert.equal(recordServerGate(item.response, item.outcome, item.applied), false);
    assert.equal(attempt.serverGate, null);
    assert.equal(attempt.gateLatch, null);
  }
});

test('server gate accepts the inclusive lower platform edge', () => {
  const window = {};
  const { attempt } = makeAttempt(window, 'expected');
  const { recordServerGate } = gateFunctions(window, attempt);
  assert.equal(recordServerGate(response({ position: { x: 15, y: 0.01, z: 0 } }), 'accepted', true), true);
  assert.equal(attempt.serverGate.position.x, 15);
});

test('HUD gate keeps the original half-open platform range', () => {
  const edgeWindow = {};
  const { attempt: edgeAttempt } = makeAttempt(edgeWindow, 'edge');
  const { recordHudGate: recordEdgeHud } = gateFunctions(edgeWindow, edgeAttempt);
  assert.equal(recordEdgeHud({ x: 15, y: 0.01 }), true);
  assert.equal(edgeAttempt.hudGate.x, 15);

  for (const hud of [
    { x: 14.99, y: 2 }, { x: 17, y: 2 }, { x: 16, y: 0 }, { x: Number.NaN, y: 2 },
  ]) {
    const window = {};
    const { attempt } = makeAttempt(window, 'expected');
    const { recordHudGate } = gateFunctions(window, attempt);
    assert.equal(recordHudGate(hud), false);
    assert.equal(attempt.hudGate, null);
  }
});

test('jump gate rejects missing, foreign, late or replaced attempts', async () => {
  const waitFor = window => sourceFunction(
    'async function waitForJumpGate(attemptId) {',
    '\nasync function installJumpTrace',
    window,
  );
  assert.equal(await waitFor({})('expected'), false);

  const foreignWindow = {};
  foreignWindow.__TUS_SMOKE_JUMP_TRACE_STATE = {
    attemptId: 'foreign', gateAccepting: true, jumpGatePromise: new Promise(() => {}),
  };
  assert.equal(await waitFor(foreignWindow)('expected'), false);

  for (const replace of [false, true]) {
    const window = {};
    const { attempt, resolve } = makeAttempt(window, replace ? 'same-id' : 'late');
    const expectedId = attempt.attemptId;
    const waiting = waitFor(window)(expectedId);
    const hud = { attemptId: expectedId, x: 15.6, y: 2 };
    const server = { attemptId: expectedId, revision: 11, position: { x: 15.6, y: 2, z: 0 } };
    const latch = { attemptId: expectedId, hud, server };
    attempt.hudGate = hud;
    attempt.serverGate = server;
    attempt.gateLatch = latch;
    if (!replace) attempt.gateAccepting = false;
    resolve(latch);
    if (replace) window.__TUS_SMOKE_JUMP_TRACE_STATE = { ...attempt };
    assert.equal(await waiting, false);
  }
});

test('cleanup resolves a pending gate and finally releases both real keys', async () => {
  assert.equal(source.includes('exposeFunction'), false);
  assert.equal(source.includes('recordServerGate(response, outcome, clientApplied);'), true);
  assert.equal(source.includes('if (trace.spaceKeydown && requestId !== null) trace.moveRequestIds.add(requestId);'), true);
  assert.equal(source.includes('Alice to land on the supported object top'), true);
  assert.equal(source.includes('assert.equal(bobAliceY, 2'), true);
  const gateStart = source.indexOf("let gateAt, gateResult = 'timeout'");
  const gateEnd = source.indexOf("if (gateResult === 'timeout')", gateStart);
  assert.ok(gateStart >= 0 && gateEnd > gateStart, 'jump gate flow missing');
  const gateFlow = source.slice(gateStart, gateEnd);
  assert.match(gateFlow, /waitForFunction\(waitForJumpGate, attemptId, \{ polling: 'raf', timeout: 5000 \}\)/);
  assert.match(gateFlow, /finally \{[\s\S]*keyboard\.up\('Space'\)[\s\S]*keyboard\.up\('d'\)[\s\S]*stopJumpTraceWindow/);

  const window = {};
  const { attempt } = makeAttempt(window, 'pending');
  let disconnected = false;
  attempt.hudObserver = { disconnect() { disconnected = true; } };
  const waiting = sourceFunction(
    'async function waitForJumpGate(attemptId) {',
    '\nasync function installJumpTrace',
    window,
  )('pending');
  const stopJumpTraceWindow = sourceFunction(
    'async function stopJumpTraceWindow(client, trace, gateAt) {',
    '\nasync function reportJumpTrace(client, trace, gateResult, gateAt, initialSnapshot, landingResult =',
    window,
  );
  const client = {
    page: {
      evaluate: async (callback, gateAt) =>
        vm.runInNewContext('(' + callback.toString() + ')', { window })(gateAt),
    },
  };
  await stopJumpTraceWindow(client, {}, 5000);
  assert.equal(await waiting, false);
  assert.equal(attempt.gateAccepting, false);
  assert.equal(attempt.captureRafFrames, false);
  assert.equal(disconnected, true);
  assert.equal(attempt.resolveJumpGate, null);
  assert.equal(attempt.jumpGatePromise, null);
});
