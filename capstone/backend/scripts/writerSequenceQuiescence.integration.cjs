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
const GROUP = 'tq_sequence_quiescence_group_ci';
const MEMBER = 'tq_sequence_quiescence_member_ci';
const SET_MEMBER = 'tq_sequence_quiescence_set_member_ci';
const ROLES = [WRITER, BACKUP, GROUP, MEMBER, SET_MEMBER];
const liveClients = new Set();
let control = null;
let createdDatabase = false;
const createdRoles = [];
let stage = 'ci-target-validation';
let failureStage = null;
let cleanupAction = 'not-started';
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
  const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
  const result = await control.query(`SELECT pid, backend_start::text AS "backendStart",
      usesysid::text AS "roleOid", datid::text AS "databaseOid",
      usename AS role, datname AS database
    FROM pg_catalog.pg_stat_activity WHERE pid = $1`, [rows[0].pid]);
  assert.equal(result.rowCount, 1);
  // A SET ROLE session may not see its own backend_start; use its PID and
  // bind the remaining identity fields from the verified full-visibility observer.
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

async function assertLoginDenied(role) {
  await assert.rejects(
    connectTo(DATABASE, role),
    (error) => error.code === '28000',
    `NOLOGIN must reject a new authentication attempt for ${role}`,
  );
}

async function terminateExactBackend(identity) {
  const observed = await control.query(
    `SELECT pid FROM pg_catalog.pg_stat_activity WHERE ${exactBackendPredicate()}`,
    backendParams(identity),
  );
  assert.equal(observed.rowCount, 1, 'terminate only the observed PID/start/role/database identity tuple');
  const terminated = await control.query(
    `SELECT pg_catalog.pg_terminate_backend(pid) AS terminated
       FROM pg_catalog.pg_stat_activity
      WHERE ${exactBackendPredicate()}`,
    backendParams(identity),
  );
  assert.equal(terminated.rowCount, 1);
  assert.equal(terminated.rows[0].terminated, true);
  await waitForExactBackendExit(identity);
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
      [ROLES],
    );
    assert.equal(existingRoles.rows[0].count, 0, 'refuse preexisting synthetic roles');

    stage = 'synthetic-fixture-creation';
    const definitions = [
      [WRITER, 'LOGIN CREATEROLE'],
      [BACKUP, 'LOGIN'],
      [GROUP, 'NOLOGIN'],
      [MEMBER, 'LOGIN'],
      [SET_MEMBER, 'LOGIN NOINHERIT'],
    ];
    for (const [role, options] of definitions) {
      await control.query(`CREATE ROLE "${role}" ${options}`);
      createdRoles.push(role);
    }
    await control.query(`GRANT "${GROUP}" TO "${MEMBER}" WITH INHERIT TRUE, SET TRUE`);
    await control.query(`GRANT "${GROUP}" TO "${SET_MEMBER}" WITH INHERIT FALSE, SET TRUE`);
    await control.query(`GRANT "${MEMBER}" TO "${WRITER}" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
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
    await admin.query(`CREATE FUNCTION public.sequence_side_effect() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$ BEGIN
        PERFORM pg_catalog.setval('public.progress_seq', 900, true);
        RETURN NEW;
      END $$`);
    await admin.query(`CREATE TRIGGER sequence_side_effect AFTER UPDATE ON public.progress
      FOR EACH ROW WHEN (NEW.value = 2) EXECUTE FUNCTION public.sequence_side_effect()`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO "${WRITER}", "${BACKUP}", "${GROUP}"`);
    await admin.query(`GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.progress_seq TO "${WRITER}", "${GROUP}"`);
    await admin.query(`GRANT SELECT, UPDATE ON TABLE public.progress TO "${WRITER}", "${GROUP}"`);
    await admin.query(`GRANT SELECT ON SEQUENCE public.progress_seq TO "${BACKUP}"`);
    await admin.query(`GRANT SELECT ON TABLE public.progress TO "${BACKUP}"`);
    await end(admin);

    const loginStateBefore = new Map([[WRITER, true], [BACKUP, true], [GROUP, false], [MEMBER, true], [SET_MEMBER, true]]);
    let writer = await connectTo(DATABASE, WRITER);
    const backup = await connectTo(DATABASE, BACKUP);
    let inheritedWriter = await connectTo(DATABASE, MEMBER);
    let settableWriter = await connectTo(DATABASE, SET_MEMBER);
    await settableWriter.query(`SET ROLE "${GROUP}"`);
    stage = 'interruption-before-commit';
    const interrupted = await candidate.connectVerifiedControl();
    liveClients.add(interrupted);
    const interruptedIdentity = await backendIdentity(interrupted);
    await interrupted.query('BEGIN');
    await interrupted.query(`ALTER ROLE "${WRITER}" NOLOGIN`);
    interrupted.connection.stream.destroy();
    liveClients.delete(interrupted);
    await waitForExactBackendExit(interruptedIdentity);
    const afterInterruptedChange = await control.query(
      'SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1', [WRITER],
    );
    assert.equal(afterInterruptedChange.rows[0].rolcanlogin, true,
      'controller loss before COMMIT must restore the original LOGIN flag');
    passed('controller interruption before role-change COMMIT rolls back the synthetic admission change');

    stage = 'sequence-cache-created';
    assert.equal(Number((await writer.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 300);
    assert.equal(Number((await inheritedWriter.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 308,
      'inherited membership must grant cached sequence use');
    assert.equal(Number((await settableWriter.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 316,
      'SET ROLE membership must grant cached sequence use');
    const writerIdentity = await backendIdentity(writer);
    assert.equal(writerIdentity.role, WRITER);
    assert.equal(writerIdentity.database, DATABASE);
    assert.equal(Number((await sequenceState(backup)).last_value), 323,
      'each writer session should reserve its own cached sequence range');
    passed('direct, inherited and SET ROLE writer sessions each allocate cached sequence values');

    stage = 'role-login-revocation';
    const barrierController = await candidate.connectVerifiedControl();
    liveClients.add(barrierController);
    await barrierController.query('BEGIN');
    await barrierController.query(`ALTER ROLE "${WRITER}" NOLOGIN`);
    await barrierController.query(`ALTER ROLE "${MEMBER}" NOLOGIN`);
    await barrierController.query(`ALTER ROLE "${SET_MEMBER}" NOLOGIN`);
    await barrierController.query('COMMIT');
    const barrierControllerIdentity = await backendIdentity(barrierController);
    barrierController.connection.stream.destroy();
    liveClients.delete(barrierController);
    await waitForExactBackendExit(barrierControllerIdentity);
    const committedFlags = await control.query(
      'SELECT rolname, rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname',
      [ROLES],
    );
    assert.deepEqual(Object.fromEntries(committedFlags.rows.map((row) => [row.rolname, row.rolcanlogin])),
      { [WRITER]: false, [BACKUP]: true, [GROUP]: false, [MEMBER]: false, [SET_MEMBER]: false },
      'loss of the post-COMMIT controller must leave writer logins closed and the backup login available');
    passed('controller disconnect after role-barrier COMMIT leaves the committed writer gate and backup admission intact');
    await assertLoginDenied(WRITER);
    await assertLoginDenied(MEMBER);
    await assertLoginDenied(SET_MEMBER);
    assert.equal(Number((await writer.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 301,
      'an authenticated backend may still consume its session cache after NOLOGIN');
    assert.equal(Number((await inheritedWriter.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 309,
      'an inherited writer backend retains its session cache after NOLOGIN');
    assert.equal(Number((await settableWriter.query("SELECT nextval('public.progress_seq') AS value")).rows[0].value), 317,
      'a SET ROLE writer backend retains its session cache after NOLOGIN');
    passed('NOLOGIN blocks new logins but existing direct, inherited and SET ROLE sessions retain cached sequence use');

    stage = 'privileged-reopening-path';
    await writer.query(`ALTER ROLE "${MEMBER}" LOGIN`);
    assert.equal((await control.query('SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1', [MEMBER])).rows[0].rolcanlogin, true,
      'a live CREATEROLE session can reopen a writer login unless that path is externally controlled');
    await control.query(`ALTER ROLE "${MEMBER}" NOLOGIN`);
    await assertLoginDenied(MEMBER);
    passed('a preconnected CREATEROLE session can reopen an inherited writer login while its own LOGIN is disabled');

    stage = 'existing-transactions-after-role-revocation';
    await writer.query('BEGIN');
    await writer.query('UPDATE public.progress SET value = 1 WHERE id = 1');
    await writer.query('UPDATE public.progress SET value = 2 WHERE id = 1');
    await inheritedWriter.query('BEGIN');
    await inheritedWriter.query('SELECT 1');
    await settableWriter.query('BEGIN');
    await settableWriter.query('SELECT 1');
    const sequenceBeforeTermination = await sequenceState(backup);
    assert.equal(Number(sequenceBeforeTermination.last_value), 900,
      'the active writer trigger setval remains nontransactional despite role admission changes');
    passed('active direct, inherited and SET ROLE writer transactions still run after login admission is revoked');

    stage = 'exact-synthetic-backend-termination';
    const exactIdentities = await Promise.all([
      backendIdentity(writer), backendIdentity(inheritedWriter), backendIdentity(settableWriter),
    ]);
    for (const identity of exactIdentities) await terminateExactBackend(identity);
    try { await writer.end(); } catch {}
    liveClients.delete(writer);
    writer = null;
    try { await inheritedWriter.end(); } catch {}
    liveClients.delete(inheritedWriter);
    inheritedWriter = null;
    try { await settableWriter.end(); } catch {}
    liveClients.delete(settableWriter);
    settableWriter = null;
    const remainingWriters = await control.query(
      'SELECT count(*)::integer AS count FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND usename = ANY($2::text[])',
      [DATABASE, [WRITER, MEMBER, SET_MEMBER]],
    );
    assert.equal(remainingWriters.rows[0].count, 0,
      'all exact synthetic writer sessions must be gone before sequence verification');
    passed('only the three exact synthetic writer backends were terminated and their cached values were discarded');

    stage = 'backup-session-survives-writer-freeze';
    await assertLoginDenied(WRITER);
    await assertLoginDenied(MEMBER);
    await assertLoginDenied(SET_MEMBER);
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
    passed('the dedicated backup role can reconnect and observe stable sequence state while every synthetic writer login is NOLOGIN');

    stage = 'approved-role-access-restoration';
    for (const [role, canLogin] of loginStateBefore) {
      await control.query(`ALTER ROLE "${role}" ${canLogin ? 'LOGIN' : 'NOLOGIN'}`);
    }
    const restoredFlags = await control.query(
      'SELECT rolname, rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname',
      [ROLES],
    );
    assert.deepEqual(Object.fromEntries(restoredFlags.rows.map((row) => [row.rolname, row.rolcanlogin])),
      Object.fromEntries(loginStateBefore));
    const restoredInheritedWriter = await connectTo(DATABASE, MEMBER);
    await restoredInheritedWriter.query('UPDATE public.progress SET value = 1 WHERE id = 1');
    await end(restoredInheritedWriter);
    passed('the saved synthetic LOGIN flags are explicitly restored after sequence verification and inherited writer access is rechecked');

    stage = 'documented-no-go';
    console.log(`Writer sequence quiescence experiment: PostgreSQL ${process.env.TQ_EXPECTED_POSTGRES_MAJOR}, ${passCount}/${passCount} cases passed.`);
    console.log('PRODUCTION_QUIESCENCE=NO_GO: disposable tests cover direct/inherited/SET ROLE writer logins, a live CREATEROLE reopening path, exact sessions, cached sequence state, backup admission, and transactional interruption/restoration. Complete production role/client inventory, provider and privileged-route enforcement, background/external writers, signed independent review, and actual pg_dump coordination remain unproven.');
  } finally {
    failureStage = stage;
    stage = 'synthetic-cleanup';
    for (const client of [...liveClients]) {
      cleanupAction = 'rollback-open-session';
      try { await client.query('ROLLBACK'); } catch {}
      cleanupAction = 'close-open-session';
      await end(client);
    }
    if (createdDatabase) {
      cleanupAction = 'verify-database-sentinel';
      const identity = await control.query(
        `SELECT shobj_description(oid, 'pg_database') AS comment
           FROM pg_catalog.pg_database WHERE datname = $1`, [DATABASE],
      );
      assert.equal(identity.rowCount, 1);
      assert.equal(identity.rows[0].comment, `tq-disposable-ci:${process.env.TQ_DISPOSABLE_DB_SENTINEL}`,
        'cleanup requires the exact run-specific synthetic database sentinel');
      cleanupAction = 'drop-synthetic-database';
      await control.query(`DROP DATABASE "${DATABASE}"`);
    }
    for (const role of createdRoles.reverse()) {
      cleanupAction = `drop-role-${role}`;
      await control.query(`DROP ROLE "${role}"`);
    }
    cleanupAction = 'close-control-session';
    await end(control);
  }
}

main().catch((error) => {
  const reportedStage = failureStage || stage;
  const safeStage = /^[a-z0-9-]+$/.test(reportedStage) ? reportedStage : 'unknown';
  const safeCleanup = /^[a-z0-9-]+$/.test(cleanupAction) ? cleanupAction : 'unknown';
  const safeCode = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'NONE';
  const safeMessage = typeof error?.message === 'string'
    ? error.message.split(/\r?\n/, 1)[0].replace(/[^A-Za-z0-9 _.,:;()/#-]/g, '?').slice(0, 140)
    : 'none';
  console.error(`FAIL: synthetic sequence quiescence experiment (stage=${safeStage}, cleanup_action=${safeCleanup}, name=${error?.name || 'Error'}, sqlstate=${safeCode}, message=${safeMessage}).`);
  process.exitCode = 1;
});
