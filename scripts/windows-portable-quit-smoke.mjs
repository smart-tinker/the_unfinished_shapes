import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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

export async function portableQuitAcceptance(executablePath, work) {
  const launched = [];
  async function launch(name) {
    const profile = path.join(work, name);
    const workspace = path.join(profile, 'workspace');
    await mkdir(workspace, { recursive: true });
    const app = await electron.launch({ executablePath, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
      env: { ...process.env, TUS_DATA_DIR: profile }, timeout: 45000 });
    launched.push(app.process());
    const page = await app.firstWindow();
    await page.waitForFunction(() => document.querySelector('#connection').textContent.includes('World connected'));
    assert.equal((await app.evaluate(({ app }) => app.getPath('userData'))).toLowerCase(), profile.toLowerCase());
    return { app, page, profile, workspace };
  }

  try {
    const peer = await launch('portable-peer');
    await peer.page.evaluate(workspacePath => window.tus.saveSettings({ workspacePath }), peer.workspace);
    const peerWorld = await world(peer.page);
    assert.equal(peerWorld.thread, '');
    const { app, page, profile, workspace } = await launch('portable-error');
    assert.match(process.execPath, /[\\/]node\.exe$/i);
    await writeFile(path.join(workspace, 'app-server'), '(' + controlledServer.toString() + ')();', { flag: 'wx' });
    await page.locator('#settings-open').click();
    await page.locator('#workspace').fill(workspace);
    await page.locator('#codex').fill(process.execPath);
    await page.locator('#new-game-thread').check();
    await page.locator('#connect').click();
    await page.locator('#settings').waitFor({ state: 'hidden' });
    const first = await world(page);
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(first.id && peerWorld.id);
    assert.equal(first.thread, 'portable-error-fixture');
    assert.notEqual(first.id, peerWorld.id);
    assert.notEqual(first.url, peerWorld.url);
    await page.locator('#prompt').fill('Synthetic failure');
    await page.locator('#send').click();
    await page.waitForFunction(() => document.querySelector('#agent-stop-reason').textContent.includes('workspace routing discovery failed'));
    await assertTurnUnknown(page);
    const saved = await snapshot(profile), peerSaved = await snapshot(peer.profile);
    await withConnectedWindowClose(app, executablePath, async (pid, closeWindow) => {
      await closeWindow('keep-open');
      assert.deepEqual(await world(page), first);
      await assertTurnUnknown(page);
      const children = await childProcesses(pid);
      assert.equal(children.filter(p => p.Name.toLowerCase() === 'node.exe').length, 1, 'one live controlled app-server');
      assert.ok(children.some(p => p.Name.toLowerCase() === path.basename(executablePath).toLowerCase()), 'portable subprocesses present');
      console.log('TUS_PORTABLE_QUIT: systemError, Turn Unknown, connected prompt Keep Open passed');
      await closeWindow('quit-anyway');
      await exitCleanly(app.process(), async () => {
        assert.deepEqual(await childProcesses(pid), [], 'no remaining portable descendants');
        for (const child of children) assert.throws(() => process.kill(child.ProcessId, 0), { code: 'ESRCH' });
        const socket = connect(Number(new URL(first.url).port), '127.0.0.1');
        try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }); }
        finally { socket.destroy(); }
      });
    });
    const calls = (await readFile(path.join(workspace, 'calls'), 'utf8')).trim().split('\n');
    assert.deepEqual(calls.filter(method => !['thread/read', 'model/list', 'thread/goal/get'].includes(method)),
      ['initialize', 'thread/start', 'turn/start']);
    assert.deepEqual(await world(peer.page), peerWorld);
    await peer.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await exitCleanly(peer.app.process());
    assert.ok(JSON.stringify(await snapshot(profile)) === JSON.stringify(saved), 'first world and settings preserved');
    assert.ok(JSON.stringify(await snapshot(peer.profile)) === JSON.stringify(peerSaved), 'peer world and settings preserved');
    console.log('TUS_PORTABLE_QUIT: Quit anyway, exit 0, children, listener, peer and profiles passed');
  } finally {
    for (const child of launched.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000, windowsHide: true }).catch(() => {});
      }
    }
  }
}
