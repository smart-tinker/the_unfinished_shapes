import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCiScope, parseNameStatus } from '../scripts/ci-change-scope.mjs';

const all = { full: true, windows: true, linux: true, model: true };
const none = { full: false, windows: false, linux: false, model: false };
const entry = (path, status = 'M') => ({ status, path });

test('dispatch, integration and RC pull requests require the full set', () => {
  assert.deepEqual(classifyCiScope({ eventName: 'workflow_dispatch' }), all);
  for (const change of [
    { baseRef: 'main', headRef: 'feature/ui' },
    { baseRef: 'release/0.1.0-rc37', headRef: 'feature/ui' },
    { baseRef: 'develop', headRef: 'integration/merge' },
    { baseRef: 'develop', headRef: 'release/0.1.0-rc37' }
  ]) {
    assert.deepEqual(classifyCiScope({ eventName: 'pull_request', entries: [entry('src/main.mjs')], ...change }), all);
  }
});

test('known PR paths select only their affected checks', () => {
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'develop', headRef: 'feature/windows',
    entries: [entry('scripts/windows-nsis-wizard.ps1')]
  }), { ...none, windows: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'develop', headRef: 'feature/world',
    entries: [entry('scripts/shared-world-smoke.mjs'), entry('scripts/performance-benchmark.mjs')]
  }), { ...none, linux: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'develop', headRef: 'feature/model',
    entries: [entry('tools/local-model-e2e.mjs')]
  }), { ...none, model: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'develop', headRef: 'feature/client',
    entries: [entry('src/renderer.mjs')]
  }), { ...none, windows: true, linux: true });
});

test('package, workflow, release and acceptance-matrix changes require the full set', () => {
  for (const path of [
    'package.json', 'package-lock.json', '.github/workflows/ci.yml', 'release/manifest.json',
    'scripts/release-candidate.mjs', 'docs/CI.md', 'test/release-trigger.test.mjs'
  ]) {
    assert.deepEqual(classifyCiScope({
      eventName: 'pull_request', baseRef: 'develop', headRef: 'feature/config',
      entries: [entry(path)]
    }), all);
  }
});

test('empty, incomplete, unknown, deleted and renamed diffs fail closed to full', () => {
  const context = { eventName: 'pull_request', baseRef: 'develop', headRef: 'feature/scope' };
  assert.deepEqual(classifyCiScope({ ...context, entries: [] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [entry('src/main.mjs')], complete: false }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [entry('notes/unknown.txt')] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [{ status: 'D', path: 'src/main.mjs' }] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [{ status: 'R100', path: 'src/new.mjs', previousPath: 'src/main.mjs' }] }), all);
});

test('name-status parsing requires complete NUL records and preserves rename status', () => {
  assert.deepEqual(parseNameStatus('M\0src/main.mjs\0A\0test/new.test.mjs\0'), {
    complete: true, entries: [entry('M', 'src/main.mjs'), entry('A', 'test/new.test.mjs')]
  });
  assert.deepEqual(parseNameStatus('M\0src/main.mjs'), { complete: false, entries: [] });
  assert.deepEqual(parseNameStatus('R100\0src/old.mjs\0src/new.mjs\0'), {
    complete: true, entries: [{ status: 'R100', path: 'src/new.mjs', previousPath: 'src/old.mjs' }]
  });
});
