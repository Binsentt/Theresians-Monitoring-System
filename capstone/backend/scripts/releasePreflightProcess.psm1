$ErrorActionPreference = 'Stop'

if (-not ('TqReleasePreflight.BoundedProcess' -as [type])) {
  $source = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace TqReleasePreflight {
  public sealed class ProcessResult {
    public bool Started { get; set; }
    public int ProcessId { get; set; }
    public int? ExitCode { get; set; }
    public bool TimedOut { get; set; }
    public bool Terminated { get; set; }
    public bool OutputComplete { get; set; }
    public string Stdout { get; set; }
    public string Stderr { get; set; }
    public string FailureCode { get; set; }
  }

  public sealed class BoundedProcess : IDisposable {
    private readonly Process process = new Process();
    private readonly object stdoutLock = new object();
    private readonly object stderrLock = new object();
    private readonly StringBuilder stdout = new StringBuilder();
    private readonly StringBuilder stderr = new StringBuilder();
    private readonly ManualResetEvent stdoutClosed = new ManualResetEvent(false);
    private readonly ManualResetEvent stderrClosed = new ManualResetEvent(false);
    private readonly int maxOutputChars;
    private bool started;
    private bool stdoutTruncated;
    private bool stderrTruncated;
    private bool disposed;
    private string failureCode;
    private int processId;

    private BoundedProcess(int outputLimit) { maxOutputChars = outputLimit; }

    public static BoundedProcess Start(string fileName, string arguments, string workingDirectory,
                                       int outputLimit, IDictionary environmentOverrides) {
      BoundedProcess child = new BoundedProcess(outputLimit);
      try {
        ProcessStartInfo info = new ProcessStartInfo();
        info.FileName = fileName;
        info.Arguments = arguments;
        info.WorkingDirectory = workingDirectory;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = false;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.StandardOutputEncoding = new UTF8Encoding(false);
        info.StandardErrorEncoding = new UTF8Encoding(false);

        List<string> remove = new List<string>();
        foreach (string key in info.EnvironmentVariables.Keys) {
          if (Regex.IsMatch(key, "^(PG|DATABASE_URL$|DB_SSL$)", RegexOptions.IgnoreCase)) remove.Add(key);
        }
        foreach (string key in remove) info.EnvironmentVariables.Remove(key);
        if (environmentOverrides != null) {
          foreach (DictionaryEntry entry in environmentOverrides) {
            string key = Convert.ToString(entry.Key);
            if (!Regex.IsMatch(key, "^PGSERVICEFILE$|^PGPASSFILE$|^PGOPTIONS$", RegexOptions.IgnoreCase)) {
              child.failureCode = "PROCESS_ENVIRONMENT_REJECTED";
              return child;
            }
            info.EnvironmentVariables[key] = Convert.ToString(entry.Value);
          }
        }

        child.process.StartInfo = info;
        child.process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
          if (e.Data == null) { child.stdoutClosed.Set(); return; }
          lock (child.stdoutLock) {
            string line = e.Data + Environment.NewLine;
            int remaining = child.maxOutputChars - child.stdout.Length;
            if (remaining > 0) child.stdout.Append(line.Length <= remaining ? line : line.Substring(0, remaining));
            if (line.Length > remaining) child.stdoutTruncated = true;
          }
        };
        child.process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
          if (e.Data == null) { child.stderrClosed.Set(); return; }
          lock (child.stderrLock) {
            string line = e.Data + Environment.NewLine;
            int remaining = child.maxOutputChars - child.stderr.Length;
            if (remaining > 0) child.stderr.Append(line.Length <= remaining ? line : line.Substring(0, remaining));
            if (line.Length > remaining) child.stderrTruncated = true;
          }
        };
        child.started = child.process.Start();
        if (!child.started) { child.failureCode = "PSQL_START_FAILED"; return child; }
        child.processId = child.process.Id;
        child.process.BeginOutputReadLine();
        child.process.BeginErrorReadLine();
      } catch {
        child.failureCode = "PSQL_START_FAILED";
        if (child.started) {
          try { child.process.Kill(); } catch { }
          try { child.process.WaitForExit(5000); } catch { }
        }
      }
      return child;
    }

    public ProcessResult Wait(int timeoutMilliseconds, int terminationWaitMilliseconds, int outputDrainWaitMilliseconds) {
      ProcessResult result = new ProcessResult();
      result.Started = started;
      result.ProcessId = processId;
      result.FailureCode = failureCode;
      result.Terminated = !started;
      result.Stdout = "";
      result.Stderr = "";
      if (!started) { result.OutputComplete = false; return result; }
      try {
        if (!process.WaitForExit(timeoutMilliseconds)) {
          result.TimedOut = true;
          try { process.Kill(); } catch { }
          result.Terminated = process.WaitForExit(terminationWaitMilliseconds);
        } else result.Terminated = true;
        if (result.Terminated) {
          Stopwatch drainClock = Stopwatch.StartNew();
          bool stdoutDone = stdoutClosed.WaitOne(outputDrainWaitMilliseconds);
          int remainingDrain = Math.Max(0, outputDrainWaitMilliseconds - (int)drainClock.ElapsedMilliseconds);
          bool stderrDone = stderrClosed.WaitOne(remainingDrain);
          result.OutputComplete = stdoutDone && stderrDone && !stdoutTruncated && !stderrTruncated;
          result.ExitCode = process.ExitCode;
        }
      } catch {
        result.FailureCode = "PSQL_PROCESS_WAIT_FAILED";
        result.Terminated = false;
        result.OutputComplete = false;
      }
      if (result.OutputComplete) {
        lock (stdoutLock) result.Stdout = stdout.ToString();
        lock (stderrLock) result.Stderr = stderr.ToString();
      }
      return result;
    }

    public void Dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (started && !process.HasExited) {
          try { process.Kill(); } catch { }
          try { process.WaitForExit(5000); } catch { }
        }
      } catch { }
      try { process.Dispose(); } catch { }
      try { stdoutClosed.Dispose(); } catch { }
      try { stderrClosed.Dispose(); } catch { }
    }
  }
}
'@
  Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop
}

function ConvertTo-TqWindowsArgument {
  param([AllowEmptyString()][Parameter(Mandatory = $true)][string]$Value)
  if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') { return $Value }
  $builder = New-Object System.Text.StringBuilder
  [void]$builder.Append('"')
  $slashes = 0
  foreach ($character in $Value.ToCharArray()) {
    if ($character -eq [char]92) { $slashes++; continue }
    if ($character -eq [char]34) {
      if ($slashes -gt 0) { [void]$builder.Append([char]92, (2 * $slashes + 1)) }
      else { [void]$builder.Append([char]92) }
      [void]$builder.Append([char]34)
      $slashes = 0
      continue
    }
    if ($slashes -gt 0) { [void]$builder.Append([char]92, $slashes); $slashes = 0 }
    [void]$builder.Append($character)
  }
  if ($slashes -gt 0) { [void]$builder.Append([char]92, (2 * $slashes)) }
  [void]$builder.Append('"')
  return $builder.ToString()
}

function Invoke-TqBoundedProcess {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$FilePath,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [Parameter(Mandatory = $true)][ValidateRange(100, 60000)][int]$TimeoutMilliseconds,
    [hashtable]$EnvironmentOverrides = @{},
    [ValidateRange(1024, 1048576)][int]$MaxOutputChars = 65536
  )

  $argumentString = [string]::Join(' ', @($Arguments | ForEach-Object { ConvertTo-TqWindowsArgument -Value $_ }))
  $workingDirectory = [System.IO.Path]::GetDirectoryName([System.IO.Path]::GetFullPath($FilePath))
  $overrides = New-Object System.Collections.Hashtable ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($name in $EnvironmentOverrides.Keys) { $overrides[[string]$name] = [string]$EnvironmentOverrides[$name] }
  $child = [TqReleasePreflight.BoundedProcess]::Start($FilePath, $argumentString, $workingDirectory, $MaxOutputChars, $overrides)
  try {
    return $child.Wait($TimeoutMilliseconds, 5000, 1000)
  }
  finally {
    $child.Dispose()
  }
}

function Invoke-TqBoundedPreflightSessions {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$PsqlPath,
    [Parameter(Mandatory = $true)][string[]]$PsqlArguments,
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string[]]$SessionFiles,
    [hashtable]$EnvironmentOverrides = @{},
    [ValidateRange(100, 60000)][int]$PerSessionTimeoutMilliseconds = 60000,
    [ValidateRange(100, 120000)][int]$OverallTimeoutMilliseconds = 120000
  )

  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  $results = New-Object 'System.Collections.Generic.List[object]'
  foreach ($sessionFile in $SessionFiles) {
    $sessionName = [System.IO.Path]::GetFileName($sessionFile)
    if (-not (Test-Path -LiteralPath $sessionFile -PathType Leaf)) {
      throw "STOP: PSQL_INPUT_MISSING; session=$sessionName; no retry."
    }
    $remaining = $OverallTimeoutMilliseconds - [int]$clock.ElapsedMilliseconds
    if ($remaining -le 0) {
      throw "STOP: PSQL_OVERALL_DEADLINE_EXCEEDED; session=$sessionName; no retry."
    }
    $boundedTimeout = [Math]::Min($PerSessionTimeoutMilliseconds, $remaining)
    $arguments = @($PsqlArguments) + @('-f', $sessionFile)
    $result = Invoke-TqBoundedProcess -FilePath $PsqlPath -Arguments $arguments `
      -TimeoutMilliseconds $boundedTimeout -EnvironmentOverrides $EnvironmentOverrides

    if (-not $result.Started) {
      $code = if ($result.FailureCode) { $result.FailureCode } else { 'PSQL_START_FAILED' }
      throw "STOP: $code; session=$sessionName; no retry."
    }
    if ($result.TimedOut) {
      if (-not $result.Terminated) {
        throw "STOP: PSQL_TERMINATION_FAILED; session=$sessionName; child_cleanup=unconfirmed; no retry."
      }
      if ($boundedTimeout -lt $PerSessionTimeoutMilliseconds) {
        throw "STOP: PSQL_OVERALL_DEADLINE_EXCEEDED; session=$sessionName; child_terminated=true; no retry."
      }
      throw "STOP: PSQL_DEADLINE_EXCEEDED; session=$sessionName; child_terminated=true; no retry."
    }
    if (-not $result.Terminated) {
      throw "STOP: PSQL_TERMINATION_FAILED; session=$sessionName; child_cleanup=unconfirmed; no retry."
    }
    if (-not $result.OutputComplete) {
      throw "STOP: PSQL_OUTPUT_INCOMPLETE; session=$sessionName; no retry."
    }
    if ($null -eq $result.ExitCode -or $result.ExitCode -ne 0) {
      $code = if ($null -eq $result.ExitCode) { 'unknown' } else { [string]$result.ExitCode }
      throw "STOP: PSQL_EXIT_NONZERO; session=$sessionName; exit_code=$code; no retry."
    }
    if (-not [string]::IsNullOrEmpty($result.Stderr)) {
      throw "STOP: PSQL_STDERR_NONEMPTY; session=$sessionName; no retry."
    }
    if ($clock.ElapsedMilliseconds -gt $OverallTimeoutMilliseconds) {
      throw "STOP: PSQL_OVERALL_DEADLINE_EXCEEDED; session=$sessionName; child_terminated=true; no retry."
    }
    $results.Add([pscustomobject]@{ Session = $sessionName; Stdout = $result.Stdout; ExitCode = [int]$result.ExitCode })
  }
  return ,$results.ToArray()
}

Export-ModuleMember -Function Invoke-TqBoundedProcess, Invoke-TqBoundedPreflightSessions
