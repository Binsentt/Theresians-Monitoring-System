$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot 'MetadataExecution.psm1') -Force
$passed=0
function Check([string]$Name,[scriptblock]$Action) {
  & $Action
  $script:passed++
  Write-Output "PASS: $Name"
}
function Reject([string]$Expected,[scriptblock]$Action) {
  try { & $Action; throw 'TEST_EXPECTED_REJECTION' }
  catch { if ($_.Exception.Message -cne $Expected) { throw "Wrong failure: expected $Expected; got $($_.Exception.Message)" } }
}
$nl=[Environment]::NewLine
$valid=[pscustomobject]@{Started=$true;TimedOut=$false;Terminated=$true;OutputComplete=$true;ExitCode=0;Stdout=("ROLLBACK"+$nl+"PASS: pre-026 metadata prerequisites verified; no migration or application data query was executed."+$nl+"ROLLBACK"+$nl+"PR50_SUPPLEMENT=CATALOG_PASSED_RUNTIME_REVIEW_REQUIRED"+$nl+"ROLLBACK"+$nl+"PR50_SUPPLEMENT_V3=CATALOG_COLLECTED_REVIEW_REQUIRED"+$nl);Stderr=''}
Check 'complete metadata result' { Assert-MetadataResult $valid }
$serviceBoundValid = $valid.PSObject.Copy()
$serviceBoundValid.Stdout += 'SERVICE_BOUND_TARGET_IDENTITY=PASS' + $nl +
  'SERVICE_BOUND_SUPPLEMENT_IDENTITY=PASS' + $nl +
  'SERVICE_BOUND_SUPPLEMENT_V2_IDENTITY=PASS' + $nl
Check 'service-bound result requires all three fresh identity completion markers' {
  Assert-MetadataResult -Result $serviceBoundValid -UseServiceBoundTarget
}
foreach ($marker in @(
  'SERVICE_BOUND_TARGET_IDENTITY=PASS',
  'SERVICE_BOUND_SUPPLEMENT_IDENTITY=PASS',
  'SERVICE_BOUND_SUPPLEMENT_V2_IDENTITY=PASS'
)) {
  $missingMarker = $serviceBoundValid.PSObject.Copy()
  $missingMarker.Stdout = $missingMarker.Stdout.Replace($marker + $nl, '')
  Check "service-bound result rejects missing $marker" {
    Reject 'METADATA_TARGET_BINDING_INCOMPLETE' {
      Assert-MetadataResult -Result $missingMarker -UseServiceBoundTarget
    }
  }
}
foreach ($entry in @(
  @('Started',$false,'METADATA_PROCESS_FAILED'),
  @('TimedOut',$true,'METADATA_TIMEOUT'),
  @('Terminated',$false,'METADATA_PROCESS_FAILED'),
  @('OutputComplete',$false,'METADATA_OUTPUT_INCOMPLETE'),
  @('ExitCode',3,'METADATA_SQL_FAILED'),
  @('Stdout',("ROLLBACK"+$nl),'METADATA_COMPLETION_MISSING'),
  @('Stdout',$valid.Stdout.Replace('ROLLBACK','COMMIT'),'METADATA_COMPLETION_MISSING'),
  @('Stdout',([regex]::new('(?m)^ROLLBACK\r?\n')).Replace($valid.Stdout,'',1),'METADATA_COMPLETION_MISSING'),
  @('Stdout',$valid.Stdout.Replace('PASS: pre-026 metadata prerequisites verified; no migration or application data query was executed.',''),'METADATA_COMPLETION_MISSING'),
  @('Stdout',$valid.Stdout.Replace('PR50_SUPPLEMENT=CATALOG_PASSED_RUNTIME_REVIEW_REQUIRED',''),'METADATA_COMPLETION_MISSING'),
  @('Stdout',$valid.Stdout.Replace('PR50_SUPPLEMENT_V3=CATALOG_COLLECTED_REVIEW_REQUIRED',''),'METADATA_COMPLETION_MISSING'),
  @('Stderr','unexpected diagnostic','METADATA_UNSAFE_OUTPUT'),
  @('Stdout',($valid.Stdout+[char]27+'[31m'),'METADATA_UNSAFE_OUTPUT'),
  @('Stdout',($valid.Stdout+'postgresql://secret@host'),'METADATA_UNSAFE_OUTPUT'),
  @('Stdout',($valid.Stdout+'SCRAM-SHA-256$secret'),'METADATA_UNSAFE_OUTPUT')
)) {
  $record=$valid.PSObject.Copy()
  $record.($entry[0])=$entry[1]
  Check ("reject "+$entry[0]+" "+$entry[2]) { Reject $entry[2] { Assert-MetadataResult $record } }
}
Check 'synthetic refuses production address before any child launch' {
  Reject 'SYNTHETIC_TARGET_REJECTED' { Assert-SyntheticMetadataTarget 'railway' 'ballast.proxy.rlwy.net' 5432 ('a'*48) }
}
Check 'synthetic refuses production database on loopback' {
  Reject 'SYNTHETIC_TARGET_REJECTED' { Assert-SyntheticMetadataTarget 'railway' '127.0.0.1' 55432 ('a'*48) }
}
Check 'synthetic requires CI and random run sentinel' {
  Reject 'SYNTHETIC_TARGET_REJECTED' { Assert-SyntheticMetadataTarget 'tq_pre026_limited_test_ci' '127.0.0.1' 12345 '' }
}
Write-Output "METADATA_CONTRACT_TESTS=$passed; FAILED=0"
