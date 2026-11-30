$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$runnerPath = Join-Path $PSScriptRoot 'Invoke-ProductionMetadata.ps1'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($runnerPath, [ref]$tokens, [ref]$errors)
if ($errors.Count -ne 0) { throw 'RUNNER_PARSE_FAILED' }
$functionAst = $ast.Find({
  param($node)
  $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -ceq 'Assert-ServiceBoundTargetEvidence'
}, $true)
if (-not $functionAst) { throw 'SERVICE_BOUND_TARGET_GATE_MISSING' }
Invoke-Expression $functionAst.Extent.Text

$passed = 0
function Assert([bool]$condition) {
  if (-not $condition) { throw 'ASSERTION_FAILED' }
}
function Check([string]$name, [scriptblock]$action) {
  & $action
  $script:passed++
  Write-Output "PASS: $name"
}

$valid = [pscustomobject][ordered]@{
  schemaVersion = 1
  projectId = 'dd2c27df-22e4-4ee0-82dc-a1c510b07d0c'
  environmentId = 'f451f63b-55ed-46f5-abe3-53a439ac1fec'
  serviceId = '14626d99-748f-455c-ab2c-e5a66c00329a'
  deploymentId = '49d9afe7-65a3-4b82-bfa3-2cf36a2fcb6d'
  proxyId = '79a24026-8211-446d-8731-6265f32f317d'
  domain = 'ballast.proxy.rlwy.net'
  endpoint = 'ballast.proxy.rlwy.net:33969'
  proxyPort = 33969
  applicationPort = 5432
  syncStatus = 'ACTIVE'
  database = 'railway'
  serverPort = 5432
  tlsHostname = 'localhost'
  caDerSha256 = '9A84D18ED0BB44450D38DA6F35A3C4E22AD68192A0C91A2C96DD16E5C17C04DF'
  sourceKind = 'railway-control-plane-describe-and-proxy'
  verifiedUtc = [DateTime]::UtcNow.AddMinutes(-1).ToString('o')
}

Check 'accepts exact fresh service, deployment, proxy, TLS, and database binding' {
  Assert-ServiceBoundTargetEvidence -Target $valid
}

foreach ($case in @(
  @('project', 'projectId', 'bad-project'),
  @('environment', 'environmentId', 'bad-environment'),
  @('service', 'serviceId', 'bad-service'),
  @('deployment', 'deploymentId', 'bad-deployment'),
  @('proxy identity', 'proxyId', 'bad-proxy'),
  @('proxy hostname', 'domain', 'untrusted.example'),
  @('proxy endpoint', 'endpoint', 'ballast.proxy.rlwy.net:33970'),
  @('proxy port', 'proxyPort', 33970),
  @('application port', 'applicationPort', 5433),
  @('inactive proxy', 'syncStatus', 'INACTIVE'),
  @('database', 'database', 'other'),
  @('server port', 'serverPort', 5433),
  @('TLS hostname', 'tlsHostname', 'ballast.proxy.rlwy.net'),
  @('CA fingerprint', 'caDerSha256', ('0' * 64)),
  @('evidence source', 'sourceKind', 'self-observed'),
  @('stale evidence', 'verifiedUtc', [DateTime]::UtcNow.AddMinutes(-31).ToString('o')),
  @('future evidence', 'verifiedUtc', [DateTime]::UtcNow.AddMinutes(1).ToString('o'))
)) {
  $key = [string]$case[1]
  $original = $valid.$key
  try {
    $valid.$key = $case[2]
    Check "rejects mismatched $($case[0])" {
      $rejected = $false
      try { Assert-ServiceBoundTargetEvidence -Target $valid } catch { $rejected = $true }
      Assert $rejected
    }
  } finally {
    $valid.$key = $original
  }
}

Check 'rejects an unexpected legacy backend-IP field' {
  $withLegacyIp = [pscustomobject]@{}
  foreach ($property in $valid.PSObject.Properties) {
    $withLegacyIp | Add-Member -NotePropertyName $property.Name -NotePropertyValue $property.Value
  }
  $withLegacyIp | Add-Member -NotePropertyName serverAddress -NotePropertyValue '10.0.0.1'
  $rejected = $false
  try { Assert-ServiceBoundTargetEvidence -Target $withLegacyIp } catch { $rejected = $true }
  Assert $rejected
}

Check 'rejects missing binding fields' {
  $missing = [pscustomobject]@{ projectId = $valid.projectId }
  $rejected = $false
  try { Assert-ServiceBoundTargetEvidence -Target $missing } catch { $rejected = $true }
  Assert $rejected
}

Import-Module (Join-Path $PSScriptRoot 'MetadataExecution.psm1') -Force
if (-not (Get-Command New-MetadataPsqlArguments -ErrorAction SilentlyContinue)) {
  throw 'SERVICE_BOUND_ARGUMENT_BUILDER_MISSING'
}
Check 'service-bound psql args omit backend address and retain expected database port' {
  $arguments = New-MetadataPsqlArguments -ServiceName 'tq_admin_identity' -Database 'railway' -Role 'postgres' `
    -ServerPort 5432 -RuntimeRole 'tq_runtime' -SqlFiles @('owner.sql','supplement.sql') -UseServiceBoundTarget
  Assert (@($arguments | Where-Object { $_ -like '--set=expected_server_address=*' }).Count -eq 0)
  Assert ($arguments -ccontains '--set=expected_server_port=5432')
}
Check 'service-bound psql args reject a simultaneous backend address pin' {
  $rejected = $false
  try {
    [void](New-MetadataPsqlArguments -ServiceName 'tq_admin_identity' -Database 'railway' -Role 'postgres' `
      -ServerAddress '10.0.0.1' -ServerPort 5432 -RuntimeRole 'tq_runtime' `
      -SqlFiles @('owner.sql','supplement.sql') -UseServiceBoundTarget)
  } catch { $rejected = $_.Exception.Message -ceq 'METADATA_INPUT_INVALID' }
  Assert $rejected
}
Check 'legacy fixed-address psql args retain their exact address pin' {
  $arguments = New-MetadataPsqlArguments -ServiceName 'tq_synthetic_metadata' -Database 'tq_pre026_limited_test_ci' `
    -Role 'postgres' -ServerAddress '127.0.0.1' -ServerPort 5432 -RuntimeRole 'tq_runtime' `
    -SqlFiles @('owner.sql','supplement.sql')
  Assert ($arguments -ccontains '--set=expected_server_address=127.0.0.1')
}
Check 'legacy fixed-address psql args reject the public proxy hostname as an IP' {
  $rejected = $false
  try {
    [void](New-MetadataPsqlArguments -ServiceName 'tq_synthetic_metadata' -Database 'railway' -Role 'postgres' `
      -ServerAddress 'ballast.proxy.rlwy.net' -ServerPort 5432 -RuntimeRole 'tq_runtime' `
      -SqlFiles @('owner.sql','supplement.sql'))
  } catch { $rejected = $_.Exception.Message -ceq 'METADATA_INPUT_INVALID' }
  Assert $rejected
}

$sqlRoot = Join-Path $PSScriptRoot 'sql'
$ownerSqlPath = Join-Path $sqlRoot 'owner-service-bound-v3.sql'
$supplementSqlPath = Join-Path $sqlRoot 'supplement-service-bound-v4.sql'
if (-not (Test-Path -LiteralPath $ownerSqlPath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $supplementSqlPath -PathType Leaf)) {
  throw 'SERVICE_BOUND_SQL_REVISION_MISSING'
}
$ownerSqlText = [IO.File]::ReadAllText($ownerSqlPath, [Text.UTF8Encoding]::new($false, $true))
$supplementSqlText = [IO.File]::ReadAllText($supplementSqlPath, [Text.UTF8Encoding]::new($false, $true))
Check 'owner SQL records server address but binds only database port and read-only identity' {
  Assert ($ownerSqlText -notmatch 'expected_server_address')
  Assert ($ownerSqlText -match 'inet_server_addr\(\) IS NOT NULL')
  Assert ($ownerSqlText -match 'host\(inet_server_addr\(\)\) AS server_address')
  Assert ($ownerSqlText -match "inet_server_port\(\) = :'expected_server_port'::integer")
  Assert ($ownerSqlText -match 'BEGIN READ ONLY;')
  Assert ($ownerSqlText -match "current_setting\('transaction_read_only'\) = 'on'")
  Assert ($ownerSqlText -match 'migration checksum mismatch')
  Assert ($ownerSqlText -match 'partial or incompatible migration 026 objects')
}
Check 'supplement SQL retains SSL and identity checks without a backend address pin' {
  Assert ($supplementSqlText -notmatch 'expected_server_address')
  Assert ($supplementSqlText -match 'inet_server_addr\(\) IS NOT NULL')
  Assert ($supplementSqlText -match "inet_server_port\(\) = :'expected_server_port'::integer")
  Assert ($supplementSqlText -match 'pg_catalog\.pg_stat_ssl')
  Assert ($supplementSqlText -match 'PR50_SUPPLEMENT_V3=CATALOG_COLLECTED_REVIEW_REQUIRED')
  Assert ($supplementSqlText -notmatch 'SELECT\s+\*\s+FROM\s+public\.')
}

Write-Output "SERVICE_BOUND_TARGET_TESTS=$passed; FAILED=0"
