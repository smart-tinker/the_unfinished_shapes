param([ValidateSet('timeout','serializer-roundtrip')][string]$Mode = 'timeout')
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
$expectedMessages = [string[]]@('fixture-message')
$expectedDetails = [string[]]@('fixture-detail')
$goalStatusPrefix = 'fixture-prefix'
$windowHandle = [IntPtr]::Zero
if ($Mode -eq 'serializer-roundtrip') {
  $roundTripMessage = 'quote "' + [char]92 + ' line' + [char]13 + [char]10 + [char]0x03A9 + 'UNAPPROVED_UIA_WIRE_SENTINEL' + [char]::ConvertFromUtf32(0x1F642)
  $roundTripDetail = 'tab ' + [char]9 + ' slash/' + [char]92 + [char]0x96EA
  $roundTripPrefix = 'prefix "' + [char]92 + [char]13 + [char]10 + [char]0x03A9
  $expectedMessages = [string[]]@('plain-message', $roundTripMessage)
  $expectedDetails = [string[]]@($roundTripDetail, 'second-detail')
  $goalStatusPrefix = $roundTripPrefix
  $expectedHandle = if ([IntPtr]::Size -ge 8) { [long]0x123456789ABC } else { [long]0x12345678 }
  $windowHandle = [IntPtr]$expectedHandle
  $testChildScript = @'
$ErrorActionPreference = 'Stop'
try {
  $line = [Console]::In.ReadLine()
  if ([string]::IsNullOrEmpty($line)) { throw 'wire-empty' }
  $json = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($line))
  $payload = ConvertFrom-Json -InputObject $json
  $names = [string[]]@($payload.PSObject.Properties | ForEach-Object { $_.Name })
  if ($names.Count -ne 4) { throw 'wire-fields' }
  foreach ($name in @('handle','expectedMessages','expectedDetails','goalStatusPrefix')) {
    if ($names -cnotcontains $name) { throw 'wire-fields' }
  }
  $expectedHandle = if ([IntPtr]::Size -ge 8) { [long]0x123456789ABC } else { [long]0x12345678 }
  if ($payload.handle -isnot [long] -or [long]$payload.handle -ne $expectedHandle) { throw 'wire-handle' }
  $roundTripMessage = 'quote "' + [char]92 + ' line' + [char]13 + [char]10 + [char]0x03A9 + 'UNAPPROVED_UIA_WIRE_SENTINEL' + [char]::ConvertFromUtf32(0x1F642)
  $roundTripDetail = 'tab ' + [char]9 + ' slash/' + [char]92 + [char]0x96EA
  $roundTripPrefix = 'prefix "' + [char]92 + [char]13 + [char]10 + [char]0x03A9
  $expectedMessages = [string[]]@('plain-message', $roundTripMessage)
  $expectedDetails = [string[]]@($roundTripDetail, 'second-detail')
  if ($payload.expectedMessages -isnot [System.Array] -or $payload.expectedMessages.Count -ne 2) { throw 'wire-messages' }
  if ($payload.expectedDetails -isnot [System.Array] -or $payload.expectedDetails.Count -ne 2) { throw 'wire-details' }
  for ($index = 0; $index -lt 2; $index++) {
    if (-not [string]::Equals([string]$payload.expectedMessages[$index], $expectedMessages[$index], [StringComparison]::Ordinal)) { throw 'wire-messages' }
    if (-not [string]::Equals([string]$payload.expectedDetails[$index], $expectedDetails[$index], [StringComparison]::Ordinal)) { throw 'wire-details' }
  }
  if (-not [string]::Equals([string]$payload.goalStatusPrefix, $roundTripPrefix, [StringComparison]::Ordinal)) { throw 'wire-prefix' }
  [Console]::Out.WriteLine('TUS_UIA_CHILD: mismatch')
  exit 0
} catch {
  [Console]::Out.WriteLine('unavailable')
  exit 1
}
'@
}
$watch = [Diagnostics.Stopwatch]::StartNew()
$result = Get-UiaPromptBodyResult -WindowHandle $windowHandle -ExpectedMessages $expectedMessages -ExpectedDetails $expectedDetails -GoalStatusPrefix $goalStatusPrefix -ExpectedProcessId 0 -ExpectedOwnerHandle '0' -ChildScriptOverride $testChildScript
$watch.Stop()
if ($Mode -eq 'serializer-roundtrip') {
  if ($result -eq 'mismatch') {
    [Console]::Out.WriteLine('TUS_UIA_TEST: serializer-roundtrip=pass')
    exit 0
  }
  [Console]::Out.WriteLine('TUS_UIA_TEST: serializer-roundtrip=fail')
  exit 1
}
[Console]::Out.WriteLine("TUS_UIA_TEST: result=$result")
[Console]::Out.WriteLine("TUS_UIA_TEST: elapsed=$($watch.ElapsedMilliseconds)")
