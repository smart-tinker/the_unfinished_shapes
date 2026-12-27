import assert from 'node:assert/strict';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const automationScript = fileURLToPath(new URL('./windows-quit-prompt.ps1', import.meta.url));

const safeUiMarkers = new Set([
  'script-start', 'window-api-ready', 'expected-foreground-prompt-unavailable',
  'prompt-dialog-process-match',
  'expected-body-recognized', 'quit-dialog-not-found', 'test-prompt-not-found', 'test-prompt-dismissed',
  'modified-body-button-returned', 'modified-body-unverified', 'modified-body-rejected',
  'ui-child-starting', 'ui-child-started', 'ui-payload-preparing', 'ui-payload-ready',
  'ui-payload-writing', 'ui-payload-written', 'ui-child-waiting', 'ui-child-finished',
  'ui-child-killing', 'ui-child-kill-waiting', 'ui-child-exit-checking', 'ui-child-output-draining',
  'ui-child-finally-exit-checking', 'ui-child-finally-killing', 'ui-child-finally-waiting', 'ui-child-disposing',
]);
const safeUiPromptStatuses = new Set([
  'foreground-window-unavailable', 'foreground-title-mismatch', 'invalid-window',
  'title-mismatch', 'button-count-mismatch', 'expected-buttons-missing',
  'requested-button-missing', 'expected-message-mismatch', 'expected-message-unavailable',
  'expected-body-mismatch', 'expected-body-timeout', 'expected-body-unavailable',
  'owner-window-unavailable', 'window-not-found', 'window-title-mismatch', 'window-owner-mismatch', 'window-process-mismatch', 'window-ambiguous', 'foreground-activation-rejected',
]);
const safeUiTimeoutPhase = /^prompt-reader-timeout-phase-(?:child-start|payload-read-(?:start|done)|payload-parse-(?:start|done)|payload-decode-(?:start|done)|payload-json-(?:start|done)|addtype-(?:types|client)-(?:start|done)|fromhandle-(?:start|done)|first-child-(?:start|done)|scan-complete|child-name-(?:start|done)(?:-(?:[0-9]|[1-5][0-9]|6[0-3]))?|next-sibling-(?:start|done)(?:-(?:[0-9]|[1-5][0-9]|6[0-3]))?)$/;
const safeUiActions = new Set([
  'keep-open', 'quit-anyway', 'assert-body-mismatch-rejected',
  'assert-exact-body-recognized', 'dismiss-test-prompt', 'file-menu-open', 'file-menu-exit',
]);
const safeUiTimingPattern = /^TUS_UIA_TIMING: (?:(?:window-api-init|reader-setup|process-start|fromhandle|payload-encode|payload-write|reader-wait|child-kill|child-reap|output-drain|child-finally-kill|child-finally-reap|taskkill|graphics-health|graphics-errors)-ms=\d{1,6}|payload-split-json-ms=\d{1,6},utf16-base64-ms=\d{1,6}|app-close-ms=\d{1,8}|ui-(?:keep-open|quit-anyway|assert-body-mismatch-rejected|assert-exact-body-recognized|dismiss-test-prompt|file-menu-open|file-menu-exit)-ms=\d{1,6})$/;
const safeUiPhaseReceiptMilliseconds = '(?:unknown|0|[1-9]\\d{0,2}|[1-5]\\d{3}|6[0-4]\\d{2}|6500)';
const safeUiPhaseReceiptTimingPattern = new RegExp(
  `^TUS_UIA_TIMING: child-phase-receipts-ms=json=${safeUiPhaseReceiptMilliseconds},addtype=${safeUiPhaseReceiptMilliseconds},fromhandle=${safeUiPhaseReceiptMilliseconds},scan=${safeUiPhaseReceiptMilliseconds}$`,
);

export function safeUiTimingLine(line) {
  return typeof line === 'string' && (safeUiTimingPattern.test(line) || safeUiPhaseReceiptTimingPattern.test(line)) ? line : null;
}

const safeUiDiagnosticPattern = /^TUS_UIA_DIAG: (?:(?:owner-window-wm-null|prompt-window-wm-null)=(?:responsive|timeout|unknown)|prompt-window-wm-null-reason=(?:not-run-no-budget|identity-mismatch|ambiguous-native-result)|matcher-result=(?:received-before-deadline|unknown)|timeout-drain=(?:drain-incomplete|drain-complete-no-phase)|matcher-token=(?:mismatch|matched-0|matched-1|unavailable|none-or-multiple|unknown))$/;
export function safeUiDiagnosticLine(line) {
  return typeof line === 'string' && safeUiDiagnosticPattern.test(line) ? line : null;
}

export function safeUiFailureOutcome(tokens = [], processFailure = 'probe-failed') {
  if (Array.isArray(tokens) && tokens.includes('prompt-expected-body-timeout')) {
    for (let index = tokens.length - 1; index >= 0; index--) {
      const token = tokens[index];
      if (typeof token === 'string' &&
          (token === 'prompt-reader-timeout-no-phase' || safeUiTimeoutPhase.test(token))) return token;
    }
  }
  let marker;
  for (let index = Array.isArray(tokens) ? tokens.length - 1 : -1; index >= 0; index--) {
    const token = tokens[index];
    if (typeof token !== 'string') continue;
    if (token === 'prompt-reader-timeout-no-phase' || safeUiTimeoutPhase.test(token)) return token;
    const status = token.startsWith('prompt-') ? token.slice('prompt-'.length)
      : token.startsWith('expected-body-') ? token.slice('expected-body-'.length) : '';
    if (safeUiPromptStatuses.has(status)) return token;
    if (/^automation-error-[a-z0-9]{1,48}-at-[a-z0-9-]{1,64}$/.test(token)) return token;
    if (safeUiMarkers.has(token) && !marker) marker = token;
  }
  if (marker === 'script-start' || marker === 'window-api-ready') return marker + '-no-status';
  const failure = typeof processFailure === 'string' ? processFailure : '';
  return marker || (/^(?:exit-[A-Za-z0-9_-]{1,32}|timeout-[A-Za-z0-9-]{1,32})$/.test(failure) ? failure : 'probe-failed');
}

export async function safeKeepOpenOutcome(attempt) {
  try {
    await attempt();
    return 'unexpected-success';
  } catch (error) {
    let message;
    try { message = error?.message; } catch { return 'unknown'; }
    const match = typeof message === 'string'
      ? /^Windows native quit UI action failed: keep-open \(([a-z0-9_-]{1,128})\)$/.exec(message)
      : null;
    const outcome = match?.[1];
    if (!outcome) return 'unknown';
    let killed;
    try { killed = error?.killed === true; } catch { return 'unknown'; }
    if (killed) return 'timeout';
    if (outcome === 'expected-body-mismatch' || outcome === 'prompt-expected-body-mismatch') return 'expected-body-mismatch';
    const safeOutcome = safeUiFailureOutcome([outcome], outcome);
    if (/^timeout-[a-z0-9-]{1,32}$/.test(safeOutcome)) return 'timeout';
    if (/^exit-[A-Za-z0-9_-]{1,32}$/.test(safeOutcome)) return 'exit';
    return safeOutcome === outcome ? outcome : 'unknown';
  }
}

export function safeUiProcessTermination(error) {
  return error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'buffer-limit'
    : error?.killed === true ? 'killed'
    : typeof error?.code === 'number' ? 'exit'
    : ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code) ? 'spawn-error'
    : typeof error?.signal === 'string' && error.signal ? 'signal' : 'unknown';
}

async function ui(action, pid, menuKey, apartment = 'MTA', ownerWindowHandle, typeAssemblyDirectory, typeAssemblyMode, typeAssemblyTempRoot, knownWithoutGoal = false) {
  const startedAt = Date.now();
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', automationScript,
    '-Action', action, '-ProcessId', String(pid), '-Apartment', apartment,
  ];
  if (action === 'file-menu-exit') args.push('-MenuKey', menuKey);
  if (knownWithoutGoal) args.push('-KnownWithoutGoal');
  if (ownerWindowHandle) args.push('-OwnerWindowHandle', ownerWindowHandle);
  if (typeAssemblyDirectory) {
    if (!['initialize', 'reuse'].includes(typeAssemblyMode)) throw new Error('UIA type assembly mode is unavailable.');
    if (typeof typeAssemblyTempRoot !== 'string' || typeAssemblyTempRoot.length === 0) throw new Error('UIA type assembly temp root is unavailable.');
    args.push('-UiaTypeAssemblyDirectory', typeAssemblyDirectory, '-UiaTypeAssemblyMode', typeAssemblyMode, '-UiaTypeAssemblyTempRoot', typeAssemblyTempRoot);
  }
  const { error, stdout, stderr } = await new Promise(resolve => {
    execFile('powershell.exe', args, { timeout: 30000, windowsHide: true }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  if (safeUiActions.has(action)) console.log('TUS_UIA_TIMING: ui-' + action + '-ms=' + (Date.now() - startedAt));
  if (error) {
    const output = [stdout, stderr].map(value => String(value ?? '')).join('\n');
    const outputLines = output.split(/\r?\n/).map(line => line.trim());
    const markers = outputLines.filter(line => /^TUS_UIA: [a-z0-9-]+$/i.test(line));
    const timingLines = outputLines.map(safeUiTimingLine).filter(Boolean);
    const diagnosticLines = outputLines.map(safeUiDiagnosticLine).filter(Boolean);
    if (timingLines.length) console.log([...new Set(timingLines)].join('\n'));
    if (diagnosticLines.length) console.log([...new Set(diagnosticLines)].join('\n'));
    const processFailure = error.killed
      ? 'timeout-' + String(error.signal ?? 'unknown').toLowerCase().replace(/[^a-z0-9-]/g, '')
      : 'exit-' + (String(error.code ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'unknown');
    const detail = safeUiFailureOutcome(markers.slice(-3).map(line => line.slice(9).toLowerCase()), processFailure);
    const failure = new Error('Windows native quit UI action failed: ' + action + ' (' + detail + ')');
    if (action === 'assert-body-mismatch-rejected') failure.uiProcessTermination = safeUiProcessTermination(error);
    if (action === 'keep-open' && error.killed === true) failure.killed = true;
    throw failure;
  }
  if (stdout.trim()) console.log(stdout.trim());
  return stdout.trim();
}


async function promptOwnerWindowIdentity(app, expectedExecutable) {
  assert.equal(typeof expectedExecutable === 'string' && path.isAbsolute(expectedExecutable), true,
    'the native prompt uses the exact installed executable');
  const identity = await app.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const window = windows.length === 1 ? windows[0] : null;
    const handle = window?.getNativeWindowHandle();
    const handleHex = handle?.length === 8 ? handle.readBigUInt64LE().toString(16)
      : handle?.length === 4 ? handle.readUInt32LE().toString(16) : '';
    return {
      processId: process.pid,
      executablePath: process.execPath,
      windowCount: windows.length,
      windowId: window?.id ?? null,
      handleHex,
      title: window?.getTitle() ?? null,
    };
  });
  assert.equal(Number.isSafeInteger(identity.processId) && identity.processId > 0, true,
    'Electron main process has a positive PID');
  assert.equal(path.resolve(identity.executablePath).toLowerCase() === path.resolve(expectedExecutable).toLowerCase(), true,
    'Electron main process uses the exact installed executable');
  assert.equal(identity.windowCount, 1, 'the smoke process has one exact TUS owner window');
  assert.equal(/^[a-f0-9]{1,16}$/i.test(identity.handleHex), true, 'the owner HWND is captured without logging it');
  assert.equal(identity.title, 'The Unfinished Shapes', 'the owner window title is exact');
  return identity;
}



const syntheticPromptFixtureKeys = new Set(['__tusPromptTest', '__tusKnownPromptTest']);
const knownSyntheticPromptOptions = Object.freeze({
  type: 'warning',
  title: 'Codex activity may continue',
  message: 'Codex may still be working in this conversation.',
  detail: 'Native Goal status: active. Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.',
  buttons: Object.freeze(['Keep the game open', 'Quit anyway']),
  defaultId: 0,
  cancelId: 0,
});

const unknownSyntheticPromptOptions = Object.freeze({
  ...knownSyntheticPromptOptions,
  message: 'The current Codex activity is unknown.',
  detail: 'Codex state could not be confirmed. Keep the game open and reconnect to check the conversation, or quit anyway.',
});

function syntheticPromptExpectedOptions(fixtureKey, modifiedField) {
  if (fixtureKey === '__tusKnownPromptTest') return { ...knownSyntheticPromptOptions, buttons: [...knownSyntheticPromptOptions.buttons] };
  if (fixtureKey !== '__tusPromptTest' || !['message', 'detail'].includes(modifiedField)) {
    throw new Error('Only fixed synthetic prompt fixtures are supported.');
  }
  return {
    ...unknownSyntheticPromptOptions,
    buttons: [...unknownSyntheticPromptOptions.buttons],
    [modifiedField]: modifiedField === 'message' ? 'Modified activity message.' : 'Modified activity detail.',
  };
}

function syntheticPromptOptionSnapshot(options) {
  return {
    type: options?.type ?? null,
    title: options?.title ?? null,
    message: options?.message ?? null,
    detail: options?.detail ?? null,
    buttons: Array.isArray(options?.buttons) ? [...options.buttons] : null,
    defaultId: options?.defaultId ?? null,
    cancelId: options?.cancelId ?? null,
  };
}

export async function installSyntheticPromptFixture(app, pid, ownerWindow, fixtureKey, modifiedField = null) {
  assert.ok(syntheticPromptFixtureKeys.has(fixtureKey), 'only fixed synthetic prompt fixtures can be installed');
  assert.equal(ownerWindow?.title, 'The Unfinished Shapes', 'the fixture uses the captured TUS owner title');
  const expectedOptions = syntheticPromptExpectedOptions(fixtureKey, modifiedField);
  if (fixtureKey === '__tusPromptTest') {
    assert.ok(['message', 'detail'].includes(modifiedField), 'the fixture changes only one known prompt field');
  } else {
    assert.equal(modifiedField, null, 'the known-prefix fixture does not mutate its body');
  }
  await app.evaluate(({ app, dialog, BrowserWindow }, expected) => {
    const handleHexFor = window => {
      const handle = window?.getNativeWindowHandle?.();
      return handle?.length === 8 ? handle.readBigUInt64LE().toString(16)
        : handle?.length === 4 ? handle.readUInt32LE().toString(16) : '';
    };
    const optionSnapshot = options => ({
      type: options?.type ?? null,
      title: options?.title ?? null,
      message: options?.message ?? null,
      detail: options?.detail ?? null,
      buttons: Array.isArray(options?.buttons) ? [...options.buttons] : null,
      defaultId: options?.defaultId ?? null,
      cancelId: options?.cancelId ?? null,
    });
    const state = {
      app,
      original: dialog.showMessageBox.bind(dialog),
      invoked: false,
      invocationCount: 0,
      originalInvoked: false,
      originalCallCount: 0,
      resolved: false,
      rejected: false,
      processMatches: false,
      ownerWindowMatches: false,
      window: null,
      windowId: null,
      handleHex: null,
      ownerTitle: null,
      options: null,
      optionKeys: null,
      optionsSnapshot: null,
      controller: null,
      signal: null,
      signalWasFresh: false,
      signalPassedToOriginal: false,
      abortAttempted: false,
      title: null,
      message: null,
      detail: null,
      buttons: null,
      response: null,
    };
    globalThis[expected.fixtureKey] = state;
    dialog.showMessageBox = (window, options) => {
      const controller = new AbortController();
      const promptOptions = expected.fixtureKey === '__tusKnownPromptTest'
        ? { ...options, ...expected.knownOptions }
        : { ...options, [expected.modifiedField]: expected.expectedOptions[expected.modifiedField] };
      const actualOptions = { ...promptOptions, signal: controller.signal };
      const invocation = ++state.invocationCount;
      const handleHex = handleHexFor(window);
      state.invoked = true;
      state.processMatches = process.pid === expected.pid;
      state.ownerWindowMatches = window?.id === expected.windowId &&
        handleHex === expected.handleHex && window?.getTitle?.() === expected.ownerTitle &&
        BrowserWindow.getAllWindows().includes(window);
      state.window = window;
      state.windowId = window?.id ?? null;
      state.handleHex = handleHex;
      state.ownerTitle = window?.getTitle?.() ?? null;
      state.options = actualOptions;
      state.optionKeys = Object.keys(actualOptions).sort();
      state.optionsSnapshot = JSON.stringify(optionSnapshot(actualOptions));
      state.controller = controller;
      state.signal = controller.signal;
      state.signalWasFresh = controller.signal.aborted === false;
      state.signalPassedToOriginal = actualOptions.signal === controller.signal;
      state.title = actualOptions.title;
      state.message = actualOptions.message;
      state.detail = actualOptions.detail;
      state.buttons = Array.isArray(actualOptions.buttons) ? [...actualOptions.buttons] : null;
      state.originalInvoked = true;
      state.originalCallCount++;
      let originalPromise;
      try {
        originalPromise = state.original(window, actualOptions);
      } catch (error) {
        if (invocation === 1) state.rejected = true;
        throw error;
      }
      if (!originalPromise || typeof originalPromise.then !== 'function') {
        if (invocation === 1) state.rejected = true;
        return originalPromise;
      }
      originalPromise.then(
        result => {
          if (invocation === 1) {
            state.response = result?.response ?? null;
            state.resolved = true;
          }
        },
        () => {
          if (invocation === 1) state.rejected = true;
        },
      );
      return originalPromise;
    };
  }, {
    pid,
    fixtureKey,
    modifiedField,
    expectedOptions,
    knownOptions: knownSyntheticPromptOptions,
    windowId: ownerWindow.windowId,
    handleHex: ownerWindow.handleHex,
    ownerTitle: ownerWindow.title,
  });
}



export async function abortSyntheticPromptFixture(app, pid, fixtureKey, ownerWindow, modifiedField = null) {
  if (!syntheticPromptFixtureKeys.has(fixtureKey) ||
      (fixtureKey === '__tusPromptTest' && !['message', 'detail'].includes(modifiedField)) ||
      (fixtureKey === '__tusKnownPromptTest' && modifiedField !== null)) return 'unknown';
  try {
    const expectedOptions = syntheticPromptExpectedOptions(fixtureKey, modifiedField);
    const expectedSnapshot = JSON.stringify(syntheticPromptOptionSnapshot(expectedOptions));
    return await app.evaluate(({ app, BrowserWindow }, expected) => {
      try {
        const state = globalThis[expected.fixtureKey];
        const window = BrowserWindow.fromId(expected.windowId);
        const handle = window?.getNativeWindowHandle?.();
        const handleHex = handle?.length === 8 ? handle.readBigUInt64LE().toString(16)
          : handle?.length === 4 ? handle.readUInt32LE().toString(16) : '';
        const optionSnapshot = options => ({
          type: options?.type ?? null,
          title: options?.title ?? null,
          message: options?.message ?? null,
          detail: options?.detail ?? null,
          buttons: Array.isArray(options?.buttons) ? [...options.buttons] : null,
          defaultId: options?.defaultId ?? null,
          cancelId: options?.cancelId ?? null,
        });
        const keys = Object.keys(state?.options ?? {}).sort();
        const optionsMatch = JSON.stringify(keys) === JSON.stringify(expected.optionKeys) &&
          JSON.stringify(keys) === JSON.stringify(state?.optionKeys) &&
          state?.optionsSnapshot === expected.expectedSnapshot &&
          state?.optionsSnapshot === JSON.stringify(optionSnapshot(state.options)) &&
          state?.options?.cancelId === 0;
        const valid = app.isReady() && state?.app === app && process.pid === expected.pid &&
          state?.invoked === true && state?.invocationCount === 1 &&
          state?.originalInvoked === true && state?.originalCallCount === 1 &&
          state?.processMatches === true && state?.ownerWindowMatches === true &&
          window === state?.window && window?.id === expected.windowId &&
          state?.windowId === expected.windowId && handleHex === expected.handleHex &&
          state?.handleHex === expected.handleHex && window?.getTitle?.() === expected.ownerTitle &&
          state?.ownerTitle === expected.ownerTitle && expected.ownerTitle === 'The Unfinished Shapes' &&
          BrowserWindow.getAllWindows().includes(window) && window?.isDestroyed?.() !== true &&
          optionsMatch && state?.controller instanceof AbortController &&
          state?.signal instanceof AbortSignal && state?.signal === state?.controller.signal &&
          state?.options?.signal === state?.signal && state?.signalPassedToOriginal === true &&
          state?.signalWasFresh === true && state?.signal?.aborted === false &&
          state?.resolved === false && state?.rejected === false && state?.response === null &&
          state?.abortAttempted === false;
        if (!valid) return 'unknown';
        state.abortAttempted = true;
        state.controller.abort();
        return state.signal.aborted ? 'aborted' : 'unknown';
      } catch {
        return 'unknown';
      }
    }, {
      pid, fixtureKey, windowId: ownerWindow.windowId, handleHex: ownerWindow.handleHex,
      ownerTitle: ownerWindow.title, optionKeys: [...Object.keys(expectedOptions), 'signal'].sort(),
      expectedSnapshot,
    });
  } catch {
    return 'unknown';
  }
}

export async function waitForSyntheticPromptResult(app, pid, fixtureKey, ownerWindow) {
  try {
    return await app.evaluate(async ({ app, BrowserWindow }, expected) => {
      const deadline = Date.now() + 5000;
      let state = globalThis[expected.fixtureKey];
      while (state && state.resolved !== true && state.rejected !== true && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        state = globalThis[expected.fixtureKey];
      }
      const window = BrowserWindow.fromId(expected.windowId);
      const handle = window?.getNativeWindowHandle?.();
      const handleHex = handle?.length === 8 ? handle.readBigUInt64LE().toString(16)
        : handle?.length === 4 ? handle.readUInt32LE().toString(16) : '';
      return {
        resolved: state?.resolved === true,
        rejected: state?.rejected === true,
        responseWasSafe: state?.response === 0,
        mainProcessMatches: app.isReady() && process.pid === expected.pid && state?.app === app,
        invocationMatches: state?.invoked === true && state?.invocationCount === 1 &&
          state?.originalInvoked === true && state?.originalCallCount === 1,
        ownerWindowMatches: state?.ownerWindowMatches === true && window === state?.window &&
          window?.id === expected.windowId && state?.windowId === expected.windowId &&
          handleHex === expected.handleHex && state?.handleHex === expected.handleHex &&
          window?.getTitle?.() === expected.ownerTitle && state?.ownerTitle === expected.ownerTitle &&
          BrowserWindow.getAllWindows().includes(window) && window?.isDestroyed?.() !== true,
        signalAborted: state?.signal?.aborted === true,
      };
    }, {
      pid, fixtureKey, windowId: ownerWindow.windowId, handleHex: ownerWindow.handleHex,
      ownerTitle: ownerWindow.title,
    });
  } catch {
    return null;
  }
}

async function cancelSyntheticPromptFixture(app, pid, fixtureKey, ownerWindow, modifiedField = null) {
  const abortOutcome = await abortSyntheticPromptFixture(app, pid, fixtureKey, ownerWindow, modifiedField);
  const result = abortOutcome === 'aborted'
    ? await waitForSyntheticPromptResult(app, pid, fixtureKey, ownerWindow)
    : null;
  const outcome = abortOutcome === 'unknown' ? 'unknown'
    : result?.resolved === true && result?.rejected === false && result?.responseWasSafe === true &&
      result?.mainProcessMatches === true && result?.invocationMatches === true &&
      result?.ownerWindowMatches === true && result?.signalAborted === true
      ? 'cancelled' : 'unresolved';
  const fixture = fixtureKey === '__tusKnownPromptTest' ? 'known-prefix' : modifiedField;
  console.log('TUS_QUIT_SYNTHETIC_ABORT: fixture=' +
    (['message', 'detail', 'known-prefix'].includes(fixture) ? fixture : 'unknown') +
    ' outcome=' + outcome);
  assert.equal(outcome, 'cancelled', 'the exact synthetic prompt settles with the native cancel response');
  return result;
}

async function assertModifiedPromptIsNotClicked(app, pid, modifiedField, ownerWindow, runUia) {
  assert.ok(['message', 'detail'].includes(modifiedField), 'only one prompt body field is changed at a time');
  await installSyntheticPromptFixture(app, pid, ownerWindow, '__tusPromptTest', modifiedField);

  try {
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error('The packaged TUS window is unavailable.');
      window.close();
    });

    const apartmentOrder = modifiedField === 'detail' ? ['STA', 'MTA'] : ['MTA', 'STA'];
    const apartmentOutcomes = new Map();
    for (const apartment of apartmentOrder) {
      let outcome = 'unavailable';
      try {
        const result = await runUia('assert-body-mismatch-rejected', pid, undefined, apartment, ownerWindow.handleHex);
        outcome = /^TUS_UIA: modified-body-rejected$/m.test(result) ? 'mismatch'
          : /^TUS_UIA: modified-body-button-returned$/m.test(result) ? 'unexpected-match' : 'unexpected-result';
      } catch (error) {
        const safeOutcome = /exit-[a-z0-9_-]+|timeout-[a-z0-9-]+|(?:script-start|window-api-ready)-no-status|ui-(?:child-(?:starting|started|waiting|finished|killing|kill-waiting|exit-checking|output-draining|finally-exit-checking|finally-killing|finally-waiting|disposing)|payload-(?:preparing|ready|writing|written))|prompt-reader-timeout-[a-z0-9-]+|prompt-owner-window-unavailable|prompt-window-(?:not-found|title-mismatch|owner-mismatch|process-mismatch|ambiguous)|prompt-foreground-activation-rejected|expected-foreground-prompt-unavailable|quit-dialog-not-found|automation-error-[a-z0-9]+-at-[a-z0-9-]+|modified-body-(?:button-returned|unverified|rejected)|expected-body-(?:mismatch|unavailable|timeout)|test-prompt-not-found|test-prompt-dismissed|prompt-(?:foreground-window-unavailable|foreground-title-mismatch|expected-body-(?:mismatch|unavailable|timeout)|(?:invalid-window|title-mismatch|button-count-mismatch|expected-buttons-missing|requested-button-missing|expected-message-mismatch|expected-message-unavailable|matched))/gi;
        const outcomeTokens = [...String(error?.message || '').matchAll(safeOutcome)];
        const termination = ['buffer-limit', 'killed', 'exit', 'spawn-error', 'signal'].includes(error?.uiProcessTermination)
          ? error.uiProcessTermination : 'unknown';
        console.log('TUS_QUIT_DIAG: ui-process=' + termination +
          ' safe-outcome=' + (outcomeTokens.length ? 'recognized' : 'unrecognized'));
        const safeFailure = outcomeTokens.length ? outcomeTokens[outcomeTokens.length - 1][0].toLowerCase() : 'probe-failed';
        const timeout = safeFailure.match(/^prompt-reader-timeout-phase-([a-z0-9-]+)$/);
        outcome = timeout ? 'timeout-' + timeout[1] : safeFailure === 'modified-body-button-returned'
          ? 'unexpected-match' : safeFailure;
      }
      apartmentOutcomes.set(apartment, outcome);
      console.log('TUS_QUIT_COMPARE: ' + apartment.toLowerCase() + '=' + outcome);
      if (apartment === apartmentOrder[0]) {
        const prompt = await app.evaluate(() => {
          const state = globalThis.__tusPromptTest;
          return state ? {
            invoked: state.invoked === true,
            processMatches: state.processMatches === true,
            ownerWindowMatches: state.ownerWindowMatches === true,
            resolved: state.resolved === true,
            responseWasSafe: state.response === 0,
          } : null;
        }).catch(() => null);
        const token = value => value === true ? 'match' : value === false ? 'mismatch' : 'unknown';
        console.log('TUS_QUIT_PROMPT: invocation=' + token(prompt?.invoked) +
          ' process=' + token(prompt?.processMatches) +
          ' owner-window=' + token(prompt?.ownerWindowMatches));
        assert.deepEqual(
          { invoked: prompt?.invoked, processMatches: prompt?.processMatches, ownerWindowMatches: prompt?.ownerWindowMatches },
          { invoked: true, processMatches: true, ownerWindowMatches: true },
          'the fixture invoked the native dialog from the exact packaged process and BrowserWindow',
        );
      }
      if (/^prompt-(?:owner-window-unavailable|window-(?:not-found|title-mismatch|owner-mismatch|process-mismatch|ambiguous))$/.test(outcome)) {
        throw new Error('The native prompt was not found through its exact process and owner window.');
      }
    }

    const matcherRejected = apartmentOutcomes.get('MTA') === 'mismatch';
    const matcherOutcome = apartmentOutcomes.get('MTA') || 'unavailable';
    console.log('TUS_QUIT_TEST: ' + modifiedField + '-probe-' + matcherOutcome);

    const keepOpenOutcome = matcherRejected
      ? await safeKeepOpenOutcome(() => runUia('keep-open', pid, undefined, 'MTA', ownerWindow.handleHex))
      : 'not-run';
    const keepOpenRejected = keepOpenOutcome === 'expected-body-mismatch';
    const beforeDismissal = await app.evaluate(({ app }, expectedPid) => {
      const state = globalThis.__tusPromptTest;
      return {
        mainProcessMatches: app.isReady() && process.pid === expectedPid && state?.app === app,
        invocationCount: state?.invocationCount ?? 0,
        originalInvoked: state?.originalInvoked === true && state?.originalCallCount === 1,
        processMatches: state?.processMatches === true,
        ownerWindowMatches: state?.ownerWindowMatches === true,
        resolved: state?.resolved === true,
        rejected: state?.rejected === true,
        signalPending: state?.signalWasFresh === true && state?.signal?.aborted === false,
        responseWasSafe: state?.response === 0,
        titleMatches: state?.title === 'Codex activity may continue',
        messageMutated: state?.message === 'Modified activity message.',
        detailMutated: state?.detail === 'Modified activity detail.',
        buttonsMatch: JSON.stringify(state?.buttons) === JSON.stringify(['Keep the game open', 'Quit anyway']),
      };
    }, pid);
    assert.equal(matcherRejected, true, 'the native matcher rejects the modified field as a definite body mismatch; safe outcome: ' + matcherOutcome);
    assert.equal(keepOpenRejected, true, modifiedField + ' keep-open refuses a changed body without clicking the button; second Keep Open safe outcome: ' + keepOpenOutcome);
    assert.deepEqual(beforeDismissal, {
      mainProcessMatches: true,
      invocationCount: 1,
      originalInvoked: true,
      processMatches: true,
      ownerWindowMatches: true,
      resolved: false,
      rejected: false,
      signalPending: true,
      responseWasSafe: false,
      titleMatches: true,
      messageMutated: modifiedField === 'message',
      detailMutated: modifiedField === 'detail',
      buttonsMatch: true,
    }, 'the modified native prompt remains pending on the exact fixture while keep-open is checked');
    await cancelSyntheticPromptFixture(app, pid, '__tusPromptTest', ownerWindow, modifiedField);
    assert.equal(await app.evaluate(({ app }, expectedPid) => app.isReady() && process.pid === expectedPid, pid), true, 'rejecting a modified prompt leaves the same TUS main process running');
  } finally {
    const pending = await app.evaluate(() => {
      const state = globalThis.__tusPromptTest;
      return state ? { invoked: state.invoked === true, processMatches: state.processMatches === true,
        ownerWindowMatches: state.ownerWindowMatches === true, resolved: state.resolved === true } : null;
    }).catch(() => null);
    if (pending?.invoked && pending.processMatches && pending.ownerWindowMatches && !pending.resolved) {
      try { await runUia('dismiss-test-prompt', pid, undefined, 'MTA', ownerWindow.handleHex); } catch {}
    }
    await app.evaluate(({ dialog }) => {
      const state = globalThis.__tusPromptTest;
      if (state) dialog.showMessageBox = state.original;
      delete globalThis.__tusPromptTest;
    }).catch(() => {});
  }
}

async function assertKnownStatusDetailIsRecognized(app, pid, ownerWindow, runUia) {
  await installSyntheticPromptFixture(app, pid, ownerWindow, '__tusKnownPromptTest');

  try {
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error('The packaged TUS window is unavailable.');
      window.close();
    });
    const result = await runUia('assert-exact-body-recognized', pid, undefined, 'MTA', ownerWindow.handleHex);
    assert.match(result, /^TUS_UIA: expected-body-recognized$/m,
      'a known prompt with the native Goal status prefix is recognized');
    const snapshot = await app.evaluate(({ app, BrowserWindow }, expected) => {
      const state = globalThis.__tusKnownPromptTest;
      const window = BrowserWindow.fromId(expected.windowId);
      const handle = window?.getNativeWindowHandle?.();
      const handleHex = handle?.length === 8 ? handle.readBigUInt64LE().toString(16)
        : handle?.length === 4 ? handle.readUInt32LE().toString(16) : '';
      return {
        mainProcessMatches: app.isReady() && process.pid === expected.pid && state?.app === app,
        invocationCount: state?.invocationCount ?? 0,
        originalInvoked: state?.originalInvoked === true && state?.originalCallCount === 1,
        processMatches: state?.processMatches === true,
        ownerWindowMatches: state?.ownerWindowMatches === true && state?.window === window &&
          window?.id === expected.windowId && state?.windowId === expected.windowId &&
          handleHex === expected.handleHex && state?.handleHex === expected.handleHex &&
          window?.getTitle?.() === expected.ownerTitle && state?.ownerTitle === expected.ownerTitle &&
          BrowserWindow.getAllWindows().includes(window),
        resolved: state?.resolved === true,
        rejected: state?.rejected === true,
        signalPending: state?.signalWasFresh === true && state?.signal?.aborted === false,
        responseWasSafe: state?.response === 0,
        titleMatches: state?.title === 'Codex activity may continue',
        messageMatches: state?.message === 'Codex may still be working in this conversation.',
        detailMatches: state?.detail === 'Native Goal status: active. Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.',
        buttonsMatch: JSON.stringify(state?.buttons) === JSON.stringify(['Keep the game open', 'Quit anyway']),
      };
    }, {
      pid, windowId: ownerWindow.windowId, handleHex: ownerWindow.handleHex, ownerTitle: ownerWindow.title,
    });
    assert.deepEqual(snapshot, {
      mainProcessMatches: true,
      invocationCount: 1,
      originalInvoked: true,
      processMatches: true,
      ownerWindowMatches: true,
      resolved: false,
      rejected: false,
      signalPending: true,
      responseWasSafe: false,
      titleMatches: true,
      messageMatches: true,
      detailMatches: true,
      buttonsMatch: true,
    }, 'the native known-prefix prompt remains pending on the exact fixture');
    await cancelSyntheticPromptFixture(app, pid, '__tusKnownPromptTest', ownerWindow);
    assert.equal(await app.evaluate(({ app }, expectedPid) => app.isReady() && process.pid === expectedPid, pid), true, 'recognizing the known prompt leaves the same TUS main process running');  } finally {
    const pending = await app.evaluate(() => {
      const state = globalThis.__tusKnownPromptTest;
      return state ? { invoked: state.invoked === true, processMatches: state.processMatches === true,
        ownerWindowMatches: state.ownerWindowMatches === true, resolved: state.resolved === true } : null;
    }).catch(() => null);
    if (pending?.invoked && pending.processMatches && pending.ownerWindowMatches && !pending.resolved) {
      try { await runUia('dismiss-test-prompt', pid, undefined, 'MTA', ownerWindow.handleHex); } catch {}
    }
    await app.evaluate(({ dialog }) => {
      const state = globalThis.__tusKnownPromptTest;
      if (state) dialog.showMessageBox = state.original;
      delete globalThis.__tusKnownPromptTest;
    }).catch(() => {});
  }
}


export async function withConnectedWindowClose(app, executable, root, exercise) {
  const owner = await promptOwnerWindowIdentity(app, executable);
  assert.equal(owner.processId, app.process().pid);
  const directory = path.join(root, 'tus-uia-' + randomBytes(16).toString('hex'));
  let mode = 'initialize';
  try {
    await exercise(owner.processId, async action => {
      // Return from the debugger call before the native modal can block it.
      await app.evaluate(({ BrowserWindow }, id) => {
        const window = BrowserWindow.fromId(id);
        setImmediate(() => window.close());
      }, owner.windowId);
      const output = await ui(action, owner.processId, undefined, 'MTA', owner.handleHex, directory, mode, root, true);
      assert.match(output, /^TUS_UIA: exact-foreground-prompt-matched$/m);
      const button = action === 'keep-open' ? 'Keep the game open' : 'Quit anyway';
      assert.ok(output.includes("Clicked native '" + button + "' button."));
      mode = 'reuse';
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function quitPromptAcceptance(app, page, graphics, expectedExecutable) {
  const launcher = app.process();
  assert.ok(launcher?.pid, 'Playwright launched the packaged TUS process');
  const launcherPid = launcher.pid;
  let timer;
  const uiaTypeAssemblyTempRoot = tmpdir();
  const uiaTypeAssemblyDirectory = path.join(uiaTypeAssemblyTempRoot, 'tus-uia-' + randomBytes(16).toString('hex'));
  let initializeUiaTypeAssemblyDirectory = true;
  const runUia = (action, pid, menuKey, apartment, ownerWindowHandle) => {
    const mode = initializeUiaTypeAssemblyDirectory ? 'initialize' : 'reuse';
    initializeUiaTypeAssemblyDirectory = false;
    return ui(action, pid, menuKey, apartment, ownerWindowHandle, uiaTypeAssemblyDirectory, mode, uiaTypeAssemblyTempRoot);
  };
  let acceptanceError = null;
  const exited = launcher.exitCode !== null ? Promise.resolve(launcher.exitCode) : new Promise((resolve, reject) => {
    launcher.once('exit', code => resolve(code));
    launcher.once('error', reject);
  });
  void exited.catch(() => {});

  try {
    const ownerWindow = await promptOwnerWindowIdentity(app, expectedExecutable);
    const pid = ownerWindow.processId;
    const before = await page.evaluate(async () => {
      const settings = await window.tus.loadSettings();
      const world = await window.tus.request({ ...settings, path: '/state' });
      return {
        workspacePath: settings.workspacePath,
        codexPath: settings.codexPath,
        threadId: settings.threadId,
        worldObjects: world.objects,
      };
    });
    assert.equal(before.threadId === 'saved-game-thread-fixture', true, 'the native prompt scenario uses its isolated unsafe thread fixture');
    console.log('TUS_QUIT_WINDOW: app-exe=match main-process=identified owner-window=captured');
    await assertModifiedPromptIsNotClicked(app, pid, 'detail', ownerWindow, runUia);
    await assertModifiedPromptIsNotClicked(app, pid, 'message', ownerWindow, runUia);
    await assertKnownStatusDetailIsRecognized(app, pid, ownerWindow, runUia);
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; if (!window) throw new Error('The packaged TUS window is unavailable.'); window.close(); });
    const exactPromptEvidence = await runUia('assert-exact-body-recognized', pid, undefined, 'MTA', ownerWindow.handleHex);
    assert.match(exactPromptEvidence, /^TUS_UIA: expected-body-recognized$/m, 'the exact production message and detail are recognized before clicking');
    const closePrompt = await runUia('keep-open', pid, undefined, 'MTA', ownerWindow.handleHex);
    assert.match(closePrompt, /^TUS_UIA: exact-foreground-prompt-matched$/m, 'window-close prompt is the exact TUS dialog');
    assert.equal(await app.evaluate(({ app }, expectedPid) => app.isReady() && process.pid === expectedPid, pid), true, 'Keep the game open leaves the same TUS main process running');
    await page.waitForFunction(() => document.querySelector('#connection')?.textContent.includes('World connected'), null, { timeout: 10000 });
    const afterCancel = await page.evaluate(async () => {
      const settings = await window.tus.loadSettings();
      const world = await window.tus.request({ ...settings, path: '/state' });
      return {
        workspacePath: settings.workspacePath,
        codexPath: settings.codexPath,
        threadId: settings.threadId,
        worldObjects: world.objects,
      };
    });
    assert.deepEqual(afterCancel, before, 'canceling the native prompt leaves settings and world unchanged');
    await graphics.assertHealthy();
    const exitMenuKey = await app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu();
      const file = menu?.items.find(item => item.label.replace(/&/g, '').trim() === 'File');
      const exits = (file?.submenu?.items ?? []).filter(item => item.enabled !== false && item.visible !== false &&
        (item.role === 'quit' || ['Exit', 'Quit'].includes(item.label.replace(/&/g, '').trim())));
      if (exits.length !== 1) return null;
      const label = exits[0].label.replace(/&/g, '').trim();
      return ['Exit', 'Quit'].includes(label) ? label[0].toLowerCase() : null;
    });
    assert.ok(['e', 'q'].includes(exitMenuKey), 'Electron File menu exposes one exact Exit/Quit command');
    const fileMenuOpened = await app.evaluate(({ BrowserWindow, Menu }) => {
      const menu = Menu.getApplicationMenu();
      const file = menu?.items.find(item => item.label.replace(/&/g, '').trim() === 'File');
      const window = BrowserWindow.getAllWindows().find(candidate => candidate.getTitle() === 'The Unfinished Shapes');
      if (!file?.submenu || !window) return false;
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 5000);
        file.submenu.once('menu-will-show', () => { clearTimeout(timer); resolve(true); });
        file.submenu.popup({ window });
      });
    });
    assert.equal(fileMenuOpened, true, 'Electron File submenu opens on the exact TUS window');
    await runUia('file-menu-exit', pid, exitMenuKey);
    const exitPrompt = await runUia('quit-anyway', pid, undefined, 'MTA', ownerWindow.handleHex);
    assert.match(exitPrompt, /^TUS_UIA: exact-foreground-prompt-matched$/m, 'File → Exit prompt is the exact TUS dialog');
    const exitCode = await Promise.race([
      exited,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Packaged TUS did not exit after Quit anyway.')), 15000); }),
    ]);
    assert.equal(exitCode, 0, 'Quit anyway exits the packaged client cleanly');
  } catch (error) {
    acceptanceError = error;
    if (launcher.exitCode === null) {
      const startedAt = Date.now();
      console.log('TUS_WINDOWS_CLOSE: taskkill-started');
      let outcome = 'failed';
      try {
        await run('taskkill.exe', ['/PID', String(launcherPid), '/T', '/F'], { timeout: 10000, windowsHide: true });
        await Promise.race([
          exited,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('Packaged TUS did not exit after process-tree cleanup.'), { code: 'ETIMEDOUT' })), 5000);
          }),
        ]);
        outcome = 'completed';
      } catch {}
      console.log('TUS_UIA_TIMING: taskkill-ms=' + (Date.now() - startedAt));
      console.log('TUS_WINDOWS_CLOSE: taskkill-' + outcome);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    try { await rm(uiaTypeAssemblyDirectory, { recursive: true, force: true }); }
    catch { if (!acceptanceError) throw new Error('Run-scoped UIA type assembly cleanup failed.'); }
  }
}
