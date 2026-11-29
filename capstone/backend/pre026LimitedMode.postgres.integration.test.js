'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
  const jwt = require('jsonwebtoken');

  test('PG pre-026 schema starts only explicit limited mode and quarantines 026-dependent writes', async (t) => {
    assert.equal(process.env.NODE_ENV, 'test');
    assert.equal(process.env.CI, 'true');
    const admin = new Pool({ connectionString: databaseUrl });
    const originalDatabaseUrl = process.env.DATABASE_URL;
    const originalDbSsl = process.env.DB_SSL;
    const originalLimitedMode = process.env.TQ_PRE026_LIMITED_MODE;
    const originalJwtSecret = process.env.JWT_SECRET;
    const dbModulePath = require.resolve('./database/db');
    const serverModulePath = require.resolve('./server');
    let listener = null;
    let appPool = null;

    t.after(async () => {
      if (listener) {
        listener.closeAllConnections?.();
        await new Promise((resolve) => listener.close(resolve));
      }
      const cachedPool = require.cache[dbModulePath]?.exports;
      await appPool?.end().catch(() => {});
      if (cachedPool && cachedPool !== appPool) await cachedPool.end().catch(() => {});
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

    const adminAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role) "
        + "VALUES ('Synthetic Recovery Admin', 'recovery-admin@invalid.example', 'synthetic-only', 'admin') RETURNING id",
    );
    const teacherAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, employee_id) "
        + "VALUES ('Synthetic Recovery Teacher', 'recovery-teacher@invalid.example', 'synthetic-only', 'teacher', 'TQTEST001') RETURNING id",
    );
    const parentAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, parent_id) "
        + "VALUES ('Synthetic Recovery Parent', 'recovery-parent@invalid.example', 'synthetic-only', 'parent', '864209') RETURNING id",
    );
    const studentAccount = await admin.query(
      "INSERT INTO public.accounts (name, email, password, role, game_student_id, grade_level, section) "
        + "VALUES ('Synthetic Recovery Student', 'recovery-student@invalid.example', 'synthetic-only', 'student', '91234567', 'Grade 4', 'Synthetic') RETURNING id",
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

    await assert.rejects(
      assertStartupSchemaReady(admin),
      /game_progress_save_commits/,
      'normal mode must continue rejecting the pre-026 schema',
    );
    assert.deepEqual(
      await assertPre026LimitedSchemaReady(admin),
      { ready: true, mode: 'pre-026-limited' },
    );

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

    process.env.NODE_ENV = 'test';
    process.env.CI = 'true';
    process.env.DATABASE_URL = databaseUrl;
    process.env.DB_SSL = 'false';
    process.env.TQ_PRE026_LIMITED_MODE = PRE026_LIMITED_MODE_SENTINEL;
    process.env.JWT_SECRET = 'synthetic-limited-mode-test-only';
    delete require.cache[serverModulePath];
    delete require.cache[dbModulePath];
    const application = require('./server');
    appPool = require('./database/db');
    await application.schemaReady;

    listener = application.app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      listener.once('listening', resolve);
      listener.once('error', reject);
    });
    const address = listener.address();
    const origin = 'http://127.0.0.1:' + address.port;
    const tokenFor = (accountId, role, email) => jwt.sign({
      userId: accountId,
      role,
      email,
      sessionVersion: 0,
      sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const adminHeaders = {
      Authorization: 'Bearer ' + tokenFor(adminAccount.rows[0].id, 'admin', 'recovery-admin@invalid.example'),
    };
    const parentHeaders = {
      Authorization: 'Bearer ' + tokenFor(parentAccount.rows[0].id, 'parent', 'recovery-parent@invalid.example'),
    };
    const teacherHeaders = {
      Authorization: 'Bearer ' + tokenFor(teacherAccount.rows[0].id, 'teacher', 'recovery-teacher@invalid.example'),
    };

    const statusResponse = await fetch(origin + '/api/recovery-status');
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.mode, 'pre-026-limited');
    assert.equal(status.capabilities.progressSaving, false);
    assert.equal(status.capabilities.aiGeneration, false);
    assert.equal(status.capabilities.mobileGameLeaderboard, false);

    const sessionResponse = await fetch(origin + '/api/session/validate', { headers: adminHeaders });
    assert.equal(sessionResponse.status, 200, 'synthetic authenticated admin session remains usable');
    const accountsResponse = await fetch(origin + '/api/accounts', { headers: adminHeaders });
    assert.equal(accountsResponse.status, 200, 'Admin account monitoring route executes on pre-026 schema');
    const accountRows = await accountsResponse.json();
    const visibleSyntheticAccount = accountRows.find((row) => row.email === 'recovery-admin@invalid.example');
    assert.ok(visibleSyntheticAccount);
    assert.equal(Object.hasOwn(visibleSyntheticAccount, 'password'), false, 'account serialization never exposes credential columns');

    const ownProfileResponse = await fetch(origin + '/api/user/' + adminAccount.rows[0].id, { headers: adminHeaders });
    assert.equal(ownProfileResponse.status, 200, 'authenticated profile reads remain usable');
    assert.equal(Object.hasOwn(await ownProfileResponse.json(), 'password'), false);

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
    assert.equal((await teacherDashboardResponse.json()).some((row) => row.student_id === studentAccount.rows[0].id), true);

    const parentChildrenResponse = await fetch(origin + '/api/parent/children', { headers: parentHeaders });
    assert.equal(parentChildrenResponse.status, 200, 'Parent-linked monitoring route executes on pre-026 schema');
    const parentChildren = await parentChildrenResponse.json();
    assert.equal(parentChildren.children.some((row) => row.id === studentAccount.rows[0].id), true);
    const parentAnalyticsResponse = await fetch(origin + '/api/analytics/overview', { headers: parentHeaders });
    assert.equal(parentAnalyticsResponse.status, 200, 'Parent analytics dashboard route executes on pre-026 schema');

    const gameProfileResponse = await fetch(origin + '/api/game/profile/check/91234567?parent_id=864209');
    assert.equal(gameProfileResponse.status, 200, 'Parent-linked mobile profile check remains usable');
    assert.equal((await gameProfileResponse.json()).can_play, true);

    const learningCycleResponse = await fetch(origin + '/api/game/learning-cycle/91234567?parent_id=864209');
    assert.equal(learningCycleResponse.status, 200, 'mobile learning-cycle read remains usable');

    const blockedProgress = await fetch(origin + '/api/game/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal(blockedProgress.status, 503);
    assert.equal((await blockedProgress.json()).code, 'PRE026_RECOVERY_MAINTENANCE');

    const blockedLeaderboard = await fetch(origin + '/api/game/leaderboard');
    assert.equal(blockedLeaderboard.status, 503);

    const receiptTable = await admin.query(
      "SELECT pg_catalog.to_regclass('public.game_progress_save_commits') AS receipt_table",
    );
    assert.equal(receiptTable.rows[0].receipt_table, null);
    console.log('PASS: authenticated Admin and Parent monitoring plus Parent-linked mobile profile and learning-cycle reads work against synthetic pre-026 PostgreSQL.');
  });
}
