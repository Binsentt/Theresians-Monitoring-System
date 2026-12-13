const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LessonTopicExtractionError,
  allocateLessonQuestionTargets,
  existingQuestionMatchesLessonSection,
  resolveHeadingTopic,
  resolveLessonTopicSections,
} = require('./lessonTopicExtraction');
const { getScope } = require('./curriculumScopeRegistry');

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

test('accepts readable Mathematics prose without headings but does not invent canonical metadata', () => {
  for (const lessonText of [
    'This lesson includes addition and subtraction practice.',
    'Basic Addition is discussed while adding groups and finding totals.',
  ]) {
    const [section] = resolveLessonTopicSections({
      lessonText,
      gradeLevel: 'Grade 1',
      difficulty: 'Easy',
    });
    assert.equal(section.topic_id, null);
    assert.equal(section.math_topic, null);
    assert.equal(section.section_text, lessonText);
  }
});

test('accepts clearly mathematical unlinked lesson material across all Grade 1–6 difficulty scopes', () => {
  for (let grade = 1; grade <= 6; grade += 1) {
    for (const difficulty of ['Easy', 'Normal', 'Hard']) {
      const gradeLevel = `Grade ${grade}`;
      assert.ok(getScope(gradeLevel, difficulty), `${gradeLevel}/${difficulty} must be a supported question scope`);
      const [section] = resolveLessonTopicSections({
        lessonText: [
          'Topic: Number Relationships',
          'Four groups of three make twelve. Twelve objects can be shared equally among four groups.',
        ].join('\n'),
        gradeLevel,
        difficulty,
      });
      assert.equal(section.topic_id, null, `${gradeLevel}/${difficulty} must not invent canonical metadata`);
      assert.equal(section.math_topic, 'Number Relationships');
      assert.match(section.section_text, /shared equally among four groups/i);
    }
  }
});

test("preserves lettered section headings alongside numbered and unnumbered unfamiliar topics", () => {
  const lessonText = [
    "A. Crystal-Garden Fractions",
    "One whole is split into four equal pieces, so each piece is 1/4.",
    "B. Balloon-Path Ratios",
    "A path is 2 m long and 5 m wide, giving a length-to-width ratio of 2:5.",
    "1) Grid Transformations",
    "On a coordinate grid, point (2, 3) moves four units right to (6, 3).",
    "2. Pattern Machines",
    "Multiply 3 by 4 and add 2: 3 x 4 + 2 = 14.",
    "3) Tessellation",
    "A regular hexagon has six equal sides and six equal angles.",
    "4. Symmetry",
    "A square has four lines of symmetry and equal opposite angles.",
    "Symmetry on Tiled Windows",
    "A square has four equal sides and four lines of symmetry.",
  ].join("\n");

  const sections = resolveLessonTopicSections({ lessonText, gradeLevel: "Grade 6", difficulty: "Easy" });
  assert.deepEqual(sections.map(({ math_topic, topic_id }) => ({ math_topic, topic_id })), [
    { math_topic: "Crystal-Garden Fractions", topic_id: null },
    { math_topic: "Balloon-Path Ratios", topic_id: null },
    { math_topic: "Grid Transformations", topic_id: null },
    { math_topic: "Pattern Machines", topic_id: null },
    { math_topic: "Tessellation", topic_id: null },
    { math_topic: "Symmetry", topic_id: null },
    { math_topic: "Symmetry on Tiled Windows", topic_id: null },
  ]);
  assert.match(sections[0].section_text, /1\/4/);
  assert.match(sections[3].section_text, /3 x 4 \+ 2 = 14/);
  for (const questionCount of [20, 30]) {
    const allocations = allocateLessonQuestionTargets({ sections, questionCount });
    assert.equal(allocations.reduce((sum, section) => sum + section.target_count, 0), questionCount);
    assert.ok(allocations.every((section) => section.target_count >= 1), 'every detected section must receive questions');
  }
});

test("keeps contextual answer choices inside mixed lettered lesson sections", () => {
  const lessonText = [
    "A. Unfamiliar Folded-Grid Models",
    "A square grid has four equal rows and four equal columns; its area is 4 x 4 = 16 square units.",
    "Question 1 of 1",
    "1) Calculate the area of the full square grid.",
    "A) 4 square units",
    "(B) 8 square units",
    "C. 12 square units",
    "D) 16 square units",
    "Answer: D. 16 square units",
    "B. Unfamiliar Tiling Ratios",
    "For every 3 blue tiles, a pattern uses 2 yellow tiles, giving a blue-to-yellow ratio of 3:2.",
  ].join("\n");

  const sections = resolveLessonTopicSections({ lessonText, gradeLevel: "Grade 5", difficulty: "Easy" });
  assert.deepEqual(sections.map(({ math_topic, topic_id }) => ({ math_topic, topic_id })), [
    { math_topic: "Unfamiliar Folded-Grid Models", topic_id: null },
    { math_topic: "Unfamiliar Tiling Ratios", topic_id: null },
  ]);
  assert.match(sections[0].section_text, /A\) 4 square units/);
  assert.match(sections[0].section_text, /D\) 16 square units/);
  assert.match(sections[1].section_text, /ratio of 3:2/);
});

test('keeps Grade 2 quiz question and answer content together instead of treating counters as topic headings', () => {
  const lessonText = [
    'Grade 2 Math Quiz',
    'EASY',
    'Shapes, Ordinal Numbers, and Basic Addition and Subtraction',
    '15 questions',
    'MEDIUM',
    'Multiplication and Division',
    '15 questions',
    'Slide 2',
    'LEVEL 1',
    'EASY',
    'Shapes, Ordinal Numbers, and Basic Addition and Subtraction',
    'What shape has 4 equal sides?',
    'Question 1 of 15',
    'A. Rectangle',
    'B. Square',
    'Answer: B. Square',
    'Question 2 of 15',
    'Four plus three equals seven.',
  ].join('\n');

  const [section] = resolveLessonTopicSections({
    lessonText,
    gradeLevel: 'Grade 2',
    difficulty: 'Easy',
  });

  assert.equal(section.topic_id, null);
  assert.equal(section.math_topic, 'Shapes, Ordinal Numbers, and Basic Addition and Subtraction');
  assert.match(section.section_text, /What shape has 4 equal sides\?/);
  assert.match(section.section_text, /Question 1 of 15/);
  assert.match(section.section_text, /Answer: B\. Square/);
  assert.match(section.section_text, /Four plus three equals seven\./);
});

test('ignores a difficulty-summary slide and retains the Grade 3 lesson section for every selected difficulty', () => {
  const lessonText = [
    'Grade 3 Math Quiz',
    'Easy • Medium • Hard • Boss Question',
    'Slide 2',
    'EASY ROUND',
    'Lesson: Addition of Money and Whole Numbers',
    'Two amounts can be added to find the total money.',
    'EASY | Question 1 of 15',
    'A learner has 598 pesos and receives 523 pesos more. How much money is there now?',
    'Answer: 1,121 pesos',
  ].join('\n');

  for (const difficulty of ['Easy', 'Normal', 'Hard']) {
    const [section] = resolveLessonTopicSections({
      lessonText,
      gradeLevel: 'Grade 3',
      difficulty,
    });
    assert.equal(section.topic_id, null);
    assert.match(section.section_text, /Two amounts can be added/);
    assert.match(section.section_text, /Question 1 of 15/);
    assert.match(section.section_text, /Answer: 1,121 pesos/);
  }
});

test('preserves globally recognized topic metadata across selected grade levels', () => {
  const [section] = resolveLessonTopicSections({
    lessonText: '## Fractions\nCompare the parts of a whole.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  });
  assert.equal(section.topic_id, 'fractions');
  assert.equal(section.math_topic, 'Fractions');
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

test('keeps valid Mathematics content with an unknown heading unlinked instead of rejecting or inventing metadata', () => {
  for (const heading of ['Topic: Fractions Practice', 'Topic: Sharing Garden Rows']) {
    const [section] = resolveLessonTopicSections({
      lessonText: `${heading}\nThere are six seedlings in each row. Share the seedlings equally between three garden beds.`,
      gradeLevel: 'Grade 1',
      difficulty: 'Easy',
    });
    if (heading === 'Topic: Fractions Practice') {
      assert.equal(section.topic_id, 'fractions');
      assert.equal(section.math_topic, 'Fractions');
    } else {
      assert.equal(section.topic_id, null);
      assert.equal(section.math_topic, 'Sharing Garden Rows');
    }
  }
});

test('ignores empty title and acknowledgement sections beside valid lesson content', () => {
  const sections = resolveLessonTopicSections({
    lessonText: [
      'Title',
      'Welcome to our class.',
      'Topic: Basic Addition',
      'Combine groups and find the total number of counters.',
      'Acknowledgments',
      'Thank you to the families and teachers.',
    ].join('\n'),
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  });

  assert.equal(sections.length, 1);
  assert.equal(sections[0].topic_id, 'basic_addition');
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

test('accepts readable noncanonical Mathematics lessons for every supported grade', () => {
  const lessons = [
    { gradeLevel: 'Grade 1', body: 'There are four cups in each row, with three rows on the table. Draw one more cup in every row and say how many cups there are now.' },
    { gradeLevel: 'Grade 2', body: 'Make four rows with five counters in every row. Draw the complete arrangement and explain what changes when another counter is placed in each row.' },
    { gradeLevel: 'Grade 3', body: 'A ribbon is shared among six pupils. Each pupil receives the same amount. Show one way the ribbon can be split so nobody receives more than another pupil.' },
    { gradeLevel: 'Grade 4', body: 'A garden has four rows with six plants in every row. Place two more plants in each row and describe the new arrangement.' },
    { gradeLevel: 'Grade 5', body: 'A recipe uses three cups for one batch. Prepare two batches and a half batch, then explain how the ingredient amounts change.' },
    { gradeLevel: 'Grade 6', body: 'A map uses one centimeter for each kilometer. A trail spans seven centimeters. Explain how far the trail goes in the real landscape.' },
  ];

  for (const { gradeLevel, body } of lessons) {
    const sections = resolveLessonTopicSections({
      lessonText: `Topic: Teacher's Lesson Heading\n${body}`,
      gradeLevel,
      difficulty: 'Easy',
    });
    const [section] = sections;
    assert.equal(section.topic_id, null, `${gradeLevel} must remain unlinked when its label is noncanonical`);
    assert.equal(section.math_topic, "Teacher's Lesson Heading");
    assert.match(section.section_text, new RegExp(body.split(' ')[0], 'i'));
    assert.deepEqual(allocateLessonQuestionTargets({ sections, questionCount: 2 }), [{
      topic_id: null,
      math_topic: "Teacher's Lesson Heading",
      target_count: 2,
      existing_count: 0,
    }], `${gradeLevel} must pass into the balanced generation plan`);
  }
});

test('accepts sufficient Mathematics prose without requiring a particular heading structure', () => {
  const [section] = resolveLessonTopicSections({
    lessonText: 'Garden Rows\nThere are four cups in each row, with three rows on the table. Draw one more cup in every row and say how many cups there are now.',
    gradeLevel: 'Grade 2',
    difficulty: 'Medium',
  });

  assert.equal(section.topic_id, null);
  assert.equal(section.math_topic, 'Garden Rows');
  assert.match(section.section_text, /four cups in each row/i);
});

test('keeps canonical metadata for a known topic even when the selected grade differs from its registry scope', () => {
  const [section] = resolveLessonTopicSections({
    lessonText: 'Topic: Fractions\nA learner splits one whole shape into four equal parts and shades one part.',
    gradeLevel: 'Grade 1',
    difficulty: 'Easy',
  });

  assert.ok(section.topic_id);
  assert.equal(section.math_topic, 'Fractions');
});

test('still rejects readable but unrelated material instead of accepting every unlinked upload', () => {
  assert.throws(() => resolveLessonTopicSections({
    lessonText: 'Topic: Museum Visit\nA family visits the museum and enjoys colorful paintings, music, and stories about local artists.',
    gradeLevel: 'Grade 4',
    difficulty: 'Easy',
  }), (error) => error instanceof LessonTopicExtractionError && error.code === 'LESSON_TOPIC_UNKNOWN');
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
