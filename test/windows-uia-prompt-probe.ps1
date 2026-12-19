param([switch]$WindowHost)
$ErrorActionPreference = 'Stop'

if ($WindowHost) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $windowHostSource = @'
using System;
using System.Threading;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public sealed class TusProbeWindowForm : Form
{
    public readonly bool IsPrompt;
    public static int BlockPrompt;
    public static readonly ManualResetEvent PromptMessageEntered = new ManualResetEvent(false);
    public static readonly ManualResetEvent PromptMessageRelease = new ManualResetEvent(false);
    public static readonly ManualResetEvent PromptMessageCompleted = new ManualResetEvent(false);
    public TusProbeWindowForm(bool isPrompt)
    {
        IsPrompt = isPrompt;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Size = new System.Drawing.Size(240, 120);
        Text = isPrompt ? "Codex activity may continue" : "TUS probe owner";
    }
    protected override void WndProc(ref Message message)
    {
        bool blockedPromptMessage = IsPrompt && message.Msg == 0 && Interlocked.CompareExchange(ref BlockPrompt, 0, 0) != 0;
        if (blockedPromptMessage)
        {
            PromptMessageEntered.Set();
            PromptMessageRelease.WaitOne(15000);
        }
        base.WndProc(ref message);
        if (blockedPromptMessage) PromptMessageCompleted.Set();
    }
}
public static class TusProbeWindowHost
{
    private const int GWLP_HWNDPARENT = -8;
    private const uint WM_CLOSE = 0x0010;
    public static IntPtr OwnerWindow;
    public static IntPtr PromptWindow;
    private static readonly ManualResetEvent OwnerReady = new ManualResetEvent(false);
    private static readonly ManualResetEvent PromptReady = new ManualResetEvent(false);
    private static Thread ownerThread;
    private static Thread promptThread;
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW", SetLastError=true)]
    private static extern IntPtr SetWindowLongPtr64(IntPtr window, int index, IntPtr value);
    [DllImport("user32.dll", EntryPoint="SetWindowLongW", SetLastError=true)]
    private static extern int SetWindowLong32(IntPtr window, int index, int value);
    [DllImport("user32.dll", SetLastError=true)]
    private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    private static void RunWindow(bool prompt)
    {
        try
        {
            var form = new TusProbeWindowForm(prompt);
            IntPtr handle = form.Handle;
            if (prompt)
            {
                if (IntPtr.Size == 8) SetWindowLongPtr64(handle, GWLP_HWNDPARENT, OwnerWindow);
                else SetWindowLong32(handle, GWLP_HWNDPARENT, OwnerWindow.ToInt32());
                PromptWindow = handle;
            }
            else OwnerWindow = handle;
            form.Show();
            form.BeginInvoke(new MethodInvoker(delegate() {
                if (prompt) PromptReady.Set();
                else OwnerReady.Set();
            }));
            Application.Run(form);
        }
        catch
        {
            if (prompt) PromptReady.Set();
            else OwnerReady.Set();
        }
    }
    public static void Run()
    {
        ownerThread = new Thread(delegate() { RunWindow(false); });
        ownerThread.IsBackground = true;
        ownerThread.SetApartmentState(ApartmentState.STA);
        ownerThread.Start();
        if (!OwnerReady.WaitOne(5000) || OwnerWindow == IntPtr.Zero)
        {
            Console.WriteLine("FAILED");
            return;
        }
        promptThread = new Thread(delegate() { RunWindow(true); });
        promptThread.IsBackground = true;
        promptThread.SetApartmentState(ApartmentState.STA);
        promptThread.Start();
        if (!PromptReady.WaitOne(5000) || PromptWindow == IntPtr.Zero)
        {
            Console.WriteLine("FAILED");
            return;
        }
        Console.WriteLine("READY|" + OwnerWindow.ToInt64().ToString("X") + "|" + PromptWindow.ToInt64().ToString("X"));
        Console.Out.Flush();
        string command;
        while ((command = Console.ReadLine()) != null)
        {
            if (command == "block")
            {
                TusProbeWindowForm.PromptMessageEntered.Reset();
                TusProbeWindowForm.PromptMessageRelease.Reset();
                TusProbeWindowForm.PromptMessageCompleted.Reset();
                Interlocked.Exchange(ref TusProbeWindowForm.BlockPrompt, 1);
                Console.WriteLine("ACK:block");
            }
            else if (command == "wait-blocked")
            {
                Console.WriteLine(TusProbeWindowForm.PromptMessageEntered.WaitOne(1000) ? "ACK:blocked" : "ACK:not-blocked");
            }
            else if (command == "unblock")
            {
                Interlocked.Exchange(ref TusProbeWindowForm.BlockPrompt, 0);
                TusProbeWindowForm.PromptMessageRelease.Set();
                Console.WriteLine(TusProbeWindowForm.PromptMessageCompleted.WaitOne(1000) ? "ACK:unblock-completed" : "ACK:unblock-timeout");
            }
            else if (command == "stop")
            {
                Interlocked.Exchange(ref TusProbeWindowForm.BlockPrompt, 0);
                TusProbeWindowForm.PromptMessageRelease.Set();
                PostMessage(PromptWindow, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                PostMessage(OwnerWindow, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                if (promptThread != null) promptThread.Join(2000);
                if (ownerThread != null) ownerThread.Join(2000);
                Console.WriteLine("ACK:stop");
                return;
            }
            Console.Out.Flush();
        }
    }
}
'@
    $references = @(
      [System.Threading.Thread].Assembly.Location,
      [System.Windows.Forms.Form].Assembly.Location,
      [System.Drawing.Point].Assembly.Location
    )
    Add-Type -TypeDefinition $windowHostSource -ReferencedAssemblies $references
    [TusProbeWindowHost]::Run()
    exit 0
  } catch {
    [Console]::Out.WriteLine('FAILED')
    exit 1
  }
}

$windowProcess = $null
try {
  $automationSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\scripts\windows-quit-prompt.ps1') -Raw
  $sourceMarker = "$windowLookupTypeDefinition = @'"
  $sourceStart = $automationSource.IndexOf($sourceMarker, [StringComparison]::Ordinal)
  if ($sourceStart -lt 0) { throw 'production-window-lookup-unavailable' }
  $bodyStart = $automationSource.IndexOf([char]10, $sourceStart) + 1
  $bodyEnd = $automationSource.IndexOf("'@", $bodyStart, [StringComparison]::Ordinal)
  if ($bodyStart -le 0 -or $bodyEnd -le $bodyStart) { throw 'production-window-lookup-unavailable' }
  if ($automationSource[$bodyEnd - 1] -eq [char]13) { $bodyEnd-- }
  Add-Type -TypeDefinition $automationSource.Substring($bodyStart, $bodyEnd - $bodyStart)

  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TusProbeZeroSender
{
    [DllImport("kernel32.dll", EntryPoint="SetLastError", SetLastError=true)]
    public static extern void SeedLastError(uint error);
    public static IntPtr ReturnZero() { return IntPtr.Zero; }
}
'@
   function Write-UiaPhaseMarker {
    param([Parameter(Mandatory=$true)][string]$Phase)
    [Console]::Out.WriteLine('TUS_UIA: ' + $Phase)
    [Console]::Out.Flush()
  }
 . (Join-Path $PSScriptRoot '..\scripts\windows-uia-child-reader.ps1')

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = Join-Path $PSHOME 'powershell.exe'
  $startInfo.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -WindowHost'
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $windowProcess = New-Object System.Diagnostics.Process
  $windowProcess.StartInfo = $startInfo
  if (-not $windowProcess.Start()) { throw 'window-host-start-failed' }
  $ready = $windowProcess.StandardOutput.ReadLine()
  $readyMatch = [regex]::Match([string]$ready, '^READY\|([0-9A-F]+)\|([0-9A-F]+)$')
  if (-not $readyMatch.Success) { throw 'window-host-unavailable' }
  $ownerHandle = $readyMatch.Groups[1].Value
  $promptHandleText = $readyMatch.Groups[2].Value
  $promptWindow = [IntPtr]([long][Convert]::ToUInt64($promptHandleText, 16))

  $ownerStatus = [TusWindowLookup]::ProbeExpectedOwnerWindow($windowProcess.Id, $ownerHandle, [uint32]250)
  if ($ownerStatus -ne 'responsive') { throw 'owner-probe-failed' }
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: owner-responsive')

  $methodFlags = [Reflection.BindingFlags]::Static -bor [Reflection.BindingFlags]::NonPublic
  $coreProbe = [TusWindowLookup].GetMethod('ProbeExpectedPromptWindowCore', $methodFlags)
  if ($null -eq $coreProbe) { throw 'prompt-probe-core-unavailable' }
  $zeroSender = [Delegate]::CreateDelegate([System.Func[System.IntPtr]], [TusProbeZeroSender].GetMethod('ReturnZero'))
  $budgetArguments = [object[]]@(
    [int]$windowProcess.Id, [string]$ownerHandle, [IntPtr]$promptWindow,
    [uint32]0, $zeroSender, [string]$null
  )
  $budgetStatus = [string]$coreProbe.Invoke($null, $budgetArguments)
  if ($budgetStatus -ne 'unknown' -or [string]$budgetArguments[5] -ne 'not-run-no-budget') { throw 'no-budget-reason-unavailable' }
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: no-budget')

  $identityArguments = [object[]]@(
    [int]($windowProcess.Id + 1), [string]$ownerHandle, [IntPtr]$promptWindow,
    [uint32]250, $zeroSender, [string]$null
  )
  $identityStatus = [string]$coreProbe.Invoke($null, $identityArguments)
  if ($identityStatus -ne 'unknown' -or [string]$identityArguments[5] -ne 'identity-mismatch') { throw 'identity-mismatch-reason-unavailable' }
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: identity-mismatch')

  $staleArguments = [object[]]@(
    [int]$windowProcess.Id, [string]$ownerHandle, [IntPtr]$promptWindow,
    [uint32]250, $zeroSender, [string]$null
  )
  [TusProbeZeroSender]::SeedLastError(1460)
  $staleStatus = [string]$coreProbe.Invoke($null, $staleArguments)
  if ($staleStatus -ne 'unknown' -or [string]$staleArguments[5] -ne 'ambiguous-native-result') { throw 'stale-zero-reason-unavailable' }
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: stale-zero-unknown')
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: stale-zero-ambiguous-native')

  $probeChild = @'
$ErrorActionPreference = 'Stop'
try {
  $payloadLine = [Console]::In.ReadLine()
  if ([string]::IsNullOrWhiteSpace($payloadLine)) { throw 'payload-unavailable' }
  $payloadJson = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($payloadLine))
  $payload = ConvertFrom-Json -InputObject $payloadJson
  if ([long]$payload.handle -ne [long]__EXPECTED_HANDLE__) { throw 'handle-mismatch' }
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -AssemblyName UIAutomationClient
  [Console]::Out.WriteLine('TUS_UIA_CHILD: phase-fromhandle-start')
  [Console]::Out.Flush()
  try { $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([long]$payload.handle)) } catch {}
  Start-Sleep -Milliseconds 750
  [Console]::Out.WriteLine('TUS_UIA_CHILD: phase-fromhandle-done')
  [Console]::Out.Flush()
  [Console]::Out.WriteLine('TUS_UIA_CHILD: mismatch')
  exit 0
} catch {
  [Console]::Out.WriteLine('unavailable')
  exit 1
}
'@
  $probeChild = $probeChild.Replace('__EXPECTED_HANDLE__', $promptWindow.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture))

  function Send-WindowHostCommand {
    param([string]$Command, [string]$ExpectedReply)
    $windowProcess.StandardInput.WriteLine($Command)
    $windowProcess.StandardInput.Flush()
    if ($windowProcess.StandardOutput.ReadLine() -ne $ExpectedReply) { throw 'window-host-command-failed' }
  }
  function Invoke-PromptProbeSample {
    Get-UiaPromptBodyResult -WindowHandle $promptWindow -ExpectedMessages @('fixture-message') -ExpectedDetails @('fixture-detail') -GoalStatusPrefix 'fixture-prefix' -ChildScriptOverride $probeChild -ExpectedProcessId $windowProcess.Id -ExpectedOwnerHandle $ownerHandle -Apartment MTA
  }

  Send-WindowHostCommand 'block' 'ACK:block'
  $blockedResult = Invoke-PromptProbeSample
  if ($blockedResult -notin @('mismatch', 'timeout-phase-fromhandle-start')) { throw 'blocked-uia-path-unavailable' }
  Send-WindowHostCommand 'wait-blocked' 'ACK:blocked'
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: blocked-prompt-entered')

  Send-WindowHostCommand 'unblock' 'ACK:unblock-completed'
  $recoveredResult = Invoke-PromptProbeSample
  if ($recoveredResult -notin @('mismatch', 'timeout-phase-fromhandle-start')) { throw 'recovered-uia-path-unavailable' }
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: recovered-prompt')
} catch {
  [Console]::Out.WriteLine('TUS_UIA_PROBE_TEST: failed')
  $testFailed = $true
} finally {
  if ($null -ne $windowProcess) {
    try {
      if (-not $windowProcess.HasExited) {
        $windowProcess.StandardInput.WriteLine('unblock')
        $windowProcess.StandardInput.Flush()
        [void]$windowProcess.StandardOutput.ReadLine()
        $windowProcess.StandardInput.WriteLine('stop')
        $windowProcess.StandardInput.Flush()
        [void]$windowProcess.StandardOutput.ReadLine()
        if (-not $windowProcess.WaitForExit(3000)) { $windowProcess.Kill() }
      }
    } catch {
      try { if (-not $windowProcess.HasExited) { $windowProcess.Kill() } } catch {}
    }
    $windowProcess.Dispose()
  }
}
if ($testFailed) { exit 1 }
