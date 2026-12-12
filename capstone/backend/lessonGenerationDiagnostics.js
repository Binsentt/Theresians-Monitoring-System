const SAFE_DIAGNOSTIC_STAGES = new Set([
  'initializing',
  'source_extraction',
  'section_allocation',
  'question_read',
  'provider_configuration',
  'generation_status_persistence',
  'provider_request',
  'question_persistence',
  'progress_persistence',
  'response_validation',
  'completion_status_persistence',
  'failure_status_persistence',
  'unknown',
]);

const SAFE_PROVIDER_CATEGORIES = new Set([
  'authentication',
  'model_access',
  'authorization',
  'quota_or_rate_limit',
  'provider_server',
  'invalid_request',
  'provider_error',
  'network_error',
  'invalid_provider_response',
]);

const safeCount = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
};

const safeErrorCode = (error) => (
  typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
    ? error.code
    : 'UNCLASSIFIED'
);

const safeSqlState = (error) => (
  typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : null
);

const normalizeProviderHttpStatus = (error) => {
  const status = Number(error?.providerDiagnostics?.http_status);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
};

const classifyGenerationFailure = (error, processingStage) => {
  const code = safeErrorCode(error);
  const providerCategory = error?.providerDiagnostics?.category;
  if (code === 'QUESTION_AI_TIMEOUT') return 'provider_timeout';
  if (code === 'QUESTION_AI_INVALID_RESPONSE' || providerCategory === 'invalid_provider_response') return 'response_validation';
  if (code === 'QUESTION_AI_NOT_CONFIGURED') return 'provider_configuration';
  if (providerCategory === 'timeout') return 'provider_timeout';
  if (providerCategory === 'network_error') return 'provider_network';
  if (code.startsWith('LESSON_TOPIC_') || processingStage === 'section_allocation') return 'section_allocation';
  if (SAFE_PROVIDER_CATEGORIES.has(providerCategory)) return `provider_${providerCategory}`;
  if (processingStage === 'source_extraction' || /^QUESTION_AI_(PDF|DOCX|PPTX|SOURCE)_/.test(code)) return 'source_extraction';
  if (processingStage.includes('persistence')) return 'database_persistence';
  return 'generation_processing';
};

const buildLessonGenerationDiagnostic = ({
  error,
  processingStage,
  sectionIndex = null,
  sectionCount = null,
  batchIndex = null,
  requestedQuestionCount = null,
  generatedQuestionCount = null,
  failureStatusPersisted = null,
  failureStatusError = null,
}) => {
  const code = safeErrorCode(error);
  const stage = code === 'QUESTION_AI_INVALID_RESPONSE'
    ? 'response_validation'
    : SAFE_DIAGNOSTIC_STAGES.has(processingStage) ? processingStage : 'unknown';
  const providerCategory = error?.providerDiagnostics?.category;
  const providerHttpStatus = normalizeProviderHttpStatus(error);
  const persistenceSqlState = failureStatusPersisted === false ? safeSqlState(failureStatusError) : null;

  return {
    event: failureStatusPersisted === false
      ? 'lesson_generation_failure_status_persist_failed'
      : 'lesson_generation_failed',
    category: classifyGenerationFailure(error, stage),
    processingStage: stage,
    errorCode: code,
    providerHttpStatus,
    timedOut: code === 'QUESTION_AI_TIMEOUT' || providerCategory === 'timeout',
    responseValidationFailed: code === 'QUESTION_AI_INVALID_RESPONSE',
    sectionIndex: safeCount(sectionIndex),
    sectionCount: safeCount(sectionCount),
    batchIndex: safeCount(batchIndex),
    requestedQuestionCount: safeCount(requestedQuestionCount),
    generatedQuestionCount: safeCount(generatedQuestionCount),
    failureStatusPersisted,
    failureStatusSqlState: persistenceSqlState,
  };
};

module.exports = {
  buildLessonGenerationDiagnostic,
};
