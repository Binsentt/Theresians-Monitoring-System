const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LessonTopicExtractionError,
  allocateLessonQuestionTargets,
  existingQuestionMatchesLessonSection,
  resolveHeadingTopic,
  resolveLessonTopicSections,
} = require('./lessonTopicExtraction');

test('rejects a label that matches multiple canonical Mathematics topics as ambiguous', () => {
  const matchingTopics = [
    { topic_id: 'synthetic_topic_one', display_label: 'Shared Label', aliases: [] },
    { topic_id: 'synthetic_topic_two', display_label: 'Shared Label', aliases: [] },
  ];

  assert.deepEqual(resolveHeadingTopic('Shared Label', matchingTopics, matchingTopics), { kind: 'ambiguous' });
});
test('resolves one explicit canonical topic heading inside the selected Grade/Difficulty scope', () => {
  const result = resolveLessonTopicSections({
    lessonText: 'Grade 1 practice\nTopic: Basic Addition\nAdd two groups of objects.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  });

  assert.deepEqual(result, [{
    topic_id: 'basic_addition',
    math_topic: 'Basic Addition',
    section_text: 'Add two groups of objects.',
  }]);
});

test('recognizes canonical topic names in common document heading forms', () => {
  const fixtures = [
    'Basic Addition\nAdd two groups of objects.',
    '## Basic Addition\nAdd two groups of objects.',
    'Unit 1 — Basic Addition\nAdd two groups of objects.',
    'Mathematics Topic: Basic Addition\nAdd two groups of objects.',
  ];

  for (const lessonText of fixtures) {
    assert.deepEqual(resolveLessonTopicSections({
      lessonText,
      gradeLevel: 'Grade 1',
      difficulty: 'Easy',
    }), [{
      topic_id: 'basic_addition',
      math_topic: 'Basic Addition',
      section_text: 'Add two groups of objects.',
    }]);
  }
});

test('extracts an exact canonical topic from a Grade/Difficulty metadata heading', () => {
  assert.deepEqual(resolveLessonTopicSections({
    lessonText: 'Grade 1 · Easy · Basic Addition · 5 Questions\nAdd groups and find totals.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  }), [{
    topic_id: 'basic_addition',
    math_topic: 'Basic Addition',
    section_text: 'Add groups and find totals.',
  }]);
});

test('rejects a scope-qualified document heading whose topic cannot be validated', () => {
  assert.throws(() => resolveLessonTopicSections({
    lessonText: 'Grade 1 · Easy · Arithmetic Review · 5 Questions\nPractice with counters.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_UNKNOWN');
});

test('rejects a scope-qualified topic when its declared Grade/Difficulty conflicts with the upload selection', () => {
  assert.throws(() => resolveLessonTopicSections({
    lessonText: 'Grade 1 · Normal · Basic Addition · 5 Questions\nAdd groups and find totals.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_SCOPE_MISMATCH');
});

test('splits a multi-topic lesson into canonical sections without combining their evidence', () => {
  const result = resolveLessonTopicSections({
    lessonText: [
      'Topic: Basic Addition',
      'Add groups and find totals.',
      'Topic: Subtraction',
      'Take away objects and compare what remains.',
    ].join('\n'),
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  });

  assert.deepEqual(result.map(({ topic_id, math_topic, section_text }) => ({ topic_id, math_topic, section_text })), [
    { topic_id: 'basic_addition', math_topic: 'Basic Addition', section_text: 'Add groups and find totals.' },
    { topic_id: 'subtraction', math_topic: 'Subtraction', section_text: 'Take away objects and compare what remains.' },
  ]);
});

test('recognizes multiple canonical topics across differently formatted headings', () => {
  const result = resolveLessonTopicSections({
    lessonText: [
      '## Basic Addition',
      'Add groups and find totals.',
      'Lesson 2: Subtraction',
      'Take away objects and compare what remains.',
    ].join('\n'),
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  });

  assert.deepEqual(result.map(({ topic_id, section_text }) => ({ topic_id, section_text })), [
    { topic_id: 'basic_addition', section_text: 'Add groups and find totals.' },
    { topic_id: 'subtraction', section_text: 'Take away objects and compare what remains.' },
  ]);
});

test('does not infer a topic from ordinary lesson text or a manual caller hint', () => {
  for (const lessonText of [
    'This lesson includes addition and subtraction practice.',
    'Basic Addition is discussed while adding groups and finding totals.',
  ]) {
    assert.throws(() => resolveLessonTopicSections({
      lessonText,
      gradeLevel: 'Grade 1',
      difficulty: 'Easy',
    }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_HEADING_REQUIRED');
  }
});

test('rejects a canonical document heading that is outside the selected grade', () => {
  assert.throws(() => resolveLessonTopicSections({
    lessonText: '## Fractions\nCompare the parts of a whole.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_OUT_OF_SCOPE');
});

test('accepts a canonical topic valid for the selected grade when its registry difficulty differs', () => {
  assert.deepEqual(resolveLessonTopicSections({
    lessonText: '## Place Value of Whole Numbers\nRepresent and compare numbers using place-value charts.',
    gradeLevel: 'Grade 4',
    difficulty: 'Easy',
  }), [{
    topic_id: 'place_value_of_whole_numbers',
    math_topic: 'Place Value of Whole Numbers',
    section_text: 'Represent and compare numbers using place-value charts.',
  }]);
});

test('rejects an explicit unknown or out-of-scope topic heading instead of defaulting to another topic', () => {
  assert.throws(() => resolveLessonTopicSections({
    lessonText: 'Topic: Fractions\nCompare the parts of a whole.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_OUT_OF_SCOPE');

  assert.throws(() => resolveLessonTopicSections({
    lessonText: 'Topic: Fractions Practice\nCompare the parts of a whole.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_OUT_OF_SCOPE');
});

test('question allocation covers each identified topic and preserves existing per-question topic assignments', () => {
  const sections = [
    { topic_id: 'basic_addition', math_topic: 'Basic Addition' },
    { topic_id: 'subtraction', math_topic: 'Subtraction' },
  ];
  const plan = allocateLessonQuestionTargets({
    sections,
    questionCount: 5,
    existingQuestions: [
      { topic_id: 'basic_addition', math_topic: 'Basic Addition' },
      { topic_id: 'basic_addition', math_topic: 'Basic Addition' },
    ],
  });

  assert.deepEqual(plan, [
    { topic_id: 'basic_addition', math_topic: 'Basic Addition', target_count: 3, existing_count: 2 },
    { topic_id: 'subtraction', math_topic: 'Subtraction', target_count: 2, existing_count: 0 },
  ]);
});

test('requires enough requested questions to represent every extracted topic', () => {
  assert.throws(() => allocateLessonQuestionTargets({
    sections: [{ topic_id: 'basic_addition' }, { topic_id: 'subtraction' }],
    questionCount: 1,
    existingQuestions: [],
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_QUESTION_COUNT_BELOW_TOPIC_COUNT');
});

test('recognizes a documented whole-number place-value synonym and harmless heading decorations without changing canonical metadata', () => {
  const result = resolveLessonTopicSections({
    lessonText: 'Unit 1 — Whole Number Place Value: Practice\nRepresent and compare whole numbers with a place-value chart.',
    gradeLevel: 'Grade 4',
    difficulty: 'Easy',
  });

  assert.deepEqual(result, [{
    topic_id: 'place_value_of_whole_numbers',
    math_topic: 'Place Value of Whole Numbers',
    section_text: 'Represent and compare whole numbers with a place-value chart.',
  }]);
});

test('keeps separately headed noncanonical Mathematics sections unlinked and distinguishable', () => {
  const result = resolveLessonTopicSections({
    lessonText: [
      'Topic: Number Sense and Operations',
      'Compare and order whole numbers using place value.',
      'Topic: Ratio Tables',
      'Compare two quantities and multiply both terms to make equivalent ratios.',
      'Unit 2: Proportional Graphs',
      'Graph equivalent ratios using ordered pairs on coordinate axes.',
    ].join('\n'),
    gradeLevel: 'Grade 6',
    difficulty: 'Easy',
  });

  assert.deepEqual(result, [
    { topic_id: 'number_sense_and_operations', math_topic: 'Number Sense and Operations', section_text: 'Compare and order whole numbers using place value.' },
    {
      topic_id: null,
      math_topic: 'Ratio Tables',
      section_text: [
        'Topic: Ratio Tables',
        'Compare two quantities and multiply both terms to make equivalent ratios.',
      ].join('\n'),
    },
    {
      topic_id: null,
      math_topic: 'Proportional Graphs',
      section_text: [
        'Unit 2: Proportional Graphs',
        'Graph equivalent ratios using ordered pairs on coordinate axes.',
      ].join('\n'),
    },
  ]);
});

test('allocates resumed questions independently across multiple unlinked Mathematics sections', () => {
  const sections = [
    { topic_id: null, math_topic: 'Ratio Tables' },
    { topic_id: null, math_topic: 'Proportional Graphs' },
  ];

  const plan = allocateLessonQuestionTargets({
    sections,
    questionCount: 5,
    existingQuestions: [
      { topic_id: null, math_topic: 'Ratio Tables' },
      { topic_id: null, math_topic: 'Ratio Tables' },
      { topic_id: null, math_topic: 'Proportional Graphs' },
    ],
  });

  assert.deepEqual(plan, [
    { topic_id: null, math_topic: 'Ratio Tables', target_count: 3, existing_count: 2 },
    { topic_id: null, math_topic: 'Proportional Graphs', target_count: 2, existing_count: 1 },
  ]);
});

test('resumes legacy unlabeled questions only when the lesson has one unlinked section', () => {
  const section = { topic_id: null, math_topic: 'Rounding Off Decimals' };
  const plan = allocateLessonQuestionTargets({
    sections: [section],
    questionCount: 2,
    existingQuestions: [{ topic_id: null, math_topic: null }],
  });

  assert.deepEqual(plan, [{
    topic_id: null,
    math_topic: 'Rounding Off Decimals',
    target_count: 2,
    existing_count: 1,
  }]);
});

test('does not guess which unlinked section owns legacy unlabeled questions when the source has multiple sections', () => {
  assert.throws(() => allocateLessonQuestionTargets({
    sections: [
      { topic_id: null, math_topic: 'Ratio Tables' },
      { topic_id: null, math_topic: 'Proportional Graphs' },
    ],
    questionCount: 5,
    existingQuestions: [{ topic_id: null, math_topic: null }],
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_EXISTING_TOPIC_METADATA_INVALID');
});

test('matches resumed questions with null topic metadata only to an explicitly unlinked lesson section', () => {
  const unlinked = { topic_id: null, math_topic: null };
  const canonical = { topic_id: 'ratios', math_topic: 'Ratios' };

  assert.equal(existingQuestionMatchesLessonSection({ topic_id: null, math_topic: null }, unlinked), true);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: 'ratios', math_topic: 'Ratios' }, canonical), true);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: 'ratios', math_topic: 'Ratios' }, unlinked), false);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: null, math_topic: 'Ratios' }, canonical), false);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: null, math_topic: null }, canonical), false);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: '', math_topic: '' }, unlinked), false);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: null, math_topic: 'Ratio Tables' }, { topic_id: null, math_topic: 'Ratio Tables' }), true);
  assert.equal(existingQuestionMatchesLessonSection({ topic_id: null, math_topic: 'Ratio Tables' }, { topic_id: null, math_topic: 'Proportional Graphs' }), false);
});

test('keeps a Mathematics topic declaration attached when a generic all-caps slide title separates it from question content', () => {
  const result = resolveLessonTopicSections({
    lessonText: [
      'Topic: Rounding Off Decimals &amp; Multi-Step Operations',
      'Slide 50',
      'BOSS QUESTION',
      'Slide 51',
      'Solve the following expression and round off your final answer to the nearest hundredths:',
      '(12.45 × 0.5) + (18.932 ÷ 4)',
    ].join('\n'),
    gradeLevel: 'Grade 4',
    difficulty: 'Easy',
  });

  assert.deepEqual(result, [{
    topic_id: null,
    math_topic: 'Rounding Off Decimals &amp; Multi-Step Operations',
    section_text: [
      'Topic: Rounding Off Decimals &amp; Multi-Step Operations',
      'Slide 50',
      'BOSS QUESTION',
      'Slide 51',
      'Solve the following expression and round off your final answer to the nearest hundredths:',
      '(12.45 × 0.5) + (18.932 ÷ 4)',
    ].join('\n'),
  }]);
});

test('ignores a generic Grade Math Quiz document title before canonical lesson sections', () => {
  const result = resolveLessonTopicSections({
    lessonText: [
      'Grade 4 Math Quiz',
      'Teacher-prepared practice set',
      'Topic: Number Theory',
      'Identify factors and prime numbers.',
    ].join('\n'),
    gradeLevel: 'Grade 4',
    difficulty: 'Easy',
  });

  assert.deepEqual(result, [{
    topic_id: 'number_theory',
    math_topic: 'Number Theory',
    section_text: 'Identify factors and prime numbers.',
  }]);
});

test('continues rejecting unrelated unlinked lesson headings', () => {
  assert.throws(() => resolveLessonTopicSections({
    lessonText: 'Topic: School Assembly\nStudents gather with teachers to sing and share announcements.',
    gradeLevel: 'Grade 4',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_UNKNOWN');
});
