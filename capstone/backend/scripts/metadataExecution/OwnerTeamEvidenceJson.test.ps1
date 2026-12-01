$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$modulePath = Join-Path $PSScriptRoot 'OwnerTeamAuthorization.psm1'
$runnerPath = Join-Path $PSScriptRoot 'Invoke-OwnerTeamProductionMetadata.ps1'
Import-Module $modulePath -Force

$root = Join-Path ([IO.Path]::GetTempPath()) ('tq-owner-json-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root -ErrorAction Stop | Out-Null
$script:repo = $root
$script:passed = 0
$script:now = [DateTimeOffset]::UtcNow

function Assert([bool]$condition) { if (-not $condition) { throw 'ASSERTION_FAILED' } }
function Check([string]$name, [scriptblock]$action) {
  try { & $action } catch { Write-Output "FAIL: $name"; throw }
  $script:passed++
  Write-Output "PASS: $name"
}
function Assert-TqProtectedLocalFile {
  param([string]$PathValue, [string]$Label, [string]$RepositoryRoot, [string]$CurrentUserSid)
  $full = [IO.Path]::GetFullPath($PathValue)
  $prefix = [IO.Path]::GetFullPath($script:repo).TrimEnd('\') + '\'
  if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $full -PathType Leaf) -or
      ((Get-Item -LiteralPath $full -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'SYNTHETIC_FILE_BOUNDARY_REJECTED'
  }
  return $true
}
function Assert-Hash {
  param([string]$Path, [string]$Expected, [string]$Label)
  if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Expected) { throw 'SYNTHETIC_HASH_MISMATCH' }
}
function Write-EvidenceFile([string]$Path, [object]$Value) {
  $json = ConvertTo-Json -InputObject $Value -Depth 32 -Compress
  [IO.File]::WriteAllText($Path, $json, [Text.UTF8Encoding]::new($false, $true))
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}
function Read-ProductionEvidence([string]$Path) {
  $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
  return Assert-PinnedEvidence -Path $Path -Sha $hash -Label 'synthetic evidence' -CurrentUserSid 'S-1-5-21-synthetic'
}
function Format-Utc([DateTimeOffset]$Value) {
  return $Value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", [Globalization.CultureInfo]::InvariantCulture)
}
function Assert-Rejected([scriptblock]$Action) {
  $rejected = $false
  try { & $Action } catch { $rejected = $true }
  Assert $rejected
}
function Clone-OrderedMap([System.Collections.IDictionary]$Value) {
  $copy = [ordered]@{}
  foreach ($key in $Value.Keys) { $copy[$key] = $Value[$key] }
  return $copy
}

try {
  $tokens = $null
  $parseErrors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($runnerPath, [ref]$tokens, [ref]$parseErrors)
  if ($parseErrors.Count -ne 0) { throw 'OWNER_TEAM_RUNNER_PARSE_FAILED' }
  foreach ($functionName in @('Assert-PinnedEvidence', 'Assert-ServiceBoundTargetEvidence')) {
    $functionAst = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $functionName }, $true)
    if ($null -eq $functionAst) { throw 'PRODUCTION_EVIDENCE_FUNCTION_MISSING' }
    Invoke-Expression $functionAst.Extent.Text
  }

  $nowText = Format-Utc $script:now
  $freshText = Format-Utc $script:now.AddMinutes(-1)
  $authorityExpiryText = Format-Utc $script:now.AddMinutes(10)
  $basisExpiryText = Format-Utc $script:now.AddMinutes(15)
  $createdText = Format-Utc $script:now.AddMinutes(-2)
  $authorityVerifiedText = Format-Utc $script:now.AddMinutes(-1)
  $targetPath = Join-Path $root 'target.json'
  $runtimePath = Join-Path $root 'runtime.json'
  $authorityPath = Join-Path $root 'authority.json'
  $sessionPath = Join-Path $root 'session.json'
  $basisPath = Join-Path $root 'authority-basis.json'

  $target = [ordered]@{
    schemaVersion = 1; projectId = 'dd2c27df-22e4-4ee0-82dc-a1c510b07d0c'
    environmentId = 'f451f63b-55ed-46f5-abe3-53a439ac1fec'
    serviceId = '14626d99-748f-455c-ab2c-e5a66c00329a'
    deploymentId = '49d9afe7-65a3-4b82-bfa3-2cf36a2fcb6d'
    proxyId = '79a24026-8211-446d-8731-6265f32f317d'
    domain = 'ballast.proxy.rlwy.net'; endpoint = 'ballast.proxy.rlwy.net:33969'
    proxyPort = 33969; applicationPort = 5432; syncStatus = 'ACTIVE'; database = 'railway'
    serverPort = 5432; tlsHostname = 'localhost'
    caDerSha256 = '9A84D18ED0BB44450D38DA6F35A3C4E22AD68192A0C91A2C96DD16E5C17C04DF'
    sourceKind = 'railway-control-plane-describe-and-proxy'; verifiedUtc = $freshText
  }
  $runtime = [ordered]@{
    schemaVersion = 1; websiteServiceId = 'efe9f84c-7d05-4698-be00-452c22b47ec7'
    runtimeRole = 'postgres'; sourceKind = 'railway-dashboard-resolved-variable'; verifiedUtc = $freshText
  }
  [void](Write-EvidenceFile $basisPath ([ordered]@{ kind = 'synthetic-owner-authority'; verified = $true }))
  $basisHash = (Get-FileHash -LiteralPath $basisPath -Algorithm SHA256).Hash
  $targetHash = Write-EvidenceFile $targetPath $target
  $runtimeHash = Write-EvidenceFile $runtimePath $runtime
  $bindings = [ordered]@{
    candidateSha = '72698104cc586995a49296db218ee4fd2d5390eb'
    runnerSha256 = '1' * 64; coreSha256 = '2' * 64; ownerSqlSha256 = '3' * 64
    supplementSqlSha256 = '4' * 64; validatorSha256 = '5' * 64; relaySha256 = '6' * 64
    relayLauncherSha256 = '7' * 64; boundedHelperSha256 = '8' * 64
    ownerTeamAuthorizationValidatorSha256 = '9' * 64; targetBindingScheme = 'RAILWAY_SERVICE_BOUND_V1'
    nativeClientPath = 'C:\synthetic\pg18\pgsql\bin\psql.exe'
    nativeClientBinPath = 'C:\synthetic\pg18\pgsql\bin'
    nativeClientArchivePath = 'C:\synthetic\pg18\archive.zip'
    nativeClientManifestPath = 'C:\synthetic\pg18\manifest.sha256'
    nativeClientArchiveSha256 = 'C' * 64; nativeClientManifestSha256 = 'D' * 64
    nativePsqlSha256 = 'E' * 64; nativeClientValidatorSha256 = 'F' * 64
    targetEvidenceSha256 = $targetHash; runtimeRoleEvidenceSha256 = $runtimeHash
    runtimeRole = 'postgres'; tlsMode = 'verify-full'; readOnly = $true
  }
  $authority = [ordered]@{
    schemaVersion = 1; authorityMode = 'OWNER_TEAM_EMERGENCY_V1'; status = 'verified'
    scope = 'PR50_METADATA_ONLY_SERVICE_BOUND_V1'; operation = 'READ_ONLY_METADATA_INSPECTION'
    authorizerIdentity = 'Vincent Angelo Tafalla'; authorizerRole = 'Capstone Owner'
    authorityBasisKind = 'SERVICE_OWNER_ACCOUNT_AUTHORITY'; authorityBasisEvidenceSha256 = $basisHash
    authorityBasisVerified = $true; authorityBasisVerificationMethod = 'RAILWAY_MCP_WHOAMI_AND_PROJECT_ACCESS'
    authorityBasisVerifiedUtc = $authorityVerifiedText; authorityBasisExpiresUtc = $basisExpiryText
    institutionalMandateClaimed = $false; independentTechnicalApprovalAuthenticated = $false
    independentTechnicalApprovalAcknowledgement = 'INDEPENDENT_TECHNICAL_APPROVAL_NOT_AUTHENTICATED'
    residualRiskAccepted = $true; createdUtc = $createdText; expiresUtc = $authorityExpiryText
    attemptId = 'synthetic_json_attempt_123'
  }
  foreach ($key in $bindings.Keys) { $authority[$key] = $bindings[$key] }
  $authorityHash = Write-EvidenceFile $authorityPath $authority
  $session = [ordered]@{
    schemaVersion = 1; authorityMode = 'OWNER_TEAM_EMERGENCY_V1'; status = 'authorized'
    scope = 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1'; authorityRecordSha256 = $authorityHash
    authorizerIdentity = 'Vincent Angelo Tafalla'; attemptId = 'synthetic_json_attempt_123'
    expiresUtc = $authorityExpiryText
  }
  [void](Write-EvidenceFile $sessionPath $session)

  Check 'reads seven-digit UTC fractional timestamps from serialized runtime JSON as strings and validates freshness' {
    $record = Read-ProductionEvidence $runtimePath
    Assert ($record.verifiedUtc -is [string] -and $record.verifiedUtc -ceq $freshText)
    $result = Assert-TqRuntimeRoleEvidence -Runtime $record -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' -ExpectedRuntimeRole 'postgres' -NowUtc $script:now
    Assert ($result.Status -ceq 'VALIDATED')
  }
  Check 'reads seven-digit UTC fractional target timestamp from serialized target JSON and validates exact target' {
    $record = Read-ProductionEvidence $targetPath
    Assert ($record.verifiedUtc -is [string] -and $record.verifiedUtc -ceq $freshText)
    Assert-ServiceBoundTargetEvidence -Target $record
  }
  Check 'validates owner authority and one-use session after both are serialized and deserialized from UTF-8 JSON' {
    $authorityRecord = Read-ProductionEvidence $authorityPath
    $sessionRecord = Read-ProductionEvidence $sessionPath
    Assert ($authorityRecord.createdUtc -is [string] -and $sessionRecord.expiresUtc -is [string])
    $result = Assert-TqOwnerTeamAuthorization -AuthorityRecord $authorityRecord -SessionAuthorization $sessionRecord `
      -Bindings $bindings -AuthorityEvidenceSha256 $basisHash -AuthorityRecordSha256 $authorityHash -NowUtc $script:now
    Assert ($result.Status -ceq 'VALIDATED' -and $result.AttemptId -ceq 'synthetic_json_attempt_123')
  }

  foreach ($case in @(
    @('malformed runtime UTC timestamp', 'not-a-timestamp', 'RUNTIME_EVIDENCE_INVALID'),
    @('non-UTC runtime timestamp', '2026-12-01T13:11:11.1234567+00:00', 'RUNTIME_EVIDENCE_INVALID'),
    @('non-string runtime timestamp', 12345, 'RUNTIME_EVIDENCE_INVALID'),
    @('stale runtime evidence', (Format-Utc $script:now.AddMinutes(-31)), 'RUNTIME_EVIDENCE_STALE'),
    @('future runtime evidence', (Format-Utc $script:now.AddSeconds(1)), 'RUNTIME_EVIDENCE_STALE')
  )) {
    $badRuntime = Clone-OrderedMap $runtime
    $badRuntime.verifiedUtc = $case[1]
    [void](Write-EvidenceFile $runtimePath $badRuntime)
    Check "rejects $($case[0]) after JSON file deserialization" {
      $record = Read-ProductionEvidence $runtimePath
      $rejected = $false
      try { [void](Assert-TqRuntimeRoleEvidence -Runtime $record -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' -ExpectedRuntimeRole 'postgres' -NowUtc $script:now) }
      catch { $rejected = $_.Exception.Message -ceq ('OWNER_AUTHORIZATION_REJECTED:' + $case[2]) }
      Assert $rejected
    }
  }
  [void](Write-EvidenceFile $runtimePath $runtime)
  $script:runtimeHash = (Get-FileHash -LiteralPath $runtimePath -Algorithm SHA256).Hash

  foreach ($case in @(
    @('malformed target timestamp', 'not-a-timestamp'),
    @('non-UTC target timestamp', '2026-12-01T13:11:11.1234567-05:00'),
    @('non-string target timestamp', 12345),
    @('stale target timestamp', (Format-Utc $script:now.AddMinutes(-31))),
    @('future target timestamp', (Format-Utc $script:now.AddMinutes(5)))
  )) {
    $badTarget = Clone-OrderedMap $target
    $badTarget.verifiedUtc = $case[1]
    [void](Write-EvidenceFile $targetPath $badTarget)
    Check "rejects $($case[0]) after JSON file deserialization" {
      $record = Read-ProductionEvidence $targetPath
      Assert-Rejected { Assert-ServiceBoundTargetEvidence -Target $record }
    }
  }
  [void](Write-EvidenceFile $targetPath $target)

  foreach ($case in @(
    @('malformed owner createdUtc', 'createdUtc', 'invalid'),
    @('non-string owner createdUtc', 'createdUtc', 12345),
    @('non-UTC owner verification time', 'authorityBasisVerifiedUtc', '2026-12-01T13:11:11.1234567+00:00'),
    @('malformed owner basis expiry', 'authorityBasisExpiresUtc', 'not-utc'),
    @('non-UTC owner authorization expiry', 'expiresUtc', '2026-12-01T13:11:11.1234567-05:00')
  )) {
    $badAuthority = Clone-OrderedMap $authority
    $badAuthority[$case[1]] = $case[2]
    $badAuthorityHash = Write-EvidenceFile $authorityPath $badAuthority
    $linkedSession = Clone-OrderedMap $session
    $linkedSession.authorityRecordSha256 = $badAuthorityHash
    [void](Write-EvidenceFile $sessionPath $linkedSession)
    Check "rejects $($case[0]) after serialized evidence deserialization" {
      $a = Read-ProductionEvidence $authorityPath
      $s = Read-ProductionEvidence $sessionPath
      Assert-Rejected { [void](Assert-TqOwnerTeamAuthorization -AuthorityRecord $a -SessionAuthorization $s -Bindings $bindings -AuthorityEvidenceSha256 $basisHash -AuthorityRecordSha256 $badAuthorityHash -NowUtc $script:now) }
    }
  }

  foreach ($case in @(
    @('stale authority verification', 'authorityBasisVerifiedUtc', (Format-Utc $script:now.AddMinutes(-31))),
    @('future authority verification', 'authorityBasisVerifiedUtc', (Format-Utc $script:now.AddSeconds(1))),
    @('expired owner authorization', 'expiresUtc', (Format-Utc $script:now.AddMinutes(-1))),
    @('owner authorization window over 30 minutes', 'expiresUtc', (Format-Utc $script:now.AddMinutes(31)))
  )) {
    $badAuthority = Clone-OrderedMap $authority
    $badAuthority[$case[1]] = $case[2]
    $badAuthorityHash = Write-EvidenceFile $authorityPath $badAuthority
    $linkedSession = Clone-OrderedMap $session
    $linkedSession.authorityRecordSha256 = $badAuthorityHash
    $linkedSession.expiresUtc = $badAuthority.expiresUtc
    [void](Write-EvidenceFile $sessionPath $linkedSession)
    Check "rejects $($case[0]) after serialized evidence deserialization" {
      $a = Read-ProductionEvidence $authorityPath
      $s = Read-ProductionEvidence $sessionPath
      Assert-Rejected { [void](Assert-TqOwnerTeamAuthorization -AuthorityRecord $a -SessionAuthorization $s -Bindings $bindings -AuthorityEvidenceSha256 $basisHash -AuthorityRecordSha256 $badAuthorityHash -NowUtc $script:now) }
    }
  }

  $authorityHash = Write-EvidenceFile $authorityPath $authority
  [void](Write-EvidenceFile $sessionPath $session)
  foreach ($case in @(
    @('malformed session expiry', 'not-utc'),
    @('non-UTC session expiry', '2026-12-01T13:11:11.1234567+00:00'),
    @('expired session authorization', (Format-Utc $script:now.AddMinutes(-1)))
  )) {
    $badSession = Clone-OrderedMap $session
    $badSession.expiresUtc = $case[1]
    [void](Write-EvidenceFile $sessionPath $badSession)
    Check "rejects $($case[0]) after JSON file deserialization" {
      $a = Read-ProductionEvidence $authorityPath
      $s = Read-ProductionEvidence $sessionPath
      Assert-Rejected { [void](Assert-TqOwnerTeamAuthorization -AuthorityRecord $a -SessionAuthorization $s -Bindings $bindings -AuthorityEvidenceSha256 $basisHash -AuthorityRecordSha256 $authorityHash -NowUtc $script:now) }
    }
  }

  Write-Output "OWNER_TEAM_JSON_EVIDENCE_TESTS=$script:passed; FAILED=0; RUNTIME=$($PSVersionTable.PSVersion); PRODUCTION_CONNECTIONS=0"
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
