import assert from 'node:assert/strict';

const bestEffortPageEvaluateTimeoutMs = 250;

export async function bestEffortPageEvaluate(page, pageFunction, arg) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => page.evaluate(pageFunction, arg)).catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), bestEffortPageEvaluateTimeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function waitForExit(child, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    const onExit = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      const error = new Error('The packaged updater process did not exit after confirmed launch.');
      error.code = 'ETIMEDOUT';
      reject(error);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

// Preserve the first failure and still attempt every independent cleanup action.
export async function withSmokeCleanup(work, ...cleanup) {
  const errors = [];
  let result;
  try { result = await work(); } catch (error) { errors.push(error); }
  for (const action of cleanup) {
    try { await action(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Smoke failed; original error followed by cleanup errors', { cause: errors[0] });
  return result;
}


const smokeCleanupStepTimeoutMs = 10000;
const appProcessTimeoutMs = 5000;

function smokeCleanupMarker(stage, outcome) {
  try { console.log('TUS_SMOKE_CLEANUP stage=' + stage + ' outcome=' + outcome); } catch {}
}

async function closePackagedApp(app) {
  smokeCleanupMarker('app-close', 'started');
  let timer;
  const closing = Promise.resolve().then(() => app.close()).then(
    () => ({ status: 'completed' }),
    error => ({ status: 'rejected', error }),
  );
  let outcome;
  try {
    outcome = await Promise.race([
      closing,
      new Promise(resolve => { timer = setTimeout(() => resolve({ status: 'timeout' }), smokeCleanupStepTimeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  smokeCleanupMarker('app-close', outcome.status);
  if (outcome.status === 'completed') return;

  const closeError = outcome.status === 'timeout'
    ? Object.assign(new Error('Packaged app close timed out.'), { code: 'ETIMEDOUT' })
    : outcome.error;
  let processOutcome = 'failed', reapError;
  try {
    const child = typeof app.process === 'function' ? app.process() : null;
    if (!child) processOutcome = 'unavailable';
    else if (child.exitCode !== null) processOutcome = 'already-exited';
    else {
      if (!child.kill('SIGKILL') && child.exitCode === null) throw new Error('Packaged app process could not be stopped.');
      await waitForExit(child, appProcessTimeoutMs);
      processOutcome = 'terminated';
    }
  } catch (error) {
    reapError = error;
    processOutcome = error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
  }
  smokeCleanupMarker('app-process', processOutcome);
  if (reapError) throw new AggregateError([closeError, reapError], 'Packaged app cleanup failed; close failure preserved', { cause: closeError });
  throw closeError;
}

export async function closeSmokeApp(app, graphics, phase = 'normal close') {
  if (!app) return;
  const windows = process.platform === 'win32';
  await withSmokeCleanup(async () => {
    graphics?.phase(phase);
    const startedAt = Date.now();
    if (windows) console.log('TUS_WINDOWS_CLOSE: graphics-health-started');
    try {
      if (graphics?.assertHealthy) {
        smokeCleanupMarker('graphics-health', 'started');
        let timer;
        const check = Promise.resolve().then(() => graphics.assertHealthy()).then(
          () => ({ status: 'completed' }),
          error => ({ status: 'failed', error }),
        );
        let outcome;
        try {
          outcome = await Promise.race([
            check,
            new Promise(resolve => { timer = setTimeout(() => resolve({ status: 'timeout' }), smokeCleanupStepTimeoutMs); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        smokeCleanupMarker('graphics-health', outcome.status);
        if (outcome.status === 'timeout') {
          throw Object.assign(new Error('Graphics health check timed out during smoke cleanup.'), { code: 'ETIMEDOUT' });
        }
        if (outcome.status === 'failed') throw outcome.error;
      }
    } finally { if (windows) console.log('TUS_UIA_TIMING: graphics-health-ms=' + (Date.now() - startedAt)); }
  }, async () => {
    const startedAt = Date.now();
    if (windows) console.log('TUS_WINDOWS_CLOSE: app-close-started');
    let outcome = 'failed';
    try { await closePackagedApp(app); outcome = 'completed'; }
    finally {
      if (windows) {
        console.log('TUS_UIA_TIMING: app-close-ms=' + (Date.now() - startedAt));
        console.log('TUS_WINDOWS_CLOSE: app-close-' + outcome);
      }
    }
  }, async () => {
    const startedAt = Date.now();
    try { await graphics?.assertNoErrors(); }
    finally { if (windows) console.log('TUS_UIA_TIMING: graphics-errors-ms=' + (Date.now() - startedAt)); }
  });
}

export function isGraphicsFailure(message) {
  return /(?:webgl|gpu|graphics|three\.webglrenderer).*(?:lost|fail|error|unavailable)|(?:lost|fail|error).*(?:webgl|gpu|graphics)|gl_invalid_/i.test(message);
}

// History timestamps mean "observed now", not when a buffered startup event occurred.
export async function observeGraphics(page, { label = 'launch', log = console.log, now = Date.now } = {}) {
  const started = now(), failures = new Set();
  let phase = 'observer setup', lastState = null, reports = 0;
  const report = (event, details = {}) => {
    if (reports > 80) return;
    if (reports++ === 80) { event = 'diagnostic-limit'; details = {}; }
    // Diagnostics must never replace the test/graphics failure or prevent app.close.
    try { log(`Graphics smoke ${JSON.stringify({ launch: label, phase, observedAfterMs: now() - started, event, ...details })}`); } catch {}
  };
  const failure = (event, message, fromHistory = false) => {
    if (!failures.has(message)) report(event, { message, fromHistory });
    failures.add(message);
  };
  const onError = (error, history = false) => failure('pageerror', error.message, history);
  const onConsole = (message, history = false) => {
    const text = message.text();
    if (isGraphicsFailure(text)) failure('graphics-console', text, history);
    else if (text.startsWith('TUS_SMOKE_CONTEXT_EVENT ')) report('context-event', { message: text, fromHistory: history });
  };
  const history = async () => {
    for (const error of await page.pageErrors()) onError(error, true);
    for (const message of await page.consoleMessages()) onConsole(message, true);
  };
  page.on('pageerror', onError);
  page.on('console', onConsole);
  page.on('crash', () => failure('crash', 'Renderer crashed'));
  report('start');
  try {
    await history();
    const initialGL = await page.evaluate(() => {
      window.__smokeContextLost = false;
      window.__smokeGraphicsEvents = [];
      for (const type of ['webglcontextlost', 'webglcontextrestored']) document.addEventListener(type, event => {
        if (type === 'webglcontextlost') window.__smokeContextLost = true;
        const observed = { type, pageEventTimeMs: event?.timeStamp ?? null };
        window.__smokeGraphicsEvents.push(observed);
        window.__smokeGraphicsEvents = window.__smokeGraphicsEvents.slice(-20);
        console.warn(`TUS_SMOKE_CONTEXT_EVENT ${JSON.stringify(observed)}`);
      }, true);
      // Inspect the scene's existing context only; never create a diagnostic canvas.
      try {
        const canvas = document.querySelector('#viewport canvas');
        const gl = canvas?.getContext('webgl2');
        if (!gl || gl.isContextLost()) return { available: false };
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        return {
          available: true, renderer: gl.getParameter(gl.RENDERER), vendor: gl.getParameter(gl.VENDOR),
          version: gl.getParameter(gl.VERSION),
          unmaskedRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
          unmaskedVendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : null,
          attributes: gl.getContextAttributes(), drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
          canvasSize: [canvas.width, canvas.height], dpr: window.devicePixelRatio
        };
      } catch { return { available: false }; }
    });
    report('initial-gl', { state: initialGL });
  } catch (error) {
    report('observer-setup-failed', { message: error.message });
    throw error;
  }
  return {
    phase(value) { phase = value; report('phase'); },
    assertNoErrors() { assert.deepEqual([...failures], [], 'renderer/graphics errors during smoke lifecycle'); },
    async assertHealthy() {
      try {
        await history();
        lastState = await page.evaluate(() => {
          const canvas = document.querySelector('#viewport canvas');
          const context = canvas?.getContext('webgl2');
          const error = document.querySelector('#scene-error');
          return {
            sceneError: error && !error.hidden ? error.textContent : '',
            hasContext: Boolean(context),
            contextLost: Boolean(window.__smokeContextLost || context?.isContextLost()),
            contextEvents: window.__smokeGraphicsEvents
          };
        });
        report('state', { state: lastState });
        assert.equal(lastState.sceneError, '', 'scene error must remain hidden');
        assert.equal(lastState.hasContext, true, 'rendered scene must have a WebGL2 context');
        assert.equal(lastState.contextLost, false, 'WebGL context must remain healthy');
        this.assertNoErrors();
      } catch (error) {
        report('check-failed', { message: error.message, lastState });
        throw error;
      }
    }
  };
}
