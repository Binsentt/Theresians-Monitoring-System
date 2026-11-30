Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'BoundedChild.ps1')

function Assert-MetadataResult {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory=$true)]$Result,
    [switch]$UseServiceBoundTarget
  )
  if ($Result.TimedOut) { throw 'METADATA_TIMEOUT' }
  if (-not $Result.Started -or -not $Result.Terminated) { throw 'METADATA_PROCESS_FAILED' }
  if (-not $Result.OutputComplete) { throw 'METADATA_OUTPUT_INCOMPLETE' }
  if ($Result.ExitCode -ne 0) { throw 'METADATA_SQL_FAILED' }
  # Never publish diagnostic streams, control sequences, credential URLs or verifiers.
  # Catalog evidence is retained only in a verified protected directory by the caller.
  if ($Result.Stderr.Trim().Length -ne 0 -or
      $Result.Stdout -match '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|postgres(?:ql)?://|SCRAM-SHA-256\$|-----BEGIN .*PRIVATE KEY|(?i:password)\s*=') {
    throw 'METADATA_UNSAFE_OUTPUT'
  }
  if (@([regex]::Matches($Result.Stdout, '(?m)^ROLLBACK\r?$')).Count -ne 3 -or
      @([regex]::Matches($Result.Stdout, '(?m)^PASS: pre-026 metadata prerequisites verified; no migration or application data query was executed\.\r?$')).Count -ne 1 -or
      @([regex]::Matches($Result.Stdout, '(?m)^PR50_SUPPLEMENT=CATALOG_PASSED_RUNTIME_REVIEW_REQUIRED\r?$')).Count -ne 1 -or
      @([regex]::Matches($Result.Stdout, '(?m)^PR50_SUPPLEMENT_V3=CATALOG_COLLECTED_REVIEW_REQUIRED\r?$')).Count -ne 1) {
    throw 'METADATA_COMPLETION_MISSING'
  }
  if ($UseServiceBoundTarget) {
    $markers = @(
      'SERVICE_BOUND_TARGET_IDENTITY=PASS',
      'SERVICE_BOUND_SUPPLEMENT_IDENTITY=PASS',
      'SERVICE_BOUND_SUPPLEMENT_V2_IDENTITY=PASS'
    )
    $lastPosition = -1
    foreach ($marker in $markers) {
      if (@([regex]::Matches($Result.Stdout, '(?m)^' + [regex]::Escape($marker) + '\r?$')).Count -ne 1) {
        throw 'METADATA_TARGET_BINDING_INCOMPLETE'
      }
      $position = $Result.Stdout.IndexOf($marker,[StringComparison]::Ordinal)
      if ($position -le $lastPosition) { throw 'METADATA_TARGET_BINDING_INCOMPLETE' }
      $lastPosition = $position
    }
  }
}
function Assert-SyntheticMetadataTarget([string]$Database,[string]$Address,[int]$Port,[string]$Sentinel) {
  if ($env:CI -cne 'true' -or $env:GITHUB_ACTIONS -cne 'true' -or
      $Database -cne 'tq_pre026_limited_test_ci' -or $Address -cne '127.0.0.1' -or
      $Port -lt 1024 -or $Port -gt 65535 -or $Port -eq 55432 -or
      $Sentinel -cnotmatch '^[a-f0-9]{48}$') { throw 'SYNTHETIC_TARGET_REJECTED' }
}
function New-MetadataPsqlArguments {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory=$true)][string]$ServiceName,
    [Parameter(Mandatory=$true)][string]$Database,
    [Parameter(Mandatory=$true)][string]$Role,
    [string]$ServerAddress,
    [Parameter(Mandatory=$true)][int]$ServerPort,
    [Parameter(Mandatory=$true)][string]$RuntimeRole,
    [Parameter(Mandatory=$true)][string[]]$SqlFiles,
    [switch]$UseServiceBoundTarget
  )
  if ($SqlFiles.Count -ne 2) { throw 'METADATA_INPUT_INVALID' }
  foreach ($value in @($ServiceName,$Database,$Role,$RuntimeRole)) {
    if ($value -cnotmatch '^[a-z][a-z0-9_]{0,62}$') { throw 'METADATA_INPUT_INVALID' }
  }
  if ($ServerPort -lt 1 -or $ServerPort -gt 65535) { throw 'METADATA_INPUT_INVALID' }
  if ($UseServiceBoundTarget) {
    if (-not [string]::IsNullOrEmpty($ServerAddress)) { throw 'METADATA_INPUT_INVALID' }
  } else {
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($ServerAddress,[ref]$ip)) { throw 'METADATA_INPUT_INVALID' }
  }
  $arguments=@('--no-psqlrc','--no-password','--set=ON_ERROR_STOP=1','--pset=pager=off',
    "--dbname=service=$ServiceName","--set=expected_database=$Database","--set=expected_role=$Role")
  if (-not $UseServiceBoundTarget) { $arguments += "--set=expected_server_address=$ServerAddress" }
  $arguments += "--set=expected_server_port=$ServerPort"
  $arguments += "--set=expected_runtime_role=$RuntimeRole"
  $arguments += "--file=$($SqlFiles[0])"
  $arguments += "--file=$($SqlFiles[1])"
  return ,$arguments
}
function Invoke-MetadataExecution {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory=$true)][string]$PsqlPath,
    [Parameter(Mandatory=$true)][string]$WorkingDirectory,
    [Parameter(Mandatory=$true)][string]$ServiceFile,
    [Parameter(Mandatory=$true)][string]$PassFile,
    [Parameter(Mandatory=$true)][string]$ServiceName,
    [Parameter(Mandatory=$true)][string]$Database,
    [Parameter(Mandatory=$true)][string]$Role,
    [string]$ServerAddress,
    [Parameter(Mandatory=$true)][int]$ServerPort,
    [Parameter(Mandatory=$true)][string]$RuntimeRole,
    [Parameter(Mandatory=$true)][string[]]$SqlFiles,
    [Parameter(Mandatory=$true)][string[]]$SqlHashes,
    [switch]$UseServiceBoundTarget,
    [ValidateRange(100,120000)][int]$TimeoutMilliseconds=120000
  )
  if ($SqlFiles.Count -ne 2 -or $SqlHashes.Count -ne 2) { throw 'METADATA_SQL_HASH_MISMATCH' }
  $arguments = New-MetadataPsqlArguments -ServiceName $ServiceName -Database $Database -Role $Role `
    -ServerAddress $ServerAddress -ServerPort $ServerPort -RuntimeRole $RuntimeRole `
    -SqlFiles $SqlFiles -UseServiceBoundTarget:$UseServiceBoundTarget
  for($i=0;$i -lt 2;$i++) {
    if ($SqlHashes[$i] -notmatch '^[A-Fa-f0-9]{64}$' -or -not [IO.File]::Exists($SqlFiles[$i])) {
      throw 'METADATA_SQL_HASH_MISMATCH'
    }
    $stream=[IO.File]::OpenRead($SqlFiles[$i])
    $algorithm=[Security.Cryptography.SHA256]::Create()
    try { $actual=[BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose(); $algorithm.Dispose() }
    if ($actual -ine $SqlHashes[$i]) {
      throw 'METADATA_SQL_HASH_MISMATCH'
    }
  }
  $child=Start-BoundedChild -FilePath $PsqlPath -Arguments $arguments -WorkingDirectory $WorkingDirectory -MaxOutputChars 1048576 -EnvironmentOverrides @{
    PGSERVICEFILE=$ServiceFile; PGPASSFILE=$PassFile; PGCONNECT_TIMEOUT='10'; PGCLIENTENCODING='UTF8'
    PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=10000 -c lock_timeout=2000'
  }
  $result=Wait-BoundedChild -Child $child -TimeoutMilliseconds $TimeoutMilliseconds
  try { Assert-MetadataResult -Result $result -UseServiceBoundTarget:$UseServiceBoundTarget }
  catch {
    $_.Exception.Data['PsqlStarted']=[bool]$result.Started
    $_.Exception.Data['PsqlExitCode']=$result.ExitCode
    $_.Exception.Data['RollbackCount']=@([regex]::Matches([string]$result.Stdout,'(?m)^ROLLBACK\r?$')).Count
    $_.Exception.Data['OwnerCompletionCount']=@([regex]::Matches([string]$result.Stdout,'(?m)^PASS: pre-026 metadata prerequisites verified; no migration or application data query was executed\.\r?$')).Count
    $_.Exception.Data['SupplementCatalogCount']=@([regex]::Matches([string]$result.Stdout,'(?m)^PR50_SUPPLEMENT=CATALOG_PASSED_RUNTIME_REVIEW_REQUIRED\r?$')).Count
    $_.Exception.Data['SupplementCompletionCount']=@([regex]::Matches([string]$result.Stdout,'(?m)^PR50_SUPPLEMENT_V3=CATALOG_COLLECTED_REVIEW_REQUIRED\r?$')).Count
    $_.Exception.Data['CapturedOutputLength']=([string]$result.Stdout).Length
    $evidence=[string]$result.Stdout+"`n"+[string]$result.Stderr
    $gate='UNCLASSIFIED'
    foreach($binding in @(
      @('migration checksum mismatch','LEDGER_CHECKSUM'),
      @('migration ledger structure mismatch','LEDGER_STRUCTURE'),
      @('schema_migrations is missing','LEDGER_STRUCTURE'),
      @('target identity mismatch','IDENTITY'),
      @('target identity or read-only limits do not match','IDENTITY'),
      @('partial or incompatible migration 026 objects','PARTIAL_MIGRATION_OBJECTS'),
      @('receipt objects are present or partial','PARTIAL_MIGRATION_OBJECTS'),
      @('PR50_CATALOG_CONTRACT=STOP','CATALOG_CONTRACT'),
      @('PR50_SUPPLEMENT_IDENTITY=STOP','SUPPLEMENT_IDENTITY'),
      @('PR50_SUPPLEMENT_V3_IDENTITY=STOP','SUPPLEMENT_IDENTITY'),
      @('cannot execute INSERT in a read-only transaction','READ_ONLY_WRITE_REJECTION')
    )) {
      if ($evidence.IndexOf($binding[0],[StringComparison]::OrdinalIgnoreCase) -ge 0) { $gate=$binding[1]; break }
    }
    $_.Exception.Data['SqlGate']=$gate
    throw
  }
  return $result
}
Export-ModuleMember -Function Invoke-MetadataExecution,Assert-MetadataResult,Assert-SyntheticMetadataTarget,New-MetadataPsqlArguments
