[CmdletBinding()]
param(
  [switch]$RunOwnerTeamAuthorizedMetadata,
  [string]$Confirmation,
  [string]$ExpectedRuntimeRole,
  [string]$TargetEvidencePath,
  [string]$TargetEvidenceSha256,
  [string]$RuntimeRoleEvidencePath,
  [string]$RuntimeRoleEvidenceSha256,
  [string]$OwnerTeamAuthorityRecordPath,
  [string]$OwnerTeamAuthorityRecordSha256,
  [string]$AuthorityBasisEvidencePath,
  [string]$AuthorityBasisEvidenceSha256,
  [string]$AuthorizationRecordPath,
  [string]$AuthorizationRecordSha256
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$script:runnerPath = $PSCommandPath

$package = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pr50-combined-metadata-runner-v4-owner-team'
$repo = "C:\Users\vince\Documents\Capstone-Project\Theresian's Quest- Web\.worktrees\emergency-pre026-current-main-20261129"
$ca = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-ca-trust\root.crt'
$serviceFile = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pg_admin_service.conf'
$passFile = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pg_admin_passfile.conf'
$sourceSha = '72698104cc586995a49296db218ee4fd2d5390eb'
$coreSha = '8913F04CAD0489CA35C4B04E22809029CFBC796AB25B4C683BA9D131E4FDC5A8'
$ownerSqlSha = '2B83C9655784A2C27A36D4C2EC0FC0C341EB51F993CCFFB603B8A32762378809'
$supplementSha = '130031A58E4C9FAD697DCFB74C6A35D83CEA012C051A1949DFEE269642618C3B'
$moduleSha = 'BCC733DF006A93352D4066CEA17829C82E297B7C723482474BDD0AC6522C8145'
$relaySha = '9F670556BFA89F12706C47CC84A01F9B7600B3C27CA0EBCFFF893D53CC26347E'
$boundedSha = '6787FCD42ABAFA433967B028647CA45105933F1B4179CD31BA72A28A6C793442'
$ownerTeamAuthorizationModuleSha = 'D8432E59051D03B1DB0AB1947D3ADB15E776EFB90185943B18644B44EB0B3262'
$nativeClientModuleSha = '5015FB2EAB0F9CBEB573AF2DC94BC6EA3D96BD0E591C47B51311D887AA27A8EB'
$nativeArchiveSha256 = 'E2246BA91D22345BC3D017586C09EDE52D9DF180B1EEB480F050445F1CAD84E2'
$nativeManifestSha256 = 'A67C9811F6C42F2BD34C662C9BBD86709D64692EE0711C44A5500BE6B857B5C9'
$nativePsqlSha256 = 'FDE952534F520909C02DB04675588ECB1DA8D618B6E5C93E106F42A752DAF720'
$ownerSql = Join-Path $package 'owner-service-bound-v3.sql'
$supplementSql = Join-Path $package 'supplement-service-bound-v4.sql'
$modulePath = Join-Path $package 'validation.psm1'
$relayPath = Join-Path $package 'relay.cjs'
$relayLauncherPath = Join-Path $package 'Pr50RelayOnce-v1.cjs'
$boundedPath = Join-Path $package 'BoundedChild.ps1'
$nodeExe = 'C:\Program Files\nodejs\node.exe'
$corePath = Join-Path $package 'MetadataExecution.psm1'
$ownerTeamAuthorizationModulePath = Join-Path $package 'OwnerTeamAuthorization.psm1'
$nativeClientModulePath = Join-Path $package 'NativePostgresClient.psm1'
$nativeStagingRoot = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\reader-password-operator-native-pg18.6-5.staging-dea8c956b92c46bb89c0e470126b768d'
$nativeArchivePath = Join-Path $nativeStagingRoot 'postgresql-18.6-5-windows-x64-binaries.zip'
$nativeBundleRoot = Join-Path $nativeStagingRoot 'native-pg18.6-5-verified-30be090b003446fa8bd4b9df85bc6a2e'
$nativeManifestPath = Join-Path $nativeBundleRoot 'native-client-manifest.sha256'
$nativeBinPath = Join-Path $nativeBundleRoot 'pgsql\bin'
$nativePsqlPath = Join-Path $nativeBinPath 'psql.exe'
$psqlExe = $nativePsqlPath
$stage = 'package'
$failureCode = 'METADATA_GATE_REJECTED'
$psqlStarted = $false
$psqlExit = $null
$relayReady = $false
$relayCleanup = $false
$relaySessionCompleted = $false
$journal = $null
$relayChild = $null
$attemptId = [Guid]::NewGuid().ToString('N')
$attemptPath = Join-Path $package ("attempt-$attemptId")
$result = 'STOP'

function Assert-Hash {
  param([string]$Path, [string]$Expected, [string]$Label)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf) -or
      (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -cne $Expected.ToUpperInvariant()) {
    throw "STOP: $Label hash or file mismatch."
  }
}

function Assert-PinnedEvidence {
  param([string]$Path, [string]$Sha, [string]$Label, [string]$CurrentUserSid)
  if ($Sha -notmatch '^[0-9A-Fa-f]{64}$') { throw "STOP: $Label independent hash missing." }
  [void](Assert-TqProtectedLocalFile -PathValue $Path -Label $Label -RepositoryRoot $repo -CurrentUserSid $CurrentUserSid)
  Assert-Hash -Path $Path -Expected $Sha -Label $Label
  $json = [IO.File]::ReadAllText($Path, [Text.UTF8Encoding]::new($false, $true))
  return OwnerTeamAuthorization\ConvertFrom-TqOwnerEvidenceJson -Json $json
}

function Assert-ServiceBoundTargetEvidence {
  param($Target)
  if ($null -eq $Target) { throw 'STOP: service-bound target evidence is invalid.' }
  $requiredProperties = @(
    'schemaVersion','projectId','environmentId','serviceId','deploymentId','proxyId',
    'domain','endpoint','proxyPort','applicationPort','syncStatus','database',
    'serverPort','tlsHostname','caDerSha256','sourceKind','verifiedUtc'
  )
  $actualProperties = @($Target.PSObject.Properties | ForEach-Object { $_.Name })
  if ($actualProperties.Count -ne $requiredProperties.Count) { throw 'STOP: service-bound target evidence fields are invalid.' }
  foreach ($name in $requiredProperties) {
    if ($actualProperties -cnotcontains $name) { throw 'STOP: service-bound target evidence fields are invalid.' }
  }
  foreach ($name in @('schemaVersion','proxyPort','applicationPort','serverPort')) {
    $value = $Target.$name
    if ($value -isnot [int] -and $value -isnot [long]) { throw 'STOP: service-bound target evidence types are invalid.' }
  }
  if ($Target.schemaVersion -ne 1 -or
      $Target.projectId -cne 'dd2c27df-22e4-4ee0-82dc-a1c510b07d0c' -or
      $Target.environmentId -cne 'f451f63b-55ed-46f5-abe3-53a439ac1fec' -or
      $Target.serviceId -cne '14626d99-748f-455c-ab2c-e5a66c00329a' -or
      $Target.deploymentId -cne '49d9afe7-65a3-4b82-bfa3-2cf36a2fcb6d' -or
      $Target.proxyId -cne '79a24026-8211-446d-8731-6265f32f317d' -or
      $Target.domain -cne 'ballast.proxy.rlwy.net' -or
      $Target.endpoint -cne 'ballast.proxy.rlwy.net:33969' -or
      $Target.proxyPort -ne 33969 -or $Target.applicationPort -ne 5432 -or
      $Target.syncStatus -cne 'ACTIVE' -or $Target.database -cne 'railway' -or
      $Target.serverPort -ne 5432 -or $Target.tlsHostname -cne 'localhost' -or
      $Target.caDerSha256 -cne '9A84D18ED0BB44450D38DA6F35A3C4E22AD68192A0C91A2C96DD16E5C17C04DF' -or
      $Target.sourceKind -cne 'railway-control-plane-describe-and-proxy') {
    throw 'STOP: Railway service-bound target does not match the reviewed production target.'
  }
  if ([string]$Target.verifiedUtc -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$') {
    throw 'STOP: Railway service-bound target evidence timestamp is invalid.'
  }
  try {
    $verifiedUtc = [DateTimeOffset]::Parse([string]$Target.verifiedUtc,
      [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::AssumeUniversal)
  } catch { throw 'STOP: Railway service-bound target evidence timestamp is invalid.' }
  if ($verifiedUtc -gt [DateTimeOffset]::UtcNow -or $verifiedUtc -lt [DateTimeOffset]::UtcNow.AddMinutes(-30)) {
    throw 'STOP: Railway service-bound target evidence is stale or invalid.'
  }
}

function Assert-ExactEvidence {
  param($Target, $Runtime, $AuthorityRecord, $Authorization)
  if ($ExpectedRuntimeRole -notmatch '^[a-z][a-z0-9_]{0,62}$') { throw 'STOP: runtime identity input is invalid.' }
  Assert-ServiceBoundTargetEvidence -Target $Target
  [void](OwnerTeamAuthorization\Assert-TqRuntimeRoleEvidence -Runtime $Runtime -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' -ExpectedRuntimeRole $ExpectedRuntimeRole -NowUtc [DateTimeOffset]::UtcNow)
  $bindings = [ordered]@{
    candidateSha = $sourceSha
    runnerSha256 = (Get-FileHash -LiteralPath $script:runnerPath -Algorithm SHA256).Hash
    coreSha256 = $coreSha
    ownerSqlSha256 = $ownerSqlSha
    supplementSqlSha256 = $supplementSha
    validatorSha256 = $moduleSha
    relaySha256 = $relaySha
    relayLauncherSha256 = '9C1A4B7A5F82AE28C3E475BDA46998941390D62E903DD250CCC6151D446D544C'
    boundedHelperSha256 = $boundedSha
    ownerTeamAuthorizationValidatorSha256 = $ownerTeamAuthorizationModuleSha
    nativeClientPath = $nativePsqlPath
    nativeClientBinPath = $nativeBinPath
    nativeClientArchivePath = $nativeArchivePath
    nativeClientManifestPath = $nativeManifestPath
    nativeClientArchiveSha256 = $nativeArchiveSha256
    nativeClientManifestSha256 = $nativeManifestSha256
    nativePsqlSha256 = $nativePsqlSha256
    nativeClientValidatorSha256 = $nativeClientModuleSha
    targetBindingScheme = 'RAILWAY_SERVICE_BOUND_V1'
    targetEvidenceSha256 = $TargetEvidenceSha256.ToUpperInvariant()
    runtimeRoleEvidenceSha256 = $RuntimeRoleEvidenceSha256.ToUpperInvariant()
    runtimeRole = $ExpectedRuntimeRole
    tlsMode = 'verify-full'
    readOnly = $true
  }
  [void](OwnerTeamAuthorization\Assert-TqOwnerTeamAuthorization -AuthorityRecord $AuthorityRecord -SessionAuthorization $Authorization -Bindings $bindings -AuthorityEvidenceSha256 $AuthorityBasisEvidenceSha256 -AuthorityRecordSha256 $OwnerTeamAuthorityRecordSha256 -NowUtc [DateTimeOffset]::UtcNow)
}
function Protect-LocalDirectoryAcl {
  param([string]$PathValue)
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = Get-Acl -LiteralPath $PathValue -ErrorAction Stop
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  $acl.SetOwner($userSid)
  foreach ($sid in @($userSid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
      [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,
      [Security.AccessControl.FileSystemRights]::FullControl,
      [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit,
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow)
    [void]$acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $PathValue -AclObject $acl -ErrorAction Stop
}

try {
  if (-not $RunOwnerTeamAuthorizedMetadata -or $Confirmation -cne 'RUN-ONE-OWNER-TEAM-PR50-METADATA-SESSION') {
    throw 'STOP: explicit session confirmation is required.'
  }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if (-not $AuthorizationRecordPath -or -not $OwnerTeamAuthorityRecordPath -or -not $AuthorityBasisEvidencePath -or -not $TargetEvidencePath -or -not $RuntimeRoleEvidencePath) { throw 'METADATA_AUTHORIZATION_MISSING' }
  Assert-Hash -Path $modulePath -Expected $moduleSha -Label 'connection validator'
  Assert-Hash -Path $boundedPath -Expected $boundedSha -Label 'bounded process helper'
  Import-Module -Name $modulePath -Force -ErrorAction Stop
  Assert-Hash -Path $ownerTeamAuthorizationModulePath -Expected $ownerTeamAuthorizationModuleSha -Label 'Owner/Team authorization validator'
  Import-Module -Name $ownerTeamAuthorizationModulePath -Force -ErrorAction Stop
  Assert-Hash -Path $nativeClientModulePath -Expected $nativeClientModuleSha -Label 'verified PostgreSQL native client validator'
  Import-Module -Name Microsoft.PowerShell.Security -ErrorAction Stop
  Import-Module -Name $nativeClientModulePath -Force -ErrorAction Stop
  . $boundedPath
  Assert-Hash -Path $corePath -Expected $coreSha -Label 'shared execution core'
  Import-Module $corePath -Force -ErrorAction Stop
  Assert-PreflightDirectory -PathValue $package -CurrentUserSid $sid
  foreach ($binding in @(
    @($ownerSql, $ownerSqlSha, 'service-bound owner V3 SQL'),
    @($supplementSql, $supplementSha, 'service-bound supplement V4 SQL'),
    @($modulePath, $moduleSha, 'connection validator'),
    @($relayPath, $relaySha, 'loopback relay'),
    @($boundedPath, $boundedSha, 'bounded process helper'),
    @($corePath, $coreSha, 'shared execution core'),
    @($ownerTeamAuthorizationModulePath, $ownerTeamAuthorizationModuleSha, 'Owner/Team authorization validator'),
    @($nativeClientModulePath, $nativeClientModuleSha, 'verified PostgreSQL native client validator')
  )) {
    [void](Assert-TqProtectedLocalFile -PathValue $binding[0] -Label $binding[2] -RepositoryRoot $repo -CurrentUserSid $sid)
    Assert-Hash -Path $binding[0] -Expected $binding[1] -Label $binding[2]
  }
  [void](Assert-TqProtectedLocalFile -PathValue $relayLauncherPath -Label 'single-session launcher' -RepositoryRoot $repo -CurrentUserSid $sid)
  Assert-Hash -Path $relayLauncherPath -Expected '9C1A4B7A5F82AE28C3E475BDA46998941390D62E903DD250CCC6151D446D544C' -Label 'single-session launcher'
  Assert-TqNoAmbientPgOverrides
  $head = (& git -C $repo rev-parse HEAD 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $head -cne $sourceSha) { throw 'STOP: PR50 candidate source pin mismatch.' }
  & git -C $repo diff --quiet HEAD --
  if ($LASTEXITCODE -ne 0) { throw 'STOP: PR50 tracked working tree is dirty.' }
  & git -C $repo diff --cached --quiet
  if ($LASTEXITCODE -ne 0) { throw 'STOP: PR50 index is dirty.' }
  [void](Assert-TqProtectedLocalFile -PathValue $serviceFile -Label 'administrator service file' -RepositoryRoot $repo -CurrentUserSid $sid)
  [void](Assert-TqProtectedLocalFile -PathValue $passFile -Label 'administrator passfile' -RepositoryRoot $repo -CurrentUserSid $sid)
  [void](Assert-TqProtectedLocalFile -PathValue $ca -Label 'production root CA' -RepositoryRoot $repo -CurrentUserSid $sid)
  $service = ConvertFrom-TqPgServiceFileText -Text ([IO.File]::ReadAllText($serviceFile, [Text.UTF8Encoding]::new($false, $true)))
  Assert-TqPgServiceSettings -Service $service -ExpectedServiceName 'tq_admin_identity' -ExpectedDatabase 'railway' -ExpectedRole 'postgres' -ExpectedTunnelPort 55432 -ExpectedCaPath $ca
  [void](Assert-TqPgPassfileContentMatchesService -Text ([IO.File]::ReadAllText($passFile, [Text.UTF8Encoding]::new($false, $true))) -Service $service)
  Assert-TqPinnedPostgresRootCertificate -Metadata (Get-TqRootCertificateMetadata -CertificatePath $ca)
  $nativeClient = Assert-TqVerifiedNativePostgresClient -ArchivePath $nativeArchivePath -ExpectedArchivePath $nativeArchivePath -ManifestPath $nativeManifestPath -ExpectedManifestPath $nativeManifestPath -ExpectedManifestSha256 $nativeManifestSha256 -ExpectedArchiveSha256 $nativeArchiveSha256 -BinPath $nativeBinPath -ExpectedBinPath $nativeBinPath -ExpectedPsqlSha256 $nativePsqlSha256 -RequiredVersion 'psql (PostgreSQL) 18.6' -RepositoryRoot $repo
  [void](Assert-TqNativePostgresClientAcl -ArchivePath $nativeArchivePath -ManifestPath $nativeManifestPath -BundleRoot $nativeBundleRoot -BinPath $nativeBinPath -CurrentUserSid $sid)
  if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) { throw 'STOP: pinned Node runtime missing.' }
  if (((Get-Item -LiteralPath $nodeExe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'STOP: Node runtime path is a reparse point.' }
  $psqlExe = $nativeClient.PsqlPath
  $nodeVersion = (& $nodeExe --version 2>$null | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v\d+\.') { throw 'STOP: Node runtime check failed.' }
  if (-not $RunOwnerTeamAuthorizedMetadata) {
    Write-Output 'PR50_RUNNER_PACKAGE=PASS'
    Write-Output 'PRODUCTION_CONNECTION=NOT_ATTEMPTED'
    exit 0
  }

  $stage = 'execution-gates'
  $volume = Get-BitLockerVolume -MountPoint 'C:' -ErrorAction Stop
  if ($volume.VolumeStatus -ne 'FullyEncrypted' -or $volume.ProtectionStatus -ne 'On' -or $volume.EncryptionPercentage -ne 100) {
    throw 'STOP: protected volume is not fully encrypted.'
  }
  $target = Assert-PinnedEvidence -Path $TargetEvidencePath -Sha $TargetEvidenceSha256 -Label 'target evidence' -CurrentUserSid $sid
  $runtime = Assert-PinnedEvidence -Path $RuntimeRoleEvidencePath -Sha $RuntimeRoleEvidenceSha256 -Label 'runtime role evidence' -CurrentUserSid $sid
  $ownerAuthority = Assert-PinnedEvidence -Path $OwnerTeamAuthorityRecordPath -Sha $OwnerTeamAuthorityRecordSha256 -Label 'Owner/Team authority record' -CurrentUserSid $sid
  $authorization = Assert-PinnedEvidence -Path $AuthorizationRecordPath -Sha $AuthorizationRecordSha256 -Label 'owner authorization record' -CurrentUserSid $sid
  [void](Assert-TqProtectedLocalFile -PathValue $AuthorityBasisEvidencePath -Label 'Owner authority basis evidence' -RepositoryRoot $repo -CurrentUserSid $sid)
  Assert-Hash -Path $AuthorityBasisEvidencePath -Expected $AuthorityBasisEvidenceSha256 -Label 'Owner authority basis evidence'
  Assert-ExactEvidence -Target $target -Runtime $runtime -AuthorityRecord $ownerAuthority -Authorization $authorization
  if (-not (Test-LoopbackPortAvailable -Port 55432)) { throw 'STOP: exclusive loopback port unavailable.' }
  $attemptMarker = Join-Path $package ("$($authorization.attemptId).consumed")
  if (Test-Path -LiteralPath $attemptMarker) { throw 'STOP: authorization attempt is already consumed.' }
  New-Item -ItemType Directory -Path $attemptPath -ErrorAction Stop | Out-Null
  # Inherit then immediately replace; no content is written before the DACL is verified.
  Protect-LocalDirectoryAcl -PathValue $attemptPath
  Assert-PreflightDirectory -PathValue $attemptPath -CurrentUserSid $sid
  $journalPath = Join-Path $attemptPath 'journal.jsonl'
  New-CreateNewFile -PathValue $journalPath -ProtectAcl
  $stream = [IO.File]::Open($journalPath, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  $journal = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
  $journal.AutoFlush = $true
  Write-JournalEvent -Writer $journal -Event 'validated' -Data @{ sourceSha=$sourceSha; ownerSqlSha=$ownerSqlSha; supplementSha=$supplementSha; tls='verify-full'; readOnly=$true; authorityMode='OWNER_TEAM_EMERGENCY_V1'; independentTechnicalApprovalAuthenticated=$false; targetEvidenceSha=$TargetEvidenceSha256; runtimeRoleEvidenceSha=$RuntimeRoleEvidenceSha256 }

  $stage = 'attempt-consumption'
  New-CreateNewFile -PathValue $attemptMarker -ProtectAcl
  [IO.File]::WriteAllText($attemptMarker, "attempt=$($authorization.attemptId)`n", [Text.UTF8Encoding]::new($false))
  Write-JournalEvent -Writer $journal -Event 'authorization-consumed' -Data @{ attemptId=$authorization.attemptId; authorityMode='OWNER_TEAM_EMERGENCY_V1'; psqlStarted=$false }

  $stage = 'relay-start'
  $relayChild = Start-BoundedChild -FilePath $nodeExe -Arguments @($relayLauncherPath) -WorkingDirectory $package -RedirectStandardInput
  if (-not $relayChild.Started) { throw 'STOP: relay process start failed.' }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  while ($watch.ElapsedMilliseconds -lt 15000 -and -not $relayChild.HasExited) {
    if ($relayChild.GetStdoutSnapshot().Contains('RELAY_READY')) { $relayReady = $true; break }
    Start-Sleep -Milliseconds 100
  }
  if (-not $relayReady) { throw 'STOP: relay readiness was not established.' }
  Write-JournalEvent -Writer $journal -Event 'relay-ready' -Data @{ bind='127.0.0.1:55432'; maxSessions=1 }

  $stage = 'metadata-sql'
  Write-JournalEvent -Writer $journal -Event 'psql-launch-requested' -Data @{ sessions=1; readOnly=$true }
  $psqlResult = MetadataExecution\Invoke-MetadataExecution -PsqlPath $psqlExe -WorkingDirectory $package -ServiceFile $serviceFile -PassFile $passFile -ServiceName 'tq_admin_identity' -Database 'railway' -Role 'postgres' -ServerPort $target.serverPort -RuntimeRole $ExpectedRuntimeRole -UseServiceBoundTarget -SqlFiles @($ownerSql,$supplementSql) -SqlHashes @($ownerSqlSha,$supplementSha)
  $psqlExit=$psqlResult.ExitCode
  $psqlStarted=[bool]$psqlResult.Started
  Write-JournalEvent -Writer $journal -Event 'metadata-complete' -Data @{ exitCode=$psqlExit; outputComplete=$true }
  $outputPath=Join-Path $attemptPath 'stdout.txt'
  New-CreateNewFile -PathValue $outputPath -ProtectAcl
  [IO.File]::WriteAllText($outputPath,$psqlResult.Stdout,[Text.UTF8Encoding]::new($false))
  $result = 'PASS'
} catch {
  if ($_.Exception.Data.Contains('PsqlStarted')) { $psqlStarted=[bool]$_.Exception.Data['PsqlStarted'] }
  if ($_.Exception.Data.Contains('PsqlExitCode')) { $psqlExit=$_.Exception.Data['PsqlExitCode'] }
  if ($_.Exception.Message -cmatch '^METADATA_[A-Z_]+$') { $failureCode=$_.Exception.Message }
  if ($journal) { try { Write-JournalEvent -Writer $journal -Event 'stop' -Data @{ stage=$stage; psqlStarted=$psqlStarted } } catch {} }
} finally {
  if ($relayChild -and $relayChild.Started) {
    if (-not $relayChild.WaitForExit(1000)) {
      if ($relayChild.SendInputLine('STOP')) { [void]$relayChild.CloseInput() }
    }
    $relayResult = Wait-BoundedChild -Child $relayChild -TimeoutMilliseconds 12000
    $relayCleanup = $relayResult.Terminated -and $relayResult.OutputComplete -and
      $relayResult.Stdout.Contains('CLEANUP_COMPLETE') -and
      (Test-LoopbackPortAvailable -Port 55432)
    $relaySessionCompleted = $relayResult.Stdout.Contains('RELAY_RESULT=completed:1')
    if ($journal) {
      try { Write-JournalEvent -Writer $journal -Event 'relay-cleanup' -Data @{ exited=$relayResult.Terminated; outputComplete=$relayResult.OutputComplete; cleanup=$relayCleanup; sessionCompleted=$relaySessionCompleted } } catch { $relayCleanup=$false }
    }
  }
  if ($journal) {
    try { Write-JournalEvent -Writer $journal -Event 'final' -Data @{ result=$result; relayCleanup=$relayCleanup; sessionCompleted=$relaySessionCompleted } }
    catch { $result='STOP' }
    try { $journal.Dispose() } catch { $result='STOP' }
  }
}
if ($result -eq 'PASS' -and $relayCleanup -and $relaySessionCompleted) {
  Write-Output 'PR50_OWNER_TEAM_METADATA_SESSION=PASS'
  Write-Output 'CATALOG_OUTPUT=PROTECTED_REVIEW_REQUIRED'
  Write-Output 'RELAY_CLEANUP=PASS'
  exit 0
}
Write-Output 'PR50_OWNER_TEAM_METADATA_SESSION=STOP'
Write-Output "FAILURE_CODE=$failureCode"
Write-Output "STAGE=$stage"
Write-Output "PSQL_STARTED=$($psqlStarted.ToString().ToUpperInvariant())"
if ($null -ne $psqlExit) { Write-Output "PSQL_EXIT_CODE=$psqlExit" }
Write-Output "RELAY_CLEANUP=$($relayCleanup.ToString().ToUpperInvariant())"
exit 1
