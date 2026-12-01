$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$modulePath = Join-Path $PSScriptRoot 'OwnerTeamAuthorization.psm1'
if (-not (Test-Path -LiteralPath $modulePath -PathType Leaf)) {
  throw 'OWNER_TEAM_AUTHORITY_VALIDATOR_MISSING'
}
Import-Module $modulePath -Force

$passed = 0
function Assert([bool]$condition) { if (-not $condition) { throw 'ASSERTION_FAILED' } }
function Check([string]$name, [scriptblock]$action) {
  & $action
  $script:passed++
  Write-Output "PASS: $name"
}

$now = [DateTimeOffset]::Parse('2026-12-01T00:00:00Z')
$evidenceSha = 'E' * 64
$authorityRecordSha = 'F' * 64
$bindings = [ordered]@{
  candidateSha = '72698104cc586995a49296db218ee4fd2d5390eb'
  runnerSha256 = '1' * 64
  coreSha256 = '2' * 64
  ownerSqlSha256 = '3' * 64
  supplementSqlSha256 = '4' * 64
  validatorSha256 = '5' * 64
  relaySha256 = '6' * 64
  relayLauncherSha256 = '7' * 64
  boundedHelperSha256 = '8' * 64
  ownerTeamAuthorizationValidatorSha256 = 'B' * 64
  nativeClientPath = 'C:\synthetic\pg18\pgsql\bin\psql.exe'
  nativeClientBinPath = 'C:\synthetic\pg18\pgsql\bin'
  nativeClientArchivePath = 'C:\synthetic\pg18\archive.zip'
  nativeClientManifestPath = 'C:\synthetic\pg18\manifest.sha256'
  nativeClientArchiveSha256 = 'C' * 64
  nativeClientManifestSha256 = 'D' * 64
  nativePsqlSha256 = 'E' * 64
  nativeClientValidatorSha256 = 'F' * 64
  targetBindingScheme = 'RAILWAY_SERVICE_BOUND_V1'
  targetEvidenceSha256 = '9' * 64
  runtimeRoleEvidenceSha256 = 'A' * 64
  runtimeRole = 'postgres'
  tlsMode = 'verify-full'
  readOnly = $true
}
$authority = [ordered]@{
  schemaVersion = 1
  authorityMode = 'OWNER_TEAM_EMERGENCY_V1'
  status = 'verified'
  scope = 'PR50_METADATA_ONLY_SERVICE_BOUND_V1'
  operation = 'READ_ONLY_METADATA_INSPECTION'
  authorizerIdentity = 'Vincent Angelo Tafalla'
  authorizerRole = 'Capstone Owner'
  authorityBasisKind = 'SERVICE_OWNER_ACCOUNT_AUTHORITY'
  authorityBasisEvidenceSha256 = $evidenceSha
  authorityBasisVerified = $true
  authorityBasisVerificationMethod = 'RAILWAY_MCP_WHOAMI_AND_PROJECT_ACCESS'
  authorityBasisVerifiedUtc = '2026-11-30T23:50:00Z'
  authorityBasisExpiresUtc = '2026-12-01T00:15:00Z'
  institutionalMandateClaimed = $false
  independentTechnicalApprovalAuthenticated = $false
  independentTechnicalApprovalAcknowledgement = 'INDEPENDENT_TECHNICAL_APPROVAL_NOT_AUTHENTICATED'
  residualRiskAccepted = $true
  createdUtc = '2026-11-30T23:55:00Z'
  expiresUtc = '2026-12-01T00:15:00Z'
  attemptId = 'synthetic_attempt_123'
}
foreach ($key in $bindings.Keys) { $authority[$key] = $bindings[$key] }
$authorization = [ordered]@{
  schemaVersion = 1
  authorityMode = 'OWNER_TEAM_EMERGENCY_V1'
  status = 'authorized'
  scope = 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1'
  authorityRecordSha256 = $authorityRecordSha
  authorizerIdentity = 'Vincent Angelo Tafalla'
  attemptId = 'synthetic_attempt_123'
  expiresUtc = '2026-12-01T00:15:00Z'
}

$runtimeEvidence = [pscustomobject]@{
  schemaVersion = 1
  websiteServiceId = 'efe9f84c-7d05-4698-be00-452c22b47ec7'
  runtimeRole = 'postgres'
  sourceKind = 'railway-dashboard-resolved-variable'
  verifiedUtc = '2026-12-01T00:00:00Z'
}
Check 'accepts exact fresh username-only Website runtime evidence' {
  $result = Assert-TqRuntimeRoleEvidence -Runtime $runtimeEvidence `
    -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' `
    -ExpectedRuntimeRole 'postgres' -NowUtc $now
  Assert ($result.Status -ceq 'VALIDATED')
}
foreach ($case in @(
  @('missing timestamp', 'verifiedUtc', $null, 'RUNTIME_EVIDENCE_INVALID'),
  @('mismatched Website service', 'websiteServiceId', 'wrong-service', 'RUNTIME_EVIDENCE_INVALID'),
  @('mismatched runtime role', 'runtimeRole', 'wrong_role', 'RUNTIME_EVIDENCE_INVALID'),
  @('untrusted evidence source', 'sourceKind', 'self-reported', 'RUNTIME_EVIDENCE_INVALID'),
  @('malformed timestamp', 'verifiedUtc', 'yesterday', 'RUNTIME_EVIDENCE_INVALID'),
  @('future evidence', 'verifiedUtc', '2026-12-01T00:01:00Z', 'RUNTIME_EVIDENCE_STALE'),
  @('stale evidence', 'verifiedUtc', '2026-11-30T23:29:00Z', 'RUNTIME_EVIDENCE_STALE')
)) {
  $original = $runtimeEvidence.($case[1])
  try {
    $runtimeEvidence.($case[1]) = $case[2]
    Check "rejects $($case[0])" {
      $rejected = $false
      try {
        [void](Assert-TqRuntimeRoleEvidence -Runtime $runtimeEvidence `
          -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' `
          -ExpectedRuntimeRole 'postgres' -NowUtc $now)
      } catch {
        $rejected = $_.Exception.Message -ceq ('OWNER_AUTHORIZATION_REJECTED:' + $case[3])
      }
      Assert $rejected
    }
  } finally { $runtimeEvidence.($case[1]) = $original }
}
$runtimeWithExtra = [pscustomobject]@{schemaVersion=1;websiteServiceId='efe9f84c-7d05-4698-be00-452c22b47ec7';runtimeRole='postgres';sourceKind='railway-dashboard-resolved-variable';verifiedUtc='2026-12-01T00:00:00Z';unexpected='no'}
Check 'rejects extra runtime evidence fields' {
  $rejected = $false
  try {
    [void](Assert-TqRuntimeRoleEvidence -Runtime $runtimeWithExtra `
      -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' `
      -ExpectedRuntimeRole 'postgres' -NowUtc $now)
  } catch { $rejected = $_.Exception.Message -ceq 'OWNER_AUTHORIZATION_REJECTED:RUNTIME_EVIDENCE_INVALID' }
  Assert $rejected
}

Check 'accepts a fully bound synthetic Owner/Team authorization without claiming independent review' {
  $result = Assert-TqOwnerTeamAuthorization -AuthorityRecord ([pscustomobject]$authority) `
    -SessionAuthorization ([pscustomobject]$authorization) -Bindings $bindings `
    -AuthorityEvidenceSha256 $evidenceSha -AuthorityRecordSha256 $authorityRecordSha `
    -NowUtc $now
  Assert ($result.Status -ceq 'VALIDATED' -and $result.AuthorityMode -ceq 'OWNER_TEAM_EMERGENCY_V1')
}

foreach ($case in @(
  @('missing authority verification', 'authorityBasisVerified', $false, 'authority'),
  @('repository ownership alone', 'authorityBasisKind', 'GITHUB_REPOSITORY_OWNERSHIP', 'authority'),
  @('unverified repository authority basis', 'authorityBasisKind', 'DIRECT_OWNER_AUTHORIZATION', 'authority'),
  @('authority evidence mismatch', 'authorityBasisEvidenceSha256', ('0' * 64), 'authority'),
  @('expired authority basis', 'authorityBasisExpiresUtc', '2026-11-30T23:59:00Z', 'authority'),
  @('stale authority verification', 'authorityBasisVerifiedUtc', '2026-11-30T23:20:00Z', 'authority'),
  @('owner claim without Railway identity verification', 'authorityBasisVerificationMethod', 'SELF_ASSERTED', 'authority'),
  @('unacknowledged missing technical review', 'independentTechnicalApprovalAcknowledgement', 'APPROVED_BY_OWNER', 'authority'),
  @('false independent-review claim', 'independentTechnicalApprovalAuthenticated', $true, 'authority'),
  @('risk not accepted', 'residualRiskAccepted', $false, 'authority'),
  @('wrong authorizer', 'authorizerIdentity', 'Different Person', 'authority'),
  @('wrong authority role', 'authorizerRole', 'Repository Owner', 'authority'),
  @('institutional mandate fabricated', 'institutionalMandateClaimed', $true, 'authority'),
  @('wrong review scope', 'scope', 'SOME_OTHER_SCOPE', 'authority'),
  @('wrong SQL hash', 'supplementSqlSha256', ('0' * 64), 'authority'),
  @('wrong target evidence', 'targetEvidenceSha256', ('0' * 64), 'authority'),
  @('wrong runtime evidence', 'runtimeRoleEvidenceSha256', ('0' * 64), 'authority'),
  @('wrong native psql path', 'nativeClientPath', 'C:\synthetic\other\psql.exe', 'authority'),
  @('wrong native bin path', 'nativeClientBinPath', 'C:\synthetic\other\bin', 'authority'),
  @('wrong native archive path', 'nativeClientArchivePath', 'C:\synthetic\other\archive.zip', 'authority'),
  @('wrong native manifest path', 'nativeClientManifestPath', 'C:\synthetic\other\manifest.sha256', 'authority'),
  @('wrong native archive hash', 'nativeClientArchiveSha256', ('0' * 64), 'authority'),
  @('wrong native manifest hash', 'nativeClientManifestSha256', ('0' * 64), 'authority'),
  @('wrong native psql hash', 'nativePsqlSha256', ('0' * 64), 'authority'),
  @('wrong native validator hash', 'nativeClientValidatorSha256', ('0' * 64), 'authority'),
  @('runtime role mismatch', 'runtimeRole', 'tq_runtime', 'authority'),
  @('TLS downgrade', 'tlsMode', 'require', 'authority'),
  @('read-write authorization', 'readOnly', $false, 'authority'),
  @('expired authority', 'expiresUtc', '2026-11-30T23:59:00Z', 'authority'),
  @('authorization window too long', 'expiresUtc', '2026-12-01T00:31:00Z', 'authority'),
  @('session authority hash mismatch', 'authorityRecordSha256', ('0' * 64), 'authorization'),
  @('session scope mismatch', 'scope', 'PR50_METADATA_ONLY_SERVICE_BOUND_V1', 'authorization'),
  @('session authorizer mismatch', 'authorizerIdentity', 'Different Person', 'authorization'),
  @('session attempt mismatch', 'attemptId', 'different_attempt_123', 'authorization'),
  @('session expired', 'expiresUtc', '2026-11-30T23:59:00Z', 'authorization')
)) {
  $label = [string]$case[0]
  $key = [string]$case[1]
  $value = $case[2]
  $target = if ($case[3] -ceq 'authority') { $authority } else { $authorization }
  $original = $target[$key]
  try {
    $target[$key] = $value
    Check "rejects $label" {
      $rejected = $false
      try {
        [void](Assert-TqOwnerTeamAuthorization -AuthorityRecord ([pscustomobject]$authority) `
          -SessionAuthorization ([pscustomobject]$authorization) -Bindings $bindings `
          -AuthorityEvidenceSha256 $evidenceSha -AuthorityRecordSha256 $authorityRecordSha `
          -NowUtc $now)
      } catch { $rejected = $true }
      Assert $rejected
    }
  } finally { $target[$key] = $original }
}

$consumedPath = Join-Path ([IO.Path]::GetTempPath()) ('tq-owner-authority-consumed-' + [Guid]::NewGuid().ToString('N'))
try {
  [IO.File]::WriteAllText($consumedPath, 'synthetic')
  Check 'rejects a reused one-use attempt marker' {
    $rejected = $false
    try {
      [void](Assert-TqOwnerTeamAuthorization -AuthorityRecord ([pscustomobject]$authority) `
        -SessionAuthorization ([pscustomobject]$authorization) -Bindings $bindings `
        -AuthorityEvidenceSha256 $evidenceSha -AuthorityRecordSha256 $authorityRecordSha `
        -NowUtc $now -ConsumedAttemptMarkerPath $consumedPath)
    } catch { $rejected = $true }
    Assert $rejected
  }
} finally {
  if (Test-Path -LiteralPath $consumedPath) { Remove-Item -LiteralPath $consumedPath -Force }
}

Write-Output "OWNER_TEAM_AUTHORIZATION_TESTS=$passed; FAILED=0; PRODUCTION_CONNECTIONS=0"
