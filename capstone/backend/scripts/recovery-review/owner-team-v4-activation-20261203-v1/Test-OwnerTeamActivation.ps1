$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$modulePath = Join-Path $PSScriptRoot 'OwnerTeamActivation.psm1'
if (-not (Test-Path -LiteralPath $modulePath -PathType Leaf)) { throw 'ACTIVATION_MODULE_MISSING' }
Import-Module $modulePath -Force
$script:passed = 0
$script:failed = 0
function Check([string]$Name,[scriptblock]$Action) {
  try { & $Action | Out-Null; $script:passed++; Write-Output ("PASS=" + $Name) }
  catch { $script:failed++; Write-Output ("FAIL=" + $Name + '; CODE=' + $_.Exception.Message) }
}
function MustThrow([string]$Name,[scriptblock]$Action) {
  try { & $Action; throw 'EXPECTED_REJECTION_NOT_RAISED' }
  catch { if ($_.Exception.Message -eq 'EXPECTED_REJECTION_NOT_RAISED') { throw }; $script:passed++; Write-Output ("PASS=" + $Name) }
}
function Sha([string]$Text) { Get-TqOwnerActivationTextSha256 -Text $Text }
$id = 'a' * 32
$proposalHash = 'B' * 64
$confirm = Get-TqOwnerActivationConfirmationText -AttemptId $id -ProposalSha256 $proposalHash -ActivationHelperSha256 ('D' * 64) -ActivationModuleSha256 ('E' * 64)
Check 'exact attempt-bound owner confirmation' { Assert-TqOwnerActivationConfirmation -Actual $confirm -AttemptId $id -ProposalSha256 $proposalHash -ActivationHelperSha256 ('D' * 64) -ActivationModuleSha256 ('E' * 64) }
MustThrow 'reject mismatched confirmation' { Assert-TqOwnerActivationConfirmation -Actual ($confirm.Replace($id,'c' * 32)) -AttemptId $id -ProposalSha256 $proposalHash -ActivationHelperSha256 ('D' * 64) -ActivationModuleSha256 ('E' * 64) }
Check 'accept valid bounded UTC window' { Assert-TqOwnerActivationWindow -CreatedUtc '2026-12-03T07:00:00.1234567Z' -EvidenceUtc @('2026-12-03T07:00:00.1234567Z') -ExpiresUtc '2026-12-03T07:29:00.1234567Z' -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:01:00Z')) }
MustThrow 'reject malformed UTC evidence' { Assert-TqOwnerActivationWindow -CreatedUtc 'not-a-date' -EvidenceUtc @('2026-12-03T07:00:00Z') -ExpiresUtc '2026-12-03T07:20:00Z' -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:01:00Z')) }
MustThrow 'reject stale evidence' { Assert-TqOwnerActivationWindow -CreatedUtc '2026-12-03T06:00:00Z' -EvidenceUtc @('2026-12-03T06:00:00Z') -ExpiresUtc '2026-12-03T06:29:00Z' -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:01:00Z')) }
MustThrow 'reject future evidence' { Assert-TqOwnerActivationWindow -CreatedUtc '2026-12-03T07:02:00Z' -EvidenceUtc @('2026-12-03T07:02:00Z') -ExpiresUtc '2026-12-03T07:20:00Z' -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:01:00Z')) }
MustThrow 'reject expired authorization' { Assert-TqOwnerActivationWindow -CreatedUtc '2026-12-03T07:00:00Z' -EvidenceUtc @('2026-12-03T07:00:00Z') -ExpiresUtc '2026-12-03T07:00:30Z' -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:01:00Z')) }
MustThrow 'reject authorization window over 30 minutes' { Assert-TqOwnerActivationWindow -CreatedUtc '2026-12-03T07:00:00Z' -EvidenceUtc @('2026-12-03T07:00:00Z') -ExpiresUtc '2026-12-03T07:31:00Z' -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:01:00Z')) }
Check 'accept Windows PowerShell 5.1 elevated protected volume' { Assert-TqOwnerActivationContext -IsWindows $true -PowerShellVersion ([version]'5.1.26100.1') -IsElevated $true -FileSystem 'NTFS' -BitLockerVolumeStatus 'FullyEncrypted' -BitLockerProtectionStatus 'On' -EncryptionPercentage 100 }
MustThrow 'reject PowerShell 7 for production activation' { Assert-TqOwnerActivationContext -IsWindows $true -PowerShellVersion ([version]'7.6.9') -IsElevated $true -FileSystem 'NTFS' -BitLockerVolumeStatus 'FullyEncrypted' -BitLockerProtectionStatus 'On' -EncryptionPercentage 100 }
MustThrow 'reject non-elevated process' { Assert-TqOwnerActivationContext -IsWindows $true -PowerShellVersion ([version]'5.1.26100.1') -IsElevated $false -FileSystem 'NTFS' -BitLockerVolumeStatus 'FullyEncrypted' -BitLockerProtectionStatus 'On' -EncryptionPercentage 100 }
MustThrow 'reject unencrypted volume' { Assert-TqOwnerActivationContext -IsWindows $true -PowerShellVersion ([version]'5.1.26100.1') -IsElevated $true -FileSystem 'NTFS' -BitLockerVolumeStatus 'FullyDecrypted' -BitLockerProtectionStatus 'Off' -EncryptionPercentage 0 }
$syntheticAttempt = 'b' * 32
$syntheticExpiry = '2026-12-03T07:20:00.1234567Z'
$syntheticAuthority = [ordered]@{ syntheticTestOnly=$true; status='SYNTHETIC_TEST_ONLY'; scope='SYNTHETIC_READ_ONLY_ONLY'; residualRiskAccepted=$false; attemptId=$syntheticAttempt; expiresUtc=$syntheticExpiry }
$syntheticSession = [ordered]@{ syntheticTestOnly=$true; status='SYNTHETIC_TEST_ONLY'; scope='SYNTHETIC_READ_ONLY_ONLY'; attemptId=$syntheticAttempt; expiresUtc=$syntheticExpiry; authorityRecordSha256='' }
$syntheticAuthorityJson = ConvertTo-Json -InputObject $syntheticAuthority -Compress
$syntheticAuthorityHash = Sha $syntheticAuthorityJson
$syntheticSession.authorityRecordSha256 = $syntheticAuthorityHash
$syntheticSessionJson = ConvertTo-Json -InputObject $syntheticSession -Compress
$syntheticSessionHash = Sha $syntheticSessionJson
$syntheticProposal = [pscustomobject]@{
  proposalStatus='SYNTHETIC_TEST_ONLY'; ownerConfirmationReceived=$false
  productionExecutionPerformed=$false; productionConnectionPerformed=$false; psqlStarted=$false
  attemptId=$syntheticAttempt; expiresUtc=$syntheticExpiry
  authorityRecordSha256=$syntheticAuthorityHash; sessionAuthorizationSha256=$syntheticSessionHash
  institutionalMandateClaimed=$false; independentTechnicalApprovalAuthenticated=$false
}
$syntheticProposalJson = ConvertTo-Json -InputObject $syntheticProposal -Compress
$syntheticProposalHash = Sha $syntheticProposalJson
$nowSynthetic = [DateTimeOffset]::Parse('2026-12-03T07:01:00Z')
Check 'accept exact synthetic pending proposal' { Assert-TqOwnerActivationProposal -Proposal $syntheticProposal -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $syntheticSessionJson -NowUtc $nowSynthetic -Mode 'SyntheticTestOnly' }
MustThrow 'reject proposal hash mismatch' { Assert-TqOwnerActivationProposal -Proposal $syntheticProposal -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 ('C' * 64) -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $syntheticSessionJson -NowUtc $nowSynthetic -Mode 'SyntheticTestOnly' }
MustThrow 'reject attempt mismatch' { Assert-TqOwnerActivationProposal -Proposal $syntheticProposal -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId ('c' * 32) -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $syntheticSessionJson -NowUtc $nowSynthetic -Mode 'SyntheticTestOnly' }
$missingConfirm = $syntheticProposal.PSObject.Copy(); $missingConfirm.ownerConfirmationReceived = $true
MustThrow 'reject proposal already marked confirmed' { Assert-TqOwnerActivationProposal -Proposal $missingConfirm -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $syntheticSessionJson -NowUtc $nowSynthetic -Mode 'SyntheticTestOnly' }
MustThrow 'reject modified embedded record' { Assert-TqOwnerActivationProposal -Proposal $syntheticProposal -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson ($syntheticAuthorityJson + ' ') -SessionAuthorizationJson $syntheticSessionJson -NowUtc $nowSynthetic -Mode 'SyntheticTestOnly' }
$expandedSession = [ordered]@{}; foreach($k in $syntheticSession.Keys){$expandedSession[$k]=$syntheticSession[$k]}; $expandedSession.scope = 'SYNTHETIC_READ_ONLY_ONLY_WITH_WRITE'
$expandedSessionJson = ConvertTo-Json -InputObject $expandedSession -Compress
$expandedProposal = $syntheticProposal.PSObject.Copy(); $expandedProposal.sessionAuthorizationSha256 = Sha $expandedSessionJson
MustThrow 'reject expanded authorization scope' { Assert-TqOwnerActivationProposal -Proposal $expandedProposal -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$expandedSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $expandedSessionJson -NowUtc $nowSynthetic -Mode 'SyntheticTestOnly' }
$expiredProposal = $syntheticProposal.PSObject.Copy()
$expandedTop = $syntheticProposal.PSObject.Copy()
$expandedTop | Add-Member -NotePropertyName scope -NotePropertyValue 'SYNTHETIC_READ_ONLY_WITH_WRITE'
$expandedTop | Add-Member -NotePropertyName schemaVersion -NotePropertyValue 1
$expandedTop | Add-Member -NotePropertyName residualRiskAcceptedProposed -NotePropertyValue $true
$expandedTop | Add-Member -NotePropertyName residualRiskAcceptancePending -NotePropertyValue $true
$expandedTop | Add-Member -NotePropertyName independentTechnicalApprovalAcknowledgement -NotePropertyValue 'INDEPENDENT_TECHNICAL_APPROVAL_NOT_AUTHENTICATED'
MustThrow 'reject top-level scope expansion' { Assert-TqOwnerActivationProposal -Proposal $expandedTop -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $syntheticSessionJson -NowUtc $nowSynthetic -Mode 'Production' }MustThrow 'reject expired pending proposal' { Assert-TqOwnerActivationProposal -Proposal $expiredProposal -AuthorityRecord ([pscustomobject]$syntheticAuthority) -SessionAuthorization ([pscustomobject]$syntheticSession) -ExpectedAttemptId $syntheticAttempt -ExpectedProposalSha256 $syntheticProposalHash -ActualProposalSha256 $syntheticProposalHash -AuthorityRecordJson $syntheticAuthorityJson -SessionAuthorizationJson $syntheticSessionJson -NowUtc ([DateTimeOffset]::Parse('2026-12-03T07:21:00Z')) -Mode 'SyntheticTestOnly' }
$root = Join-Path ([IO.Path]::GetTempPath()) ('tq-activation-synthetic-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
  Protect-TqOwnerActivationPath -Path $root -Directory $true
  $attempt = 'd' * 32
  $authority = '{"schemaVersion":1,"synthetic":true}'
  $session = '{"schemaVersion":1,"synthetic":true}'
  $receipt = '{"schemaVersion":1,"synthetic":true}'
  $aHash = Sha $authority; $sHash = Sha $session; $rHash = Sha $receipt
  $stage = New-TqOwnerActivationStage -PackageRoot $root -AttemptId $attempt -AuthorityJson $authority -SessionJson $session -ReceiptJson $receipt -AuthoritySha256 $aHash -SessionSha256 $sHash -ReceiptSha256 $rHash -SyntheticTestOnly
  Check 'stage records with create-new and protected ACL' { Assert-TqOwnerActivationStage -StagingDirectory $stage -ExpectedAttemptId $attempt -AuthoritySha256 $aHash -SessionSha256 $sHash -ReceiptSha256 $rHash -SyntheticTestOnly }
  $destParent = Join-Path $root 'activated-attempts'
  New-Item -ItemType Directory -Path $destParent | Out-Null
  Protect-TqOwnerActivationPath -Path $destParent -Directory $true
  $dest = Join-Path $destParent $attempt
  Check 'atomically publish complete synthetic attempt' { Publish-TqOwnerActivationStage -PackageRoot $root -StagingDirectory $stage -DestinationDirectory $dest -ExpectedAttemptId $attempt -AuthoritySha256 $aHash -SessionSha256 $sHash -ReceiptSha256 $rHash -SyntheticTestOnly }
  MustThrow 'reject duplicate activation' { Publish-TqOwnerActivationStage -PackageRoot $root -StagingDirectory $stage -DestinationDirectory $dest -ExpectedAttemptId $attempt -AuthoritySha256 $aHash -SessionSha256 $sHash -ReceiptSha256 $rHash -SyntheticTestOnly }
  $consumed = 'f' * 32
  [IO.File]::WriteAllText((Join-Path $root ($consumed + '.consumed')),'synthetic',[Text.UTF8Encoding]::new($false))
  MustThrow 'reject runner-consumed attempt' { Assert-TqOwnerActivationOneUse -PackageRoot $root -AttemptId $consumed -SyntheticTestOnly }
  $legacyConsumed = 'a' * 32
  New-Item -ItemType Directory -Path (Join-Path $root ('attempt-' + $legacyConsumed)) | Out-Null
  MustThrow 'reject legacy consumed marker' { Assert-TqOwnerActivationOneUse -PackageRoot $root -AttemptId $legacyConsumed -SyntheticTestOnly }
  $failedStageAttempt = 'b' * 32
  $beforeStageNames = @(Get-ChildItem -LiteralPath $root -Directory -Force | Select-Object -ExpandProperty Name | Sort-Object)
  MustThrow 'fail closed after partial create-new staging write' { New-TqOwnerActivationStage -PackageRoot $root -AttemptId $failedStageAttempt -AuthorityJson $authority -SessionJson $session -ReceiptJson $receipt -AuthoritySha256 $aHash -SessionSha256 ('0' * 64) -ReceiptSha256 $rHash -SyntheticTestOnly }
  Check 'partial staging failure removes temporary authorization files' {
    $afterStageNames = @(Get-ChildItem -LiteralPath $root -Directory -Force | Select-Object -ExpandProperty Name | Sort-Object)
    if (($afterStageNames -join '|') -cne ($beforeStageNames -join '|')) { throw 'PARTIAL_STAGE_LEFT_BEHIND' }
  }
  $partial = Join-Path $root ('.activation-staging-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $partial | Out-Null
  Protect-TqOwnerActivationPath -Path $partial -Directory $true
  [IO.File]::WriteAllText((Join-Path $partial 'owner-team-authority.json'),$authority,[Text.UTF8Encoding]::new($false))
  Protect-TqOwnerActivationPath -Path (Join-Path $partial 'owner-team-authority.json') -Directory $false
  MustThrow 'reject incomplete staged activation' { Assert-TqOwnerActivationStage -StagingDirectory $partial -ExpectedAttemptId ('e' * 32) -AuthoritySha256 $aHash -SessionSha256 $sHash -ReceiptSha256 $rHash -SyntheticTestOnly }
  $before = (Get-FileHash -LiteralPath (Join-Path $dest 'owner-team-authority.json') -Algorithm SHA256).Hash
  MustThrow 'reject create-new overwrite' { Write-TqOwnerActivationCreateNew -Path (Join-Path $dest 'owner-team-authority.json') -Text '{"changed":true}' -ExpectedSha256 (Sha '{"changed":true}') }
  Check 'create-new failure preserves existing record' { if ((Get-FileHash -LiteralPath (Join-Path $dest 'owner-team-authority.json') -Algorithm SHA256).Hash -cne $before) { throw 'EXISTING_RECORD_CHANGED' } }
  $bad = Join-Path $root 'bad-acl'; New-Item -ItemType Directory -Path $bad | Out-Null
  MustThrow 'reject unsafe ACL' { Assert-TqOwnerActivationPath -Path $bad -Directory $true }
  $duplicateAclPath = Join-Path $root 'duplicate-allowed-identity-acl'; New-Item -ItemType Directory -Path $duplicateAclPath | Out-Null
  $duplicateAcl = Get-Acl -LiteralPath $duplicateAclPath
  $duplicateAcl.SetAccessRuleProtection($true,$false)
  foreach ($existingRule in @($duplicateAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))) { [void]$duplicateAcl.RemoveAccessRuleSpecific($existingRule) }
  $ownerIdentity = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $duplicateAcl.SetOwner($ownerIdentity)
  foreach ($inheritance in @([Security.AccessControl.InheritanceFlags]::None,[Security.AccessControl.InheritanceFlags]::ContainerInherit,[Security.AccessControl.InheritanceFlags]::ObjectInherit)) {
    $duplicateRule = [Security.AccessControl.FileSystemAccessRule]::new($ownerIdentity,[Security.AccessControl.FileSystemRights]::FullControl,$inheritance,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
    [void]$duplicateAcl.AddAccessRule($duplicateRule)
  }
  Set-Acl -LiteralPath $duplicateAclPath -AclObject $duplicateAcl
  MustThrow 'reject duplicated ACL identities missing SYSTEM and Administrators' { Assert-TqOwnerActivationPath -Path $duplicateAclPath -Directory $true }
  $junction = Join-Path $root 'reparse-junction'
  New-Item -ItemType Junction -Path $junction -Target $destParent | Out-Null
  MustThrow 'reject reparse-point traversal' { Assert-TqOwnerActivationNoReparseChain -PathValue (Join-Path $junction 'child') }
  $reparsePackage = Join-Path $root 'reparse-active-parent-package'; New-Item -ItemType Directory -Path $reparsePackage | Out-Null; Protect-TqOwnerActivationPath -Path $reparsePackage -Directory $true
  $reparseTarget = Join-Path $root 'reparse-active-parent-target'; New-Item -ItemType Directory -Path $reparseTarget | Out-Null; Protect-TqOwnerActivationPath -Path $reparseTarget -Directory $true
  $reparseAttempt = 'c' * 32
  $reparseAuthority = '{"schemaVersion":1,"synthetic":true}'
  $reparseSession = '{"schemaVersion":1,"synthetic":true}'
  $reparseReceipt = '{"schemaVersion":1,"synthetic":true}'
  $reparseAuthorityHash = Sha $reparseAuthority; $reparseSessionHash = Sha $reparseSession; $reparseReceiptHash = Sha $reparseReceipt
  $reparseStage = New-TqOwnerActivationStage -PackageRoot $reparsePackage -AttemptId $reparseAttempt -AuthorityJson $reparseAuthority -SessionJson $reparseSession -ReceiptJson $reparseReceipt -AuthoritySha256 $reparseAuthorityHash -SessionSha256 $reparseSessionHash -ReceiptSha256 $reparseReceiptHash -SyntheticTestOnly
  $reparseActiveParent = Join-Path $reparsePackage 'activated-attempts'; New-Item -ItemType Junction -Path $reparseActiveParent -Target $reparseTarget | Out-Null
  MustThrow 'refuse reparse-point activation parent' { Publish-TqOwnerActivationStage -PackageRoot $reparsePackage -StagingDirectory $reparseStage -DestinationDirectory (Join-Path $reparseActiveParent $reparseAttempt) -ExpectedAttemptId $reparseAttempt -AuthoritySha256 $reparseAuthorityHash -SessionSha256 $reparseSessionHash -ReceiptSha256 $reparseReceiptHash -SyntheticTestOnly }
  Check 'reparse activation parent target remains untouched' { if (Test-Path -LiteralPath (Join-Path $reparseTarget $reparseAttempt)) { throw 'REPARSE_TARGET_WAS_MODIFIED' } }
  Remove-Item -LiteralPath $reparseActiveParent -Force
  Remove-TqOwnerActivationStageSafely -PackageRoot $reparsePackage -StagingDirectory $reparseStage
} finally {
  $fullRoot = [IO.Path]::GetFullPath($root)
  $tempPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\tq-activation-synthetic-'
  if ($fullRoot.StartsWith($tempPrefix,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $fullRoot) -match '^tq-activation-synthetic-[a-f0-9]{32}$') {
    Remove-Item -LiteralPath $fullRoot -Recurse -Force -ErrorAction SilentlyContinue
  } else { throw 'SYNTHETIC_CLEANUP_PATH_REJECTED' }
}
Write-Output ("TOTAL=" + ($script:passed + $script:failed) + '; PASSED=' + $script:passed + '; FAILED=' + $script:failed)
if ($script:failed -ne 0) { exit 1 }
