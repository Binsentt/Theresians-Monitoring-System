Set-StrictMode -Version Latest
function Stop-TqNativeClient([string]$Code) { throw "NATIVE_POSTGRES_CLIENT_REJECTED:$Code" }
function Get-TqNativeSha256Bytes([byte[]]$Bytes) { $sha=[Security.Cryptography.SHA256]::Create(); try { return [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-','') } finally { $sha.Dispose() } }
function Get-TqNativePathWithoutReparse([string]$PathValue,[string]$Label) {
  if (-not [IO.Path]::IsPathRooted($PathValue) -or $PathValue -notmatch '^[A-Za-z]:\\') { Stop-TqNativeClient 'LOCAL_PATH_REQUIRED' }
  try { $full=[IO.Path]::GetFullPath($PathValue).TrimEnd('\') } catch { Stop-TqNativeClient 'PATH_INVALID' }
  $root=[IO.Path]::GetPathRoot($full); $cursor=$root
  foreach($component in $full.Substring($root.Length).Split('\')) {
    if(-not $component){continue}; $cursor=Join-Path $cursor $component
    try{$item=Get-Item -LiteralPath $cursor -Force -ErrorAction Stop}catch{Stop-TqNativeClient 'PATH_COMPONENT_MISSING'}
    if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){Stop-TqNativeClient 'REPARSE_COMPONENT'}
  }
  return $full
}
function Read-TqNativeClientManifest {
  [CmdletBinding()] param([Parameter(Mandatory=$true)][string]$ManifestPath,[Parameter(Mandatory=$true)][string]$ExpectedManifestPath,[Parameter(Mandatory=$true)][string]$ExpectedManifestSha256,[Parameter(Mandatory=$true)][string]$ExpectedArchiveSha256,[Parameter(Mandatory=$true)][string]$ExpectedPsqlSha256)
  $manifestFull=Get-TqNativePathWithoutReparse $ManifestPath 'manifest'; $expectedFull=[IO.Path]::GetFullPath($ExpectedManifestPath).TrimEnd('\')
  if(-not $manifestFull.Equals($expectedFull,[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'MANIFEST_PATH_MISMATCH'}
  try {
    $bytes=[IO.File]::ReadAllBytes($manifestFull)
    if($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF){Stop-TqNativeClient 'MANIFEST_BOM'}
    $text=[Text.UTF8Encoding]::new($false,$true).GetString($bytes)
  } catch { if($_.Exception.Message -like 'NATIVE_POSTGRES_CLIENT_REJECTED:*'){throw}; Stop-TqNativeClient 'MANIFEST_ENCODING_INVALID' }
  $canonical=$text.Replace(([string][char]13+[string][char]10),[string][char]10)
  if($canonical.Contains([string][char]13) -or -not $canonical.EndsWith([string][char]10,[StringComparison]::Ordinal)){Stop-TqNativeClient 'MANIFEST_NEWLINES_INVALID'}
  $manifestHash=Get-TqNativeSha256Bytes ([Text.Encoding]::UTF8.GetBytes($canonical))
  if(-not $manifestHash.Equals($ExpectedManifestSha256,[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'MANIFEST_HASH_MISMATCH'}
  $lines=$canonical.Split([char]10)
  if($lines.Length -lt 3 -or $lines[$lines.Length-1] -cne ''){Stop-TqNativeClient 'MANIFEST_FORMAT_INVALID'}
  $contentLines=@($lines | Select-Object -First ($lines.Length-1))
  if($contentLines[0] -cne ("archive-sha256 "+$ExpectedArchiveSha256.ToUpperInvariant())){Stop-TqNativeClient 'MANIFEST_ARCHIVE_BINDING_MISMATCH'}
  if($contentLines.Count -ne 70){Stop-TqNativeClient 'MANIFEST_FILE_COUNT_INVALID'}
  $entries=@{}
  for($i=1;$i -lt $contentLines.Count;$i++){
    $match=[regex]::Match([string]$contentLines[$i],'^([0-9A-Fa-f]{64})  (pgsql\\bin\\[A-Za-z0-9_.-]+)$')
    if(-not $match.Success){Stop-TqNativeClient 'MANIFEST_ENTRY_INVALID'}
    $relative=$match.Groups[2].Value
    if($entries.ContainsKey($relative)){Stop-TqNativeClient 'MANIFEST_DUPLICATE_PATH'}
    $entries[$relative]=$match.Groups[1].Value.ToUpperInvariant()
  }
  if(-not $entries.ContainsKey('pgsql\bin\psql.exe') -or -not $entries['pgsql\bin\psql.exe'].Equals($ExpectedPsqlSha256,[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'PSQL_MANIFEST_HASH_MISMATCH'}
  return [pscustomobject]@{ManifestPath=$manifestFull;ManifestSha256=$manifestHash;ArchiveSha256=$ExpectedArchiveSha256.ToUpperInvariant();Entries=$entries}
}
function Assert-TqNativeRestrictedAclRecord {
  [CmdletBinding()] param([Parameter(Mandatory=$true)]$Record,[Parameter(Mandatory=$true)][string]$CurrentUserSid,[Parameter(Mandatory=$true)][bool]$RequireProtectedDacl,[Parameter(Mandatory=$true)][string]$Label)
  $expectedSids=@($CurrentUserSid,'S-1-5-18','S-1-5-32-544')
  if($Record.OwnerSid -cne $CurrentUserSid -or ($RequireProtectedDacl -and -not $Record.AreAccessRulesProtected)){Stop-TqNativeClient 'ACL_OWNER_OR_PROTECTION_INVALID'}
  $rules=@($Record.Rules); $seen=@{}
  foreach($rule in $rules){
    if($rule.AccessControlType -cne 'Allow' -or [int]$rule.Rights -ne [int][Security.AccessControl.FileSystemRights]::FullControl -or $rule.Sid -notin $expectedSids -or $seen.ContainsKey([string]$rule.Sid)){Stop-TqNativeClient 'ACL_RULE_INVALID'}
    $seen[[string]$rule.Sid]=$true
  }
  if($rules.Count -ne 3 -or @($expectedSids | Where-Object {-not $seen.ContainsKey($_)}).Count -ne 0){Stop-TqNativeClient 'ACL_RULE_SET_INVALID'}
  return $true
}
function Get-TqNativeAclRecord([string]$PathValue) {
  try {
    $acl=Get-Acl -LiteralPath $PathValue -ErrorAction Stop
    $ownerSid=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object {[pscustomobject]@{Sid=$_.IdentityReference.Value;AccessControlType=[string]$_.AccessControlType;Rights=[int]$_.FileSystemRights}})
    return [pscustomobject]@{OwnerSid=$ownerSid;AreAccessRulesProtected=[bool]$acl.AreAccessRulesProtected;Rules=$rules}
  } catch {Stop-TqNativeClient 'ACL_READ_FAILED'}
}
function Assert-TqNativePostgresClientAcl {
  [CmdletBinding()] param([Parameter(Mandatory=$true)][string]$ArchivePath,[Parameter(Mandatory=$true)][string]$ManifestPath,[Parameter(Mandatory=$true)][string]$BundleRoot,[Parameter(Mandatory=$true)][string]$BinPath,[Parameter(Mandatory=$true)][string]$CurrentUserSid)
  $rootFull=Get-TqNativePathWithoutReparse $BundleRoot 'bundle-root'; $archiveFull=Get-TqNativePathWithoutReparse $ArchivePath 'archive'; $manifestFull=Get-TqNativePathWithoutReparse $ManifestPath 'manifest'; $binFull=Get-TqNativePathWithoutReparse $BinPath 'binary-directory'
  $archiveParent=Split-Path -Parent $archiveFull
  foreach($directory in @($archiveParent,$rootFull,(Join-Path $rootFull 'pgsql'),$binFull)){
    $item=Get-Item -LiteralPath $directory -Force -ErrorAction Stop
    if(-not $item.PSIsContainer){Stop-TqNativeClient 'ACL_DIRECTORY_INVALID'}
    $protected=($directory -ceq $archiveParent -or $directory -ceq $rootFull)
    $record=Get-TqNativeAclRecord $directory
    [void](Assert-TqNativeRestrictedAclRecord -Record $record -CurrentUserSid $CurrentUserSid -RequireProtectedDacl $protected -Label 'native client directory')
  }
  $clientFiles=@(Get-ChildItem -LiteralPath $binFull -File -Recurse -Force | ForEach-Object {$_.FullName})
  foreach($file in @($archiveFull,$manifestFull)+$clientFiles){
    $record=Get-TqNativeAclRecord $file
    [void](Assert-TqNativeRestrictedAclRecord -Record $record -CurrentUserSid $CurrentUserSid -RequireProtectedDacl $false -Label 'native client file')
  }
  return $true
}
function Assert-TqNativeArchiveMatchesManifest {
  [CmdletBinding()] param([Parameter(Mandatory=$true)][string]$ArchivePath,[Parameter(Mandatory=$true)][string]$ManifestPath,[Parameter(Mandatory=$true)][string]$ExpectedManifestPath,[Parameter(Mandatory=$true)][string]$ExpectedManifestSha256,[Parameter(Mandatory=$true)][string]$ExpectedArchiveSha256,[Parameter(Mandatory=$true)][string]$ExpectedPsqlSha256)
  $manifest=Read-TqNativeClientManifest -ManifestPath $ManifestPath -ExpectedManifestPath $ExpectedManifestPath -ExpectedManifestSha256 $ExpectedManifestSha256 -ExpectedArchiveSha256 $ExpectedArchiveSha256 -ExpectedPsqlSha256 $ExpectedPsqlSha256
  $archiveFull=Get-TqNativePathWithoutReparse $ArchivePath 'archive'
  if(-not (Test-Path -LiteralPath $archiveFull -PathType Leaf)){Stop-TqNativeClient 'ARCHIVE_MISSING'}
  $archiveHash=(Get-FileHash -LiteralPath $archiveFull -Algorithm SHA256).Hash
  if(-not $archiveHash.Equals($ExpectedArchiveSha256,[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'ARCHIVE_HASH_MISMATCH'}
  try{Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop}catch{Stop-TqNativeClient 'ZIP_RUNTIME_UNAVAILABLE'}
  $zip=$null; try{$zip=[IO.Compression.ZipFile]::OpenRead($archiveFull)}catch{Stop-TqNativeClient 'ARCHIVE_INVALID'}
  try{
    $zipFiles=@($zip.Entries | Where-Object {$_.FullName.StartsWith('pgsql/bin/',[StringComparison]::OrdinalIgnoreCase) -and -not $_.FullName.EndsWith('/')})
    if($zipFiles.Count -ne $manifest.Entries.Count){Stop-TqNativeClient 'ARCHIVE_FILE_SET_MISMATCH'}
    $seen=@{}
    foreach($entry in $zipFiles){
      $relative=$entry.FullName.Replace('/','\')
      if(-not $manifest.Entries.ContainsKey($relative) -or $seen.ContainsKey($relative)){Stop-TqNativeClient 'ARCHIVE_PATH_SET_MISMATCH'}
      $stream=$null;$hash=$null
      try{$stream=$entry.Open();$hash=[Security.Cryptography.SHA256]::Create();$actual=[BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','')}
      catch{Stop-TqNativeClient 'ARCHIVE_ENTRY_READ_FAILED'}
      finally{if($null -ne $stream){$stream.Dispose()};if($null -ne $hash){$hash.Dispose()}}
      if(-not $actual.Equals($manifest.Entries[$relative],[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'ARCHIVE_ENTRY_HASH_MISMATCH'}
      $seen[$relative]=$true
    }
    return [pscustomobject]@{ArchiveSha256=$archiveHash.ToUpperInvariant();FileCount=$zipFiles.Count}
  }finally{if($null -ne $zip){$zip.Dispose()}}
}
function Assert-TqVerifiedNativePostgresClient {
  [CmdletBinding()] param([Parameter(Mandatory=$true)][string]$ArchivePath,[Parameter(Mandatory=$true)][string]$ExpectedArchivePath,[Parameter(Mandatory=$true)][string]$ManifestPath,[Parameter(Mandatory=$true)][string]$ExpectedManifestPath,[Parameter(Mandatory=$true)][string]$ExpectedManifestSha256,[Parameter(Mandatory=$true)][string]$ExpectedArchiveSha256,[Parameter(Mandatory=$true)][string]$BinPath,[Parameter(Mandatory=$true)][string]$ExpectedBinPath,[Parameter(Mandatory=$true)][string]$ExpectedPsqlSha256,[Parameter(Mandatory=$true)][string]$RequiredVersion,[Parameter(Mandatory=$true)][string]$RepositoryRoot)
  $archiveFull=Get-TqNativePathWithoutReparse $ArchivePath 'archive';$expectedArchiveFull=[IO.Path]::GetFullPath($ExpectedArchivePath).TrimEnd('\')
  $binFull=Get-TqNativePathWithoutReparse $BinPath 'binary-directory';$expectedBinFull=[IO.Path]::GetFullPath($ExpectedBinPath).TrimEnd('\')
  if(-not $archiveFull.Equals($expectedArchiveFull,[StringComparison]::OrdinalIgnoreCase) -or -not $binFull.Equals($expectedBinFull,[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'PINNED_PATH_MISMATCH'}
  $repoFull=[IO.Path]::GetFullPath($RepositoryRoot).TrimEnd('\')
  if($archiveFull.StartsWith($repoFull+'\',[StringComparison]::OrdinalIgnoreCase) -or $binFull.StartsWith($repoFull+'\',[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'CLIENT_INSIDE_REPOSITORY'}
  $manifest=Read-TqNativeClientManifest -ManifestPath $ManifestPath -ExpectedManifestPath $ExpectedManifestPath -ExpectedManifestSha256 $ExpectedManifestSha256 -ExpectedArchiveSha256 $ExpectedArchiveSha256 -ExpectedPsqlSha256 $ExpectedPsqlSha256
  if(-not (Test-Path -LiteralPath $archiveFull -PathType Leaf)){Stop-TqNativeClient 'ARCHIVE_MISSING'}
  $archiveHash=(Get-FileHash -LiteralPath $archiveFull -Algorithm SHA256).Hash
  if(-not $archiveHash.Equals($ExpectedArchiveSha256,[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'ARCHIVE_HASH_MISMATCH'}
  $bundleRoot=Split-Path -Parent $manifest.ManifestPath
  $nestedDirectories=@(Get-ChildItem -LiteralPath $binFull -Directory -Recurse -Force);if($nestedDirectories.Count -ne 0){Stop-TqNativeClient 'EXTRACTED_DIRECTORY_SET_MISMATCH'}
  $filePaths=@(Get-ChildItem -LiteralPath $binFull -File -Force | ForEach-Object {$_.FullName})
  if($filePaths.Count -ne $manifest.Entries.Count){Stop-TqNativeClient 'EXTRACTED_FILE_COUNT_MISMATCH'}
  $seen=@{}
  foreach($path in $filePaths){
    $full=Get-TqNativePathWithoutReparse $path 'native-file';$relative='pgsql\bin\'+[IO.Path]::GetFileName($full)
    if(-not $manifest.Entries.ContainsKey($relative) -or $seen.ContainsKey($relative)){Stop-TqNativeClient 'EXTRACTED_PATH_SET_MISMATCH'}
    $actual=(Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
    if(-not $actual.Equals($manifest.Entries[$relative],[StringComparison]::OrdinalIgnoreCase)){Stop-TqNativeClient 'EXTRACTED_FILE_HASH_MISMATCH'}
    $seen[$relative]=$true
  }
  $psql=Join-Path $binFull 'psql.exe'
  if(-not (Test-Path -LiteralPath $psql -PathType Leaf) -or (Get-FileHash -LiteralPath $psql -Algorithm SHA256).Hash -ine $ExpectedPsqlSha256){Stop-TqNativeClient 'PSQL_HASH_MISMATCH'}
  $versionOutput=@(& $psql --version 2>$null);$versionExit=$LASTEXITCODE;$version=(@($versionOutput) -join [string][char]10).Trim()
  if($versionExit -ne 0 -or $version -cne $RequiredVersion){Stop-TqNativeClient 'PSQL_VERSION_MISMATCH'}
  return [pscustomobject]@{PsqlPath=$psql;ArchiveSha256=$archiveHash.ToUpperInvariant();ManifestSha256=$manifest.ManifestSha256;PsqlSha256=$ExpectedPsqlSha256.ToUpperInvariant();VerifiedNativeFiles=$filePaths.Count;Version=$version}
}
Export-ModuleMember -Function Read-TqNativeClientManifest,Assert-TqNativeRestrictedAclRecord,Assert-TqNativePostgresClientAcl,Assert-TqNativeArchiveMatchesManifest,Assert-TqVerifiedNativePostgresClient
