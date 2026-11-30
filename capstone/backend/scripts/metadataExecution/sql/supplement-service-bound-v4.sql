\set ON_ERROR_STOP on
-- REVIEW CANDIDATE ONLY. No execution authorization is supplied by this file.
-- Source candidate: 72698104cc586995a49296db218ee4fd2d5390eb; schema-query SHA256: 8d8dfbe603859744d6b714216151584a54cf2c87daa318733f074553aef7aab4.
-- This supplement does not replace the restricted-reader role audit at 57908cba.
-- Proposed owner-account alternative: use ONLY after the independently reviewed
-- pinned service-bound V3 owner preflight succeeds, in the same psql connection with -f V3 -f this.
-- Owner service-bound V3 raw SHA256: 2B83C9655784A2C27A36D4C2EC0FC0C341EB51F993CCFFB603B8A32762378809.
-- Requires separate explicit owner-account metadata authorization and protected output.
-- Service-bound v4: backend server IP is evidence only; endpoint/service binding is separately reviewed.
\if :{?expected_database}
\else
  \quit 3
\endif

\if :{?expected_server_port}
\else
  \quit 3
\endif
\if :{?expected_runtime_role}
\else
  \quit 3
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog;
SELECT COALESCE(current_database() = :'expected_database'
  AND current_user = 'postgres' AND session_user = 'postgres'
  AND inet_server_addr() IS NOT NULL
  AND inet_server_port() = :'expected_server_port'::integer
  AND current_setting('server_version_num')::integer BETWEEN 180000 AND 189999
  AND current_setting('transaction_read_only') = 'on'
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'expected_runtime_role'), false) AS supplement_identity_ok \gset
\if :supplement_identity_ok
  \echo SERVICE_BOUND_SUPPLEMENT_IDENTITY=PASS
\else
  \echo PR50_SUPPLEMENT_IDENTITY=STOP
  ROLLBACK;
  \quit 3
\endif
WITH schema_findings AS (
WITH required_columns AS (
  SELECT table_spec.table_name, column_spec.column_name
  FROM jsonb_to_recordset('[{"table_name":"accounts","columns":["address","birthday","created_at","current_learning_cycle_started_at","current_learning_cycle_version","email","employee_id","first_name","game_student_id","gender","grade_level","id","is_archived","last_name","middle_initial","mobile_number","must_change_password","name","otp_code","otp_expires_at","parent_id","password","progress_archive_reason","progress_archived_at","progress_archived_by","role","screen_time_reset_at","section","session_version","status","temporary_password_expires_at","temporary_password_issued_at","otp_code_hash","otp_purpose","otp_attempts","otp_sent_at","otp_challenge_id"]},{"table_name":"activity_logs","columns":["activity_description","activity_event_id","activity_timestamp","actor_account_id","canonical_activity_id","canonical_milestone_id","canonical_quest_id","canonical_task_id","completed_at","created_at","current_map","current_quest","current_scene","difficulty_level","duration_seconds","grade_level","id","is_player_facing","last_played","lesson_progress","login_time","logout_time","map_id","quest_graph_version","quest_progress","role","save_status","section","session_date","session_id","started_at","status","student_id","student_name","telemetry_contract_version","total_play_time"]},{"table_name":"admin_audit_logs","columns":["action","admin_account_id","admin_name","after_metadata","before_metadata","created_at","id","operation_type","reason","target_account_id","target_user"]},{"table_name":"announcements","columns":["created_at","created_by","created_by_role","id","message","target_role","title"]},{"table_name":"folders","columns":["created_at","deleted_at","id","name","trashed_at"]},{"table_name":"game_results","columns":["answer_submitted_at","canonical_battle_id","canonical_milestone_id","canonical_quest_id","canonical_task_id","current_map","difficulty","grade_level","id","is_unlinked","map_id","math_topic","parent_id","percentage","played_at","playtime_session_id","quest_graph_version","question_id","question_presented_at","question_set_id","resolved_student_id","response_time_seconds","result_event_id","score","session_id","student_name","telemetry_contract_version","total_items"]},{"table_name":"learning_files","columns":["content_role","deleted_at","difficulty","document_topic","file_name","file_size","file_type","file_url","folder_id","generated_at","generation_completed_count","generation_error_code","generation_failed_at","generation_failed_batch_index","generation_remaining_count","generation_retry_count","generation_stage","generation_status","grade_level","id","last_fetched_at","math_topic","publish_status","published","published_at","published_by","requested_question_count","source","source_content_fingerprint","source_file_bytes","source_file_mime_type","source_learning_file_id","subject","title","topic_id","trashed_at","uploaded_at","uploaded_by"]},{"table_name":"login_otp_device_skips","columns":["created_at","device_id","id","otp_skipped_until","updated_at","user_id"]},{"table_name":"playtime_deletion_tombstones","columns":["deleted_at","deleted_by","deleted_record_id","deletion_operation_id","deletion_reason","id","target_fingerprint"]},{"table_name":"playtime_sessions","columns":["created_at","date_played","deleted_at","deleted_by","deletion_operation_id","deletion_reason","end_time","expires_at","grade_level","id","last_heartbeat_at","learning_cycle_version","parent_id","section","server_started_at","session_credential_hash","start_time","status","student_id","student_name","total_playtime_minutes","total_playtime_seconds","updated_at"]},{"table_name":"questions","columns":["correct_answer","created_at","difficulty","grade_level","id","learning_file_id","math_topic","options","published","question","source","topic_id","updated_at"]},{"table_name":"student_ai_insights","columns":["generated_at","generated_by","id","input_fingerprint","insight","stale_at","student_id","updated_at"]},{"table_name":"student_game_progress","columns":["accuracy_rate","correct_answers","created_at","current_map","current_quest","current_scene","difficulty_level","grade_level","id","last_played","lesson_progress","progress_percentage","score","section","student_id","student_name","total_play_time","total_questions","total_quests_completed","updated_at"]},{"table_name":"student_quest_milestones","columns":["canonical_milestone_id","canonical_quest_id","canonical_task_id","completed_at","id","learning_cycle_version","map_id","milestone_id","player_facing","quest_graph_version","source_activity_event_id","student_id","telemetry_contract_version","weight"]},{"table_name":"teacher_class_assignments","columns":["created_at","created_by_admin","grade_level","id","section","section_key","teacher_account_id","updated_at"]},{"table_name":"teacher_student_relationships","columns":["created_at","id","relationship_type","student_id","teacher_id"]},{"table_name":"website_sessions","columns":["account_id","created_at","credential_hash","expires_at","id","last_seen_at","revocation_reason","revoked_at"]}]'::jsonb::jsonb) AS table_spec(table_name text, columns jsonb)
  CROSS JOIN LATERAL jsonb_array_elements_text(table_spec.columns) AS column_spec(column_name)
), missing_columns AS (
  SELECT DISTINCT CASE
    WHEN relation.oid IS NULL THEN required_columns.table_name
    ELSE required_columns.table_name || '.' || required_columns.column_name
  END AS missing_object
  FROM required_columns
  LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class AS relation
    ON relation.relnamespace = namespace.oid
   AND relation.relname = required_columns.table_name
   AND relation.relkind IN ('r', 'p')
  LEFT JOIN pg_catalog.pg_attribute AS attribute
    ON attribute.attrelid = relation.oid
   AND attribute.attname = required_columns.column_name
   AND attribute.attnum > 0
   AND attribute.attisdropped = false
  WHERE relation.oid IS NULL OR attribute.attnum IS NULL
), expected_types(table_name, column_name, expected_type) AS (
  VALUES ('accounts','id','integer'), ('accounts','game_student_id','character varying'),
    ('accounts','current_learning_cycle_version','integer'), ('accounts','session_version','integer'),
    ('activity_logs','id','integer'), ('activity_logs','student_id','integer'),
    ('activity_logs','activity_timestamp','timestamp with time zone'),
    ('game_results','id','integer'), ('game_results','resolved_student_id','integer'),
    ('game_results','response_time_seconds','integer'),
    ('student_game_progress','id','integer'), ('student_game_progress','student_id','integer'),
    ('student_ai_insights','id','integer'), ('student_ai_insights','student_id','integer'),
    ('student_ai_insights','insight','jsonb'),
    ('learning_files','id','integer'), ('learning_files','source_file_bytes','bytea'),
    ('playtime_sessions','id','integer'), ('playtime_sessions','learning_cycle_version','integer'),
    ('playtime_sessions','deleted_at','timestamp with time zone'),
    ('playtime_sessions','deleted_by','integer'),
    ('playtime_sessions','deletion_operation_id','uuid'), ('playtime_sessions','deletion_reason','character varying')
), type_mismatches AS (
  SELECT expected.table_name || '.' || expected.column_name AS missing_object
  FROM expected_types AS expected
  LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class AS relation
    ON relation.relnamespace = namespace.oid AND relation.relname = expected.table_name
   AND relation.relkind IN ('r','p')
  LEFT JOIN pg_catalog.pg_attribute AS attribute
    ON attribute.attrelid = relation.oid AND attribute.attname = expected.column_name
   AND attribute.attnum > 0 AND NOT attribute.attisdropped
  LEFT JOIN pg_catalog.pg_type AS data_type ON data_type.oid = attribute.atttypid
  WHERE attribute.attname IS NULL OR data_type.oid IS NULL
     OR pg_catalog.format_type(data_type.oid, NULL) IS DISTINCT FROM expected.expected_type
), expected_auth_columns(column_name, expected_type) AS (
  VALUES ('otp_code_hash', 'character varying(128)'), ('otp_purpose', 'character varying(40)'),
    ('otp_attempts', 'integer'), ('otp_sent_at', 'timestamp with time zone'),
    ('otp_challenge_id', 'character varying(64)')
), auth_type_mismatches AS (
  SELECT 'accounts.' || expected.column_name AS missing_object
  FROM expected_auth_columns AS expected
  LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = 'public'
  LEFT JOIN pg_catalog.pg_class AS relation
    ON relation.relnamespace = namespace.oid AND relation.relname = 'accounts'
   AND relation.relkind IN ('r', 'p')
  LEFT JOIN pg_catalog.pg_attribute AS attribute
    ON attribute.attrelid = relation.oid AND attribute.attname = expected.column_name
   AND attribute.attnum > 0 AND NOT attribute.attisdropped
  WHERE attribute.attname IS NULL
     OR pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) IS DISTINCT FROM expected.expected_type
), receipt_partial_objects AS (
  SELECT 'game_progress_save_commits.partial' AS missing_object
  WHERE pg_catalog.to_regclass('public.game_progress_save_commits') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname LIKE 'game_progress_save_commits%')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
       WHERE c.conname LIKE 'game_progress_save_commits%')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
       WHERE t.tgname LIKE 'game_progress_save_commits%')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_type t
       JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'public' AND t.typname = 'game_progress_save_commits')
), other_contract_failures AS (
  SELECT 'schema_migrations' AS missing_object
  WHERE pg_catalog.to_regclass('public.schema_migrations') IS NULL
  UNION ALL
  SELECT 'accounts.game_student_id(width)'
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class r
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'
    JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attname = 'game_student_id'
      AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid AND t.oid = 'pg_catalog.varchar'::regtype
    WHERE r.relname = 'accounts' AND r.relkind IN ('r','p') AND a.atttypmod = 12
  )
  UNION ALL
  SELECT 'teacher_class_assignments_validate_teacher(trigger)'
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'
    WHERE r.relname = 'teacher_class_assignments'
      AND t.tgname = 'teacher_class_assignments_validate_teacher'
      AND NOT t.tgisinternal AND t.tgenabled <> 'D'
  )
  UNION ALL
  SELECT 'login_otp_device_skips.user_device_unique(index)'
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index index_definition
    JOIN pg_catalog.pg_class relation ON relation.oid = index_definition.indrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace AND namespace.nspname = 'public'
    WHERE relation.relname = 'login_otp_device_skips'
      AND index_definition.indisunique AND index_definition.indisvalid
      AND index_definition.indisready AND index_definition.indimmediate
      AND index_definition.indnkeyatts = 2
      AND index_definition.indexprs IS NULL AND index_definition.indpred IS NULL
      AND (SELECT array_agg(attribute.attname::text ORDER BY attribute.attname::text)
        FROM unnest(index_definition.indkey) WITH ORDINALITY AS index_key(attnum, key_position)
        JOIN pg_catalog.pg_attribute attribute
          ON attribute.attrelid = relation.oid AND attribute.attnum = index_key.attnum
        WHERE index_key.key_position <= index_definition.indnkeyatts
      ) = ARRAY['device_id', 'user_id']::text[]
  )
)
SELECT missing_object FROM missing_columns
UNION ALL SELECT missing_object FROM type_mismatches
UNION ALL SELECT missing_object FROM auth_type_mismatches
UNION ALL SELECT missing_object FROM receipt_partial_objects
UNION ALL SELECT missing_object FROM other_contract_failures
ORDER BY missing_object
)
SELECT NOT EXISTS (SELECT 1 FROM schema_findings) AS pr50_schema_ok \gset
\if :pr50_schema_ok
  \echo PR50_CATALOG_CONTRACT=PASS
\else
  \echo PR50_CATALOG_CONTRACT=STOP
  ROLLBACK;
  \quit 3
\endif
-- These catalog reports require independent review; their presence is not a PASS.
-- No password, verifier, role configuration, application row or routine body is selected.
SELECT rolname, rolsuper, rolinherit, rolcreatedb, rolcreaterole,
       rolreplication, rolbypassrls, rolcanlogin
FROM pg_catalog.pg_roles WHERE rolname = :'expected_runtime_role';
SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
       pg_catalog.has_table_privilege(:'expected_runtime_role', c.oid, 'SELECT') AS can_select,
       pg_catalog.has_table_privilege(:'expected_runtime_role', c.oid, 'INSERT') AS can_insert,
       pg_catalog.has_table_privilege(:'expected_runtime_role', c.oid, 'UPDATE') AS can_update,
       pg_catalog.has_table_privilege(:'expected_runtime_role', c.oid, 'DELETE') AS can_delete
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p') ORDER BY c.relname;
SELECT c.relname AS sequence_name,
       pg_catalog.has_sequence_privilege(:'expected_runtime_role', c.oid, 'USAGE') AS can_use,
       pg_catalog.has_sequence_privilege(:'expected_runtime_role', c.oid, 'SELECT') AS can_select,
       pg_catalog.has_sequence_privilege(:'expected_runtime_role', c.oid, 'UPDATE') AS can_update
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'S' ORDER BY c.relname;
SELECT c.relname, t.tgname, t.tgenabled, pg_catalog.pg_get_triggerdef(t.oid) AS definition
FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT t.tgisinternal ORDER BY c.relname, t.tgname;
ROLLBACK;
\echo PR50_SUPPLEMENT=CATALOG_PASSED_RUNTIME_REVIEW_REQUIRED

-- V2 catalog extension: ownership, effective membership, column ACLs, RLS predicates,
-- search_path settings and executable routine metadata. No routine is invoked.
\if :{?expected_database}
\else
  \quit 3
\endif

\if :{?expected_server_port}
\else
  \quit 3
\endif
\if :{?expected_runtime_role}
\else
  \quit 3
\endif
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog;
SELECT COALESCE(current_database() = :'expected_database'
  AND current_user = 'postgres' AND session_user = 'postgres'
  AND inet_server_addr() IS NOT NULL
  AND inet_server_port() = :'expected_server_port'::integer
  AND current_setting('server_version_num')::integer BETWEEN 180000 AND 189999
  AND current_setting('transaction_read_only') = 'on'
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = :'expected_runtime_role'), false) AS supplement_v2_identity_ok \gset
\if :supplement_v2_identity_ok
  \echo SERVICE_BOUND_SUPPLEMENT_V2_IDENTITY=PASS
\else
  \echo PR50_SUPPLEMENT_V3_IDENTITY=STOP
  ROLLBACK;
  \quit 3
\endif

-- Effective membership and membership options, limited to the runtime-role closure.
SELECT role_record.rolname,
       role_record.rolcanlogin,
       role_record.rolsuper,
       role_record.rolinherit,
       role_record.rolcreatedb,
       role_record.rolcreaterole,
       role_record.rolreplication,
       role_record.rolbypassrls,
       pg_catalog.pg_has_role(:'expected_runtime_role', role_record.oid, 'MEMBER') AS is_member,
       pg_catalog.pg_has_role(:'expected_runtime_role', role_record.oid, 'USAGE') AS privileges_inherited,
       pg_catalog.pg_has_role(:'expected_runtime_role', role_record.oid, 'SET') AS may_set_role
FROM pg_catalog.pg_roles AS role_record
WHERE role_record.rolname = :'expected_runtime_role'
   OR pg_catalog.pg_has_role(:'expected_runtime_role', role_record.oid, 'MEMBER')
ORDER BY role_record.rolname;

SELECT member_role.rolname AS member_role,
       granted_role.rolname AS granted_role,
       membership.admin_option,
       membership.inherit_option,
       membership.set_option,
       pg_catalog.pg_has_role(:'expected_runtime_role', granted_role.oid, 'USAGE') AS privileges_effective_without_set,
       pg_catalog.pg_has_role(:'expected_runtime_role', granted_role.oid, 'SET') AS may_set_granted_role
FROM pg_catalog.pg_auth_members AS membership
JOIN pg_catalog.pg_roles AS member_role ON member_role.oid = membership.member
JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
WHERE member_role.rolname = :'expected_runtime_role'
   OR pg_catalog.pg_has_role(:'expected_runtime_role', member_role.oid, 'MEMBER')
ORDER BY member_role.rolname, granted_role.rolname;

-- Database, schema and per-role search_path configuration are catalog-only.
SELECT database_record.datname,
       pg_catalog.pg_get_userbyid(database_record.datdba) AS database_owner,
       pg_catalog.pg_has_role(:'expected_runtime_role', database_record.datdba, 'USAGE') AS runtime_inherits_database_owner,
       pg_catalog.has_database_privilege(:'expected_runtime_role', database_record.oid, 'CONNECT') AS can_connect,
       pg_catalog.has_database_privilege(:'expected_runtime_role', database_record.oid, 'CREATE') AS can_create,
       pg_catalog.has_database_privilege(:'expected_runtime_role', database_record.oid, 'TEMPORARY') AS can_create_temp
FROM pg_catalog.pg_database AS database_record
WHERE database_record.datname = current_database();

SELECT namespace.nspname,
       pg_catalog.pg_get_userbyid(namespace.nspowner) AS schema_owner,
       pg_catalog.pg_has_role(:'expected_runtime_role', namespace.nspowner, 'USAGE') AS runtime_inherits_schema_owner,
       pg_catalog.has_schema_privilege(:'expected_runtime_role', namespace.oid, 'USAGE') AS can_use,
       pg_catalog.has_schema_privilege(:'expected_runtime_role', namespace.oid, 'CREATE') AS can_create,
       acl.grantor_name,
       acl.grantee_name,
       acl.privilege_type,
       acl.is_grantable
FROM pg_catalog.pg_namespace AS namespace
LEFT JOIN LATERAL (
  SELECT pg_catalog.pg_get_userbyid(entry.grantor) AS grantor_name,
         CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(entry.grantee) END AS grantee_name,
         entry.privilege_type,
         entry.is_grantable
  FROM pg_catalog.aclexplode(namespace.nspacl) AS entry
) AS acl ON true
WHERE namespace.nspname <> 'information_schema'
  AND pg_catalog.left(namespace.nspname, 3) <> 'pg_'
ORDER BY namespace.nspname, acl.grantee_name, acl.privilege_type;

SELECT database_record.datname,
       pg_catalog.pg_get_userbyid(database_record.datdba) AS database_owner,
       acl.grantor_name,
       acl.grantee_name,
       acl.privilege_type,
       acl.is_grantable
FROM pg_catalog.pg_database AS database_record
LEFT JOIN LATERAL (
  SELECT pg_catalog.pg_get_userbyid(entry.grantor) AS grantor_name,
         CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(entry.grantee) END AS grantee_name,
         entry.privilege_type,
         entry.is_grantable
  FROM pg_catalog.aclexplode(database_record.datacl) AS entry
) AS acl ON true
WHERE database_record.datname = current_database()
ORDER BY database_record.datname, acl.grantee_name, acl.privilege_type;

SELECT setting.setdatabase,
       setting.setrole,
       role_record.rolname,
       config.setting
FROM pg_catalog.pg_db_role_setting AS setting
JOIN pg_catalog.pg_roles AS role_record ON role_record.oid = setting.setrole
CROSS JOIN LATERAL pg_catalog.unnest(setting.setconfig) AS config(setting)
WHERE (setting.setdatabase = 0 OR setting.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
  AND (role_record.rolname = :'expected_runtime_role'
       OR pg_catalog.pg_has_role(:'expected_runtime_role', role_record.oid, 'MEMBER'))
  AND config.setting LIKE 'search_path=%'
ORDER BY role_record.rolname, setting.setdatabase;

-- Relation ownership and effective relation-level access; explicit ACL edges are shown separately.
SELECT namespace.nspname,
       relation.relname,
       relation.relkind,
       pg_catalog.pg_get_userbyid(relation.relowner) AS object_owner,
       pg_catalog.pg_has_role(:'expected_runtime_role', relation.relowner, 'USAGE') AS runtime_inherits_owner,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'SELECT') AS can_select,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'INSERT') AS can_insert,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'UPDATE') AS can_update,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'DELETE') AS can_delete,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'TRUNCATE') AS can_truncate,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'REFERENCES') AS can_reference,
       pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'TRIGGER') AS can_trigger,
       acl.grantor_name,
       acl.grantee_name,
       acl.privilege_type,
       acl.is_grantable
FROM pg_catalog.pg_class AS relation
JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
LEFT JOIN LATERAL (
  SELECT pg_catalog.pg_get_userbyid(entry.grantor) AS grantor_name,
         CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(entry.grantee) END AS grantee_name,
         entry.privilege_type,
         entry.is_grantable
  FROM pg_catalog.aclexplode(relation.relacl) AS entry
) AS acl ON true
WHERE namespace.nspname <> 'information_schema'
  AND pg_catalog.left(namespace.nspname, 3) <> 'pg_'
  AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
ORDER BY namespace.nspname, relation.relname, acl.grantee_name, acl.privilege_type;

-- Column ACLs and effective column privileges, including privileges inherited from roles.
SELECT namespace.nspname,
       relation.relname,
       attribute.attname AS column_name,
       pg_catalog.pg_get_userbyid(relation.relowner) AS relation_owner,
       pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'SELECT') AS can_select,
       pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'INSERT') AS can_insert,
       pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'UPDATE') AS can_update,
       pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'REFERENCES') AS can_reference,
       acl.grantor_name,
       acl.grantee_name,
       acl.privilege_type,
       acl.is_grantable
FROM pg_catalog.pg_attribute AS attribute
JOIN pg_catalog.pg_class AS relation ON relation.oid = attribute.attrelid
JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
LEFT JOIN LATERAL (
  SELECT pg_catalog.pg_get_userbyid(entry.grantor) AS grantor_name,
         CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(entry.grantee) END AS grantee_name,
         entry.privilege_type,
         entry.is_grantable
  FROM pg_catalog.aclexplode(attribute.attacl) AS entry
) AS acl ON true
WHERE namespace.nspname <> 'information_schema'
  AND pg_catalog.left(namespace.nspname, 3) <> 'pg_'
  AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND attribute.attnum > 0
  AND NOT attribute.attisdropped
  AND (attribute.attacl IS NOT NULL
       OR pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'SELECT')
            IS DISTINCT FROM pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'SELECT')
       OR pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'INSERT')
            IS DISTINCT FROM pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'INSERT')
       OR pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'UPDATE')
            IS DISTINCT FROM pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'UPDATE')
       OR pg_catalog.has_column_privilege(:'expected_runtime_role', relation.oid, attribute.attnum, 'REFERENCES')
            IS DISTINCT FROM pg_catalog.has_table_privilege(:'expected_runtime_role', relation.oid, 'REFERENCES'))
ORDER BY namespace.nspname, relation.relname, attribute.attnum, acl.grantee_name, acl.privilege_type;

-- Sequence ownership and effective privileges, including explicit grant edges.
SELECT namespace.nspname,
       sequence.relname AS sequence_name,
       pg_catalog.pg_get_userbyid(sequence.relowner) AS object_owner,
       pg_catalog.pg_has_role(:'expected_runtime_role', sequence.relowner, 'USAGE') AS runtime_inherits_owner,
       pg_catalog.has_sequence_privilege(:'expected_runtime_role', sequence.oid, 'USAGE') AS can_use,
       pg_catalog.has_sequence_privilege(:'expected_runtime_role', sequence.oid, 'SELECT') AS can_select,
       pg_catalog.has_sequence_privilege(:'expected_runtime_role', sequence.oid, 'UPDATE') AS can_update,
       acl.grantor_name,
       acl.grantee_name,
       acl.privilege_type,
       acl.is_grantable
FROM pg_catalog.pg_class AS sequence
JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = sequence.relnamespace
LEFT JOIN LATERAL (
  SELECT pg_catalog.pg_get_userbyid(entry.grantor) AS grantor_name,
         CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(entry.grantee) END AS grantee_name,
         entry.privilege_type,
         entry.is_grantable
  FROM pg_catalog.aclexplode(sequence.relacl) AS entry
) AS acl ON true
WHERE namespace.nspname <> 'information_schema'
  AND pg_catalog.left(namespace.nspname, 3) <> 'pg_'
  AND sequence.relkind = 'S'
ORDER BY namespace.nspname, sequence.relname, acl.grantee_name, acl.privilege_type;

-- RLS policy identities and predicates are metadata; no protected rows are selected.
SELECT namespace.nspname,
       relation.relname,
       pg_catalog.pg_get_userbyid(relation.relowner) AS relation_owner,
       relation.relrowsecurity AS rls_enabled,
       relation.relforcerowsecurity AS rls_forced,
       policy.polname AS policy_name,
       policy.polcmd AS command,
       policy.polpermissive AS permissive,
       ARRAY(
         SELECT CASE WHEN policy_role.role_oid = 0 THEN 'PUBLIC'
                     ELSE pg_catalog.pg_get_userbyid(policy_role.role_oid) END
         FROM pg_catalog.unnest(policy.polroles) AS policy_role(role_oid)
         ORDER BY 1
       ) AS policy_roles,
       pg_catalog.pg_get_expr(policy.polqual, policy.polrelid) AS using_predicate,
       pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid) AS with_check_predicate
FROM pg_catalog.pg_class AS relation
JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
LEFT JOIN pg_catalog.pg_policy AS policy ON policy.polrelid = relation.oid
WHERE namespace.nspname <> 'information_schema'
  AND pg_catalog.left(namespace.nspname, 3) <> 'pg_'
  AND relation.relkind IN ('r', 'p')
  AND (relation.relrowsecurity OR relation.relforcerowsecurity OR policy.oid IS NOT NULL)
ORDER BY namespace.nspname, relation.relname, policy.polname;

-- Security-definer routines are fingerprinted, not executed or emitted as source text.
SELECT namespace.nspname,
       routine.oid::pg_catalog.regprocedure AS routine_identity,
       language.lanname AS language_name,
       pg_catalog.pg_get_userbyid(routine.proowner) AS routine_owner,
       pg_catalog.pg_has_role(:'expected_runtime_role', routine.proowner, 'USAGE') AS runtime_inherits_owner,
       routine.prosecdef AS security_definer,
       ARRAY(SELECT config.setting FROM pg_catalog.unnest(routine.proconfig) AS config(setting) WHERE config.setting LIKE 'search_path=%') AS routine_search_path,
       pg_catalog.has_function_privilege(:'expected_runtime_role', routine.oid, 'EXECUTE') AS runtime_can_execute,
       pg_catalog.md5(pg_catalog.pg_get_functiondef(routine.oid)) AS security_definer_definition_md5,
       acl.grantor_name,
       acl.grantee_name,
       acl.privilege_type,
       acl.is_grantable
FROM pg_catalog.pg_proc AS routine
JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = routine.pronamespace
JOIN pg_catalog.pg_language AS language ON language.oid = routine.prolang
LEFT JOIN LATERAL (
  SELECT pg_catalog.pg_get_userbyid(entry.grantor) AS grantor_name,
         CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(entry.grantee) END AS grantee_name,
         entry.privilege_type,
         entry.is_grantable
  FROM pg_catalog.aclexplode(routine.proacl) AS entry
) AS acl ON true
WHERE namespace.nspname <> 'information_schema'
  AND pg_catalog.left(namespace.nspname, 3) <> 'pg_'
  AND routine.prokind IN ('f', 'p')
  AND routine.prosecdef
ORDER BY namespace.nspname, (routine.oid::pg_catalog.regprocedure)::text, acl.grantee_name, acl.privilege_type;

-- Trigger-to-routine identity and security metadata; definitions are not executed.
SELECT namespace.nspname,
       relation.relname,
       trigger_record.tgname,
       trigger_record.tgenabled,
       pg_catalog.pg_get_triggerdef(trigger_record.oid) AS trigger_definition,
       trigger_function.oid::pg_catalog.regprocedure AS trigger_function,
       pg_catalog.pg_get_userbyid(trigger_function.proowner) AS trigger_function_owner,
       trigger_function.prosecdef AS trigger_function_security_definer,
       pg_catalog.md5(pg_catalog.pg_get_functiondef(trigger_function.oid)) AS trigger_function_definition_md5
FROM pg_catalog.pg_trigger AS trigger_record
JOIN pg_catalog.pg_class AS relation ON relation.oid = trigger_record.tgrelid
JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
JOIN pg_catalog.pg_proc AS trigger_function ON trigger_function.oid = trigger_record.tgfoid
WHERE namespace.nspname <> 'information_schema'
  AND namespace.nspname NOT LIKE 'pg\_%'
  AND NOT trigger_record.tgisinternal
ORDER BY namespace.nspname, relation.relname, trigger_record.tgname;

ROLLBACK;
\echo PR50_SUPPLEMENT_V3=CATALOG_COLLECTED_REVIEW_REQUIRED