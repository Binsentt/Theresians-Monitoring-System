# Combined metadata runner and emergency Website handoff

This separate candidate does not change PR #50. Its Website source binding is
72698104cc586995a49296db218ee4fd2d5390eb. The restricted-reader preflight remains
separately pinned to 57908cba66e39a187caa290b2bd1eb0a776f7d26.

## Execution boundary

The protected V1 package is preserved. Stage this candidate into a new protected
pr50-combined-metadata-runner-v3 directory only after independent review. Do not
invoke it during staging. The separately versioned production entrypoint replaces
the durable backend-IP pin with reviewed Railway project, environment, service,
deployment, TCP-proxy ID, domain/port, internal-port, database, TLS identity, CA
fingerprint and fresh evidence bindings. The observed database server address is
recorded but is not treated as a stable identity. The package retains protected
credentials, source-cleanliness, review-record, one-use owner authorization,
BitLocker, bounded one-session relay and journal requirements. Review must bind
the new runner, SQL files and MetadataExecution.psm1 hashes. Old review records
cannot authorize this candidate.

The previous owner V2 and supplement V3 bytes/checksums remain unchanged. New
service-bound owner V3 and supplement V4 SQL are separate files, pinned in the
runner. Production uses one psql connection with those two sequential read-only
files and requires the owner marker, both service-bound identity markers, both
supplement completion markers, and exactly three ROLLBACK records (one owner
transaction and two supplement transactions). It is an owner-account inspection,
not proof of restricted-reader authentication or least privilege. Catalog findings
still require independent review; collected findings do not certify compatibility.

MetadataExecution.psm1 owns SQL hash checks, argument construction, ambient PG
environment removal, read-only PGOPTIONS, 120-second execution bound, bounded
output collection, completion validation and unsafe-output rejection. Failed
results do not publish stdout/stderr. Successful catalog output remains protected.
The separate synthetic entrypoint has no production switch: GitHub CI, exact
disposable database, loopback, non-production port, fresh cluster PID/data-dir/
executable identity, random database sentinel, TLS and protected files are required.
It cannot invoke the production entrypoint or create production review evidence.

ProductionGates and ServiceBoundTargetEvidence tests exercise the exact production
evidence functions and argument builder, including rejection of stale or mismatched
service/proxy/TLS/database bindings and the legacy backend-IP field. They are
boundary tests, not an approved live production execution. The new Windows CI
integration cases cover the service-bound SQL against the disposable PostgreSQL 18
cluster; until that changed candidate runs in CI, those new database scenarios are
not yet verified.
Windows integration creates its own PostgreSQL 18 cluster with synthetic data,
starts pg_ctl with explicit server-log redirection, checks real SQL/TLS results,
and verifies server/PID/listener shutdown before removing only its own directory.
The proven EDB 18.6 archive and SHA256 match the existing Windows transport workflow.

## Minimum proposed Railway Website configuration

Do not apply these settings until the separate deployment is authorized.
Keep the existing database route and credentials private; use a reviewed dedicated
runtime account rather than the reported postgres account.

- NODE_ENV=production
- TQ_PRE026_LIMITED_MODE=enable-pre-026-readonly-monitoring
- DB_SSL=true
- DB_SSL_SERVERNAME=localhost
- DB_SSL_CA_SHA256=9A84D18ED0BB44450D38DA6F35A3C4E22AD68192A0C91A2C96DD16E5C17C04DF
- Exactly one of DB_SSL_CA_PEM_BASE64 (canonical base64 of the verified clean
  public PEM) or DB_SSL_CA_PATH (absolute regular non-symlink file already
  provisioned inside the deployment). A Windows local path is not a container path.
  The base64 variable is the smallest delivery option when no mounted file exists.
- DATABASE_URL must carry only the approved endpoint/database/runtime credential
  and no SSL query settings: ssl, sslmode, sslrootcert, sslcert, sslkey, sslpassword,
  sslcrl, sslcrldir, protocol-version or sslnegotiation options are rejected.
  Percent-encode credential URI characters using the approved private mechanism.
- Preserve existing JWT/session/email configuration. The verified TLS servername
  controls certificate identity; it does not change the route in DATABASE_URL.
  Node TLS uses the pinned CA and rejects untrusted chain/hostname mismatches.
  Confirm the deployed target still serves that independently verified identity.

No new infrastructure, extra subscription or permanent Migration 026 is required
solely to set this Website candidate's mode. Actual production schema/runtime
compatibility and independent target evidence remain mandatory.

## Proposed emergency runtime role (not production SQL authorization)

Use a new reviewed LOGIN role with NOSUPERUSER, NOCREATEDB, NOCREATEROLE,
NOINHERIT, NOREPLICATION, NOBYPASSRLS, no memberships or object ownership,
CONNECT only to the intended database and USAGE on public, no schema CREATE.
Use connection limit 4 as proven by the fixture, subject to the deployment pool
review. Do not grant ALL TABLES/SEQUENCES, pg_read_all_data, predefined broad roles,
default future-object grants, or business-data writes.

Proven explicit SELECT table set: accounts, activity_logs, game_results,
login_otp_device_skips, playtime_sessions, schema_migrations, student_ai_insights,
student_game_progress, student_quest_milestones, teacher_class_assignments,
teacher_student_relationships, website_sessions.
learning_files SELECT columns: id, topic_id, grade_level, difficulty, math_topic.
questions SELECT columns: id, learning_file_id, topic_id, math_topic.

accounts UPDATE columns only: password, must_change_password,
temporary_password_issued_at, temporary_password_expires_at, otp_code,
otp_code_hash, otp_purpose, otp_attempts, otp_sent_at, otp_challenge_id,
otp_expires_at, status, session_version.
login_otp_device_skips: SELECT/INSERT/UPDATE/DELETE.
website_sessions: SELECT/INSERT/UPDATE.
Only login_otp_device_skips_id_seq and website_sessions_id_seq: USAGE/SELECT.

These auth/session changes are intentional; the Website is not globally read-only.
No business-data UPDATE/INSERT/DELETE, learning-file URL/content or question
text/answer/option reads are granted by this fixture. The SELECT set includes
private account/auth data needed by server-side authentication and is not a final
independent least-privilege approval. Review actual PUBLIC privileges, routines,
triggers, row scope, teacher assignments and Parent linkage before provisioning.
No assumption of RLS enforcement by the reported superuser is acceptable.

## Separate Owner/Team emergency metadata mode (development candidate)

`Invoke-OwnerTeamProductionMetadata.ps1` and `OwnerTeamAuthorization.psm1` are a
separate authority path. The original `Invoke-ProductionMetadata.ps1` and its
independent-review record format remain unchanged. The Owner/Team runner does not
write to, synthesize, or accept an `independentReviewer` field. Its exact scope is
one read-only service-bound metadata inspection; it cannot authorize role changes,
Railway configuration changes, deployment, backups, or migrations.

The Owner/Team authority record must identify Vincent Angelo Tafalla as the
Capstone Owner, bind the exact Website source, runner, module, SQL, relay, target,
and runtime evidence hashes, identify the authority basis, acknowledge that
independent technical approval has not been authenticated, and accept that
residual risk. A separate one-use session record must bind the authority-record
hash, exact operation scope, unique attempt ID, and expiry. Both records and the
authority-basis evidence file must be protected outside the repository. The
validator rejects repository ownership as the authority basis, self-asserted or
unverified authority, mismatched evidence, stale verification, expired records,
non-`verify-full` TLS, non-read-only scope, and reused attempt markers.

For this mode, the allowed authority basis is the service owner's authenticated
Railway account and access to the exact personal-workspace project. Railway MCP
`whoami` matched the account previously confirmed by the owner, the
`overflowing-insight` project was listed as accessible, and its workspace was
identified as personal. This supports account control for the requested service
operation. It does not establish an institutional mandate, and the authority
record must keep `institutionalMandateClaimed` false. GitHub repository ownership
alone is insufficient. The operator must retain the actual Railway identity and
project evidence and verify that authority basis before recording it. No
production authority or one-use execution records are created by this code task.

The authority JSON has exactly these fields: `schemaVersion`, `authorityMode`,
`status`, `scope`, `operation`, `authorizerIdentity`, `authorizerRole`,
`authorityBasisKind`, `authorityBasisEvidenceSha256`, `authorityBasisVerified`,
`authorityBasisVerificationMethod`, `authorityBasisVerifiedUtc`,
`authorityBasisExpiresUtc`, `institutionalMandateClaimed`,
`independentTechnicalApprovalAuthenticated`,
`independentTechnicalApprovalAcknowledgement`, `residualRiskAccepted`,
`createdUtc`, `expiresUtc`, `attemptId`, and all artifact-binding fields below.
The separate session JSON has exactly `schemaVersion`, `authorityMode`,
`status`, `scope`, `authorityRecordSha256`, `authorizerIdentity`, `attemptId`,
and `expiresUtc`. Runtime-role evidence has exactly `schemaVersion`,
`websiteServiceId`, `runtimeRole`, `sourceKind`, and `verifiedUtc`; it contains
the username only, never a URL or password. Timestamps are UTC ISO-8601 values.

The artifact-binding fields are `candidateSha`, `runnerSha256`, `coreSha256`,
`ownerSqlSha256`, `supplementSqlSha256`, `validatorSha256`, `relaySha256`,
`relayLauncherSha256`, `boundedHelperSha256`,
`ownerTeamAuthorizationValidatorSha256`, `targetBindingScheme`,
`targetEvidenceSha256`, `runtimeRoleEvidenceSha256`, `runtimeRole`, `tlsMode`,
and `readOnly`. The one-use scope is exactly
`ONE_SERVICE_BOUND_PR50_METADATA_SESSION_V1` and permits only the combined
read-only metadata inspection.

The runner verifies protected-file ACLs, hashes, exact fields and freshness; it
does not cryptographically authenticate a Railway MCP response. The owner must
personally verify fresh authenticated Railway identity/project-access evidence
before binding its hash. That supports service-account control for this service,
not an institutional mandate or authority over other systems. Do not describe
the Owner/Team route as independent review or institutional delegation.

Authority and one-use session records expire within 30 minutes and bind fresh
Railway target and Website runtime-role evidence. Runtime evidence has exactly
`schemaVersion`, `websiteServiceId`, `runtimeRole`, `sourceKind`, and `verifiedUtc`;
the runner rejects a missing/extra field, wrong service or username, non-dashboard
source, malformed timestamp, future timestamp, or evidence older than 30 minutes.
Collect those short-lived records together only when execution is ready. The
previously reported runtime username `postgres` is not presumed current; refresh
username-only evidence then.
The `pg_catalog.pg_roles` existence check inspects the currently configured role.
It does not require provisioning the future dedicated Website runtime role before
metadata inspection, and `postgres` must never be deployed as the Website runtime
role. Role provisioning, TLS/limited-mode configuration, and deployment each
require their own explicit operation authorization.

The current Owner/Team request authorizes engineering and synthetic validation
only. It does not authorize a production connection. This runner still uses the
pinned source and native-tool hashes, exact service-bound target, protected
certificate and credentials, read-only SQL transaction, bounded execution,
completion/rollback checks, protected journal, one-use attempt marker, and relay
cleanup verification. Synthetic tests establish neither production compatibility
nor institutional authority.

## Short execution sequence after external gates

1. Use one truthfully named authority path: the existing artifact-bound
   independent-review record, or the separate Owner/Team record with verified
   owner-account authority evidence. Do not claim an institutional mandate.
2. Separately authorize one combined owner metadata session through that path. No password change,
   restricted-reader substitution, backup or deployment is implied.
3. Review its protected schema/role/routine findings. If compatible, authorize
   only the required dedicated Website role/configuration and exact candidate
   deployment. Do not require Migration 026 solely for Website monitoring.
4. Live acceptance: HTTPS assets/health, approved Admin/Teacher/Student/Parent
   sign-in/session/logout, assigned/linked monitoring scope, disabled mobile
   endpoints and denied business writes, no unexpected mutations or privacy leak.
5. If authenticated deployment remains externally blocked, separately authorize
   a static availability page with no database or authentication. Label it as
   availability-only; it does not restore monitoring or Mobile Game service.

Permanent recovery remains separate: preserve the backup hard-stop, reviewed
backup-role/routine evidence, writer/sequence consistency, encrypted manual
pg_dump archive, isolated PostgreSQL 18 restore acceptance and separately approved
Migration 026/postflight/deployment. Railway Pro is excluded. The failed
ALLOW_CONNECTIONS=false plus new pg_dump-connection combination is not approved.
No synthetic test supplies human approval or production quiescence evidence.


## Verified PostgreSQL 18.6 portable client binding

The Owner/Team runner uses the separately verified EDB PostgreSQL 18.6 binary archive; it does not invoke or modify the installed PostgreSQL or pgAdmin setup. The Windows combined-metadata workflow checks the archive SHA-256, verifies the 69-file native manifest against archive entry bytes, verifies the extracted file set and every file hash, and requires the exact `psql (PostgreSQL) 18.6` version under Windows PowerShell 5.1 and PowerShell 7. The production runner also rechecks the protected archive, manifest, extracted native files, exact executable path and SHA-256, exact version, and restricted ACL/reparse-point boundary before any connection. The one-use Owner/Team authority record binds the native executable, bin directory, archive path/hash, manifest path/hash, and validator module hash; existing authorization records lacking those fields are rejected. Stage the validated `NativePostgresClient.psm1` into the existing protected V4 package with its exact committed hash and protected ACL before any future package-validation or execution attempt. This update does not authorize a production connection.
