$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$path = Join-Path $PSScriptRoot 'Activate-OwnerTeamMetadataProposal-v1.ps1'
if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'ACTIVATION_ENTRYPOINT_MISSING' }
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'ACTIVATION_ENTRYPOINT_PARSE_FAILED' }
$source = [IO.File]::ReadAllText($path)
foreach ($name in @('$AttemptId','$ProposalSha256','$ExpectedActivationHelperSha256','$ExpectedActivationModuleSha256','Read-Host','Import-PinnedV4Checks','Assert-ProductionPins','OwnerTeamAuthorization\Assert-TqOwnerTeamAuthorization','NativePostgresClient\Assert-TqVerifiedNativePostgresClient','New-TqOwnerActivationStage','Publish-TqOwnerActivationStage','Remove-TqOwnerActivationStageSafely','EVIDENCE_CHANGED_AFTER_CONFIRMATION','AUTH_VALIDATOR_HASH_MISMATCH','NATIVE_VALIDATOR_HASH_MISMATCH','Assert-PreImportProtectedPath','ACL_IDENTITY_SET_INVALID')) {
  if (-not $source.Contains($name)) { throw ('ACTIVATION_REQUIREMENT_MISSING:' + $name) }
}
$commands = @($ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst]},$true))
$forbidden = @('psql','psql.exe','node','node.exe','Start-Process','Invoke-Expression','Invoke-WebRequest','Invoke-RestMethod','Invoke-Command','railway')
foreach ($cmd in $commands) {
  if ($cmd.GetCommandName() -in $forbidden) { throw ('PRODUCTION_OR_NETWORK_COMMAND_PRESENT:' + $cmd.GetCommandName()) }
}
$readHost = $ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Read-Host'},$true) | Select-Object -First 1
$stageCall = $ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'New-TqOwnerActivationStage'},$true) | Select-Object -First 1
if ($null -eq $readHost -or $null -eq $stageCall -or $readHost.Extent.StartOffset -ge $stageCall.Extent.StartOffset) { throw 'CONFIRMATION_NOT_BEFORE_ACTIVATION' }
if ($source -match '(?m)^\s*exit\b') { throw 'ENTRYPOINT_MUST_NOT_EXIT_OWNER_HOST' }
if ($source.IndexOf('Assert-PreImportProtectedPath -Path $script:authModule') -ge $source.IndexOf('Import-Module -Name $script:authModule')) { throw 'AUTH_MODULE_IMPORTED_BEFORE_PINNED_ACL_CHECK' }
if ($source.IndexOf('Assert-PreImportProtectedPath -Path $script:nativeClientModulePath') -ge $source.IndexOf('Import-Module -Name $script:nativeClientModulePath')) { throw 'NATIVE_MODULE_IMPORTED_BEFORE_PINNED_ACL_CHECK' }
if ($source.IndexOf('Assert-PreImportProtectedPath -Path $script:activationModulePath') -ge $source.IndexOf('Import-Module -Name $script:activationModulePath')) { throw 'ACTIVATION_MODULE_IMPORTED_BEFORE_PINNED_ACL_CHECK' }
if ($source.IndexOf('$actualIdentities = @($rules') -lt 0) { throw 'PREIMPORT_ACL_IDENTITY_SET_NOT_CHECKED' }
if ($source -match '(?i)Remove-Item[^\r\n]*-Recurse') { throw 'RECURSIVE_STAGE_CLEANUP_FORBIDDEN' }
$pinStart = $source.IndexOf('$v4Checks = Import-PinnedV4Checks')
$dotSource = $source.IndexOf('. $v4Checks',$pinStart)
$pinCall = $source.IndexOf('  Assert-ProductionPins',$dotSource)
if ($pinStart -lt 0 -or $dotSource -lt $pinStart -or $pinCall -lt $dotSource) { throw 'V4_PIN_CHECKS_NOT_DOT_SOURCED_BEFORE_USE' }
if ($source -match '(?i)PGPASSWORD|pgpass|passfile|password\s*=') { throw 'CREDENTIAL_HANDLING_PRESENT' }
Write-Output 'ENTRYPOINT_STATIC_CONTRACT=PASS'
