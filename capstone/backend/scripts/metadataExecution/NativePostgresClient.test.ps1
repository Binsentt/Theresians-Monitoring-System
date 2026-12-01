[CmdletBinding()]
param([string]$ArchivePath=$env:TQ_PG18_ARCHIVE,[string]$BinPath=$env:TQ_PG18_BIN)
$ErrorActionPreference='Stop';Set-StrictMode -Version Latest
$modulePath=Join-Path $PSScriptRoot 'NativePostgresClient.psm1';$manifestPath=Join-Path $PSScriptRoot 'native-client-manifest.sha256'
Import-Module -Name $modulePath -Force -ErrorAction Stop
$archiveSha='E2246BA91D22345BC3D017586C09EDE52D9DF180B1EEB480F050445F1CAD84E2'
$manifestSha='A67C9811F6C42F2BD34C662C9BBD86709D64692EE0711C44A5500BE6B857B5C9'
$psqlSha='FDE952534F520909C02DB04675588ECB1DA8D618B6E5C93E106F42A752DAF720'
$version='psql (PostgreSQL) 18.6';$passed=0
function Assert([bool]$Condition){if(-not $Condition){throw 'ASSERTION_FAILED'}}
function Check([string]$Name,[scriptblock]$Action){& $Action;$script:passed++;Write-Output "PASS: $Name"}
function Rejects([string]$Name,[scriptblock]$Action){
  $rejected=$false;try{& $Action}catch{$rejected=$_.Exception.Message -like 'NATIVE_POSTGRES_CLIENT_REJECTED:*'}
  Assert $rejected;$script:passed++;Write-Output "PASS: $Name"
}
if(-not $ArchivePath -or -not $BinPath){throw 'TQ_PG18_ARCHIVE and TQ_PG18_BIN are required.'}
Check 'archive hash and 69-file manifest match the EDB binary archive' {
  $result=Assert-TqNativeArchiveMatchesManifest -ArchivePath $ArchivePath -ManifestPath $manifestPath -ExpectedManifestPath $manifestPath -ExpectedManifestSha256 $manifestSha -ExpectedArchiveSha256 $archiveSha -ExpectedPsqlSha256 $psqlSha
  Assert ($result.FileCount -eq 69 -and $result.ArchiveSha256 -ceq $archiveSha)
}
Check 'extracted native client file set, hashes, and exact PostgreSQL version pass' {
  $result=Assert-TqVerifiedNativePostgresClient -ArchivePath $ArchivePath -ExpectedArchivePath $ArchivePath -ManifestPath $manifestPath -ExpectedManifestPath $manifestPath -ExpectedManifestSha256 $manifestSha -ExpectedArchiveSha256 $archiveSha -BinPath $BinPath -ExpectedBinPath $BinPath -ExpectedPsqlSha256 $psqlSha -RequiredVersion $version -RepositoryRoot $PSScriptRoot
  Assert ($result.VerifiedNativeFiles -eq 69 -and $result.Version -ceq $version)
}
Rejects 'rejects an archive path outside the pinned value' {
  [void](Assert-TqVerifiedNativePostgresClient -ArchivePath $ArchivePath -ExpectedArchivePath (Join-Path $ArchivePath 'wrong') -ManifestPath $manifestPath -ExpectedManifestPath $manifestPath -ExpectedManifestSha256 $manifestSha -ExpectedArchiveSha256 $archiveSha -BinPath $BinPath -ExpectedBinPath $BinPath -ExpectedPsqlSha256 $psqlSha -RequiredVersion $version -RepositoryRoot $PSScriptRoot)
}
Rejects 'rejects an incorrect archive integrity pin' {
  [void](Assert-TqVerifiedNativePostgresClient -ArchivePath $ArchivePath -ExpectedArchivePath $ArchivePath -ManifestPath $manifestPath -ExpectedManifestPath $manifestPath -ExpectedManifestSha256 $manifestSha -ExpectedArchiveSha256 ('0'*64) -BinPath $BinPath -ExpectedBinPath $BinPath -ExpectedPsqlSha256 $psqlSha -RequiredVersion $version -RepositoryRoot $PSScriptRoot)
}
Rejects 'rejects an incorrect manifest integrity pin' {
  [void](Read-TqNativeClientManifest -ManifestPath $manifestPath -ExpectedManifestPath $manifestPath -ExpectedManifestSha256 ('0'*64) -ExpectedArchiveSha256 $archiveSha -ExpectedPsqlSha256 $psqlSha)
}
Rejects 'rejects an incorrect psql executable pin' {
  [void](Read-TqNativeClientManifest -ManifestPath $manifestPath -ExpectedManifestPath $manifestPath -ExpectedManifestSha256 $manifestSha -ExpectedArchiveSha256 $archiveSha -ExpectedPsqlSha256 ('0'*64))
}
$validAcl=[pscustomobject]@{OwnerSid='S-1-5-21-1-2-3-1001';AreAccessRulesProtected=$true;Rules=@(
 [pscustomobject]@{Sid='S-1-5-21-1-2-3-1001';AccessControlType='Allow';Rights=[int][Security.AccessControl.FileSystemRights]::FullControl},
 [pscustomobject]@{Sid='S-1-5-18';AccessControlType='Allow';Rights=[int][Security.AccessControl.FileSystemRights]::FullControl},
 [pscustomobject]@{Sid='S-1-5-32-544';AccessControlType='Allow';Rights=[int][Security.AccessControl.FileSystemRights]::FullControl})}
Check 'accepts a protected exact owner, SYSTEM, Administrators ACL' {
  Assert (Assert-TqNativeRestrictedAclRecord -Record $validAcl -CurrentUserSid 'S-1-5-21-1-2-3-1001' -RequireProtectedDacl $true -Label 'fixture')
}
foreach($case in @(
 @('rejects inherited root ACL','protected',$false),
 @('rejects unexpected principal','sid','S-1-1-0'),
 @('rejects a deny rule','type','Deny'),
 @('rejects a non-full-control rule','rights',[int][Security.AccessControl.FileSystemRights]::Read)
)){
 $acl=[pscustomobject]@{OwnerSid=$validAcl.OwnerSid;AreAccessRulesProtected=$true;Rules=@($validAcl.Rules | ForEach-Object {[pscustomobject]@{Sid=$_.Sid;AccessControlType=$_.AccessControlType;Rights=$_.Rights}})}
 if($case[1] -ceq 'protected'){$acl.AreAccessRulesProtected=$case[2]}
 if($case[1] -ceq 'sid'){$acl.Rules[0].Sid=$case[2]}
 if($case[1] -ceq 'type'){$acl.Rules[0].AccessControlType=$case[2]}
 if($case[1] -ceq 'rights'){$acl.Rules[0].Rights=$case[2]}
 Rejects ([string]$case[0]) {[void](Assert-TqNativeRestrictedAclRecord -Record $acl -CurrentUserSid 'S-1-5-21-1-2-3-1001' -RequireProtectedDacl $true -Label 'fixture')}
}
Write-Output "NATIVE_POSTGRES_CLIENT_TESTS=$passed; FAILED=0; PRODUCTION_CONNECTIONS=0"
