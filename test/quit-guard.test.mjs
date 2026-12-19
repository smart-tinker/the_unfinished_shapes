import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { confirmQuitIfUnsafe, installQuitGuard, isSmokeAutoConfirmQuit } from '../src/quit-guard.mjs';

const idle = () => ({
  connected: true,
  thread: { status: { type: 'idle' } },
  turnId: null,
  pendingApprovals: 0,
  goalSupported: true,
  goal: null,
});

function harness({ state, readState, answer = false, onQuitApproved, onQuitCancelled }) {
  const app = new EventEmitter(), window = new EventEmitter();
  let quitCalls = 0, cleanupCalls = 0;
  const confirmations = [];
  app.quit = () => { quitCalls++; app.emit('before-quit', { preventDefault() {} }); };
  const attach = installQuitGuard({
    app,
    getWindow: () => window,
    readState: readState || (async () => state),
    confirm: async current => { confirmations.push(current); return answer; },
    cleanup: () => { cleanupCalls++; },
    onQuitApproved,
    onQuitCancelled,
  });
  attach(window);
  return {
    app, window, confirmations,
    counts: () => ({ quitCalls, cleanupCalls }),
    async closeWindow() {
      let prevented = false;
      window.emit('close', { preventDefault() { prevented = true; } });
      await new Promise(resolve => setImmediate(resolve));
      return prevented;
    },
    async requestAppQuit() {
      let prevented = false;
      app.emit('before-quit', { preventDefault() { prevented = true; } });
      await new Promise(resolve => setImmediate(resolve));
      return prevented;
    },
  };
}

test('an idle conversation with no Goal or approvals closes without a prompt', async () => {
  const h = harness({ state: idle() });
  assert.equal(await h.closeWindow(), true);
  assert.deepEqual(h.counts(), { quitCalls: 1, cleanupCalls: 1 });
  assert.equal(h.confirmations.length, 0);
});

test('a fresh app with no Codex conversation closes without a prompt', async () => {
  const h = harness({ state: { connected: false, threadId: null } });
  assert.equal(await h.closeWindow(), true);
  assert.deepEqual(h.counts(), { quitCalls: 1, cleanupCalls: 1 });
  assert.equal(h.confirmations.length, 0);
});

test('an idle conversation can close when native Goals are confirmed unsupported', async () => {
  const h = harness({ state: { ...idle(), goalSupported: false } });
  assert.equal(await h.closeWindow(), true);
  assert.deepEqual(h.counts(), { quitCalls: 1, cleanupCalls: 1 });
  assert.equal(h.confirmations.length, 0);
});

test('any remaining native Goal requires an explicit quit decision', async () => {
  for (const status of ['active', 'paused']) {
    const state = { ...idle(), goal: { id: 'goal-1', status } };
    const h = harness({ state, answer: false });
    assert.equal(await h.closeWindow(), true);
    assert.deepEqual(h.counts(), { quitCalls: 0, cleanupCalls: 0 });
    assert.deepEqual(h.confirmations, [state]);
  }
});

test('an active turn or pending approval requires confirmation', async () => {
  for (const state of [
    { ...idle(), thread: { status: { type: 'active' } }, turnId: 'turn-1' },
    { ...idle(), pendingApprovals: 1 },
  ]) {
    const h = harness({ state, answer: false });
    assert.equal(await h.closeWindow(), true);
    assert.deepEqual(h.counts(), { quitCalls: 0, cleanupCalls: 0 });
    assert.deepEqual(h.confirmations, [state]);
  }
});

test('unknown or disconnected Codex state requires confirmation before app quit', async () => {
  for (const state of [null, { connected: false }, { ...idle(), thread: { status: { type: 'unknown' } } }, { ...idle(), goalSupported: null }]) {
    const h = harness({ state, answer: false });
    assert.equal(await h.requestAppQuit(), true);
    assert.deepEqual(h.counts(), { quitCalls: 0, cleanupCalls: 0 });
    assert.deepEqual(h.confirmations, [state]);
  }
});

test('choosing quit anyway allows cleanup; choosing keep-open leaves the app alive', async () => {
  const state = { ...idle(), goal: { id: 'goal-1', status: 'active' } };
  const stay = harness({ state, answer: false });
  await stay.closeWindow();
  assert.deepEqual(stay.counts(), { quitCalls: 0, cleanupCalls: 0 });

  const quit = harness({ state, answer: true });
  await quit.closeWindow();
  assert.deepEqual(quit.counts(), { quitCalls: 1, cleanupCalls: 1 });
});

test('unsafe state and unreadable state both require an explicit decision', async () => {
  const active = { ...idle(), thread: { status: { type: 'active' } }, turnId: 'turn-1' };
  const unknown = await confirmQuitIfUnsafe(null, async () => false);
  const unknownGoalSupport = await confirmQuitIfUnsafe({ ...idle(), goalSupported: null }, async () => false);
  const blocked = await confirmQuitIfUnsafe(active, async () => false);
  const accepted = await confirmQuitIfUnsafe(active, async () => true);
  assert.equal(unknown, false);
  assert.equal(unknownGoalSupport, false);
  assert.equal(blocked, false);
  assert.equal(accepted, true);
});


test('automatic quit confirmation is limited to an explicit CI smoke launch', () => {
  assert.equal(isSmokeAutoConfirmQuit({ CI: 'true' }, ['electron', '--tus-smoke-confirm-quit']), true);
  assert.equal(isSmokeAutoConfirmQuit({ CI: 'false' }, ['electron', '--tus-smoke-confirm-quit']), false);
  assert.equal(isSmokeAutoConfirmQuit({ CI: 'true' }, ['electron']), false);
});


test('shared-world smoke launch explicitly enables CI quit auto-confirm', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../scripts/shared-world-smoke.mjs', import.meta.url), 'utf8');
  const args = source.match(/args: (.*?), env:/);
  assert.ok(args, 'shared-world smoke launch arguments are present');
  assert.match(args[1], /--tus-smoke-confirm-quit/);
});


import * as quitGuard from '../src/quit-guard.mjs';

test('the production quit prompt uses the current window for unknown Codex state', async () => {
  const create = quitGuard.createQuitConfirmation;
  assert.equal(typeof create, 'function', 'production quit confirmation can be tested directly');
  const window = { id: 'main-window' }, calls = [];
  const confirm = create({
    dialog: { showMessageBox: async (parent, options) => { calls.push({ parent, options }); return { response: 0 }; } },
    getWindow: () => window,
    isSmokeAutoConfirm: () => false,
  });
  assert.equal(await confirm(null), false);
  assert.equal(calls.length, 1);
  assert.strictEqual(calls[0].parent, window);
  assert.equal(calls[0].options.title, 'Codex activity may continue');
  assert.equal(calls[0].options.message, 'The current Codex activity is unknown.');
  assert.deepEqual(calls[0].options.buttons, ['Keep the game open', 'Quit anyway']);
});

test('the production quit prompt allows Quit anyway and retains smoke auto-confirm', async () => {
  const create = quitGuard.createQuitConfirmation;
  assert.equal(typeof create, 'function', 'production quit confirmation can be tested directly');
  const window = { id: 'main-window' }, calls = [];
  const confirm = create({
    dialog: { showMessageBox: async (parent, options) => { calls.push({ parent, options }); return { response: 1 }; } },
    getWindow: () => window,
    isSmokeAutoConfirm: () => false,
  });
  assert.equal(await confirm({ connected: true, goal: { status: 'active' } }), true);
  assert.strictEqual(calls[0].parent, window);

  const smoke = create({
    dialog: { showMessageBox: async () => { throw new Error('smoke must not display a dialog'); } },
    getWindow: () => window,
    isSmokeAutoConfirm: () => true,
  });
  assert.equal(await smoke(null), true);
});


test('update relaunch runs only after quit approval and is discarded when quit is canceled', async () => {
  let approved = 0, canceled = 0;
  const unsafe = { ...idle(), thread: { status: { type: 'active' } }, turnId: 'turn-1' };
  const stay = harness({
    state: unsafe, answer: false,
    onQuitApproved: () => { approved++; },
    onQuitCancelled: () => { canceled++; },
  });
  await stay.closeWindow();
  assert.equal(approved, 0);
  assert.equal(canceled, 1);
  assert.equal(stay.counts().quitCalls, 0);

  const quit = harness({
    state: unsafe, answer: true,
    onQuitApproved: () => { approved++; },
    onQuitCancelled: () => { canceled++; },
  });
  await quit.closeWindow();
  assert.equal(approved, 1);
  assert.equal(canceled, 1);
  assert.equal(quit.counts().quitCalls, 1);
});

test('Windows installer smoke includes real native quit prompt acceptance', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../scripts/windows-installer-smoke.mjs', import.meta.url), 'utf8');
  assert.match(source, /quitPromptAcceptance/);
  assert.match(source, /realQuitPrompt:\s*true/);
});


test('a failed Codex start without a child is not treated as unknown activity', async () => {
  const createReader = quitGuard.createQuitStateReader;
  assert.equal(typeof createReader, 'function', 'the production quit-state reader is directly testable');
  if (typeof createReader !== 'function') return;

  let stateReads = 0;
  const failedBridge = {
    process: null, threadId: null, approvals: new Set(),
    readControlState: async () => { stateReads++; throw new Error('should not query a failed startup'); },
  };
  const noSavedThread = createReader(() => failedBridge, async () => ({ threadId: '' }));
  assert.deepEqual(await noSavedThread(), { connected: false, threadId: null });
  assert.equal(stateReads, 0);

  const savedThread = createReader(() => failedBridge, async () => ({ threadId: 'saved-thread' }));
  assert.equal(await savedThread(), null, 'a saved thread remains unknown until Codex confirms it');

  const startingBridge = {
    ...failedBridge, process: {},
    readControlState: async () => { stateReads++; throw new Error('startup state is not ready'); },
  };
  await assert.rejects(createReader(() => startingBridge, async () => ({ threadId: '' }))(), /startup state is not ready/);
  assert.equal(stateReads, 1, 'a live child still requires a fresh state read');
});

test('quit-dialog visibility is a best-effort main-to-preload signal restored after resolve or rejection', async () => {
  const { readFile } = await import('node:fs/promises');
  const [mainSource, preloadSource] = await Promise.all([
    readFile(new URL('../src/main.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/preload.cjs', import.meta.url), 'utf8'),
  ]);
  const sender = mainSource.match(/onPromptVisibility:\s*visible\s*=>\s*getMainWindow\(\)\?\.webContents\.send\('([^']+)',\s*visible\)/);
  const receiver = preloadSource.match(/onQuitDialogVisibility:callback=>\{[^}]*ipcRenderer\.on\('([^']+)',fn\);return/);
  assert.ok(sender && receiver, 'the main process sends and preload receives quit-dialog visibility');
  assert.equal(sender[1], receiver[1], 'the main and preload use the same private event channel');
  assert.ok(preloadSource.includes(`ipcRenderer.removeListener('${sender[1]}',fn)`), 'the preload listener can be removed');

  const listeners = new Map();
  let exposed;
  const ipcRenderer = {
    invoke() {},
    on(channel, listener) { listeners.set(channel, listener); },
    removeListener(channel, listener) { if (listeners.get(channel) === listener) listeners.delete(channel); },
  };
  vm.runInNewContext(preloadSource, {
    require(name) { assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'tus'); exposed = value; } }, ipcRenderer }; },
    process: { platform: 'win32', argv: [] },
  });
  const received = [];
  const unsubscribe = exposed.onQuitDialogVisibility(value => received.push(value));
  const send = visible => listeners.get(sender[1])({}, visible);
  send(true); send('true'); send(false);
  assert.deepEqual(received, [true, false, false], 'the isolated bridge exposes only a strict visibility boolean');

  const confirm = quitGuard.createQuitConfirmation({
    dialog: { showMessageBox: async () => { assert.equal(received.at(-1), true, 'the open signal precedes the native prompt'); return { response: 0 }; } },
    getWindow: () => ({ id: 'main-window' }),
    isSmokeAutoConfirm: () => false,
    onPromptVisibility: send,
  });
  assert.equal(await confirm(null), false, 'the existing Keep Open decision is unchanged');
  assert.deepEqual(received.slice(-2), [true, false]);

  const reject = quitGuard.createQuitConfirmation({
    dialog: { showMessageBox: async () => { throw new Error('synthetic dialog rejection'); } },
    getWindow: () => ({ id: 'main-window' }),
    isSmokeAutoConfirm: () => false,
    onPromptVisibility: send,
  });
  await assert.rejects(reject(null), /synthetic dialog rejection/);
  assert.deepEqual(received.slice(-2), [true, false], 'a rejected native prompt still restores rendering');

  const observerFailure = quitGuard.createQuitConfirmation({
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getWindow: () => ({ id: 'main-window' }),
    isSmokeAutoConfirm: () => false,
    onPromptVisibility: () => { throw new Error('observer unavailable'); },
  });
  assert.equal(await observerFailure(null), true, 'signal failure cannot change the existing Quit decision');

  const beforeSmoke = received.length;
  const smoke = quitGuard.createQuitConfirmation({
    dialog: { showMessageBox: async () => { throw new Error('smoke must not show a prompt'); } },
    getWindow: () => ({ id: 'main-window' }), isSmokeAutoConfirm: () => true, onPromptVisibility: send,
  });
  assert.equal(await smoke(null), true);
  assert.equal(received.length, beforeSmoke, 'the smoke auto-confirm path has no native modal signal');
  unsubscribe();
  assert.equal(listeners.has(sender[1]), false);
});

