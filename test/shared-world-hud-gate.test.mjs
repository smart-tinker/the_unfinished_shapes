import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../scripts/shared-world-smoke.mjs', import.meta.url), 'utf8');

function sourceFunction(startMarker, endMarker, window) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, 'HUD gate source boundary missing');
  return vm.runInNewContext('(' + source.slice(start, end).trim() + ')', { window });
}

function makeAttempt(window, attemptId) {
  let resolve;
  const attempt = { attemptId, gateAccepting: true, hudGate: null };
  attempt.hudGatePromise = new Promise(done => { resolve = done; });
  attempt.resolveHudGate = resolve;
  window.__TUS_SMOKE_JUMP_TRACE_STATE = attempt;
  return { attempt, resolve };
}

test('HUD gate rejects a missing or foreign attempt', async () => {
  const window = {};
  const waitForHudGate = sourceFunction(
    'async function waitForHudGate(attemptId) {',
    '\nasync function installJumpTrace(client) {',
    window,
  );
  assert.equal(await waitForHudGate('expected'), false);

  window.__TUS_SMOKE_JUMP_TRACE_STATE = {
    attemptId: 'foreign',
    gateAccepting: true,
    hudGatePromise: new Promise(() => {}),
  };
  assert.equal(await waitForHudGate('expected'), false);
});

test('HUD gate accepts only the original latch while its attempt is current', async () => {
  const window = {};
  const waitForHudGate = sourceFunction(
    'async function waitForHudGate(attemptId) {',
    '\nasync function installJumpTrace(client) {',
    window,
  );
  const { attempt, resolve } = makeAttempt(window, 'expected');
  const waiting = waitForHudGate('expected');
  const latch = { attemptId: 'expected' };
  attempt.hudGate = latch;
  resolve(latch);
  assert.equal(await waiting, true);

  const lateWindow = {};
  const lateWait = sourceFunction(
    'async function waitForHudGate(attemptId) {',
    '\nasync function installJumpTrace(client) {',
    lateWindow,
  );
  const late = makeAttempt(lateWindow, 'late');
  const lateWaiting = lateWait('late');
  const lateLatch = { attemptId: 'late' };
  late.attempt.gateAccepting = false;
  late.attempt.hudGate = lateLatch;
  late.resolve(lateLatch);
  assert.equal(await lateWaiting, false);

  const replacedWindow = {};
  const replacedWait = sourceFunction(
    'async function waitForHudGate(attemptId) {',
    '\nasync function installJumpTrace(client) {',
    replacedWindow,
  );
  const replaced = makeAttempt(replacedWindow, 'same-id');
  const replacedWaiting = replacedWait('same-id');
  const replacedLatch = { attemptId: 'same-id' };
  replaced.attempt.hudGate = replacedLatch;
  replaced.resolve(replacedLatch);
  replacedWindow.__TUS_SMOKE_JUMP_TRACE_STATE = {
    ...replaced.attempt,
    hudGatePromise: Promise.resolve(replacedLatch),
  };
  assert.equal(await replacedWaiting, false);
});

test('stop closes and resolves the page latch, and the smoke releases real keys in finally', async () => {
  assert.doesNotMatch(source, /\.exposeFunction\s*\(/);
  assert.match(source, /trace\.hudGate = \{ attemptId, at, \.\.\.value \};\s*trace\.resolveHudGate\(trace\.hudGate\);/);
  const gateStart = source.indexOf("let gateAt, gateResult = 'timeout'");
  const gateEnd = source.indexOf("if (gateResult === 'timeout')", gateStart);
  assert.ok(gateStart >= 0 && gateEnd > gateStart, 'jump gate flow missing');
  const gateFlow = source.slice(gateStart, gateEnd);
  assert.match(gateFlow, /waitForFunction\(waitForHudGate, attemptId, \{ polling: 'raf', timeout: 5000 \}\)/);
  assert.match(gateFlow, /finally \{[\s\S]*keyboard\.up\('Space'\)[\s\S]*keyboard\.up\('d'\)[\s\S]*stopJumpTraceWindow/);

  const window = {};
  const { attempt } = makeAttempt(window, 'late');
  let disconnected = false;
  attempt.captureRafFrames = true;
  attempt.hudObserver = { disconnect() { disconnected = true; } };
  const waitForHudGate = sourceFunction(
    'async function waitForHudGate(attemptId) {',
    '\nasync function installJumpTrace(client) {',
    window,
  );
  const waiting = waitForHudGate('late');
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
  assert.equal(attempt.resolveHudGate, null);
  assert.equal(attempt.hudGatePromise, null);
});
