#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
DB=tq_preflight_pg_dump_admission_test_ci
SCHEMA=tq_pg_dump_admission_probe
WRITER=tq_pg_dump_admission_writer
SENTINEL=$TQ_DISPOSABLE_DB_SENTINEL
SAFE_PATH=$PATH
scratch=
db_created=0
role_created=0
dump_process=
blocker_process=
writer_process=
passed=0

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
pass() { printf 'PASS: %s\n' "$1"; passed=$((passed + 1)); }

for forbidden in DATABASE_URL PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGSERVICE PGSERVICEFILE PGPASSFILE PGOPTIONS; do
  if env | cut -d= -f1 | grep -Fxq "$forbidden"; then fail "ambient PostgreSQL target setting is present"; fi
done
[[ $CI == true ]] || fail "CI guard"
[[ $GITHUB_ACTIONS == true ]] || fail "GitHub Actions guard"
[[ $GITHUB_SHA =~ ^[a-f0-9]{40}$ ]] || fail "exact source SHA guard"
[[ $TQ_EXPECTED_POSTGRES_MAJOR == 18 ]] || fail "PostgreSQL 18 guard"
[[ $SENTINEL =~ ^[a-f0-9]{48}$ ]] || fail "run-scoped disposable sentinel guard"

control_sql() {
  env -i PATH="$SAFE_PATH" HOME=/tmp PGPASSFILE=/dev/null PGCONNECT_TIMEOUT=3 PGAPPNAME=tq_pg_dump_admission_control \
    psql -X -w -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U postgres -d postgres "$@"
}
target_psql() {
  local role=$1 app_name=$2
  shift 2
  env -i PATH="$SAFE_PATH" HOME=/tmp PGPASSFILE=/dev/null PGCONNECT_TIMEOUT=3 PGAPPNAME="$app_name" \
    psql -X -w -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5432 -U "$role" -d "$DB" "$@"
}
wait_for_one() {
  local query=$1 stage=$2 attempt value
  for attempt in $(seq 1 200); do
    value=$(control_sql -c "$query" 2>/dev/null) || value=
    [[ $value == 1 ]] && return 0
    sleep 0.05
  done
  fail "bounded wait failed at $stage"
}
wait_for_pid() {
  local query=$1 stage=$2 attempt value
  for attempt in $(seq 1 200); do
    # pg_class relation OIDs are database-local; resolve this lock from the fixture database catalog.
    value=$(target_psql postgres tq_pg_dump_lock_monitor -c "$query" 2>/dev/null) || value=
    [[ $value =~ ^[0-9]+$ ]] && { printf '%s' "$value"; return 0; }
    sleep 0.05
  done
  if [[ $stage == "existing blocker lock" ]]; then
    blocker_counts=$(control_sql -F '|' -c "SELECT count(DISTINCT a.pid) FILTER (WHERE a.application_name='tq_pg_dump_blocker'), count(DISTINCT a.pid) FILTER (WHERE a.application_name='tq_pg_dump_blocker' AND a.state='active'), count(DISTINCT a.pid) FILTER (WHERE a.application_name='tq_pg_dump_blocker' AND l.mode='AccessExclusiveLock' AND l.granted) FROM pg_stat_activity a LEFT JOIN pg_locks l ON l.pid=a.pid WHERE a.datname='$DB'" 2>/dev/null) || blocker_counts=unavailable
    blocker_state=$(ps -o stat= -p "$blocker_process" 2>/dev/null | tr -d '[:space:]' || true)
    blocker_log_class=empty
    if [[ -s "$scratch/blocker.log" ]]; then
      if grep -qi 'FATAL' "$scratch/blocker.log"; then blocker_log_class=fatal
      elif grep -qi 'ERROR' "$scratch/blocker.log"; then blocker_log_class=error
      else blocker_log_class=other
      fi
    fi
    printf 'BLOCKER_WAIT_DIAGNOSTIC sessions_active_granted=%s child_state=%s log_class=%s\\n' "$blocker_counts" "${blocker_state:-missing}" "$blocker_log_class" >&2
  fi
  fail "bounded PID wait failed at $stage"
}
cleanup() {
  local original_status=$? cleanup_failed=0 child remaining
  trap - EXIT INT TERM
  set +e
  for child in "$dump_process" "$writer_process" "$blocker_process"; do
    if [[ -n $child ]]; then kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; fi
  done
  if [[ $db_created == 1 ]]; then
    control_sql -c "ALTER DATABASE $DB WITH ALLOW_CONNECTIONS TRUE" >/dev/null 2>&1 || cleanup_failed=1
    control_sql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$DB' AND pid <> pg_backend_pid()" >/dev/null 2>&1 || cleanup_failed=1
    control_sql -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>&1 || cleanup_failed=1
    remaining=$(control_sql -c "SELECT count(*) FROM pg_database WHERE datname='$DB'" 2>/dev/null)
    [[ $remaining == 0 ]] || cleanup_failed=1
  fi
  if [[ $role_created == 1 ]]; then
    control_sql -c "DROP ROLE IF EXISTS $WRITER" >/dev/null 2>&1 || cleanup_failed=1
    remaining=$(control_sql -c "SELECT count(*) FROM pg_roles WHERE rolname='$WRITER'" 2>/dev/null)
    [[ $remaining == 0 ]] || cleanup_failed=1
  fi
  if [[ -n $scratch ]]; then
    case "$scratch" in /tmp/tq-pg-dump-admission.*) rm -rf -- "$scratch" || cleanup_failed=1 ;; *) cleanup_failed=1 ;; esac
  fi
  if [[ $cleanup_failed == 0 ]]; then printf 'FIXTURE_CLEANUP=PASS\n'; else printf 'FIXTURE_CLEANUP=FAIL\n' >&2; original_status=1; fi
  exit "$original_status"
}

identity=$(control_sql -F '|' -c "SELECT current_database(), current_user, current_setting('server_version_num')::integer / 10000, host(inet_server_addr()), inet_server_port(), current_setting('data_directory'), COALESCE((SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname='tq_writer_quiescence_test_ci'), '')")
IFS='|' read -r control_database control_role major server_address server_port data_directory cluster_comment <<< "$identity"
[[ $control_database == postgres && $control_role == postgres && $major == 18 && $server_address == 127.0.0.1 && $server_port == 5432 ]] || fail "fixed disposable server identity"
[[ $data_directory == /var/lib/postgresql/18/docker && $cluster_comment == "tq-disposable-ci:$SENTINEL" ]] || fail "disposable cluster path or run sentinel"
pass "fixed PostgreSQL 18 loopback cluster and run sentinel verified"

existing_db=$(control_sql -c "SELECT count(*) FROM pg_database WHERE datname='$DB'")
existing_role=$(control_sql -c "SELECT count(*) FROM pg_roles WHERE rolname='$WRITER'")
[[ $existing_db == 0 && $existing_role == 0 ]] || fail "synthetic fixture names were unexpectedly present"
scratch=$(mktemp -d /tmp/tq-pg-dump-admission.XXXXXX)
case "$scratch" in /tmp/tq-pg-dump-admission.*) ;; *) fail "scratch directory is outside fixed disposable tmpfs" ;; esac
trap cleanup EXIT INT TERM

control_sql -c "CREATE DATABASE $DB TEMPLATE template0" >/dev/null
db_created=1
control_sql -c "COMMENT ON DATABASE $DB IS 'tq-disposable-ci:$SENTINEL'" >/dev/null
control_sql -c "CREATE ROLE $WRITER LOGIN" >/dev/null
role_created=1
control_sql -c "COMMENT ON ROLE $WRITER IS 'tq-disposable-ci:$SENTINEL'" >/dev/null
target_psql postgres tq_pg_dump_fixture_setup -c "CREATE SCHEMA $SCHEMA; CREATE SEQUENCE $SCHEMA.progress_seq START WITH 100 CACHE 8; CREATE TABLE $SCHEMA.payload (id bigint PRIMARY KEY DEFAULT nextval('$SCHEMA.progress_seq'::regclass), payload text NOT NULL); ALTER SEQUENCE $SCHEMA.progress_seq OWNED BY $SCHEMA.payload.id; GRANT USAGE ON SCHEMA $SCHEMA TO $WRITER; GRANT SELECT, INSERT, UPDATE ON TABLE $SCHEMA.payload TO $WRITER; GRANT USAGE, SELECT, UPDATE ON SEQUENCE $SCHEMA.progress_seq TO $WRITER; INSERT INTO $SCHEMA.payload(id, payload) VALUES (1, 'synthetic-only')" >/dev/null

target_psql postgres tq_pg_dump_blocker -c "BEGIN; LOCK TABLE $SCHEMA.payload IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(60); COMMIT" >"$scratch/blocker.log" 2>&1 &
blocker_process=$!
blocker_server_pid=$(wait_for_pid "SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid JOIN pg_class c ON c.oid=l.relation JOIN pg_namespace n ON n.oid=c.relnamespace WHERE a.datname='$DB' AND a.application_name='tq_pg_dump_blocker' AND a.state='active' AND n.nspname='$SCHEMA' AND c.relname='payload' AND l.mode='AccessExclusiveLock' AND l.granted ORDER BY a.pid LIMIT 1" "existing blocker lock")

writer_sql="BEGIN; SELECT nextval('$SCHEMA.progress_seq'); SELECT pg_sleep(15); SELECT nextval('$SCHEMA.progress_seq'); SELECT setval('$SCHEMA.progress_seq', 900, true); COMMIT"
target_psql "$WRITER" tq_pg_dump_existing_writer -c "$writer_sql" >"$scratch/writer.log" 2>&1 &
writer_process=$!
wait_for_one "SELECT count(*) FROM pg_stat_activity WHERE datname='$DB' AND application_name='tq_pg_dump_existing_writer' AND state='active' AND position('pg_sleep(15)' in query)>0" "preconnected cached-sequence writer"
pass "existing writer is connected with a cached sequence value before admission closes"

dump_conninfo="host=127.0.0.1 port=5432 user=postgres dbname=$DB application_name=tq_pg_dump_admission_probe"
env -i PATH="$SAFE_PATH" HOME=/tmp PGPASSFILE=/dev/null PGCONNECT_TIMEOUT=3 \
  pg_dump --no-password --format=custom --compress=0 --lock-wait-timeout=60s --dbname="$dump_conninfo" --file="$scratch/synthetic.dump" >"$scratch/pg_dump.log" 2>&1 &
dump_process=$!
wait_for_one "SELECT count(*) FROM pg_stat_activity WHERE datname='$DB' AND application_name='tq_pg_dump_admission_probe' AND state='active' AND wait_event_type='Lock'" "connected pg_dump waiting on fixture lock"
dump_connection_count=$(control_sql -c "SELECT count(*) FROM pg_stat_activity WHERE datname='$DB' AND application_name='tq_pg_dump_admission_probe'")
[[ $dump_connection_count == 1 ]] || fail "dump did not use exactly one session"
pass "one pg_dump backend is connected before the database admission gate closes"

control_sql -c "ALTER DATABASE $DB WITH ALLOW_CONNECTIONS FALSE" >/dev/null
admission_state=$(control_sql -c "SELECT CASE WHEN datallowconn THEN 'open' ELSE 'closed' END FROM pg_database WHERE datname='$DB'")
[[ $admission_state == closed ]] || fail "database admission did not close"
dump_still_connected=$(control_sql -c "SELECT count(*) FROM pg_stat_activity WHERE datname='$DB' AND application_name='tq_pg_dump_admission_probe' AND state='active'")
[[ $dump_still_connected == 1 ]] || fail "already connected pg_dump session was terminated"
pass "closed admission leaves the already connected dump session alive"

if target_psql "$WRITER" tq_pg_dump_new_connection -c "SELECT 1" >"$scratch/new-connection.log" 2>&1; then
  fail "new target connection unexpectedly succeeded with ALLOW_CONNECTIONS FALSE"
fi
grep -Fqi "not currently accepting connections" "$scratch/new-connection.log" || fail "new target connection failed for an unexpected reason"
pass "new target connection is refused with database admission closed"

if ! wait "$writer_process"; then fail "preconnected writer failed while target admission was closed"; fi
writer_process=
writer_values=$(grep -E '^[0-9]+$' "$scratch/writer.log" | paste -sd ',' -)
[[ $writer_values == "100,101,900" ]] || fail "preconnected writer did not complete cached nextval and setval after admission closed"
pass "existing writer transaction used cached nextval and setval after admission closed"

terminate_result=$(control_sql -c "SELECT pg_terminate_backend($blocker_server_pid)")
[[ $terminate_result == t ]] || fail "failed to release synthetic table blocker"
if wait "$blocker_process"; then fail "blocker unexpectedly survived backend termination"; fi
blocker_process=

if ! wait "$dump_process"; then fail "already connected pg_dump did not complete after blocker release"; fi
dump_process=
[[ -s "$scratch/synthetic.dump" ]] || fail "pg_dump archive is empty"
pg_restore --list "$scratch/synthetic.dump" >"$scratch/archive.list" 2>"$scratch/pg_restore.log" || fail "pg_restore could not read the synthetic archive"
[[ -s "$scratch/archive.list" ]] || fail "pg_restore archive listing is empty"
admission_state=$(control_sql -c "SELECT CASE WHEN datallowconn THEN 'open' ELSE 'closed' END FROM pg_database WHERE datname='$DB'")
[[ $admission_state == closed ]] || fail "database admission reopened before dump verification completed"
pass "in-flight single-session pg_dump completed and archive parsed while new connections remained refused"

printf 'PG_DUMP_ADMISSION_ASSERTIONS=%s\n' "$passed"
printf 'PG_DUMP_ADMISSION=PASS\n'
