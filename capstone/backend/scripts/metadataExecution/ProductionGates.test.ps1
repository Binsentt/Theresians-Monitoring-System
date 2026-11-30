$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot 'MetadataExecution.psm1') -Force
. (Join-Path $PSScriptRoot 'BoundedChild.ps1')
$passed=0
function Check([string]$Name,[scriptblock]$Action) { & $Action; $script:passed++; Write-Output "PASS: $Name" }
function Assert([bool]$Value) { if (-not $Value) { throw 'ASSERTION_FAILED' } }
$wrapper=Join-Path $PSScriptRoot 'Invoke-ProductionMetadata.ps1'
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($wrapper,[ref]$tokens,[ref]$errors)
Assert ($errors.Count -eq 0)
# Exercise the exact production evidence function without invoking the entrypoint or its I/O.
$function=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Assert-ExactEvidence'},$true)
Invoke-Expression $function.Extent.Text
$script:runnerPath=$wrapper
$sourceSha='72698104cc586995a49296db218ee4fd2d5390eb'
$ownerSqlSha='B2E6EF03A72843961FF66A3D977485512054C850F04419DAEF9C6429149780C1'
$supplementSha='BF8E2F282103454C4D8191616A8424D8356D4F450ED4BBB0613ADFE3F58677CD'
$moduleSha=(Get-FileHash (Join-Path $PSScriptRoot 'validation.psm1') -Algorithm SHA256).Hash
$relaySha=(Get-FileHash (Join-Path $PSScriptRoot 'relay.cjs') -Algorithm SHA256).Hash
$boundedSha=(Get-FileHash (Join-Path $PSScriptRoot 'BoundedChild.ps1') -Algorithm SHA256).Hash
$coreSha=(Get-FileHash (Join-Path $PSScriptRoot 'MetadataExecution.psm1') -Algorithm SHA256).Hash
$TargetEvidenceSha256='A'*64
$RuntimeRoleEvidenceSha256='B'*64
$ReviewRecordSha256='C'*64
$ExpectedServerAddress='10.0.0.1'
$ExpectedRuntimeRole='postgres'
$target=[pscustomobject]@{projectId='dd2c27df-22e4-4ee0-82dc-a1c510b07d0c';environmentId='f451f63b-55ed-46f5-abe3-53a439ac1fec';serviceId='14626d99-748f-455c-ab2c-e5a66c00329a';deploymentId='49d9afe7-65a3-4b82-bfa3-2cf36a2fcb6d';proxyHost='ballast.proxy.rlwy.net';proxyPort=33969;serverAddress=$ExpectedServerAddress;serverPort=5432;sourceKind='railway-authoritative-independent';verifiedUtc=[DateTime]::UtcNow.AddMinutes(-1).ToString('o')}
$runtime=[pscustomobject]@{websiteServiceId='efe9f84c-7d05-4698-be00-452c22b47ec7';runtimeRole=$ExpectedRuntimeRole;sourceKind='railway-dashboard-resolved-variable'}
$review=[pscustomobject]@{status='approved';scope='PR50_METADATA_ONLY';candidateSha=$sourceSha;ownerSqlSha256=$ownerSqlSha;supplementSqlSha256=$supplementSha;runnerSha256=(Get-FileHash $wrapper -Algorithm SHA256).Hash;validatorSha256=$moduleSha;relaySha256=$relaySha;boundedHelperSha256=$boundedSha;coreSha256=$coreSha;relayLauncherSha256='9C1A4B7A5F82AE28C3E475BDA46998941390D62E903DD250CCC6151D446D544C';targetEvidenceSha256=$TargetEvidenceSha256;runtimeRoleEvidenceSha256=$RuntimeRoleEvidenceSha256;independentReviewer='SYNTHETIC_TEST_ONLY'}
$authorization=[pscustomobject]@{status='approved';scope='ONE_PR50_METADATA_SESSION';reviewRecordSha256=$ReviewRecordSha256;owner='SYNTHETIC_TEST_ONLY';attemptId='synthetic_12345';expiresUtc=[DateTime]::UtcNow.AddMinutes(1).ToString('o')}
Check 'production evidence function accepts complete synthetic bindings' { Assert-ExactEvidence $target $runtime $review $authorization }
foreach($case in @(
  @('target service',$target,'serviceId','wrong'),
  @('target proxy',$target,'proxyHost','wrong.invalid'),
  @('independent identity',$target,'sourceKind','self-observed'),
  @('stale target',$target,'verifiedUtc',[DateTime]::UtcNow.AddMinutes(-31).ToString('o')),
  @('runtime role',$runtime,'runtimeRole','wrong_role'),
  @('SQL hash',$review,'ownerSqlSha256',('0'*64)),
  @('core hash',$review,'coreSha256',('0'*64)),
  @('candidate source',$review,'candidateSha',('0'*40)),
  @('missing review',$review,'status','pending'),
  @('invalid authorization',$authorization,'scope','wrong'),
  @('expired authorization',$authorization,'expiresUtc',[DateTime]::UtcNow.AddMinutes(-1).ToString('o'))
)) {
  $object=$case[1];$key=$case[2];$old=$object.$key
  try {
    $object.$key=$case[3]
    Check ("reject "+$case[0]) {
      $rejected=$false
      try { Assert-ExactEvidence $target $runtime $review $authorization } catch { $rejected=$true }
      Assert $rejected
    }
  } finally { $object.$key=$old }
}
Check 'actual production entrypoint refuses absent authorization without opening package' {
  $r=Start-BoundedChild (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') @('-NoLogo','-NoProfile','-NonInteractive','-File',$wrapper) $PSScriptRoot
  $out=Wait-BoundedChild $r 10000
  Assert ($out.ExitCode -eq 1 -and $out.OutputComplete -and $out.Stdout.Contains('PSQL_STARTED=FALSE'))
}
Check 'actual production entrypoint refuses missing record paths' {
  $r=Start-BoundedChild (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') @('-NoLogo','-NoProfile','-NonInteractive','-File',$wrapper,'-RunAuthorizedMetadata','-Confirmation','RUN-ONE-REVIEWED-PR50-METADATA-SESSION') $PSScriptRoot
  $out=Wait-BoundedChild $r 10000
  Assert ($out.ExitCode -eq 1 -and $out.OutputComplete -and $out.Stdout.Contains('PSQL_STARTED=FALSE') -and $out.Stdout.Contains('METADATA_AUTHORIZATION_MISSING'))
}
$node=(Get-Command node.exe -ErrorAction Stop).Source
Check 'native output cap rejects incomplete capture' {
  $r=Start-BoundedChild $node @('-e','console.log("x".repeat(2048))') $PSScriptRoot -MaxOutputChars 1024
  $out=Wait-BoundedChild $r 10000
  Assert ($out.ExitCode -eq 0 -and -not $out.OutputComplete -and $out.Stdout.Length -eq 0)
}
Check 'native timeout terminates process' {
  $r=Start-BoundedChild $node @('-e','setTimeout(()=>{},30000)') $PSScriptRoot
  $out=Wait-BoundedChild $r 100
  Assert ($out.TimedOut -and $out.Terminated)
}
Write-Output "METADATA_PRODUCTION_GATE_TESTS=$passed; FAILED=0; PRODUCTION_CONNECTIONS=0"
