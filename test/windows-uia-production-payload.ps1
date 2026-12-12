$ErrorActionPreference = 'Stop'
$readerPath = Join-Path $PSScriptRoot '..\\scripts\\windows-uia-child-reader.ps1'
$parseTokens = $null
$parseErrors = $null
$readerAst = [System.Management.Automation.Language.Parser]::ParseFile(
  $readerPath, [ref]$parseTokens, [ref]$parseErrors)
if ($parseErrors.Count -ne 0) { throw 'reader-parse-failed' }
$assignment = $readerAst.Find({
  param($node)
  $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and
    $node.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and
    $node.Left.VariablePath.UserPath -ieq 'childScript'
}, $true)
if ($null -eq $assignment) { throw 'embedded-reader-unavailable' }
$readerLiteral = $assignment.Right.Find({
  param($node) $node -is [System.Management.Automation.Language.StringConstantExpressionAst]
}, $true)
if ($readerLiteral -isnot [System.Management.Automation.Language.StringConstantExpressionAst] -or
    $readerLiteral.StringConstantType -ne [System.Management.Automation.Language.StringConstantType]::SingleQuotedHereString -or
    $readerLiteral.Value -notmatch 'phase-payload-json-start' -or
    $readerLiteral.Value -notmatch 'phase-fromhandle-start') {
  throw 'embedded-reader-unavailable'
}

$decoderConvert = '  $payload = ConvertFrom-Json -InputObject $payloadJson'
$decoderJavaScript = '  Add-Type -AssemblyName System.Web.Extensions; $payload = (New-Object System.Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($payloadJson)'
$parseDoneLine = "  [Console]::Out.WriteLine('TUS_UIA_CHILD: phase-payload-parse-done')"
$payloadGuard = @'
  if ($null -eq $payload -or $null -eq $payload.handle -or [long]$payload.handle -ne 0 -or
      $payload.expectedMessages -isnot [System.Array] -or $payload.expectedMessages.Count -ne 1 -or
      -not [string]::Equals([string]$payload.expectedMessages[0], 'fixture-message', [StringComparison]::Ordinal) -or
      $payload.expectedDetails -isnot [System.Array] -or $payload.expectedDetails.Count -ne 1 -or
      -not [string]::Equals([string]$payload.expectedDetails[0], 'fixture-detail', [StringComparison]::Ordinal) -or
      -not [string]::Equals([string]$payload.goalStatusPrefix, 'fixture-prefix', [StringComparison]::Ordinal)) {
    throw 'fixture-fields-mismatch'
  }
'@
if ([regex]::Matches($readerLiteral.Value, [regex]::Escape($decoderConvert)).Count -ne 1 -or
    [regex]::Matches($readerLiteral.Value, [regex]::Escape($parseDoneLine)).Count -ne 1) {
  throw 'decoder-anchor-unavailable'
}
$childConvert = $readerLiteral.Value.Replace($parseDoneLine, $payloadGuard + $parseDoneLine)
$childJavaScript = $childConvert.Replace($decoderConvert, $decoderJavaScript)
if ([regex]::Matches($childJavaScript, [regex]::Escape($decoderJavaScript)).Count -ne 1 -or
    $childJavaScript.Replace($decoderJavaScript, $decoderConvert) -cne $childConvert) {
  throw 'decoder-variants-differ'
}

function Invoke-EmbeddedReader {
  param(
    [Parameter(Mandatory=$true)][string]$PayloadJson,
    [Parameter(Mandatory=$true)][string]$ChildScript
  )
  $result = [ordered]@{
    Started = $false; Completed = $false; Exited = $false; ExitCode = $null
    Stdout = ''; Stderr = ''
  }
  $encodedScript = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($ChildScript))
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = Join-Path $PSHOME 'powershell.exe'
  $startInfo.Arguments = '-NoLogo -NoProfile -NonInteractive -MTA -EncodedCommand ' + $encodedScript
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  try {
    $result.Started = $process.Start()
    if (-not $result.Started) { return [pscustomobject]$result }
    $payloadLine = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($PayloadJson))
    $process.StandardInput.WriteLine($payloadLine)
    $process.StandardInput.Close()
    $result.Completed = $process.WaitForExit(6500)
    if (-not $result.Completed) {
      try { $process.Kill() } catch {}
      try { [void]$process.WaitForExit(1000) } catch {}
    }
    $result.Exited = $process.HasExited
    if ($result.Exited) {
      $result.ExitCode = $process.ExitCode
      $result.Stdout = $process.StandardOutput.ReadToEnd()
      $result.Stderr = $process.StandardError.ReadToEnd()
    }
    return [pscustomobject]$result
  } finally {
    if ($process -and -not $process.HasExited) {
      try { $process.Kill() } catch {}
      try { [void]$process.WaitForExit(1000) } catch {}
    }
    $process.Dispose()
  }
}

function Write-PayloadTestMarker {
  param([Parameter(Mandatory=$true)][string]$Value)
  [Console]::Out.WriteLine('TUS_UIA_PAYLOAD_TEST: ' + $Value)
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
}. $readerPath
$trials = @(
  [pscustomobject]@{ Name = 'a1'; Script = $childConvert },
  [pscustomobject]@{ Name = 'b1'; Script = $childJavaScript },
  [pscustomobject]@{ Name = 'b2'; Script = $childJavaScript },
  [pscustomobject]@{ Name = 'a2'; Script = $childConvert }
)
foreach ($trial in $trials) {
  Write-PayloadTestMarker ('trial-' + $trial.Name + '-start')
  $readerArguments = @{
    WindowHandle = [IntPtr]::Zero
    ExpectedMessages = @('fixture-message')
    ExpectedDetails = @('fixture-detail')
    GoalStatusPrefix = 'fixture-prefix'
    ChildScriptOverride = $trial.Script
    ExpectedProcessId = $PID
    ExpectedOwnerHandle = '0'
    Apartment = 'MTA'
  }
  $result = Get-UiaPromptBodyResult @readerArguments
  if ($result -ne 'unavailable' -and $result -notmatch '^timeout-') {
    throw 'valid-reader-result-unexpected'
  }
  Write-PayloadTestMarker ('trial-' + $trial.Name + '-end')
}
Write-PayloadTestMarker 'decoder-order=abba'
Write-PayloadTestMarker 'four-fields=equal'

$sentinel = 'UNAPPROVED_PROMPT_TEST_PAYLOAD'
$malformedJson = '{"sentinel":"' + $sentinel + '","broken":'
$malformedConvert = Invoke-EmbeddedReader -PayloadJson $malformedJson -ChildScript $childConvert
$malformedJavaScript = Invoke-EmbeddedReader -PayloadJson $malformedJson -ChildScript $childJavaScript
foreach ($case in @(
  [pscustomobject]@{ Name = 'a'; Result = $malformedConvert },
  [pscustomobject]@{ Name = 'b'; Result = $malformedJavaScript }
)) {
  $lines = @($case.Result.Stdout -split '\r?\n')
  $start = [Array]::IndexOf([string[]]$lines, 'TUS_UIA_CHILD: phase-payload-json-start')
  $done = [Array]::IndexOf([string[]]$lines, 'TUS_UIA_CHILD: phase-payload-json-done')
  $fromHandle = [Array]::IndexOf([string[]]$lines, 'TUS_UIA_CHILD: phase-fromhandle-start')
  $unavailable = [Array]::IndexOf([string[]]$lines, 'unavailable')
  if (-not $case.Result.Started -or -not $case.Result.Completed -or -not $case.Result.Exited -or
      $case.Result.ExitCode -eq 0 -or $start -lt 0 -or $done -ge 0 -or
      $fromHandle -ge 0 -or $unavailable -lt 0 -or
      ($case.Result.Stdout + $case.Result.Stderr).Contains($sentinel)) {
    throw 'malformed-payload-boundary-failed'
  }
  Write-PayloadTestMarker ('malformed-' + $case.Name + '=fail-closed')
}
