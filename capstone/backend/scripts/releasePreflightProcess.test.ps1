$ErrorActionPreference = 'Stop'
$modulePath = Join-Path $PSScriptRoot 'releasePreflightProcess.psm1'
Import-Module $modulePath -Force

$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('tq-preflight-process-' + [guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($testRoot)
$fakePsql = Join-Path $testRoot 'fake psql child.ps1'
$firstSql = Join-Path $testRoot 'role audit.sql'
$secondSql = Join-Path $testRoot 'prerequisite.sql'
$callLog = Join-Path $testRoot 'calls.log'
$pidMarker = Join-Path $testRoot 'child.pid'
$powershellPath = Join-Path $PSHOME 'powershell.exe'
if (-not (Test-Path -LiteralPath $powershellPath -PathType Leaf)) {
  $powershellPath = Join-Path $PSHOME 'pwsh.exe'
}
if (-not (Test-Path -LiteralPath $powershellPath -PathType Leaf)) {
  throw 'TEST_SETUP: current PowerShell executable was not found.'
}

$passed = 0
function Assert-Test([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "ASSERTION_FAILED: $Message" }
  $script:passed++
}

try {
  [System.IO.File]::WriteAllText($firstSql, '-- synthetic role audit')
  [System.IO.File]::WriteAllText($secondSql, '-- synthetic prerequisite')
  $fakeSource = @'
param([string]$Mode, [string]$CallLog, [string]$PidMarker)
[System.IO.File]::AppendAllText($CallLog, "called:$Mode`n")
if ($Mode -eq 'stall') {
  [System.IO.File]::WriteAllText($PidMarker, [string]$PID)
  Start-Sleep -Seconds 20
}
if ($Mode -eq 'nonzero') {
  [Console]::Error.WriteLine('synthetic internal detail that must not escape')
  exit 23
}
if ($Mode -eq 'stderrzero') {
  [Console]::Error.WriteLine('synthetic warning that must fail closed')
  exit 0
}
if ($args -contains '-f' -and $args -contains 'role audit.sql') {
  [Console]::Out.WriteLine('SYNTHETIC_ROLE_AUDIT_OK')
} else {
  [Console]::Out.WriteLine('SYNTHETIC_ARGUMENTS_OK')
}
exit 0
'@
  [System.IO.File]::WriteAllText($fakePsql, $fakeSource, (New-Object System.Text.UTF8Encoding($false)))

  $successArguments = @('-ExecutionPolicy', 'Bypass', '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $fakePsql, '-Mode', 'success', '-CallLog', $callLog, '-PidMarker', $pidMarker)
  $success = Invoke-TqBoundedProcess -FilePath $powershellPath -Arguments $successArguments -TimeoutMilliseconds 5000
  Assert-Test ($success.Started -and $success.ExitCode -eq 0 -and $success.Terminated -and $success.OutputComplete) ("success process must complete, drain, and exit zero (started={0}; exit={1}; terminated={2}; outputComplete={3}; failure={4}; stdout={5}; stderr={6})" -f $success.Started, $success.ExitCode, $success.Terminated, $success.OutputComplete, $success.FailureCode, $success.Stdout, $success.Stderr)
  Assert-Test ($success.Stdout -match 'SYNTHETIC_ARGUMENTS_OK') 'arguments with spaces must arrive intact'

  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  $sessionSuccessArgs = @('-ExecutionPolicy', 'Bypass', '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $fakePsql, '-Mode', 'success', '-CallLog', $callLog, '-PidMarker', $pidMarker)
  $sessions = Invoke-TqBoundedPreflightSessions -PsqlPath $powershellPath -PsqlArguments $sessionSuccessArgs -SessionFiles @($firstSql, $secondSql) -PerSessionTimeoutMilliseconds 5000 -OverallTimeoutMilliseconds 10000
  Assert-Test ($sessions.Count -eq 2) 'both sessions should run after a successful role audit'
  Assert-Test ((Get-Content -LiteralPath $callLog).Count -eq 2) 'both successful native invocations should be recorded'

  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  $nonzeroArgs = @('-ExecutionPolicy', 'Bypass', '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $fakePsql, '-Mode', 'nonzero', '-CallLog', $callLog, '-PidMarker', $pidMarker)
  $nonzero = Invoke-TqBoundedProcess -FilePath $powershellPath -Arguments $nonzeroArgs -TimeoutMilliseconds 5000
  Assert-Test ($nonzero.ExitCode -eq 23 -and $nonzero.Terminated) 'nonzero process exit must be observed'
  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  $nonzeroError = $null
  try {
    Invoke-TqBoundedPreflightSessions -PsqlPath $powershellPath -PsqlArguments $nonzeroArgs -SessionFiles @($firstSql, $secondSql) -PerSessionTimeoutMilliseconds 5000 -OverallTimeoutMilliseconds 10000 | Out-Null
  } catch { $nonzeroError = $_.Exception.Message }
  Assert-Test ($nonzeroError -match 'PSQL_EXIT_NONZERO' -and $nonzeroError -notmatch 'synthetic internal detail|fake psql child') 'nonzero diagnostics must be sanitized'
  Assert-Test ((Get-Content -LiteralPath $callLog).Count -eq 1) 'failed role audit must suppress the second session'

  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  $stderrArgs = @('-ExecutionPolicy', 'Bypass', '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $fakePsql, '-Mode', 'stderrzero', '-CallLog', $callLog, '-PidMarker', $pidMarker)
  $stderrError = $null
  try {
    Invoke-TqBoundedPreflightSessions -PsqlPath $powershellPath -PsqlArguments $stderrArgs -SessionFiles @($firstSql, $secondSql) -PerSessionTimeoutMilliseconds 5000 -OverallTimeoutMilliseconds 10000 | Out-Null
  } catch { $stderrError = $_.Exception.Message }
  Assert-Test ($stderrError -match 'PSQL_STDERR_NONEMPTY' -and $stderrError -notmatch 'synthetic warning|fake psql child') 'unexpected stderr must fail with a sanitized diagnostic'
  Assert-Test ((Get-Content -LiteralPath $callLog).Count -eq 1) 'stderr failure must suppress the second session'

  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $pidMarker -Force -ErrorAction SilentlyContinue
  $stallArgs = @('-ExecutionPolicy', 'Bypass', '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $fakePsql, '-Mode', 'stall', '-CallLog', $callLog, '-PidMarker', $pidMarker)
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  $stall = Invoke-TqBoundedProcess -FilePath $powershellPath -Arguments $stallArgs -TimeoutMilliseconds 2000
  $timer.Stop()
  Assert-Test ($stall.TimedOut -and $stall.Terminated -and $stall.ExitCode -ne 0) 'stalled connection simulation must be terminated within its deadline'
  Assert-Test ($timer.ElapsedMilliseconds -lt 10000) 'stalled child must not exceed the bounded cleanup interval'
  Assert-Test ([string]::IsNullOrEmpty($stall.Stdout) -and [string]::IsNullOrEmpty($stall.Stderr)) 'timed-out child output must not escape'
  $timedPid = [int](Get-Content -LiteralPath $pidMarker -Raw)
  $lingering = Get-Process -Id $timedPid -ErrorAction SilentlyContinue
  Assert-Test ($null -eq $lingering) 'timed-out native process must be gone before return'

  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  $timeoutError = $null
  try {
    Invoke-TqBoundedPreflightSessions -PsqlPath $powershellPath -PsqlArguments $stallArgs -SessionFiles @($firstSql, $secondSql) -PerSessionTimeoutMilliseconds 2000 -OverallTimeoutMilliseconds 10000 | Out-Null
  } catch { $timeoutError = $_.Exception.Message }
  Assert-Test ($timeoutError -match 'PSQL_DEADLINE_EXCEEDED' -and $timeoutError -notmatch [regex]::Escape($testRoot)) 'timeout diagnostic must be actionable and omit local paths'
  Assert-Test ((Get-Content -LiteralPath $callLog).Count -eq 1) 'timed-out role audit must suppress the second session'

  Remove-Item -LiteralPath $callLog -Force -ErrorAction SilentlyContinue
  $overallTimer = [System.Diagnostics.Stopwatch]::StartNew()
  $overallError = $null
  try {
    Invoke-TqBoundedPreflightSessions -PsqlPath $powershellPath -PsqlArguments $stallArgs -SessionFiles @($firstSql, $secondSql) -PerSessionTimeoutMilliseconds 5000 -OverallTimeoutMilliseconds 2000 | Out-Null
  } catch { $overallError = $_.Exception.Message }
  $overallTimer.Stop()
  Assert-Test ($overallError -match 'PSQL_OVERALL_DEADLINE_EXCEEDED') 'overall session deadline must be enforced'
  Assert-Test ($overallTimer.ElapsedMilliseconds -lt 10000) 'overall deadline cleanup must remain bounded'
  Assert-Test ((Get-Content -LiteralPath $callLog).Count -eq 1) 'overall timeout must not start a later session'

  Write-Output ("PASS: {0} bounded preflight process assertions under PowerShell {1}." -f $passed, $PSVersionTable.PSVersion)
}
finally {
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}
