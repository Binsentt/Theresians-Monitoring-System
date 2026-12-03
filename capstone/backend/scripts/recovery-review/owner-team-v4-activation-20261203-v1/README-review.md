# Owner/Team V4 authorization activation — review package

**Status:** isolated review candidate. Not staged into the protected production directory, not approved, not activated, and not an authorization to connect.

## Purpose and boundary

This versioned PowerShell 5.1 helper closes the missing local activation step for a pending Owner/Team V4 metadata proposal. After validating the exact pending proposal and its embedded authority/session records, the owner must type an attempt-specific confirmation bound to the proposal, this helper, and its module. The helper then writes protected copies of the authority and one-use session records plus a sanitized activation receipt into a same-volume staging directory and atomically renames that directory into `activated-attempts/<attemptId>`.

It does **not** collect fresh Railway evidence, create a proposal, create production authority records from unverified inputs, start the metadata runner or relay, launch `psql`, or connect to PostgreSQL. It does not change the old V4 source pins or any protected V4 file. The previous expired proposal/attempt must not be passed to this helper.

Independent approval remains recorded as not authenticated, and institutional mandate remains unclaimed. The typed prompt explicitly discloses both and requires attempt-specific residual-risk acceptance. This local activation mechanism does not authenticate a reviewer or turn Owner/Team authority into independent approval.

## Candidate artifacts

- `Activate-OwnerTeamMetadataProposal-v1.ps1` — production entrypoint; fixed package/source pins; Windows PowerShell 5.1 only.
- `OwnerTeamActivation.psm1` — confirmation, freshness, ACL, one-use, staging, atomic publication, and safe cleanup logic.
- `Test-OwnerTeamActivation.ps1` — synthetic lifecycle and filesystem regression tests; all test files are restricted to a unique temp fixture.
- `Test-ActivationEntryPoint.ps1` — AST/static contract checks; rejects production/network commands and recursive cleanup.
- `Test-V4FunctionImport.ps1` — verifies parsing/import of the exact pinned V4 validation function definitions without invoking those validators.

## Existing source and artifact bindings retained

These are the existing V4 inputs the new helper checks. This review candidate does not rewrite or replace them.

| Input | Binding |
|---|---|
| Website source | `72698104cc586995a49296db218ee4fd2d5390eb` |
| V4 runner source | `66583caefab23a54b560750331b9edc38985e1cc` |
| V4 proposal helper | `Prepare-OwnerTeamMetadataProposal-20261202-v2.ps1`, SHA-256 `766C28A9C9278F89690E34F0C8F652B0FA97D1FF730F2F3F824D2C0B5724A0FD` |
| V4 production runner | `Invoke-OwnerTeamProductionMetadata.ps1`, SHA-256 `4C082AFB081C63F39DAD96D763EB7045C3FA78B7BB4F798B6AD217B1EC1831E9` |
| V4 authorization validator | `OwnerTeamAuthorization.psm1`, SHA-256 `D8432E59051D03B1DB0AB1947D3ADB15E776EFB90185943B18644B44EB0B3262` |
| V4 native-client validator | `NativePostgresClient.psm1`, SHA-256 `5015FB2EAB0F9CBEB573AF2DC94BC6EA3D96BD0E591C47B51311D887AA27A8EB` |
| V4 owner SQL | SHA-256 `2B83C9655784A2C27A36D4C2EC0FC0C341EB51F993CCFFB603B8A32762378809` |
| V4 supplement SQL | SHA-256 `130031A58E4C9FAD697DCFB74C6A35D83CEA012C051A1949DFEE269642618C3B` |
| PostgreSQL 18.6 portable archive | SHA-256 `E2246BA91D22345BC3D017586C09EDE52D9DF180B1EEB480F050445F1CAD84E2` |
| PostgreSQL 18.6 client manifest | SHA-256 `A67C9811F6C42F2BD34C662C9BBD86709D64692EE0711C44A5500BE6B857B5C9` |
| PostgreSQL 18.6 `psql.exe` | SHA-256 `FDE952534F520909C02DB04675588ECB1DA8D618B6E5C93E106F42A752DAF720` |

The production entrypoint revalidates the pinned V4 proposal helper and its exact validator functions, checks the production package and evidence, verifies the native client and its ACLs, and revalidates all proposal/evidence hashes and timestamps after the owner confirms. It imports the authorization and native-client modules only after checking their exact pinned hashes, ACLs, and reparse-free paths.

## Security behavior for review

1. Requires Windows PowerShell 5.1, elevation, C: NTFS, and fully encrypted BitLocker with protection on and 100% encryption.
2. Requires the activation helper/module and V4 package under their fixed paths, current-user ownership, protected DACLs with exactly one FullControl allow entry each for current SID, SYSTEM, and Administrators, and no reparse components. Imported modules are hash/ACL checked before loading.
3. Requires exact proposal SHA-256, 32-character attempt ID, exact four-file proposal directory, strict UTF-8 JSON, exact proposal fields/scope, matching embedded authority/session SHA-256 values, a 30-minute maximum window, fresh/non-future evidence, authenticated target bindings, runtime username, and existing V4/native-client validation.
4. Requires an exact locally typed confirmation string including attempt ID, proposal SHA-256, activation helper/module hashes, operation scope, residual-risk acceptance, and the disclosures that independent approval is not authenticated and no institutional mandate is claimed.
5. Uses create-new UTF-8/no-BOM files, flushes them, validates exact hashes and ACLs, and publishes a complete same-volume directory by atomic rename. Existing paths are never overwritten.
6. Rejects prior activation and both the V4 runner's `<attemptId>.consumed` marker and the older `attempt-<attemptId>` marker. Atomic destination creation also arbitrates concurrent activation attempts.
7. Partial-stage cleanup only deletes known file names in a random staging directory after a no-reparse/path check; it never recursively deletes arbitrary trees. Uncertain publication/cleanup is fail-closed and must not be retried without reconciliation.
8. Produces only paths, hashes, status codes, owner SID, confirmation hash, and timestamps. It never prints authorization/evidence contents or credentials.

## Validation performed

On 2026-12-03, the synthetic suite completed with:

| Runtime | Lifecycle tests | Entry-point AST contract | Pinned V4 function import |
|---|---:|---|---|
| Windows PowerShell 5.1 (5.1.26100.9818) | 34/34 passed | PASS | PASS (10 functions loaded; validators not executed) |
| PowerShell 7 (7.6.9) | 34/34 passed | PASS | PASS (10 functions loaded; validators not executed) |

Coverage includes exact confirmation and rejection, valid seven-digit UTC fractions, malformed/stale/future/expired timestamps, >30-minute expiry, attempt/proposal mismatch, already-confirmed and modified records, scope expansion, duplicate and consumed attempts, create-new behavior, partial staging failure and cleanup, atomic publish, unsafe/duplicate ACL identities, reparse points, PS7 production rejection, non-elevation, and BitLocker failure. Tests used synthetic records and temporary folders only. The static entrypoint test confirms no runner, relay, database, network, or credential-handling command is present.

Commands used in Windows PowerShell 5.1 and PowerShell 7; the harness tests the elevation gate with synthetic inputs and ACL/filesystem operations are limited to disposable temp fixtures:

```powershell
$reviewDir = 'C:\Users\vince\.codex\visualizations\2026\09\07\01a07c01-31f2-7e71-aab0-4ba92e24885c\owner-team-v4-activation-20261203-v1'
$v4Package = 'C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pr50-combined-metadata-runner-v4-owner-team'
Set-Location -LiteralPath $reviewDir
powershell.exe -NoProfile -File "$reviewDir\Test-OwnerTeamActivation.ps1"
powershell.exe -NoProfile -File "$reviewDir\Test-ActivationEntryPoint.ps1"
powershell.exe -NoProfile -File "$reviewDir\Test-V4FunctionImport.ps1" -ActivationScriptPath "$reviewDir\Activate-OwnerTeamMetadataProposal-v1.ps1" -V4ProposalHelperPath "$v4Package\Prepare-OwnerTeamMetadataProposal-20261202-v2.ps1" -V4ProposalHelperSha256 766C28A9C9278F89690E34F0C8F652B0FA97D1FF730F2F3F824D2C0B5724A0FD
pwsh.exe -NoProfile -File "$reviewDir\Test-OwnerTeamActivation.ps1"
pwsh.exe -NoProfile -File "$reviewDir\Test-ActivationEntryPoint.ps1"
pwsh.exe -NoProfile -File "$reviewDir\Test-V4FunctionImport.ps1" -ActivationScriptPath "$reviewDir\Activate-OwnerTeamMetadataProposal-v1.ps1" -V4ProposalHelperPath "$v4Package\Prepare-OwnerTeamMetadataProposal-20261202-v2.ps1" -V4ProposalHelperSha256 766C28A9C9278F89690E34F0C8F652B0FA97D1FF730F2F3F824D2C0B5724A0FD
```

The runtime integration of the production entrypoint itself was not executed: its fixed protected staging path and live owner/elevation/evidence gates are intentionally unavailable in this synthetic environment. No production helper, relay, `psql` inspection, or Railway operation was run.

## Review decision requested

Please review the exact files and hashes in `artifact-manifest.sha256` and decide whether this activation helper is acceptable for the stated local-only activation boundary. In particular, review PowerShell 5.1 module-loading and AST extraction, Windows DACL/BitLocker/path behavior, UTC/one-use enforcement, atomic publication and cleanup, and consistency with the V4 runner's consumed-marker lifecycle. Provide your qualifications, project involvement/independence, exact reviewed hashes, findings, and approve/reject decision. No qualification title or institutional mandate is prescribed by the protected V4 README; the review should be performed by someone competent in the touched Windows/PowerShell security and PostgreSQL authorization controls, without claiming a formal institutional requirement.

PR #53's earlier approval does not cover these new artifacts. Its approval, the owner/developer review, and owner acceptance of metadata-operation residual risk are not substituted for this exact artifact review. No reviewer identity or approval is asserted in this package.

## After an accepted review

Do not reuse expired attempt `3d3f23e69f624fa0848eaa08dc424c75` or any retired authorization. After review accepts these exact hashes, stage the two production files into the separate protected path hard-coded by the script: `C:\Users\vince\Documents\Theresians-Production-Backups\postgres-preflight\pr50-owner-team-activation-v1`. Use the existing protected-file procedure, verify its manifest, and leave all V4 files unchanged. When eligible to execute, collect/refresh required target/runtime/authority evidence, generate a new proposal, verify its exact binding and expiry, and obtain fresh attempt-specific owner confirmation. Then invoke the helper once using the new proposal's attempt ID/hash and the reviewed helper/module hashes. It prints the active authority/session paths and does not run the metadata runner. The existing V4 metadata runner remains a later, separately invoked step under a fresh valid owner authorization and its unchanged checks. No backup, migration, role/configuration change, deployment, or restart is authorized by this activation package.
