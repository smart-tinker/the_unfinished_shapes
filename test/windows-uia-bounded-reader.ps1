param([switch]$EmitMatcherResult, [ValidateSet('none','incomplete','complete')][string]$DrainCase = 'none', [ValidateSet('none','roundtrip')][string]$PayloadCase = 'none', [ValidateSet('STA','MTA')][string]$Apartment = 'MTA')
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
public static class TusWindowLookup {
  public static string ProbeExpectedOwnerWindow(int expectedProcessId, string expectedOwnerHandle, uint timeoutMilliseconds) {
    return "unknown";
  }
  public static string ProbeExpectedPromptWindow(int expectedProcessId, string expectedOwnerHandle, System.IntPtr promptWindowHandle, uint timeoutMilliseconds, out string reason) {
    reason = "not-run-no-budget";
    return "unknown";
  }
}
'@
function Write-UiaPhaseMarker {
  param([Parameter(Mandatory=$true)][string]$Phase)
  [Console]::Out.WriteLine('TUS_UIA: ' + $Phase)
  [Console]::Out.Flush()
  if ($Phase -eq 'ui-child-killing') {
    [Console]::Out.WriteLine('TUS_UIA_DIAG: bounded-wait-returned')
    [Console]::Out.Flush()
  }
}
. (Join-Path $PSScriptRoot '..\scripts\windows-uia-child-reader.ps1')
$payloadHandle = [IntPtr]::Zero
$expectedMessages = @('fixture-message')
$expectedDetails = @('fixture-detail')
$goalStatusPrefix = 'fixture-prefix'
$roundtripHandle = [long]9007199254740993
if ([IntPtr]::Size -ne 8) { $roundtripHandle = [long]305419896 }
if ($PayloadCase -eq 'roundtrip') {
  if ($DrainCase -ne 'none') { throw 'invalid-fixture-mode' }
  $payloadHandle = [IntPtr]$roundtripHandle
  $omega = [string][char]0x03A9
  $snow = [string][char]0x96EA
  $emoji = [char]::ConvertFromUtf32(0x1F642)
  $message = @('UNAPPROVED_SERIALIZER_PAYLOAD"', '\path', [string][char]13, [string][char]10, [string][char]9, '-omega-', $omega, '-snow-', $snow, '-emoji-', $emoji) -join ''
  $detail = @('detail"', '\detail', [string][char]13, [string][char]10, [string][char]9, '-omega-', $omega, '-snow-', $snow, '-emoji-', $emoji) -join ''
  $expectedMessages = @($message, 'second-message')
  $expectedDetails = @($detail, 'second-detail')
  $goalStatusPrefix = @('goal"', '\prefix', [string][char]13, [string][char]10, [string][char]9, '-omega-', $omega, '-snow-', $snow, '-emoji-', $emoji) -join ''
}
$release = $null
if ($DrainCase -ne 'none') {
  if ($DrainCase -eq 'incomplete') {
    $suffix = [Guid]::NewGuid().ToString('N')
    $releaseName = 'Local\TUS-release-' + $suffix
    $readyName = 'Local\TUS-ready-' + $suffix
    $release = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, $releaseName)
    $ready = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, $readyName)
    $holder = @'
$release = [Threading.EventWaitHandle]::OpenExisting('__RELEASE__')
$ready = [Threading.EventWaitHandle]::OpenExisting('__READY__')
try {
  [void]$ready.Set()
  [void]$release.WaitOne(15000)
} finally { $ready.Dispose(); $release.Dispose() }
'@
    $holder = $holder.Replace('__RELEASE__', $releaseName).Replace('__READY__', $readyName)
    $encodedHolder = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($holder))
    $testChildScript = @'
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = Join-Path $PSHOME 'powershell.exe'
$start.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand __HOLDER__'
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$holder = [Diagnostics.Process]::Start($start)
$holder.Dispose()
$ready = [Threading.EventWaitHandle]::OpenExisting('__READY__')
try { if (-not $ready.WaitOne(3000)) { exit 1 } } finally { $ready.Dispose() }
Start-Sleep -Seconds 30
'@
    if ($EmitMatcherResult) {
      $testChildScript = $testChildScript.Replace('Start-Sleep -Seconds 30', @'
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-scan-complete')
[Console]::Out.WriteLine('TUS_UIA_CHILD: mismatch')
[Console]::Out.Flush()
Start-Sleep -Seconds 30
'@)
    }
    $testChildScript = $testChildScript.Replace('__HOLDER__', $encodedHolder).Replace('__READY__', $readyName)
  } else {
    $testChildScript = 'Start-Sleep -Seconds 30'
  }
} elseif ($PayloadCase -eq 'roundtrip') {
  $testChildScript = @'
$ErrorActionPreference = 'Stop'
try {
  $line = [Console]::In.ReadLine()
  if ([string]::IsNullOrWhiteSpace($line)) { throw 'payload' }
  $payload = ConvertFrom-Json -InputObject ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($line)))
  $names = @($payload.PSObject.Properties | ForEach-Object { $_.Name } | Sort-Object)
  if ($names.Count -ne 4 -or ($names -join ',') -ne 'expectedDetails,expectedMessages,goalStatusPrefix,handle') { throw 'shape' }
  if ($payload.handle -isnot [long] -or [long]$payload.handle -ne __HANDLE__) { throw 'handle' }
  if ($payload.expectedMessages -isnot [array] -or $payload.expectedDetails -isnot [array] -or
      $payload.expectedMessages.Count -ne 2 -or $payload.expectedDetails.Count -ne 2) { throw 'arrays' }
  $omega = [string][char]0x03A9
  $snow = [string][char]0x96EA
  $emoji = [char]::ConvertFromUtf32(0x1F642)
  $message = @('UNAPPROVED_SERIALIZER_PAYLOAD"', '\path', [string][char]13, [string][char]10, [string][char]9, '-omega-', $omega, '-snow-', $snow, '-emoji-', $emoji) -join ''
  $detail = @('detail"', '\detail', [string][char]13, [string][char]10, [string][char]9, '-omega-', $omega, '-snow-', $snow, '-emoji-', $emoji) -join ''
  $prefix = @('goal"', '\prefix', [string][char]13, [string][char]10, [string][char]9, '-omega-', $omega, '-snow-', $snow, '-emoji-', $emoji) -join ''
  if (-not [string]::Equals([string]$payload.expectedMessages[0], $message, [StringComparison]::Ordinal) -or
      -not [string]::Equals([string]$payload.expectedMessages[1], 'second-message', [StringComparison]::Ordinal) -or
      -not [string]::Equals([string]$payload.expectedDetails[0], $detail, [StringComparison]::Ordinal) -or
      -not [string]::Equals([string]$payload.expectedDetails[1], 'second-detail', [StringComparison]::Ordinal) -or
      -not [string]::Equals([string]$payload.goalStatusPrefix, $prefix, [StringComparison]::Ordinal)) { throw 'values' }
} catch {
  [Console]::Out.WriteLine('TUS_UIA_CHILD: unavailable')
  exit 1
}
[Console]::Out.WriteLine('TUS_UIA_CHILD: mismatch')
'@
  $testChildScript = $testChildScript.Replace('__HANDLE__', $roundtripHandle.ToString([Globalization.CultureInfo]::InvariantCulture))
} elseif ($EmitMatcherResult) {
  $testChildScript = @'
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-child-start')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-fromhandle-start')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-scan-complete')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: mismatch')
[Console]::Out.Flush()
Start-Sleep -Seconds 30
'@
} else {
  $testChildScript = @'
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-child-start')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-fromhandle-start')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-next-sibling-done-63')
[Console]::Out.Flush()
[Console]::Out.WriteLine('UNAPPROVED_PROMPT_TEST_PAYLOAD')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-unapproved-test-output')
[Console]::Out.Flush()
[Console]::Out.Write('TUS_UIA_CHILD: phase-payload-read-start-partial')
[Console]::Out.Flush()
Start-Sleep -Seconds 30
'@
}
$watch = [Diagnostics.Stopwatch]::StartNew()
try {
  $result = Get-UiaPromptBodyResult -WindowHandle $payloadHandle -ExpectedMessages $expectedMessages -ExpectedDetails $expectedDetails -GoalStatusPrefix $goalStatusPrefix -ExpectedProcessId 0 -ExpectedOwnerHandle '0' -ChildScriptOverride $testChildScript -Apartment $Apartment
} finally {
  if ($null -ne $release) { [void]$release.Set(); $release.Dispose(); $ready.Dispose() }
}
$watch.Stop()
[Console]::Out.WriteLine("TUS_UIA_TEST: result=$result")
[Console]::Out.WriteLine("TUS_UIA_TEST: elapsed=$($watch.ElapsedMilliseconds)")
if ($PayloadCase -eq 'roundtrip') {
  if ($result -eq 'mismatch') { [Console]::Out.WriteLine('TUS_UIA_TEST: serializer-roundtrip=pass') }
  else { [Console]::Out.WriteLine('TUS_UIA_TEST: serializer-roundtrip=fail') }
}
if ($EmitMatcherResult) {
  $cases = @(
    @(1, 'mismatch', $false, 'mismatch'), @(1, 'matched-0', $false, 'matched-0'),
    @(1, 'matched-1', $false, 'matched-1'), @(1, 'unavailable', $false, 'unavailable'),
    @(0, '', $false, 'none-or-multiple'), @(2, 'mismatch', $false, 'unknown'),
    @(1, 'mismatch', $true, 'unknown'), @(1, 'UNAPPROVED_SENTINEL', $false, 'unknown')
  )
  foreach ($case in $cases) {
    if ([TusUiaOutputCapture]::FormatMatcherTokenDiagnostic($case[0], $case[1], $case[2]) -ne $case[3]) {
      throw 'matcher-diagnostic-case-failed'
    }
  }
  [Console]::Out.WriteLine('TUS_UIA_TEST: matcher-token-cases=pass')
}
