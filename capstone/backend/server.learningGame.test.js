const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildLearningFileApprovalFingerprint } = require('./learningFileApproval.utils');
const { MAX_STORED_FILE_BYTES } = require('./learningFileDownload');

const priorAiGenerationEnabled = process.env.AI_GENERATION_ENABLED;
process.env.AI_GENERATION_ENABLED = 'true';
const testUploadFiles = new Set();
test.after(() => {
  if (priorAiGenerationEnabled === undefined) delete process.env.AI_GENERATION_ENABLED;
  else process.env.AI_GENERATION_ENABLED = priorAiGenerationEnabled;
  testUploadFiles.forEach((filePath) => fs.rmSync(filePath, { force: true }));
});

const emptyResult = { rows: [] };
let queryHandler = async () => emptyResult;
let parsedPdfText = '';
let pdfParseFailure = null;
const authenticatedTeacher = { id: 1, role: 'admin', is_archived: false, session_version: 0 };

const compactSql = (sql) => String(sql || '').replace(/\s+/g, ' ').trim().toLowerCase();
const mockPool = {
  query: async (sql, params = []) => {
    const normalizedSql = compactSql(sql);
    if (normalizedSql.includes('from public.accounts where id = $1')) {
      return resultRows([authenticatedTeacher]);
    }
    return (await queryHandler(normalizedSql, params, sql)) || emptyResult;
  },
  connect: async () => ({
    query: async (sql, params = []) => {
      const normalizedSql = compactSql(sql);
      if (normalizedSql.includes('from public.accounts where id = $1')) {
        return resultRows([authenticatedTeacher]);
      }
      return (await queryHandler(normalizedSql, params, sql)) || emptyResult;
    },
    release: () => {},
  }),
};

const dbPath = require.resolve('./database/db');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: mockPool,
};

let nextUploadedFile = null;
let queuedUploadedFiles = [];
const createMiddleware = () => (req, res, next) => next();
const multerStub = () => ({
  single: () => (req, res, next) => {
    if (queuedUploadedFiles.length > 0) req.file = queuedUploadedFiles.shift();
    else if (nextUploadedFile) req.file = nextUploadedFile;
    next();
  },
  array: createMiddleware,
  fields: createMiddleware,
});
const serverDependencyStubs = {
  bcrypt: {
    compare: async () => false,
    hash: async (value) => value,
  },
  cors: () => createMiddleware(),
  jsonwebtoken: {
    sign: () => 'token',
    verify: () => ({ userId: 1, sessionVersion: 0 }),
  },
  multer: multerStub,
  'pdf-parse': async () => {
    if (pdfParseFailure) throw pdfParseFailure;
    return { text: parsedPdfText };
  },
};

const originalLoad = Module._load;
let serverExports;
Module._load = function loadWithServerStubs(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(serverDependencyStubs, request)) {
    return serverDependencyStubs[request];
  }
  return originalLoad.call(this, request, parent, isMain);
};

try {
  serverExports = require('./server');
} finally {
  Module._load = originalLoad;
}

const { app } = serverExports;

const setQueryHandler = (handler) => {
  queryHandler = handler;
};

const resultRows = (rows) => ({ rows });

const normalizeApprovalTestDifficulty = (difficulty) => ({
  Medium: 'Normal',
  Hard: 'Difficult',
}[difficulty] || difficulty);

const approvedForPublication = (learningFile, questions) => ({
  ...learningFile,
  approval_status: 'approved',
  approved_content_fingerprint: buildLearningFileApprovalFingerprint(learningFile, questions.map((question) => ({
    ...question,
    difficulty: normalizeApprovalTestDifficulty(question.difficulty),
  }))),
});

const listen = () => new Promise((resolve) => {
  const server = app.listen(0, () => resolve(server));
});

const close = (server) => new Promise((resolve, reject) => {
  server.close((err) => (err ? reject(err) : resolve()));
});

const requestJson = async (baseUrl, path, options = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer teacher-token',
      ...(options.headers || {}),
    },
  });
  return {
    status: response.status,
    body: await response.json(),
  };
};

const requestRaw = async (baseUrl, requestPath, options = {}) => fetch(`${baseUrl}${requestPath}`, {
  ...options,
  headers: {
    Authorization: 'Bearer teacher-token',
    ...(options.headers || {}),
  },
});

const writeTestUpload = (fileName, bytes) => {
  const uploadsRoot = path.resolve(process.env.UPLOADS_DIR || path.join(__dirname, 'uploads'));
  fs.mkdirSync(uploadsRoot, { recursive: true });
  const filePath = path.join(uploadsRoot, fileName);
  fs.writeFileSync(filePath, bytes);
  testUploadFiles.add(filePath);
  return filePath;
};

test('authenticated manager downloads validated source bytes with the original safe filename', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const bytes = fs.readFileSync(path.join(__dirname, 'test-fixtures', 'fixed-question-four-choice.pdf'));
  const storedName = 'pr67-download-exact.pdf';
  writeTestUpload(storedName, bytes);
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select id, file_name, file_url, file_type, source_file_mime_type')) {
      assert.deepEqual(params, [771]);
      return resultRows([{
        id: 771,
        file_name: 'Grade 1 Questions.pdf',
        file_url: `/uploads/${storedName}`,
        file_type: 'fixed_questions',
        source_file_mime_type: 'application/pdf',
        source_content_fingerprint: crypto.createHash('sha256').update(bytes).digest('hex'),
        source_file_bytes: null,
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestRaw(baseUrl, '/api/learning-files/771/download');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('content-disposition') || '', /filename="Grade 1 Questions\.pdf"/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test('download uses validated database bytes when present and does not fetch stored external URLs', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const bytes = fs.readFileSync(path.join(__dirname, 'test-fixtures', 'fixed-question-four-choice.pdf'));
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select id, file_name, file_url, file_type, source_file_mime_type')) {
      assert.deepEqual(params, [772]);
      return resultRows([{
        id: 772,
        file_name: 'Archived Questions.pdf',
        file_url: 'https://files.invalid/source.pdf',
        file_type: 'fixed_questions',
        source_file_mime_type: 'application/pdf',
        source_content_fingerprint: crypto.createHash('sha256').update(bytes).digest('hex'),
        source_file_bytes: bytes,
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestRaw(baseUrl, '/api/learning-files/772/download');
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test('download rejects missing or HTML error files and missing static uploads never become the SPA', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const html = Buffer.from('<!doctype html><title>Application fallback</title>');
  writeTestUpload('error-page.pptx', html);
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select id, file_name, file_url, file_type, source_file_mime_type')) {
      const id = Number(params[0]);
      if (id === 773) {
        return resultRows([{
          id,
          file_name: 'missing-source.pdf',
          file_url: '/uploads/pr67-missing.pdf',
          file_type: 'fixed_questions',
          source_file_mime_type: 'application/pdf',
          source_content_fingerprint: null,
          source_file_bytes: null,
        }]);
      }
      return resultRows([{
        id,
        file_name: 'error-page.pptx',
        file_url: '/uploads/error-page.pptx',
        file_type: 'lesson',
        source_file_mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        source_content_fingerprint: crypto.createHash('sha256').update(html).digest('hex'),
        source_file_bytes: null,
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const missing = await requestRaw(baseUrl, '/api/learning-files/773/download');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'SOURCE_FILE_UNAVAILABLE');

  const invalid = await requestRaw(baseUrl, '/api/learning-files/774/download');
  assert.equal(invalid.status, 409);
  assert.equal((await invalid.json()).code, 'SOURCE_FILE_INVALID');

  const staticMissing = await requestRaw(baseUrl, '/uploads/never-uploaded.pptx');
  assert.equal(staticMissing.status, 404);
  assert.match(staticMissing.headers.get('content-type') || '', /application\/json/);
  assert.equal((await staticMissing.json()).code, 'UPLOAD_NOT_FOUND');
});

test('download refuses an oversized stored database document without returning its bytes', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select id, file_name, file_url, file_type, source_file_mime_type')) {
      assert.match(sql, /octet_length\(source_file_bytes\)/);
      assert.deepEqual(params, [775]);
      return resultRows([{
        id: 775,
        file_name: 'too-large.pdf',
        file_url: '/uploads/too-large.pdf',
        file_type: 'fixed_questions',
        source_file_mime_type: 'application/pdf',
        source_content_fingerprint: null,
        source_file_bytes: null,
        source_file_bytes_size: MAX_STORED_FILE_BYTES + 1,
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestRaw(baseUrl, '/api/learning-files/775/download');
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, 'SOURCE_FILE_TOO_LARGE');
});

test('source download requires manager authentication', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let fileReadCount = 0;
  setQueryHandler(async (sql) => {
    if (sql.startsWith('select id, file_name, file_url, file_type, source_file_mime_type')) fileReadCount += 1;
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await fetch(`${baseUrl}/api/learning-files/771/download`);
  assert.equal(response.status, 401);
  assert.equal(fileReadCount, 0);
});

test('AI runtime status and generation route enforce a server-side pause before database or provider work', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const previous = process.env.AI_GENERATION_ENABLED;
  process.env.AI_GENERATION_ENABLED = 'false';
  let dataQueries = 0;
  t.after(async () => {
    process.env.AI_GENERATION_ENABLED = previous;
    setQueryHandler(async () => emptyResult);
    await close(server);
  });
  setQueryHandler(async () => {
    dataQueries += 1;
    return emptyResult;
  });

  const status = await requestJson(baseUrl, '/api/learning-files/ai-status');
  const generation = await requestJson(baseUrl, '/api/learning-files/lesson-sources/701/generate', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'paused-generation-request-701' },
    body: JSON.stringify({ grade_level: 'Grade 1', difficulty: 'Easy', expected_question_count: 5 }),
  });

  assert.deepEqual(status, {
    status: 200,
    body: {
      enabled: false,
      status: 'paused',
      code: 'AI_PAUSED',
      message: 'AI generation is temporarily paused. Recorded data and available questions remain accessible.',
    },
  });
  assert.deepEqual(generation, {
    status: 503,
    body: {
      error: 'AI generation is temporarily paused. Recorded data and available questions remain accessible.',
      code: 'AI_PAUSED',
    },
  });
  assert.equal(dataQueries, 0);
});

test('paused legacy lesson upload preserves the source without creating an empty or failed question set', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const previous = process.env.AI_GENERATION_ENABLED;
  process.env.AI_GENERATION_ENABLED = 'false';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paused-lesson-source-test-'));
  const inputPath = path.join(tempDir, 'paused-lesson.pdf');
  fs.writeFileSync(inputPath, '%PDF-1.4\npaused lesson source\n%%EOF');
  nextUploadedFile = {
    path: inputPath,
    originalname: 'paused-lesson.pdf',
    mimetype: 'application/pdf',
    size: fs.statSync(inputPath).size,
  };
  const statements = [];
  let outputPath = null;
  t.after(async () => {
    process.env.AI_GENERATION_ENABLED = previous;
    nextUploadedFile = null;
    setQueryHandler(async () => emptyResult);
    if (outputPath && fs.existsSync(outputPath)) fs.rmSync(outputPath, { force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
    await close(server);
  });
  setQueryHandler(async (sql, params) => {
    statements.push(sql);
    if (sql.startsWith('insert into public.learning_files')) {
      outputPath = path.join(__dirname, 'uploads', path.basename(params[2]));
      return resultRows([{
        id: 9701,
        title: params[0],
        file_name: params[1],
        file_url: params[2],
        file_type: 'lesson',
        content_role: 'lesson_source',
        generation_status: 'source_ready',
        published: false,
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Paused lesson',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      file_type: 'lesson',
    }),
  });

  assert.equal(response.status, 201);
  assert.equal(response.body.code, 'AI_PAUSED');
  assert.equal(response.body.generation_status, 'not_generated');
  assert.equal(response.body.lessonSource.content_role, 'lesson_source');
  assert.equal(response.body.lessonSource.generation_status, 'source_ready');
  assert.ok(statements.some((sql) => sql.startsWith('insert into public.learning_files')));
  assert.equal(statements.some((sql) => sql.includes('insert into public.questions')), false);
  assert.equal(statements.some((sql) => sql.includes("'generating'")), false);
});

test('staged preview question edits are structural, transactional, audited, and invalidate approval', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const statements = [];
  let active = false;
  let hasHistoricalResults = false;
  let updatedQuestion = null;
  let auditParams = null;
  const learningFile = {
    id: 77,
    title: 'Editable set',
    file_name: 'editable.docx',
    file_url: '/uploads/editable.docx',
    file_type: 'fixed_questions',
    content_role: 'question_set',
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    math_topic: 'Basic Addition',
    topic_id: 'basic_addition',
    published: false,
    publish_status: 'staged',
    approval_status: 'approved',
    requested_question_count: 5,
  };
  const questions = Array.from({ length: 5 }, (_, index) => ({
    id: 770 + index,
    learning_file_id: 77,
    question: `Question ${index + 1}`,
    options: ['1', '2', '3', '4'],
    correct_answer: '2',
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    math_topic: 'Basic Addition',
    topic_id: 'basic_addition',
  }));
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql, params) => {
    if (['begin', 'commit', 'rollback'].includes(sql)) {
      statements.push(sql);
      return emptyResult;
    }
    if (sql.startsWith('select * from public.learning_files where id = $1') && sql.includes('for update')) {
      return resultRows([{ ...learningFile, published: active, publish_status: active ? 'active' : 'staged' }]);
    }
    if (sql.startsWith('select 1 from public.game_results where question_set_id = $1')) {
      return hasHistoricalResults ? resultRows([{ referenced: 1 }]) : emptyResult;
    }
    if (sql.startsWith('select * from public.questions where id = $1')) return resultRows([questions[0]]);
    if (sql.startsWith('update public.questions set question = $1')) {
      updatedQuestion = {
        ...questions[0], question: params[0], options: JSON.parse(params[1]), correct_answer: params[2],
        grade_level: params[3], difficulty: params[4], math_topic: params[5], topic_id: params[6],
      };
      return resultRows([updatedQuestion]);
    }
    if (sql.startsWith('update public.learning_files set approval_status')) {
      return resultRows([{ ...learningFile, approval_status: 'review_required', approved_content_fingerprint: null }]);
    }
    if (sql.startsWith('select id, learning_file_id, question, options, correct_answer')) {
      return resultRows([updatedQuestion || questions[0], ...questions.slice(1)]);
    }
    if (sql.startsWith('insert into public.admin_audit_logs')) {
      auditParams = params;
      return resultRows([{ id: 91 }]);
    }
    return emptyResult;
  });

  const invalid = await requestJson(baseUrl, '/api/learning-files/77/questions/770', {
    method: 'PUT',
    body: JSON.stringify({ question: 'Invalid', options: ['1', '1', '3', '4'], correct_answer: '1' }),
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(statements, []);

  const saved = await requestJson(baseUrl, '/api/learning-files/77/questions/770', {
    method: 'PUT',
    body: JSON.stringify({
      question: 'What is two plus three?',
      options: ['4', '5', '6', '7'],
      correct_answer: '5',
      topic_id: 'basic_addition',
    }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.question.correct_answer, '5');
  assert.equal(saved.body.file.approval_status, 'review_required');
  assert.deepEqual(statements, ['begin', 'commit']);
  assert.equal(auditParams[1], 'Edit Question');
  assert.equal(auditParams[5], 'question_edit');
  assert.equal(JSON.parse(auditParams[7]).correct_answer, '2');
  assert.equal(JSON.parse(auditParams[8]).correct_answer, '5');

  statements.length = 0;
  active = true;
  const blocked = await requestJson(baseUrl, '/api/learning-files/77/questions/770', {
    method: 'PUT',
    body: JSON.stringify({ question: 'Blocked edit', options: ['4', '5', '6', '7'], correct_answer: '5' }),
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_EDITED');
  assert.deepEqual(statements, ['begin', 'rollback']);

  statements.length = 0;
  active = false;
  hasHistoricalResults = true;
  const historicalBlocked = await requestJson(baseUrl, '/api/learning-files/77/questions/770', {
    method: 'PUT',
    body: JSON.stringify({ question: 'Historical edit', options: ['4', '5', '6', '7'], correct_answer: '5' }),
  });
  assert.equal(historicalBlocked.status, 409);
  assert.equal(historicalBlocked.body.code, 'QUESTION_SET_HISTORY_PREVENTS_EDIT');
  assert.deepEqual(statements, ['begin', 'rollback']);
});

test('Lesson Manager registry endpoint returns only versioned static curriculum metadata and rejects writes', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let queryCount = 0;
  setQueryHandler(async () => {
    queryCount += 1;
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await fetch(`${baseUrl}/api/curriculum/registry`, {
    headers: { Authorization: 'Bearer teacher-token' },
  });
  assert.equal(response.status, 200);
  const registry = await response.json();
  assert.equal(registry.version, '2026-08-31');
  assert.equal(registry.grades.length, 6);
  assert.equal(registry.difficulties.length, 3);
  assert.equal(registry.topics.length, 25);
  assert.equal(registry.scopes.length, 18);
  assert.equal(registry.topics.some((topic) => topic.topic_id === 'basic_addition' && topic.display_label === 'Basic Addition'), true);
  assert.equal(Object.hasOwn(registry, 'questions'), false);
  assert.match(response.headers.get('etag') || '', /2026-08-31/);
  assert.equal(queryCount, 0);

  const unauthenticated = await fetch(`${baseUrl}/api/curriculum/registry`);
  assert.equal(unauthenticated.status, 401);
  const writeAttempt = await fetch(`${baseUrl}/api/curriculum/registry`, {
    method: 'POST',
    headers: { Authorization: 'Bearer teacher-token' },
  });
  assert.equal(writeAttempt.status, 404);
});

test('question publishing replaces the active Godot bundle for one Grade and Difficulty pool', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let unpublishedLearningFiles = null;
  let unpublishedQuestions = null;
  let publishedLearningFile = null;
  let publishedQuestions = null;
  let publicationAudit = null;

  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      const learningFile = {
        id: 77,
        title: 'addition-quiz',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
        subject: 'Mathematics',
        deleted_at: null,
      };
      return resultRows([approvedForPublication(learningFile, [{
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
      }])]);
    }
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) {
      return resultRows([{
        id: 101,
        learning_file_id: 77,
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
      }]);
    }
    if (sql.startsWith('select count(*)::integer as question_count') && sql.includes('from public.questions')) {
      return resultRows([{ question_count: 1 }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('published = false')) {
      unpublishedLearningFiles = { sql, params };
      return emptyResult;
    }
    if (sql.startsWith('update public.questions q') && sql.includes('published = false')) {
      unpublishedQuestions = { sql, params };
      return emptyResult;
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('published = true')) {
      publishedLearningFile = { sql, params };
      return resultRows([{ id: 77, published: true }]);
    }
    if (sql.startsWith('update public.questions') && sql.includes('published = true')) {
      publishedQuestions = { sql, params };
      return emptyResult;
    }
    if (sql.startsWith('insert into public.admin_audit_logs')) {
      publicationAudit = { sql, params };
      return emptyResult;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/77', { method: 'POST' });

  assert.equal(response.status, 200);
  assert.deepEqual(unpublishedLearningFiles.params, ['Grade 1', 'Normal', 77]);
  assert.doesNotMatch(unpublishedLearningFiles.sql, /topic_id|math_topic/i);
  assert.match(unpublishedLearningFiles.sql, /id <> \$3/);
  assert.deepEqual(unpublishedQuestions.params, ['Grade 1', 'Normal', 77]);
  assert.doesNotMatch(unpublishedQuestions.sql, /topic_id|math_topic/i);
  assert.match(unpublishedQuestions.sql, /lf\.id <> \$3/);
  assert.deepEqual(publishedLearningFile.params, [77, 1]);
  assert.deepEqual(publishedQuestions.params, [77]);
  assert.match(publicationAudit.sql, /push question set to game/i);
  assert.match(publicationAudit.sql, /question_set_published/i);
});

test('publishing locks active files separately from grouped active-set count summaries', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let activeScopeLock = null;
  let activeScopeSummary = null;
  let publicationMutationAttempted = false;
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      const learningFile = {
        id: 42,
        title: 'Approved Grade 1 Easy Set',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        subject: 'Mathematics',
        deleted_at: null,
      };
      return resultRows([approvedForPublication(learningFile, [{
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
      }])]);
    }
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) {
      return resultRows([{
        id: 4201,
        learning_file_id: 42,
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
      }]);
    }
    if (sql.startsWith('select lf.id') && sql.includes('from public.learning_files lf') && sql.includes('for update')) {
      activeScopeLock = { sql, params };
      return resultRows([{ id: 41 }]);
    }
    if (sql.startsWith('select lf.id') && sql.includes('from public.learning_files lf') && sql.includes('group by learning_file_id')) {
      activeScopeSummary = { sql, params };
      return resultRows([{
        id: 41,
        title: 'Existing Grade 1 Easy Set',
        file_name: 'existing-grade-1-easy.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        question_count: 5,
      }]);
    }
    if (sql.startsWith('update public.learning_files') || sql.startsWith('update public.questions')) {
      publicationMutationAttempted = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/42', { method: 'POST' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'ACTIVE_SET_REPLACEMENT_CONFIRMATION_REQUIRED');
  assert.equal(response.body.replacement.current_active.id, 41);
  assert.equal(response.body.replacement.current_active.question_count, 5);
  assert.deepEqual(activeScopeLock.params, ['Grade 1', 'Easy', 42]);
  assert.match(activeScopeLock.sql, /for update/i);
  assert.doesNotMatch(activeScopeLock.sql, /group by/i);
  assert.deepEqual(activeScopeSummary.params, [[41]]);
  assert.match(activeScopeSummary.sql, /group by learning_file_id/i);
  assert.doesNotMatch(activeScopeSummary.sql, /for update/i);
  assert.equal(publicationMutationAttempted, false);
});

test('removing an active question set is transactional and preserves its approval record', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let lifecycleUpdate = null;
  let questionUpdate = null;
  let auditInsert = null;
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      return resultRows([{
        id: 77,
        title: 'Approved Addition Set',
        file_name: 'approved-addition.json',
        file_url: '/uploads/approved-addition.json',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        subject: 'Mathematics',
        published: true,
        publish_status: 'active',
        approval_status: 'approved',
        approved_at: '2026-09-01T00:00:00.000Z',
        approved_by: 19,
        approved_content_fingerprint: 'approved-fingerprint',
        deleted_at: null,
      }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('published = false')) {
      lifecycleUpdate = { sql, params };
      return resultRows([{
        id: 77,
        title: 'Approved Addition Set',
        file_name: 'approved-addition.json',
        file_url: '/uploads/approved-addition.json',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        published: false,
        publish_status: 'staged',
        approval_status: 'approved',
        approved_at: '2026-09-01T00:00:00.000Z',
        approved_by: 19,
        approved_content_fingerprint: 'approved-fingerprint',
      }]);
    }
    if (sql.startsWith('update public.questions set published = false')) {
      questionUpdate = { sql, params };
      return emptyResult;
    }
    if (sql.startsWith('insert into public.admin_audit_logs')) {
      auditInsert = { sql, params };
      return emptyResult;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' });

  assert.equal(response.status, 200);
  assert.equal(response.body.learningFile.id, 77);
  assert.equal(response.body.learningFile.file_name, 'approved-addition.json');
  assert.equal(response.body.learningFile.file_url, '/uploads/approved-addition.json');
  assert.equal(response.body.learningFile.publish_status, 'staged');
  assert.equal(response.body.learningFile.lifecycle.label, 'Approved');
  assert.equal(response.body.learningFile.lifecycle.publishLabel, 'Not in Game');
  assert.deepEqual(lifecycleUpdate.params, [77]);
  assert.doesNotMatch(lifecycleUpdate.sql, /approval_status|approved_at|approved_by|approved_content_fingerprint/i);
  assert.deepEqual(questionUpdate.params, [77]);
  assert.match(auditInsert.sql, /remove question set from game/i);
  assert.match(auditInsert.sql, /question_set_unpublished/i);
});

test('Remove from Game rejects inactive and deleted sets without mutating questions or audit history', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let questionOrAuditMutationAttempted = false;
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      return Number(params[0]) === 77
        ? resultRows([{ id: 77, published: false, publish_status: 'staged', deleted_at: null }])
        : emptyResult;
    }
    if (sql.startsWith('update public.questions') || sql.startsWith('insert into public.admin_audit_logs')) {
      questionOrAuditMutationAttempted = true;
    }
    return emptyResult;
  });

  const inactive = await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' });
  const deleted = await requestJson(baseUrl, '/api/questions/unpublish/78', { method: 'POST' });

  assert.equal(inactive.status, 409);
  assert.equal(inactive.body.code, 'QUESTION_SET_NOT_ACTIVE');
  assert.equal(deleted.status, 404);
  assert.equal(questionOrAuditMutationAttempted, false);
});

test('active question sets cannot bypass Remove from Game through rename or metadata edits', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let lifecycleMutationAttempted = false;
  setQueryHandler(async (sql) => {
    if (sql.startsWith('select id, published, publish_status from public.learning_files')) {
      return resultRows([{ id: 77, published: true, publish_status: 'active', deleted_at: null }]);
    }
    if (sql.startsWith('update public.learning_files') || sql.startsWith('update public.questions')) {
      lifecycleMutationAttempted = true;
    }
    return emptyResult;
  });

  const rename = await requestJson(baseUrl, '/api/learning-files/77/rename', {
    method: 'PUT',
    body: JSON.stringify({ title: 'renamed-active-set' }),
  });
  const metadata = await requestJson(baseUrl, '/api/learning-files/77', {
    method: 'PUT',
    body: JSON.stringify({
      title: 'renamed-active-set',
      grade_level: 'Grade 1',
      difficulty: 'Normal',
      file_type: 'fixed_questions',
    }),
  });

  assert.equal(rename.status, 409);
  assert.equal(rename.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_EDITED');
  assert.equal(metadata.status, 409);
  assert.equal(metadata.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_EDITED');
  assert.equal(lifecycleMutationAttempted, false);
});

test('Remove from Game keeps Lesson Manager authorization and Parent/Teacher scope rules authoritative', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalRole = authenticatedTeacher.role;
  t.after(async () => {
    authenticatedTeacher.role = originalRole;
    setQueryHandler(async () => emptyResult);
    await close(server);
  });
  setQueryHandler(async () => emptyResult);

  authenticatedTeacher.role = 'admin';
  assert.equal((await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' })).status, 404);

  authenticatedTeacher.role = 'teacher';
  assert.equal((await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' })).status, 404);

  authenticatedTeacher.role = 'parent_teacher';
  const parentTeacherParentScope = await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' });
  assert.equal(parentTeacherParentScope.status, 403);
  assert.equal(parentTeacherParentScope.body.code, 'LESSON_MANAGER_TEACHER_SCOPE_REQUIRED');
  assert.equal((await requestJson(baseUrl, '/api/questions/unpublish/77?scope=teacher', { method: 'POST' })).status, 404);

  authenticatedTeacher.role = 'parent';
  assert.equal((await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' })).status, 403);

  authenticatedTeacher.role = 'student';
  assert.equal((await requestJson(baseUrl, '/api/questions/unpublish/77', { method: 'POST' })).status, 403);
});

test('same Grade and Difficulty active content requires replacement confirmation and lists legacy active sets', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let publicationMutationAttempted = false;
  setQueryHandler(async (sql) => {
    if (sql === 'begin' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      const learningFile = {
        id: 78,
        title: 'Replacement Basic Addition',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
        subject: 'Mathematics',
        deleted_at: null,
      };
      return resultRows([approvedForPublication(learningFile, [{
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
      }])]);
    }
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) {
      return resultRows([{
        id: 7801,
        learning_file_id: 78,
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
      }]);
    }
    if (sql.startsWith('select lf.id') && sql.includes('from public.learning_files') && sql.includes('for update')) {
      return resultRows([{ id: 8 }, { id: 9 }]);
    }
    if (sql.includes('from public.learning_files') && sql.includes('group by learning_file_id')) {
      return resultRows([{
        id: 8,
        title: 'Current Addition',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
        question_count: 5,
      }, {
        id: 9,
        title: 'Current Shapes',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Shapes',
        question_count: 5,
      }]);
    }
    if (sql.startsWith('update public.learning_files') || sql.startsWith('update public.questions')) {
      publicationMutationAttempted = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/78', { method: 'POST' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'ACTIVE_SET_REPLACEMENT_CONFIRMATION_REQUIRED');
  assert.equal(response.body.replacement.current_active.id, 8);
  assert.deepEqual(response.body.replacement.affected_active.map((set) => set.id), [8, 9]);
  assert.equal(response.body.replacement.current_active.difficulty, 'Normal');
  assert.equal(response.body.replacement.new_set.id, 78);
  assert.equal(response.body.replacement.new_set.difficulty, 'Normal');
  assert.equal(publicationMutationAttempted, false);
});

test('a confirmed same-scope replacement supersedes only the active set inside one transaction', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let supersededParams = null;
  let activatedParams = null;
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      const learningFile = {
        id: 80,
        title: 'Confirmed Replacement',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
        subject: 'Mathematics',
        deleted_at: null,
      };
      return resultRows([approvedForPublication(learningFile, [{
        question: 'What is 3 + 4?',
        options: ['5', '6', '7', '8'],
        correct_answer: '7',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
      }])]);
    }
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) {
      return resultRows([{
        id: 180,
        learning_file_id: 80,
        question: 'What is 3 + 4?',
        options: ['5', '6', '7', '8'],
        correct_answer: '7',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
      }]);
    }
    if (sql.startsWith('select lf.id') && sql.includes('from public.learning_files lf')) {
      return resultRows([{
        id: 8,
        title: 'Current Addition',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
        question_count: 5,
      }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("publish_status = 'superseded'")) {
      supersededParams = params;
      return emptyResult;
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('published = true')) {
      activatedParams = params;
      return resultRows([{ id: 80, published: true, publish_status: 'active', difficulty: 'Normal' }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/80', {
    method: 'POST',
    body: JSON.stringify({ confirm_replacement: true }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(supersededParams, ['Grade 1', 'Normal', 80]);
  assert.deepEqual(activatedParams, [80, 1]);
});

test('a confirmed same-scope replacement stays transactional when activation fails', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let rollbackCalled = false;
  let oldActiveSupersedeAttempted = false;
  setQueryHandler(async (sql) => {
    if (sql === 'begin') return emptyResult;
    if (sql === 'rollback') {
      rollbackCalled = true;
      return emptyResult;
    }
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      const learningFile = {
        id: 79,
        title: 'Confirmed Addition Replacement',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
        subject: 'Mathematics',
        deleted_at: null,
      };
      return resultRows([approvedForPublication(learningFile, [{
        question: 'What is 3 + 4?',
        options: ['6', '7', '8', '9'],
        correct_answer: '7',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
      }])]);
    }
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) {
      return resultRows([{
        id: 7901,
        learning_file_id: 79,
        question: 'What is 3 + 4?',
        options: ['6', '7', '8', '9'],
        correct_answer: '7',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
      }]);
    }
    if (sql.includes('from public.learning_files') && sql.includes('publish_status = \'active\'')) {
      return resultRows([{ id: 8, title: 'Current Addition', question_count: 5 }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('published = false')) {
      oldActiveSupersedeAttempted = true;
      return emptyResult;
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('published = true')) {
      throw new Error('simulated activation failure');
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/79', {
    method: 'POST',
    body: JSON.stringify({ confirm_replacement: true }),
  });

  assert.equal(response.status, 500);
  assert.equal(oldActiveSupersedeAttempted, true);
  assert.equal(rollbackCalled, true);
});

test('an invalid legacy-shaped Set 13 cannot be published or mutate publication state', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let publicationUpdateAttempted = false;
  setQueryHandler(async (sql) => {
    if (sql === 'begin' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      return resultRows([{
        id: 13,
        title: 'legacy-set-13',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        topic_id: 'basic_addition',
        math_topic: 'Basic Addition',
        subject: 'Mathematics',
        deleted_at: null,
      }]);
    }
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) {
      return resultRows([{
        id: 1301,
        learning_file_id: 13,
        question: 'What is 2 + 3?',
        options: ['4', '5', '6'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
      }]);
    }
    if (sql.startsWith('update public.learning_files') || sql.startsWith('update public.questions')) {
      publicationUpdateAttempted = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/13', { method: 'POST' });

  assert.equal(response.status, 422);
  assert.equal(response.body.code, 'QUESTION_SET_VALIDATION_FAILED');
  assert.equal(publicationUpdateAttempted, false);
  assert.match(response.body.validation.questions[0].validation_errors.join(' '), /Exactly four/);
});

test('an approved declared Shapes set with a multi-topic-looking heading can publish its exact scope', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let activatedParams = null;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const questions = [
    {
      id: 1401,
      learning_file_id: 14,
      question: 'How many sides does a square have?',
      options: ['3', '4', '5', '6'],
      correct_answer: '4',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Shapes',
    },
  ];
  const learningFile = approvedForPublication({
    id: 14,
    title: 'shapes-review.docx',
    file_type: 'fixed_questions',
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    topic_id: 'shapes',
    math_topic: 'Shapes',
    document_topic: 'Basic Addition, Subtraction, Shapes, and Place Value',
    subject: 'Mathematics',
    deleted_at: null,
    published: false,
    publish_status: 'staged',
  }, questions);

  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) return resultRows([learningFile]);
    if (sql.startsWith('select id, learning_file_id') && sql.includes('from public.questions')) return resultRows(questions);
    if (sql.startsWith('select lf.id') && sql.includes('from public.learning_files lf')) return emptyResult;
    if (sql.startsWith('update public.learning_files') && sql.includes('published = true')) {
      activatedParams = params;
      return resultRows([{ ...learningFile, published: true, publish_status: 'active' }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/questions/publish/14', { method: 'POST' });

  assert.equal(response.status, 200);
  assert.deepEqual(activatedParams, [14, 1]);
  assert.equal(response.body.learningFile.topic_id, 'shapes');
});

test('question folder APIs expose system folders and legacy difficulty files by canonical folder', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const queryCalls = [];
  setQueryHandler(async (sql, params) => {
    if (sql.includes('from public.learning_files lf')) {
      queryCalls.push({ sql, params });
      return resultRows([{
        id: 88,
        title: 'legacy-normal',
        file_name: 'legacy-normal.json',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
        file_type: 'fixed_questions',
        published: true,
        uploaded_at: '2026-06-01T00:00:00.000Z',
      }]);
    }
    return emptyResult;
  });

  const foldersResponse = await requestJson(baseUrl, '/api/question-folders');
  const filesResponse = await requestJson(baseUrl, '/api/learning-files/folder?grade_level=Grade%201&difficulty=Medium');

  assert.equal(foldersResponse.status, 200);
  assert.equal(foldersResponse.body.root.name, 'Questions');
  assert.equal(foldersResponse.body.grades.length, 6);
  assert.deepEqual(foldersResponse.body.grades[0].difficulties.map((item) => item.name), ['Easy', 'Normal', 'Difficult']);
  assert.equal(filesResponse.status, 200);
  assert.equal(filesResponse.body.path, 'Questions/Grade 1/Normal');
  assert.equal(filesResponse.body.files[0].difficulty, 'Normal');
  assert.equal(filesResponse.body.files[0].status, 'Active in Game');
  assert.deepEqual(queryCalls[0].params, ['Grade 1', 'Normal']);
  assert.match(queryCalls[0].sql, /normal/i);
});

test('learning file preview and rename endpoints preserve canonical folder metadata', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files') && params[0] === 77) {
      return resultRows([{
        id: 77,
        title: 'legacy-hard',
        file_name: 'legacy-hard.json',
        grade_level: 'Grade 2',
        difficulty: 'Difficult',
        math_topic: 'Problem Solving',
        file_type: 'fixed_questions',
        published: false,
        file_url: null,
      }]);
    }
    if (sql.startsWith('select id, published, publish_status from public.learning_files') && params[0] === 77) {
      return resultRows([{ id: 77, published: false, publish_status: 'staged' }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('set title = $1')) {
      return resultRows([{
        id: 77,
        title: params[0],
        file_name: 'legacy-hard.json',
        grade_level: 'Grade 2',
        difficulty: 'Difficult',
        math_topic: 'Problem Solving',
        file_type: 'fixed_questions',
        published: false,
      }]);
    }
    return emptyResult;
  });

  const previewResponse = await requestJson(baseUrl, '/api/learning-files/77/preview');
  const renameResponse = await requestJson(baseUrl, '/api/learning-files/77/rename', {
    method: 'PUT',
    body: JSON.stringify({ title: 'renamed-hard' }),
  });

  assert.equal(previewResponse.status, 200);
  assert.equal(previewResponse.body.file.difficulty, 'Difficult');
  assert.equal(previewResponse.body.file.folder_name, 'Questions/Grade 2/Difficult');
  assert.equal(renameResponse.status, 200);
  assert.equal(renameResponse.body.learningFile.title, 'renamed-hard');
  assert.equal(renameResponse.body.learningFile.difficulty, 'Difficult');
  assert.equal(renameResponse.body.learningFile.folder_name, 'Questions/Grade 2/Difficult');
});

test('lesson upload fails gracefully and persists a failed source record without OPENAI_API_KEY', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-upload-test-'));
  const tempPdf = path.join(tempDir, 'lesson.pdf');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  fs.writeFileSync(tempPdf, '%PDF-1.4\nLesson about basic addition');
  const priorKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  parsedPdfText = 'Topic: Basic Addition\nAddition combines quantities using counters.';
  nextUploadedFile = {
    path: tempPdf,
    originalname: 'lesson.pdf',
    mimetype: 'application/pdf',
    size: fs.statSync(tempPdf).size,
  };
  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && entry.endsWith('_lesson.pdf')) {
        const candidate = path.join(uploadsDir, entry);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let insertCalled = false;
  let failedStatusPersisted = false;
  let failedStatusUpdateSql = null;
  let failedStatusUpdateParams = null;
  let insertedLearningFileParams = null;
  const generationDiagnosticLogs = [];
  const originalConsoleError = console.error;
  console.error = (...args) => generationDiagnosticLogs.push(args.map(String).join(' '));
  t.after(() => {
    console.error = originalConsoleError;
  });
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('insert into public.learning_files')) {
      insertCalled = true;
      insertedLearningFileParams = params;
      return resultRows([{
        id: 303,
        grade_level: params[3],
        difficulty: params[4],
        math_topic: params[5],
        topic_id: params[6],
        generation_status: 'generating',
      }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("generation_status = 'failed'")) {
      failedStatusPersisted = true;
      failedStatusUpdateSql = sql;
      failedStatusUpdateParams = params;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'missing-key-generation' },
    body: JSON.stringify({
      title: 'Addition lesson',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      topic_id: 'basic_addition',
      file_type: 'lesson',
      expected_question_count: '2',
    }),
  });

  assert.equal(response.status, 503);
  assert.equal(response.body.error, 'Question AI is temporarily unavailable. Please contact the administrator.');
  assert.equal(response.body.code, 'QUESTION_AI_NOT_CONFIGURED');
  assert.equal(insertCalled, true);
  assert.deepEqual(insertedLearningFileParams.slice(3, 7), [
    'Grade 1',
    'Easy',
    'Basic Addition',
    'basic_addition',
  ]);
  assert.equal(failedStatusPersisted, true);
  assert.deepEqual(failedStatusUpdateParams, [303, 'QUESTION_AI_NOT_CONFIGURED', 2, null]);
  assert.deepEqual(
    [...failedStatusUpdateSql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])).sort(),
    [1, 2, 3, 4],
    'the failure status query must use every bound parameter with contiguous PostgreSQL placeholders'
  );
  const diagnosticText = generationDiagnosticLogs.join('\n');
  assert.match(diagnosticText, /lesson_generation_failed/);
  assert.match(diagnosticText, /provider_configuration/);
  assert.match(diagnosticText, /QUESTION_AI_NOT_CONFIGURED/);
  assert.doesNotMatch(diagnosticText, /server-test-key|Addition combines quantities/);
});

test('queued lesson generation persists failure and reports Failed without polling retries', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-queued-failure-test-'));
  const tempPdf = path.join(tempDir, 'lesson.pdf');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  fs.writeFileSync(tempPdf, '%PDF-1.4\nLesson about basic addition');
  const priorKey = process.env.OPENAI_API_KEY;
  const priorParsedPdfText = parsedPdfText;
  const originalFetch = global.fetch;
  let providerCalls = 0;
  let learningFile = null;
  let failedStatusResolve;
  const failedStatusWritten = new Promise((resolve) => { failedStatusResolve = resolve; });
  const diagnosticLogs = [];
  const originalConsoleError = console.error;
  console.error = (...args) => diagnosticLogs.push(args.map(String).join(' '));
  delete process.env.OPENAI_API_KEY;
  parsedPdfText = 'Topic: Basic Addition\nAddition combines quantities using counters.';
  nextUploadedFile = { path: tempPdf, originalname: 'lesson.pdf', mimetype: 'application/pdf', size: fs.statSync(tempPdf).size };
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1')) return originalFetch(url, options);
    if (String(url).startsWith('https://api.openai.com/')) providerCalls += 1;
    throw new Error('unexpected external test request');
  };
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('insert into public.learning_files')) {
      learningFile = {
        id: 9091,
        title: 'Synthetic queued lesson',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        topic_id: 'basic_addition',
        document_topic: 'Basic Addition',
        file_type: 'lesson',
        published: false,
        source: 'lesson',
        uploaded_by: 1,
        generation_status: 'generating',
        generation_stage: 'queued',
        generation_completed_count: 0,
        generation_remaining_count: 6,
        requested_question_count: 6,
        question_count: 0,
        file_url: '/uploads/synthetic-queued-lesson.pdf',
        file_name: 'lesson.pdf',
        source_file_mime_type: 'application/pdf',
      };
      return resultRows([learningFile]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("generation_status = 'failed'")) {
      learningFile.generation_status = 'failed';
      learningFile.generation_stage = 'failed';
      learningFile.generation_error_code = params[1];
      learningFile.generation_remaining_count = params[2];
      failedStatusResolve({ sql, params });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('from public.learning_files lf') && sql.includes('left join public.questions')) {
      return resultRows([learningFile]);
    }
    return emptyResult;
  });
  t.after(async () => {
    console.error = originalConsoleError;
    global.fetch = originalFetch;
    parsedPdfText = priorParsedPdfText;
    nextUploadedFile = null;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && entry.endsWith('_lesson.pdf')) fs.unlinkSync(path.join(uploadsDir, entry));
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const queued = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'queued-missing-key' },
    body: JSON.stringify({ title: 'Synthetic queued lesson', grade_level: 'Grade 1', difficulty: 'Easy', file_type: 'lesson', expected_question_count: '6' }),
  });
  assert.equal(queued.status, 202);
  const failureWrite = await Promise.race([
    failedStatusWritten,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Queued worker did not persist failure state')), 3000)),
  ]);
  assert.deepEqual(failureWrite.params, [9091, 'QUESTION_AI_NOT_CONFIGURED', 6, null]);
  const status = await requestJson(baseUrl, '/api/learning-files/9091/generation-status');
  assert.equal(status.status, 200);
  assert.equal(status.body.learningFile.generation_status, 'failed');
  assert.equal(status.body.learningFile.generation_error_code, 'QUESTION_AI_NOT_CONFIGURED');
  assert.equal(providerCalls, 0);
  const diagnosticText = diagnosticLogs.join('\n');
  assert.match(diagnosticText, /lesson_generation_failed/);
  assert.match(diagnosticText, /provider_configuration/);
  assert.doesNotMatch(diagnosticText, /synthetic-queued-lesson|lesson\.pdf|OPENAI_API_KEY/);
});

test('generation status polling reports orphaned work as interrupted without restarting AI or mutating records', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadName = `interrupted-generation-${Date.now()}-${Math.random().toString(16).slice(2)}.pdf`;
  const uploadPath = path.join(uploadsDir, uploadName);
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  const priorParsedPdfText = parsedPdfText;
  const queryLog = [];
  let providerCalls = 0;
  process.env.OPENAI_API_KEY = 'synthetic-key-must-not-be-logged';
  parsedPdfText = 'Topic: Basic Addition\nAddition combines quantities using counters.';
  fs.writeFileSync(uploadPath, '%PDF-1.4\nsynthetic lesson fixture');
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1')) return originalFetch(url, options);
    if (String(url).startsWith('https://api.openai.com/')) {
      providerCalls += 1;
      throw new Error('synthetic provider request must not be reached');
    }
    throw new Error('unexpected synthetic test request');
  };
  setQueryHandler(async (sql, params) => {
    queryLog.push({ sql, params });
    if (sql.includes('from public.learning_files lf') && sql.includes('left join public.questions')) {
      return resultRows([{
        id: 9087,
        uploaded_by: 1,
        source: 'lesson',
        deleted_at: null,
        generation_status: 'generating',
        generation_stage: 'generating',
        generation_completed_count: 0,
        generation_remaining_count: 2,
        requested_question_count: 2,
        question_count: 0,
        file_url: `/uploads/${uploadName}`,
        file_name: uploadName,
        source_file_mime_type: 'application/pdf',
        title: 'Synthetic stale lesson',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    global.fetch = originalFetch;
    parsedPdfText = priorParsedPdfText;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/9087/generation-status');
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(response.status, 200);
  assert.equal(response.body.learningFile.generation_status, 'failed');
  assert.equal(response.body.learningFile.generation_error_code, 'GENERATION_INTERRUPTED');
  assert.equal(response.body.learningFile.generation_interrupted, true);
  assert.equal(providerCalls, 0, 'a status read must never submit another OpenAI request');
  assert.equal(queryLog.filter(({ sql }) => /^\s*update\s|^\s*insert\s|^\s*delete\s/i.test(sql)).length, 0);
  assert.equal(queryLog.some(({ sql }) => sql.includes('from public.learning_files where id = $1')), false);
});

test('a failed AI generation key cannot replay, while a deliberate new key creates one new attempt', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-retry-key-test-'));
  const uploadNames = ['first.pdf', 'replay.pdf', 'new-key.pdf'];
  const uploadPaths = uploadNames.map((name) => path.join(tempDir, name));
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  for (const uploadPath of uploadPaths) fs.writeFileSync(uploadPath, '%PDF-1.4\nLesson about basic addition');
  const priorKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  parsedPdfText = 'Topic: Basic Addition\nAddition combines quantities using counters.';
  const records = [];
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.includes('generation_idempotency_key') && sql.startsWith('select')) {
      const [actorId, idempotencyKey] = params;
      return resultRows(records.filter((record) => record.uploaded_by === actorId && record.generation_idempotency_key === idempotencyKey));
    }
    if (sql.includes('generation_request_fingerprint') && sql.startsWith('select')) {
      const [actorId, fingerprint] = params;
      return resultRows(records.filter((record) => record.uploaded_by === actorId && record.generation_request_fingerprint === fingerprint && record.generation_status === 'generating'));
    }
    if (sql.startsWith('insert into public.learning_files')) {
      const record = {
        id: 600 + records.length,
        title: 'Addition lesson',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        file_type: 'lesson',
        source: 'lesson',
        uploaded_by: params[11],
        generation_idempotency_key: params[16],
        generation_request_fingerprint: params[17],
        generation_status: 'generating',
      };
      records.push(record);
      return resultRows([record]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("generation_status = 'failed'")) {
      const record = records.find((item) => item.id === params[0]);
      record.generation_status = 'failed';
      return emptyResult;
    }
    return emptyResult;
  });
  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    for (const uploadPath of uploadPaths) {
      if (fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);
    }
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && uploadNames.some((name) => entry.endsWith(`_${name}`))) {
        const candidate = path.join(uploadsDir, entry);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const body = {
    title: 'Addition lesson',
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    math_topic: 'Basic Addition',
    file_type: 'lesson',
    expected_question_count: '2',
  };
  const requestWithKey = async (pathIndex, idempotencyKey) => {
    nextUploadedFile = {
      path: uploadPaths[pathIndex],
      originalname: uploadNames[pathIndex],
      mimetype: 'application/pdf',
      size: fs.statSync(uploadPaths[pathIndex]).size,
    };
    return requestJson(baseUrl, '/api/learning-files/upload', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(body),
    });
  };

  const firstResponse = await requestWithKey(0, 'failed-attempt-key');
  const replayResponse = await requestWithKey(1, 'failed-attempt-key');
  const newAttemptResponse = await requestWithKey(2, 'deliberate-new-key');

  assert.equal(firstResponse.status, 503);
  assert.equal(replayResponse.status, 409);
  assert.equal(replayResponse.body.code, 'AI_GENERATION_RETRY_REQUIRED');
  assert.equal(newAttemptResponse.status, 503);
  assert.equal(records.length, 2);
});

test('lesson upload rejects malformed and oversized PDFs before a provider call', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-upload-safety-test-'));
  const malformedPdf = path.join(tempDir, 'malformed.pdf');
  const validPdf = path.join(tempDir, 'oversized.pdf');
  fs.writeFileSync(malformedPdf, 'not a PDF');
  fs.writeFileSync(validPdf, '%PDF-1.4\nLesson about basic addition');
  const originalFetch = global.fetch;
  let providerCalls = 0;
  global.fetch = async (url, options) => {
    if (url === 'https://api.openai.com/v1/responses') providerCalls += 1;
    return originalFetch(url, options);
  };
  t.after(async () => {
    nextUploadedFile = null;
    global.fetch = originalFetch;
    if (fs.existsSync(malformedPdf)) fs.unlinkSync(malformedPdf);
    if (fs.existsSync(validPdf)) fs.unlinkSync(validPdf);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  nextUploadedFile = {
    path: malformedPdf,
    originalname: 'malformed.pdf',
    mimetype: 'application/pdf',
    size: fs.statSync(malformedPdf).size,
  };
  const malformedResponse = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Malformed lesson',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'lesson',
      expected_question_count: '2',
    }),
  });

  nextUploadedFile = {
    path: validPdf,
    originalname: 'oversized.pdf',
    mimetype: 'application/pdf',
    size: (30 * 1024 * 1024) + 1,
  };
  const oversizedResponse = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Oversized lesson',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'lesson',
      expected_question_count: '2',
    }),
  });

  assert.equal(malformedResponse.status, 400);
  assert.equal(oversizedResponse.status, 413);
  assert.equal(oversizedResponse.body.code, 'LESSON_FILE_TOO_LARGE');
  assert.equal(providerCalls, 0);
});

test('lesson upload rejects unsupported, empty, and unreadable PDFs without readying a generated set or calling the provider', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-upload-content-safety-test-'));
  const unsupportedFile = path.join(tempDir, 'lesson.txt');
  const emptyPdf = path.join(tempDir, 'empty.pdf');
  const unreadablePdf = path.join(tempDir, 'unreadable.pdf');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  fs.writeFileSync(unsupportedFile, 'not a lesson PDF');
  fs.writeFileSync(emptyPdf, '%PDF-1.4\nNo extracted lesson content');
  fs.writeFileSync(unreadablePdf, '%PDF-1.4\nUnreadable lesson content');
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  process.env.OPENAI_API_KEY = 'server-test-key';
  let providerCalls = 0;
  let readyForReview = false;
  global.fetch = async (url, options) => {
    if (url === 'https://api.openai.com/v1/responses') providerCalls += 1;
    return originalFetch(url, options);
  };
  setQueryHandler(async (sql) => {
    if (sql.startsWith('insert into public.learning_files')) return resultRows([{ id: 701 }]);
    if (sql.startsWith('update public.learning_files') && sql.includes("generation_status = 'ready_for_review'")) {
      readyForReview = true;
    }
    return emptyResult;
  });
  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    pdfParseFailure = null;
    global.fetch = originalFetch;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    for (const sourcePath of [unsupportedFile, emptyPdf, unreadablePdf]) {
      if (fs.existsSync(sourcePath)) fs.unlinkSync(sourcePath);
    }
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && ['empty.pdf', 'unreadable.pdf'].some((name) => entry.endsWith(`_${name}`))) {
        const candidate = path.join(uploadsDir, entry);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const upload = async ({ filePath, originalname, mimetype, idempotencyKey }) => {
    nextUploadedFile = {
      path: filePath,
      originalname,
      mimetype,
      size: fs.statSync(filePath).size,
    };
    return requestJson(baseUrl, '/api/learning-files/upload', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
      body: JSON.stringify({
        title: 'Lesson safety test',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        file_type: 'lesson',
        expected_question_count: '2',
      }),
    });
  };

  const unsupportedResponse = await upload({
    filePath: unsupportedFile,
    originalname: 'lesson.txt',
    mimetype: 'text/plain',
  });
  parsedPdfText = '';
  const emptyResponse = await upload({
    filePath: emptyPdf,
    originalname: 'empty.pdf',
    mimetype: 'application/pdf',
    idempotencyKey: 'empty-lesson-request',
  });
  pdfParseFailure = new Error('unreadable PDF fixture');
  const unreadableResponse = await upload({
    filePath: unreadablePdf,
    originalname: 'unreadable.pdf',
    mimetype: 'application/pdf',
    idempotencyKey: 'unreadable-lesson-request',
  });

  assert.equal(unsupportedResponse.status, 400);
  assert.equal(emptyResponse.status, 422);
  assert.equal(emptyResponse.body.code, 'QUESTION_AI_PDF_NO_TEXT');
  assert.equal(emptyResponse.body.error, 'No readable text was found in this PDF. Use a text-based PDF, PPTX, or DOCX file.');
  assert.equal(unreadableResponse.status, 422);
  assert.equal(unreadableResponse.body.code, 'QUESTION_AI_PDF_EXTRACTION_FAILED');
  assert.match(unreadableResponse.body.error, /PDF text extraction failed/i);
  assert.equal(providerCalls, 0);
  assert.equal(readyForReview, false);
});

test('Lesson source upload accepts a structurally valid DOCX and persists its correct MIME type without provider calls', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-source-docx-test-'));
  const uploadName = `lesson-source-${Date.now()}.docx`;
  const tempDocx = path.join(tempDir, uploadName);
  const sourceDocx = path.join(__dirname, '../docs/teacher-fixed-question-documents/grade1-easy-basic-addition-set-b.docx');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  fs.copyFileSync(sourceDocx, tempDocx);
  nextUploadedFile = {
    path: tempDocx,
    originalname: uploadName,
    mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: fs.statSync(tempDocx).size,
  };
  let insertParams = null;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('insert into public.learning_files')) {
      insertParams = params;
      return resultRows([{
        id: 704,
        title: 'DOCX lesson source',
        file_name: uploadName,
        file_type: 'lesson',
        generation_status: 'source_ready',
        content_role: 'lesson_source',
        source_file_mime_type: params[7],
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    nextUploadedFile = null;
    setQueryHandler(async () => emptyResult);
    if (fs.existsSync(tempDocx)) fs.unlinkSync(tempDocx);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      const candidate = path.join(uploadsDir, entry);
      if (!uploadsBefore.has(entry) && entry.endsWith(`_${uploadName}`) && fs.existsSync(candidate)) fs.unlinkSync(candidate);
    }
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/lesson-sources', {
    method: 'POST',
    body: JSON.stringify({ title: 'DOCX lesson source' }),
  });

  assert.equal(response.status, 201);
  assert.equal(insertParams[7], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(response.body.lessonSource.source_file_mime_type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

test('lesson upload generates from readable Mathematics prose without a required heading or caller topic hint', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-topic-missing-test-'));
  const tempPdf = path.join(tempDir, 'untagged-lesson.pdf');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  let learningFileInsertParams = null;
  fs.writeFileSync(tempPdf, '%PDF-1.4\nCounting counters in groups');
  process.env.OPENAI_API_KEY = 'server-test-key';
  parsedPdfText = 'A counter is a small object. Put one counter beside one more counter to make two counters. Add one more counter to two counters to make three counters.';
  nextUploadedFile = {
    path: tempPdf,
    originalname: 'untagged-lesson.pdf',
    mimetype: 'application/pdf',
    size: fs.statSync(tempPdf).size,
  };
  global.fetch = async (url, options) => {
    if (url === 'https://api.openai.com/v1/responses') {
      return {
        ok: true,
        json: async () => ({ output_text: JSON.stringify({ questions: [
          { question: 'What is 1 + 1?', options: ['1', '2', '3', '4'], correct_answer: '2' },
          { question: 'What is 2 + 1?', options: ['2', '3', '4', '5'], correct_answer: '3' },
        ] }) }),
      };
    }
    return originalFetch(url, options);
  };
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('insert into public.learning_files')) {
      learningFileInsertParams = params;
      return resultRows([{
        id: 302,
        grade_level: params[3],
        difficulty: params[4],
        math_topic: params[5],
        topic_id: params[6],
        requested_question_count: params[13],
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    global.fetch = originalFetch;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && entry.endsWith('_untagged-lesson.pdf')) {
        const candidate = path.join(uploadsDir, entry);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'unheaded-math-generation-test' },
    body: JSON.stringify({
      title: 'Counters in Groups',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      topic_id: 'basic_addition',
      math_topic: 'Basic Addition',
      file_type: 'lesson',
      expected_question_count: '2',
    }),
  });

  assert.equal(response.status, 201);
  assert.equal(response.body.learningFile.question_count, 2);
  assert.equal(learningFileInsertParams[5], null);
  assert.equal(learningFileInsertParams[6], null);
});

test('lesson upload generates exactly the requested staged questions through the server-side OpenAI call', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-upload-success-test-'));
  const uploadName = `lesson-success-${Date.now()}.pdf`;
  const tempPdf = path.join(tempDir, uploadName);
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  fs.writeFileSync(tempPdf, '%PDF-1.4\nLesson about basic addition');
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  process.env.OPENAI_API_KEY = 'server-test-key';
  parsedPdfText = [
    'Topic: Basic Addition',
    'Addition combines quantities using counters.',
    '',
    'Topic: Subtraction',
    'Subtraction removes a quantity from a group.',
  ].join('\n');
  nextUploadedFile = {
    path: tempPdf,
    originalname: uploadName,
    mimetype: 'application/pdf',
    size: fs.statSync(tempPdf).size,
  };
  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    global.fetch = originalFetch;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf);
    for (const entry of fs.readdirSync(uploadsDir)) {
      const candidate = path.join(uploadsDir, entry);
      if (!uploadsBefore.has(entry) && entry.endsWith(`_${uploadName}`) && fs.existsSync(candidate)) {
        fs.unlinkSync(candidate);
      }
    }
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const openAiRequests = [];
  const storedQuestionParams = [];
  let learningFileInsertParams = null;
  global.fetch = async (url, options) => {
    if (url === 'https://api.openai.com/v1/responses') {
      const openAiRequest = JSON.parse(options.body);
      openAiRequests.push(openAiRequest);
      const isSubtraction = openAiRequest.input[1].content[0].text.includes('Selected canonical Mathematics topic: Subtraction.');
      return {
        ok: true,
        json: async () => ({ output_text: JSON.stringify({
          questions: [isSubtraction
            ? { question: 'What is 5 - 2?', options: ['2', '3', '4', '5'], correct_answer: '3' }
            : { question: 'What is 1 + 1?', options: ['1', '2', '3', '4'], correct_answer: '2' }],
        }) }),
      };
    }
    return originalFetch(url, options);
  };
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('insert into public.learning_files')) {
      learningFileInsertParams = params;
      return resultRows([{
        id: 202,
        title: 'Addition lesson',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        topic_id: params[6],
        math_topic: params[5],
        document_topic: params[7],
        file_type: 'lesson',
        published: false,
      }]);
    }
    if (sql.startsWith('insert into public.questions')) {
      storedQuestionParams.push(params);
      return emptyResult;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'successful-generation' },
    body: JSON.stringify({
      title: 'Addition lesson',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      file_type: 'lesson',
      expected_question_count: '2',
      uploaded_by: '999',
    }),
  });

  assert.equal(response.status, 201);
  assert.equal(openAiRequests.length, 2);
  assert.equal(openAiRequests.every((request) => request.model === 'gpt-6.1-terra'), true);
  assert.deepEqual(openAiRequests.map((request) => request.text.format.schema.properties.questions.maxItems), [1, 1]);
  assert.match(openAiRequests[0].input[1].content[0].text, /Selected canonical Mathematics topic: Basic Addition\./);
  assert.match(openAiRequests[1].input[1].content[0].text, /Selected canonical Mathematics topic: Subtraction\./);
  assert.equal(response.body.learningFile.question_count, 2);
  assert.equal(response.body.learningFile.published, false);
  assert.equal(storedQuestionParams.length, 2);
  assert.deepEqual(storedQuestionParams.map((params) => params[7]), ['basic_addition', 'subtraction']);
  assert.deepEqual(storedQuestionParams.map((params) => params[6]), ['Basic Addition', 'Subtraction']);
  assert.equal(learningFileInsertParams[5], null);
  assert.equal(learningFileInsertParams[6], null);
  assert.equal(learningFileInsertParams[7], 'Basic Addition, Subtraction');
  assert.equal(learningFileInsertParams[10], 'lesson');
  assert.equal(learningFileInsertParams[11], 1);
});

test('lesson upload reaches the generation provider for readable noncanonical Mathematics lessons in Grades 1 through 6', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-all-grade-route-test-'));
  const tempPdf = path.join(tempDir, 'all-grade-lesson.pdf');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));

  const grades = [
    {
      gradeLevel: 'Grade 1',
      title: 'Counting with Counters',
      lessonText: 'Counting with Counters\nOne counter plus one more counter makes two. Add one more counter to two counters to make three.',
      questions: [
        { question: 'How many counters are there when one counter is joined by one more?', options: ['1', '2', '3', '4'], correct_answer: '2' },
        { question: 'How many counters are there when one more is added to two?', options: ['2', '3', '4', '5'], correct_answer: '3' },
      ],
    },
    {
      gradeLevel: 'Grade 2',
      title: 'Rows of Counters',
      lessonText: 'Rows of Counters\nFour rows hold five counters each. Add one counter to every row to make twenty-four counters altogether.',
      questions: [
        { question: 'How many counters are in four rows with six counters in each row?', options: ['20', '22', '24', '26'], correct_answer: '24' },
        { question: 'How many counters are added when one is placed in each of four rows?', options: ['2', '3', '4', '5'], correct_answer: '4' },
      ],
    },
    {
      gradeLevel: 'Grade 3',
      title: 'Equal Rows of Blocks',
      lessonText: 'Equal Rows of Blocks\nThree rows contain five blocks in each row. Count the complete array to find fifteen blocks.',
      questions: [
        { question: 'How many blocks are in three rows with five blocks in each row?', options: ['8', '12', '15', '18'], correct_answer: '15' },
        { question: 'How many blocks are in two rows with five blocks in each row?', options: ['7', '10', '12', '15'], correct_answer: '10' },
      ],
    },
    {
      gradeLevel: 'Grade 4',
      title: 'Combining Equal Fractions',
      lessonText: 'Combining Equal Fractions\nOne half of a whole joined with one half of the same whole makes one whole.',
      questions: [
        { question: 'What whole is made from one half and one half?', options: ['One quarter', 'One half', 'One whole', 'Two wholes'], correct_answer: 'One whole' },
        { question: 'How many halves make one whole?', options: ['1', '2', '3', '4'], correct_answer: '2' },
      ],
    },
    {
      gradeLevel: 'Grade 5',
      title: 'Scaling a Recipe Batch',
      lessonText: 'Scaling a Recipe Batch\nEach batch uses two cups of flour. Three equal batches need six cups altogether.',
      questions: [
        { question: 'How many cups are needed for three batches if each uses two cups?', options: ['4', '5', '6', '8'], correct_answer: '6' },
        { question: 'How many cups are needed for two batches if each uses two cups?', options: ['2', '3', '4', '6'], correct_answer: '4' },
      ],
    },
    {
      gradeLevel: 'Grade 6',
      title: 'Reading a Map Scale',
      lessonText: 'Reading a Map Scale\nFor each centimeter on the map, the real distance is two kilometers. Five centimeters represent ten kilometers.',
      questions: [
        { question: 'What distance is represented by five centimeters when each centimeter represents two kilometers?', options: ['7 kilometers', '8 kilometers', '10 kilometers', '12 kilometers'], correct_answer: '10 kilometers' },
        { question: 'What distance is represented by three centimeters at two kilometers for each centimeter?', options: ['5 kilometers', '6 kilometers', '8 kilometers', '9 kilometers'], correct_answer: '6 kilometers' },
      ],
    },
  ];
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  process.env.OPENAI_API_KEY = 'server-test-key';
  const providerRequests = [];
  const insertedLearningFiles = [];
  const storedQuestionParams = [];
  let nextFileId = 900;

  global.fetch = async (url, options) => {
    if (url !== 'https://api.openai.com/v1/responses') return originalFetch(url, options);
    const request = JSON.parse(options.body);
    providerRequests.push(request);
    const grade = grades.find(({ gradeLevel }) => request.input[1].content[0].text.includes(`Grade: ${gradeLevel}.`));
    assert.ok(grade, 'each provider request must include the selected grade in its generation prompt');
    return {
      ok: true,
      json: async () => ({ output_text: JSON.stringify({ questions: grade.questions }) }),
    };
  };

  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('insert into public.learning_files')) {
      const id = nextFileId++;
      const file = {
        id,
        title: params[2],
        grade_level: params[3],
        difficulty: params[4],
        math_topic: params[5],
        topic_id: params[6],
        document_topic: params[7],
        file_type: 'lesson',
        published: false,
      };
      insertedLearningFiles.push({ params, file });
      return resultRows([file]);
    }
    if (sql.startsWith('insert into public.questions')) {
      storedQuestionParams.push(params);
    }
    return emptyResult;
  });

  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    global.fetch = originalFetch;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(tempPdf)) fs.unlinkSync(tempPdf);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && entry.endsWith('_all-grade-lesson.pdf')) {
        const candidate = path.join(uploadsDir, entry);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  for (const [index, grade] of grades.entries()) {
    fs.writeFileSync(tempPdf, '%PDF-1.4\nSynthetic lesson fixture');
    parsedPdfText = grade.lessonText;
    nextUploadedFile = {
      path: tempPdf,
      originalname: 'all-grade-lesson.pdf',
      mimetype: 'application/pdf',
      size: fs.statSync(tempPdf).size,
    };
    const response = await requestJson(baseUrl, '/api/learning-files/upload', {
      method: 'POST',
      headers: { 'Idempotency-Key': `all-grade-noncanonical-${index + 1}` },
      body: JSON.stringify({
        title: grade.title,
        grade_level: grade.gradeLevel,
        difficulty: 'Easy',
        file_type: 'lesson',
        expected_question_count: '2',
      }),
    });

    assert.equal(response.status, 201, `${grade.gradeLevel} noncanonical lesson must reach generation`);
    assert.equal(response.body.learningFile.grade_level, grade.gradeLevel);
    assert.equal(response.body.learningFile.question_count, 2);
    assert.equal(response.body.learningFile.published, false);
    assert.equal(insertedLearningFiles[index].params[3], grade.gradeLevel);
    assert.equal(insertedLearningFiles[index].params[5], grade.title, 'unlinked lesson labels must remain available without canonical metadata');
    assert.equal(insertedLearningFiles[index].params[6], null);
    assert.equal(providerRequests[index].text.format.schema.properties.questions.maxItems, 2);
    assert.match(providerRequests[index].input[1].content[0].text, new RegExp(grade.lessonText.split('\n')[0]));
    assert.equal(storedQuestionParams.slice(index * 2, index * 2 + 2).length, 2);
  }

  assert.equal(providerRequests.length, 6);
  assert.equal(insertedLearningFiles.length, 6);
  assert.equal(storedQuestionParams.length, 12);
  assert.ok(storedQuestionParams.every((params) => params[7] === null), 'noncanonical Mathematics must not receive invented canonical topic IDs');
});

test('lesson generation replays identical uploads and rejects a conflicting idempotency key', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-idempotency-test-'));
  const uploadNames = ['lesson-a.pdf', 'lesson-b.pdf', 'lesson-replay.pdf', 'lesson-conflict.pdf', 'lesson-reupload-after-trash.pdf'];
  const uploadPaths = uploadNames.map((name) => path.join(tempDir, name));
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  for (const uploadPath of uploadPaths) fs.writeFileSync(uploadPath, '%PDF-1.4\nLesson about basic addition');
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  process.env.OPENAI_API_KEY = 'server-test-key';
  parsedPdfText = 'Topic: Basic Addition\nAddition combines quantities using counters.';
  queuedUploadedFiles = uploadPaths.slice(0, 2).map((uploadPath, index) => ({
    path: uploadPath,
    originalname: uploadNames[index],
    mimetype: 'application/pdf',
    size: fs.statSync(uploadPath).size,
  }));

  t.after(async () => {
    nextUploadedFile = null;
    queuedUploadedFiles = [];
    parsedPdfText = '';
    global.fetch = originalFetch;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    for (const uploadPath of uploadPaths) {
      if (fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);
    }
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      if (!uploadsBefore.has(entry) && uploadNames.some((name) => entry.endsWith(`_${name}`))) {
        const candidate = path.join(uploadsDir, entry);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
    }
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const records = [];
  let providerCalls = 0;
  let releaseFirstProvider;
  let notifyFirstProviderStarted;
  const firstProviderStarted = new Promise((resolve) => {
    notifyFirstProviderStarted = resolve;
  });
  global.fetch = async (url, requestOptions) => {
    if (url !== 'https://api.openai.com/v1/responses') return originalFetch(url, requestOptions);
    providerCalls += 1;
    if (providerCalls === 1) {
      notifyFirstProviderStarted();
      return new Promise((resolve) => {
        releaseFirstProvider = () => resolve({
          ok: true,
          json: async () => ({ output_text: JSON.stringify({
            questions: [
              { question: 'What is 1 + 1?', options: ['1', '2', '3', '4'], correct_answer: '2' },
              { question: 'What is 2 + 1?', options: ['2', '3', '4', '5'], correct_answer: '3' },
            ],
          }) }),
        });
      });
    }
    return {
      ok: true,
      json: async () => ({ output_text: JSON.stringify({
        questions: [
          { question: 'What is 1 + 1?', options: ['1', '2', '3', '4'], correct_answer: '2' },
          { question: 'What is 2 + 1?', options: ['2', '3', '4', '5'], correct_answer: '3' },
        ],
      }) }),
    };
  };
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.includes('generation_idempotency_key') && sql.startsWith('select')) {
      const [actorId, key] = params;
      return resultRows(records.filter((record) => record.uploaded_by === actorId && record.generation_idempotency_key === key));
    }
    if (sql.includes('generation_request_fingerprint') && sql.startsWith('select')) {
      const [actorId, fingerprint] = params;
      return resultRows(records.filter((record) => record.uploaded_by === actorId && record.generation_request_fingerprint === fingerprint && record.generation_status === 'generating'));
    }
    if (sql.startsWith('insert into public.learning_files')) {
      const record = {
        id: 800 + records.length,
        title: 'Addition lesson',
        grade_level: params[3],
        difficulty: params[4],
        math_topic: params[5],
        topic_id: params[6],
        file_type: 'lesson',
        source: 'lesson',
        published: false,
        uploaded_by: params[11],
        generation_status: 'generating',
        generation_idempotency_key: params[16],
        generation_request_fingerprint: params[17],
      };
      records.push(record);
      return resultRows([record]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("generation_status = 'ready_for_review'")) {
      const record = records.find((item) => item.id === params[0]);
      record.generation_status = 'ready_for_review';
      return resultRows([record]);
    }
    if (sql.startsWith('insert into public.questions')) return emptyResult;
    return emptyResult;
  });

  const body = {
    title: 'Addition lesson',
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    file_type: 'lesson',
    expected_question_count: '2',
  };
  const options = {
    method: 'POST',
    headers: { 'Idempotency-Key': 'same-logical-generation' },
    body: JSON.stringify(body),
  };
  const firstRequest = requestJson(baseUrl, '/api/learning-files/upload', options);
  await Promise.race([
    firstProviderStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('First provider call did not start.')), 2_000)),
  ]);
  const secondRequest = requestJson(baseUrl, '/api/learning-files/upload', options);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirstProvider();
  const [firstResponse, secondResponse] = await Promise.all([firstRequest, secondRequest]);

  assert.equal(firstResponse.status, 201);
  assert.ok([200, 202].includes(secondResponse.status));
  assert.equal(providerCalls, 1);
  assert.equal(records.length, 1);

  nextUploadedFile = {
    path: uploadPaths[2],
    originalname: uploadNames[2],
    mimetype: 'application/pdf',
    size: fs.statSync(uploadPaths[2]).size,
  };
  const replayResponse = await requestJson(baseUrl, '/api/learning-files/upload', options);
  assert.equal(replayResponse.status, 200);
  assert.equal(providerCalls, 1);
  assert.equal(records.length, 1);

  records[0].deleted_at = '2026-12-13T00:00:00.000Z';
  records[0].historical_result_count = 1;
  nextUploadedFile = {
    path: uploadPaths[4],
    originalname: uploadNames[0],
    mimetype: 'application/pdf',
    size: fs.statSync(uploadPaths[4]).size,
  };
  const reuploadAfterTrashResponse = await requestJson(baseUrl, '/api/learning-files/upload', {
    ...options,
    headers: { 'Idempotency-Key': 'new-generation-after-protected-trash' },
  });
  assert.equal(reuploadAfterTrashResponse.status, 201);
  assert.equal(providerCalls, 2);
  assert.equal(records.length, 2);
  assert.equal(records[0].deleted_at, '2026-12-13T00:00:00.000Z');
  assert.equal(records[0].historical_result_count, 1);

  nextUploadedFile = {
    path: uploadPaths[3],
    originalname: uploadNames[3],
    mimetype: 'application/pdf',
    size: fs.statSync(uploadPaths[3]).size,
  };
  const conflictingTopicResponse = await requestJson(baseUrl, '/api/learning-files/upload', {
    ...options,
    body: JSON.stringify({ ...body, expected_question_count: '3' }),
  });
  assert.equal(conflictingTopicResponse.status, 409);
  assert.equal(conflictingTopicResponse.body.code, 'AI_GENERATION_IDEMPOTENCY_CONFLICT');
  assert.equal(providerCalls, 2);
  assert.equal(records.length, 2);
});

test('relationship lookup returns the authoritative game Student ID for linked students', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let relationshipSql = '';
  setQueryHandler(async (sql) => {
    if (sql.includes('from public.teacher_student_relationships')) {
      relationshipSql = sql;
      return resultRows([{
        id: 12,
        student_id: 99,
        student_name: 'Linked Student',
        student_email: 'student@example.com',
        game_student_id: '001234',
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/teacher-student-relationships?teacherId=8');

  assert.equal(response.status, 200);
  assert.match(relationshipSql, /s\.game_student_id/);
  assert.equal(response.body.relationships[0].game_student_id, '001234');
});

test('learning file question preview returns staged structured questions without publishing them', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1') && params[0] === 77) {
      return resultRows([{
        id: 77,
        title: 'Basic Addition Review',
        file_name: 'basic-addition.docx',
        file_url: '/uploads/basic-addition.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        requested_question_count: null,
        generation_status: 'not_applicable',
        publish_status: 'pending',
        source: 'fixed',
      }]);
    }
    if (sql.includes('from public.questions') && params[0] === 77) {
      return resultRows([{
        id: 101,
        learning_file_id: 77,
        question: 'What is 2 + 3?',
        options: ['4', '5', '6'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        source: 'ai',
        published: false,
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/77/questions');

  assert.equal(response.status, 200);
  assert.equal(response.body.questions.length, 1);
  assert.equal(response.body.questions[0].question, 'What is 2 + 3?');
  assert.equal(response.body.questions[0].published, false);
  assert.equal(response.body.file.title, 'Basic Addition Review');
  assert.equal(response.body.file.file_url, '/uploads/basic-addition.docx');
  assert.equal(response.body.file.lifecycle.label, 'Pending');
  assert.equal(response.body.validation.is_valid, false);
  assert.match(response.body.review_fingerprint || '', /^[a-f0-9]{64}$/);
});

test('Fixed Question upload accepts a Grade and Difficulty scope with no Topic metadata', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-question-scope-test-'));
  const uploadName = `selected-shapes-${Date.now()}.docx`;
  const tempDocx = path.join(tempDir, uploadName);
  const sourceDocx = path.join(__dirname, '../docs/teacher-fixed-question-documents/grade1-easy-basic-addition-set-b.docx');
  const uploadsDir = path.join(__dirname, 'uploads');
  const uploadsBefore = new Set(fs.readdirSync(uploadsDir));
  fs.copyFileSync(sourceDocx, tempDocx);
  nextUploadedFile = {
    path: tempDocx,
    originalname: uploadName,
    mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: fs.statSync(tempDocx).size,
  };
  const storedQuestionParams = [];
  let learningFileInsertParams = null;
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('insert into public.learning_files')) {
      learningFileInsertParams = params;
      return resultRows([{
        id: 350,
        title: 'Grade 1 Easy Mixed Set',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        topic_id: null,
        math_topic: null,
        file_type: 'fixed_questions',
        approval_status: 'review_required',
        published: false,
      }]);
    }
    if (sql.startsWith('insert into public.questions')) {
      storedQuestionParams.push(params);
      return emptyResult;
    }
    return emptyResult;
  });
  t.after(async () => {
    nextUploadedFile = null;
    parsedPdfText = '';
    setQueryHandler(async () => emptyResult);
    if (fs.existsSync(tempDocx)) fs.unlinkSync(tempDocx);
    if (fs.existsSync(tempDir)) fs.rmdirSync(tempDir);
    for (const entry of fs.readdirSync(uploadsDir)) {
      const candidate = path.join(uploadsDir, entry);
      if (!uploadsBefore.has(entry) && entry.endsWith(`_${uploadName}`) && fs.existsSync(candidate)) fs.unlinkSync(candidate);
    }
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/upload', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Grade 1 Easy Mixed Set',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      file_type: 'fixed_questions',
    }),
  });

  assert.equal(response.status, 201);
  assert.equal(learningFileInsertParams[5], null);
  assert.equal(learningFileInsertParams[6], null);
  assert.equal(storedQuestionParams.length, 5);
  assert.deepEqual(storedQuestionParams.map((params) => params[7]), [null, null, null, null, null]);
});

test('approval rejects a question set that is no longer review-required', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let approvalUpdateAttempted = false;
  setQueryHandler(async (sql) => {
    if (sql === 'begin' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes('where id = $1')) {
      return resultRows([{
        id: 360,
        title: 'Already approved set',
        file_type: 'fixed_questions',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        topic_id: 'basic_addition',
        math_topic: 'Basic Addition',
        approval_status: 'approved',
        published: false,
        publish_status: 'staged',
      }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("approval_status = 'approved'")) approvalUpdateAttempted = true;
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/360/approve', { method: 'POST' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'QUESTION_SET_REVIEW_STATUS_INVALID');
  assert.equal(approvalUpdateAttempted, false);
});

test('Godot question endpoint routes by Grade and Difficulty when Topic is omitted or supplied as compatibility metadata', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const queryCalls = [];
  setQueryHandler(async (sql, params) => {
    if (sql.includes('from public.learning_files') || sql.includes('from public.questions q')) {
      queryCalls.push(params);
      return resultRows([]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=Grade%201&difficulty=Easy');

  assert.equal(response.status, 200);
  assert.equal(queryCalls.every((params) => !params.includes('basic_addition') && !params.includes('Basic Addition')), true);
  assert.deepEqual(response.body.scope, {
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    question_set_id: null,
  });
});

test('Godot question endpoint returns one active Grade and Difficulty set while preserving optional traceability metadata', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const queryCalls = [];
  setQueryHandler(async (sql, params) => {
    if (sql.includes('from public.questions q')) {
      queryCalls.push({ sql, params });
      return resultRows([{
        id: 501,
        learning_file_id: 83,
        question: 'What is 2 + 3?',
        options: ['4', '5', '6', '7'],
        correct_answer: '5',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        topic_id: 'basic_addition',
        math_topic: 'Basic Addition',
        canonical_grade_level: 'Grade 1',
        canonical_difficulty: 'Easy',
        canonical_topic_id: 'basic_addition',
        canonical_math_topic: 'Basic Addition',
        question_set_id: 83,
        source: 'fixed',
        published: true,
      }]);
    }
    if (sql.includes('from public.learning_files')) {
      queryCalls.push({ sql, params });
      return resultRows([{
        id: 83,
        title: 'First Bandit Basics',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        topic_id: 'basic_addition',
        math_topic: 'Basic Addition',
        file_type: 'fixed_questions',
        published: true,
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=1&difficulty=Easy&topic_id=basic_addition');

  assert.equal(response.status, 200);
  assert.equal(queryCalls.length, 3);
  assert.deepEqual(queryCalls[0].params, ['Grade 1', 'Easy']);
  assert.deepEqual(queryCalls.slice(1).map((call) => call.params), [[83], [83]]);
  assert.equal(queryCalls.every((call) => !call.params.includes('basic_addition')), true);
  assert.equal(response.body.learning_files[0].topic_id, 'basic_addition');
  assert.equal(response.body.learning_files[0].math_topic, 'Basic Addition');
  assert.equal(response.body.questions[0].topic_id, 'basic_addition');
  assert.equal(response.body.questions[0].learning_file_id, 83);
  assert.equal(response.body.questions[0].question_id, 501);
  assert.equal(response.body.questions[0].question_set_id, 83);
  assert.equal(response.body.questions[0].grade_level, 'Grade 1');
  assert.equal(response.body.questions[0].difficulty, 'Easy');
  assert.deepEqual(response.body.scope, {
    grade_level: 'Grade 1',
    difficulty: 'Easy',
    question_set_id: 83,
  });
});

test('Godot question endpoint rejects a scope missing Grade or Difficulty without widening the query', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let queryCount = 0;
  setQueryHandler(async () => {
    queryCount += 1;
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=Grade%201');

  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'QUESTION_SCOPE_REQUIRED');
  assert.equal(queryCount, 0);
});

test('Godot question endpoint remains available without a Lesson Manager session', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async () => emptyResult);
  const response = await fetch(`${baseUrl}/api/game/questions?grade_level=Grade%201&difficulty=Easy&math_topic=Basic%20Addition`);

  assert.equal(response.status, 200);
});

test('Godot question endpoint maps legacy Medium and Hard requests to canonical Normal and Difficult scopes', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const queryCalls = [];
  setQueryHandler(async (sql, params) => {
    if (sql.includes('from public.learning_files') || sql.includes('from public.questions q')) {
      queryCalls.push({ sql, params });
      return resultRows([]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=Grade%201&difficulty=Medium&topic=Addition');

  assert.equal(response.status, 200);
  assert.deepEqual(queryCalls[0].params, ['Grade 1', 'Normal']);
  assert.equal(queryCalls.length, 1);
  assert.match(queryCalls[0].sql, /normal/i);
});

test('Godot question endpoint normalizes numeric grade aliases without Topic routing', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const queryCalls = [];
  setQueryHandler(async (sql, params) => {
    if (sql.includes('from public.learning_files') || sql.includes('from public.questions q')) {
      queryCalls.push({ sql, params });
      return resultRows([]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=1&difficulty=Easy&topic=Basic%20Addition');

  assert.equal(response.status, 200);
  assert.deepEqual(queryCalls[0].params, ['Grade 1', 'Easy']);
  assert.equal(queryCalls.length, 1);
  assert.match(queryCalls[0].sql, /limit 2/);
});

test('Godot question endpoint can serve a Grade and Difficulty active legacy row without Topic metadata', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql) => {
    if (sql.includes('from public.learning_files')) {
      return resultRows([{
        id: 42,
        title: 'easy',
        file_name: 'restored-questions-easy.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: null,
        file_type: 'fixed_questions',
        source: 'restored_import',
        published: true,
      }]);
    }
    if (sql.includes('from public.questions q')) {
      return resultRows([{
        id: 91,
        learning_file_id: 42,
        question: '5 + 2 = ?',
        options: ['8', '7', '6', '9'],
        correct_answer: '7',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: null,
        source: 'restored_import',
        published: true,
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=Grade%201&difficulty=Easy&topic=Basic%20Addition');

  assert.equal(response.status, 200);
  assert.equal(response.body.questions.length, 1);
  assert.equal(response.body.questions[0].question_set_id, 42);
});

test('Godot question endpoint fails closed when legacy active sets make a Grade and Difficulty pool ambiguous', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let questionQueryStarted = false;
  setQueryHandler(async (sql) => {
    if (sql.includes('from public.learning_files')) {
      return resultRows([
        { id: 41, grade_level: 'Grade 1', difficulty: 'Easy', math_topic: 'Addition' },
        { id: 42, grade_level: 'Grade 1', difficulty: 'Easy', math_topic: 'Shapes' },
      ]);
    }
    if (sql.includes('from public.questions q')) questionQueryStarted = true;
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=Grade%201&difficulty=Easy');

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'QUESTION_POOL_AMBIGUOUS');
  assert.equal(questionQueryStarted, false);
});

test('Lesson and Question Manager receives restored-import learning files through its existing endpoint', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql) => {
    if (sql.includes('from public.learning_files lf') && sql.includes('where lf.deleted_at is null')) {
      return resultRows([{
        id: 42,
        title: 'easy',
        file_name: 'restored-questions-easy.docx',
        file_url: '/uploads/restored-questions-easy.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: null,
        file_type: 'fixed_questions',
        source: 'restored_import',
        published: false,
        folder_name: null,
        uploaded_by_name: 'Unknown',
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files');

  assert.equal(response.status, 200);
  assert.equal(response.body.length, 1);
  assert.equal(response.body[0].id, 42);
  assert.equal(response.body[0].source, 'restored_import');
  assert.equal(response.body[0].folder_name, 'Questions/Grade 1/Easy');
  assert.equal(response.body[0].difficulty, 'Easy');
});

test('Lesson and Question Manager storage summary uses backend-managed bytes without inventing a quota', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let storageSql = '';
  setQueryHandler(async (sql) => {
    if (sql.includes('source_file_bytes') && sql.includes('question_content_bytes')) {
      storageSql = sql;
      return resultRows([{ source_file_bytes: '480', question_content_bytes: '121' }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/storage-summary');

  assert.equal(response.status, 200);
  assert.equal(response.body.used_bytes, 601);
  assert.equal(response.body.source_file_bytes, 480);
  assert.equal(response.body.question_content_bytes, 121);
  assert.equal(response.body.quota_bytes, undefined);
  assert.match(storageSql, /jsonb_build_object/);
});

test('learning-content deletion variants reject a missing reason before any business-data mutation', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let businessQueryCount = 0;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });
  setQueryHandler(async () => {
    businessQueryCount += 1;
    return emptyResult;
  });

  const responses = await Promise.all([
    requestJson(baseUrl, '/api/learning-files/44', { method: 'DELETE' }),
    requestJson(baseUrl, '/api/learning-files/44/permanent', { method: 'DELETE' }),
    requestJson(baseUrl, '/api/learning-files/trash', { method: 'DELETE', body: JSON.stringify({ file_ids: [44] }) }),
    requestJson(baseUrl, '/api/learning-files/44/questions/440', { method: 'DELETE' }),
  ]);

  assert.deepEqual(responses.map((response) => response.status), [400, 400, 400, 400]);
  responses.forEach((response) => assert.match(response.body.error, /reason.*required/i));
  assert.equal(businessQueryCount, 0);
});

test('question-set trash records reason and before/after metadata in the same transaction', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const statements = [];
  let auditParams = null;
  const file = {
    id: 44,
    title: 'Duplicate Addition Set',
    file_name: 'duplicate-addition.docx',
    published: false,
    publish_status: 'staged',
    deleted_at: null,
  };
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });
  setQueryHandler(async (sql, params) => {
    if (['begin', 'commit', 'rollback'].includes(sql)) {
      statements.push(sql);
      return emptyResult;
    }
    if (sql.startsWith('select * from public.learning_files where id = $1')) return resultRows([file]);
    if (sql.startsWith('update public.learning_files') && sql.includes('returning *')) {
      return resultRows([{ ...file, deleted_at: '2026-09-10T00:00:00.000Z' }]);
    }
    if (sql.startsWith('insert into public.admin_audit_logs')) {
      auditParams = params;
      return emptyResult;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/44', {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Duplicate content confirmed by the teacher.' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(statements, ['begin', 'commit']);
  assert.ok(auditParams);
  assert.ok(auditParams.includes('Duplicate content confirmed by the teacher.'));
  const metadata = auditParams.filter((value) => typeof value === 'string' && value.startsWith('{')).map((value) => JSON.parse(value));
  assert.equal(metadata.some((value) => value.id === 44 && value.file_name === 'duplicate-addition.docx'), true);
  assert.equal(metadata.some((value) => value.id === 44 && value.published === false && Boolean(value.deleted_at)), true);
});

test('active question sets cannot be moved to trash before a replacement is published', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let destructiveUpdateCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files where id = $1')) {
      return resultRows([{
        id: Number(params[0]),
        title: 'Active Addition Set',
        published: true,
        publish_status: 'active',
        deleted_at: null,
      }]);
    }
    if (sql.startsWith('update public.learning_files') && sql.includes('deleted_at')) {
      destructiveUpdateCalled = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/44', { method: 'DELETE', body: JSON.stringify({ reason: 'Retire duplicate set.' }) });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_DELETED');
  assert.match(response.body.error, /active.*remove.*game/i);
  assert.equal(destructiveUpdateCalled, false);
});

test('active question sets cannot be permanently deleted', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let destructiveDeleteCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files where id = $1') && sql.includes('deleted_at is not null')) {
      return resultRows([{
        id: Number(params[0]),
        title: 'Active Trashed Set',
        published: true,
        publish_status: 'active',
        deleted_at: '2026-09-01T00:00:00.000Z',
      }]);
    }
    if (sql.startsWith('delete from public.questions') || sql.startsWith('delete from public.learning_files')) {
      destructiveDeleteCalled = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/44/permanent', { method: 'DELETE', body: JSON.stringify({ reason: 'Retire duplicate set.' }) });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_DELETED');
  assert.match(response.body.error, /remove from game/i);
  assert.equal(destructiveDeleteCalled, false);
});

test('emptying trash deletes eligible sets and reports historically referenced sets that must remain', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const deletedQuestionSets = [];
  let commitCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin') return emptyResult;
    if (sql === 'commit') { commitCalled = true; return emptyResult; }
    if (sql.includes('from public.learning_files') && sql.includes('id = any($1)') && sql.includes('for update')) {
      assert.deepEqual(params, [[44, 45]]);
      return resultRows([
        { id: 44, title: 'Replaced Set', published: false, publish_status: 'superseded', deleted_at: '2026-09-01T00:00:00.000Z' },
        { id: 45, title: 'Historical Set', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z' },
      ]);
    }
    if (sql.includes('from public.game_results') && sql.includes('question_set_id = any($1)')) {
      assert.deepEqual(params, [[44, 45]]);
      return resultRows([{ question_set_id: 45 }]);
    }
    if (sql.startsWith('delete from public.questions')) {
      assert.deepEqual(params, [[44]]);
      deletedQuestionSets.push(44);
      return emptyResult;
    }
    if (sql.startsWith('delete from public.learning_files') && sql.includes('returning id, file_url')) {
      assert.deepEqual(params, [44]);
      return resultRows([{ id: 44, file_url: '/uploads/eligible.json' }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/trash', {
    method: 'DELETE',
    body: JSON.stringify({ file_ids: [44, 45], reason: 'Remove reviewed trash.' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.deleted_file_ids, [44]);
  assert.deepEqual(response.body.retained_items, [{
    file_id: 45,
    title: 'Historical Set',
    reason_code: 'QUESTION_SET_HISTORY_PREVENTS_PERMANENT_DELETE',
  }]);
  assert.equal(response.body.success, true);
  assert.equal(commitCalled, true);
  assert.deepEqual(deletedQuestionSets, [44]);
});

test('emptying trash preserves an active set while deleting unrelated eligible trash', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const deletedQuestionSets = [];
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit') return emptyResult;
    if (sql.includes('from public.learning_files') && sql.includes('id = any($1)') && sql.includes('for update')) {
      return resultRows([
        { id: 44, title: 'Active Set', published: true, publish_status: 'active', deleted_at: '2026-09-01T00:00:00.000Z' },
        { id: 45, title: 'Other Trashed Set', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z' },
      ]);
    }
    if (sql.startsWith('delete from public.questions')) {
      assert.deepEqual(params, [[45]]);
      deletedQuestionSets.push(45);
      return emptyResult;
    }
    if (sql.startsWith('delete from public.learning_files') && sql.includes('returning id, file_url')) {
      assert.deepEqual(params, [45]);
      return resultRows([{ id: 45, file_url: '/uploads/eligible.json' }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/trash', {
    method: 'DELETE',
    body: JSON.stringify({ file_ids: [44, 45], reason: 'Remove reviewed trash.' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.deleted_file_ids, [45]);
  assert.deepEqual(response.body.retained_items, [{
    file_id: 44,
    title: 'Active Set',
    reason_code: 'ACTIVE_QUESTION_SET_CANNOT_BE_DELETED',
  }]);
  assert.deepEqual(deletedQuestionSets, [45]);
});

test('emptying trash preserves a source required by a protected child and still removes unrelated eligible trash', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit') return emptyResult;
    if (sql.includes('from public.learning_files') && sql.includes('id = any($1)') && sql.includes('for update')) {
      return resultRows([
        { id: 50, title: 'Reusable Source', file_name: 'source.pdf', file_url: '/uploads/source.pdf', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z', source_learning_file_id: null },
        { id: 51, title: 'Protected Generated Set', file_name: 'generated.json', file_url: '/uploads/generated.json', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z', source_learning_file_id: 50 },
        { id: 52, title: 'Eligible Unrelated Set', file_name: 'unrelated.json', file_url: '/uploads/unrelated.json', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z', source_learning_file_id: null },
        { id: 53, title: 'Generating Set', file_name: 'generating.json', file_url: '/uploads/generating.json', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z', source_learning_file_id: null, generation_status: 'generating' },
        { id: 54, title: 'Terminal Set With Stale Stage', file_name: 'stale-stage.json', file_url: '/uploads/stale-stage.json', published: false, publish_status: 'staged', deleted_at: '2026-09-01T00:00:00.000Z', source_learning_file_id: null, generation_status: 'failed', generation_stage: 'generating' },
      ]);
    }
    if (sql.includes('from public.game_results') && sql.includes('question_set_id = any($1)')) {
      assert.deepEqual(params, [[50, 51, 52, 53, 54]]);
      return resultRows([{ question_set_id: 51 }]);
    }
    if (sql.includes('from public.learning_files') && sql.includes('source_learning_file_id = any($1)') && sql.includes('deleted_at is null')) return emptyResult;
    if (sql.includes('from public.learning_files') && sql.includes('source_learning_file_id = any($1)') && sql.includes('deleted_at is not null')) {
      return resultRows([{ id: 51, source_learning_file_id: 50 }]);
    }
    if (sql.startsWith('delete from public.questions')) {
      assert.deepEqual(params, [[52, 54]]);
      return emptyResult;
    }
    if (sql.startsWith('delete from public.learning_files') && sql.includes('returning id, file_url')) {
      const id = Number(params[0]);
      assert.ok([52, 54].includes(id));
      return resultRows([{
        id,
        file_url: id === 52 ? '/uploads/unrelated.json' : '/uploads/stale-stage.json',
      }]);
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/trash', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_ids: [50, 51, 52, 53, 54], reason: 'Remove unrelated test trash.' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.deleted_file_ids, [52, 54]);
  assert.deepEqual(response.body.retained_items, [
    { file_id: 50, title: 'Reusable Source', reason_code: 'TRASHED_DERIVATIVE_MUST_REMAIN' },
    { file_id: 51, title: 'Protected Generated Set', reason_code: 'QUESTION_SET_HISTORY_PREVENTS_PERMANENT_DELETE' },
    { file_id: 53, title: 'Generating Set', reason_code: 'LESSON_GENERATION_IN_PROGRESS' },
  ]);
});

test('historically referenced question sets cannot be permanently deleted', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let destructiveDeleteCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files where id = $1') && sql.includes('deleted_at is not null')) {
      return resultRows([{
        id: Number(params[0]),
        title: 'Replaced Addition Set',
        file_url: '/uploads/replaced-addition.json',
        published: false,
        publish_status: 'superseded',
        deleted_at: '2026-08-16T00:00:00.000Z',
      }]);
    }
    if (sql.startsWith('select 1 from public.game_results where question_set_id = $1')) {
      assert.deepEqual(params, [44]);
      return resultRows([{ referenced: 1 }]);
    }
    if (sql.startsWith('delete from public.questions') || sql.startsWith('delete from public.learning_files')) {
      destructiveDeleteCalled = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/learning-files/44/permanent', { method: 'DELETE', body: JSON.stringify({ reason: 'Retire duplicate set.' }) });

  assert.equal(response.status, 409);
  assert.match(response.body.error, /historical.*results/i);
  assert.equal(destructiveDeleteCalled, false);
});

test('individual permanent deletion rejects a generation in progress', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let destructiveDeleteCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files where id = $1') && sql.includes('deleted_at is not null')) {
      return resultRows([{
        id: Number(params[0]),
        title: 'Generating Lesson',
        file_name: 'generating.pdf',
        published: false,
        publish_status: 'staged',
        generation_status: 'generating',
        deleted_at: '2026-12-14T00:00:00.000Z',
      }]);
    }
    if (sql.startsWith('delete from public.questions') || sql.startsWith('delete from public.learning_files')) destructiveDeleteCalled = true;
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/780/permanent', {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Remove an interrupted generation.' }),
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'LESSON_GENERATION_IN_PROGRESS');
  assert.equal(destructiveDeleteCalled, false);
});

test('individual permanent deletion removes an eligible trashed file and its managed questions transactionally', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const statements = [];
  setQueryHandler(async (sql, params) => {
    statements.push(sql);
    if (sql.startsWith('select * from public.learning_files where id = $1') && sql.includes('deleted_at is not null')) {
      return resultRows([{
        id: Number(params[0]),
        title: 'Eligible synthetic set',
        file_name: 'eligible.json',
        file_url: '/uploads/pr67-eligible-absent.json',
        file_type: 'fixed_questions',
        published: false,
        publish_status: 'staged',
        generation_status: 'not_applicable',
        deleted_at: '2026-12-14T00:00:00.000Z',
      }]);
    }
    if (sql.startsWith('select 1 from public.game_results where question_set_id = $1')) return emptyResult;
    if (sql.startsWith('select id from public.learning_files where source_learning_file_id = $1')) return emptyResult;
    if (sql.startsWith('delete from public.learning_files') && sql.includes('returning')) {
      return resultRows([{ id: Number(params[0]), file_url: '/uploads/pr67-eligible-absent.json' }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/786/permanent', {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Remove eligible synthetic Trash content.' }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  assert.deepEqual(statements.filter((sql) => sql.startsWith('delete from public.questions')).length, 1);
  assert.deepEqual(statements.filter((sql) => sql.startsWith('delete from public.learning_files')).length, 1);
  assert.ok(statements.indexOf('commit') > statements.indexOf('delete from public.learning_files'));
  assert.equal(response.body.physical_file_disposition.physical_file_deleted, false);
});

test('restoring a trashed record clears only its Trash marker', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('update public.learning_files set deleted_at = null')) {
      assert.deepEqual(params, [787]);
      return resultRows([{
        id: 787,
        title: 'Restored synthetic source',
        file_name: 'restored-source.pptx',
        file_type: 'lesson',
        deleted_at: null,
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/787/restore', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.learningFile.deleted_at, null);
});

test('individual permanent deletion retains a reusable source while any child references it', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let destructiveDeleteCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select * from public.learning_files where id = $1') && sql.includes('deleted_at is not null')) {
      return resultRows([{
        id: Number(params[0]),
        title: 'Reusable Lesson Source',
        file_name: 'source.pdf',
        file_type: 'lesson',
        content_role: 'lesson_source',
        published: false,
        publish_status: 'staged',
        generation_status: 'source_ready',
        deleted_at: '2026-12-14T00:00:00.000Z',
      }]);
    }
    if (sql.startsWith('select 1 from public.game_results where question_set_id = $1')) return emptyResult;
    if (sql.startsWith('select id from public.learning_files where source_learning_file_id = $1')) {
      assert.deepEqual(params, [781]);
      return resultRows([{ id: 782 }]);
    }
    if (sql.startsWith('delete from public.questions') || sql.startsWith('delete from public.learning_files')) destructiveDeleteCalled = true;
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/781/permanent', {
    method: 'DELETE',
    body: JSON.stringify({ reason: 'Remove an unused lesson source.' }),
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'REUSABLE_SOURCE_STILL_REFERENCED');
  assert.equal(destructiveDeleteCalled, false);
});

test('Trash metadata reports protected history and source dependencies without returning student data', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  setQueryHandler(async (sql) => {
    if (sql.startsWith('select lf.*') && sql.includes('where lf.deleted_at is not null')) {
      assert.match(sql, /has_historical_game_results/);
      assert.match(sql, /has_active_dependents/);
      assert.match(sql, /has_trashed_dependents/);
      assert.match(sql, /generation_in_progress/);
      assert.match(sql, /generation_status/);
      assert.doesNotMatch(sql, /OR\s+LOWER\(COALESCE\(lf\.generation_stage/i);
      return resultRows([{
        id: 783,
        title: 'Protected synthetic record',
        file_name: 'protected.json',
        file_type: 'fixed_questions',
        deleted_at: '2026-12-14T00:00:00.000Z',
        has_historical_game_results: true,
        has_active_dependents: false,
        has_trashed_dependents: true,
        generation_in_progress: false,
        generation_stage: 'queued',
      }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  const response = await requestJson(baseUrl, '/api/learning-files/trash');
  assert.equal(response.status, 200);
  assert.equal(response.body.length, 1);
  assert.equal(response.body[0].has_historical_game_results, true);
  assert.equal(response.body[0].has_trashed_dependents, true);
  assert.equal(response.body[0].generation_in_progress, false);
  assert.equal(Object.hasOwn(response.body[0], 'student_name'), false);
  assert.equal(Object.hasOwn(response.body[0], 'question_content'), false);
});

test('a folder with an active question set cannot be permanently deleted', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let destructiveDeleteCalled = false;
  setQueryHandler(async (sql) => {
    if (sql.includes('from public.learning_files') && sql.includes('folder_id = $1') && sql.includes('publish_status = \'active\'')) {
      return resultRows([{
        id: 71,
        title: 'Active Folder Set',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        published: true,
        publish_status: 'active',
      }]);
    }
    if (sql.startsWith('delete from public.questions') || sql.startsWith('delete from public.learning_files') || sql.startsWith('delete from public.folders')) {
      destructiveDeleteCalled = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/folders/13/permanent', { method: 'DELETE' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_DELETED');
  assert.equal(response.body.blocked_question_set.id, 71);
  assert.equal(destructiveDeleteCalled, false);
});

test('a folder with historically referenced trashed question sets cannot be permanently deleted', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let destructiveDeleteCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select 1 as active_question_set from public.learning_files')) return emptyResult;
    if (sql.includes('from public.game_results gr') && sql.includes('question_set_id')) {
      assert.deepEqual(params, [13]);
      return resultRows([{ referenced: 1 }]);
    }
    if (sql.startsWith('delete from public.questions') || sql.startsWith('delete from public.learning_files') || sql.startsWith('delete from public.folders')) {
      destructiveDeleteCalled = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/folders/13/permanent', { method: 'DELETE' });

  assert.equal(response.status, 409);
  assert.match(response.body.error, /historical.*results/i);
  assert.equal(destructiveDeleteCalled, false);
});

test('legacy folder deletion cannot unpublish an active question set', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let destructiveUpdateCalled = false;
  setQueryHandler(async (sql, params) => {
    if (sql.includes('from public.learning_files') && sql.includes('folder_id = $1')) {
      return resultRows([{
        id: 71,
        title: 'Active Folder Set',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        published: true,
        publish_status: 'active',
      }]);
    }
    if (sql.startsWith('update public.folders') || sql.startsWith('update public.learning_files')) {
      destructiveUpdateCalled = true;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/folders/13', { method: 'DELETE' });

  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'ACTIVE_QUESTION_SET_CANNOT_BE_DELETED');
  assert.equal(response.body.blocked_question_set.id, 71);
  assert.equal(response.body.blocked_question_set.title, 'Active Folder Set');
  assert.match(response.body.error, /active.*remove.*game/i);
  assert.equal(destructiveUpdateCalled, false);
});

test('moving a folder to Trash preserves a replaced question set lifecycle for delayed result traceability', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let lifecycleUpdate = null;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select 1 as active_question_set from public.learning_files')) return emptyResult;
    if (sql.startsWith('update public.folders set deleted_at')) return resultRows([{ id: 13 }]);
    if (sql.startsWith('update public.learning_files') && sql.includes('set deleted_at')) {
      lifecycleUpdate = { sql, params };
      return emptyResult;
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/folders/13', { method: 'DELETE' });

  assert.equal(response.status, 200);
  assert.ok(lifecycleUpdate);
  assert.match(lifecycleUpdate.sql, /when lower\(coalesce\(publish_status, ''\)\) = 'superseded' then 'superseded'/i);
  assert.deepEqual(lifecycleUpdate.params, [13]);
});

test('Godot question responses record an active set fetch only after active questions are returned', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let fetchMetadataUpdate = null;
  setQueryHandler(async (sql, params) => {
    if (sql.startsWith('select id, grade_level, difficulty') && sql.includes('from public.learning_files')) {
      return resultRows([{ id: 71, grade_level: 'Grade 1', difficulty: 'Normal' }]);
    }
    if (sql.startsWith('select * from public.learning_files')) {
      return resultRows([{
        id: 71,
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
        file_type: 'fixed_questions',
        source: 'fixed',
        published: true,
      }]);
    }
    if (sql.startsWith('select q.*') && sql.includes('from public.questions q')) {
      return resultRows([{
        id: 901,
        learning_file_id: 71,
        question: 'What is 1 + 1?',
        options: ['1', '2', '3'],
        correct_answer: '2',
        grade_level: 'Grade 1',
        difficulty: 'Normal',
        math_topic: 'Addition',
        source: 'fixed',
      }]);
    }
    if (sql.startsWith('update public.learning_files set last_fetched_at')) {
      fetchMetadataUpdate = { sql, params };
    }
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=1&difficulty=Normal&topic=Addition');

  assert.equal(response.status, 200);
  assert.equal(response.body.questions.length, 1);
  assert.deepEqual(fetchMetadataUpdate.params, [[71]]);
});

test('empty Godot question responses do not mark a question set as fetched', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  let fetchMetadataUpdate = false;
  setQueryHandler(async (sql) => {
    if (sql.startsWith('select lf.*') || sql.startsWith('select q.*')) return emptyResult;
    if (sql.startsWith('update public.learning_files set last_fetched_at')) fetchMetadataUpdate = true;
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=1&difficulty=Easy&topic=Basic%20Addition');

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.questions, []);
  assert.deepEqual(response.body.availability, {
    available: false,
    code: 'QUESTION_POOL_EXHAUSTED',
    message: 'No published questions are available for this Grade and Difficulty yet.',
    expected_question_count: 5,
    available_question_count: 0,
  });
  assert.equal(fetchMetadataUpdate, false);
});

test('undersized Godot question pools are explicitly reported without discarding the remote questions', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
  });

  setQueryHandler(async (sql) => {
    if (sql.startsWith('select id, grade_level, difficulty') && sql.includes('from public.learning_files')) {
      return resultRows([{ id: 71, grade_level: 'Grade 1', difficulty: 'Easy' }]);
    }
    if (sql.startsWith('select * from public.learning_files')) {
      return resultRows([{ id: 71, title: 'Small Basic Addition', published: true }]);
    }
    if (sql.startsWith('select q.*') && sql.includes('from public.questions q')) {
      return resultRows([{
        id: 901,
        learning_file_id: 71,
        question: 'What is 1 + 1?',
        options: ['1', '2', '3', '4'],
        correct_answer: '2',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        source: 'fixed',
      }]);
    }
    if (sql.startsWith('update public.learning_files set last_fetched_at')) return emptyResult;
    return emptyResult;
  });

  const response = await requestJson(baseUrl, '/api/game/questions?grade=1&difficulty=Easy&topic=Basic%20Addition');

  assert.equal(response.status, 200);
  assert.equal(response.body.questions.length, 1);
  assert.deepEqual(response.body.availability, {
    available: false,
    code: 'QUESTION_POOL_UNDERSIZED',
    message: 'The published question pool has fewer questions than this encounter requires.',
    expected_question_count: 5,
    available_question_count: 1,
  });
});

test('reusable Lesson generation covers canonical and unlinked sections independently', async (t) => {
  const server = await listen();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sourceFileName = `lesson-source-${Date.now()}.pdf`;
  const sourceFilePath = path.join(__dirname, 'uploads', sourceFileName);
  const source = {
    id: 801,
    title: 'Reusable arithmetic lesson',
    file_name: 'reusable-arithmetic.pdf',
    file_url: `/uploads/${sourceFileName}`,
    file_size: 42,
    folder_id: null,
    source_content_fingerprint: 'a'.repeat(64),
    source_file_mime_type: 'application/pdf',
    content_role: 'lesson_source',
    deleted_at: null,
  };
  const priorKey = process.env.OPENAI_API_KEY;
  const originalFetch = global.fetch;
  const generationRequests = [];
  const insertedChildren = [];
  const insertedQuestions = [];
  fs.writeFileSync(sourceFilePath, '%PDF-1.4\nReusable arithmetic lesson');
  process.env.OPENAI_API_KEY = 'server-test-key';
  parsedPdfText = [
    'Topic: Basic Addition',
    'Add two quantities by combining them.',
    '',
    'Topic: Subtraction',
    'Subtract by removing one quantity from another.',
    '',
    'Topic: Ratio Tables',
    'To make an equivalent ratio, multiply both parts by the same number.',
  ].join('\n');
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const request = JSON.parse(options.body);
    generationRequests.push(request);
    const prompt = request.input[1].content[0].text;
    const generatedQuestion = prompt.includes('Selected canonical Mathematics topic: Subtraction.')
      ? { question: 'What is 5 - 2?', options: ['2', '3', '4', '5'], correct_answer: '3' }
      : prompt.includes('equivalent ratio')
        ? { question: 'Which ratio is equivalent to 2:3 after multiplying both parts by 2?', options: ['4:6', '4:3', '2:6', '3:4'], correct_answer: '4:6' }
        : { question: 'What is 2 + 3?', options: ['4', '5', '6', '7'], correct_answer: '5' };
    return {
      ok: true,
      headers: { get: () => null },
      json: async () => ({ output_text: JSON.stringify({ questions: [generatedQuestion] }) }),
    };
  };
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.startsWith('select * from public.learning_files') && sql.includes("content_role = 'lesson_source'")) {
      return resultRows([source]);
    }
    if (sql.startsWith('select lf.*, count(q.id)::integer as question_count')) return emptyResult;
    if (sql.startsWith('insert into public.learning_files')) {
      const child = {
        id: 900 + insertedChildren.length,
        title: params[0],
        file_name: params[1],
        file_url: params[2],
        grade_level: params[3],
        difficulty: params[4],
        math_topic: params[5],
        topic_id: params[6],
        document_topic: params[7],
        requested_question_count: params[11],
        source_learning_file_id: params[12],
        source_content_fingerprint: params[13],
        generation_idempotency_key: params[14],
        generation_request_fingerprint: params[15],
        content_role: 'question_set',
      };
      insertedChildren.push(child);
      return resultRows([child]);
    }
    if (sql.startsWith('insert into public.questions')) {
      insertedQuestions.push(params);
      return emptyResult;
    }
    if (sql.startsWith('update public.learning_files') && sql.includes("generation_status = 'ready_for_review'")) {
      return resultRows([{ ...insertedChildren.at(-1), generation_status: 'ready_for_review' }]);
    }
    return emptyResult;
  });
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    parsedPdfText = '';
    global.fetch = originalFetch;
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (fs.existsSync(sourceFilePath)) fs.unlinkSync(sourceFilePath);
    await close(server);
  });

  const generation = await requestJson(baseUrl, '/api/learning-files/lesson-sources/801/generate', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'lesson-source-topic-detection-key-0001' },
    body: JSON.stringify({
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      expected_question_count: 3,
    }),
  });

  assert.equal(generation.status, 201);
  assert.equal(insertedChildren.length, 1);
  assert.deepEqual(insertedChildren.map((child) => child.source_learning_file_id), [801]);
  assert.deepEqual(insertedChildren.map((child) => child.math_topic), [null]);
  assert.deepEqual(insertedChildren.map((child) => child.topic_id), [null]);
  assert.deepEqual(insertedChildren.map((child) => child.document_topic), ['Basic Addition, Subtraction, Ratio Tables']);
  assert.equal(generationRequests.length, 3);
  const prompts = generationRequests.map((request) => request.input[1].content[0].text);
  assert.ok(prompts[0].includes('Add two quantities by combining them.'));
  assert.ok(!prompts[0].includes('Subtract by removing one quantity'));
  assert.ok(!prompts[0].includes('equivalent ratio'));
  assert.ok(prompts[1].includes('Subtract by removing one quantity from another.'));
  assert.ok(!prompts[1].includes('Add two quantities by combining them.'));
  assert.ok(!prompts[1].includes('equivalent ratio'));
  assert.ok(prompts[2].includes('equivalent ratio'));
  assert.ok(!prompts[2].includes('Add two quantities by combining them.'));
  assert.ok(!prompts[2].includes('Subtract by removing one quantity'));
  assert.ok(prompts[2].includes('not linked to a canonical topic'));
  assert.equal(insertedQuestions.length, 3);
  assert.deepEqual(insertedQuestions.map((params) => params[7]), ['basic_addition', 'subtraction', null]);
  assert.deepEqual(insertedQuestions.map((params) => params[6]), ['Basic Addition', 'Subtraction', 'Ratio Tables']);
});


test('eligible Trash record deletion retains physical bytes shared with an unselected active set', async (t) => {
  const server = await listen();
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const uploadsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pr66-shared-upload-'));
  const previousTestUploadsRoot = process.env.PR66_TEST_UPLOADS_ROOT;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  process.env.PR66_TEST_UPLOADS_ROOT = uploadsRoot;
  const sharedName = 'pr66-shared-' + process.pid + '-' + Date.now() + '.pdf';
  const sharedPath = path.join(uploadsRoot, sharedName);
  const sharedUrl = '/uploads/' + sharedName;
  fs.writeFileSync(sharedPath, 'synthetic shared upload');
  const selectedTrash = {
    id: 941,
    title: 'Eligible trashed set',
    file_name: sharedName,
    file_url: sharedUrl,
    published: false,
    publish_status: 'staged',
    deleted_at: '2026-12-12T00:00:00.000Z',
    source_learning_file_id: null,
    generation_status: 'completed',
  };
  const unselectedActiveSet = { id: 942, file_url: sharedUrl, published: true, publish_status: 'active', deleted_at: null };
  const syntheticLearningFiles = new Map([[selectedTrash.id, selectedTrash], [unselectedActiveSet.id, unselectedActiveSet]]);
  const targetedLearningFileDeletes = [];
  t.after(async () => {
    setQueryHandler(async () => emptyResult);
    await close(server);
    if (fs.existsSync(sharedPath)) fs.unlinkSync(sharedPath);
    fs.rmSync(uploadsRoot, { recursive: true, force: true });
    if (previousTestUploadsRoot === undefined) delete process.env.PR66_TEST_UPLOADS_ROOT;
    else process.env.PR66_TEST_UPLOADS_ROOT = previousTestUploadsRoot;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });
  setQueryHandler(async (sql, params) => {
    if (sql === 'begin' || sql === 'commit' || sql === 'rollback') return emptyResult;
    if (sql.includes('from public.learning_files') && sql.includes('id = any($1)') && sql.includes('for update')) {
      assert.deepEqual(params, [[selectedTrash.id]]);
      return resultRows([selectedTrash]);
    }
    if (sql.includes('from public.game_results') && sql.includes('question_set_id = any($1)')) return emptyResult;
    if (sql.includes('from public.learning_files') && sql.includes('source_learning_file_id = any($1)') && sql.includes('deleted_at is null')) return emptyResult;
    if (sql.includes('from public.learning_files') && sql.includes('source_learning_file_id = any($1)') && sql.includes('deleted_at is not null')) return emptyResult;
    if (sql.startsWith('delete from public.questions')) {
      assert.deepEqual(params, [[selectedTrash.id]]);
      return emptyResult;
    }
    if (sql.startsWith('delete from public.learning_files') && sql.includes('returning id, file_url')) {
      const deletedId = Number(params[0]);
      targetedLearningFileDeletes.push(deletedId);
      const deletedFile = syntheticLearningFiles.get(deletedId);
      syntheticLearningFiles.delete(deletedId);
      return resultRows(deletedFile ? [{ id: deletedFile.id, file_url: deletedFile.file_url }] : []);
    }
    return emptyResult;
  });
  const response = await requestJson(baseUrl, '/api/learning-files/trash', {
    method: 'DELETE',
    body: JSON.stringify({ file_ids: [selectedTrash.id], reason: 'Remove reviewed synthetic trash.' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.deleted_file_ids, [selectedTrash.id]);
  assert.deepEqual(targetedLearningFileDeletes, [selectedTrash.id]);
  assert.equal(unselectedActiveSet.file_url, selectedTrash.file_url);
  assert.notEqual(unselectedActiveSet.id, selectedTrash.id);
  assert.equal(syntheticLearningFiles.has(unselectedActiveSet.id), true);
  assert.equal(syntheticLearningFiles.has(selectedTrash.id), false);
  assert.deepEqual(response.body.physical_file_dispositions, [{
    file_id: selectedTrash.id,
    state: 'retained',
    reason_code: 'REFERENCE_RACE_GUARD_UNAVAILABLE',
    physical_file_deleted: false,
  }]);
  assert.equal(fs.readFileSync(sharedPath, 'utf8'), 'synthetic shared upload');
});
