import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const emptyMessage = 'No candidate was found in the searched locations. Choose a file manually.';
const multipleMessage = '2 Codex candidates found. Select one or choose a file manually.';
const smoke = await readFile(new URL('../scripts/windows-installer-smoke.mjs', import.meta.url), 'utf8');
const functionStart = smoke.indexOf('  const readCodexSearchState = async () => {');
const functionEnd = smoke.indexOf('\n  };', functionStart);
assert.ok(functionStart >= 0 && functionEnd > functionStart, 'the smoke reader has a bounded source slice');
const readStateSource = smoke.slice(functionStart, functionEnd + '\n  };'.length);
assert.ok(smoke.includes("readOutcome=' + state.readOutcome"), 'failure diagnostics expose only the fixed read outcome');
assert.ok(smoke.includes("readOutcome: 'observed'"), 'acceptance requires an observed DOM state');

function makeReader(evaluate, document) {
  let timeoutCallback;
  let timeoutMs = null;
  let timeoutCleared = false;
  const searchPage = { evaluate };
  const context = {
    searchPage,
    document,
    noResultMessage: emptyMessage,
    multipleResultMessage: multipleMessage,
    setTimeout(callback, milliseconds) {
      timeoutCallback = callback;
      timeoutMs = milliseconds;
      return 1;
    },
    clearTimeout(timer) {
      assert.equal(timer, 1);
      timeoutCleared = true;
    },
  };
  const read = runInNewContext('(() => {\n' + readStateSource + '\n    return readCodexSearchState;\n  })()', context);
  return {
    read,
    fireTimeout() {
      assert.equal(typeof timeoutCallback, 'function');
      timeoutCallback();
    },
    get timeoutMs() { return timeoutMs; },
    get timeoutCleared() { return timeoutCleared; },
  };
}

function makeDocument(statusText, candidateCount, pathLengths, disabled = false) {
  const button = { disabled };
  const paths = pathLengths.map(length => ({ textContent: 'x'.repeat(length) }));
  const candidates = Array.from({ length: candidateCount }, () => ({}));
  return {
    activeElement: button,
    querySelector(selector) {
      if (selector === '#codex-search-status') return { textContent: statusText };
      if (selector === '#find-codex') return button;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '#codex-results .codex-result-path') return paths;
      if (selector === '#codex-results > button.codex-candidate') return candidates;
      return [];
    },
  };
}

test('Codex search read distinguishes rejection, timeout and observed empty/multiple DOM states', async () => {
  const rejected = makeReader(() => Promise.reject(new Error('private fixture details')));
  const rejectedState = await rejected.read();
  assert.equal(rejected.timeoutMs, 1000);
  assert.equal(rejected.timeoutCleared, true);
  assert.equal(rejectedState.readOutcome, 'evaluate-rejected');
  assert.equal(rejectedState.status, 'unavailable');
  assert.equal(rejectedState.candidates, 0);
  assert.equal(JSON.stringify(rejectedState).includes('private fixture details'), false);

  const timedOut = makeReader(() => new Promise(() => {}));
  const timeoutRead = timedOut.read();
  assert.equal(timedOut.timeoutMs, 1000);
  timedOut.fireTimeout();
  const timeoutState = await timeoutRead;
  assert.equal(timedOut.timeoutCleared, true);
  assert.equal(timeoutState.readOutcome, 'timed-out');
  assert.equal(timeoutState.status, 'unavailable');
  assert.equal(timeoutState.candidates, 0);

  const empty = makeReader(
    (evaluate, args) => Promise.resolve(evaluate(args)),
    makeDocument(emptyMessage, 0, []),
  );
  const emptyState = await empty.read();
  assert.equal(emptyState.readOutcome, 'observed');
  assert.equal(emptyState.status, 'empty');
  assert.equal(emptyState.candidates, 0);
  assert.deepEqual(Array.from(emptyState.pathLengths), []);

  const multiple = makeReader(
    (evaluate, args) => Promise.resolve(evaluate(args)),
    makeDocument(multipleMessage, 2, [124, 226]),
  );
  const multipleState = await multiple.read();
  assert.equal(multipleState.readOutcome, 'observed');
  assert.equal(multipleState.status, 'multiple');
  assert.equal(multipleState.candidates, 2);
  assert.deepEqual(Array.from(multipleState.pathLengths), [124, 226]);
  assert.equal(multipleState.find, 'enabled');
  assert.equal(multipleState.focus, 'find');
});
