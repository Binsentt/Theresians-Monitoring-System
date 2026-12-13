const {
  getPublicRegistrySnapshot,
  normalizeGradeLevel,
  normalizeDifficulty,
} = require('./curriculumScopeRegistry');

class LessonTopicExtractionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LessonTopicExtractionError';
    this.code = code;
  }
}

const CURRICULUM_REGISTRY = getPublicRegistrySnapshot();
const ALL_TOPICS = CURRICULUM_REGISTRY.topics;
const normalizeLabel = (value) => String(value || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');
const normalizeTopicMetadata = (value) => {
  if (value === null || value === undefined) return null;
  return String(value).trim();
};
const existingQuestionMatchesLessonSection = (question, section, { allowLegacyUnlinked = false } = {}) => {
  if (!question || !section
    || normalizeTopicMetadata(question.topic_id) !== normalizeTopicMetadata(section.topic_id)) return false;
  const questionTopic = normalizeTopicMetadata(question.math_topic);
  const sectionTopic = normalizeTopicMetadata(section.math_topic);
  return questionTopic === sectionTopic
    || (allowLegacyUnlinked
      && normalizeTopicMetadata(section.topic_id) === null
      && questionTopic === null
      && Boolean(sectionTopic));
};

const LESSON_TOPIC_SYNONYMS = new Map([
  ['place_value_of_whole_numbers', ['whole number place value']],
]);
const getTopicHeadingLabels = (topic) => [
  topic.display_label,
  ...(topic.aliases || []),
  ...(LESSON_TOPIC_SYNONYMS.get(topic.topic_id) || []),
];
const normalizeTopicHeadingLabel = (value) => normalizeLabel(value)
  .replace(/\s+(?:practice|review|lesson|topic|worksheet|examples?|exercises?)$/u, '')
  .replace(/[\s:.,;!?·–—-]+$/u, '')
  .trim();
const hasMathematicalHeadingCue = (value) => /\b(?:mathematics|mathematical|math|addition|sum|subtraction|difference|multiplication|product|division|quotient|fraction|numerator|denominator|decimal|percentage|percent|ratio|proportion|digit|place value|factor|multiple|prime|integer|equation|expression|variable|coordinate|graph|geometry|polygon|area|perimeter|volume|angle|probability|rounding|operations?|whole numbers?)\b/iu.test(String(value || ''));
const isTitleCaseHeading = (line) => {
  const value = String(line || '').trim().replace(/^#{1,6}\s*/, '');
  if (!value || value.length > 90 || /[.!;]$/u.test(value)) return false;
  const words = value.match(/[A-Za-z]+(?:['-][A-Za-z]+)*/g) || [];
  if (words.length < 2 || words.length > 8) return false;
  const lowerCaseConnectors = new Set(['a', 'an', 'and', 'as', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);
  return words.some((word) => /^[A-Z][a-z]*(?:[-'][A-Z]?[a-z]+)*$/u.test(word))
    && words.every((word) => lowerCaseConnectors.has(word.toLocaleLowerCase())
      || /^[A-Z][a-z]*(?:[-'][A-Z]?[a-z]+)*$/u.test(word));
};
const isAllCapsMathematicsHeading = (line) => {
  const words = String(line || '').trim().replace(/^#{1,6}\s*/, '').match(/[A-Za-z]+(?:['-][A-Za-z]+)*/g) || [];
  if (words.length < 2 || words.length > 8 || !words.every((word) => word === word.toLocaleUpperCase())) return false;
  return hasMathematicalHeadingCue(line);
};
const isGenericLessonDocumentTitle = (line) => {
  const normalized = String(line || '').trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^grade\s*[1-6]\s+/i, '')
    .replace(/[\s:.,;!?·–—-]+$/u, '')
    .trim();
  return /^(?:(?:math|mathematics)\s+)?(?:quiz|test|assessment|worksheet|practice|review)(?:\s+(?:set|\d+))?$/iu.test(normalized);
};
const isDifficultyRoundHeading = (line) => /^(?:easy|normal|medium|hard|difficult|boss)(?:\s+(?:round|question))?$/iu.test(String(line || '').trim());
const isDifficultySummaryHeading = (line) => {
  const labels = String(line || '').trim().split(/\s*[•|]\s*/u).map((label) => label.trim().toLocaleLowerCase());
  const supportedLabels = new Set(['easy', 'normal', 'medium', 'hard', 'difficult', 'boss', 'boss question']);
  return labels.length >= 3 && labels.every((label) => supportedLabels.has(label));
};
const isQuestionCounterHeading = (line) => /^(?:(?:easy|normal|medium|hard|difficult)\s*[|:•–—-]\s*)?question\s+\d+\s+of\s+\d+$/iu.test(String(line || '').trim());
const isAnswerKeyHeading = (line) => /^(?:correct\s+)?answer\s*:/iu.test(String(line || '').trim());
const getQuestionAnswerChoiceLabel = (line) => {
  const match = String(line || '').trim().match(/^(?:\(([A-D])\)|([A-D])[.)])\s+\S/iu);
  return String(match?.[1] || match?.[2] || '').toLocaleUpperCase() || null;
};
const isQuestionPromptLine = (line) => {
  const value = String(line || '').trim();
  if (!value) return false;
  if (/\?\s*$/u.test(value)) return true;
  const prompt = value.replace(/^(?:(?:question|problem|exercise|q)\s*#?\s*\d+|\d+)[.)]?\s*[:.)-]?\s*/iu, '').trim();
  if (/^(?:(?:question|problem|exercise)\s*(?:#?\d+)?(?:\s+of\s+\d+)?\s*[:.)-]?\s*)?(?:what|which|who|where|when|why|how|solve|find|evaluate|calculate|compute|determine|select|choose|identify|count|convert|compare|round|complete|write|express|estimate|measure|draw|order|arrange|simplify|factor|expand)\b/iu.test(prompt)) return true;
  return /(?:=|\bequals?\b)\s*(?:_{2,}|blank|\?)?\s*$/iu.test(prompt);
};
const isEnumeratedLessonHeading = (line) => {
  const value = String(line || '').trim();
  return /^(?:\([A-D]\)|[A-D][.)]|\d+[.)])\s+\S/iu.test(value) && !isQuestionPromptLine(value);
};
const isLessonHeadingBoundary = (line) => {
  const value = String(line || '').trim();
  return /^#{1,6}\s*\S/u.test(value)
    || /^(?:mathematics\s+)?(?:topic(?:\s+name)?|unit|chapter|lesson|section)\b/iu.test(value)
    || isEnumeratedLessonHeading(value)
    || isTitleCaseHeading(value)
    || isAllCapsMathematicsHeading(value);
};
const getQuestionAnswerChoiceLineIndexes = (lines) => {
  const result = new Set();
  for (let start = 0; start < lines.length; start += 1) {
    if (getQuestionAnswerChoiceLabel(lines[start]) !== 'A') continue;
    const sequence = [];
    let expected = 0;
    let cursor = start;
    while (cursor < lines.length) {
      if (!String(lines[cursor] || '').trim()) {
        cursor += 1;
        continue;
      }
      const label = getQuestionAnswerChoiceLabel(lines[cursor]);
      if (!label || 'ABCD'.indexOf(label) !== expected) break;
      sequence.push(cursor);
      expected += 1;
      cursor += 1;
    }
    if (sequence.length < 2) continue;

    let inspected = 0;
    let hasPromptContext = false;
    for (let context = start - 1; context >= 0 && inspected < 4; context -= 1) {
      const line = String(lines[context] || '').trim();
      if (!line || isQuestionCounterHeading(line) || isDifficultyRoundHeading(line) || isDifficultySummaryHeading(line)
        || /^(?:slide|level)\s+\d+$/iu.test(line)) continue;
      if (getQuestionAnswerChoiceLabel(line) || isAnswerKeyHeading(line)) break;
      if (isQuestionPromptLine(line)) {
        hasPromptContext = true;
        break;
      }
      if (isLessonHeadingBoundary(line)) break;
      inspected += 1;
    }
    if (hasPromptContext) sequence.forEach((lineIndex) => result.add(lineIndex));
  }
  return result;
};
const isQuestionCountInventory = (value) => {
  const lines = String(value || '').trim().split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const isCountLine = (line) => /^\d+\s+(?:questions?|items?)$/iu.test(line);
  const isSlideOrLevelLabel = (line) => /^(?:slide|level)\s+\d+$/iu.test(line);
  return lines.length > 0
    && lines.some(isCountLine)
    && lines.every((line) => isCountLine(line) || isDifficultyRoundHeading(line) || isSlideOrLevelLabel(line));
};
const isClearlyMathematicalContent = (value) => {
  const text = String(value || '');
  const directMathematicsEvidence = [
    /\b(?:mathematics|mathematical|math)\b/iu,
    /\b(?:addition|add(?:ed|ing)?|sum|plus|subtraction|subtract(?:ed|ing)?|difference|minus|multiplication|multiply|product|division|divide|quotient)\b/iu,
    /\b(?:fraction|fractions|numerator|denominator|decimal|decimals|percentage|percent|ratio|ratios|proportion|proportional)\b/iu,
    /\b(?:number|numeral|digit|place value|factor|multiple|prime|integer|odd|even)\b/iu,
    /\b(?:area|perimeter|volume|angle|polygon|geometry|shape|shapes|side|sides|corner|corners|vertex|vertices|measurement|measure|length|width|height|distance|mass|weight|capacity|unit)\b/iu,
    /\b(?:equation|expression|variable|pattern|sequence|coordinate|graph|data|mean|median|mode|probability)\b/iu,
    /\b(?:time|money|coin|coins|calendar|clock|tenths|hundredths|thousandths|array|row|rows|column|columns|group|groups|equal parts|half|halves|quarter|quarters)\b/iu,
    /\b\d+\s*:\s*\d+\b/u,
    /\b\d+\s*[+−×÷=<>]\s*\d+\b/u,
  ];
  if (directMathematicsEvidence.some((pattern) => pattern.test(text))) return true;

  // Many early-grade lessons explain quantities in ordinary prose rather than
  // using a formal topic word or equation. Require both number language and a
  // mathematical relationship cue so unrelated narrative text is not accepted.
  const numberEvidence = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|\d+(?:\.\d+)?)\b/iu.test(text);
  const relationshipEvidence = /\b(?:each|every|same|equal|equally|more|fewer|less|total|altogether|remain(?:s|ing)?|share|shared|split|group(?:s|ed|ing)?|row(?:s)?|column(?:s)?|compare|compared|between|per|increase|decrease|left over)\b/iu.test(text);
  return numberEvidence && relationshipEvidence;
};

const getTopicsForGrade = (gradeLevel) => {
  const grade = normalizeGradeLevel(gradeLevel);
  if (!grade) return [];

  const gradeTopicIds = new Set(CURRICULUM_REGISTRY.scopes
    .filter((scope) => scope.grade_level === grade)
    .flatMap((scope) => scope.topic_ids));
  return ALL_TOPICS.filter((topic) => gradeTopicIds.has(topic.topic_id));
};

const parseTopicHeading = (line) => {
  const normalizedLine = String(line || '').trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^(?:\([A-D]\)|(?:\d+|[A-D])[.)])\s+/iu, '')
    .trim();
  const explicit = normalizedLine.match(/^(?:mathematics\s+)?topic(?:\s+name)?\s*(?::|[-–—])\s*(.*?)\s*$/i);
  if (explicit) return { label: explicit[1], explicit: true };
  if (/^(?:mathematics\s+)?topic(?:\s+name)?\s*:/i.test(normalizedLine)) {
    return { label: '', explicit: true };
  }

  const prefixed = normalizedLine.match(/^(?:unit|chapter|lesson|section)\s+(?:\d+|[ivxlcdm]+)(?:\s*[:.)–—-]\s*|\s+)(.+?)\s*$/i)
    || normalizedLine.match(/^mathematics\s*[–—-]\s*(.+?)\s*$/i);
  if (prefixed) return { label: prefixed[1], explicit: false };
  return { label: normalizedLine, explicit: false };
};
const resolveHeadingTopic = (label, topics, allTopics) => {
  const normalized = normalizeTopicHeadingLabel(label);
  if (!normalized) return { kind: 'unknown' };
  const match = topics.filter((topic) => getTopicHeadingLabels(topic)
    .some((candidate) => normalizeTopicHeadingLabel(candidate) === normalized));
  if (match.length === 1) return { kind: 'valid', topic: match[0] };
  if (match.length > 1) return { kind: 'ambiguous' };
  const elsewhere = allTopics.some((topic) => getTopicHeadingLabels(topic)
    .some((candidate) => normalizeTopicHeadingLabel(candidate) === normalized));
  return { kind: elsewhere ? 'out_of_scope' : 'unknown' };
};

const resolveScopeQualifiedTopicLabel = (line) => {
  const normalizedLine = normalizeLabel(String(line || '').trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^(?:\([A-D]\)|(?:\d+|[A-D])[.)])\s+/iu, ''));
  if (!/\bgrade\s*[1-6]\b/i.test(normalizedLine)
    || !/\b(?:easy|normal|medium|difficult|hard)\b/i.test(normalizedLine)) return null;

  const matches = [];
  for (const topic of ALL_TOPICS) {
    for (const label of getTopicHeadingLabels(topic)) {
      const normalizedLabel = normalizeTopicHeadingLabel(label);
      if (!normalizedLine.includes(normalizedLabel)) continue;
      const remainder = normalizedLine.replace(normalizedLabel, ' ')
        .replace(/\bgrade\s*[1-6]\b/gi, ' ')
        .replace(/\b(?:easy|normal|medium|difficult|hard)\b/gi, ' ')
        .replace(/\b\d+\s*(?:questions?|items?)\b/gi, ' ')
        .replace(/\b(?:mathematics|math|lesson|topic|set|unit|chapter|section|question|questions|item|items)\b/gi, ' ')
        .replace(/\b\d+\b/g, ' ')
        .replace(/[\s\p{P}\p{S}]+/gu, '');
      if (!remainder) matches.push(label);
    }
  }
  const uniqueLabels = [...new Set(matches.map(normalizeTopicHeadingLabel))];
  if (uniqueLabels.length === 1) return matches.find((label) => normalizeTopicHeadingLabel(label) === uniqueLabels[0]);

  // Keep an ordinary title from a scope-qualified worksheet even when it is
  // not in the canonical registry. Scope metadata is parsed separately and
  // does not turn an unknown but readable lesson into an invalid topic.
  const unlinkedLabel = normalizedLine
    .replace(/\bgrade\s*[1-6]\b/gi, ' ')
    .replace(/\b(?:easy|normal|medium|difficult|hard)\b/gi, ' ')
    .replace(/\b\d+\s*(?:questions?|items?)\b/gi, ' ')
    .replace(/\b(?:mathematics|math|lesson|topic|set|unit|chapter|section|question|questions|item|items)\b/gi, ' ')
    .replace(/\b\d+\b/g, ' ')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
  return unlinkedLabel || null;
};

const looksLikeScopeQualifiedTopicHeading = (line) => {
  const value = String(line || '').trim();
  return /\bgrade\s*[1-6]\b/i.test(value)
    && /\b(?:easy|normal|medium|difficult|hard)\b/i.test(value)
    && /\b\d+\s*(?:questions?|items?)\b/i.test(value)
    && /[·•|–—:-]/.test(value);
};

const resolveCanonicalTopicHeading = (line, gradeLevel, difficulty) => {
  const rawLine = String(line || '').trim();
  if (isDifficultyRoundHeading(rawLine)
    || isDifficultySummaryHeading(rawLine)
    || isQuestionCounterHeading(rawLine)
    || isAnswerKeyHeading(rawLine)) return null;

  const parsed = parseTopicHeading(line);
  const qualifiedLabel = resolveScopeQualifiedTopicLabel(line);
  const label = qualifiedLabel || parsed.label;
  const normalized = normalizeTopicHeadingLabel(label);
  const knownCanonicalLabel = normalized && ALL_TOPICS.some((topic) => getTopicHeadingLabels(topic)
    .some((candidate) => normalizeTopicHeadingLabel(candidate) === normalized));
  if (!parsed.explicit && isGenericLessonDocumentTitle(rawLine)) return null;
  const hasSequencePrefix = /^(?:unit|chapter|lesson|section)\s+(?:\d+|[ivxlcdm]+)/i.test(rawLine);
  const hasMathematicsPrefix = /^mathematics\s*[–—-]/i.test(rawLine);
  const hasEnumerationPrefix = isEnumeratedLessonHeading(rawLine);
  const hasScopeQualifiedHeading = looksLikeScopeQualifiedTopicHeading(line);
  const hasMarkdownHeading = /^#{1,6}\s*\S/u.test(rawLine);
  const hasHeadingSyntax = hasSequencePrefix || hasMathematicsPrefix || hasScopeQualifiedHeading || hasMarkdownHeading || hasEnumerationPrefix
    || isTitleCaseHeading(line) || isAllCapsMathematicsHeading(line);
  if (!parsed.explicit && !knownCanonicalLabel && !hasHeadingSyntax) return null;

  if (hasScopeQualifiedHeading) {
    const declaredGrade = rawLine.match(/\bgrade\s*([1-6])\b/i)?.[1];
    const declaredDifficulty = rawLine.match(/\b(easy|normal|medium|difficult|hard)\b/i)?.[1];
    if ((declaredGrade && normalizeGradeLevel(gradeLevel) !== `Grade ${declaredGrade}`)
      || (declaredDifficulty && normalizeDifficulty(difficulty) !== normalizeDifficulty(declaredDifficulty))) {
      return { is_heading: true, kind: 'scope_mismatch', label };
    }
  }

  // Difficulty guides question complexity; a canonical topic remains eligible
  // when the curriculum registry lists it under another difficulty for this grade.
  // Grade selects the audience and prompt complexity; the curriculum registry
  // is optional metadata and must not reject otherwise valid lesson content.
  const resolved = resolveHeadingTopic(label, ALL_TOPICS, ALL_TOPICS);
  return { is_heading: true, ...resolved, label };
};

const resolveLessonTopicSections = ({ lessonText, gradeLevel, difficulty } = {}) => {
  const grade = normalizeGradeLevel(gradeLevel);
  const level = normalizeDifficulty(difficulty);
  if (!grade || !level) {
    throw new LessonTopicExtractionError('LESSON_TOPIC_SCOPE_INVALID', 'Select a supported Grade and Difficulty before generating questions.');
  }

  const text = String(lessonText || '').replace(/\r\n?/g, '\n');
  if (!text.trim()) {
    throw new LessonTopicExtractionError('LESSON_TOPIC_HEADING_REQUIRED', 'The lesson document needs a clear Mathematics heading and readable content before questions can be generated.');
  }

  const rawSections = [];
  let active = null;

  const lines = text.split('\n');
  const answerChoiceLines = getQuestionAnswerChoiceLineIndexes(lines);

  for (const [lineIndex, line] of lines.entries()) {
    const heading = answerChoiceLines.has(lineIndex) ? null : resolveCanonicalTopicHeading(line, gradeLevel, level);
    if (heading) {
      if (active) rawSections.push(active);
      if (heading.kind === 'unknown') {
        active = {
          topic: null,
          heading: String(line || '').trim(),
          headingLabel: String(heading.label || '').trim(),
          lines: [],
        };
        continue;
      }
      if (heading.kind !== 'valid') {
        const code = heading.kind === 'out_of_scope'
          ? 'LESSON_TOPIC_OUT_OF_SCOPE'
          : heading.kind === 'scope_mismatch'
            ? 'LESSON_TOPIC_SCOPE_MISMATCH'
          : heading.kind === 'ambiguous'
            ? 'LESSON_TOPIC_HEADING_AMBIGUOUS'
            : 'LESSON_TOPIC_UNKNOWN';
        throw new LessonTopicExtractionError(code, heading.kind === 'out_of_scope'
          ? 'A topic in the lesson is not eligible for the selected Grade.'
          : heading.kind === 'scope_mismatch'
            ? 'The document Grade/Difficulty heading does not match the selected Grade and Difficulty.'
          : 'A topic heading in the lesson does not match one canonical Mathematics topic. Correct the heading or keep valid mathematical content unlinked before generating questions.');
      }
      active = { topic: heading.topic, heading: null, lines: [] };
      continue;
    }
    if (active && String(line || '').trim()) active.lines.push(String(line).trim());
  }
  if (active) rawSections.push(active);
  if (rawSections.length === 0) {
    if (!isClearlyMathematicalContent(text)) {
      throw new LessonTopicExtractionError('LESSON_TOPIC_HEADING_REQUIRED', 'The uploaded lesson does not contain enough readable Mathematics content to generate grounded questions. Add or select a lesson with clear mathematical explanations, examples, or problems.');
    }
    return [{ topic_id: null, math_topic: null, section_text: text.trim() }];
  }

  const grouped = new Map();
  rawSections.forEach(({ topic, heading, headingLabel, lines }) => {
    const sectionText = lines.join('\n').trim();
    if (!topic) {
      const normalizedHeading = normalizeLabel(headingLabel || heading);
      const isNonInstructionalHeading = /^(?:title|title page|cover|cover page|acknowledg(?:e)?ments?|references?|credits?|contents?)$/u.test(normalizedHeading);
      if (!sectionText && !topic) return;
      if (isNonInstructionalHeading || isQuestionCountInventory(sectionText)) return;
      if (!sectionText || !isClearlyMathematicalContent(sectionText)) {
        throw new LessonTopicExtractionError('LESSON_TOPIC_UNKNOWN', 'The unlinked lesson section does not contain enough readable Mathematics evidence. Correct the heading or add clear mathematical lesson content.');
      }
      const unlinkedLabel = String(headingLabel || '').trim();
      if (!unlinkedLabel) {
        throw new LessonTopicExtractionError('LESSON_TOPIC_UNKNOWN', 'Each unlinked Mathematics section needs a readable heading so its questions can remain distinguishable without a canonical topic link.');
      }
      const groupKey = `unlinked:${normalizeLabel(unlinkedLabel)}`;
      const unlinkedText = [heading, sectionText].filter(Boolean).join('\n');
      const prior = grouped.get(groupKey);
      grouped.set(groupKey, {
        topic_id: null,
        math_topic: unlinkedLabel,
        section_text: prior ? `${prior.section_text}\n\n${unlinkedText}` : unlinkedText,
      });
      return;
    }
    if (!sectionText) return;
    const groupKey = `topic:${topic.topic_id}`;
    const prior = grouped.get(groupKey);
    grouped.set(groupKey, {
      topic_id: topic.topic_id,
      math_topic: topic.display_label,
      section_text: prior ? `${prior.section_text}\n\n${sectionText}` : sectionText,
    });
  });

  if (grouped.size === 0) {
    throw new LessonTopicExtractionError('LESSON_TOPIC_HEADING_REQUIRED', 'The uploaded lesson does not contain enough readable Mathematics content to generate grounded questions. Add or select a lesson with clear mathematical explanations, examples, or problems.');
  }

  return [...grouped.values()];
};

const allocateLessonQuestionTargets = ({ sections, questionCount, existingQuestions = [] } = {}) => {
  const selectedSections = Array.isArray(sections) ? sections : [];
  const total = Number(questionCount);
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new LessonTopicExtractionError('LESSON_QUESTION_COUNT_INVALID', 'Question Count must be a positive whole number.');
  }
  if (!selectedSections.length) {
    throw new LessonTopicExtractionError('LESSON_TOPIC_HEADING_REQUIRED', 'A canonical topic heading is required before generating questions.');
  }
  if (total < selectedSections.length) {
    throw new LessonTopicExtractionError('LESSON_QUESTION_COUNT_BELOW_TOPIC_COUNT', `Question Count must be at least ${selectedSections.length} so every verified lesson topic is represented.`);
  }

  const savedQuestions = Array.isArray(existingQuestions) ? existingQuestions : [];
  const allowLegacyUnlinked = selectedSections.length === 1
    && normalizeTopicMetadata(selectedSections[0].topic_id) === null;
  const unassignedExistingQuestion = savedQuestions.find((question) => !selectedSections.some((section) => (
    existingQuestionMatchesLessonSection(question, section, { allowLegacyUnlinked })
  )));
  if (unassignedExistingQuestion) {
    throw new LessonTopicExtractionError('LESSON_EXISTING_TOPIC_METADATA_INVALID', 'Saved questions cannot be assigned unambiguously to the detected lesson sections. Existing questions were preserved.');
  }
  const existingCounts = selectedSections.map((section) => savedQuestions
    .filter((question) => existingQuestionMatchesLessonSection(question, section, { allowLegacyUnlinked })).length);
  const counts = [...existingCounts];
  const priorTotal = savedQuestions.length;
  if (priorTotal > total) {
    throw new LessonTopicExtractionError('LESSON_EXISTING_QUESTION_COUNT_EXCEEDS_TARGET', 'The saved question set already exceeds the requested question count. Existing questions were preserved.');
  }

  for (let remaining = total - priorTotal; remaining > 0; remaining -= 1) {
    let targetIndex = -1;
    for (let index = 0; index < selectedSections.length; index += 1) {
      if (targetIndex < 0 || counts[index] < counts[targetIndex]) targetIndex = index;
    }
    counts[targetIndex] += 1;
  }

  return selectedSections.map((section, index) => ({
    topic_id: section.topic_id ?? null,
    math_topic: normalizeTopicMetadata(section.math_topic),
    target_count: counts[index],
    existing_count: existingCounts[index],
  }));
};

module.exports = {
  LessonTopicExtractionError,
  allocateLessonQuestionTargets,
  existingQuestionMatchesLessonSection,
  resolveHeadingTopic,
  resolveCanonicalTopicHeading,
  resolveLessonTopicSections,
};
