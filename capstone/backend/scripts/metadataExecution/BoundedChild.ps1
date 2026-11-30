if (-not ('TqAdminIdentityRunner.BoundedChild' -as [type])) {
  $boundedChildSource = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace TqAdminIdentityRunner {
  public sealed class ProcessResult {
    public bool Started { get; set; }
    public int ProcessId { get; set; }
    public int? ExitCode { get; set; }
    public bool TimedOut { get; set; }
    public bool Terminated { get; set; }
    public bool OutputComplete { get; set; }
    public string Stdout { get; set; }
    public string Stderr { get; set; }
    public string Failure { get; set; }
    public int? ErrorHResult { get; set; }
  }

  public sealed class BoundedChild : IDisposable {
    private readonly Process process;
    private readonly StringBuilder stdout = new StringBuilder();
    private readonly StringBuilder stderr = new StringBuilder();
    private readonly object stdoutLock = new object();
    private readonly object stderrLock = new object();
    private readonly ManualResetEvent stdoutClosed = new ManualResetEvent(false);
    private readonly ManualResetEvent stderrClosed = new ManualResetEvent(false);
    private readonly int maxOutputChars;
    private bool redirectInput;
    private bool stdoutTruncated;
    private bool stderrTruncated;
    private bool started;
    private int processId;
    private string failure;
    private int? errorHResult;

    private BoundedChild(int maxChars) {
      maxOutputChars = maxChars;
      process = new Process();
    }

    public bool Started { get { return started; } }
    public int ProcessId { get { return processId; } }
    public string Failure { get { return failure; } }
    public int? ErrorHResult { get { return errorHResult; } }
    public bool HasExited { get { try { return !started || process.HasExited; } catch { return false; } } }
    public string GetStdoutSnapshot() { lock (stdoutLock) return stdout.ToString(); }
    public bool SendInputLine(string value) {
      if (!started || !redirectInput) return false;
      try { process.StandardInput.WriteLine(value); process.StandardInput.Flush(); return true; }
      catch { return false; }
    }
    public bool CloseInput() {
      if (!started || !redirectInput) return false;
      try { process.StandardInput.Close(); redirectInput = false; return true; }
      catch { return false; }
    }
    public bool WaitForExit(int timeoutMs) {
      if (!started) return true;
      try { return process.WaitForExit(timeoutMs); } catch { return false; }
    }

    public static BoundedChild Start(string fileName, string arguments, string workingDirectory,
                                     int maxOutputChars, bool clearPostgresEnvironment, IDictionary overrides, bool redirectInput) {
      BoundedChild child = new BoundedChild(maxOutputChars);
      child.redirectInput = redirectInput;
      try {
        ProcessStartInfo info = new ProcessStartInfo();
        info.FileName = fileName;
        info.Arguments = arguments;
        info.WorkingDirectory = workingDirectory;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.RedirectStandardInput = redirectInput;
        info.StandardOutputEncoding = new UTF8Encoding(false);
        info.StandardErrorEncoding = new UTF8Encoding(false);
        if (clearPostgresEnvironment) {
          List<string> remove = new List<string>();
          foreach (string key in info.EnvironmentVariables.Keys) {
            if (Regex.IsMatch(key, "^(PG|DATABASE_URL$|DB_SSL$)", RegexOptions.IgnoreCase)) remove.Add(key);
          }
          foreach (string key in remove) info.EnvironmentVariables.Remove(key);
        }
        if (overrides != null) {
          foreach (DictionaryEntry entry in overrides) {
            string key = Convert.ToString(entry.Key);
            if (entry.Value == null) info.EnvironmentVariables.Remove(key);
            else info.EnvironmentVariables[key] = Convert.ToString(entry.Value);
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
        if (!child.started) { child.failure = "process_start_failed"; return child; }
        child.processId = child.process.Id;
        child.process.BeginOutputReadLine();
        child.process.BeginErrorReadLine();
      } catch (Exception ex) {
        child.failure = "process_start_failed";
        child.errorHResult = ex.HResult;
        if (child.started) {
          try { child.process.Kill(); } catch { }
          try { child.process.WaitForExit(5000); } catch { }
        }
      }
      return child;
    }

    public ProcessResult Wait(int timeoutMs, int terminationWaitMs, int outputDrainWaitMs) {
      ProcessResult result = new ProcessResult();
      result.Started = started;
      result.ProcessId = processId;
      result.Failure = failure;
      result.ErrorHResult = errorHResult;
      result.Terminated = !started;
      if (!started) { result.OutputComplete = false; result.Stdout = ""; result.Stderr = ""; return result; }
      try {
        if (!process.WaitForExit(timeoutMs)) {
          result.TimedOut = true;
          try { process.Kill(); } catch { }
          result.Terminated = process.WaitForExit(terminationWaitMs);
        } else result.Terminated = true;
        if (result.Terminated) {
          bool stdoutDone = stdoutClosed.WaitOne(outputDrainWaitMs);
          bool stderrDone = stderrClosed.WaitOne(outputDrainWaitMs);
          bool streamsClosed = stdoutDone && stderrDone;
          result.ExitCode = process.ExitCode;
          result.OutputComplete = streamsClosed && !stdoutTruncated && !stderrTruncated;
        } else result.OutputComplete = false;
      } catch (Exception ex) {
        result.Failure = "process_wait_failed";
        result.ErrorHResult = ex.HResult;
        result.Terminated = false;
        result.OutputComplete = false;
      }
      lock (stdoutLock) result.Stdout = result.OutputComplete ? stdout.ToString() : "";
      lock (stderrLock) result.Stderr = result.OutputComplete ? stderr.ToString() : "";
      return result;
    }

    public void Dispose() {
      try { process.Dispose(); } catch { }
      try { stdoutClosed.Dispose(); } catch { }
      try { stderrClosed.Dispose(); } catch { }
    }
  }
}
'@
  Add-Type -TypeDefinition $boundedChildSource -Language CSharp -ErrorAction Stop
}

function ConvertTo-WindowsArgument {
  param([AllowEmptyString()][string]$Value)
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

function New-ArgumentString {
  param([string[]]$Arguments)
  return [string]::Join(' ', @($Arguments | ForEach-Object { ConvertTo-WindowsArgument -Value $_ }))
}

function Test-LoopbackPortAvailable {
  param([Parameter(Mandatory = $true)][ValidateRange(1, 65535)][int]$Port)
  $listener = $null
  try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    $listener.Start(1)
    return $true
  } catch {
    return $false
  } finally {
    if ($null -ne $listener) { try { $listener.Stop() } catch {} }
  }
}
function Start-BoundedChild {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [Parameter(Mandatory = $true)][string]$WorkingDirectory,
    [hashtable]$EnvironmentOverrides = @{},
    [switch]$RedirectStandardInput,
    [ValidateRange(1024, 1048576)][int]$MaxOutputChars = 16384
  )
  $argumentString = New-ArgumentString -Arguments $Arguments
  return [TqAdminIdentityRunner.BoundedChild]::Start($FilePath, $argumentString, $WorkingDirectory, $MaxOutputChars, $true, $EnvironmentOverrides, [bool]$RedirectStandardInput)
}

function Wait-BoundedChild {
  param([Parameter(Mandatory = $true)][TqAdminIdentityRunner.BoundedChild]$Child, [ValidateRange(100, 120000)][int]$TimeoutMilliseconds)
  try { return $Child.Wait($TimeoutMilliseconds, 5000, 2000) }
  finally { $Child.Dispose() }
}

function Protect-LocalFileAcl {
  param([Parameter(Mandatory = $true)][string]$PathValue)
  $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $adminsSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
  $acl = Get-Acl -LiteralPath $PathValue -ErrorAction Stop
  $acl.SetAccessRuleProtection($true, $false)
  $existing = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  foreach ($rule in $existing) { [void]$acl.RemoveAccessRuleSpecific($rule) }
  $acl.SetOwner($currentUserSid)
  foreach ($sid in @($currentUserSid, $systemSid, $adminsSid)) {
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)
    [void]$acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $PathValue -AclObject $acl -ErrorAction Stop
  $readback = Get-Acl -LiteralPath $PathValue -ErrorAction Stop
  $rules = @($readback.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
    [pscustomobject]@{ Sid = $_.IdentityReference.Value; AccessControlType = [string]$_.AccessControlType; IsInherited = [bool]$_.IsInherited; Rights = [int]$_.FileSystemRights }
  })
  $record = [pscustomobject]@{ OwnerSid = $readback.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; Rules = $rules; AreAccessRulesProtected = [bool]$readback.AreAccessRulesProtected }
  Assert-TqRestrictedAclRecord -Record $record -CurrentUserSid $currentUserSid.Value -Label 'attempt evidence file'
}

function New-CreateNewFile {
  param([Parameter(Mandatory = $true)][string]$PathValue, [switch]$ProtectAcl)
  $stream = [System.IO.File]::Open($PathValue, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  $stream.Dispose()
  if ($ProtectAcl) { Protect-LocalFileAcl -PathValue $PathValue }
}

function Write-JournalEvent {
  param([Parameter(Mandatory = $true)][System.IO.StreamWriter]$Writer, [Parameter(Mandatory = $true)][string]$Event, [hashtable]$Data = @{})
  $record = [ordered]@{ timeUtc = [DateTime]::UtcNow.ToString('o'); event = $Event }
  foreach ($key in $Data.Keys) { $record[$key] = $Data[$key] }
  $Writer.WriteLine((ConvertTo-Json -InputObject $record -Compress -Depth 5))
  $Writer.Flush()
  $Writer.BaseStream.Flush($true)
}

function Assert-PreflightDirectory {
  param([string]$PathValue, [string]$CurrentUserSid)
  $fullPath = [System.IO.Path]::GetFullPath($PathValue)
  if (-not (Test-Path -LiteralPath $fullPath -PathType Container)) { throw 'STOP: protected preflight directory is missing.' }
  $root = [System.IO.Path]::GetPathRoot($fullPath)
  $cursor = $root
  foreach ($component in $fullPath.Substring($root.Length).Split('\')) {
    if (-not $component) { continue }
    $cursor = Join-Path $cursor $component
    $item = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'STOP: protected preflight directory path contains a reparse point.' }
  }
  $acl = Get-Acl -LiteralPath $fullPath -ErrorAction Stop
  $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
    [pscustomobject]@{ Sid = $_.IdentityReference.Value; AccessControlType = [string]$_.AccessControlType; IsInherited = [bool]$_.IsInherited; Rights = [int]$_.FileSystemRights }
  })
  if (-not $acl.AreAccessRulesProtected) { throw 'STOP: protected preflight directory ACL inherits permissions.' }
  $record = [pscustomobject]@{ OwnerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; Rules = $rules; AreAccessRulesProtected = [bool]$acl.AreAccessRulesProtected }
  Assert-TqRestrictedAclRecord -Record $record -CurrentUserSid $CurrentUserSid -Label 'preflight directory'
}
