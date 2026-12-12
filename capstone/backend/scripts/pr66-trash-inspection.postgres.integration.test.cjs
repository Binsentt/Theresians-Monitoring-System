'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const databaseName = 'tq_pr66_trash_inspection_test_ci';
const roleName = 'tq_website_runtime_pr61';
const sqlDir = path.join(__dirname, 'pr66-read-only-inspection');
const preflightSql = fs.readFileSync(path.join(sqlDir, '00-preflight.sql'), 'utf8');
const inspectionSql = fs.readFileSync(path.join(sqlDir, '01-inspection.sql'), 'utf8');
const selectOnly = (sql) => assert.match(sql.trim(), /^(SELECT|WITH)\b/i);

test('PR66 metadata SQL uses the synthetic least-privilege role in read-only repeatable-read mode', async (t) => {
  const connectionString = process.env.TQ_PR66_TRASH_INSPECTION_TEST_DATABASE_URL;
  if (!connectionString) {
    if (process.env.PR66_TRASH_SQL_TEST_REQUIRED === 'true') {
      throw new Error('Required disposable PR66 PostgreSQL URL is missing');
    }
    t.skip('disposable PR66 PostgreSQL URL is not configured outside the dedicated disposable PostgreSQL step');
    return;
  }
  const url = new URL(connectionString);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port || '5432', '5432');
  assert.equal(decodeURIComponent(url.pathname.slice(1)), databaseName);
  assert.equal(decodeURIComponent(url.username), 'postgres');
  assert.equal(url.password, '');
  selectOnly(preflightSql);
  selectOnly(inspectionSql);

  const sentinel = process.env.TQ_DISPOSABLE_DB_SENTINEL;
  assert.match(sentinel || '', /^[a-f0-9]{48}$/);
  const client = new Client({ connectionString });
  let roleCreated = false;
  let transactionOpen = false;
  try {
    await client.connect();
    const target = await client.query(
      "SELECT current_database() AS name, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()"
    );
    assert.equal(target.rows[0]?.name, databaseName);
    assert.equal(target.rows[0]?.marker, 'tq-disposable-ci:' + sentinel);
    assert.equal((await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName])).rowCount, 0);

    await client.query('CREATE ROLE tq_website_runtime_pr61 NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS');
    roleCreated = true;
    await client.query('GRANT USAGE ON SCHEMA public TO tq_website_runtime_pr61');
    await client.query(`CREATE TABLE public.learning_files (
      id bigint PRIMARY KEY, source_learning_file_id bigint, content_role text, published boolean,
      publish_status text, grade_level text, generation_status text, file_url text, title text,
      file_name text, deleted_at timestamptz
    )`);
    await client.query('CREATE TABLE public.questions (id bigint PRIMARY KEY, learning_file_id bigint)');
    await client.query('CREATE TABLE public.game_results (id bigint PRIMARY KEY, question_set_id bigint)');
    await client.query(`INSERT INTO public.learning_files
      (id, source_learning_file_id, content_role, published, publish_status, grade_level, generation_status, file_url, title, file_name, deleted_at)
      VALUES
      (101, NULL, 'lesson_source', false, 'staged', 'Grade 1', 'completed', '/uploads/shared-grade1.pptx', 'PPT FOR GRD 1', 'PPT FOR GRD 1.pptx', '2026-12-01T00:00:00Z'),
      (102, NULL, 'lesson_source', false, 'staged', 'Grade 1', 'completed', '/uploads/shared-grade1.pptx', 'PPT FOR GRD 1', 'PPT FOR GRD 1.pptx', '2026-12-02T00:00:00Z'),
      (201, 101, 'question_set', true, 'active', 'Grade 1', 'completed', '/uploads/shared-grade1.pptx', 'Synthetic active set', 'generated-set.pptx', NULL)`);
    await client.query('INSERT INTO public.questions (id, learning_file_id) SELECT n, 201 FROM generate_series(1, 40) AS n');
    await client.query('INSERT INTO public.questions (id, learning_file_id) VALUES (1001, 102)');
    await client.query('INSERT INTO public.game_results (id, question_set_id) VALUES (1, 201), (2, 102)');
    await client.query('GRANT SELECT (id, source_learning_file_id, content_role, published, publish_status, grade_level, generation_status, file_url, title, file_name, deleted_at) ON public.learning_files TO tq_website_runtime_pr61');
    await client.query('GRANT SELECT (learning_file_id) ON public.questions TO tq_website_runtime_pr61');
    await client.query('GRANT SELECT (question_set_id) ON public.game_results TO tq_website_runtime_pr61');

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query('SET LOCAL ROLE tq_website_runtime_pr61');
    const tx = await client.query("SELECT current_user AS role, current_setting('transaction_read_only') AS read_only, current_setting('transaction_isolation') AS isolation");
    assert.equal(tx.rows[0].role, roleName);
    assert.equal(tx.rows[0].read_only, 'on');
    assert.equal(tx.rows[0].isolation, 'repeatable read');

    const permissions = (await client.query(preflightSql)).rows[0];
    assert.equal(permissions.connected_as_expected_runtime_role, true);
    assert.equal(permissions.current_role_is_superuser, false);
    for (const key of [
      'can_read_learning_files_id', 'can_read_learning_files_title', 'can_read_learning_files_file_name',
      'can_read_learning_files_file_url', 'can_read_learning_files_deleted_at', 'can_read_learning_files_published',
      'can_read_learning_files_publish_status', 'can_read_learning_files_source_id',
      'can_read_learning_files_generation_status', 'can_read_learning_files_content_role',
      'can_read_learning_files_grade_level', 'can_read_questions_learning_file_id',
      'can_read_game_results_question_set_id',
    ]) assert.equal(permissions[key], true, key);
    assert.equal(permissions.effective_delete_questions, false);
    assert.equal(permissions.effective_delete_learning_files, false);

    const inspection = await client.query(inspectionSql);
    assert.equal(inspection.rowCount, 1);
    assert.deepEqual(Object.keys(inspection.rows[0]), ['sanitized_result']);
    const result = inspection.rows[0].sanitized_result;
    assert.equal(result.inspection_marker, 'PR66_READ_ONLY_DBA_INSPECTION_V1');
    assert.equal(result.trash_selection_count, 2);
    assert.equal(result.trash_selection_may_be_truncated, false);
    assert.equal(result.active_grade_one_question_set_count, 1);
    assert.equal(result.active_question_set_list_may_be_truncated, false);
    const source = result.trash_records.find((row) => Number(row.record_id) === 101);
    const historical = result.trash_records.find((row) => Number(row.record_id) === 102);
    assert.ok(source && historical);
    assert.deepEqual(source.active_grade_one_question_set_child_ids.map(Number), [201]);
    assert.deepEqual(source.same_stored_local_path_active_record_ids.map(Number), [201]);
    assert.ok(source.same_stored_local_path_other_record_ids.map(Number).includes(102));
    assert.equal(source.historical_game_result_count, 0);
    assert.equal(historical.historical_game_result_count, 1);
    assert.equal(Number(result.active_grade_one_question_sets[0].question_set_id), 201);
    assert.equal(result.active_grade_one_question_sets[0].source_is_selected_trash, true);
    assert.equal(result.active_grade_one_question_sets[0].question_count, 40);
    assert.equal(result.active_grade_one_question_sets[0].historical_game_result_count, 1);
    assert.equal(result.active_grade_one_question_sets[0].same_stored_local_path_as_selected_trash, true);
    assert.equal(result.permissions.connected_as_expected_runtime_role, true);
    assert.equal(result.permissions.current_role_is_superuser, false);
    assert.equal(result.permissions.effective_delete_questions, false);
    assert.equal(result.permissions.effective_delete_learning_files, false);
    assert.equal(result.permissions.runtime_role_is_superuser, false);
    assert.equal(result.permissions.runtime_role_owns_questions, false);
    assert.equal(result.permissions.runtime_role_owns_learning_files, false);
    assert.equal(result.permissions.effective_delete_relation_count_public, 0);
    assert.equal(result.permissions.effective_delete_relation_count_public_outside_approved_targets, 0);
    assert.equal(result.permissions.effective_delete_relation_count_non_system, 0);
    assert.equal(result.permissions.public_delete_acl_relation_count, 0);
    const sanitized = JSON.stringify(result);
    assert.equal(sanitized.includes('student'), false);
    assert.equal(sanitized.includes('question text'), false);
    assert.equal(sanitized.includes('file_url'), false);

    await client.query('ROLLBACK');
    transactionOpen = false;
  } finally {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    if (roleCreated) {
      await client.query('DROP OWNED BY tq_website_runtime_pr61');
      await client.query('DROP ROLE tq_website_runtime_pr61');
      await client.query('DROP TABLE IF EXISTS public.game_results, public.questions, public.learning_files');
    }
    await client.end().catch(() => {});
  }
});
