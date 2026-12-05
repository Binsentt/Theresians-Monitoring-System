'use strict';

// Disposable PostgreSQL 18 integration: a pg_dump using an exported MVCC
// snapshot runs while a synthetic writer commits UPDATE/INSERT/nextval work.
// This validates the dump snapshot and restore behavior only; it is not a
// production backup procedure or evidence that migration/cutover is quiescent.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Client } = require('pg');

const SENTINEL = process.env.TQ_DISPOSABLE_DB_SENTINEL || '';
const MAJOR = process.env.TQ_EXPECTED_POSTGRES_MAJOR || '';
const liveClients = new Set();
let admin;
let sourceClient;
let snapshotClient;
let writerClient;
let databaseName;
let restoreDatabaseName;
let schemaName;
let tempDirectory;
let archivePath;
let partialArchivePath;
let currentStage = 'ci-target-validation';
let databaseCreated = false;
let restoreCreated = false;
let cleanupPassed = false;
const activeDumps = new Set();

function assertCiTarget() {
  assert.equal(process.platform, 'linux', 'Linux CI container required');
  assert.equal(process.env.CI, 'true', 'CI-only integration required');
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'GitHub Actions required');
  assert.match(process.env.GITHUB_SHA || '', /^[a-f0-9]{40}$/, 'exact source pin required');
  assert.equal(MAJOR, '18', 'PostgreSQL 18 required');
  assert.match(SENTINEL, /^[a-f0-9]{48}$/, 'disposable database sentinel required');
  const forbidden = Object.keys(process.env).filter((name) =>
    /^(?:DATABASE_URL|PGHOST|PGHOSTADDR|PGPORT|PGDATABASE|PGUSER|PGPASSWORD|PGSERVICE|PGSERVICEFILE|PGPASSFILE|PGOPTIONS|PGSSLMODE)$/i.test(name));
  assert.deepEqual(forbidden, [], 'ambient PostgreSQL connection settings are forbidden');
}

function ident(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

function qualified(schema, value) {
  return ident(schema) + '.' + ident(value);
}

function connect(database, applicationName) {
  const client = new Client({
    host: '127.0.0.1', port: 5432, user: 'postgres', database,
    application_name: applicationName,
    connectionTimeoutMillis: 5000, statement_timeout: 15000,
    query_timeout: 17000, keepAlive: true,
  });
  client.on('error', () => {});
  liveClients.add(client);
  return client;
}

async function close(client) {
  if (!client) return;
  liveClients.delete(client);
  try { await client.end(); } catch (_) { /* cleanup is checked by database removal */ }
}

function toolEnv(database) {
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: tempDirectory,
    TMPDIR: tempDirectory,
    TEMP: tempDirectory,
    TMP: tempDirectory,
    LC_ALL: 'C',
    PGHOST: '127.0.0.1',
    PGPORT: '5432',
    PGUSER: 'postgres',
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: '5',
  };
  for (const key of Object.keys(env)) {
    assert.equal(/^(?:PGPASSWORD|PGSERVICE|PGSERVICEFILE|PGPASSFILE|PGOPTIONS|PGSSLMODE)$/i.test(key), false,
      'client environment contains a forbidden credential or override');
  }
  return env;
}

function runPgTool(program, args, database, stage) {
  currentStage = stage;
  const result = spawnSync(program, args, {
    cwd: tempDirectory, env: toolEnv(database), encoding: 'utf8',
    timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  if (result.error) throw Object.assign(new Error('PostgreSQL utility failed at ' + stage), { cause: result.error });
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').replace(/[\r\n\t]+/g, ' ').replace(/(?:postgres(?:ql)?:\/\/)[^\s]+/gi, '[redacted]').slice(0, 220);
    throw new Error(`${stage} exited ${result.status}; stderr=${stderr || 'NONE'}`);
  }
  return result.stdout || '';
}

function formatSequenceAuditFailureContext(result) {
  const processResult = result && typeof result === 'object' ? result : {};
  const status = Number.isInteger(processResult.status) ? String(processResult.status) : 'NONE';
  const signal = typeof processResult.signal === 'string' && /^[A-Z0-9]+$/i.test(processResult.signal)
    ? processResult.signal.toUpperCase() : 'NONE';
  const spawnCode = processResult.error && typeof processResult.error.code === 'string' && /^[A-Z0-9]+$/i.test(processResult.error.code)
    ? processResult.error.code.toUpperCase() : 'NONE';
  const stderr = String(processResult.stderr || '')
    .replace(/(?:postgres(?:ql)?:\/\/)[^\s'"]+/gi, '[redacted-connection-string]')
    .replace(/\b(?:password|passwd|passfile|sslkey|sslcert|token|secret)\s*[=:]\s*[^\s,;]+/gi, '[redacted-secret]')
    .replace(/(?:[A-Za-z]:\\|\/tmp\/)[^\s,;]*/g, '[local-path]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 220);
  return 'exitStatus=' + status + '; signal=' + signal + '; spawnErrorCode=' + spawnCode + '; stderr=' + (stderr || 'NONE');
}

function runSequenceSafetyAudit(database, options = {}) {
  currentStage = options.stage || 'restore-sequence-safety-audit';
  const expectedDatabase = options.expectedDatabase || database;
  const sqlPath = path.join(__dirname, 'backup-sequence-safety-validation.sql');
  const result = spawnSync('psql', [
    '--no-password', '--dbname=host=127.0.0.1 port=5432 user=postgres dbname=' + database,
    '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
    '-v', 'expected_database=' + expectedDatabase,
    '-v', 'expected_role=postgres',
    '-v', 'expected_server_address=127.0.0.1',
    '-v', 'expected_server_port=5432',
    '-f', sqlPath,
  ], {
    cwd: tempDirectory,
    env: toolEnv(database),
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 1024 * 1024,
    shell: false,
    windowsHide: true,
  });

  if (options.expectedFailureCode) {
    if (result.error) {
      throw Object.assign(new Error('sequence audit psql process failed; ' + formatSequenceAuditFailureContext(result)), { cause: result.error });
    }
    assert.equal(result.signal, null, 'a signal-terminated sequence audit is a process failure, not an expected rejection; ' + formatSequenceAuditFailureContext(result));
    assert.equal(result.status, 3, 'an ON_ERROR_STOP SQL rejection must return psql status 3; ' + formatSequenceAuditFailureContext(result));
    if (options.expectedFailureCode === 'TARGET_OR_SERVER_IDENTITY_MISMATCH') {
      assert.match(String(result.stdout || ''),
        /BACKUP_SEQUENCE_SAFETY=FAIL\|TARGET_OR_SERVER_IDENTITY_MISMATCH/);
    } else {
      assert.match(String(result.stderr || ''),
        new RegExp('TQ_BACKUP_SEQUENCE_UNSAFE:' + options.expectedFailureCode));
    }
    return null;
  }

  if (result.error) {
      throw Object.assign(new Error('sequence audit psql process failed; ' + formatSequenceAuditFailureContext(result)), { cause: result.error });
    }
  assert.equal(result.status, 0, 'restored sequence validation must complete without error; ' + formatSequenceAuditFailureContext(result));
  const markerLines = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  assert.equal(markerLines.length, 1, 'sequence audit must return exactly one result marker');
  const marker = /^BACKUP_SEQUENCE_SAFETY=PASS\|(0|[1-9][0-9]*)\|([a-f0-9]{64})$/.exec(markerLines[0]);
  assert.ok(marker, 'sequence audit marker must include a count and SHA-256 digest');
  return { count: Number(marker[1]), sha256: marker[2] };
}

function startDump(database, file, snapshot) {
  const args = [
    '--format=custom', '--compress=0', '--no-owner', '--no-privileges', '--verbose',
    '--schema=' + schemaName, '--file=' + file,
  ];
  if (snapshot) args.push('--snapshot=' + snapshot);
  currentStage = snapshot ? 'snapshot-pg-dump' : 'interrupted-pg-dump';
  const child = spawn('pg_dump', args, {
    cwd: tempDirectory, env: toolEnv(database), windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.spawnError = null;
  child.once('error', (error) => { child.spawnError = error; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 65536) stderr += chunk.slice(0, 65536 - stderr.length);
  });
  activeDumps.add(child);
  child.once('exit', () => activeDumps.delete(child));
  return { child, get stderr() { return stderr; } };
}

async function waitForCopy(database, dump, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (dump.child.spawnError) throw dump.child.spawnError;
    if (dump.child.exitCode !== null) throw new Error('pg_dump exited before the synthetic COPY barrier');
    const result = await admin.query(
      `SELECT query FROM pg_catalog.pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid() AND state = 'active'
         AND query ILIKE '%COPY%' AND query ILIKE '%' || $2 || '%'`,
      [database, 'bulk_payload']);
    if (result.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('pg_dump COPY barrier was not observed before deadline');
}

function waitChild(child, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    if (child.spawnError) return reject(child.spawnError);
    if (child.exitCode !== null || child.signalCode !== null) {
      return resolve({ code: child.exitCode, signal: child.signalCode, timedOut: false });
    }
    let timedOut = false;
    let escalationTimer;
    let hardTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      escalationTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
          hardTimer = setTimeout(() => resolve({ code: child.exitCode, signal: child.signalCode, timedOut, terminationUnconfirmed: true }), 5000);
        }
      }, 3000);
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer); clearTimeout(escalationTimer); clearTimeout(hardTimer); reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer); clearTimeout(escalationTimer); clearTimeout(hardTimer); resolve({ code, signal, timedOut });
    });
  });
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = fs.createReadStream(filePath);
    input.on('error', reject);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

async function createDb(name) {
  await admin.query('CREATE DATABASE ' + ident(name));
  if (name === databaseName) databaseCreated = true;
  if (name === restoreDatabaseName) restoreCreated = true;
}

async function dropDb(name, created) {
  if (!created) return;
  await admin.query(
    `SELECT pg_catalog.pg_terminate_backend(pid)
     FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
  await admin.query('DROP DATABASE ' + ident(name));
}

async function main() {
  assertCiTarget();
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-pgdump-snapshot-'));
  const suffix = SENTINEL.slice(0, 20) + '_' + crypto.randomBytes(4).toString('hex');
  databaseName = 'tq_pgdump_snap_' + suffix;
  restoreDatabaseName = 'tq_pgdump_restore_' + suffix;
  schemaName = 'snap_' + crypto.randomBytes(4).toString('hex');
  archivePath = path.join(tempDirectory, 'snapshot.dump');
  partialArchivePath = path.join(tempDirectory, 'interrupted.dump.part');

  admin = connect('postgres', 'tq-pgdump-snapshot-admin-ci');
  await admin.connect();
  const version = await admin.query('SHOW server_version_num');
  assert.ok(Number(version.rows[0].server_version_num) >= 180000, 'disposable server must be PostgreSQL 18');
  const sentinel = await admin.query(
    "SELECT setting FROM pg_catalog.pg_settings WHERE name = 'application_name'");
  assert.ok(Array.isArray(sentinel.rows), 'synthetic PostgreSQL connection established');
  await createDb(databaseName);
  await admin.query('COMMENT ON DATABASE ' + ident(databaseName) + ' IS ' +
    "'TQ_PGDUMP_SNAPSHOT_CI:" + SENTINEL + "'");
  const marker = await admin.query(
    'SELECT shobj_description(oid, \'pg_database\') AS marker FROM pg_catalog.pg_database WHERE datname = $1',
    [databaseName]);
  assert.equal(marker.rows[0].marker, 'TQ_PGDUMP_SNAPSHOT_CI:' + SENTINEL,
    'only the exact run-sentinel database may be used');

  sourceClient = connect(databaseName, 'tq-pgdump-snapshot-source-ci');
  await sourceClient.connect();
  await sourceClient.query('CREATE SCHEMA ' + ident(schemaName));
  await sourceClient.query(`
    CREATE TABLE ${qualified(schemaName, 'bulk_payload')} (
      id integer PRIMARY KEY, payload text NOT NULL
    );
    INSERT INTO ${qualified(schemaName, 'bulk_payload')}
    SELECT g, repeat(md5(g::text), 128) FROM generate_series(1, 40000) AS g;
    CREATE TABLE ${qualified(schemaName, 'snapshot_probe')} (
      id integer PRIMARY KEY, left_value integer NOT NULL, right_value integer NOT NULL
    );
    INSERT INTO ${qualified(schemaName, 'snapshot_probe')} VALUES (1, 0, 0);
    CREATE SEQUENCE ${qualified(schemaName, 'progress_seq')} START WITH 100 CACHE 10;
    CREATE TABLE ${qualified(schemaName, 'progress_rows')} (
      id bigint PRIMARY KEY DEFAULT nextval(${"'" + qualified(schemaName, 'progress_seq').replace(/'/g, "''") + "'"}::regclass),
      payload text NOT NULL
    );
    INSERT INTO ${qualified(schemaName, 'progress_rows')} (payload) VALUES ('pre-snapshot');
  `);

  snapshotClient = connect(databaseName, 'tq-pgdump-exported-snapshot-ci');
  await snapshotClient.connect();
  await snapshotClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const exported = await snapshotClient.query('SELECT pg_catalog.pg_export_snapshot() AS snapshot');
  const snapshot = exported.rows[0].snapshot;
  assert.match(snapshot, /^[0-9A-Fa-f-]+$/, 'server-exported snapshot identifier required');

  const dump = startDump(databaseName, archivePath, snapshot);
  await waitForCopy(databaseName, dump);
  writerClient = connect(databaseName, 'tq-pgdump-snapshot-writer-ci');
  await writerClient.connect();
  await writerClient.query('BEGIN');
  await writerClient.query(
    `UPDATE ${qualified(schemaName, 'snapshot_probe')} SET left_value = 1, right_value = 1 WHERE id = 1`);
  await writerClient.query(
    `INSERT INTO ${qualified(schemaName, 'snapshot_probe')} VALUES (2, 1, 1)`);
  const concurrentInsert = await writerClient.query(
    `INSERT INTO ${qualified(schemaName, 'progress_rows')} (payload) VALUES ('committed-during-dump') RETURNING id`);
  await writerClient.query('COMMIT');
  const lateSequenceId = Number(concurrentInsert.rows[0].id);
  const sourceSequence = await sourceClient.query('SELECT last_value, is_called FROM ' + qualified(schemaName, 'progress_seq'));
  const sourceHighWater = Number(sourceSequence.rows[0].last_value);
  assert.ok(lateSequenceId > 100, 'concurrent sequence-backed insert must advance after snapshot');
  assert.ok(sourceHighWater > 109, 'a separate writer backend must advance the cached sequence high-water mark');
  await close(writerClient); writerClient = null;

  const dumpResult = await waitChild(dump.child);
  assert.equal(dumpResult.timedOut, false, 'snapshot pg_dump must stay inside its process deadline');
  assert.equal(dumpResult.code, 0, 'snapshot pg_dump must complete without retry');
  await snapshotClient.query('COMMIT');
  await close(snapshotClient); snapshotClient = null;
  await close(sourceClient); sourceClient = null;
  assert.ok(fs.lstatSync(archivePath).isFile() && fs.statSync(archivePath).size > 0,
    'completed archive must be a nonempty regular file');
  const archiveSha256 = await hashFile(archivePath);
  const fullArchiveSize = fs.statSync(archivePath).size;
  const toc = runPgTool('pg_restore', ['--list', archivePath], 'postgres', 'archive-integrity');
  assert.match(toc, new RegExp('TABLE DATA ' + schemaName + ' bulk_payload'));
  assert.match(toc, new RegExp('TABLE DATA ' + schemaName + ' snapshot_probe'));
  assert.match(toc, new RegExp('SEQUENCE SET ' + schemaName + ' progress_seq'));

  await createDb(restoreDatabaseName);
  runPgTool('pg_restore', ['--exit-on-error', '--no-owner', '--no-privileges', '--dbname=' + restoreDatabaseName, archivePath], 'postgres', 'isolated-pg-restore');
  const restored = connect(restoreDatabaseName, 'tq-pgdump-snapshot-restore-ci');
  await restored.connect();
  currentStage = 'restore-snapshot-rows';
  const probe = await restored.query('SELECT id,left_value,right_value FROM ' + qualified(schemaName, 'snapshot_probe') + ' ORDER BY id');
  assert.deepEqual(probe.rows, [{ id: 1, left_value: 0, right_value: 0 }],
    'restore must reflect the exported pre-writer snapshot atomically: no half-update or concurrent insert');
  currentStage = 'restore-sequence-backed-rows';
  const progress = await restored.query('SELECT id,payload FROM ' + qualified(schemaName, 'progress_rows'));
  assert.deepEqual(progress.rows, [{ id: '100', payload: 'pre-snapshot' }],
    'concurrent sequence-backed row committed after the exported snapshot must not appear in restored data');
  currentStage = 'restore-primary-key-integrity';
  const keys = await restored.query(
    'SELECT count(*)::int AS row_count, count(DISTINCT id)::int AS distinct_count, max(id)::text AS max_id FROM ' + qualified(schemaName, 'progress_rows'));
  assert.equal(keys.rows[0].row_count, 1);
  assert.equal(keys.rows[0].distinct_count, 1, 'restored primary keys must be unique');
  currentStage = 'restore-sequence-high-water';
  const restoredSequence = await restored.query('SELECT last_value::text, is_called FROM ' + qualified(schemaName, 'progress_seq'));
  const restoredSequenceHighWater = Number(restoredSequence.rows[0].last_value);
  assert.ok(restoredSequenceHighWater >= Number(keys.rows[0].max_id),
    'restored sequence high-water mark must not precede any restored primary key');
  currentStage = 'restore-sequence-next-value';
  const next = await restored.query('SELECT nextval(' + "'" + qualified(schemaName, 'progress_seq').replace(/'/g, "''") + "'" + '::regclass)::text AS value');
  assert.ok(Number(next.rows[0].value) > Number(keys.rows[0].max_id),
    'restored sequence must continue beyond every restored primary key');

  currentStage = 'restore-sequence-safety-audit';
  runSequenceSafetyAudit(restoreDatabaseName, {
    expectedDatabase: 'tq_wrong_target_' + SENTINEL.slice(0, 12),
    stage: 'sequence-audit-target-binding',
    expectedFailureCode: 'TARGET_OR_SERVER_IDENTITY_MISMATCH',
  });
  const sequenceAudit = runSequenceSafetyAudit(restoreDatabaseName);
  assert.equal(sequenceAudit.count, 1, 'every synthetic user sequence must be included in the continuation audit');
  const sequenceAuditState = await restored.query(
    'SELECT last_value::text, is_called FROM ' + qualified(schemaName, 'progress_seq'));
  assert.equal(sequenceAuditState.rows[0].is_called, true,
    'sequence audit baseline follows nextval and must retain a called state');

  currentStage = 'restore-sequence-per-sequence-type-bounds';
  await restored.query('CREATE SEQUENCE ' + qualified(schemaName, 'a_smallint_bound_probe_seq') + ' AS bigint');
  await restored.query('CREATE TABLE ' + qualified(schemaName, 'a_smallint_bound_probe') +
    ' (id smallint NOT NULL DEFAULT nextval(' + "'" + qualified(schemaName, 'a_smallint_bound_probe_seq').replace(/'/g, "''") + "'" + '::regclass)::smallint)');
  await restored.query('ALTER SEQUENCE ' + qualified(schemaName, 'a_smallint_bound_probe_seq') +
    ' OWNED BY ' + qualified(schemaName, 'a_smallint_bound_probe') + '.id');
  await restored.query('SELECT pg_catalog.setval($1::regclass, 10, true)', [
    qualified(schemaName, 'a_smallint_bound_probe_seq'),
  ]);
  await restored.query('CREATE SEQUENCE ' + qualified(schemaName, 'z_bigint_bound_probe_seq') + ' AS bigint');
  await restored.query('CREATE TABLE ' + qualified(schemaName, 'z_bigint_bound_probe') +
    ' (id bigint NOT NULL DEFAULT nextval(' + "'" + qualified(schemaName, 'z_bigint_bound_probe_seq').replace(/'/g, "''") + "'" + '::regclass))');
  await restored.query('ALTER SEQUENCE ' + qualified(schemaName, 'z_bigint_bound_probe_seq') +
    ' OWNED BY ' + qualified(schemaName, 'z_bigint_bound_probe') + '.id');
  await restored.query('SELECT pg_catalog.setval($1::regclass, 32768, true)', [
    qualified(schemaName, 'z_bigint_bound_probe_seq'),
  ]);
  const perSequenceBoundsAudit = runSequenceSafetyAudit(restoreDatabaseName, { stage: 'sequence-audit-per-sequence-bounds' });
  assert.equal(perSequenceBoundsAudit.count, 3,
    'each sequence must use its own dependent-column range rather than retaining another sequence type bound');
  currentStage = 'restore-sequence-per-sequence-type-bounds-cleanup';
  await restored.query('DROP TABLE ' + qualified(schemaName, 'a_smallint_bound_probe'));
  
  await restored.query('DROP TABLE ' + qualified(schemaName, 'z_bigint_bound_probe'));
  

  currentStage = 'restore-sequence-rewind-rejection';
  await restored.query('SELECT pg_catalog.setval($1::regclass, $2::bigint, false)', [
    qualified(schemaName, 'progress_seq'), keys.rows[0].max_id,
  ]);
  runSequenceSafetyAudit(restoreDatabaseName, {
    stage: 'sequence-audit-rewind-rejection',
    expectedFailureCode: 'SEQUENCE_NEXT_VALUE_NOT_ABOVE_RESTORED_DATA',
  });
  await restored.query('SELECT pg_catalog.setval($1::regclass, $2::bigint, $3::boolean)', [
    qualified(schemaName, 'progress_seq'),
    sequenceAuditState.rows[0].last_value,
    sequenceAuditState.rows[0].is_called,
  ]);

  currentStage = 'restore-sequence-unowned-rejection';
  await restored.query('CREATE SEQUENCE ' + qualified(schemaName, 'unowned_probe'));
  runSequenceSafetyAudit(restoreDatabaseName, {
    stage: 'sequence-audit-unowned-rejection',
    expectedFailureCode: 'SEQUENCE_HAS_NO_DEPENDENT_INTEGER_COLUMN',
  });
  await restored.query('DROP SEQUENCE ' + qualified(schemaName, 'unowned_probe'));

  currentStage = 'restore-sequence-cycle-rejection';
  await restored.query('CREATE SEQUENCE ' + qualified(schemaName, 'cycle_probe') +
    ' AS bigint MINVALUE 1 MAXVALUE 2 START WITH 1 CYCLE');
  runSequenceSafetyAudit(restoreDatabaseName, {
    stage: 'sequence-audit-cycle-rejection',
    expectedFailureCode: 'CYCLING_SEQUENCE_UNSUPPORTED',
  });
  await restored.query('DROP SEQUENCE ' + qualified(schemaName, 'cycle_probe'));

  currentStage = 'restore-sequence-dependent-type-rejection';
  await restored.query('CREATE SEQUENCE ' + qualified(schemaName, 'text_probe_seq'));
  await restored.query('CREATE TABLE ' + qualified(schemaName, 'text_probe') +
    ' (id text NOT NULL DEFAULT nextval(' + "'" + qualified(schemaName, 'text_probe_seq').replace(/'/g, "''") + "'" + '::regclass)::text)');
  await restored.query('ALTER SEQUENCE ' + qualified(schemaName, 'text_probe_seq') +
    ' OWNED BY ' + qualified(schemaName, 'text_probe') + '.id');
  runSequenceSafetyAudit(restoreDatabaseName, {
    stage: 'sequence-audit-dependent-type-rejection',
    expectedFailureCode: 'DEPENDENT_COLUMN_TYPE_UNSUPPORTED',
  });
  currentStage = 'restore-sequence-dependent-type-cleanup';
  await restored.query('DROP TABLE ' + qualified(schemaName, 'text_probe'));
  

  currentStage = 'restore-sequence-dependent-range-rejection';
  await restored.query('CREATE SEQUENCE ' + qualified(schemaName, 'smallint_probe_seq') + ' AS bigint');
  await restored.query('CREATE TABLE ' + qualified(schemaName, 'smallint_probe') +
    ' (id smallint NOT NULL DEFAULT nextval(' + "'" + qualified(schemaName, 'smallint_probe_seq').replace(/'/g, "''") + "'" + '::regclass)::smallint)');
  await restored.query('ALTER SEQUENCE ' + qualified(schemaName, 'smallint_probe_seq') +
    ' OWNED BY ' + qualified(schemaName, 'smallint_probe') + '.id');
  await restored.query('SELECT pg_catalog.setval($1::regclass, 32767, true)', [
    qualified(schemaName, 'smallint_probe_seq'),
  ]);
  runSequenceSafetyAudit(restoreDatabaseName, {
    stage: 'sequence-audit-dependent-range-rejection',
    expectedFailureCode: 'SEQUENCE_NEXT_VALUE_OUTSIDE_DEPENDENT_COLUMN_RANGE',
  });
  currentStage = 'restore-sequence-dependent-range-cleanup';
  await restored.query('DROP TABLE ' + qualified(schemaName, 'smallint_probe'));
  

  currentStage = 'restore-sequence-safety-audit-cleanup';
  const finalSequenceAudit = runSequenceSafetyAudit(restoreDatabaseName);
  assert.deepEqual(finalSequenceAudit, sequenceAudit,
    'temporary negative fixtures must not alter the validated archive sequence audit');
  await close(restored);
  fs.unlinkSync(archivePath);

  const interrupted = startDump(databaseName, partialArchivePath, null);
  await waitForCopy(databaseName, interrupted);
  interrupted.child.kill('SIGTERM');
  const interruptedResult = await waitChild(interrupted.child, 30000);
  assert.notEqual(interruptedResult.code, 0, 'terminated pg_dump must not report success');
  assert.ok(fs.existsSync(partialArchivePath) && fs.statSync(partialArchivePath).size > 0,
    'interrupted output remains an unpublished partial file');
  assert.ok(fs.statSync(partialArchivePath).size < fullArchiveSize,
    'interrupted output must be shorter than the verified complete archive');
  assert.equal(fs.existsSync(path.join(tempDirectory, 'interrupted.dump')), false,
    'a partial artifact must never be published as the completed backup path');

  console.log('PG_DUMP_CONCURRENT_SNAPSHOT=PASS');
  console.log('CONCURRENT_INSERT_UPDATE_SNAPSHOT=PASS');
  console.log('SEQUENCE_HIGH_WATER_RESTORE=PASS');
  console.log('RESTORE_SEQUENCE_CONTINUATION_VALIDATION=PASS; SEQUENCES=' + sequenceAudit.count + '; AUDIT_SHA256=' + sequenceAudit.sha256);
  console.log('SEQUENCE_TYPE_BOUNDS_RESET_BETWEEN_SEQUENCES=PASS');
  console.log('RESTORE_SEQUENCE_UNSAFE_STATES_REJECTED=PASS; CASES=5');
  console.log('RESTORED_SEQUENCE_HIGH_WATER=' + restoredSequenceHighWater);
  console.log('SOURCE_SEQUENCE_HIGH_WATER_AFTER_CONCURRENT_COMMIT=' + sourceHighWater);
  console.log('POST_SNAPSHOT_SEQUENCE_ADVANCEMENT_NOT_IN_ARCHIVE=' + String(sourceHighWater > restoredSequenceHighWater).toUpperCase());
  console.log('ARCHIVE_INTEGRITY_AND_ISOLATED_RESTORE=PASS');
  console.log('INTERRUPTED_DUMP_UNPUBLISHED=PASS');
  console.log('MIGRATION_026_COMPATIBILITY=SEPARATE_EXISTING_CI_INTEGRATION');
  console.log('SYNTHETIC_ARCHIVE_SHA256=' + archiveSha256);
  console.log('PRODUCTION_CONNECTIONS=0');
  console.log('PRODUCTION_BACKUP_POLICY_TEST=POINT_IN_TIME_SNAPSHOT_WITH_RESTORE_SEQUENCE_VALIDATION');
  console.log('PRODUCTION_BACKUP_EXECUTION=NOT_ATTEMPTED; PRODUCTION_CONNECTIONS=0; NO_LOSS_CUTOVER=NOT_ESTABLISHED');
}

async function cleanup() {
  let clean = true;
  for (const child of [...activeDumps]) {
    try {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); resolve(); }, 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      if (child.exitCode === null) clean = false;
    } catch (_) { clean = false; }
  }
  for (const client of [...liveClients]) {
    if (client !== admin) await close(client);
  }
  if (databaseCreated) {
    if (!admin) clean = false;
    else {
      try { await dropDb(databaseName, true); databaseCreated = false; }
      catch (_) { clean = false; }
    }
  }
  if (restoreCreated) {
    if (!admin) clean = false;
    else {
      try { await dropDb(restoreDatabaseName, true); restoreCreated = false; }
      catch (_) { clean = false; }
    }
  }
  if (admin) { await close(admin); admin = null; }
  if (tempDirectory && fs.existsSync(tempDirectory)) {
    const full = path.resolve(tempDirectory);
    if (path.dirname(full) !== path.resolve(os.tmpdir()) || !path.basename(full).startsWith('tq-pgdump-snapshot-')) clean = false;
    else {
      try { fs.rmSync(full, { recursive: true, force: true }); }
      catch (_) { clean = false; }
      if (fs.existsSync(full)) clean = false;
    }
  }
  cleanupPassed = clean;
  if (!clean) throw new Error('synthetic cleanup could not confirm all test resources were removed');
}

main().then(async () => {
  await cleanup();
  console.log('SYNTHETIC_CLEANUP=PASS');
}).catch(async (error) => {
  const errorType = error && error.name || 'Error';
  const safeMessage = String(error && error.message || 'NONE')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/(?:postgres(?:ql)?:\/\/)[^\s]+/gi, '[redacted]')
    .replace(/(?:[A-Za-z]:\\|\/tmp\/)[^\s,;]*/g, '[local-path]')
    .slice(0, 280);
  const safeCode = typeof error?.code === 'string' && /^[A-Z0-9]+$/.test(error.code) ? error.code : 'NONE';
  if (!cleanupPassed) { try { await cleanup(); } catch (_) { cleanupPassed = false; } }
  const stage = /^[a-z0-9-]+$/.test(currentStage) ? currentStage : 'unknown';
  console.error(`FAIL: disposable pg_dump snapshot integration (stage=${stage}; error=${errorType}; code=${safeCode}; reason=${safeMessage}; cleanup=${cleanupPassed ? 'PASS' : 'FAIL'}).`);
  process.exitCode = 1;
});

