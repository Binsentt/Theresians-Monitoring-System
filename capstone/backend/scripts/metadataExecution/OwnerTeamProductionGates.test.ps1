$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot 'MetadataExecution.psm1') -Force
. (Join-Path $PSScriptRoot 'BoundedChild.ps1')

$passed = 0
function Assert([bool]$condition) { if (-not $condition) { throw 'ASSERTION_FAILED' } }
function Check([string]$name,[scriptblock]$action) { & $action; $script:passed++; Write-Output "PASS: $name" }
$ownerRunner = Join-Path $PSScriptRoot 'Invoke-OwnerTeamProductionMetadata.ps1'
$independentRunner = Join-Path $PSScriptRoot 'Invoke-ProductionMetadata.ps1'
$ownerTokens=$null;$ownerErrors=$null
$ownerAst=[Management.Automation.Language.Parser]::ParseFile($ownerRunner,[ref]$ownerTokens,[ref]$ownerErrors)
if($ownerErrors.Count){throw 'OWNER_TEAM_RUNNER_PARSE_FAILED'}
$independentTokens=$null;$independentErrors=$null
$independentAst=[Management.Automation.Language.Parser]::ParseFile($independentRunner,[ref]$independentTokens,[ref]$independentErrors)
if($independentErrors.Count){throw 'INDEPENDENT_RUNNER_PARSE_FAILED'}

Check 'preserves the independently reviewed runner gate unchanged' {
  $source=Get-Content -LiteralPath $independentRunner -Raw
  Assert ($source.Contains('[string]::IsNullOrWhiteSpace([string]$Review.independentReviewer)'))
  Assert ($source.Contains('$Review.status -cne ''approved'''))
  Assert (-not $source.Contains('OWNER_TEAM_EMERGENCY_V1'))
}
Check 'owner runner is a separate mode and never labels its record independent review' {
  $source=Get-Content -LiteralPath $ownerRunner -Raw
  Assert ($source.Contains('[switch]$RunOwnerTeamAuthorizedMetadata'))
  Assert ($source.Contains('OwnerTeamAuthorityRecordPath'))
  Assert ($source.Contains('authorityMode=''OWNER_TEAM_EMERGENCY_V1'''))
  Assert (-not $source.Contains('ReviewRecordPath'))
  Assert (-not $source.Contains('independentReviewer'))
  Assert ($source.Contains('independentTechnicalApprovalAuthenticated=$false'))
}
$targetName='Assert-ServiceBoundTargetEvidence'
$originalTarget=$independentAst.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $targetName},$true)
$ownerTarget=$ownerAst.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $targetName},$true)
Check 'keeps exact Railway project, environment, service, deployment, proxy, CA and freshness gates' {
  Assert ($null -ne $originalTarget -and $null -ne $ownerTarget)
  $originalText=[regex]::Replace($originalTarget.Extent.Text,"\r\n?","`n")
  $ownerText=[regex]::Replace($ownerTarget.Extent.Text,"\r\n?","`n")
  Assert ($originalText -ceq $ownerText)
}
Check 'binds the existing TLS, read-only, source, SQL, core, relay and validator artifacts' {
  $source=Get-Content -LiteralPath $ownerRunner -Raw
  Assert ($source.Contains('$sourceSha = ''72698104cc586995a49296db218ee4fd2d5390eb'''))
  Assert ($source.Contains('tls=''verify-full''; readOnly=$true'))
  Assert ($source.Contains('New-CreateNewFile -PathValue $attemptMarker -ProtectAcl'))
  Assert ($source.Contains("RELAY_RESULT=completed:1"))
  Assert ($source.Contains("CLEANUP_COMPLETE"))
  $authModule=Join-Path $PSScriptRoot 'OwnerTeamAuthorization.psm1'
  $pin=([regex]::Match($source,'\$ownerTeamAuthorizationModuleSha = ''([0-9A-F]{64})''')).Groups[1].Value
  Assert ($pin -ceq (Get-FileHash -LiteralPath $authModule -Algorithm SHA256).Hash)
}
Check 'binds the portable PostgreSQL 18.6 executable, archive, manifest, and validator' {
  $source=Get-Content -LiteralPath $ownerRunner -Raw
  Assert ($source.Contains('$nativeArchiveSha256 = ''E2246BA91D22345BC3D017586C09EDE52D9DF180B1EEB480F050445F1CAD84E2'''))
  Assert ($source.Contains('$nativeManifestSha256 = ''A67C9811F6C42F2BD34C662C9BBD86709D64692EE0711C44A5500BE6B857B5C9'''))
  Assert ($source.Contains('$nativePsqlSha256 = ''FDE952534F520909C02DB04675588ECB1DA8D618B6E5C93E106F42A752DAF720'''))
  Assert ($source.Contains('Assert-TqVerifiedNativePostgresClient'))
  Assert ($source.Contains('Assert-TqNativePostgresClientAcl'))
  Assert ($source.Contains('nativeClientValidatorSha256 = $nativeClientModuleSha'))
  $authModule=Join-Path $PSScriptRoot 'OwnerTeamAuthorization.psm1'
  $authText=Get-Content -LiteralPath $authModule -Raw
  Assert ($authText.Contains('nativeClientArchiveSha256') -and $authText.Contains('nativeClientPath'))
  Assert ($source.Contains('$nativeClientModuleSha = ''5015FB2EAB0F9CBEB573AF2DC94BC6EA3D96BD0E591C47B51311D887AA27A8EB'''))
}
Check 'owner runner refuses execution without one-use confirmation before psql' {
  $child=Start-BoundedChild (Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe') `
    @('-NoLogo','-NoProfile','-NonInteractive','-File',$ownerRunner) $PSScriptRoot
  $result=Wait-BoundedChild $child 10000
  Assert ($result.ExitCode -eq 1 -and $result.OutputComplete -and
    $result.Stdout.Contains('PSQL_STARTED=FALSE') -and
    $result.Stdout.Contains('PR50_OWNER_TEAM_METADATA_SESSION=STOP'))
}
Check 'owner runner refuses missing owner authority and operation record paths before psql' {
  $child=Start-BoundedChild (Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe') `
    @('-NoLogo','-NoProfile','-NonInteractive','-File',$ownerRunner,
      '-RunOwnerTeamAuthorizedMetadata','-Confirmation','RUN-ONE-OWNER-TEAM-PR50-METADATA-SESSION') $PSScriptRoot
  $result=Wait-BoundedChild $child 10000
  Assert ($result.ExitCode -eq 1 -and $result.OutputComplete -and
    $result.Stdout.Contains('PSQL_STARTED=FALSE') -and
    $result.Stdout.Contains('METADATA_AUTHORIZATION_MISSING'))
}

Write-Output "OWNER_TEAM_PRODUCTION_GATE_TESTS=$passed; FAILED=0; PRODUCTION_CONNECTIONS=0"
