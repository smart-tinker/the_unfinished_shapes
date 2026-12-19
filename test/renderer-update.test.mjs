import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rendererHarness } from './support/renderer-harness.mjs';

test('cancel is enabled only while an update package is downloading', () => {
  const h = rendererHarness();
  h.run('let checkedUpdate = null, updateBusy = false, updateDownloaded = false, updateExtracted = false, updateDownloading = false;');
  h.load('function updateButtons() {', "$('updates-check').addEventListener('click'");

  h.run('updateBusy = true; updateButtons()');
  assert.equal(h.element('updates-cancel').disabled, true, 'release checks cannot be cancelled as downloads');

  h.run("checkedUpdate = { status: 'available', distribution: 'portable' }; updateDownloaded = true; updateBusy = true; updateButtons()");
  assert.equal(h.element('updates-cancel').disabled, true, 'archive extraction cannot be cancelled as a download');

  h.run('updateDownloading = true; updateBusy = true; updateButtons()');
  assert.equal(h.element('updates-cancel').disabled, false, 'an active download can be cancelled');

  h.run('updateDownloading = false; updateBusy = false; updateButtons()');
  assert.equal(h.element('updates-cancel').disabled, true, 'completed operations cannot be cancelled');
});

test('structured IPC cancellation reports cancellation and restores retry controls', async () => {
  const h = rendererHarness();
  h.run(`const bridge = {
    downloadUpdate: async () => ({ cancelled: true }),
    cancelUpdate: async () => false,
    onUpdateProgress: () => {},
  };`);
  h.load('const updateStatus = text =>', 'function showStartupUpdateNotice(');
  h.load('let checkedUpdate = null', 'const toolRows = new Map(), itemRows');
  h.run("checkedUpdate = { status: 'available', distribution: 'portable' }; updateButtons()");

  await h.element('updates-download').listeners.click();

  assert.match(h.element('updates-status').textContent, /cancelled/i);
  assert.equal(h.element('updates-download').disabled, false, 'the selected package can be retried');
  assert.equal(h.element('updates-cancel').disabled, true, 'a completed cancellation cannot be repeated');
});


test('startup release rate limit is explained from its safe category',()=>{
 const h=rendererHarness();
 h.run("const updateStatus = text => { $('updates-status').textContent = text; };");
 h.load('function showStartupUpdateNotice(', 'let checkedUpdate = null,');
 h.run("showStartupUpdateNotice({ status: 'unavailable', errorCode: 'rate_limited' })");
 assert.equal(h.element('updates-notice').dataset.errorCode,'rate_limited');
 assert.match(h.element('updates-notice').title,/rate limit/i);
 assert.match(h.element('updates-status').textContent,/rate limit/i);
});

test('launch click records only smoke-enabled bounded invoke state', async () => {
  const h = rendererHarness();
  h.run(`let resolveLaunch;
    const bridge = { launchUpdate: () => new Promise(resolve => { resolveLaunch = resolve; }) };
    const updateStatus = text => { $('updates-status').textContent = text; };`);
  h.load("$('updates-launch').addEventListener('click', async () => {", 'bridge?.onUpdateProgress(');

  const status = h.element('updates-status');
  const ordinary = h.element('updates-launch').listeners.click();
  assert.equal(status.dataset.updateLaunchClickStatus, undefined);
  assert.equal(status.dataset.updateLaunchInvokeStatus, undefined);
  h.run('resolveLaunch({ started: false })');
  await ordinary;

  h.context.window.__tusUpdaterSmokeDiagnostic = true;
  const pending = h.element('updates-launch').listeners.click();
  assert.equal(status.dataset.updateLaunchClickStatus, 'received');
  assert.equal(status.dataset.updateLaunchInvokeStatus, 'pending');

  h.run('resolveLaunch({ started: false })');
  await pending;
  assert.equal(status.dataset.updateLaunchInvokeStatus, 'fulfilled');

  h.run(`bridge.launchUpdate = async () => { throw new Error('test rejection'); };`);
  await h.element('updates-launch').listeners.click();
  assert.equal(status.dataset.updateLaunchClickStatus, 'received');
  assert.equal(status.dataset.updateLaunchInvokeStatus, 'rejected');
});


test('startup notice exposes a Stable-only empty result and ignores legacy prerelease options', () => {
  const h = rendererHarness();
  h.run("const updateStatus = text => { $('updates-status').textContent = text; };");
  h.load('function showStartupUpdateNotice(', 'let checkedUpdate = null,');
  h.run('window.__tusUpdaterSmokeDiagnostic = true;');
  h.run("showStartupUpdateNotice({ status: 'checked', options: { stable: null, prerelease: { relation: 'update', release: { tag_name: 'v9.9.9-rc.1' } } } })");
  assert.equal(h.element('updates-notice').dataset.startupCheckState, 'checked');
  assert.equal(h.element('updates-notice').hidden, false);
  assert.equal(h.element('updates-notice').textContent, 'No stable release');
  assert.match(h.element('updates-notice').title, /No stable release has been published/);
  assert.doesNotMatch(h.element('updates-notice').title, /rc|prerelease/i);
});

test('manual updater check uses a fixed stable-only result without saving a channel', async () => {
  const h = rendererHarness();
  h.load('function showUpdateNotice(', 'let manualUpdateCheckStarted = false;');
  h.run("let checkedUpdate = null, updateDownloaded = false, updateExtracted = false, updateBusy = false, updateDownloading = false;");
  h.run('window.__tusUpdaterSmokeDiagnostic = true;');
  h.run("const updateStatus = text => { $('updates-status').textContent = text; };");
  h.run("let calls = []; const bridge = { checkUpdates: async distribution => { calls.push(distribution); return { status: 'none', currentVersion: '0.1.0-rc.1' }; } };");
  h.load('function updateButtons() {', "$('updates-check').addEventListener('click'");
  h.load("$('updates-check').addEventListener('click', async () => {", "$('update-distribution').addEventListener('change'");
  h.element('update-distribution').value = 'portable';
  await h.element('updates-check').listeners.click();
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(calls)')), ['portable']);
  assert.equal(h.element('updates-status').dataset.updateCheckState, 'none');
  assert.equal(h.element('updates-status').textContent, 'No stable release has been published yet.');
  assert.doesNotMatch(h.element('updates-status').textContent, /prerelease|rc/i);
});


function manualUpdateStateHarness() {
  const h = rendererHarness();
  h.run([
    "const updateStatus = text => { $('updates-status').textContent = text; };",
    "let startupCalls = 0, manualCalls = 0, resolveStartup, resolveManual, rejectManual;",
    "let manualCheck = async () => ({ status: 'none' });",
    "const bridge = {",
    "  checkStartupUpdates() { startupCalls++; return new Promise(resolve => { resolveStartup = resolve; }); },",
    "  checkUpdates(distribution) { manualCalls++; return manualCheck(distribution); },",
    "};",
    "window.__tusUpdaterSmokeDiagnostic = true;",
  ].join('\n'));
  h.load('function showStartupUpdateNotice(', 'let checkedUpdate = null, updateDownloaded = false');
  h.run('let checkedUpdate = null, updateDownloaded = false, updateExtracted = false, updateBusy = false, updateDownloading = false;');
  h.load('function updateButtons() {', "$('updates-check').addEventListener('click'");
  h.load("$('updates-check').addEventListener('click', async () => {", "$('update-distribution').addEventListener('change'");
  h.element('update-distribution').value = 'portable';
  h.load("void bridge.checkStartupUpdates().then(showStartupUpdateNotice).catch(() => showStartupUpdateNotice({ status: 'unavailable' }));", 'bridge.onCodexEvent');
  return h;
}

async function settleStartupUpdateNotice() {
  await Promise.resolve();
  await Promise.resolve();
}

test('manual updater results render every stable-only result and preserve startup diagnostics', async () => {
  const cases = [
    { result: { status: 'none', currentVersion: '0.1.0' }, notice: 'No stable release', title: 'No stable release has been published yet.', visible: true, status: 'No stable release has been published yet.', checkState: 'none' },
    { result: { status: 'available', currentVersion: '0.1.0', version: 'v0.1.1', distribution: 'portable', notes: 'Release notes' }, notice: 'Update available', title: 'v0.1.1', visible: true, status: 'Stable: v0.1.1 is available.', checkState: 'available' },
    { result: { status: 'current', currentVersion: '0.1.0', version: 'v0.1.0' }, notice: '', title: '', visible: false, status: 'No newer stable release is available.', checkState: 'current' },
    { result: { status: 'downgrade', currentVersion: '0.1.1', version: 'v0.1.0' }, notice: 'Stable is older', title: 'v0.1.0', visible: true, status: 'This stable release is older than the installed version.', checkState: 'downgrade' },
    { result: { status: 'unsupported', currentVersion: '0.1.0', version: 'v0.1.1' }, notice: 'Package unavailable', title: 'no package for this device', visible: true, status: 'This stable release has no package for this device.', checkState: 'unsupported' },
  ];
  const actual = [];

  for (const scenario of cases) {
    const h = manualUpdateStateHarness();
    h.run("resolveStartup({ status: 'unavailable', errorCode: 'timeout' });");
    await settleStartupUpdateNotice();
    h.run('manualCheck = async () => (' + JSON.stringify(scenario.result) + ');');
    await h.element('updates-check').listeners.click();

    const notice = h.element('updates-notice');
    actual.push({
      noticeText: notice.textContent,
      noticeVisible: !notice.hidden,
      noticeTitleMatches: scenario.title === '' ? notice.title === '' : notice.title.includes(scenario.title),
      statusMatches: h.element('updates-status').textContent.includes(scenario.status),
      updateCheckState: h.element('updates-status').dataset.updateCheckState,
      startupCheckState: notice.dataset.startupCheckState,
      errorCode: notice.dataset.errorCode,
      startupCalls: h.run('startupCalls'),
      manualCalls: h.run('manualCalls'),
    });
  }

  assert.deepEqual(actual, cases.map(scenario => ({
    noticeText: scenario.notice,
    noticeVisible: scenario.visible,
    noticeTitleMatches: true,
    statusMatches: true,
    updateCheckState: scenario.checkState,
    startupCheckState: 'unavailable',
    errorCode: 'timeout',
    startupCalls: 1,
    manualCalls: 1,
  })));
});

test('manual failure remains unavailable, preserves startup diagnostics, and hides raw error text', async () => {
  const h = manualUpdateStateHarness();
  h.run("resolveStartup({ status: 'unavailable', errorCode: 'timeout' });");
  await settleStartupUpdateNotice();
  h.run("manualCheck = async () => { throw new Error('raw-private-error-marker'); };");

  await h.element('updates-check').listeners.click();

  const notice = h.element('updates-notice');
  const visibleText = notice.textContent + '\n' + notice.title + '\n' + h.element('updates-status').textContent;
  assert.equal(notice.textContent, 'Updates unavailable');
  assert.equal(notice.title, 'The release check failed or timed out. Open Settings to retry.');
  assert.equal(h.element('updates-status').textContent, notice.title);
  assert.doesNotMatch(visibleText, /raw-private-error-marker/);
  assert.equal(h.element('updates-status').dataset.updateCheckState, 'unavailable');
  assert.equal(notice.dataset.startupCheckState, 'unavailable');
  assert.equal(notice.dataset.errorCode, 'timeout');
  assert.equal(h.run('startupCalls'), 1);
  assert.equal(h.run('manualCalls'), 1);
});

test('manual click takes precedence while pending and after an error, including a retry after available', async () => {
  const pending = manualUpdateStateHarness();
  pending.run("manualCheck = () => new Promise(resolve => { resolveManual = resolve; });");
  const pendingManual = pending.element('updates-check').listeners.click();
  assert.equal(pending.element('updates-notice').textContent, 'Checking for updates…');
  assert.equal(pending.element('updates-status').textContent, 'Checking GitHub releases…');

  pending.run("resolveStartup({ status: 'checked', options: { stable: null } });");
  await settleStartupUpdateNotice();
  assert.equal(pending.element('updates-notice').textContent, 'Checking for updates…');
  assert.equal(pending.element('updates-status').textContent, 'Checking GitHub releases…');
  assert.equal(pending.element('updates-notice').dataset.startupCheckState, 'checked');
  assert.equal(pending.element('updates-notice').dataset.errorCode, '');

  pending.run("resolveManual({ status: 'available', version: 'v0.1.1', notes: 'Release notes' });");
  await pendingManual;
  assert.equal(pending.element('updates-notice').textContent, 'Update available');
  assert.match(pending.element('updates-status').textContent, /Stable: v0.1.1 is available/);
  assert.equal(pending.run('startupCalls'), 1);
  assert.equal(pending.run('manualCalls'), 1);

  const repeated = manualUpdateStateHarness();
  repeated.run("manualCheck = async () => ({ status: 'available', version: 'v0.1.1', notes: 'Release notes' });");
  await repeated.element('updates-check').listeners.click();
  assert.equal(repeated.element('updates-notice').textContent, 'Update available');
  repeated.run("manualCheck = () => new Promise((resolve, reject) => { resolveManual = resolve; rejectManual = reject; });");
  const repeatedManual = repeated.element('updates-check').listeners.click();
  assert.equal(repeated.element('updates-notice').textContent, 'Checking for updates…');
  repeated.run("rejectManual(new Error('raw-private-error-marker'));");
  await repeatedManual;

  const notice = repeated.element('updates-notice');
  const visibleText = notice.textContent + '\n' + notice.title + '\n' + repeated.element('updates-status').textContent;
  assert.equal(notice.textContent, 'Updates unavailable');
  assert.equal(repeated.element('updates-status').textContent, notice.title);
  assert.doesNotMatch(visibleText, /raw-private-error-marker/);

  repeated.run("resolveStartup({ status: 'checked', options: { stable: null } });");
  await settleStartupUpdateNotice();
  assert.equal(notice.textContent, 'Updates unavailable');
  assert.equal(repeated.element('updates-status').textContent, notice.title);
  assert.equal(notice.dataset.startupCheckState, 'checked');
  assert.equal(notice.dataset.errorCode, '');
  assert.equal(repeated.element('updates-status').dataset.updateCheckState, 'unavailable');
  assert.equal(repeated.run('startupCalls'), 1);
  assert.equal(repeated.run('manualCalls'), 2);
});
