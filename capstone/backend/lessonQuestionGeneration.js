const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const { DEFAULT_OPENAI_MODEL, resolveOpenAiModel } = require('./openAiModelConfig');
const QUESTION_GENERATION_MODEL = DEFAULT_OPENAI_MODEL;
const MAX_LESSON_TEXT_CHARS = 24000;
// Five structured questions plus model reasoning can legitimately exceed a
// short request deadline. Keep one bounded provider-call deadline so the
// request remains cancellable without making generation wait indefinitely.
const QUESTION_GENERATION_TIMEOUT_MS = 120000;
const MAX_GENERATION_BATCH_SIZE = 25;
// Reserve a predictable output budget for the structured JSON plus model reasoning.
// The per-question allowance preserves the existing 1-50 request range without
// imposing a small fixed cap that could truncate larger requested sets.
const QUESTION_GENERATION_OUTPUT_BASE_TOKENS = 1000;
const QUESTION_GENERATION_OUTPUT_TOKENS_PER_QUESTION = 500;
const getQuestionGenerationMaxOutputTokens = (questionCount) => (
  QUESTION_GENERATION_OUTPUT_BASE_TOKENS
  + (Number.isInteger(questionCount) && questionCount > 0 ? questionCount : 1)
    * QUESTION_GENERATION_OUTPUT_TOKENS_PER_QUESTION
);
const {
  AI_PAUSED_CODE,
  AI_PAUSED_MESSAGE,
  isAiGenerationEnabled,
} = require('./aiRuntimePolicy');

class QuestionGenerationError extends Error {
  constructor(code, message, providerDiagnostics = null) {
    super(message);
    this.name = 'QuestionGenerationError';
    this.code = code;
    this.providerDiagnostics = providerDiagnostics;
  }
}

const toQuestionGenerationHttpFailure = (error) => {
  if (!(error instanceof QuestionGenerationError)) return null;
  if (error.code === AI_PAUSED_CODE) {
    return {
      status: 503,
      code: AI_PAUSED_CODE,
      error: AI_PAUSED_MESSAGE,
    };
  }
  if (error.providerDiagnostics?.category === 'quota_or_rate_limit') {
    return {
      status: 503,
      code: error.code,
      error: 'Question AI is temporarily unavailable. No questions were created. Please try again after the service is restored.',
    };
  }

  const sourceValidationCodes = [
    'LESSON_TOPIC_HEADING_REQUIRED',
    'LESSON_TOPIC_UNKNOWN',
    'LESSON_TOPIC_OUT_OF_SCOPE',
    'LESSON_TOPIC_SCOPE_MISMATCH',
    'LESSON_TOPIC_HEADING_AMBIGUOUS',
    'LESSON_TOPIC_SECTION_EMPTY',
    'LESSON_TOPIC_SCOPE_INVALID',
    'LESSON_QUESTION_COUNT_INVALID',
    'LESSON_QUESTION_COUNT_BELOW_TOPIC_COUNT',
    'LESSON_EXISTING_QUESTION_COUNT_EXCEEDS_TARGET',
    'LESSON_EXISTING_TOPIC_METADATA_INVALID',
    'LESSON_EXISTING_TOPIC_COVERAGE_INCOMPLETE',
    'QUESTION_AI_PDF_INVALID',
    'QUESTION_AI_PDF_NO_TEXT',
    'QUESTION_AI_PDF_EXTRACTION_FAILED',
    'QUESTION_AI_DOCX_INVALID',
    'QUESTION_AI_DOCX_NO_TEXT',
    'QUESTION_AI_DOCX_EXTRACTION_FAILED',
    'QUESTION_AI_PPTX_INVALID',
    'QUESTION_AI_SOURCE_INVALID',
  ];
  const status = error.code === 'QUESTION_AI_NOT_CONFIGURED' ? 503
    : error.code === 'QUESTION_AI_TIMEOUT' ? 504
      : ['QUESTION_AI_EMPTY_LESSON', 'QUESTION_AI_LESSON_TOO_LARGE', 'QUESTION_AI_INVALID_REQUEST', 'QUESTION_AI_INVALID_RESPONSE', ...sourceValidationCodes].includes(error.code) ? 422
        : 502;
  const message = error.code === 'QUESTION_AI_NOT_CONFIGURED'
    ? 'Question AI is temporarily unavailable. Please contact the administrator.'
    : error.code === 'QUESTION_AI_TIMEOUT'
      ? 'Question generation timed out. Please try again.'
      : error.code === 'QUESTION_AI_EMPTY_LESSON'
        ? 'No readable lesson text was found in this source.'
      : error.code === 'QUESTION_AI_LESSON_TOO_LARGE'
          ? 'The readable lesson text exceeds the safe size limit.'
          : sourceValidationCodes.includes(error.code)
            ? error.message
          : error.code === 'QUESTION_AI_INVALID_RESPONSE'
            ? 'Question generation returned unusable question data. Please try again.'
            : 'Question generation could not be completed. Please review the lesson source and try again.';
  return { status, code: error.code, error: message };
};

const asTrimmedString = (value) => String(value || '').trim();
const SAFE_PROVIDER_DIAGNOSTIC_VALUE = /^[A-Za-z0-9._:-]{1,160}$/;

const toSafeProviderDiagnosticValue = (value) => {
  const normalized = asTrimmedString(value);
  return SAFE_PROVIDER_DIAGNOSTIC_VALUE.test(normalized) ? normalized : null;
};

const getResponseHeader = (response, name) => {
  try {
    return toSafeProviderDiagnosticValue(response?.headers?.get?.(name));
  } catch {
    return null;
  }
};

const classifyProviderFailure = ({ httpStatus, providerType, providerCode }) => {
  const details = `${providerType || ''} ${providerCode || ''}`.toLowerCase();
  if (httpStatus === 401 || details.includes('invalid_api_key') || details.includes('authentication')) return 'authentication';
  if (details.includes('model') || details.includes('unsupported_model')) return 'model_access';
  if (httpStatus === 403 || details.includes('permission') || details.includes('access_denied')) return 'authorization';
  if (httpStatus === 429 || details.includes('quota') || details.includes('rate_limit')) return 'quota_or_rate_limit';
  if (httpStatus >= 500) return 'provider_server';
  if (httpStatus >= 400) return 'invalid_request';
  return 'provider_error';
};

const buildProviderDiagnostics = (response, responseBody, fallbackCategory = null) => {
  const status = Number(response?.status);
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  const providerType = toSafeProviderDiagnosticValue(responseBody?.error?.type);
  const providerCode = toSafeProviderDiagnosticValue(responseBody?.error?.code);
  const requestId = getResponseHeader(response, 'x-request-id');
  const category = fallbackCategory || classifyProviderFailure({ httpStatus, providerType, providerCode });

  return {
    ...(httpStatus ? { http_status: httpStatus } : {}),
    category,
    ...(providerType ? { provider_type: providerType } : {}),
    ...(providerCode ? { provider_code: providerCode } : {}),
    ...(requestId ? { request_id: requestId } : {}),
  };
};

const buildQuestionSchema = (questionCount) => ({
  type: 'object',
  additionalProperties: false,
  required: ['questions'],
  properties: {
    questions: {
      type: 'array',
      minItems: questionCount,
      maxItems: questionCount,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'options', 'correct_answer'],
        properties: {
          question: { type: 'string' },
          options: {
            type: 'array',
            minItems: 4,
            maxItems: 4,
            items: { type: 'string' },
          },
          correct_answer: { type: 'string' },
        },
      },
    },
  },
});

const extractOutputText = (responseBody) => {
  if (typeof responseBody?.output_text === 'string') return responseBody.output_text;

  const textParts = (responseBody?.output || []).flatMap((item) => (
    (item?.content || []).map((content) => content?.text).filter((text) => typeof text === 'string')
  ));
  return textParts.join('\n');
};

const normalizeGeneratedQuestion = (item) => {
  const question = asTrimmedString(item?.question);
  const options = Array.isArray(item?.options)
    ? item.options.map(asTrimmedString)
    : [];
  const correctAnswer = asTrimmedString(item?.correct_answer);
  const distinctOptions = new Set(options.map((option) => option.toLocaleLowerCase())).size === options.length;
  const correctAnswerMatchesExactlyOnce = options.filter((option) => option === correctAnswer).length === 1;

  if (!question || options.length !== 4 || options.some((option) => !option) || !distinctOptions || !correctAnswer || !correctAnswerMatchesExactlyOnce) {
    return null;
  }

  return {
    question,
    options,
    correct_answer: correctAnswer,
  };
};

const questionContentKey = (value) => asTrimmedString(value)
  .toLocaleLowerCase()
  .replace(/\s+/gu, ' ');

const fisherYatesShuffle = (values) => {
  const shuffled = [...values];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
};

const buildBalancedAnswerPositionPlan = (questionCount) => {
  // Vary which labels receive the remainder, including sets smaller than four.
  const positionLabels = fisherYatesShuffle([0, 1, 2, 3]);
  return fisherYatesShuffle(
    Array.from({ length: questionCount }, (_, index) => positionLabels[index % 4])
  );
};

const balanceCorrectAnswerPositions = (questions, positionPlan) => questions.map((question, index) => {
  const correctAnswer = question.correct_answer;
  const distractors = fisherYatesShuffle(question.options.filter((option) => option !== correctAnswer));
  const options = [...distractors];
  options.splice(positionPlan[index] ?? Math.floor(Math.random() * 4), 0, correctAnswer);
  return { ...question, options };
});

const parseGeneratedQuestions = (outputText, expectedCount) => {
  let payload;
  try {
    payload = JSON.parse(outputText);
  } catch {
    throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation returned invalid structured data.');
  }

  const generated = Array.isArray(payload) ? payload : payload?.questions;
  if (!Array.isArray(generated)) {
    throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation did not return a question list.');
  }

  const questions = generated.map(normalizeGeneratedQuestion).filter(Boolean);
  if (questions.length !== expectedCount) {
    throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation did not return the requested number of valid questions.');
  }

  const fingerprints = questions.map((question) => questionContentKey(question.question));
  if (new Set(fingerprints).size !== fingerprints.length) {
    throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation returned duplicate questions.');
  }

  return questions;
};

const buildGenerationInput = ({ lessonText, gradeLevel, difficulty, mathTopic, questionCount, avoidQuestions = [] }) => {
  const lesson = asTrimmedString(lessonText);
  if (!lesson) {
    throw new QuestionGenerationError('QUESTION_AI_EMPTY_LESSON', 'No readable lesson text was found for question generation.');
  }
  if (lesson.length > MAX_LESSON_TEXT_CHARS) {
    throw new QuestionGenerationError('QUESTION_AI_LESSON_TOO_LARGE', 'The readable lesson text exceeds the safe size limit.');
  }

  const normalizedAvoidQuestions = (Array.isArray(avoidQuestions) ? avoidQuestions : [])
    .map((question) => asTrimmedString(question))
    .filter(Boolean);
  const selectedMathTopic = asTrimmedString(mathTopic);

  return [
    {
      role: 'system',
      content: [{
        type: 'input_text',
        text: 'You create age-appropriate mathematics multiple-choice questions. Use only the supplied lesson content for facts, methods, and examples. Check that each correct answer is mathematically correct and can be derived from the supplied content. Do not include explanations, markdown, or extra fields. Every question must have exactly four distinct nonempty options. Every correct_answer must exactly match one options value.',
      }],
    },
    {
      role: 'user',
      content: [{
        type: 'input_text',
        text: [
          `Create exactly ${questionCount} questions.`,
          `Grade: ${asTrimmedString(gradeLevel)}.`,
          `Difficulty: ${asTrimmedString(difficulty)}.`,
          'Use Grade and Difficulty only to calibrate complexity; do not treat them as additional sources of lesson facts.',
          'Prior questions are for de-duplication only and are not evidence or factual sources.',
          'Only the readable lesson content below may support question facts, methods, examples, and answers.',
          ...(selectedMathTopic
            ? [
              `Selected canonical Mathematics topic: ${selectedMathTopic}.`,
              'Generate every question only about this selected topic, using only the supplied lesson material.',
            ]
            : ['This Mathematics section is not linked to a canonical topic. Use only its supplied readable content; do not introduce unrelated topics or assign a canonical topic.']),
          ...(normalizedAvoidQuestions.length > 0
            ? [`Do not repeat or closely restate any of these previously generated questions:\n- ${normalizedAvoidQuestions.join('\n- ')}`]
            : []),
          'Lesson content:',
          lesson,
        ].join('\n'),
      }],
    },
  ];
};

const generateLessonQuestions = async ({
  lessonText,
  title,
  gradeLevel,
  difficulty,
  mathTopic,
  questionCount,
  avoidQuestions = [],
  aiGenerationEnabled = isAiGenerationEnabled(),
  apiKey = process.env.OPENAI_API_KEY,
  fetchImpl = global.fetch,
  timeoutMs = QUESTION_GENERATION_TIMEOUT_MS,
}) => {
  if (!aiGenerationEnabled) {
    throw new QuestionGenerationError(AI_PAUSED_CODE, AI_PAUSED_MESSAGE);
  }
  if (!asTrimmedString(apiKey)) {
    throw new QuestionGenerationError(
      'QUESTION_AI_NOT_CONFIGURED',
      'Question AI is not configured. Set OPENAI_API_KEY on the backend service.'
    );
  }
  if (!Number.isInteger(questionCount) || questionCount < 1) {
    throw new QuestionGenerationError('QUESTION_AI_INVALID_REQUEST', 'Question Count must be a positive whole number.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new QuestionGenerationError('QUESTION_AI_UNAVAILABLE', 'Question AI is unavailable on this backend.');
  }

  const boundedTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : QUESTION_GENERATION_TIMEOUT_MS;
  const input = buildGenerationInput({ lessonText, gradeLevel, difficulty, mathTopic, questionCount, avoidQuestions });
  const controller = new AbortController();
  const requestStartedAt = Date.now();
  const timeoutHandle = setTimeout(() => controller.abort(), boundedTimeoutMs);

  let response;
  let responseBody = null;
  try {
    response = await fetchImpl(OPENAI_RESPONSES_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: resolveOpenAiModel(),
        max_output_tokens: getQuestionGenerationMaxOutputTokens(questionCount),
        input,
        text: {
          format: {
            type: 'json_schema',
            name: 'lesson_questions',
            strict: true,
            schema: buildQuestionSchema(questionCount),
          },
        },
      }),
    });
    try {
      responseBody = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      // The response status below still determines the safe public error.
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new QuestionGenerationError(
        'QUESTION_AI_TIMEOUT',
        'Question generation timed out. Please try again.',
        {
          category: 'timeout',
          timeout_layer: 'provider_request',
          timeout_ms: boundedTimeoutMs,
          elapsed_ms: Math.max(0, Date.now() - requestStartedAt),
        }
      );
    }
    throw new QuestionGenerationError(
      'QUESTION_AI_GENERATION_FAILED',
      'Question AI could not generate questions right now.',
      { category: 'network_error' }
    );
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (!response.ok) {
    throw new QuestionGenerationError(
      'QUESTION_AI_GENERATION_FAILED',
      'Question AI could not generate questions right now.',
      buildProviderDiagnostics(response, responseBody)
    );
  }

  const outputText = extractOutputText(responseBody);
  if (!outputText) {
    throw new QuestionGenerationError(
      'QUESTION_AI_INVALID_RESPONSE',
      'Question generation returned no structured output.',
      buildProviderDiagnostics(response, responseBody, 'invalid_provider_response')
    );
  }
  try {
    const questions = parseGeneratedQuestions(outputText, questionCount);
    return balanceCorrectAnswerPositions(questions, buildBalancedAnswerPositionPlan(questions.length));
  } catch (error) {
    if (error instanceof QuestionGenerationError && !error.providerDiagnostics) {
      error.providerDiagnostics = buildProviderDiagnostics(response, responseBody, 'invalid_provider_response');
    }
    throw error;
  }
};

const generateLessonQuestionsInBatches = async ({
  questionCount,
  batchSize = 5,
  generateBatch = generateLessonQuestions,
  onBatchComplete = null,
  onBatch = null,
  existingQuestions = [],
  maxBatchAttempts = 3,
  ...input
}) => {
  if (!Number.isInteger(questionCount) || questionCount < 1) {
    throw new QuestionGenerationError('QUESTION_AI_INVALID_REQUEST', 'Question Count must be a positive whole number.');
  }
  const boundedBatchSize = Number.isInteger(batchSize) && batchSize > 0
    ? Math.min(batchSize, MAX_GENERATION_BATCH_SIZE)
    : 5;
  const boundedAttempts = Number.isInteger(maxBatchAttempts) && maxBatchAttempts > 0 ? Math.min(maxBatchAttempts, 5) : 3;
  const questions = [];
  const seen = new Set();
  const answerPositionPlan = buildBalancedAnswerPositionPlan(questionCount);
  (Array.isArray(existingQuestions) ? existingQuestions : []).forEach((question) => {
    const normalized = normalizeGeneratedQuestion(question);
    if (normalized) seen.add(questionContentKey(normalized.question));
  });
  for (let offset = 0; offset < questionCount; offset += boundedBatchSize) {
    const count = Math.min(boundedBatchSize, questionCount - offset);
    let batch = null;
    for (let attempt = 0; attempt < boundedAttempts; attempt += 1) {
      const candidate = await generateBatch({
        ...input,
        questionCount: count,
        avoidQuestions: [...seen],
      });
      if (!Array.isArray(candidate) || candidate.length !== count) {
        if (attempt === boundedAttempts - 1) {
          throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation returned an incomplete batch.');
        }
        continue;
      }
      const normalizedBatch = candidate.map(normalizeGeneratedQuestion);
      const fingerprints = normalizedBatch.map((question) => questionContentKey(question?.question));
      const batchHasInvalid = normalizedBatch.some((question) => !question);
      const batchHasDuplicate = fingerprints.some((fingerprint, index) => (
        !fingerprint
        || seen.has(fingerprint)
        || fingerprints.indexOf(fingerprint) !== index
      ));
      if (batchHasInvalid || batchHasDuplicate) {
        if (attempt === boundedAttempts - 1) {
          throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation returned duplicate or invalid questions.');
        }
        continue;
      }
      batch = balanceCorrectAnswerPositions(
        normalizedBatch,
        answerPositionPlan.slice(questions.length, questions.length + count)
      );
      break;
    }
    if (!batch) {
      throw new QuestionGenerationError('QUESTION_AI_INVALID_RESPONSE', 'Question generation returned unusable question data.');
    }
    for (const question of batch) {
      const fingerprint = questionContentKey(question.question);
      seen.add(fingerprint);
      questions.push(question);
    }
    if (typeof onBatchComplete === 'function') {
      await onBatchComplete({ completed: questions.length, total: questionCount });
    }
    if (typeof onBatch === 'function') {
      await onBatch({
        batch,
        batch_index: Math.floor((questions.length - batch.length) / boundedBatchSize),
        completed: questions.length,
        total: questionCount,
      });
    }
  }
  return questions;
};

module.exports = {
  MAX_LESSON_TEXT_CHARS,
  OPENAI_RESPONSES_URL,
  QUESTION_GENERATION_MODEL,
  QUESTION_GENERATION_TIMEOUT_MS,
  MAX_GENERATION_BATCH_SIZE,
  QUESTION_GENERATION_OUTPUT_BASE_TOKENS,
  QUESTION_GENERATION_OUTPUT_TOKENS_PER_QUESTION,
  getQuestionGenerationMaxOutputTokens,
  QuestionGenerationError,
  buildProviderDiagnostics,
  buildGenerationInput,
  generateLessonQuestions,
  generateLessonQuestionsInBatches,
  toQuestionGenerationHttpFailure,
};
