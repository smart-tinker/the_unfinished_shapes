import { _electron as electron } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { observeGraphics, closeSmokeApp, withSmokeCleanup } from './graphics-smoke.mjs';

import { stopServerProcess } from './server-smoke-process.mjs';
import { selectObject } from './ui-acceptance.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'tus-shared-'));
const tokens = { alice: randomBytes(24).toString('hex'), bob: randomBytes(24).toString('hex') };
const users = Object.fromEntries(Object.entries(tokens).map(([id, token]) => [token, { id, role: 'builder' }]));
const dataPath = path.join(dir, 'world.json');
const clients = [];
let server, port, url;
async function startServer() {
  server = spawn(process.execPath, ['src/server.mjs'], { env: { ...process.env, WORLD_DATA_PATH: dataPath, WORLD_USERS_JSON: JSON.stringify(users), WORLD_PORT: String(port || 0) }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Shared server did not start')), 15000);
    let output = '';
    server.once('error', error => { clearTimeout(timeout); reject(error); });
    server.once('exit', code => { clearTimeout(timeout); reject(new Error('Shared server exited: ' + code)); });
    server.stdout.on('data', chunk => {
      output = (output + chunk).slice(-4096);
      const match = output.match(/World server listening on 127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timeout); port = Number(match[1]); url = 'http://127.0.0.1:' + port; resolve(); }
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
async function waitForState(predicate, description) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const snapshot = await state();
    if (predicate(snapshot)) return snapshot;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + description);
}
async function worldTrace(client, mode, phase, startedAt) {
  const result = await client.app.evaluate(async (_electron, { mode, phase, startedAt }) => {
    const name = '__tusSmokeWorldTrace';
    if (phase === 'start') {
      if (Object.hasOwn(globalThis, name)) return { available: false, reason: 'already-installed' };
      const originalFetch = globalThis.fetch;
      if (typeof originalFetch !== 'function') return { available: false, reason: 'fetch-unavailable' };
      if (!Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.writable) return { available: false, reason: 'fetch-not-writable' };
      const trace = { mode, startedAt, originalFetch, enabled: true, sequence: 0, dropped: 0, events: [] };
      globalThis[name] = trace;
      globalThis.fetch = async (...args) => {
        const [input, init] = args;
        let event = null;
        if (trace.enabled) {
          try {
            const rawUrl = typeof input === 'string' ? input : input?.url;
            const route = new URL(rawUrl).pathname;
            const method = String(init?.method || input?.method || 'GET').toUpperCase();
            if (mode === 'alice-move' && route === '/command' && method === 'POST') {
              const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
              const position = body?.type === 'move' ? body.position : null;
              if (position && ['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]))) {
                event = { sequence: ++trace.sequence, requestMs: Date.now() - startedAt, position: { x: position.x, y: position.y, z: position.z } };
              }
            } else if (mode === 'bob-state' && route === '/state' && method === 'GET') {
              event = { sequence: ++trace.sequence, requestMs: Date.now() - startedAt, request: 'state' };
            }
            if (event) {
              trace.events.push(event);
              if (trace.events.length > 64) { trace.events.shift(); trace.dropped++; }
            }
          } catch {}
        }
        let response;
        try { response = await Reflect.apply(originalFetch, globalThis, args); }
        catch (error) {
          if (event) { event.responseMs = Date.now() - startedAt; event.transport = error?.name === 'AbortError' ? 'timeout' : 'fetch-error'; event.complete = true; }
          throw error;
        }
        if (event) {
          event.responseMs = Date.now() - startedAt;
          event.status = response.status;
          event.complete = false;
          try {
            event.pending = response.clone().json().then(result => {
              if (Number.isSafeInteger(result?.revision) && result.revision >= 0) event.revision = result.revision;
              if (mode === 'bob-state') {
                const position = result?.players?.find(player => player.id === 'alice')?.position;
                if (position && ['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]))) event.alicePosition = { x: position.x, y: position.y, z: position.z };
              }
            }).catch(() => { event.responseJson = 'unavailable'; }).finally(() => { event.complete = true; });
          } catch { event.responseJson = 'unavailable'; event.complete = true; }
        }
        return response;
      };
      return globalThis.fetch === originalFetch ? { available: false, reason: 'install-failed' } : { available: true };
    }
    const trace = globalThis[name];
    if (!trace) return { available: false, reason: 'not-installed', events: [], dropped: 0 };
    if (trace.mode !== mode) return { available: false, reason: 'mode-mismatch', events: [], dropped: 0 };
    trace.enabled = false;
    const pending = trace.events.map(event => event.pending).filter(Boolean);
    let timer;
    await Promise.race([Promise.allSettled(pending), new Promise(resolve => { timer = setTimeout(resolve, 100); })]);
    clearTimeout(timer);
    globalThis.fetch = trace.originalFetch;
    delete globalThis[name];
    return { available: true, dropped: trace.dropped, events: trace.events.map(({ pending, ...event }) => event) };
  }, { mode, phase, startedAt });
  return result;
}
async function keyTrace(page, phase, startedAt) {
  return page.evaluate(({ phase, startedAt }) => {
    const name = '__tusSmokeManualKeyTrace';
    if (phase === 'start') {
      if (Object.hasOwn(window, name)) return { available: false, reason: 'already-installed' };
      const coordinates = () => {
        const match = (document.querySelector('#coordinates')?.textContent || '').match(/X ([0-9.-]+) · Z ([0-9.-]+)/);
        return match ? { x: Number(match[1]), z: Number(match[2]) } : null;
      };
      const sample = () => ({
        atMs: Date.now() - startedAt,
        focused: document.hasFocus(),
        visible: document.visibilityState === 'visible',
        typing: ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) || Boolean(document.querySelector('#settings')?.open),
        hud: coordinates(),
      });
      const hud = document.querySelector('#coordinates');
      if (!hud) return { available: false, reason: 'hud-unavailable' };
      const trace = { initial: sample(), events: [], dropped: 0, dHeld: false, hudMutationsDuringD: { count: 0, firstOffsets: [] } };
      const observer = new MutationObserver(() => {
        if (!trace.dHeld) return;
        trace.hudMutationsDuringD.count++;
        if (trace.hudMutationsDuringD.firstOffsets.length < 8) trace.hudMutationsDuringD.firstOffsets.push(Date.now() - startedAt);
      });
      observer.observe(hud, { childList: true, characterData: true, subtree: true });
      const record = (type, event) => {
        if (trace.events.length >= 24) { trace.dropped++; return; }
        trace.events.push({ type, ...sample(), ...(event ? { code: 'KeyD', dKey: event.key.toLowerCase() === 'd', trusted: event.isTrusted, repeat: Boolean(event.repeat) } : {}) });
      };
      const handlers = {
        keydown: event => { if (event.key.toLowerCase() === 'd') trace.dHeld = true; if (event.code === 'KeyD' && !event.repeat) record('keydown', event); },
        keyup: event => { if (event.key.toLowerCase() === 'd') trace.dHeld = false; if (event.code === 'KeyD') record('keyup', event); },
        focus: () => record('focus', null),
        blur: () => { trace.dHeld = false; record('blur', null); },
        visibility: () => { if (document.visibilityState !== 'visible') trace.dHeld = false; record('visibility', null); },
      };
      window.addEventListener('keydown', handlers.keydown, true);
      window.addEventListener('keyup', handlers.keyup, true);
      window.addEventListener('focus', handlers.focus, true);
      window.addEventListener('blur', handlers.blur, true);
      document.addEventListener('visibilitychange', handlers.visibility, true);
      trace.remove = () => {
        observer.disconnect();
        window.removeEventListener('keydown', handlers.keydown, true);
        window.removeEventListener('keyup', handlers.keyup, true);
        window.removeEventListener('focus', handlers.focus, true);
        window.removeEventListener('blur', handlers.blur, true);
        document.removeEventListener('visibilitychange', handlers.visibility, true);
      };
      window[name] = trace;
      return { available: true };
    }
    const trace = window[name];
    if (!trace) return { available: false, reason: 'not-installed' };
    trace.remove();
    const result = { available: true, initial: trace.initial, events: trace.events, dropped: trace.dropped, hudMutationsDuringD: trace.hudMutationsDuringD };
    delete window[name];
    return result;
  }, { phase, startedAt });
}
function movementStateSummary(snapshot) {
  const position = snapshot?.players?.find(player => player.id === 'alice')?.position;
  const cleanPosition = value => value && ['x', 'y', 'z'].every(axis => Number.isFinite(value[axis])) ? { x: value.x, y: value.y, z: value.z } : null;
  return { revision: Number.isSafeInteger(snapshot?.revision) ? snapshot.revision : null, alice: cleanPosition(position) };
}
async function hudSnapshot(client) {
  return client.page.evaluate(() => {
    const match = (document.querySelector('#coordinates')?.textContent || '').match(/X ([0-9.-]+) · Z ([0-9.-]+)/);
    const revision = Number((document.querySelector('#revision')?.textContent || '').split(' ')[1]);
    const position = match ? { x: Number(match[1]), z: Number(match[2]) } : null;
    return {
      revision: Number.isSafeInteger(revision) ? revision : null,
      position: position && Number.isFinite(position.x) && Number.isFinite(position.z) ? position : null,
    };
  });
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
  await page.waitForFunction(() => document.querySelector('#settings-message').textContent.includes('saved'));
  await page.locator('#settings-close').click();
  await page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
  assert.equal(await page.locator('#role').textContent(), 'Role: builder');
}
async function launch(id, returningProfile = false) {
  const executable = process.env.TUS_SMOKE_EXECUTABLE;
  const app = await electron.launch({ ...(executable ? { executablePath: path.resolve(executable) } : {}), args: [...(executable ? [] : ['.']), '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'], env: { ...process.env, TUS_DATA_DIR: path.join(dir, id) }, timeout: 30000 });
  const client = { id, app }; clients.push(client);
  client.page = await app.firstWindow();
  client.graphics = await observeGraphics(client.page, { label: id });
  await connect(client, returningProfile);
  return client;
}
async function select(client, object) { await selectObject(client.page, object); }
async function close(client) {
  if (!client.app) return;
  const app = client.app; client.app = null;
  await closeSmokeApp(app, client.graphics, 'shared scenario complete');
}
await withSmokeCleanup(async () => {
  await startServer();
  const alice = await launch('alice'), bob = await launch('bob');
  const ready = await waitForState(snapshot => ['alice', 'bob'].every(id => snapshot.players.some(player => player.id === id)), 'both clients to publish their initial position');
  await Promise.all(clients.map(client => client.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, ready.revision)));

  alice.graphics.phase('agent movement observed by both clients');
  const agentMove = await worldCommand('alice', { type: 'move', position: { x: 12, y: 1, z: 0 } });
  await alice.page.waitForFunction(() => document.querySelector('#coordinates').textContent === 'X 12.0 · Z 0.0');
  await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, agentMove.revision);
  const acceptedAgentPosition = await waitForState(snapshot => snapshot.players.find(player => player.id === 'alice')?.position.x === 12, 'the agent move to be visible in the shared state');

  const traceStartedAt = Date.now();
  const traceSetupResults = await Promise.allSettled([
    worldTrace(alice, 'alice-move', 'start', traceStartedAt),
    worldTrace(bob, 'bob-state', 'start', traceStartedAt),
    keyTrace(alice.page, 'start', traceStartedAt),
  ]);
  const traceValue = result => result.status === 'fulfilled' ? result.value : { available: false, reason: 'evaluation-error' };
  const [aliceTraceSetup, bobTraceSetup, keyTraceSetup] = traceSetupResults.map(traceValue);
  let manualMove, manualFailure, manualStage = 'server-position-wait', firstObservedServerMoveMsFromDDown = null;
  try {
    await alice.page.keyboard.down('d');
    const dDownAt = Date.now();
    try {
      manualMove = await waitForState(snapshot => {
        const observedX = snapshot.players.find(player => player.id === 'alice')?.position.x;
        const baselineX = acceptedAgentPosition.players.find(player => player.id === 'alice').position.x;
        if (observedX > baselineX) {
          firstObservedServerMoveMsFromDDown = Math.max(0, Date.now() - dDownAt);
          return true;
        }
        return false;
      }, 'manual movement to continue from the agent position');
    } finally {
      await alice.page.keyboard.up('d');
    }
    manualStage = 'bob-revision-wait';
    await bob.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, manualMove.revision);
    manualStage = 'complete';
  } catch (error) { manualFailure = error; }
  let bobState, stateFailure;
  try { bobState = await state('bob'); } catch (error) { stateFailure = error; }
  const hudResults = await Promise.allSettled([hudSnapshot(alice), hudSnapshot(bob)]);
  const [aliceTraceResult, bobTraceResult, keyTraceResult] = await Promise.allSettled([
    worldTrace(alice, 'alice-move', 'stop', traceStartedAt),
    worldTrace(bob, 'bob-state', 'stop', traceStartedAt),
    keyTrace(alice.page, 'stop', traceStartedAt),
  ]);
  const hudValue = result => result.status === 'fulfilled' ? result.value : null;
  const aliceTrace = traceValue(aliceTraceResult);
  const bobTrace = traceValue(bobTraceResult);
  const keys = traceValue(keyTraceResult);
  console.log('TUS_SHARED_MANUAL_MOVE_TRACE ' + JSON.stringify({
    baseline: { revision: agentMove.revision, alice: movementStateSummary(acceptedAgentPosition).alice },
    traceSetup: { alice: aliceTraceSetup, bob: bobTraceSetup, key: keyTraceSetup },
    key: keys,
    aliceMovement: aliceTrace,
    bobStatePolls: bobTrace,
    hud: { alice: hudValue(hudResults[0]), bob: hudValue(hudResults[1]) },
    server: { movementWait: movementStateSummary(manualMove), observedByBob: movementStateSummary(bobState) },
    outcome: { stage: manualStage, movementObserved: Boolean(manualMove), firstObservedServerMoveMsFromDDown, bobStateObserved: Boolean(bobState) },
  }));
  if (manualFailure) throw manualFailure;
  if (stateFailure) throw stateFailure;
  const observedMove = bobState.players.find(player => player.id === 'alice');
  assert.ok(observedMove.position.x > 12, 'the second client sees Alice beyond the agent destination');
  assert.ok(Number((await alice.page.locator('#coordinates').textContent()).match(/X ([0-9.-]+)/)?.[1]) > 12, 'the local GUI displays movement continuing from the agent destination');
  alice.graphics.phase('manual shared construction');
  await alice.page.locator('#build-x').fill('3');
  await alice.page.locator('#build-z').fill('4');
  await alice.page.locator('#build-form button').click();
  await alice.page.waitForFunction(() => document.querySelector('#world-message').textContent.includes('placed'));
  const builtState = await state(), built = builtState.objects[0];
  assert.equal(built.ownerId, 'alice');
  assert.deepEqual(built.position, { x: 3, y: 1, z: 4 });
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
  assert.equal((await state()).objects[0].id, built.id);

  for (const client of clients) { client.graphics.phase('server restart'); await client.graphics.assertHealthy(); }
  await stopServer();
  for (const client of clients) await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('offline'));
  await startServer();
  for (const client of clients) await client.page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
  const restored = await state('bob');
  assert.equal(restored.objects[0].id, built.id); assert.equal(restored.objects[0].size.x, 5);
  assert.deepEqual(restored.players.map(p => p.id).sort(), ['alice', 'bob']);
  await close(bob);
  const returning = await launch('bob', true);
  await returning.page.waitForFunction(revision => Number(document.querySelector('#revision').textContent.split(' ')[1]) >= revision, restored.revision);
  await select(returning, restored.objects[0]);
  assert.equal(await returning.page.locator('#edit-size-x').inputValue(), '5');

  alice.graphics.phase('manual removal');
  await alice.page.locator('#remove').click();
  await alice.page.waitForFunction(() => document.querySelector('#world-message').textContent.includes('removed'));
  await returning.page.waitForFunction(() => document.querySelector('#selection-label').textContent === 'No shape selected');
  assert.equal((await state('bob')).objects.length, 0);
  for (const id of ['alice', 'bob']) {
    const settings = JSON.parse(await readFile(path.join(dir, id, 'settings.json'), 'utf8'));
    assert.equal(Object.hasOwn(settings, 'token'), false);
  }
  console.log('Shared-world acceptance passed: two real clients, UI build/select/edit/remove, owner permissions, server and client restart, shared persistence.');
}, ...[() => Promise.allSettled(clients.map(close)).then(results => {
  const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
  if (failures.length) throw new AggregateError(failures, 'Client cleanup failed');
}), () => stopServer(), () => rm(dir, { recursive: true, force: true })]);
