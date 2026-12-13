param([switch]$EmitMatcherResult)
$ErrorActionPreference = 'Stop'
if ($EmitMatcherResult) {
  $preReaderWatch = [Diagnostics.Stopwatch]::StartNew()
  [Console]::Out.WriteLine('TUS_UIA_TEST: script-start')
  [Console]::Out.Flush()
}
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
if ($EmitMatcherResult) {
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
if ($EmitMatcherResult) {
  $preReaderWatch.Stop()
  $preReaderMilliseconds = $preReaderWatch.ElapsedMilliseconds
  if ($preReaderMilliseconds -ge 0 -and $preReaderMilliseconds -le 999999) {
    [Console]::Out.WriteLine("TUS_UIA_TEST: pre-reader-ms=$preReaderMilliseconds")
    [Console]::Out.Flush()
  }
}
$watch = [Diagnostics.Stopwatch]::StartNew()
$result = Get-UiaPromptBodyResult -WindowHandle ([IntPtr]::Zero) -ExpectedMessages @('fixture-message') -ExpectedDetails @('fixture-detail') -GoalStatusPrefix 'fixture-prefix' -ExpectedProcessId 0 -ExpectedOwnerHandle '0' -ChildScriptOverride $testChildScript
$watch.Stop()
[Console]::Out.WriteLine("TUS_UIA_TEST: result=$result")
[Console]::Out.WriteLine("TUS_UIA_TEST: elapsed=$($watch.ElapsedMilliseconds)")
