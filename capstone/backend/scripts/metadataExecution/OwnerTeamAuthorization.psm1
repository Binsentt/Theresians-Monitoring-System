Set-StrictMode -Version Latest

function Stop-TqOwnerAuthority([string]$Code) {
  throw "OWNER_AUTHORIZATION_REJECTED:$Code"
}

function Test-TqPinnedDigest([object]$Value, [int]$Length) {
  return ([string]$Value -match "^[0-9A-Fa-f]{$Length}$")
}

function ConvertFrom-TqOwnerJsonValue([object]$Value) {
  if ($null -eq $Value) { return $null }
  if ($Value -is [System.Collections.IDictionary]) {
    $properties = [ordered]@{}
    foreach ($key in $Value.Keys) {
      $properties[[string]$key] = ConvertFrom-TqOwnerJsonValue $Value[$key]
    }
    return [pscustomobject]$properties
  }
  if ($Value -is [Array]) {
    $items = New-Object 'object[]' $Value.Length
    for ($index = 0; $index -lt $Value.Length; $index++) {
      $items[$index] = ConvertFrom-TqOwnerJsonValue $Value[$index]
    }
    return ,$items
  }
  return $Value
}

function ConvertFrom-TqOwnerJsonElement([object]$Element) {
  switch ($Element.ValueKind.ToString()) {
    'Object' {
      $properties = [ordered]@{}
      foreach ($property in $Element.EnumerateObject()) {
        $properties[$property.Name] = ConvertFrom-TqOwnerJsonElement $property.Value
      }
      return [pscustomobject]$properties
    }
    'Array' {
      $items = New-Object 'System.Collections.Generic.List[object]'
      foreach ($item in $Element.EnumerateArray()) {
        $items.Add((ConvertFrom-TqOwnerJsonElement $item))
      }
      return ,$items.ToArray()
    }
    'String' { return $Element.GetString() }
    'Number' {
      [long]$integer = 0
      if ($Element.TryGetInt64([ref]$integer)) { return $integer }
      [decimal]$decimal = 0
      if ($Element.TryGetDecimal([ref]$decimal)) { return $decimal }
      return $Element.GetDouble()
    }
    'True' { return $true }
    'False' { return $false }
    'Null' { return $null }
    default { throw 'OWNER_EVIDENCE_JSON_INVALID' }
  }
}

function ConvertFrom-TqOwnerEvidenceJson([string]$Json) {
  if ([string]::IsNullOrWhiteSpace($Json)) { throw 'OWNER_EVIDENCE_JSON_INVALID' }
  try {
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
      Add-Type -AssemblyName System.Web.Extensions -ErrorAction Stop
      $serializer = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
      $serializer.MaxJsonLength = 1048576
      $serializer.RecursionLimit = 32
      $parsed = $serializer.DeserializeObject($Json)
      if ($parsed -isnot [System.Collections.IDictionary]) { throw 'OWNER_EVIDENCE_JSON_INVALID' }
      return ConvertFrom-TqOwnerJsonValue $parsed
    }

    $document = [System.Text.Json.JsonDocument]::Parse($Json)
    try {
      if ($document.RootElement.ValueKind.ToString() -cne 'Object') { throw 'OWNER_EVIDENCE_JSON_INVALID' }
      return ConvertFrom-TqOwnerJsonElement $document.RootElement
    } finally {
      $document.Dispose()
    }
  } catch {
    throw 'OWNER_EVIDENCE_JSON_INVALID'
  }
}

function ConvertTo-TqOwnerUtc([object]$Value, [string]$Code) {
  if ($Value -isnot [string] -or $Value -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$') {
    Stop-TqOwnerAuthority $Code
  }
  try {
    return [DateTimeOffset]::Parse($Value,
      [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::AssumeUniversal)
  } catch {
    Stop-TqOwnerAuthority $Code
  }
}

function Assert-TqExactObjectProperties([object]$Value, [string[]]$Required, [string]$Code) {
  if ($null -eq $Value) { Stop-TqOwnerAuthority $Code }
  $actual = @($Value.PSObject.Properties | ForEach-Object { $_.Name })
  if ($actual.Count -ne $Required.Count) { Stop-TqOwnerAuthority $Code }
  foreach ($name in $Required) {
    if ($actual -cnotcontains $name) { Stop-TqOwnerAuthority $Code }
  }
}

function Assert-TqRuntimeRoleEvidence {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][object]$Runtime,
    [Parameter(Mandatory = $true)][string]$ExpectedWebsiteServiceId,
    [Parameter(Mandatory = $true)][string]$ExpectedRuntimeRole,
    [Parameter(Mandatory = $true)][DateTimeOffset]$NowUtc
  )

  $required = @('schemaVersion','websiteServiceId','runtimeRole','sourceKind','verifiedUtc')
  Assert-TqExactObjectProperties -Value $Runtime -Required $required -Code 'RUNTIME_EVIDENCE_INVALID'
  if (($Runtime.schemaVersion -isnot [int] -and $Runtime.schemaVersion -isnot [long]) -or
      $Runtime.schemaVersion -ne 1 -or
      $Runtime.websiteServiceId -isnot [string] -or
      $Runtime.websiteServiceId -cne $ExpectedWebsiteServiceId -or
      $Runtime.runtimeRole -isnot [string] -or
      $Runtime.runtimeRole -cnotmatch '^[a-z][a-z0-9_]{0,62}$' -or
      $Runtime.runtimeRole -cne $ExpectedRuntimeRole -or
      $Runtime.sourceKind -isnot [string] -or
      $Runtime.sourceKind -cne 'railway-dashboard-resolved-variable') {
    Stop-TqOwnerAuthority 'RUNTIME_EVIDENCE_INVALID'
  }
  $verifiedUtc = ConvertTo-TqOwnerUtc $Runtime.verifiedUtc 'RUNTIME_EVIDENCE_INVALID'
  if ($verifiedUtc -gt $NowUtc -or $verifiedUtc -lt $NowUtc.AddMinutes(-30)) {
    Stop-TqOwnerAuthority 'RUNTIME_EVIDENCE_STALE'
  }
  return [pscustomobject]@{ Status = 'VALIDATED'; VerifiedUtc = $verifiedUtc }
}

function Assert-TqOwnerTeamAuthorization {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)][object]$AuthorityRecord,
    [Parameter(Mandatory = $true)][object]$SessionAuthorization,
    [Parameter(Mandatory = $true)][System.Collections.IDictionary]$Bindings,
    [Parameter(Mandatory = $true)][string]$AuthorityEvidenceSha256,
    [Parameter(Mandatory = $true)][string]$AuthorityRecordSha256,
    [Parameter(Mandatory = $true)][DateTimeOffset]$NowUtc,
    [string]$ConsumedAttemptMarkerPath
  )

  $bindingNames = @(
    'candidateSha','runnerSha256','coreSha256','ownerSqlSha256','supplementSqlSha256',
    'validatorSha256','relaySha256','relayLauncherSha256','boundedHelperSha256','ownerTeamAuthorizationValidatorSha256',
    'nativeClientPath','nativeClientBinPath','nativeClientArchivePath','nativeClientManifestPath',
    'nativeClientArchiveSha256','nativeClientManifestSha256','nativePsqlSha256','nativeClientValidatorSha256',
    'targetBindingScheme','targetEvidenceSha256','runtimeRoleEvidenceSha256','runtimeRole','tlsMode','readOnly'
  )
  if ($Bindings.Count -ne $bindingNames.Count) { Stop-TqOwnerAuthority 'BINDINGS_INVALID' }
  foreach ($name in $bindingNames) {
    if (-not $Bindings.Contains($name)) { Stop-TqOwnerAuthority 'BINDINGS_INVALID' }
  }

  $authorityNames = @(
    'schemaVersion','authorityMode','status','scope','operation','authorizerIdentity','authorizerRole',
    'authorityBasisKind','authorityBasisEvidenceSha256','authorityBasisVerified','authorityBasisVerificationMethod',
    'authorityBasisVerifiedUtc','authorityBasisExpiresUtc','institutionalMandateClaimed','independentTechnicalApprovalAuthenticated',
    'independentTechnicalApprovalAcknowledgement','residualRiskAccepted','createdUtc','expiresUtc','attemptId'
  ) + $bindingNames
  Assert-TqExactObjectProperties -Value $AuthorityRecord -Required $authorityNames -Code 'AUTHORITY_RECORD_FIELDS_INVALID'
  $sessionNames = @('schemaVersion','authorityMode','status','scope','authorityRecordSha256','authorizerIdentity','attemptId','expiresUtc')
  Assert-TqExactObjectProperties -Value $SessionAuthorization -Required $sessionNames -Code 'SESSION_RECORD_FIELDS_INVALID'

  if ($AuthorityRecord.schemaVersion -ne 1 -or
      $AuthorityRecord.authorityMode -cne 'OWNER_TEAM_EMERGENCY_V1' -or
      $AuthorityRecord.status -cne 'verified' -or
      $AuthorityRecord.scope -cne 'PR50_METADATA_ONLY_SERVICE_BOUND_V1' -or
      $AuthorityRecord.operation -cne 'READ_ONLY_METADATA_INSPECTION' -or
      $AuthorityRecord.authorizerIdentity -cne 'Vincent Angelo Tafalla' -or
      $AuthorityRecord.authorizerRole -cne 'Capstone Owner' -or
      $AuthorityRecord.authorityBasisKind -cne 'SERVICE_OWNER_ACCOUNT_AUTHORITY' -or
      $AuthorityRecord.authorityBasisVerified -isnot [bool] -or -not $AuthorityRecord.authorityBasisVerified -or
      $AuthorityRecord.authorityBasisVerificationMethod -cne 'RAILWAY_MCP_WHOAMI_AND_PROJECT_ACCESS' -or
      $AuthorityRecord.institutionalMandateClaimed -isnot [bool] -or $AuthorityRecord.institutionalMandateClaimed -or
      $AuthorityRecord.independentTechnicalApprovalAuthenticated -isnot [bool] -or
      $AuthorityRecord.independentTechnicalApprovalAuthenticated -or
      $AuthorityRecord.independentTechnicalApprovalAcknowledgement -cne 'INDEPENDENT_TECHNICAL_APPROVAL_NOT_AUTHENTICATED' -or
      $AuthorityRecord.residualRiskAccepted -isnot [bool] -or -not $AuthorityRecord.residualRiskAccepted) {
    Stop-TqOwnerAuthority 'AUTHORITY_OR_RISK_ACKNOWLEDGEMENT_INVALID'
  }

  if (-not (Test-TqPinnedDigest $AuthorityEvidenceSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecordSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.authorityBasisEvidenceSha256 64) -or
      -not ([string]$AuthorityRecord.authorityBasisEvidenceSha256).Equals($AuthorityEvidenceSha256,[StringComparison]::OrdinalIgnoreCase)) {
    Stop-TqOwnerAuthority 'AUTHORITY_EVIDENCE_HASH_MISMATCH'
  }

  foreach ($name in $bindingNames) {
    $expected = $Bindings[$name]
    $actual = $AuthorityRecord.$name
    if ($name -eq 'readOnly') {
      if ($actual -isnot [bool] -or -not $actual -or $expected -isnot [bool] -or -not $expected) {
        Stop-TqOwnerAuthority 'EXECUTION_BINDING_MISMATCH'
      }
    } elseif (-not ([string]$actual).Equals([string]$expected,[StringComparison]::Ordinal)) {
      Stop-TqOwnerAuthority 'EXECUTION_BINDING_MISMATCH'
    }
  }

  if (-not (Test-TqPinnedDigest $AuthorityRecord.candidateSha 40) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.runnerSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.coreSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.ownerSqlSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.supplementSqlSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.validatorSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.relaySha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.relayLauncherSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.boundedHelperSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.ownerTeamAuthorizationValidatorSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.nativeClientArchiveSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.nativeClientManifestSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.nativePsqlSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.nativeClientValidatorSha256 64) -or
      -not [IO.Path]::IsPathRooted([string]$AuthorityRecord.nativeClientPath) -or
      -not [IO.Path]::IsPathRooted([string]$AuthorityRecord.nativeClientBinPath) -or
      -not [IO.Path]::IsPathRooted([string]$AuthorityRecord.nativeClientArchivePath) -or
      -not [IO.Path]::IsPathRooted([string]$AuthorityRecord.nativeClientManifestPath) -or
      -not ([string]$AuthorityRecord.nativeClientPath).EndsWith('\psql.exe',[StringComparison]::OrdinalIgnoreCase) -or
      -not ([string]$AuthorityRecord.nativeClientBinPath).EndsWith('\bin',[StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.targetEvidenceSha256 64) -or
      -not (Test-TqPinnedDigest $AuthorityRecord.runtimeRoleEvidenceSha256 64) -or
      $AuthorityRecord.targetBindingScheme -cne 'RAILWAY_SERVICE_BOUND_V1' -or
      $AuthorityRecord.runtimeRole -cnotmatch '^[a-z][a-z0-9_]{0,62}$' -or
      $AuthorityRecord.tlsMode -cne 'verify-full') {
    Stop-TqOwnerAuthority 'EXECUTION_BINDING_INVALID'
  }

  $createdUtc = ConvertTo-TqOwnerUtc $AuthorityRecord.createdUtc 'AUTHORITY_TIME_INVALID'
  $authorityVerifiedUtc = ConvertTo-TqOwnerUtc $AuthorityRecord.authorityBasisVerifiedUtc 'AUTHORITY_TIME_INVALID'
  $authorityBasisExpiryUtc = ConvertTo-TqOwnerUtc $AuthorityRecord.authorityBasisExpiresUtc 'AUTHORITY_TIME_INVALID'
  $authorityExpiryUtc = ConvertTo-TqOwnerUtc $AuthorityRecord.expiresUtc 'AUTHORITY_TIME_INVALID'
  $sessionExpiryUtc = ConvertTo-TqOwnerUtc $SessionAuthorization.expiresUtc 'SESSION_TIME_INVALID'
  if ($createdUtc -gt $NowUtc -or $authorityVerifiedUtc -gt $NowUtc -or
      $authorityVerifiedUtc -lt $NowUtc.AddMinutes(-30) -or
      $authorityBasisExpiryUtc -lt $authorityExpiryUtc -or
      $authorityExpiryUtc -le $NowUtc -or $authorityExpiryUtc -le $createdUtc -or
      ($authorityExpiryUtc - $createdUtc) -gt [TimeSpan]::FromMinutes(30) -or
      $sessionExpiryUtc -ne $authorityExpiryUtc) {
    Stop-TqOwnerAuthority 'AUTHORITY_EXPIRED_OR_INVALID_WINDOW'
  }

  if ($AuthorityRecord.attemptId -cnotmatch '^[A-Za-z0-9_-]{8,64}$' -or
      $SessionAuthorization.schemaVersion -ne 1 -or
      $SessionAuthorization.authorityMode -cne 'OWNER_TEAM_EMERGENCY_V1' -or
      $SessionAuthorization.status -cne 'authorized' -or
      $SessionAuthorization.scope -cne 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1' -or
      -not ([string]$SessionAuthorization.authorityRecordSha256).Equals($AuthorityRecordSha256,[StringComparison]::OrdinalIgnoreCase) -or
      $SessionAuthorization.authorizerIdentity -cne $AuthorityRecord.authorizerIdentity -or
      $SessionAuthorization.attemptId -cne $AuthorityRecord.attemptId) {
    Stop-TqOwnerAuthority 'SESSION_RECORD_BINDING_INVALID'
  }
  if ($ConsumedAttemptMarkerPath -and (Test-Path -LiteralPath $ConsumedAttemptMarkerPath)) {
    Stop-TqOwnerAuthority 'AUTHORIZATION_ALREADY_CONSUMED'
  }

  return [pscustomobject]@{
    Status = 'VALIDATED'
    AuthorityMode = 'OWNER_TEAM_EMERGENCY_V1'
    Scope = 'ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1'
    AttemptId = [string]$AuthorityRecord.attemptId
    IndependentTechnicalApprovalAuthenticated = $false
  }
}

Export-ModuleMember -Function Assert-TqOwnerTeamAuthorization, Assert-TqRuntimeRoleEvidence, ConvertFrom-TqOwnerEvidenceJson
