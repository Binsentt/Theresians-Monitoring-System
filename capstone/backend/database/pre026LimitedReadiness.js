'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REQUIRED_SCHEMA } = require('./startupSchemaReadiness');
const { RELEASE_MIGRATIONS, migrationChecksum } = require('../releaseMigrations');

const PRE026_LIMITED_MODE_SENTINEL = 'enable-pre-026-readonly-monitoring';
const PRE026_REQUIRED_SCHEMA = Object.freeze({
  ...Object.fromEntries(
    Object.entries(REQUIRED_SCHEMA).filter(([tableName]) => tableName !== 'game_progress_save_commits'),
  ),
  accounts: Object.freeze([
    ...REQUIRED_SCHEMA.accounts,
    'otp_code_hash', 'otp_purpose', 'otp_attempts', 'otp_sent_at', 'otp_challenge_id',
  ]),
});
const PRE026_SCHEMA_READINESS_SQL = [
  'WITH required_columns AS (',
  "  SELECT table_spec.table_name, column_spec.column_name",
  '  FROM jsonb_to_recordset($1::jsonb) AS table_spec(table_name text, columns jsonb)',
  '  CROSS JOIN LATERAL jsonb_array_elements_text(table_spec.columns) AS column_spec(column_name)',
  '), missing_columns AS (',
  '  SELECT DISTINCT CASE',
  '    WHEN relation.oid IS NULL THEN required_columns.table_name',
  "    ELSE required_columns.table_name || '.' || required_columns.column_name",
  '  END AS missing_object',
  '  FROM required_columns',
  "  LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = 'public'",
  '  LEFT JOIN pg_catalog.pg_class AS relation',
  '    ON relation.relnamespace = namespace.oid',
  '   AND relation.relname = required_columns.table_name',
  "   AND relation.relkind IN ('r', 'p')",
  '  LEFT JOIN pg_catalog.pg_attribute AS attribute',
  '    ON attribute.attrelid = relation.oid',
  '   AND attribute.attname = required_columns.column_name',
  '   AND attribute.attnum > 0',
  '   AND attribute.attisdropped = false',
  '  WHERE relation.oid IS NULL OR attribute.attnum IS NULL',
  '), expected_types(table_name, column_name, expected_type) AS (',
  "  VALUES ('accounts','id','integer'), ('accounts','game_student_id','character varying'),",
  "    ('accounts','current_learning_cycle_version','integer'), ('accounts','session_version','integer'),",
  "    ('activity_logs','id','integer'), ('activity_logs','student_id','integer'),",
  "    ('activity_logs','activity_timestamp','timestamp with time zone'),",
  "    ('game_results','id','integer'), ('game_results','resolved_student_id','integer'),",
  "    ('game_results','response_time_seconds','integer'),",
  "    ('student_game_progress','id','integer'), ('student_game_progress','student_id','integer'),",
  "    ('student_ai_insights','id','integer'), ('student_ai_insights','student_id','integer'),",
  "    ('student_ai_insights','insight','jsonb'),",
  "    ('learning_files','id','integer'), ('learning_files','source_file_bytes','bytea'),",
  "    ('playtime_sessions','id','integer'), ('playtime_sessions','learning_cycle_version','integer'),",
  "    ('playtime_sessions','deleted_at','timestamp with time zone'),",
  "    ('playtime_sessions','deleted_by','integer'),",
  "    ('playtime_sessions','deletion_operation_id','uuid'), ('playtime_sessions','deletion_reason','character varying')",
  '), type_mismatches AS (',
  "  SELECT expected.table_name || '.' || expected.column_name AS missing_object",
  '  FROM expected_types AS expected',
  "  LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = 'public'",
  '  LEFT JOIN pg_catalog.pg_class AS relation',
  '    ON relation.relnamespace = namespace.oid AND relation.relname = expected.table_name',
  "   AND relation.relkind IN ('r','p')",
  '  LEFT JOIN pg_catalog.pg_attribute AS attribute',
  '    ON attribute.attrelid = relation.oid AND attribute.attname = expected.column_name',
  '   AND attribute.attnum > 0 AND NOT attribute.attisdropped',
  '  LEFT JOIN pg_catalog.pg_type AS data_type ON data_type.oid = attribute.atttypid',
  '  WHERE attribute.attname IS NULL OR data_type.oid IS NULL',
  '     OR pg_catalog.format_type(data_type.oid, NULL) IS DISTINCT FROM expected.expected_type',
  '), expected_auth_columns(column_name, expected_type) AS (',
  "  VALUES ('otp_code_hash', 'character varying(128)'), ('otp_purpose', 'character varying(40)'),",
  "    ('otp_attempts', 'integer'), ('otp_sent_at', 'timestamp with time zone'),",
  "    ('otp_challenge_id', 'character varying(64)')",
  '), auth_type_mismatches AS (',
  "  SELECT 'accounts.' || expected.column_name AS missing_object",
  '  FROM expected_auth_columns AS expected',
  "  LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.nspname = 'public'",
  '  LEFT JOIN pg_catalog.pg_class AS relation',
  "    ON relation.relnamespace = namespace.oid AND relation.relname = 'accounts'",
  "   AND relation.relkind IN ('r', 'p')",
  '  LEFT JOIN pg_catalog.pg_attribute AS attribute',
  '    ON attribute.attrelid = relation.oid AND attribute.attname = expected.column_name',
  '   AND attribute.attnum > 0 AND NOT attribute.attisdropped',
  '  WHERE attribute.attname IS NULL',
  '     OR pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) IS DISTINCT FROM expected.expected_type',
  '), receipt_partial_objects AS (',
  "  SELECT 'game_progress_save_commits.partial' AS missing_object",
  "  WHERE pg_catalog.to_regclass('public.game_progress_save_commits') IS NOT NULL",
  '     OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c',
  "       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "       WHERE n.nspname = 'public' AND c.relname LIKE 'game_progress_save_commits%')",
  '     OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c',
  "       WHERE c.conname LIKE 'game_progress_save_commits%')",
  '     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t',
  "       WHERE t.tgname LIKE 'game_progress_save_commits%')",
  '     OR EXISTS (SELECT 1 FROM pg_catalog.pg_type t',
  "       JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace",
  "       WHERE n.nspname = 'public' AND t.typname = 'game_progress_save_commits')",
  '), other_contract_failures AS (',
  "  SELECT 'schema_migrations' AS missing_object",
  "  WHERE pg_catalog.to_regclass('public.schema_migrations') IS NULL",
  '  UNION ALL',
  "  SELECT 'accounts.game_student_id(width)'",
  '  WHERE NOT EXISTS (',
  '    SELECT 1 FROM pg_catalog.pg_class r',
  "    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'",
  "    JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attname = 'game_student_id'",
  '      AND a.attnum > 0 AND NOT a.attisdropped',
  "    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid AND t.oid = 'pg_catalog.varchar'::regtype",
  "    WHERE r.relname = 'accounts' AND r.relkind IN ('r','p') AND a.atttypmod = 12",
  '  )',
  '  UNION ALL',
  "  SELECT 'teacher_class_assignments_validate_teacher(trigger)'",
  '  WHERE NOT EXISTS (',
  '    SELECT 1 FROM pg_catalog.pg_trigger t',
  '    JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid',
  "    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'",
  "    WHERE r.relname = 'teacher_class_assignments'",
  "      AND t.tgname = 'teacher_class_assignments_validate_teacher'",
  "      AND NOT t.tgisinternal AND t.tgenabled <> 'D'",
  '  )',
  '  UNION ALL',
  "  SELECT 'login_otp_device_skips.user_device_unique(index)'",
  '  WHERE NOT EXISTS (',
  '    SELECT 1 FROM pg_catalog.pg_index index_definition',
  '    JOIN pg_catalog.pg_class relation ON relation.oid = index_definition.indrelid',
  "    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace AND namespace.nspname = 'public'",
  "    WHERE relation.relname = 'login_otp_device_skips'",
  '      AND index_definition.indisunique AND index_definition.indisvalid',
  '      AND index_definition.indisready AND index_definition.indimmediate',
  '      AND index_definition.indnkeyatts = 2',
  '      AND index_definition.indexprs IS NULL AND index_definition.indpred IS NULL',
  '      AND (SELECT array_agg(attribute.attname::text ORDER BY attribute.attname::text)',
  '        FROM unnest(index_definition.indkey) WITH ORDINALITY AS index_key(attnum, key_position)',
  '        JOIN pg_catalog.pg_attribute attribute',
  '          ON attribute.attrelid = relation.oid AND attribute.attnum = index_key.attnum',
  '        WHERE index_key.key_position <= index_definition.indnkeyatts',
  "      ) = ARRAY['device_id', 'user_id']::text[]",
  '  )',
  ')',
  'SELECT missing_object FROM missing_columns',
  'UNION ALL SELECT missing_object FROM type_mismatches',
  'UNION ALL SELECT missing_object FROM auth_type_mismatches',
  'UNION ALL SELECT missing_object FROM receipt_partial_objects',
  'UNION ALL SELECT missing_object FROM other_contract_failures',
  'ORDER BY missing_object',
].join('\n');

const PRE026_LEDGER_SQL = [
  'SELECT version, filename, LOWER(BTRIM(checksum)) AS checksum',
  'FROM public.schema_migrations',
  'WHERE version >= 18',
  'ORDER BY version, filename, checksum',
].join('\n');

function resolvePre026LimitedMode(env = process.env) {
  const value = env.TQ_PRE026_LIMITED_MODE == null ? '' : String(env.TQ_PRE026_LIMITED_MODE);
  if (value === '') return false;
  if (value !== PRE026_LIMITED_MODE_SENTINEL) {
    throw new Error('invalid TQ_PRE026_LIMITED_MODE value');
  }
  return true;
}

function expectedPre026Ledger(migrationDir) {
  const migrations = RELEASE_MIGRATIONS.filter(({ version }) => version >= 18 && version <= 25);
  if (migrations.length !== 8 || migrations.some(({ version }, index) => version !== index + 18)) {
    throw new Error('pre-026 source migration contract is invalid');
  }
  return migrations.map((migration) => {
    const filePath = path.resolve(migrationDir, migration.file);
    const expectedDir = path.resolve(migrationDir);
    if (!filePath.startsWith(expectedDir + path.sep)) {
      throw new Error('pre-026 source migration path is invalid');
    }
    const sql = fs.readFileSync(filePath, 'utf8');
    return {
      version: migration.version,
      filename: migration.file,
      checksum: migrationChecksum(sql),
    };
  });
}

async function assertPre026LimitedSchemaReady(queryPool, {
  migrationDir = path.join(__dirname, '..', 'migrations'),
} = {}) {
  if (!queryPool || typeof queryPool.connect !== 'function') {
    throw new TypeError('a PostgreSQL pool with connect() is required for pre-026 readiness');
  }

  const client = await queryPool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    await client.query("SET LOCAL statement_timeout = '10s'");
    await client.query("SET LOCAL lock_timeout = '2s'");

    const requiredColumns = JSON.stringify(
      Object.entries(PRE026_REQUIRED_SCHEMA).map(([table_name, columns]) => ({ table_name, columns })),
    );
    const schemaResult = await client.query(PRE026_SCHEMA_READINESS_SQL, [requiredColumns]);
    const schemaFailures = [...new Set((schemaResult?.rows || [])
      .map((row) => String(row.missing_object || '').trim())
      .filter(Boolean))];
    const ledgerResult = await client.query(PRE026_LEDGER_SQL);
    const expected = expectedPre026Ledger(migrationDir);
    const actual = Array.isArray(ledgerResult?.rows) ? ledgerResult.rows : [];

    const ledgerMatches = actual.length === expected.length
      && expected.every((row, index) => {
        const applied = actual[index];
        return Number(applied.version) === row.version
          && String(applied.filename || '') === row.filename
          && String(applied.checksum || '').trim().toLowerCase() === row.checksum;
      });

    if (schemaFailures.length > 0 || !ledgerMatches) {
      throw new Error('pre-026 schema or migration ledger contract is not ready');
    }

    await client.query('COMMIT');
    transactionOpen = false;
    return { ready: true, mode: 'pre-026-limited' };
  } catch (_error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    throw new Error('pre-026 schema or migration ledger contract is not ready');
  } finally {
    client.release();
  }
}

module.exports = {
  PRE026_LIMITED_MODE_SENTINEL,
  PRE026_REQUIRED_SCHEMA,
  PRE026_SCHEMA_READINESS_SQL,
  PRE026_LEDGER_SQL,
  assertPre026LimitedSchemaReady,
  resolvePre026LimitedMode,
};
