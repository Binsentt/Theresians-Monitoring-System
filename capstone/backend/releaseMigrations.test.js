const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { applyReleaseMigrations, buildReleaseDatabaseConfig } = require('./releaseMigrations');
const { RELEASE_MIGRATIONS } = require('./releaseMigrations');

test('release migration connection config requires verified TLS in production', () => {
  assert.throws(() => buildReleaseDatabaseConfig({
    NODE_ENV: 'production', DATABASE_URL: 'postgres://synthetic.invalid/db', DB_SSL: 'false',
  }), /TLS is required in production/i);
  assert.throws(() => buildReleaseDatabaseConfig({
    NODE_ENV: 'test', DATABASE_URL: 'postgres://synthetic.invalid/db', DB_SSL: 'true',
  }), /verified database TLS configuration is incomplete/i);
});

test('release manifest includes migration 026 for game progress save commit idempotency', () => {
  assert.deepEqual(RELEASE_MIGRATIONS.at(-1), { version: 26, file: '026_game_progress_save_commit_idempotency.sql' });
});

test('save commit receipt migration is additive and enforces scoped idempotency constraints', () => {
  const sql = fs.readFileSync(path.join(__dirname, 'migrations', '026_game_progress_save_commit_idempotency.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.game_progress_save_commits/i);
  assert.match(sql, /student_id INTEGER NOT NULL[\s\S]*REFERENCES public\.accounts\(id\) ON DELETE CASCADE/i);
  assert.match(sql, /learning_cycle_version INTEGER NOT NULL/i);
  assert.match(sql, /PRIMARY KEY \(student_id, learning_cycle_version, save_commit_id_hash\)/i);
  assert.match(sql, /payload_sha256 TEXT NOT NULL/i);
  assert.match(sql, /activity_event_key TEXT NOT NULL/i);
  assert.match(sql, /response_body JSONB/i);
  assert.match(sql, /UNIQUE \(student_id, activity_event_key\)/i);
  assert.doesNotMatch(sql, /\b(DROP|TRUNCATE|DELETE FROM|UPDATE public\.(student_game_progress|activity_logs))\b/i);
});

test('question traceability migration is nullable, referential, and performs no historical guess or backfill', () => {
  const sql = fs.readFileSync(path.join(__dirname, 'migrations', '025_add_game_result_question_traceability.sql'), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS question_id INTEGER/i);
  assert.match(sql, /FOREIGN KEY \(question_id, question_set_id\)/i);
  assert.match(sql, /REFERENCES public\.questions\(id, learning_file_id\)/i);
  assert.match(sql, /ON DELETE RESTRICT/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_game_results_question_id/i);
  assert.doesNotMatch(sql, /UPDATE\s+public\.game_results/i);
});

test('legacy Student cleanup migration only targets exact six-digit Student IDs and removes dependent runtime data', () => {
  const sql = fs.readFileSync(path.join(__dirname, 'migrations', '024_remove_legacy_six_digit_students.sql'), 'utf8');
  assert.match(sql, /LOWER\(role\) = 'student'/);
  assert.match(sql, /game_student_id[\s\S]*\^\[0-9\]\{6\}\$/);
  assert.match(sql, /DELETE FROM public\.game_results/);
  assert.match(sql, /DELETE FROM public\.playtime_sessions/);
  assert.match(sql, /DELETE FROM public\.accounts/);
  assert.doesNotMatch(sql, /\^\[0-9\]\{8\}\$/);
});

test('release migrations apply in order under an advisory lock and record checksums', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (String(sql).includes('SELECT version, checksum')) return { rows: [] };
      return { rows: [] };
    },
  };

  await applyReleaseMigrations({
    client,
    migrationDir: __dirname + '/migrations',
    migrations: [
      { version: 18, file: '018_website_sessions_and_audit_metadata.sql' },
      { version: 19, file: '019_playtime_history_removal.sql' },
      { version: 20, file: '020_add_auth_otp_challenge_security.sql' },
    ],
  });

  assert.match(calls.find(({ sql }) => sql.includes('pg_advisory_lock')).sql, /pg_advisory_lock/);
  assert.match(calls.at(-1).sql, /pg_advisory_unlock/);
  const migrationCalls = calls.filter(({ sql }) => /admin_audit_logs|playtime_sessions|otp_code_hash/.test(sql));
  assert.equal(migrationCalls.length, 3);
  assert.match(migrationCalls[0].sql, /admin_audit_logs|website_sessions/);
  assert.match(migrationCalls[1].sql, /playtime_sessions/);
  assert.match(migrationCalls[2].sql, /accounts/);
  assert.equal(calls.filter(({ sql }) => sql.includes('INSERT INTO public.schema_migrations')).length, 3);
});

test('release migrations reject a checksum mismatch instead of silently reapplying a changed file', async () => {
  const client = {
    async query(sql) {
      if (String(sql).includes('SELECT version, checksum')) return { rows: [{ version: 18, checksum: 'unexpected' }] };
      return { rows: [] };
    },
  };

  await assert.rejects(
    applyReleaseMigrations({
      client,
      migrationDir: __dirname + '/migrations',
      migrations: [{ version: 18, file: '018_website_sessions_and_audit_metadata.sql' }],
    }),
    /checksum mismatch/i,
  );
});

test('release migration failure propagates and always releases the advisory lock', async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(String(sql));
      if (String(sql).includes('SELECT version, checksum')) return { rows: [] };
      if (String(sql).includes('admin_audit_logs')) throw new Error('synthetic migration failure');
      return { rows: [] };
    },
  };

  await assert.rejects(
    applyReleaseMigrations({
      client,
      migrationDir: __dirname + '/migrations',
      migrations: [{ version: 18, file: '018_website_sessions_and_audit_metadata.sql' }],
    }),
    /synthetic migration failure/,
  );
  assert.match(calls.at(-1), /pg_advisory_unlock/);
  assert.equal(calls.filter((sql) => sql.includes('INSERT INTO public.schema_migrations')).length, 0);
});
