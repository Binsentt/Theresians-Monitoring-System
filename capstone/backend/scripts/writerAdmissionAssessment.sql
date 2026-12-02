-- READ-ONLY assessment, not a writer freeze and not backup authorization.
-- Run with the approved DBA evidence reader, psql --no-psqlrc and
-- --set=ON_ERROR_STOP=1. Keep evidence in the restricted review record.
-- No connection URL, credentials, SQL text, routine bodies, subscription
-- connection strings or application rows are emitted. The detailed inventory
-- includes role names, exact backend identities, client addresses and
-- application_name; retain its output only in the restricted review record.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

SELECT 'NO_GO'::text AS production_quiescence,
       'READ_ONLY_ASSESSMENT_ONLY'::text AS evidence_scope,
       current_setting('server_version_num')::integer / 10000 AS postgres_major,
       pg_catalog.pg_is_in_recovery() AS server_in_recovery,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles r
         WHERE r.rolname = current_user
           AND (r.rolsuper OR pg_catalog.pg_has_role(current_user, 'pg_read_all_stats', 'USAGE'))
       ) AS full_activity_visibility;

WITH target AS (
  SELECT * FROM pg_catalog.pg_database WHERE datname = current_database()
), public_acl AS (
  SELECT x.privilege_type FROM target d,
    LATERAL pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) x
  WHERE x.grantee = 0
)
SELECT d.datallowconn AS normal_connections_allowed,
       d.datconnlimit AS connection_limit,
       EXISTS (SELECT FROM public_acl WHERE privilege_type = 'CONNECT') AS public_connect,
       EXISTS (SELECT FROM public_acl WHERE privilege_type = 'CREATE') AS public_create,
       EXISTS (SELECT FROM public_acl WHERE privilege_type = 'TEMPORARY') AS public_temporary,
       (SELECT count(*) FROM pg_catalog.pg_roles r WHERE r.rolcanlogin
         AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT')) AS login_roles_with_effective_connect,
       (SELECT count(*) FROM pg_catalog.pg_roles r WHERE r.rolcanlogin
         AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CREATE')) AS login_roles_with_effective_create,
       (SELECT count(*) FROM pg_catalog.pg_roles r WHERE r.rolcanlogin
         AND pg_catalog.has_database_privilege(r.oid, d.oid, 'TEMPORARY')) AS login_roles_with_effective_temporary,
       (SELECT count(*) FROM pg_catalog.pg_roles r WHERE r.rolcanlogin
         AND pg_catalog.pg_has_role(r.oid, d.datdba, 'MEMBER')) AS owner_or_owner_member_login_roles
FROM target d;

SELECT count(*) FILTER (WHERE rolcanlogin AND rolsuper) AS superuser_login_roles,
       count(*) FILTER (WHERE rolcanlogin AND rolcreatedb) AS createdb_login_roles,
       count(*) FILTER (WHERE rolcanlogin AND rolcreaterole) AS createrole_login_roles,
       count(*) FILTER (WHERE rolcanlogin AND rolreplication) AS replication_login_roles
FROM pg_catalog.pg_roles;

SELECT backend_type, state, count(*) AS session_count,
       count(*) FILTER (WHERE xact_start IS NOT NULL) AS sessions_with_transactions
FROM pg_catalog.pg_stat_activity
WHERE datid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
GROUP BY backend_type, state ORDER BY backend_type, state;

SELECT count(*) AS prepared_transaction_count
FROM pg_catalog.pg_prepared_xacts WHERE database = current_database();

SELECT (SELECT count(*) FROM pg_catalog.pg_subscription
          WHERE subdbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
            AND subenabled) AS enabled_subscription_count,
       (SELECT count(*) FROM pg_catalog.pg_foreign_table) AS foreign_table_count,
       (SELECT count(*) FROM pg_catalog.pg_foreign_server) AS foreign_server_count,
       (SELECT count(*) FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql') AS nondefault_extension_count,
       (SELECT count(*) FROM pg_catalog.pg_event_trigger WHERE evtenabled <> 'D') AS enabled_event_trigger_count,
       (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')) AS user_security_definer_routine_count,
       (SELECT count(*) FROM pg_catalog.pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'D') AS enabled_user_trigger_count,
       current_setting('shared_preload_libraries') <> '' AS has_shared_preload_libraries,
       current_setting('session_preload_libraries') <> '' AS has_session_preload_libraries,
       current_setting('local_preload_libraries') <> '' AS has_local_preload_libraries;

-- Detailed role inventory. A login can act as itself or SET ROLE to any
-- reachable role; the latter is essential for NOINHERIT memberships. Routine
-- EXECUTE is treated conservatively as a writer path pending semantic review.
WITH target AS (
  SELECT oid, datdba FROM pg_catalog.pg_database WHERE datname = current_database()
), role_facts AS (
  SELECT r.oid, r.rolname, r.rolcanlogin, r.rolinherit, r.rolsuper,
         r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
         pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT') AS can_connect_target,
         pg_catalog.has_database_privilege(r.oid, d.oid, 'CREATE') AS can_create_in_database,
         pg_catalog.has_database_privilege(r.oid, d.oid, 'TEMPORARY') AS can_create_temp,
         (r.oid = d.datdba) AS owns_target_database,
         (SELECT count(*)::integer FROM pg_catalog.pg_namespace n
            WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')) AS schema_create_privilege_count,
         (SELECT count(*)::integer FROM pg_catalog.pg_class relation
            JOIN pg_catalog.pg_namespace n ON n.oid = relation.relnamespace
            WHERE relation.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND (pg_catalog.has_table_privilege(r.oid, relation.oid, 'INSERT')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'UPDATE')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'DELETE')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'TRUNCATE')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'REFERENCES')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'TRIGGER')
                OR CASE WHEN current_setting('server_version_num')::integer >= 170000
                        THEN pg_catalog.has_table_privilege(r.oid, relation.oid, 'MAINTAIN')
                        ELSE false END)) AS relation_write_privilege_count,
         (SELECT count(*)::integer FROM pg_catalog.pg_class relation
            JOIN pg_catalog.pg_namespace n ON n.oid = relation.relnamespace
            WHERE relation.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND (pg_catalog.has_any_column_privilege(r.oid, relation.oid, 'INSERT')
                OR pg_catalog.has_any_column_privilege(r.oid, relation.oid, 'UPDATE')
                OR pg_catalog.has_any_column_privilege(r.oid, relation.oid, 'REFERENCES')))
              AS column_write_privilege_count,
         (SELECT count(*)::integer FROM pg_catalog.pg_class sequence_relation
            JOIN pg_catalog.pg_namespace n ON n.oid = sequence_relation.relnamespace
            WHERE sequence_relation.relkind = 'S'
              AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND (pg_catalog.has_sequence_privilege(r.oid, sequence_relation.oid, 'USAGE')
                OR pg_catalog.has_sequence_privilege(r.oid, sequence_relation.oid, 'UPDATE')))
              AS sequence_write_privilege_count,
         (SELECT count(*)::integer FROM pg_catalog.pg_largeobject_metadata lo
            WHERE lo.lomowner = r.oid OR EXISTS (
              SELECT 1 FROM pg_catalog.aclexplode(
                COALESCE(lo.lomacl, pg_catalog.acldefault('L', lo.lomowner))
              ) acl WHERE acl.grantee IN (r.oid, 0::oid) AND acl.privilege_type = 'UPDATE'))
              AS large_object_write_privilege_count,
         (SELECT count(*)::integer FROM pg_catalog.pg_proc routine
            JOIN pg_catalog.pg_namespace n ON n.oid = routine.pronamespace
            WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND pg_catalog.has_function_privilege(r.oid, routine.oid, 'EXECUTE'))
              AS executable_user_routine_count,
         (SELECT count(*)::integer FROM pg_catalog.pg_auth_members membership
            WHERE membership.member = r.oid AND membership.admin_option)
              AS role_admin_option_count
  FROM pg_catalog.pg_roles r CROSS JOIN target d
), role_capabilities AS (
  SELECT facts.*,
         (rolsuper OR rolreplication OR owns_target_database OR can_create_in_database
          OR schema_create_privilege_count > 0 OR relation_write_privilege_count > 0
          OR column_write_privilege_count > 0 OR sequence_write_privilege_count > 0
          OR large_object_write_privilege_count > 0 OR executable_user_routine_count > 0)
            AS potential_writer,
         (rolsuper OR rolcreaterole) AS can_alter_role_login,
         (rolsuper OR owns_target_database) AS can_reopen_database,
         (rolsuper OR rolcreaterole OR role_admin_option_count > 0)
            AS can_grant_role_membership
  FROM role_facts facts
), detailed_inventory AS (
  SELECT 'ROLE'::text AS record_type,
         CASE WHEN role.rolcanlogin THEN role.rolname END AS login_role,
         role.rolname AS active_role,
         role.oid::text AS login_role_oid,
         role.oid::text AS active_role_oid,
         false AS via_set_role,
         role.rolcanlogin AS login_role_can_login,
         role.rolcanlogin AS active_role_can_login,
         role.rolinherit AS active_role_inherit,
         role.rolsuper AS active_role_superuser,
         role.rolcreatedb AS active_role_createdb,
         role.rolcreaterole AS active_role_createrole,
         role.rolreplication AS active_role_replication,
         role.rolbypassrls AS active_role_bypassrls,
         role.can_connect_target,
         role.can_create_in_database,
         role.can_create_temp,
         role.owns_target_database,
         role.schema_create_privilege_count,
         role.relation_write_privilege_count,
         role.column_write_privilege_count,
         role.sequence_write_privilege_count,
         role.large_object_write_privilege_count,
         role.executable_user_routine_count,
         role.role_admin_option_count,
         role.potential_writer,
         role.can_alter_role_login,
         role.can_reopen_database,
         role.can_grant_role_membership
  FROM role_capabilities role
  WHERE role.potential_writer OR role.can_alter_role_login
     OR role.can_reopen_database OR role.can_grant_role_membership
  UNION ALL
  SELECT 'LOGIN_PATH'::text,
         login.rolname,
         active.rolname,
         login.oid::text,
         active.oid::text,
         (login.oid <> active.oid),
         login.rolcanlogin,
         active.rolcanlogin,
         active.rolinherit,
         active.rolsuper,
         active.rolcreatedb,
         active.rolcreaterole,
         active.rolreplication,
         active.rolbypassrls,
         active.can_connect_target,
         active.can_create_in_database,
         active.can_create_temp,
         active.owns_target_database,
         active.schema_create_privilege_count,
         active.relation_write_privilege_count,
         active.column_write_privilege_count,
         active.sequence_write_privilege_count,
         active.large_object_write_privilege_count,
         active.executable_user_routine_count,
         active.role_admin_option_count,
         active.potential_writer,
         active.can_alter_role_login,
         (active.can_reopen_database OR pg_catalog.pg_has_role(login.oid, target.datdba, 'SET')),
         active.can_grant_role_membership
  FROM role_capabilities login
  JOIN role_capabilities active
    ON login.rolcanlogin
   AND (login.oid = active.oid OR pg_catalog.pg_has_role(login.oid, active.oid, 'SET'))
  CROSS JOIN target
  WHERE active.potential_writer OR active.can_alter_role_login
     OR active.can_reopen_database OR active.can_grant_role_membership
     OR pg_catalog.pg_has_role(login.oid, target.datdba, 'SET')
)
SELECT * FROM detailed_inventory
ORDER BY record_type, login_role NULLS FIRST, active_role;

-- ADMIN OPTION edges are cluster-wide authority. Emit exact role/member names
-- and option flags so a CREATEROLE session's authority is not inferred from a
-- count alone. This intentionally omits role secrets and settings.
SELECT granted.rolname AS granted_role,
       member.rolname AS member_role,
       grantor.rolname AS grantor_role,
       membership.inherit_option,
       membership.set_option
FROM pg_catalog.pg_auth_members membership
JOIN pg_catalog.pg_roles granted ON granted.oid = membership.roleid
JOIN pg_catalog.pg_roles member ON member.oid = membership.member
JOIN pg_catalog.pg_roles grantor ON grantor.oid = membership.grantor
WHERE membership.admin_option
ORDER BY granted.rolname, member.rolname, grantor.rolname;

-- Exact session identities include sessions in the target database and any
-- writer/privileged role connected elsewhere. Parallel workers are linked to
-- leaders by leader_pid. application_name is client-controlled, not trusted.
WITH target AS (
  SELECT oid, datdba FROM pg_catalog.pg_database WHERE datname = current_database()
), role_facts AS (
  SELECT r.oid, r.rolname, r.rolcanlogin, r.rolinherit, r.rolsuper,
         r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
         pg_catalog.has_database_privilege(r.oid, d.oid, 'CREATE') AS can_create_in_database,
         (r.oid = d.datdba) AS owns_target_database,
         EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
            WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')) AS has_schema_create,
         EXISTS (SELECT 1 FROM pg_catalog.pg_class relation
            JOIN pg_catalog.pg_namespace n ON n.oid = relation.relnamespace
            WHERE relation.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND (pg_catalog.has_table_privilege(r.oid, relation.oid, 'INSERT')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'UPDATE')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'DELETE')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'TRUNCATE')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'REFERENCES')
                OR pg_catalog.has_table_privilege(r.oid, relation.oid, 'TRIGGER')
                OR CASE WHEN current_setting('server_version_num')::integer >= 170000
                        THEN pg_catalog.has_table_privilege(r.oid, relation.oid, 'MAINTAIN')
                        ELSE false END)) AS has_relation_write,
         EXISTS (SELECT 1 FROM pg_catalog.pg_class relation
            JOIN pg_catalog.pg_namespace n ON n.oid = relation.relnamespace
            WHERE relation.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND (pg_catalog.has_any_column_privilege(r.oid, relation.oid, 'INSERT')
                OR pg_catalog.has_any_column_privilege(r.oid, relation.oid, 'UPDATE')
                OR pg_catalog.has_any_column_privilege(r.oid, relation.oid, 'REFERENCES')))
              AS has_column_write,
         EXISTS (SELECT 1 FROM pg_catalog.pg_class sequence_relation
            JOIN pg_catalog.pg_namespace n ON n.oid = sequence_relation.relnamespace
            WHERE sequence_relation.relkind = 'S'
              AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND (pg_catalog.has_sequence_privilege(r.oid, sequence_relation.oid, 'USAGE')
                OR pg_catalog.has_sequence_privilege(r.oid, sequence_relation.oid, 'UPDATE')))
              AS has_sequence_write,
         EXISTS (SELECT 1 FROM pg_catalog.pg_largeobject_metadata lo
            WHERE lo.lomowner = r.oid OR EXISTS (
              SELECT 1 FROM pg_catalog.aclexplode(
                COALESCE(lo.lomacl, pg_catalog.acldefault('L', lo.lomowner))
              ) acl WHERE acl.grantee IN (r.oid, 0::oid) AND acl.privilege_type = 'UPDATE'))
              AS has_large_object_write,
         EXISTS (SELECT 1 FROM pg_catalog.pg_proc routine
            JOIN pg_catalog.pg_namespace n ON n.oid = routine.pronamespace
            WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
              AND pg_catalog.has_function_privilege(r.oid, routine.oid, 'EXECUTE'))
              AS has_user_routine_execute,
         EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members membership
            WHERE membership.member = r.oid AND membership.admin_option)
              AS has_role_admin_option
  FROM pg_catalog.pg_roles r CROSS JOIN target d
), login_risk AS (
  SELECT login.oid, login.rolname,
         bool_or(active.rolsuper OR active.rolreplication OR active.owns_target_database
           OR active.can_create_in_database OR active.has_schema_create
           OR active.has_relation_write OR active.has_column_write
           OR active.has_sequence_write OR active.has_large_object_write
           OR active.has_user_routine_execute) AS login_role_can_write,
         bool_or(active.rolsuper OR active.rolcreaterole OR active.owns_target_database
           OR active.has_role_admin_option) AS login_role_can_change_access
  FROM role_facts login
  JOIN role_facts active
    ON login.rolcanlogin
   AND (login.oid = active.oid OR pg_catalog.pg_has_role(login.oid, active.oid, 'SET'))
  GROUP BY login.oid, login.rolname
)
SELECT activity.pid,
       activity.backend_start::text AS backend_start,
       COALESCE(activity.usesysid, leader.usesysid)::text AS login_role_oid,
       COALESCE(activity.usename, leader.usename) AS login_role,
       activity.datid::text AS database_oid,
       COALESCE(activity.datname, '') AS database_name,
       activity.backend_type,
       COALESCE(activity.state, '') AS state,
       activity.xact_start::text AS xact_start,
       activity.query_start::text AS query_start,
       activity.leader_pid,
       leader.backend_start::text AS leader_backend_start,
       leader.usesysid::text AS leader_login_role_oid,
       leader.usename AS leader_login_role,
       activity.client_addr::text AS client_address,
       activity.client_port,
       activity.application_name,
       COALESCE(risk.login_role_can_write, false) AS login_role_can_write,
       COALESCE(risk.login_role_can_change_access, false) AS login_role_can_change_access
FROM pg_catalog.pg_stat_activity activity
LEFT JOIN pg_catalog.pg_stat_activity leader ON leader.pid = activity.leader_pid
LEFT JOIN login_risk risk ON risk.oid = COALESCE(activity.usesysid, leader.usesysid)
CROSS JOIN target
WHERE activity.datid = target.oid
   OR leader.datid = target.oid
   OR risk.login_role_can_write
   OR risk.login_role_can_change_access
ORDER BY activity.datname NULLS FIRST, activity.usename NULLS FIRST,
         activity.backend_start NULLS FIRST, activity.pid;

-- Zero counts do not prove absence of a dynamically registered worker,
-- remote scheduler, privileged session in another database, untrusted
-- extension, external source, or a future change to the control plane.
ROLLBACK;
