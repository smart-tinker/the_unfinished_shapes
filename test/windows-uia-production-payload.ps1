param([switch]$Walker)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows-uia-type-assembly.ps1')
. (Join-Path $PSScriptRoot '..\scripts\windows-uia-child-reader.ps1')
$validJson = '{"handle":4294967297,"expectedMessages":["Codex may still be working in this conversation.","\u041c"],"expectedDetails":["Quitting TUS closes its Codex connection but does not confirm that a Goal or turn stopped. Keep the game open to pause or clear the Goal, or quit anyway.","\u706f"],"goalStatusPrefix":"Native Goal status: "}'
if ($Walker) {
  $fixture = @'

public static class SyntheticWalker
{
    static void Check(TusUiaReader.Payload p, string expected, params string[] names)
    {
        int visited = 0;
        var output = new System.IO.StringWriter();
        var save = Console.Out;
        bool overflow = false;
        try
        {
            Console.SetOut(output);
            TusUiaReader.Scan<string>(p, cache => {
                if (cache == null || cache.TreeScope != TreeScope.Element) throw new Exception("first-cache");
                return names.Length == 0 ? null : names[0];
            }, (node, cache) => {
                if ((visited == 64) != (cache == null) || (cache != null && cache.TreeScope != TreeScope.Element))
                    throw new Exception("sibling-cache");
                return visited < names.Length ? names[visited] : null;
            }, node => {
                if (node != names[visited++]) throw new Exception("unexpected-node");
                return node;
            });
        }
        catch (InvalidOperationException) { overflow = true; }
        finally { Console.SetOut(save); }

        string trace = output.ToString();
        string end = "TUS_UIA_CHILD: phase-scan-complete" + Environment.NewLine;
        string last = "phase-next-sibling-done-" + (visited - 1) + Environment.NewLine;
        if (visited != Math.Min(64, names.Length)) throw new Exception("incomplete-walk");
        if (expected == "unavailable")
        {
            if (!overflow || !trace.EndsWith(last) || trace.Contains(end) || trace.Contains("matched-") || trace.Contains("mismatch"))
                throw new Exception("overflow");
        }
        else if (overflow || trace.IndexOf(end) != trace.LastIndexOf(end) ||
                 !trace.EndsWith(last + end + "TUS_UIA_CHILD: " + expected + Environment.NewLine))
            throw new Exception("scan-result");
    }

    public static void Run(string json)
    {
        var p = TusUiaReader.Parse(json);
        if (p.handle != 4294967297L || p.expectedMessages.Length != 2 || p.expectedDetails.Length != 2 ||
            p.expectedMessages[1] != "\u041c" || p.expectedDetails[1] != "\u706f") throw new Exception("payload");
        string m = p.expectedMessages[0], d = p.expectedDetails[0], prefix = p.goalStatusPrefix;
        string other = p.expectedMessages[1], detail = p.expectedDetails[1];
        Check(p, "matched-0", m, d);
        Check(p, "matched-1", other, detail);
        Check(p, "matched-0", other, detail, m, d);
        Check(p, "mismatch", m + " changed", d);
        Check(p, "mismatch", m, d + " changed");
        Check(p, "mismatch", m.ToUpperInvariant(), d);
        Check(p, "mismatch", d, m);
        Check(p, "mismatch", m, detail);
        Check(p, "matched-0", m,"1","2","3","4","5","6","7",d);
        Check(p, "mismatch", m,"1","2","3","4","5","6","7","8",d);
        Check(p, "mismatch", m,"1","2","3","4","5","6","7",m,d);
        Check(p, "matched-0", m, prefix + "active. " + d);
        foreach (string status in new[] { "", "bad\rstatus", "bad\nstatus" })
            Check(p, "mismatch", m, prefix + status + ". " + d);
        Check(p, "mismatch", other, prefix + "active. " + detail);
        var connected = new TusUiaReader.Payload {
            expectedMessages = new[] { m }, expectedDetails = new[] { d }, goalStatusPrefix = prefix
        };
        Check(connected, "matched-0", m, d);
        Check(connected, "mismatch", m, prefix + "active. " + d);
        Check(connected, "mismatch", other, detail);
        Check(connected, "mismatch", m, d + " changed");
        var many = new List<string>();
        for (int i = 0; i < 64; i++) many.Add("item" + i);
        Check(p, "mismatch", many.ToArray());
        many.Add(m);
        many.Add(d);
        Check(p, "unavailable", many.ToArray());
        many.RemoveRange(64, 2);
        many[62] = m;
        many[63] = d;
        Check(p, "matched-0", many.ToArray());
        many.Insert(0, m);
        many[1] = d;
        Check(p, "unavailable", many.ToArray());
    }
}
'@
  Add-Type -TypeDefinition ($uiaReaderSource + [Environment]::NewLine + $fixture) -ReferencedAssemblies (Get-UiaReaderReferences)
  [SyntheticWalker]::Run($validJson)
  Write-Output 'TUS_UIA_TEST: production-walker-pass'
  return
}

function Invoke-ProductionReader {
  param([Parameter(Mandatory=$true)][string]$PayloadJson)
  $result = [ordered]@{
    Started = $false; Completed = $false; Exited = $false; ExitCode = $null
    Stdout = ''; Stderr = ''
  }
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = Get-UiaReaderExecutable $dir $temp reuse
  $startInfo.Arguments = $apartment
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
    $out = $process.StandardOutput.ReadToEndAsync()
    $err = $process.StandardError.ReadToEndAsync()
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
      if (-not $out.Wait(1000) -or -not $err.Wait(1000)) { throw 'reader-eof' }
      $result.Stdout = $out.Result
      $result.Stderr = $err.Result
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

$temp = [IO.Path]::GetTempPath()
$dir = Join-Path $temp ('tus-uia-' + [Guid]::NewGuid().ToString('N'))
$dir = Initialize-UiaTypeAssemblyDirectory $dir $temp initialize
try {
$exe = Get-UiaReaderExecutable $dir $temp initialize
if ($exe -ne (Join-Path $dir 'TusUiaReader.exe')) { throw 'reader-path' }
foreach ($apartment in 'STA','MTA') {
$valid = Invoke-ProductionReader -PayloadJson $validJson
$validLines = @($valid.Stdout -split '\r?\n')
$validStart = [Array]::IndexOf([string[]]$validLines, 'TUS_UIA_CHILD: phase-payload-json-start')
$validDone = [Array]::IndexOf([string[]]$validLines, 'TUS_UIA_CHILD: phase-payload-json-done')
$validFromHandle = [Array]::IndexOf([string[]]$validLines, 'TUS_UIA_CHILD: phase-fromhandle-start')
if (-not $valid.Started -or $validStart -lt 0 -or $validDone -le $validStart -or
    $validFromHandle -le $validDone -or -not $valid.Exited) {
  throw 'valid-payload-boundary-failed'
}

$sentinel = 'UNAPPROVED_PROMPT_TEST_PAYLOAD'
$malformed = Invoke-ProductionReader -PayloadJson ('{"sentinel":"' + $sentinel + '","broken":')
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

if ($malformed.ExitCode -ne 1 -or $malformed.Stderr -or $malformedLines[-2] -ne 'unavailable') { throw 'malformed-exit' }
}
$acl = [IO.File]::GetAccessControl($exe)
$other = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($other,
    [Security.AccessControl.FileSystemRights]::Read, [Security.AccessControl.AccessControlType]::Allow))
[IO.File]::SetAccessControl($exe, $acl)
try { $null = Get-UiaReaderExecutable $dir $temp reuse; throw 'unsafe-exe-accepted' }
catch { if ($_.Exception.Message -ne 'uia-type-assembly-acl') { throw } }
Remove-Item -LiteralPath $exe -Force
try { $null = Get-UiaReaderExecutable $dir $temp reuse; throw 'missing-exe-accepted' }
catch { if ($_.Exception.Message -ne 'uia-type-assembly-missing') { throw } }
} finally { Remove-Item -LiteralPath $dir -Recurse -Force }
if (Test-Path -LiteralPath $dir) { throw 'reader-cleanup' }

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
