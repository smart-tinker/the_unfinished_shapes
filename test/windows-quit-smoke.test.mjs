import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runPowerShell = promisify(execFile);

test('real native quit prompt runs without CI auto-confirm and skips closed-app cleanup', async () => {
  const source = await readFile(new URL('../scripts/windows-installer-smoke.mjs', import.meta.url), 'utf8');
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const launch = source.match(/async function launch[\s\S]*?(?=\nasync function close)/)?.[0];
  assert.ok(launch, 'installer smoke launch helper exists');
  assert.match(launch, /realQuitPrompt\s*\?\s*\[\]\s*:\s*\['--tus-smoke-confirm-quit'\]/);

  const acceptance = source.slice(source.indexOf('const promptApp ='), source.indexOf('// Restart the installed candidate'));
  assert.match(acceptance, /promptProcess\s*=\s*instance\.process\(\)/);
  assert.match(acceptance, /promptProcess\.exitCode/);
  assert.doesNotMatch(acceptance, /promptGraphics\.assertNoErrors\(\)/);
  assert.match(automation, /const \{ error, stdout, stderr \} = await new Promise/);
  assert.match(automation, /const output = \[stdout, stderr\]/);
  assert.match(windowsUI, /TUS_UIA: quit-dialog-not-found/);
  assert.match(windowsUI, /TUS_UIA: automation-error-/);
  assert.match(windowsUI, /GetForegroundWindow/);
  assert.doesNotMatch(windowsUI, /GetForegroundOwnedWindow|foreground-window-not-owned/);
  assert.match(windowsUI, /TUS_UIA: prompt-window-matched/);
  assert.match(windowsUI, /TUS_UIA: prompt-dialog-process-match/);
  const powershellActions = windowsUI.slice(windowsUI.indexOf('switch ($Action) {'));
  assert.doesNotMatch(powershellActions, /\|\|/, 'PowerShell branches use PowerShell logical operators');

  assert.match(windowsUI, /function Find-ExpectedPromptWindowBounded/);
  assert.match(windowsUI, /FindExpectedPromptWindow\(\$ProcessId, \$OwnerWindowHandle\)/);
  const boundedFinderStart = windowsUI.indexOf('function Find-ExpectedPromptWindowBounded');
  const boundedFinderEnd = windowsUI.indexOf('function Write-PromptEvidence', boundedFinderStart);
  const boundedFinder = windowsUI.slice(boundedFinderStart, boundedFinderEnd);
  assert.match(boundedFinder, /AddSeconds\(15\)/);
  assert.match(boundedFinder, /Start-Sleep -Milliseconds 100/);
  assert.match(windowsUI, /Find-ExpectedPromptWindowBounded/);
  const titleStart = windowsUI.indexOf('public static string GetWindowTitle');
  const titleEnd = windowsUI.indexOf('private static string NormalizePromptText', titleStart);
  const titleReader = windowsUI.slice(titleStart, titleEnd);
  assert.match(titleReader, /SendMessageTimeoutText/);
  assert.match(titleReader, /WM_GETTEXT/);
  assert.match(titleReader, /SMTO_ABORTIFHUNG\s*\|\s*SMTO_BLOCK,\s*1000/);
  assert.match(windowsUI, /SendMessageTimeoutText/);
  assert.match(windowsUI, /SMTO_ABORTIFHUNG\s*\|\s*SMTO_BLOCK,\s*1000/);
  assert.match(windowsUI, /FindExpectedQuitButton/);
  assert.match(windowsUI, /ClickNativePromptButton/);
  assert.match(windowsUI, /buttons\.Count != 2/);
  const finderStart = windowsUI.indexOf('public static IntPtr FindExpectedPromptWindow');
  const finderEnd = windowsUI.indexOf('public static bool ActivateExpectedPromptWindow', finderStart);
  const finder = windowsUI.slice(finderStart, finderEnd);
  assert.match(finder, /EnumWindows\(/);
  assert.match(finder, /IsOwnedByExpectedWindow\(window, expectedOwner\)/);
  assert.match(finder, /if \(processId != expectedProcessId\)/);
  assert.match(finder, /window-process-mismatch/);
  assert.match(windowsUI, /GetWindowProcessId\(expectedOwner\) == expectedProcessId/);
  assert.match(windowsUI, /GetWindowProcessId\(dialog\) == expectedProcessId/);
  assert.match(finder, /IsWindowVisible\(window\)/);
  assert.match(finder, /IsWindowEnabled\(window\)/);
  assert.match(finder, /GetWindowTitle\(window\) == "Codex activity may continue"/);
  assert.match(windowsUI, /GetWindow\(window, GW_OWNER\)/);
  assert.match(windowsUI, /GetAncestor\(window, GA_ROOTOWNER\)/);
  assert.match(windowsUI, /IsExpectedPromptWindow\(dialog, expectedProcessId, expectedOwner\)/);
  assert.match(finder, /window-ambiguous/);
  assert.match(windowsUI, /TUS_UIA: exact-foreground-prompt-matched/);
  const promptStart = windowsUI.indexOf("  { $_ -eq 'keep-open' -or $_ -eq 'quit-anyway' } {");
  const promptEnd = windowsUI.indexOf("\n  'assert-exact-body-recognized' {", promptStart);
  const prompt = windowsUI.slice(promptStart, promptEnd);
  const firstMatcher = prompt.indexOf('Find-ValidatedPromptButton');
  const foreground = prompt.indexOf('ActivateExpectedPromptWindow');
  const secondMatcher = prompt.indexOf('Find-ValidatedPromptButton', firstMatcher + 1);
  const nativeButtonClick = prompt.indexOf('[TusWindowLookup]::ClickNativePromptButton');
  assert.ok(firstMatcher >= 0 && firstMatcher < foreground && foreground < secondMatcher && secondMatcher < nativeButtonClick,
    'the process-owned exact prompt is matched, foregrounded, revalidated and only then clicked');
  const activationStart = windowsUI.indexOf('public static bool ActivateExpectedPromptWindow');
  const activationEnd = windowsUI.indexOf('public static IntPtr FindExpectedQuitButton', activationStart);
  const activation = windowsUI.slice(activationStart, activationEnd);
  assert.match(activation, /SetForegroundWindow\(dialog\)/);
  assert.match(activation, /GetForegroundWindow\(\) == dialog/);
  assert.match(windowsUI, /GetWindowThreadProcessId/);
  const mismatchStart = windowsUI.indexOf("  'assert-body-mismatch-rejected' {");
  const mismatchEnd = windowsUI.indexOf("\n  'dismiss-test-prompt' {", mismatchStart);
  const mismatchAction = windowsUI.slice(mismatchStart, mismatchEnd);
  assert.match(mismatchAction, /Find-ExpectedPromptWindowBounded/);
  assert.doesNotMatch(mismatchAction, /ActivateExpectedPromptWindow|ClickNativePromptButton/,
    'a changed body is rejected without foregrounding or clicking');
  assert.doesNotMatch(windowsUI, /FindWindow\(/);
});


test('native quit reuses only private run-scoped UIA helper assemblies', async () => {
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const childReader = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  const cache = await readFile(new URL('../scripts/windows-uia-type-assembly.ps1', import.meta.url), 'utf8');
  const flow = automation.slice(automation.indexOf('export async function quitPromptAcceptance'));
  assert.match(flow, /randomBytes\(16\)\.toString\('hex'\)/);
  assert.match(flow, /const uiaTypeAssemblyTempRoot = tmpdir\(\)/);
  assert.match(flow, /ui\(\.\.\.args, uiaTypeAssemblyDirectory, mode, uiaTypeAssemblyTempRoot\)/);
  assert.doesNotMatch(flow, /await mkdir\(uiaTypeAssemblyDirectory\)/);
  assert.match(cache, /CreateDirectory\(\$fullPath, \$acl\)/);
  assert.match(flow, /await rm\(uiaTypeAssemblyDirectory, \{ recursive: true, force: true \}\)/);
  assert.equal((flow.match(/\bui\(/g) || []).length, 1,
    'every acceptance action goes through the same per-run UIA assembly directory');
  assert.ok(flow.includes('const runUia = (action, pid, menuKey, apartment, ownerWindowHandle) => {'));
  assert.ok(flow.includes('return ui(action, pid, menuKey, apartment, ownerWindowHandle, uiaTypeAssemblyDirectory, mode, uiaTypeAssemblyTempRoot);'));
  assert.ok(flow.includes("await runUia('file-menu-exit', pid, exitMenuKey);"));
  assert.match(windowsUI, /\[string\]\$UiaTypeAssemblyTempRoot/);
  assert.match(windowsUI, /Initialize-UiaTypeAssemblyDirectory -Directory \$UiaTypeAssemblyDirectory -TempRoot \$UiaTypeAssemblyTempRoot/);
  assert.match(windowsUI, /Add-UiaTypeDefinition[\s\S]*TusWindowLookup/);
  assert.match(childReader, /Add-UiaTypeDefinition[\s\S]*TusUiaOutputCapture/);
  assert.match(cache, /SetAccessRuleProtection\(\$true, \$false\)/);
  assert.ok(cache.includes('$fileAcl.SetAccessRuleProtection($true, $false)'));
  assert.ok(cache.includes('[IO.File]::SetAccessControl($assemblyPath, $fileAcl)'));
  assert.match(cache, /ReparsePoint/);
  assert.match(cache, /GetAccessRules/);
  assert.match(cache, /\[IO\.Directory\]::GetAccessControl\(\$fullPath\)/);
  assert.match(cache, /\[IO\.File\]::GetAccessControl\(\$assemblyPath\)/);
  assert.doesNotMatch(cache, /Get-Acl|Set-Acl/);
  assert.match(cache, /Add-Type -LiteralPath \$assemblyPath -PassThru/);
  assert.match(cache, /-OutputAssembly \$assemblyPath -OutputType Library -PassThru/);
  assert.match(childReader, /Add-Type -AssemblyName UIAutomationTypes/);
  assert.match(childReader, /Add-Type -AssemblyName UIAutomationClient/);
  assert.match(childReader, /-EncodedCommand/);
});

test('Windows UI automation preserves child output for safe failure reporting', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const uiStart = source.indexOf('async function ui');
  const uiEnd = source.indexOf('async function promptOwnerWindowIdentity', uiStart);
  assert.ok(uiStart >= 0 && uiEnd > uiStart, 'the UI wrapper slice has explicit function boundaries');
  const ui = source.slice(uiStart, uiEnd);
  assert.match(ui, /execFile\('powershell\.exe'/);
  assert.match(ui, /resolve\(\{\s*error,\s*stdout,\s*stderr\s*\}\)/);
  assert.match(ui, /error\.killed/);
  assert.match(ui, /error\.signal/);
  assert.doesNotMatch(ui, /stderrLine/);
});


test('quit prompt acceptance helper loads as valid ESM', async () => {
  await import('../scripts/quit-prompt-acceptance.mjs');
});


test('Windows quit UI reports its latest safe phase when native automation times out', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const timeout = Number(automation.match(/timeout:\s*(\d+)/)?.[1]);
  assert.ok(timeout >= 25000, 'PowerShell timeout includes startup plus the full 15-second dialog wait');
  for (const marker of [
    'script-start', 'window-api-ready', 'locating-process-dialog', 'prompt-window-matched',
    'foreground-title-matched', 'exact-foreground-prompt-matched', 'dialog-accessible', 'quit-dialog-not-found',
  ]) {
    assert.ok(windowsUI.includes('TUS_UIA: ' + marker), 'PowerShell reports ' + marker);
  }
  assert.match(windowsUI, /automation-error-\$errorType-at-\$script:uiPhase/);
  assert.match(windowsUI, /\$script:uiPhase = 'checking-process-owned-prompt-window'/);
  assert.match(windowsUI, /\$script:uiPhase = 'foregrounding-exact-prompt'/);
  assert.match(windowsUI, /\$script:uiPhase = 'checking-exact-dialog-buttons'/);
  assert.match(windowsUI, /TUS_UIA: prompt-\$promptStatus/);
  assert.doesNotMatch(windowsUI, /GetProcessWindows|reading-owned-window/);
});


test('bounded UIA child overflow is unavailable, not a definite mismatch', async () => {
  const uia = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  const traversalStart = uia.indexOf('for ($childOrdinal');
  const traversalEnd = uia.indexOf('for ($index', traversalStart);
  const traversal = uia.slice(traversalStart, traversalEnd);
  assert.ok(traversalStart >= 0, 'the production child loop exists');
  assert.ok(traversalEnd > traversalStart, 'the matcher follows the bounded child loop');
  const cap = traversal.indexOf('if ($childOrdinal -eq 63) {');
  assert.ok(cap >= 0, 'the reader reaches its bound after 64 entries');
  const guardElse = traversal.indexOf('} else {', cap);
  assert.ok(guardElse >= 0, 'the child-64 guard has a separate in-bound branch');
  const uncachedSibling = traversal.indexOf('$nextElement = $walker.GetNextSibling($element)', cap);
  assert.ok(uncachedSibling >= 0, 'the overflow check requests only sibling existence');
  const cachedSibling = traversal.indexOf('$nextElement = $walker.GetNextSibling($element, $cacheRequest)', cap);
  assert.ok(cachedSibling >= 0, 'in-bound children request cached Name');
  const existenceCheck = traversal.indexOf('if ($null -ne $nextElement)', guardElse);
  assert.ok(existenceCheck >= 0, 'the overflow result is checked after sibling lookup');
  const unavailable = traversal.indexOf("[Console]::Out.WriteLine('unavailable')", existenceCheck);
  assert.ok(unavailable >= 0, 'overflow emits unavailable');
  const unavailableExit = traversal.indexOf('exit 1', unavailable);
  assert.ok(unavailableExit >= 0, 'unavailable exits unsuccessfully');
  assert.ok(uncachedSibling < guardElse, 'child 64 checks its next sibling without a cache request');
  assert.ok(cachedSibling > guardElse, 'only the in-bound branch requests cached Name');
  assert.ok(existenceCheck > cachedSibling, 'the existing sibling result is checked after branch selection');
  assert.ok(unavailable > existenceCheck && unavailableExit > unavailable && unavailableExit < traversalEnd,
    'a sibling beyond child 64 returns unavailable before the mismatch matcher');
  const mismatch = uia.indexOf("TUS_UIA_CHILD: mismatch");
  assert.ok(mismatch >= 0 && mismatch > traversalEnd, 'a truncated scan never reaches definite mismatch');
  assert.match(uia, /if \(\$process\.ExitCode -eq 0 -and \$results\.Count -gt 0\)[\s\S]*return 'unavailable'/,
    'overflow failure remains unavailable at the parent-reader boundary');
});


test('Windows UIA child scan rejects an expected message and detail beyond child 64 as unavailable', { skip: process.platform !== 'win32' }, async () => {
  const source = (await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8'))
    .replace(/\r\n/g, '\n');
  const childStart = source.indexOf("$childScript = @'\n");
  const childEnd = source.indexOf("\n'@", childStart);
  assert.ok(childStart >= 0 && childEnd > childStart, 'the production child script is present');
  const childScript = source.slice(childStart + "$childScript = @'\n".length, childEnd);
  const scanStart = childScript.indexOf('$expected = @($payload.expectedMessages)');
  const scanEnd = childScript.indexOf('\n} catch {', scanStart);
  assert.ok(scanStart >= 0 && scanEnd > scanStart, 'the production scan and matcher are present');
  const productionWalker = '$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker';
  const productionScanAndMatch = childScript.slice(scanStart, scanEnd);
  assert.ok(productionScanAndMatch.includes(productionWalker), 'the production UIA walker is identified');
  const scanAndMatch = productionScanAndMatch.replace(productionWalker, '');

  const powershell = [
    'Add-Type -AssemblyName UIAutomationTypes',
    'Add-Type -AssemblyName UIAutomationClient',
    '$payload = [pscustomobject]@{',
    '  expectedMessages = @("Codex may still be working in this conversation.", "The current Codex activity is unknown.")',
    '  expectedDetails = @("Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.", "Codex state could not be confirmed. Keep the game open and reconnect to check the conversation, or quit anyway.")',
    '  goalStatusPrefix = "Native Goal status: "',
    '}',
    '$nodes = @()',
    'for ($index = 0; $index -lt 66; $index++) {',
    '  $name = "child-" + ($index + 1)',
    '  if ($index -eq 64) { $name = $payload.expectedMessages[0] }',
    '  if ($index -eq 65) { $name = $payload.goalStatusPrefix + "active. " + $payload.expectedDetails[0] }',
    '  $node = [pscustomobject]@{ Cached = [pscustomobject]@{ Name = $name } }',
    '  $nodes += $node',
    '}',
    '$walker = [pscustomobject]@{ Nodes = $nodes }',
    '$walker | Add-Member -MemberType ScriptMethod -Name GetFirstChild -Value { param($root, $cacheRequest) return $this.Nodes[0] }',
    '$walker | Add-Member -MemberType ScriptMethod -Name GetNextSibling -Value { param($current, $cacheRequest) $index = [array]::IndexOf($this.Nodes, $current); if ($index + 1 -lt $this.Nodes.Count) { return $this.Nodes[$index + 1] }; return $null }',
    '$root = [pscustomobject]@{}',
    scanAndMatch,
  ].join('\n');
  const encodedCommand = Buffer.from(powershell, 'utf16le').toString('base64');
  let exitCode = 0;
  let stdout = '';
  try {
    ({ stdout } = await runPowerShell('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand,
    ], { timeout: 15000, windowsHide: true }));
  } catch (error) {
    exitCode = error?.code;
    stdout = String(error?.stdout ?? '');
  }
  const output = stdout.split(/\r?\n/);
  assert.equal(exitCode, 1, 'the overflow path exits unavailable');
  assert.ok(output.includes('unavailable'), 'a sibling beyond child 64 emits unavailable');
  assert.ok(!output.includes('TUS_UIA_CHILD: mismatch'), 'truncated scan is never reported as a definite mismatch');
  assert.ok(!output.some(line => /^TUS_UIA_CHILD: matched-[01]$/.test(line)),
    'the beyond-bound prompt is not accepted by a truncated scan');
});

test('Windows UIA cached-name fixture exercises exact matching, mismatch and 64-child overflow', { skip: process.platform !== 'win32' }, async () => {
  const source = (await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8'))
    .replace(/\r\n/g, '\n');
  const childStart = source.indexOf("$childScript = @'\n");
  const childEnd = source.indexOf("\n'@", childStart);
  assert.ok(childStart >= 0 && childEnd > childStart, 'the production child script is present');
  const childScript = source.slice(childStart + "$childScript = @'\n".length, childEnd);
  const scanStart = childScript.indexOf('$expected = @($payload.expectedMessages)');
  const scanEnd = childScript.indexOf('\n} catch {', scanStart);
  assert.ok(scanStart >= 0 && scanEnd > scanStart, 'the production scan and matcher are present');
  const productionWalker = '$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker';
  const productionScanAndMatch = childScript.slice(scanStart, scanEnd);
  assert.ok(productionScanAndMatch.includes(productionWalker), 'the production ControlViewWalker is identified');
  const scanAndMatch = productionScanAndMatch.replace(productionWalker, '$walker = $walkerFixture');

  const expectedMessage = 'Codex may still be working in this conversation.';
  const expectedDetail = 'Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.';
  const statusDetail = 'Native Goal status: active. ' + expectedDetail;
  const overflowNames = Array.from({ length: 64 }, (_, index) => 'fixture-child-' + (index + 1))
    .concat([expectedMessage, statusDetail]);
  const scenarios = [
    { names: [expectedMessage, statusDetail], outcome: 'matched-0' },
    { names: [expectedMessage + ' changed', statusDetail], outcome: 'mismatch' },
    { names: [expectedMessage, statusDetail + ' changed'], outcome: 'mismatch' },
    { names: overflowNames, outcome: 'unavailable' },
  ];

  const runScenario = async names => {
    const fixtureNames = names.map(name => "'" + name.replace(/'/g, "''") + "'").join(', ');
    const powershell = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName UIAutomationTypes',
      'Add-Type -AssemblyName UIAutomationClient',
      '$payload = [pscustomobject]@{',
      '  expectedMessages = @("Codex may still be working in this conversation.", "The current Codex activity is unknown.")',
      '  expectedDetails = @("Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.", "Codex state could not be confirmed. Keep the game open and reconnect to check the conversation, or quit anyway.")',
      '  goalStatusPrefix = "Native Goal status: "',
      '}',
      '$fixtureNames = @(' + fixtureNames + ')',
      '$nodes = @()',
      'foreach ($name in $fixtureNames) {',
      '  $node = [pscustomobject]@{ Name = $name; CacheNameAvailable = $false; PropertyReadCalls = 0 }',
      '  $node | Add-Member -MemberType ScriptProperty -Name Cached -Value { if (-not $this.CacheNameAvailable) { throw "cache-request-missing" }; return [pscustomobject]@{ Name = $this.Name } }',
      '  $node | Add-Member -MemberType ScriptMethod -Name GetCurrentPropertyValue -Value { $this.PropertyReadCalls++; throw "uncached-name-read-used" }',
      '  $nodes += $node',
      '}',
      '$walkerFixture = [pscustomobject]@{ Nodes = $nodes; FirstChildCalls = 0; NextSiblingCalls = 0 }',
      '$walkerFixture | Add-Member -MemberType ScriptMethod -Name GetFirstChild -Value { param($root, $cacheRequest) $this.FirstChildCalls++; if ($null -ne $cacheRequest -and $cacheRequest.GetType().FullName -eq "System.Windows.Automation.CacheRequest" -and $cacheRequest.TreeScope -eq [System.Windows.Automation.TreeScope]::Element) { $this.Nodes[0].CacheNameAvailable = $true }; return $this.Nodes[0] }',
      '$walkerFixture | Add-Member -MemberType ScriptMethod -Name GetNextSibling -Value { param($current, $cacheRequest) $this.NextSiblingCalls++; $index = [array]::IndexOf($this.Nodes, $current); if ($index -eq 63 -and $null -ne $cacheRequest) { throw "overflow-name-cache-requested" }; if ($index + 1 -lt $this.Nodes.Count) { $next = $this.Nodes[$index + 1]; if ($null -ne $cacheRequest -and $cacheRequest.GetType().FullName -eq "System.Windows.Automation.CacheRequest" -and $cacheRequest.TreeScope -eq [System.Windows.Automation.TreeScope]::Element) { $next.CacheNameAvailable = $true }; return $next }; return $null }',
      '$root = [pscustomobject]@{}',
      'if ($null -eq $walkerFixture.Nodes[0].Name) { throw "fixture-not-ready" }',
      '[Console]::Out.WriteLine("TUS_UIA_FIXTURE: walker-ready")',
      'try {',
      scanAndMatch,
      '} catch {',
      '  if ($_.Exception.Message -match "uncached-name-read-used" -and $walkerFixture.FirstChildCalls -eq 1 -and $walkerFixture.Nodes[0].PropertyReadCalls -eq 1) {',
      '    [Console]::Out.WriteLine("TUS_UIA_FIXTURE: uncached-name-read-used")',
      '    exit 17',
      '  }',
      '  [Console]::Out.WriteLine("TUS_UIA_FIXTURE: other-error")',
      '  exit 18',
      '}',
    ].join('\n');
    const encodedCommand = Buffer.from(powershell, 'utf16le').toString('base64');
    let exitCode = 0;
    let stdout = '';
    try {
      ({ stdout } = await runPowerShell('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand,
      ], { timeout: 15000, windowsHide: true }));
    } catch (error) {
      exitCode = Number(error?.code);
      stdout = String(error?.stdout ?? '');
    }
    const output = stdout.split(/\r?\n/);
    const scanCompleteMarker = 'TUS_UIA_CHILD: phase-scan-complete';
    const scanCompleteIndex = output.indexOf(scanCompleteMarker);
    const scanCompleteCount = output.filter(line => line === scanCompleteMarker).length;
    const lastTraversalIndex = output.reduce((last, line, index) =>
      /^TUS_UIA_CHILD: phase-(?:child-name-done-[0-9]+|next-sibling-done-[0-9]+)$/.test(line) ? index : last, -1);
    const resultIndex = output.findIndex(line => /^TUS_UIA_CHILD: (?:matched-[01]|mismatch)$/.test(line));
    const result = (outcome, terminalIndex = resultIndex) => ({
      outcome, scanCompleteIndex, scanCompleteCount, lastTraversalIndex,
      lastTraversalMarker: lastTraversalIndex >= 0 ? output[lastTraversalIndex] : null,
      terminalIndex,
    });
    if (!output.includes('TUS_UIA_FIXTURE: walker-ready')) return result('fixture-not-ready');
    if (exitCode === 17 && output.includes('TUS_UIA_FIXTURE: uncached-name-read-used')) {
      return result('uncached-name-read-used');
    }
    if (exitCode === 18 || output.includes('TUS_UIA_FIXTURE: other-error')) return result('fixture-error');
    if (exitCode === 0 && output.includes('TUS_UIA_CHILD: matched-0')) return result('matched-0');
    if (exitCode === 0 && output.includes('TUS_UIA_CHILD: mismatch')) return result('mismatch');
    if (exitCode === 1 && output.includes('unavailable') && !output.includes('TUS_UIA_CHILD: mismatch')) {
      return result('unavailable', output.indexOf('unavailable'));
    }
    return result('fixture-error');
  };

  const observed = [];
  for (const scenario of scenarios) observed.push(await runScenario(scenario.names));
  assert.deepEqual(observed.map(result => result.outcome), scenarios.map(scenario => scenario.outcome),
    'the production scan reads cached Name while preserving exact match, mismatch and overflow outcomes');
  for (const result of observed.slice(0, 3)) {
    assert.equal(result.scanCompleteCount, 1, 'a complete bounded traversal emits one completion marker');
    assert.ok(result.lastTraversalIndex >= 0 && result.scanCompleteIndex > result.lastTraversalIndex,
      'scan completion follows the last captured child traversal');
    assert.ok(result.terminalIndex > result.scanCompleteIndex,
      'matching or mismatch output follows scan completion');
  }
  assert.equal(observed[3].lastTraversalMarker, 'TUS_UIA_CHILD: phase-next-sibling-done-63',
    'the 64th child sibling lookup is observed before overflow is rejected');
  assert.ok(observed[3].lastTraversalIndex >= 0 && observed[3].lastTraversalIndex < observed[3].terminalIndex,
    'overflow is returned after the child-64 boundary and before unavailable');
  assert.equal(observed[3].scanCompleteCount, 0,
    'a truncated overflow scan emits no completion marker');
  assert.ok(observed[3].scanCompleteIndex < 0,
    'the fail-closed overflow path never claims scan completion');
});

test('native quit prompt body uses exact message text and bounded STA UI Automation', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const expectedBlock = windowsUI.slice(windowsUI.indexOf('$expectedMessages ='), windowsUI.indexOf('switch ($Action)'));
  assert.match(expectedBlock, /Codex may still be working in this conversation/);
  assert.match(expectedBlock, /The current Codex activity is unknown/);
  assert.match(expectedBlock, /Quitting TUS closes its Codex connection/);
  assert.match(expectedBlock, /Codex state could not be confirmed/);
  assert.match(expectedBlock, /Native Goal status:/);

  const uia = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  assert.match(uia, /TreeWalker\]::ControlViewWalker/);
  assert.match(uia, /\.GetFirstChild\(\$root,\s*\$cacheRequest\)/);
  assert.doesNotMatch(uia, /\.FindFirst\(/);
  assert.match(uia, /\$childOrdinal -lt 64/);
  assert.match(uia, /GetNextSibling/);
  assert.match(uia, /\$cacheRequest = New-Object System\.Windows\.Automation\.CacheRequest/);
  assert.match(uia, /\$cacheRequest\.TreeScope = \[System\.Windows\.Automation\.TreeScope\]::Element/);
  assert.match(uia, /\$cacheRequest\.Add\(\[System\.Windows\.Automation\.AutomationElement\]::NameProperty\)/);
  assert.match(uia, /\$element\.Cached\.Name/);
  assert.ok(uia.includes('$elements = [System.Collections.Generic.List[string]]::new()'));
  assert.match(uia, /\$elements\.Add\(\$elementName\)/);
  assert.doesNotMatch(uia, /\$elements\s*\+=/);
  assert.doesNotMatch(uia, /Element\s*=\s*\$element/,
    'the completed matcher does not retain unused UIA element references');
  assert.match(uia, /\$elements\[\$childIndex\]/);
  assert.match(uia, /\$elements\[\$detailIndex\]/);
  assert.match(uia, /\.GetNextSibling\(\$element,\s*\$cacheRequest\)/);
  assert.doesNotMatch(uia, /\.GetCurrentPropertyValue\(/, 'production names come only from the cached element property');
  assert.match(uia, /detail/);
  assert.match(uia, /TUS_UIA_CHILD: phase-fromhandle-start/);
  for (const marker of ['phase-child-start', 'phase-payload-read-start', 'phase-payload-parse-start', 'phase-payload-decode-start', 'phase-payload-decode-done', 'phase-payload-json-start', 'phase-payload-json-done', 'phase-addtype-types-start', 'phase-addtype-client-start', 'phase-first-child-start']) {
    assert.ok(uia.includes('TUS_UIA_CHILD: ' + marker), 'UIA child reports ' + marker);
  }
  for (const phase of ['child-name-start', 'child-name-done', 'next-sibling-start', 'next-sibling-done']) {
    assert.ok(uia.includes("'TUS_UIA_CHILD: phase-" + phase + "-' + $childOrdinal"), 'UIA child reports bounded indexed phase ' + phase);
  }
  assert.match(uia, /TUS_UIA_CHILD: phase-first-child-start/);
  assert.match(uia, /Test-ExpectedPromptDetail/);
  assert.match(uia, /\[ValidateSet\('STA','MTA'\)\]\[string\]\$Apartment = 'MTA'/);
  assert.match(uia, /NonInteractive -' \+ \$Apartment \+ ' -EncodedCommand/);
  assert.match(uia, /fromHandleWatch = Stopwatch\.StartNew\(\)/);
  assert.match(uia, /FromHandleMilliseconds/);
  assert.match(uia, /UseShellExecute = \$false/);
  assert.match(uia, /RedirectStandardInput = \$true/);
  assert.match(uia, /WaitForExit\(\$remaining\)/);
  assert.match(uia, /6500 - \[int\]\$watch\.ElapsedMilliseconds/);
  assert.match(uia, /\.Kill\(\)/);
  assert.doesNotMatch(uia, /TreeScope\]::Descendants|\.FindAll\(/);
});


test('Windows quit prompt acceptance mutates message and detail independently', async () => {
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  assert.match(automation, /assertModifiedPromptIsNotClicked\(app, pid, 'message', ownerWindow, runUia\)/);
  assert.match(automation, /assertModifiedPromptIsNotClicked\(app, pid, 'detail', ownerWindow, runUia\)/);
  assert.match(automation, /Modified activity detail\./);
  assert.match(automation, /mainProcessMatches: app\.isReady\(\) && process\.pid === expectedPid/);
  assert.doesNotMatch(automation, /mainProcessId/);
  assert.doesNotMatch(automation, /assert\.equal\(await app\.evaluate\(\(\) => process\.pid\), pid/);
  assert.match(automation, /rejecting a modified prompt leaves the same TUS main process running/);
  assert.match(automation, /TUS_QUIT_TEST: ' \+ modifiedField \+ '-probe-'/);
  assert.match(automation, /const keepOpenOutcome = matcherRejected\s*\?\s*await safeKeepOpenOutcome\(\(\) => runUia\('keep-open', pid, undefined, 'MTA', ownerWindow\.handleHex\)\)\s*:\s*'not-run'/,
    'the second Keep Open call runs only after a definite mismatch');
  assert.match(automation, /const keepOpenRejected = keepOpenOutcome === 'expected-body-mismatch'/,
    'only the exact safe body-mismatch outcome satisfies the rejection gate');
  assert.match(automation, /prompt-reader-timeout-phase-\(\[a-z0-9-\]\+\)/);
  assert.match(automation, /TUS_QUIT_COMPARE: /);
  assert.match(automation, /fromhandle/);
  assert.match(automation, /-ms=\\d\{1,6\}/);
  assert.match(automation, /const apartmentOrder = modifiedField === 'detail' \? \['STA', 'MTA'\] : \['MTA', 'STA'\]/);
  assert.match(automation, /window-title-mismatch/);
  assert.match(automation, /quit-dialog-not-found/);
  assert.match(automation, /automation-error-\[a-z0-9\]\+-at-\[a-z0-9-\]\+/i);
  assert.match(windowsUI, /TUS_UIA: prompt-\$status/);
  const dismissStart = windowsUI.indexOf("  'dismiss-test-prompt' {");
  const dismissEnd = windowsUI.indexOf("  'file-menu-open' {", dismissStart);
  const dismiss = windowsUI.slice(dismissStart, dismissEnd);
  assert.equal((dismiss.match(/prompt-reader-timeout-\$script:uiaPromptTimeoutPhase/g) ?? []).length, 2,
    'both prompt-dismissal failure boundaries retain the bounded UIA reader phase');
  const postActivationStart = dismiss.indexOf("if ([TusWindowLookup]::LastPromptStatus -notin @('expected-body-mismatch', 'matched') -or");
  const foregroundFailure = dismiss.indexOf("Write-Output 'TUS_UIA: prompt-foreground-activation-rejected'", postActivationStart);
  const timeoutPhase = dismiss.indexOf('TUS_UIA: prompt-reader-timeout-', postActivationStart);
  assert.ok(foregroundFailure >= 0 && timeoutPhase > foregroundFailure,
    'the bounded marker tail preserves post-activation reader failures');
});

test('Windows quit acceptance recognizes the status-prefixed known detail', async () => {
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  assert.match(automation, /assertKnownStatusDetailIsRecognized\(app, pid, ownerWindow, runUia\)/);
  assert.match(automation, /Native Goal status: active\./);
  assert.match(automation, /mainProcessMatches: app\.isReady\(\) && process\.pid === expectedPid/);
  assert.match(automation, /recognizing the known prompt leaves the same TUS main process running/);
  assert.match(automation, /assert\.equal\(await app\.evaluate\(\(\{ app \}, expectedPid\) => app\.isReady\(\) && process\.pid === expectedPid, pid\), true,/);
});


test('Windows viewport restore retains its exact assertion and logs a bounded numeric snapshot', async () => {
  const source = await readFile(new URL('../scripts/windows-installer-smoke.mjs', import.meta.url), 'utf8');
  const restoreStart = source.indexOf('await dpiSession.send(\'Emulation.clearDeviceMetricsOverride\')');
  const restoreEnd = source.indexOf("graphics.phase('manual UI create, select, edit and remove')", restoreStart);
  const restore = source.slice(restoreStart, restoreEnd);
  const baselineStart = source.indexOf('const readWindowGeometry');
  const baseline = source.slice(baselineStart, source.indexOf('const testWindowSize', baselineStart));
  assert.match(baseline, /getContentSize\(\)/);
  assert.match(baseline, /getZoomFactor\(\)/);
  assert.match(baseline, /originalWindowGeometry\.zoomFactor, 1/);
  assert.match(baseline, /assert\.deepEqual\(\[originalViewport\.width, originalViewport\.height\], originalWindowGeometry\.contentSize/);
  assert.match(restore, /await page\.waitForFunction\(expected => innerWidth === expected\.width && innerHeight === expected\.height && devicePixelRatio === expected\.devicePixelRatio, originalViewport, \{ timeout: 30000 \}\)/);
  assert.match(restore, /setBounds\(bounds\), originalWindowGeometry\.bounds/);
  assert.match(restore, /assert\.deepEqual\(await readWindowGeometry\(\), originalWindowGeometry/);
  assert.match(restore, /TUS_VIEWPORT: restore-timeout/);
  assert.match(restore, /devicePixelRatio/);
  const snapshotStart = source.indexOf('const readViewportSnapshot');
  const snapshot = source.slice(snapshotStart, source.indexOf('const originalWindowGeometry', snapshotStart));
  assert.match(snapshot, /scaleFactor: screen\.getDisplayMatching\(bounds\)\.scaleFactor/);
  assert.match(snapshot, /setTimeout\(\(\) => resolve\(null\), 1000\)/);
});


test('native prompt acceptance uses bounded exact title, text and button checks', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const promptStart = windowsUI.indexOf("  { $_ -eq 'keep-open' -or $_ -eq 'quit-anyway' } {");
  const promptEnd = windowsUI.indexOf("\n  'file-menu-open' {", promptStart);
  const prompt = windowsUI.slice(promptStart, promptEnd);
  assert.match(windowsUI, /SMTO_ABORTIFHUNG\s*\|\s*SMTO_BLOCK,\s*1000/);
  assert.match(windowsUI, /GetWindowTitle\(dialog\) != "Codex activity may continue"/);
  assert.match(windowsUI, /GetWindowProcessId\(dialog\) == expectedProcessId/);
  assert.match(windowsUI, /expectedDetails/);
  assert.match(windowsUI, /MatchesExpectedPromptDetail/);
  assert.match(windowsUI, /buttons\.Count != 2/);
  assert.match(windowsUI, /control\.Text == "Keep the game open"/);
  assert.match(windowsUI, /control\.Text == "Quit anyway"/);
  assert.ok(prompt.indexOf('Find-ValidatedPromptButton') >= 0 &&
    prompt.indexOf('Find-ValidatedPromptButton') < prompt.indexOf('[TusWindowLookup]::ClickNativePromptButton'));
  assert.match(prompt, /TUS_UIA: exact-foreground-prompt-matched/);
  assert.doesNotMatch(prompt, /GetProcessWindows/);
});
test('production native quit dialog carries the exact known and unknown message text', async () => {
  const { createQuitConfirmation } = await import('../src/quit-guard.mjs');
  const window = { id: 'main-window' }, calls = [];
  const confirm = createQuitConfirmation({
    dialog: { showMessageBox: async (parent, options) => { calls.push({ parent, options }); return { response: 0 }; } },
    getWindow: () => window,
    isSmokeAutoConfirm: () => false,
  });
  await confirm({ connected: true, goal: { status: 'active' } });
  await confirm(null);
  assert.equal(calls[0].options.title, 'Codex activity may continue');
  assert.equal(calls[0].options.message, 'Codex may still be working in this conversation.');
  assert.equal(calls[0].options.detail, 'Native Goal status: active. Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.');
  assert.equal(calls[1].options.message, 'The current Codex activity is unknown.');
  assert.equal(calls[1].options.detail, 'Codex state could not be confirmed. Keep the game open and reconnect to check the conversation, or quit anyway.');
  assert.deepEqual(calls[0].options.buttons, ['Keep the game open', 'Quit anyway']);
  assert.deepEqual(calls[1].options.buttons, ['Keep the game open', 'Quit anyway']);
});

test('native prompt click revalidates the same foreground child', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const clickStart = windowsUI.indexOf('public static bool ClickNativePromptButton');
  const clickEnd = windowsUI.indexOf('\n  }', clickStart);
  const click = windowsUI.slice(clickStart, clickEnd);
  assert.match(click, /GetForegroundWindow\(\) != dialog/);
  assert.match(click, /GetWindowProcessId\(button\) != dialogProcessId/);
  assert.match(click, /IsExpectedPromptWindow\(dialog, expectedProcessId, expectedOwner\)/);
  assert.match(click, /IsChild\(dialog, button\)/);
  assert.match(click, /GetWindowTitle\(dialog\) != "Codex activity may continue"/);
  assert.match(click, /GetWindowTitle\(button\) != requestedButton/);
});


test('File -> Exit selects the exact Electron menu command on the TUS window', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  assert.match(automation, /Menu\.getApplicationMenu\(\)/);
  assert.match(automation, /menu-will-show/);
  assert.match(automation, /item\.role === 'quit'|\['Exit', 'Quit'\]\.includes\(item\.label\)/);
  assert.match(automation, /file\.submenu\.popup\(\{ window \}\)/);
  assert.match(automation, /await runUia\('file-menu-exit', pid, exitMenuKey\)/);
  assert.match(windowsUI, /SendKeys\]::SendWait\(\$MenuKey\)/);
  assert.match(windowsUI, /SendKeys\]::SendWait\('\{ENTER\}'\)/);
  assert.doesNotMatch(windowsUI, /GetMenu\(/);
  const fileExit = windowsUI.slice(windowsUI.indexOf("  'file-menu-exit' {"));
  const titleGate = fileExit.indexOf("GetWindowTitle($windowHandle) -ne 'The Unfinished Shapes'");
  const chooseQuit = fileExit.indexOf("SendKeys]::SendWait($MenuKey)");
  const activateQuit = fileExit.indexOf("SendKeys]::SendWait('{ENTER}')");
  assert.ok(titleGate >= 0 && chooseQuit > titleGate && activateQuit > chooseQuit,
    'the visible Electron File submenu receives input only after validating the exact TUS window');
});

test('safe UIA failure classification distinguishes a child that reached the window API', async () => {
  const source = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const ui = source.slice(source.indexOf('async function ui'), source.indexOf('async function assertModifiedPromptIsNotClicked'));
  const mutationProbe = source.slice(source.indexOf('async function assertModifiedPromptIsNotClicked'), source.indexOf('async function assertKnownStatusDetailIsRecognized'));
  assert.match(ui, /const detail = safeUiFailureOutcome\(/,
    'production UI failures use the safe classifier');
  assert.match(mutationProbe, /\(\?:script-start\|window-api-ready\)-no-status/,
    'the mutation probe recognizes the safe no-status outcome');
  assert.match(mutationProbe, /console\.log\('TUS_QUIT_TEST: ' \+ modifiedField \+ '-probe-' \+ matcherOutcome\)/,
    'the mutation probe emits the classified outcome as test evidence');
  const { safeUiFailureOutcome } = await import('../scripts/quit-prompt-acceptance.mjs');
  assert.equal(typeof safeUiFailureOutcome, 'function', 'failure classification is available');
  assert.equal(safeUiFailureOutcome(['script-start', 'window-api-ready']) === 'window-api-ready-no-status', true);
  for (const phase of ['first-child-start', 'child-name-start', 'next-sibling-start', 'scan-complete']) {
    const outcome = 'prompt-reader-timeout-phase-' + phase;
    assert.equal(safeUiFailureOutcome([outcome]), outcome);
  }
  for (const phase of ['child-name-start-0', 'child-name-done-63', 'next-sibling-start-0', 'next-sibling-done-63']) {
    const outcome = 'prompt-reader-timeout-phase-' + phase;
    assert.equal(safeUiFailureOutcome([outcome]), outcome);
  }
  assert.equal(safeUiFailureOutcome(['prompt-reader-timeout-phase-next-sibling-done-64']), 'probe-failed',
    'out-of-range ordinals do not become safe timeout phases');
  assert.equal(safeUiFailureOutcome(['prompt-reader-timeout-phase-first-child-start', 'prompt-expected-body-timeout']),
    'prompt-reader-timeout-phase-first-child-start', 'the reader timeout phase wins over the generic body-timeout status');
  assert.equal(safeUiFailureOutcome(['prompt-reader-timeout-phase-first-child-start', 'prompt-expected-body-mismatch']),
    'prompt-expected-body-mismatch', 'a definite mismatch remains stronger than an earlier reader timeout');
  assert.equal(safeUiFailureOutcome(['prompt-expected-body-unavailable', 'modified-body-unverified']),
    'prompt-expected-body-unavailable', 'specific body status wins over the generic unverified marker');
  assert.equal(safeUiFailureOutcome(['window-api-ready', 'automation-error-invalidoperationexception-at-dismissing-test-prompt']),
    'automation-error-invalidoperationexception-at-dismissing-test-prompt');
  assert.equal(safeUiFailureOutcome(['window-api-ready', 'test-prompt-not-found']), 'test-prompt-not-found');
  for (const status of ['owner-window-unavailable', 'window-not-found', 'window-title-mismatch', 'window-owner-mismatch', 'window-process-mismatch', 'window-ambiguous', 'foreground-activation-rejected']) {
    assert.equal(safeUiFailureOutcome(['prompt-' + status]), 'prompt-' + status, 'the fixed prompt status is preserved');
  }
  assert.equal(safeUiFailureOutcome(['script-start', 'window-api-ready', 'private dialog text']) === 'window-api-ready-no-status', true,
    'only allowlisted tokens can become CI evidence');
});


test('owner and captured prompt probes are bounded, safe, and diagnostic-only', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const reader = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const { safeUiDiagnosticLine, safeUiFailureOutcome } = await import('../scripts/quit-prompt-acceptance.mjs');
  for (const name of ['owner-window-wm-null', 'prompt-window-wm-null']) {
    for (const status of ['responsive', 'timeout', 'unknown']) {
      const line = 'TUS_UIA_DIAG: ' + name + '=' + status;
      assert.equal(safeUiDiagnosticLine(line), line);
    }
  }
  const promptReasons = ['not-run-no-budget', 'identity-mismatch', 'ambiguous-native-result'];
  for (const reason of promptReasons) {
    const line = 'TUS_UIA_DIAG: prompt-window-wm-null-reason=' + reason;
    assert.equal(safeUiDiagnosticLine(line), line);
    assert.equal(
      safeUiFailureOutcome(['window-api-ready', line]),
      'window-api-ready-no-status',
      'the reason diagnostic cannot change the UI action outcome',
    );
  }
  for (const status of ['received-before-deadline', 'unknown']) {
    const line = 'TUS_UIA_DIAG: matcher-result=' + status;
    assert.equal(safeUiDiagnosticLine(line), line);
    assert.equal(
      safeUiFailureOutcome(['prompt-reader-timeout-phase-scan-complete', line]),
      'prompt-reader-timeout-phase-scan-complete',
      'matcher receipt diagnostics do not convert a reader timeout into acceptance',
    );
  }
  for (const line of [
    'TUS_UIA_DIAG: owner-window-wm-null=responsive C:\\private',
    'TUS_UIA_DIAG: owner-window-wm-null=blocked',
    'TUS_UIA_DIAG: prompt-window-wm-null=responsive C:\\private',
    'TUS_UIA_DIAG: prompt-window-wm-null=blocked',
    'TUS_UIA_DIAG: prompt-window-wm-null-reason=other',
    'TUS_UIA_DIAG: prompt-window-wm-null-reason=identity-mismatch C:\\private',
    'TUS_UIA_DIAG: matcher-result=mismatch',
    'TUS_UIA_DIAG: matcher-result=received-before-deadline C:\\private',
    'The Unfinished Shapes at C:\\private',
  ]) assert.equal(safeUiDiagnosticLine(line), null);
  for (const name of ['owner-window-wm-null', 'prompt-window-wm-null']) {
    for (const status of ['responsive', 'timeout', 'unknown']) {
      assert.equal(
        safeUiFailureOutcome(['window-api-ready', 'TUS_UIA_DIAG: ' + name + '=' + status]),
        'window-api-ready-no-status',
        'no observer result can change the UI action outcome',
      );
    }
  }
  const timeoutButtonPath = windowsUI.slice(
    windowsUI.indexOf("if ($uiaResult -match '^timeout-"),
    windowsUI.indexOf("if ($uiaResult -match '^matched-"),
  );
  assert.match(timeoutButtonPath, /LastPromptStatus = 'expected-body-timeout'/);
  assert.match(timeoutButtonPath, /return \[IntPtr\]::Zero/);
  assert.equal(timeoutButtonPath.includes('FindExpectedQuitButton'), false,
    'a matcher token observed before timeout cannot reach button lookup');
  assert.match(windowsUI, /private const uint WM_NULL = 0x0000/);
  assert.match(windowsUI, /GetWindowProcessId\(expectedOwner\) != expectedProcessId/);
  const promptProbeStart = windowsUI.indexOf('public static string ProbeExpectedPromptWindow(');
  const promptProbeEnd = windowsUI.indexOf('public static string GetWindowTitle', promptProbeStart);
  assert.ok(promptProbeStart >= 0 && promptProbeEnd > promptProbeStart, 'the captured-HWND probe is present');
  assert.doesNotMatch(windowsUI.slice(promptProbeStart, promptProbeEnd), /FindExpectedPromptWindow|EnumWindows/,
    'the probe never searches for a replacement window');
  const ownerProbeStart = windowsUI.indexOf('public static string ProbeExpectedOwnerWindow(');
  const ownerProbeEnd = windowsUI.indexOf('private static bool IsExpectedPromptProbeWindow', ownerProbeStart);
  assert.ok(ownerProbeStart >= 0 && ownerProbeEnd > ownerProbeStart, 'the owner probe is present');
  const ownerProbe = windowsUI.slice(ownerProbeStart, ownerProbeEnd);
  assert.match(ownerProbe, /uint timeout = Math\.Min\(250u, timeoutMilliseconds\)/);
  assert.match(ownerProbe, /SendMessageTimeoutCommand\(expectedOwner, WM_NULL,[\s\S]*?SMTO_ABORTIFHUNG\s*\|\s*SMTO_BLOCK,\s*timeout,\s*out ignored\)/);
  const promptSend = windowsUI.slice(promptProbeStart, promptProbeEnd);
  assert.match(promptSend, /uint timeout = Math\.Min\(250u, timeoutMilliseconds\)/);
  assert.match(promptSend, /SendMessageTimeoutCommand\(promptWindow, WM_NULL,[\s\S]*?SMTO_ABORTIFHUNG\s*\|\s*SMTO_BLOCK,\s*timeout,\s*out ignored\)/);
  assert.match(windowsUI, /SetLastErrorNative\(ERROR_SUCCESS\);[\s\S]*?IntPtr sent = send\(\);[\s\S]*?Marshal\.GetLastWin32Error\(\)/);
  assert.match(windowsUI, /if \(error == ERROR_TIMEOUT\) return "timeout"/);
  assert.match(windowsUI, /reason = "ambiguous-native-result";/);
  assert.match(promptSend, /out string reason/);
  assert.match(windowsUI, /GetWindowTextNative\(dialog, title, title\.Capacity\)/);
  assert.match(windowsUI, /String\.Equals\(title\.ToString\(\), "Codex activity may continue"/);
  assert.match(windowsUI, /finalThreadId != initialThreadId/);
  assert.match(windowsUI, /Get-UiaPromptBodyResult \$WindowHandle[\s\S]*?-ExpectedProcessId \$ProcessId[\s\S]*?-ExpectedOwnerHandle \$OwnerWindowHandle/);
  assert.match(reader, /if \(value == "phase-fromhandle-start"\)[\s\S]*?ThreadPool\.QueueUserWorkItem\(ProbeOwnerWindow\)[\s\S]*?ThreadPool\.QueueUserWorkItem\(ProbePromptWindow\)/);
  assert.equal((reader.match(/int remaining = 6500 - \(int\)probeBudgetWatch\.ElapsedMilliseconds - 50/g) || []).length, 2,
    'both probes share the original 6.5-second reader budget');
  assert.match(reader, /Math\.Min\(250, remaining\)/);
  assert.match(reader, /if \(fromHandleDone\) status = "unknown"/);
  assert.match(reader, /handle = \$WindowHandle\.ToInt64\(\)/);
  assert.match(reader, /promptWindowProbe\(expectedProcessId, expectedOwnerHandle, promptWindowHandle, timeout, out reason\)/);
  assert.match(reader, /PromptWindowProbeReason/);
  assert.match(reader, /\$Apartment -eq 'MTA'[^\n]*PromptWindowProbeStatus -eq 'unknown'[^\n]*FromHandlePending/);
  assert.match(reader, /ExpectedOwnerHandle, \$WindowHandle, \$ownerWindowProbe, \$promptWindowProbe/);
  assert.match(reader, /TUS_UIA_DIAG: owner-window-wm-null=/);
  assert.match(reader, /TUS_UIA_DIAG: prompt-window-wm-null=/);
  assert.match(automation, /outputLines\.map\(safeUiDiagnosticLine\)/);
});

test('UIA wrapper phases are flushed and safely reach mutation evidence', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const { safeUiFailureOutcome } = await import('../scripts/quit-prompt-acceptance.mjs');
  assert.equal(safeUiFailureOutcome(['prompt-reader-timeout-no-phase']), 'prompt-reader-timeout-no-phase',
    'the fixed no-phase timeout outcome is preserved');
  assert.equal(safeUiFailureOutcome(['ui-child-starting']), 'ui-child-starting',
    'a fixed UIA process phase is retained by the safe whitelist');

  const writerStart = windowsUI.indexOf('function Write-UiaPhaseMarker');
  const writerEnd = windowsUI.indexOf('function Write-PromptEvidence', writerStart);
  assert.ok(writerStart >= 0 && writerEnd > writerStart, 'the UIA wrapper emits fixed phase markers');
  const markerWriter = windowsUI.slice(writerStart, writerEnd);
  for (const phase of [
    'ui-child-starting', 'ui-child-started', 'ui-payload-preparing', 'ui-payload-ready',
    'ui-payload-writing', 'ui-payload-written', 'ui-child-waiting', 'ui-child-finished',
  ]) {
    assert.ok(markerWriter.includes("'" + phase + "'"), 'the marker writer allows ' + phase);
  }
  assert.match(markerWriter, /\[Console\]::Out\.WriteLine/);
  assert.match(markerWriter, /\[Console\]::Out\.Flush\(\)/);
  assert.doesNotMatch(markerWriter, /Write-Output/);

  const uia = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  const phaseIndexes = [
    'ui-child-starting', 'ui-child-started', 'ui-payload-preparing', 'ui-payload-ready',
    'ui-payload-writing', 'ui-payload-written', 'ui-child-waiting', 'ui-child-finished',
  ].map(phase => uia.indexOf("Write-UiaPhaseMarker '" + phase + "'"));
  assert.ok(phaseIndexes.every((index, i) => index >= 0 && (i === 0 || index > phaseIndexes[i - 1])),
    'flushed wrapper markers bracket start, payload and wait operations in order');

  const ui = automation.slice(automation.indexOf('async function ui'), automation.indexOf('async function assertModifiedPromptIsNotClicked'));
  const mutationProbe = automation.slice(automation.indexOf('async function assertModifiedPromptIsNotClicked'), automation.indexOf('async function assertKnownStatusDetailIsRecognized'));
  assert.match(ui, /safeUiFailureOutcome\(markers\.slice\(-3\)/,
    'UI errors reduce captured markers through the safe classifier');
  assert.doesNotMatch(ui, /stderrLine|error\.message/);
  const safeOutcomeSource = mutationProbe.match(/const safeOutcome = \/(.*)\/gi;/);
  assert.ok(safeOutcomeSource, 'mutation probe retains a fixed safe outcome parser');
  const safeOutcomeMatcher = new RegExp(safeOutcomeSource[1], 'i');
  for (const phase of [
    'ui-child-starting', 'ui-child-started', 'ui-child-waiting', 'ui-child-finished',
    'ui-payload-preparing', 'ui-payload-ready', 'ui-payload-writing', 'ui-payload-written',
    'prompt-reader-timeout-phase-payload-decode-start', 'prompt-reader-timeout-phase-payload-json-start',
  ]) assert.ok(safeOutcomeMatcher.test(phase), phase + ' is allowlisted in mutation evidence');
  assert.match(mutationProbe, /console\.log\('TUS_QUIT_TEST: ' \+ modifiedField \+ '-probe-' \+ matcherOutcome\)/);
  const fixtureSetup = automation.slice(automation.indexOf('export async function installSyntheticPromptFixture'), automation.indexOf('export async function abortSyntheticPromptFixture'));
  const fixtureAbort = automation.slice(automation.indexOf('export async function abortSyntheticPromptFixture'), automation.indexOf('export async function waitForSyntheticPromptResult'));
  assert.match(fixtureSetup, /state\.invoked = true/);
  assert.match(fixtureSetup, /state\.ownerWindowMatches/);
  assert.match(fixtureSetup, /process\.pid === expected\.pid/);
  assert.match(fixtureSetup, /window\?\.id === expected\.windowId &&/);
  assert.match(mutationProbe, /TUS_QUIT_PROMPT: invocation=/);
  assert.match(fixtureAbort, /state\?\.invocationCount === 1/);
  assert.match(fixtureAbort, /state\?\.signal\?\.aborted === false/);
  assert.match(fixtureAbort, /state\?\.options\?\.cancelId === 0/);
  const ownerIdentity = automation.slice(automation.indexOf('async function promptOwnerWindowIdentity'), automation.indexOf('const syntheticPromptFixtureKeys'));
  assert.match(ownerIdentity, /processId: process\.pid/);
  assert.match(ownerIdentity, /executablePath: process\.execPath/);
  assert.match(ownerIdentity, /title: window\?\.getTitle\(\)/);
  assert.doesNotMatch(ownerIdentity, /console\.log\([^)]*(?:processId|executablePath|handleHex|windowId)/i);
  const installerSmoke = await readFile(new URL('../scripts/windows-installer-smoke.mjs', import.meta.url), 'utf8');
  assert.match(installerSmoke, /quitPromptAcceptance\(promptApp, page, promptGraphics, installedExe\)/);
  assert.match(automation, /const pid = ownerWindow\.processId/);
  assert.match(automation, /const launcherPid = launcher\.pid/);
  assert.match(automation, /taskkill\.exe', \['\/PID', String\(launcherPid\), '\/T', '\/F'\]/);
  const quitFlow = automation.slice(automation.indexOf('export async function quitPromptAcceptance'));
  assert.ok(quitFlow.indexOf('try {') < quitFlow.indexOf('promptOwnerWindowIdentity(app, expectedExecutable)'),
    'identity failures enter cleanup before native checks');
  assert.match(automation, /promptOwnerWindowIdentity/);
  assert.match(ownerIdentity, /const windows = BrowserWindow\.getAllWindows\(\)/);
  assert.match(automation, /TUS_QUIT_WINDOW: app-exe=match main-process=identified owner-window=captured/);
  assert.match(automation, /saved-game-thread-fixture/);
  assert.doesNotMatch(automation, /console\.log\([^)]*(?:handleHex|windowId|nativeHandle)/i);
  assert.match(automation, /TUS_QUIT_SYNTHETIC_ABORT: fixture=/);
});



test('UIA child wait and cleanup phases are fixed safe diagnostics', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const automation = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const { safeUiFailureOutcome } = await import('../scripts/quit-prompt-acceptance.mjs');
  const phases = [
    'ui-child-killing', 'ui-child-kill-waiting', 'ui-child-exit-checking',
    'ui-child-output-draining', 'ui-child-finally-exit-checking',
    'ui-child-finally-killing', 'ui-child-finally-waiting', 'ui-child-disposing',
  ];
  for (const phase of phases) {
    assert.equal(safeUiFailureOutcome([phase]), phase, phase + ' is a fixed safe failure outcome');
  }

  const writerStart = windowsUI.indexOf('function Write-UiaPhaseMarker');
  const writerEnd = windowsUI.indexOf('function Write-PromptEvidence', writerStart);
  const markerWriter = windowsUI.slice(writerStart, writerEnd);
  for (const phase of phases) assert.ok(markerWriter.includes("'" + phase + "'"), phase + ' is allowlisted');

  const uia = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  for (const phase of phases) assert.ok(uia.includes("Write-UiaPhaseMarker '" + phase + "'"), phase + ' is emitted');
  const processWait = uia.indexOf('$process.WaitForExit($remaining)');
  const processTimeoutBranch = uia.indexOf('if ($waitTimedOut) {', processWait);
  const killing = uia.indexOf("Write-UiaPhaseMarker 'ui-child-killing'");
  const killWait = uia.indexOf("Write-UiaPhaseMarker 'ui-child-kill-waiting'", killing);
  const kill = uia.indexOf('$process.Kill()', killing);
  assert.ok(
    processWait >= 0 && processTimeoutBranch > processWait &&
      killing > processTimeoutBranch && kill > killing && kill < killWait,
    'the process timeout branch gates kill after its wait outcome',
  );
  const reap = uia.indexOf('$process.WaitForExit(1000)', killWait);
  const processCheck = uia.indexOf('if ($process.HasExited)', reap);
  assert.ok(
    killWait >= 0 && reap > killWait && processCheck > reap,
    'the bounded one-second reap completes before checking process exit',
  );
  const draining = uia.indexOf("Write-UiaPhaseMarker 'ui-child-output-draining'");
  assert.ok(draining >= 0, 'the child output-drain phase remains visible');

  const mutationProbe = automation.slice(
    automation.indexOf('async function assertModifiedPromptIsNotClicked'),
    automation.indexOf('async function assertKnownStatusDetailIsRecognized'),
  );
  const safeOutcomeSource = mutationProbe.match(/const safeOutcome = \/(.*)\/gi;/);
  assert.ok(safeOutcomeSource, 'mutation probe retains a fixed safe outcome parser');
  const safeOutcomeMatcher = new RegExp(safeOutcomeSource[1], 'i');
  for (const phase of phases) assert.ok(safeOutcomeMatcher.test(phase), phase + ' is allowlisted in mutation evidence');
});


test('UIA output drain stays bounded and cleanup reaps remain capped', async () => {
  const windowsUI = await readFile(new URL('../scripts/windows-quit-prompt.ps1', import.meta.url), 'utf8');
  const uia = await readFile(new URL('../scripts/windows-uia-child-reader.ps1', import.meta.url), 'utf8');
  assert.ok(!uia.includes('$process.WaitForExit()'), 'no process wait is unbounded');
  assert.equal(uia.split('$process.WaitForExit(1000)').length - 1, 2, 'both bounded child-reap waits remain');

  const outputHandlerStart = uia.indexOf('private void OnOutputDataReceived(');
  const tokenMatcher = 'TokenMatcher.Match(eventArgs.Data)';
  const outputHandlerEnd = uia.indexOf(tokenMatcher, outputHandlerStart) + tokenMatcher.length;
  assert.ok(outputHandlerStart >= 0 && outputHandlerEnd > outputHandlerStart, 'stdout handler is present');
  const outputHandler = uia.slice(outputHandlerStart, outputHandlerEnd);
  assert.ok(
    /if\s*\(eventArgs\.Data\s*==\s*null\)\s*\{[\s\S]*?OutputReadComplete\.Set\(\)[\s\S]*?return;\s*\}[\s\S]*?TokenMatcher\.Match\(eventArgs\.Data\)/.test(outputHandler),
    'stdout EOF signals completion before token parsing',
  );
  assert.equal(uia.split('OutputReadComplete.Set()').length - 1, 1, 'stdout EOF has one completion signal');

  const outputWait = '$outputCapture.OutputReadComplete.WaitOne($remaining)';
  const timeoutOutputWait = uia.indexOf(outputWait);
  const normalOutputWait = uia.indexOf(outputWait, timeoutOutputWait + outputWait.length);
  const processDeadline = '$remaining = 6500 - [int]$watch.ElapsedMilliseconds';
  const drainDeadline = '$remaining = 1000 - [int]$watch.ElapsedMilliseconds';
  const processWait = uia.indexOf('$process.WaitForExit($remaining)');
  const cleanupReap = uia.indexOf('$process.WaitForExit(1000)', processWait);
  const processBudget = uia.lastIndexOf(processDeadline, processWait);
  const timeoutRestart = uia.indexOf('$watch.Restart()', processWait);
  const timeoutBudget = uia.indexOf(drainDeadline, timeoutRestart);
  const normalDrainBudgetStart = uia.lastIndexOf("Write-UiaPhaseMarker 'ui-child-output-draining'");
  const normalRestart = uia.indexOf('$watch.Restart()', normalDrainBudgetStart);
  const normalBudget = uia.indexOf(drainDeadline, normalRestart);
  const matcherBudgetStart = uia.indexOf('public Stopwatch StartMatcherResultBudget()');
  const matcherBudgetEnd = uia.indexOf('public string SealMatcherResultReceipt()', matcherBudgetStart);
  const matcherBudget = uia.slice(matcherBudgetStart, matcherBudgetEnd);
  assert.ok(matcherBudgetStart >= 0 && matcherBudgetEnd > matcherBudgetStart, 'matcher-result budget helper is present');
  assert.match(matcherBudget, /matcherResultBudgetWatch\s*=\s*Stopwatch\.StartNew\(\);/);
  assert.match(matcherBudget, /return matcherResultBudgetWatch;/, 'the helper returns the stopwatch it started');
  const processBudgetStart = uia.indexOf('$watch = $outputCapture.StartMatcherResultBudget()');
  const processStart = uia.indexOf('$started = $process.Start()');
  assert.ok(
    processBudgetStart >= 0 && processStart > processBudgetStart,
    'the same process-wait stopwatch is assigned before the child starts',
  );
  assert.ok(
    processBudget >= 0 && processBudget < processWait &&
      processWait < cleanupReap && cleanupReap < timeoutRestart &&
      timeoutRestart < timeoutBudget && timeoutBudget < timeoutOutputWait &&
      timeoutOutputWait < normalRestart && normalRestart < normalBudget &&
      normalBudget < normalOutputWait,
    'process, reap and fresh bounded EOF drains occur in order',
  );
  assert.equal(uia.split(processDeadline).length - 1, 1, 'process completion keeps its 6.5-second budget');
  assert.equal(uia.split(drainDeadline).length - 1, 2, 'each EOF drain gets a fresh one-second budget');
  assert.equal(uia.split('$watch.Restart()').length - 1, 2, 'each EOF drain starts a fresh timer');

  const processTimeoutBranch = uia.indexOf('if ($waitTimedOut) {', processWait);
  const timeoutDrainGuard = uia.indexOf("if (-not $drainComplete) {", timeoutOutputWait);
  const phasesRead = uia.indexOf('$phases = @($outputCapture.Tokens.ToArray()', timeoutDrainGuard);
  const firstTimeoutNoPhase = uia.indexOf("return 'timeout-no-phase'");
  const secondTimeoutNoPhase = uia.indexOf("return 'timeout-no-phase'", firstTimeoutNoPhase + 1);
  const normalDrainStart = uia.lastIndexOf("Write-UiaPhaseMarker 'ui-child-output-draining'");
  const normalBudgetExit = uia.indexOf("return 'unavailable'", normalDrainStart);
  const normalDrainGuard = uia.indexOf('if (-not $drainComplete) {', normalOutputWait);
  const normalDrainExit = uia.indexOf("return 'unavailable'", normalDrainGuard);
  const resultsRead = uia.indexOf('$results = @($outputCapture.Tokens.ToArray()', normalDrainExit);
  assert.match(uia.slice(timeoutDrainGuard, phasesRead), /return 'timeout-no-phase'\r?\n\s*\}\s*\$timeoutDrainComplete = \$true\s*$/, 'the timeout drain guard returns before phase inspection');
  assert.equal(uia.split("return 'timeout-no-phase'").length - 1, 2, 'timeout-no-phase is reserved for the process-timeout branch');
  assert.ok(
    processTimeoutBranch >= processWait && processTimeoutBranch < timeoutDrainGuard &&
      timeoutOutputWait < timeoutDrainGuard && timeoutDrainGuard < firstTimeoutNoPhase &&
      firstTimeoutNoPhase < phasesRead &&
      phasesRead < secondTimeoutNoPhase && secondTimeoutNoPhase < normalDrainStart &&
      normalDrainStart < normalBudget && normalBudget < normalBudgetExit &&
      normalBudgetExit < normalOutputWait && normalOutputWait < normalDrainGuard &&
      normalDrainGuard < normalDrainExit && normalDrainExit < resultsRead,
    'process timeout returns timeout-no-phase; normal EOF timeout returns unavailable before result tokens',
  );
});


test('synthetic offline prompt abort is fail-closed for each body field and preserves the real cancel response', async () => {
  const {
    installSyntheticPromptFixture,
    abortSyntheticPromptFixture,
    waitForSyntheticPromptResult,
  } = await import('../scripts/quit-prompt-acceptance.mjs');
  const { createQuitConfirmation } = await import('../src/quit-guard.mjs');
  const window = {
    id: 41,
    getNativeWindowHandle: () => Buffer.from([0x34, 0x12, 0, 0]),
    getTitle: () => 'The Unfinished Shapes',
    isDestroyed: () => false,
  };
  const BrowserWindow = {
    getAllWindows: () => [window],
    fromId: id => id === window.id ? window : null,
  };
  const ownerWindow = { windowId: window.id, handleHex: '1234', title: 'The Unfinished Shapes' };
  const offlineOptions = {
    type: 'warning',
    title: 'Codex activity may continue',
    message: 'The current Codex activity is unknown.',
    detail: 'Codex state could not be confirmed. Keep the game open and reconnect to check the conversation, or quit anyway.',
    buttons: ['Keep the game open', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0,
  };

  for (const modifiedField of ['detail', 'message']) {
    const originalResponse = { response: 0 };
    let originalCalls = 0;
    let originalPromise;
    let passedOptions;
    const dialog = {
      showMessageBox: (_parent, options) => {
        originalCalls++;
        passedOptions = options;
        originalPromise = new Promise(resolve => {
          options.signal.addEventListener('abort', () => resolve(originalResponse), { once: true });
        });
        return originalPromise;
      },
    };
    const app = {
      isReady: () => true,
      evaluate: async (fn, args) => fn({ app, dialog, BrowserWindow }, args),
    };

    await installSyntheticPromptFixture(app, process.pid, ownerWindow, '__tusPromptTest', modifiedField);
    try {
      const fixtureShowMessageBox = dialog.showMessageBox;
      let fixturePromise;
      dialog.showMessageBox = (...args) => {
        fixturePromise = fixtureShowMessageBox(...args);
        return fixturePromise;
      };
      const confirm = createQuitConfirmation({
        dialog,
        getWindow: () => window,
        isSmokeAutoConfirm: () => false,
      });
      const confirmation = confirm(null);

      const modifiedValue = modifiedField === 'message'
        ? 'Modified activity message.' : 'Modified activity detail.';
      const expectedOptions = { ...offlineOptions, [modifiedField]: modifiedValue };
      const actualOptions = { ...passedOptions };
      delete actualOptions.signal;
      assert.equal(originalCalls, 1);
      assert.strictEqual(fixturePromise, originalPromise, 'the fixture returns the original dialog Promise unchanged');
      assert.deepEqual(actualOptions, expectedOptions, 'the real offline quit state supplies the unmodified body field');
      assert.equal(passedOptions.signal instanceof AbortSignal, true);
      assert.equal(passedOptions.signal.aborted, false);

      assert.equal(
        await abortSyntheticPromptFixture(
          app, process.pid, '__tusPromptTest', { ...ownerWindow, handleHex: '9999' }, modifiedField,
        ),
        'unknown',
      );
      assert.equal(passedOptions.signal.aborted, false, 'an identity mismatch never aborts the visible dialog');

      const expectedBody = passedOptions[modifiedField];
      passedOptions[modifiedField] = 'Unexpected activity text.';
      assert.equal(
        await abortSyntheticPromptFixture(app, process.pid, '__tusPromptTest', ownerWindow, modifiedField),
        'unknown',
        'a body mismatch never aborts the visible dialog',
      );
      assert.equal(passedOptions.signal.aborted, false);
      passedOptions[modifiedField] = expectedBody;

      assert.equal(
        await abortSyntheticPromptFixture(app, process.pid, '__tusPromptTest', ownerWindow, modifiedField),
        'aborted',
      );
      assert.deepEqual(await waitForSyntheticPromptResult(app, process.pid, '__tusPromptTest', ownerWindow), {
        resolved: true,
        rejected: false,
        responseWasSafe: true,
        mainProcessMatches: true,
        invocationMatches: true,
        ownerWindowMatches: true,
        signalAborted: true,
      });
      assert.strictEqual(await fixturePromise, originalResponse, 'readback observes the original cancel response');
      assert.equal(await confirmation, false, 'the real quit guard treats cancelId 0 as Keep open');
    } finally {
      await app.evaluate(({ dialog }) => {
        const state = globalThis.__tusPromptTest;
        if (state) dialog.showMessageBox = state.original;
        delete globalThis.__tusPromptTest;
      });
    }
  }
});

test('second modified-body Keep Open reports only the safe attempt outcome', async () => {
  const { safeKeepOpenOutcome } = await import('../scripts/quit-prompt-acceptance.mjs');
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../scripts/quit-prompt-acceptance.mjs', import.meta.url), 'utf8');
  const ui = source.slice(source.indexOf('async function ui'), source.indexOf('async function promptOwnerWindowIdentity'));
  assert.match(ui, /if \(action === 'keep-open' && error\.killed === true\) failure\.killed = true;/);
  const failed = (outcome, killed = false) => () => {
    const error = new Error('Windows native quit UI action failed: keep-open (' + outcome + ')');
    if (killed) error.killed = true;
    throw error;
  };
  const sentinel = 'private_prompt_caption';
  const outcomes = [];
  for (const modifiedField of ['detail', 'message']) {
    outcomes.push([modifiedField, await safeKeepOpenOutcome(failed('prompt-expected-body-mismatch'))]);
  }
  outcomes.push(['reader-timeout', await safeKeepOpenOutcome(failed('prompt-reader-timeout-phase-fromhandle-start'))]);
  outcomes.push(['command-timeout', await safeKeepOpenOutcome(failed('timeout-sigterm'))]);
  outcomes.push(['killed-mismatch', await safeKeepOpenOutcome(failed('prompt-expected-body-mismatch', true))]);
  outcomes.push(['timeout-suffix', await safeKeepOpenOutcome(failed('timeout-expected-body-mismatch'))]);
  outcomes.push(['exit-suffix', await safeKeepOpenOutcome(failed('exit-expected-body-mismatch'))]);
  outcomes.push(['resolved', await safeKeepOpenOutcome(async () => {})]);
  outcomes.push(['untrusted-token', await safeKeepOpenOutcome(failed(sentinel))]);
  outcomes.push(['raw-error', await safeKeepOpenOutcome(() => { throw new Error(sentinel); })]);
  assert.deepEqual(outcomes, [
    ['detail', 'expected-body-mismatch'],
    ['message', 'expected-body-mismatch'],
    ['reader-timeout', 'prompt-reader-timeout-phase-fromhandle-start'],
    ['command-timeout', 'timeout'],
    ['killed-mismatch', 'timeout'],
    ['timeout-suffix', 'timeout'],
    ['exit-suffix', 'exit'],
    ['resolved', 'unexpected-success'],
    ['untrusted-token', 'unknown'],
    ['raw-error', 'unknown'],
  ]);
  assert.equal(JSON.stringify(outcomes).includes(sentinel), false);
});


test('UI process diagnostics expose only fixed buckets', async () => {
  const { safeUiProcessTermination } = await import('../scripts/quit-prompt-acceptance.mjs');
  const secret = 'private stdout stderr and path';
  for (const [error, bucket] of [
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: secret }, 'buffer-limit'],
    [{ killed: true, signal: secret }, 'killed'],
    [{ code: 2, stderr: secret }, 'exit'],
    [{ code: 'ENOENT', message: secret }, 'spawn-error'],
    [{ signal: 'SIGTERM', message: secret }, 'signal'],
    [{ code: secret, message: secret }, 'unknown'],
    [null, 'unknown'],
  ]) {
    assert.equal(safeUiProcessTermination(error), bucket);
  }
});
