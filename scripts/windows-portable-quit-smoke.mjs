import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright-core';
import { withConnectedWindowClose } from './quit-prompt-acceptance.mjs';

const run = promisify(execFile);

// CodexBridge starts <executable> app-server in the selected workspace.
// Run only the runner's Node and this isolated stdio fixture. Never record RPC payloads.
function controlledServer() {
  const fs = require('node:fs');
  const thread = { id: 'portable-error-fixture', status: { type: 'idle' } };
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id } = JSON.parse(line);
    if (method === 'initialized') return;
    fs.appendFileSync('calls', method + '\n');
    const reply = result => console.log(JSON.stringify({ id, result }));
    switch (method) {
      case 'initialize': return reply({ serverInfo: { name: 'Fixture', version: '1.0' } });
      case 'thread/start':
      case 'thread/read': return reply({ thread });
      case 'model/list': return reply({ data: [] });
      case 'thread/goal/get': return reply({ goal: null });
      case 'turn/start':
        thread.status.type = 'systemError';
        return console.log(JSON.stringify({ id, error: { code: -32000, message: 'workspace routing discovery failed' } }));
      default: throw new Error('Unexpected fixture request');
    }
  });
}

async function world(page) {
  return page.evaluate(async () => {
    const settings = await window.tus.loadSettings();
    const state = await window.tus.request({ ...settings, path: '/state' });
    return { url: settings.serverUrl, id: state.worldId, thread: settings.threadId };
  });
}

async function snapshot(profile) {
  return Promise.all(['settings.json', 'world.json'].map(name => readFile(path.join(profile, name), 'utf8')));
}

async function assertTurnUnknown(page) {
  await page.locator('#agent-controls-open').click();
  await page.waitForFunction(() =>
    document.querySelector('#agent-controls-status').textContent === 'Codex reported a conversation error.' &&
    document.querySelector('#agent-controls-turn').textContent === 'Unknown');
  assert.ok(await page.evaluate(async () => {
    const state = await window.tus.readAgentControls('portable-error-fixture');
    return state.connected && state.threadStatus === 'systemError' && state.turnId === null &&
      state.pendingApprovals === 0 && state.goalSupported === true && state.goal === null;
  }), 'live app-server reports systemError without a turn, approval or Goal');
  await page.locator('#agent-controls-close').click();
}

async function exitCleanly(child, verify = async () => {}) {
  let timer;
  try {
    await Promise.race([
      (async () => {
        const code = child.exitCode !== null || child.signalCode !== null ? child.exitCode : (await once(child, 'exit'))[0];
        assert.equal(code, 0, 'portable main process exited cleanly');
        await verify();
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Portable shutdown exceeded 15 seconds')), 15000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function childProcesses(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $all=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name; " +
    'function Get-ChildrenOf($parent) { foreach ($p in $all) { if ($p.ParentProcessId -eq $parent) { ' +
    '$p | Select-Object ProcessId,Name; Get-ChildrenOf $p.ProcessId } } }; ' +
    'ConvertTo-Json -Compress -InputObject @(Get-ChildrenOf ' + pid + ')'], { windowsHide: true, timeout: 10000 });
  return JSON.parse(stdout);
}

// A blocked Electron evaluation, dialog or inherited pipe must not hold the installer job.
async function cleanupTree(child) {
  if (!child.pid) return;
  const pid = child.pid;
  // Only target a still-live child we launched. Never kill individual PIDs from a snapshot.
  let failed = false;
  const before = await childProcesses(pid).catch(() => { failed = true; return []; });
  if (child.exitCode === null && child.signalCode === null) {
    try {
      await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 10000, windowsHide: true });
    } catch { failed = true; }
  }
  const remaining = await childProcesses(pid);
  for (const id of [pid, ...before.map(p => p.ProcessId)]) {
    assert.throws(() => process.kill(id, 0), { code: 'ESRCH' });
  }
  assert.ok(!failed && remaining.length === 0, 'portable process cleanup was not confirmed');
}

export async function portableQuitAcceptance(executablePath, work) {
  const worker = fork(new URL(import.meta.url), ['--portable-quit-worker', executablePath, work],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  let phase = 'worker-start', timer;
  worker.on('message', value => {
    if (typeof value === 'string' && /^[a-z0-9-]{1,48}$/.test(value)) {
      phase = value;
      console.log('TUS_PORTABLE_QUIT: ' + phase);
    }
  });
  try {
    // Wait for the worker exit, never for EOF on a descendant's stdio.
    const [code] = await Promise.race([
      // A worker reporting failure may still have open Playwright handles.
      new Promise((_, reject) => worker.on('message', value => {
        if (typeof value === 'string' && /^(error|assert|timeout)-/.test(value)) {
          reject(new Error('Portable quit smoke failed at ' + value));
        }
      })),
      once(worker, 'exit'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Portable quit smoke timed out at ' + phase)), 180000);
      }),
    ]);
    assert.ok(code === 0 && phase === 'passed', 'Portable quit smoke failed at ' + phase);
  } catch (error) {
    clearTimeout(timer);
    // Bound discovery, termination and the final process check even if a pipe stays open.
    const cleaned = await Promise.race([
      cleanupTree(worker).then(() => true, () => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 30000); }),
    ]);
    console.log('TUS_PORTABLE_QUIT: worker-cleanup-' + (cleaned ? 'verified' : 'failed'));
    throw error;
  } finally {
    clearTimeout(timer);
    if (worker.connected) worker.disconnect();
    worker.unref();
  }
}

let currentPhase = 'worker-start';
function mark(phase) {
  currentPhase = phase;
  process.send(phase);
}

async function exercisePortableQuit(executablePath, work) {
  const launched = [];
  async function launch(name) {
    mark(name + '-launch');
    const profile = path.join(work, name);
    const workspace = path.join(profile, 'workspace');
    await mkdir(profile);
    await mkdir(workspace);
    const app = await electron.launch({ executablePath, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
      env: { ...process.env, TUS_DATA_DIR: profile }, timeout: 45000 });
    launched.push(app.process());
    mark(name + '-window');
    const page = await app.firstWindow({ timeout: 15000 });
    page.setDefaultTimeout(15000);
    await page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
    assert.equal((await app.evaluate(({ app }) => app.getPath('userData'))).toLowerCase(), profile.toLowerCase());
    // Wait for the renderer's first position write before comparing either profile on disk.
    await page.waitForFunction(() => /^REV [1-9]\d*$/.test(document.querySelector('#revision').textContent));
    mark(name + '-ready');
    return { app, page, profile, workspace };
  }

  try {
    const peer = await launch('portable-peer');
    await peer.page.evaluate(workspacePath => window.tus.saveSettings({ workspacePath }), peer.workspace);
    const peerWorld = await world(peer.page);
    assert.equal(peerWorld.thread, '');
    assert.match(peerWorld.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const peerPid = peer.app.process().pid;
    const peerSaved = await snapshot(peer.profile);
    mark('peer-minimize');
    const peerId = await peer.app.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows();
      window.minimize();
      return window.id;
    });
    // A minimized renderer need not receive animation frames.
    await peer.page.waitForFunction(() => document.hidden, null, { polling: 100 });
    assert.ok(await peer.app.evaluate(({ BrowserWindow }, id) =>
      BrowserWindow.fromId(id).isMinimized(), peerId));
    mark('peer-minimized');
    const { app, page, profile, workspace } = await launch('portable-error');
    assert.match(process.execPath, /[\\/]node\.exe$/i);
    await writeFile(path.join(workspace, 'app-server'), '(' + controlledServer.toString() + ')();', { flag: 'wx' });
    mark('connect-settings');
    await page.locator('#settings-open').click();
    await page.locator('#workspace').fill(workspace);
    await page.locator('#codex').fill(process.execPath);
    await page.locator('#new-game-thread').check();
    assert.equal(await page.locator('#codex').inputValue(), process.execPath);
    assert.equal(await page.locator('#workspace').inputValue(), workspace);
    mark('connect');
    await page.locator('#connect').click();
    await page.locator('#settings').waitFor({ state: 'hidden' });
    const first = await world(page);
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(first.id && peerWorld.id);
    assert.equal(first.thread, 'portable-error-fixture');
    assert.notEqual(first.id, peerWorld.id);
    assert.notEqual(first.url, peerWorld.url);
    mark('connected-send');
    await page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
    await page.locator('#prompt').fill('Synthetic failure');
    await page.locator('#send').click();
    mark('sent-wait-error');
    await page.waitForFunction(() => document.querySelector('#agent-stop-reason').textContent.includes('workspace routing discovery failed'));
    mark('rejected-controls');
    await assertTurnUnknown(page);
    mark('turn-unknown');
    const saved = await snapshot(profile);
    await withConnectedWindowClose(app, executablePath, work, async (pid, closeWindow) => {
      mark('window-close-keep-open');
      await closeWindow('keep-open');
      mark('keep-open-controls');
      assert.deepEqual(await world(page), first);
      await assertTurnUnknown(page);
      mark('keep-open-children');
      const children = await childProcesses(pid);
      assert.equal(children.filter(p => p.Name.toLowerCase() === 'node.exe').length, 1, 'one live controlled app-server');
      assert.ok(children.some(p => p.Name.toLowerCase() === path.basename(executablePath).toLowerCase()), 'portable subprocesses present');
      assert.notEqual(pid, peerPid);
      assert.equal(peer.app.process().exitCode, null);
      const peerSocket = connect(Number(new URL(peerWorld.url).port), '127.0.0.1');
      try { await once(peerSocket, 'connect'); }
      finally { peerSocket.destroy(); }
      mark('window-close-quit-anyway');
      await closeWindow('quit-anyway');
      mark('quit-anyway-wait-exit');
      await exitCleanly(app.process(), async () => {
        mark('exit-zero-check-children');
        assert.deepEqual(await childProcesses(pid), [], 'no remaining portable descendants');
        for (const child of children) assert.throws(() => process.kill(child.ProcessId, 0), { code: 'ESRCH' });
        mark('check-listener');
        const socket = connect(Number(new URL(first.url).port), '127.0.0.1');
        try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }); }
        finally { socket.destroy(); }
      });
    });
    mark('check-calls-peer');
    const calls = (await readFile(path.join(workspace, 'calls'), 'utf8')).trim().split('\n');
    assert.deepEqual(calls.filter(method => !['thread/read', 'model/list', 'thread/goal/get'].includes(method)),
      ['initialize', 'thread/start', 'turn/start']);
    mark('peer-restore');
    assert.equal(await peer.app.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id);
      if (!window?.isMinimized()) throw new Error('Expected the same minimized peer');
      window.restore();
      window.focus();
      return process.pid;
    }, peerId), peerPid);
    await peer.page.waitForFunction(() => !document.hidden && document.hasFocus());
    assert.ok(await peer.app.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id);
      return window.isVisible() && !window.isMinimized();
    }, peerId));
    await peer.page.locator('#settings-open').click();
    assert.equal(await peer.page.locator('#server-url').inputValue(), peerWorld.url);
    await peer.page.locator('#settings-close').click();
    assert.deepEqual(await world(peer.page), peerWorld);
    mark('peer-close');
    await peer.app.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id);
      setImmediate(() => window.close());
    }, peerId);
    mark('peer-wait-exit');
    await exitCleanly(peer.app.process());
    mark('check-profiles');
    assert.ok(JSON.stringify(await snapshot(profile)) === JSON.stringify(saved), 'first world and settings preserved');
    assert.ok(JSON.stringify(await snapshot(peer.profile)) === JSON.stringify(peerSaved), 'peer world and settings preserved');
  } catch (error) {
    process.send('cleanup-' + currentPhase);
    const results = await Promise.allSettled(launched.map(cleanupTree));
    if (results.some(result => result.status === 'rejected')) {
      process.send('profile-cleanup-failed');
      throw new Error('Portable profile cleanup failed', { cause: error });
    }
    throw error;
  }
}

if (process.argv[2] === '--portable-quit-worker' && process.send && process.platform === 'win32' &&
    process.env.CI === 'true' && process.env.RUNNER_OS === 'Windows') {
  try {
    await exercisePortableQuit(process.argv[3], process.argv[4]);
    mark('passed');
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'timeout' : error?.code === 'ERR_ASSERTION' ? 'assert' : 'error';
    mark(reason + '-' + currentPhase);
    process.exitCode = 1;
  }
}
