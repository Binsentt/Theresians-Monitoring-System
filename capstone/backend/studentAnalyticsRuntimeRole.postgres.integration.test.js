'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const { loadStudentAnalyticsEvidence } = require('./studentAnalyticsEvidence.service');
const { buildGroundedInsightInput } = require('./studentAnalyticsInsight.utils');
const { PLAYER_FACING_TASKS, QUEST_GRAPH_VERSION } = require('./questGraph.utils');

const databaseUrl = process.env.TQ_STUDENT_ANALYTICS_RUNTIME_TEST_DATABASE_URL || '';
const sentinel = process.env.TQ_DISPOSABLE_DB_SENTINEL || '';
const required = process.env.PR61_RUNTIME_ROLE_TEST_REQUIRED === 'true';
const approvedDatabase = (() => {
  try {
    const url = new URL(databaseUrl);
    return process.env.CI === 'true'
      && process.env.NODE_ENV === 'test'
      && /^[a-f0-9]{48}$/.test(sentinel)
      && ['postgres:', 'postgresql:'].includes(url.protocol)
      && url.hostname === '127.0.0.1'
      && url.username === 'postgres'
      && !url.password
      && url.pathname === '/tq_student_analytics_runtime_test_ci'
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
})();

if (required && !approvedDatabase) {
  throw new Error('PR61 runtime-role integration test requires the exact run-marked loopback CI database');
}

test('Student Analytics evidence SQL runs under the exact restricted SELECT manifest plus minimal delta', {
  skip: approvedDatabase ? false : 'requires the isolated tq_student_analytics_runtime_test_ci PostgreSQL target',
}, async (t) => {
  const bootstrap = new Pool({ connectionString: databaseUrl, max: 2 });
  const roleName = `pr61_analytics_${crypto.randomBytes(6).toString('hex')}`;
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = roleName;
  runtimeUrl.password = '';
  let runtime;
  let roleCreated = false;
  try {
    const endpoint = await bootstrap.query(`
      SELECT current_database() AS database_name,
             host(inet_server_addr()) AS server_address,
             shobj_description(db.oid, 'pg_database') AS database_comment
      FROM pg_catalog.pg_database db
      WHERE db.datname = current_database()
    `);
    assert.equal(endpoint.rows[0]?.database_name, 'tq_student_analytics_runtime_test_ci');
    assert.equal(endpoint.rows[0]?.server_address, '127.0.0.1');
    assert.equal(endpoint.rows[0]?.database_comment, `tq-disposable-ci:${sentinel}`);

    await bootstrap.query(`
      DROP TABLE IF EXISTS public.game_results, public.questions, public.learning_files,
        public.playtime_sessions, public.student_quest_milestones, public.activity_logs,
        public.accounts CASCADE;
      CREATE TABLE public.accounts (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        is_archived BOOLEAN NOT NULL DEFAULT false,
        current_learning_cycle_version INTEGER NOT NULL DEFAULT 0,
        current_learning_cycle_started_at TIMESTAMPTZ,
        grade_level TEXT
      );
      CREATE TABLE public.learning_files (
        id INTEGER PRIMARY KEY,
        grade_level TEXT,
        difficulty TEXT,
        topic_id TEXT,
        math_topic TEXT
      );
      CREATE TABLE public.questions (
        id INTEGER PRIMARY KEY,
        learning_file_id INTEGER NOT NULL REFERENCES public.learning_files(id),
        topic_id TEXT,
        math_topic TEXT
      );
      CREATE TABLE public.game_results (
        id INTEGER PRIMARY KEY,
        parent_id TEXT,
        student_name TEXT,
        resolved_student_id INTEGER NOT NULL REFERENCES public.accounts(id),
        grade_level TEXT,
        question_id INTEGER REFERENCES public.questions(id),
        math_topic TEXT,
        difficulty TEXT,
        current_map TEXT,
        map_id TEXT,
        canonical_task_id TEXT,
        quest_graph_version TEXT,
        canonical_battle_id TEXT,
        result_event_id TEXT,
        session_id BIGINT,
        score INTEGER,
        total_items INTEGER,
        percentage NUMERIC,
        played_at TIMESTAMPTZ,
        playtime_session_id INTEGER,
        question_set_id INTEGER REFERENCES public.learning_files(id),
        response_time_seconds INTEGER,
        is_unlinked BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE public.playtime_sessions (
        id INTEGER PRIMARY KEY,
        student_id INTEGER,
        learning_cycle_version INTEGER,
        total_playtime_minutes NUMERIC,
        total_playtime_seconds INTEGER,
        status TEXT,
        date_played TIMESTAMPTZ,
        end_time TIMESTAMPTZ,
        start_time TIMESTAMPTZ
      );
      CREATE TABLE public.student_quest_milestones (
        id INTEGER PRIMARY KEY,
        student_id INTEGER,
        milestone_id TEXT,
        map_id TEXT,
        weight INTEGER,
        learning_cycle_version INTEGER,
        canonical_task_id TEXT,
        canonical_milestone_id TEXT,
        player_facing BOOLEAN,
        completed_at TIMESTAMPTZ
      );
      CREATE TABLE public.activity_logs (
        id INTEGER PRIMARY KEY,
        student_id INTEGER,
        activity_event_id TEXT,
        canonical_activity_id TEXT,
        canonical_quest_id TEXT,
        canonical_task_id TEXT,
        canonical_milestone_id TEXT,
        map_id TEXT,
        current_quest TEXT,
        activity_description TEXT,
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        duration_seconds INTEGER,
        activity_timestamp TIMESTAMPTZ,
        quest_graph_version TEXT,
        is_player_facing BOOLEAN,
        session_id TEXT
      );
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
    `);
    await bootstrap.query(`CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    roleCreated = true;
    await bootstrap.query(`GRANT CONNECT ON DATABASE tq_student_analytics_runtime_test_ci TO ${roleName}`);
    await bootstrap.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);

    await bootstrap.query(`
      GRANT SELECT (id, current_learning_cycle_started_at, current_learning_cycle_version,
                    grade_level, is_archived, name, role)
      ON public.accounts TO ${roleName};
      GRANT SELECT (canonical_task_id, difficulty, grade_level, id, is_unlinked, math_topic,
                    parent_id, played_at, playtime_session_id, question_set_id,
                    resolved_student_id, result_event_id, score, session_id, student_name, total_items)
      ON public.game_results TO ${roleName};
      GRANT SELECT (canonical_milestone_id, canonical_task_id, learning_cycle_version,
                    milestone_id, player_facing, student_id)
      ON public.student_quest_milestones TO ${roleName};
      GRANT SELECT ON public.activity_logs, public.learning_files,
                      public.playtime_sessions, public.questions TO ${roleName};
    `);

    const roleFlags = await bootstrap.query(`
      SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit
      FROM pg_catalog.pg_roles WHERE rolname = $1
    `, [roleName]);
    assert.deepEqual(roleFlags.rows[0], {
      rolcanlogin: true,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolinherit: false,
    });

    const topicTask = PLAYER_FACING_TASKS[0];
    await bootstrap.query(`
      INSERT INTO public.accounts (id, name, role, grade_level) VALUES (7, 'Synthetic Learner', 'Student', 'Grade 1');
      INSERT INTO public.learning_files (id, grade_level, difficulty, topic_id, math_topic)
      VALUES (41, 'Grade 1', 'Easy', 'basic_addition', 'Basic Addition');
      INSERT INTO public.questions (id, learning_file_id, topic_id, math_topic)
      VALUES (51, 41, 'basic_addition', 'Basic Addition');
      INSERT INTO public.game_results
        (id, resolved_student_id, question_id, math_topic, difficulty, current_map, map_id,
         canonical_task_id, quest_graph_version, result_event_id, score, total_items, played_at,
         question_set_id, response_time_seconds)
      VALUES (61, 7, 51, 'Basic Addition', 'Easy', 'Synthetic Map', 'pinehill', '${topicTask}',
              '${QUEST_GRAPH_VERSION}', 'synthetic-event-61', 1, 1, NOW(), 41, 14);
      INSERT INTO public.student_quest_milestones
        (id, student_id, milestone_id, map_id, learning_cycle_version, canonical_task_id,
         canonical_milestone_id, player_facing, completed_at)
      VALUES (71, 7, '${topicTask}', 'pinehill', 0, '${topicTask}', '${topicTask}', true, NOW());
    `);

    runtime = new Pool({ connectionString: runtimeUrl.toString(), max: 1 });
    const identity = await runtime.query('SELECT current_user, current_database()');
    assert.equal(identity.rows[0].current_user, roleName);
    assert.equal(identity.rows[0].current_database, 'tq_student_analytics_runtime_test_ci');

    await assert.rejects(
      runtime.query('SELECT question_id FROM public.game_results WHERE resolved_student_id = $1', [7]),
      (error) => error.code === '42501',
      'the original approved manifest must reproduce the missing-column denial',
    );
    await assert.rejects(
      runtime.query('SELECT map_id, completed_at FROM public.student_quest_milestones WHERE student_id = $1', [7]),
      (error) => error.code === '42501',
      'the original approved manifest must also reproduce the milestone projection gap',
    );

    await bootstrap.query(`
      GRANT SELECT (canonical_battle_id, current_map, map_id, question_id,
                    quest_graph_version, response_time_seconds)
      ON public.game_results TO ${roleName};
      GRANT SELECT (completed_at, map_id)
      ON public.student_quest_milestones TO ${roleName};
    `);

    const evidence = await loadStudentAnalyticsEvidence({
      progressQuery: `SELECT id AS student_id, current_learning_cycle_version,
                             current_learning_cycle_started_at, grade_level
                      FROM public.accounts WHERE id = $1`,
      params: [7],
    }, runtime);
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].quizSessions.length, 1);
    assert.equal(evidence[0].metrics.topicPerformance[0]?.topicId, 'basic_addition');
    assert.equal(evidence[0].metrics.mapBreakdown['Synthetic Map']?.totalQuestions, 1);
    assert.equal(evidence[0].completedMilestones[0]?.map_id, 'pinehill');
    assert.ok(evidence[0].completedMilestones[0]?.completed_at);

    const aiInput = buildGroundedInsightInput({
      gradeLevel: evidence[0].progress.grade_level,
      metrics: evidence[0].metrics,
      quizSessions: evidence[0].quizSessions,
      activityLogs: evidence[0].activityLogs,
      completedMilestones: evidence[0].completedMilestones,
    });
    const quest = aiInput.quest_evidence.find((entry) => entry.canonical_task_id === topicTask);
    assert.equal(quest?.average_response_seconds, 14);
    assert.equal(quest?.completion_status, 'completed');

    const forbidden = await runtime.query(`
      SELECT has_table_privilege(current_user, 'public.game_results', 'UPDATE') AS may_update,
             has_table_privilege(current_user, 'public.game_results', 'TRUNCATE') AS may_truncate,
             has_table_privilege(current_user, 'public.game_results', 'REFERENCES') AS may_reference,
             has_table_privilege(current_user, 'public.game_results', 'TRIGGER') AS may_trigger
    `);
    assert.deepEqual(forbidden.rows[0], {
      may_update: false,
      may_truncate: false,
      may_reference: false,
      may_trigger: false,
    });

    const source = fs.readFileSync(require.resolve('./studentAnalyticsEvidence.service'), 'utf8');
    const gameStart = source.indexOf('SELECT gr.resolved_student_id');
    const gameEnd = source.indexOf('FROM public.game_results gr', gameStart);
    const gameProjection = source.slice(gameStart, gameEnd);
    assert.doesNotMatch(gameProjection, /gr\.(?:canonical_quest_id|canonical_milestone_id|percentage|question_presented_at|answer_submitted_at)\b/);
    assert.match(gameProjection, /gr\.question_id/);
    assert.match(gameProjection, /gr\.current_map/);
    assert.match(gameProjection, /gr\.map_id/);
    assert.match(gameProjection, /gr\.canonical_battle_id/);
    assert.match(gameProjection, /gr\.quest_graph_version/);
    assert.match(gameProjection, /gr\.response_time_seconds/);
    const milestoneStart = source.indexOf('SELECT student_id, milestone_id, map_id');
    const milestoneEnd = source.indexOf('FROM public.student_quest_milestones', milestoneStart);
    assert.doesNotMatch(source.slice(milestoneStart, milestoneEnd), /\b(?:weight|telemetry_contract_version|quest_graph_version|canonical_quest_id|source_activity_event_id|id)\b/);
  } finally {
    if (runtime) await runtime.end().catch(() => {});
    if (roleCreated) {
      await bootstrap.query(`DROP OWNED BY ${roleName}`).catch(() => {});
      await bootstrap.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    }
    await bootstrap.query(`DROP TABLE IF EXISTS public.game_results, public.questions,
      public.learning_files, public.playtime_sessions, public.student_quest_milestones,
      public.activity_logs, public.accounts CASCADE`).catch(() => {});
    await bootstrap.end();
  }
});
