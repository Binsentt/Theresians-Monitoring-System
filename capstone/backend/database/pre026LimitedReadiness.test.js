'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  PRE026_LIMITED_MODE_SENTINEL,
  PRE026_REQUIRED_SCHEMA,
  PRE026_SCHEMA_READINESS_SQL,
  PRE026_LEDGER_SQL,
  assertPre026LimitedSchemaReady,
  resolvePre026LimitedMode,
} = require('./pre026LimitedReadiness');

const sourceDir = path.join(__dirname, '..', 'migrations');

function expectedLedgerRows() {
  const { RELEASE_MIGRATIONS, migrationChecksum } = require('../releaseMigrations');
  return Array.from({ length: 8 }, (_, offset) => {
    const version = offset + 18;
    const migration = RELEASE_MIGRATIONS.find((item) => item.version === version);
    const sql = fs.readFileSync(path.join(sourceDir, migration.file), 'utf8');
    return { version, filename: migration.file, checksum: migrationChecksum(sql) };
  });
}

function fakePool({ schemaRows = [], ledgerRows = expectedLedgerRows() } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql === PRE026_SCHEMA_READINESS_SQL) return { rows: schemaRows };
      if (sql === PRE026_LEDGER_SQL) return { rows: ledgerRows };
      return { rows: [] };
    },
    release() { released = true; },
  };
  return {
    calls,
    wasReleased: () => released,
    pool: { async connect() { return client; } },
  };
}

test('limited pre-026 contract includes the five migration-020 login columns', () => {
  const entries = Object.entries(PRE026_REQUIRED_SCHEMA);
  assert.equal(entries.length, 17);
  assert.equal(entries.reduce((sum, [, columns]) => sum + columns.length, 0), 274);
  assert.equal(Object.hasOwn(PRE026_REQUIRED_SCHEMA, 'game_progress_save_commits'), false);
  for (const column of ['otp_code_hash', 'otp_purpose', 'otp_attempts', 'otp_sent_at', 'otp_challenge_id']) {
    assert.ok(PRE026_REQUIRED_SCHEMA.accounts.includes(column), 'login requires accounts.' + column);
  }
});

test('limited pre-026 readiness binds the exact migration-020 OTP column types', () => {
  const expectedTypes = [
    ['otp_code_hash', 'character varying(128)'],
    ['otp_purpose', 'character varying(40)'],
    ['otp_attempts', 'integer'],
    ['otp_sent_at', 'timestamp with time zone'],
    ['otp_challenge_id', 'character varying(64)'],
  ];
  const typesSection = PRE026_SCHEMA_READINESS_SQL.match(/expected_auth_columns\(column_name, expected_type\) AS \(\s*VALUES([\s\S]*?)\), auth_type_mismatches/);
  assert.ok(typesSection, 'the exact OTP type manifest must be present');
  const actualTypes = [...typesSection[1].matchAll(/\('([^']+)',\s*'([^']+)'\)/g)]
    .map(([, column, type]) => [column, type]);
  assert.deepEqual(actualTypes, expectedTypes);
});

test('limited pre-026 readiness uses a read-only bounded transaction and verifies source-derived ledger 018-025', async () => {
  const fixture = fakePool();
  const result = await assertPre026LimitedSchemaReady(fixture.pool, { migrationDir: sourceDir });

  assert.deepEqual(result, { ready: true, mode: 'pre-026-limited' });
  assert.match(fixture.calls[0], /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY$/);
  assert.ok(fixture.calls.includes("SET LOCAL statement_timeout = '10s'"));
  assert.ok(fixture.calls.includes("SET LOCAL lock_timeout = '2s'"));
  assert.ok(fixture.calls.includes(PRE026_SCHEMA_READINESS_SQL));
  assert.ok(fixture.calls.includes(PRE026_LEDGER_SQL));
  assert.equal(fixture.calls.at(-1), 'COMMIT');
  assert.equal(fixture.wasReleased(), true);
});

test('limited pre-026 readiness rejects missing or altered migration ledger rows and rolls back', async (t) => {
  for (const [name, mutate] of [
    ['missing 024', (rows) => rows.filter((row) => row.version !== 24)],
    ['altered 025 checksum', (rows) => rows.map((row) => row.version === 25 ? { ...row, checksum: '0'.repeat(64) } : row)],
    ['unexpected 026', (rows) => [...rows, { version: 26, filename: '026_game_progress_save_commit_idempotency.sql', checksum: '1'.repeat(64) }]],
    ['unknown later release', (rows) => [...rows, { version: 27, filename: '027_unknown.sql', checksum: '2'.repeat(64) }]],
  ]) {
    await t.test(name, async () => {
      const fixture = fakePool({ ledgerRows: mutate(expectedLedgerRows()) });
      await assert.rejects(
        assertPre026LimitedSchemaReady(fixture.pool, { migrationDir: sourceDir }),
        /pre-026 schema or migration ledger contract is not ready/,
      );
      assert.equal(fixture.calls.at(-1), 'ROLLBACK');
      assert.equal(fixture.wasReleased(), true);
    });
  }
});

test('limited pre-026 readiness rejects schema and partial migration-026 catalog findings', async () => {
  const fixture = fakePool({ schemaRows: [{ missing_object: 'game_progress_save_commits.partial' }] });
  await assert.rejects(
    assertPre026LimitedSchemaReady(fixture.pool, { migrationDir: sourceDir }),
    /pre-026 schema or migration ledger contract is not ready/,
  );
  assert.equal(fixture.calls.at(-1), 'ROLLBACK');
});

test('limited pre-026 readiness refuses clients without a dedicated connection', async () => {
  await assert.rejects(
    assertPre026LimitedSchemaReady({ query: async () => ({ rows: [] }) }, { migrationDir: sourceDir }),
    /a PostgreSQL pool with connect\(\) is required/,
  );
});

test('limited mode is opt-in and rejects unknown values', () => {
  assert.equal(resolvePre026LimitedMode({}), false);
  assert.equal(resolvePre026LimitedMode({ TQ_PRE026_LIMITED_MODE: '' }), false);
  assert.equal(resolvePre026LimitedMode({ TQ_PRE026_LIMITED_MODE: PRE026_LIMITED_MODE_SENTINEL }), true);
  assert.throws(
    () => resolvePre026LimitedMode({ TQ_PRE026_LIMITED_MODE: 'true' }),
    /invalid TQ_PRE026_LIMITED_MODE value/,
  );
});

test('readiness SQL is catalog and migration-ledger only', () => {
  for (const sql of [PRE026_SCHEMA_READINESS_SQL, PRE026_LEDGER_SQL]) {
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|CALL|DO)\b/i);
    assert.doesNotMatch(sql, /public\.(accounts|student_game_progress|game_results|activity_logs)\s*(?!schema_migrations)/i);
  }
});
