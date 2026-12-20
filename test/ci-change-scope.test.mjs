import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCiScope, parseNameStatus } from '../scripts/ci-change-scope.mjs';

const all = { full: true, windows: true, linux: true, model: true };
const none = { full: false, windows: false, linux: false, model: false };
const entry = (path, status = 'M') => ({ status, path });

test('dispatch, main, unknown-base and integration/RC-source pull requests require the full set', () => {
  assert.deepEqual(classifyCiScope({ eventName: 'workflow_dispatch' }), all);
  for (const change of [
    { baseRef: 'main', headRef: 'feature/ui' },
    { baseRef: 'develop', headRef: 'feature/ui' },
    { baseRef: 'release/0.1.0-rc37', headRef: 'integration/merge' },
    { baseRef: 'release/0.1.0-rc37', headRef: 'release/0.1.0-rc38' },
    { baseRef: '', headRef: 'feature/ui' },
    { baseRef: 'release/0.1.0-rc37', headRef: '' }
  ]) {
    assert.deepEqual(classifyCiScope({ eventName: 'pull_request', entries: [entry('src/main.mjs')], ...change }), all);
  }
});

test('ordinary PRs into release branches remain scoped by known changed paths', () => {
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/windows',
    entries: [entry('scripts/windows-quit-prompt.ps1')]
  }), { ...none, windows: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/check',
    entries: [entry('test/agent-control.test.mjs')]
  }), none);
});

test('explicit known paths select only their affected checks', () => {
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/windows',
    entries: [entry('scripts/windows-nsis-wizard.ps1')]
  }), { ...none, windows: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/world',
    entries: [entry('scripts/shared-world-smoke.mjs'), entry('scripts/performance-benchmark.mjs')]
  }), { ...none, linux: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/model',
    entries: [entry('tools/local-model-e2e.mjs')]
  }), { ...none, model: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/client',
    entries: [entry('src/renderer.mjs')]
  }), { ...none, windows: true, linux: true });
  assert.deepEqual(classifyCiScope({
    eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/agent',
    entries: [entry('src/game-tools.mjs')]
  }), { ...none, windows: true, model: true });
});

test('package, version, workflow and release paths require the full set', () => {
  for (const path of [
    'package.json', 'package-lock.json', '.github/workflows/ci.yml',
    'scripts/release-candidate.mjs', 'scripts/write-build-info.mjs',
    'release/manifest.json', 'docs/CI.md', 'test/release-trigger.test.mjs'
  ]) {
    assert.deepEqual(classifyCiScope({
      eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/config',
      entries: [entry(path)]
    }), all);
  }
});

test('unknown additions, paths and incomplete or removed diff records fail closed to full', () => {
  const context = { eventName: 'pull_request', baseRef: 'release/0.1.0-rc37', headRef: 'feature/scope' };
  assert.deepEqual(classifyCiScope({ ...context, entries: [] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [entry('src/main.mjs')], complete: false }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [entry('test/foo.test.mjs')] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [entry('src/new.mjs')] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [entry('test/foo.test.mjs', 'A')] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [{ status: 'D', path: 'src/main.mjs' }] }), all);
  assert.deepEqual(classifyCiScope({ ...context, entries: [{ status: 'R100', path: 'src/new.mjs', previousPath: 'src/main.mjs' }] }), all);
});

test('name-status parsing requires complete NUL records and preserves rename status', () => {
  assert.deepEqual(parseNameStatus('M\0src/main.mjs\0A\0test/new.test.mjs\0'), {
    complete: true, entries: [entry('src/main.mjs', 'M'), entry('test/new.test.mjs', 'A')]
  });
  assert.deepEqual(parseNameStatus('M\0src/main.mjs'), { complete: false, entries: [] });
  assert.deepEqual(parseNameStatus('R100\0src/old.mjs\0src/new.mjs\0'), {
    complete: true, entries: [{ status: 'R100', path: 'src/new.mjs', previousPath: 'src/old.mjs' }]
  });
});
