'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { applySyntheticTestSchema, assertSyntheticDatabase } = require('./testSupport/applySyntheticTestSchema');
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
if (required && !approvedDatabase) throw new Error('PR61 route test requires its exact run-marked loopback CI database');

test('PR61 Student Progress, Parent, Lesson and Game routes run as the restricted role', {
  skip: approvedDatabase ? false : 'requires isolated tq_student_analytics_runtime_test_ci PostgreSQL',
}, async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.NODE_ENV, 'test');
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const role = 'pr61_routes_' + crypto.randomBytes(6).toString('hex');
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = role;
  runtimeUrl.password = '';
  let roleCreated = false;
  let appServer = null;
  let appPool = null;
  let aiService = null;
  let originalAiResolver = null;
  const serverPath = require.resolve('./server');
  const dbPath = require.resolve('./database/db');
  const oldEnv = {
    databaseUrl: process.env.DATABASE_URL,
    dbSsl: process.env.DB_SSL,
    jwtSecret: process.env.JWT_SECRET,
    aiEnabled: process.env.AI_GENERATION_ENABLED,
  };
  const grant = async (privilege, table, columns) => {
    await admin.query('GRANT ' + privilege + ' (' + columns.join(', ') + ') ON TABLE public.' + table + ' TO ' + role);
  };
  const json = async (base, route, options = {}) => {
    const headers = {};
    if (options.token) headers.Authorization = 'Bearer ' + options.token;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + route, {
      method: options.method || 'GET',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const raw = await response.text();
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = { raw: raw.slice(0, 200) }; }
    return { status: response.status, body };
  };

  try {
    await assertSyntheticDatabase(admin, databaseUrl);
    const existing = await admin.query(
      "SELECT COUNT(*)::int AS count FROM pg_catalog.pg_class c " +
      "JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace " +
      "WHERE n.nspname='public' AND c.relkind IN ('r','p')"
    );
    assert.equal(existing.rows[0].count, 0, 'isolated route-test database must be empty');
    await applySyntheticTestSchema(admin, databaseUrl);
    await admin.query(
      'REVOKE ALL ON SCHEMA public FROM PUBLIC; ' +
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC; ' +
      'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC'
    );

    const parentCode = '900001';
    const studentCode = '24000001';
    const parent = (await admin.query(
      "INSERT INTO public.accounts (name,email,password,role,status,is_archived,session_version,parent_id) " +
      "VALUES ('Synthetic Parent','pr61-parent@example.test','test-only','parent','active',false,0,$1) RETURNING id",
      [parentCode]
    )).rows[0].id;
    const teacher = (await admin.query(
      "INSERT INTO public.accounts (name,email,password,role,status,is_archived,session_version) " +
      "VALUES ('Synthetic Teacher','pr61-teacher@example.test','test-only','teacher','active',false,0) RETURNING id"
    )).rows[0].id;
    const adminId = (await admin.query(
      "INSERT INTO public.accounts (name,email,password,role,status,is_archived,session_version) " +
      "VALUES ('Synthetic Admin','pr61-admin@example.test','test-only','admin','active',false,0) RETURNING id"
    )).rows[0].id;
    const student = (await admin.query(
      "INSERT INTO public.accounts (name,email,password,role,status,is_archived,session_version,game_student_id," +
      "grade_level,section,current_learning_cycle_version,current_learning_cycle_started_at) " +
      "VALUES ('Synthetic Student','pr61-student@example.test','test-only','student','active',false,0,$1," +
      "'Grade 1','Section A',0,NULL) RETURNING id",
      [studentCode]
    )).rows[0].id;
    const unrelatedStudent = (await admin.query(
      "INSERT INTO public.accounts (name,email,password,role,status,is_archived,session_version,game_student_id," +
      "grade_level,section,current_learning_cycle_version) VALUES " +
      "('Unlinked Student','pr61-other@example.test','test-only','student','active',false,0,'24000002','Grade 1','Section A',0) RETURNING id"
    )).rows[0].id;
    await admin.query(
      "INSERT INTO public.teacher_student_relationships (teacher_id,student_id,relationship_type) VALUES ($1,$2,'Parent')",
      [parent, student]
    );

    const fileId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,topic_id,math_topic,file_type," +
      "subject,published,source,uploaded_by,file_size,generation_status,publish_status,content_role,approval_status," +
      "approved_at,approved_by) VALUES ('Synthetic Addition Set','synthetic-addition.pdf','/synthetic-addition.pdf'," +
      "'Grade 1','Easy','basic_addition','Basic Addition','fixed_questions','Mathematics',true,'fixed',$1,512,'complete','active'," +
      "'question_set','approved',NOW(),$1) RETURNING id",
      [teacher]
    )).rows[0].id;
    const draftFileId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,topic_id,math_topic,file_type," +
      "subject,published,source,uploaded_by,file_size,generation_status,publish_status,content_role) VALUES " +
      "('Synthetic Draft Set','synthetic-draft.pdf','/synthetic-draft.pdf','Grade 1','Easy','basic_addition','Basic Addition'," +
      "'fixed_questions','Mathematics',false,'fixed',$1,128,'complete','staged','question_set') RETURNING id",
      [teacher]
    )).rows[0].id;
    const unselectedTrashFileId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,generation_status,publish_status,content_role) VALUES " +
      "('Synthetic unselected Trash item','unselected-trash.json','/unselected-trash.json','Grade 1','Easy'," +
      "'fixed_questions','Mathematics',false,'fixed',$1,128,'complete','staged','question_set') RETURNING id",
      [teacher]
    )).rows[0].id;
    const questionIds = [];
    for (let index = 0; index < 5; index += 1) {
      const question = await admin.query(
        "INSERT INTO public.questions (learning_file_id,question,options,correct_answer,grade_level,difficulty," +
        "math_topic,source,published,topic_id) VALUES ($1,$2,$3::jsonb,'4','Grade 1','Easy','Basic Addition','synthetic',true,'basic_addition') RETURNING id",
        [fileId, 'Synthetic addition question ' + (index + 1), JSON.stringify(['1','2','3','4'])]
      );
      questionIds.push(question.rows[0].id);
    }
    const subtractionFileId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,topic_id,math_topic,file_type," +
      "subject,published,source,uploaded_by,file_size,generation_status,publish_status,content_role,approval_status," +
      "approved_at,approved_by) VALUES ('Synthetic Subtraction Set','synthetic-subtraction.pdf','/synthetic-subtraction.pdf'," +
      "'Grade 1','Easy','subtraction','Subtraction','fixed_questions','Mathematics',false,'fixed',$1,512,'complete','staged'," +
      "'question_set','approved',NOW(),$1) RETURNING id",
      [teacher]
    )).rows[0].id;
    const subtractionQuestionIds = [];
    for (let index = 0; index < 4; index += 1) {
      const question = await admin.query(
        "INSERT INTO public.questions (learning_file_id,question,options,correct_answer,grade_level,difficulty," +
        "math_topic,source,published,topic_id) VALUES ($1,$2,$3::jsonb,'4','Grade 1','Easy','Subtraction','synthetic',true,'subtraction') RETURNING id",
        [subtractionFileId, 'Synthetic subtraction question ' + (index + 1), JSON.stringify(['1','2','3','4'])]
      );
      subtractionQuestionIds.push(question.rows[0].id);
    }
    for (let index = 0; index < 9; index += 1) {
      const isAddition = index < 5;
      const topic = isAddition ? 'Basic Addition' : 'Subtraction';
      const score = isAddition ? 1 : 0;
      const playedAt = new Date(Date.now() - (9 - index) * 60000).toISOString();
      const questionSetId = isAddition ? fileId : subtractionFileId;
      const questionId = isAddition ? questionIds[index] : subtractionQuestionIds[index - 5];
      await admin.query(
        "INSERT INTO public.game_results (parent_id,student_name,resolved_student_id,grade_level,difficulty,math_topic," +
        "score,total_items,percentage,played_at,question_set_id,playtime_session_id,is_unlinked,current_map,result_event_id," +
        "telemetry_contract_version,quest_graph_version,session_id,map_id,canonical_quest_id,canonical_task_id," +
        "canonical_battle_id,canonical_milestone_id,question_presented_at,answer_submitted_at,response_time_seconds,question_id) " +
        "VALUES ($1,'Synthetic Student',$2,'Grade 1','Easy',$3,$4,1,$4*100,$5,$6,NULL,false,'Synthetic Map',$7," +
        "'2.0',$8,NULL,'pinehill','oakleaf',$9,'bandits',$10,NOW(),NOW(),10+$4,$11)",
        [parent, student, topic, score, playedAt, questionSetId, 'pr61-synthetic-result-' + (index + 1),
          QUEST_GRAPH_VERSION, PLAYER_FACING_TASKS[0], playedAt, questionId]
      );
    }
    await admin.query(
      "INSERT INTO public.student_game_progress (student_id,student_name,grade_level,current_quest,score,correct_answers," +
      "total_questions,accuracy_rate,progress_percentage,last_played,updated_at) " +
      "VALUES ($1,'Synthetic Student','Grade 1','Addition Practice',3,3,5,60,60,NOW(),NOW())",
      [student]
    );
    await admin.query(
      "INSERT INTO public.student_quest_milestones (student_id,milestone_id,map_id,weight,learning_cycle_version," +
      "canonical_task_id,canonical_milestone_id,player_facing,completed_at,telemetry_contract_version," +
      "quest_graph_version,canonical_quest_id,source_activity_event_id) " +
      "VALUES ($1,$2,'pinehill',1,0,$4,'tutorial.complete',true,NOW(),'2.0',$3,'oakleaf','seed-tutorial')",
      [student, PLAYER_FACING_TASKS[0], QUEST_GRAPH_VERSION, PLAYER_FACING_TASKS[0]]
    );

    await admin.query('CREATE ROLE ' + role + ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT');
    roleCreated = true;
    await admin.query('GRANT CONNECT ON DATABASE tq_student_analytics_runtime_test_ci TO ' + role);
    await admin.query('GRANT USAGE ON SCHEMA public TO ' + role);

    await grant('SELECT', 'accounts', [
      'id','name','email','password','role','parent_id','is_archived','must_change_password',
      'temporary_password_issued_at','temporary_password_expires_at','session_version','game_student_id',
      'current_learning_cycle_started_at','current_learning_cycle_version','progress_archived_at',
      'progress_archived_by','progress_archive_reason','grade_level','section','created_at','mobile_number',
      'address','birthday','gender','status','first_name','last_name','middle_initial','employee_id','screen_time_reset_at',
    ]);
    // Minimal approved UPDATE column required to lock the Student row during a game save.
    await grant('UPDATE', 'accounts', ['current_learning_cycle_version']);    await grant('SELECT', 'game_results', [
      'canonical_task_id','difficulty','grade_level','id','is_unlinked','math_topic','parent_id','played_at',
      'playtime_session_id','question_set_id','resolved_student_id','result_event_id','score','session_id',
      'student_name','total_items',
    ]);
    await grant('SELECT', 'student_quest_milestones', [
      'canonical_milestone_id','canonical_task_id','learning_cycle_version','milestone_id','player_facing','student_id',
    ]);
    await grant('SELECT', 'student_ai_insights', ['generated_at','input_fingerprint','insight','stale_at','student_id']);
    await admin.query(
      'GRANT SELECT ON TABLE public.activity_logs, public.announcements, public.folders, public.learning_files, ' +
      'public.playtime_sessions, public.questions, public.student_game_progress, public.teacher_student_relationships TO ' + role
    );

    await grant('INSERT', 'game_results', [
      'answer_submitted_at','canonical_battle_id','canonical_milestone_id','canonical_quest_id','canonical_task_id',
      'current_map','difficulty','grade_level','is_unlinked','map_id','math_topic','parent_id','percentage','played_at',
      'playtime_session_id','quest_graph_version','question_id','question_presented_at','question_set_id',
      'resolved_student_id','response_time_seconds','result_event_id','score','session_id','student_name',
      'telemetry_contract_version','total_items',
    ]);
    await grant('INSERT', 'student_quest_milestones', [
      'canonical_milestone_id','canonical_quest_id','canonical_task_id','completed_at','learning_cycle_version',
      'map_id','milestone_id','player_facing','quest_graph_version','source_activity_event_id',
      'student_id','telemetry_contract_version','weight',
    ]);
    // Match the already-approved production runtime grant used by writeAdminAuditLog.
    await grant('INSERT', 'admin_audit_logs', [
      'action','admin_account_id','admin_name','after_metadata','before_metadata','created_at',
      'operation_type','reason','target_account_id','target_user',
    ]);
    await grant('INSERT', 'activity_logs', [
      'activity_description','activity_event_id','activity_timestamp','actor_account_id','canonical_activity_id',
      'canonical_milestone_id','canonical_quest_id','canonical_task_id','completed_at','created_at','current_map',
      'current_quest','current_scene','difficulty_level','duration_seconds','event_key','grade_level',
      'is_player_facing','last_played','lesson_progress','login_time','logout_time','map_id','quest_graph_version',
      'quest_progress','role','save_status','section','session_date','session_id','started_at','status','student_id',
      'student_name','telemetry_contract_version','total_play_time',
    ]);
    await grant('INSERT', 'playtime_sessions', [
      'created_at','date_played','expires_at','grade_level','last_heartbeat_at','learning_cycle_version','parent_id',
      'section','server_started_at','session_credential_hash','start_time','status','student_id','student_name',
      'total_playtime_minutes','total_playtime_seconds','updated_at',
    ]);
    await grant('UPDATE', 'playtime_sessions', ['end_time','last_heartbeat_at','status','total_playtime_minutes','total_playtime_seconds','updated_at']);
    await grant('INSERT', 'student_game_progress', [
      'accuracy_rate','correct_answers','created_at','current_map','current_quest','current_scene','difficulty_level',
      'grade_level','last_played','lesson_progress','progress_percentage','score','section','student_id','student_name',
      'total_play_time','total_questions','total_quests_completed','updated_at',
    ]);
    await grant('UPDATE', 'student_game_progress', [
      'accuracy_rate','correct_answers','current_map','current_quest','current_scene','difficulty_level','grade_level',
      'last_played','lesson_progress','progress_percentage','score','section','student_name','total_play_time',
      'total_questions','total_quests_completed','updated_at',
    ]);
    await grant('INSERT', 'student_ai_insights', [
      'generated_at','generated_by','input_fingerprint','insight','stale_at','student_id','updated_at',
    ]);
    await grant('UPDATE', 'student_ai_insights', [
      'generated_at','generated_by','input_fingerprint','insight','stale_at','updated_at',
    ]);
    await grant('INSERT', 'questions', [
      'correct_answer','difficulty','grade_level','learning_file_id','math_topic','options','published','question','source','topic_id',
    ]);
    // Match the approved runtime grant required by SELECT ... FOR UPDATE.
    await grant('UPDATE', 'questions', [
      'correct_answer','difficulty','grade_level','math_topic','options','published','question','topic_id','updated_at',
    ]);
    await grant('UPDATE', 'learning_files', [
      'approval_status','approved_at','approved_by','approved_content_fingerprint','last_fetched_at',
    ]);
    // This test-only role models the minimum table DELETE needed by the
    // authenticated Empty Trash endpoint. Production grants remain separate.
    await admin.query('GRANT DELETE ON TABLE public.questions, public.learning_files TO ' + role);

    await grant('UPDATE', 'activity_logs', [
      'activity_timestamp','current_quest','difficulty_level','quest_progress','save_status','total_play_time',
    ]);
    const sequenceTables = [
      'accounts','activity_logs','admin_audit_logs','announcements','folders','game_results','learning_files',
      'login_otp_device_skips','playtime_deletion_tombstones','playtime_sessions','questions','student_ai_insights',
      'student_game_progress','student_quest_milestones','teacher_class_assignments','teacher_student_relationships',
      'website_sessions',
    ];
    for (const table of sequenceTables) {
      const result = await admin.query('SELECT pg_catalog.pg_get_serial_sequence($1,$2) AS seq', ['public.' + table, 'id']);
      const sequence = result.rows[0]?.seq;
      assert.ok(sequence, 'sequence mapping missing for public.' + table + '.id');
      await admin.query('GRANT USAGE ON SEQUENCE ' + sequence + ' TO ' + role);
    }

    const runtime = new Pool({ connectionString: runtimeUrl.toString(), max: 2 });
    try {
      const identity = await runtime.query('SELECT current_user, current_database()');
      assert.equal(identity.rows[0].current_user, role);
      await assert.rejects(
        runtime.query('SELECT question_id FROM public.game_results WHERE resolved_student_id=$1', [student]),
        (error) => error.code === '42501'
      );
      await assert.rejects(
        runtime.query('SELECT map_id,completed_at FROM public.student_quest_milestones WHERE student_id=$1', [student]),
        (error) => error.code === '42501'
      );
    } finally {
      await runtime.end();
    }

    const deltaPath = path.join(__dirname, 'release', 'pr61-runtime-role-analytics-select-delta.sql');
    const deltaSql = fs.readFileSync(deltaPath, 'utf8');
    assert.equal(
      crypto.createHash('sha256').update(deltaSql).digest('hex').toUpperCase(),
      'FC645091C99059D4E3FB55DD54CD23493BCFD771DBC66D75EBBEB16A3BBEA3D5'
    );
    const statements = deltaSql.replace(/--[^\r\n]*/g, '').replace(/\btq_website_runtime_pr61\b/g, role)
      .split(';').map((item) => item.trim()).filter(Boolean);
    assert.equal(statements.length, 2);
    assert.ok(statements.every((item) =>
      /^GRANT SELECT\s*\([^)]*\)\s*ON TABLE public\.(game_results|student_quest_milestones)\s+TO pr61_routes_[a-f0-9]+$/i.test(item)
    ));
    for (const statement of statements) await admin.query(statement);

    process.env.DATABASE_URL = runtimeUrl.toString();
    process.env.DB_SSL = 'false';
    process.env.JWT_SECRET = 'pr61-route-' + sentinel;
    process.env.AI_GENERATION_ENABLED = 'true';
    aiService = require('./studentAiInsight.service');
    originalAiResolver = aiService.resolveStudentAiInsight;
    aiService.resolveStudentAiInsight = (options) => originalAiResolver({
      ...options,
      aiGenerationEnabled: true,
      generateInsight: async () => ({
        performance_insight: 'Synthetic isolated AI provider result.',
        overall_assessment: 'Synthetic evidence only; no external AI request.',
        strengths: [],
        weaknesses: [],
        recommendations: [],
      }),
    });
    delete require.cache[serverPath];
    delete require.cache[dbPath];
    const { app, schemaReady } = require('./server');
    appPool = require('./database/db');
    await schemaReady;
    appServer = await new Promise((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
    const base = 'http://127.0.0.1:' + appServer.address().port;
    const token = (id, roleName) => jwt.sign(
      { userId: id, role: roleName, sessionVersion: 0 },
      process.env.JWT_SECRET,
      { expiresIn: '10m' }
    );
    const adminToken = token(adminId, 'admin');
    const parentToken = token(parent, 'parent');
    const teacherToken = token(teacher, 'teacher');

    const initialScreenTime = await json(base, '/api/playtime', { token: adminToken });
    assert.equal(initialScreenTime.status, 200, 'Admin Screen Time monitoring and stale-session reconciliation must pass under the restricted role; response=' + JSON.stringify(initialScreenTime.body));
    assert.equal(initialScreenTime.body.summary.total_records, 0);
    assert.equal(initialScreenTime.body.summary.total_playtime_seconds, 0);
    assert.equal(initialScreenTime.body.summary.playing_count, 0);

    const progress = await json(base, '/api/student-progress/' + student, { token: adminToken });
    assert.equal(progress.status, 200, 'Student Progress route must pass under the restricted role');
    assert.equal(progress.body.progress.student_id, student);
    assert.ok(progress.body.metrics.topicPerformance.length > 0);
    assert.equal(progress.body.aiInsight.status, 'generated');
    assert.ok(progress.body.aiInsight.insight.strengths.length > 0);
    assert.ok(progress.body.aiInsight.insight.weaknesses.length > 0);
    const studentProgressList = await json(base, '/api/students/progress', { token: adminToken });
    assert.equal(studentProgressList.status, 200, 'Student Progress analytics listing must pass under the restricted role');
    assert.ok(studentProgressList.body.length >= 1);
    const analyticsOverview = await json(base, '/api/analytics/overview', { token: adminToken });
    assert.equal(analyticsOverview.status, 200, 'analytics overview must pass under the restricted role');
    assert.ok(analyticsOverview.body.studentCount >= 1);

    const refresh = await json(base, '/api/student-progress/' + student + '/ai-insight', {
      method: 'POST', token: adminToken, body: { refresh: true },
    });
    assert.equal(refresh.status, 200, 'AI insight persistence must pass under the restricted role');
    assert.equal(refresh.body.status, 'regenerated');

    const children = await json(base, '/api/parent/children', { token: parentToken });
    assert.equal(children.status, 200, 'Parent Child Progress route must pass under the restricted role');
    assert.equal(children.body.children.length, 1);
    assert.equal(children.body.children[0].id, student);
    const quizzes = await json(base, '/api/parent/children/' + student + '/quizzes', { token: parentToken });
    assert.equal(quizzes.status, 200);
    assert.equal(quizzes.body.data.length, 9);
    const topics = await json(base, '/api/parent/children/' + student + '/topics', { token: parentToken });
    assert.equal(topics.status, 200);
    assert.ok(topics.body.some((topic) => topic.math_topic === 'Basic Addition'));
    assert.ok(topics.body.some((topic) => topic.math_topic === 'Subtraction'));
    const denied = await json(base, '/api/student-progress/' + unrelatedStudent, { token: parentToken });
    assert.equal(denied.status, 403, 'Parent access must remain limited to linked Students');

    const lessons = await json(base, '/api/learning-files', { token: teacherToken });
    assert.equal(lessons.status, 200, 'Lesson Management listing must pass under the restricted role');
    assert.ok(lessons.body.some((entry) => entry.id === fileId));
    const fixedQuestion = await json(base, '/api/learning-files/' + draftFileId + '/questions', {
      method: 'POST', token: teacherToken,
      body: { question: 'Synthetic fixed question', options: ['1','2','3','4'], correct_answer: '4', topic_id: 'basic_addition', math_topic: 'Basic Addition' },
    });
    assert.equal(fixedQuestion.status, 201, 'Fixed Question management write must pass under the restricted role; response=' + JSON.stringify(fixedQuestion.body));
    const gameQuestions = await json(base, '/api/game/questions?grade=Grade%201&difficulty=Easy');
    assert.equal(gameQuestions.status, 200, 'Android question retrieval must pass under the restricted role; response=' + JSON.stringify(gameQuestions.body));
    assert.equal(gameQuestions.body.questions.length, 5);
    assert.equal(gameQuestions.body.availability.available, true);

    const lease = await json(base, '/api/playtime/start', {
      method: 'POST',
      body: { parent_id: parentCode, student_id: studentCode, student_name: 'Synthetic Student' },
    });
    assert.equal(lease.status, 201, 'Android playtime start must pass under the restricted role; response=' + JSON.stringify(lease.body));
    assert.equal(lease.body.can_play, true);
    const activeScreenTime = await json(base, '/api/playtime', { token: adminToken });
    assert.equal(activeScreenTime.status, 200, 'Admin Screen Time must read active gameplay under the restricted role');
    assert.equal(activeScreenTime.body.summary.total_records, 1);
    assert.equal(activeScreenTime.body.summary.playing_count, 1);
    assert.equal(activeScreenTime.body.data.length, 1);
    assert.equal(activeScreenTime.body.data[0].status, 'Playing');
    const parentScreenTime = await json(base, '/api/playtime/my-children', { token: parentToken });
    assert.equal(parentScreenTime.status, 200, 'Parent Screen Time view must read its linked child under the restricted role');
    assert.equal(parentScreenTime.body.summary.total_records, 1);
    assert.equal(parentScreenTime.body.summary.playing_count, 1);
    const save = await json(base, '/api/game/result', {
      method: 'POST',
      body: {
        parent_id: parentCode, student_id: studentCode, student_name: 'Synthetic Student',
        grade_level: 'Grade 1', difficulty: 'Easy', math_topic: 'Addition',
        score: 1, total_items: 1, playtime_session_id: lease.body.session_id,
        playtime_session_credential: lease.body.session_credential,
        result_event_id: 'pr61-runtime-route-save-1',
        telemetry_contract_version: '2.0', quest_graph_version: QUEST_GRAPH_VERSION,
        session_id: lease.body.session_id, map_id: 'pinehill',
        canonical_quest_id: 'oakleaf', canonical_task_id: PLAYER_FACING_TASKS[0],
        canonical_battle_id: 'synthetic-battle', canonical_milestone_id: 'synthetic-question-6',
        question_presented_at: new Date(Date.now() - 12000).toISOString(),
        answer_submitted_at: new Date(Date.now() - 2000).toISOString(),
        response_time_seconds: 10, question_set_id: fileId, question_id: questionIds[0],
      },
    });
    assert.equal(save.status, 201, 'Android game save must pass under the restricted role; response=' + JSON.stringify(save.body));
    assert.equal(save.body.resolved, true);
    const savedProgress = await json(base, '/api/game/progress', {
      method: 'POST',
      body: {
        parent_id: parentCode, student_id: studentCode, student_name: 'Synthetic Student',
        grade_level: 'Grade 1', current_quest: 'Synthetic saved quest', current_scene: 'SyntheticScene',
        current_map: 'pinehill', difficulty_level: 'Easy', score: 4, correct_answers: 4,
        total_questions: 6, accuracy_rate: 66.67, progress_percentage: 60,
        total_quests_completed: 1, learning_cycle_version: 0,
        playtime_session_id: lease.body.session_id, playtime_session_credential: lease.body.session_credential,
      },
    });
    assert.equal(savedProgress.status, 201, 'Android progress save must pass under the restricted role; response=' + JSON.stringify(savedProgress.body));
    const activity = await json(base, '/api/game/activity', {
      method: 'POST',
      body: {
        session_id: lease.body.session_id, session_credential: lease.body.session_credential,
        learning_cycle_version: 0, event_type: 'task_completed',
        event_key: 'pr61-runtime-activity-1', activity_event_id: 'pr61-runtime-activity-1',
        task_id: 'tutorial', canonical_activity_id: 'tutorial', canonical_quest_id: 'oakleaf',
        canonical_task_id: 'tutorial', canonical_milestone_id: 'tutorial.complete',
        current_quest: "Go to the Teacher's House", map_id: 'pinehill', is_player_facing: true,
        started_at: new Date(Date.now() - 60000).toISOString(),
        completed_at: new Date().toISOString(), duration_seconds: 58,
      },
    });
    assert.equal(activity.status, 201, 'Android progress telemetry must pass under the restricted role');
    const endedSession = await json(base, '/api/playtime/end', {
      method: 'POST',
      body: { session_id: lease.body.session_id, session_credential: lease.body.session_credential },
    });
    assert.equal(endedSession.status, 200, 'Android session end must pass under the restricted role; response=' + JSON.stringify(endedSession.body));
    assert.equal(endedSession.body.session.status, 'Completed', 'the session lifecycle must be persisted as completed');
    assert.ok(endedSession.body.session.end_time, 'completed sessions must retain their end time');
    assert.ok(Number(endedSession.body.session.total_playtime_seconds) >= 0, 'completed sessions must retain a bounded playtime total');
    const completedScreenTime = await json(base, '/api/playtime', { token: adminToken });
    assert.equal(completedScreenTime.status, 200, 'Admin Screen Time must read completed gameplay under the restricted role');
    assert.equal(completedScreenTime.body.summary.total_records, 1);
    assert.equal(completedScreenTime.body.summary.playing_count, 0);
    assert.equal(completedScreenTime.body.data.length, 1);
    assert.equal(completedScreenTime.body.data[0].status, 'Offline', 'monitoring status represents current presence after the lease ends');
    assert.equal(completedScreenTime.body.data[0].presence_status, 'Offline');
    assert.ok(completedScreenTime.body.data[0].end_time, 'monitoring records must retain the ended session timestamp');
    assert.equal(
      Number(completedScreenTime.body.data[0].total_playtime_seconds),
      Number(endedSession.body.session.total_playtime_seconds),
      'monitoring totals must match the persisted ended session',
    );
    const completedParentScreenTime = await json(base, '/api/playtime/my-children', { token: parentToken });
    assert.equal(completedParentScreenTime.status, 200, 'Parent Screen Time must read completed linked gameplay under the restricted role');
    assert.equal(completedParentScreenTime.body.data[0].status, 'Offline');
    assert.ok(completedParentScreenTime.body.data[0].end_time);
    assert.equal(
      Number(completedParentScreenTime.body.data[0].total_playtime_seconds),
      Number(endedSession.body.session.total_playtime_seconds),
    );

    const persisted = await admin.query(
      'SELECT ' +
      '(SELECT COUNT(*)::int FROM public.game_results WHERE resolved_student_id=$1) AS results, ' +
      '(SELECT COUNT(*)::int FROM public.student_quest_milestones WHERE student_id=$1) AS milestones, ' +
      '(SELECT COUNT(*)::int FROM public.activity_logs WHERE student_id=$1) AS activities, ' +
      '(SELECT COUNT(*)::int FROM public.student_ai_insights WHERE student_id=$1) AS insights',
      [student]
    );
    assert.ok(persisted.rows[0].results >= 6);
    assert.ok(persisted.rows[0].milestones >= 2);
    assert.ok(persisted.rows[0].activities >= 1);
    assert.equal(persisted.rows[0].insights, 1);

    await admin.query('UPDATE public.learning_files SET deleted_at=NOW() WHERE id = ANY($1)', [[draftFileId, subtractionFileId, unselectedTrashFileId]]);
    const emptiedTrash = await json(base, '/api/learning-files/trash', {
      method: 'DELETE', token: teacherToken,
      body: { file_ids: [draftFileId, subtractionFileId], reason: 'Synthetic restricted-role Trash integration test.' },
    });
    assert.equal(emptiedTrash.status, 200, 'Empty Trash must execute under its isolated restricted role; response=' + JSON.stringify(emptiedTrash.body));
    assert.deepEqual(emptiedTrash.body.deleted_file_ids, [draftFileId]);
    assert.deepEqual(emptiedTrash.body.retained_items, [{
      file_id: subtractionFileId,
      title: 'Synthetic Subtraction Set',
      reason_code: 'QUESTION_SET_HISTORY_PREVENTS_PERMANENT_DELETE',
    }]);
    const trashVerification = await admin.query(
      'SELECT ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$1) AS deleted_file_count, ' +
      '(SELECT COUNT(*)::int FROM public.questions WHERE learning_file_id=$1) AS deleted_question_count, ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$2 AND deleted_at IS NOT NULL) AS retained_file_count, ' +
      '(SELECT COUNT(*)::int FROM public.game_results WHERE question_set_id=$2) AS retained_history_count, ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$3 AND deleted_at IS NOT NULL) AS unselected_trash_retained_count',
      [draftFileId, subtractionFileId, unselectedTrashFileId]
    );
    assert.equal(trashVerification.rows[0].deleted_file_count, 0);
    assert.equal(trashVerification.rows[0].deleted_question_count, 0);
    assert.equal(trashVerification.rows[0].retained_file_count, 1);
    assert.equal(Number(trashVerification.rows[0].retained_history_count), 4);
    assert.equal(trashVerification.rows[0].unselected_trash_retained_count, 1);

    const liveSourceId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,deleted_at,publish_status,content_role,generation_status) VALUES " +
      "('Synthetic trashed source with live dependent','source-active.pptx','/source-active.pptx','Grade 1','Easy'," +
      "'lesson','Mathematics',false,'lesson',$1,1024,NOW(),'staged','lesson_source','source_ready') RETURNING id",
      [teacher]
    )).rows[0].id;
    const liveChildId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,deleted_at,publish_status,content_role,source_learning_file_id," +
      "generation_status,approval_status,approved_at,approved_by) VALUES " +
      "('Synthetic active dependent set','source-active.pptx','/active-dependent.json','Grade 1','Easy','lesson'," +
      "'Mathematics',true,'lesson',$1,1024,NULL,'active','question_set',$2,'ready_for_review','approved',NOW(),$1) " +
      "RETURNING id",
      [teacher, liveSourceId]
    )).rows[0].id;
    const liveChildQuestionId = (await admin.query(
      "INSERT INTO public.questions (learning_file_id,question,options,correct_answer,grade_level,difficulty," +
      "math_topic,source,published,topic_id) VALUES ($1,'Synthetic dependent question',$2::jsonb,'4','Grade 1'," +
      "'Easy','Basic Addition','synthetic',true,'basic_addition') RETURNING id",
      [liveChildId, JSON.stringify(['1','2','3','4'])]
    )).rows[0].id;
    const liveChildResultId = (await admin.query(
      "INSERT INTO public.game_results (parent_id,student_name,resolved_student_id,grade_level,difficulty," +
      "math_topic,score,total_items,percentage,question_set_id,question_id,is_unlinked) " +
      "VALUES ($1,'Synthetic Student',$2,'Grade 1','Easy','Basic Addition',1,1,100,$3,$4,false) RETURNING id",
      [parentCode, student, liveChildId, liveChildQuestionId]
    )).rows[0].id;

    const liveSourceTrash = await json(base, '/api/learning-files/trash', {
      method: 'DELETE', token: teacherToken,
      body: { file_ids: [liveSourceId], reason: 'Synthetic live-source dependency safety test.' },
    });
    assert.equal(liveSourceTrash.status, 200);
    assert.deepEqual(liveSourceTrash.body.deleted_file_ids, []);
    assert.deepEqual(liveSourceTrash.body.retained_items, [{
      file_id: liveSourceId,
      title: 'Synthetic trashed source with live dependent',
      reason_code: 'REUSABLE_SOURCE_STILL_REFERENCED',
    }]);
    const liveDependencyVerification = await admin.query(
      'SELECT ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$1 AND deleted_at IS NOT NULL) AS source_retained, ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$2 AND deleted_at IS NULL AND source_learning_file_id=$1) AS live_child_retained, ' +
      '(SELECT COUNT(*)::int FROM public.questions WHERE id=$3 AND learning_file_id=$2) AS live_question_retained, ' +
      '(SELECT COUNT(*)::int FROM public.game_results WHERE id=$4 AND question_set_id=$2 AND question_id=$3) AS history_retained',
      [liveSourceId, liveChildId, liveChildQuestionId, liveChildResultId]
    );
    assert.deepEqual(liveDependencyVerification.rows[0], {
      source_retained: 1,
      live_child_retained: 1,
      live_question_retained: 1,
      history_retained: 1,
    });

    const unselectedSourceId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,deleted_at,publish_status,content_role,generation_status) VALUES " +
      "('Synthetic source with unselected trashed child','unselected-source.pptx','/unselected-source.pptx'," +
      "'Grade 1','Easy','lesson','Mathematics',false,'lesson',$1,1024,NOW(),'staged','lesson_source','source_ready') " +
      "RETURNING id",
      [teacher]
    )).rows[0].id;
    const unselectedChildId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,deleted_at,publish_status,content_role,source_learning_file_id," +
      "generation_status) VALUES ('Synthetic unselected trashed child','unselected-source.pptx','/unselected-child.json'," +
      "'Grade 1','Easy','lesson','Mathematics',false,'lesson',$1,512,NOW(),'staged','question_set',$2,'ready_for_review') " +
      "RETURNING id",
      [teacher, unselectedSourceId]
    )).rows[0].id;
    const unselectedChildTrash = await json(base, '/api/learning-files/trash', {
      method: 'DELETE', token: teacherToken,
      body: { file_ids: [unselectedSourceId], reason: 'Synthetic unselected-child safety test.' },
    });
    assert.equal(unselectedChildTrash.status, 200);
    assert.deepEqual(unselectedChildTrash.body.deleted_file_ids, []);
    assert.deepEqual(unselectedChildTrash.body.retained_items, [{
      file_id: unselectedSourceId,
      title: 'Synthetic source with unselected trashed child',
      reason_code: 'TRASHED_DERIVATIVE_NOT_SELECTED',
    }]);
    const selectedDependencyCleanup = await json(base, '/api/learning-files/trash', {
      method: 'DELETE', token: teacherToken,
      body: { file_ids: [unselectedSourceId, unselectedChildId], reason: 'Synthetic selected-dependency cleanup test.' },
    });
    assert.equal(selectedDependencyCleanup.status, 200);
    assert.deepEqual(selectedDependencyCleanup.body.deleted_file_ids, [unselectedChildId, unselectedSourceId]);
    assert.deepEqual(selectedDependencyCleanup.body.retained_items, []);

    const trashedCandidateId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,deleted_at,publish_status,content_role,generation_status) VALUES " +
      "('Synthetic selected trashed candidate','selected-trash.json','/selected-trash.json','Grade 1','Easy'," +
      "'fixed_questions','Mathematics',false,'fixed',$1,128,NOW(),'staged','question_set','complete') RETURNING id",
      [teacher]
    )).rows[0].id;
    const untrashedCandidateId = (await admin.query(
      "INSERT INTO public.learning_files (title,file_name,file_url,grade_level,difficulty,file_type,subject," +
      "published,source,uploaded_by,file_size,deleted_at,publish_status,content_role,generation_status) VALUES " +
      "('Synthetic active non-trash candidate','active.json','/active.json','Grade 1','Easy','fixed_questions'," +
      "'Mathematics',true,'fixed',$1,128,NULL,'active','question_set','complete') RETURNING id",
      [teacher]
    )).rows[0].id;
    const mixedTrashSelection = await json(base, '/api/learning-files/trash', {
      method: 'DELETE', token: teacherToken,
      body: { file_ids: [trashedCandidateId, untrashedCandidateId], reason: 'Synthetic Trash-scope enforcement test.' },
    });
    assert.equal(mixedTrashSelection.status, 404);
    assert.match(mixedTrashSelection.body.error, /no longer in Trash/i);
    const mixedTrashVerification = await admin.query(
      'SELECT ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$1 AND deleted_at IS NOT NULL) AS trashed_candidate_retained, ' +
      '(SELECT COUNT(*)::int FROM public.learning_files WHERE id=$2 AND deleted_at IS NULL AND published=true) AS active_candidate_retained',
      [trashedCandidateId, untrashedCandidateId]
    );
    assert.deepEqual(mixedTrashVerification.rows[0], {
      trashed_candidate_retained: 1,
      active_candidate_retained: 1,
    });
  } finally {
    if (appServer) await new Promise((resolve) => appServer.close(resolve));
    if (appPool) await appPool.end().catch(() => {});
    if (aiService && originalAiResolver) aiService.resolveStudentAiInsight = originalAiResolver;
    delete require.cache[serverPath];
    delete require.cache[dbPath];
    if (oldEnv.databaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldEnv.databaseUrl;
    if (oldEnv.dbSsl === undefined) delete process.env.DB_SSL;
    else process.env.DB_SSL = oldEnv.dbSsl;
    if (oldEnv.jwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldEnv.jwtSecret;
    if (oldEnv.aiEnabled === undefined) delete process.env.AI_GENERATION_ENABLED;
    else process.env.AI_GENERATION_ENABLED = oldEnv.aiEnabled;
    if (roleCreated) {
      await admin.query('DROP OWNED BY ' + role).catch(() => {});
      await admin.query('DROP ROLE IF EXISTS ' + role).catch(() => {});
    }
    await admin.end();
  }
});
