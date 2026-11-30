'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  RELEASE_MIGRATIONS,
  migrationChecksum,
} = require('./releaseMigrations');
const {
  assertStartupSchemaReady,
} = require('./database/startupSchemaReadiness');
const {
  assertPre026LimitedSchemaReady,
  PRE026_LIMITED_MODE_SENTINEL,
} = require('./database/pre026LimitedReadiness');
const {
  applySyntheticTestSchema,
  assertSyntheticDatabase,
} = require('./testSupport/applySyntheticTestSchema');

const databaseUrl = process.env.PRE026_LIMITED_TEST_DATABASE_URL || '';
const syntheticRuntimeRole = 'tq_pre026_limited_runtime_test_ci';
const limitedRuntimeReadTables = Object.freeze([
  'accounts',
  'activity_logs',
  'game_results',
  'login_otp_device_skips',
  'playtime_sessions',
  'schema_migrations',
  'student_ai_insights',
  'student_game_progress',
  'student_quest_milestones',
  'teacher_class_assignments',
  'teacher_student_relationships',
  'website_sessions',
]);
const isSafeDatabaseUrl = (value) => {
  try {
    const parsed = new URL(value);
    const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    return ['postgres:', 'postgresql:'].includes(parsed.protocol)
      && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())
      && databaseName === 'tq_pre026_limited_test_ci'
      && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
};

async function seedReleaseLedger(pool) {
  await pool.query(
    'CREATE TABLE public.schema_migrations ('
      + 'version INTEGER PRIMARY KEY, filename VARCHAR(255) NOT NULL, '
      + 'checksum CHAR(64) NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)',
  );
  for (const migration of RELEASE_MIGRATIONS.filter(({ version }) => version >= 18 && version <= 25)) {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', migration.file), 'utf8');
    await pool.query(
      'INSERT INTO public.schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
      [migration.version, migration.file, migrationChecksum(sql)],
    );
  }
}

if (databaseUrl && !isSafeDatabaseUrl(databaseUrl)) {
  throw new Error('PRE026_LIMITED_TEST_DATABASE_URL must target loopback tq_pre026_limited_test_ci');
}

if (!databaseUrl) {
  test('pre-026 limited recovery mode PostgreSQL integration', {
    skip: 'PRE026_LIMITED_TEST_DATABASE_URL must target loopback tq_pre026_limited_test_ci',
  }, () => {});
} else {
  const { Pool } = require('pg');
  const bcrypt = require('bcrypt');
  const jwt = require('jsonwebtoken');
  const { getOtpMaxAttempts } = require('./authChallenge.utils');
  const { hashSessionCredential } = require('./websiteSession.service');

  test('PG pre-026 schema starts only explicit limited mode and quarantines 026-dependent writes', async (t) => {
    assert.equal(process.env.NODE_ENV, 'test');
    assert.equal(process.env.CI, 'true');
    const admin = new Pool({ connectionString: databaseUrl });
    const originalDatabaseUrl = process.env.DATABASE_URL;
    const originalDbSsl = process.env.DB_SSL;
    const originalLimitedMode = process.env.TQ_PRE026_LIMITED_MODE;
    const originalJwtSecret = process.env.JWT_SECRET;
    const originalNodeEnv = process.env.NODE_ENV;
    const originalCi = process.env.CI;
    const originalOtpMaxAttempts = process.env.OTP_MAX_ATTEMPTS;
    const originalOtpAttemptCooldown = process.env.OTP_ATTEMPT_COOLDOWN_MS;
    const originalOtpResendCooldown = process.env.OTP_RESEND_COOLDOWN_MS;
    const dbModulePath = require.resolve('./database/db');
    const serverModulePath = require.resolve('./server');
    let listener = null;
    let appPool = null;
    let syntheticRuntimeRoleCreated = false;
    let emailDeliveryModule = null;
    let originalSendEmailWithProviders = null;

    t.after(async () => {
      if (emailDeliveryModule && originalSendEmailWithProviders) {
        emailDeliveryModule.sendEmailWithProviders = originalSendEmailWithProviders;
      }
      if (listener) {
        listener.closeAllConnections?.();
        await new Promise((resolve) => listener.close(resolve));
      }
      const cachedPool = require.cache[dbModulePath]?.exports;
      await appPool?.end().catch(() => {});
      if (cachedPool && cachedPool !== appPool) await cachedPool.end().catch(() => {});
      if (syntheticRuntimeRoleCreated) {
        await admin.query(`DROP OWNED BY ${syntheticRuntimeRole}`);
        await admin.query(`DROP ROLE ${syntheticRuntimeRole}`);
        syntheticRuntimeRoleCreated = false;
      }
      delete require.cache[serverModulePath];
      delete require.cache[dbModulePath];
      await admin.end().catch(() => {});
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
      if (originalDbSsl === undefined) delete process.env.DB_SSL;
      else process.env.DB_SSL = originalDbSsl;
      if (originalLimitedMode === undefined) delete process.env.TQ_PRE026_LIMITED_MODE;
      else process.env.TQ_PRE026_LIMITED_MODE = originalLimitedMode;
      if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = originalJwtSecret;
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalCi === undefined) delete process.env.CI;
      else process.env.CI = originalCi;
      if (originalOtpMaxAttempts === undefined) delete process.env.OTP_MAX_ATTEMPTS;
      else process.env.OTP_MAX_ATTEMPTS = originalOtpMaxAttempts;
      if (originalOtpAttemptCooldown === undefined) delete process.env.OTP_ATTEMPT_COOLDOWN_MS;
      else process.env.OTP_ATTEMPT_COOLDOWN_MS = originalOtpAttemptCooldown;
      if (originalOtpResendCooldown === undefined) delete process.env.OTP_RESEND_COOLDOWN_MS;
      else process.env.OTP_RESEND_COOLDOWN_MS = originalOtpResendCooldown;
    });

    await assertSyntheticDatabase(admin, databaseUrl);
    const existing = await admin.query(
      "SELECT COUNT(*)::integer AS count FROM pg_catalog.pg_class c "
        + "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
        + "WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')",
    );
    assert.equal(existing.rows[0].count, 0, 'pre-026 integration requires an empty run-marked database');

    await applySyntheticTestSchema(admin, databaseUrl, { includeMigration026: false });
    await seedReleaseLedger(admin);

    const syntheticPassword = 'Synthetic-Pre026-Password-Only';
    const syntheticPasswordHash = await bcrypt.hash(syntheticPassword, 4);
    const adminAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role) "
        + "VALUES ('Synthetic Recovery Admin', 'recovery-admin@invalid.example', $1, 'admin') RETURNING id",
      [syntheticPasswordHash],
    );
    const teacherAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, employee_id) "
        + "VALUES ('Synthetic Recovery Teacher', 'recovery-teacher@invalid.example', $1, 'teacher', 'TQTEST001') RETURNING id",
      [syntheticPasswordHash],
    );
    const parentAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, parent_id) "
        + "VALUES ('Synthetic Recovery Parent', 'recovery-parent@invalid.example', $1, 'parent', '864209') RETURNING id",
      [syntheticPasswordHash],
    );
    const studentAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, game_student_id, grade_level, section) "
        + "VALUES ('Synthetic Recovery Student', 'recovery-student@invalid.example', $1, 'student', '91234567', 'Grade 4', 'Synthetic') RETURNING id",
      [syntheticPasswordHash],
    );
    const unrelatedStudentAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, game_student_id, grade_level, section) "
        + "VALUES ('Synthetic Unrelated Student', 'unrelated-student@invalid.example', $1, 'student', '87654321', 'Grade 5', 'Other') RETURNING id",
      [syntheticPasswordHash],
    );
    const initialPasswordAccount = await admin.query(
      `INSERT INTO public.accounts (
         name, email, password, role,
         must_change_password, temporary_password_issued_at, temporary_password_expires_at
       ) VALUES (
         'Synthetic Initial Password Admin', 'initial-password@invalid.example', $1, 'admin',
         true, NOW(), NOW() + INTERVAL '1 day'
       ) RETURNING id`,
      [syntheticPasswordHash],
    );
    await admin.query(
      "INSERT INTO public.teacher_student_relationships (teacher_id, student_id, relationship_type) "
        + "VALUES ($1, $2, 'parent')",
      [parentAccount.rows[0].id, studentAccount.rows[0].id],
    );
    await admin.query(
      'INSERT INTO public.teacher_class_assignments '
        + '(teacher_account_id, grade_level, section, section_key, created_by_admin) '
        + 'VALUES ($1, $2, $3, $4, $5)',
      [teacherAccount.rows[0].id, 'Grade 4', 'Synthetic', 'synthetic', adminAccount.rows[0].id],
    );
    const syntheticQuestionSet = await admin.query(
      `INSERT INTO public.learning_files (
         title, file_name, file_url, grade_level, difficulty, math_topic,
         file_type, published, publish_status, source, uploaded_by, last_fetched_at
       ) VALUES (
         'Synthetic pre-026 question set', 'synthetic-pre026.json', '/synthetic/pre026.json',
         'Grade 4', 'Normal', 'Basic Addition', 'fixed_questions', true, 'active',
         'fixed', $1, TIMESTAMPTZ '2020-01-01 00:00:00+00'
       ) RETURNING id, last_fetched_at`,
      [adminAccount.rows[0].id],
    );
    await admin.query(
      `INSERT INTO public.questions (
         learning_file_id, question, options, correct_answer,
         grade_level, difficulty, math_topic, source, published
       ) VALUES ($1, $2, $3::JSONB, $4, $5, $6, $7, 'fixed', true)`,
      [syntheticQuestionSet.rows[0].id, 'What is 2 + 2?', JSON.stringify(['3', '4']), '4', 'Grade 4', 'Normal', 'Basic Addition'],
    );
    const syntheticAccounts = [
      { id: adminAccount.rows[0].id, email: 'recovery-admin@invalid.example', role: 'admin' },
      { id: teacherAccount.rows[0].id, email: 'recovery-teacher@invalid.example', role: 'teacher' },
      { id: parentAccount.rows[0].id, email: 'recovery-parent@invalid.example', role: 'parent' },
      { id: studentAccount.rows[0].id, email: 'recovery-student@invalid.example', role: 'student' },
    ];
    for (const account of syntheticAccounts) {
      await admin.query(
        "INSERT INTO public.login_otp_device_skips (user_id, device_id, otp_skipped_until) VALUES ($1, $2, NOW() + INTERVAL '1 day')",
        [account.id, 'synthetic-pre026-' + account.role],
      );
    }
    await admin.query(
      "INSERT INTO public.login_otp_device_skips (user_id, device_id, otp_skipped_until) VALUES ($1, $2, NOW() + INTERVAL '1 day')",
      [initialPasswordAccount.rows[0].id, 'synthetic-pre026-initial-password'],
    );

    await assert.rejects(
      assertStartupSchemaReady(admin),
      /game_progress_save_commits/,
      'normal mode must continue rejecting the pre-026 schema',
    );
    assert.deepEqual(
      await assertPre026LimitedSchemaReady(admin),
      { ready: true, mode: 'pre-026-limited' },
    );

    const authColumns = [
      ['otp_code_hash', 'VARCHAR(128)', 'VARCHAR(127)'],
      ['otp_purpose', 'VARCHAR(40)', 'VARCHAR(39)'],
      ['otp_attempts', 'INTEGER NOT NULL DEFAULT 0', 'BIGINT'],
      ['otp_sent_at', 'TIMESTAMPTZ', 'TIMESTAMP'],
      ['otp_challenge_id', 'VARCHAR(64)', 'VARCHAR(63)'],
    ];
    for (const [column, declaration, wrongType] of authColumns) {
      await t.test('limited readiness rejects missing accounts.' + column, async () => {
        await admin.query('ALTER TABLE public.accounts DROP COLUMN ' + column);
        try {
          await assert.rejects(
            assertPre026LimitedSchemaReady(admin),
            /pre-026 schema or migration ledger contract is not ready/,
          );
        } finally {
          await admin.query('ALTER TABLE public.accounts ADD COLUMN ' + column + ' ' + declaration);
        }
      });
      await t.test('limited readiness rejects malformed accounts.' + column, async () => {
        await admin.query('ALTER TABLE public.accounts ALTER COLUMN ' + column + ' TYPE ' + wrongType);
        try {
          await assert.rejects(
            assertPre026LimitedSchemaReady(admin),
            /pre-026 schema or migration ledger contract is not ready/,
          );
        } finally {
          await admin.query('ALTER TABLE public.accounts ALTER COLUMN ' + column + ' TYPE ' + declaration.split(' NOT NULL')[0]);
        }
      });
    }
    await admin.query(`CREATE UNIQUE INDEX accounts_otp_challenge_id_key
      ON public.accounts(otp_challenge_id) WHERE otp_challenge_id IS NOT NULL`);

    await t.test('limited readiness requires the unique keys used by remembered-device login', async () => {
      await admin.query('ALTER TABLE public.login_otp_device_skips DROP CONSTRAINT login_otp_device_skips_user_device_unique');
      try {
        await assert.rejects(
          assertPre026LimitedSchemaReady(admin),
          /pre-026 schema or migration ledger contract is not ready/,
        );
      } finally {
        await admin.query('ALTER TABLE public.login_otp_device_skips ADD CONSTRAINT login_otp_device_skips_user_device_unique UNIQUE (user_id, device_id)');
      }
    });
    assert.deepEqual(await assertPre026LimitedSchemaReady(admin), { ready: true, mode: 'pre-026-limited' });

    await admin.query('DELETE FROM public.schema_migrations WHERE version = 24');
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    const migration24 = RELEASE_MIGRATIONS.find(({ version }) => version === 24);
    await admin.query(
      'INSERT INTO public.schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
      [24, migration24.file, migrationChecksum(fs.readFileSync(path.join(__dirname, 'migrations', migration24.file), 'utf8'))],
    );

    await admin.query("UPDATE public.schema_migrations SET checksum = repeat('0', 64) WHERE version = 25");
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    const migration25 = RELEASE_MIGRATIONS.find(({ version }) => version === 25);
    const migration25Sql = fs.readFileSync(path.join(__dirname, 'migrations', migration25.file), 'utf8');
    await admin.query('UPDATE public.schema_migrations SET checksum = $1 WHERE version = 25', [migrationChecksum(migration25Sql)]);
    await admin.query('DELETE FROM public.schema_migrations WHERE version = 25');
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    await admin.query(
      'INSERT INTO public.schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
      [25, migration25.file, migrationChecksum(migration25Sql)],
    );
    const migration26 = RELEASE_MIGRATIONS.find(({ version }) => version === 26);
    const migration26Sql = fs.readFileSync(path.join(__dirname, 'migrations', migration26.file), 'utf8');
    await admin.query(
      'INSERT INTO public.schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)',
      [26, migration26.file, migrationChecksum(migration26Sql)],
    );
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    await admin.query('DELETE FROM public.schema_migrations WHERE version = 26');

    await admin.query('CREATE TABLE public.game_progress_save_commits (student_id INTEGER)');
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    await admin.query('DROP TABLE public.game_progress_save_commits');

    await admin.query("CREATE TYPE public.game_progress_save_commits AS ENUM ('synthetic')");
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    await admin.query('DROP TYPE public.game_progress_save_commits');

    await admin.query('CREATE TABLE public.pre026_partial_object_probe (id INTEGER)');
    await admin.query(
      'ALTER TABLE public.pre026_partial_object_probe '
        + 'ADD CONSTRAINT game_progress_save_commits_partial_check CHECK (id > 0)',
    );
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    await admin.query('DROP TABLE public.pre026_partial_object_probe');

    await admin.query('CREATE FUNCTION public.pre026_partial_object_probe_fn() RETURNS trigger '
      + 'LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$');
    await admin.query('CREATE TABLE public.pre026_partial_object_probe (id INTEGER)');
    await admin.query('CREATE TRIGGER game_progress_save_commits_partial_trigger '
      + 'BEFORE INSERT ON public.pre026_partial_object_probe '
      + 'FOR EACH ROW EXECUTE FUNCTION public.pre026_partial_object_probe_fn()');
    await assert.rejects(assertPre026LimitedSchemaReady(admin), /pre-026 schema or migration ledger contract is not ready/);
    await admin.query('DROP TABLE public.pre026_partial_object_probe');
    await admin.query('DROP FUNCTION public.pre026_partial_object_probe_fn()');

    assert.deepEqual(
      await assertPre026LimitedSchemaReady(admin),
      { ready: true, mode: 'pre-026-limited' },
    );

    const roleCollision = await admin.query(
      'SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1',
      [syntheticRuntimeRole],
    );
    assert.equal(roleCollision.rowCount, 0, 'synthetic runtime role name must be unused in this disposable cluster');
    const syntheticRuntimePassword = crypto.randomBytes(32).toString('hex');
    await admin.query(
      `CREATE ROLE ${syntheticRuntimeRole} LOGIN PASSWORD '${syntheticRuntimePassword}' `
        + 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4',
    );
    syntheticRuntimeRoleCreated = true;
    await admin.query(`GRANT CONNECT ON DATABASE tq_pre026_limited_test_ci TO ${syntheticRuntimeRole}`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${syntheticRuntimeRole}`);
    await admin.query(
      `GRANT SELECT ON TABLE ${limitedRuntimeReadTables.map((table) => `public.${table}`).join(', ')} `
        + `TO ${syntheticRuntimeRole}`,
    );
    await admin.query(
      `GRANT SELECT (id, topic_id, grade_level, difficulty, math_topic) `
        + `ON TABLE public.learning_files TO ${syntheticRuntimeRole}`,
    );
    await admin.query(
      `GRANT SELECT (id, learning_file_id, topic_id, math_topic) `
        + `ON TABLE public.questions TO ${syntheticRuntimeRole}`,
    );
    await admin.query(
      `GRANT UPDATE (
         password, must_change_password, temporary_password_issued_at, temporary_password_expires_at,
         otp_code, otp_code_hash, otp_purpose, otp_attempts, otp_sent_at, otp_challenge_id,
         otp_expires_at, status, session_version
       ) ON TABLE public.accounts TO ${syntheticRuntimeRole}`,
    );
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.login_otp_device_skips TO ${syntheticRuntimeRole}`,
    );
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE ON TABLE public.website_sessions TO ${syntheticRuntimeRole}`,
    );
    await admin.query(
      `GRANT USAGE, SELECT ON SEQUENCE public.login_otp_device_skips_id_seq, public.website_sessions_id_seq `
        + `TO ${syntheticRuntimeRole}`,
    );

    const runtimeDatabaseUrl = new URL(databaseUrl);
    runtimeDatabaseUrl.username = syntheticRuntimeRole;
    runtimeDatabaseUrl.password = syntheticRuntimePassword;
    const runtimePrivileges = await admin.query(
      `SELECT role.rolsuper, role.rolcreatedb, role.rolcreaterole, role.rolreplication,
              role.rolbypassrls, role.rolinherit,
              has_schema_privilege(role.rolname, 'public', 'CREATE') AS can_create_in_public,
              has_table_privilege(role.rolname, 'public.announcements', 'SELECT') AS can_read_announcements,
              has_table_privilege(role.rolname, 'public.folders', 'SELECT') AS can_read_folders,
              has_table_privilege(role.rolname, 'public.learning_files', 'SELECT') AS can_read_learning_files,
              has_table_privilege(role.rolname, 'public.questions', 'SELECT') AS can_read_questions,
              has_table_privilege(role.rolname, 'public.admin_audit_logs', 'SELECT') AS can_read_admin_audit_logs,
              has_column_privilege(role.rolname, 'public.learning_files', 'id', 'SELECT') AS can_read_learning_file_id,
              has_column_privilege(role.rolname, 'public.learning_files', 'topic_id', 'SELECT') AS can_read_learning_file_topic,
              has_column_privilege(role.rolname, 'public.learning_files', 'grade_level', 'SELECT') AS can_read_learning_file_grade,
              has_column_privilege(role.rolname, 'public.learning_files', 'difficulty', 'SELECT') AS can_read_learning_file_difficulty,
              has_column_privilege(role.rolname, 'public.learning_files', 'math_topic', 'SELECT') AS can_read_learning_file_math_topic,
              has_column_privilege(role.rolname, 'public.learning_files', 'file_url', 'SELECT') AS can_read_learning_file_url,
              has_column_privilege(role.rolname, 'public.learning_files', 'source_file_bytes', 'SELECT') AS can_read_learning_file_bytes,
              has_column_privilege(role.rolname, 'public.questions', 'id', 'SELECT') AS can_read_question_id,
              has_column_privilege(role.rolname, 'public.questions', 'learning_file_id', 'SELECT') AS can_read_question_learning_file_id,
              has_column_privilege(role.rolname, 'public.questions', 'topic_id', 'SELECT') AS can_read_question_topic,
              has_column_privilege(role.rolname, 'public.questions', 'math_topic', 'SELECT') AS can_read_question_math_topic,
              has_column_privilege(role.rolname, 'public.questions', 'question', 'SELECT') AS can_read_question_text,
              has_column_privilege(role.rolname, 'public.questions', 'correct_answer', 'SELECT') AS can_read_question_answer,
              has_column_privilege(role.rolname, 'public.questions', 'options', 'SELECT') AS can_read_question_options,
              has_table_privilege(role.rolname, 'public.accounts', 'INSERT') AS can_insert_accounts,
              has_table_privilege(role.rolname, 'public.accounts', 'DELETE') AS can_delete_accounts,
              has_column_privilege(role.rolname, 'public.accounts', 'otp_attempts', 'UPDATE') AS can_update_otp_state,
              has_column_privilege(role.rolname, 'public.accounts', 'role', 'UPDATE') AS can_update_account_role,
              has_table_privilege(role.rolname, 'public.student_game_progress', 'INSERT') AS can_insert_progress,
              has_table_privilege(role.rolname, 'public.student_game_progress', 'UPDATE') AS can_update_progress,
              has_table_privilege(role.rolname, 'public.student_game_progress', 'DELETE') AS can_delete_progress,
              has_table_privilege(role.rolname, 'public.website_sessions', 'INSERT') AS can_insert_sessions,
              has_table_privilege(role.rolname, 'public.website_sessions', 'UPDATE') AS can_update_sessions,
              has_table_privilege(role.rolname, 'public.login_otp_device_skips', 'DELETE') AS can_delete_otp_device_skips,
              has_sequence_privilege(role.rolname, 'public.accounts_id_seq', 'USAGE') AS can_insert_accounts_by_sequence,
              has_sequence_privilege(role.rolname, 'public.website_sessions_id_seq', 'USAGE') AS can_insert_sessions_by_sequence
       FROM pg_catalog.pg_roles role WHERE role.rolname = $1`,
      [syntheticRuntimeRole],
    );
    assert.equal(runtimePrivileges.rowCount, 1);
    assert.deepEqual(runtimePrivileges.rows[0], {
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      rolinherit: false,
      can_create_in_public: false,
      can_read_announcements: false,
      can_read_folders: false,
      can_read_learning_files: false,
      can_read_questions: false,
      can_read_admin_audit_logs: false,
      can_read_learning_file_id: true,
      can_read_learning_file_topic: true,
      can_read_learning_file_grade: true,
      can_read_learning_file_difficulty: true,
      can_read_learning_file_math_topic: true,
      can_read_learning_file_url: false,
      can_read_learning_file_bytes: false,
      can_read_question_id: true,
      can_read_question_learning_file_id: true,
      can_read_question_topic: true,
      can_read_question_math_topic: true,
      can_read_question_text: false,
      can_read_question_answer: false,
      can_read_question_options: false,
      can_insert_accounts: false,
      can_delete_accounts: false,
      can_update_otp_state: true,
      can_update_account_role: false,
      can_insert_progress: false,
      can_update_progress: false,
      can_delete_progress: false,
      can_insert_sessions: true,
      can_update_sessions: true,
      can_delete_otp_device_skips: true,
      can_insert_accounts_by_sequence: false,
      can_insert_sessions_by_sequence: true,
    }, 'synthetic runtime role must have scoped monitoring reads, auth/session writes, and no elevated role attributes');
    const runtimeMemberships = await admin.query(
      `SELECT COUNT(*)::integer AS count FROM pg_catalog.pg_auth_members
       WHERE roleid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1)
          OR member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1)`,
      [syntheticRuntimeRole],
    );
    assert.equal(runtimeMemberships.rows[0].count, 0, 'synthetic runtime role must have no role memberships');

    process.env.NODE_ENV = 'test';
    process.env.CI = 'true';
    process.env.DATABASE_URL = runtimeDatabaseUrl.toString();
    process.env.DB_SSL = 'false';
    process.env.TQ_PRE026_LIMITED_MODE = PRE026_LIMITED_MODE_SENTINEL;
    const syntheticJwtSecret = 'synthetic-limited-mode-test-only';
    process.env.JWT_SECRET = syntheticJwtSecret;
    process.env.OTP_MAX_ATTEMPTS = '3';
    process.env.OTP_ATTEMPT_COOLDOWN_MS = '100';
    process.env.OTP_RESEND_COOLDOWN_MS = '100';
    emailDeliveryModule = require('./emailDelivery.utils');
    originalSendEmailWithProviders = emailDeliveryModule.sendEmailWithProviders;
    let latestSyntheticOtpCode = null;
    emailDeliveryModule.sendEmailWithProviders = async ({ message }) => {
      if (message?.to !== 'recovery-student@invalid.example') return { sent: false };
      const code = String(message?.html || '').match(/>(\d{6})<\/p>/)?.[1] || null;
      if (!code) return { sent: false };
      latestSyntheticOtpCode = code;
      return { sent: true, provider: 'synthetic-test' };
    };
    delete require.cache[serverModulePath];
    delete require.cache[dbModulePath];
    const application = require('./server');
    appPool = require('./database/db');
    await application.schemaReady;
    const appIdentity = await appPool.query(
      'SELECT current_user AS role_name, current_database() AS database_name, '
        + "inet_server_addr()::text AS server_address, inet_server_port() AS server_port, "
        + "current_setting('is_superuser') AS is_superuser",
    );
    assert.equal(appIdentity.rows[0].role_name, syntheticRuntimeRole);
    assert.equal(appIdentity.rows[0].database_name, 'tq_pre026_limited_test_ci');
    assert.ok(appIdentity.rows[0].server_address, 'synthetic PostgreSQL identity probe returns its server address');
    assert.equal(
      appIdentity.rows[0].server_port,
      Number(new URL(databaseUrl).port || 5432),
      'synthetic PostgreSQL identity reports the expected server port',
    );
    assert.equal(appIdentity.rows[0].is_superuser, 'off');

    listener = application.app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      listener.once('listening', resolve);
      listener.once('error', reject);
    });
    const address = listener.address();
    const origin = 'http://127.0.0.1:' + address.port;
    const loginWithSyntheticCredentials = async (account) => {
      const response = await fetch(origin + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: account.email,
          password: syntheticPassword,
          deviceId: account.deviceId || 'synthetic-pre026-' + account.role,
        }),
      });
      const payload = await response.json();
      assert.equal(response.status, 200, account.role + ' actual password login succeeds on the synthetic database');
      assert.equal(payload.success, true);
      assert.equal(payload.user.role, account.role);
      assert.equal(typeof payload.rememberToken, 'string');
      const headers = { Authorization: 'Bearer ' + payload.rememberToken };
      const validation = await fetch(origin + '/api/session/validate', { headers });
      assert.equal(validation.status, 200, account.role + ' server-issued session validates');
      assert.equal((await validation.json()).user.role, account.role);
      return { headers, token: payload.rememberToken, payload };
    };

    const wrongPassword = await fetch(origin + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'recovery-admin@invalid.example',
        password: 'incorrect-synthetic-password',
        deviceId: 'synthetic-pre026-admin',
      }),
    });
    assert.equal(wrongPassword.status, 401, 'the actual login route rejects a wrong synthetic password');

    const adminLogin = await loginWithSyntheticCredentials(syntheticAccounts[0]);
    const teacherLogin = await loginWithSyntheticCredentials(syntheticAccounts[1]);
    const parentLogin = await loginWithSyntheticCredentials(syntheticAccounts[2]);
    const studentLogin = await loginWithSyntheticCredentials(syntheticAccounts[3]);
    const initialPasswordLogin = await loginWithSyntheticCredentials({
      email: 'initial-password@invalid.example',
      role: 'admin',
      deviceId: 'synthetic-pre026-initial-password',
    });
    assert.equal(initialPasswordLogin.payload.mustChangePassword, true);
    assert.equal(initialPasswordLogin.payload.requiresInitialPasswordSetup, true);
    const initialPasswordResponse = await fetch(origin + '/api/account/initial-password', {
      method: 'POST',
      headers: {
        ...initialPasswordLogin.headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ newPassword: 'Synthetic-Initial-New-Password' }),
    });
    assert.equal(initialPasswordResponse.status, 200, 'initial password setup remains usable for a temporary-password account');
    const initialPasswordPayload = await initialPasswordResponse.json();
    assert.equal(initialPasswordPayload.success, true);
    assert.equal(initialPasswordPayload.user.requiresInitialPasswordSetup, false);
    const initialPasswordStored = await admin.query('SELECT password, must_change_password FROM public.accounts WHERE id = $1', [initialPasswordAccount.rows[0].id]);
    assert.equal(initialPasswordStored.rows[0].must_change_password, false);
    assert.equal(await bcrypt.compare('Synthetic-Initial-New-Password', initialPasswordStored.rows[0].password), true);
    const initialPasswordOldSession = await fetch(origin + '/api/session/validate', { headers: initialPasswordLogin.headers });
    assert.equal(initialPasswordOldSession.status, 401, 'initial password setup revokes the temporary session');
    const adminHeaders = adminLogin.headers;
    const teacherHeaders = teacherLogin.headers;
    const parentHeaders = parentLogin.headers;

    const statusResponse = await fetch(origin + '/api/recovery-status');
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.mode, 'pre-026-limited');
    assert.equal(status.capabilities.mobileGameOnline, false);
    assert.equal(status.capabilities.progressSaving, false);
    assert.equal(status.capabilities.aiGeneration, false);
    assert.equal(status.capabilities.aiCacheWrites, false);
    assert.equal(status.capabilities.gameResultAndActivityWrites, false);
    assert.equal(status.capabilities.gameProfileAndQuestionReads, false);
    assert.equal(status.capabilities.playtimeTracking, false);
    assert.equal(status.capabilities.mobileGameLeaderboard, false);

    const sessionResponse = await fetch(origin + '/api/session/validate', { headers: adminHeaders });
    assert.equal(sessionResponse.status, 200, 'actual synthetic Admin login session remains usable');
    const accountsResponse = await fetch(origin + '/api/accounts', { headers: adminHeaders });
    assert.equal(accountsResponse.status, 200, 'Admin account monitoring route executes on pre-026 schema');
    const accountRows = await accountsResponse.json();
    const visibleSyntheticAccount = accountRows.find((row) => row.email === 'recovery-admin@invalid.example');
    assert.ok(visibleSyntheticAccount);
    assert.equal(Object.hasOwn(visibleSyntheticAccount, 'password'), false, 'account serialization never exposes credential columns');

    const ownProfileResponse = await fetch(origin + '/api/user/' + adminAccount.rows[0].id, { headers: adminHeaders });
    assert.equal(ownProfileResponse.status, 200, 'authenticated profile reads remain usable');
    assert.equal(Object.hasOwn(await ownProfileResponse.json(), 'password'), false);
    const studentOwnProfile = await fetch(origin + '/api/user/' + studentAccount.rows[0].id, {
      headers: studentLogin.headers,
    });
    assert.equal(studentOwnProfile.status, 200, 'Student may read the Student own profile');
    assert.equal(Object.hasOwn(await studentOwnProfile.json(), 'password'), false);
    const studentOtherProfile = await fetch(origin + '/api/user/' + unrelatedStudentAccount.rows[0].id, {
      headers: studentLogin.headers,
    });
    assert.equal(studentOtherProfile.status, 403, 'Student cannot read another Student profile');

    const directoryResponse = await fetch(origin + '/api/admin/id-directory', { headers: adminHeaders });
    assert.equal(directoryResponse.status, 200, 'Admin ID directory read executes on pre-026 schema');
    const directory = await directoryResponse.json();
    assert.equal(directory.students.some((row) => row.id === studentAccount.rows[0].id), true);

    const archivedStudentsResponse = await fetch(origin + '/api/admin/student-accounts?archived=false', { headers: adminHeaders });
    assert.equal(archivedStudentsResponse.status, 200, 'Admin Student account list executes on pre-026 schema');

    const managedChildrenResponse = await fetch(origin + '/api/accounts/' + parentAccount.rows[0].id + '/children', { headers: adminHeaders });
    assert.equal(managedChildrenResponse.status, 200, 'Admin Parent-child account read executes on pre-026 schema');
    const managedChildren = await managedChildrenResponse.json();
    assert.equal(managedChildren.children.some((row) => row.student_id === studentAccount.rows[0].id), true);

    const teacherAssignmentsResponse = await fetch(
      origin + '/api/teacher-class-assignments?teacherId=' + teacherAccount.rows[0].id,
      { headers: adminHeaders },
    );
    assert.equal(teacherAssignmentsResponse.status, 200, 'Admin class-assignment read executes on pre-026 schema');

    const curriculumResponse = await fetch(origin + '/api/curriculum/registry', { headers: adminHeaders });
    assert.equal(curriculumResponse.status, 200, 'Admin curriculum registry remains available');

    const studentsResponse = await fetch(origin + '/api/students', { headers: adminHeaders });
    assert.equal(studentsResponse.status, 200, 'Student dashboard query executes on pre-026 schema');
    const students = await studentsResponse.json();
    assert.equal(students.some((row) => row.id === studentAccount.rows[0].id), true);

    const progressResponse = await fetch(origin + '/api/students/progress', { headers: adminHeaders });
    assert.equal(progressResponse.status, 200, 'Student Progress monitoring route executes on pre-026 schema');

    const teacherDashboardResponse = await fetch(origin + '/api/students/progress?lifecycle=active', { headers: teacherHeaders });
    assert.equal(teacherDashboardResponse.status, 200, 'Teacher dashboard progress route executes on pre-026 schema');
    const teacherProgressRows = await teacherDashboardResponse.json();
    assert.equal(teacherProgressRows.some((row) => row.student_id === studentAccount.rows[0].id), true);
    assert.equal(teacherProgressRows.some((row) => row.student_id === unrelatedStudentAccount.rows[0].id), false,
      'Teacher monitoring excludes a Student outside the assigned class');

    const parentChildrenResponse = await fetch(origin + '/api/parent/children', { headers: parentHeaders });
    assert.equal(parentChildrenResponse.status, 200, 'Parent-linked monitoring route executes on pre-026 schema');
    const parentChildren = await parentChildrenResponse.json();
    assert.equal(parentChildren.children.some((row) => row.id === studentAccount.rows[0].id), true);
    assert.equal(parentChildren.children.some((row) => row.id === unrelatedStudentAccount.rows[0].id), false,
      'Parent monitoring excludes unrelated synthetic Students');
    const linkedChildTopics = await fetch(
      origin + '/api/parent/children/' + studentAccount.rows[0].id + '/topics',
      { headers: parentHeaders },
    );
    assert.equal(linkedChildTopics.status, 200, 'Parent may read linked-child topic history');
    const unrelatedChildTopics = await fetch(
      origin + '/api/parent/children/' + unrelatedStudentAccount.rows[0].id + '/topics',
      { headers: parentHeaders },
    );
    assert.equal(unrelatedChildTopics.status, 403, 'Parent cannot read unlinked Student topic history');
    const parentAnalyticsResponse = await fetch(origin + '/api/analytics/overview', { headers: parentHeaders });
    assert.equal(parentAnalyticsResponse.status, 200, 'Parent analytics dashboard route executes on pre-026 schema');

    const studentAdminDirectoryResponse = await fetch(origin + '/api/admin/id-directory', {
      headers: studentLogin.headers,
    });
    assert.equal(studentAdminDirectoryResponse.status, 403, 'Student session cannot access an Admin-only directory');
    const studentParentChildrenResponse = await fetch(origin + '/api/parent/children', {
      headers: studentLogin.headers,
    });
    assert.equal(studentParentChildrenResponse.status, 403, 'Student session cannot access Parent monitoring');

    const gameProfileResponse = await fetch(origin + '/api/game/profile/check/91234567?parent_id=864209');
    assert.equal(gameProfileResponse.status, 503, 'Limited mode denies unauthenticated mobile profile lookup');
    const blockedProfileBody = await gameProfileResponse.text();
    assert.match(blockedProfileBody, /PRE026_RECOVERY_MAINTENANCE/);
    assert.equal(blockedProfileBody.includes('Synthetic Recovery Student'), false);
    assert.equal(blockedProfileBody.includes('91234567'), false);

    const authenticatedGameProfileResponse = await fetch(
      origin + '/api/game/profile/check/91234567?parent_id=864209',
      { headers: parentHeaders },
    );
    assert.equal(authenticatedGameProfileResponse.status, 503,
      'Limited mode denies mobile profile lookup even with an authenticated Parent Website session');
    const authenticatedBlockedProfileBody = await authenticatedGameProfileResponse.text();
    assert.match(authenticatedBlockedProfileBody, /PRE026_RECOVERY_MAINTENANCE/);
    assert.equal(authenticatedBlockedProfileBody.includes('Synthetic Recovery Student'), false);
    assert.equal(authenticatedBlockedProfileBody.includes('91234567'), false);

    const gameParentValidation = await fetch(origin + '/api/game/parent/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent_id: '864209' }),
    });
    assert.equal(gameParentValidation.status, 503, 'Limited mode denies unauthenticated Parent ID validation');
    const blockedParentBody = await gameParentValidation.text();
    assert.match(blockedParentBody, /PRE026_RECOVERY_MAINTENANCE/);
    assert.equal(blockedParentBody.includes('Synthetic Recovery Parent'), false);
    assert.equal(blockedParentBody.includes('864209'), false);

    const authenticatedParentValidation = await fetch(origin + '/api/game/parent/validate', {
      method: 'POST',
      headers: { ...parentHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent_id: '864209' }),
    });
    assert.equal(authenticatedParentValidation.status, 503,
      'Limited mode denies mobile Parent ID validation even with an authenticated Parent Website session');
    const authenticatedBlockedParentBody = await authenticatedParentValidation.text();
    assert.match(authenticatedBlockedParentBody, /PRE026_RECOVERY_MAINTENANCE/);
    assert.equal(authenticatedBlockedParentBody.includes('Synthetic Recovery Parent'), false);
    assert.equal(authenticatedBlockedParentBody.includes('864209'), false);

    const learningCycleResponse = await fetch(origin + '/api/game/learning-cycle/91234567?parent_id=864209');
    assert.equal(learningCycleResponse.status, 503, 'Limited mode denies unauthenticated learning-cycle lookup');
    assert.match(await learningCycleResponse.text(), /PRE026_RECOVERY_MAINTENANCE/);

    const authenticatedLearningCycleResponse = await fetch(
      origin + '/api/game/learning-cycle/91234567?parent_id=864209',
      { headers: parentHeaders },
    );
    assert.equal(authenticatedLearningCycleResponse.status, 503,
      'Limited mode denies mobile learning-cycle lookup even with an authenticated Parent Website session');
    const authenticatedBlockedLearningCycleBody = await authenticatedLearningCycleResponse.text();
    assert.match(authenticatedBlockedLearningCycleBody, /PRE026_RECOVERY_MAINTENANCE/);
    assert.equal(authenticatedBlockedLearningCycleBody.includes('Synthetic Recovery Student'), false);
    assert.equal(authenticatedBlockedLearningCycleBody.includes('91234567'), false);

    const gameQuestionsResponse = await fetch(origin + '/api/game/questions?grade=Grade%204&difficulty=Normal');
    assert.equal(gameQuestionsResponse.status, 503, 'Limited mode denies unrelated Mobile Game content routes');
    const blockedQuestionsBody = await gameQuestionsResponse.text();
    assert.match(blockedQuestionsBody, /PRE026_RECOVERY_MAINTENANCE/);
    assert.equal(blockedQuestionsBody.includes('Synthetic Recovery Question'), false);
    const questionSetAfterRead = await admin.query(
      'SELECT last_fetched_at FROM public.learning_files WHERE id = $1',
      [syntheticQuestionSet.rows[0].id],
    );
    assert.equal(
      questionSetAfterRead.rows[0].last_fetched_at.toISOString(),
      syntheticQuestionSet.rows[0].last_fetched_at.toISOString(),
      'blocked limited-mode Mobile Game routes do not write fetched metadata',
    );

    const heartbeatResponse = await fetch(origin + '/api/session/heartbeat', {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(heartbeatResponse.status, 200, 'authenticated Website session heartbeat remains usable');

    const maximumOtpAttempts = getOtpMaxAttempts(process.env);
    const otpLoginResponse = await fetch(origin + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'recovery-student@invalid.example',
        password: syntheticPassword,
        deviceId: 'untrusted-synthetic-device',
      }),
    });
    assert.equal(otpLoginResponse.status, 200, 'password login enters the actual synthetic OTP challenge flow');
    const otpLoginPayload = await otpLoginResponse.json();
    assert.equal(otpLoginPayload.success, true);
    assert.equal(otpLoginPayload.step, 2);
    assert.equal(otpLoginPayload.emailSent, true, 'synthetic OTP delivery is handled by the in-process test adapter');
    assert.equal(typeof otpLoginPayload.challengeId, 'string');
    assert.match(latestSyntheticOtpCode || '', /^\d{6}$/);

    const legacyVerifyResponse = await fetch(origin + '/api/login/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: studentAccount.rows[0].id, otp: latestSyntheticOtpCode }),
    });
    assert.equal(legacyVerifyResponse.status, 400, 'limited mode rejects OTP verification without a challenge binding');
    assert.equal((await legacyVerifyResponse.json()).code, 'OTP_CHALLENGE_REQUIRED');

    const legacyResendResponse = await fetch(origin + '/api/login/resend-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: studentAccount.rows[0].id }),
    });
    assert.equal(legacyResendResponse.status, 400, 'limited mode rejects OTP resend without a challenge binding');
    assert.equal((await legacyResendResponse.json()).code, 'OTP_CHALLENGE_REQUIRED');
    const challengeAfterLegacyCalls = await admin.query(
      'SELECT otp_attempts, otp_challenge_id FROM public.accounts WHERE id = $1',
      [studentAccount.rows[0].id],
    );
    assert.equal(challengeAfterLegacyCalls.rows[0].otp_attempts, 0, 'unbound legacy attempts do not change OTP lock state');
    assert.equal(challengeAfterLegacyCalls.rows[0].otp_challenge_id, otpLoginPayload.challengeId,
      'unbound legacy resend cannot replace the current challenge');

    const wrongOtp = latestSyntheticOtpCode === '999999' ? '000000' : '999999';
    for (let attempt = 1; attempt <= maximumOtpAttempts; attempt += 1) {
      const invalidOtpResponse = await fetch(origin + '/api/login/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: otpLoginPayload.challengeId, otp: wrongOtp }),
      });
      assert.equal(invalidOtpResponse.status, attempt === maximumOtpAttempts ? 429 : 401,
        'incorrect OTP attempt ' + attempt + ' follows the configured lockout threshold');
    }
    const invalidOtpState = await admin.query('SELECT otp_attempts FROM public.accounts WHERE id = $1', [studentAccount.rows[0].id]);
    assert.equal(invalidOtpState.rows[0].otp_attempts, maximumOtpAttempts, 'incorrect OTPs stop at the configured attempt limit');
    const throttledCorrectOtp = await fetch(origin + '/api/login/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: otpLoginPayload.challengeId, otp: latestSyntheticOtpCode }),
    });
    assert.equal(throttledCorrectOtp.status, 429, 'a correct OTP cannot bypass the active attempt lockout');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const resendOtpResponse = await fetch(origin + '/api/login/resend-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: otpLoginPayload.challengeId }),
    });
    assert.equal(resendOtpResponse.status, 200, 'OTP resend becomes available after the configured synthetic cooldown');
    const resendOtpPayload = await resendOtpResponse.json();
    assert.equal(resendOtpPayload.emailSent, true);
    assert.notEqual(resendOtpPayload.challengeId, otpLoginPayload.challengeId);
    const verifiedOtpCode = latestSyntheticOtpCode;
    const validOtpResponse = await fetch(origin + '/api/login/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: resendOtpPayload.challengeId, otp: verifiedOtpCode }),
    });
    assert.equal(validOtpResponse.status, 200, 'OTP verification accepts the resent synthetic challenge');
    const validOtpPayload = await validOtpResponse.json();
    assert.equal(validOtpPayload.success, true);
    const otpSessionValidation = await fetch(origin + '/api/session/validate', {
      headers: { Authorization: 'Bearer ' + validOtpPayload.rememberToken },
    });
    assert.equal(otpSessionValidation.status, 200, 'successful OTP verification issues a usable server session');
    const consumedOtpState = await admin.query(
      'SELECT otp_code_hash, otp_challenge_id, otp_expires_at FROM public.accounts WHERE id = $1',
      [studentAccount.rows[0].id],
    );
    assert.equal(consumedOtpState.rows[0].otp_code_hash, null);
    assert.equal(consumedOtpState.rows[0].otp_challenge_id, null);
    assert.equal(consumedOtpState.rows[0].otp_expires_at, null);

    const parentTokenPayload = jwt.verify(parentLogin.token, syntheticJwtSecret);
    const expireParentSession = await admin.query(
      `UPDATE public.website_sessions
       SET created_at = NOW() - INTERVAL '2 minutes',
           expires_at = NOW() - INTERVAL '1 minute'
       WHERE account_id = $1 AND credential_hash = $2`,
      [parentAccount.rows[0].id, hashSessionCredential(parentTokenPayload.websiteSessionCredential)],
    );
    assert.equal(expireParentSession.rowCount, 1, 'synthetic session expiry fixture targets exactly one session');
    const expiredSessionState = await admin.query(
      `SELECT created_at < expires_at AS ordered, expires_at < NOW() AS expired
       FROM public.website_sessions WHERE account_id = $1 AND credential_hash = $2`,
      [parentAccount.rows[0].id, hashSessionCredential(parentTokenPayload.websiteSessionCredential)],
    );
    assert.deepEqual(expiredSessionState.rows, [{ ordered: true, expired: true }]);
    const expiredParentSession = await fetch(origin + '/api/session/validate', { headers: parentHeaders });
    assert.equal(expiredParentSession.status, 401, 'session validation rejects a database-expired session');

    const blockedProgress = await fetch(origin + '/api/game/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal(blockedProgress.status, 503);
    assert.equal((await blockedProgress.json()).code, 'PRE026_RECOVERY_MAINTENANCE');

    const blockedAnnouncements = await fetch(origin + '/api/announcements?target_role=admin');
    assert.equal(blockedAnnouncements.status, 503,
      'limited mode must block unauthenticated reads of role-targeted announcements');
    assert.equal((await blockedAnnouncements.json()).code, 'PRE026_RECOVERY_MAINTENANCE');

    const forbiddenBusinessWrites = [
      '/api/accounts',
      '/api/reset-password/send-code',
      '/api/game/result',
      '/api/game/activity',
      '/api/activity-logs',
      '/api/student-progress/1/ai-insight',
      '/api/student-progress/bulk/reset',
      '/api/student-progress/1/reset',
      '/api/playtime/start',
      '/api/playtime/heartbeat',
      '/api/playtime/end',
      '/api/game/leaderboard',
    ];
    const expiredPlaytimeFixture = await admin.query(
      `INSERT INTO public.playtime_sessions (
         student_id, parent_id, student_name, status, start_time,
         server_started_at, expires_at, last_heartbeat_at, end_time,
         total_playtime_seconds, total_playtime_minutes
       ) VALUES (
         $1, '864209', 'Synthetic Recovery Student', 'Playing',
         NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes',
         NOW() - INTERVAL '1 minute', NOW() - INTERVAL '2 minutes',
         NULL, 0, 0
       ) RETURNING id`,
      [studentAccount.rows[0].id],
    );
    const expiredPlaytimeId = expiredPlaytimeFixture.rows[0].id;
    const expiredPlaytimeBefore = await admin.query(
      `SELECT status, start_time, server_started_at, expires_at,
              last_heartbeat_at, end_time, total_playtime_seconds,
              total_playtime_minutes, updated_at
         FROM public.playtime_sessions WHERE id = $1`,
      [expiredPlaytimeId],
    );
    assert.equal(expiredPlaytimeBefore.rows[0].status, 'Playing');
    assert.equal(expiredPlaytimeBefore.rows[0].end_time, null);
    assert.equal(expiredPlaytimeBefore.rows[0].expires_at <= new Date(), true,
      'synthetic playtime fixture is expired and would be reconciled by the normal list handler');

    const blockedPlaytimeList = await fetch(origin + '/api/playtime');
    assert.equal(blockedPlaytimeList.status, 503,
      'limited mode blocks the playtime list before its reconciliation side effect');
    assert.equal((await blockedPlaytimeList.json()).code, 'PRE026_RECOVERY_MAINTENANCE');
    const expiredPlaytimeAfter = await admin.query(
      `SELECT status, start_time, server_started_at, expires_at,
              last_heartbeat_at, end_time, total_playtime_seconds,
              total_playtime_minutes, updated_at
         FROM public.playtime_sessions WHERE id = $1`,
      [expiredPlaytimeId],
    );
    assert.deepEqual(expiredPlaytimeAfter.rows, expiredPlaytimeBefore.rows,
      'denied playtime list does not reconcile or change an expired synthetic session');

    const beforeForbiddenWrites = await admin.query(
      `SELECT
         (SELECT COUNT(*)::text FROM public.accounts) AS accounts,
         (SELECT COUNT(*)::text FROM public.game_results) AS game_results,
         (SELECT COUNT(*)::text FROM public.activity_logs) AS activity_logs,
         (SELECT COUNT(*)::text FROM public.student_quest_milestones) AS quest_milestones,
         (SELECT COUNT(*)::text FROM public.student_game_progress) AS game_progress,
         (SELECT COUNT(*)::text FROM public.playtime_sessions) AS playtime_sessions`,
    );
    for (const route of forbiddenBusinessWrites) {
      const blocked = await fetch(origin + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      });
      assert.equal(blocked.status, 503, route + ' must be blocked before route or JSON-body processing');
      assert.equal((await blocked.json()).code, 'PRE026_RECOVERY_MAINTENANCE');
    }
    const afterForbiddenWrites = await admin.query(
      `SELECT
         (SELECT COUNT(*)::text FROM public.accounts) AS accounts,
         (SELECT COUNT(*)::text FROM public.game_results) AS game_results,
         (SELECT COUNT(*)::text FROM public.activity_logs) AS activity_logs,
         (SELECT COUNT(*)::text FROM public.student_quest_milestones) AS quest_milestones,
         (SELECT COUNT(*)::text FROM public.student_game_progress) AS game_progress,
         (SELECT COUNT(*)::text FROM public.playtime_sessions) AS playtime_sessions`,
    );
    assert.deepEqual(afterForbiddenWrites.rows, beforeForbiddenWrites.rows, 'blocked writes leave synthetic business-data row counts unchanged');

    const blockedLeaderboard = await fetch(origin + '/api/game/leaderboard');
    assert.equal(blockedLeaderboard.status, 503);

    const receiptTable = await admin.query(
      "SELECT pg_catalog.to_regclass('public.game_progress_save_commits') AS receipt_table",
    );
    assert.equal(receiptTable.rows[0].receipt_table, null);

    const logoutResponse = await fetch(origin + '/api/logout-status', {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(logoutResponse.status, 200);
    assert.equal((await logoutResponse.json()).current_session_revoked, true, 'logout revokes the active synthetic session');
    const revokedAdminSession = await fetch(origin + '/api/session/validate', { headers: adminHeaders });
    assert.equal(revokedAdminSession.status, 401, 'revoked Admin session cannot be reused');
    console.log('PASS: authenticated Admin and Parent Website monitoring works; mobile profile, Parent validation, learning-cycle, and game-content routes remain blocked in synthetic pre-026 limited mode.');
  });
}
