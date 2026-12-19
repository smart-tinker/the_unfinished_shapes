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
    "let startupCalls = 0, manualCalls = 0, resolveStartup;",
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

test('manual none and available replace a startup timeout notice without changing startup diagnostics or adding checks', async () => {
  const cases = [
    {
      manual: "manualCheck = async () => ({ status: 'none', currentVersion: '0.1.0' });",
      notice: 'No stable release',
      status: 'No stable release has been published yet.',
      version: null,
      updateCheckState: 'none',
    },
    {
      manual: "manualCheck = async () => ({ status: 'available', version: 'v0.1.1', notes: 'Release notes' });",
      notice: 'Update available',
      status: 'Stable: v0.1.1 is available.',
      version: 'v0.1.1',
      updateCheckState: 'available',
    },
  ];
  const actual = [];

  for (const scenario of cases) {
    const h = manualUpdateStateHarness();
    h.run("resolveStartup({ status: 'unavailable', errorCode: 'timeout' });");
    await settleStartupUpdateNotice();
    assert.equal(h.element('updates-notice').textContent, 'Updates unavailable');

    h.run(scenario.manual);
    await h.element('updates-check').listeners.click();

    const notice = h.element('updates-notice');
    const status = h.element('updates-status').textContent;
    actual.push({
      noticeText: notice.textContent,
      noticeVisible: !notice.hidden,
      noticeTitleHasManualVersion: scenario.version === null || notice.title.includes(scenario.version),
      statusMatches: scenario.version === null ? status === scenario.status : status.includes(scenario.status),
      updateCheckState: h.element('updates-status').dataset.updateCheckState,
      startupCheckState: notice.dataset.startupCheckState,
      errorCode: notice.dataset.errorCode,
      startupCalls: h.run('startupCalls'),
      manualCalls: h.run('manualCalls'),
    });
  }

  assert.deepEqual(actual, [
    {
      noticeText: 'No stable release',
      noticeVisible: true,
      noticeTitleHasManualVersion: true,
      statusMatches: true,
      updateCheckState: 'none',
      startupCheckState: 'unavailable',
      errorCode: 'timeout',
      startupCalls: 1,
      manualCalls: 1,
    },
    {
      noticeText: 'Update available',
      noticeVisible: true,
      noticeTitleHasManualVersion: true,
      statusMatches: true,
      updateCheckState: 'available',
      startupCheckState: 'unavailable',
      errorCode: 'timeout',
      startupCalls: 1,
      manualCalls: 1,
    },
  ]);
});

test('a late startup timeout cannot overwrite a completed manual result', async () => {
  const h = manualUpdateStateHarness();
  h.run("manualCheck = async () => ({ status: 'available', version: 'v0.1.1', notes: 'Release notes' });");
  await h.element('updates-check').listeners.click();
  const manualStatus = h.element('updates-status').textContent;

  h.run("resolveStartup({ status: 'unavailable', errorCode: 'timeout' });");
  await settleStartupUpdateNotice();

  const notice = h.element('updates-notice');
  assert.deepEqual({
    noticeText: notice.textContent,
    noticeTitleHasManualVersion: notice.title.includes('v0.1.1'),
    statusPreserved: h.element('updates-status').textContent === manualStatus,
    startupCheckState: notice.dataset.startupCheckState,
    errorCode: notice.dataset.errorCode,
    startupCalls: h.run('startupCalls'),
    manualCalls: h.run('manualCalls'),
  }, {
    noticeText: 'Update available',
    noticeTitleHasManualVersion: true,
    statusPreserved: true,
    startupCheckState: 'unavailable',
    errorCode: 'timeout',
    startupCalls: 1,
    manualCalls: 1,
  });
});

test('a failed manual check stays unavailable and preserves startup failure diagnostics', async () => {
  const h = manualUpdateStateHarness();
  h.run("resolveStartup({ status: 'unavailable', errorCode: 'timeout' });");
  await settleStartupUpdateNotice();
  h.run("manualCheck = async () => { throw new Error('manual request timed out'); };");

  await h.element('updates-check').listeners.click();

  assert.match(h.element('updates-status').textContent, /manual request timed out/);
  assert.doesNotMatch(h.element('updates-status').textContent, /No stable release/);
  assert.equal(h.element('updates-status').dataset.updateCheckState, 'unavailable');
  assert.equal(h.element('updates-notice').dataset.startupCheckState, 'unavailable');
  assert.equal(h.element('updates-notice').dataset.errorCode, 'timeout');
  assert.equal(h.run('startupCalls'), 1);
  assert.equal(h.run('manualCalls'), 1);
});
