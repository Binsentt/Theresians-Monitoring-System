[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{32}$')][string]$AttemptId,
  [Parameter(Mandatory=$true)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ProposalSha256,
  [Parameter(Mandatory=$true)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ExpectedActivationHelperSha256,
  [Parameter(Mandatory=$true)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ExpectedActivationModuleSha256
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$script:package = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pr50-combined-metadata-runner-v4-owner-team'
$script:activationPackageRoot = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pr50-owner-team-activation-v1'
$script:sourceRepo = 'C:\Users\vince\Documents\Capstone-Project\Theresian''s Quest- Web\.worktrees\emergency-pre026-current-main-20261129'
$script:runnerWorktree = 'C:\Users\vince\Documents\Capstone-Project\Theresian''s Quest- Web\.worktrees\owner-team-authority-mode-20261201'
$script:expectedWebsiteSha = '72698104cc586995a49296db218ee4fd2d5390eb'
$script:expectedRunnerSourceSha = '66583caefab23a54b560750331b9edc38985e1cc'
$script:ownerSqlSha = '2B83C9655784A2C27A36D4C2EC0FC0C341EB51F993CCFFB603B8A32762378809'
$script:supplementSqlSha = '130031A58E4C9FAD697DCFB74C6A35D83CEA012C051A1949DFEE269642618C3B'
$script:runnerSha = '4C082AFB081C63F39DAD96D763EB7045C3FA78B7BB4F798B6AD217B1EC1831E9'
$script:coreSha = '8913F04CAD0489CA35C4B04E22809029CFBC796AB25B4C683BA9D131E4FDC5A8'
$script:validatorSha = 'BCC733DF006A93352D4066CEA17829C82E297B7C723482474BDD0AC6522C8145'
$script:relaySha = '9F670556BFA89F12706C47CC84A01F9B7600B3C27CA0EBCFFF893D53CC26347E'
$script:relayLauncherSha = '9C1A4B7A5F82AE28C3E475BDA46998941390D62E903DD250CCC6151D446D544C'
$script:boundedSha = '6787FCD42ABAFA433967B028647CA45105933F1B4179CD31BA72A28A6C793442'
$script:authValidatorSha = 'D8432E59051D03B1DB0AB1947D3ADB15E776EFB90185943B18644B44EB0B3262'
$script:nativeValidatorSha = '5015FB2EAB0F9CBEB573AF2DC94BC6EA3D96BD0E591C47B51311D887AA27A8EB'
$script:nativeRoot = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\reader-password-operator-native-pg18.6-5.staging-dea8c956b92c46bb89c0e470126b768d'
$script:nativeBundle = Join-Path $script:nativeRoot 'native-pg18.6-5-verified-30be090b003446fa8bd4b9df85bc6a2e'
$script:nativeArchive = Join-Path $script:nativeRoot 'postgresql-18.6-5-windows-x64-binaries.zip'
$script:nativeManifest = Join-Path $script:nativeBundle 'native-client-manifest.sha256'
$script:nativeBin = Join-Path $script:nativeBundle 'pgsql\bin'
$script:nativePsql = Join-Path $script:nativeBin 'psql.exe'
$script:nativeArchiveSha = 'E2246BA91D22345BC3D017586C09EDE52D9DF180B1EEB480F050445F1CAD84E2'
$script:nativeManifestSha = 'A67C9811F6C42F2BD34C662C9BBD86709D64692EE0711C44A5500BE6B857B5C9'
$script:nativePsqlSha = 'FDE952534F520909C02DB04675588ECB1DA8D618B6E5C93E106F42A752DAF720'
$script:nativeClientValidatorSha = $script:nativeValidatorSha
$script:currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$script:systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$script:adminSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$script:authModule = Join-Path $script:package 'OwnerTeamAuthorization.psm1'
$script:runnerPath = Join-Path $script:package 'Invoke-OwnerTeamProductionMetadata.ps1'
$script:proposalHelper = Join-Path $script:package 'Prepare-OwnerTeamMetadataProposal-20261202-v2.ps1'
$script:proposalHelperSha = '766C28A9C9278F89690E34F0C8F652B0FA97D1FF730F2F3F824D2C0B5724A0FD'
$script:proposalPath = Join-Path (Join-Path $script:package ('authorization-proposal-' + $AttemptId)) 'authorization-proposal-not-executable.json'
$script:proposalDirectory = Split-Path -Parent $script:proposalPath
$script:activationModulePath = Join-Path $PSScriptRoot 'OwnerTeamActivation.psm1'
$script:nativeClientModulePath = Join-Path $script:package 'NativePostgresClient.psm1'
$script:activationFinalDirectory = Join-Path (Join-Path $script:package 'activated-attempts') $AttemptId
$script:stageDirectory = $null
$script:publishAttempted = $false
$script:published = $false
$script:activationError = $null
$script:stageCleanupFailed = $false

function Stop-Activation([string]$Code) {
  throw ('ACTIVATION_STOP:' + $Code)
}

function Get-FileHashUpper([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Stop-Activation 'PINNED_FILE_MISSING' }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant()
}

function Get-StrictUtf8Text([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Stop-Activation 'EVIDENCE_MISSING' }
  $bytes = [IO.File]::ReadAllBytes($Path)
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191) { Stop-Activation 'EVIDENCE_BOM' }
  try { return [Text.UTF8Encoding]::new($false,$true).GetString($bytes) }
  catch { Stop-Activation 'EVIDENCE_UTF8_INVALID' }
}

function Assert-PreImportProtectedPath([string]$Path,[bool]$Directory,[string]$ExpectedSha256,[string]$HashFailureCode) {
  $full = [IO.Path]::GetFullPath($Path)
  $root = [IO.Path]::GetPathRoot($full)
  $current = $root
  foreach ($part in $full.Substring($root.Length).Split([IO.Path]::DirectorySeparatorChar,[StringSplitOptions]::RemoveEmptyEntries)) {
    $current = Join-Path $current $part
    if (-not (Test-Path -LiteralPath $current)) { Stop-Activation 'PROTECTED_PATH_MISSING' }
    $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { Stop-Activation 'REPARSE_POINT' }
  }
  $target = Get-Item -LiteralPath $full -Force -ErrorAction Stop
  if (($Directory -and -not $target.PSIsContainer) -or (-not $Directory -and $target.PSIsContainer)) { Stop-Activation 'PROTECTED_PATH_TYPE_INVALID' }
  $acl = Get-Acl -LiteralPath $full -ErrorAction Stop
  $ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $ownerSid) { Stop-Activation 'ACL_NOT_PROTECTED' }
  $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne 3) { Stop-Activation 'ACL_RULE_COUNT' }
  $allowed = @($ownerSid,'S-1-5-18','S-1-5-32-544')
  $actualIdentities = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
  if (($actualIdentities -join '|') -cne (($allowed | Sort-Object -Unique) -join '|')) { Stop-Activation 'ACL_IDENTITY_SET_INVALID' }
  foreach ($rule in $rules) {
    if ($rule.IsInherited -or $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        $rule.IdentityReference.Value -cnotin $allowed) { Stop-Activation 'ACL_RULE_INVALID' }
  }
  if ($ExpectedSha256 -and (Get-FileHashUpper $full) -cne $ExpectedSha256.ToUpperInvariant()) { Stop-Activation $HashFailureCode }
}

function Import-PinnedV4Checks {
  $actual = Get-FileHashUpper $script:proposalHelper
  if ($actual -cne $script:proposalHelperSha) { Stop-Activation 'PROPOSAL_HELPER_HASH_MISMATCH' }
  $tokens = $null
  $parseErrors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($script:proposalHelper,[ref]$tokens,[ref]$parseErrors)
  if ($parseErrors.Count -ne 0) { Stop-Activation 'PROPOSAL_HELPER_PARSE_FAILED' }
  $names = @('Stop-Helper','Assert-FileSha','Assert-NoReparseChain','Assert-RestrictedAcl','Read-StrictJson','Assert-ExactFields','Parse-StrictUtc','Assert-AuthorityBasis','Assert-ProductionPins','Assert-ProductionTarget')
  $definitions = New-Object 'System.Collections.Generic.List[string]'
  foreach ($name in $names) {
    $nodes = @($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
    if ($nodes.Count -ne 1) { Stop-Activation 'V4_VALIDATOR_FUNCTION_MISSING' }
    $definitions.Add($nodes[0].Extent.Text)
  }
  return [scriptblock]::Create(($definitions -join "`r`n`r`n"))
}

function Assert-OwnerProcessContext {
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { Stop-Activation 'WINDOWS_REQUIRED' }
  $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
  $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  try {
    $drive = [IO.DriveInfo]::new('C:\')
    $volumes = @(Get-BitLockerVolume -MountPoint 'C:' -ErrorAction Stop)
  } catch {
    Stop-Activation 'BITLOCKER_OR_VOLUME_QUERY_FAILED'
  }
  if ($volumes.Count -ne 1) { Stop-Activation 'BITLOCKER_VOLUME_AMBIGUOUS' }
  [void](Assert-TqOwnerActivationContext -IsWindows $true -PowerShellVersion $PSVersionTable.PSVersion -IsElevated $isAdmin -FileSystem $drive.DriveFormat -BitLockerVolumeStatus ([string]$volumes[0].VolumeStatus) -BitLockerProtectionStatus ([string]$volumes[0].ProtectionStatus) -EncryptionPercentage ([int]$volumes[0].EncryptionPercentage))
}

function Get-ValidatedProposalState {
  Assert-OwnerProcessContext
  if (-not ([IO.Path]::GetFullPath($PSScriptRoot)).Equals([IO.Path]::GetFullPath($script:activationPackageRoot),[StringComparison]::OrdinalIgnoreCase)) {
    Stop-Activation 'ACTIVATION_PACKAGE_PATH_MISMATCH'
  }
  [void](Assert-TqOwnerActivationPath -Path $script:activationPackageRoot -Directory $true)
  [void](Assert-TqOwnerActivationPath -Path $PSCommandPath -Directory $false)
  [void](Assert-TqOwnerActivationPath -Path $script:activationModulePath -Directory $false)
  [void](Assert-TqOwnerActivationPath -Path $script:nativeClientModulePath -Directory $false)
  if ((Get-FileHashUpper $PSCommandPath) -cne $ExpectedActivationHelperSha256.ToUpperInvariant()) { Stop-Activation 'ACTIVATION_HELPER_HASH_MISMATCH' }
  if ((Get-FileHashUpper $script:activationModulePath) -cne $ExpectedActivationModuleSha256.ToUpperInvariant()) { Stop-Activation 'ACTIVATION_MODULE_HASH_MISMATCH' }
  if ((Get-FileHashUpper $script:nativeClientModulePath) -cne $script:nativeValidatorSha) { Stop-Activation 'NATIVE_VALIDATOR_HASH_MISMATCH' }
  [void](Assert-TqOwnerActivationPath -Path $script:package -Directory $true)
  Assert-ProductionPins
  if (-not (Test-Path -LiteralPath $script:proposalPath -PathType Leaf)) { Stop-Activation 'PROPOSAL_MISSING' }
  [void](Assert-TqOwnerActivationPath -Path $script:proposalDirectory -Directory $true)
  [void](Assert-TqOwnerActivationPath -Path $script:proposalPath -Directory $false)
  $expectedProposalFiles = @('authority-basis-evidence.json','authorization-proposal-not-executable.json','runtime-role-evidence.json','target-evidence.json')
  $actualProposalFiles = @(Get-ChildItem -LiteralPath $script:proposalDirectory -File -Force | Select-Object -ExpandProperty Name | Sort-Object)
  if (($actualProposalFiles -join '|') -cne (($expectedProposalFiles | Sort-Object) -join '|')) { Stop-Activation 'PROPOSAL_DIRECTORY_CONTENTS_INVALID' }
  $proposalRaw = Get-StrictUtf8Text $script:proposalPath
  $actualProposalSha = Get-FileHashUpper $script:proposalPath
  if ($actualProposalSha -cne $ProposalSha256.ToUpperInvariant()) { Stop-Activation 'PROPOSAL_HASH_MISMATCH' }
  $proposal = Read-StrictJson $script:proposalPath $true
  $proposalFields = @('schemaVersion','proposalStatus','ownerConfirmationReceived','productionExecutionPerformed','productionConnectionPerformed','psqlStarted','attemptId','expiresUtc','authorityRecordSha256','sessionAuthorizationSha256','targetEvidenceSha256','runtimeRoleEvidenceSha256','authorityBasisEvidenceSha256','ownerTeamAuthorityRecordBase64','oneUseSessionAuthorizationBase64','residualRiskAcceptedProposed','residualRiskAcceptancePending','institutionalMandateClaimed','independentTechnicalApprovalAuthenticated','independentTechnicalApprovalAcknowledgement','scope')
  Assert-ExactFields $proposal $proposalFields 'PROPOSAL_FIELDS_INVALID'
  if ($proposal.scope -cne 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1' -or $proposal.attemptId -cne $AttemptId) { Stop-Activation 'ATTEMPT_OR_SCOPE_MISMATCH' }
  $targetPath = Join-Path $script:proposalDirectory 'target-evidence.json'
  $runtimePath = Join-Path $script:proposalDirectory 'runtime-role-evidence.json'
  $basisPath = Join-Path $script:proposalDirectory 'authority-basis-evidence.json'
  foreach ($path in @($targetPath,$runtimePath,$basisPath)) { [void](Assert-TqOwnerActivationPath -Path $path -Directory $false) }
  $targetSha = Get-FileHashUpper $targetPath
  $runtimeSha = Get-FileHashUpper $runtimePath
  $basisSha = Get-FileHashUpper $basisPath
  if ($targetSha -cne $proposal.targetEvidenceSha256 -or $runtimeSha -cne $proposal.runtimeRoleEvidenceSha256 -or $basisSha -cne $proposal.authorityBasisEvidenceSha256) {
    Stop-Activation 'EVIDENCE_HASH_MISMATCH'
  }
  $target = Read-StrictJson $targetPath $true
  $runtime = Read-StrictJson $runtimePath $true
  $basis = Read-StrictJson $basisPath $true
  Assert-ProductionTarget $target
  Assert-AuthorityBasis $basis ([DateTimeOffset]::UtcNow)
  [void](OwnerTeamAuthorization\Assert-TqRuntimeRoleEvidence -Runtime $runtime -ExpectedWebsiteServiceId 'efe9f84c-7d05-4698-be00-452c22b47ec7' -ExpectedRuntimeRole 'postgres' -NowUtc ([DateTimeOffset]::UtcNow))
  $authorityBytes = [Convert]::FromBase64String([string]$proposal.ownerTeamAuthorityRecordBase64)
  $sessionBytes = [Convert]::FromBase64String([string]$proposal.oneUseSessionAuthorizationBase64)
  $authorityJson = [Text.UTF8Encoding]::new($false,$true).GetString($authorityBytes)
  $sessionJson = [Text.UTF8Encoding]::new($false,$true).GetString($sessionBytes)
  if (($authorityBytes.Length -ge 3 -and $authorityBytes[0] -eq 239 -and $authorityBytes[1] -eq 187 -and $authorityBytes[2] -eq 191) -or
      ($sessionBytes.Length -ge 3 -and $sessionBytes[0] -eq 239 -and $sessionBytes[1] -eq 187 -and $sessionBytes[2] -eq 191)) {
    Stop-Activation 'EMBEDDED_RECORD_BOM'
  }
  $authority = OwnerTeamAuthorization\ConvertFrom-TqOwnerEvidenceJson -Json $authorityJson
  $session = OwnerTeamAuthorization\ConvertFrom-TqOwnerEvidenceJson -Json $sessionJson
  $now = [DateTimeOffset]::UtcNow
  [void](Assert-TqOwnerActivationProposal -Proposal $proposal -AuthorityRecord $authority -SessionAuthorization $session -ExpectedAttemptId $AttemptId -ExpectedProposalSha256 $ProposalSha256 -ActualProposalSha256 $actualProposalSha -AuthorityRecordJson $authorityJson -SessionAuthorizationJson $sessionJson -NowUtc $now -Mode 'Production')
  [void](Assert-TqOwnerActivationWindow -CreatedUtc $authority.createdUtc -EvidenceUtc @([string]$target.verifiedUtc,[string]$runtime.verifiedUtc,[string]$basis.capturedUtc) -ExpiresUtc $authority.expiresUtc -NowUtc $now)
  $bindings = [ordered]@{
    candidateSha = $script:expectedWebsiteSha
    runnerSha256 = $script:runnerSha
    coreSha256 = $script:coreSha
    ownerSqlSha256 = $script:ownerSqlSha
    supplementSqlSha256 = $script:supplementSqlSha
    validatorSha256 = $script:validatorSha
    relaySha256 = $script:relaySha
    relayLauncherSha256 = $script:relayLauncherSha
    boundedHelperSha256 = $script:boundedSha
    ownerTeamAuthorizationValidatorSha256 = $script:authValidatorSha
    nativeClientPath = $script:nativePsql
    nativeClientBinPath = $script:nativeBin
    nativeClientArchivePath = $script:nativeArchive
    nativeClientManifestPath = $script:nativeManifest
    nativeClientArchiveSha256 = $script:nativeArchiveSha
    nativeClientManifestSha256 = $script:nativeManifestSha
    nativePsqlSha256 = $script:nativePsqlSha
    nativeClientValidatorSha256 = $script:nativeClientValidatorSha
    targetBindingScheme = 'RAILWAY_SERVICE_BOUND_V1'
    targetEvidenceSha256 = $targetSha
    runtimeRoleEvidenceSha256 = $runtimeSha
    runtimeRole = 'postgres'
    tlsMode = 'verify-full'
    readOnly = $true
  }
  [void](OwnerTeamAuthorization\Assert-TqOwnerTeamAuthorization -AuthorityRecord $authority -SessionAuthorization $session -Bindings $bindings -AuthorityEvidenceSha256 $basisSha -AuthorityRecordSha256 $proposal.authorityRecordSha256 -NowUtc $now -ConsumedAttemptMarkerPath (Join-Path $script:package ('attempt-' + $AttemptId)))
  [void](NativePostgresClient\Assert-TqVerifiedNativePostgresClient -ArchivePath $script:nativeArchive -ExpectedArchivePath $script:nativeArchive -ManifestPath $script:nativeManifest -ExpectedManifestPath $script:nativeManifest -ExpectedManifestSha256 $script:nativeManifestSha -ExpectedArchiveSha256 $script:nativeArchiveSha -BinPath $script:nativeBin -ExpectedBinPath $script:nativeBin -ExpectedPsqlSha256 $script:nativePsqlSha -RequiredVersion 'psql (PostgreSQL) 18.6' -RepositoryRoot $script:sourceRepo)
  [void](NativePostgresClient\Assert-TqNativePostgresClientAcl -ArchivePath $script:nativeArchive -ManifestPath $script:nativeManifest -BundleRoot $script:nativeBundle -BinPath $script:nativeBin -CurrentUserSid $script:currentSid.Value)
  [void](Assert-TqOwnerActivationOneUse -PackageRoot $script:package -AttemptId $AttemptId)
  return [pscustomobject]@{
    Proposal = $proposal
    Authority = $authority
    Session = $session
    AuthorityJson = $authorityJson
    SessionJson = $sessionJson
    ProposalSha256 = $actualProposalSha
    AuthoritySha256 = [string]$proposal.authorityRecordSha256
    SessionSha256 = [string]$proposal.sessionAuthorizationSha256
    TargetSha256 = $targetSha
    RuntimeSha256 = $runtimeSha
    AuthorityBasisSha256 = $basisSha
  }
}

try {
  if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { Stop-Activation 'WINDOWS_POWERSHELL_51_REQUIRED' }
  if (-not (Test-Path -LiteralPath $script:activationPackageRoot -PathType Container)) { Stop-Activation 'ACTIVATION_PACKAGE_NOT_STAGED' }
  if (-not (Test-Path -LiteralPath $script:package -PathType Container)) { Stop-Activation 'V4_PACKAGE_MISSING' }
  if (-not ([IO.Path]::GetFullPath($PSScriptRoot)).Equals([IO.Path]::GetFullPath($script:activationPackageRoot),[StringComparison]::OrdinalIgnoreCase)) { Stop-Activation 'ACTIVATION_PACKAGE_PATH_MISMATCH' }
  Assert-PreImportProtectedPath -Path $script:activationPackageRoot -Directory $true -ExpectedSha256 '' -HashFailureCode 'UNUSED'
  Assert-PreImportProtectedPath -Path $PSCommandPath -Directory $false -ExpectedSha256 $ExpectedActivationHelperSha256 -HashFailureCode 'ACTIVATION_HELPER_HASH_MISMATCH'
  Assert-PreImportProtectedPath -Path $script:activationModulePath -Directory $false -ExpectedSha256 $ExpectedActivationModuleSha256 -HashFailureCode 'ACTIVATION_MODULE_HASH_MISMATCH'
  Assert-PreImportProtectedPath -Path $script:package -Directory $true -ExpectedSha256 '' -HashFailureCode 'UNUSED'
  Assert-PreImportProtectedPath -Path $script:authModule -Directory $false -ExpectedSha256 $script:authValidatorSha -HashFailureCode 'AUTH_VALIDATOR_HASH_MISMATCH'
  Assert-PreImportProtectedPath -Path $script:nativeClientModulePath -Directory $false -ExpectedSha256 $script:nativeValidatorSha -HashFailureCode 'NATIVE_VALIDATOR_HASH_MISMATCH'
  [void](Import-Module -Name $script:activationModulePath -Force -ErrorAction Stop)
  [void](Assert-TqOwnerActivationPath -Path $script:activationPackageRoot -Directory $true)
  [void](Assert-TqOwnerActivationPath -Path $script:package -Directory $true)
  [void](Import-Module -Name $script:authModule -Force -ErrorAction Stop)
  [void](Import-Module -Name $script:nativeClientModulePath -Force -ErrorAction Stop)
  $v4Checks = Import-PinnedV4Checks
  . $v4Checks
  Assert-ProductionPins
  $initialState = Get-ValidatedProposalState
  $confirmationText = Get-TqOwnerActivationConfirmationText -AttemptId $AttemptId -ProposalSha256 $ProposalSha256 -ActivationHelperSha256 $ExpectedActivationHelperSha256 -ActivationModuleSha256 $ExpectedActivationModuleSha256
  Write-Output ('ATTEMPT_ID=' + $AttemptId)
  Write-Output ('PROPOSAL_SHA256=' + $ProposalSha256.ToUpperInvariant())
  Write-Output ('ACTIVATION_HELPER_SHA256=' + $ExpectedActivationHelperSha256.ToUpperInvariant())
  Write-Output ('ACTIVATION_MODULE_SHA256=' + $ExpectedActivationModuleSha256.ToUpperInvariant())
  Write-Output ('SCOPE=ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1')
  Write-Output 'INDEPENDENT_TECHNICAL_APPROVAL_AUTHENTICATED=FALSE'
  Write-Output 'INSTITUTIONAL_MANDATE_CLAIMED=FALSE'
  Write-Output 'RESIDUAL_RISK=EXPLICIT_ATTEMPT_SPECIFIC_ACCEPTANCE_REQUIRED'
  Write-Output ('TYPE_EXACT_CONFIRMATION=' + $confirmationText)
  $typedConfirmation = Read-Host 'Enter the exact confirmation line above to activate these records'
  [void](Assert-TqOwnerActivationConfirmation -Actual $typedConfirmation -AttemptId $AttemptId -ProposalSha256 $ProposalSha256 -ActivationHelperSha256 $ExpectedActivationHelperSha256 -ActivationModuleSha256 $ExpectedActivationModuleSha256)
  $state = Get-ValidatedProposalState
  if ($state.ProposalSha256 -cne $initialState.ProposalSha256 -or
      $state.AuthoritySha256 -cne $initialState.AuthoritySha256 -or
      $state.SessionSha256 -cne $initialState.SessionSha256 -or
      $state.TargetSha256 -cne $initialState.TargetSha256 -or
      $state.RuntimeSha256 -cne $initialState.RuntimeSha256 -or
      $state.AuthorityBasisSha256 -cne $initialState.AuthorityBasisSha256) {
    Stop-Activation 'EVIDENCE_CHANGED_AFTER_CONFIRMATION'
  }
  $receipt = [ordered]@{
    schemaVersion = 1
    status = 'ACTIVATED_NOT_EXECUTED'
    attemptId = $AttemptId
    proposalSha256 = $state.ProposalSha256
    authorityRecordSha256 = $state.AuthoritySha256
    sessionAuthorizationSha256 = $state.SessionSha256
    targetEvidenceSha256 = $state.TargetSha256
    runtimeRoleEvidenceSha256 = $state.RuntimeSha256
    authorityBasisEvidenceSha256 = $state.AuthorityBasisSha256
    activationHelperSha256 = $ExpectedActivationHelperSha256.ToUpperInvariant()
    activationModuleSha256 = $ExpectedActivationModuleSha256.ToUpperInvariant()
    ownerConfirmationSha256 = Get-TqOwnerActivationTextSha256 $typedConfirmation
    ownerConfirmationReceivedUtc = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'",[Globalization.CultureInfo]::InvariantCulture)
    ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    productionConnectionPerformed = $false
    psqlStarted = $false
  }
  $receiptJson = ConvertTo-Json -InputObject $receipt -Depth 8 -Compress
  $receiptHash = Get-TqOwnerActivationTextSha256 $receiptJson
  $script:stageDirectory = New-TqOwnerActivationStage -PackageRoot $script:package -AttemptId $AttemptId -AuthorityJson $state.AuthorityJson -SessionJson $state.SessionJson -ReceiptJson $receiptJson -AuthoritySha256 $state.AuthoritySha256 -SessionSha256 $state.SessionSha256 -ReceiptSha256 $receiptHash
  $script:publishAttempted = $true
  $activeDirectory = Publish-TqOwnerActivationStage -PackageRoot $script:package -StagingDirectory $script:stageDirectory -DestinationDirectory $script:activationFinalDirectory -ExpectedAttemptId $AttemptId -AuthoritySha256 $state.AuthoritySha256 -SessionSha256 $state.SessionSha256 -ReceiptSha256 $receiptHash
  $script:published = $true
  Write-Output 'ACTIVATION=PASS'
  Write-Output ('ACTIVE_AUTHORITY_RECORD=' + (Join-Path $activeDirectory 'owner-team-authority.json'))
  Write-Output ('ACTIVE_SESSION_AUTHORIZATION=' + (Join-Path $activeDirectory 'one-use-session-authorization.json'))
  Write-Output ('AUTHORITY_RECORD_SHA256=' + $state.AuthoritySha256)
  Write-Output ('SESSION_AUTHORIZATION_SHA256=' + $state.SessionSha256)
  Write-Output 'PRODUCTION_CONNECTION=NOT_ATTEMPTED'
  Write-Output 'RUNNER_EXECUTION=NOT_ATTEMPTED'
} catch {
  $message = [string]$_.Exception.Message
  $code = 'VALIDATION_FAILED'
  if ($message -match '^(?:OWNER_TEAM_ACTIVATION|ACTIVATION_STOP|PROPOSAL_STOP|NATIVE_POSTGRES_CLIENT_REJECTED|OWNER_TEAM_AUTHORIZATION):([A-Z0-9_]+)') { $code = $Matches[1] }
  elseif ($script:publishAttempted -and (Test-Path -LiteralPath $script:activationFinalDirectory)) { $code = 'ACTIVATION_OUTCOME_UNKNOWN' }
  $script:activationError = $code
  Write-Output ('ACTIVATION=STOP; CODE=' + $code)
  if ($code -eq 'ACTIVATION_OUTCOME_UNKNOWN') { Write-Output 'DO_NOT_RETRY=TRUE' }
} finally {
  if (-not $script:published -and $script:stageDirectory -and (Test-Path -LiteralPath $script:stageDirectory)) {
    try { Remove-TqOwnerActivationStageSafely -PackageRoot $script:package -StagingDirectory $script:stageDirectory }
    catch { $script:stageCleanupFailed = $true }
  }
}
if ($script:stageCleanupFailed) { throw 'ACTIVATION_STOP; CODE=STAGING_CLEANUP_FAILED' }
if ($script:activationError) { throw ('ACTIVATION_STOP; CODE=' + $script:activationError) }
