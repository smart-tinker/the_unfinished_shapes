param([switch]$EmitMatcherResult, [switch]$EmitFromHandleDoneUnknown)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
public static class TusWindowLookup {
  public static string ProbeExpectedOwnerWindow(int expectedProcessId, string expectedOwnerHandle, uint timeoutMilliseconds) {
    return "unknown";
  }
  public static string PromptWindowProbeReason = "not-run-no-budget";
  public static string ProbeExpectedPromptWindow(int expectedProcessId, string expectedOwnerHandle, System.IntPtr promptWindowHandle, uint timeoutMilliseconds, out string reason) {
    reason = PromptWindowProbeReason;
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
if ($EmitFromHandleDoneUnknown) { [TusWindowLookup]::PromptWindowProbeReason = 'identity-mismatch' }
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
} elseif ($EmitFromHandleDoneUnknown) {
  $testChildScript = @'
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-child-start')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-fromhandle-start')
[Console]::Out.Flush()
Start-Sleep -Milliseconds 250
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-fromhandle-done')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-first-child-start')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-first-child-done')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: phase-scan-complete')
[Console]::Out.Flush()
[Console]::Out.WriteLine('TUS_UIA_CHILD: mismatch')
[Console]::Out.Flush()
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
$result = Get-UiaPromptBodyResult -WindowHandle ([IntPtr]::Zero) -ExpectedMessages @('fixture-message') -ExpectedDetails @('fixture-detail') -GoalStatusPrefix 'fixture-prefix' -ExpectedProcessId 0 -ExpectedOwnerHandle '0' -ChildScriptOverride $testChildScript
$watch.Stop()
[Console]::Out.WriteLine("TUS_UIA_TEST: result=$result")
[Console]::Out.WriteLine("TUS_UIA_TEST: elapsed=$($watch.ElapsedMilliseconds)")
