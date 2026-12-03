[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$ActivationScriptPath,
  [Parameter(Mandatory=$true)][string]$V4ProposalHelperPath,
  [Parameter(Mandatory=$true)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$V4ProposalHelperSha256
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not (Test-Path -LiteralPath $ActivationScriptPath -PathType Leaf) -or -not (Test-Path -LiteralPath $V4ProposalHelperPath -PathType Leaf)) { throw 'PINNED_FUNCTION_INPUT_MISSING' }
$actual = (Get-FileHash -LiteralPath $V4ProposalHelperPath -Algorithm SHA256).Hash
if ($actual -cne $V4ProposalHelperSha256.ToUpperInvariant()) { throw 'V4_PROPOSAL_HELPER_HASH_MISMATCH' }
$tokens = $null
$errors = $null
$activationAst = [Management.Automation.Language.Parser]::ParseFile($ActivationScriptPath,[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'ACTIVATION_SCRIPT_PARSE_FAILED' }
$nodes = @($activationAst.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Import-PinnedV4Checks'},$true))
if ($nodes.Count -ne 1) { throw 'V4_IMPORT_FUNCTION_MISSING_OR_DUPLICATED' }
$script:proposalHelper = [IO.Path]::GetFullPath($V4ProposalHelperPath)
$script:proposalHelperSha = $V4ProposalHelperSha256.ToUpperInvariant()
function Stop-Activation([string]$Code) { throw ('ACTIVATION_STOP:' + $Code) }
function Get-FileHashUpper([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant() }
. ([scriptblock]::Create($nodes[0].Extent.Text))
$checks = Import-PinnedV4Checks
. $checks
$expected = @('Stop-Helper','Assert-FileSha','Assert-NoReparseChain','Assert-RestrictedAcl','Read-StrictJson','Assert-ExactFields','Parse-StrictUtc','Assert-AuthorityBasis','Assert-ProductionPins','Assert-ProductionTarget')
$missing = @($expected | Where-Object { -not (Get-Command -Name $_ -CommandType Function -ErrorAction SilentlyContinue) })
if ($missing.Count -ne 0) { throw ('V4_PINNED_FUNCTION_IMPORT_INCOMPLETE:' + ($missing -join ',')) }
Write-Output ('V4_PINNED_FUNCTION_IMPORT=PASS; FUNCTIONS=' + $expected.Count + '; PRODUCTION_VALIDATORS_EXECUTED=FALSE')
