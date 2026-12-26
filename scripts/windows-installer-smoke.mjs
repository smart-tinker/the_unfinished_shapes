import { _electron as electron } from 'playwright-core';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { observeGraphics, closeSmokeApp, withSmokeCleanup } from './graphics-smoke.mjs';
import { waitForUninstall } from './windows-uninstall.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { windowsInstallerHandoffInstallDir } from './windows-updater-scenarios.mjs';
import { createGpuDiagnostics } from './gpu-smoke.mjs';

import { manualEditing } from './ui-acceptance.mjs';
import { fullscreenAcceptance } from './fullscreen-acceptance.mjs';
import { quitPromptAcceptance } from './quit-prompt-acceptance.mjs';

// This test intentionally touches the real per-user app directory only on a disposable runner.
if (process.platform !== 'win32' || process.env.CI !== 'true' || process.env.RUNNER_OS !== 'Windows') {
  throw new Error('Run installer smoke only on a disposable Windows GitHub Actions runner.');
}
const run = promisify(execFile);
const packageVersion=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version;
const expectedSourceSha=/^[a-f0-9]{40}$/.test(process.env.GITHUB_SHA||'')?process.env.GITHUB_SHA:null;
const expectedBuildLabel=`v${packageVersion} · ${expectedSourceSha?expectedSourceSha.slice(0,7):'build unknown'}`;
const expectedBuildTitle=expectedSourceSha?`Version ${packageVersion}; source SHA ${expectedSourceSha}`:`Version ${packageVersion}; source SHA unavailable. This build is not release-identified.`;
const handoffMode = process.env.TUS_SMOKE_HANDOFF_MODE || '';
assert.ok(['', 'prepare-source', 'verify-target'].includes(handoffMode), 'installer handoff mode is recognized');
const handoffRoot = process.env.TUS_SMOKE_HANDOFF_ROOT ? path.resolve(process.env.TUS_SMOKE_HANDOFF_ROOT) : null;
if (handoffMode) assert.ok(handoffRoot, 'handoff uses the updater smoke temporary root');
const work = handoffRoot ? path.join(handoffRoot, 'fixture') : await mkdtemp(path.join(os.tmpdir(), 'tus-installer-'));
const dataDir = path.resolve(process.env.TUS_DATA_DIR || path.join(process.env.APPDATA, 'the-unfinished-shapes'));
async function assertNativeProfileAbsent() {
  try {
    await access(dataDir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('The native clean profile must remain absent until its first launch.');
}
if (handoffMode === 'verify-target') {
  await access(work);
  await access(dataDir);
} else {
  await assertNativeProfileAbsent();
}
let installer = process.env.TUS_SMOKE_INSTALLER;
if (!installer) {
  const installerFiles = (await readdir('dist/installer')).filter(name => name.endsWith('.exe'));
  assert.equal(installerFiles.length, 1, 'exactly one installer must be built');
  installer = path.join('dist/installer', installerFiles[0]);
}
installer = path.resolve(installer);
await access(installer);
const portableExecutable = process.env.TUS_SMOKE_PORTABLE_EXECUTABLE && path.resolve(process.env.TUS_SMOKE_PORTABLE_EXECUTABLE);
if (portableExecutable) await access(portableExecutable);
const installDir = path.resolve(process.env.TUS_SMOKE_INSTALL_DIR || (handoffMode
  ? windowsInstallerHandoffInstallDir(process.env.LOCALAPPDATA)
  : path.join(process.env.LOCALAPPDATA, 'Programs', 'TUS-Installer-Smoke')));
if (handoffMode === 'verify-target') await access(installDir);
else {
  try { await access(installDir); throw new Error('Refusing to replace an existing installation.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const settingsFixture = {
  workspacePath: path.join(work, 'player-workspace'), codexPath: path.join(work, 'codex.exe'),
  serverUrl: '', threadId: 'saved-game-thread-fixture', agentControlThreadId: 'saved-game-thread-fixture', agentModelId: 'qwen3-local-cpu', agentEffort: 'medium', token: 'test-value-that-must-not-be-saved'
};
if (!handoffMode) await mkdir(settingsFixture.workspacePath, { recursive: true });
const codexSearchBin = path.join(work, 'codex-search');
const codexSearchExecutable = path.join(codexSearchBin, 'codex.exe');
if (!handoffMode) {
  await mkdir(codexSearchBin, { recursive: true });
  await writeFile(codexSearchExecutable, '');
}
// Repeated fixture paths trigger the existing 64-entry incomplete-search warning.
const systemPath = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] || '';
const codexSearchPath = [codexSearchBin, ...Array(64).fill(codexSearchBin), systemPath].join(path.delimiter);
const codexSearchIsolationRoot = path.join(work, 'codex-search-isolation');
const codexSearchIsolatedUserData = path.join(codexSearchIsolationRoot, 'user-data');
const codexSearchIsolatedAppData = path.join(codexSearchIsolationRoot, 'appdata');
const codexSearchIsolatedLocalAppData = path.join(codexSearchIsolationRoot, 'localappdata');
const codexSearchIsolatedProgramFiles = path.join(codexSearchIsolationRoot, 'programfiles');
const codexSearchIsolatedHome = path.join(codexSearchIsolationRoot, 'home');
const codexSearchFirstBin = path.join(codexSearchIsolationRoot, 'path-one');
const codexSearchLongBin = path.join(codexSearchIsolationRoot, 'path-two', ...Array(3).fill(`long-${'x'.repeat(35)}`));
const codexSearchFirstExecutable = path.join(codexSearchFirstBin, 'codex.exe');
const codexSearchLongExecutable = path.join(codexSearchLongBin, 'codex.exe');
const codexSearchSystemRoot = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'systemroot')?.[1] || 'C:\\Windows';
const codexSearchScenarioPath = [codexSearchFirstBin, codexSearchLongBin, path.win32.join(codexSearchSystemRoot, 'System32')].join(path.delimiter);
let instance, graphics, gpu;
function checkHandoff(name, matches, message) {
  if (handoffMode) console.log('TUS_INSTALLER_HANDOFF check=' + name + ':' + (matches ? 'match' : 'mismatch'));
  try { assert.equal(matches, true, message); }
  catch (error) { error.tusHandoffCheck = name; throw error; }
}
if (handoffMode) assert.equal(installDir.toLowerCase(), path.resolve(windowsInstallerHandoffInstallDir(process.env.LOCALAPPDATA)).toLowerCase(), 'installer handoff uses the pinned product install directory');
async function launch(executablePath, label, { realQuitPrompt = false, codexSearchFixture = false, codexSearchIsolation = false } = {}) {
  assert.ok(!(handoffMode && codexSearchIsolation), 'updater handoff and Codex search use separate user-data profiles');
  let handoffCheck = 'startup-health';
  try {
    gpu = await createGpuDiagnostics(label);
    // Use an explicit software renderer on the GPU-less runner, as in Linux CI.
    const appEnv = { ...process.env, TUS_DATA_DIR: handoffMode ? dataDir : codexSearchIsolation ? codexSearchIsolatedUserData : '' };
    if (codexSearchIsolation) {
      for (const [name, value] of Object.entries({
        APPDATA: codexSearchIsolatedAppData, LOCALAPPDATA: codexSearchIsolatedLocalAppData,
        ProgramFiles: codexSearchIsolatedProgramFiles, USERPROFILE: codexSearchIsolatedHome,
      })) {
        const key = Object.keys(appEnv).find(existing => existing.toLowerCase() === name.toLowerCase()) || name;
        appEnv[key] = value;
      }
      const pathKey = Object.keys(appEnv).find(key => key.toLowerCase() === 'path') || 'PATH';
      appEnv[pathKey] = codexSearchScenarioPath;
      assert.equal(Object.keys(appEnv).filter(key => key.toLowerCase() === 'path').length, 1, 'the isolated Windows search has one case-insensitive PATH key');
      assert.equal(appEnv[pathKey] === codexSearchScenarioPath, true, 'the isolated Windows search receives its controlled PATH');
    } else if (codexSearchFixture) {
      const pathKey = Object.keys(appEnv).find(key => key.toLowerCase() === 'path') || 'PATH';
      appEnv[pathKey] = codexSearchPath;
    }
    instance = await electron.launch({ executablePath, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', ...(realQuitPrompt ? [] : ['--tus-smoke-confirm-quit']), ...gpu.args], env: appEnv, timeout: 45000 });
    await gpu.attach(instance);
    const page = await instance.firstWindow();
    graphics = await observeGraphics(page, { label });
    await page.waitForFunction(() => document.querySelector('#build-version')?.getAttribute('title') !== 'Loading build metadata');

    handoffCheck = 'build-label';
    const buildLabel = await page.locator('#build-version').innerText();
    checkHandoff('build-label', buildLabel === expectedBuildLabel, 'installed UI version and short source SHA match the candidate');

    handoffCheck = 'build-title-sha';
    const buildTitle = await page.locator('#build-version').getAttribute('title');
    checkHandoff('build-title-sha', buildTitle === expectedBuildTitle, 'installed build identifies exact source or marks it unknown');

    handoffCheck = 'app-version';
    const appVersion = await instance.evaluate(({ app }) => app.getVersion());
    checkHandoff('app-version', appVersion === packageVersion, 'installed process reports the expected application version');

    handoffCheck = 'user-data';
    const actualDataDir = await instance.evaluate(({ app }) => app.getPath('userData'));
    const actualDataPath = path.resolve(actualDataDir).toLowerCase();
    const expectedDataPath = path.resolve(dataDir).toLowerCase();
    const searchRootPath = path.resolve(codexSearchIsolationRoot).toLowerCase();
    const isolatedSearchDataPath = path.resolve(codexSearchIsolatedUserData).toLowerCase();
    const isolatedSearchProfile = codexSearchIsolation && actualDataPath === isolatedSearchDataPath &&
      actualDataPath.startsWith(searchRootPath + path.sep);
    checkHandoff('user-data', codexSearchIsolation ? isolatedSearchProfile : actualDataPath === expectedDataPath, 'isolated profile user-data path matches');

    handoffCheck = 'startup-health';
    graphics.phase('world connection');
    await page.waitForFunction(() => document.querySelector('#connection')?.textContent.includes('World connected'), null, { timeout: 30000 });
    await graphics.assertHealthy();
    checkHandoff('startup-health', true, 'installed application reaches healthy startup');
    return page;
  } catch (error) {
    if (handoffMode && !error.tusHandoffCheck) {
      const check = ['build-label', 'build-title-sha', 'app-version', 'user-data', 'startup-health'].includes(handoffCheck) ? handoffCheck : 'other';
      console.log('TUS_INSTALLER_HANDOFF check=' + check + ':failed');
      error.tusHandoffCheck = check;
    }
    throw error;
  }
}
async function close(phase) {
  const closing = instance, observed = graphics, diagnostic = gpu;
  instance = null; graphics = null; gpu = null;
  await withSmokeCleanup(() => closeSmokeApp(closing, observed, phase), () => diagnostic?.finish());
}
async function uninstall() {
  const uninstaller = (await readdir(installDir)).find(name => /^Uninstall.*\.exe$/i.test(name));
  assert.ok(uninstaller, 'uninstaller exists');
  await run(path.join(installDir, uninstaller), ['/S'], { timeout: 180000 });
  await waitForUninstall(() => access(path.join(installDir, 'TheUnfinishedShapes.exe')));
}
async function verifyRestored(page) {
  graphics.phase('verify retained settings and world');
  const settings = await page.evaluate(() => window.tus.loadSettings());
  for (const key of ['workspacePath', 'codexPath', 'threadId', 'agentControlThreadId', 'agentModelId', 'agentEffort']) assert.equal(settings[key], settingsFixture[key], `${key} survives install/update`);
  const world = await page.evaluate(async () => { const s = await window.tus.loadSettings(); return window.tus.request({ ...s, path: '/state' }); });
  assert.equal(world.objects.length, 1);
  assert.equal(world.objects[0].type, 'bridge');
  assert.equal(world.objects[0].position.x, 7);
  assert.equal(await page.locator('#send').isDisabled(), true, 'installer must not invoke the model');
  const saved = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(saved.agentControlThreadId, settingsFixture.agentControlThreadId, 'model preferences stay bound to the saved conversation');
  assert.equal(saved.agentModelId, settingsFixture.agentModelId, 'agent model preference survives restart');
  assert.equal(saved.agentEffort, settingsFixture.agentEffort, 'agent reasoning preference survives restart');
  assert.equal('token' in saved, false, 'session tokens must not be persisted');
}
const installedExe = path.join(installDir, 'TheUnfinishedShapes.exe');
async function prepareSource() {
  console.log('TUS_INSTALLER_HANDOFF stage=source-setup-started');
  await run(installer, ['/S', `/D=${installDir}`], { timeout: 180000 });
  console.log('TUS_INSTALLER_HANDOFF stage=source-setup-complete');
  const page = await launch(installedExe, 'installed updater source');
  console.log('TUS_INSTALLER_HANDOFF stage=source-identity-verified');
  await mkdir(work, { recursive: true });
  await mkdir(settingsFixture.workspacePath, { recursive: true });
  await page.evaluate(async fixture => {
    await window.tus.saveSettings(fixture);
    const s = await window.tus.loadSettings();
    await window.tus.request({ ...s, path: '/command', method: 'POST', body: { type: 'build', objectType: 'bridge', position: { x: 7, y: 1, z: 0 } } });
  }, settingsFixture);
  await verifyRestored(page);
  console.log('TUS_INSTALLER_HANDOFF stage=source-fixture-verified');
  await close('source fixture ready');
  console.log(`TUS_INSTALLER_HANDOFF stage=source-verified version=${packageVersion} sourceSha=${expectedSourceSha || 'unknown'} buildInfo=verified userData=verified fixture=written`);
}
async function verifyTarget() {
  await access(installedExe);
  const page = await launch(installedExe, 'installed updater target');
  console.log('TUS_INSTALLER_HANDOFF stage=target-identity-verified');
  await verifyRestored(page);
  console.log('TUS_INSTALLER_HANDOFF stage=target-fixture-verified');
  await close('target fixture verified');
  console.log(`TUS_INSTALLER_HANDOFF stage=target-verified version=${packageVersion} sourceSha=${expectedSourceSha || 'unknown'} buildInfo=verified userData=verified fixture=retained`);
}
if (handoffMode) {
  try {
    if (handoffMode === 'prepare-source') await prepareSource();
    else await verifyTarget();
  } finally {
    await close('handoff cleanup').catch(() => {});
  }
} else {
  await withSmokeCleanup(async () => {
  // Keep the native profile absent through search, then exercise its first launch.
  await run(installer, ['/S', `/D=${installDir}`], { timeout: 180000 });
  await assertNativeProfileAbsent();
  await Promise.all([
    codexSearchIsolatedAppData, codexSearchIsolatedLocalAppData, codexSearchIsolatedProgramFiles,
    codexSearchIsolatedHome, codexSearchFirstBin, codexSearchLongBin,
  ].map(directory => mkdir(directory, { recursive: true })));
  try {
    await access(codexSearchIsolatedUserData);
    throw new Error('Search user-data fixture must start fresh.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  assert.ok(codexSearchLongExecutable.length > 200 && codexSearchLongExecutable.length < 260, 'the long-path fixture stays within the Windows legacy path limit');
  const searchPage = await launch(installedExe, 'Codex search acceptance', { codexSearchIsolation: true });
  graphics.phase('Codex empty and multiple search results at 1000x700');
  const searchWindowSize = await instance.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(1000, 700);
    return win.getSize();
  });
  assert.deepEqual(searchWindowSize, [1000, 700], 'Codex search runs at the supported 1000 by 700 window size');
  await searchPage.waitForFunction(() => innerWidth <= 1000 && innerHeight <= 700);
  await searchPage.locator('#settings-open').click();
  const savedSettingsBeforeSearch = JSON.stringify(await searchPage.evaluate(() => window.tus.loadSettings()));
  const codexInputBeforeSearch = await searchPage.locator('#codex').inputValue();
  const noResultMessage = 'No candidate was found in the searched locations. Choose a file manually.';
  const multipleResultMessage = '2 Codex candidates found. Select one or choose a file manually.';
  const readCodexSearchState = async () => {
    let timer;
    const unavailable = readOutcome => ({ status: 'unavailable', candidates: 0, pathLengths: [], statusLength: 0, find: 'unknown', focus: 'unknown', readOutcome });
    try {
      return await Promise.race([
        Promise.resolve(searchPage.evaluate(({ emptyMessage, multipleMessage }) => {
          const text = document.querySelector('#codex-search-status')?.textContent || '';
          const button = document.querySelector('#find-codex');
          const paths = Array.from(document.querySelectorAll('#codex-results .codex-result-path')).slice(0, 3);
          const status = text === emptyMessage ? 'empty'
            : text === multipleMessage ? 'multiple'
              : /^\d+ Codex candidates? found\./u.test(text) ? 'one-or-other-count'
                : text === 'Searching known locations…' ? 'searching'
                  : /incomplete/iu.test(text) ? 'incomplete'
                    : text.startsWith('Search could not finish') ? 'error'
                      : text ? 'other' : 'missing';
          return {
            status,
            candidates: Math.min(3, document.querySelectorAll('#codex-results > button.codex-candidate').length),
            pathLengths: paths.map(element => Math.min(4096, element.textContent.length)),
            statusLength: Math.min(256, text.length),
            find: !button ? 'missing' : button.disabled ? 'disabled' : 'enabled',
            focus: !button ? 'missing' : document.activeElement === button ? 'find' : 'other',
          };
        }, { emptyMessage: noResultMessage, multipleMessage: multipleResultMessage })).then(
          state => ({ ...state, readOutcome: 'observed' }),
          () => unavailable('evaluate-rejected'),
        ),
        new Promise(resolve => { timer = setTimeout(() => resolve(unavailable('timed-out')), 1000); }),
      ]);
    } catch {
      return unavailable('evaluate-rejected');
    } finally {
      clearTimeout(timer);
    }
  };
  async function diagnoseCodexResourceStats(executables) {
    const labels = ['first-app-asar', 'first-codex-exe', 'long-app-asar', 'long-codex-exe'];
    const allowedResults = [
      'file', 'directory', 'other', 'unavailable', 'error-enoent', 'error-enotdir',
      'error-eacces', 'error-eperm', 'error-einval', 'error-enametoolong', 'error-other',
    ];
    const allowedStatuses = ['available', 'unavailable', 'timeout'];
    let timer;
    let result = { status: 'unavailable', results: [] };
    try {
      const paths = executables.flatMap(executable => {
        const root = path.dirname(executable);
        return [
          path.join(root, 'resources', 'app.asar'),
          path.join(root, 'resources', 'codex.exe'),
        ];
      });
      result = await Promise.race([
        instance.evaluate(async (_electron, resourcePaths) => {
          const statResult = async (api, target) => {
            if (!api?.promises || typeof api.promises.stat !== 'function') return 'unavailable';
            try {
              const stat = await api.promises.stat(target);
              return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
            } catch (error) {
              const code = typeof error?.code === 'string' ? error.code : '';
              return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENAMETOOLONG'].includes(code)
                ? 'error-' + code.toLowerCase()
                : 'error-other';
            }
          };
          try {
            const moduleApi = process.getBuiltinModule('module');
            if (typeof moduleApi?.createRequire !== 'function') return { status: 'unavailable', results: [] };
            const load = moduleApi.createRequire(process.execPath);
            const fs = load('fs');
            const originalFs = load('original-fs');
            const results = [];
            for (const target of resourcePaths) {
              results.push({
                fs: await statResult(fs, target),
                original: await statResult(originalFs, target),
              });
            }
            return { status: 'available', results };
          } catch {
            return { status: 'unavailable', results: [] };
          }
        }, paths),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ status: 'timeout', results: [] }), 1000);
        }),
      ]);
    } catch {
      result = { status: 'unavailable', results: [] };
    } finally {
      clearTimeout(timer);
    }
    const status = allowedStatuses.includes(result?.status) ? result.status : 'unavailable';
    const details = labels.map((label, index) => {
      const pair = result?.results?.[index] || {};
      const fsResult = allowedResults.includes(pair.fs) ? pair.fs : 'unknown';
      const originalResult = allowedResults.includes(pair.original) ? pair.original : 'unknown';
      const comparison = fsResult === 'unknown' || originalResult === 'unknown'
        ? 'unknown'
        : fsResult === originalResult ? 'match' : 'mismatch';
      return label + '=fs-' + fsResult + ',original-' + originalResult + ',compare-' + comparison;
    });
    try {
      console.log('TUS_CODEX_RESOURCE_STAT status=' + status + ' ' + details.join(' '));
    } catch {}
  }
  const runCodexSearch = async (phase, expectedCandidates, expectedPathLengths) => {
    const findButton = searchPage.locator('#find-codex');
    assert.equal(await findButton.isEnabled(), true, 'Find Codex is enabled before each search');
    await findButton.focus();
    assert.equal(await findButton.evaluate(button => document.activeElement === button), true, 'Find Codex has focus before each Enter');
    await searchPage.keyboard.press('Enter');
    try {
      await searchPage.waitForFunction(() => {
        const button = document.querySelector('#find-codex');
        return button && !button.disabled;
      }, null, { timeout: 30000 });
    } catch (error) {
      const state = await readCodexSearchState();
      console.log('TUS_CODEX_SEARCH: phase=' + phase + ' readOutcome=' + state.readOutcome + ' status=' + state.status + ' candidates=' + state.candidates +
        ' pathLengths=' + state.pathLengths.join(',') + ' statusLength=' + state.statusLength + ' find=' + state.find + ' focus=' + state.focus);
      throw error;
    }
    const state = await readCodexSearchState();
    if (phase === 'multiple' && state.status === 'incomplete') await diagnoseCodexResourceStats(resolvedCodexSearchPaths);
    assert.deepEqual({
      status: state.status, candidates: state.candidates, pathLengths: state.pathLengths, find: state.find,
      readOutcome: state.readOutcome,
    }, {
      status: phase, candidates: expectedCandidates, pathLengths: expectedPathLengths, find: 'enabled',
      readOutcome: 'observed',
    }, 'Codex search preserves the expected status, candidate count and path lengths');
  };
  await runCodexSearch('empty', 0, []);
  assert.equal(await searchPage.locator('#codex-results > button.codex-candidate').count(), 0, 'an empty search renders no candidates');
  const emptySearchKeptInput = await searchPage.locator('#codex').evaluate((input, value) => input.value === value, codexInputBeforeSearch);
  assert.equal(emptySearchKeptInput, true, 'empty search does not change the selected executable');
  await mkdir(path.dirname(codexSearchFirstExecutable), { recursive: true });
  await writeFile(codexSearchFirstExecutable, '');
  await mkdir(path.dirname(codexSearchLongExecutable), { recursive: true });
  await writeFile(codexSearchLongExecutable, '');
  assert.equal((await readFile(codexSearchFirstExecutable)).length + (await readFile(codexSearchLongExecutable)).length, 0, 'the fixture executables are empty, inert files');
  const resolvedCodexSearchPaths = await Promise.all([realpath(codexSearchFirstExecutable), realpath(codexSearchLongExecutable)]);
  assert.ok(resolvedCodexSearchPaths[1].length > 200 && resolvedCodexSearchPaths[1].length < 260, 'the canonical long-path fixture stays within the Windows legacy path limit');
  await runCodexSearch('multiple', 2, resolvedCodexSearchPaths.map(candidate => candidate.length));
  const candidates = searchPage.locator('#codex-results > button.codex-candidate');
  assert.equal(await candidates.count(), 2, 'the real packaged search returns both isolated candidates');
  const searchDidNotSelect = await searchPage.locator('#codex').evaluate((input, value) => input.value === value, codexInputBeforeSearch);
  assert.equal(searchDidNotSelect, true, 'search results do not select an executable automatically');
  const longCandidate = candidates.nth(1);
  assert.equal(await searchPage.locator('#codex-results details').count(), 2, 'each candidate has its own collapsed path disclosure');
  await searchPage.locator('#find-codex').focus();
  const forwardTabStops = [
    ['Choose file', searchPage.locator('#browse-codex')],
    ['first candidate', candidates.first()],
    ['first candidate path summary', searchPage.locator('#codex-results details summary').first()],
    ['second candidate', longCandidate],
    ['second candidate path summary', searchPage.locator('#codex-results details summary').nth(1)],
    ['search details', searchPage.locator('#codex-results + details > summary')],
    ['new conversation checkbox', searchPage.locator('#new-game-thread')],
    ['conversation history', searchPage.locator('#conversation-tools-note + details > summary')],
    ['Connect', searchPage.locator('#connect')],
    ['world server field', searchPage.locator('#server-url')],
  ];
  for (const [label, locator] of forwardTabStops) {
    await searchPage.keyboard.press('Tab');
    assert.equal(await locator.evaluate(element => document.activeElement === element), true, `Tab moves to ${label}`);
  }
  const reverseTabStops = [
    ['Connect', searchPage.locator('#connect')],
    ['conversation history', searchPage.locator('#conversation-tools-note + details > summary')],
    ['new conversation checkbox', searchPage.locator('#new-game-thread')],
    ['search details', searchPage.locator('#codex-results + details > summary')],
    ['second candidate path summary', searchPage.locator('#codex-results details summary').nth(1)],
    ['second candidate', longCandidate],
  ];
  for (const [label, locator] of reverseTabStops) {
    await searchPage.keyboard.press('Shift+Tab');
    assert.equal(await locator.evaluate(element => document.activeElement === element), true, `Shift+Tab moves to ${label}`);
  }
  await searchPage.keyboard.press('Enter');
  const selectedLongPathMatches = await searchPage.locator('#codex').evaluate((input, expected) => input.value === expected, resolvedCodexSearchPaths[1]);
  assert.equal(selectedLongPathMatches, true, 'keyboard selection uses the long candidate without logging its path');
  const noConnect = await searchPage.evaluate(() =>
    document.querySelector('#settings-codex-status')?.textContent === 'Codex disconnected' &&
    !document.querySelector('#new-game-thread').checked
  );
  assert.equal(noConnect, true, 'search and selection do not connect Codex or start a conversation');
  const longPathDisclosure = searchPage.locator('#codex-results details').nth(1);
  const collapsedPathState = await longPathDisclosure.evaluate(details => ({
    open: details.open,
    pathVisible: details.querySelector('.codex-result-path').checkVisibility({ visibilityProperty: true }),
  }));
  assert.equal(collapsedPathState.open, false, 'the long path stays collapsed until keyboard disclosure');
  assert.equal(collapsedPathState.pathVisible, false, 'closed disclosure content is not visible');
  const longPathSummary = longPathDisclosure.locator('summary');
  await longPathSummary.focus();
  await searchPage.keyboard.press('Enter');
  const expandedPathState = await longPathDisclosure.evaluate(details => ({
    open: details.open,
    pathVisible: details.querySelector('.codex-result-path').checkVisibility({ visibilityProperty: true }),
  }));
  assert.equal(expandedPathState.open, true, 'Enter opens the path disclosure');
  assert.equal(expandedPathState.pathVisible, true, 'the opened path disclosure is visible');
  const longPathElement = longPathDisclosure.locator('.codex-result-path');
  await longPathElement.scrollIntoViewIfNeeded();
  const longPathLayout = await longPathDisclosure.evaluate((details, expected) => {
    const pathElement = details.querySelector('.codex-result-path');
    const bounds = pathElement.getBoundingClientRect();
    const dialog = details.closest('#settings');
    const dialogBounds = dialog.getBoundingClientRect();
    const top = dialogBounds.top + dialog.clientTop;
    const left = dialogBounds.left + dialog.clientLeft;
    return {
      open: details.open,
      exactPath: pathElement.textContent === expected,
      pathLength: pathElement.textContent.length,
      visible: pathElement.getClientRects().length > 0 && getComputedStyle(pathElement).visibility === 'visible',
      wrapped: pathElement.scrollWidth <= pathElement.clientWidth + 1,
      insideScrollport: bounds.top >= top && bounds.left >= left &&
        bounds.bottom <= top + dialog.clientHeight && bounds.right <= left + dialog.clientWidth,
      viewportAtMinimum: innerWidth <= 1000 && innerHeight <= 700,
    };
  }, resolvedCodexSearchPaths[1]);
  assert.equal(longPathLayout.open, true, 'keyboard disclosure reveals the long path');
  assert.equal(longPathLayout.exactPath, true, 'the revealed path matches the searched candidate');
  assert.ok(longPathLayout.pathLength > 200 && longPathLayout.pathLength < 260, 'the displayed path exercises a long Windows path');
  assert.equal(longPathLayout.visible, true, 'the full path is visible after keyboard disclosure');
  assert.equal(longPathLayout.wrapped, true, 'the long path wraps without horizontal overflow');
  assert.equal(longPathLayout.insideScrollport, true, 'the disclosed path stays inside the Settings scrollport');
  assert.equal(longPathLayout.viewportAtMinimum, true, 'the long path is checked at 1000 by 700');
  const savedSettingsUnchangedBeforeCancel = JSON.stringify(await searchPage.evaluate(() => window.tus.loadSettings())) === savedSettingsBeforeSearch;
  assert.equal(savedSettingsUnchangedBeforeCancel, true, 'search and selection have not persisted settings');
  await searchPage.locator('#settings-close').focus();
  await searchPage.keyboard.press('Enter');
  await searchPage.locator('#settings').waitFor({ state: 'hidden' });
  const savedSettingsUnchangedAfterCancel = JSON.stringify(await searchPage.evaluate(() => window.tus.loadSettings())) === savedSettingsBeforeSearch;
  const codexInputRestored = await searchPage.locator('#codex').evaluate((input, value) => input.value === value, codexInputBeforeSearch);
  assert.equal(savedSettingsUnchangedAfterCancel && codexInputRestored, true, 'keyboard Cancel discards search selection without changing saved settings');
  await assertNativeProfileAbsent();
  await close('Codex search smoke verified');
  let page = await launch(path.join(installDir, 'TheUnfinishedShapes.exe'), 'clean install', { codexSearchFixture: !handoffMode });
  graphics.phase('clean settings and world');
  const cleanSettings = await page.evaluate(() => window.tus.loadSettings());
  assert.equal(cleanSettings.workspacePath || '', '');
  assert.equal(cleanSettings.codexPath || '', '');
  assert.equal(cleanSettings.threadId || '', '');
  const cleanWorld = await page.evaluate(async () => { const s = await window.tus.loadSettings(); return window.tus.request({ ...s, path: '/state' }); });
  assert.equal(cleanWorld.objects.length, 0);
  graphics.phase('native fullscreen controls, keyboard priority and world isolation');
  await fullscreenAcceptance(instance, page);
  graphics.phase('settings layout at minimum supported window and keyboard disclosure');
  const readWindowGeometry = () => instance.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return {
      bounds: win.getBounds(),
      contentSize: win.getContentSize(),
      zoomFactor: win.webContents.getZoomFactor(),
      fullScreen: win.isFullScreen(),
    };
  });
  const readViewportSnapshot = async () => {
    let timer;
    return Promise.race([
      Promise.all([
        page.evaluate(() => ({ width: innerWidth, height: innerHeight, devicePixelRatio })),
        instance.evaluate(({ BrowserWindow, screen }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const bounds = win.getBounds();
          return {
            size: win.getSize(),
            contentSize: win.getContentSize(),
            bounds,
            zoomFactor: win.webContents.getZoomFactor(),
            fullScreen: win.isFullScreen(),
            scaleFactor: screen.getDisplayMatching(bounds).scaleFactor,
          };
        }),
      ]).then(([viewport, window]) => ({ viewport, window })).catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); }),
    ]).finally(() => clearTimeout(timer));
  };
  const originalWindowGeometry = await readWindowGeometry();
  assert.equal(originalWindowGeometry.fullScreen, false, 'normal window geometry is captured after fullscreen exits');
  assert.equal(originalWindowGeometry.zoomFactor, 1, 'native DIP and CSS viewport are compared at the default 1x content zoom');
  const nativeContentSize = { width: originalWindowGeometry.contentSize[0], height: originalWindowGeometry.contentSize[1] };
  try {
    await page.waitForFunction(size => innerWidth === size.width && innerHeight === size.height, nativeContentSize, { timeout: 10000 });
  } catch (error) {
    console.log('TUS_VIEWPORT: baseline-sync-timeout ' + JSON.stringify({ expectedWindowGeometry: originalWindowGeometry, actual: await readViewportSnapshot() }));
    throw error;
  }
  const originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, devicePixelRatio }));
  assert.deepEqual([originalViewport.width, originalViewport.height], originalWindowGeometry.contentSize, 'the normal renderer viewport matches the native client area at 1x content zoom');
  assert.ok(Number.isFinite(originalViewport.devicePixelRatio) && originalViewport.devicePixelRatio > 0, 'the pre-emulation device pixel ratio is captured');
  assert.deepEqual(await readWindowGeometry(), originalWindowGeometry, 'native geometry remains stable while the renderer synchronizes after fullscreen');
  const testWindowSize = await instance.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(1000, 700);
    return win.getSize();
  });
  assert.deepEqual(testWindowSize, [1000, 700], 'the minimum supported window size is applied');
  await page.waitForFunction(() => innerWidth <= 1000 && innerHeight <= 700);
  if (!handoffMode) {
    graphics.phase('Codex focus outline after incomplete search');
    await page.locator('#settings-open').click();
    await page.locator('#find-codex').click();
    const resultPaths = page.locator('#codex-results .codex-result-path');
    await resultPaths.first().waitFor({ state: 'attached' });
    await page.waitForFunction(() => /incomplete/i.test(document.querySelector('#codex-search-status')?.textContent || ''));
    const candidate = page.locator('#codex-results > button.codex-candidate').first();
    await candidate.waitFor({ state: 'visible' });
    await page.locator('#settings-close').click();
    await page.locator('#settings-open').click();
    assert.equal(await candidate.isVisible(), true, 'the Codex result remains available after Cancel and reopen');
    assert.match(await page.locator('#codex-search-status').innerText(), /incomplete/i, 'the incomplete-search warning remains visible after reopen');
    const resultsOverflow = await page.locator('#codex-results').evaluate(element => {
      const style = getComputedStyle(element);
      return { x: style.overflowX, y: style.overflowY };
    });
    assert.deepEqual(resultsOverflow, { x: 'visible', y: 'visible' }, 'Codex results do not clip the focus outline');
    await page.locator('#settings').evaluate(dialog => { dialog.scrollTop = 0; });
    await page.locator('#workspace').focus();
    for (let tab = 0; tab < 5; tab++) await page.keyboard.press('Tab');
    const focusOutlineVisible = () => candidate.evaluate(button => {
      const style = getComputedStyle(button);
      const extent = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      const bounds = button.getBoundingClientRect();
      const dialog = document.querySelector('#settings');
      const rect = dialog.getBoundingClientRect();
      const top = rect.top + dialog.clientTop;
      const left = rect.left + dialog.clientLeft;
      const bottom = top + dialog.clientHeight;
      const right = left + dialog.clientWidth;
      return document.activeElement === button && button.matches(':focus-visible') && style.outlineStyle !== 'none' && extent > 0 &&
        bounds.top - extent >= top && bounds.left - extent >= left && bounds.bottom + extent <= bottom && bounds.right + extent <= right;
    });
    assert.equal(await focusOutlineVisible(), true, 'Tab keeps the complete focus outline inside the Settings scrollport');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await focusOutlineVisible(), true, 'Shift+Tab keeps the complete focus outline inside the Settings scrollport');
    assert.equal(await page.locator('#settings-codex-status').innerText(), 'Codex disconnected', 'finding a candidate does not connect Codex');
    assert.equal(await page.locator('#codex').inputValue(), '', 'keyboard focus does not select a candidate');
    await page.keyboard.press('Escape');
    await page.locator('#settings').waitFor({ state: 'hidden' });
  }
  // shortcut: CDP emulates display scale, so verify OS DPI on real high-DPI hardware separately.
  const dpiSession = await page.context().newCDPSession(page);
  await dpiSession.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1.5, mobile: false });
  await page.waitForFunction(() => window.devicePixelRatio === 1.5);
  assert.equal(await page.evaluate(() => window.devicePixelRatio), 1.5, '150% display scale is applied');
  await page.locator('#settings-open').click();
  const resultsStyle = await page.locator('#codex-results').evaluate(element => {
    const style = getComputedStyle(element);
    return { maxHeight: style.maxHeight, overflowY: style.overflowY };
  });
  assert.deepEqual(resultsStyle, { maxHeight: 'none', overflowY: 'visible' }, 'Codex results share the Settings dialog scroll surface');
  const updateHelp = page.locator('#settings-updates details');
  assert.equal(await updateHelp.evaluate(element => element.open), false, 'detailed update guidance starts collapsed');
  await updateHelp.locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.equal(await updateHelp.evaluate(element => element.open), true, 'update guidance opens from the keyboard');
  const originalServerUrl = await page.locator('#server-url').inputValue();
  await page.locator('#server-url').fill('http://cancelled.invalid');
  await page.locator('#settings').evaluate(element => { element.scrollTop = element.scrollHeight; });
  const cancelBounds = await page.locator('#settings-close').boundingBox();
  const dialogBounds = await page.locator('#settings').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top + element.clientTop, bottom: rect.top + element.clientTop + element.clientHeight };
  });
  assert.ok(cancelBounds && cancelBounds.y >= dialogBounds.top && cancelBounds.y + cancelBounds.height <= dialogBounds.bottom, 'Cancel remains visible at the bottom of the settings scroll surface');
  await page.locator('#settings-close').click();
  assert.equal(await page.locator('#settings').isVisible(), false, 'Cancel closes Settings');
  await page.locator('#settings-open').click();
  assert.equal(await page.locator('#server-url').inputValue(), originalServerUrl, 'Cancel discards unsaved settings');
  await page.locator('#settings-close').click();
  await dpiSession.send('Emulation.clearDeviceMetricsOverride');
  await dpiSession.detach();
  await instance.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), originalWindowGeometry.bounds);
  try {
    await page.waitForFunction(expected => innerWidth === expected.width && innerHeight === expected.height && devicePixelRatio === expected.devicePixelRatio, originalViewport, { timeout: 30000 });
  } catch (error) {
    console.log('TUS_VIEWPORT: restore-timeout ' + JSON.stringify({
      expectedViewport: originalViewport,
      expectedWindowSize: [originalWindowGeometry.bounds.width, originalWindowGeometry.bounds.height],
      expectedWindowGeometry: originalWindowGeometry,
      actual: await readViewportSnapshot(),
    }));
    throw error;
  }
  try {
    assert.deepEqual(await readWindowGeometry(), originalWindowGeometry, 'exact outer and content geometry is restored');
  } catch (error) {
    console.log('TUS_VIEWPORT: restore-geometry-mismatch ' + JSON.stringify({
      expectedViewport: originalViewport,
      expectedWindowGeometry: originalWindowGeometry,
      actual: await readViewportSnapshot(),
    }));
    throw error;
  }
  graphics.phase('manual UI create, select, edit and remove');
  await manualEditing(page);
  graphics.phase('create current-candidate fixture');
  // Build the persistence fixture through this candidate, with no earlier release or player data.
  await page.evaluate(async fixture => {
    await window.tus.saveSettings(fixture);
    const s = await window.tus.loadSettings();
    await window.tus.request({ ...s, path: '/command', method: 'POST', body: { type: 'build', objectType: 'bridge', position: { x: 7, y: 1, z: 0 } } });
  }, settingsFixture);
  await close();
  page = await launch(installedExe, 'native quit prompt acceptance', { realQuitPrompt: true });
  graphics.phase('native window close and File -> Exit confirmation');
  // Reduce SwiftShader's drawing area only for the dedicated native dialog checks.
  const promptWindow = await instance.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(1000, 700);
    win.focus();
    return { size: win.getSize(), content: win.getContentSize(), visible: win.isVisible(), focused: win.isFocused() };
  });
  assert.deepEqual(promptWindow.size, [1000, 700], 'native quit uses the minimum supported window size');
  assert.ok(promptWindow.visible && promptWindow.focused, 'the native quit window is visible and focused');
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height &&
    document.visibilityState === 'visible' && document.hasFocus(), promptWindow.content, { timeout: 10000 });
  await graphics.assertHealthy();
  const promptApp = instance, promptProcess = instance.process(), promptGraphics = graphics, promptGpu = gpu;
  try {
    await quitPromptAcceptance(promptApp, page, promptGraphics, installedExe);
  } finally {
    if (promptProcess.exitCode !== null) {
      if (instance === promptApp) { instance = null; graphics = null; gpu = null; }
      await promptGpu.finish();
    }
  }
  // Restart the installed candidate before testing the same-installer reinstall.
  page = await launch(installedExe, 'installed restart'); await verifyRestored(page); await close();
  if (portableExecutable) {
    page = await launch(portableExecutable, 'portable archive'); await verifyRestored(page); await close();
  }
  // Silent reinstall exercises the NSIS update path and must not reset the profile.
  await run(installer, ['/S', `/D=${installDir}`], { timeout: 180000 });
  page = await launch(installedExe, 'same-installer reinstall'); await verifyRestored(page); await close();
  const beforeUninstall = await readFile(path.join(dataDir, 'settings.json'), 'utf8');
  await uninstall();
  assert.equal(await readFile(path.join(dataDir, 'settings.json'), 'utf8'), beforeUninstall, 'uninstall retains settings');
  assert.equal(JSON.parse(await readFile(path.join(dataDir, 'world.json'), 'utf8')).objects.length, 1, 'uninstall retains world');
  await run(installer, ['/S', `/D=${installDir}`], { timeout: 180000 });
  page = await launch(installedExe, 'reinstall after uninstall'); await verifyRestored(page);

  const settingsPath = path.join(dataDir, 'settings.json');
  const settingsBeforeCodexFailure = await readFile(settingsPath, 'utf8');
  const missingCodexExecutable = path.join(work, 'missing-codex-for-connect.exe');
  let missingCodexIsAbsent = false;
  try { await access(missingCodexExecutable); }
  catch (error) { if (error.code === 'ENOENT') missingCodexIsAbsent = true; else throw error; }
  assert.equal(missingCodexIsAbsent, true, 'the Codex executable fixture is absent');

  graphics.phase('Codex connection failure feedback stays visible');
  await page.locator('#settings-open').click();
  assert.equal(await page.locator('#workspace').inputValue(), settingsFixture.workspacePath, 'the Connect failure uses the temporary workspace fixture');
  await page.locator('#codex').fill(missingCodexExecutable);
  assert.equal(await page.locator('#new-game-thread').isChecked(), false, 'the fixture does not request a new conversation');
  await page.locator('#workspace').focus();
  let connectFocused = false;
  for (let tab = 0; tab < 12; tab++) {
    await page.keyboard.press('Tab');
    if (await page.locator('#connect').evaluate(element => document.activeElement === element)) { connectFocused = true; break; }
  }
  assert.equal(connectFocused, true, 'Tab reaches Connect Codex');
  await page.keyboard.press('Enter');
  const expectedFeedback = 'Could not access Codex. Check the executable path and permissions, then select Connect again.';
  await page.waitForFunction(expected => document.querySelector('#settings-message')?.textContent === expected, expectedFeedback);
  const feedback = await page.locator('#settings-message').evaluate((element, expected) => {
    const bounds = element.getBoundingClientRect();
    const dialog = element.closest('#settings');
    const dialogBounds = dialog.getBoundingClientRect();
    const top = dialogBounds.top + dialog.clientTop;
    const left = dialogBounds.left + dialog.clientLeft;
    return {
      exact: element.textContent === expected,
      noElectronPrefix: !/Error invoking remote method|ENOENT/i.test(element.textContent),
      accessible: element.getAttribute('role') === 'status' && element.getAttribute('aria-live') === 'polite',
      visible: bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility === 'visible',
      insideScrollport: bounds.top >= top && bounds.left >= left && bounds.bottom <= top + dialog.clientHeight && bounds.right <= left + dialog.clientWidth,
      focusRemainsOnConnect: document.activeElement?.id === 'connect',
      connectEnabled: !document.querySelector('#connect').disabled,
      noNewConversation: !document.querySelector('#new-game-thread').checked,
      settingsOpen: dialog.open,
    };
  }, expectedFeedback);
  assert.deepEqual(feedback, {
    exact: true, noElectronPrefix: true, accessible: true, visible: true, insideScrollport: true,
    focusRemainsOnConnect: true, connectEnabled: true, noNewConversation: true, settingsOpen: true,
  }, 'the safe Codex connection result is visible and accessible without moving focus');
  const failedConnectSettings = await page.evaluate(() => window.tus.loadSettings());
  assert.equal(failedConnectSettings.workspacePath, settingsFixture.workspacePath, 'the temporary workspace remains selected');
  assert.equal(failedConnectSettings.threadId, settingsFixture.threadId, 'the saved conversation is not replaced by a failed connection');
  await close('Codex connection feedback verified');
  await writeFile(settingsPath, settingsBeforeCodexFailure);
  assert.equal(await readFile(settingsPath, 'utf8'), settingsBeforeCodexFailure, 'the isolated fixture settings are restored after the check');



  await uninstall();
}, () => close('final cleanup'),
  // These paths were proved absent before the test and belong to this disposable fixture.
  () => rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }),
  () => rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }),
  () => rm(installDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
);
}
if (!handoffMode) {
  console.log(`Windows portable archive smoke: ${portableExecutable ? 'passed with exact supplied executable' : 'not requested; portable archive was not tested'}.`);
  console.log('Windows installer smoke passed: current candidate clean install, synthetic settings/world/thread ID persistence after restart, same-installer reinstall, uninstall data retention and reinstall after uninstall; graphics checked throughout each lifecycle; no credentials saved or model invoked.');
}
