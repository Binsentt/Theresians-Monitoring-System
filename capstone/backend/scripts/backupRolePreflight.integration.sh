#!/usr/bin/env bash
set -euo pipefail

stage='environment-guard'
database='tq_backup_role_test_ci'
role='tq_prod_backup_reader'
schema='backup_role_audit_fixture'
database_created=false
role_created=false
cleanup_failed=false
cleanup_attempted=false
scenario_count=0
marker=''
sql_file=''

stop() {
  local code="$1"
  printf 'BACKUP_ROLE_PREFLIGHT_INTEGRATION=STOP;STAGE=%s;CODE=%s\n' "$stage" "$code" >&2
  exit 1
}

admin_psql() {
  psql --no-psqlrc --no-password --quiet --host=127.0.0.1 --port=5432 \
    --username=postgres --set=ON_ERROR_STOP=1 "$@"
}

reader_psql() {
  psql --no-psqlrc --no-password --quiet --host=127.0.0.1 --port=5432 \
    --username="$role" --set=ON_ERROR_STOP=1 "$@"
}

cleanup_owned_objects() {
  local actual_marker role_marker

  if [[ "$database_created" == true ]]; then
    actual_marker="$(admin_psql --dbname=postgres --tuples-only --no-align \
      --command "SELECT pg_catalog.shobj_description(oid, 'pg_database') FROM pg_catalog.pg_database WHERE datname = '$database';" 2>/dev/null)" || return 1
    if [[ "$actual_marker" != "$marker" ]]; then
      printf 'CLEANUP=STOP;OBJECT=DATABASE;REASON=SENTINEL_MISMATCH_OR_MISSING\n' >&2
      return 1
    fi
    local active_connections
    active_connections="$(admin_psql --dbname=postgres --tuples-only --no-align \
      --command "SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE datname = '$database' AND pid <> pg_catalog.pg_backend_pid();" 2>/dev/null)" || return 1
    if [[ "$active_connections" != '0' ]]; then
      printf 'CLEANUP=STOP;OBJECT=DATABASE;REASON=ACTIVE_CONNECTIONS\n' >&2
      return 1
    fi
    dropdb --no-password --host=127.0.0.1 --port=5432 --username=postgres "$database" >/dev/null 2>&1 || return 1
    database_created=false
  fi

  if [[ "$role_created" == true ]]; then
    role_marker="$(admin_psql --dbname=postgres --tuples-only --no-align \
      --command "SELECT pg_catalog.shobj_description(oid, 'pg_authid') FROM pg_catalog.pg_roles WHERE rolname = '$role';" 2>/dev/null)" || return 1
    if [[ "$role_marker" != "$marker" ]]; then
      printf 'CLEANUP=STOP;OBJECT=ROLE;REASON=SENTINEL_MISMATCH_OR_MISSING\n' >&2
      return 1
    fi
    admin_psql --dbname=postgres --command \
      "ALTER ROLE $role RESET lo_compat_privileges; REVOKE SET ON PARAMETER lo_compat_privileges FROM $role; REVOKE ALTER SYSTEM ON PARAMETER work_mem FROM $role;" \
      >/dev/null 2>&1 || return 1
    admin_psql --dbname=postgres --command "DROP ROLE $role;" >/dev/null 2>&1 || return 1
    role_created=false
  fi

  return 0
}

on_exit() {
  local result=$?
  trap - EXIT
  set +e
  if [[ "$database_created" == true || "$role_created" == true ]]; then
    cleanup_attempted=true
    cleanup_owned_objects || cleanup_failed=true
  fi
  if [[ "$cleanup_failed" == true ]]; then
    printf 'CLEANUP=FAIL;SENTINEL_OWNED_OBJECTS=NOT_ALL_REMOVED\n' >&2
    result=1
  elif [[ "$cleanup_attempted" == true ]]; then
    printf 'CLEANUP=PASS;SENTINEL_OWNED_OBJECTS=REMOVED\n'
  else
    printf 'CLEANUP=NOT_REQUIRED;SENTINEL_OWNED_OBJECTS=NONE_CREATED\n'
  fi
  exit "$result"
}
trap on_exit EXIT

[[ "${CI:-}" == 'true' ]] || stop 'CI_REQUIRED'
[[ "${GITHUB_ACTIONS:-}" == 'true' ]] || stop 'GITHUB_ACTIONS_REQUIRED'
[[ "${GITHUB_SHA:-}" =~ ^[a-f0-9]{40}$ ]] || stop 'SOURCE_SHA_INVALID'
[[ "${TQ_EXPECTED_SOURCE_SHA:-}" == "$GITHUB_SHA" ]] || stop 'SOURCE_SHA_BINDING_INVALID'
[[ "${TQ_EXPECTED_POSTGRES_MAJOR:-}" =~ ^(16|18)$ ]] || stop 'POSTGRES_MAJOR_NOT_ALLOWLISTED'
[[ "${TQ_DISPOSABLE_DB_SENTINEL:-}" =~ ^[a-f0-9]{48}$ ]] || stop 'DISPOSABLE_SENTINEL_INVALID'
[[ "${TQ_BACKUP_ROLE_SQL_SHA256:-}" =~ ^[A-Fa-f0-9]{64}$ ]] || stop 'SQL_SHA256_REQUIRED'

for variable in DATABASE_URL PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGSERVICE PGSERVICEFILE PGPASSFILE PGOPTIONS PGCLIENTENCODING; do
  if [[ -v "$variable" ]]; then stop 'AMBIENT_POSTGRES_CONNECTION_OVERRIDE'; fi
done

interfaces=()
for interface_path in /sys/class/net/*; do
  [[ -e "$interface_path" ]] && interfaces+=("${interface_path##*/}")
done
[[ "${#interfaces[@]}" -eq 1 && "${interfaces[0]}" == 'lo' ]] || stop 'NETWORK_NAMESPACE_NOT_LOOPBACK_ONLY'

sql_file="${TQ_BACKUP_ROLE_SQL_PATH:-/workspace/capstone/backend/scripts/backup-role-preflight.sql}"
[[ -f "$sql_file" && ! -L "$sql_file" ]] || stop 'PINNED_SQL_FILE_MISSING_OR_LINKED'
actual_sql_sha="$(sha256sum -- "$sql_file" | awk '{print toupper($1)}')"
[[ "$actual_sql_sha" == "${TQ_BACKUP_ROLE_SQL_SHA256^^}" ]] || stop 'SQL_SHA256_MISMATCH'

stage='admin-target-identity'
admin_identity="$(admin_psql --dbname=postgres --tuples-only --no-align --field-separator='|' \
  --command "SELECT current_database(), current_user, session_user, COALESCE(pg_catalog.host(pg_catalog.inet_server_addr()), ''), COALESCE(pg_catalog.inet_server_port(), 0), current_setting('server_version_num')::integer / 10000, current_setting('data_directory'), (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user), pg_catalog.pg_is_in_recovery();" 2>/dev/null)" || stop 'ADMIN_TARGET_PROBE_FAILED'
IFS='|' read -r actual_database actual_user actual_session actual_address actual_port actual_major data_directory is_superuser in_recovery <<< "$admin_identity"
[[ "$actual_database" == 'postgres' && "$actual_user" == 'postgres' && "$actual_session" == 'postgres' ]] || stop 'ADMIN_ROLE_IDENTITY_MISMATCH'
[[ "$actual_address" == '127.0.0.1' && "$actual_port" == '5432' ]] || stop 'LOOPBACK_SERVER_IDENTITY_MISMATCH'
[[ "$actual_major" == "$TQ_EXPECTED_POSTGRES_MAJOR" && "$is_superuser" == 't' && "$in_recovery" == 'f' ]] || stop 'POSTGRES_VERSION_OR_ADMIN_STATE_MISMATCH'
case "$data_directory" in
  /var/lib/postgresql/data|/var/lib/postgresql/16/docker|/var/lib/postgresql/18/docker) ;;
  *) stop 'POSTGRES_DATA_DIRECTORY_NOT_DISPOSABLE_IMAGE_PATH' ;;
esac

stage='workflow-sentinel-binding'
workflow_database_marker="$(admin_psql --dbname=postgres --tuples-only --no-align \
  --command "SELECT pg_catalog.shobj_description(oid, 'pg_database') FROM pg_catalog.pg_database WHERE datname = 'tq_writer_quiescence_test_ci';" 2>/dev/null)" || stop 'WORKFLOW_SENTINEL_PROBE_FAILED'
[[ "$workflow_database_marker" == "tq-disposable-ci:${TQ_DISPOSABLE_DB_SENTINEL}" ]] || stop 'WORKFLOW_SENTINEL_MISMATCH'

stage='preexisting-fixture-state'
existing_database="$(admin_psql --dbname=postgres --tuples-only --no-align \
  --command "SELECT count(*) FROM pg_catalog.pg_database WHERE datname = '$database';" 2>/dev/null)" || stop 'DATABASE_COLLISION_PROBE_FAILED'
existing_role="$(admin_psql --dbname=postgres --tuples-only --no-align \
  --command "SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname = '$role';" 2>/dev/null)" || stop 'ROLE_COLLISION_PROBE_FAILED'
[[ "$existing_database" == '0' && "$existing_role" == '0' ]] || stop 'FIXTURE_NAME_ALREADY_EXISTS'

marker="tq-disposable-ci:${TQ_DISPOSABLE_DB_SENTINEL}:backup-role-preflight"
stage='fixture-create-role'
admin_psql --dbname=postgres --command \
  "BEGIN; CREATE ROLE $role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; COMMENT ON ROLE $role IS '$marker'; COMMIT;" \
  >/dev/null 2>&1 || stop 'SYNTHETIC_ROLE_CREATE_FAILED'
role_created=true

stage='fixture-create-database'
createdb --no-password --host=127.0.0.1 --port=5432 --username=postgres "$database" \
  >/dev/null 2>&1 || stop 'SYNTHETIC_DATABASE_CREATE_FAILED'
database_created=true
admin_psql --dbname=postgres --command "COMMENT ON DATABASE $database IS '$marker';" \
  >/dev/null 2>&1 || stop 'SYNTHETIC_DATABASE_MARKER_FAILED'

stage='fixture-identity-and-privilege-setup'
admin_psql --dbname="$database" --command \
  "REVOKE CREATE, TEMPORARY ON DATABASE $database FROM PUBLIC;
   GRANT CONNECT ON DATABASE $database TO $role;
   REVOKE EXECUTE ON FUNCTION pg_catalog.lo_creat(integer) FROM PUBLIC;
   REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(oid) FROM PUBLIC;
   REVOKE EXECUTE ON FUNCTION pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;
   REVOKE EXECUTE ON FUNCTION pg_catalog.lo_import(text) FROM PUBLIC;
   REVOKE EXECUTE ON FUNCTION pg_catalog.lo_import(text, oid) FROM PUBLIC;
   REVOKE EXECUTE ON FUNCTION pg_catalog.lo_export(oid, text) FROM PUBLIC;
   CREATE SCHEMA $schema AUTHORIZATION postgres;
   GRANT USAGE ON SCHEMA public, $schema TO $role;
   CREATE TABLE $schema.readable_table (id integer PRIMARY KEY);
   GRANT SELECT ON TABLE $schema.readable_table TO $role;" \
  >/dev/null 2>&1 || stop 'SYNTHETIC_PRIVILEGE_SETUP_FAILED'

large_object_oid="$(admin_psql --dbname="$database" --tuples-only --no-align \
  --command 'SELECT pg_catalog.lo_create(0);' 2>/dev/null)" || stop 'SYNTHETIC_LARGE_OBJECT_CREATE_FAILED'
[[ "$large_object_oid" =~ ^[0-9]+$ ]] || stop 'SYNTHETIC_LARGE_OBJECT_OID_INVALID'
admin_psql --dbname="$database" --command \
  "GRANT SELECT ON LARGE OBJECT $large_object_oid TO $role;" >/dev/null 2>&1 || stop 'SYNTHETIC_LARGE_OBJECT_GRANT_FAILED'

role_identity="$(reader_psql --dbname="$database" --tuples-only --no-align --field-separator='|' \
  --command "SELECT current_database(), current_user, session_user, COALESCE(pg_catalog.host(pg_catalog.inet_server_addr()), ''), COALESCE(pg_catalog.inet_server_port(), 0), current_setting('server_version_num')::integer / 10000, (SELECT pg_catalog.shobj_description(oid, 'pg_database') FROM pg_catalog.pg_database WHERE datname = current_database());" 2>/dev/null)" || stop 'READER_TARGET_PROBE_FAILED'
IFS='|' read -r reader_database reader_user reader_session reader_address reader_port reader_major reader_database_marker <<< "$role_identity"
[[ "$reader_database" == "$database" && "$reader_user" == "$role" && "$reader_session" == "$role" ]] || stop 'READER_ROLE_IDENTITY_MISMATCH'
[[ "$reader_address" == '127.0.0.1' && "$reader_port" == '5432' && "$reader_major" == "$TQ_EXPECTED_POSTGRES_MAJOR" ]] || stop 'READER_SERVER_IDENTITY_MISMATCH'
[[ "$reader_database_marker" == "$marker" ]] || stop 'DISPOSABLE_DATABASE_SENTINEL_MISMATCH'

stage='baseline-audit'
run_audit() {
  local output rc
  set +e
  output="$(reader_psql --dbname="$database" --tuples-only --no-align --field-separator='|' \
    --set="expected_database=$database" \
    --set="expected_role=$role" \
    --set='expected_server_address=127.0.0.1' \
    --set='expected_server_port=5432' \
    --file="$sql_file" 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "$rc" > /tmp/tq-backup-role-preflight-rc
  printf '%s\n' "$output" > /tmp/tq-backup-role-preflight-output
}

assert_counter() {
  local output_file="$1" counter="$2" expected="$3" summary expression observed
  summary="$(grep -E '^Backup-role catalog counts:' "$output_file" || true)"
  [[ -n "$summary" ]] || stop 'AUDIT_COUNTER_SUMMARY_MISSING'
  expression="(^|[[:space:]])${counter}=([0-9]+)([[:space:]]|$)"
  if [[ ! "$summary" =~ $expression ]]; then stop 'EXPECTED_AUDIT_COUNTER_MISSING'; fi
  observed="${BASH_REMATCH[2]}"
  [[ "$observed" == "$expected" ]] || stop 'AUDIT_COUNTER_VALUE_MISMATCH'
}

expect_audit_pass() {
  local name="$1" output_file=/tmp/tq-backup-role-preflight-output rc
  run_audit
  rc="$(cat /tmp/tq-backup-role-preflight-rc)"
  [[ "$rc" == '0' ]] || stop 'BASELINE_AUDIT_REJECTED'
  grep -q '^CATALOG_PRIVILEGE_CHECKS=PASS$' "$output_file" || stop 'BASELINE_CATALOG_MARKER_MISSING'
  grep -q '^OVERALL_BACKUP_ROLE_NONWRITING=UNVERIFIED:' "$output_file" || stop 'ROUTINE_REVIEW_HARD_STOP_MISSING'
  grep -Eq '^BACKUP_ROLE_ROUTINE_INVENTORY_SHA256=[a-f0-9]{64}$' "$output_file" || stop 'ROUTINE_INVENTORY_DIGEST_MISSING'
  scenario_count=$((scenario_count + 1))
  printf 'PASS: %s\n' "$name"
}

expect_audit_reject() {
  local name="$1" counter="$2" expected="$3" extra_check="${4:-}"
  local output_file=/tmp/tq-backup-role-preflight-output rc
  run_audit
  rc="$(cat /tmp/tq-backup-role-preflight-rc)"
  [[ "$rc" != '0' ]] || stop 'PRIVILEGE_CASE_UNEXPECTEDLY_ACCEPTED'
  grep -q '^STOP: backup role, data-read coverage, target, or dump completeness prerequisites failed\.$' "$output_file" || stop 'EXPECTED_STOP_MARKER_MISSING'
  assert_counter "$output_file" "$counter" "$expected"
  if [[ -n "$extra_check" ]]; then grep -q -- "$extra_check" "$output_file" || stop 'EXPECTED_AUDIT_DETAIL_MISSING'; fi
  scenario_count=$((scenario_count + 1))
  printf 'PASS: %s\n' "$name"
}

expect_audit_pass 'least-privilege baseline and routine-review hard-stop'

stage='large-object-unreadable'
admin_psql --dbname="$database" --command "REVOKE SELECT ON LARGE OBJECT $large_object_oid FROM $role;" >/dev/null 2>&1 || stop 'LO_UNREADABLE_SETUP_FAILED'
expect_audit_reject 'unreadable large object' 'unreadable_large_object_count' '1'
admin_psql --dbname="$database" --command "GRANT SELECT ON LARGE OBJECT $large_object_oid TO $role;" >/dev/null 2>&1 || stop 'LO_UNREADABLE_RESET_FAILED'

stage='large-object-write'
admin_psql --dbname="$database" --command "GRANT UPDATE ON LARGE OBJECT $large_object_oid TO $role;" >/dev/null 2>&1 || stop 'LO_WRITE_SETUP_FAILED'
expect_audit_reject 'large-object UPDATE privilege' 'large_object_write_privilege_count' '1'
admin_psql --dbname="$database" --command "REVOKE UPDATE ON LARGE OBJECT $large_object_oid FROM $role;" >/dev/null 2>&1 || stop 'LO_WRITE_RESET_FAILED'

stage='large-object-grant-option'
admin_psql --dbname="$database" --command "GRANT SELECT ON LARGE OBJECT $large_object_oid TO $role WITH GRANT OPTION;" >/dev/null 2>&1 || stop 'LO_GRANT_OPTION_SETUP_FAILED'
expect_audit_reject 'large-object SELECT grant option' 'large_object_select_grant_option_count' '1'
admin_psql --dbname="$database" --command "REVOKE GRANT OPTION FOR SELECT ON LARGE OBJECT $large_object_oid FROM $role;" >/dev/null 2>&1 || stop 'LO_GRANT_OPTION_RESET_FAILED'

stage='large-object-public-read'
admin_psql --dbname="$database" --command "GRANT SELECT ON LARGE OBJECT $large_object_oid TO PUBLIC;" >/dev/null 2>&1 || stop 'LO_PUBLIC_READ_SETUP_FAILED'
expect_audit_reject 'PUBLIC large-object read privilege' 'public_large_object_read_privilege_count' '1'
admin_psql --dbname="$database" --command "REVOKE SELECT ON LARGE OBJECT $large_object_oid FROM PUBLIC;" >/dev/null 2>&1 || stop 'LO_PUBLIC_READ_RESET_FAILED'

stage='large-object-public-write'
admin_psql --dbname="$database" --command "GRANT UPDATE ON LARGE OBJECT $large_object_oid TO PUBLIC;" >/dev/null 2>&1 || stop 'LO_PUBLIC_WRITE_SETUP_FAILED'
expect_audit_reject 'PUBLIC large-object UPDATE privilege' 'public_large_object_write_privilege_count' '1'
admin_psql --dbname="$database" --command "REVOKE UPDATE ON LARGE OBJECT $large_object_oid FROM PUBLIC;" >/dev/null 2>&1 || stop 'LO_PUBLIC_WRITE_RESET_FAILED'

stage='large-object-create-function'
admin_psql --dbname="$database" --command "GRANT EXECUTE ON FUNCTION pg_catalog.lo_create(oid) TO $role;" >/dev/null 2>&1 || stop 'LO_CREATE_FUNCTION_SETUP_FAILED'
expect_audit_reject 'large-object creation function EXECUTE' 'executable_large_object_creation_function_count' '1'
admin_psql --dbname="$database" --command "REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(oid) FROM $role;" >/dev/null 2>&1 || stop 'LO_CREATE_FUNCTION_RESET_FAILED'

stage='large-object-server-file-function'
admin_psql --dbname="$database" --command "GRANT EXECUTE ON FUNCTION pg_catalog.lo_export(oid, text) TO $role;" >/dev/null 2>&1 || stop 'LO_SERVER_FILE_FUNCTION_SETUP_FAILED'
expect_audit_reject 'large-object server-file function EXECUTE' 'executable_large_object_server_file_function_count' '1'
admin_psql --dbname="$database" --command "REVOKE EXECUTE ON FUNCTION pg_catalog.lo_export(oid, text) FROM $role;" >/dev/null 2>&1 || stop 'LO_SERVER_FILE_FUNCTION_RESET_FAILED'

stage='routine-owner'
admin_psql --dbname="$database" --command \
  "CREATE FUNCTION $schema.synthetic_owned() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'; GRANT CREATE ON SCHEMA $schema TO $role; ALTER FUNCTION $schema.synthetic_owned() OWNER TO $role; REVOKE CREATE ON SCHEMA $schema FROM $role;" \
  >/dev/null 2>&1 || stop 'ROUTINE_OWNER_SETUP_FAILED'
expect_audit_reject 'owned user routine' 'owned_user_routine_count' '1'
admin_psql --dbname="$database" --command \
  "ALTER FUNCTION $schema.synthetic_owned() OWNER TO postgres; DROP FUNCTION $schema.synthetic_owned();" \
  >/dev/null 2>&1 || stop 'ROUTINE_OWNER_RESET_FAILED'

stage='routine-grant-option'
admin_psql --dbname="$database" --command \
  "CREATE FUNCTION $schema.synthetic_grant_option() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'; REVOKE ALL ON FUNCTION $schema.synthetic_grant_option() FROM PUBLIC; GRANT EXECUTE ON FUNCTION $schema.synthetic_grant_option() TO $role WITH GRANT OPTION;" \
  >/dev/null 2>&1 || stop 'ROUTINE_GRANT_OPTION_SETUP_FAILED'
expect_audit_reject 'routine EXECUTE grant option' 'routine_execute_grant_option_count' '1'
admin_psql --dbname="$database" --command \
  "DROP FUNCTION $schema.synthetic_grant_option();" >/dev/null 2>&1 || stop 'ROUTINE_GRANT_OPTION_RESET_FAILED'

stage='security-definer-routine'
admin_psql --dbname="$database" --command \
  "CREATE FUNCTION $schema.synthetic_security_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER IMMUTABLE AS 'SELECT 1'; REVOKE ALL ON FUNCTION $schema.synthetic_security_definer() FROM PUBLIC; GRANT EXECUTE ON FUNCTION $schema.synthetic_security_definer() TO $role;" \
  >/dev/null 2>&1 || stop 'SECURITY_DEFINER_SETUP_FAILED'
expect_audit_reject 'executable SECURITY DEFINER routine' 'executable_security_definer_function_count' '1'
admin_psql --dbname="$database" --command \
  "DROP FUNCTION $schema.synthetic_security_definer();" >/dev/null 2>&1 || stop 'SECURITY_DEFINER_RESET_FAILED'

stage='untrusted-language-routine'
admin_psql --dbname="$database" --command \
  "CREATE FUNCTION $schema.synthetic_untrusted(integer, integer) RETURNS integer LANGUAGE internal IMMUTABLE STRICT AS 'int4pl'; REVOKE ALL ON FUNCTION $schema.synthetic_untrusted(integer, integer) FROM PUBLIC; GRANT EXECUTE ON FUNCTION $schema.synthetic_untrusted(integer, integer) TO $role;" \
  >/dev/null 2>&1 || stop 'UNTRUSTED_ROUTINE_SETUP_FAILED'
expect_audit_reject 'executable untrusted-language routine' 'executable_untrusted_function_count' '1'
admin_psql --dbname="$database" --command \
  "DROP FUNCTION $schema.synthetic_untrusted(integer, integer);" >/dev/null 2>&1 || stop 'UNTRUSTED_ROUTINE_RESET_FAILED'

stage='lo-compat-parameter-set-privilege'
admin_psql --dbname="$database" --command "GRANT SET ON PARAMETER lo_compat_privileges TO $role;" >/dev/null 2>&1 || stop 'PARAMETER_SET_SETUP_FAILED'
expect_audit_reject 'parameter SET privilege' 'parameter_set_privilege_count' '1'
admin_psql --dbname="$database" --command "REVOKE SET ON PARAMETER lo_compat_privileges FROM $role;" >/dev/null 2>&1 || stop 'PARAMETER_SET_RESET_FAILED'

stage='parameter-alter-system-privilege'
admin_psql --dbname="$database" --command "GRANT ALTER SYSTEM ON PARAMETER work_mem TO $role;" >/dev/null 2>&1 || stop 'PARAMETER_ALTER_SYSTEM_SETUP_FAILED'
expect_audit_reject 'parameter ALTER SYSTEM privilege' 'parameter_alter_system_privilege_count' '1'
admin_psql --dbname="$database" --command "REVOKE ALTER SYSTEM ON PARAMETER work_mem FROM $role;" >/dev/null 2>&1 || stop 'PARAMETER_ALTER_SYSTEM_RESET_FAILED'

stage='lo-compat-privileges-setting'
admin_psql --dbname="$database" --command "ALTER ROLE $role SET lo_compat_privileges = on;" >/dev/null 2>&1 || stop 'LO_COMPAT_SETUP_FAILED'
expect_audit_reject 'lo_compat_privileges enabled' 'parameter_set_privilege_count' '0' 'lo_compat_privileges_enabled=t'
admin_psql --dbname="$database" --command "ALTER ROLE $role RESET lo_compat_privileges;" >/dev/null 2>&1 || stop 'LO_COMPAT_RESET_FAILED'

stage='final-baseline-audit'
expect_audit_pass 'clean synthetic state after all negative cases'

[[ "$scenario_count" -eq 16 ]] || stop 'SCENARIO_COUNT_MISMATCH'
printf 'BACKUP_ROLE_PREFLIGHT_INTEGRATION=PASS\n'
printf 'POSTGRES_MAJOR=%s\n' "$TQ_EXPECTED_POSTGRES_MAJOR"
printf 'SCENARIOS=%s_PASSED;0_FAILED;0_SKIPPED\n' "$scenario_count"
printf 'PRODUCTION_CONNECTIONS=0\n'
