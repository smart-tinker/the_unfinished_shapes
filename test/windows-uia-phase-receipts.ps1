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
}
. (Join-Path $PSScriptRoot '..\scripts\windows-uia-child-reader.ps1')
$testChildScript = @'
$ErrorActionPreference = 'Stop'
foreach ($phase in @(
  'phase-payload-json-start',
  'phase-payload-json-done',
  'phase-addtype-types-start',
  'phase-addtype-types-done',
  'phase-addtype-client-start',
  'phase-addtype-client-done',
  'phase-fromhandle-start',
  'phase-fromhandle-done',
  'phase-first-child-start',
  'phase-first-child-done',
  'phase-next-sibling-start-0',
  'phase-next-sibling-done-0',
  'phase-scan-complete',
  'mismatch'
)) {
  [Console]::Out.WriteLine('TUS_UIA_CHILD: ' + $phase)
  [Console]::Out.Flush()
}
'@
$result = Get-UiaPromptBodyResult -WindowHandle ([IntPtr]::Zero) -ExpectedMessages @('fixture-message') -ExpectedDetails @('fixture-detail') -GoalStatusPrefix 'fixture-prefix' -ExpectedProcessId 0 -ExpectedOwnerHandle '0' -ChildScriptOverride $testChildScript
if ($result -ne 'mismatch') { exit 1 }
