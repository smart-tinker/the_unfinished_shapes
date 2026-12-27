import { _electron as electron } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { observeGraphics, closeSmokeApp, withSmokeCleanup, bestEffortPageEvaluate } from './graphics-smoke.mjs';

import { stopServerProcess } from './server-smoke-process.mjs';
import { selectObject } from './ui-acceptance.mjs';
import { safeJumpTrace } from './shared-world-trace.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'tus-shared-'));
const tokens = { alice: randomBytes(24).toString('hex'), bob: randomBytes(24).toString('hex'), admin: randomBytes(24).toString('hex') };
const users = Object.fromEntries(Object.entries(tokens).map(([id, token]) => [token, { id, role: id === 'admin' ? 'admin' : 'builder' }]));
const dataPath = path.join(dir, 'world.json');
const clients = [];
let server, port, url;
async function startServer(file = dataPath) {
  server = spawnWorld(file, port || 0);
  port = await listeningPort(server);
  url = 'http://127.0.0.1:' + port;
}
function spawnWorld(file, requestedPort) {
  return spawn(process.execPath, ['src/server.mjs'], { env: { ...process.env, WORLD_DATA_PATH: file, WORLD_USERS_JSON: JSON.stringify(users), WORLD_PORT: String(requestedPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
}
function listeningPort(server) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Shared server did not start')), 15000);
    let output = '';
    server.once('error', error => { clearTimeout(timeout); reject(error); });
    server.once('exit', code => { clearTimeout(timeout); reject(new Error('Shared server exited: ' + code)); });
    server.stdout.on('data', chunk => {
      output = (output + chunk).slice(-4096);
      const match = output.match(/World server listening on 127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
    });
    server.stderr.resume();
  });
}
async function stopServer() {
  const child = server; server = null;
  await stopServerProcess(child);
}
async function state(id = 'alice') {
  const response = await fetch(url + '/state', { headers: { Authorization: 'Bearer ' + tokens[id] }, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}
async function worldCommand(id, command) {
  const response = await fetch(url + '/command', { method: 'POST', headers: { Authorization: 'Bearer ' + tokens[id], 'Content-Type': 'application/json' }, body: JSON.stringify(command), signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}
async function projectRead(id, projectId) {
  const path = projectId ? '/projects/' + encodeURIComponent(projectId) : '/projects';
  return fetch(url + path, { headers: { Authorization: 'Bearer ' + tokens[id] }, signal: AbortSignal.timeout(5000) });
}
async function blueprintRead(id, blueprintId) {
  const resource = blueprintId ? '/blueprints/' + encodeURIComponent(blueprintId) + '/versions' : '/blueprints';
  return fetch(url + resource, { headers: { Authorization: 'Bearer ' + tokens[id] }, signal: AbortSignal.timeout(5000) });
}
async function addGroupSelection(client, object) {
  await client.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const point = await projectPoint(client.page, object.position);
  await client.page.keyboard.down('Control');
  try { await client.page.mouse.click(point.x, point.y); }
  finally { await client.page.keyboard.up('Control'); }
  await client.page.waitForFunction(() => document.querySelector('#selection-label').textContent.startsWith('2 shapes selected'));
}
const jumpTraceResults = new Set(['accepted', 'stale', 'rejected', 'request-failed']);
const traceNumber = value => Number.isFinite(value) ? value : null;
const hasCompleteMoveResponse = response => Number.isSafeInteger(response?.serverRevision) &&
  ['x', 'y', 'z'].every(axis => Number.isFinite(response.serverPosition?.[axis])) && typeof response.clientApplied === 'boolean';
const qualifyingStatus = (evidence, complete) => evidence.length ? 'observed' : complete ? 'not_observed' : 'UNKNOWN';
const completeMoveSequence = events => {
  const moves = events.filter(event => event.type === 'move.request' || event.type === 'move.response');
  const requests = moves.filter(event => event.type === 'move.request'), responses = moves.filter(event => event.type === 'move.response');
  let pending = 0, badOrder = false;
  for (const event of moves) {
    if (event.type === 'move.request') { if (pending !== 0) badOrder = true; pending++; }
    else { if (pending !== 1) badOrder = true; pending = Math.max(0, pending - 1); }
  }
  return !badOrder && pending === 0 && requests.length === responses.length &&
    responses.every(event => jumpTraceResults.has(event.outcome) && event.outcome !== 'request-failed');
};
assert.equal(completeMoveSequence([{ type: 'move.request' }, { type: 'move.response', outcome: 'accepted' }]), true);
assert.equal(completeMoveSequence([{ type: 'move.request' }]), false);
assert.equal(hasCompleteMoveResponse({ serverRevision: 1, serverPosition: { x: 0, y: 0, z: 0 }, clientApplied: true }), true);
assert.equal(hasCompleteMoveResponse({ serverRevision: 1, serverPosition: { x: 0, y: 0, z: null }, clientApplied: true }), false);
assert.equal(qualifyingStatus([], true), 'not_observed');
assert.equal(qualifyingStatus([], false), 'UNKNOWN');
assert.equal(qualifyingStatus([{ revision: 1 }], false), 'observed');
const tracePosition = value => ({ x: traceNumber(value?.x), y: traceNumber(value?.y), z: traceNumber(value?.z) });
const safeMovementFrame = frame => Number.isSafeInteger(frame?.frameId) ? {
  frameId: frame.frameId, at: Number.isSafeInteger(frame.at) ? frame.at : null, dt: traceNumber(frame.dt),
  focused: typeof frame.focused === 'boolean' ? frame.focused : null,
  dHeld: typeof frame.dHeld === 'boolean' ? frame.dHeld : null,
  typing: typeof frame.typing === 'boolean' ? frame.typing : null,
  inputX: traceNumber(frame.inputX), jumpRequested: typeof frame.jumpRequested === 'boolean' ? frame.jumpRequested : null,
  before: tracePosition(frame.before), desired: tracePosition(frame.desired), resolved: tracePosition(frame.resolved),
  velocityYBefore: traceNumber(frame.velocityYBefore), velocityYAfter: traceNumber(frame.velocityYAfter),
  movementVersion: Number.isSafeInteger(frame.movementVersion) ? frame.movementVersion : null,
} : null;
assert.equal(safeMovementFrame(null), null);
assert.equal(safeMovementFrame({ frameId: 1, dHeld: true })?.dHeld, true);
assert.equal(safeMovementFrame({ frameId: 2, dt: .1, focused: true, typing: false, before: { x: 1 }, desired: { x: 2 }, resolved: { x: 1.5 } })?.desired.x, 2);
assert.equal(safeMovementFrame({ frameId: 2, dt: .1, focused: true, typing: false, before: { x: 1 }, desired: { x: 2 }, resolved: { x: 1.5 } })?.resolved.x, 1.5);
async function jumpTraceState(id) {
  const response = await fetch(url + '/state', { headers: { Authorization: 'Bearer ' + tokens[id] }, signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw new Error('State trace unavailable');
  const snapshot = await response.json(), player = snapshot.players?.find(item => item.id === id), position = tracePosition(player?.position);
  return { at: Date.now(), revision: Number.isSafeInteger(snapshot.revision) ? snapshot.revision : null, position,
    velocityY: traceNumber(player?.velocityY), valid: Number.isSafeInteger(snapshot.revision) && Object.values(position).every(Number.isFinite) };
}
async function waitForJumpGate(attemptId) {
  const attempt = window.__TUS_SMOKE_JUMP_TRACE_STATE;
  if (!attempt || attempt.gateAccepting !== true || attempt.attemptId !== attemptId ||
      typeof attempt.jumpGatePromise?.then !== 'function') return false;
  const gate = await attempt.jumpGatePromise;
  return gate !== null && typeof gate === 'object' && window.__TUS_SMOKE_JUMP_TRACE_STATE === attempt &&
    attempt.gateAccepting === true && attempt.attemptId === attemptId && attempt.gateLatch === gate &&
    gate.attemptId === attemptId && gate.hud === attempt.hudGate && gate.server === attempt.serverGate &&
    gate.hud?.attemptId === attemptId && gate.server?.attemptId === attemptId;
}
async function installJumpTrace(client, baselineRevision) {
  const trace = { observations: [], stateErrors: 0, droppedObservations: 0, attemptId: randomBytes(12).toString('hex') };
  const attemptId = trace.attemptId;
  await client.page.evaluate(({ attemptId, baselineRevision }) => {
    let resolveJumpGate;
    const trace = { attemptId, baselineRevision, gateAccepting: true, active: true, captureRafFrames: true, startedAt: Date.now(), rafFrames: [], droppedRafFrames: 0, events: [], droppedEvents: 0, droppedBeforeGate: 0, droppedAfterGate: 0, gateAt: null,
      spaceKeydown: false, jumpRequested: null, firstMoveJump: null, firstMoveSkip: null,
      firstMoveResult: null, jumpPostResponse: null, hudGate: null, serverGate: null, gateLatch: null, moveRequestIds: new Set() };
    trace.jumpGatePromise = new Promise(resolve => { resolveJumpGate = resolve; });
    trace.resolveJumpGate = resolveJumpGate;
    const skips = new Set(['move-running', 'stationary', 'no-player', 'no-bridge']), results = new Set(['accepted', 'stale', 'rejected', 'request-failed']);
    const hud = () => {
      const match = /^X (-?\d+(?:\.\d+)?) · Y (-?\d+(?:\.\d+)?) · Z (-?\d+(?:\.\d+)?)$/.exec(document.querySelector('#coordinates')?.textContent || '');
      const revision = /^REV (\d+)$/.exec(document.querySelector('#revision')?.textContent || '');
      return { x: match ? Number(match[1]) : null, y: match ? Number(match[2]) : null, z: match ? Number(match[3]) : null,
        uiRevision: revision && Number.isSafeInteger(Number(revision[1])) ? Number(revision[1]) : null };
    };
    const observeHudGate = () => recordHudGate(hud());
    function resolveJumpGateIfReady() {
      if (!trace.gateAccepting || trace.gateLatch !== null || !trace.hudGate || !trace.serverGate) return;
      const gate = { attemptId, at: Date.now(), hud: trace.hudGate, server: trace.serverGate };
      trace.gateAt = gate.at;
      trace.gateLatch = gate;
      trace.resolveJumpGate(gate);
    }
    function recordHudGate(value) {
      if (!trace.gateAccepting || trace.hudGate !== null || !Number.isFinite(value?.x) ||
          value.x < 15 || value.x >= 17 || !Number.isFinite(value.y) || value.y <= 0) return false;
      trace.hudGate = { attemptId, at: Date.now(), ...value };
      trace.hudObserver?.disconnect();
      resolveJumpGateIfReady();
      return true;
    }
    function recordServerGate(response, outcome, clientApplied) {
      const position = response?.position ?? response?.serverPosition;
      const revision = Number.isSafeInteger(response?.revision) ? response.revision :
        Number.isSafeInteger(response?.serverRevision) ? response.serverRevision : null;
      if (!trace.gateAccepting || trace.serverGate !== null ||
          !Number.isSafeInteger(response?.requestId) || !trace.moveRequestIds.has(response.requestId) ||
          outcome !== 'accepted' || clientApplied !== true ||
          !Number.isSafeInteger(trace.baselineRevision) || !Number.isSafeInteger(revision) || revision <= trace.baselineRevision ||
          !Number.isSafeInteger(response.requestMovementVersion) ||
          response.responseMovementVersion !== response.requestMovementVersion ||
          !['x', 'y', 'z'].every(axis => Number.isFinite(position?.[axis])) ||
          position.x < 15 || position.x >= 17 || position.y <= 0) return false;
      trace.serverGate = { attemptId, at: Date.now(), requestId: response.requestId, revision,
        position: { x: position.x, y: position.y, z: position.z } };
      resolveJumpGateIfReady();
      return true;
    }
    const coordinates = document.querySelector('#coordinates');
    if (coordinates) {
      trace.hudObserver = new MutationObserver(observeHudGate);
      trace.hudObserver.observe(coordinates, { childList: true, characterData: true, subtree: true });
    }
    // shortcut: 128 events and 64 state samples, increase only if a slow 5s run reaches either cap.
    const record = (type, fields = {}) => {
      if (!trace.active) return;
      const at = Date.now();
      if (trace.events.length >= 128) {
        trace.droppedEvents++;
        if (trace.gateAt !== null && at > trace.gateAt) trace.droppedAfterGate++;
        else trace.droppedBeforeGate++;
        return;
      }
      trace.events.push({ sequence: trace.events.length + 1, at, type, ...fields });
    };
    window.__TUS_SMOKE_JUMP_TRACE_STATE = trace;
    window.__TUS_SMOKE_JUMP_TRACE = (name, value, details) => {
      if (!trace.active) return;
      if (name === 'jumpRequested') { trace.jumpRequested = value === true; record('jump.requested', { value: trace.jumpRequested }); }
      if (name === 'move.jump') {
        const jump = value === true;
        if (trace.spaceKeydown && trace.firstMoveJump === null) trace.firstMoveJump = jump;
        const target = details?.position;
        const requestId = Number.isSafeInteger(details?.requestId) ? details.requestId : null;
        if (trace.spaceKeydown && requestId !== null) trace.moveRequestIds.add(requestId);
        record('move.request', {
          jump,
          requestId,
          requestFrameId: Number.isSafeInteger(details?.movementFrame?.frameId) ? details.movementFrame.frameId : null,
          targetPosition: {
            x: Number.isFinite(target?.x) ? target.x : null,
            y: Number.isFinite(target?.y) ? target.y : null,
            z: Number.isFinite(target?.z) ? target.z : null,
          },
          movementFrame: details?.movementFrame ?? null, hud: hud(),
        });
      }
      if (name === 'move.skip') {
        const reason = skips.has(value) ? value : null;
        if (trace.spaceKeydown && trace.firstMoveSkip === null && reason) trace.firstMoveSkip = reason;
        record('move.skip', { reason, movementFrame: details?.movementFrame ?? null, hud: hud() });
      }
      if (name === 'move.result') {
        const response = details && typeof details === 'object' ? details : value && typeof value === 'object' ? value : {};
        const outcome = results.has(value) ? value : null;
        const position = response.position ?? response.serverPosition;
        const serverPosition = {
          x: Number.isFinite(position?.x) ? position.x : null,
          y: Number.isFinite(position?.y) ? position.y : null,
          z: Number.isFinite(position?.z) ? position.z : null,
        };
        const serverRevision = Number.isSafeInteger(response.revision) ? response.revision :
          Number.isSafeInteger(response.serverRevision) ? response.serverRevision : null;
        const clientApplied = typeof response.clientApplied === 'boolean' ? response.clientApplied : null;
        if (trace.spaceKeydown && trace.firstMoveResult === null && outcome) trace.firstMoveResult = outcome;
        record('move.response', {
          requestId: Number.isSafeInteger(response.requestId) ? response.requestId : null,
          requestFrameId: Number.isSafeInteger(response.requestFrameId) ? response.requestFrameId : null,
          responseFrameId: Number.isSafeInteger(response.responseFrameId) ? response.responseFrameId : null,
          requestMovementVersion: Number.isSafeInteger(response.requestMovementVersion) ? response.requestMovementVersion : null,
          responseMovementVersion: Number.isSafeInteger(response.responseMovementVersion) ? response.responseMovementVersion : null,
          outcome, serverPosition, serverRevision, clientApplied, hud: hud(),
        });
        recordServerGate(response, outcome, clientApplied);
      }
      if (name === 'move.jump-response') {
        const position = value?.serverPosition, response = {
          requestId: Number.isSafeInteger(value?.requestId) ? value.requestId : null,
          requestFrameId: Number.isSafeInteger(value?.requestFrameId) ? value.requestFrameId : null,
          responseFrameId: Number.isSafeInteger(value?.responseFrameId) ? value.responseFrameId : null,
          responseReceived: value?.responseReceived === true, outcome: results.has(value?.outcome) ? value.outcome : null,
          serverPosition: { x: Number.isFinite(position?.x) ? position.x : null, y: Number.isFinite(position?.y) ? position.y : null, z: Number.isFinite(position?.z) ? position.z : null },
          serverVelocityY: Number.isFinite(value?.serverVelocityY) ? value.serverVelocityY : null,
          serverRevision: Number.isSafeInteger(value?.serverRevision) ? value.serverRevision : null,
          clientApplied: typeof value?.clientApplied === 'boolean' ? value.clientApplied : null,
        };
        if (trace.spaceKeydown && trace.jumpPostResponse === null) trace.jumpPostResponse = { postAttempted: true, ...response };
        record('jump.response', response);
      }
    };
    const code = event => ['Space', 'KeyD'].includes(event.code) ? event.code : null;
    window.addEventListener('keydown', event => {
      const key = code(event);
      if (key) { record('key', { code: key, edge: 'down', repeat: event.repeat === true }); if (key === 'Space') trace.spaceKeydown = true; }
    }, true);
    window.addEventListener('keyup', event => { const key = code(event); if (key) record('key', { code: key, edge: 'up', repeat: event.repeat === true }); }, true);
    return true;
  }, { attemptId, baselineRevision });
  return { trace, attemptId };
}
async function startJumpTraceWindow(client, trace) {
  trace.startedAt = Date.now(); trace.stopped = false;
  // Gravity advances only on move POSTs; sample faster than the renderer's 250ms sync interval.
  trace.sampleTask = (async () => {
    while (!trace.stopped) {
      const cycle = Date.now();
      try {
        const state = await jumpTraceState(client.id);
        const hud = await client.page.evaluate(() => {
          const match = /^X (-?\d+(?:\.\d+)?) · Y (-?\d+(?:\.\d+)?) · Z (-?\d+(?:\.\d+)?)$/.exec(document.querySelector('#coordinates')?.textContent || '');
          const revision = /^REV (\d+)$/.exec(document.querySelector('#revision')?.textContent || '');
          return { at: Date.now(), x: match ? Number(match[1]) : null, y: match ? Number(match[2]) : null, z: match ? Number(match[3]) : null,
            uiRevision: revision && Number.isSafeInteger(Number(revision[1])) ? Number(revision[1]) : null };
        });
        if (trace.observations.length < 64) trace.observations.push({ at: Date.now(), state, hud });
        else trace.droppedObservations++;
      } catch { trace.stateErrors++; }
      if (!trace.stopped) await new Promise(resolve => setTimeout(resolve, Math.max(0, 100 - (Date.now() - cycle))));
    }
  })();
}
async function stopJumpTraceWindow(client, trace, gateAt) {
  trace.gateAt = gateAt; trace.stopped = true;
  await client.page.evaluate(gateAt => {
    const current = window.__TUS_SMOKE_JUMP_TRACE_STATE;
    if (current) {
      current.gateAt = gateAt;
      current.captureRafFrames = false;
      current.gateAccepting = false;
      current.hudObserver?.disconnect();
      current.resolveJumpGate?.(null);
      current.resolveJumpGate = null;
      current.jumpGatePromise = null;
    }
  }, gateAt).catch(() => {});
}
async function reportJumpTrace(client, trace, gateResult, gateAt, initialSnapshot, landingResult = 'not-reached') {
  const raw = await client.page.evaluate(() => {
    const current = window.__TUS_SMOKE_JUMP_TRACE_STATE;
    if (!current) return {};
    current.active = false;
    return {
      startedAt: current.startedAt, spaceKeydown: current.spaceKeydown, jumpRequested: current.jumpRequested, firstMoveJump: current.firstMoveJump,
      firstMoveSkip: current.firstMoveSkip, firstMoveResult: current.firstMoveResult, jumpPostResponse: current.jumpPostResponse,
      rafFrames: current.rafFrames, droppedRafFrames: current.droppedRafFrames,
      events: current.events, droppedEvents: current.droppedEvents, droppedBeforeGate: current.droppedBeforeGate,
      droppedAfterGate: current.droppedAfterGate, gateAt: current.gateAt, endAt: Date.now(), hudGate: current.hudGate,
    };
  }).catch(() => ({}));
  await Promise.allSettled([trace.sampleTask]);
  const startAt = trace.startedAt ?? gateAt, durationMs = Math.max(0, gateAt - startAt);
  const gateBoundaryAt = Number.isSafeInteger(raw.gateAt) ? raw.gateAt : gateAt, endAt = Number.isSafeInteger(raw.endAt) ? raw.endAt : Date.now();
  const rafStartAt = Number.isSafeInteger(raw.startedAt) ? raw.startedAt : startAt;
  const allEvents = (raw.events ?? []).filter(event => event.at <= endAt);
  const events = allEvents.filter(event => event.at <= gateBoundaryAt), postGateEvents = allEvents.filter(event => event.at > gateBoundaryAt);
  const observations = trace.observations.filter(item => item.at <= gateBoundaryAt);
  const requests = events.filter(event => event.type === 'move.request'), responses = events.filter(event => event.type === 'move.response');
  const jumpRequests = requests.filter(event => event.jump), jumpResponses = events.filter(event => event.type === 'jump.response');
  const jumpResponsesComplete = jumpRequests.length > 0 && jumpRequests.length === jumpResponses.length && jumpResponses.every(event => event.responseReceived && jumpTraceResults.has(event.outcome) &&
    Number.isSafeInteger(event.serverRevision) && Object.values(event.serverPosition ?? {}).every(Number.isFinite));
  const movementResponsesComplete = raw.droppedBeforeGate === 0 && completeMoveSequence(events) && jumpResponsesComplete;
  // Polling can miss intermediate revisions; only a state-bearing result per POST proves a negative.
  const movementStateResponsesComplete = responses.length > 0 && responses.every(hasCompleteMoveResponse);
  const postGateResponses = postGateEvents.filter(event => event.type === 'move.response');
  const postGateComplete = Array.isArray(raw.events) && raw.droppedAfterGate === 0 &&
    completeMoveSequence(postGateEvents) && postGateResponses.every(hasCompleteMoveResponse);
  const postGateStatus = postGateComplete ? (postGateResponses.length ? 'complete' : 'not_observed') : 'UNKNOWN';
  const times = observations.map(item => item.at - startAt), maxGapMs = times.slice(1).reduce((max, at, index) => Math.max(max, at - times[index]), 0);
  const samplesComplete = trace.droppedObservations === 0 && observations.length > 0 && times[0] <= 200 &&
    times.at(-1) >= durationMs - 300 && maxGapMs <= 200 &&
    observations.every(item => item.state.valid && [item.hud.x, item.hud.y, item.hud.z].every(Number.isFinite) && Number.isSafeInteger(item.hud.uiRevision));
  const sameRevisionSamples = observations.filter(item => item.state.revision === item.hud.uiRevision).length;
  const jumpStates = events.filter(event => event.type === 'jump.response' && event.responseReceived && Number.isSafeInteger(event.serverRevision) &&
    Object.values(event.serverPosition ?? {}).every(Number.isFinite));
  const initialPlayer = initialSnapshot?.players?.find(item => item.id === client.id);
  const initialState = { revision: initialSnapshot?.revision, position: tracePosition(initialPlayer?.position) };
  const serverStates = [
    initialState,
    ...observations.filter(item => item.state.valid).map(item => ({ revision: item.state.revision, position: item.state.position })),
    ...events.filter(event => event.type === 'move.response' && hasCompleteMoveResponse(event)).map(event => ({ revision: event.serverRevision, position: event.serverPosition })),
    ...jumpStates.map(event => ({ revision: event.serverRevision, position: event.serverPosition })),
  ].filter(state => Number.isSafeInteger(state.revision) && ['x', 'y', 'z'].every(axis => Number.isFinite(state.position?.[axis])));
  const matchesHudState = hud => Number.isSafeInteger(hud?.uiRevision) && ['x', 'y', 'z'].every(axis => Number.isFinite(hud[axis])) &&
    serverStates.some(state => state.revision === hud.uiRevision && ['x', 'y', 'z'].every(axis => Number(state.position[axis].toFixed(1)) === hud[axis]));
  const linkedHudSamples = observations.filter(item => matchesHudState(item.hud)).length;
  const hudGateStateLinked = gateResult !== 'airborne' || matchesHudState(raw.hudGate);
  const hudRevisionStatus = observations.length && linkedHudSamples === observations.length && hudGateStateLinked ? 'linked' : 'UNKNOWN';
  const qualifying = [
    ...observations.filter(item => item.state.valid && item.state.position.x >= 15 && item.state.position.x < 17 && item.state.position.y > 0).map(item => ({ revision: item.state.revision, source: 'sample', atMs: item.state.at - startAt })),
    ...events.filter(event => event.type === 'move.response' && hasCompleteMoveResponse(event) && event.serverPosition.x >= 15 && event.serverPosition.x < 17 && event.serverPosition.y > 0).map(event => ({ revision: event.serverRevision, source: 'move-response', atMs: event.at - startAt })),
    ...jumpStates.filter(event => event.serverPosition.x >= 15 && event.serverPosition.x < 17 && event.serverPosition.y > 0).map(event => ({ revision: event.serverRevision, source: 'jump-response', atMs: event.at - startAt })),
  ];
  const fullWindow = gateResult === 'timeout' && durationMs >= 5000;
  const serverCoverageComplete = fullWindow && movementResponsesComplete && movementStateResponsesComplete && samplesComplete && hudRevisionStatus === 'linked' && trace.stateErrors === 0;
  const qualifyingRevision = { status: qualifyingStatus(qualifying, serverCoverageComplete),
    revisions: [...new Set(qualifying.map(item => item.revision))], evidence: qualifying };
  assert.ok(qualifyingRevision.status !== 'not_observed' || serverCoverageComplete, 'A negative revision result requires complete trace coverage.');
  const finalState = await jumpTraceState(client.id).catch(() => null);
  const summary = safeJumpTrace({
    spaceKeydown: raw.spaceKeydown, jumpRequested: raw.jumpRequested, firstMoveJump: raw.firstMoveJump,
    firstMoveSkip: raw.firstMoveSkip, firstMoveResult: raw.firstMoveResult, jumpPostResponse: raw.jumpPostResponse,
    serverPlayer: finalState ? { position: finalState.position, velocityY: finalState.velocityY } : null,
  });
  console.log('TUS_JUMP_TRACE ' + JSON.stringify({
    summary,
    window: { result: gateResult, durationMs, fullWindow, qualifyingRevision,
      gateTiming: {
        signalStatus: Number.isSafeInteger(trace.jumpGateObservedAt) ? 'observed' : 'UNKNOWN',
        pageToNodeMs: Number.isSafeInteger(raw.gateAt) && Number.isSafeInteger(trace.jumpGateObservedAt)
          ? trace.jumpGateObservedAt - raw.gateAt : null,
        nodeToKeyupMs: Number.isSafeInteger(trace.jumpGateObservedAt) && Number.isSafeInteger(trace.keyupStartedAt)
          ? trace.keyupStartedAt - trace.jumpGateObservedAt : null,
        keyupCallAtMs: Number.isSafeInteger(trace.keyupStartedAt) ? trace.keyupStartedAt - startAt : null,
        keyupDurationMs: Number.isSafeInteger(trace.keyupStartedAt) && Number.isSafeInteger(trace.keyupCompletedAt)
          ? trace.keyupCompletedAt - trace.keyupStartedAt : null,
      },
      hudRevisionStatus, hudGateStatus: gateResult === 'airborne' ? (hudGateStateLinked ? 'linked' : 'UNKNOWN') : 'not_observed',
      hudGate: raw.hudGate && Number.isSafeInteger(raw.hudGate.at) ? { atMs: raw.hudGate.at - startAt, x: raw.hudGate.x, y: raw.hudGate.y, z: raw.hudGate.z, uiRevision: raw.hudGate.uiRevision } : null,
      sameRevisionSamples, linkedHudSamples, sampleCount: observations.length, samplesComplete, movementResponsesComplete, movementStateResponsesComplete, jumpResponsesComplete, serverCoverageComplete,
      stateErrors: trace.stateErrors, droppedEvents: raw.droppedEvents ?? null,
      droppedBeforeGate: raw.droppedBeforeGate ?? null, droppedAfterGate: raw.droppedAfterGate ?? null,
      droppedObservations: trace.droppedObservations,
      rafFramesComplete: Number.isSafeInteger(raw.droppedRafFrames) && raw.droppedRafFrames === 0 && Array.isArray(raw.rafFrames) && raw.rafFrames.length > 0,
      droppedRafFrames: raw.droppedRafFrames ?? null,
      rafFrames: (raw.rafFrames ?? []).filter(frame => Number.isSafeInteger(frame.at) && frame.at <= gateBoundaryAt)
        .map(frame => { const safe = safeMovementFrame(frame); return safe && { ...safe, atMs: safe.at - rafStartAt, at: undefined }; }),
      timeline: events.map(event => ({ ...event, atMs: event.at - startAt, at: undefined })),
      postGate: { status: postGateStatus, landingResult, eventCount: postGateEvents.length,
        timeline: postGateEvents.map(event => ({ ...event, afterGateMs: event.at - gateBoundaryAt, at: undefined })) },
      observations: observations.map(item => ({
        atMs: item.at - startAt, serverAtMs: item.state.at - startAt, hudAtMs: item.hud.at - startAt,
        serverRevision: item.state.revision, serverPosition: item.state.position, serverVelocityY: item.state.velocityY,
        hud: { x: item.hud.x, y: item.hud.y, z: item.hud.z, uiRevision: item.hud.uiRevision, revisionMatch: item.state.revision === item.hud.uiRevision },
      })),
      finalState: finalState ? { atMs: finalState.at - startAt, afterWindow: true, revision: finalState.revision, position: finalState.position, velocityY: finalState.velocityY } : null },
  }));
  return { ...summary, qualifyingRevision };
}

const atSolidWallFace = x => Number.isFinite(x) && Number(x.toFixed(2)) >= 14.68 && x <= 14.68 + 1e-7;
assert.equal(atSolidWallFace(14.6765), true, 'the keyed approach reaches the wall face');
assert.equal(atSolidWallFace(14.69), false, 'a position beyond the wall face is rejected');

async function waitForState(predicate, description, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const snapshot = await state();
    if (predicate(snapshot)) return snapshot;
    last = snapshot.players.map(({ id, position, velocityY }) => ({ id, position, velocityY }));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + description + '; players=' + JSON.stringify(last));
}
async function connect(client, returningProfile = false) {
  const page = client.page;
  await page.waitForFunction(() => {
    const status = document.querySelector('#connection')?.textContent || '';
    return status.includes('World connected') || status.includes('World offline');
  });
  await page.locator('#settings-open').click();
  const settingsDialogVisible = await page.locator('#settings[open]').isVisible();
  if (returningProfile) {
    const serverUrlRestored = await page.locator('#server-url').inputValue() === url;
    console.log('TUS_RETURNING_PROFILE_SETTINGS ' + JSON.stringify({ settingsDialogVisible, serverUrlRestored }));
    assert.equal(serverUrlRestored, true, 'returning profile restores the saved world URL');
  }
  assert.equal(settingsDialogVisible, true, 'Settings dialog is open before editing world settings');
  await page.locator('#server-url').fill(url);
  await page.locator('#token').fill(tokens[client.id]);
  await page.locator('#save-world').click();
  await page.waitForFunction(() => document.querySelector('#world-message').textContent.includes('saved'));
  await page.locator('#settings-close').click();
  await page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
  await page.evaluate(() => document.activeElement?.blur());
  assert.equal(await page.locator('#role').textContent(), 'Role: builder');
}
async function launchProfile(id, profile) {
  const executable = process.env.TUS_SMOKE_EXECUTABLE;
  const app = await electron.launch({ ...(executable ? { executablePath: path.resolve(executable) } : {}), args: [...(executable ? [] : ['.']), '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--tus-smoke-confirm-quit'], env: { ...process.env, TUS_DATA_DIR: path.join(dir, profile) }, timeout: 30000 });
  const client = { id, app }; clients.push(client);
  client.page = await app.firstWindow();
  client.graphics = await observeGraphics(client.page, { label: id });
  return client;
}
async function launch(id, returningProfile = false, profile = id) {
  const client = await launchProfile(id, profile);
  await connect(client, returningProfile);
  return client;
}
async function focus(client) {
  await client.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  await client.page.evaluate(() => document.activeElement?.blur());
  await client.page.waitForFunction(() => document.hasFocus() && !document.querySelector('#settings').open);
}
async function select(client, object) { await selectObject(client.page, object); }
async function selectForCleanup(client, object, snapshot) {
  const page = client.page;
  await page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision,
    snapshot.revision, { timeout: 10000 });
  for (let remaining = await page.locator('details[open] > summary:visible').count(); remaining > 0; remaining--) {
    const openSummaries = page.locator('details[open] > summary:visible');
    if (!await openSummaries.count()) break;
    await openSummaries.first().click();
  }
  await selectObject(page, object);
}
async function projectPoint(page, position) {
  return page.evaluate(async value => {
    const THREE = await import('three');
    const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, .1, 220);
    camera.position.set(33, 28, 38); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
    const p = new THREE.Vector3(value.x, value.y, value.z).project(camera);
    return { x: (p.x + 1) * innerWidth / 2, y: (1 - p.y) * innerHeight / 2 };
  }, position);
}
async function groundPoint(page, position) { return projectPoint(page, { ...position, y: 0 }); }
async function dragObjectTo(page, object, destination, exactPoint = false) {
  const start = await projectPoint(page, object.position), end = exactPoint ? await projectPoint(page, destination) : await groundPoint(page, destination);
  const geometry = await page.evaluate(({ start, end }) => {
    const canvas = document.querySelector('#viewport canvas');
    window.__tusDragTrace = { counts: {}, events: [], last: null };
    if (!canvas.dataset.tusDragTrace) {
      canvas.dataset.tusDragTrace = 'true';
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) canvas.addEventListener(type, event => {
        const trace = window.__tusDragTrace, count = trace.counts[type] = (trace.counts[type] || 0) + 1;
        const target = document.elementFromPoint(event.clientX, event.clientY);
        const sample = { type, x: Math.round(event.clientX), y: Math.round(event.clientY), target: target?.id || target?.tagName, canvasTarget: target === canvas, selected: document.querySelector('#selection-label')?.textContent, preview: document.querySelector('#move-preview-status')?.textContent, previewHidden: document.querySelector('#move-preview-status')?.hidden };
        trace.last = sample;
        if (type !== 'pointermove' || count <= 2 || count === 100) trace.events.push(sample);
      });
    }
    const at = point => { const target = document.elementFromPoint(point.x, point.y); return { x: Math.round(point.x), y: Math.round(point.y), target: target?.id || target?.tagName, canvasTarget: target === canvas }; };
    const rect = canvas.getBoundingClientRect();
    return { viewport: { width: innerWidth, height: innerHeight }, canvas: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, startTarget: at(start), endTarget: at(end) };
  }, { start, end });
  await page.mouse.move(start.x, start.y); await page.mouse.down();
  for (let i = 1; i <= 100; i++) await page.mouse.move(start.x + (end.x - start.x) * i / 100, start.y + (end.y - start.y) * i / 100);
  await page.mouse.up();
  return { start, end, ...geometry };
}
async function waitForMovePreview(page, drag) {
  try { await page.waitForFunction(() => document.querySelector('#move-preview-status')?.textContent.toLowerCase().includes('preview'), undefined, { timeout: 5000 }); }
  catch {
    const state = await page.evaluate(() => ({
      selected: document.querySelector('#selection-label')?.textContent,
      role: document.querySelector('#role')?.textContent,
      editHidden: document.querySelector('#edit-form')?.hidden,
      editDisabled: document.querySelector('#edit-fields')?.disabled,
      editMessage: document.querySelector('#edit-message')?.textContent,
      preview: document.querySelector('#move-preview-status')?.textContent,
      previewHidden: document.querySelector('#move-preview-status')?.hidden,
      position: ['x', 'y', 'z'].map(axis => document.querySelector('#edit-position-' + axis)?.value),
      trace: window.__tusDragTrace,
    }));
    throw new Error('No local drag preview was created: ' + JSON.stringify({ drag, state }));
  }
}
async function close(client) {
  if (!client.app) return;
  const app = client.app; client.app = null;
  await closeSmokeApp(app, client.graphics, 'shared scenario complete');
}
async function activateLamp(endpoint, step, sameWorld) {
  const adminHeaders = { Authorization: 'Bearer ' + tokens.admin, 'Content-Type': 'application/json' };
  const catalogResponse = await fetch(endpoint + '/catalog', { headers: adminHeaders, signal: AbortSignal.timeout(5000) });
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json(), lampCapability = catalog.capabilities.find(item => item.id === 'lamp');
  assert.ok(lampCapability);
  assert.equal(lampCapability.actions.includes('build'), false, 'lamp/build is unavailable before activation');
  if (step) {
    assert.equal(catalog.worldId === step.worldId, sameWorld);
    assert.equal(catalog.catalogVersion, step.catalogVersion);
  }
  const activationResponse = await fetch(endpoint + '/capabilities/activate', { method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ operationId: '00000000-0000-4000-8000-000000000120', worldId: catalog.worldId,
      catalogVersion: catalog.catalogVersion, capabilityId: 'lamp', action: 'build', actionVersion: 1 }), signal: AbortSignal.timeout(5000) });
  assert.equal(activationResponse.status, 200);
  const activeCatalogResponse = await fetch(endpoint + '/catalog', { headers: adminHeaders, signal: AbortSignal.timeout(5000) });
  assert.equal(activeCatalogResponse.status, 200);
  const activeCatalog = await activeCatalogResponse.json();
  assert.equal(activeCatalog.worldId, catalog.worldId);
  assert.equal(activeCatalog.catalogVersion, catalog.catalogVersion);
  assert.equal(activeCatalog.capabilities.find(item => item.id === 'lamp')?.actions.includes('build'), true);
}

async function demonstrateLampStep() {
  const worldA = path.join(dir, 'lamp-a.json');
  await startServer(worldA);
  const alice = await launch('alice', false, 'lamp-alice');
  const bob = await launch('bob', false, 'lamp-bob');
  const page = alice.page;
  await focus(alice);
  alice.graphics.phase('private lamp step waiting in A');
  const initial = await waitForState(s => s.players.length === 2, 'both builders in A');
  const click = id => page.locator('#' + id).click();
  const status = text => page.locator('#project-lamp-status').filter({ hasText: text }).waitFor();
  await page.locator('#personal-project-goal').fill('Light the shared island.');
  await page.locator('#personal-project-criteria').fill('Build one lamp.');
  await click('personal-project-create');
  await page.getByText('Project saved privately on the server.', { exact: true }).waitFor();
  const projectId = await page.locator('#personal-project-select').inputValue();
  assert.ok(projectId);
  const read = async () => {
    const response = await projectRead('alice', projectId);
    assert.equal(response.status, 200);
    return response.json();
  };
  await page.locator('[data-kind="lamp"]').click();
  await page.locator('#build-x').fill('2');
  await page.locator('#build-z').fill('0');
  await click('build-preview');
  await page.locator('#build-project-criterion').selectOption('criterion:0');
  await click('build-save-step');
  const waiting = 'Waiting for a world admin to enable lamp building here.';
  await status(waiting);
  const saved = await read();
  assert.equal(saved.steps.length, 1);
  const [step] = saved.steps;
  assert.equal(step.status, 'waiting');
  assert.equal(step.reason, 'capability_not_activated');
  assert.deepEqual(step.input.position, { x: 2, y: 1, z: 0 });
  assert.deepEqual(saved.operations, []);
  assert.equal((await projectRead('bob', projectId)).status, 404);

  const other = spawnWorld(path.join(dir, 'lamp-b.json'), 0);
  try {
    const otherUrl = 'http://127.0.0.1:' + await listeningPort(other);
    await activateLamp(otherUrl, step, false);
    await click('personal-project-refresh');
    await page.getByText('Saved projects loaded from the server.', { exact: true }).waitFor();
    await status(waiting);
    assert.ok(await page.locator('#project-lamp-preview').isDisabled());
    assert.deepEqual(await read(), saved);
    assert.equal((await state()).revision, initial.revision);
  } finally {
    await stopServerProcess(other);
  }
  alice.graphics.phase('A activated, preview and cancel');
  await activateLamp(url, step, true);
  const ready = 'Ready. Preview before applying.';
  await status(ready);
  const active = await state();
  assert.equal(active.revision, initial.revision + 1);
  assert.deepEqual(active.objects, []);
  const preview = async () => {
    await click('project-lamp-preview');
    await status('Local preview only. Apply builds one lamp for this criterion.');
    const snapshot = await state('bob');
    assert.equal(snapshot.revision, active.revision);
    assert.deepEqual(snapshot.objects, []);
    const project = await read();
    assert.equal(project.steps[0].status, 'ready');
    assert.deepEqual(project.operations, []);
  };
  await preview();
  await click('project-lamp-cancel');
  await status(ready);
  assert.ok(await page.locator('#project-lamp-apply').isHidden());
  await preview();
  await click('project-lamp-apply');
  await page.locator('#personal-project-progress').filter({ hasText: '1/1 criteria verified' }).waitFor();
  const applied = await read();
  assert.equal(applied.operations.length, 1);
  const [receipt] = applied.operations;
  assert.equal(receipt.stepId, step.stepId);
  assert.equal(receipt.criterionIndex, 0);
  assert.equal(receipt.revision, active.revision + 1);
  assert.equal(receipt.objectIds.length, 1);
  const [id] = receipt.objectIds;
  assert.equal(applied.steps[0].operationId, receipt.id);
  assert.equal(applied.progress.criteria[0].status, 'verified');
  assert.deepEqual(applied.progress.criteria[0].objectIds, [id]);
  await status('Applied · ' + id);
  const shared = await state('bob');
  assert.equal(shared.objects.length, 1);
  const [lamp] = shared.objects;
  assert.equal(lamp.id, id);
  assert.equal(lamp.ownerId, 'alice');
  assert.equal(lamp.type, 'lamp');
  assert.deepEqual(lamp.position, step.input.position);
  assert.equal(Object.hasOwn(shared, 'projects'), false);
  async function checkBobView(bob) {
    const list = await projectRead('bob');
    assert.equal(list.status, 200);
    assert.deepEqual((await list.json()).projects, []);
    assert.equal((await projectRead('bob', projectId)).status, 404);
    await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, receipt.revision);
    await focus(bob);
    await bob.page.locator('#personal-project-refresh').click();
    await bob.page.getByText('No saved projects yet.', { exact: true }).waitFor();
    // The new world has one object. Select the visible scene without aiming at its mesh.
    await bob.page.locator('#box-select-toggle').click();
    const left = await bob.page.locator('.build-panel').boundingBox();
    const right = await bob.page.locator('.agent-panel').boundingBox();
    await bob.page.mouse.move(left.x + left.width + 1, right.y + right.height / 4);
    await bob.page.mouse.down();
    await bob.page.mouse.move(right.x - 1, right.y + right.height);
    await bob.page.mouse.up();
    await bob.page.locator('#selection-label').filter({ hasText: 'lamp · ' + id.slice(0, 12) + ' · Read only' }).waitFor();
    assert.ok(await bob.page.locator('#remove').isDisabled());
  }
  await checkBobView(bob);

  alice.graphics.phase('restart A and replay the accepted lamp operation');
  await stopServer();
  for (const client of clients) await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('offline'));
  await startServer(worldA);
  for (const client of clients) await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
  await focus(alice);
  await click('personal-project-refresh');
  await page.getByText('Saved projects loaded from the server.', { exact: true }).waitFor();
  await status('Applied · ' + id);
  assert.deepEqual(await read(), applied);
  const { stepId, actionVersion, worldId, catalogVersion, criterionIndex, capabilityId, action, input } = step;
  const body = { stepId, actionVersion, worldId, catalogVersion, criterionIndex, operationId: receipt.id, actions: [{ capabilityId, action, input }] };
  const replay = await fetch(url + '/projects/' + projectId + '/apply', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tokens.alice, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { projectId, operationId: receipt.id, revision: receipt.revision, objectIds: [id] });
  assert.deepEqual(await read(), applied);
  assert.deepEqual((await state('bob')).objects, [lamp]);
  assert.equal((await projectRead('bob', projectId)).status, 404);

  await Promise.all(clients.map(close));
  clients.length = 0;
  await stopServer();
  await startServer(worldA);
  const coldAlice = await launch('alice', true, 'lamp-alice');
  const coldBob = await launch('bob', true, 'lamp-bob');
  coldAlice.graphics.phase('cold restart of world A and both lamp clients');
  await focus(coldAlice);
  const fresh = coldAlice.page;
  await fresh.locator('#personal-project-refresh').click();
  await fresh.getByText('Saved projects loaded from the server.', { exact: true }).waitFor();
  await fresh.locator('#personal-project-select').selectOption(projectId);
  assert.equal(await fresh.locator('#project-lamp-step').inputValue(), stepId);
  await fresh.locator('#project-lamp-status').filter({ hasText: 'Applied · ' + id }).waitFor();
  await fresh.locator('#personal-project-progress').filter({ hasText: '1/1 criteria verified' }).waitFor();

  const restored = await read();
  assert.deepEqual(restored, applied);
  assert.equal(restored.steps.length, 1);
  assert.equal(restored.steps[0].status, 'applied');
  assert.equal(restored.steps[0].operationId, receipt.id);
  const restoredWorld = await state('bob');
  assert.equal(restoredWorld.worldId, worldId);
  assert.deepEqual(restoredWorld.objects, [lamp]);
  assert.equal(Object.hasOwn(restoredWorld, 'projects'), false);
  await checkBobView(coldBob);
  console.log('Lamp step passed: B kept A waiting, A ready, Cancel, Apply, Bob read-only, reconnect, replay and cold restart preserved one lamp and receipt.');
}

async function demonstrateLocalTimerRestart() {
  const profile = 'local-timer';
  async function openLocal() {
    const client = await launchProfile(profile, profile);
    await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
    const origin = await client.page.evaluate(async () => (await window.tus.loadSettings()).serverUrl);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    return client;
  }
  async function readLocal(client) {
    const snapshot = await client.page.evaluate(async () => window.tus.request({ ...await window.tus.loadSettings(), path: '/state' }));
    assert.deepEqual(snapshot.me, { id: 'local-player', role: 'admin' });
    return snapshot;
  }
  const first = await openLocal();
  const deadline = Date.now() + 30000;
  let initial = await readLocal(first);
  while (!initial.players.some(player => player.id === initial.me.id) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    initial = await readLocal(first);
  }
  assert.deepEqual(initial.players, [{ id: 'local-player', position: { x: 0, y: 0, z: 0 }, velocityY: 0 }]);
  assert.equal(initial.objects.length, 0);
  const used = await first.page.evaluate(async ({ worldId, catalogVersion }) => {
    const settings = await window.tus.loadSettings();
    const post = (path, body) => window.tus.request({ ...settings, path, method: 'POST', body });
    await post('/capabilities/activate', { operationId: crypto.randomUUID(), worldId, catalogVersion,
      capabilityId: 'lamp', action: 'build', actionVersion: 1 });
    const build = (objectType, x) => post('/command', { type: 'build', objectType,
      position: { x, y: 0, z: 0 }, size: { x: .5, y: .5, z: .5 } });
    const { object: lamp } = await build('lamp', 2);
    const { object: button } = await build('button', 1);
    const preview = await post('/preview', { worldId, catalogVersion, capabilityId: 'button', action: 'configure_lamp_rule',
      input: { buttonId: button.id, rule: { lampId: lamp.id, durationSeconds: 10, enabled: true },
        expectedVersion: button.version, expectedTargetVersion: lamp.version, expected: { rule: null } } });
    const configured = await post('/action', preview.apply);
    return post('/command', { type: 'use', id: button.id, expectedVersion: configured.object.version, expectedTargetVersion: lamp.version });
  }, initial);
  assert.equal(used.run.status, 'running');
  assert.equal(used.object.on, true);
  assert.equal(used.button.rule.enabled, true);
  await close(first);
  const disk = () => readFile(path.join(dir, profile, 'world.json'), 'utf8').then(JSON.parse);
  const saved = await disk();
  assert.equal(saved.worldId, initial.worldId);
  assert.equal(saved.revision, used.revision);
  assert.deepEqual(saved.players, initial.players);
  assert.deepEqual(saved.objects.find(o => o.id === used.button.id).lastRun, used.run);
  assert.equal(saved.objects.find(o => o.id === used.object.id).on, true);
  assert.ok(Date.now() < used.run.dueAt, 'closed with a running timer before its deadline');
  await new Promise(resolve => setTimeout(resolve, used.run.dueAt - Date.now() + 1));
  assert.ok(Date.now() > used.run.dueAt);

  for (const restart of [1, 2]) {
    const client = await openLocal();
    const state = await readLocal(client);
    assert.equal(state.worldId, saved.worldId);
    const button = state.objects.find(o => o.id === used.button.id);
    const lamp = state.objects.find(o => o.id === used.object.id);
    assert.deepEqual(button.lastRun, { ...used.run, status: 'completed', reason: 'duration_elapsed' },
      'local restart ' + restart + ' must complete the overdue run on first read without Use or Stop');
    assert.equal(button.version, used.button.version);
    assert.deepEqual(button.rule, used.button.rule);
    assert.equal(lamp.on, false);
    assert.equal(lamp.version, used.object.version + 1);
    assert.equal(state.revision, saved.revision + 1);
    await close(client);
    const persisted = await disk();
    assert.equal(persisted.revision, state.revision);
    assert.deepEqual(persisted.objects, state.objects);
  }
  clients.length = 0;
  console.log('Local timer passed: closed running before dueAt, completed exactly once across two cold restarts.');
}

await withSmokeCleanup(async () => {
  await demonstrateLocalTimerRestart();
  await startServer();
  await activateLamp(url);
  const alice = await launch('alice'), bob = await launch('bob');
  await focus(alice);
  const ready = await waitForState(snapshot => ['alice', 'bob'].every(id => snapshot.players.some(player => player.id === id)), 'both clients to publish their initial position');
  await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, ready.revision)));

  alice.graphics.phase('agent movement observed by both clients');
  const agentMove = await worldCommand('alice', { type: 'move', position: { x: 12, y: 1, z: 0 } });
  assert.ok(agentMove.position.x > 0 && agentMove.position.x <= 1.25 + 1e-6, JSON.stringify(agentMove.position));
  await alice.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, agentMove.revision);
  const expectedAgentCoordinates = `X ${agentMove.position.x.toFixed(1)} · Y 0.0 · Z 0.0`;
  await alice.page.waitForFunction(text => document.querySelector('#coordinates').textContent === text, expectedAgentCoordinates);
  await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, agentMove.revision);
  const acceptedAgentPosition = await waitForState(snapshot => snapshot.players.find(player => player.id === 'alice')?.position.x === agentMove.position.x, 'the agent move to be visible in the shared state');
  const acceptedAgentX = acceptedAgentPosition.players.find(player => player.id === 'alice').position.x;

  await focus(alice);
  await alice.page.keyboard.down('d');
  let manualMove;
  try {
    manualMove = await waitForState(snapshot => snapshot.players.find(player => player.id === 'alice')?.position.x > acceptedAgentX, 'manual movement to continue from the agent position');
  } finally {
    await alice.page.keyboard.up('d');
  }
  await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, manualMove.revision);
  const observedMove = (await state('bob')).players.find(player => player.id === 'alice');
  assert.ok(observedMove.position.x > acceptedAgentPosition.players.find(player => player.id === 'alice').position.x, 'the second client sees Alice move farther under keyboard control');
  await alice.page.waitForFunction(minimum => Number(document.querySelector('#coordinates').textContent.match(/X ([\d.-]+)/)?.[1]) > minimum, acceptedAgentX);
  alice.graphics.phase('manual shared construction');
  await alice.page.locator('#build-x').fill('16');
  await alice.page.locator('#build-z').fill('0');
  await alice.page.locator('#build-preview').click();
  await alice.page.locator('#build-apply').click();
  await alice.page.waitForFunction(() => document.querySelector('#world-message').textContent.includes('Shape added to the shared world.'));
  const builtState = await state(), built = builtState.objects[0];
  assert.equal(built.ownerId, 'alice');
  assert.deepEqual(built.position, { x: 16, y: 1, z: 0 });

  alice.graphics.phase('manual project Apply');
  await alice.page.locator('#personal-project-goal').fill('Build one shared block.');
  await alice.page.locator('#personal-project-criteria').fill('One complete linked build is present in the shared world.');
  await alice.page.locator('#personal-project-create').click();
  await alice.page.waitForFunction(() => document.querySelector('#personal-project-message').textContent.includes('Project saved privately on the server.'));
  const ownerProjectsResponse = await projectRead('alice');
  assert.equal(ownerProjectsResponse.status, 200);
  const ownerProjects = await ownerProjectsResponse.json();
  assert.equal(ownerProjects.projects.length, 1);
  const project = ownerProjects.projects[0];
  assert.equal(project.ownerId, 'alice');
  assert.equal(project.status, 'active');
  assert.equal(project.operations.length, 0);
  assert.equal(project.progress.phase, 'designing');
  const bobProjectsResponse = await projectRead('bob');
  assert.equal(bobProjectsResponse.status, 200);
  assert.deepEqual((await bobProjectsResponse.json()).projects, []);
  assert.equal((await projectRead('bob', project.id)).status, 404);
  await bob.page.locator('#personal-project-refresh').click();
  await bob.page.waitForFunction(() => document.querySelector('#personal-project-count').textContent === '0 saved' && document.querySelector('#personal-project-detail').hidden);
  assert.equal(await bob.page.locator('#personal-project-select option').count(), 1);

  const beforeProjectPreview = await state();
  await alice.page.locator('#build-x').fill('8');
  await alice.page.locator('#build-z').fill('-8');
  await alice.page.locator('#build-preview').click();
  await alice.page.waitForFunction(() => !document.querySelector('#build-project-target').hidden);
  await alice.page.locator('#build-project-criterion').selectOption('criterion:0');
  assert.equal(await alice.page.locator('#build-project-criterion').inputValue(), 'criterion:0');
  assert.equal(await alice.page.locator('#build-apply').textContent(), 'Apply to selected criterion');
  const afterProjectPreview = await state();
  assert.equal(afterProjectPreview.revision, beforeProjectPreview.revision, 'manual project preview does not change the server revision');
  assert.deepEqual(afterProjectPreview.objects, beforeProjectPreview.objects, 'manual project preview does not add shared objects');
  await alice.page.locator('#build-apply').click();
  await alice.page.waitForFunction(() => {
    const progress = document.querySelector('#personal-project-progress').textContent;
    return progress.includes('1/1 criteria verified') && progress.includes('phase completed');
  });
  const appliedProjectResponse = await projectRead('alice', project.id);
  assert.equal(appliedProjectResponse.status, 200);
  const appliedProject = await appliedProjectResponse.json();
  assert.equal(appliedProject.operations.length, 1);
  const projectOperation = appliedProject.operations[0];
  assert.equal(projectOperation.criterionIndex, 0);
  assert.equal(projectOperation.objectIds.length, 1);
  assert.equal(appliedProject.progress.phase, 'completed');
  assert.equal(appliedProject.progress.criteria[0].status, 'verified');
  assert.deepEqual(appliedProject.progress.criteria[0].objectIds, projectOperation.objectIds);
  const projectBuiltState = await waitForState(snapshot => snapshot.objects.some(object => projectOperation.objectIds.includes(object.id)), 'the UI-applied project build to reach shared state');
  const projectBuilt = projectBuiltState.objects.find(object => projectOperation.objectIds.includes(object.id));
  assert.equal(projectBuilt.ownerId, 'alice');
  assert.deepEqual(projectBuilt.position, { x: 8, y: 1, z: -8 });
  assert.equal(projectOperation.revision, projectBuiltState.revision);
  await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, projectBuiltState.revision)));
  const bobBuiltState = await state('bob');
  assert.equal(Object.hasOwn(bobBuiltState, 'projects'), false);
  assert.ok(bobBuiltState.objects.some(object => object.id === projectBuilt.id), 'Bob sees the shared project build without project data');
  await select(bob, projectBuilt);
  assert.equal(Number(await bob.page.locator('#edit-size-x').inputValue()), projectBuilt.size.x);

   alice.graphics.phase('shared lamp preview and state');
   const beforeLampPreview=await state();
   await alice.page.locator('[data-kind="lamp"]').click();
   await alice.page.locator('#build-x').fill('2');await alice.page.locator('#build-z').fill('0');
   await alice.page.locator('#build-preview').click();
   assert.equal((await state()).revision,beforeLampPreview.revision,'lamp preview stays local');
   await alice.page.locator('#build-apply').click();
   await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('Shape added to the shared world.'));
   let lampState=await state();const lamp=lampState.objects.find(object=>object.type==='lamp');
   assert.ok(lamp);assert.equal(lamp.on,true);assert.equal(lamp.usePolicy,'owner_admin');
   const originalLampUsePolicy=lamp.usePolicy;
   await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,lampState.revision)));
   await select(alice,lamp);
   await alice.page.locator('#edit-lamp-off').click();
   await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('applied'));
   lampState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===lamp.id)?.on===false,'lamp off state to persist');
   await bob.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,lampState.revision);
   assert.equal((await state('bob')).objects.find(object=>object.id===lamp.id).on,false,'the second client sees the lamp turned off');
   await alice.page.locator('#edit-lamp-on').click();
   await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('applied'));
   lampState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===lamp.id)?.on===true,'lamp on state to persist');
   assert.equal(lampState.objects.find(object=>object.id===lamp.id).version,2);

  for (const client of clients) assert.equal(await client.page.locator('#send').isDisabled(),true,'the shared-world demo must not start a Codex turn');
  await select(alice,lamp);
  await alice.page.locator('#edit-use-policy').selectOption('all_players');
  await alice.page.locator('#edit-interaction-apply').click();
  await alice.page.waitForFunction(()=>document.querySelector('#edit-message').textContent.includes('Changes saved on the server.'));
  lampState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===lamp.id)?.usePolicy==='all_players','lamp access for both players to be saved');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,lampState.revision)));
  assert.equal(await alice.page.locator('#edit-lamp-off').isDisabled(),false,'saving lamp access refreshes the selected action immediately');
  await select(alice,lampState.objects.find(object=>object.id===lamp.id));
  await alice.page.locator('#edit-lamp-off').click();
  await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('Interactive action applied.'));
  lampState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===lamp.id)?.on===false,'lamp off before the timer demo');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,lampState.revision)));

  alice.graphics.phase('shared button lamp timer preview and use');
  const beforeTimerButtonBuild=await state();
  await alice.page.locator('[data-kind="button"]').click();
  await alice.page.locator('#build-x').fill('0');
  await alice.page.locator('#build-z').fill('2');
  await alice.page.locator('#build-preview').click();
  await alice.page.waitForFunction(()=>!document.querySelector('#build-project-target').hidden);
  await alice.page.locator('#build-project-criterion').selectOption('');
  assert.equal(await alice.page.locator('#build-apply').textContent(),'Apply to world');
  const afterTimerButtonPreview=await state();
  assert.equal(afterTimerButtonPreview.revision,beforeTimerButtonBuild.revision,'the button build preview is local');
  assert.deepEqual(afterTimerButtonPreview.objects,beforeTimerButtonBuild.objects,'the button is absent before explicit Apply');
  await alice.page.locator('#build-apply').click();
  await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('Shape added to the shared world.'));
  let timerButtonState=await waitForState(snapshot=>snapshot.objects.some(object=>object.type==='button'),'Alice button build to reach shared state');
  let timerButton=timerButtonState.objects.find(object=>object.type==='button');
  assert.ok(timerButton);
  assert.equal(timerButton.ownerId,'alice');
  assert.equal(timerButton.targetId??null,null);
  assert.equal(timerButton.rule??null,null);
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,timerButtonState.revision)));

  await select(alice,timerButton);
  await alice.page.locator('#edit-use-policy').selectOption('all_players');
  await alice.page.locator('#edit-interaction-apply').click();
  await alice.page.waitForFunction(()=>document.querySelector('#edit-message').textContent.includes('Changes saved on the server.'));
  timerButtonState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===timerButton.id)?.usePolicy==='all_players','button access for both players to be saved');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,timerButtonState.revision)));
  timerButton=timerButtonState.objects.find(object=>object.id===timerButton.id);
  await select(alice,timerButton);
  const beforeTimerRulePreview=await state();
  await alice.page.locator('#edit-button-rule-lamp').selectOption(lamp.id);
  await alice.page.locator('#edit-button-rule-duration').fill('10');
  await alice.page.locator('#edit-button-rule-preview').click();
  await alice.page.waitForFunction(()=>document.querySelector('#edit-button-rule-preview-status').textContent.includes('Local preview only'));
  const previewButtonVersion=beforeTimerRulePreview.objects.find(object=>object.id===timerButton.id).version;
  const previewLampVersion=beforeTimerRulePreview.objects.find(object=>object.id===lamp.id).version;
  assert.equal(await alice.page.locator('#edit-button-rule-preview-status').textContent(),`Local preview only: the button will turn the selected lamp on for 10 seconds. Apply uses button version ${previewButtonVersion} and lamp version ${previewLampVersion}; the shared world is unchanged.`);
  assert.equal(await alice.page.locator('#edit-button-rule-apply').isVisible(),true);
  const afterTimerRulePreview=await state();
  assert.equal(afterTimerRulePreview.revision,beforeTimerRulePreview.revision,'the lamp timer preview does not change the shared revision');
  assert.deepEqual(afterTimerRulePreview.objects,beforeTimerRulePreview.objects,'the timer rule is absent before explicit Apply');
  assert.equal(afterTimerRulePreview.objects.find(object=>object.id===timerButton.id)?.rule??null,null);
  await alice.page.locator('#edit-button-rule-apply').click();
  await alice.page.waitForFunction(()=>document.querySelector('#edit-button-rule-preview-status').textContent==='Lamp timer rule saved.');
  timerButtonState=await waitForState(snapshot=>{
    const button=snapshot.objects.find(object=>object.id===timerButton.id);
    return button?.rule?.enabled===true&&button.rule.lampId===lamp.id&&button.rule.durationSeconds===10;
  },'the versioned lamp timer rule to be saved');
  timerButton=timerButtonState.objects.find(object=>object.id===timerButton.id);
  assert.equal(timerButton.lastRun??null,null,'configuring a timer does not start it');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,timerButtonState.revision)));

  const timerLamp=timerButtonState.objects.find(object=>object.id===lamp.id);
  await Promise.all([select(alice,timerLamp),select(bob,timerButton)]);
  assert.equal(await bob.page.locator('#edit-use-button').isDisabled(),false,'Bob can use the explicitly shared button and lamp');
  await bob.page.locator('#edit-use-button').click();
  await bob.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('Interactive action applied.'));
  const runningTimerState=await waitForState(snapshot=>{
    const button=snapshot.objects.find(object=>object.id===timerButton.id);
    const object=snapshot.objects.find(item=>item.id===lamp.id);
    return button?.lastRun?.status==='running'&&object?.on===true;
  },'Bob button use to turn on the shared lamp');
  const runningButton=runningTimerState.objects.find(object=>object.id===timerButton.id);
  assert.equal(runningButton.lastRun.reason,null);
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,runningTimerState.revision)));
  await bob.page.waitForFunction(()=>document.querySelector('#edit-button-rule-status').textContent==='Lamp timer running.');
  await Promise.all([select(alice,timerLamp),select(bob,timerLamp)]);
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>{
    const displayed=Number(document.querySelector('#revision').textContent.split(' ')[1]);
    return displayed>=revision&&document.querySelector('#edit-lamp-on').disabled&&!document.querySelector('#edit-lamp-off').disabled;
  },runningTimerState.revision)));
  const [aliceRunning,bobRunning]=await Promise.all([state('alice'),state('bob')]);
  for(const snapshot of [aliceRunning,bobRunning]){
    assert.equal(snapshot.objects.find(object=>object.id===lamp.id)?.on,true,'both player credentials read the activated shared lamp');
    assert.equal(snapshot.objects.find(object=>object.id===timerButton.id)?.lastRun?.status,'running');
  }

  const completedTimerState=await waitForState(snapshot=>{
    const button=snapshot.objects.find(object=>object.id===timerButton.id);
    const object=snapshot.objects.find(item=>item.id===lamp.id);
    return button?.lastRun?.status==='completed'&&object?.on===false;
  },'the 10-second button timer to turn off the shared lamp',15000);
  assert.equal(completedTimerState.objects.find(object=>object.id===timerButton.id)?.lastRun?.reason,'duration_elapsed');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,completedTimerState.revision)));
  await Promise.all([select(alice,completedTimerState.objects.find(object=>object.id===lamp.id)),select(bob,completedTimerState.objects.find(object=>object.id===lamp.id))]);
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>{
    const displayed=Number(document.querySelector('#revision').textContent.split(' ')[1]);
    return displayed>=revision&&!document.querySelector('#edit-lamp-on').disabled&&document.querySelector('#edit-lamp-off').disabled;
  },completedTimerState.revision)));
  await select(bob,completedTimerState.objects.find(object=>object.id===timerButton.id));
  await bob.page.waitForFunction(()=>document.querySelector('#edit-button-rule-status').textContent==='Last lamp timer completed.');
  const [aliceCompleted,bobCompleted]=await Promise.all([state('alice'),state('bob')]);
  for(const snapshot of [aliceCompleted,bobCompleted]){
    assert.equal(snapshot.objects.find(object=>object.id===lamp.id)?.on,false,'both player credentials read the timed-off shared lamp');
    assert.equal(snapshot.objects.find(object=>object.id===timerButton.id)?.lastRun?.status,'completed');
  }

  alice.graphics.phase('personal blueprint linked copies, rotation, and restart');

  const sourceButton = completedTimerState.objects.find(object => object.id === timerButton.id);
  const sourceLamp = completedTimerState.objects.find(object => object.id === lamp.id);
  assert.deepEqual(sourceButton.rule, { lampId: sourceLamp.id, durationSeconds: 10, enabled: true });
  const blueprintPanel = alice.page.locator('#personal-blueprints');
  if (!await blueprintPanel.evaluate(panel => panel.open)) await alice.page.locator('#personal-blueprints > summary').click();
  await select(alice, sourceButton);
  await addGroupSelection(alice, sourceLamp);
  await alice.page.waitForFunction(() => !document.querySelector('#personal-blueprint-save').disabled);
  await alice.page.locator('#personal-blueprint-save').click();
  await alice.page.waitForFunction(() => document.querySelector('#personal-blueprint-message').textContent.includes('Blueprint saved privately on the server.'));
  const savedBlueprintsResponse = await blueprintRead('alice');
  assert.equal(savedBlueprintsResponse.status, 200);
  const savedBlueprints = await savedBlueprintsResponse.json();
  assert.equal(savedBlueprints.blueprints.length, 1);
  const savedBlueprint = savedBlueprints.blueprints[0];
  const blueprintVersionOneMembers = structuredClone(savedBlueprint.members);
  const personalBlueprintId = savedBlueprint.id;
  assert.equal(savedBlueprint.ownerId, 'alice');
  assert.equal(savedBlueprint.version, 1);
  const sourceButtonMember = savedBlueprint.members.find(member => member.objectType === 'button');
  const sourceLampMember = savedBlueprint.members.find(member => member.objectType === 'lamp');
  assert.ok(sourceButtonMember && sourceLampMember);
  assert.deepEqual(sourceButtonMember.link, { kind: 'button_lamp_rule', targetLocalId: sourceLampMember.localId, durationSeconds: 10, enabled: true });
  const initialVersionResponse = await blueprintRead('alice', personalBlueprintId);
  assert.equal(initialVersionResponse.status, 200);
  const initialVersions = await initialVersionResponse.json();
  assert.equal(initialVersions.currentVersion, 1);
  assert.deepEqual(initialVersions.versions.find(version => version.version === 1).verificationEvidence, []);

  const bobBlueprintList = await blueprintRead('bob');
  assert.equal(bobBlueprintList.status, 200);
  assert.deepEqual((await bobBlueprintList.json()).blueprints, []);
  assert.equal((await blueprintRead('bob', personalBlueprintId)).status, 404);
  const bobBlueprintPanel = bob.page.locator('#personal-blueprints');
  if (!await bobBlueprintPanel.evaluate(panel => panel.open)) await bob.page.locator('#personal-blueprints > summary').click();
  await bob.page.locator('#personal-blueprint-refresh').click();
  await bob.page.waitForFunction(() => document.querySelector('#personal-blueprint-count').textContent === '0 saved');

  const blueprintPlacements = [];
  async function placeBlueprintCopy(rotation, anchorX, anchorZ) {
    const anchorY = 1;
    await alice.page.locator('#personal-blueprint-version-select').selectOption('1');
    await alice.page.locator('#personal-blueprint-anchor-x').fill(String(anchorX));
    await alice.page.locator('#personal-blueprint-anchor-y').fill(String(anchorY));
    await alice.page.locator('#personal-blueprint-anchor-z').fill(String(anchorZ));
    await alice.page.locator('#personal-blueprint-rotation').selectOption(String(rotation));
    const beforePlacement = await state();
    await alice.page.locator('#personal-blueprint-preview').click();
    await alice.page.waitForFunction(() => document.querySelector('#personal-blueprint-message').textContent.includes('local preview only'));
    const previewPlacement = await state();
    assert.equal(previewPlacement.revision, beforePlacement.revision, 'blueprint preview does not change the shared revision');
    assert.deepEqual(previewPlacement.objects, beforePlacement.objects, 'blueprint preview does not create shared objects');
    await alice.page.locator('#personal-blueprint-apply').click();
    await alice.page.waitForFunction(() => document.querySelector('#personal-blueprint-message').textContent.includes('complete group placement is confirmed'));
    const placedState = await waitForState(snapshot => snapshot.revision > beforePlacement.revision && snapshot.objects.length === beforePlacement.objects.length + 2, 'the explicit blueprint Apply to add one complete group');
    assert.equal(placedState.revision, beforePlacement.revision + 1, 'one atomic group Apply advances one world revision');
    const created = placedState.objects.filter(object => !beforePlacement.objects.some(previous => previous.id === object.id));
    assert.equal(created.length, 2);
    const button = created.find(object => object.type === 'button');
    const targetLamp = created.find(object => object.type === 'lamp');
    assert.ok(button && targetLamp);
    const alicePosition = placedState.players.find(player => player.id === 'alice').position;
    for (const object of created) assert.ok(Math.hypot(alicePosition.x - object.position.x, alicePosition.y - object.position.y, alicePosition.z - object.position.z) <= 3 + 1e-7,
      'Alice is within the server interaction range of each copied object');
    assert.notEqual(button.id, sourceButton.id);
    assert.notEqual(targetLamp.id, sourceLamp.id);
    assert.notEqual(button.id, targetLamp.id);
    assert.equal(button.ownerId, 'alice');
    assert.equal(targetLamp.ownerId, 'alice');
    assert.equal(button.targetId, null);
    assert.deepEqual(button.rule, { lampId: targetLamp.id, durationSeconds: 10, enabled: true });
    assert.deepEqual(button.position, { x: anchorX, y: anchorY, z: anchorZ });
    const sourceDx = sourceLamp.position.x - sourceButton.position.x;
    const sourceDz = sourceLamp.position.z - sourceButton.position.z;
    const expectedOffset = rotation === 0 ? { x: sourceDx, z: sourceDz } : { x: -sourceDz, z: sourceDx };
    assert.deepEqual(targetLamp.position, {
      x: anchorX + expectedOffset.x,
      y: anchorY + sourceLamp.position.y - sourceButton.position.y,
      z: anchorZ + expectedOffset.z,
    }, 'placement preserves the internal link and applies the selected rotation');
    await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, placedState.revision)));
    const bobPlacement = await state('bob');
    for (const object of created) assert.deepEqual(bobPlacement.objects.find(item => item.id === object.id), object, 'Bob sees the same applied group objects');
    const versionResponse = await blueprintRead('alice', personalBlueprintId);
    assert.equal(versionResponse.status, 200);
    const versionRecord = await versionResponse.json();
    const versionOne = versionRecord.versions.find(version => version.version === 1);
    assert.equal(versionRecord.currentVersion, 1);
    assert.equal(versionOne.verificationEvidence.length, blueprintPlacements.length + 1);
    const evidence = versionOne.verificationEvidence.at(-1);
    assert.equal(evidence.revision, placedState.revision);
    assert.deepEqual([...evidence.objectIds].sort(), created.map(object => object.id).sort());
    const placement = { rotation, anchorX, revision: placedState.revision, objectIds: evidence.objectIds, button, lamp: targetLamp };
    blueprintPlacements.push(placement);
    return placement;
  }

  const zeroDegreeCopy = await placeBlueprintCopy(0, 0, 0);
  let blueprintCopySnapshot;
  let blueprintEvidenceVersionOne;
  const ninetyDegreeCopy = await placeBlueprintCopy(90, 0, -1);
  const blueprintEvidenceResponse = await blueprintRead('alice', personalBlueprintId);
  assert.equal(blueprintEvidenceResponse.status, 200);
  blueprintEvidenceVersionOne = structuredClone((await blueprintEvidenceResponse.json()).versions.find(version => version.version === 1).verificationEvidence);
  assert.equal(blueprintEvidenceVersionOne.length, 2);
  const blueprintCopies = [zeroDegreeCopy, ninetyDegreeCopy];
  const blueprintCopyIds = blueprintCopies.flatMap(copy => [copy.button.id, copy.lamp.id]);
  assert.equal(new Set(blueprintCopyIds).size, 4, 'each placement has independent object IDs');
  for (const copy of blueprintCopies) {
    await select(alice, copy.lamp);
    await alice.page.waitForFunction(() => !document.querySelector('#edit-lamp-off').disabled);
    await alice.page.locator('#edit-lamp-off').click();
    const lampOff = await waitForState(snapshot => snapshot.objects.find(object => object.id === copy.lamp.id)?.on === false, 'a copied lamp to be switched off before its button test');
    await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, lampOff.revision)));
  }
  assert.equal((await state()).objects.find(object => object.id === sourceLamp.id)?.on, false);

  async function useBlueprintCopy(copy, otherCopy, label) {
    const beforeUse = await state();
    const button = beforeUse.objects.find(object => object.id === copy.button.id);
    const lamp = beforeUse.objects.find(object => object.id === copy.lamp.id);
    const player = beforeUse.players.find(item => item.id === 'alice');
    assert.ok(button && lamp && player);
    assert.equal(button.ownerId, 'alice');
    assert.deepEqual(button.rule, { lampId: lamp.id, durationSeconds: 10, enabled: true });
    assert.equal(lamp.on, false, label + ' copied lamp starts off');
    assert.ok(Math.hypot(player.position.x - button.position.x, player.position.y - button.position.y, player.position.z - button.position.z) <= 3 + 1e-7,
      'Alice is within server use range of the exact copied button');
    // Exact-ID use exercises server permission and range checks without another canvas hit test.
    const acceptedUse = await worldCommand('alice', {
      type: 'use', id: button.id, expectedVersion: button.version, expectedTargetVersion: lamp.version,
    });
    assert.equal(acceptedUse.button.id, button.id);
    assert.equal(acceptedUse.object.id, lamp.id);
    assert.equal(acceptedUse.object.on, true);
    assert.equal(acceptedUse.run.status, 'running');
    assert.equal(acceptedUse.run.lampId, lamp.id);
    const running = await waitForState(snapshot => snapshot.objects.find(object => object.id === copy.button.id)?.lastRun?.id === acceptedUse.run.id &&
      snapshot.objects.find(object => object.id === copy.button.id)?.lastRun?.status === 'running' &&
      snapshot.objects.find(object => object.id === copy.lamp.id)?.on === true, label + ' button to turn on its linked lamp');
    assert.equal(running.objects.find(object => object.id === otherCopy.lamp.id)?.on, false, label + ' button leaves the other copy off');
    assert.equal(running.objects.find(object => object.id === sourceLamp.id)?.on, false, label + ' button leaves the source lamp off');
    await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, running.revision)));
    const bobRunning = await state('bob');
    assert.equal(bobRunning.objects.find(object => object.id === copy.lamp.id)?.on, true, 'Bob sees the activated ' + label + ' copy');
    assert.equal(bobRunning.objects.find(object => object.id === otherCopy.lamp.id)?.on, false, 'Bob sees the other copy remain off');
    const completed = await waitForState(snapshot => snapshot.objects.find(object => object.id === copy.button.id)?.lastRun?.status === 'completed' &&
      snapshot.objects.find(object => object.id === copy.lamp.id)?.on === false, label + ' copy timer to complete', 15000);
    assert.equal(completed.objects.find(object => object.id === copy.button.id)?.lastRun?.reason, 'duration_elapsed');
    assert.equal(completed.objects.find(object => object.id === otherCopy.lamp.id)?.on, false);
    assert.equal(completed.objects.find(object => object.id === sourceLamp.id)?.on, false);
    await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, completed.revision)));
    const bobCompleted = await state('bob');
    assert.equal(bobCompleted.objects.find(object => object.id === copy.lamp.id)?.on, false, 'Bob sees the copied timer finish');
  }
  await useBlueprintCopy(zeroDegreeCopy, ninetyDegreeCopy, '0 degree');
  await useBlueprintCopy(ninetyDegreeCopy, zeroDegreeCopy, '90 degree');
  const completedBlueprintCopies = await state();
  blueprintCopySnapshot = blueprintCopyIds.map(id => {
    const object = completedBlueprintCopies.objects.find(item => item.id === id);
    assert.ok(object);
    return structuredClone(object);
  });
  const updatedSourceButton = timerButtonState.objects.find(object => object.id === timerButton.id);
  await select(alice, updatedSourceButton);
  await alice.page.locator('#edit-button-rule-lamp').selectOption(lamp.id);
  await alice.page.locator('#edit-button-rule-duration').fill('20');
  const beforeBlueprintVersionTwoRule = await state();
  await alice.page.locator('#edit-button-rule-preview').click();
  await alice.page.waitForFunction(() => document.querySelector('#edit-button-rule-preview-status').textContent.includes('Local preview only'));
  const afterBlueprintVersionTwoRulePreview = await state();
  assert.equal(afterBlueprintVersionTwoRulePreview.revision, beforeBlueprintVersionTwoRule.revision, 'the version 2 source-rule preview is local');
  assert.deepEqual(afterBlueprintVersionTwoRulePreview.objects, beforeBlueprintVersionTwoRule.objects, 'the version 2 source-rule preview does not mutate the world');
  await alice.page.locator('#edit-button-rule-apply').click();
  await alice.page.waitForFunction(() => document.querySelector('#edit-button-rule-preview-status').textContent === 'Lamp timer rule saved.');
  timerButtonState = await waitForState(snapshot => snapshot.objects.find(object => object.id === timerButton.id)?.rule?.durationSeconds === 20,
    'the source lamp rule to change for blueprint version 2');
  timerButton = timerButtonState.objects.find(object => object.id === timerButton.id);
  await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, timerButtonState.revision)));
  await addGroupSelection(alice, timerButtonState.objects.find(object => object.id === lamp.id));
  await alice.page.waitForFunction(() => !document.querySelector('#personal-blueprint-save').disabled);
  await alice.page.locator('#personal-blueprint-save').click();
  await alice.page.waitForFunction(() => document.querySelector('#personal-blueprint-message').textContent.includes('New blueprint version saved privately on the server.'));
  const savedVersionTwoResponse = await blueprintRead('alice', personalBlueprintId);
  assert.equal(savedVersionTwoResponse.status, 200);
  const savedVersionTwo = await savedVersionTwoResponse.json();
  assert.equal(savedVersionTwo.currentVersion, 2);
  const savedVersionOne = savedVersionTwo.versions.find(version => version.version === 1);
  const savedVersionTwoRecord = savedVersionTwo.versions.find(version => version.version === 2);
  assert.deepEqual(savedVersionOne.members, blueprintVersionOneMembers, 'saving version 2 leaves the immutable version 1 design unchanged');
  assert.deepEqual(savedVersionOne.verificationEvidence, blueprintEvidenceVersionOne);
  assert.equal(savedVersionTwoRecord.members.find(member => member.objectType === 'button').link.durationSeconds, 20);
  assert.deepEqual(savedVersionTwoRecord.verificationEvidence, []);
  const afterVersionTwoState = await state();
  assert.deepEqual(blueprintCopyIds.map(id => afterVersionTwoState.objects.find(object => object.id === id)), blueprintCopySnapshot,
    'saving version 2 leaves the existing version 1 copies unchanged');
  await select(alice,completedTimerState.objects.find(object=>object.id===timerButton.id));
  await alice.page.locator('#remove').click();
  await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('removed'));
  const afterTimerButtonRemoval=await waitForState(snapshot=>!snapshot.objects.some(object=>object.id===timerButton.id),'the smoke button to be removed');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,afterTimerButtonRemoval.revision)));
  assert.equal(afterTimerButtonRemoval.objects.some(object=>object.id===timerButton.id),false);
  await select(alice,afterTimerButtonRemoval.objects.find(object=>object.id===lamp.id));
  await alice.page.locator('#edit-use-policy').selectOption(originalLampUsePolicy);
  await alice.page.locator('#edit-interaction-apply').click();
  await alice.page.waitForFunction(()=>document.querySelector('#edit-message').textContent.includes('Changes saved on the server.'));
  lampState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===lamp.id)?.usePolicy===originalLampUsePolicy,'the original lamp access policy to be restored');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,lampState.revision)));
  assert.equal(await alice.page.locator('#edit-lamp-on').isDisabled(),false,'the selected lamp action remains available after access is restored');
  await alice.page.locator('#edit-lamp-on').click();
  await alice.page.waitForFunction(()=>document.querySelector('#world-message').textContent.includes('Interactive action applied.'));
  lampState=await waitForState(snapshot=>snapshot.objects.find(object=>object.id===lamp.id)?.on===true,'lamp on state to be restored for the existing restart gate');
  await Promise.all(clients.map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,lampState.revision)));

  alice.graphics.phase('collision and jump onto a walkable top');
  await focus(alice);
  await alice.page.keyboard.down('d');
  let reachedWall;
  try {
    reachedWall = await waitForState(snapshot => atSolidWallFace(snapshot.players.find(player => player.id === 'alice')?.position.x), 'Alice to reach the solid face at normal walking speed');
  } finally {
    await alice.page.keyboard.up('d');
  }
  const blocked = await worldCommand('alice', { type: 'move', position: { x: 30, y: 999, z: 0 } });
  assert.ok(atSolidWallFace(blocked.position.x), 'the server keeps Alice on the solid side');
  assert.equal(blocked.position.y, 0, 'client coordinates cannot grant unsupported height');
  await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, blocked.revision);
  await alice.page.waitForFunction(() => document.querySelector('#coordinates').textContent.includes('X 14.7'));
  // Movement is time-capped; retry until the server accepts the exact jump setup position.
  let backoff;
  for (let attempt = 0; attempt < 20; attempt++) {
    backoff = await worldCommand('alice', { type: 'move', position: { x: 14.4, y: 0, z: 0 } });
    if (backoff.position.x === 14.4) break;
    if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(backoff.position.x, 14.4, 'the jump setup places Alice close to the platform without frame-rate-dependent keyboard overshoot');
  assert.equal(backoff.position.y, 0);
  await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, backoff.revision)));
  let lastBackoffPosition = '', stableBackoffSamples = 0;
  const jumpStart = await waitForState(snapshot => {
    const player = snapshot.players.find(player => player.id === 'alice');
    if (!player || player.position.x !== 14.4 || player.position.y !== 0 || player.velocityY !== 0) {
      stableBackoffSamples = 0;
      lastBackoffPosition = '';
      return false;
    }
    const current = JSON.stringify({ position: player.position, velocityY: player.velocityY });
    stableBackoffSamples = current === lastBackoffPosition ? stableBackoffSamples + 1 : 0;
    lastBackoffPosition = current;
    return stableBackoffSamples >= 5;
  }, 'Alice server position to settle at the grounded jump start');
  await alice.page.waitForFunction(expected => {
    const [xPart, yPart] = document.querySelector('#coordinates')?.textContent.split(' · ') ?? [];
    return Number(xPart?.slice(2)) === Number(expected.x.toFixed(1)) && Number(yPart?.slice(2)) === 0;
  }, jumpStart.players.find(player => player.id === 'alice').position, { polling: 'raf', timeout: 10000 });
  await focus(alice);
  const { trace: jumpTrace, attemptId } = await installJumpTrace(alice, jumpStart.revision);
  await alice.page.keyboard.up('d');
  await alice.page.keyboard.down('d');
  await alice.page.keyboard.down('Space');
  await startJumpTraceWindow(alice, jumpTrace);
  let gateAt, gateResult = 'timeout', keyupFailed = false;
  try {
    await alice.page.waitForFunction(waitForJumpGate, attemptId, { polling: 'raf', timeout: 5000 });
    jumpTrace.jumpGateObservedAt = Date.now();
    gateResult = 'airborne';
  } catch {
    gateResult = 'timeout';
  } finally {
    jumpTrace.keyupStartedAt = Date.now();
    const keyupResults = await Promise.allSettled([
      alice.page.keyboard.up('Space'),
      alice.page.keyboard.up('d'),
    ]);
    jumpTrace.keyupCompletedAt = Date.now();
    keyupFailed = keyupResults.some(result => result.status === 'rejected');
    gateAt = await alice.page.evaluate(() => {
      const at = window.__TUS_SMOKE_JUMP_TRACE_STATE?.gateAt;
      return Number.isSafeInteger(at) ? at : Date.now();
    }).catch(() => Date.now());
    await stopJumpTraceWindow(alice, jumpTrace, gateAt);
  }
  if (gateResult === 'timeout') {
    const trace = await reportJumpTrace(alice, jumpTrace, gateResult, gateAt, jumpStart, 'not-reached');
    await alice.page.evaluate(() => { delete window.__TUS_SMOKE_JUMP_TRACE; delete window.__TUS_SMOKE_JUMP_TRACE_STATE; }).catch(() => {});
    assert.equal(trace.spaceKeydown, true, 'Space keydown trace is missing');
    assert.equal(trace.jumpRequested, true, 'local jumpRequested trace is missing');
    assert.equal(typeof trace.firstMoveJump, 'boolean', 'first move.jump trace is missing');
    throw new Error('Shared-world jump did not reach airborne acceptance within the existing 5000ms timeout.');
  }
  let landed, landingResult = 'failed';
  try {
    await alice.page.waitForFunction(() => {
      const yPart = document.querySelector('#coordinates')?.textContent.split(' · ')[1];
      return Number(yPart?.slice(2)) > 0;
    }, undefined, { polling: 'raf', timeout: 5000 });
    landed = await waitForState(snapshot => snapshot.players.find(player => player.id === 'alice')?.position.y === 2, 'Alice to land on the supported object top');
    landingResult = 'landed';
  } finally {
    await reportJumpTrace(alice, jumpTrace, gateResult, gateAt, jumpStart, landingResult);
    await alice.page.evaluate(() => {
      delete window.__TUS_SMOKE_JUMP_TRACE;
      delete window.__TUS_SMOKE_JUMP_TRACE_STATE;
    }).catch(() => {});
  }
  assert.equal(keyupFailed, false, 'jump input key release failed');
  const bobUiRevision = await bob.page.waitForFunction(revision => {
    const observed = Number(document.querySelector('#revision').textContent.split(' ')[1]);
    return Number.isSafeInteger(observed) && observed >= revision ? observed : false;
  }, landed.revision).then(handle => handle.jsonValue());
  const bobState = await state('bob');
  const bobAliceY = bobState.players?.find(player => player.id === 'alice')?.position?.y;
  console.log('TUS_BOB_LANDING_TRACE ' + JSON.stringify({
    landedRevision: landed.revision,
    serverRevision: Number.isSafeInteger(bobState.revision) ? bobState.revision : null,
    bobUiRevision,
    aliceY: Number.isFinite(bobAliceY) ? bobAliceY : null,
  }));
  assert.equal(bobAliceY, 2, 'the second client observes the accepted height');
  const reportLateHudSnapshot = async gate => {
    try {
      const hud = await bestEffortPageEvaluate(alice.page, () => {
        const coordinates = /^X (-?\d+(?:\.\d+)?) · Y (-?\d+(?:\.\d+)?) · Z (-?\d+(?:\.\d+)?)$/.exec(document.querySelector('#coordinates')?.textContent || '');
        const revision = /^REV (\d+)$/.exec(document.querySelector('#revision')?.textContent || '');
        return { at: Date.now(), y: coordinates ? Number(coordinates[2]) : null,
          uiRevision: revision && Number.isSafeInteger(Number(revision[1])) ? Number(revision[1]) : null };
      });
      let server = null;
      try { server = await jumpTraceState('alice'); } catch {}
      const hudObserved = Boolean(hud && Number.isSafeInteger(hud.at) && Number.isFinite(hud.y) && Number.isSafeInteger(hud.uiRevision));
      const serverObserved = server?.valid === true;
      console.log('TUS_LATE_HUD_SNAPSHOT ' + JSON.stringify({
        gate,
        hudStatus: hudObserved ? 'observed' : 'UNKNOWN',
        hudAt: hudObserved ? hud.at : null,
        domY: hudObserved ? hud.y : null,
        uiRevision: hudObserved ? hud.uiRevision : null,
        serverStatus: serverObserved ? 'observed' : 'UNKNOWN',
        serverAt: serverObserved ? server.at : null,
        serverY: serverObserved ? server.position.y : null,
        serverRevision: serverObserved ? server.revision : null,
      }));
    } catch {
      try {
        console.log('TUS_LATE_HUD_SNAPSHOT ' + JSON.stringify({ gate, hudStatus: 'UNKNOWN', hudAt: null, domY: null, uiRevision: null,
          serverStatus: 'UNKNOWN', serverAt: null, serverY: null, serverRevision: null }));
      } catch {}
    }
  };
  try {
    await alice.page.waitForFunction(() => document.querySelector('#coordinates').textContent.includes('Y 2.0'), undefined, { timeout: 5000 });
  } catch (error) {
    await reportLateHudSnapshot('failed');
    throw error;
  }
  await reportLateHudSnapshot('passed');
  // Drag stays local until Apply; the second client must never see the preview.
  await focus(alice);
  await alice.page.keyboard.down('a');
  await waitForState(snapshot => {
    const player = snapshot.players.find(item => item.id === 'alice');
    return player?.position.y === 0 && player.position.x < 14;
  }, 'Alice to leave the platform before moving it');
  await alice.page.keyboard.up('a');
  // Renderer movement sync runs every 250 ms; wait across two ticks after keyup.
  let lastStoppedSnapshot = '', stableSamples = 0;
  const beforePreview = await waitForState(snapshot => {
    const current = `${snapshot.revision}:${JSON.stringify(snapshot.players)}`;
    stableSamples = current === lastStoppedSnapshot ? stableSamples + 1 : 0;
    lastStoppedSnapshot = current;
    return stableSamples >= 5;
  }, 'Alice movement to settle before the local preview');
  await select(alice, built);
  await alice.page.locator('#move-grid-step').fill('0.5');
  await alice.page.locator('#move-plane').selectOption('x');
  const firstDrag = await dragObjectTo(alice.page, built, { x: 20.2, y: 1, z: 0 }, true);
  assert.equal(firstDrag.startTarget.canvasTarget, true, 'drag begins on a world object in the canvas');
  assert.equal(firstDrag.endTarget.canvasTarget, false, 'drag continues to a target covered by the UI');
  await waitForMovePreview(alice.page, firstDrag);
  assert.deepEqual(await alice.page.locator('#edit-position-x').inputValue().then(async x => ({ x: Number(x), y: Number(await alice.page.locator('#edit-position-y').inputValue()), z: Number(await alice.page.locator('#edit-position-z').inputValue()) })), { x: 20, y: 1, z: 0 }, 'the visible 0.5 grid snaps an X-axis drag without changing other coordinates');
  const previewState = await state();
  assert.equal(previewState.revision, beforePreview.revision,
    `pointer movement and preview do not mutate the server: ${JSON.stringify({
      before: { revision: beforePreview.revision, players: beforePreview.players.map(({ id, position, velocityY }) => ({ id, position, velocityY })) },
      after: { revision: previewState.revision, players: previewState.players.map(({ id, position, velocityY }) => ({ id, position, velocityY })) },
    })}`);
  assert.deepEqual(previewState.objects, beforePreview.objects);
  assert.equal(await bob.page.locator('#move-preview-status').isHidden(), true, 'the peer does not receive the local preview');
  await alice.page.evaluate(() => {
    window.__tusEscapeEvent = null;
    window.addEventListener('keydown', event => { if (event.code === 'Escape') window.__tusEscapeEvent = event; }, { capture: true, once: true });
  });
  await focus(alice);
  await alice.page.keyboard.press('Escape');
  try { await alice.page.waitForFunction(() => document.querySelector('#move-preview-status')?.hidden, undefined, { timeout: 5000 }); }
  catch {
    const escapeState = await alice.page.evaluate(() => ({
      event: window.__tusEscapeEvent && { code: window.__tusEscapeEvent.code, defaultPrevented: window.__tusEscapeEvent.defaultPrevented },
      hasFocus: document.hasFocus(),
      activeElement: document.activeElement?.id || document.activeElement?.tagName,
      preview: document.querySelector('#move-preview-status')?.textContent,
      previewHidden: document.querySelector('#move-preview-status')?.hidden,
    }));
    throw new Error('Escape did not cancel local preview: ' + JSON.stringify(escapeState));
  }
  assert.equal((await state()).revision, beforePreview.revision, 'Cancel discards only the local proposal');

  await alice.page.locator('#move-snap-enabled').uncheck();
  const unsnappedDrag = await dragObjectTo(alice.page, built, { x: 20.2, y: 1, z: 0 }, true);
  await waitForMovePreview(alice.page, unsnappedDrag);
  const unsnappedX = Number(await alice.page.locator('#edit-position-x').inputValue());
  assert.ok(Math.abs(unsnappedX - 20.2) < 1e-6, 'disabling snap preserves exact pointer position');
  await alice.page.locator('#move-cancel').click();
  await alice.page.waitForFunction(() => document.querySelector('#move-preview-status')?.hidden);
  assert.equal((await state()).revision, beforePreview.revision, 'Cancel button discards only the local proposal');
  await alice.page.locator('#move-snap-enabled').check();

  await alice.page.locator('#move-plane').selectOption('xz');
  const secondDrag = await dragObjectTo(alice.page, built, { x: 20, z: 10 });
  await waitForMovePreview(alice.page, secondDrag);
  assert.equal((await state()).revision, beforePreview.revision);
  await alice.page.locator('#edit-apply').click();
  await alice.page.waitForFunction(() => document.querySelector('#edit-message').textContent.includes('saved'));
  const movedState = await state();
  const movedObject = movedState.objects.find(item => item.id === built.id);
  assert.deepEqual(movedObject.position, { x: 20, y: 1, z: 10 });
  assert.equal(movedState.revision, beforePreview.revision + 1, 'Apply commits exactly one update');
  await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, movedState.revision);
  built.position = movedObject.position;

  await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, builtState.revision);
  await select(alice, built); await select(bob, built);
  assert.equal(await bob.page.locator('#edit-apply').isDisabled(), true, 'foreign object is read-only');
  assert.equal(await bob.page.locator('#remove').isDisabled(), true, 'foreign removal is disabled');
  await alice.page.locator('#edit-size-x').fill('5');
  await alice.page.locator('#edit-apply').click();
  await alice.page.waitForFunction(() => document.querySelector('#edit-message').textContent.includes('saved'));
  await bob.page.waitForFunction(() => document.querySelector('#edit-size-x').value === '5');
  assert.equal((await state('bob')).objects[0].size.x, 5);
  const denied = await fetch(url + '/command', { method: 'POST', headers: { Authorization: 'Bearer ' + tokens.bob, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'remove', id: built.id }) });
  assert.equal(denied.status, 403, 'server rejects bypassing the disabled UI');
  const beforeRestart = await state();
  assert.equal(beforeRestart.objects[0].id, built.id);
  assert.equal(beforeRestart.objects.find(object=>object.id===lamp.id).on,true,'the live lamp state remains shared before server restart');

  for (const client of clients) { client.graphics.phase('server restart'); await client.graphics.assertHealthy(); }
  await stopServer();
  for (const client of clients) await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('offline'));
  await startServer();
  for (const client of clients) await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
  const restored = await state('bob');
  assert.equal(restored.objects[0].id, built.id); assert.equal(restored.objects[0].size.x, 5);
  assert.equal(restored.objects.find(object=>object.id===lamp.id).on,true,'lamp state persists across server restart');
  assert.deepEqual(restored.players.find(player => player.id === 'alice').position, beforeRestart.players.find(player => player.id === 'alice').position, 'server restart preserves the last accepted player position');
  assert.deepEqual(restored.players.map(p => p.id).sort(), ['alice', 'bob']);
  const restoredBlueprintObjects = blueprintCopyIds.map(id => restored.objects.find(object => object.id === id));
  assert.ok(restoredBlueprintObjects.every(Boolean), 'restart restores every copied blueprint object ID');
  assert.deepEqual(restoredBlueprintObjects, blueprintCopySnapshot, 'restart preserves both copies and their internal links');
  assert.deepEqual(blueprintEvidenceVersionOne.flatMap(item => item.objectIds).sort(), blueprintCopyIds.slice().sort());
  const restoredBlueprintResponse = await blueprintRead('alice', personalBlueprintId);
  assert.equal(restoredBlueprintResponse.status, 200);
  const restoredBlueprint = await restoredBlueprintResponse.json();
  assert.equal(restoredBlueprint.currentVersion, 2);
  assert.deepEqual(restoredBlueprint.versions.find(version => version.version === 1).verificationEvidence, blueprintEvidenceVersionOne);
  assert.deepEqual(restoredBlueprint.versions.find(version => version.version === 2).verificationEvidence, []);
  await alice.page.locator('#personal-blueprint-refresh').click();
  await alice.page.waitForFunction(id => document.querySelector('#personal-blueprint-select').value === id, personalBlueprintId);
  await alice.page.waitForFunction(() => Array.from(document.querySelector('#personal-blueprint-version-select').options).some(option => option.value === '1'));
  await alice.page.locator('#personal-blueprint-version-select').selectOption('1');
  await alice.page.waitForFunction(() => document.querySelector('#personal-blueprint-verification').textContent === 'Version 1: 2 server-confirmed placements.');
  const restoredBobBlueprints = await blueprintRead('bob');
  assert.equal(restoredBobBlueprints.status, 200);
  assert.deepEqual((await restoredBobBlueprints.json()).blueprints, []);
  assert.equal((await blueprintRead('bob', personalBlueprintId)).status, 404);
  const restoredProjectResponse = await projectRead('alice', project.id);
  assert.equal(restoredProjectResponse.status, 200);
  const restoredProject = await restoredProjectResponse.json();
  assert.equal(restoredProject.revision, appliedProject.revision);
  assert.deepEqual(restoredProject.operations, appliedProject.operations, 'restart preserves the same project operation ID and object IDs');
  assert.deepEqual(restoredProject.progress, appliedProject.progress, 'restart preserves verified project progress');
  await alice.page.locator('#personal-project-refresh').click();
  await alice.page.waitForFunction(() => {
    const progress = document.querySelector('#personal-project-progress').textContent;
    return progress.includes('1/1 criteria verified') && progress.includes('phase completed');
  });
  const bobRestoredState = await state('bob');
  assert.ok(bobRestoredState.objects.some(object => object.id === projectBuilt.id), 'Bob still sees the project build after restart');
  assert.equal(Object.hasOwn(bobRestoredState, 'projects'), false, 'the shared state does not expose Alice project data');
  const restoredBobProjectsResponse = await projectRead('bob');
  assert.equal(restoredBobProjectsResponse.status, 200);
  assert.deepEqual((await restoredBobProjectsResponse.json()).projects, []);
  assert.equal((await projectRead('bob', project.id)).status, 404);
  await close(bob);
  const returning = await launch('bob', true);
  await returning.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, restored.revision);
  await returning.page.locator('#personal-project-refresh').click();
  await returning.page.waitForFunction(() => document.querySelector('#personal-project-count').textContent === '0 saved' && document.querySelector('#personal-project-detail').hidden);
  assert.equal((await projectRead('bob', project.id)).status, 404, 'the returning Bob still cannot read Alice project');
  await select(returning, restored.objects[0]);
  assert.equal(await returning.page.locator('#edit-size-x').inputValue(), '5');

  const returningCopyButton = restoredBlueprintObjects.find(object => object.type === 'button');
  await select(returning, returningCopyButton);
  assert.equal(await returning.page.locator('#remove').isDisabled(), true, 'Bob sees but cannot remove Alice blueprint objects');
  alice.graphics.phase('remove the applied blueprint copies');
  for (const id of blueprintCopyIds) {
    const cleanupSnapshot = await state();
    const currentCopy = cleanupSnapshot.objects.find(object => object.id === id);
    assert.ok(currentCopy);
    assert.equal(currentCopy.ownerId, 'alice');
    const removed = await worldCommand('alice', { type: 'remove', id });
    assert.ok(Number.isSafeInteger(removed.revision) && removed.revision > cleanupSnapshot.revision);
    const withoutCopy = await waitForState(snapshot => snapshot.revision >= removed.revision && !snapshot.objects.some(object => object.id === id),
      'an applied blueprint object to be absent at the accepted removal revision');
    await returning.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, withoutCopy.revision);
  }
  const afterBlueprintCleanup = await state('bob');
  assert.equal(afterBlueprintCleanup.objects.length, beforeRestart.objects.length - blueprintCopyIds.length,
    'blueprint cleanup restores the original count-sensitive smoke fixture');
  assert.ok(blueprintCopyIds.every(id => !afterBlueprintCleanup.objects.some(object => object.id === id)));
  alice.graphics.phase('remove linked project build');
  const projectCleanupSnapshot = await state();
  const currentProjectBuild = projectCleanupSnapshot.objects.find(object => object.id === projectBuilt.id);
  assert.ok(currentProjectBuild);
  await selectForCleanup(alice, currentProjectBuild, projectCleanupSnapshot);
  await select(returning, currentProjectBuild);
  await alice.page.locator('#remove').click();
  await alice.page.waitForFunction(() => document.querySelector('#world-message').textContent.includes('removed'));
  await returning.page.waitForFunction(() => document.querySelector('#selection-label').textContent === 'No shape selected');
  const removedProjectState = await waitForState(snapshot => !snapshot.objects.some(object => object.id === projectBuilt.id), 'the project build removal to reach shared state');
  assert.equal(removedProjectState.objects.length, 2);
  const waitingProjectResponse = await projectRead('alice', project.id);
  assert.equal(waitingProjectResponse.status, 200);
  const waitingProject = await waitingProjectResponse.json();
  assert.equal(waitingProject.revision, appliedProject.revision, 'removing a linked object does not rewrite Apply history');
  assert.deepEqual(waitingProject.operations, appliedProject.operations, 'removing a linked object preserves the original operation');
  assert.equal(waitingProject.progress.phase, 'waiting');
  assert.equal(waitingProject.progress.reason, 'required_object_missing');
  assert.equal(waitingProject.progress.criteria[0].status, 'waiting');
  assert.ok(waitingProject.progress.criteria[0].missingObjectIds.includes(projectBuilt.id));
  const projectPanel = alice.page.locator('#personal-projects');
  if (!await projectPanel.evaluate(panel => panel.open)) await alice.page.locator('#personal-projects > summary').click();
  await alice.page.locator('#personal-project-refresh').click();
  await alice.page.waitForFunction(() => {
    const progress = document.querySelector('#personal-project-progress').textContent;
    return progress.includes('0/1 criteria verified') && progress.includes('phase waiting') &&
      document.querySelector('#personal-project-waiting').textContent.includes('required object from a linked group is missing');
  });
  assert.equal((await state('bob')).objects.length, 2);

  alice.graphics.phase('manual removal');
  const buildCleanupSnapshot = await state();
  const currentBuilt = buildCleanupSnapshot.objects.find(object => object.id === built.id);
  assert.ok(currentBuilt);
  await selectForCleanup(alice, currentBuilt, buildCleanupSnapshot);
  await alice.page.locator('#remove').click();
  await alice.page.waitForFunction(() => document.querySelector('#world-message').textContent.includes('removed'));
  await returning.page.waitForFunction(() => document.querySelector('#selection-label').textContent === 'No shape selected');
  const removedBuildState = await waitForState(snapshot => !snapshot.objects.some(object => object.id === built.id), 'the ordinary build removal to reach shared state');
  assert.equal(removedBuildState.objects.length, 1);
  const lampCleanupSnapshot = await state();
  const currentLamp = lampCleanupSnapshot.objects.find(object => object.id === lamp.id);
  assert.ok(currentLamp);
  await selectForCleanup(alice, currentLamp, lampCleanupSnapshot);
  await alice.page.locator('#remove').click();
  const removedLamp=await waitForState(snapshot=>snapshot.objects.length===0,'the lamp removal to reach shared state');
  await Promise.all([alice,returning].map(client=>client.page.waitForFunction(revision=>Number(document.querySelector('#revision').textContent.split(' ')[1])>=revision,removedLamp.revision)));
  assert.equal((await state('bob')).objects.length,0,'the removed lamp is absent from the shared world');
  for (const id of ['alice', 'bob']) {
    const settings = JSON.parse(await readFile(path.join(dir, id, 'settings.json'), 'utf8'));
    assert.equal(Object.hasOwn(settings, 'token'), false);
  }

  alice.graphics.phase('shared island boundary');
  await focus(alice);
  await alice.page.keyboard.down('d');
  let atEdge;
  try {
    atEdge = await waitForState(snapshot => snapshot.players.find(player => player.id === 'alice')?.position.x >= 23.68 - 1e-6, 'Alice to reach the island edge at normal walking speed');
  } finally {
    await alice.page.keyboard.up('d');
  }
  const edgePosition = atEdge.players.find(player => player.id === 'alice').position;
  assert.ok(edgePosition.x >= 23.68 - 1e-6 && edgePosition.x <= 23.68 + 1e-6, JSON.stringify(edgePosition));
  await returning.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, atEdge.revision);
  const outwardMove = await worldCommand('alice', { type: 'move', position: { x: 1000, y: 999, z: 0 } });
  assert.deepEqual(outwardMove.position, edgePosition, 'an agent target beyond the island cannot move Alice past its edge');
  await Promise.all([alice.page, returning.page].map(page => page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, outwardMove.revision)));
  const [aliceEdge, bobEdge] = await Promise.all([state('alice'), state('bob')]);
  assert.deepEqual(aliceEdge.players.find(player => player.id === 'alice').position, outwardMove.position);
  assert.deepEqual(bobEdge.players.find(player => player.id === 'alice').position, outwardMove.position);

  const beforeDisconnect = await state('alice');
  const savedBobPosition = structuredClone(beforeDisconnect.players.find(player => player.id === 'bob').position);
  assert.ok(beforeDisconnect.onlinePlayerIds.includes('bob'), 'Bob is present before disconnect');
  const closedClientIndex = clients.indexOf(returning);
  await close(returning);
  clients.splice(closedClientIndex, 1);
  const offlineBob = await waitForState(snapshot => Array.isArray(snapshot.onlinePlayerIds) && !snapshot.onlinePlayerIds.includes('bob'), 'Bob to disappear after disconnect', 15000);
  assert.ok(offlineBob.players.some(player => player.id === 'bob'), 'offline player data remains saved');
  assert.deepEqual(offlineBob.players.find(player => player.id === 'bob').position, savedBobPosition, 'disconnect preserves Bob’s last position');
  const reconnectedBob = await launch('bob', true);
  await waitForState(snapshot => snapshot.onlinePlayerIds.includes('bob'), 'Bob to reconnect');
  assert.deepEqual((await state('alice')).players.find(player => player.id === 'bob').position, savedBobPosition, 'reconnect restores Bob at his saved position');
  await reconnectedBob.graphics.assertHealthy();

  await Promise.all(clients.map(close));
  clients.length = 0;
  await stopServer();
  port = 0;
  await demonstrateLampStep();

  console.log('Shared-world acceptance passed: two real clients, UI build/select/edit/remove, owner permissions, server and client restart, shared persistence.');
}, ...[() => Promise.allSettled(clients.map(close)).then(results => {
  const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
  if (failures.length) throw new AggregateError(failures, 'Client cleanup failed');
}), () => stopServer(), () => rm(dir, { recursive: true, force: true })]);
