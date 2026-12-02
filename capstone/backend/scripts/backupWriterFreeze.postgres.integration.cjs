'use strict';

// CI-only feasibility test for a synthetic PostgreSQL 18 writer-login fence,
// prepared-transaction detection, sequence stability, pg_dump admission, and
// an isolated pg_restore. This is never an operator command and cannot target
// production: the runner must share a network-none PostgreSQL CI container.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isIP } = require('node:net');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');

const FIXED = Object.freeze({
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  database: 'postgres',
  connectionTimeoutMillis: 4000,
  keepAlive: true,
});
const WORKFLOW_SENTINEL_DATABASE = 'tq_writer_quiescence_test_ci';

const liveClients = new Set();
const createdRoles = [];
let admin = null;
let databaseCreated = false;
let restoreDatabaseCreated = false;
let databaseName = '';
let restoreDatabaseName = '';
let schemaName = '';
let sequenceName = '';
let tableName = '';
let roleNames = null;
let preparedGid = '';
let tempDirectory = '';
let journalPath = '';
let journalDescriptor = null;
let archivePath = '';
let currentStage = 'ci-target-validation';
let failed = false;
let cleanupPassed = false;
let databaseControllerPid = null;
const journalEvents = [];
const cleanupFailureCodes = [];

function markStage(value) {
  assert.match(value, /^[a-z0-9-]+$/);
  currentStage = value;
}

function assertCiTarget() {
  assert.equal(process.platform, 'linux', 'only the isolated Linux CI container is supported');
  assert.equal(process.env.CI, 'true', 'writer freeze test is CI-only');
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'writer freeze test requires GitHub Actions');
  assert.match(process.env.GITHUB_SHA || '', /^[a-f0-9]{40}$/, 'exact source SHA is required');
  assert.equal(process.env.TQ_EXPECTED_POSTGRES_MAJOR, '18', 'PostgreSQL 18 is mandatory');
  assert.match(process.env.TQ_DISPOSABLE_DB_SENTINEL || '', /^[a-f0-9]{48}$/,
    'run-specific disposable sentinel is required');
  const forbiddenConnectionEnvironment = Object.keys(process.env).filter((name) =>
    /^(?:DATABASE_URL|PGHOST|PGHOSTADDR|PGPORT|PGDATABASE|PGUSER|PGPASSWORD|PGSERVICE|PGSERVICEFILE|PGPASSFILE|PGOPTIONS|PGSSLMODE)$/i.test(name));
  assert.deepEqual(forbiddenConnectionEnvironment, [], 'ambient PostgreSQL connection settings are forbidden');
}

function newClient(database, user = 'postgres', applicationName = 'tq-writer-freeze-ci') {
  const client = new Client({
    ...FIXED,
    database,
    user,
    application_name: applicationName,
    statement_timeout: 10000,
    query_timeout: 12000,
  });
  client.on('error', () => {});
  liveClients.add(client);
  return client;
}

async function connect(client) {
  await client.connect();
}

function quoteIdent(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

function quoteLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function qualified(schema, name) {
  return quoteIdent(schema) + '.' + quoteIdent(name);
}

function journal(event, details = {}) {
  assert.match(event, /^[a-z0-9-]+$/);
  const record = {
    schemaVersion: 1,
    attemptId: attemptId,
    atUtc: new Date().toISOString(),
    event: event,
    ...details,
  };
  const allowedKeys = new Set([
    'schemaVersion', 'attemptId', 'atUtc', 'event', 'status', 'gateCode',
    'count', 'rolesLoginDenied', 'sequenceStable', 'sourceRestoreMatch',
    'archiveSha256', 'testOnlyCleanup',
  ]);
  assert.deepEqual(Object.keys(record).filter((key) => !allowedKeys.has(key)), [],
    'journal contains an unapproved field');
  const line = JSON.stringify(record) + '\n';
  assert.doesNotMatch(line, /password|connectionstring|databaseurl|student/i,
    'journal must not contain credentials, connection strings, or real data labels');
  fs.writeSync(journalDescriptor, line, null, 'utf8');
  journalEvents.push(event);
}

function safeSqlState(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9]+$/.test(error.code) ? error.code : 'NONE';
}

function serverAddressMismatchCode(address) {
  if (address === null) return 'IDENTITY_SERVER_ADDRESS_MISSING';
  if (address === '::1') return 'IDENTITY_SERVER_ADDRESS_IPV6_LOOPBACK';
  if (address === '::ffff:127.0.0.1') return 'IDENTITY_SERVER_ADDRESS_MAPPED_LOOPBACK';
  return isIP(address) ? 'IDENTITY_SERVER_ADDRESS_NON_LOOPBACK' : 'IDENTITY_SERVER_ADDRESS_INVALID';
}

function toolEnvironment() {
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: tempDirectory,
    TMPDIR: tempDirectory,
    TEMP: tempDirectory,
    TMP: tempDirectory,
    LC_ALL: 'C',
    PGCONNECT_TIMEOUT: '5',
  };
  for (const key of Object.keys(env)) {
    assert.equal(/^PG(?:HOST|HOSTADDR|PORT|DATABASE|USER|PASSWORD|SERVICE|SERVICEFILE|PASSFILE|OPTIONS|SSLMODE)$/i.test(key), false);
  }
  return env;
}

function runPgTool(program, args, stage) {
  markStage(stage);
  const result = spawnSync(program, args, {
    cwd: tempDirectory,
    env: toolEnvironment(),
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 2 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.error) {
    const code = result.error.code === 'ETIMEDOUT' ? 'TIMEOUT' :
      result.error.code === 'ENOENT' ? 'TOOL_NOT_FOUND' : 'PROCESS_ERROR';
    throw Object.assign(new Error('PG_TOOL_FAILED'), { safeCode: code });
  }
  if (result.status !== 0) {
    throw Object.assign(new Error('PG_TOOL_FAILED'), { safeCode: 'EXIT_' + String(result.status) });
  }
  return { stdout: result.stdout || '', stderr: result.stderr || '' };
}

async function verifyDisposableIdentity() {
  markStage('disposable-identity-query');
  const result = await admin.query(
    'SELECT current_database() AS database_name, current_user AS role_name, ' +
    '(current_setting(\'server_version_num\'))::integer / 10000 AS major, ' +
    'host(inet_server_addr()) AS server_address, inet_server_port() AS server_port, ' +
    'current_setting(\'data_directory\') AS data_directory, ' +
    'current_setting(\'max_prepared_transactions\')::integer AS max_prepared, ' +
    '(SELECT shobj_description(oid, \'pg_database\') FROM pg_catalog.pg_database WHERE datname = $1) AS comment',
    [WORKFLOW_SENTINEL_DATABASE],
  );
  if (result.rowCount !== 1) {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_ROW_COUNT_INVALID' });
  }
  const row = result.rows[0];
  if (row.database_name !== 'postgres') {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_DATABASE_MISMATCH' });
  }
  if (row.role_name !== 'postgres') {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_ROLE_MISMATCH' });
  }
  if (Number(row.major) !== 18) {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_POSTGRES_MAJOR_MISMATCH' });
  }
  if (row.server_address !== '127.0.0.1') {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), {
      safeCode: serverAddressMismatchCode(row.server_address),
    });
  }
  if (Number(row.server_port) !== 5432) {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_SERVER_PORT_MISMATCH' });
  }
  if (typeof row.data_directory !== 'string' || !/^\/var\/lib\/postgresql\/18\/docker\/?$/.test(row.data_directory)) {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_DATA_DIRECTORY_MISMATCH' });
  }
  if (!(Number(row.max_prepared) >= 1)) {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_PREPARED_TRANSACTIONS_CONFIG_MISMATCH' });
  }
  if (row.comment !== 'tq-disposable-ci:' + process.env.TQ_DISPOSABLE_DB_SENTINEL) {
    throw Object.assign(new Error('DISPOSABLE_IDENTITY_CHECK_FAILED'), { safeCode: 'IDENTITY_WORKFLOW_SENTINEL_MISMATCH' });
  }
  return row;
}

async function createSyntheticFixture() {
  const suffix = crypto.randomBytes(6).toString('hex');
  databaseName = 'tq_wfreeze_' + suffix;
  restoreDatabaseName = 'tq_wrestore_' + suffix;
  schemaName = 'tq_wfs_' + suffix;
  sequenceName = 'progress_seq';
  tableName = 'progress';
  roleNames = {
    group: 'tq_wfg_' + suffix,
    writerA: 'tq_wfa_' + suffix,
    writerB: 'tq_wfb_' + suffix,
    unexpectedWriter: 'tq_wfu_' + suffix,
    privilegedProbe: 'tq_wfp_' + suffix,
    backupReader: 'tq_wfr_' + suffix,
  };
  preparedGid = 'tq_wfreeze_' + suffix;

  markStage('create-synthetic-database');
  await admin.query('CREATE DATABASE ' + quoteIdent(databaseName));
  databaseCreated = true;
  await admin.query('COMMENT ON DATABASE ' + quoteIdent(databaseName) + ' IS ' +
    quoteLiteral('tq-writer-freeze-synthetic:' + process.env.TQ_DISPOSABLE_DB_SENTINEL));
  await admin.query('CREATE DATABASE ' + quoteIdent(restoreDatabaseName));
  restoreDatabaseCreated = true;
  await admin.query('REVOKE CONNECT ON DATABASE ' + quoteIdent(databaseName) + ' FROM PUBLIC');

  const allRoles = Object.values(roleNames);
  markStage('create-synthetic-roles');
  await admin.query('CREATE ROLE ' + quoteIdent(roleNames.group) + ' NOLOGIN');
  createdRoles.push(roleNames.group);
  await admin.query('CREATE ROLE ' + quoteIdent(roleNames.writerA) + ' LOGIN NOINHERIT');
  createdRoles.push(roleNames.writerA);
  await admin.query('CREATE ROLE ' + quoteIdent(roleNames.writerB) + ' LOGIN');
  createdRoles.push(roleNames.writerB);
  await admin.query('CREATE ROLE ' + quoteIdent(roleNames.unexpectedWriter) + ' LOGIN');
  createdRoles.push(roleNames.unexpectedWriter);
  await admin.query('CREATE ROLE ' + quoteIdent(roleNames.privilegedProbe) + ' LOGIN SUPERUSER');
  createdRoles.push(roleNames.privilegedProbe);
  await admin.query('CREATE ROLE ' + quoteIdent(roleNames.backupReader) + ' LOGIN');
  createdRoles.push(roleNames.backupReader);
  await admin.query('GRANT CONNECT ON DATABASE ' + quoteIdent(databaseName) + ' TO ' +
    allRoles.map(quoteIdent).join(', '));

  const dbAdmin = newClient(databaseName, 'postgres');
  await connect(dbAdmin);
  try {
    await dbAdmin.query('SET lock_timeout = \'3s\'');
    await dbAdmin.query('CREATE SCHEMA ' + quoteIdent(schemaName) + ' AUTHORIZATION postgres');
    await dbAdmin.query('CREATE SEQUENCE ' + qualified(schemaName, sequenceName) + ' START WITH 1000 CACHE 5');
    await dbAdmin.query(
      'CREATE TABLE ' + qualified(schemaName, tableName) + ' (' +
      'id bigint PRIMARY KEY DEFAULT nextval(' + quoteLiteral(qualified(schemaName, sequenceName)) + '::regclass), ' +
      'value bigint NOT NULL)',
    );
    await dbAdmin.query('INSERT INTO ' + qualified(schemaName, tableName) + ' (id, value) VALUES (1, 0), (2, 0), (3, 0)');
    await dbAdmin.query('GRANT USAGE ON SCHEMA ' + quoteIdent(schemaName) + ' TO ' +
      [roleNames.group, roleNames.writerB, roleNames.unexpectedWriter, roleNames.backupReader].map(quoteIdent).join(', '));
    await dbAdmin.query('GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ' +
      qualified(schemaName, tableName) + ' TO ' + quoteIdent(roleNames.group) + ', ' +
      quoteIdent(roleNames.writerB) + ', ' + quoteIdent(roleNames.unexpectedWriter));
    await dbAdmin.query('GRANT USAGE, SELECT, UPDATE ON SEQUENCE ' +
      qualified(schemaName, sequenceName) + ' TO ' + quoteIdent(roleNames.group) + ', ' +
      quoteIdent(roleNames.writerB) + ', ' + quoteIdent(roleNames.unexpectedWriter));
    await dbAdmin.query('GRANT SELECT ON ' + qualified(schemaName, tableName) + ', ' +
      qualified(schemaName, sequenceName) + ' TO ' + quoteIdent(roleNames.backupReader));
    await dbAdmin.query('GRANT ' + quoteIdent(roleNames.group) + ' TO ' + quoteIdent(roleNames.writerA) +
      ' WITH INHERIT FALSE, SET TRUE');
    await dbAdmin.query('GRANT ' + quoteIdent(roleNames.group) + ' TO ' + quoteIdent(roleNames.unexpectedWriter) +
      ' WITH INHERIT TRUE, SET TRUE');
  } finally {
    await dbAdmin.end();
    liveClients.delete(dbAdmin);
  }
}

async function inventoryPotentialWriters(client) {
  const tableRef = qualified(schemaName, tableName);
  const sequenceRef = qualified(schemaName, sequenceName);
  const group = await client.query('SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1', [roleNames.group]);
  assert.equal(group.rowCount, 1);
  const result = await client.query(
    'SELECT r.rolname, r.rolsuper, r.rolcreaterole, r.rolreplication, r.rolbypassrls, ' +
    'pg_catalog.pg_has_role(r.oid, $1::oid, \'MEMBER\') AS group_member, ' +
    'pg_catalog.pg_has_role(r.oid, $1::oid, \'USAGE\') AS group_usage, ' +
    'pg_catalog.pg_has_role(r.oid, $1::oid, \'SET\') AS group_set, ' +
    'pg_catalog.has_table_privilege(r.oid, $2::regclass, \'INSERT\') AS can_insert, ' +
    'pg_catalog.has_table_privilege(r.oid, $2::regclass, \'UPDATE\') AS can_update, ' +
    'pg_catalog.has_table_privilege(r.oid, $2::regclass, \'DELETE\') AS can_delete, ' +
    'pg_catalog.has_sequence_privilege(r.oid, $3::regclass, \'USAGE\') AS can_nextval, ' +
    'pg_catalog.has_sequence_privilege(r.oid, $3::regclass, \'UPDATE\') AS can_setval ' +
    'FROM pg_catalog.pg_roles AS r WHERE r.rolcanlogin AND r.rolname <> current_user ORDER BY r.rolname',
    [group.rows[0].oid, tableRef, sequenceRef],
  );
  const expectedWriters = new Set([roleNames.writerA, roleNames.writerB]);
  const suspicious = result.rows.filter((row) => {
    const privileged = row.rolsuper || row.rolcreaterole || row.rolreplication || row.rolbypassrls;
    const writeSurface = row.group_member || row.group_usage || row.group_set ||
      row.can_insert || row.can_update || row.can_delete || row.can_nextval || row.can_setval;
    return (privileged || writeSurface) && !expectedWriters.has(row.rolname);
  }).map((row) => row.rolname);

  const publicResult = await client.query(
    'SELECT ' +
    'EXISTS (SELECT 1 FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault(\'r\', c.relowner))) a ' +
    'WHERE c.oid = $1::regclass AND a.grantee = 0 AND a.privilege_type IN (\'INSERT\', \'UPDATE\', \'DELETE\', \'TRUNCATE\')) AS public_table_write, ' +
    'EXISTS (SELECT 1 FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault(\'S\', c.relowner))) a ' +
    'WHERE c.oid = $2::regclass AND a.grantee = 0 AND a.privilege_type IN (\'USAGE\', \'UPDATE\')) AS public_sequence_write',
    [tableRef, sequenceRef],
  );
  return {
    suspicious,
    publicWrite: publicResult.rows[0].public_table_write || publicResult.rows[0].public_sequence_write,
  };
}

async function getDatabaseSessions(client) {
  const result = await client.query(
    'SELECT pid, usename, application_name, backend_type FROM pg_catalog.pg_stat_activity ' +
    'WHERE datname = $1 ORDER BY pid',
    [databaseName],
  );
  return result.rows;
}

async function getUnapprovedDatabaseSessions(client, explicitlyAllowedPids = [databaseControllerPid]) {
  const allowed = explicitlyAllowedPids.filter((pid) => Number.isInteger(pid) && pid > 0);
  const sessions = await getDatabaseSessions(client);
  return sessions.filter((row) => !allowed.includes(Number(row.pid)));
}

async function getPreparedTransactions(client) {
  const result = await client.query(
    'SELECT gid FROM pg_catalog.pg_prepared_xacts WHERE database = $1 ORDER BY gid',
    [databaseName],
  );
  return result.rows.map((row) => row.gid);
}

function evaluateFreezeGate(state) {
  if (state.unrepresentedWriters.length) return 'UNREPRESENTED_WRITER_LOGIN';
  if (state.publicWrite) return 'PUBLIC_WRITE_GRANT';
  if (state.otherDatabaseSessions.length) return 'UNAPPROVED_DATABASE_SESSIONS';
  if (state.preparedTransactions.length) return 'PREPARED_TRANSACTIONS_REMAIN';
  return 'READY_FOR_BACKUP_READER';
}

function noLoginProbeFailureCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'ERR_ASSERTION') return 'NOLOGIN_ROLE_AUTHENTICATED';
  if (/^[0-9A-Z]{5}$/.test(code)) return 'NOLOGIN_DENIAL_SQLSTATE_' + code;
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/.test(code)) {
    return 'NOLOGIN_PROBE_' + code;
  }
  return 'NOLOGIN_PROBE_INTERNAL_ERROR';
}

async function assertLoginDenied(roleName, label) {
  let client;
  markStage('verify-login-denial-' + label + '-client');
  try {
    client = newClient(databaseName, roleName, 'tq-writer-fence-denial-probe');
  } catch {
    throw Object.assign(new Error('NOLOGIN_PROBE_CLIENT_SETUP_FAILED'), {
      safeCode: 'NOLOGIN_PROBE_CLIENT_SETUP_FAILED',
    });
  }

  markStage('verify-login-denial-' + label + '-connect');
  try {
    await connect(client);
  } catch (error) {
    liveClients.delete(client);
    if (error?.code === '28000') return;
    throw Object.assign(new Error('NOLOGIN_DENIAL_NOT_AUTHORIZATION_REJECTION'), {
      safeCode: noLoginProbeFailureCode(error),
    });
  }

  markStage('verify-login-denial-' + label + '-close');
  try {
    await client.end();
  } catch {
    liveClients.delete(client);
    throw Object.assign(new Error('NOLOGIN_PROBE_CLOSE_FAILED'), {
      safeCode: 'NOLOGIN_PROBE_CLOSE_FAILED',
    });
  }
  liveClients.delete(client);
  throw Object.assign(new Error('NOLOGIN_ROLE_AUTHENTICATED'), {
    safeCode: 'NOLOGIN_ROLE_AUTHENTICATED',
  });
}

async function waitForNoWriterSessions(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const sessions = await getUnapprovedDatabaseSessions(admin);
    if (sessions.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(await getUnapprovedDatabaseSessions(admin), [],
    'every unapproved database client session must drain before backup-reader admission');
}

async function readSequenceState(client, database) {
  const result = await client.query(
    'SELECT last_value, is_called FROM ' + qualified(schemaName, sequenceName),
  );
  assert.equal(result.rowCount, 1);
  return { lastValue: String(result.rows[0].last_value), isCalled: result.rows[0].is_called };
}

async function readFixtureRows(client, database) {
  const result = await client.query(
    'SELECT id::text AS id, value::text AS value FROM ' +
      qualified(schemaName, tableName) + ' ORDER BY id',
  );
  return result.rows;
}

async function verifyBackupReader(controllerClient) {
  markStage('backup-reader-admission');
  const role = await admin.query(
    'SELECT rolcanlogin, rolsuper, rolcreaterole, rolreplication, rolbypassrls ' +
    'FROM pg_catalog.pg_roles WHERE rolname = $1',
    [roleNames.backupReader],
  );
  assert.equal(role.rowCount, 1);
  assert.equal(role.rows[0].rolcanlogin, true);
  assert.equal(role.rows[0].rolsuper, false);
  assert.equal(role.rows[0].rolcreaterole, false);
  assert.equal(role.rows[0].rolreplication, false);
  assert.equal(role.rows[0].rolbypassrls, false);
  const membership = await admin.query(
    'SELECT count(*)::integer AS count FROM pg_catalog.pg_auth_members m ' +
    'JOIN pg_catalog.pg_roles r ON r.oid = m.member ' +
    'WHERE r.rolname = $1',
    [roleNames.backupReader],
  );
  assert.equal(Number(membership.rows[0].count), 0);
  markStage('verify-backup-reader-target-object-privileges');
  const privileges = await controllerClient.query(
    'SELECT pg_catalog.has_table_privilege($1, $2::regclass, \'SELECT\') AS can_select, ' +
    'pg_catalog.has_table_privilege($1, $2::regclass, \'INSERT\') AS can_insert, ' +
    'pg_catalog.has_table_privilege($1, $2::regclass, \'UPDATE\') AS can_update, ' +
    'pg_catalog.has_table_privilege($1, $2::regclass, \'DELETE\') AS can_delete, ' +
    'pg_catalog.has_sequence_privilege($1, $3::regclass, \'SELECT\') AS can_read_sequence, ' +
    'pg_catalog.has_sequence_privilege($1, $3::regclass, \'USAGE\') AS can_nextval, ' +
    'pg_catalog.has_sequence_privilege($1, $3::regclass, \'UPDATE\') AS can_setval',
    [roleNames.backupReader, qualified(schemaName, tableName), qualified(schemaName, sequenceName)],
  );
  assert.deepEqual(privileges.rows[0], {
    can_select: true,
    can_insert: false,
    can_update: false,
    can_delete: false,
    can_read_sequence: true,
    can_nextval: false,
    can_setval: false,
  }, 'backup reader must have SELECT-only object grants');

  const backupClient = newClient(databaseName, roleNames.backupReader, 'tq-synthetic-backup-reader');
  await connect(backupClient);
  liveClients.add(backupClient);
  try {
    const controllerIdentity = await controllerClient.query('SELECT pg_backend_pid() AS pid, current_user AS role_name');
    const backupIdentity = await backupClient.query('SELECT pg_backend_pid() AS pid, current_user AS role_name');
    assert.equal(Number(controllerIdentity.rows[0].pid), databaseControllerPid,
      'the admitted controller session must match the previously pinned controller PID');
    assert.equal(controllerIdentity.rows[0].role_name, 'postgres');
    assert.equal(backupIdentity.rows[0].role_name, roleNames.backupReader);
    const observedSessions = await getDatabaseSessions(controllerClient);
    assert.equal(observedSessions.length, 2,
      'only the known controller and explicit backup-reader session may be admitted');
    const expectedSessions = [
      {
        pid: Number(controllerIdentity.rows[0].pid),
        usename: controllerIdentity.rows[0].role_name,
        application_name: 'tq-writer-freeze-controller-db',
        backend_type: 'client backend',
      },
      {
        pid: Number(backupIdentity.rows[0].pid),
        usename: backupIdentity.rows[0].role_name,
        application_name: 'tq-synthetic-backup-reader',
        backend_type: 'client backend',
      },
    ].sort((a, b) => a.pid - b.pid);
    assert.deepEqual(observedSessions, expectedSessions,
      'all database sessions must match the explicit controller and backup-reader allowlist');
    await backupClient.query('BEGIN READ ONLY');
    const identity = await backupClient.query(
      'SELECT current_user AS role_name, current_database() AS database_name, ' +
      'current_setting(\'transaction_read_only\') AS is_read_only',
    );
    assert.equal(identity.rows[0].role_name, roleNames.backupReader);
    assert.equal(identity.rows[0].database_name, databaseName);
    assert.equal(identity.rows[0].is_read_only, 'on');
    await backupClient.query('SELECT id FROM ' + qualified(schemaName, tableName) + ' ORDER BY id');
    await assert.rejects(
      backupClient.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 1 WHERE id = 1'),
      (error) => error.code === '25006',
      'read-only backup transaction must reject writes',
    );
    await backupClient.query('ROLLBACK');
  } finally {
    try { await backupClient.end(); } catch {}
    liveClients.delete(backupClient);
  }
  assert.deepEqual(await getUnapprovedDatabaseSessions(controllerClient), [],
    'backup-reader verification must leave no unapproved database client session');
  journal('backup-reader-admitted', { status: 'read-only-only' });
}

async function runDumpAndRestore(expectedSequence, sourceClient) {
  const pgDumpVersion = runPgTool('pg_dump', ['--version'], 'pg-dump-version').stdout.trim();
  assert.match(pgDumpVersion, /^pg_dump \(PostgreSQL\) 18\./);
  const before = await readSequenceState(sourceClient, databaseName);
  assert.deepEqual(before, expectedSequence, 'sequence state must match the frozen pre-dump state');

  runPgTool('pg_dump', [
    '--no-password', '--format=custom', '--no-owner', '--no-acl',
    '--serializable-deferrable', '--host=127.0.0.1', '--port=5432',
    '--username=' + roleNames.backupReader, '--dbname=' + databaseName,
    '--file=' + archivePath,
  ], 'pg-dump');
  const archiveStat = fs.lstatSync(archivePath);
  assert.ok(archiveStat.isFile() && !archiveStat.isSymbolicLink() && archiveStat.size > 0,
    'pg_dump must create one nonempty regular custom archive');
  const archiveSha256 = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  const listing = runPgTool('pg_restore', ['--list', archivePath], 'pg-restore-list').stdout;
  const tocEntries = listing.split(/\r?\n/)
    .filter((line) => /^\d+;\s/.test(line))
    .map((line) => line.trim().split(/\s+/));
  assert.ok(tocEntries.some((fields) => fields[3] === 'SCHEMA' && fields[4] === '-' && fields[5] === schemaName),
    'archive must include the synthetic schema TOC entry');
  assert.ok(tocEntries.some((fields) => fields[3] === 'TABLE' && fields[4] === schemaName && fields[5] === tableName),
    'archive must include the synthetic table TOC entry');
  assert.ok(tocEntries.some((fields) => fields[3] === 'SEQUENCE' && fields[4] === schemaName && fields[5] === sequenceName),
    'archive must include the synthetic sequence TOC entry');
  journal('pg-dump-complete', { status: 'PASS', archiveSha256: archiveSha256 });

  const after = await readSequenceState(sourceClient, databaseName);
  assert.deepEqual(after, before, 'sequence state must remain unchanged while writers are fenced and pg_dump runs');
  runPgTool('pg_restore', [
    '--no-password', '--exit-on-error', '--single-transaction', '--no-owner', '--no-acl',
    '--host=127.0.0.1', '--port=5432', '--username=postgres',
    '--dbname=' + restoreDatabaseName, archivePath,
  ], 'pg-restore');
  journal('pg-restore-complete', { status: 'PASS' });

  const restored = newClient(restoreDatabaseName, 'postgres', 'tq-synthetic-restore-check');
  await connect(restored);
  try {
    const sourceRows = await readFixtureRows(sourceClient, databaseName);
    const restoredRows = await readFixtureRows(restored, restoreDatabaseName);
    assert.deepEqual(restoredRows, sourceRows, 'restored synthetic rows must match the frozen source snapshot');
    const restoredSequence = await readSequenceState(restored, restoreDatabaseName);
    assert.deepEqual(restoredSequence, before, 'restored sequence value and is_called state must match the source');
    const nextValue = await restored.query(
      'SELECT nextval(' + quoteLiteral(qualified(schemaName, sequenceName)) + '::regclass)::text AS value',
    );
    assert.equal(String(nextValue.rows[0].value), String(Number(before.lastValue) + 1),
      'restored sequence must continue above the archived cached allocation');
    const postRestoreRows = await readFixtureRows(restored, restoreDatabaseName);
    assert.deepEqual(postRestoreRows, sourceRows, 'sequence continuation probe must not change restored table rows');
    journal('restore-content-and-sequence-verified', {
      status: 'PASS', sequenceStable: true, sourceRestoreMatch: true,
    });
  } finally {
    await restored.end();
    liveClients.delete(restored);
  }

  const sourceRoleFence = await admin.query(
    'SELECT count(*)::integer AS count FROM pg_catalog.pg_roles ' +
    'WHERE rolname = ANY($1::text[]) AND rolcanlogin',
    [[roleNames.writerA, roleNames.writerB, roleNames.unexpectedWriter, roleNames.privilegedProbe]],
  );
  assert.equal(Number(sourceRoleFence.rows[0].count), 0, 'writer login fence must remain in force through restore verification');
  journal('writer-fence-held-through-restore', { status: 'PASS', rolesLoginDenied: true });
}

function journalValidationFailure(safeCode) {
  return Object.assign(new Error('JOURNAL_VALIDATION_FAILED'), { safeCode: safeCode });
}

function verifyJournal() {
  let lines;
  try {
    const content = fs.readFileSync(journalPath, 'utf8');
    lines = content.trimEnd().split('\n').map((line) => JSON.parse(line));
  } catch {
    throw journalValidationFailure('JOURNAL_JSON_OR_READ_INVALID');
  }
  if (lines.length < 10) throw journalValidationFailure('JOURNAL_EVENT_COUNT_INVALID');
  if (lines[0].event !== 'run-start' || lines[lines.length - 1].event !== 'cleanup-complete') {
    throw journalValidationFailure('JOURNAL_BOUNDARY_EVENT_INVALID');
  }
  for (const line of lines) {
    if (line.attemptId !== attemptId) throw journalValidationFailure('JOURNAL_ATTEMPT_BINDING_INVALID');
    if (typeof line.atUtc !== 'string' || !/^\d{4}-\d\d-\d\dT.*Z$/.test(line.atUtc)) {
      throw journalValidationFailure('JOURNAL_TIMESTAMP_INVALID');
    }
    if (/password|connectionstring|databaseurl|student/i.test(JSON.stringify(line))) {
      throw journalValidationFailure('JOURNAL_SANITIZATION_FAILED');
    }
  }
  const ordered = [
    'unrepresented-writer-detected',
    'login-fence-applied',
    'existing-sessions-observed',
    'writer-sessions-drained',
    'prepared-transaction-blocker-detected',
    'test-only-prepared-transaction-rollback',
    'backup-reader-admitted',
    'pg-dump-complete',
    'pg-restore-complete',
    'restore-content-and-sequence-verified',
    'writer-fence-held-through-restore',
    'cleanup-complete',
  ];
  let previous = -1;
  for (const event of ordered) {
    const index = lines.findIndex((line) => line.event === event);
    if (index <= previous) throw journalValidationFailure('JOURNAL_EVENT_ORDER_INVALID');
    previous = index;
  }
  return lines.length;
}

async function cleanupSyntheticResources() {
  markStage('synthetic-cleanup');
  let failures = 0;
  cleanupFailureCodes.length = 0;
  const recordCleanupFailure = (code) => {
    failures += 1;
    cleanupFailureCodes.push(code);
  };
  for (const client of [...liveClients]) {
    if (client === admin) continue;
    try { await client.end(); } catch { recordCleanupFailure('CLIENT_CLOSE_FAILED'); }
    liveClients.delete(client);
  }

  let syntheticDatabaseVerified = !databaseCreated;
  if (admin && databaseCreated) {
    markStage('cleanup-verify-synthetic-database-sentinel');
    try {
      const comment = await admin.query(
        'SELECT shobj_description(oid, \'pg_database\') AS comment FROM pg_catalog.pg_database WHERE datname = $1',
        [databaseName],
      );
      syntheticDatabaseVerified = comment.rowCount === 1 &&
        comment.rows[0].comment === 'tq-writer-freeze-synthetic:' + process.env.TQ_DISPOSABLE_DB_SENTINEL;
      if (!syntheticDatabaseVerified) recordCleanupFailure('DATABASE_SENTINEL_MISMATCH');
    } catch {
      recordCleanupFailure('DATABASE_SENTINEL_CHECK_FAILED');
    }

    if (syntheticDatabaseVerified) {
      let databaseCleanupSafe = true;
      markStage('cleanup-inspect-prepared-transactions');
      try {
        const prepared = await getPreparedTransactions(admin);
        if (preparedGid && prepared.includes(preparedGid)) {
          let cleanupClient = null;
          try {
            markStage('cleanup-rollback-prepared-transaction');
            cleanupClient = newClient(databaseName, 'postgres', 'tq-writer-freeze-cleanup');
            await connect(cleanupClient);
            await cleanupClient.query('ROLLBACK PREPARED ' + quoteLiteral(preparedGid));
          } catch (error) {
            databaseCleanupSafe = false;
            const state = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
              ? '_SQLSTATE_' + error.code
              : '';
            recordCleanupFailure('PREPARED_TRANSACTION_ROLLBACK_FAILED' + state);
          } finally {
            if (cleanupClient) {
              try { await cleanupClient.end(); } catch { recordCleanupFailure('PREPARED_CLEANUP_CLIENT_CLOSE_FAILED'); }
              liveClients.delete(cleanupClient);
            }
          }
          if (databaseCleanupSafe) {
            const remainingPrepared = await getPreparedTransactions(admin);
            if (remainingPrepared.includes(preparedGid)) {
              databaseCleanupSafe = false;
              recordCleanupFailure('PREPARED_TRANSACTION_REMAINS');
            }
          }
        }
      } catch (error) {
        databaseCleanupSafe = false;
        const state = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
          ? '_SQLSTATE_' + error.code
          : '';
        recordCleanupFailure('PREPARED_TRANSACTION_INSPECTION_FAILED' + state);
      }

      if (databaseCleanupSafe) {
        markStage('cleanup-drain-synthetic-database-sessions');
        try {
          const sessions = await admin.query(
            'SELECT pid FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [databaseName],
          );
          for (const row of sessions.rows) {
            const stopped = await admin.query('SELECT pg_catalog.pg_terminate_backend($1) AS stopped', [Number(row.pid)]);
            if (stopped.rows[0].stopped !== true) databaseCleanupSafe = false;
          }
          if (!databaseCleanupSafe) recordCleanupFailure('DATABASE_SESSION_TERMINATION_FAILED');
          const remaining = await admin.query(
            'SELECT count(*)::integer AS count FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [databaseName],
          );
          if (Number(remaining.rows[0].count) !== 0) {
            databaseCleanupSafe = false;
            recordCleanupFailure('DATABASE_SESSIONS_REMAIN');
          }
        } catch {
          databaseCleanupSafe = false;
          recordCleanupFailure('SYNTHETIC_DATABASE_SESSION_DRAIN_FAILED');
        }
      }

      if (databaseCleanupSafe) {
        markStage('cleanup-drop-synthetic-database');
        try {
          await admin.query('DROP DATABASE ' + quoteIdent(databaseName));
          databaseCreated = false;
        } catch (error) {
          const state = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
            ? '_SQLSTATE_' + error.code
            : '';
          recordCleanupFailure('SYNTHETIC_DATABASE_DROP_FAILED' + state);
        }
      }
    }
  }

  if (admin && restoreDatabaseCreated) {
    try {
      const connections = await admin.query(
        'SELECT count(*)::integer AS count FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [restoreDatabaseName],
      );
      if (Number(connections.rows[0].count) !== 0) recordCleanupFailure('RESTORE_DATABASE_SESSIONS_REMAIN');
      else {
        await admin.query('DROP DATABASE ' + quoteIdent(restoreDatabaseName));
        restoreDatabaseCreated = false;
      }
    } catch {
      recordCleanupFailure('RESTORE_DATABASE_CLEANUP_FAILED');
    }
  }

  if (admin && syntheticDatabaseVerified && !databaseCreated && roleNames) {
    markStage('cleanup-revoke-synthetic-role-memberships');
    const memberships = [
      [roleNames.group, roleNames.writerA],
      [roleNames.group, roleNames.unexpectedWriter],
    ].filter(([group, member]) => createdRoles.includes(group) && createdRoles.includes(member));
    for (const [group, member] of memberships) {
      try { await admin.query('REVOKE ' + quoteIdent(group) + ' FROM ' + quoteIdent(member)); }
      catch { recordCleanupFailure('SYNTHETIC_ROLE_MEMBERSHIP_REVOKE_FAILED'); }
    }
  }

  if (admin && syntheticDatabaseVerified && !databaseCreated) {
    for (const roleName of [...createdRoles].reverse()) {
      try { await admin.query('DROP ROLE IF EXISTS ' + quoteIdent(roleName)); }
      catch (error) {
        const code = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
          ? error.code
          : '';
        recordCleanupFailure(code === '2BP01'
          ? 'SYNTHETIC_ROLE_DROP_DEPENDENCY_REMAINS'
          : 'SYNTHETIC_ROLE_DROP_FAILED');
      }
    }
    try {
      const leftoverRoles = await admin.query(
        'SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])',
        [createdRoles],
      );
      if (leftoverRoles.rowCount !== 0) recordCleanupFailure('SYNTHETIC_ROLES_REMAIN');
    } catch {
      recordCleanupFailure('SYNTHETIC_ROLE_CATALOG_CHECK_FAILED');
    }
  }

  cleanupPassed = failures === 0 && !databaseCreated && !restoreDatabaseCreated;
  return failures;
}

const attemptId = crypto.randomBytes(16).toString('hex');

async function main() {
  assertCiTarget();
  const tmpRoot = fs.realpathSync(os.tmpdir());
  assert.equal(tmpRoot, '/tmp', 'isolated CI Node container must use its private tmpfs');
  tempDirectory = fs.mkdtempSync(path.join(tmpRoot, 'tq-writer-freeze-'));
  assert.equal(fs.lstatSync(tempDirectory).isSymbolicLink(), false);
  journalPath = path.join(tempDirectory, 'execution-journal.jsonl');
  archivePath = path.join(tempDirectory, 'synthetic-backup.dump');
  journalDescriptor = fs.openSync(journalPath, 'wx', 0o600);
  const journalMode = fs.statSync(journalPath).mode & 0o777;
  assert.equal(journalMode, 0o600, 'synthetic journal must be owner-only');
  journal('run-start', { status: 'started' });

  markStage('disposable-identity-connect');
  admin = newClient('postgres', 'postgres', 'tq-writer-freeze-controller');
  await connect(admin);
  await admin.query('SET statement_timeout = \'10s\'');
  const identity = await verifyDisposableIdentity();
  journal('disposable-identity-verified', { status: 'PASS' });
  const limit = await admin.query('SHOW max_prepared_transactions');
  assert.ok(Number(limit.rows[0].max_prepared_transactions) >= 1);

  await createSyntheticFixture();
  journal('synthetic-fixture-created', { status: 'PASS' });

  const databaseClient = newClient(databaseName, 'postgres', 'tq-writer-freeze-controller-db');
  await connect(databaseClient);
  liveClients.add(databaseClient);
  try {
    const dbIdentity = await databaseClient.query(
      'SELECT pg_backend_pid() AS pid, current_database() AS database_name, current_user AS role_name, ' +
      'current_setting(\'application_name\') AS application_name, ' +
      '(SELECT shobj_description(oid, \'pg_database\') FROM pg_catalog.pg_database WHERE datname = current_database()) AS comment',
    );
    databaseControllerPid = Number(dbIdentity.rows[0].pid);
    assert.ok(Number.isInteger(databaseControllerPid) && databaseControllerPid > 0);
    assert.equal(dbIdentity.rows[0].database_name, databaseName);
    assert.equal(dbIdentity.rows[0].role_name, 'postgres');
    assert.equal(dbIdentity.rows[0].application_name, 'tq-writer-freeze-controller-db');
    assert.equal(dbIdentity.rows[0].comment, 'tq-writer-freeze-synthetic:' + process.env.TQ_DISPOSABLE_DB_SENTINEL);

    const writerA = newClient(databaseName, roleNames.writerA, 'tq-synthetic-writer-a');
    const writerB = newClient(databaseName, roleNames.writerB, 'tq-synthetic-writer-b');
    const unexpectedWriter = newClient(databaseName, roleNames.unexpectedWriter, 'tq-synthetic-unrepresented-writer');
    const privilegedProbe = newClient(databaseName, roleNames.privilegedProbe, 'tq-synthetic-superuser-probe');
    await Promise.all([connect(writerA), connect(writerB), connect(unexpectedWriter), connect(privilegedProbe)]);

    markStage('synthetic-existing-writer-state');
    const writerAPid = Number((await writerA.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const writerBPid = Number((await writerB.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const unexpectedPid = Number((await unexpectedWriter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const privilegedPid = Number((await privilegedProbe.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);

    await writerA.query('SET ROLE ' + quoteIdent(roleNames.group));
    const writerAEffectiveRole = await writerA.query('SELECT current_user AS role_name');
    assert.equal(writerAEffectiveRole.rows[0].role_name, roleNames.group,
      'NOINHERIT writer must explicitly SET ROLE before using the writer grants');
    await writerA.query('BEGIN');
    await writerA.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 1 WHERE id = 1');
    const firstCachedValue = await writerB.query(
      'SELECT nextval(' + quoteLiteral(qualified(schemaName, sequenceName)) + '::regclass)::text AS value',
    );
    assert.equal(String(firstCachedValue.rows[0].value), '1000');
    const cachedState = await readSequenceState(databaseClient, databaseName);
    assert.deepEqual(cachedState, { lastValue: '1004', isCalled: true });
    await writerB.query('BEGIN');
    await writerB.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 100 WHERE id = 2');
    await writerB.query('PREPARE TRANSACTION ' + quoteLiteral(preparedGid));

    await unexpectedWriter.query('SET ROLE ' + quoteIdent(roleNames.group));
    await unexpectedWriter.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 1 WHERE id = 3');

    const censusBefore = await inventoryPotentialWriters(databaseClient);
    assert.ok(censusBefore.suspicious.includes(roleNames.unexpectedWriter),
      'an unlisted login inheriting or setting a writer role must be detected');
    assert.ok(censusBefore.suspicious.includes(roleNames.privilegedProbe),
      'a separate superuser login must be detected');
    await databaseClient.query('GRANT INSERT ON ' + qualified(schemaName, tableName) + ' TO PUBLIC');
    const censusWithPublic = await inventoryPotentialWriters(databaseClient);
    assert.equal(censusWithPublic.publicWrite, true, 'PUBLIC write grants must block the fence');
    await databaseClient.query('REVOKE INSERT ON ' + qualified(schemaName, tableName) + ' FROM PUBLIC');
    journal('unrepresented-writer-detected', { status: 'FAIL_CLOSED', count: censusBefore.suspicious.length });

    const initialGate = evaluateFreezeGate({
      unrepresentedWriters: censusBefore.suspicious,
      publicWrite: censusWithPublic.publicWrite,
      otherDatabaseSessions: await getUnapprovedDatabaseSessions(databaseClient),
      preparedTransactions: await getPreparedTransactions(databaseClient),
    });
    assert.equal(initialGate, 'UNREPRESENTED_WRITER_LOGIN');

    const fencedRoles = [
      { name: roleNames.writerA, label: 'writer-a' },
      { name: roleNames.writerB, label: 'writer-b' },
      { name: roleNames.unexpectedWriter, label: 'unrepresented-writer' },
      { name: roleNames.privilegedProbe, label: 'privileged-probe' },
    ];
    for (const item of fencedRoles) {
      markStage('apply-login-fence-' + item.label);
      await admin.query('ALTER ROLE ' + quoteIdent(item.name) + ' NOLOGIN');
    }
    journal('login-fence-applied', { status: 'PASS' });
    for (const item of fencedRoles) {
      markStage('verify-login-denial-' + item.label);
      await assertLoginDenied(item.name, item.label);
    }
    markStage('journal-login-denial-results');
    journal('new-writer-logins-denied', { status: 'PASS', rolesLoginDenied: true });

    markStage('inspect-known-writer-sessions-after-nologin');
    const stillLive = await getUnapprovedDatabaseSessions(databaseClient);
    const expectedLiveSessions = [
      { pid: writerAPid, usename: roleNames.writerA, application_name: 'tq-synthetic-writer-a', backend_type: 'client backend' },
      { pid: writerBPid, usename: roleNames.writerB, application_name: 'tq-synthetic-writer-b', backend_type: 'client backend' },
      { pid: unexpectedPid, usename: roleNames.unexpectedWriter, application_name: 'tq-synthetic-unrepresented-writer', backend_type: 'client backend' },
      { pid: privilegedPid, usename: roleNames.privilegedProbe, application_name: 'tq-synthetic-superuser-probe', backend_type: 'client backend' },
    ].sort((a, b) => a.pid - b.pid);
    const observedLiveSessions = stillLive.map((row) => ({
      pid: Number(row.pid),
      usename: row.usename,
      application_name: row.application_name,
      backend_type: row.backend_type,
    }));
    markStage('assert-known-writer-sessions-after-nologin');
    assert.deepEqual(observedLiveSessions, expectedLiveSessions,
      'NOLOGIN must preserve exactly the four known sessions and reject any extra database session');
    markStage('verify-existing-noinherit-writer-transaction');
    await writerA.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 1 WHERE id = 1');
    await writerA.query('COMMIT');
    markStage('verify-existing-unrepresented-writer-transaction');
    await unexpectedWriter.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 1 WHERE id = 3');
    markStage('verify-existing-superuser-writer-transaction');
    await privilegedProbe.query('UPDATE ' + qualified(schemaName, tableName) + ' SET value = value + 10 WHERE id = 1');
    markStage('verify-cached-sequence-after-nologin');
    const cachedAfterFence = await writerB.query(
      'SELECT nextval(' + quoteLiteral(qualified(schemaName, sequenceName)) + '::regclass)::text AS value',
    );
    assert.equal(String(cachedAfterFence.rows[0].value), '1001',
      'existing sessions may continue using cached values after NOLOGIN until drained');
    markStage('journal-existing-sessions-after-nologin');
    journal('existing-sessions-observed', { status: 'STILL_ACTIVE_AFTER_NOLOGIN', count: stillLive.length });

    markStage('evaluate-live-session-freeze-gate');
    const gateWithLiveSessions = evaluateFreezeGate({
      unrepresentedWriters: [],
      publicWrite: false,
      otherDatabaseSessions: stillLive,
      preparedTransactions: await getPreparedTransactions(databaseClient),
    });
    assert.equal(gateWithLiveSessions, 'UNAPPROVED_DATABASE_SESSIONS');

    markStage('terminate-synthetic-writer-sessions');
    const terminationTargets = [
      { pid: writerAPid, label: 'writer-a' },
      { pid: writerBPid, label: 'writer-b' },
      { pid: unexpectedPid, label: 'unrepresented-writer' },
      { pid: privilegedPid, label: 'privileged-probe' },
    ];
    for (const target of terminationTargets) {
      markStage('terminate-synthetic-session-' + target.label);
      let result;
      try {
        result = await admin.query('SELECT pg_catalog.pg_terminate_backend($1) AS stopped', [target.pid]);
      } catch (error) {
        const state = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
          ? '_' + error.code
          : '';
        throw Object.assign(new Error('SYNTHETIC_SESSION_TERMINATION_QUERY_FAILED'), {
          safeCode: 'SYNTHETIC_SESSION_TERMINATION_SQLSTATE' + state,
        });
      }
      if (result.rows[0].stopped !== true) {
        throw Object.assign(new Error('SYNTHETIC_SESSION_TERMINATION_NOT_ACCEPTED'), {
          safeCode: 'SYNTHETIC_SESSION_TERMINATION_NOT_ACCEPTED',
        });
      }
    }
    markStage('wait-for-synthetic-writer-session-drain');
    await waitForNoWriterSessions();
    markStage('close-terminated-synthetic-writer-clients');
    for (const client of [writerA, writerB, unexpectedWriter, privilegedProbe]) {
      try { await client.end(); } catch {}
      liveClients.delete(client);
    }
    markStage('verify-synthetic-writer-session-drain');
    const sessionsAfterDrain = await getUnapprovedDatabaseSessions(databaseClient);
    assert.deepEqual(sessionsAfterDrain, []);
    journal('writer-sessions-drained', { status: 'PASS', count: 0 });

    markStage('inspect-prepared-transaction-after-writer-drain');
    const prepared = await getPreparedTransactions(databaseClient);
    assert.deepEqual(prepared, [preparedGid],
      'prepared transaction must survive NOLOGIN and backend termination');
    markStage('assert-prepared-transaction-blocks-freeze');
    const gateWithPrepared = evaluateFreezeGate({
      unrepresentedWriters: [],
      publicWrite: false,
      otherDatabaseSessions: sessionsAfterDrain,
      preparedTransactions: prepared,
    });
    assert.equal(gateWithPrepared, 'PREPARED_TRANSACTIONS_REMAIN');
    journal('prepared-transaction-blocker-detected', { status: 'FAIL_CLOSED', count: prepared.length });

    // Test-fixture cleanup only. A production operator must stop and obtain an
    // explicit business decision instead of auto-committing/rolling back GIDs.
    markStage('rollback-synthetic-prepared-transaction-in-own-database');
    await databaseClient.query('ROLLBACK PREPARED ' + quoteLiteral(preparedGid));
    markStage('verify-synthetic-prepared-transaction-rollback');
    assert.deepEqual(await getPreparedTransactions(databaseClient), []);
    journal('test-only-prepared-transaction-rollback', { status: 'SYNTHETIC_CLEANUP_ONLY' });

    const censusAfter = await inventoryPotentialWriters(databaseClient);
    assert.deepEqual(censusAfter.suspicious, []);
    assert.equal(censusAfter.publicWrite, false);
    const rolesStillLogin = await databaseClient.query(
      'SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) AND rolcanlogin',
      [[roleNames.writerA, roleNames.writerB, roleNames.unexpectedWriter, roleNames.privilegedProbe]],
    );
    assert.deepEqual(rolesStillLogin.rows, []);
    const readyGate = evaluateFreezeGate({
      unrepresentedWriters: censusAfter.suspicious,
      publicWrite: censusAfter.publicWrite,
      otherDatabaseSessions: await getUnapprovedDatabaseSessions(databaseClient),
      preparedTransactions: await getPreparedTransactions(databaseClient),
    });
    assert.equal(readyGate, 'READY_FOR_BACKUP_READER');
    journal('writer-admission-gate-ready', { status: 'PASS' });

    const sequenceBeforeBackup = await readSequenceState(databaseClient, databaseName);
    assert.deepEqual(sequenceBeforeBackup, { lastValue: '1004', isCalled: true });
    const frozenRows = await readFixtureRows(databaseClient, databaseName);
    assert.deepEqual(frozenRows, [
      { id: '1', value: '12' },
      { id: '2', value: '0' },
      { id: '3', value: '2' },
    ], 'source fixture rows must reflect only committed writer sessions');

    await verifyBackupReader(databaseClient);
    await runDumpAndRestore(sequenceBeforeBackup, databaseClient);
  } finally {
    try { await databaseClient.end(); } catch {}
    liveClients.delete(databaseClient);
  }

  journal('synthetic-sequence-and-backup-restore-pass', { status: 'PASS' });
  if (identity.major !== 18) throw new Error('POSTGRES_MAJOR_MISMATCH');
}

async function run() {
  let safeFailureCode = '';
  let primaryFailureStage = '';
  let journalFailureCode = '';
  try {
    await main();
  } catch (error) {
    failed = true;
    primaryFailureStage = currentStage;
    safeFailureCode = error?.safeCode ||
      (error?.code === 'ERR_ASSERTION' ? 'ASSERTION_FAILED' :
        (typeof error?.code === 'string' && /^[A-Z0-9]+$/.test(error.code) ? error.code : 'ASSERTION_OR_PROCESS_ERROR'));
    try { journal('failure', { status: 'STOP', gateCode: currentStage + '-' + safeFailureCode.toLowerCase() }); } catch {}
  } finally {
    const cleanupFailures = await cleanupSyntheticResources();
    try { journal('cleanup-complete', { status: cleanupFailures === 0 ? 'PASS' : 'FAIL', count: cleanupFailures }); } catch { failed = true; }
    try {
      if (journalDescriptor !== null) {
        try {
          fs.fsyncSync(journalDescriptor);
        } catch {
          throw journalValidationFailure('JOURNAL_FLUSH_FAILED');
        }
        try {
          fs.closeSync(journalDescriptor);
        } catch {
          throw journalValidationFailure('JOURNAL_CLOSE_FAILED');
        }
        journalDescriptor = null;
      }
      const eventCount = verifyJournal();
      if (!cleanupPassed || cleanupFailures !== 0) failed = true;
      if (failed) {
        console.error('WRITER_FREEZE_PG18=FAIL');
        console.error('STAGE=' + (primaryFailureStage || currentStage));
        console.error('PRIMARY_FAILURE_CODE=' + (safeFailureCode || 'NONE'));
        console.error('JOURNAL_FAILURE_CODE=NONE');
        console.error('CLEANUP=' + (cleanupPassed ? 'PASS' : 'FAIL'));
        console.error('CLEANUP_FAILURE_CODES=' + (cleanupFailureCodes.join(',') || 'NONE'));
      } else {
        console.log('WRITER_FREEZE_PG18=PASS');
        console.log('POSTGRESQL_MAJOR=18');
        console.log('SCENARIOS=12');
        console.log('LOGIN_FENCE_EXISTING_SESSIONS_PREPARED_XACTS=PASS');
        console.log('SEQUENCE_STABILITY_BACKUP_ADMISSION_RESTORE=PASS');
        console.log('JOURNAL_EVENTS=' + eventCount);
        console.log('CLEANUP=PASS');
        console.log('PRODUCTION_CONNECTIONS=0');
      }
    } catch (error) {
      failed = true;
      journalFailureCode = error?.safeCode || 'JOURNAL_VALIDATION_FAILED';
      console.error('WRITER_FREEZE_PG18=FAIL');
      console.error('STAGE=' + (primaryFailureStage || currentStage));
      console.error('PRIMARY_FAILURE_CODE=' + (safeFailureCode || 'NONE'));
      console.error('JOURNAL_FAILURE_CODE=' + journalFailureCode);
      console.error('CLEANUP=' + (cleanupPassed ? 'PASS' : 'FAIL'));
      console.error('CLEANUP_FAILURE_CODES=' + (cleanupFailureCodes.join(',') || 'NONE'));
    } finally {
      if (admin) {
        try { await admin.end(); } catch {}
        liveClients.delete(admin);
      }
      if (tempDirectory && fs.existsSync(tempDirectory)) {
        const resolvedTemp = fs.realpathSync(tempDirectory);
        assert.equal(path.dirname(resolvedTemp), '/tmp');
        assert.match(path.basename(resolvedTemp), /^tq-writer-freeze-[A-Za-z0-9_-]+$/);
        try { fs.rmSync(tempDirectory, { recursive: true, force: false }); } catch { failed = true; }
      }
      if (tempDirectory && fs.existsSync(tempDirectory)) failed = true;
    }
  }
  if (failed) process.exitCode = 1;
}

run().catch(() => {
  console.error('WRITER_FREEZE_PG18=FAIL');
  console.error('SAFE_FAILURE_CODE=UNHANDLED_TOP_LEVEL');
  process.exitCode = 1;
});
