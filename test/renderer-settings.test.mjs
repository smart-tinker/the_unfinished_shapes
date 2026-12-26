import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { rendererHarness } from './support/renderer-harness.mjs';

function settingsHarness(controlState) {
  const h = rendererHarness();
  Object.assign(h.context, { window: { confirm: () => true } });
  const state = JSON.stringify(controlState);
  h.run(`let settings = { workspacePath: '/old-workspace', codexPath: '/codex', serverUrl: 'http://world-a', token: 'session-token', threadId: 'game-thread' };
let connected = true, busy = false, settingsGeneration = 0, worldRevision = 1, objectSnapshot = '', worldState = {}, meId = 'player';
let playerPosition = { x: 1, y: 0, z: 1 }, playerVelocityY = 0, jumpRequested = false, lastPosition = '', latestStateRevision = 1, localMovementVersion = 0;
let scene = null, calls = [], moveStarts = new Map(), movePreview = null, dragCandidate = null, cancelCount = 0, inspectorDirty = false, editing = false;
function cancelMovePreview() { movePreview = null; dragCandidate = null; cancelCount++; }
const liveControls = ${state};
const bridge = {
  readAgentControls: async threadId => { calls.push('read:' + threadId); return liveControls; },
  disconnectCodex: async () => calls.push('disconnect'),
  connectCodex: async () => { calls.push('connect'); return { threadId: 'game-thread', resumed: true }; },
  saveSettings: async () => calls.push('save'),
};
function updateChatControls() {}
async function poll() { calls.push('poll'); }
let lampBuildAccessUpdateCount=0;
function updateLampBuildAccess() { lampBuildAccessUpdateCount++; }`);
    h.load('function readSettings() {', 'const updateStatus');
  h.element('workspace').value = '/new-workspace';
  h.element('codex').value = '/codex';
  h.element('server-url').value = 'http://world-a';
  h.element('token').value = 'session-token';
  return h;
}

test('connection settings cannot switch worlds while an object update is pending', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, pendingApprovals: 0, goalSupported: true, goal: null });
  h.run('editing = true');
  await assert.rejects(h.run('saveSettings()'), /object update|Apply|finish/i);
  assert.equal(h.run('JSON.stringify(calls)'), '[]', 'the pending Apply is not disconnected or abandoned');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
});

test('changing workspace is blocked while a native Goal is active', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, goalSupported: true, pendingApprovals: 0, goal: { id: 'goal-1', status: 'active' } });
  await assert.rejects(h.run('saveSettings()'), /Goal|pause|wait/i);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
  assert.equal(h.run('settings.threadId'), 'game-thread');
  h.run("movePreview = { objectId: 'shape-1' }");
  await assert.rejects(h.run('saveSettings()'), /Goal|pause|wait/i);
  assert.equal(h.run('cancelCount'), 0, 'a rejected connection change preserves the local proposal');
  assert.ok(h.run('movePreview'));
});

test('changing workspace is blocked while a paused Goal still has a running turn', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'active', turnId: 'turn-1', goalSupported: true, pendingApprovals: 0, goal: { id: 'goal-1', status: 'paused' } });
  await assert.rejects(h.run('saveSettings()'), /Goal|turn|wait/i);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
});

test('changing workspace is blocked while a paused Goal would be orphaned', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, goalSupported: true, pendingApprovals: 0, goal: { id: 'goal-1', status: 'paused' } });
  await assert.rejects(h.run('saveSettings()'), /Goal|clear|wait/i);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
});

test('changing workspace is blocked while Codex has a pending approval', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'active', turnId: 'turn-1', goalSupported: true, pendingApprovals: 1, goal: null });
  await assert.rejects(h.run('saveSettings()'), /approval|wait|idle/i);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
});

test('changing workspace is blocked if native conversation state cannot be confirmed', async () => {
  const h = settingsHarness({ connected: false, threadId: null });
  await assert.rejects(h.run('saveSettings()'), /Codex|conversation|confirm|connected/i);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
});

test('changing workspace is blocked when native Goal support cannot be confirmed', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, pendingApprovals: 0, goalSupported: null, goal: null });
  await assert.rejects(h.run('saveSettings()'), /verify|Goal/i);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
  assert.equal(h.run('settings.threadId'), 'game-thread');
});

test('an idle conversation can disconnect when native Goals are confirmed unsupported', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, pendingApprovals: 0, goalSupported: false, goal: null });
  await h.run('saveSettings()');
  assert.equal(h.run('settings.workspacePath'), '/new-workspace');
  assert.equal(h.run('settings.threadId'), '');
});

for (const [kind, setup] of [
  ['move preview', "movePreview = { objectId: 'shape-1' }"],
  ['inspector edits', 'inspectorDirty = true'],
]) {
  test(`declining a connection change preserves ${kind}`, async () => {
    const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, pendingApprovals: 0, goalSupported: true, goal: null });
    h.run(setup);
    let prompt = '';
    h.context.window.confirm = message => { prompt = message; return false; };
    await assert.rejects(h.run('saveSettings()'), /cancel|discard|preserved/i);
    assert.match(prompt, /unapplied|draft|world/i);
    assert.equal(h.run('settings.workspacePath'), '/old-workspace');
    assert.equal(h.run('settings.threadId'), 'game-thread');
    assert.equal(h.run('cancelCount'), 0);
    assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
    if (kind === 'move preview') assert.ok(h.run('movePreview'));
    else assert.equal(h.run('inspectorDirty'), true);
  });
}

test('an idle conversation can disconnect after fresh state confirms no active Goal or turn', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', goalSupported: true, pendingApprovals: 0, turnId: null, goal: null });
  h.run("movePreview = { objectId: 'shape-1' }");
  await h.run('saveSettings()');
  assert.equal(h.run('settings.workspacePath'), '/new-workspace');
  assert.equal(h.run('settings.threadId'), '');
  assert.equal(h.run('cancelCount'), 1, 'a confirmed connection change discards the local proposal');
  assert.equal(h.run('movePreview'), null);
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread","disconnect","save","poll"]');
  assert.equal(h.run('lampBuildAccessUpdateCount'), 1, 'settings reset refreshes lamp access once');
});


for (const lost of [false,true]) test('OpenCode Apply survives settings saves with '+(lost?'unknown':'confirmed')+' result',async()=>{
  const h=settingsHarness(null);
  h.run('connected=false; settings.threadId=""; scene={remove(){}};');
  h.element('workspace').value='/old-workspace';
  h.load('function setupOpenCode()', 'try { initScene();');
  let attempts=0;
  const reply=Promise.withResolvers();
  Object.assign(h.context,{
    buildGhost:()=>({mesh:{}}),disposeGroup:()=>{},
    invoke:async(action,value)=>{
      if(action==='start')return {id:'preview-1',preview:{}};
      if(action==='apply' && value.id==='preview-1'){attempts++;return reply.promise;}
      throw Error('Unexpected decision');
    },
  });
  h.run('bridge.openCode=invoke; resetOpenCode=setupOpenCode();');
  const consent=h.element('oc-consent'),send=h.element('oc-send'),apply=h.element('oc-apply'),status=h.element('oc-status');
  consent.checked=true;consent.onchange();
  await send.onclick();
  const pending=apply.onclick();
  try {
    assert.equal(attempts,1);
    h.run('scene=null');
    h.element('codex').value='/new-codex';
    await h.run('saveSettings()');
    assert.match(status.textContent,/Applying once/);
    await apply.onclick();
    assert.ok(send.disabled && consent.disabled);
  } finally {
    if(lost)reply.reject(Error('reply lost'));else reply.resolve('block-1');
    await pending;
  }
  await h.run('saveSettings()');
  assert.match(status.textContent,lost?/Local Apply unconfirmed/:/Built local block block-1/);
  assert.ok(send.disabled && consent.disabled && apply.hidden);
  await apply.onclick();
  assert.equal(attempts,1);
});

test('a disconnected Codex path can be changed while preserving the saved conversation', async () => {
  const h = settingsHarness(null);
  h.run('connected = false');
  h.element('workspace').value = '/old-workspace';
  h.element('codex').value = '/new-codex';
  await h.run('saveSettings()');
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(calls)')), ['disconnect', 'save', 'poll']);
  assert.equal(h.run('settings.codexPath'), '/new-codex');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
  assert.equal(h.run('settings.threadId'), 'game-thread');
});

test('a disconnected saved conversation cannot change world or workspace settings while state is unknown', async () => {
  const h = settingsHarness(null);
  h.run('connected = false');
  h.element('workspace').value = '/new-workspace';
  await assert.rejects(h.run('saveSettings()'), /Reconnect Codex before changing world or workspace settings/i);
  assert.equal(h.run('JSON.stringify(calls)'), '[]');
  assert.equal(h.run('settings.workspacePath'), '/old-workspace');
  assert.equal(h.run('settings.threadId'), 'game-thread');
});

test('a disconnected saved conversation cannot combine Codex recovery with world settings changes', async () => {
  const h = settingsHarness(null);
  h.run('connected = false');
  h.element('workspace').value = '/old-workspace';
  h.element('codex').value = '/new-codex';
  h.element('server-url').value = 'http://world-b';
  await assert.rejects(h.run('saveSettings()'), /Reconnect Codex before changing world or workspace settings/i);
  assert.equal(h.run('JSON.stringify(calls)'), '[]');
  assert.equal(h.run('settings.codexPath'), '/codex');
  assert.equal(h.run('settings.threadId'), 'game-thread');
});

test('changing Codex path while connected still requires a verified idle conversation', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'active', turnId: 'turn-1', pendingApprovals: 0, goalSupported: true, goal: null });
  h.element('workspace').value = '/old-workspace';
  h.element('codex').value = '/new-codex';
  await assert.rejects(h.run('saveSettings()'), /wait for Codex to become idle/i);
  assert.equal(h.run('settings.codexPath'), '/codex');
  assert.equal(h.run('settings.threadId'), 'game-thread');
});

test('reconnect requires a verified idle Codex conversation even when settings are unchanged', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'unknown', turnId: null, pendingApprovals: 0, goalSupported: true, goal: null });
  h.element('workspace').value = '/old-workspace';
  h.element('settings').close = () => {};
  h.context.addMessage = () => {};
  await h.element('settings-form').listeners.submit({ preventDefault() {} });
  assert.equal(h.run('JSON.stringify(calls)'), '["read:game-thread"]');
  assert.match(h.element('settings-message').textContent, /activity could not be verified|safely reconnect/i);
  assert.equal(h.run('settings.threadId'), 'game-thread');
});

test('Codex-reported errors keep a safe recovery action visible', () => {
  const h = rendererHarness();
  const recovery = h.element('settings-codex-recovery');
  h.context.connected = true;
  h.run("setAgentStatus('Codex reported an error')");
  assert.equal(h.element('settings-codex-status').textContent, 'Codex reported an error');
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /Agent Controls/i);
  assert.match(recovery.textContent, /saved conversation stays intact/i);
});

test('Codex recovery guidance follows the live connection state', () => {
  const h = rendererHarness();
  const recovery = h.element('settings-codex-recovery');
  h.context.connected = true;
  h.run("setAgentStatus('Connected · idle')");
  assert.equal(h.element('settings-codex-status').textContent, 'Connected · idle');
  assert.equal(recovery.hidden, true);
  h.run("setAgentStatus('Connected · activity unknown')");
  assert.equal(recovery.hidden, false);
  assert.match(recovery.textContent, /activity.*unknown/i);
  h.context.connected = false;
  h.run("setAgentStatus('Codex disconnected')");
  assert.equal(h.element('settings-codex-status').textContent, 'Codex disconnected');
  assert.equal(recovery.hidden, false);
});

test('opening Settings clears stale connection progress, preserves errors, and syncs recovery guidance', () => {
  const h = rendererHarness();
  let opens = 0;
  h.context.connected = true;
  h.context.busy = false;
  h.context.goalMessageContextId = null;
  h.context.agentControlState = { threadStatus: 'idle' };
  h.element('settings').showModal = () => { opens++; };
  h.element('settings-codex-recovery').hidden = false;
  h.element('settings-message').textContent = 'Connecting to your Codex app-server…';
  h.load('function openSettings()', 'function readSettings() {');
  h.element('settings-open').listeners.click();
  assert.equal(h.element('settings-message').textContent, '');
  assert.equal(h.element('settings-codex-recovery').hidden, true);
  assert.equal(opens, 1);
  h.context.agentControlState = null;
  h.element('settings-open').listeners.click();
  assert.equal(h.element('settings-codex-status').textContent, 'Connected · activity unknown');
  assert.equal(h.element('settings-codex-recovery').hidden, false);
  assert.equal(opens, 2);
  h.context.agentControlState = { threadStatus: 'idle' };
  h.element('settings-message').textContent = 'World settings could not be saved';
  h.element('settings-open').listeners.click();
  assert.equal(h.element('settings-message').textContent, 'World settings could not be saved');
  assert.equal(h.element('settings-codex-recovery').hidden, true);
  assert.equal(opens, 3);
  h.context.connected = false;
  h.element('settings-message').textContent = 'Codex executable is unavailable';
  h.element('settings-codex-recovery').hidden = true;
  h.element('updates-notice').listeners.click();
  assert.equal(h.element('settings-message').textContent, 'Codex executable is unavailable');
  assert.equal(h.element('settings-codex-recovery').hidden, false);
  assert.equal(opens, 4);
});


test('saving world settings reports feedback in the World section', async () => {
  const h = settingsHarness({ connected: true, threadId: 'game-thread', threadStatus: 'idle', turnId: null, pendingApprovals: 0, goalSupported: true, goal: null });
  h.element('workspace').value = '/old-workspace';
  h.load("$('save-world').addEventListener", "$('settings-form').addEventListener");
  await h.element('save-world').listeners.click();
  assert.equal(h.element('world-message').textContent, 'World settings saved. Access token is kept only for this session.');
  assert.equal(h.element('settings-message').textContent, '');
});


test('Cancel discards uncommitted settings values without saving them', () => {
  const h = rendererHarness();
  h.run(`let settings = { workspacePath: '/saved-workspace', codexPath: '/saved-codex', serverUrl: 'http://saved-world', token: 'saved-token', lightingQuality: 'reduced' };
let connected = false;`);
  h.load('let pendingCodexSelection = null;', 'function readSettings() {');
  let closeEvents = 0;
  h.element('settings').close = () => {
    closeEvents++;
    h.element('settings').listeners.close?.();
  };
  h.element('workspace').value = '/unsaved-workspace';
  h.element('codex').value = '/unsaved-codex';
  h.element('server-url').value = 'http://unsaved-world';
  h.element('token').value = 'unsaved-token';
  h.element('lighting-quality').value = 'full';
  h.element('update-distribution').value = 'portable';
  h.element('new-game-thread').checked = true;

  h.element('settings-close').listeners.click();

  assert.equal(closeEvents, 1);
  assert.equal(h.element('workspace').value, '/saved-workspace');
  assert.equal(h.element('codex').value, '/saved-codex');
  assert.equal(h.element('server-url').value, 'http://saved-world');
  assert.equal(h.element('token').value, 'saved-token');
  assert.equal(h.element('lighting-quality').value, 'reduced');
  assert.equal(h.element('update-distribution').value, 'installer');
  assert.equal(h.element('new-game-thread').checked, false);
});

test('Cancel and Escape discard a Codex selection hint and allow a fresh selection', async () => {
  const candidates = [
    { label: 'Codex Desktop', path: 'C:\\fixture\\desktop.exe' },
    { label: 'Codex CLI', path: 'C:\\fixture\\cli.exe' },
  ];
  const { h, calls } = codexSearchHarness({ candidates, hints: ['Search warning'], incomplete: true });
  h.run("let settings = { workspacePath: '/saved-workspace', codexPath: '/saved-codex', serverUrl: 'http://saved-world', token: 'saved-token', lightingQuality: 'reduced' }; let connected = false; refreshAgentStatus = () => {};");
  h.load('function openSettings()', 'function readSettings() {');
  const dialog = h.element('settings');
  dialog.showModal = () => { dialog.open = true; };
  let closeEvents = 0;
  dialog.close = () => { closeEvents++; dialog.open = false; dialog.listeners.close?.(); };
  const warning = 'Codex executable is unavailable.';
  h.element('settings-message').textContent = warning;

  h.element('settings-open').listeners.click();
  await h.element('find-codex').listeners.click();
  assert.equal(h.element('codex-search-status').textContent.includes('results may be incomplete'), true);
  let choices = h.element('codex-results').children.filter(node => node.tagName === 'BUTTON');
  choices[0].listeners.click();
  assert.equal(h.element('settings-message').textContent.includes(candidates[0].path), false);
  assert.equal(h.element('settings-message').textContent, 'Selected Codex Desktop. Connect to use it.');
  assert.equal(h.run('settings.codexPath'), '/saved-codex');

  h.element('settings-close').listeners.click();
  assert.equal(closeEvents, 1);
  assert.equal(h.element('codex').value, '/saved-codex');
  assert.equal(h.element('settings-message').textContent, warning);
  assert.equal(h.element('codex-search-status').textContent.includes('results may be incomplete'), true);
  assert.equal(h.element('codex-results').children.some(node => node.textContent === 'Search warning'), true);

  h.element('settings-open').listeners.click();
  await h.element('find-codex').listeners.click();
  choices = h.element('codex-results').children.filter(node => node.tagName === 'BUTTON');
  choices[1].listeners.click();
  assert.equal(h.element('codex').value, candidates[1].path);
  assert.equal(h.element('settings-message').textContent, 'Selected Codex CLI. Connect to use it.');
  assert.equal(h.element('settings-message').textContent.includes(candidates[1].path), false);

  const escape = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  dialog.listeners.cancel?.(escape);
  if (!escape.defaultPrevented) dialog.close();
  assert.equal(closeEvents, 2);
  assert.equal(h.element('codex').value, '/saved-codex');
  assert.equal(h.element('settings-message').textContent, warning);
  assert.equal(h.run('settings.codexPath'), '/saved-codex');
  assert.deepEqual(calls, ['find', 'find']);
});

test('settings Codex results stay in the outer dialog scroll area', async () => {
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
  const rule = css.match(/#settings \.codex-results\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /max-height\s*:\s*none/);
  assert.match(rule, /overflow\s*:\s*visible/);
});

test('Settings keeps update verification details in a native disclosure', async () => {
  const html = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<details><summary>How update verification works</summary><p class="muted small">TUS checks published GitHub releases and verifies the package digest and build provenance before it can be opened.</p></details>'));
});


function codexSearchHarness(result, failure = null) {
  const h = rendererHarness();
  const calls = [];
  h.context.window.tus = {
    findCodex: async () => { calls.push('find'); if (failure) throw failure; return result; },
    connectCodex: async () => { calls.push('connect'); },
  };
  h.context.bridge = h.context.window.tus;
  h.load('let pendingCodexSelection = null;', "for(const [button,kind,input]");
  return { h, calls };
}

test('Codex search distinguishes a complete empty result from an incomplete search', async () => {
  for (const [incomplete, expected] of [
    [false, 'No candidate was found in the searched locations. Choose a file manually.'],
    [true, 'Search incomplete; no candidate was confirmed. Choose a file manually.'],
  ]) {
    const { h } = codexSearchHarness({ candidates: [], hints: [], incomplete });
    await h.element('find-codex').listeners.click();
    assert.equal(h.element('codex-search-status').textContent, expected);
    assert.equal(h.element('codex-results').children.length, 0);
    assert.equal(h.element('find-codex').disabled, false);
  }
});

test('multiple Codex results keep paths collapsed and selecting a candidate does not connect', async () => {
  const candidates = [
    { label: 'Codex CLI', path: 'C:\\Users\\Player\\AppData\\Local\\OpenAI\\codex.exe' },
    { label: 'Codex Desktop', path: 'C:\\Users\\Player\\AppData\\Local\\Programs\\Codex\\resources\\codex.exe' },
  ];
  const { h, calls } = codexSearchHarness({ candidates, hints: ['Windows warning'], incomplete: true });
  await h.element('find-codex').listeners.click();
  const results = h.element('codex-results');
  const buttons = results.children.filter(node => node.tagName === 'BUTTON');
  const disclosures = results.children.filter(node => node.tagName === 'DETAILS');
  assert.equal(h.element('codex-search-status').textContent, 'Some locations could not be checked; results may be incomplete. Select a candidate or choose a file manually.');
  assert.deepEqual(buttons.map(node => node.textContent), ['Select Codex CLI', 'Select Codex Desktop']);
  assert.ok(buttons.every(node => node.type === 'button'));
  assert.equal(disclosures.length, 2);
  for (let i = 0; i < disclosures.length; i++) {
    assert.equal(disclosures[i].open, false);
    assert.equal(disclosures[i].children[0].tagName, 'SUMMARY');
    assert.equal(disclosures[i].children[0].textContent, 'Show full local path');
    assert.equal(disclosures[i].children[1].textContent, candidates[i].path);
    assert.equal(buttons[i].textContent.includes(candidates[i].path), false);
  }
  buttons[1].listeners.click();
  assert.equal(h.element('codex').value, candidates[1].path);
  assert.equal(h.element('settings-message').textContent, 'Selected Codex Desktop. Connect to use it.');
  assert.deepEqual(calls, ['find']);
  assert.equal(results.children.some(node => node.textContent === 'Windows warning'), true);
});

test('Codex search errors show a short recovery action without exposing raw error paths', async () => {
  const privatePath = 'C:\\Users\\Player\\Private\\codex.exe';
  const { h, calls } = codexSearchHarness(null, new Error(privatePath));
  await h.element('find-codex').listeners.click();
  assert.equal(h.element('codex-search-status').textContent, 'Search could not finish. Choose a file manually or try again.');
  assert.equal(h.element('codex-search-status').textContent.includes(privatePath), false);
  assert.equal(h.element('codex-results').children.length, 0);
  assert.equal(h.element('find-codex').disabled, false);
  assert.deepEqual(calls, ['find']);
});


test('failed Codex connection restores only submitter focus after disable blur', async () => {
  const friendly = 'Could not access Codex. Check the executable path and permissions, then select Connect again.';
  const cases = [
    {
      errorMessage: "Error invoking remote method 'codex:connect': Error: Codex executable could not be accessed. Check the selected path and permissions.",
      expectedMessage: friendly, initialFocus: 'connect', expectedFocus: 'connect',
    },
    {
      errorMessage: 'Workspace connection failed for another reason',
      expectedMessage: 'Workspace connection failed for another reason',
      initialFocus: 'connect', moveFocus: 'codex', expectedFocus: 'codex',
    },
    {
      errorMessage: 'Workspace connection failed for another reason',
      expectedMessage: 'Workspace connection failed for another reason',
      initialFocus: 'workspace', expectedFocus: 'workspace',
    },
    {
      errorMessage: 'Workspace connection failed for another reason',
      expectedMessage: 'Workspace connection failed for another reason',
      initialFocus: 'connect', closeBeforeFailure: true, expectedFocus: 'body',
    },
    { success: true, initialFocus: 'connect', expectedFocus: 'body' },
  ];
  for (const scenario of cases) {
    const h = settingsHarness({ connected: false, threadId: 'game-thread', threadStatus: 'idle', turnId: null, pendingApprovals: 0, goalSupported: true, goal: null });
    h.run('connected = false');
    h.element('workspace').value = '/old-workspace';
    h.element('codex').value = '/codex';
    h.element('new-game-thread').checked = false;
    const message = h.element('settings-message');
    let scrollOptions = null;
    message.scrollIntoView = options => { scrollOptions = options; };
    const body = {};
    h.context.document.body = body;
    const connect = h.element('connect');
    let disabled = connect.disabled;
    Object.defineProperty(connect, 'disabled', {
      configurable: true,
      get() { return disabled; },
      set(value) {
        disabled = value;
        if (value && h.context.document.activeElement === connect) h.context.document.activeElement = body;
      },
    });
    connect.focus = () => { if (!disabled) h.context.document.activeElement = connect; };
    const settings = h.element('settings');
    settings.open = true;
    settings.close = function() { this.open = false; };
    h.context.addMessage = () => {};
    let signalConnectStarted;
    const connectStarted = new Promise(resolve => { signalConnectStarted = resolve; });
    h.context.signalConnectStarted = signalConnectStarted;
    h.context.finishConnect = null;
    h.run("bridge.connectCodex = function() { return new Promise(function(resolve, reject) { calls.push('connect'); globalThis.finishConnect = { resolve, reject }; globalThis.signalConnectStarted(); }); };");
    h.context.document.activeElement = h.element(scenario.initialFocus);
    const submission = h.element('settings-form').listeners.submit({ preventDefault() {} });
    await Promise.race([connectStarted,submission.then(()=>{throw Error('Submission ended before Connect');})]);
    assert.equal(connect.disabled, true);
    assert.equal(h.context.document.activeElement, scenario.initialFocus === 'connect' ? body : h.element(scenario.initialFocus), 'disabling Connect models the browser blur');
    if (scenario.moveFocus) h.context.document.activeElement = h.element(scenario.moveFocus);
    if (scenario.closeBeforeFailure) settings.open = false;
    if (scenario.success) h.context.finishConnect.resolve({ threadId: 'game-thread', resumed: true });
    else h.context.finishConnect.reject(new Error(scenario.errorMessage));
    await submission;
    if (!scenario.success) {
      assert.equal(message.textContent, scenario.expectedMessage);
      assert.equal(scrollOptions?.block, 'nearest');
    }
    assert.equal(connect.disabled, false);
    assert.equal(
      h.context.document.activeElement,
      scenario.expectedFocus === 'body' ? body : h.element(scenario.expectedFocus),
    );
    assert.equal(h.run("calls.filter(call => call === 'connect').length"), 1, 'the failed submission is not retried');
    assert.equal(h.run('settings.threadId'), 'game-thread');
    assert.equal(h.element('new-game-thread').checked, false);
  }
});

test('Settings shows only the confirmed runtime for the current Codex conversation', () => {
  const h = rendererHarness();
  h.context.goalMessageContextId = null;
  h.context.busy = false;
  h.context.settings = { threadId: 'current' };
  h.context.connected = true;
  const label = h.element('settings-codex-runtime');
  const state = { connected: true, threadId: 'current', runtime: { name: 'Codex', version: '0.167.0' } };
  h.context.agentControlState = state;
  h.run('refreshAgentStatus()');
  assert.equal(label.textContent, 'Runtime: Codex 0.167.0');
  assert.equal(label.hidden, false);
  for (const next of [
    null, { ...state, connected: false }, { ...state, threadId: 'previous' },
    { ...state, runtime: null }, { ...state, runtime: { name: 'Codex', version: '' } },
    { ...state, runtime: { name: 'C:\\private\\codex.exe', version: '1.0' } },
    { ...state, runtime: { name: 'Codex', version: '/private/path' } },
  ]) {
    h.context.agentControlState = next;
    h.run('refreshAgentStatus()');
    assert.equal(label.textContent, '');
    assert.equal(label.hidden, true);
  }
  h.context.agentControlState = state;
  h.context.settings.threadId = 'next';
  h.run('refreshAgentStatus()');
  assert.equal(label.hidden, true, 'a previous conversation cannot supply the new runtime');
  h.context.settings.threadId = 'current';
  h.context.connected = false;
  h.run('refreshAgentStatus()');
  assert.equal(label.hidden, true);
});
