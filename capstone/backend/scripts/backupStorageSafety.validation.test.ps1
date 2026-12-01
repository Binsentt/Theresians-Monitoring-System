$ErrorActionPreference = 'Stop'
$module = Join-Path $PSScriptRoot 'backupStorageSafety.validation.psm1'
Import-Module -Name $module -Force

function Assert-Throws([scriptblock]$Action, [string]$Label) {
  $thrown = $false
  try { & $Action } catch { $thrown = $true }
  if (-not $thrown) { throw "FAIL: expected rejection: $Label" }
}

function Assert-ThrowsContaining([scriptblock]$Action, [string]$Label, [string]$ExpectedText) {
  try { & $Action }
  catch {
    if ($_.Exception.Message -match [regex]::Escape($ExpectedText)) { return }
    throw "FAIL: $Label failed for the wrong reason."
  }
  throw "FAIL: expected rejection: $Label"
}

$driveRoot = [System.IO.Path]::GetPathRoot($PWD.Path)
$normal = Join-Path $driveRoot 'Theresians-Backup-Synthetic'
$withSlash = $normal + '\'
if ((ConvertTo-TqCanonicalStoragePath $normal) -cne (ConvertTo-TqCanonicalStoragePath $withSlash)) {
  throw 'FAIL: normal absolute paths with or without a trailing separator must canonicalize identically.'
}
if (-not (Test-TqPathWithinRoot -Path (Join-Path $normal 'artifact.dump') -Root $normal)) {
  throw 'FAIL: child path must be recognized under its canonical root.'
}
if (Test-TqPathWithinRoot -Path ($normal + '-sibling\artifact.dump') -Root $normal) {
  throw 'FAIL: sibling-prefix path must not be treated as a child.'
}
Assert-Throws { ConvertTo-TqCanonicalStoragePath 'C:relative\artifact.dump' } 'drive-relative path'
Assert-Throws { Assert-TqArtifactPathNotVolumeRoot $driveRoot } 'volume root artifact'

# File parents must work literally under Windows PowerShell 5.1 and PowerShell
# 7; Split-Path's LiteralPath parameter set does not accept -Parent.
$spacedFileDirectory = Join-Path $normal 'Directory with spaces [synthetic]'
$spacedFile = Join-Path $spacedFileDirectory 'synthetic archive [1].dump'
if ([System.IO.Path]::GetDirectoryName($spacedFile) -cne $spacedFileDirectory) {
  throw 'FAIL: absolute file parent extraction must preserve literal spaces and brackets.'
}

$postmasterDirectory = Join-Path $driveRoot 'Theresians-Restore-Synthetic'
$postgresExecutable = Join-Path $driveRoot 'PostgreSQL-Synthetic\bin\postgres.exe'
$postmasterLines = @('4312', $postmasterDirectory, '1795900000', '55432', '', '127.0.0.1', '', 'ready   ')
$postmasterArguments = @{
  PidFileLines = $postmasterLines
  ExpectedDataDirectory = $postmasterDirectory
  ExpectedServerPort = 55432
  ServerStartEpoch = '1795900000.750000'
  ProcessId = 4312
  ProcessExecutablePath = $postgresExecutable
  ExpectedPostgresExecutablePath = $postgresExecutable
}
$boundPostmaster = Assert-TqRestorePostmasterBinding @postmasterArguments
if ($boundPostmaster.ProcessId -ne 4312 -or $boundPostmaster.DataDirectory -cne $postmasterDirectory) {
  throw 'FAIL: valid postmaster evidence must retain the exact PID and canonical directory.'
}
foreach ($epoch in @('1795899999', '1795900001')) {
  $postmasterArguments.ServerStartEpoch = $epoch
  $null = Assert-TqRestorePostmasterBinding @postmasterArguments
}
$postmasterArguments.ServerStartEpoch = '1795900000.750000'
foreach ($case in @(
  @{ Index = 0; Value = '-4312'; Label = 'standalone backend PID' },
  @{ Index = 0; Value = '0'; Label = 'zero postmaster PID' },
  @{ Index = 0; Value = 'abc'; Label = 'malformed postmaster PID' },
  @{ Index = 0; Value = '2147483648'; Label = 'overflowing postmaster PID' },
  @{ Index = 1; Value = ($postmasterDirectory + '-other'); Label = 'different data directory' },
  @{ Index = 1; Value = 'relative\data'; Label = 'relative data directory' },
  @{ Index = 1; Value = ''; Label = 'missing data directory' },
  @{ Index = 2; Value = 'not-an-epoch'; Label = 'malformed postmaster start' },
  @{ Index = 2; Value = '0'; Label = 'zero postmaster start' },
  @{ Index = 2; Value = '1795900002'; Label = 'different postmaster start' },
  @{ Index = 3; Value = '5432'; Label = 'different postmaster port' },
  @{ Index = 3; Value = '65536'; Label = 'out-of-range postmaster port' },
  @{ Index = 3; Value = 'abc'; Label = 'malformed postmaster port' }
)) {
  $changedLines = [string[]]$postmasterLines.Clone()
  $changedLines[$case.Index] = $case.Value
  $postmasterArguments.PidFileLines = $changedLines
  Assert-ThrowsContaining { Assert-TqRestorePostmasterBinding @postmasterArguments } $case.Label 'STOP:'
}
$postmasterArguments.PidFileLines = @('4312', $postmasterDirectory, '1795900000')
Assert-ThrowsContaining { Assert-TqRestorePostmasterBinding @postmasterArguments } 'incomplete postmaster file' 'STOP:'
$postmasterArguments.PidFileLines = $postmasterLines
foreach ($epoch in @('invalid', '0', '1795899998.999999', '1795900001.000001')) {
  $postmasterArguments.ServerStartEpoch = $epoch
  Assert-ThrowsContaining { Assert-TqRestorePostmasterBinding @postmasterArguments } 'invalid or mismatched SQL start epoch' 'STOP:'
}
$postmasterArguments.ServerStartEpoch = '1795900000.750000'
$postmasterArguments.ProcessId = 4313
Assert-ThrowsContaining { Assert-TqRestorePostmasterBinding @postmasterArguments } 'different live process PID' 'STOP:'
$postmasterArguments.ProcessId = 4312
$postmasterArguments.ProcessExecutablePath = Join-Path $driveRoot 'Other-PostgreSQL\bin\postgres.exe'
Assert-ThrowsContaining { Assert-TqRestorePostmasterBinding @postmasterArguments } 'different postgres executable' 'STOP:'
$postmasterArguments.ProcessExecutablePath = 'relative\postgres.exe'
Assert-ThrowsContaining { Assert-TqRestorePostmasterBinding @postmasterArguments } 'relative postgres executable' 'STOP:'
Write-Output 'PASS: synthetic restore postmaster directory, PID, startup, port and executable binding tests.'

$current = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-21-111-222-333-1001')
$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$admins = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$users = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
$approved = @{ Current = $current.Value; System = $system.Value; Administrators = $admins.Value }
$full = [System.Security.AccessControl.FileSystemRights]::FullControl
$none = [System.Security.AccessControl.InheritanceFlags]::None
$noPropagation = [System.Security.AccessControl.PropagationFlags]::None
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$deny = [System.Security.AccessControl.AccessControlType]::Deny
$validRules = @(
  [System.Security.AccessControl.FileSystemAccessRule]::new($current, $full, $none, $noPropagation, $allow),
  [System.Security.AccessControl.FileSystemAccessRule]::new($system, $full, $none, $noPropagation, $allow),
  [System.Security.AccessControl.FileSystemAccessRule]::new($admins, $full, $none, $noPropagation, $allow)
)
Assert-TqRestrictedAclRules -Rules $validRules -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
Assert-Throws {
  $blocked = @($validRules) + [System.Security.AccessControl.FileSystemAccessRule]::new($current, [System.Security.AccessControl.FileSystemRights]::Modify, $none, $noPropagation, $deny)
  Assert-TqRestrictedAclRules -Rules $blocked -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'explicit deny ACE'
Assert-Throws {
  $blocked = @($validRules) + [System.Security.AccessControl.FileSystemAccessRule]::new($users, [System.Security.AccessControl.FileSystemRights]::Modify, $none, $noPropagation, $deny)
  Assert-TqRestrictedAclRules -Rules $blocked -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'group deny ACE'
$inheritOnly = [System.Security.AccessControl.FileSystemAccessRule]::new(
  $current, $full, [System.Security.AccessControl.InheritanceFlags]::ContainerInherit,
  [System.Security.AccessControl.PropagationFlags]::InheritOnly, $allow)
Assert-Throws {
  Assert-TqRestrictedAclRules -Rules @($inheritOnly, $validRules[1], $validRules[2]) -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'inherit-only operator grant'
Assert-Throws {
  Assert-TqRestrictedAclRules -Rules @($validRules[0], $inheritOnly, $validRules[2]) -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'inherit-only SYSTEM grant'
Assert-Throws {
  Assert-TqRestrictedAclRules -Rules @($validRules[0], $validRules[1], $inheritOnly) -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'inherit-only Administrators grant'
Assert-Throws {
  $unapprovedAllow = [System.Security.AccessControl.FileSystemAccessRule]::new($users, $full, $none, $noPropagation, $allow)
  Assert-TqRestrictedAclRules -Rules (@($validRules) + $unapprovedAllow) -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'unapproved allow ACE'
Assert-Throws {
  Assert-TqRestrictedAclRules -Rules $validRules -ApprovedSids $approved -OwnerSid $users.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $true
} 'unapproved DACL owner'
Assert-Throws {
  Assert-TqRestrictedAclRules -Rules $validRules -ApprovedSids $approved -OwnerSid $current.Value -RequiredAccess Modify -RequireProtectedDacl $true -AreAccessRulesProtected $false
} 'unprotected sensitive DACL'

$junctionRoot = Join-Path $env:TEMP ('tq-storage-junction-' + [guid]::NewGuid().ToString('N'))
$junctionTarget = Join-Path $junctionRoot 'target'
$junctionPath = Join-Path $junctionRoot 'link'
[void][System.IO.Directory]::CreateDirectory($junctionTarget)
$missingChild = Join-Path $junctionRoot 'not-created\nested\synthetic.dump'
Assert-TqNoReparsePath -Path $missingChild
$junctionCreated = $false
try {
  try {
    $null = & $env:ComSpec /d /c "mklink /J `"$junctionPath`" `"$junctionTarget`"" 2>$null
    $junctionCreated = $LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $junctionPath -PathType Container)
  } catch {
    $junctionCreated = $false
  }
  if ($junctionCreated) {
    Assert-ThrowsContaining {
      Assert-TqNoReparsePath (Join-Path $junctionPath 'synthetic.dump')
    } 'reparse-point ancestor' 'reparse point'
  } elseif ($env:TQ_REQUIRE_REPARSE_FIXTURE -eq '1') {
    throw 'FAIL: required disposable junction could not be created for the reparse-point regression.'
  } else {
    Write-Output 'SKIP: reparse-point fixture creation is blocked by the local execution environment.'
  }
} finally {
  if (Test-Path -LiteralPath $junctionPath) { [System.IO.Directory]::Delete($junctionPath, $false) }
  if (Test-Path -LiteralPath $junctionTarget) { [System.IO.Directory]::Delete($junctionTarget, $false) }
  if (Test-Path -LiteralPath $junctionRoot) { [System.IO.Directory]::Delete($junctionRoot, $false) }
}

Write-Output 'PASS: storage path canonicalization and synthetic ACL effective-access tests.'
