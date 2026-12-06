'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getPublicRegistrySnapshot } = require('./curriculumScopeRegistry');

const READER_ROLE = 'tq_release_preflight_reader';
const DATABASE_NAME = 'railway';
const MAX_EXECUTION_MS = 25_000;
const QUERY_TIMEOUT_MS = 6_000;
const CONNECTION_TIMEOUT_MS = 5_000;
const SQL_DIRECTORY = path.join(__dirname, 'diagnostics');

const QUERY_SPECS = Object.freeze([
  Object.freeze({
    key: 'preflight',
    file: 'student-progress-diagnostics-preflight.sql',
    sha256: '0E2679821B6803C282002E8BE77582488DBD5ADB9914BB582E29E7EEA79124B8',
    columns: Object.freeze([
      'read_only_transaction', 'scope_match_count', 'cycle_parameter_match_count',
      'migration_025_count', 'required_columns_present_count', 'required_select_columns',
      'migration_025_valid_constraint_count', 'migration_025_required_index_count',
      'no_table_write_privileges', 'public_schema_usage', 'no_public_schema_create',
      'role_is_nonprivileged',
    ]),
  }),
  Object.freeze({
    key: 'cycleCounts',
    file: 'student-progress-query-1.sql',
    sha256: '109E18E84A876FBCEBA866F8B04D7373AA1AA3F9C260D0B175AF026B3314E64B',
    columns: Object.freeze([
      'selected_student_scope_match_count', 'current_cycle_parameter_match_count',
      'current_cycle_eligible_result_count', 'current_cycle_valid_score_count',
      'correct_answers_count', 'incorrect_answers_count', 'missing_question_id_count',
      'missing_question_set_id_count', 'missing_source_question_count',
      'missing_source_question_set_count', 'question_set_association_mismatch_count',
      'valid_question_set_association_count', 'session_id_mismatch_count',
      'learning_cycle_timestamp_mismatch_count', 'learning_cycle_session_mismatch_count',
      'parent_history_eligible_result_count', 'parent_only_eligible_result_count',
      'student_analytics_only_eligible_result_count',
    ]),
  }),
  Object.freeze({
    key: 'topicCounts',
    file: 'student-progress-query-2.sql',
    sha256: 'D3261F433DD79124CE000E076C84F314592698959B0FEBF9C84795F314081BB0',
    columns: Object.freeze([
      'selected_student_scope_match_count', 'current_cycle_parameter_match_count',
      'current_cycle_eligible_result_count', 'current_cycle_valid_score_result_count',
      'analytics_topic_linked_result_count', 'safe_topic_recovered_result_count',
      'exact_question_canonical_id_recovery_count', 'exact_question_label_recovery_count',
      'exact_question_set_topic_recovery_count', 'set_level_consistent_recovery_count',
      'missing_question_id_count', 'missing_question_set_id_count',
      'missing_source_question_count', 'question_set_association_mismatch_count',
      'missing_source_question_set_count', 'invalid_nonblank_question_topic_id_count',
      'invalid_nonblank_set_topic_id_count', 'invalid_question_set_grade_difficulty_scope_count',
      'grade_difficulty_scope_conflict_count', 'question_set_topic_conflict_count',
      'mixed_set_question_topic_count', 'unrecoverable_topic_result_count',
    ]),
  }),
]);

const BOOLEAN_PREFLIGHT_COLUMNS = new Set([
  'read_only_transaction',
  'required_select_columns',
  'no_table_write_privileges',
  'public_schema_usage',
  'no_public_schema_create',
  'role_is_nonprivileged',
]);

class StudentProgressDiagnosticError extends Error {
  constructor(code, { rollbackVerified = false, connectionClosed = false } = {}) {
    super('Student Progress diagnostic stopped safely.');
    this.name = 'StudentProgressDiagnosticError';
    this.code = code;
    this.rollbackVerified = rollbackVerified;
    this.connectionClosed = connectionClosed;
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex').toUpperCase();
}

function loadPinnedQueries(directory = SQL_DIRECTORY) {
  const root = fs.realpathSync(directory);
  const queries = {};
  for (const spec of QUERY_SPECS) {
    const candidate = path.join(root, spec.file);
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new StudentProgressDiagnosticError('SQL_ARTIFACT_INVALID');
    }
    const realPath = fs.realpathSync(candidate);
    if (path.dirname(realPath) !== root) {
      throw new StudentProgressDiagnosticError('SQL_ARTIFACT_PATH_INVALID');
    }
    const source = fs.readFileSync(realPath, 'utf8');
    const sql = source.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    if (sha256(sql) !== spec.sha256) {
      throw new StudentProgressDiagnosticError('SQL_ARTIFACT_HASH_MISMATCH');
    }
    queries[spec.key] = sql;
  }
  return Object.freeze(queries);
}

function validateRequest({ target, expectedTarget, password, studentId, cycleVersion, registrySnapshot }) {
  if (!target || !expectedTarget || !password) {
    throw new StudentProgressDiagnosticError('EXECUTION_INPUT_MISSING');
  }
  for (const field of ['host', 'port', 'database', 'role', 'tlsServerName']) {
    if (target[field] !== expectedTarget[field]) {
      throw new StudentProgressDiagnosticError('TARGET_BINDING_MISMATCH');
    }
  }
  if (target.database !== DATABASE_NAME || target.role !== READER_ROLE
      || typeof target.host !== 'string' || target.host.trim() === ''
      || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535
      || typeof target.tlsServerName !== 'string' || target.tlsServerName.trim() === '') {
    throw new StudentProgressDiagnosticError('TARGET_CONTRACT_INVALID');
  }
  if (typeof target.caPem !== 'string' || target.caPem.trim() === ''
      || typeof target.caSha256 !== 'string' || !/^[A-F0-9]{64}$/.test(target.caSha256)
      || sha256(target.caPem) !== target.caSha256.toUpperCase()) {
    throw new StudentProgressDiagnosticError('TLS_CA_BINDING_INVALID');
  }
  if (typeof expectedTarget.caSha256 !== 'string' || !/^[A-F0-9]{64}$/.test(expectedTarget.caSha256)
      || target.caSha256 !== expectedTarget.caSha256) {
    throw new StudentProgressDiagnosticError('TLS_CA_TARGET_BINDING_MISMATCH');
  }
  if (!Number.isInteger(studentId) || studentId < 1 || studentId > 2_147_483_647
      || !Number.isInteger(cycleVersion) || cycleVersion < 0 || cycleVersion > 2_147_483_647) {
    throw new StudentProgressDiagnosticError('SCOPE_PARAMETER_INVALID');
  }
  const registry = registrySnapshot || getPublicRegistrySnapshot();
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    throw new StudentProgressDiagnosticError('REGISTRY_PARAMETER_INVALID');
  }
  return JSON.stringify(registry);
}

function normalizeAggregateResult(result, spec) {
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) {
    throw new StudentProgressDiagnosticError('AGGREGATE_RESULT_INVALID');
  }
  const row = result.rows[0];
  const actualColumns = Object.keys(row).sort();
  const expectedColumns = [...spec.columns].sort();
  if (actualColumns.length !== expectedColumns.length
      || actualColumns.some((column, index) => column !== expectedColumns[index])) {
    throw new StudentProgressDiagnosticError('AGGREGATE_COLUMNS_INVALID');
  }
  const sanitized = {};
  for (const column of spec.columns) {
    const value = row[column];
    if (BOOLEAN_PREFLIGHT_COLUMNS.has(column)) {
      if (typeof value !== 'boolean') throw new StudentProgressDiagnosticError('AGGREGATE_VALUE_INVALID');
      sanitized[column] = value;
      continue;
    }
    if (!(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        && !(typeof value === 'string' && /^\d+$/.test(value))) {
      throw new StudentProgressDiagnosticError('AGGREGATE_VALUE_INVALID');
    }
    sanitized[column] = String(value);
  }
  return Object.freeze(sanitized);
}

function requiredColumnCount(preflightSql) {
  const start = preflightSql.indexOf('WITH required_columns');
  const end = preflightSql.indexOf('), column_inventory', start);
  if (start < 0 || end < 0) throw new StudentProgressDiagnosticError('SQL_CONTRACT_INVALID');
  const block = preflightSql.slice(start, end);
  const tuples = block.match(/\('[a-z_]+',\s*'[a-z_]+'\)/g) || [];
  if (tuples.length === 0) throw new StudentProgressDiagnosticError('SQL_CONTRACT_INVALID');
  return tuples.length;
}

function assertPreflightPass(result, columnCount) {
  const requiredCounts = {
    scope_match_count: '1',
    cycle_parameter_match_count: '1',
    migration_025_count: '1',
    required_columns_present_count: String(columnCount),
    migration_025_valid_constraint_count: '2',
    migration_025_required_index_count: '2',
  };
  if (!result.read_only_transaction
      || !result.required_select_columns
      || !result.no_table_write_privileges
      || !result.public_schema_usage
      || !result.no_public_schema_create
      || !result.role_is_nonprivileged
      || Object.entries(requiredCounts).some(([field, expected]) => result[field] !== expected)) {
    throw new StudentProgressDiagnosticError('PREFLIGHT_REJECTED');
  }
}

function createPgClient(config) {
  const { Client } = require('pg');
  return new Client(config);
}

function terminateClient(client) {
  try {
    const stream = client?.connection?.stream;
    if (stream && typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy();
  } catch (_) {
    // The caller reports the timeout using a fixed sanitized code.
  }
}

async function executeStudentProgressDiagnostics({
  target,
  expectedTarget,
  password,
  studentId,
  cycleVersion,
  registrySnapshot,
  clientFactory = createPgClient,
  maxExecutionMs = MAX_EXECUTION_MS,
}) {
  if (!Number.isInteger(maxExecutionMs) || maxExecutionMs < 100 || maxExecutionMs > MAX_EXECUTION_MS) {
    throw new StudentProgressDiagnosticError('DEADLINE_CONTRACT_INVALID');
  }
  const registryJson = validateRequest({
    target, expectedTarget, password, studentId, cycleVersion, registrySnapshot,
  });
  const queries = loadPinnedQueries();
  const config = {
    host: target.host,
    port: target.port,
    database: target.database,
    user: target.role,
    password,
    ssl: {
      rejectUnauthorized: true,
      servername: target.tlsServerName,
      ca: target.caPem,
    },
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: 'tq-student-progress-readonly-diagnostic',
  };
  const client = clientFactory(config);
  let transactionOpened = false;
  let rollbackVerified = false;
  let connectionClosed = false;
  let stage = 'connect';
  let deadlineExpired = false;
  let deadlineTimer;

  const execute = async () => {
    try {
      await client.connect();
      stage = 'begin';
      const begin = await client.query({
        text: 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
        query_timeout: QUERY_TIMEOUT_MS,
      });
      if (begin?.command !== 'BEGIN') throw new StudentProgressDiagnosticError('READ_ONLY_TRANSACTION_START_FAILED');
      transactionOpened = true;
      await client.query({ text: "SET LOCAL statement_timeout = '5s'", query_timeout: QUERY_TIMEOUT_MS });
      await client.query({ text: "SET LOCAL lock_timeout = '1s'", query_timeout: QUERY_TIMEOUT_MS });
      await client.query({ text: "SET LOCAL idle_in_transaction_session_timeout = '20s'", query_timeout: QUERY_TIMEOUT_MS });

      stage = 'ledger-check';
      const ledger = await client.query({
        text: "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ledger_present",
        query_timeout: QUERY_TIMEOUT_MS,
      });
      if (ledger?.rows?.length !== 1 || ledger.rows[0].ledger_present !== true) {
        throw new StudentProgressDiagnosticError('MIGRATION_LEDGER_UNAVAILABLE');
      }

      stage = 'preflight';
      const preflight = normalizeAggregateResult(await client.query({
        text: queries.preflight,
        values: [studentId, cycleVersion],
        query_timeout: QUERY_TIMEOUT_MS,
      }), QUERY_SPECS[0]);
      assertPreflightPass(preflight, requiredColumnCount(queries.preflight));

      stage = 'cycle-counts';
      const cycleCounts = normalizeAggregateResult(await client.query({
        text: queries.cycleCounts,
        values: [studentId, cycleVersion],
        query_timeout: QUERY_TIMEOUT_MS,
      }), QUERY_SPECS[1]);

      stage = 'topic-counts';
      const topicCounts = normalizeAggregateResult(await client.query({
        text: queries.topicCounts,
        values: [studentId, cycleVersion, registryJson],
        query_timeout: QUERY_TIMEOUT_MS,
      }), QUERY_SPECS[2]);

      stage = 'rollback';
      const rollback = await client.query({ text: 'ROLLBACK', query_timeout: QUERY_TIMEOUT_MS });
      if (rollback?.command !== 'ROLLBACK') throw new StudentProgressDiagnosticError('ROLLBACK_UNVERIFIED');
      rollbackVerified = true;
      return Object.freeze({ preflight, cycleCounts, topicCounts });
    } catch (error) {
      if (error instanceof StudentProgressDiagnosticError) throw error;
      throw new StudentProgressDiagnosticError(`${stage.toUpperCase().replace(/-/g, '_')}_FAILED`);
    } finally {
      if (transactionOpened && !rollbackVerified) {
        try {
          const rollback = await client.query({ text: 'ROLLBACK', query_timeout: QUERY_TIMEOUT_MS });
          rollbackVerified = rollback?.command === 'ROLLBACK';
        } catch (_) {
          rollbackVerified = false;
        }
      }
      try {
        await client.end();
        connectionClosed = true;
      } catch (_) {
        connectionClosed = false;
      }
    }
  };

  const execution = execute();
  // Ensure a post-timeout rejection remains handled if the driver settles after socket termination.
  execution.catch(() => {});
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => {
      deadlineExpired = true;
      terminateClient(client);
      reject(new StudentProgressDiagnosticError('OVERALL_DEADLINE_EXCEEDED'));
    }, maxExecutionMs);
  });

  try {
    const result = await Promise.race([execution, deadline]);
    if (!rollbackVerified || !connectionClosed) {
      throw new StudentProgressDiagnosticError('CLEANUP_UNVERIFIED', { rollbackVerified, connectionClosed });
    }
    return Object.freeze({ ...result, rollbackVerified: true, connectionClosed: true, automaticRetry: false });
  } catch (error) {
    if (deadlineExpired) terminateClient(client);
    const code = error instanceof StudentProgressDiagnosticError ? error.code : 'EXECUTION_FAILED';
    throw new StudentProgressDiagnosticError(code, { rollbackVerified, connectionClosed });
  } finally {
    clearTimeout(deadlineTimer);
  }
}

module.exports = {
  DATABASE_NAME,
  MAX_EXECUTION_MS,
  READER_ROLE,
  QUERY_SPECS,
  StudentProgressDiagnosticError,
  executeStudentProgressDiagnostics,
  loadPinnedQueries,
  normalizeAggregateResult,
  requiredColumnCount,
};
