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
$encodedReader = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($readerLiteral.Value))

function Invoke-EmbeddedReader {
  param([Parameter(Mandatory=$true)][string]$PayloadJson)
  $result = [ordered]@{
    Started = $false; Completed = $false; Exited = $false; ExitCode = $null
    Stdout = ''; Stderr = ''
  }
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = Join-Path $PSHOME 'powershell.exe'
  $startInfo.Arguments = '-NoLogo -NoProfile -NonInteractive -MTA -EncodedCommand ' + $encodedReader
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

$validJson = '{"handle":0,"expectedMessages":["fixture-message"],"expectedDetails":["fixture-detail"],"goalStatusPrefix":"fixture-prefix"}'
$valid = Invoke-EmbeddedReader -PayloadJson $validJson
$validLines = @($valid.Stdout -split '\r?\n')
$validStart = [Array]::IndexOf([string[]]$validLines, 'TUS_UIA_CHILD: phase-payload-json-start')
$validDone = [Array]::IndexOf([string[]]$validLines, 'TUS_UIA_CHILD: phase-payload-json-done')
$validFromHandle = [Array]::IndexOf([string[]]$validLines, 'TUS_UIA_CHILD: phase-fromhandle-start')
if (-not $valid.Started -or $validStart -lt 0 -or $validDone -le $validStart -or
    $validFromHandle -le $validDone -or -not $valid.Exited) {
  throw 'valid-payload-boundary-failed'
}

$sentinel = 'UNAPPROVED_PROMPT_TEST_PAYLOAD'
$malformed = Invoke-EmbeddedReader -PayloadJson ('{"sentinel":"' + $sentinel + '","broken":')
$malformedLines = @($malformed.Stdout -split '\r?\n')
$malformedStart = [Array]::IndexOf([string[]]$malformedLines, 'TUS_UIA_CHILD: phase-payload-json-start')
$malformedDone = [Array]::IndexOf([string[]]$malformedLines, 'TUS_UIA_CHILD: phase-payload-json-done')
$malformedFromHandle = [Array]::IndexOf([string[]]$malformedLines, 'TUS_UIA_CHILD: phase-fromhandle-start')
$malformedUnavailable = [Array]::IndexOf([string[]]$malformedLines, 'unavailable')
if (-not $malformed.Started -or -not $malformed.Completed -or -not $malformed.Exited -or
    $malformed.ExitCode -eq 0 -or $malformedStart -lt 0 -or $malformedDone -ge 0 -or
    $malformedFromHandle -ge 0 -or $malformedUnavailable -lt 0 -or
    ($malformed.Stdout + $malformed.Stderr).Contains($sentinel)) {
  throw 'malformed-payload-boundary-failed'
}

Write-Output 'TUS_UIA_PAYLOAD_TEST: valid-json-order=pass'
Write-Output 'TUS_UIA_PAYLOAD_TEST: valid-fromhandle=observed'
if ($valid.Completed) {
  Write-Output 'TUS_UIA_PAYLOAD_TEST: valid-process=completed'
} else {
  Write-Output 'TUS_UIA_PAYLOAD_TEST: valid-process=timeout-after-fromhandle'
}
Write-Output 'TUS_UIA_PAYLOAD_TEST: malformed-json-start=observed'
Write-Output 'TUS_UIA_PAYLOAD_TEST: malformed-unavailable=observed'
Write-Output 'TUS_UIA_PAYLOAD_TEST: malformed-json-done=absent'
Write-Output 'TUS_UIA_PAYLOAD_TEST: malformed-fromhandle=absent'
Write-Output 'TUS_UIA_PAYLOAD_TEST: malformed-sentinel=absent'
