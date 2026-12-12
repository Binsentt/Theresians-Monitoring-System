const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLessonGenerationDiagnostic } = require('./lessonGenerationDiagnostics');

test('lesson generation diagnostics retain safe provider metadata and omit secrets and source content', () => {
  const diagnostic = buildLessonGenerationDiagnostic({
    error: {
      code: 'QUESTION_AI_GENERATION_FAILED',
      message: 'api key sk-live-secret; lesson says private prompt content',
      providerDiagnostics: {
        http_status: 429,
        category: 'quota_or_rate_limit',
        provider_code: 'rate_limit_exceeded',
        provider_type: 'rate_limit_error',
        request_id: 'req-test-123',
      },
    },
    processingStage: 'provider_request',
    sectionIndex: 2,
    sectionCount: 4,
    batchIndex: 1,
    requestedQuestionCount: 20,
    generatedQuestionCount: 0,
    failureStatusPersisted: true,
  });

  assert.deepEqual(diagnostic, {
    event: 'lesson_generation_failed',
    category: 'provider_quota_or_rate_limit',
    processingStage: 'provider_request',
    errorCode: 'QUESTION_AI_GENERATION_FAILED',
    providerHttpStatus: 429,
    timedOut: false,
    responseValidationFailed: false,
    sectionIndex: 2,
    sectionCount: 4,
    batchIndex: 1,
    requestedQuestionCount: 20,
    generatedQuestionCount: 0,
    failureStatusPersisted: true,
    failureStatusSqlState: null,
  });
  assert.doesNotMatch(JSON.stringify(diagnostic), /sk-live-secret|private prompt content|req-test-123|rate_limit_error/);
});

test('lesson generation diagnostics classify timeout and response validation without raw error messages', () => {
  const timeout = buildLessonGenerationDiagnostic({
    error: { code: 'QUESTION_AI_TIMEOUT', message: 'request contained private lesson text' },
    processingStage: 'provider_request',
  });
  const invalidResponse = buildLessonGenerationDiagnostic({
    error: { code: 'QUESTION_AI_INVALID_RESPONSE', message: 'raw provider response with private text' },
    processingStage: 'provider_request',
  });

  assert.equal(timeout.category, 'provider_timeout');
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.providerHttpStatus, null);
  assert.equal(invalidResponse.category, 'response_validation');
  assert.equal(invalidResponse.processingStage, 'response_validation');
  assert.equal(invalidResponse.responseValidationFailed, true);
  assert.doesNotMatch(JSON.stringify([timeout, invalidResponse]), /private lesson text|raw provider response/);
});

test('lesson generation diagnostics identify section-allocation and failure-status persistence problems safely', () => {
  const diagnostic = buildLessonGenerationDiagnostic({
    error: { code: 'LESSON_TOPIC_SECTION_EMPTY', message: 'private lesson heading' },
    processingStage: 'section_allocation',
    sectionIndex: 3,
    sectionCount: 4,
    requestedQuestionCount: 20,
    generatedQuestionCount: 0,
    failureStatusPersisted: false,
    failureStatusError: { code: '42P02', message: 'private SQL details' },
  });

  assert.equal(diagnostic.category, 'section_allocation');
  assert.equal(diagnostic.processingStage, 'section_allocation');
  assert.equal(diagnostic.sectionIndex, 3);
  assert.equal(diagnostic.sectionCount, 4);
  assert.equal(diagnostic.failureStatusPersisted, false);
  assert.equal(diagnostic.failureStatusSqlState, '42P02');
  assert.doesNotMatch(JSON.stringify(diagnostic), /private lesson heading|private SQL details/);
});

test('lesson generation diagnostics classify provider network and timeout metadata safely', () => {
  const network = buildLessonGenerationDiagnostic({
    error: { code: 'QUESTION_AI_GENERATION_FAILED', providerDiagnostics: { category: 'network_error' } },
    processingStage: 'provider_request',
  });
  const providerTimeout = buildLessonGenerationDiagnostic({
    error: { code: 'QUESTION_AI_GENERATION_FAILED', providerDiagnostics: { category: 'timeout' } },
    processingStage: 'provider_request',
  });

  assert.equal(network.category, 'provider_network');
  assert.equal(providerTimeout.category, 'provider_timeout');
  assert.equal(network.timedOut, false);
  assert.equal(providerTimeout.timedOut, true);
});

test('unknown processing stages and error codes are normalized instead of logging arbitrary values', () => {
  const diagnostic = buildLessonGenerationDiagnostic({
    error: { code: 'PRIVATE_LESSON_TEXT_AND_TOKEN=secret', message: 'sensitive' },
    processingStage: 'private lesson: secret',
  });

  assert.equal(diagnostic.errorCode, 'UNCLASSIFIED');
  assert.equal(diagnostic.processingStage, 'unknown');
  assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE_LESSON|secret|sensitive/);
});
