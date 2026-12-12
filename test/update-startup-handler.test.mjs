import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { listPublishedReleases, releaseRelation, safeReleaseCheckErrorCode, selectReleaseAsset, startupUpdateOptions } from '../src/update-release.mjs';
import { safeMainDiagnostics } from '../scripts/updater-smoke-diagnostics.mjs';

function startupHandlerSource(main) {
  const observerStart = main.indexOf("async function listPublishedReleasesForSmoke(phase) {");
  const observerEnd = main.indexOf("\nfunction currentControlBridge(", observerStart);
  const handlerStart = main.indexOf("  handle('updates:startup-check', async () => {");
  const handlerEnd = main.indexOf("\n  handle('updates:check'", handlerStart);
  assert.ok(observerStart >= 0 && observerEnd > observerStart, 'the real smoke fetch observer is present');
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'the registered startup IPC handler is present');
  return main.slice(observerStart, observerEnd) + '\n' + main.slice(handlerStart, handlerEnd);
}

function manualHandlerSource(main) {
  const handlerStart = main.indexOf("  handle('updates:check', async distribution => {");
  const handlerEnd = main.indexOf("\n  if (updaterSmokeBoundary)", handlerStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'the registered manual Stable-check IPC handler is present');
  return main.slice(handlerStart, handlerEnd);
}

test('startup IPC selects only Stable even when release data includes prereleases', async () => {
  const main = (await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const handlerSource = startupHandlerSource(main);
  const stable = { tag_name: 'v1.0.0', prerelease: false, draft: false };
  let releaseListCalls = 0;
  const registered = new Map();
  const context = {
    app: { getVersion: () => '0.9.0' },
    updaterSmokeBoundary: null,
    URL,
    handle: (name, callback) => registered.set(name, callback),
    listPublishedReleases: async () => {
      releaseListCalls++;
      return { stable, prerelease: { tag_name: 'v9.0.0-rc.2', prerelease: true, draft: false } };
    },
    startupUpdateOptions,
    safeReleaseCheckErrorCode,
  };
  runInNewContext(handlerSource, context);
  const result = await registered.get('updates:startup-check')();
  assert.equal(releaseListCalls, 1, 'the handler lists published releases exactly once');
  assert.equal(result.status, 'checked');
  assert.equal(result.options.stable.release.tag_name, 'v1.0.0');
  assert.equal(result.options.stable.relation, 'update');
  assert.equal(Object.hasOwn(result.options, 'prerelease'), false);
});

test('manual updater IPC selects an exact Stable package while ignoring legacy prerelease state', async () => {
  const main = (await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const handlerSource = manualHandlerSource(main);
  const tag = 'v1.0.0';
  const assetName = 'TheUnfinishedShapes-1.0.0-win32-x64.zip';
  const asset = {
    name: assetName, size: 42, digest: 'sha256:' + 'a'.repeat(64),
    browser_download_url: 'https://github.com/smart-tinker/the_unfinished_shapes/releases/download/' + tag + '/' + assetName,
  };
  const stable = { tag_name: tag, draft: false, prerelease: false, assets: [asset] };
  const releases = { stable, prerelease: { tag_name: 'v9.0.0-rc.2', draft: false, prerelease: true } };
  const registered = new Map(), phases = [];
  let settingsCalls = 0;
  const context = {
    handle: (name, callback) => registered.set(name, callback),
    updateDownloadController: null,
    availableUpdate: null, downloadedUpdate: null, extractedUpdate: null,
    settings: async () => { settingsCalls++; return { updateChannel: 'prerelease' }; },
    listPublishedReleasesForSmoke: async phase => { phases.push(phase); return releases; },
    app: { getVersion: () => '0.1.0-rc.1' },
    process: { platform: 'win32', arch: 'x64' },
    releaseRelation,
    selectReleaseAsset,
  };
  runInNewContext(handlerSource, context);
  const result = await registered.get('updates:check')('portable');
  assert.equal(result.status, 'available');
  assert.equal(result.version, tag);
  assert.equal(result.distribution, 'portable');
  assert.equal(Object.hasOwn(result, 'channel'), false);
  assert.equal(context.availableUpdate.release.tag_name, tag);
  assert.equal(context.availableUpdate.asset.name, assetName);
  assert.deepEqual(phases, ['manual']);
  assert.equal(settingsCalls, 0, 'manual checks do not consult legacy channel settings');
});

test('manual updater IPC ignores RC-only releases despite a legacy prerelease preference', async () => {
  const main = (await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const handlerSource = manualHandlerSource(main);
  const registered = new Map();
  const context = {
    handle: (name, callback) => registered.set(name, callback),
    updateDownloadController: null,
    availableUpdate: null, downloadedUpdate: null, extractedUpdate: null,
    settings: async () => ({ updateChannel: 'prerelease' }),
    listPublishedReleasesForSmoke: async () => ({
      stable: null, prerelease: { tag_name: 'v9.0.0-rc.2', draft: false, prerelease: true },
    }),
    app: { getVersion: () => '0.1.0-rc.1' },
    process: { platform: 'win32', arch: 'x64' },
    releaseRelation,
    selectReleaseAsset,
  };
  runInNewContext(handlerSource, context);
  const result = await registered.get('updates:check')('portable');
  assert.equal(result.status, 'none');
  assert.equal(Object.hasOwn(result, 'channel'), false);
  assert.equal(context.availableUpdate, null);
});

test('smoke startup fetch producer is sanitized with the release classifier semantics', async () => {
  const main = (await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n');
  const handlerSource = startupHandlerSource(main);
  const boundary = { releaseFetches: [] };
  let fetchCalls = 0;
  const context = {
    app: { getVersion: () => '0.9.0' },
    updaterSmokeBoundary: boundary,
    URL,
    handle: (_name, callback) => { context.handler = callback; },
    fetch: async () => {
      fetchCalls++;
      return {
        status: 403,
        ok: false,
        headers: { get: name => name === 'x-ratelimit-remaining' ? '000' : 'PRIVATE_HEADER' },
        authorization: 'PRIVATE_HEADER',
        body: 'PRIVATE_RESPONSE_BODY',
      };
    },
    listPublishedReleases,
    startupUpdateOptions,
    safeReleaseCheckErrorCode,
  };
  runInNewContext(handlerSource, context);
  const result = await context.handler();
  const produced = boundary.releaseFetches.map(({ stage, phase, page, count, status, remainingZero, safeFailure }) =>
    ({ stage, phase, page, count, status, remainingZero, safeFailure }));
  const sanitized = safeMainDiagnostics(boundary.releaseFetches, { sha256: 'a'.repeat(64) }, '', '').map(
    ({ stage, phase, page, count, status, remainingZero, safeFailure }) =>
      ({ stage, phase, page, count, status, remainingZero, safeFailure }),
  );
  const safeResult = JSON.parse(JSON.stringify(result));
  const serialized = JSON.stringify({ produced, sanitized, result: safeResult });
  assert.equal(fetchCalls, 1);
  assert.doesNotMatch(serialized, /api\.github\.com|PRIVATE_HEADER|PRIVATE_RESPONSE_BODY/);
  assert.deepEqual(
    { produced, sanitized, result: safeResult },
    {
      produced: [{
        stage: 'release-fetch', phase: 'startup', page: 1, count: 1,
        status: 403, remainingZero: false, safeFailure: 'http_error',
      }],
      sanitized: [{
        stage: 'release-fetch', phase: 'startup', page: 1, count: 1,
        status: 403, remainingZero: false, safeFailure: 'http_error',
      }],
      result: { status: 'unavailable', errorCode: 'http_error' },
    },
  );
});
