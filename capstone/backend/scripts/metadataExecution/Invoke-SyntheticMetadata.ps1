[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$FixturePath)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot 'MetadataExecution.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'validation.psm1') -Force
. (Join-Path $PSScriptRoot 'BoundedChild.ps1')
try {
  Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security') -ErrorAction Stop
  $config=[IO.File]::ReadAllText($FixturePath) | ConvertFrom-Json
  Assert-SyntheticMetadataTarget $config.database $config.address $config.port $config.sentinel
  $root=[IO.Path]::GetFullPath([IO.Path]::GetDirectoryName($FixturePath))
  $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
  if (-not $root.StartsWith($temp+'\',[StringComparison]::OrdinalIgnoreCase) -or
      [IO.Path]::GetFileName($root) -notmatch '^tq-metadata-ci-[a-f0-9]{16}$') { throw 'SYNTHETIC_STORAGE_REJECTED' }
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Assert-PreflightDirectory $root $sid
  foreach($file in @($FixturePath,$config.service,$config.passfile,$config.ca)) {
    [void](Assert-TqProtectedLocalFile $file 'synthetic fixture' $PSScriptRoot $sid)
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($file)) -ine $root) { throw 'SYNTHETIC_STORAGE_REJECTED' }
  }
  $service=ConvertFrom-TqPgServiceFileText ([IO.File]::ReadAllText($config.service))
  Assert-TqPgServiceSettings $service 'tq_synthetic_metadata' $config.database 'postgres' $config.port $config.ca
  [void](Assert-TqPgPassfileContentMatchesService ([IO.File]::ReadAllText($config.passfile)) $service)
  $pidLines=[IO.File]::ReadAllLines((Join-Path $root 'data/postmaster.pid'))
  $data=[IO.Path]::GetFullPath((Join-Path $root 'data')).TrimEnd('\')
  if ([IO.Path]::GetFullPath($pidLines[1].Replace('/','\')).TrimEnd('\') -ine $data -or
      [int]$pidLines[3] -ne $config.port -or $pidLines[5] -cne '127.0.0.1') { throw 'SYNTHETIC_CLUSTER_REJECTED' }
  $process=Get-Process -Id ([int]$pidLines[0]) -ErrorAction Stop
  if ($process.ProcessName -ine 'postgres' -or
      [IO.Path]::GetDirectoryName($process.Path) -ine [IO.Path]::GetDirectoryName($config.psql)) { throw 'SYNTHETIC_CLUSTER_REJECTED' }
  $identityPath=Join-Path $root 'identity.sql'
  $identity=@'
SELECT current_database() = :'database'
 AND current_user = 'postgres' AND session_user = 'postgres'
 AND host(inet_server_addr()) = '127.0.0.1' AND inet_server_port() = :'port'::int
 AND current_setting('server_version_num')::int BETWEEN 180000 AND 189999
 AND replace(lower(current_setting('data_directory')),chr(92),'/') = replace(lower(:'data'),chr(92),'/')
 AND (SELECT shobj_description(oid,'pg_database') FROM pg_catalog.pg_database WHERE datname=current_database()) = :'marker'
 AND (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid());
'@
  New-CreateNewFile $identityPath -ProtectAcl
  [IO.File]::WriteAllText($identityPath,$identity,[Text.UTF8Encoding]::new($false))
  $identityChild=Start-BoundedChild $config.psql @('-X','-w','-At','-v','ON_ERROR_STOP=1','-d','service=tq_synthetic_metadata','-v',("database="+$config.database),'-v',("port="+$config.port),'-v',("data="+$data),'-v',("marker=tq-disposable-ci:"+$config.sentinel),'-f',$identityPath) $root -EnvironmentOverrides @{ PGSERVICEFILE=$config.service; PGPASSFILE=$config.passfile; PGCONNECT_TIMEOUT='5' }
  $identityResult=Wait-BoundedChild $identityChild 10000
  if ($identityResult.TimedOut -or -not $identityResult.OutputComplete -or $identityResult.ExitCode -ne 0 -or $identityResult.Stdout.Trim() -cne 't') { throw 'SYNTHETIC_IDENTITY_REJECTED' }
  $sqlRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../testSupport/pr50MetadataSql'))
  $parameters=@{
    PsqlPath=$config.psql; WorkingDirectory=$root; ServiceFile=$config.service; PassFile=$config.passfile
    ServiceName='tq_synthetic_metadata'; Database=$config.database; Role='postgres'
    ServerAddress='127.0.0.1'; ServerPort=[int]$config.port; RuntimeRole='tq_ci_runtime'
    SqlFiles=@((Join-Path $sqlRoot 'owner-v2.sql'),(Join-Path $sqlRoot 'supplement-v3.sql'))
    SqlHashes=@('B2E6EF03A72843961FF66A3D977485512054C850F04419DAEF9C6429149780C1','BF8E2F282103454C4D8191616A8424D8356D4F450ED4BBB0613ADFE3F58677CD')
  }
  $result=MetadataExecution\Invoke-MetadataExecution @parameters
  if ($result.Stdout.Contains('CI_ONLY_PRIVATE_ROW_CANARY')) { throw 'SYNTHETIC_ROW_DISCLOSED' }
  $output=Join-Path $root 'metadata-output.txt'
  New-CreateNewFile $output -ProtectAcl
  [IO.File]::WriteAllText($output,$result.Stdout,[Text.UTF8Encoding]::new($false))
  [void](Assert-TqProtectedLocalFile $output 'synthetic output' $PSScriptRoot $sid)
  $count=1
  Write-Output 'PASS: combined pinned SQL; TLS; cluster identity; protected output; canary absent'
  $serviceBoundSqlRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'sql'))
  $serviceBoundParameters=$parameters.Clone()
  [void]$serviceBoundParameters.Remove('ServerAddress')
  $serviceBoundParameters['UseServiceBoundTarget']=$true
  $serviceBoundParameters['SqlFiles']=@(
    (Join-Path $serviceBoundSqlRoot 'owner-service-bound-v3.sql'),
    (Join-Path $serviceBoundSqlRoot 'supplement-service-bound-v4.sql'))
  $serviceBoundParameters['SqlHashes']=@(
    '2B83C9655784A2C27A36D4C2EC0FC0C341EB51F993CCFFB603B8A32762378809',
    '130031A58E4C9FAD697DCFB74C6A35D83CEA012C051A1949DFEE269642618C3B')
  $serviceBoundResult=MetadataExecution\Invoke-MetadataExecution @serviceBoundParameters
  if ($serviceBoundResult.Stdout.Contains('CI_ONLY_PRIVATE_ROW_CANARY')) { throw 'SYNTHETIC_ROW_DISCLOSED' }
  $serviceBoundOutput=Join-Path $root 'service-bound-metadata-output.txt'
  New-CreateNewFile $serviceBoundOutput -ProtectAcl
  [IO.File]::WriteAllText($serviceBoundOutput,$serviceBoundResult.Stdout,[Text.UTF8Encoding]::new($false))
  [void](Assert-TqProtectedLocalFile $serviceBoundOutput 'service-bound synthetic output' $PSScriptRoot $sid)
  $count++
  Write-Output 'PASS: service-bound target SQL over TLS on disposable PostgreSQL 18; no backend IP pin'
  function Expect([string]$Expected,[hashtable]$Changed,[hashtable]$Base) {
    if ($null -eq $Base) { $Base=$parameters }
    $copy=$Base.Clone()
    foreach($key in $Changed.Keys) { $copy[$key]=$Changed[$key] }
    try { [void](MetadataExecution\Invoke-MetadataExecution @copy); throw 'EXPECTED_REJECTION' }
    catch { if ($_.Exception.Message -cne $Expected) { throw "Expected $Expected; got $($_.Exception.Message)" } }
    $script:count++
    Write-Output "PASS: $Expected"
  }
  function Get-SyntheticFileSha256([string]$Path) {
    $stream=[IO.File]::OpenRead($Path)
    $algorithm=[Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose(); $algorithm.Dispose() }
  }
  Expect 'METADATA_SQL_HASH_MISMATCH' @{SqlHashes=@(('0'*64),$parameters.SqlHashes[1])}
  Expect 'METADATA_SQL_FAILED' @{Database='tq_wrong_database_test_ci'}
  Expect 'METADATA_SQL_FAILED' @{Role='tq_wrong_role'}
  $badService=Join-Path $root 'bad-tls.conf'
  New-CreateNewFile $badService -ProtectAcl
  [IO.File]::WriteAllText($badService,([IO.File]::ReadAllText($config.service).Replace('host=localhost','host=invalid.invalid')),[Text.UTF8Encoding]::new($false))
  Expect 'METADATA_SQL_FAILED' @{ServiceFile=$badService}
  Expect 'METADATA_SQL_FAILED' @{Database='tq_wrong_database_test_ci'} $serviceBoundParameters
  Expect 'METADATA_SQL_FAILED' @{Role='tq_wrong_role'} $serviceBoundParameters
  Expect 'METADATA_SQL_FAILED' @{ServerPort=([int]$config.port+1)} $serviceBoundParameters
  Expect 'METADATA_SQL_FAILED' @{ServiceFile=$badService} $serviceBoundParameters
  $first=Join-Path $root 'negative-first.sql'
  $second=Join-Path $root 'negative-second.sql'
  New-CreateNewFile $first -ProtectAcl
  New-CreateNewFile $second -ProtectAcl
  [IO.File]::WriteAllText($second,'',[Text.UTF8Encoding]::new($false))
  foreach($case in @(
    @('BEGIN READ ONLY; INSERT INTO public.tq_ci_canary VALUES (2,''must-not-write''); ROLLBACK;','METADATA_SQL_FAILED',10000),
    @('BEGIN READ ONLY; SELECT pg_sleep(5); ROLLBACK;','METADATA_TIMEOUT',200),
    @('BEGIN READ ONLY; SELECT 1; ROLLBACK;','METADATA_COMPLETION_MISSING',10000),
    @(('\echo postgresql://synthetic-only.invalid'+[Environment]::NewLine+'BEGIN READ ONLY; ROLLBACK;'),'METADATA_UNSAFE_OUTPUT',10000),
    @('BEGIN READ ONLY; SELECT repeat(''x'',1100000); ROLLBACK;','METADATA_OUTPUT_INCOMPLETE',10000)
  )) {
    [IO.File]::WriteAllText($first,$case[0],[Text.UTF8Encoding]::new($false))
    Expect $case[1] @{
      SqlFiles=@($first,$second)
      SqlHashes=@((Get-SyntheticFileSha256 $first),(Get-SyntheticFileSha256 $second))
      TimeoutMilliseconds=$case[2]
    }
  }
  Write-Output "METADATA_PG18_INTEGRATION=PASS; PASSED=$count; FAILED=0; SKIPPED=0"
} catch {
  # Never print native SQL/error streams or the config, which binds local credentials.
  $safe=$_.Exception.Message
  if ($safe -notmatch '^[A-Z][A-Z0-9_ :;=-]{0,150}$') { $safe='SYNTHETIC_INTERNAL_FAILURE' }
  Write-Output "METADATA_PG18_INTEGRATION=STOP; FAILURE=$safe"
  Write-Output "ERROR_LINE=$($_.InvocationInfo.ScriptLineNumber)"
  Write-Output ('ERROR_ID='+[regex]::Replace([string]$_.FullyQualifiedErrorId,'[^A-Za-z0-9_]','_'))
  if ($_.Exception.Data.Contains('SqlGate')) { Write-Output ('SQL_GATE='+[string]$_.Exception.Data['SqlGate']) }
  if ($_.Exception.Data.Contains('RollbackCount')) {
    Write-Output ('COMPLETION_MARKERS=ROLLBACK_'+[string]$_.Exception.Data['RollbackCount']+
      '_OWNER_'+[string]$_.Exception.Data['OwnerCompletionCount']+
      '_SUPPLEMENT_CATALOG_'+[string]$_.Exception.Data['SupplementCatalogCount']+
      '_SUPPLEMENT_'+[string]$_.Exception.Data['SupplementCompletionCount']+
      '_CHARS_'+[string]$_.Exception.Data['CapturedOutputLength'])
  }
  if ($_.Exception -is [Management.Automation.CommandNotFoundException]) {
    Write-Output ('ERROR_COMMAND='+[regex]::Replace([string]$_.Exception.CommandName,'[^A-Za-z0-9_]','_'))
  }
  exit 1
}
