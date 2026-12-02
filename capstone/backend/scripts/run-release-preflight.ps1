[CmdletBinding()]
param(
  [ValidateSet('PreMigration026', 'PostMigration026')]
  [string]$Stage = 'PreMigration026',

  [Parameter(Mandatory = $true)]
  [ValidateSet('tq_release_preflight')]
  [string]$ServiceName,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$ExpectedDatabase,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$ExpectedServerAddress,

  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 65535)]
  [int]$ExpectedServerPort,

  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 65535)]
  [int]$ExpectedTunnelPort,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$PassfilePath,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$ServiceFilePath,

  [Parameter(Mandatory = $true)]
  [ValidateNotNullOrEmpty()]
  [string]$VerifiedCaPath,

  [string]$PsqlPath = (Join-Path $env:ProgramFiles 'PostgreSQL\18\bin\psql.exe'),

  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[0-9a-fA-F]{40}$')]
  [string]$ExpectedSourceCommit
)

$ErrorActionPreference = 'Stop'
$expectedRole = 'tq_release_preflight_reader'
$connectionValidationModule = Join-Path $PSScriptRoot 'releasePreflightConnection.validation.psm1'
if (-not (Test-Path -LiteralPath $connectionValidationModule -PathType Leaf)) {
  throw 'STOP: reviewed preflight connection validator is missing.'
}
Import-Module $connectionValidationModule -Force
$processModule = Join-Path $PSScriptRoot 'releasePreflightProcess.psm1'
if (-not (Test-Path -LiteralPath $processModule -PathType Leaf)) {
  throw 'STOP: reviewed bounded preflight process module is missing.'
}
Import-Module $processModule -Force
Assert-TqNoAmbientPgOverrides
$backendRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$repositoryRoot = (& git -C $backendRoot rev-parse --show-toplevel 2>$null).Trim()
if ($LASTEXITCODE -ne 0 -or -not $repositoryRoot) {
  throw 'STOP: this utility must run from a Git checkout of the reviewed release source.'
}
$repositoryRoot = [System.IO.Path]::GetFullPath($repositoryRoot).TrimEnd('\')

function Assert-OutsideRepository([string]$PathValue, [string]$Label) {
  $resolved = (Resolve-Path -LiteralPath $PathValue).Path
  $full = [System.IO.Path]::GetFullPath($resolved).TrimEnd('\')
  if ($full.Equals($repositoryRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
      $full.StartsWith($repositoryRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "STOP: $Label must remain outside the repository."
  }
  return $full
}

if (-not (Test-Path -LiteralPath $PsqlPath -PathType Leaf)) { throw 'STOP: PostgreSQL 18 psql.exe was not found.' }
$passfile = Assert-OutsideRepository $PassfilePath 'PGPASSFILE'
$serviceFile = Assert-OutsideRepository $ServiceFilePath 'PGSERVICEFILE'
try { [void][System.Net.IPAddress]::Parse($ExpectedServerAddress) } catch { throw 'STOP: expected server address must be a literal IPv4 or IPv6 address.' }

$sourceHead = (& git -C $repositoryRoot rev-parse HEAD 2>$null).Trim()
if ($LASTEXITCODE -ne 0 -or $sourceHead -ne $ExpectedSourceCommit) {
  throw 'STOP: release source HEAD does not match the approved commit.'
}
$reviewedInputs = @(
  'capstone/backend/scripts/run-release-preflight.ps1',
  'capstone/backend/scripts/releasePreflightConnection.validation.psm1',
  'capstone/backend/scripts/releasePreflightProcess.psm1',
  'capstone/backend/scripts/release-preflight-role-audit.sql',
  'capstone/backend/scripts/release-migration-026-prerequisite-preflight.sql',
  'capstone/backend/scripts/release-migration-preflight.sql',
  'capstone/backend/migrations'
)
$sourceStatus = @(& git -C $repositoryRoot status --porcelain --untracked-files=all -- $reviewedInputs 2>$null)
if ($LASTEXITCODE -ne 0 -or $sourceStatus.Count -gt 0) {
  throw 'STOP: reviewed preflight files or migrations are modified/untracked; use a clean reviewed release commit.'
}

$connectionFiles = Assert-TqPreflightConnectionFiles -ServiceFilePath $ServiceFilePath -PassfilePath $PassfilePath `
  -VerifiedCaPath $VerifiedCaPath -RepositoryRoot $repositoryRoot -ExpectedDatabase $ExpectedDatabase `
  -ExpectedRole $expectedRole -ExpectedServiceName $ServiceName -ExpectedTunnelPort $ExpectedTunnelPort
$serviceFile = $connectionFiles.ServiceFilePath
$passfile = $connectionFiles.PassfilePath

$previousServiceFile = $env:PGSERVICEFILE
$previousPassfile = $env:PGPASSFILE
$previousPgOptions = $env:PGOPTIONS
try {
  $env:PGSERVICEFILE = $serviceFile
  $env:PGPASSFILE = $passfile
  $env:PGOPTIONS = '-c default_transaction_read_only=on -c statement_timeout=10000 -c lock_timeout=2000'

  function Invoke-ReviewedPsqlFiles([string[]]$FileNames) {
    $files = @($FileNames | ForEach-Object {
      $path = Join-Path $PSScriptRoot $_
      if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "STOP: reviewed SQL file is missing: $_" }
      (Resolve-Path -LiteralPath $path).Path
    })
    $arguments = @(
      '--dbname', "service=$ServiceName connect_timeout=10", '-X', '-q', '-P', 'pager=off', '-w',
      '-v', 'ON_ERROR_STOP=1',
      '-v', "expected_database=$ExpectedDatabase",
      '-v', "expected_role=$expectedRole",
      '-v', "expected_server_address=$ExpectedServerAddress",
      '-v', "expected_server_port=$ExpectedServerPort"
    )
    $environment = @{
      PGSERVICEFILE = $serviceFile
      PGPASSFILE = $passfile
      PGOPTIONS = $env:PGOPTIONS
    }
    $results = Invoke-TqBoundedPreflightSessions -PsqlPath $PsqlPath -PsqlArguments $arguments `
      -SessionFiles $files -EnvironmentOverrides $environment `
      -PerSessionTimeoutMilliseconds 60000 -OverallTimeoutMilliseconds 120000
    foreach ($result in $results) {
      if (-not [string]::IsNullOrEmpty($result.Stdout)) { Write-Output $result.Stdout.TrimEnd() }
    }
  }

  Write-Output "Reviewed release source: $sourceHead"
  Write-Output 'Verified reviewed SQL and migration inputs are tracked and clean.'
  $sessionFiles = @('release-preflight-role-audit.sql')
  Write-Output 'Starting bounded read-only preflight sequence; role audit runs first.'
  if ($Stage -eq 'PreMigration026') {
    $sessionFiles += 'release-migration-026-prerequisite-preflight.sql'
  } else {
    $sessionFiles += 'release-migration-preflight.sql'
  }
  Invoke-ReviewedPsqlFiles $sessionFiles
  Write-Output 'PASS: both read-only preflight scripts completed successfully.'
}
finally {
  if ($null -eq $previousServiceFile) { Remove-Item Env:PGSERVICEFILE -ErrorAction SilentlyContinue } else { $env:PGSERVICEFILE = $previousServiceFile }
  if ($null -eq $previousPassfile) { Remove-Item Env:PGPASSFILE -ErrorAction SilentlyContinue } else { $env:PGPASSFILE = $previousPassfile }
  if ($null -eq $previousPgOptions) { Remove-Item Env:PGOPTIONS -ErrorAction SilentlyContinue } else { $env:PGOPTIONS = $previousPgOptions }
}
