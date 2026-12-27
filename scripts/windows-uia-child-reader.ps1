$uiaReaderSource = @'
using System;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

public static class TusUiaReader
{
    public sealed class Payload
    {
        public long handle { get; set; }
        public string[] expectedMessages { get; set; }
        public string[] expectedDetails { get; set; }
        public string goalStatusPrefix { get; set; }
    }

    static void Emit(string token)
    {
        Console.WriteLine("TUS_UIA_CHILD: " + token);
        Console.Out.Flush();
    }

    public static int Main(string[] args)
    {
        int result = 1;
        try
        {
            if (args.Length != 1 || (args[0] != "STA" && args[0] != "MTA")) throw new ArgumentException();
            var apartment = args[0] == "STA" ? ApartmentState.STA : ApartmentState.MTA;
            var worker = new Thread(() => {
                try
                {
                    Emit("phase-child-start");
                    Emit("phase-payload-read-start");
                    string line = Console.ReadLine();
                    if (String.IsNullOrWhiteSpace(line)) throw new FormatException();
                    Emit("phase-payload-read-done");
                    Emit("phase-payload-parse-start");
                    Emit("phase-payload-decode-start");
                    string json = Encoding.Unicode.GetString(Convert.FromBase64String(line));
                    Emit("phase-payload-decode-done");
                    Emit("phase-payload-json-start");
                    Payload payload = Parse(json);
                    Emit("phase-payload-json-done");
                    Emit("phase-payload-parse-done");
                    Emit("phase-addtype-types-start");
                    System.Reflection.Assembly.Load("UIAutomationTypes, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35");
                    Emit("phase-addtype-types-done");
                    Emit("phase-addtype-client-start");
                    System.Reflection.Assembly.Load("UIAutomationClient, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35");
                    Emit("phase-addtype-client-done");
                    Read(payload, apartment);
                    result = 0;
                }
                catch { Console.WriteLine("unavailable"); }
            });
            worker.SetApartmentState(apartment);
            worker.Start();
            worker.Join();
        }
        catch { Console.WriteLine("unavailable"); }
        return result;
    }

    public static Payload Parse(string json)
    {
        var p = new JavaScriptSerializer().Deserialize<Payload>(json);
        if (p == null || p.expectedMessages == null || p.expectedDetails == null ||
            p.expectedMessages.Length != p.expectedDetails.Length || p.expectedMessages.Length < 1 ||
            p.expectedMessages.Length > 2 || String.IsNullOrEmpty(p.goalStatusPrefix) ||
            Array.Exists(p.expectedMessages, String.IsNullOrEmpty) || Array.Exists(p.expectedDetails, String.IsNullOrEmpty))
            throw new FormatException();
        return p;
    }

    static void Read(Payload p, ApartmentState apartment)
    {
        if (Thread.CurrentThread.GetApartmentState() != apartment) throw new InvalidOperationException();
        Emit("phase-fromhandle-start");
        var root = AutomationElement.FromHandle(new IntPtr(p.handle));
        Emit("phase-fromhandle-done");
        if (root == null) throw new InvalidOperationException();
        var walker = TreeWalker.ControlViewWalker;
        Scan<AutomationElement>(p, cache => walker.GetFirstChild(root, cache),
            (element, cache) => cache == null ? walker.GetNextSibling(element) : walker.GetNextSibling(element, cache),
            element => element.Cached.Name);
    }

    static bool ExpectedDetail(Payload p, int index, string detail)
    {
        string exact = p.expectedDetails[index];
        if (String.Equals(detail, exact, StringComparison.Ordinal)) return true;
        if (p.expectedDetails.Length == 1 || index != 0 || detail == null) return false;
        string prefix = p.goalStatusPrefix, suffix = ". " + exact;
        int length = detail.Length - prefix.Length - suffix.Length;
        return length > 0 && detail.StartsWith(prefix, StringComparison.Ordinal) &&
            detail.EndsWith(suffix, StringComparison.Ordinal) &&
            detail.IndexOfAny(new[] { '\r', '\n' }, prefix.Length, length) < 0;
    }

    public static void Scan<T>(Payload p, Func<CacheRequest,T> first, Func<T,CacheRequest,T> next,
        Func<T,string> cachedName) where T : class
    {
        var cache = new CacheRequest { TreeScope = TreeScope.Element };
        cache.Add(AutomationElement.NameProperty);
        var names = new List<string>();
        Emit("phase-first-child-start");
        T element = first(cache);
        Emit("phase-first-child-done");
        for (int i = 0; element != null && i < 64; i++)
        {
            Emit("phase-child-name-start-" + i);
            names.Add(cachedName(element));
            Emit("phase-child-name-done-" + i);
            Emit("phase-next-sibling-start-" + i);
            element = next(element, i == 63 ? null : cache);
            Emit("phase-next-sibling-done-" + i);
        }
        if (element != null) throw new InvalidOperationException();
        Emit("phase-scan-complete");
        for (int i = 0; i < p.expectedMessages.Length; i++)
        {
            int message = names.IndexOf(p.expectedMessages[i]);
            if (message < 0) continue;
            for (int j = message + 1; j <= message + 8 && j < names.Count; j++)
            {
                if (!ExpectedDetail(p, i, names[j])) continue;
                Emit("matched-" + i);
                return;
            }
        }
        Emit("mismatch");
    }
}
'@

function Get-UiaReaderReferences {
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName System.Web.Extensions
  'System.dll'
  'System.Core.dll'
  [System.Windows.DependencyObject].Assembly.Location
  [System.Windows.Automation.AutomationElement].Assembly.Location
  [System.Windows.Automation.AutomationProperty].Assembly.Location
  [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location
}

function Get-UiaReaderExecutable {
  param([string]$Directory, [string]$TempRoot, [ValidateSet('initialize','reuse')][string]$Mode)
  $validated = Initialize-UiaTypeAssemblyDirectory -Directory $Directory -TempRoot $TempRoot -Mode reuse
  Add-UiaTypeDefinition -Directory $validated -Mode $Mode -TypeName TusUiaReader -TypeDefinition $uiaReaderSource
}

function Get-UiaPromptBodyResult {
  param(
    [Parameter(Mandatory=$true)][IntPtr]$WindowHandle,
    [Parameter(Mandatory=$true)][string[]]$ExpectedMessages,
    [Parameter(Mandatory=$true)][string[]]$ExpectedDetails,
    [Parameter(Mandatory=$true)][string]$GoalStatusPrefix,
    [string]$ChildScriptOverride = '',
    [Parameter(Mandatory=$true)][int]$ExpectedProcessId,
    [Parameter(Mandatory=$true)][string]$ExpectedOwnerHandle,
    [ValidateSet('STA','MTA')][string]$Apartment = 'MTA'
  )
  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  if (-not [string]::IsNullOrEmpty($ChildScriptOverride)) {
    $encodedScript = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($ChildScriptOverride))
    $startInfo.FileName = Join-Path $PSHOME 'powershell.exe'
    $startInfo.Arguments = '-NoLogo -NoProfile -NonInteractive -' + $Apartment + ' -EncodedCommand ' + $encodedScript
  } elseif ([string]::IsNullOrWhiteSpace($UiaTypeAssemblyDirectory)) {
    # Standalone callers still use the same isolated executable.
    $UiaTypeAssemblyTempRoot = [IO.Path]::GetTempPath()
    $dir = Join-Path $UiaTypeAssemblyTempRoot ('tus-uia-' + [Guid]::NewGuid().ToString('N'))
    $UiaTypeAssemblyDirectory = Initialize-UiaTypeAssemblyDirectory -Directory $dir -TempRoot $UiaTypeAssemblyTempRoot -Mode initialize
    try {
      $standaloneReader = $true
      $null = Get-UiaReaderExecutable $dir $UiaTypeAssemblyTempRoot initialize
      return Get-UiaPromptBodyResult @PSBoundParameters
    } finally { Remove-Item -LiteralPath $dir -Recurse -Force }
  } else {
    $startInfo.FileName = Get-UiaReaderExecutable $UiaTypeAssemblyDirectory $UiaTypeAssemblyTempRoot reuse
    $startInfo.Arguments = $Apartment.ToUpperInvariant()
  }
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $startInfo
  function Write-UiaTimingMarker {
    param(
      [Parameter(Mandatory=$true)]
      [ValidateSet('reader-setup','process-start','fromhandle','payload-encode','payload-write','reader-wait','child-kill','child-reap','output-drain','child-finally-kill','child-finally-reap')]
      [string]$Phase,
      [Parameter(Mandatory=$true)][long]$Milliseconds
    )
    if ($Milliseconds -lt 0 -or $Milliseconds -gt 999999) { return }
    try {
      [Console]::Out.WriteLine('TUS_UIA_TIMING: ' + $Phase + '-ms=' + $Milliseconds)
      [Console]::Out.Flush()
    } catch {}
  }
  $setupWatch = [Diagnostics.Stopwatch]::StartNew()
  if ($null -eq ('TusUiaOutputCapture' -as [type])) {
    $uiaOutputCaptureTypeDefinition = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Threading;
public delegate string TusExpectedWindowProbe(int expectedProcessId, string expectedOwnerHandle, uint timeoutMilliseconds);
public delegate string TusExpectedPromptWindowProbe(int expectedProcessId, string expectedOwnerHandle, IntPtr promptWindowHandle, uint timeoutMilliseconds, out string reason);
public sealed class TusUiaOutputCapture
{
    private static readonly Regex TokenMatcher = new Regex(@"^TUS_UIA_CHILD: (phase-(?:child-start|payload-read-(?:start|done)|payload-parse-(?:start|done)|payload-decode-(?:start|done)|payload-json-(?:start|done)|addtype-(?:types|client)-(?:start|done)|fromhandle-(?:start|done)|first-child-(?:start|done)|scan-complete|child-name-(?:start|done)(?:-(?:[0-9]|[1-5][0-9]|6[0-3]))?|next-sibling-(?:start|done)(?:-(?:[0-9]|[1-5][0-9]|6[0-3]))?)|matched-[01]|mismatch)$", RegexOptions.CultureInvariant);
    public readonly List<string> Tokens = new List<string>();
    private Stopwatch fromHandleWatch;
    private readonly Stopwatch phaseReceiptWatch = Stopwatch.StartNew();
    private readonly object phaseReceiptLock = new object();
    private long jsonReceiptStart = -1, jsonReceiptMilliseconds = -1;
    private long addTypeReceiptStart = -1, addTypeReceiptMilliseconds = -1;
    private long fromHandleReceiptStart = -1, fromHandleReceiptMilliseconds = -1;
    private long scanReceiptStart = -1, scanReceiptMilliseconds = -1;
    private Stopwatch matcherResultBudgetWatch;
    private bool matcherScanCompleteObserved;
    private bool matcherResultWindowSealed;
    private bool matcherResultReceivedBeforeDeadline;
    private int matcherResultCount;
    private int diagnosticResultCount;
    private string diagnosticResult;
    private bool diagnosticResultLate;

    public static string FormatMatcherTokenDiagnostic(int count, string value, bool late)
    {
        if (late || count > 1) return "unknown";
        if (count != 1) return "none-or-multiple";
        return value == "mismatch" || value == "matched-0" || value == "matched-1" || value == "unavailable"
            ? value : "unknown";
    }

    private void ObserveMatcherTokenDiagnostic(string line)
    {
        const string prefix = "TUS_UIA_CHILD: ";
        if (line != prefix + "mismatch" && line != prefix + "matched-0" &&
            line != prefix + "matched-1" && line != prefix + "unavailable") return;
        lock (phaseReceiptLock)
        {
            diagnosticResultCount = Math.Min(2, diagnosticResultCount + 1);
            diagnosticResult = line.Substring(prefix.Length);
            if (matcherResultWindowSealed || matcherResultBudgetWatch == null ||
                matcherResultBudgetWatch.ElapsedTicks >= 6500L * Stopwatch.Frequency / 1000L)
                diagnosticResultLate = true;
        }
    }

    public string MatcherTokenDiagnostic()
    {
        lock (phaseReceiptLock)
            return FormatMatcherTokenDiagnostic(diagnosticResultCount, diagnosticResult, diagnosticResultLate);
    }
    private readonly int expectedProcessId;
    private readonly string expectedOwnerHandle;
    private readonly TusExpectedWindowProbe ownerWindowProbe;
    private readonly TusExpectedPromptWindowProbe promptWindowProbe;
    private readonly IntPtr promptWindowHandle;
    private readonly Stopwatch probeBudgetWatch = Stopwatch.StartNew();
    private int ownerProbeQueued;
    private int promptProbeQueued;
    private volatile bool fromHandleObserved;
    private volatile bool fromHandleDone;
    private volatile bool ownerProbeComplete;
    private volatile bool promptProbeComplete;
    private volatile string ownerProbeStatus = "unknown";
    private volatile string promptProbeStatus = "unknown";
    private volatile string promptProbeReason = "not-run-no-budget";
    public bool FromHandleObserved { get { return fromHandleObserved; } }
    public bool FromHandlePending { get { return fromHandleObserved && !fromHandleDone; } }
    public string OwnerWindowProbeStatus
    {
        get { return ownerProbeComplete &&
            (ownerProbeStatus == "responsive" || ownerProbeStatus == "timeout") ? ownerProbeStatus : "unknown"; }
    }
    public string PromptWindowProbeStatus
    {
        get { return promptProbeComplete &&
            (promptProbeStatus == "responsive" || promptProbeStatus == "timeout") ? promptProbeStatus : "unknown"; }
    }
    public string PromptWindowProbeReason
    {
        get {
            string value = promptProbeReason;
            return value == "not-run-no-budget" || value == "identity-mismatch" ||
                value == "ambiguous-native-result" ? value : "not-run-no-budget";
        }
    }
    public long FromHandleMilliseconds
    {
        get { return fromHandleWatch == null || fromHandleWatch.IsRunning ? -1 : fromHandleWatch.ElapsedMilliseconds; }
    }
    public string PhaseReceiptTimings
    {
        get
        {
            lock (phaseReceiptLock)
            {
                return "json=" + FormatPhaseReceipt(jsonReceiptMilliseconds) +
                    ",addtype=" + FormatPhaseReceipt(addTypeReceiptMilliseconds) +
                    ",fromhandle=" + FormatPhaseReceipt(fromHandleReceiptMilliseconds) +
                    ",scan=" + FormatPhaseReceipt(scanReceiptMilliseconds);
            }
        }
    }
    public Stopwatch StartMatcherResultBudget()
    {
        lock (phaseReceiptLock)
        {
            matcherResultBudgetWatch = Stopwatch.StartNew();
            return matcherResultBudgetWatch;
        }
    }
    public string SealMatcherResultReceipt()
    {
        lock (phaseReceiptLock)
        {
            matcherResultWindowSealed = true;
            return matcherResultReceivedBeforeDeadline ? "received-before-deadline" : "unknown";
        }
    }
    private static string FormatPhaseReceipt(long value)
    {
        return value >= 0 && value <= 6500 ? value.ToString(CultureInfo.InvariantCulture) : "unknown";
    }
    private static void RecordPhaseReceipt(ref long start, ref long duration, bool isStart, long received)
    {
        if (isStart)
        {
            if (start != -1 || duration != -1) { start = -2; duration = -2; }
            else start = received;
            return;
        }
        if (start < 0 || duration != -1) { start = -2; duration = -2; return; }
        long elapsed = received - start;
        start = -2;
        duration = elapsed >= 0 && elapsed <= 6500 ? elapsed : -2;
    }
    private void ObservePhaseReceipt(string value)
    {
        bool matcherResult = value == "matched-0" || value == "matched-1" || value == "mismatch";
        if (!matcherResult && value != "phase-payload-json-start" && value != "phase-payload-json-done" &&
            value != "phase-addtype-types-start" && value != "phase-addtype-client-done" &&
            value != "phase-fromhandle-start" && value != "phase-fromhandle-done" &&
            value != "phase-first-child-start" && value != "phase-scan-complete") return;
        long received = phaseReceiptWatch.ElapsedMilliseconds;
        lock (phaseReceiptLock)
        {
            if (value == "phase-scan-complete") matcherScanCompleteObserved = true;
            else if (matcherResult)
            {
                if (matcherResultWindowSealed) return;
                matcherResultCount++;
                matcherResultReceivedBeforeDeadline = matcherResultCount == 1 &&
                    matcherScanCompleteObserved && matcherResultBudgetWatch != null &&
                    matcherResultBudgetWatch.ElapsedTicks < 6500L * Stopwatch.Frequency / 1000L;
            }
            if (value == "phase-payload-json-start") RecordPhaseReceipt(ref jsonReceiptStart, ref jsonReceiptMilliseconds, true, received);
            else if (value == "phase-payload-json-done") RecordPhaseReceipt(ref jsonReceiptStart, ref jsonReceiptMilliseconds, false, received);
            else if (value == "phase-addtype-types-start") RecordPhaseReceipt(ref addTypeReceiptStart, ref addTypeReceiptMilliseconds, true, received);
            else if (value == "phase-addtype-client-done") RecordPhaseReceipt(ref addTypeReceiptStart, ref addTypeReceiptMilliseconds, false, received);
            else if (value == "phase-fromhandle-start") RecordPhaseReceipt(ref fromHandleReceiptStart, ref fromHandleReceiptMilliseconds, true, received);
            else if (value == "phase-fromhandle-done") RecordPhaseReceipt(ref fromHandleReceiptStart, ref fromHandleReceiptMilliseconds, false, received);
            else if (value == "phase-first-child-start") RecordPhaseReceipt(ref scanReceiptStart, ref scanReceiptMilliseconds, true, received);
            else if (value == "phase-scan-complete") RecordPhaseReceipt(ref scanReceiptStart, ref scanReceiptMilliseconds, false, received);
        }
    }
    public readonly ManualResetEvent OutputReadComplete = new ManualResetEvent(false);
    public readonly DataReceivedEventHandler Handler;

    public TusUiaOutputCapture(int processId, string ownerWindowHandle, IntPtr promptWindow, TusExpectedWindowProbe ownerProbe, TusExpectedPromptWindowProbe promptProbe)
    {
        expectedProcessId = processId;
        expectedOwnerHandle = ownerWindowHandle;
        promptWindowHandle = promptWindow;
        ownerWindowProbe = ownerProbe;
        promptWindowProbe = promptProbe;
        Handler = new DataReceivedEventHandler(OnOutputDataReceived);
    }

    private void ProbeOwnerWindow(object state)
    {
        string status = "unknown";
        try
        {
            // Let the child enter FromHandle after its flushed start marker.
            Thread.Sleep(10);
            int remaining = 6500 - (int)probeBudgetWatch.ElapsedMilliseconds - 50;
            if (!fromHandleDone && remaining > 0)
            {
                uint timeout = (uint)Math.Min(250, remaining);
                status = ownerWindowProbe(expectedProcessId, expectedOwnerHandle, timeout);
                if (fromHandleDone) status = "unknown";
            }
        }
        catch { status = "unknown"; }
        ownerProbeStatus = status == "responsive" || status == "timeout" ? status : "unknown";
        ownerProbeComplete = true;
    }

    private void ProbePromptWindow(object state)
    {
        string status = "unknown";
        string reason = "not-run-no-budget";
        try
        {
            Thread.Sleep(10);
            int remaining = 6500 - (int)probeBudgetWatch.ElapsedMilliseconds - 50;
            if (!fromHandleDone && remaining > 0)
            {
                uint timeout = (uint)Math.Min(250, remaining);
                status = promptWindowProbe(expectedProcessId, expectedOwnerHandle, promptWindowHandle, timeout, out reason);
                if (fromHandleDone) { status = "unknown"; reason = "not-run-no-budget"; }
            }
        }
        catch { status = "unknown"; reason = "not-run-no-budget"; }
        promptProbeStatus = status == "responsive" || status == "timeout" ? status : "unknown";
        promptProbeReason = reason == "identity-mismatch" || reason == "ambiguous-native-result" ||
            reason == "not-run-no-budget" ? reason : "not-run-no-budget";
        promptProbeComplete = true;
    }

    private void OnOutputDataReceived(object sender, DataReceivedEventArgs eventArgs)
    {
        if (eventArgs.Data == null)
        {
            try { OutputReadComplete.Set(); } catch (ObjectDisposedException) { }
            return;
        }
        ObserveMatcherTokenDiagnostic(eventArgs.Data);
        Match token = TokenMatcher.Match(eventArgs.Data);
        if (token.Success)
        {
            string value = token.Groups[1].Value;
            Tokens.Add(value);
            ObservePhaseReceipt(value);
            if (value == "phase-fromhandle-start")
            {
                fromHandleWatch = Stopwatch.StartNew();
                fromHandleObserved = true;
                if (Interlocked.Exchange(ref ownerProbeQueued, 1) == 0)
                {
                    try
                    {
                        if (!ThreadPool.QueueUserWorkItem(ProbeOwnerWindow)) ownerProbeComplete = true;
                    }
                    catch { ownerProbeComplete = true; }
                }
                if (Interlocked.Exchange(ref promptProbeQueued, 1) == 0)
                {
                    try
                    {
                        if (!ThreadPool.QueueUserWorkItem(ProbePromptWindow)) promptProbeComplete = true;
                    }
                    catch { promptProbeComplete = true; }
                }
            }
            else if (value == "phase-fromhandle-done")
            {
                fromHandleDone = true;
                if (fromHandleWatch != null) fromHandleWatch.Stop();
            }
        }
    }
}
'@
    if (-not $standaloneReader -and -not [string]::IsNullOrWhiteSpace($UiaTypeAssemblyDirectory)) {
      Add-UiaTypeDefinition -Directory $UiaTypeAssemblyDirectory -Mode $UiaTypeAssemblyMode -TypeName 'TusUiaOutputCapture' -TypeDefinition $uiaOutputCaptureTypeDefinition
    } else {
      Add-Type -TypeDefinition $uiaOutputCaptureTypeDefinition
    }
  }
  $ownerProbeMethod = [TusWindowLookup].GetMethod('ProbeExpectedOwnerWindow')
  $ownerWindowProbe = $ownerProbeMethod.CreateDelegate([TusExpectedWindowProbe])
  $promptProbeMethod = [TusWindowLookup].GetMethod('ProbeExpectedPromptWindow')
  $promptWindowProbe = $promptProbeMethod.CreateDelegate([TusExpectedPromptWindowProbe])
  $outputCapture = New-Object -TypeName TusUiaOutputCapture -ArgumentList @($ExpectedProcessId, $ExpectedOwnerHandle, $WindowHandle, $ownerWindowProbe, $promptWindowProbe)
  $process.add_OutputDataReceived($outputCapture.Handler)
  $setupWatch.Stop()
  Write-UiaTimingMarker 'reader-setup' $setupWatch.ElapsedMilliseconds
  $watch = $outputCapture.StartMatcherResultBudget()
  $phaseWatch = [Diagnostics.Stopwatch]::StartNew()
  $phaseWatch.Stop()
  $matcherResultReceipt = $null
  $timeoutDrainComplete = $false
  $testDiagnostic = $null
  if (-not [string]::IsNullOrEmpty($ChildScriptOverride)) {
    $testDiagnostic = {
      param([string]$Marker)
      try {
        [Console]::Out.WriteLine('TUS_UIA_DIAG: ' + $Marker)
        [Console]::Out.Flush()
      } catch {}
    }
  }
  try {
    if ($null -ne $testDiagnostic) { & $testDiagnostic 'diagnostic-enabled' }
    Write-UiaPhaseMarker 'ui-child-starting'
    $phaseWatch.Restart()
    $started = $false
    try { $started = $process.Start() } finally {
      $phaseWatch.Stop()
      Write-UiaTimingMarker 'process-start' $phaseWatch.ElapsedMilliseconds
    }
    if (-not $started) { return 'unavailable' }
    Write-UiaPhaseMarker 'ui-child-started'
    $process.BeginOutputReadLine()
    Write-UiaPhaseMarker 'ui-payload-preparing'
    $phaseWatch.Restart()
    Add-Type -AssemblyName System.Web.Extensions
    $serializer = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
    $payload = $serializer.Serialize(@{
      handle = $WindowHandle.ToInt64(); expectedMessages = [string[]]$ExpectedMessages
      expectedDetails = [string[]]$ExpectedDetails; goalStatusPrefix = $GoalStatusPrefix
    })
    $payloadJsonMilliseconds = $phaseWatch.ElapsedMilliseconds
    $payloadLine = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($payload))
    $phaseWatch.Stop()
    $payloadEncodingMilliseconds = $phaseWatch.ElapsedMilliseconds - $payloadJsonMilliseconds
    Write-UiaTimingMarker 'payload-encode' $phaseWatch.ElapsedMilliseconds
    if ($payloadJsonMilliseconds -ge 0 -and $payloadJsonMilliseconds -le 999999 -and
        $payloadEncodingMilliseconds -ge 0 -and $payloadEncodingMilliseconds -le 999999) {
      try {
        [Console]::Out.WriteLine(
          'TUS_UIA_TIMING: payload-split-json-ms=' + $payloadJsonMilliseconds +
          ',utf16-base64-ms=' + $payloadEncodingMilliseconds)
        [Console]::Out.Flush()
      } catch {}
    }
    Write-UiaPhaseMarker 'ui-payload-ready'
    Write-UiaPhaseMarker 'ui-payload-writing'
    $phaseWatch.Restart()
    $process.StandardInput.WriteLine($payloadLine)
    $process.StandardInput.Close()
    $phaseWatch.Stop()
    Write-UiaTimingMarker 'payload-write' $phaseWatch.ElapsedMilliseconds
    Write-UiaPhaseMarker 'ui-payload-written'
    $remaining = 6500 - [int]$watch.ElapsedMilliseconds
    Write-UiaPhaseMarker 'ui-child-waiting'
    $phaseWatch.Restart()
    try {
      if ($remaining -le 0) {
        if ($null -ne $testDiagnostic) { & $testDiagnostic 'wait-budget-expired' }
        $waitTimedOut = $true
      } else {
        if ($null -ne $testDiagnostic) { & $testDiagnostic 'wait-started' }
        try {
          $waitTimedOut = -not $process.WaitForExit($remaining)
        } catch {
          if ($null -ne $testDiagnostic) { & $testDiagnostic 'wait-threw' }
          throw
        }
        if ($null -ne $testDiagnostic) {
          if ($waitTimedOut) { & $testDiagnostic 'wait-timed-out' }
          else { & $testDiagnostic 'wait-child-exited' }
        }
      }
    } finally {
      $phaseWatch.Stop()
      Write-UiaTimingMarker 'reader-wait' $phaseWatch.ElapsedMilliseconds
    }
    if ($waitTimedOut) {
      try { $matcherResultReceipt = $outputCapture.SealMatcherResultReceipt() } catch {}
      Write-UiaPhaseMarker 'ui-child-killing'
      if ($null -ne $testDiagnostic) { & $testDiagnostic 'kill-started' }
      $phaseWatch.Restart()
      try {
        try {
          $process.Kill()
          if ($null -ne $testDiagnostic) { & $testDiagnostic 'kill-returned' }
        } catch {
          if ($null -ne $testDiagnostic) { & $testDiagnostic 'kill-failed' }
        }
      } finally {
        $phaseWatch.Stop()
        Write-UiaTimingMarker 'child-kill' $phaseWatch.ElapsedMilliseconds
      }
      Write-UiaPhaseMarker 'ui-child-kill-waiting'
      if ($null -ne $testDiagnostic) { & $testDiagnostic 'reap-started' }
      $phaseWatch.Restart()
      try {
        try {
          $reapCompleted = $process.WaitForExit(1000)
          if ($null -ne $testDiagnostic) {
            if ($reapCompleted) { & $testDiagnostic 'reap-completed' }
            else { & $testDiagnostic 'reap-timed-out' }
          }
        } catch {
          if ($null -ne $testDiagnostic) { & $testDiagnostic 'reap-threw' }
        }
      } finally {
        $phaseWatch.Stop()
        Write-UiaTimingMarker 'child-reap' $phaseWatch.ElapsedMilliseconds
      }
      Write-UiaPhaseMarker 'ui-child-exit-checking'
      $drainComplete = $false
      if ($process.HasExited) {
        if ($null -ne $testDiagnostic) { & $testDiagnostic 'process-exited' }
        Write-UiaPhaseMarker 'ui-child-output-draining'
        $watch.Restart()
        $remaining = 1000 - [int]$watch.ElapsedMilliseconds
        if ($remaining -gt 0) {
          if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-started' }
          $phaseWatch.Restart()
          try {
            try {
              $drainComplete = $outputCapture.OutputReadComplete.WaitOne($remaining)
            } catch {
              if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-threw' }
              throw
            }
          } finally {
            $phaseWatch.Stop()
            Write-UiaTimingMarker 'output-drain' $phaseWatch.ElapsedMilliseconds
          }
          if ($null -ne $testDiagnostic) {
            if ($drainComplete) { & $testDiagnostic 'stdout-eof-completed' }
            else { & $testDiagnostic 'stdout-eof-timed-out' }
          }
        } else {
          if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-budget-expired' }
          Write-UiaTimingMarker 'output-drain' $watch.ElapsedMilliseconds
        }
      } else {
        if ($null -ne $testDiagnostic) {
          & $testDiagnostic 'process-not-exited'
          & $testDiagnostic 'stdout-eof-skipped-process-not-exited'
        }
        Write-UiaTimingMarker 'output-drain' 0
      }
      if (-not $drainComplete) {
        try {
          [Console]::Out.WriteLine('TUS_UIA_DIAG: timeout-drain=drain-incomplete')
          [Console]::Out.Flush()
        } catch {}
        return 'timeout-no-phase'
      }
      $timeoutDrainComplete = $true
      $phases = @($outputCapture.Tokens.ToArray() | Where-Object { $_ -match '^phase-' })
      if ($phases.Count -gt 0) { return 'timeout-' + $phases[$phases.Count - 1] }
      try {
        [Console]::Out.WriteLine('TUS_UIA_DIAG: timeout-drain=drain-complete-no-phase')
        [Console]::Out.Flush()
      } catch {}
      return 'timeout-no-phase'
    }
    Write-UiaPhaseMarker 'ui-child-output-draining'
    $watch.Restart()
    $remaining = 1000 - [int]$watch.ElapsedMilliseconds
    if ($remaining -le 0) {
      if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-budget-expired' }
      Write-UiaTimingMarker 'output-drain' $watch.ElapsedMilliseconds
      return 'unavailable'
    }
    if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-started' }
    $phaseWatch.Restart()
    try {
      try {
        $drainComplete = $outputCapture.OutputReadComplete.WaitOne($remaining)
      } catch {
        if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-threw' }
        throw
      }
    } finally {
      $phaseWatch.Stop()
      Write-UiaTimingMarker 'output-drain' $phaseWatch.ElapsedMilliseconds
    }
    if (-not $drainComplete) {
      if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-timed-out' }
      return 'unavailable'
    }
    if ($null -ne $testDiagnostic) { & $testDiagnostic 'stdout-eof-completed' }
    Write-UiaPhaseMarker 'ui-child-finished'
    $results = @($outputCapture.Tokens.ToArray() | Where-Object { $_ -match '^(matched-[01]|mismatch|unavailable)$' })
    if ($process.ExitCode -eq 0 -and $results.Count -gt 0) {
      $result = $results[$results.Count - 1]
      if ($result -match '^matched-[01]$' -or $result -eq 'mismatch') { return $result }
    }
    return 'unavailable'
  } catch {
    return 'unavailable'
  } finally {
    try {
      try { Write-UiaPhaseMarker 'ui-child-finally-exit-checking' } catch {}
      if (-not $process.HasExited) {
        try { Write-UiaPhaseMarker 'ui-child-finally-killing' } catch {}
        $phaseWatch.Restart()
        try { $process.Kill() } finally {
          $phaseWatch.Stop()
          Write-UiaTimingMarker 'child-finally-kill' $phaseWatch.ElapsedMilliseconds
        }
        try { Write-UiaPhaseMarker 'ui-child-finally-waiting' } catch {}
        $phaseWatch.Restart()
        try { [void]$process.WaitForExit(1000) } finally {
          $phaseWatch.Stop()
          Write-UiaTimingMarker 'child-finally-reap' $phaseWatch.ElapsedMilliseconds
        }
      }
    } catch {}
    try {
      if ($outputCapture.FromHandleObserved) {
        [Console]::Out.WriteLine('TUS_UIA_DIAG: owner-window-wm-null=' + $outputCapture.OwnerWindowProbeStatus)
        [Console]::Out.WriteLine('TUS_UIA_DIAG: prompt-window-wm-null=' + $outputCapture.PromptWindowProbeStatus)
        if ($Apartment -eq 'MTA' -and $outputCapture.PromptWindowProbeStatus -eq 'unknown' -and $outputCapture.FromHandlePending) {
          [Console]::Out.WriteLine('TUS_UIA_DIAG: prompt-window-wm-null-reason=' + $outputCapture.PromptWindowProbeReason)
        }
        [Console]::Out.Flush()
      }
      if ($null -ne $matcherResultReceipt) {
        [Console]::Out.WriteLine('TUS_UIA_DIAG: matcher-result=' + $matcherResultReceipt)
        $matcherToken = if ($timeoutDrainComplete) { $outputCapture.MatcherTokenDiagnostic() } else { 'unknown' }
        [Console]::Out.WriteLine('TUS_UIA_DIAG: matcher-token=' + $matcherToken)
        [Console]::Out.Flush()
      }
    } catch {}
    try {
      $fromHandleMilliseconds = $outputCapture.FromHandleMilliseconds
      if ($fromHandleMilliseconds -ge 0) { Write-UiaTimingMarker 'fromhandle' $fromHandleMilliseconds }
    } catch {}
    try { Write-UiaPhaseMarker 'ui-child-disposing' } catch {}
    try { $process.remove_OutputDataReceived($outputCapture.Handler) } catch {}
    try {
      if ($outputCapture.OutputReadComplete.WaitOne(0)) { $outputCapture.OutputReadComplete.Dispose() }
    } catch {}
    $process.Dispose()
    try {
      [Console]::Out.WriteLine('TUS_UIA_TIMING: child-phase-receipts-ms=' + $outputCapture.PhaseReceiptTimings)
      [Console]::Out.Flush()
    } catch {}
  }
}
