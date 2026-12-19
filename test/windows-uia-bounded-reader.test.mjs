import { test } from 'node:test';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { safeUiTimingLine } from '../scripts/quit-prompt-acceptance.mjs';

const run = promisify(execFile);
const waitControlTimingLimitMs = 15000;

function safeWaitControlTimingLine(failed, startedAt, timing) {
  if (failed !== true) return null;
  const observed = timing && typeof timing === 'object' ? timing : {};
  const elapsed = (at) => {
    if (typeof startedAt !== 'bigint' || typeof at !== 'bigint' || at < startedAt) return null;
    const ms = Number(at - startedAt) / 1_000_000;
    return Number.isFinite(ms) && ms <= waitControlTimingLimitMs ? Math.round(ms) : null;
  };
  const execFileSpawnMs = elapsed(observed.execFileSpawnAt);
  const beforeAddTypeMs = elapsed(observed.beforeAddTypeAt);
  const afterAddTypeMs = elapsed(observed.afterAddTypeAt);
  const controlStartMs = elapsed(observed.controlStartAt);
  const controlPassedMs = elapsed(observed.controlPassedAt);
  const execFileCloseMs = elapsed(observed.execFileCloseAt);
  const phase = afterAddTypeMs !== null ? 'post-compile'
    : beforeAddTypeMs !== null ? 'add-type'
    : execFileSpawnMs !== null ? 'pre-compile' : 'pre-spawn';
  const stage = execFileCloseMs !== null ? 'execfile-close'
    : controlPassedMs !== null ? 'control-passed'
    : controlStartMs !== null ? 'control-start' : 'not-started';
  return 'TUS_UIA_CONTROL_TIMING: stage=' + stage +
    ';phase=' + phase +
    ';execFileSpawnMs=' + execFileSpawnMs +
    ';beforeAddTypeMs=' + beforeAddTypeMs +
    ';afterAddTypeMs=' + afterAddTypeMs +
    ';controlStartMs=' + controlStartMs +
    ';controlPassedMs=' + controlPassedMs +
    ';execFileCloseMs=' + execFileCloseMs;
}

function observeWaitControlTiming(child, timing) {
  let pending = '';
  try {
    child?.once?.('spawn', () => {
      try { timing.execFileSpawnAt = process.hrtime.bigint(); } catch {}
    });
    child?.stdout?.on('data', (chunk) => {
      try {
        const receivedAt = process.hrtime.bigint();
        pending += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        let newline;
        while ((newline = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, newline).replace(/\r$/, '');
          pending = pending.slice(newline + 1);
          if (line === 'TUS_UIA_CONTROL: before-add-type' && timing.beforeAddTypeAt === null) {
            timing.beforeAddTypeAt = receivedAt;
          } else if (line === 'TUS_UIA_CONTROL: after-add-type' && timing.afterAddTypeAt === null) {
            timing.afterAddTypeAt = receivedAt;
          } else if (line === 'TUS_UIA_CONTROL: control-start' && timing.controlStartAt === null) {
            timing.controlStartAt = receivedAt;
          } else if (line === 'TUS_UIA_CONTROL: control-passed' && timing.controlPassedAt === null) {
            timing.controlPassedAt = receivedAt;
          }
        }
        if (pending.length > 128) pending = pending.slice(-128);
      } catch {}
    });
    child?.once?.('close', () => {
      try { timing.execFileCloseAt = process.hrtime.bigint(); } catch {}
    });
  } catch {}
}
test('run-scoped UIA type assemblies load from the exact private directory and reject unsafe assembly ACLs', { skip: process.platform !== 'win32' }, async () => {
  const tempRoot = tmpdir();
  const directory = join(tempRoot, 'tus-uia-' + randomBytes(16).toString('hex'));
  const helper = fileURLToPath(new URL('../scripts/windows-uia-type-assembly.ps1', import.meta.url));
  const quote = value => "'" + value.replace(/'/g, "''") + "'";
  const runProbe = mode => {
    const command = [
      '. ' + quote(helper),
      '$directory = ' + quote(directory),
      '$tempRoot = ' + quote(tempRoot),
      '$mode = ' + quote(mode),
      '$directory = Initialize-UiaTypeAssemblyDirectory -Directory $directory -TempRoot $tempRoot -Mode $mode',
      "$source = 'public static class TusUiaTypeCacheFixture { public static int Value { get { return 37; } } }'",
      "Add-UiaTypeDefinition -Directory $directory -Mode $mode -TypeName 'TusUiaTypeCacheFixture' -TypeDefinition $source",
      'if ([TusUiaTypeCacheFixture]::Value -ne 37) { exit 1 }',
      "[Console]::Out.WriteLine('TUS_UIA_TEST: type-assembly-ready')",
    ].join('; ');
    return run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command,
    ], { timeout: 15000, windowsHide: true });
  };
  try {
    for (const mode of ['initialize', 'reuse']) {
      const { stdout } = await runProbe(mode);
      assert.equal(stdout.trim(), 'TUS_UIA_TEST: type-assembly-ready',
        mode + ' loads the exact compiled helper without exposing its directory');
    }

    const unsafeAssemblyCommand = [
      '. ' + quote(helper),
      '$directory = ' + quote(directory),
      "$assemblyPath = Join-Path $directory 'TusUiaTypeCacheFixture.dll'",
      '$acl = [IO.File]::GetAccessControl($assemblyPath)',
      "$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')",
      '$rule = [Security.AccessControl.FileSystemAccessRule]::new($everyone, [Security.AccessControl.FileSystemRights]::Modify, [Security.AccessControl.AccessControlType]::Allow)',
      '$acl.AddAccessRule($rule)',
      '[IO.File]::SetAccessControl($assemblyPath, $acl)',
      "try { Add-UiaTypeDefinition -Directory $directory -Mode 'reuse' -TypeName 'TusUiaTypeCacheFixture' -TypeDefinition 'public static class TusUiaTypeCacheFixture { public static int Value { get { return 37; } } }' | Out-Null; exit 1 } catch { if ($_.Exception.Message -ne 'uia-type-assembly-acl') { exit 2 }; [Console]::Out.WriteLine('TUS_UIA_TEST: unsafe-assembly-rejected') }",
    ].join('; ');
    const unsafeAssemblyResult = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', unsafeAssemblyCommand,
    ], { timeout: 15000, windowsHide: true });
    assert.equal(unsafeAssemblyResult.stdout.trim(), 'TUS_UIA_TEST: unsafe-assembly-rejected',
      'an assembly ACL with another principal is rejected without exposing the directory');

    const wrongTempRoot = join(tempRoot, 'other-' + randomBytes(8).toString('hex'));
    const wrongRootCommand = [
      '. ' + quote(helper),
      '$directory = ' + quote(directory),
      '$tempRoot = ' + quote(wrongTempRoot),
      "try { $null = Initialize-UiaTypeAssemblyDirectory -Directory $directory -TempRoot $tempRoot -Mode 'reuse'; exit 1 } catch { if ($_.Exception.Message -ne 'uia-type-directory-location') { exit 2 }; [Console]::Out.WriteLine('TUS_UIA_TEST: temp-root-mismatch-rejected') }",
    ].join('; ');
    const wrongRootResult = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrongRootCommand,
    ], { timeout: 15000, windowsHide: true });
    assert.equal(wrongRootResult.stdout.trim(), 'TUS_UIA_TEST: temp-root-mismatch-rejected',
      'a directory outside the Node-selected temp root is rejected without revealing the path');

    const unsafeCommand = [
      '. ' + quote(helper),
      '$directory = ' + quote(directory),
      '$tempRoot = ' + quote(tempRoot),
      '$acl = [IO.Directory]::GetAccessControl($directory)',
      "$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')",
      '$inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit',
      '$rule = [Security.AccessControl.FileSystemAccessRule]::new($everyone, [Security.AccessControl.FileSystemRights]::Modify, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)',
      '$acl.AddAccessRule($rule)',
      '[IO.Directory]::SetAccessControl($directory, $acl)',
      "try { Initialize-UiaTypeAssemblyDirectory -Directory $directory -TempRoot $tempRoot -Mode 'reuse' | Out-Null; exit 1 } catch { [Console]::Out.WriteLine('TUS_UIA_TEST: unsafe-cache-rejected') }",
    ].join('; ');
    const { stdout } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', unsafeCommand,
    ], { timeout: 15000, windowsHide: true });
    assert.equal(stdout.trim(), 'TUS_UIA_TEST: unsafe-cache-rejected',
      'a cache directory with another principal cannot load or substitute an assembly');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const readerTest = fileURLToPath(new URL('./windows-uia-bounded-reader.ps1', import.meta.url));
const productionPayloadReaderTest = fileURLToPath(new URL('./windows-uia-production-payload.ps1', import.meta.url));
const phaseReceiptTest = fileURLToPath(new URL('./windows-uia-phase-receipts.ps1', import.meta.url));

function filterAllowlistedOutput(output, allowedLines) {
  return output.split(/\r?\n/).filter((line) => allowedLines.has(line)).join('\n');
}

const waitControlTest = fileURLToPath(new URL('./windows-uia-wait-control.ps1', import.meta.url));
const safeControlMarkers = new Set([
  'TUS_UIA_CONTROL: before-add-type',
  'TUS_UIA_CONTROL: after-add-type',
  'TUS_UIA_CONTROL: control-start',
  'TUS_UIA_CONTROL: child-started',
  'TUS_UIA_CONTROL: start-failed',
  'TUS_UIA_CONTROL: wait-started',
  'TUS_UIA_CONTROL: wait-returned',
  'TUS_UIA_CONTROL: wait-timed-out',
  'TUS_UIA_CONTROL: wait-child-exited',
  'TUS_UIA_CONTROL: wait-within-bound',
  'TUS_UIA_CONTROL: wait-over-bound',
  'TUS_UIA_CONTROL: wait-threw',
  'TUS_UIA_CONTROL: kill-started',
  'TUS_UIA_CONTROL: kill-returned',
  'TUS_UIA_CONTROL: kill-failed',
  'TUS_UIA_CONTROL: reap-started',
  'TUS_UIA_CONTROL: reap-completed',
  'TUS_UIA_CONTROL: reap-timed-out',
  'TUS_UIA_CONTROL: reap-threw',
  'TUS_UIA_CONTROL: process-exited',
  'TUS_UIA_CONTROL: process-not-exited',
  'TUS_UIA_CONTROL: stdout-eof-started',
  'TUS_UIA_CONTROL: stdout-eof-completed',
  'TUS_UIA_CONTROL: stdout-eof-pending',
  'TUS_UIA_CONTROL: stdout-eof-skipped-process-not-exited',
  'TUS_UIA_CONTROL: stdout-eof-threw',
  'TUS_UIA_CONTROL: control-failed',
  'TUS_UIA_CONTROL: control-passed',
  'TUS_UIA_CONTROL: no-safe-markers',
]);

const safeDiagnosticMarkers = new Set([
  'TUS_UIA_TEST: matcher-token-cases=pass',
  'TUS_UIA_TEST: result=mismatch',
  'TUS_UIA_TEST: serializer-roundtrip=pass',
  'TUS_UIA_TEST: serializer-roundtrip=fail',
  ...['mismatch', 'matched-0', 'matched-1', 'unavailable', 'none-or-multiple', 'unknown']
    .map(value => 'TUS_UIA_DIAG: matcher-token=' + value),
  'TUS_UIA_TEST: result=timeout-no-phase',
  'TUS_UIA_DIAG: timeout-drain=drain-incomplete',
  'TUS_UIA_DIAG: timeout-drain=drain-complete-no-phase',
  'TUS_UIA_TEST: result=timeout-phase-child-start',
  'TUS_UIA_TEST: result=timeout-phase-fromhandle-start',
  'TUS_UIA_TEST: result=timeout-phase-next-sibling-done-63',
  'TUS_UIA_TEST: result=timeout-phase-scan-complete',
  'TUS_UIA_DIAG: matcher-result=received-before-deadline',
  'TUS_UIA_DIAG: matcher-result=unknown',
  'TUS_UIA: ui-child-killing',
  'TUS_UIA: ui-child-kill-waiting',
  'TUS_UIA: ui-child-exit-checking',
  'TUS_UIA_DIAG: diagnostic-enabled',
  'TUS_UIA_DIAG: bounded-wait-returned',
  'TUS_UIA_DIAG: wait-started',
  'TUS_UIA_DIAG: wait-timed-out',
  'TUS_UIA_DIAG: wait-child-exited',
  'TUS_UIA_DIAG: wait-budget-expired',
  'TUS_UIA_DIAG: wait-threw',
  'TUS_UIA_DIAG: kill-started',
  'TUS_UIA_DIAG: kill-returned',
  'TUS_UIA_DIAG: kill-failed',
  'TUS_UIA_DIAG: reap-started',
  'TUS_UIA_DIAG: reap-completed',
  'TUS_UIA_DIAG: reap-timed-out',
  'TUS_UIA_DIAG: reap-threw',
  'TUS_UIA_DIAG: process-exited',
  'TUS_UIA_DIAG: process-not-exited',
  'TUS_UIA_DIAG: stdout-eof-started',
  'TUS_UIA_DIAG: stdout-eof-completed',
  'TUS_UIA_DIAG: stdout-eof-timed-out',
  'TUS_UIA_DIAG: stdout-eof-budget-expired',
  'TUS_UIA_DIAG: stdout-eof-skipped-process-not-exited',
  'TUS_UIA_DIAG: stdout-eof-threw',
  'TUS_UIA_DIAG: owner-window-wm-null=responsive',
  'TUS_UIA_DIAG: owner-window-wm-null=timeout',
  'TUS_UIA_DIAG: owner-window-wm-null=unknown',
  'TUS_UIA_DIAG: prompt-window-wm-null=responsive',
  'TUS_UIA_DIAG: prompt-window-wm-null=timeout',
  'TUS_UIA_DIAG: prompt-window-wm-null=unknown',
  'TUS_UIA_PROBE_TEST: owner-responsive',
  'TUS_UIA_PROBE_TEST: blocked-prompt-entered',
  'TUS_UIA_PROBE_TEST: stale-zero-unknown',
  'TUS_UIA_PROBE_TEST: recovered-prompt',
  'TUS_UIA_PAYLOAD_TEST: valid-json-order=pass',
  'TUS_UIA_PAYLOAD_TEST: valid-fromhandle=observed',
  'TUS_UIA_PAYLOAD_TEST: valid-process=completed',
  'TUS_UIA_PAYLOAD_TEST: valid-process=timeout-after-fromhandle',
  'TUS_UIA_PAYLOAD_TEST: malformed-json-start=observed',
  'TUS_UIA_PAYLOAD_TEST: malformed-unavailable=observed',
  'TUS_UIA_PAYLOAD_TEST: malformed-json-done=absent',
  'TUS_UIA_PAYLOAD_TEST: malformed-fromhandle=absent',
  'TUS_UIA_PAYLOAD_TEST: malformed-sentinel=absent',
]);

function safeDiagnosticOutput(output) {
  return output.split(/\r?\n/).map(line =>
    safeDiagnosticMarkers.has(line) ? line : safeUiTimingLine(line)
  ).filter(Boolean).join('\n');
}

test('safe UI timing output retains only bounded phase labels and durations', () => {
  assert.equal(safeUiTimingLine('TUS_UIA_TIMING: reader-wait-ms=6500'), 'TUS_UIA_TIMING: reader-wait-ms=6500');
  assert.equal(safeUiTimingLine('TUS_UIA_TIMING: ui-assert-body-mismatch-rejected-ms=30500'), 'TUS_UIA_TIMING: ui-assert-body-mismatch-rejected-ms=30500');
  assert.equal(safeUiTimingLine('TUS_UIA_TIMING: app-close-ms=2700000'), 'TUS_UIA_TIMING: app-close-ms=2700000');
  assert.equal(safeUiTimingLine('TUS_UIA_TIMING: payload-split-json-ms=7400,utf16-base64-ms=300'),
    'TUS_UIA_TIMING: payload-split-json-ms=7400,utf16-base64-ms=300');
  assert.equal(safeUiTimingLine('TUS_UIA_TIMING: payload-split-json-ms=999999,utf16-base64-ms=0'),
    'TUS_UIA_TIMING: payload-split-json-ms=999999,utf16-base64-ms=0');
  const phaseReceipts = 'TUS_UIA_TIMING: child-phase-receipts-ms=json=0,addtype=6500,fromhandle=unknown,scan=1';
  const unknownReceipts = 'TUS_UIA_TIMING: child-phase-receipts-ms=json=unknown,addtype=unknown,fromhandle=unknown,scan=6500';
  assert.equal(safeUiTimingLine(phaseReceipts), phaseReceipts);
  assert.equal(safeUiTimingLine(unknownReceipts), unknownReceipts);
  for (const line of [
    'TUS_UIA_TIMING: child-phase-receipts-ms=json=6501,addtype=0,fromhandle=0,scan=0',
    'TUS_UIA_TIMING: child-phase-receipts-ms=json=65000,addtype=0,fromhandle=0,scan=0',
    'TUS_UIA_TIMING: child-phase-receipts-ms=json=-1,addtype=0,fromhandle=0,scan=0',
    'TUS_UIA_TIMING: child-phase-receipts-ms=json=00,addtype=0,fromhandle=0,scan=0',
    'TUS_UIA_TIMING: child-phase-receipts-ms=json=1,addtype=0,fromhandle=0,scan=0 C:\\private',
  ]) assert.equal(safeUiTimingLine(line), null);
  assert.equal(safeDiagnosticOutput(phaseReceipts + '\n' + phaseReceipts + ' C:\\private'), phaseReceipts,
    'the phase receipt sanitizer drops a raw path suffix');
  for (const line of [
    'TUS_UIA_TIMING: payload-split-json-ms=1000000,utf16-base64-ms=0',
    'TUS_UIA_TIMING: payload-split-json-ms=12',
    'TUS_UIA_TIMING: payload-split-json-ms=12,utf16-base64-ms=3 C:\\\\private',
    'TUS_UIA_TIMING: reader-wait-ms=100000000',
    'TUS_UIA_TIMING: unknown-ms=12',
    'TUS_UIA_TIMING: reader-wait-ms=12 C:\\\\private',
    'C:\\\\private\\\\path',
  ]) assert.equal(safeUiTimingLine(line), null);
});

test('allowlist output drops an unapproved sentinel', () => {
  const rawOutput = 'TUS_UIA_CONTROL: control-start\nUNAPPROVED_SENTINEL';
  const filteredOutput = filterAllowlistedOutput(rawOutput, safeControlMarkers);
  assert.ok(filteredOutput === 'TUS_UIA_CONTROL: control-start',
    'unapproved marker output is omitted');
});

test('synthetic wait control uses a .NET output delegate', () => {
  const source = readFileSync(waitControlTest, 'utf8');
  assert.match(source, /new DataReceivedEventHandler\(OnOutputDataReceived\)/);
  assert.doesNotMatch(source, /GetNewClosure|\$outputHandler/);
});

test('WaitForExit failure timing is bounded and retains only fixed milestones', () => {
  const startedAt = process.hrtime.bigint();
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  const timing = {
    execFileSpawnAt: null, beforeAddTypeAt: null, afterAddTypeAt: null,
    controlStartAt: null, controlPassedAt: null, execFileCloseAt: null,
  };
  observeWaitControlTiming(child, timing);
  child.emit('spawn');
  child.stdout.emit('data', Buffer.from('TUS_UIA_CONTROL: before-add-type\n'));
  child.stdout.emit('data', Buffer.from('TUS_UIA_CONTROL: after-add-type\n'));
  child.stdout.emit('data', Buffer.from('TUS_UIA_CONTROL: control-'));
  const newline = String.fromCharCode(10);
  child.stdout.emit('data', Buffer.from([
    'start', 'UNAPPROVED_PATH', 'TUS_UIA_CONTROL: control-passed', '',
  ].join(newline)));
  child.emit('close');

  const line = safeWaitControlTimingLine(true, startedAt, timing);
  assert.match(line, /^TUS_UIA_CONTROL_TIMING: stage=execfile-close;phase=post-compile;execFileSpawnMs=\d{1,5};beforeAddTypeMs=\d{1,5};afterAddTypeMs=\d{1,5};controlStartMs=\d{1,5};controlPassedMs=\d{1,5};execFileCloseMs=\d{1,5}$/);
  assert.doesNotMatch(line, /UNAPPROVED_PATH/);
  assert.equal(safeWaitControlTimingLine(false, startedAt, timing), null);
  assert.match(safeWaitControlTimingLine(true, startedAt, {
    execFileSpawnAt: startedAt + 1n,
  }), /;phase=pre-compile;/);
  assert.match(safeWaitControlTimingLine(true, startedAt, {
    execFileSpawnAt: startedAt + 1n,
    beforeAddTypeAt: startedAt + 2n,
  }), /;phase=add-type;/);
  assert.equal(safeWaitControlTimingLine(true, startedAt, {
    execFileSpawnAt: startedAt + 1_000_000n,
    beforeAddTypeAt: startedAt + 2_000_000n,
    afterAddTypeAt: startedAt + 15_000_000_001n,
  }), 'TUS_UIA_CONTROL_TIMING: stage=not-started;phase=add-type;execFileSpawnMs=1;beforeAddTypeMs=2;afterAddTypeMs=null;controlStartMs=null;controlPassedMs=null;execFileCloseMs=null');
  assert.equal(safeWaitControlTimingLine(true, startedAt, {
    execFileSpawnAt: 'invalid',
    beforeAddTypeAt: startedAt - 1n,
    afterAddTypeAt: startedAt + 15_000_000_001n,
    controlStartAt: startedAt - 1n,
    controlPassedAt: 'invalid',
    execFileCloseAt: startedAt + 15_000_000_001n,
  }), 'TUS_UIA_CONTROL_TIMING: stage=not-started;phase=pre-spawn;execFileSpawnMs=null;beforeAddTypeMs=null;afterAddTypeMs=null;controlStartMs=null;controlPassedMs=null;execFileCloseMs=null');
});

test('bounded WaitForExit control honors 1000ms with redirected streams and async stdout drain', { skip: process.platform !== 'win32' }, async () => {
  const startedAt = Date.now();
  const monotonicStartedAt = process.hrtime.bigint();
  const timing = {
    execFileSpawnAt: null, beforeAddTypeAt: null, afterAddTypeAt: null,
    controlStartAt: null, controlPassedAt: null, execFileCloseAt: null,
  };
  let stdout = '';
  let processFailed = false;
  let processOutcome = 'success';
  try {
    const execution = run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', waitControlTest,
    ], { timeout: 15000, windowsHide: true });
    observeWaitControlTiming(execution.child, timing);
    ({ stdout } = await execution);
  } catch (error) {
    processFailed = true;
    const status = Number.isInteger(error?.code) ? 'exit-' + error.code
      : typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code
      : error?.killed === true ? 'killed' : 'unknown';
    const signal = ['SIGABRT', 'SIGBREAK', 'SIGFPE', 'SIGILL', 'SIGINT', 'SIGSEGV', 'SIGTERM'].includes(error?.signal)
      ? error.signal : 'none';
    processOutcome = status + ';signal=' + signal;
    stdout = String(error?.stdout ?? '');
  }
  const safeOutput = filterAllowlistedOutput(stdout, safeControlMarkers);
  console.log(safeOutput || 'TUS_UIA_CONTROL: no-safe-markers');
  const elapsed = Date.now() - startedAt;

  try {
    assert.ok(elapsed < 6000, 'the bounded WaitForExit control completes within six seconds');
    assert.equal(processFailed, false, 'the control PowerShell process exits successfully (' + processOutcome + ')');
    for (const marker of [
      'control-start', 'child-started', 'wait-started',
      'wait-returned', 'wait-timed-out', 'wait-within-bound',
      'kill-returned', 'reap-completed', 'process-exited',
      'stdout-eof-started', 'control-passed',
    ]) {
      assert.match(safeOutput, new RegExp('^TUS_UIA_CONTROL: ' + marker + '$', 'm'), marker + ' is recorded');
    }
    assert.match(safeOutput, /^TUS_UIA_CONTROL: stdout-eof-(?:completed|pending)$/m,
      'stdout EOF is observed without a blocking wait');
  } catch (error) {
    const timingLine = safeWaitControlTimingLine(true, monotonicStartedAt, timing);
    if (timingLine) console.log(timingLine);
    throw error;
  }
});

test('bounded UIA child preserves only a complete safe phase after kill and reap', { skip: process.platform !== 'win32' }, async () => {
  const startedAt = Date.now();
  let stdout = '';
  let stderr = '';
  let processFailed = false;
  try {
    ({ stdout, stderr } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', readerTest,
    ], { timeout: 35000, windowsHide: true }));
  } catch (error) {
    processFailed = true;
    stdout = String(error?.stdout ?? '');
    stderr = String(error?.stderr ?? '');
  }
  const safeOutput = safeDiagnosticOutput(stdout);
  console.log(safeOutput || 'TUS_UIA_DIAG: no-safe-markers');
  const elapsed = Date.now() - startedAt;
  console.log('TUS_UIA_TEST: elapsed-ms=' + Math.min(999999, Math.max(0, elapsed)));

  assert.ok(elapsed < 8000, 'the timeout, kill, reap and output drain remain bounded');
  assert.equal(processFailed, false, 'the PowerShell test process exits successfully');
  assert.match(safeOutput, /^TUS_UIA_TEST: result=timeout-phase-next-sibling-done-63$/m,
    'the production reader retains a bounded indexed phase token from the reaped child');
  assert.doesNotMatch(safeOutput, /^TUS_UIA_TIMING: fromhandle-ms=/m,
    'an unfinished FromHandle call has no measured duration');
  assert.match(safeOutput, /^TUS_UIA_TIMING: child-phase-receipts-ms=json=unknown,addtype=unknown,fromhandle=unknown,scan=unknown$/m,
    'missing or unfinished phase pairs normalize to unknown');
  assert.match(safeOutput, /^TUS_UIA_DIAG: diagnostic-enabled$/m,
    'test override enables safe diagnostic markers');
  assert.match(safeOutput, /^TUS_UIA_DIAG: owner-window-wm-null=unknown$/m,
    'the synthetic pending reader reports unknown without a live HWND');
  assert.match(safeOutput, /^TUS_UIA_DIAG: prompt-window-wm-null=unknown$/m,
    'the synthetic pending reader reports unknown for the captured prompt without a live HWND');
  assert.match(safeOutput, /^TUS_UIA_DIAG: matcher-result=unknown$/m,
    'a hung child without a matcher result remains unknown');
  assert.match(safeOutput, /^TUS_UIA_DIAG: bounded-wait-returned$/m,
    'the bounded process wait returned before child cleanup');
  assert.match(safeOutput, /^TUS_UIA_DIAG: wait-(?:timed-out|budget-expired)$/m,
    'the diagnostic records the bounded wait outcome');
  assert.match(safeOutput, /^TUS_UIA_DIAG: kill-(?:returned|failed)$/m,
    'the diagnostic records the kill outcome');
  assert.match(safeOutput, /^TUS_UIA_DIAG: reap-(?:completed|timed-out|threw)$/m,
    'the diagnostic records the bounded reap outcome');
  assert.match(safeOutput, /^TUS_UIA_DIAG: (?:process-exited|process-not-exited)$/m,
    'the diagnostic records the post-reap process state');
  assert.match(safeOutput, /^TUS_UIA_DIAG: stdout-eof-(?:completed|timed-out|budget-expired|skipped-process-not-exited|threw)$/m,
    'the diagnostic records the stdout EOF drain outcome');
  for (const phase of ['ui-child-killing', 'ui-child-kill-waiting', 'ui-child-exit-checking']) {
    assert.match(safeOutput, new RegExp('^TUS_UIA: ' + phase + '$', 'm'), phase + ' is exercised');
  }
  for (const phase of ['reader-setup','process-start','payload-encode','payload-write','reader-wait','child-kill','child-reap','output-drain']) {
    assert.match(safeOutput, new RegExp('^TUS_UIA_TIMING: ' + phase + '-ms=[0-9]{1,6}$', 'm'), phase + ' duration is recorded');
  }
  assert.match(safeOutput, /^TUS_UIA_TIMING: payload-split-json-ms=[0-9]{1,6},utf16-base64-ms=[0-9]{1,6}$/m,
    'the production reader emits both safe payload timing components');
  assert.equal(/UNAPPROVED_PROMPT_TEST_PAYLOAD|phase-unapproved-test-output|phase-payload-read-start-partial/.test(stdout + stderr), false,
    'arbitrary and unterminated child output is never surfaced');
});

test('parent serializer round-trips the bounded child payload in both apartment modes', { skip: process.platform !== 'win32' }, async () => {
  for (const apartment of ['STA', 'MTA']) {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let processFailed = false;
    try {
      ({ stdout, stderr } = await run('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', readerTest, '-PayloadCase', 'roundtrip', '-Apartment', apartment,
      ], { timeout: 15000, windowsHide: true }));
    } catch (error) {
      processFailed = true;
      stdout = String(error?.stdout ?? '');
      stderr = String(error?.stderr ?? '');
    }
    const safeOutput = safeDiagnosticOutput(stdout);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 8000, apartment + ' round-trip remains within the existing fixture bound');
    assert.equal(processFailed, false, apartment + ' serializer fixture exits successfully');
    assert.match(safeOutput, /^TUS_UIA_TEST: result=mismatch$/m,
      apartment + ' completed a normal bounded child round-trip');
    assert.match(safeOutput, /^TUS_UIA_TEST: serializer-roundtrip=pass$/m,
      apartment + ' preserves Int64, arrays, JSON strings, UTF-16 and Base64');
    assert.doesNotMatch(safeOutput, /^TUS_UIA_TEST: serializer-roundtrip=fail$/m);
    assert.equal((stdout + stderr).includes('UNAPPROVED_SERIALIZER_PAYLOAD'), false,
      'serializer test data is never surfaced on failure');
  }
});

test('timeout distinguishes incomplete stdout from complete stdout without phases', { skip: process.platform !== 'win32' }, async () => {
  for (const [fixture, outcome] of [['incomplete', 'drain-incomplete'], ['complete', 'drain-complete-no-phase']]) {
    const { stdout } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', readerTest, '-DrainCase', fixture,
    ], { timeout: 35000, windowsHide: true });
    const safeOutput = safeDiagnosticOutput(stdout);
    assert.match(safeOutput, /^TUS_UIA_TEST: result=timeout-no-phase$/m);
    assert.ok(safeOutput.split(/\r?\n/).includes('TUS_UIA_DIAG: timeout-drain=' + outcome));
    assert.doesNotMatch(safeOutput, /^TUS_UIA_TEST: result=matched-/m);
  }
});

test('incomplete stdout cannot confirm a captured matcher token', { skip: process.platform !== 'win32' }, async () => {
  const { stdout } = await run('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', readerTest, '-DrainCase', 'incomplete', '-EmitMatcherResult',
  ], { timeout: 35000, windowsHide: true });
  const safeOutput = safeDiagnosticOutput(stdout);
  assert.match(safeOutput, /^TUS_UIA_TEST: result=timeout-no-phase$/m);
  assert.match(safeOutput, /^TUS_UIA_DIAG: timeout-drain=drain-incomplete$/m);
  assert.match(safeOutput, /^TUS_UIA_DIAG: matcher-result=received-before-deadline$/m);
  assert.match(safeOutput, /^TUS_UIA_DIAG: matcher-token=unknown$/m);
  assert.doesNotMatch(safeOutput, /^TUS_UIA_DIAG: matcher-token=mismatch$/m);
});

test('allowlisted matcher result receipt does not turn a hung UIA child into success or a click', { skip: process.platform !== 'win32' }, async () => {
  const startedAt = Date.now();
  let stdout = '';
  let stderr = '';
  let processFailed = false;
  try {
    ({ stdout, stderr } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', readerTest, '-EmitMatcherResult',
    ], { timeout: 35000, windowsHide: true }));
  } catch (error) {
    processFailed = true;
    stdout = String(error?.stdout ?? '');
    stderr = String(error?.stderr ?? '');
  }
  const safeOutput = safeDiagnosticOutput(stdout);
  console.log(safeOutput || 'TUS_UIA_DIAG: no-safe-markers');

  assert.ok(Date.now() - startedAt < 8000, 'the 6.5-second timeout and cleanup stay bounded');
  assert.equal(processFailed, false, 'the production reader fixture exits successfully');
  assert.match(safeOutput, /^TUS_UIA_TEST: result=timeout-phase-scan-complete$/m,
    'an unfinished child remains a timeout even after its matcher result is observed');
  assert.match(safeOutput, /^TUS_UIA_DIAG: matcher-result=received-before-deadline$/m,
    'the callback records only timely receipt of an allowlisted matcher result');
  assert.match(safeOutput, /^TUS_UIA_DIAG: matcher-token=mismatch$/m,
    'the timed-out child reports only the bounded matcher token');
  assert.match(safeOutput, /^TUS_UIA_TEST: matcher-token-cases=pass$/m,
    'late, duplicate and unapproved tokens remain unknown');
  assert.equal(stdout.includes('UNAPPROVED_SENTINEL'), false, 'unapproved values are not printed');
  assert.equal(stdout.includes('TUS_UIA_CHILD: mismatch'), false,
    'the actual matcher result is never printed by the parent diagnostic');
});

test('embedded production UIA child separates JSON parsing from FromHandle', { skip: process.platform !== 'win32' }, async () => {
  let stdout = '';
  let stderr = '';
  let processFailed = false;
  try {
    ({ stdout, stderr } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', productionPayloadReaderTest,
    ], { timeout: 30000, windowsHide: true }));
  } catch (error) {
    processFailed = true;
    stdout = String(error?.stdout ?? '');
    stderr = String(error?.stderr ?? '');
  }
  const safeOutput = safeDiagnosticOutput(stdout);
  console.log(safeOutput || 'TUS_UIA_PAYLOAD_TEST: no-safe-markers');

  assert.equal(processFailed, false, 'the bounded production-payload fixture exits successfully');
  const markers = new Set(safeOutput.split(/\r?\n/));
  for (const marker of [
    'TUS_UIA_PAYLOAD_TEST: valid-json-order=pass',
    'TUS_UIA_PAYLOAD_TEST: valid-fromhandle=observed',
    'TUS_UIA_PAYLOAD_TEST: malformed-json-start=observed',
    'TUS_UIA_PAYLOAD_TEST: malformed-unavailable=observed',
    'TUS_UIA_PAYLOAD_TEST: malformed-json-done=absent',
    'TUS_UIA_PAYLOAD_TEST: malformed-fromhandle=absent',
    'TUS_UIA_PAYLOAD_TEST: malformed-sentinel=absent',
  ]) assert.ok(markers.has(marker), marker + ' is observed');
  assert.ok(markers.has('TUS_UIA_PAYLOAD_TEST: valid-process=completed') ||
    markers.has('TUS_UIA_PAYLOAD_TEST: valid-process=timeout-after-fromhandle'),
  'valid input reaches FromHandle and remains bounded');
  assert.doesNotMatch(stdout + stderr, /UNAPPROVED_PROMPT_TEST_PAYLOAD/,
    'malformed payload text is never returned');
});

test('the captured prompt HWND probe observes blocked and recovered windows without changing UIA outcome', { skip: process.platform !== 'win32' }, async () => {
  const startedAt = Date.now();
  let stdout = '';
  let processFailed = false;
  try {
    ({ stdout } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', fileURLToPath(new URL('./windows-uia-prompt-probe.ps1', import.meta.url)),
    ], { timeout: 30000, windowsHide: true }));
  } catch (error) {
    processFailed = true;
    stdout = String(error?.stdout ?? '');
  }
  const safeOutput = safeDiagnosticOutput(stdout);
  console.log(safeOutput || 'TUS_UIA_PROBE_TEST: no-safe-markers');
  assert.equal(processFailed, false, 'the controlled-window probe test exits successfully');
  assert.ok(Date.now() - startedAt < 25000, 'two bounded probe samples and cleanup stay within the test bound');
  for (const marker of [
    'TUS_UIA_PROBE_TEST: owner-responsive',
    'TUS_UIA_PROBE_TEST: blocked-prompt-entered',
    'TUS_UIA_PROBE_TEST: stale-zero-unknown',
    'TUS_UIA_PROBE_TEST: recovered-prompt',
  ]) assert.ok(safeOutput.includes(marker), marker);
  const promptStatuses = [...safeOutput.matchAll(/^TUS_UIA_DIAG: prompt-window-wm-null=(responsive|timeout|unknown)$/gm)]
    .map(match => match[1]);
  assert.equal(promptStatuses.length, 2, 'both captured prompt samples are reported');
  assert.ok(['timeout', 'unknown'].includes(promptStatuses[0]), 'a blocked prompt is never classified as responsive');
  assert.equal(promptStatuses[1], 'responsive', 'the same prompt is responsive after recovery');
  assert.equal((safeOutput.match(/^TUS_UIA_DIAG: owner-window-wm-null=responsive$/gm) || []).length, 2,
    'the owner remains responsive during both prompt samples');
  assert.equal(/Codex activity may continue|0x[0-9a-f]{5,}|[A-Z]:\\/i.test(stdout), false,
    'the test never prints the prompt title, HWND, or path');
});

test('UIA reader capture reports bounded receipts for existing child phases', { skip: process.platform !== 'win32' }, async () => {
  let stdout = '';
  let stderr = '';
  let processFailed = false;
  try {
    ({ stdout, stderr } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', phaseReceiptTest,
    ], { timeout: 15000, windowsHide: true }));
  } catch (error) {
    processFailed = true;
    stdout = String(error?.stdout ?? '');
    stderr = String(error?.stderr ?? '');
  }
  const safeOutput = safeDiagnosticOutput(stdout);
  console.log(safeOutput || 'TUS_UIA_TEST: phase-receipts=unknown');
  assert.equal(processFailed, false, 'the controlled marker sequence keeps the reader outcome');
  const timingLines = safeOutput.split(/\r?\n/).filter(line => line.startsWith('TUS_UIA_TIMING: child-phase-receipts-ms='));
  assert.equal(timingLines.length, 1, 'one bounded phase receipt line is captured');
  const number = '(?:0|[1-9]\\d{0,2}|[1-5]\\d{3}|6[0-4]\\d{2}|6500)';
  const numericLine = new RegExp(`^TUS_UIA_TIMING: child-phase-receipts-ms=json=${number},addtype=${number},fromhandle=${number},scan=${number}$`);
  assert.match(timingLines[0], numericLine, 'all completed marker pairs have bounded numeric receipt intervals');
  assert.equal(/UNAPPROVED|[A-Z]:\\\\/i.test(stdout + stderr), false,
    'the controlled capture contains no private data');
});

test('UIA phase matcher rejects unapproved child phases', () => {
  const source = readFileSync(fileURLToPath(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url)), 'utf8');
  const matcherPrefix = 'private static readonly Regex TokenMatcher = new Regex(@"';
  const matcherStart = source.indexOf(matcherPrefix);
  assert.notEqual(matcherStart, -1, 'the production child-output matcher is present');
  const patternStart = matcherStart + matcherPrefix.length;
  const patternEnd = source.indexOf('", RegexOptions.CultureInvariant)', patternStart);
  assert.ok(patternEnd > patternStart, 'the production matcher closes after its pattern');
  const matcher = new RegExp(source.slice(patternStart, patternEnd));
  assert.match('TUS_UIA_CHILD: phase-child-start', matcher);
  assert.match('TUS_UIA_CHILD: phase-scan-complete', matcher);
  for (const phase of ['child-name-start', 'child-name-done', 'next-sibling-start', 'next-sibling-done']) {
    assert.match('TUS_UIA_CHILD: phase-' + phase, matcher, 'unindexed legacy phase remains accepted');
    assert.match('TUS_UIA_CHILD: phase-' + phase + '-0', matcher, 'ordinal zero is accepted');
    assert.match('TUS_UIA_CHILD: phase-' + phase + '-63', matcher, 'ordinal 63 is accepted');
    assert.doesNotMatch('TUS_UIA_CHILD: phase-' + phase + '-64', matcher, 'ordinal above the loop bound is rejected');
  }
  assert.doesNotMatch('TUS_UIA_CHILD: phase-unapproved-test-output', matcher,
    'only emitted safe phases should be accepted');
});
