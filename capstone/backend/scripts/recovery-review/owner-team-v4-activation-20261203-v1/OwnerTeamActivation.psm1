Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Stop-TqOwnerActivation([string]$Code) {
  throw ('OWNER_TEAM_ACTIVATION:' + $Code)
}

function Get-TqOwnerActivationSha256([byte[]]$Bytes) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-','') }
  finally { $sha.Dispose() }
}

function Get-TqOwnerActivationTextSha256([string]$Text) {
  $encoding = [Text.UTF8Encoding]::new($false,$true)
  return Get-TqOwnerActivationSha256 ($encoding.GetBytes($Text))
}

function Get-TqOwnerActivationConfirmationText([string]$AttemptId,[string]$ProposalSha256,[string]$ActivationHelperSha256,[string]$ActivationModuleSha256) {
  if ($AttemptId -cnotmatch '^[a-f0-9]{32}$' -or $ProposalSha256 -cnotmatch '^[A-F0-9]{64}$' -or
      $ActivationHelperSha256 -cnotmatch '^[A-F0-9]{64}$' -or $ActivationModuleSha256 -cnotmatch '^[A-F0-9]{64}$') {
    Stop-TqOwnerActivation 'CONFIRMATION_BINDING_INVALID'
  }
  return ('CONFIRM-OWNER-TEAM-V4-METADATA; attemptId={0}; proposalSha256={1}; activationHelperSha256={2}; activationModuleSha256={3}; scope=ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1; residualRisk=ACCEPTED; independentApproval=NOT_AUTHENTICATED; institutionalMandate=NOT_CLAIMED' -f $AttemptId,$ProposalSha256.ToUpperInvariant(),$ActivationHelperSha256.ToUpperInvariant(),$ActivationModuleSha256.ToUpperInvariant())
}

function Assert-TqOwnerActivationConfirmation([string]$Actual,[string]$AttemptId,[string]$ProposalSha256,[string]$ActivationHelperSha256,[string]$ActivationModuleSha256) {
  $expected = Get-TqOwnerActivationConfirmationText -AttemptId $AttemptId -ProposalSha256 $ProposalSha256 -ActivationHelperSha256 $ActivationHelperSha256 -ActivationModuleSha256 $ActivationModuleSha256
  if (-not [string]::Equals($Actual,$expected,[StringComparison]::Ordinal)) {
    Stop-TqOwnerActivation 'OWNER_CONFIRMATION_MISMATCH'
  }
}

function ConvertTo-TqOwnerActivationUtc([object]$Value,[string]$Code) {
  if ($Value -isnot [string] -or $Value -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$') {
    Stop-TqOwnerActivation $Code
  }
  try {
    return [DateTimeOffset]::Parse($Value,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal)
  } catch {
    Stop-TqOwnerActivation $Code
  }
}

function Assert-TqOwnerActivationWindow([string]$CreatedUtc,[string[]]$EvidenceUtc,[string]$ExpiresUtc,[DateTimeOffset]$NowUtc,[int]$MaximumMinutes = 30) {
  $created = ConvertTo-TqOwnerActivationUtc $CreatedUtc 'CREATED_TIME_INVALID'
  $expires = ConvertTo-TqOwnerActivationUtc $ExpiresUtc 'EXPIRY_INVALID'
  if ($MaximumMinutes -ne 30 -or $created -gt $NowUtc -or $expires -le $NowUtc -or $expires -le $created -or
      ($expires - $created) -gt [TimeSpan]::FromMinutes(30)) {
    Stop-TqOwnerActivation 'AUTHORIZATION_WINDOW_INVALID'
  }
  foreach ($value in $EvidenceUtc) {
    $evidence = ConvertTo-TqOwnerActivationUtc $value 'EVIDENCE_TIME_INVALID'
    if ($evidence -gt $NowUtc -or $evidence -lt $NowUtc.AddMinutes(-30)) {
      Stop-TqOwnerActivation 'EVIDENCE_STALE_OR_FUTURE'
    }
  }
  if ($EvidenceUtc.Count -eq 0) { Stop-TqOwnerActivation 'EVIDENCE_TIME_MISSING' }
}

function Assert-TqOwnerActivationContext([bool]$IsWindows,[version]$PowerShellVersion,[bool]$IsElevated,[string]$FileSystem,[string]$BitLockerVolumeStatus,[string]$BitLockerProtectionStatus,[int]$EncryptionPercentage) {
  if (-not $IsWindows -or $PowerShellVersion.Major -ne 5 -or $PowerShellVersion.Minor -ne 1) {
    Stop-TqOwnerActivation 'WINDOWS_POWERSHELL_51_REQUIRED'
  }
  if (-not $IsElevated) { Stop-TqOwnerActivation 'ADMINISTRATOR_REQUIRED' }
  if ($FileSystem -cne 'NTFS') { Stop-TqOwnerActivation 'NTFS_REQUIRED' }
  if ($BitLockerVolumeStatus -cne 'FullyEncrypted' -or $BitLockerProtectionStatus -cne 'On' -or $EncryptionPercentage -ne 100) {
    Stop-TqOwnerActivation 'BITLOCKER_PROTECTION_REQUIRED'
  }
}

function Assert-TqOwnerActivationNoReparseChain([string]$PathValue) {
  $full = [IO.Path]::GetFullPath($PathValue)
  $root = [IO.Path]::GetPathRoot($full)
  $parts = $full.Substring($root.Length).Split([IO.Path]::DirectorySeparatorChar,[StringSplitOptions]::RemoveEmptyEntries)
  $current = $root
  foreach ($part in $parts) {
    $current = Join-Path $current $part
    if (Test-Path -LiteralPath $current) {
      $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        Stop-TqOwnerActivation 'REPARSE_POINT'
      }
    }
  }
}

function Assert-TqOwnerActivationPath([string]$Path,[bool]$Directory) {
  if (-not (Test-Path -LiteralPath $Path)) { Stop-TqOwnerActivation 'PROTECTED_PATH_MISSING' }
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
      ($Directory -and -not $item.PSIsContainer) -or (-not $Directory -and $item.PSIsContainer)) {
    Stop-TqOwnerActivation 'PROTECTED_PATH_TYPE_INVALID'
  }
  Assert-TqOwnerActivationNoReparseChain $Path
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if (-not $acl.AreAccessRulesProtected -or
      $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $currentSid) {
    Stop-TqOwnerActivation 'ACL_NOT_PROTECTED'
  }
  $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne 3) { Stop-TqOwnerActivation 'ACL_RULE_COUNT' }
  $allowed = @($currentSid,'S-1-5-18','S-1-5-32-544')
  $actualIdentities = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
  if (($actualIdentities -join '|') -cne (($allowed | Sort-Object -Unique) -join '|')) { Stop-TqOwnerActivation 'ACL_IDENTITY_SET_INVALID' }
  foreach ($rule in $rules) {
    if ($rule.IsInherited -or
        $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        $rule.IdentityReference.Value -cnotin $allowed) {
      Stop-TqOwnerActivation 'ACL_RULE_INVALID'
    }
  }
}

function Protect-TqOwnerActivationPath([string]$Path,[bool]$Directory) {
  if (-not (Test-Path -LiteralPath $Path)) { Stop-TqOwnerActivation 'ACL_TARGET_MISSING' }
  Assert-TqOwnerActivationNoReparseChain $Path
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($rule in @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  $current = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
  $acl.SetOwner($current)
  $inherit = [Security.AccessControl.InheritanceFlags]::None
  if ($Directory) {
    $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  }
  foreach ($who in @($current,$system,$admins)) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($who,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
    [void]$acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop
  Assert-TqOwnerActivationPath -Path $Path -Directory $Directory
}

function Assert-TqOwnerActivationOneUse([string]$PackageRoot,[string]$AttemptId,[switch]$SyntheticTestOnly) {
  if ($AttemptId -cnotmatch '^[a-f0-9]{32}$') { Stop-TqOwnerActivation 'ATTEMPT_ID_INVALID' }
  if (-not (Test-Path -LiteralPath $PackageRoot -PathType Container)) { Stop-TqOwnerActivation 'PACKAGE_ROOT_MISSING' }
  Assert-TqOwnerActivationPath -Path $PackageRoot -Directory $true
  $attemptNames = @(('attempt-' + $AttemptId),($AttemptId + '.consumed'))
  $packageEntries = @(Get-ChildItem -LiteralPath $PackageRoot -Force -ErrorAction Stop)
  $packageNames = @($packageEntries | Select-Object -ExpandProperty Name)
  foreach ($name in $attemptNames) { if ($packageNames -ccontains $name) { Stop-TqOwnerActivation 'ATTEMPT_ALREADY_CONSUMED' } }
  $activeParent = Join-Path $PackageRoot 'activated-attempts'
  $activeParentEntry = @($packageEntries | Where-Object {$_.Name -ceq 'activated-attempts'})
  if ($activeParentEntry.Count -gt 1) { Stop-TqOwnerActivation 'ACTIVE_PARENT_AMBIGUOUS' }
  if ($activeParentEntry.Count -eq 1) {
    if (($activeParentEntry[0].Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $activeParentEntry[0].PSIsContainer) { Stop-TqOwnerActivation 'ACTIVE_PARENT_TYPE_INVALID' }
    Assert-TqOwnerActivationPath -Path $activeParent -Directory $true
    $activeNames = @(Get-ChildItem -LiteralPath $activeParent -Force -ErrorAction Stop | Select-Object -ExpandProperty Name)
    if ($activeNames -ccontains $AttemptId) { Stop-TqOwnerActivation 'ATTEMPT_ALREADY_ACTIVATED' }
  }

}

function Assert-TqOwnerActivationProposal([object]$Proposal,[object]$AuthorityRecord,[object]$SessionAuthorization,[string]$ExpectedAttemptId,[string]$ExpectedProposalSha256,[string]$ActualProposalSha256,[string]$AuthorityRecordJson,[string]$SessionAuthorizationJson,[DateTimeOffset]$NowUtc,[string]$Mode) {
  if ($Mode -cnotin @('Production','SyntheticTestOnly')) { Stop-TqOwnerActivation 'MODE_INVALID' }
  if ($ExpectedAttemptId -cnotmatch '^[a-f0-9]{32}$' -or $Proposal.attemptId -cne $ExpectedAttemptId) {
    Stop-TqOwnerActivation 'ATTEMPT_ID_MISMATCH'
  }
  if ($ExpectedProposalSha256 -cnotmatch '^[A-F0-9]{64}$' -or
      $ActualProposalSha256 -cne $ExpectedProposalSha256.ToUpperInvariant()) {
    Stop-TqOwnerActivation 'PROPOSAL_HASH_MISMATCH'
  }
  if ($Proposal.ownerConfirmationReceived -isnot [bool] -or $Proposal.ownerConfirmationReceived -or
      $Proposal.productionExecutionPerformed -isnot [bool] -or $Proposal.productionExecutionPerformed -or
      $Proposal.productionConnectionPerformed -isnot [bool] -or $Proposal.productionConnectionPerformed -or
      $Proposal.psqlStarted -isnot [bool] -or $Proposal.psqlStarted) {
    Stop-TqOwnerActivation 'PROPOSAL_NOT_PENDING'
  }
  $expires = ConvertTo-TqOwnerActivationUtc $Proposal.expiresUtc 'EXPIRY_INVALID'
  if ($expires -le $NowUtc) { Stop-TqOwnerActivation 'PROPOSAL_EXPIRED' }
  $authorityHash = Get-TqOwnerActivationTextSha256 $AuthorityRecordJson
  $sessionHash = Get-TqOwnerActivationTextSha256 $SessionAuthorizationJson
  if ($authorityHash -cne $Proposal.authorityRecordSha256 -or
      $sessionHash -cne $Proposal.sessionAuthorizationSha256) {
    Stop-TqOwnerActivation 'EMBEDDED_RECORD_HASH_MISMATCH'
  }
  if ($Mode -ceq 'Production') {
    if ($Proposal.schemaVersion -ne 1 -or
        $Proposal.proposalStatus -cne 'PENDING_OWNER_CONFIRMATION' -or
        $Proposal.scope -cne 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1' -or
        $Proposal.independentTechnicalApprovalAcknowledgement -cne 'INDEPENDENT_TECHNICAL_APPROVAL_NOT_AUTHENTICATED' -or
        $Proposal.residualRiskAcceptedProposed -isnot [bool] -or -not $Proposal.residualRiskAcceptedProposed -or
        $Proposal.residualRiskAcceptancePending -isnot [bool] -or -not $Proposal.residualRiskAcceptancePending -or
        $Proposal.institutionalMandateClaimed -isnot [bool] -or $Proposal.institutionalMandateClaimed -or
        $Proposal.independentTechnicalApprovalAuthenticated -isnot [bool] -or $Proposal.independentTechnicalApprovalAuthenticated) {
      Stop-TqOwnerActivation 'PROPOSAL_DISCLOSURE_INVALID'
    }
    if ($AuthorityRecord.authorityMode -cne 'OWNER_TEAM_EMERGENCY_V1' -or
        $AuthorityRecord.status -cne 'verified' -or
        $AuthorityRecord.scope -cne 'PR50_METADATA_ONLY_SERVICE_BOUND_V1' -or
        $AuthorityRecord.operation -cne 'READ_ONLY_METADATA_INSPECTION' -or
        $AuthorityRecord.authorizerIdentity -cne 'Vincent Angelo Tafalla' -or
        $AuthorityRecord.authorizerRole -cne 'Capstone Owner' -or
        $AuthorityRecord.residualRiskAccepted -isnot [bool] -or -not $AuthorityRecord.residualRiskAccepted -or
        $AuthorityRecord.institutionalMandateClaimed -isnot [bool] -or $AuthorityRecord.institutionalMandateClaimed -or
        $AuthorityRecord.independentTechnicalApprovalAuthenticated -isnot [bool] -or $AuthorityRecord.independentTechnicalApprovalAuthenticated -or
        $AuthorityRecord.attemptId -cne $ExpectedAttemptId -or
        $SessionAuthorization.authorityMode -cne 'OWNER_TEAM_EMERGENCY_V1' -or
        $SessionAuthorization.status -cne 'authorized' -or
        $SessionAuthorization.scope -cne 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1' -or
        $SessionAuthorization.attemptId -cne $ExpectedAttemptId -or
        $SessionAuthorization.authorityRecordSha256 -cne $authorityHash) {
      Stop-TqOwnerActivation 'AUTHORIZATION_SCOPE_INVALID'
    }
  } else {
    if ($Proposal.proposalStatus -cne 'SYNTHETIC_TEST_ONLY' -or
        $Proposal.institutionalMandateClaimed -ne $false -or
        $Proposal.independentTechnicalApprovalAuthenticated -ne $false -or
        $AuthorityRecord.syntheticTestOnly -ne $true -or
        $AuthorityRecord.status -cne 'SYNTHETIC_TEST_ONLY' -or
        $AuthorityRecord.scope -cne 'SYNTHETIC_READ_ONLY_ONLY' -or
        $AuthorityRecord.residualRiskAccepted -ne $false -or
        $SessionAuthorization.syntheticTestOnly -ne $true -or
        $SessionAuthorization.status -cne 'SYNTHETIC_TEST_ONLY' -or
        $SessionAuthorization.scope -cne 'SYNTHETIC_READ_ONLY_ONLY' -or
        $SessionAuthorization.attemptId -cne $ExpectedAttemptId -or
        $SessionAuthorization.authorityRecordSha256 -cne $authorityHash) {
      Stop-TqOwnerActivation 'SYNTHETIC_SCOPE_INVALID'
    }
  }
  if ($AuthorityRecord.expiresUtc -cne $Proposal.expiresUtc -or
      $SessionAuthorization.expiresUtc -cne $Proposal.expiresUtc) {
    Stop-TqOwnerActivation 'EXPIRY_BINDING_MISMATCH'
  }
  return [pscustomobject]@{
    AttemptId = $ExpectedAttemptId
    ExpiresUtc = [string]$Proposal.expiresUtc
    AuthorityRecordJson = $AuthorityRecordJson
    SessionAuthorizationJson = $SessionAuthorizationJson
    AuthorityRecordSha256 = $authorityHash
    SessionAuthorizationSha256 = $sessionHash
  }
}

function Write-TqOwnerActivationCreateNew([string]$Path,[string]$Text,[string]$ExpectedSha256) {
  $bytes = [Text.UTF8Encoding]::new($false,$true).GetBytes($Text)
  $hash = Get-TqOwnerActivationSha256 $bytes
  if ($hash -cne $ExpectedSha256) { Stop-TqOwnerActivation 'STAGED_PAYLOAD_HASH_MISMATCH' }
  $stream = [IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try { $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) }
  finally { $stream.Dispose() }
  Protect-TqOwnerActivationPath -Path $Path -Directory $false
}

function Remove-TqOwnerActivationStageSafely([string]$PackageRoot,[string]$StagingDirectory) {
  $fullRoot = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\') + '\'
  $fullStage = [IO.Path]::GetFullPath($StagingDirectory)
  if (-not $fullStage.StartsWith($fullRoot,[StringComparison]::OrdinalIgnoreCase) -or
      (Split-Path -Leaf $fullStage) -notmatch '^\.activation-staging-[a-f0-9]{32}$') {
    Stop-TqOwnerActivation 'STAGING_CLEANUP_PATH_INVALID'
  }
  if (-not (Test-Path -LiteralPath $fullStage)) { return }
  Assert-TqOwnerActivationNoReparseChain $fullStage
  $directory = Get-Item -LiteralPath $fullStage -Force -ErrorAction Stop
  if (-not $directory.PSIsContainer) { Stop-TqOwnerActivation 'STAGING_CLEANUP_TYPE_INVALID' }
  $allowedNames = @('owner-team-authority.json','one-use-session-authorization.json','activation-receipt.json')
  $entries = @(Get-ChildItem -LiteralPath $fullStage -Force -ErrorAction Stop)
  foreach ($entry in $entries) {
    if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $entry.Name -cnotin $allowedNames) {
      Stop-TqOwnerActivation 'STAGING_CLEANUP_CONTENTS_UNSAFE'
    }
  }
  foreach ($entry in $entries) { Remove-Item -LiteralPath $entry.FullName -Force -ErrorAction Stop }
  Remove-Item -LiteralPath $fullStage -Force -ErrorAction Stop
  if (Test-Path -LiteralPath $fullStage) { Stop-TqOwnerActivation 'STAGING_CLEANUP_FAILED' }
}

function New-TqOwnerActivationStage([string]$PackageRoot,[string]$AttemptId,[string]$AuthorityJson,[string]$SessionJson,[string]$ReceiptJson,[string]$AuthoritySha256,[string]$SessionSha256,[string]$ReceiptSha256,[switch]$SyntheticTestOnly) {
  if ($SyntheticTestOnly) {
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    $fullRoot = [IO.Path]::GetFullPath($PackageRoot)
    if (-not $fullRoot.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase)) { Stop-TqOwnerActivation 'SYNTHETIC_ROOT_OUTSIDE_TEMP' }
  }
  if ($AttemptId -cnotmatch '^[a-f0-9]{32}$') { Stop-TqOwnerActivation 'ATTEMPT_ID_INVALID' }
  Assert-TqOwnerActivationPath -Path $PackageRoot -Directory $true
  Assert-TqOwnerActivationOneUse -PackageRoot $PackageRoot -AttemptId $AttemptId -SyntheticTestOnly:$SyntheticTestOnly
  $stage = Join-Path $PackageRoot ('.activation-staging-' + [Guid]::NewGuid().ToString('N'))
  if (Test-Path -LiteralPath $stage) { Stop-TqOwnerActivation 'STAGING_COLLISION' }
  $created = $false
  try {
    [void][IO.Directory]::CreateDirectory($stage)
    $created = $true
    Protect-TqOwnerActivationPath -Path $stage -Directory $true
    Write-TqOwnerActivationCreateNew -Path (Join-Path $stage 'owner-team-authority.json') -Text $AuthorityJson -ExpectedSha256 $AuthoritySha256
    Write-TqOwnerActivationCreateNew -Path (Join-Path $stage 'one-use-session-authorization.json') -Text $SessionJson -ExpectedSha256 $SessionSha256
    Write-TqOwnerActivationCreateNew -Path (Join-Path $stage 'activation-receipt.json') -Text $ReceiptJson -ExpectedSha256 $ReceiptSha256
    Assert-TqOwnerActivationStage -StagingDirectory $stage -ExpectedAttemptId $AttemptId -AuthoritySha256 $AuthoritySha256 -SessionSha256 $SessionSha256 -ReceiptSha256 $ReceiptSha256 -SyntheticTestOnly:$SyntheticTestOnly
    return $stage
  } catch {
    $cleanupFailed = $false
    if ($created -and (Test-Path -LiteralPath $stage)) {
      try { Remove-TqOwnerActivationStageSafely -PackageRoot $PackageRoot -StagingDirectory $stage }
      catch { $cleanupFailed = $true }
    }
    if ($cleanupFailed) { Stop-TqOwnerActivation 'STAGING_CLEANUP_FAILED' }
    throw
  }
}

function Assert-TqOwnerActivationStage([string]$StagingDirectory,[string]$ExpectedAttemptId,[string]$AuthoritySha256,[string]$SessionSha256,[string]$ReceiptSha256,[switch]$SyntheticTestOnly) {
  if ($SyntheticTestOnly) {
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if (-not ([IO.Path]::GetFullPath($StagingDirectory)).StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase)) {
      Stop-TqOwnerActivation 'SYNTHETIC_STAGE_OUTSIDE_TEMP'
    }
  }
  $leaf = Split-Path -Leaf $StagingDirectory
  if ($leaf -notmatch '^\.activation-staging-[a-f0-9]{32}$' -and $leaf -cne $ExpectedAttemptId) {
    Stop-TqOwnerActivation 'STAGING_PATH_INVALID'
  }
  Assert-TqOwnerActivationPath -Path $StagingDirectory -Directory $true
  $files = @(Get-ChildItem -LiteralPath $StagingDirectory -File -Force -ErrorAction Stop)
  $dirs = @(Get-ChildItem -LiteralPath $StagingDirectory -Directory -Force -ErrorAction Stop)
  if ($dirs.Count -ne 0 -or $files.Count -ne 3 -or
      @($files.Name | Where-Object {$_ -notin @('owner-team-authority.json','one-use-session-authorization.json','activation-receipt.json')}).Count -ne 0) {
    Stop-TqOwnerActivation 'STAGING_CONTENTS_INVALID'
  }
  $expected = @{
    'owner-team-authority.json' = $AuthoritySha256
    'one-use-session-authorization.json' = $SessionSha256
    'activation-receipt.json' = $ReceiptSha256
  }
  foreach ($file in $files) {
    Assert-TqOwnerActivationPath -Path $file.FullName -Directory $false
    if ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -cne $expected[$file.Name]) {
      Stop-TqOwnerActivation 'STAGED_FILE_HASH_MISMATCH'
    }
  }
}

function Publish-TqOwnerActivationStage([string]$PackageRoot,[string]$StagingDirectory,[string]$DestinationDirectory,[string]$ExpectedAttemptId,[string]$AuthoritySha256,[string]$SessionSha256,[string]$ReceiptSha256,[switch]$SyntheticTestOnly) {
  if ($SyntheticTestOnly) {
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    foreach ($path in @($PackageRoot,$StagingDirectory,$DestinationDirectory)) {
      if (-not ([IO.Path]::GetFullPath($path)).StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase)) {
        Stop-TqOwnerActivation 'SYNTHETIC_PATH_OUTSIDE_TEMP'
      }
    }
  }
  Assert-TqOwnerActivationPath -Path $PackageRoot -Directory $true
  $expectedStageParent = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\') + '\'
  $fullStage = [IO.Path]::GetFullPath($StagingDirectory)
  if (-not $fullStage.StartsWith($expectedStageParent,[StringComparison]::OrdinalIgnoreCase)) {
    Stop-TqOwnerActivation 'STAGING_OUTSIDE_PACKAGE'
  }
  $activeParent = Join-Path $PackageRoot 'activated-attempts'
  $packageEntries = @(Get-ChildItem -LiteralPath $PackageRoot -Force -ErrorAction Stop)
  $activeParentEntry = @($packageEntries | Where-Object {$_.Name -ceq 'activated-attempts'})
  if ($activeParentEntry.Count -gt 1) { Stop-TqOwnerActivation 'ACTIVE_PARENT_AMBIGUOUS' }
  if ($activeParentEntry.Count -eq 0) {
    [void][IO.Directory]::CreateDirectory($activeParent)
    $packageEntries = @(Get-ChildItem -LiteralPath $PackageRoot -Force -ErrorAction Stop)
    $activeParentEntry = @($packageEntries | Where-Object {$_.Name -ceq 'activated-attempts'})
    if ($activeParentEntry.Count -ne 1 -or ($activeParentEntry[0].Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $activeParentEntry[0].PSIsContainer) { Stop-TqOwnerActivation 'ACTIVE_PARENT_TYPE_INVALID' }
    Protect-TqOwnerActivationPath -Path $activeParent -Directory $true
  } else {
    if (($activeParentEntry[0].Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $activeParentEntry[0].PSIsContainer) { Stop-TqOwnerActivation 'ACTIVE_PARENT_TYPE_INVALID' }
    Assert-TqOwnerActivationPath -Path $activeParent -Directory $true
  }
  $expectedDestination = Join-Path $activeParent $ExpectedAttemptId
  if (-not ([IO.Path]::GetFullPath($DestinationDirectory)).Equals([IO.Path]::GetFullPath($expectedDestination),[StringComparison]::OrdinalIgnoreCase)) {
    Stop-TqOwnerActivation 'DESTINATION_PATH_INVALID'
  }
  Assert-TqOwnerActivationOneUse -PackageRoot $PackageRoot -AttemptId $ExpectedAttemptId -SyntheticTestOnly:$SyntheticTestOnly
  Assert-TqOwnerActivationStage -StagingDirectory $StagingDirectory -ExpectedAttemptId $ExpectedAttemptId -AuthoritySha256 $AuthoritySha256 -SessionSha256 $SessionSha256 -ReceiptSha256 $ReceiptSha256 -SyntheticTestOnly:$SyntheticTestOnly
  if (Test-Path -LiteralPath $expectedDestination) { Stop-TqOwnerActivation 'ATTEMPT_ALREADY_ACTIVATED' }
  try {
    [IO.Directory]::Move($StagingDirectory,$expectedDestination)
  } catch {
    if (Test-Path -LiteralPath $expectedDestination) { Stop-TqOwnerActivation 'ACTIVATION_OUTCOME_UNKNOWN' }
    Stop-TqOwnerActivation 'ATOMIC_PUBLISH_FAILED'
  }
  try {
    Assert-TqOwnerActivationPath -Path $expectedDestination -Directory $true
    Assert-TqOwnerActivationStage -StagingDirectory $expectedDestination -ExpectedAttemptId $ExpectedAttemptId -AuthoritySha256 $AuthoritySha256 -SessionSha256 $SessionSha256 -ReceiptSha256 $ReceiptSha256 -SyntheticTestOnly:$SyntheticTestOnly
  } catch {
    Stop-TqOwnerActivation 'ACTIVATION_OUTCOME_UNKNOWN'
  }
  return $expectedDestination
}

function Assert-TqOwnerActivationStageIsIncomplete([string]$StagingDirectory,[switch]$SyntheticTestOnly) {
  if (-not (Test-Path -LiteralPath $StagingDirectory -PathType Container)) { Stop-TqOwnerActivation 'STAGING_PATH_INVALID' }
  Assert-TqOwnerActivationPath -Path $StagingDirectory -Directory $true
  $files = @(Get-ChildItem -LiteralPath $StagingDirectory -File -Force -ErrorAction Stop)
  if ($files.Count -ne 3) { Stop-TqOwnerActivation 'STAGING_CONTENTS_INVALID' }
}

Export-ModuleMember -Function Get-TqOwnerActivationSha256,Get-TqOwnerActivationTextSha256,Get-TqOwnerActivationConfirmationText,Assert-TqOwnerActivationConfirmation,ConvertTo-TqOwnerActivationUtc,Assert-TqOwnerActivationWindow,Assert-TqOwnerActivationContext,Assert-TqOwnerActivationNoReparseChain,Assert-TqOwnerActivationPath,Protect-TqOwnerActivationPath,Assert-TqOwnerActivationOneUse,Assert-TqOwnerActivationProposal,Write-TqOwnerActivationCreateNew,Remove-TqOwnerActivationStageSafely,New-TqOwnerActivationStage,Assert-TqOwnerActivationStage,Publish-TqOwnerActivationStage
