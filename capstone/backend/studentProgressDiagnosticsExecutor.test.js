'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {
  QUERY_SPECS,
  READER_ROLE,
  StudentProgressDiagnosticError,
  executeStudentProgressDiagnostics,
  loadPinnedQueries,
  requiredColumnCount,
} = require('./studentProgressDiagnosticsExecutor');

const TARGET = Object.freeze({
  host: 'postgres.synthetic.invalid',
  port: 55432,
  database: 'railway',
  role: READER_ROLE,
  tlsServerName: 'postgres.synthetic.invalid',
  caPem: 'SYNTHETIC-CA-ONLY',
  caSha256: crypto.createHash('sha256').update('SYNTHETIC-CA-ONLY').digest('hex').toUpperCase(),
});

function aggregateRow(spec, overrides = {}) {
  const row = {};
  for (const column of spec.columns) {
    row[column] = [
      'read_only_transaction', 'required_select_columns', 'no_table_write_privileges',
      'public_schema_usage', 'no_public_schema_create', 'role_is_nonprivileged',
    ].includes(column) ? true : '0';
  }
  return { ...row, ...overrides };
}

function createFakeClient({ rejectAt = null, preflight = null, hangAt = null, ledgerPresent = true } = {}) {
  const calls = [];
  let pendingReject;
  const client = {
    calls,
    connected: false,
    ended: false,
    destroyed: false,
    connection: {
      stream: {
        destroyed: false,
        destroy() {
          this.destroyed = true;
          client.destroyed = true;
          if (pendingReject) pendingReject(new Error('synthetic socket termination'));
        },
      },
    },
    async connect() { client.connected = true; },
    async query(query) {
      const text = typeof query === 'string' ? query : query.text;
      const values = typeof query === 'string' ? [] : (query.values || []);
      calls.push({ text, values });
      if (rejectAt && text.includes(rejectAt)) throw new Error('synthetic detail containing secret and student id');
      if (hangAt && text.includes(hangAt)) {
        return new Promise((_, reject) => { pendingReject = reject; });
      }
      if (text === 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') return { command: 'BEGIN' };
      if (text === 'ROLLBACK') return { command: 'ROLLBACK' };
      if (text.includes('WITH required_columns')) {
        const valid = aggregateRow(QUERY_SPECS[0], {
          scope_match_count: '1',
          cycle_parameter_match_count: '1',
          migration_025_count: '1',
          required_columns_present_count: String(requiredColumnCount(text)),
          migration_025_valid_constraint_count: '2',
          migration_025_required_index_count: '2',
          read_only_transaction: true,
          required_select_columns: true,
          no_table_write_privileges: true,
          public_schema_usage: true,
          no_public_schema_create: true,
          role_is_nonprivileged: true,
        });
        return { rows: [{ ...valid, ...(preflight || {}) }] };
      }
      if (text.includes("to_regclass('public.schema_migrations')")) {
        return { rows: [{ ledger_present: ledgerPresent }] };
      }
      if (text.includes('FROM classified')) return { rows: [aggregateRow(QUERY_SPECS[1])] };
      if (text.includes('FROM eligible_rows')) return { rows: [aggregateRow(QUERY_SPECS[2])] };
      return { command: 'SET' };
    },
    async end() { client.ended = true; },
  };
  return client;
}

function request(client, overrides = {}) {
  const expectedTarget = Object.fromEntries(Object.entries(TARGET).filter(([key]) => key !== 'caPem'));
  return executeStudentProgressDiagnostics({
    target: TARGET,
    expectedTarget,
    password: 'synthetic-only-password',
    studentId: 123,
    cycleVersion: 4,
    registrySnapshot: { version: 'synthetic-registry', grades: [], difficulties: [], topics: [], scopes: [] },
    clientFactory: (config) => {
      client.config = config;
      return client;
    },
    ...overrides,
  });
}

test('accepts the pinned SQL artifacts from LF and CRLF checkouts', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-student-progress-sql-pin-'));
  try {
    for (const newline of ['\n', '\r\n']) {
      for (const spec of QUERY_SPECS) {
        const sourcePath = path.join(__dirname, 'diagnostics', spec.file);
        const source = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
        fs.writeFileSync(path.join(directory, spec.file), source.replace(/\n/g, newline), 'utf8');
      }
      let queries;
      assert.doesNotThrow(() => {
        queries = loadPinnedQueries(directory);
      }, `checkout newline style: ${JSON.stringify(newline)}`);
      for (const spec of QUERY_SPECS) {
        const query = queries[spec.key];
        const digest = crypto.createHash('sha256').update(query, 'utf8').digest('hex').toUpperCase();
        assert.equal(digest, spec.sha256);
        assert.equal(query.replace(/\\r\\n/g, '').includes('\\n'), false);
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('loads only the exact hash-pinned PR #37 aggregate SQL artifacts', () => {
  const queries = loadPinnedQueries();
  for (const spec of QUERY_SPECS) {
    const digest = crypto.createHash('sha256').update(queries[spec.key], 'utf8').digest('hex').toUpperCase();
    assert.equal(digest, spec.sha256);
    assert.equal(path.basename(spec.file), spec.file);
  }
});

test('uses one strict-TLS restricted-reader session, read-only transaction, bound values and verified rollback', async () => {
  const client = createFakeClient();
  const result = await request(client);
  assert.equal(client.config.user, 'tq_release_preflight_reader');
  assert.equal(client.config.database, 'railway');
  assert.equal(client.config.ssl.rejectUnauthorized, true);
  assert.equal(client.config.ssl.servername, TARGET.tlsServerName);
  assert.equal(client.config.ssl.ca, TARGET.caPem);
  assert.equal(client.config.connectionTimeoutMillis, 5_000);
  assert.equal(client.config.query_timeout, 6_000);
  assert.equal(result.rollbackVerified, true);
  assert.equal(result.connectionClosed, true);
  assert.equal(result.automaticRetry, false);
  assert.deepEqual(client.calls.filter((call) => call.text.endsWith('.sql')).map((call) => call.text), []);
  const sqlCalls = client.calls.filter((call) => call.text.includes('WITH required_columns')
    || call.text.includes('FROM classified') || call.text.includes('FROM eligible_rows'));
  assert.equal(sqlCalls.length, 3);
  assert.deepEqual(sqlCalls[0].values, [123, 4]);
  assert.deepEqual(sqlCalls[1].values, [123, 4]);
  assert.deepEqual(sqlCalls[2].values, [123, 4, JSON.stringify({ version: 'synthetic-registry', grades: [], difficulties: [], topics: [], scopes: [] })]);
  assert.equal(client.calls.some((call) => call.text === 'ROLLBACK'), true);
  assert.equal(client.ended, true);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('123'), false);
  assert.equal(serialized.includes('synthetic-only-password'), false);
});

test('stops before result queries when the aggregate role preflight fails and rolls back', async () => {
  const client = createFakeClient({ preflight: { role_is_nonprivileged: false } });
  await assert.rejects(request(client), (error) => {
    assert.ok(error instanceof StudentProgressDiagnosticError);
    assert.equal(error.code, 'PREFLIGHT_REJECTED');
    assert.equal(error.rollbackVerified, true);
    return true;
  });
  assert.equal(client.calls.some((call) => call.text.includes('FROM classified')), false);
  assert.equal(client.calls.some((call) => call.text.includes('FROM eligible_rows')), false);
  assert.equal(client.ended, true);
});

test('stops before catalog diagnostics when the migration ledger is absent and rolls back', async () => {
  const client = createFakeClient({ ledgerPresent: false });
  await assert.rejects(request(client), (error) => {
    assert.equal(error.code, 'MIGRATION_LEDGER_UNAVAILABLE');
    assert.equal(error.rollbackVerified, true);
    return true;
  });
  assert.equal(client.calls.some((call) => call.text.includes('WITH required_columns')), false);
  assert.equal(client.calls.some((call) => call.text.includes('FROM classified')), false);
  assert.equal(client.ended, true);
});

test('fails closed before connecting when the expected Railway target binding differs', async () => {
  const client = createFakeClient();
  await assert.rejects(request(client, { expectedTarget: { ...Object.fromEntries(Object.entries(TARGET).filter(([key]) => key !== 'caPem' && key !== 'caSha256')), host: 'other.synthetic.invalid' } }), (error) => {
    assert.equal(error.code, 'TARGET_BINDING_MISMATCH');
    return true;
  });
  assert.equal(client.connected, false);
  assert.equal(client.calls.length, 0);
});

test('rejects an administrator or other non-reader role before connecting', async () => {
  const client = createFakeClient();
  const target = { ...TARGET, role: 'postgres' };
  await assert.rejects(request(client, {
    target,
    expectedTarget: Object.fromEntries(Object.entries(target).filter(([key]) => key !== 'caPem' && key !== 'caSha256')),
  }), (error) => {
    assert.equal(error.code, 'TARGET_CONTRACT_INVALID');
    return true;
  });
  assert.equal(client.connected, false);
  assert.equal(client.calls.length, 0);
});

test('rejects an unpinned or non-verifying CA before connecting', async () => {
  const client = createFakeClient();
  const target = { ...TARGET, caSha256: '0'.repeat(64) };
  await assert.rejects(executeStudentProgressDiagnostics({
    target,
    expectedTarget: Object.fromEntries(Object.entries(target).filter(([key]) => key !== 'caPem' && key !== 'caSha256')),
    password: 'synthetic-only-password',
    studentId: 123,
    cycleVersion: 4,
    clientFactory: () => client,
  }), (error) => {
    assert.equal(error.code, 'TLS_CA_BINDING_INVALID');
    return true;
  });
  assert.equal(client.connected, false);
});

test('rejects a self-consistent CA that differs from the independently pinned target before connecting', async () => {
  const client = createFakeClient();
  const alternateCa = 'SYNTHETIC-UNTRUSTED-CA-ONLY';
  const target = {
    ...TARGET,
    caPem: alternateCa,
    caSha256: crypto.createHash('sha256').update(alternateCa).digest('hex').toUpperCase(),
  };
  const expectedTarget = Object.fromEntries(Object.entries(TARGET).filter(([key]) => key !== 'caPem'));

  await assert.rejects(executeStudentProgressDiagnostics({
    target,
    expectedTarget,
    password: 'synthetic-only-password',
    studentId: 123,
    cycleVersion: 4,
    clientFactory: () => client,
  }), (error) => {
    assert.equal(error.code, 'TLS_CA_TARGET_BINDING_MISMATCH');
    return true;
  });
  assert.equal(client.connected, false);
});

test('sanitizes query failures, attempts rollback, closes and never retries', async () => {
  const client = createFakeClient({ rejectAt: 'FROM classified' });
  await assert.rejects(request(client), (error) => {
    assert.equal(error.code, 'CYCLE_COUNTS_FAILED');
    assert.equal(error.message.includes('secret'), false);
    assert.equal(error.message.includes('123'), false);
    assert.equal(error.rollbackVerified, true);
    return true;
  });
  assert.equal(client.calls.filter((call) => call.text.includes('FROM classified')).length, 1);
  assert.equal(client.calls.some((call) => call.text.includes('FROM eligible_rows')), false);
  assert.equal(client.ended, true);
});

test('kills the connection on the overall deadline and reports cleanup as unverified', async () => {
  const client = createFakeClient({ hangAt: 'WITH required_columns' });
  await assert.rejects(request(client, { maxExecutionMs: 150 }), (error) => {
    assert.equal(error.code, 'OVERALL_DEADLINE_EXCEEDED');
    assert.equal(error.message.includes('synthetic'), false);
    return true;
  });
  assert.equal(client.destroyed, true);
  assert.equal(client.calls.some((call) => call.text.includes('FROM classified')), false);
});
