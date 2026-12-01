'use strict';

// Disposable-CI experiment only. This tests role-scoped LOGIN revocation plus
// exact synthetic-backend termination as a way to discard cached sequence
// values while leaving the separately authenticated backup role available.
// It is not an operator command and never targets a production database.
const assert = require('node:assert/strict');
const candidate = require('./writerAdmissionControl.cjs');

const DATABASE = 'tq_writer_sequence_quiescence_test_ci';
const WRITER = 'tq_sequence_quiescence_writer_ci';
const BACKUP = 'tq_sequence_quiescence_backup_ci';
const liveClients = new Set();
let control = null;
let createdDatabase = false;
const createdRoles = [];
let stage = 'ci-target-validation';
let passCount = 0;

function passed(message) {
  passCount += 1;
  console.log(`PASS: ${message}`);
}

async function connectTo(database, user) {
  candidate.assertCiEnvironment();
  const { Client } = require('pg');
  const client = new Client({ ...candidate.FIXED, database, user });
  client.on('error', () => {});
  liveClients.add(client);
  try {
    await client.connect();
  } catch (error) {
    try { await client.end(); } catch {}
    liveClients.delete(client);
    throw error;
  }
  await client.query("SET statement_timeout = '5s'");
  return client;
}

async function end(client) {
  if (!client) return;
  try { await client.end(); } finally { liveClients.delete(client); }
}

async function backendIdentity(client) {
  const result = await client.query(`SELECT pg_backend_pid() AS pid,
      backend_start::text AS "backendStart", usesysid::text AS "roleOid",
      datid::text AS "databaseOid", usename AS role, datname AS database
    FROM pg_catalog.pg_stat_activity WHERE pid = pg_backend_pid()`);
  assert.equal(result.rowCount, 1);
  return result.rows[0];
}

function exactBackendPredicate() {
  return `pid = $1
    AND backend_start = $2::timestamptz
    AND usesysid = $3::oid
    AND datid = $4::oid
    AND usename = $5
    AND datname = $6`;
}

function backendParams(identity) {
  return [identity.pid, identity.backendStart, identity.roleOid,
    identity.databaseOid, identity.role, identity.database];
}

async function waitForExactBackendExit(identity) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await control.query(
      `SELECT count(*)::integer AS count
         FROM pg_catalog.pg_stat_activity
        WHERE ${exactBackendPredicate()}`,
      backendParams(identity),
    );
    if (result.rows[0].count === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.fail('exact synthetic writer backend did not exit within the bounded observation period');
}

async function assertWriterLoginDenied() {
  await assert.rejects(
    connectTo(DATABASE, WRITER),
    (error) => error.code === '28000',
    'NOLOGIN must reject a new writer authentication attempt',
  );
}

async function sequenceState(client) {
  return (await client.query('SELECT last_value, is_called FROM public.progress_seq')).rows[0];
}

async function main() {
  candidate.assertCiEnvironment();
  control = await candidate.connectVerifiedControl();
  try {
    stage = 'synthetic-target-preflight';
    const existingDatabase = await control.query(
      'SELECT count(*)::integer AS count FROM pg_catalog.pg_database WHERE datname = $1', [DATABASE],
    );
    assert.equal(existingDatabase.rows[0].count, 0, 'refuse a preexisting synthetic target');
    const existingRoles = await control.query(
      'SELECT count(*)::integer AS count FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])',
      [[WRITER, BACKUP]],
    );
    assert.equal(existingRoles.rows[0].count, 0, 'refuse preexisting synthetic roles');

    stage = 'synthetic-fixture-creation';
    for (const role of [WRITER, BACKUP]) {
      await control.query(`CREATE ROLE "${role}" LOGIN`);
      createdRoles.push(role);
    }
    await control.query(`CREATE DATABASE "${DATABASE}" OWNER postgres`);
    createdDatabase = true;
    await control.query(
      `COMMENT ON DATABASE "${DATABASE}" IS 'tq-disposable-ci:${process.env.TQ_DISPOSABLE_DB_SENTINEL}'`,
    );

    const admin = await connectTo(DATABASE, 'postgres');
    const identity = await admin.query(`SELECT current_database() AS database,
        current_user AS role, host(inet_server_addr()) AS address,
        inet_server_port() AS port,
        current_setting('server_version_num')::integer / 10000 AS major,
        (SELECT shobj_description(oid, 'pg_database') FROM pg_catalog.pg_database
          WHERE datname = current_database()) AS sentinel`);
    assert.deepEqual(identity.rows[0], {
      database: DATABASE,
      role: 'postgres',
      address: '127.0.0.1',
      port: 5432,
      major: Number(process.env.TQ_EXPECTED_POSTGRES_MAJOR),
      sentinel: `tq-disposable-ci:${process.env.TQ_DISPOSABLE_DB_SENTINEL}`,
    });
    await admin.query('CREATE SEQUENCE public.progress_seq START WITH 300 CACHE 8');
    await admin.query('CREATE TABLE public.progress (id integer PRIMARY KEY, value integer NOT NULL)');
    await admin.query('INSERT INTO public.progress VALUES (1, 0)');
    await admin.query(`GRANT USAGE ON SCHEMA public TO "${WRITER}", "${BACKUP}"`);
    await admin.query(`GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.progress_seq TO "${WRITER}"`);
    await admin.query(`GRANT SELECT, UPDATE ON TABLE public.progress TO "${WRITER}"`);
    await admin.query(`GRANT SELECT ON SEQUENCE public.progress_seq TO "${BACKUP}"`);
    await admin.query(`GRANT SELECT ON TABLE public.progress TO "${BACKUP}"`);
    await end(admin);

    let writer = await connectTo(DATABASE, WRITER);
    const backup = await connectTo(DATABASE, BACKUP);
    stage = 'sequence-cache-created';
    assert.equal(Number((await writer.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 300);
    const writerIdentity = await backendIdentity(writer);
    assert.equal(writerIdentity.role, WRITER);
    assert.equal(writerIdentity.database, DATABASE);
    assert.equal(Number((await sequenceState(backup)).last_value), 307,
      'CACHE 8 should reserve the writer session range through 307');
    await writer.query('BEGIN');
    await writer.query('UPDATE public.progress SET value = 1 WHERE id = 1');
    passed('synthetic writer holds an active transaction and cached sequence values');

    stage = 'role-login-revocation';
    await control.query(`ALTER ROLE "${WRITER}" NOLOGIN`);
    await assertWriterLoginDenied();
    assert.equal(Number((await writer.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 301,
      'an authenticated backend may still consume its session cache after NOLOGIN');
    await writer.query('UPDATE public.progress SET value = 2 WHERE id = 1');
    const sequenceBeforeTermination = await sequenceState(backup);
    assert.equal(Number(sequenceBeforeTermination.last_value), 307);
    passed('NOLOGIN blocks new writer authentication while the existing session retains cached sequence and write access');

    stage = 'exact-synthetic-backend-termination';
    const exactIdentity = await backendIdentity(writer);
    const observed = await control.query(
      `SELECT pid FROM pg_catalog.pg_stat_activity WHERE ${exactBackendPredicate()}`,
      backendParams(exactIdentity),
    );
    assert.equal(observed.rowCount, 1, 'terminate only the observed PID/start/role/database identity tuple');
    const terminated = await control.query(
      `SELECT pg_catalog.pg_terminate_backend(pid) AS terminated
         FROM pg_catalog.pg_stat_activity
        WHERE ${exactBackendPredicate()}`,
      backendParams(exactIdentity),
    );
    assert.equal(terminated.rowCount, 1);
    assert.equal(terminated.rows[0].terminated, true);
    await waitForExactBackendExit(exactIdentity);
    try { await writer.end(); } catch {}
    liveClients.delete(writer);
    writer = null;
    passed('only the exact synthetic backend was terminated and its cached values were discarded');

    stage = 'backup-session-survives-writer-freeze';
    await assertWriterLoginDenied();
    const backupAfterTermination = await connectTo(DATABASE, BACKUP);
    const stableState = await sequenceState(backupAfterTermination);
    assert.deepEqual(stableState, sequenceBeforeTermination);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 35));
      assert.deepEqual(await sequenceState(backupAfterTermination), stableState);
      assert.equal(Number((await backupAfterTermination.query('SELECT count(*)::integer AS count FROM public.progress')).rows[0].count), 1);
    }
    assert.equal(Number((await backup.query('SELECT value FROM public.progress WHERE id = 1')).rows[0].value), 0,
      'terminating the active writer rolls back its uncommitted row updates');
    await end(backupAfterTermination);
    passed('the read-only backup role can reconnect and observe stable sequence state while the writer role remains NOLOGIN');

    stage = 'documented-no-go';
    console.log(`Writer sequence quiescence experiment: PostgreSQL ${process.env.TQ_EXPECTED_POSTGRES_MAJOR}, ${passCount}/${passCount} cases passed.`);
    console.log('PRODUCTION_QUIESCENCE=NO_GO: this proves only one role-scoped NOLOGIN and exact-session termination path; inherited and parallel writer roles, privileged control-plane paths, background workers, foreign writers, all sequence privileges, and external pg_dump coordination remain unproven.');
  } finally {
    stage = 'synthetic-cleanup';
    for (const client of [...liveClients]) {
      try { await client.query('ROLLBACK'); } catch {}
      await end(client);
    }
    if (createdDatabase) {
      const identity = await control.query(
        `SELECT shobj_description(oid, 'pg_database') AS comment
           FROM pg_catalog.pg_database WHERE datname = $1`, [DATABASE],
      );
      assert.equal(identity.rowCount, 1);
      assert.equal(identity.rows[0].comment, `tq-disposable-ci:${process.env.TQ_DISPOSABLE_DB_SENTINEL}`,
        'cleanup requires the exact run-specific synthetic database sentinel');
      await control.query(`DROP DATABASE "${DATABASE}"`);
    }
    for (const role of createdRoles.reverse()) await control.query(`DROP ROLE "${role}"`);
    await end(control);
  }
}

main().catch((error) => {
  const safeStage = /^[a-z0-9-]+$/.test(stage) ? stage : 'unknown';
  const safeCode = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'NONE';
  console.error(`FAIL: synthetic sequence quiescence experiment (stage=${safeStage}, name=${error?.name || 'Error'}, sqlstate=${safeCode}).`);
  process.exitCode = 1;
});
