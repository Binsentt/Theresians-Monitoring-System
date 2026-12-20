import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import LessonQuestionManager, { getLessonGenerationPollLimit, waitForLessonGeneration } from './LessonQuestionManager';
import { clearPreparedReport, openPreparedReport } from './PrintReportPortal';

const mockNavigate = jest.fn();

jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}));

jest.mock('./layout/AnalyticsSidebar', () => () => <div>Sidebar</div>);
jest.mock('../assets/images/STS_Logo.png', () => 'logo.png');

const okJson = (payload) => Promise.resolve({
  ok: true,
  json: async () => payload,
});

const errorJson = (payload, status = 409) => Promise.resolve({
  ok: false,
  status,
  json: async () => payload,
});

const clickByText = (container, label) => {
  const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent.includes(label));
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
};

const setSelectValue = (field, value) => {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(field, value);
  field.dispatchEvent(new Event('change', { bubbles: true }));
};

const setFieldValue = (field, value) => {
  const prototype = field.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
};

const getUploadModal = () => document.body.querySelector('.drive-upload-modal');

test('generation polling scales with the number of 25-question AI batches', () => {
  expect(getLessonGenerationPollLimit(1)).toBe(240);
  expect(getLessonGenerationPollLimit(25)).toBe(240);
  expect(getLessonGenerationPollLimit(26)).toBe(480);
  expect(getLessonGenerationPollLimit(50)).toBe(480);
});
const getUploadModalSelects = () => document.body.querySelectorAll('.drive-upload-modal select');
let previewObservers = [];

class MockIntersectionObserver {
  constructor(callback, options) {
    this.callback = callback;
    this.options = options;
    this.observe = jest.fn((target) => {
      this.target = target;
    });
    this.disconnect = jest.fn();
    previewObservers.push(this);
  }
}

const markPreviewAsReviewed = async () => {
  const observer = previewObservers.at(-1);
  const finalQuestionCard = Array.from(document.body.querySelectorAll('.generated-question-card')).at(-1);
  expect(observer).toBeTruthy();
  expect(finalQuestionCard).toBeTruthy();
  await act(async () => {
    observer.callback([{ target: finalQuestionCard, isIntersecting: true }]);
  });
};

const openQuestionFolder = async (container, gradeLevel, difficulty) => {
  await act(async () => {
    clickByText(container, gradeLevel);
  });
  await act(async () => {
    clickByText(container, difficulty);
  });
};

const buildReviewRequiredFile = (overrides = {}) => ({
  id: 91,
  title: 'review-required-addition.docx',
  file_name: 'review-required-addition.docx',
  file_url: '/uploads/review-required-addition.docx',
  grade_level: 'Grade 1',
  difficulty: 'Easy',
  math_topic: 'Basic Addition',
  document_topic: 'Basic Addition',
  file_type: 'fixed_questions',
  question_count: 5,
  published: false,
  approval_status: 'review_required',
  validation_summary: {
    is_valid: true,
    invalid_question_count: 0,
    review_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Ready for review approval.' },
    publication_eligibility: {
      eligible: false,
      code: 'REVIEW_APPROVAL_REQUIRED',
      message: 'Approve this reviewed question set before Push to Game.',
    },
  },
  ...overrides,
});

const curriculumRegistryFixture = {
  version: '2026-08-31',
  grades: ['Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5', 'Grade 6'].map((value) => ({
    value,
    display_label: value,
    aliases: [],
  })),
  difficulties: ['Easy', 'Normal', 'Difficult'].map((value) => ({
    value,
    display_label: value,
    aliases: [],
  })),
  topics: [
    ['basic_addition', 'Basic Addition'], ['subtraction', 'Subtraction'], ['shapes', 'Shapes'], ['place_value', 'Place Value'],
    ['addition', 'Addition'], ['multiplication', 'Multiplication'], ['word_problems', 'Word Problems'], ['division', 'Division'],
    ['fractions', 'Fractions'], ['number_theory', 'Number Theory'], ['whole_numbers', 'Whole Numbers'], ['addition_of_money', 'Addition of Money'],
  ].map(([topic_id, display_label]) => ({ topic_id, display_label })),
  scopes: [
    { grade_level: 'Grade 1', difficulty: 'Easy', topic_ids: ['basic_addition', 'subtraction', 'shapes', 'place_value'] },
    { grade_level: 'Grade 1', difficulty: 'Normal', topic_ids: ['addition', 'multiplication', 'word_problems'] },
    { grade_level: 'Grade 2', difficulty: 'Easy', topic_ids: ['shapes'] },
    { grade_level: 'Grade 3', difficulty: 'Easy', topic_ids: ['addition_of_money', 'whole_numbers'] },
    { grade_level: 'Grade 3', difficulty: 'Normal', topic_ids: ['multiplication', 'division', 'fractions'] },
  ],
};

describe('LessonQuestionManager upload and trash controls', () => {
  let container;
  let root;
  let fixtures;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    previewObservers = [];
    global.IntersectionObserver = MockIntersectionObserver;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockNavigate.mockReset();
    localStorage.clear();
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 8, role: 'teacher', name: 'Teacher User' }));
    localStorage.setItem('rememberToken', 'lesson-manager-token');
    window.prompt = jest.fn(() => 'Required QA deletion reason.');
    fixtures = {
      aiRuntimeState: { enabled: true, status: 'enabled' },
      files: [],
      lessonSources: [],
      folders: [],
      trashFiles: [{ id: 31, title: 'Deleted Quiz', file_name: 'deleted.csv', deleted_at: '2026-05-20T00:00:00.000Z' }],
      trashFolders: [],
      trashDeleteResponse: null,
      publishResponse: null,
      approvalResponse: null,
      addQuestionResponse: null,
      uploadResponse: null,
    };
    global.fetch = jest.fn((url, options = {}) => {
      const value = String(url);
      const scopedValue = value.replace(/\?scope=teacher$/, '');
      if (scopedValue.endsWith('/api/curriculum/registry')) return okJson(curriculumRegistryFixture);
      if (scopedValue.endsWith('/api/learning-files/ai-status')) return okJson(fixtures.aiRuntimeState);
      if (scopedValue.endsWith('/api/learning-files/storage-summary')) {
        return okJson({ used_bytes: 601, source_file_bytes: 480, question_content_bytes: 121 });
      }
      if (scopedValue.endsWith('/api/learning-files/lesson-sources') && options.method === 'POST') {
        const source = {
          id: 702,
          title: 'Paused lesson source',
          file_name: options.body.get('file').name,
          content_role: 'lesson_source',
          generation_status: 'source_ready',
        };
        fixtures.lessonSources = [source, ...fixtures.lessonSources];
        return okJson({ success: true, lessonSource: source });
      }
      if (scopedValue.endsWith('/api/learning-files/lesson-sources')) return okJson(fixtures.lessonSources);
      const lessonSourceGenerationMatch = value.match(/\/api\/learning-files\/lesson-sources\/(\d+)\/generate/);
      if (lessonSourceGenerationMatch && options.method === 'POST') {
        const request = JSON.parse(options.body);
        const generated = {
          id: 801,
          title: 'Reusable lesson — Grade 1 / Easy / Basic Addition',
          file_name: 'reusable.pdf',
          file_url: '/uploads/reusable.pdf',
          grade_level: request.grade_level,
          difficulty: request.difficulty,
          math_topic: request.math_topic,
          file_type: 'lesson',
          source_learning_file_id: Number(lessonSourceGenerationMatch[1]),
          published: false,
        };
        fixtures.files = [generated, ...fixtures.files];
        return okJson({ success: true, learningFile: generated });
      }
      if (scopedValue.endsWith('/api/learning-files')) return okJson(fixtures.files);
      if (scopedValue.endsWith('/api/folders')) return okJson(fixtures.folders);
      if (scopedValue.endsWith('/api/learning-files/trash') && options.method === 'DELETE') {
        const ids = JSON.parse(options.body).file_ids;
        const response = fixtures.trashDeleteResponse || { success: true, deleted_file_ids: ids, retained_items: [] };
        const deletedIds = response.deleted_file_ids || [];
        fixtures.trashFiles = fixtures.trashFiles.filter((file) => !deletedIds.includes(file.id));
        return okJson(response);
      }
      if (scopedValue.endsWith('/api/learning-files/trash')) return okJson(fixtures.trashFiles);
      if (scopedValue.endsWith('/api/folders/trash')) return okJson(fixtures.trashFolders);
      if (value.includes('/api/learning-files/31/restore') && options.method === 'POST') {
        fixtures.trashFiles = [];
        fixtures.files = [{ id: 31, title: 'Deleted Quiz', file_name: 'deleted.csv', folder_name: 'Addition Folder' }];
        return okJson({ success: true, learningFile: fixtures.files[0] });
      }
      if (value.endsWith('/api/learning-files/upload') && options.method === 'POST') {
        if (fixtures.uploadResponse) return fixtures.uploadResponse(options);
        fixtures.files = [{
          id: 77,
          title: 'addition-quiz',
          file_name: 'addition-quiz.json',
          grade_level: 'Grade 1',
          difficulty: 'Medium',
          math_topic: 'Addition, Multiplication, and Word Problems',
          file_type: 'fixed_questions',
          published: false,
        }];
        return okJson({ success: true, learningFile: fixtures.files[0] });
      }
      if (value.includes('/api/questions/publish/77') && options.method === 'POST') {
        if (fixtures.publishResponse) return fixtures.publishResponse(options);
        fixtures.files = fixtures.files.map((file) => (
          file.id === 77 ? { ...file, published: true } : file
        ));
        return okJson({ success: true, message: 'Content pushed to game.', learningFile: fixtures.files[0] });
      }
      if (value.includes('/api/questions/unpublish/77') && options.method === 'POST') {
        fixtures.files = fixtures.files.map((file) => (
          file.id === 77
            ? {
              ...file,
              published: false,
              publish_status: 'staged',
              lifecycle: { label: 'Approved', tone: 'approved', publishLabel: 'Not in Game' },
            }
            : file
        ));
        return okJson({ success: true, message: 'Content removed from game.', learningFile: fixtures.files[0] });
      }
      const approvalMatch = value.match(/\/api\/learning-files\/(\d+)\/approve/);
      if (approvalMatch && options.method === 'POST') {
        if (fixtures.approvalResponse) return fixtures.approvalResponse(options);
        const approvedId = Number(approvalMatch[1]);
        fixtures.files = fixtures.files.map((file) => (
          file.id === approvedId
            ? {
              ...file,
              approval_status: 'approved',
              validation_summary: {
                ...file.validation_summary,
                publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
              },
            }
            : file
        ));
        const approvedFile = fixtures.files.find((file) => file.id === approvedId);
        return okJson({ success: true, learningFile: approvedFile, validation: approvedFile.validation_summary });
      }
      const questionEditMatch = value.match(/\/api\/learning-files\/(\d+)\/questions\/(\d+)/);
      if (questionEditMatch && options.method === 'PUT') {
        const request = JSON.parse(options.body);
        const previewFileId = Number(questionEditMatch[1]);
        const currentFile = fixtures.files.find((file) => file.id === previewFileId);
        return okJson({
          success: true,
          file: { ...currentFile, approval_status: 'review_required' },
          question: { id: Number(questionEditMatch[2]), ...request, is_valid: true, validation_errors: [] },
          validation: { is_valid: true, invalid_question_count: 0 },
          review_fingerprint: `edited-${previewFileId}`,
        });
      }
      const questionAddMatch = value.match(/\/api\/learning-files\/(\d+)\/questions$/);
      if (questionAddMatch && options.method === 'POST') {
        if (fixtures.addQuestionResponse) return fixtures.addQuestionResponse(options);
        const request = JSON.parse(options.body);
        return okJson({
          success: true,
          file: { ...fixtures.files.find((file) => file.id === Number(questionAddMatch[1])), approval_status: 'review_required' },
          question: { id: 999, ...request, is_valid: true, validation_errors: [] },
          validation: { is_valid: true, invalid_question_count: 0 },
          review_fingerprint: `added-${questionAddMatch[1]}`,
        }, 201);
      }
      const questionPreviewMatch = value.match(/\/api\/learning-files\/(\d+)\/questions/);
      if (questionPreviewMatch) {
        const previewFileId = Number(questionPreviewMatch[1]);
        const currentFile = fixtures.files.find((file) => file.id === previewFileId);
        const isInvalid = currentFile?.validation_summary?.is_valid === false;
        return okJson({
          file: currentFile,
          validation: currentFile?.preview_validation || { is_valid: !isInvalid, invalid_question_count: isInvalid ? 1 : 0 },
          review_fingerprint: `review-${previewFileId}-${currentFile?.approval_status || 'pending'}`,
          questions: Array.from({ length: 5 }, (_, index) => ({
            id: (previewFileId * 10) + index,
            question: index === 0 ? 'What is 2 + 3?' : `Question ${index + 1} for preview ${previewFileId}`,
            options: isInvalid ? ['4', '5', '6'] : ['4', '5', '6', '7'],
            correct_answer: '5',
            published: false,
            is_valid: !isInvalid,
            validation_errors: isInvalid ? ['Exactly four answer choices are required.'] : [],
          })),
        });
      }
      if (value.includes('/api/learning-files/77') && options.method === 'DELETE') {
        fixtures.files = fixtures.files.filter((file) => file.id !== 77);
        return okJson({ success: true });
      }
      if (value.includes('/api/learning-files/77/download')) {
        return Promise.resolve({
          ok: true,
          headers: { get: () => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
          blob: async () => ({
            size: 4,
            slice: () => ({ arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer }),
          }),
        });
      }
      return okJson([]);
    });
  });

  afterEach(() => {
    act(() => clearPreparedReport());
    act(() => {
      root.unmount();
    });
    container.remove();
    delete global.fetch;
    delete global.IntersectionObserver;
  });

  test('generation status polling uses the supplied role-scoped URL builder', async () => {
    const buildUrl = jest.fn((path) => `${path}?scope=teacher`);
    global.fetch = jest.fn(() => okJson({
      learningFile: {
        id: 801,
        requested_question_count: 50,
        generation_status: 'ready_for_review',
        generation_completed_count: 50,
      },
    }));

    const completed = await waitForLessonGeneration(801, {
      questionCount: 50,
      buildUrl,
    });

    expect(buildUrl).toHaveBeenCalledWith('/api/learning-files/801/generation-status');
    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/801/generation-status?scope=teacher', {
      signal: undefined,
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(completed.generation_completed_count).toBe(50);
  });

  test('lesson upload does not require a manual Mathematics Topic selection', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });

    const selects = getUploadModalSelects();

    expect(document.body.textContent).toContain('Grade 1');
    expect(document.body.textContent).toContain('Grade 2');
    expect(document.body.textContent).toContain('Grade 6');
    expect(document.body.textContent).not.toContain('Grade 1-2');
    expect(document.body.textContent).toContain('Difficulty');
    expect(getUploadModal().textContent).not.toContain('Mathematics Topic');
    expect(selects).toHaveLength(3);

    await act(async () => {
      setSelectValue(selects[0], 'Grade 3');
      setSelectValue(selects[1], 'Normal');
    });

    expect(document.body.textContent).toContain('Normal');
    expect(getUploadModal().querySelector('.fixed-destination-display').textContent.trim()).toBe('Questions/Grade 3/Normal');
    expect(document.body.textContent).not.toContain('Select Folder');
    expect(document.body.textContent).not.toContain('New Folder');
    expect(document.body.textContent).toContain('Lesson PDF, PPTX, or DOCX File');
    expect(document.body.textContent).toContain('Fixed Question File');
    await act(async () => {
      setSelectValue(getUploadModalSelects()[0], 'Grade 1');
      setSelectValue(getUploadModalSelects()[1], 'Easy');
      setSelectValue(getUploadModalSelects()[2], 'lesson');
    });

    expect(getUploadModal().textContent).not.toContain('Select Mathematics topic');
    expect(getUploadModal().textContent).toContain('Topics are identified from clear headings in the uploaded lesson material.');
    expect(getUploadModalSelects()).toHaveLength(3);
    expect(getUploadModal().querySelector('input[name="expected_question_count"]')).toBeTruthy();
  });

  test('lesson upload submits grade, difficulty, count, and file without topic fields', async () => {
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));
    await act(async () => {
      setSelectValue(getUploadModalSelects()[0], 'Grade 1');
      setSelectValue(getUploadModalSelects()[1], 'Easy');
      setSelectValue(getUploadModalSelects()[2], 'lesson');
      setFieldValue(getUploadModal().querySelector('input[name="expected_question_count"]'), '3');
      const fileInput = getUploadModal().querySelector('input[type="file"]');
      const file = new File(['%PDF-1.4 lesson'], 'untagged-lesson.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const uploadCall = global.fetch.mock.calls.find(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ));
    expect(uploadCall).toBeTruthy();
    const payload = uploadCall[1].body;
    expect(payload.get('grade_level')).toBe('Grade 1');
    expect(payload.get('difficulty')).toBe('Easy');
    expect(payload.get('expected_question_count')).toBe('3');
    expect(payload.get('file').name).toBe('untagged-lesson.pdf');
    expect(payload.get('topic_id')).toBeNull();
    expect(payload.get('math_topic')).toBeNull();
  });

  test('renders the upload dialog in a viewport portal and removes it when cancelled', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });

    const backdrop = Array.from(document.body.children).find((element) => (
      element.classList.contains('manager-modal-backdrop')
    ));
    expect(backdrop).toBeTruthy();
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.querySelector('.drive-upload-modal')).toBeTruthy();
    expect(backdrop.contains(document.activeElement)).toBe(true);
    expect(document.querySelector('.page-content').classList.contains('modal-scroll-locked')).toBe(true);

    await act(async () => {
      const cancelButton = Array.from(backdrop.querySelectorAll('button')).find((button) => button.textContent === 'Cancel');
      cancelButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(document.body.querySelector('.manager-modal-backdrop')).toBeNull();
  });

  test('uses the existing session token for Lesson and Question Manager API requests', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/trash', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/storage-summary', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(container.querySelector('.drive-manager-toolbar')).toBeTruthy();
    expect(container.querySelector('.drive-manager-sidebar')).toBeNull();
  });

  test('uses explicit Teacher scope for Parent/Teacher Lesson Manager API requests', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 9, role: 'parent_teacher', name: 'Parent Teacher User' }));

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files?scope=teacher', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/trash?scope=teacher', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/storage-summary?scope=teacher', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
  });

  test('opens the same structured editable question preview from a DOCX filename as from the Preview action', async () => {
    fixtures.files = [{
      id: 77,
      title: 'basic-addition.docx',
      file_name: 'basic-addition.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      generation_status: 'generating',
      generation_stage: 'generating',
      published: false,
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'basic-addition.docx');
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/77/questions', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(global.fetch).not.toHaveBeenCalledWith('/api/learning-files/77/preview', expect.anything());
    expect(document.body.textContent).toContain('Question Review');
    expect(document.body.textContent).toContain('What is 2 + 3?');
    expect(document.body.textContent).not.toContain('Generating questions');
    expect(document.body.textContent).toContain('Grade 1 · Easy');
    expect(document.body.textContent).not.toContain('Grade Grade 1');
    expect(document.body.querySelector('button[aria-label="Edit question 1"]')).toBeNull();
    expect(Array.from(document.body.querySelectorAll('button')).filter((button) => button.textContent.includes('Edit Questions'))).toHaveLength(1);
  });

  test('edits every staged question in one workspace, preserves correct-choice mapping, and saves through scoped backend routes', async () => {
    fixtures.files = [buildReviewRequiredFile({ id: 77, title: 'editable.docx', file_name: 'editable.docx' })];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => container.querySelector('.file-preview-trigger').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => clickByText(document.body, 'Edit Questions'));

    expect(document.body.querySelectorAll('.question-preview-editor')).toHaveLength(5);
    expect(document.body.querySelectorAll('textarea[aria-label^="Question "][aria-label$=" text"]')).toHaveLength(5);
    expect(document.body.querySelectorAll('button[aria-label^="Delete question "]')).toHaveLength(5);
    expect(document.body.textContent).toContain('Save Changes');
    expect(document.body.textContent).toContain('Cancel Editing');

    const questionText = document.body.querySelector('textarea[aria-label="Question 1 text"]');
    const secondChoice = document.body.querySelector('input[aria-label="Question 1 choice B"]');
    const correctChoice = document.body.querySelector('select[aria-label="Question 1 correct answer"]');
    await act(async () => {
      setFieldValue(questionText, 'What number is two plus three?');
      setFieldValue(secondChoice, 'Five');
    });
    expect(correctChoice.value).toBe('Five');

    await act(async () => clickByText(document.body, 'Save Changes'));
    const update = global.fetch.mock.calls.find(([url, options]) => String(url).includes('/questions/770') && options?.method === 'PUT');
    expect(update[0]).toBe('/api/learning-files/77/questions/770');
    expect(JSON.parse(update[1].body)).toEqual(expect.objectContaining({
      question: 'What number is two plus three?',
      options: ['4', 'Five', '6', '7'],
      correct_answer: 'Five',
    }));
    expect(document.body.textContent).toContain('Five (Correct)');
    expect(document.body.querySelectorAll('.question-preview-editor')).toHaveLength(0);
  });

  test('validates manual question fields on blur and clears each error only after its rule is corrected', async () => {
    fixtures.files = [buildReviewRequiredFile({ id: 77, title: 'live-question-validation.docx', file_name: 'live-question-validation.docx' })];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => container.querySelector('.file-preview-trigger').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => clickByText(document.body, 'Edit Questions'));

    const questionText = document.body.querySelector('textarea[aria-label="Question 1 text"]');
    await act(async () => {
      setFieldValue(questionText, '   ');
      questionText.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(questionText.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.textContent).toContain('Question text is required.');
    await act(async () => setFieldValue(questionText, 'What is 2 + 3?'));
    expect(questionText.getAttribute('aria-invalid')).toBe('false');
    expect(document.body.textContent).not.toContain('Question text is required.');

    const choiceA = document.body.querySelector('input[aria-label="Question 1 choice A"]');
    const choiceD = document.body.querySelector('input[aria-label="Question 1 choice D"]');
    await act(async () => {
      setFieldValue(choiceD, choiceA.value);
      choiceD.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(choiceD.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.textContent).toContain('Answer choices must be distinct.');
    await act(async () => setFieldValue(choiceD, '8'));
    expect(choiceD.getAttribute('aria-invalid')).toBe('false');
    expect(document.body.textContent).not.toContain('Answer choices must be distinct.');

    const correctAnswer = document.body.querySelector('select[aria-label="Question 1 correct answer"]');
    await act(async () => setSelectValue(correctAnswer, ''));
    expect(correctAnswer.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.textContent).toContain('The correct answer must match one of the four choices.');
    await act(async () => setSelectValue(correctAnswer, '5'));
    expect(correctAnswer.getAttribute('aria-invalid')).toBe('false');
    expect(document.body.textContent).not.toContain('The correct answer must match one of the four choices.');
  });

  test('shows Add Question for a pending preview and persists a valid manual question', async () => {
    fixtures.files = [buildReviewRequiredFile({ id: 77, title: 'manual-add.docx', file_name: 'manual-add.docx' })];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => container.querySelector('.file-preview-trigger').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => clickByText(document.body, 'Edit Questions'));
    const addButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.includes('Add Question'));
    expect(addButton).toBeTruthy();
    await act(async () => addButton.click());
    expect(document.body.querySelector('[aria-label="Add question form"]')).toBeTruthy();
    await act(async () => setFieldValue(document.body.querySelector('textarea[aria-label="New question text"]'), 'What is 9 - 4?'));
    await act(async () => setFieldValue(document.body.querySelector('input[aria-label="New question choice A"]'), '4'));
    await act(async () => setFieldValue(document.body.querySelector('input[aria-label="New question choice B"]'), '5'));
    await act(async () => setFieldValue(document.body.querySelector('input[aria-label="New question choice C"]'), '6'));
    await act(async () => setFieldValue(document.body.querySelector('input[aria-label="New question choice D"]'), '7'));
    await act(async () => setSelectValue(document.body.querySelector('select[aria-label="New question correct answer"]'), '5'));
    await act(async () => clickByText(document.body, 'Save Changes'));
    const request = global.fetch.mock.calls.find(([url, options]) => String(url).endsWith('/api/learning-files/77/questions') && options?.method === 'POST');
    expect(request).toBeTruthy();
    expect(JSON.parse(request[1].body)).toEqual(expect.objectContaining({
      question: 'What is 9 - 4?',
      options: ['4', '5', '6', '7'],
      correct_answer: '5',
    }));
    expect(document.body.textContent).toContain('Question added');
  });

  test('uses a full-width editor, responsive choice grid, and hides topic/source metadata rows', async () => {
    fixtures.files = [buildReviewRequiredFile({ id: 77, title: 'responsive-editor.docx', file_name: 'responsive-editor.docx' })];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Preview'));
    await act(async () => clickByText(document.body, 'Edit Questions'));
    expect(document.body.querySelector('.question-preview-editor')).not.toBeNull();
    expect(document.body.querySelector('.question-preview-editor textarea').classList).toContain('question-editor-textarea');
    expect(document.body.querySelector('.question-editor-choice-grid')).not.toBeNull();
    expect(document.body.querySelector('input[aria-label="Question 1 topic metadata"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Source topic metadata (optional): Basic Addition');
  });

  test('warns before closing a preview with unsaved question edits', async () => {
    fixtures.files = [buildReviewRequiredFile({ id: 77 })];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Preview'));
    await act(async () => clickByText(document.body, 'Edit Questions'));
    await act(async () => setFieldValue(document.body.querySelector('textarea[aria-label="Question 1 text"]'), 'Unsaved revision'));
    await act(async () => clickByText(document.body, 'Close'));
    expect(document.body.textContent).toContain('Discard Changes?');
    expect(document.body.textContent).toContain('Discard unsaved question changes?');
    expect(document.body.querySelector('.generated-questions-preview-modal')).not.toBeNull();

    const cancelButton = Array.from(document.body.querySelectorAll('.confirm-modal button')).find(
      (button) => button.textContent === 'Cancel'
    );
    await act(async () => {
      cancelButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.querySelector('.generated-questions-preview-modal')).not.toBeNull();
  });

  test('requires and sends a reason when deleting an individual staged question', async () => {
    fixtures.files = [buildReviewRequiredFile({ id: 77 })];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Preview'));
    await act(async () => clickByText(document.body, 'Edit Questions'));
    await act(async () => document.body.querySelector('button[aria-label="Delete question 1"]').click());
    expect(global.fetch.mock.calls.some(([url, options]) => String(url).includes('/questions/770') && options?.method === 'DELETE')).toBe(false);
    const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="question-manager-deletion-title"]');
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('What is 2 + 3?');
    await act(async () => setFieldValue(dialog.querySelector('textarea[name="deletion-reason"]'), 'Required QA deletion reason.'));
    await act(async () => clickByText(dialog, 'Delete Question'));
    const request = global.fetch.mock.calls.find(([url, options]) => String(url).includes('/questions/770') && options?.method === 'DELETE');
    expect(JSON.parse(request[1].body).reason).toBe('Required QA deletion reason.');
  });

  test('requires a teacher to explicitly confirm server-reported same-scope Active replacement', async () => {
    fixtures.files = [{
      id: 77,
      title: 'replacement-addition.docx',
      file_name: 'replacement-addition.docx',
      grade_level: 'Grade 1',
      difficulty: 'Normal',
      math_topic: 'Addition',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
      },
    }];
    fixtures.publishResponse = (options) => {
      if (options.body) return okJson({ success: true, message: 'Content pushed to game.' });
      return errorJson({
        code: 'ACTIVE_SET_REPLACEMENT_CONFIRMATION_REQUIRED',
        replacement: {
          current_active: { id: 8, title: 'Current Addition', grade_level: 'Grade 1', difficulty: 'Normal', math_topic: 'Addition', question_count: 5 },
          new_set: { id: 77, title: 'replacement-addition.docx', grade_level: 'Grade 1', difficulty: 'Normal', math_topic: 'Addition', question_count: 5 },
        },
      });
    };

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'Push to Game');
    });

    expect(document.body.textContent).toContain('Replace Active Question Set?');
    expect(document.querySelector('[aria-labelledby="replace-active-question-set-title"]').parentElement.parentElement).toBe(document.body);
    expect(document.body.textContent).toContain('Current Addition');
    expect(document.body.textContent).toContain('replacement-addition.docx');
    expect(global.fetch).toHaveBeenCalledTimes(7);

    await act(async () => {
      clickByText(document.body, 'Cancel');
    });
    expect(global.fetch).toHaveBeenCalledTimes(7);

    await act(async () => {
      clickByText(container, 'Push to Game');
    });
    await act(async () => {
      clickByText(document.body, 'Replace & Push to Game');
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/questions/publish/77', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer lesson-manager-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ confirm_replacement: true }),
    });
  });

  test('Question Count is required only for Lesson uploads and is hidden for fixed question files', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });

    expect(getUploadModal().textContent).not.toContain('Question Count');
    const selects = getUploadModalSelects();
    await act(async () => {
      setSelectValue(selects[2], 'lesson');
    });

    const countField = document.body.querySelector('input[name="expected_question_count"]');
    expect(document.body.textContent).toContain('Question Count');
    expect(countField).toBeTruthy();
    expect(countField.required).toBe(true);
    expect(countField.type).toBe('number');
    expect(countField.min).toBe('1');
    expect(countField.max).toBe('50');
    expect(countField.step).toBe('1');
    expect(countField.placeholder).toBe('Enter question count');
    expect(getUploadModal().noValidate).toBe(true);
    await act(async () => {
      setFieldValue(countField, '50');
    });
    expect(document.body.textContent).toContain('AI will generate exactly 50 questions from this lesson file.');
    await act(async () => {
      setFieldValue(countField, '');
    });

    await act(async () => {
      setSelectValue(selects[0], 'Grade 1');
      setSelectValue(selects[1], 'Easy');
      const fileInput = document.body.querySelector('input[type="file"]');
      const file = new File(['%PDF-1.4 lesson'], 'addition-lesson.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(document.body.textContent).toContain('Question Count is required for Lesson files.');
    expect(global.fetch).not.toHaveBeenCalledWith('/api/learning-files/upload', expect.anything());
  });

  test('Upload File validates each required field and file format without submitting', async () => {
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));

    const modal = getUploadModal();
    await act(async () => {
      modal.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(modal.querySelector('#upload-grade-level')?.getAttribute('aria-invalid')).toBe('true');
    expect(modal.querySelector('#upload-difficulty')?.getAttribute('aria-invalid')).toBe('true');
    expect(modal.textContent).toContain('Select a grade level.');
    expect(modal.textContent).toContain('Select a difficulty.');
    expect(modal.textContent).toContain('Choose a file to upload.');
    expect(global.fetch).not.toHaveBeenCalledWith('/api/learning-files/upload', expect.anything());

    const selects = getUploadModalSelects();
    await act(async () => {
      setSelectValue(selects[0], 'Grade 1');
      setSelectValue(selects[1], 'Easy');
    });
    expect(modal.querySelector('#upload-grade-level')?.getAttribute('aria-invalid')).toBe('false');
    expect(modal.querySelector('#upload-difficulty')?.getAttribute('aria-invalid')).toBe('false');

    const fileInput = modal.querySelector('input[type="file"]');
    const unsupportedFile = new File(['not a supported lesson'], 'lesson.exe', { type: 'application/octet-stream' });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [unsupportedFile] });
    await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
    expect(fileInput.getAttribute('aria-invalid')).toBe('true');
    expect(modal.textContent).toContain('Fixed Question files must be DOCX, PDF, JSON, or CSV.');

    await act(async () => setSelectValue(selects[2], 'lesson'));
    const countField = modal.querySelector('input[name="expected_question_count"]');
    await act(async () => countField.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(countField.getAttribute('aria-invalid')).toBe('true');
    expect(modal.textContent).toContain('Question Count is required for Lesson files.');
    await act(async () => setFieldValue(countField, '0'));
    expect(countField.getAttribute('aria-invalid')).toBe('true');
    expect(modal.textContent).toContain('Question Count must be a whole number between 1 and 50.');
    await act(async () => setFieldValue(countField, '10'));
    expect(countField.getAttribute('aria-invalid')).toBe('false');
  });

  test('Lesson source upload accepts PDF, PPTX, and DOCX documents', async () => {
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));
    await act(async () => setSelectValue(getUploadModalSelects()[2], 'lesson'));

    const fileInput = getUploadModal().querySelector('input[type="file"]');
    expect(fileInput.accept).toContain('.pdf');
    expect(fileInput.accept).toContain('.pptx');
    expect(fileInput.accept).toContain('.docx');
    expect(fileInput.accept).toContain('application/pdf');
    expect(fileInput.accept).toContain('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(fileInput.accept).toContain('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  });

  test.each([7, 13, 28])('passes the entered Question Count %s unchanged to lesson generation', async (requestedCount) => {
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));

    const selects = getUploadModalSelects();
    await act(async () => {
      setSelectValue(selects[0], 'Grade 1');
      setSelectValue(selects[1], 'Easy');
      setSelectValue(selects[2], 'lesson');
      const countField = getUploadModal().querySelector('input[name="expected_question_count"]');
      expect(countField.type).toBe('number');
      expect(countField.placeholder).toBe('Enter question count');
      setFieldValue(countField, String(requestedCount));
      const fileInput = getUploadModal().querySelector('input[type="file"]');
      const file = new File(['%PDF-1.4 lesson'], 'dynamic-count-lesson.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await act(async () => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const uploadRequests = global.fetch.mock.calls.filter(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ));
    expect(uploadRequests).toHaveLength(1);
    expect(uploadRequests[0][1].body.get('expected_question_count')).toBe(String(requestedCount));
  });

  test('paused AI keeps a new lesson source, exposes Not Generated, and blocks reusable-source generation', async () => {
    fixtures.aiRuntimeState = {
      enabled: false,
      status: 'paused',
      code: 'AI_PAUSED',
      message: 'AI generation is temporarily paused. Recorded data and available questions remain accessible.',
    };
    fixtures.lessonSources = [{ id: 701, title: 'Existing source', file_name: 'existing.pdf', content_role: 'lesson_source' }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    expect(container.textContent).toContain('AI generation is temporarily paused. Recorded data and available questions remain accessible.');

    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));
    await act(async () => {
      setSelectValue(getUploadModalSelects()[2], 'lesson');
      const selects = getUploadModalSelects();
      setSelectValue(selects[0], 'Grade 1');
      setSelectValue(selects[1], 'Easy');
      const fileInput = getUploadModal().querySelector('input[type="file"]');
      const file = new File(['%PDF-1.4 paused lesson'], 'paused-lesson.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(getUploadModal().textContent).toContain('Paused / Not Generated');
    expect(getUploadModal().textContent).not.toContain('Question Count');
    expect(getUploadModal().querySelector('button[type="submit"]').textContent).toContain('Save Lesson Source');
    await act(async () => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const sourceSaveRequests = global.fetch.mock.calls.filter(([url, options]) => (
      String(url).endsWith('/api/learning-files/lesson-sources') && options?.method === 'POST'
    ));
    expect(sourceSaveRequests).toHaveLength(1);
    expect(sourceSaveRequests[0][1].body.get('file').name).toBe('paused-lesson.pdf');
    expect(global.fetch.mock.calls.some(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ))).toBe(false);

    expect(getUploadModal().textContent).not.toContain('Reusable Lesson PDF or PPTX Source');
    const pausedButton = getUploadModal().querySelector('button[type="submit"]');
    expect(pausedButton.textContent).toContain('AI Generation Paused');
    expect(pausedButton.disabled).toBe(true);
    expect(global.fetch.mock.calls.some(([url, options]) => (
      String(url).includes('/generate') && options?.method === 'POST'
    ))).toBe(false);
  });

  test('sends one stable idempotency key for a Lesson PDF submit and blocks a duplicate immediate submit', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });

    await act(async () => {
      setSelectValue(getUploadModalSelects()[2], 'lesson');
      const selects = getUploadModalSelects();
      setSelectValue(selects[0], 'Grade 1');
      setSelectValue(selects[1], 'Easy');
      const countField = getUploadModal().querySelector('input[name="expected_question_count"]');
      setFieldValue(countField, '50');
      const fileInput = document.body.querySelector('input[type="file"]');
      const file = new File(['%PDF-1.4 lesson'], 'addition-lesson.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await act(async () => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const lessonRequests = global.fetch.mock.calls.filter(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ));
    expect(lessonRequests).toHaveLength(1);
    expect(lessonRequests[0][1].body.get('expected_question_count')).toBe('50');
    expect(lessonRequests[0][1].body.get('topic_id')).toBeNull();
    expect(lessonRequests[0][1].body.get('math_topic')).toBeNull();
    expect(lessonRequests[0][1].headers).toEqual(expect.objectContaining({
      Authorization: 'Bearer lesson-manager-token',
      'Idempotency-Key': expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/),
    }));
  });

  test('PPTX provider failure stops loading, stays retryable, and explains the failure inside the modal', async () => {
    let finishUpload;
    fixtures.uploadResponse = () => new Promise((resolve) => {
      finishUpload = () => resolve({
        ok: false,
        status: 502,
        json: async () => ({
          code: 'QUESTION_AI_GENERATION_FAILED',
          error: 'Question AI is unavailable. Retry after the service is restored.',
        }),
      });
    });

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });
    await act(async () => {
      setSelectValue(getUploadModalSelects()[2], 'lesson');
      const selects = getUploadModalSelects();
      setSelectValue(selects[0], 'Grade 3');
      setSelectValue(selects[1], 'Normal');
      const countField = getUploadModal().querySelector('input[name="expected_question_count"]');
      setFieldValue(countField, '50');
      const fileInput = getUploadModal().querySelector('input[type="file"]');
      const file = new File(['PK\u0003\u0004ppt/presentation.xml'], 'fractions.pptx', {
        type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    act(() => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(getUploadModal().textContent).toContain('Uploading file...');

    act(() => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      finishUpload();
    });

    const uploadRequests = global.fetch.mock.calls.filter(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ));
    expect(uploadRequests).toHaveLength(1);
    expect(uploadRequests[0][1].body.get('file').name).toBe('fractions.pptx');
    expect(uploadRequests[0][1].body.get('file').type).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(uploadRequests[0][1].body.get('expected_question_count')).toBe('50');
    expect(getUploadModal()).not.toBeNull();
    expect(getUploadModal().textContent).not.toContain('Uploading file...');
    expect(getUploadModal().textContent).toContain('Question AI is unavailable. Retry after the service is restored.');
    expect(getUploadModal().querySelector('button[type="submit"]').disabled).toBe(false);
  });

  test('a non-JSON upload gateway response is sanitized and keeps the idempotency key for reconciliation', async () => {
    fixtures.uploadResponse = async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token \'u\', "upstream error" is not valid JSON');
      },
    });

    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));
    await act(async () => {
      const selects = getUploadModalSelects();
      setSelectValue(selects[0], 'Grade 2');
      setSelectValue(selects[1], 'Easy');
      setSelectValue(selects[2], 'lesson');
      setFieldValue(getUploadModal().querySelector('input[name="expected_question_count"]'), '20');
      const fileInput = getUploadModal().querySelector('input[type="file"]');
      const file = new File(['%PDF-1.4 lesson'], 'grade-2.pdf', { type: 'application/pdf' });
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await act(async () => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const uploadRequests = global.fetch.mock.calls.filter(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ));
    expect(uploadRequests).toHaveLength(1);
    expect(getUploadModal().textContent).toContain('The upload service returned an unreadable response (HTTP 502). Check the lesson status before retrying.');
    expect(getUploadModal().textContent).not.toContain('upstream error');
    expect(Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.key(index)))
      .toEqual(expect.arrayContaining([expect.stringContaining('theresians.lesson-generation.') ]));
  });

  test('does not expose the reusable Lesson source selector in the normal Upload File dialog', async () => {
    fixtures.lessonSources = [{
      id: 701,
      title: 'Reusable arithmetic lesson',
      file_name: 'reusable.pdf',
      file_url: '/uploads/reusable.pdf',
      content_role: 'lesson_source',
      generated_child_count: 1,
    }];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));
    await act(async () => setSelectValue(getUploadModalSelects()[2], 'lesson'));

    expect(getUploadModal().textContent).not.toContain('Reusable Lesson PDF or PPTX Source');
    expect(getUploadModal().textContent).not.toContain('Reusable arithmetic lesson');
    expect(getUploadModalSelects()).toHaveLength(3);
    expect(getUploadModal().textContent).not.toContain('Select Mathematics topic');
  });

  test('prioritizes DOCX and PDF documents for Teacher Fixed Questions uploads', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });

    const fileInput = document.body.querySelector('input[type="file"]');
    expect(fileInput.accept).toContain('.docx');
    expect(fileInput.accept).toContain('.pdf');
    expect(getUploadModal().textContent).toContain('Fixed Questions supported: DOCX, PDF');
  });

  test('rejects a PPTX immediately when Fixed Question File is selected', async () => {
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'New'));
    await act(async () => clickByText(container, 'Upload File'));

    const fileInput = getUploadModal().querySelector('input[type="file"]');
    const pptx = new File(['PK\u0003\u0004ppt/presentation.xml'], 'questions.pptx', {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [pptx] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(getUploadModal().textContent).toContain('PPT/PPTX files cannot be uploaded as Fixed Questions');
    expect(global.fetch.mock.calls.some(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ))).toBe(false);
  });


  test('restores a trashed file and reports the requested success message', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await act(async () => {
      clickByText(container, 'Trash Bin');
    });

    await act(async () => {
      clickByText(container, 'Restore');
    });

    expect(container.textContent).toContain('File restored successfully');
    expect(container.textContent).not.toContain('Deleted Quiz');
  });

  test('adds a successful upload to My Files immediately and closes the modal', async () => {
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await act(async () => {
      clickByText(container, 'New');
    });
    await act(async () => {
      clickByText(container, 'Upload File');
    });

    const selects = getUploadModalSelects();
    const fileInput = document.body.querySelector('input[type="file"]');
    const file = new File([JSON.stringify([{ question: '1 + 1?', correct_answer: '2' }])], 'addition-quiz.json', {
      type: 'application/json',
    });

    await act(async () => {
      setSelectValue(selects[0], 'Grade 1');
      setSelectValue(selects[1], 'Normal');
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await act(async () => {
      getUploadModal().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(container.textContent).toContain('File uploaded successfully');
    expect(container.textContent).toContain('addition-quiz');
    expect(container.textContent).toContain('Normal');
    expect(container.textContent).toContain('Pending');
    expect(getUploadModal()).toBeNull();
    const uploadRequest = global.fetch.mock.calls.find(([url, options]) => (
      String(url).endsWith('/api/learning-files/upload') && options?.method === 'POST'
    ));
    expect(uploadRequest[1].body.get('math_topic')).toBeNull();
    expect(uploadRequest[1].body.get('topic_id')).toBeNull();
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/questions/publish/77'), expect.anything());
  });

  test('upload table hides Uploaded By and exposes Preview, Delete, and Push to Game actions', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-quiz',
      file_name: 'addition-quiz.json',
      file_url: '/uploads/addition-quiz.json',
      grade_level: 'Grade 1',
      difficulty: 'Medium',
      math_topic: 'Addition',
      file_type: 'fixed_questions',
      published: false,
      uploaded_by_name: 'Teacher User',
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await openQuestionFolder(container, 'Grade 1', 'Normal');

    expect(container.textContent).not.toContain('Uploaded by');
    expect(container.textContent).not.toContain('Teacher User');
    expect(container.textContent).toContain('Preview');
    expect(container.textContent).toContain('Delete');
    expect(container.textContent).toContain('Push to Game');
  });

  test('keeps publication topics out of generic screen and printable table columns', async () => {
    fixtures.files = [
      {
        id: 77,
        title: 'grade-1-mixed-review.docx',
        file_name: 'grade-1-mixed-review.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        document_topic: 'Basic Addition, Subtraction, Shapes, and Place Value',
        math_topic: null,
        file_type: 'fixed_questions',
        question_count: 5,
        published: false,
        validation_summary: { is_valid: true, invalid_question_count: 0 },
      },
      {
        id: 78,
        title: 'basic-addition-lesson.pdf',
        file_name: 'basic-addition-lesson.pdf',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        file_type: 'lesson',
        question_count: 5,
        published: false,
      },
    ];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    expect(container.textContent).not.toContain('Game Publication Topic');
    expect(document.body.textContent).not.toContain('Topic Identifier');
    expect(container.textContent).toContain('Source topic metadata (optional): Basic Addition');
    expect(container.textContent).not.toContain('Unknown topic');
    expect(container.querySelectorAll('.drive-table .data-table-th')).toHaveLength(7);
  });

  test('shows authoritative source and game-fetch metadata for an active question set', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-quiz',
      file_name: 'addition-quiz.json',
      grade_level: 'Grade 1',
      difficulty: 'Medium',
      math_topic: 'Addition',
      file_type: 'fixed_questions',
      published: true,
      lifecycle: { label: 'Active in Game', tone: 'active', publishLabel: 'Active in Game' },
      source_label: 'Client Provided',
      last_fetched_at: '2026-08-16T02:51:00.000Z',
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Normal');

    expect(container.textContent).toContain('Active in Game');
    expect(container.textContent).toContain('Client Provided');
    expect(container.textContent).toContain('Last Game Fetch:');
    const renameButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Rename'));
    expect(renameButton.disabled).toBe(true);
    expect(renameButton.title).toContain('Remove from Game before editing this question set');
    const deleteButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Delete'));
    expect(deleteButton.disabled).toBe(true);
    expect(deleteButton.title).toContain('Remove from Game before deleting this question set');
  });

  test('keeps an active question set view-only until it is removed from the game', async () => {
    fixtures.files = [buildReviewRequiredFile({
      id: 77,
      title: 'active-review-set.docx',
      file_name: 'active-review-set.docx',
      published: true,
      publish_status: 'active',
      approval_status: 'approved',
    })];

    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Preview'));

    const editQuestions = Array.from(document.body.querySelectorAll('button'))
      .find((button) => button.textContent.includes('Edit Questions'));
    expect(editQuestions).toBeTruthy();
    expect(editQuestions.disabled).toBe(true);
    expect(document.body.textContent).toContain('This question set is currently active in the game. Remove it from the game before editing.');
    expect(document.body.textContent).not.toContain('Add Question');
    expect(document.body.querySelectorAll('button[aria-label^="Delete question "]')).toHaveLength(0);
  });

  test('an active set can be removed from Game only through an explicit confirmation', async () => {
    fixtures.files = [{
      id: 77,
      title: 'approved-addition-set',
      file_name: 'approved-addition-set.json',
      grade_level: 'Grade 1',
      difficulty: 'Normal',
      file_type: 'fixed_questions',
      published: true,
      publish_status: 'active',
      approval_status: 'approved',
      lifecycle: { label: 'Active in Game', tone: 'active', publishLabel: 'Active in Game' },
      validation_summary: {
        is_valid: true,
        publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Normal');

    const actionLabels = Array.from(container.querySelectorAll('.drive-row-actions button'))
      .map((button) => button.textContent.trim());
    expect(actionLabels).toContain('Remove from Game');
    expect(actionLabels).not.toContain('Push to Game');

    await act(async () => {
      clickByText(container, 'Remove from Game');
    });

    expect(document.body.textContent).toContain('Remove this question set from the game?');
    expect(document.querySelector('[aria-labelledby="remove-active-question-set-title"]').parentElement.parentElement).toBe(document.body);
    expect(document.body.textContent).toContain('Players will no longer receive questions from this set.');
    await act(async () => {
      clickByText(document.body, 'Confirm Remove from Game');
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/questions/unpublish/77', {
      method: 'POST',
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(container.textContent).toContain('Approved');
    expect(container.textContent).toContain('Not in Game');
    expect(container.textContent).toContain('Push to Game');
  });

  test('empty trash uses the single atomic bulk-delete contract', async () => {
    fixtures.trashFiles = [
      { id: 31, title: 'Deleted Quiz', file_name: 'deleted.csv', deleted_at: '2026-05-20T00:00:00.000Z' },
      { id: 32, title: 'Deleted Review', file_name: 'deleted.docx', deleted_at: '2026-05-20T00:00:00.000Z' },
    ];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'Trash Bin');
    });
    await act(async () => {
      clickByText(container, 'Empty Trash');
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="question-manager-deletion-title"]');
    expect(dialog).not.toBeNull();
    await act(async () => setFieldValue(dialog.querySelector('textarea[name="deletion-reason"]'), 'Required QA deletion reason.'));
    await act(async () => clickByText(dialog, 'Delete All Trash'));

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/trash', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer lesson-manager-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file_ids: [31, 32], reason: 'Required QA deletion reason.' }),
    });
  });

  test('Trash separates protected history and disables individual permanent deletion for protected records', async () => {
    fixtures.trashFiles = [
      { id: 31, title: 'Eligible Quiz', file_name: 'eligible.csv', deleted_at: '2026-05-20T00:00:00.000Z' },
      { id: 32, title: 'Historical Quiz', file_name: 'historical.csv', deleted_at: '2026-05-20T00:00:00.000Z', has_historical_game_results: true },
    ];

    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Trash Bin'));

    const protectedRow = Array.from(container.querySelectorAll('.data-table-row'))
      .find((row) => row.textContent.includes('Historical Quiz'));
    expect(protectedRow.textContent).toContain('Retained for historical game results');
    expect(Array.from(protectedRow.querySelectorAll('button')).find((button) => button.textContent.includes('Permanently Delete')).disabled).toBe(true);

    await act(async () => clickByText(container, 'Protected history and dependencies'));
    expect(container.querySelector('.data-table-body').textContent).toContain('Historical Quiz');
    expect(container.querySelector('.data-table-body').textContent).not.toContain('Eligible Quiz');

    await act(async () => clickByText(container, 'Eligible ('));
    expect(container.querySelector('.data-table-body').textContent).toContain('Eligible Quiz');
    expect(container.querySelector('.data-table-body').textContent).not.toContain('Historical Quiz');
    expect(Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Empty Trash')).disabled).toBe(false);
  });

  test('Empty Trash remains available when every trashed record is protected', async () => {
    fixtures.trashFiles = [
      { id: 32, title: 'Historical Quiz', file_name: 'historical.csv', deleted_at: '2026-05-20T00:00:00.000Z', has_historical_game_results: true },
    ];
    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Trash Bin'));
    await act(async () => clickByText(container, 'Eligible ('));
    expect(container.querySelector('.data-table-body').textContent).toContain('No eligible records.');

    const emptyTrashButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Empty Trash'));
    expect(emptyTrashButton.disabled).toBe(false);
    await act(async () => emptyTrashButton.click());
    expect(document.body.querySelector('[role="dialog"][aria-labelledby="question-manager-deletion-title"]')).toBeTruthy();
  });

  test('partial Empty Trash reports protected items and refreshes the remaining Trash listing', async () => {
    fixtures.trashFiles = [
      { id: 31, title: 'Eligible Quiz', file_name: 'eligible.csv', deleted_at: '2026-05-20T00:00:00.000Z' },
      { id: 32, title: 'Historical Quiz', file_name: 'historical.csv', deleted_at: '2026-05-20T00:00:00.000Z' },
    ];
    fixtures.trashDeleteResponse = {
      success: true,
      deleted_file_ids: [31],
      retained_items: [{ file_id: 32, title: 'Historical Quiz', reason_code: 'QUESTION_SET_HISTORY_PREVENTS_PERMANENT_DELETE' }],
      physical_file_dispositions: [{ file_id: 31, state: 'retained', reason_code: 'REFERENCE_RACE_GUARD_UNAVAILABLE', physical_file_deleted: false }],
    };

    await act(async () => root.render(<LessonQuestionManager />));
    await act(async () => clickByText(container, 'Trash Bin'));
    await act(async () => clickByText(container, 'Empty Trash'));
    const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="question-manager-deletion-title"]');
    await act(async () => setFieldValue(dialog.querySelector('textarea[name="deletion-reason"]'), 'Remove eligible test trash.'));
    const submit = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Delete All Trash');
    await act(async () => {
      submit.click();
      submit.click();
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/trash', expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ file_ids: [31, 32], reason: 'Remove eligible test trash.' }),
    }));
    expect(global.fetch.mock.calls.filter(([url, options]) => String(url).endsWith('/api/learning-files/trash') && options?.method === 'DELETE')).toHaveLength(1);
    expect(container.textContent).toContain('Trash partially emptied');
    expect(container.textContent).toContain('1 protected item remains');
    expect(container.textContent).toContain('Historical Quiz');
    expect(container.textContent).toContain('1 physical upload file retained on disk');
    expect(container.textContent).toContain('shared or concurrent references cannot be excluded safely');
    expect(container.textContent).not.toContain('Trash emptied');
    expect(container.textContent).not.toContain('Eligible Quiz');
  });

  test('Lesson PDF Preview shows staged generated questions before Push to Game', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-lesson',
      file_name: 'addition-lesson.pdf',
      file_url: '/uploads/addition-lesson.pdf',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'lesson',
      question_count: 1,
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    await act(async () => {
      clickByText(container, 'Preview');
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/77/questions', {
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(document.body.textContent).toContain('Question Review');
    expect(document.body.textContent).toContain('What is 2 + 3?');
    expect(document.body.textContent).toContain('5 (Correct)');
    expect(document.body.textContent).toContain('ready for manual Push to Game');
  });

  test('Lesson Preview keeps persisted partial questions visible while generation is incomplete', async () => {
    fixtures.files = [{
      id: 78,
      title: 'partial-lesson',
      file_name: 'partial-lesson.pptx',
      file_url: '/uploads/partial-lesson.pptx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'lesson',
      question_count: 5,
      requested_question_count: 20,
      generation_status: 'partial_failed',
      generation_stage: 'partial_failed',
      generation_completed_count: 5,
      generation_remaining_count: 15,
      generation_error_code: 'QUESTION_AI_GENERATION_FAILED',
      published: false,
    }];

    await act(async () => root.render(<LessonQuestionManager />));
    await openQuestionFolder(container, 'Grade 1', 'Easy');
    await act(async () => clickByText(container, 'Preview'));

    expect(document.body.textContent).toContain('What is 2 + 3?');
    expect(document.body.textContent).toContain('5 / 20 completed');
    expect(document.body.textContent).toContain('Existing questions are preserved');
    expect(document.body.textContent).toContain('Retry remaining questions');
  });

  test('ignores a late Preview response after switching to another exact question set', async () => {
    fixtures.files = [
      {
        id: 101,
        title: 'Generated A',
        file_name: 'generated-a.pdf',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        file_type: 'lesson',
        content_role: 'question_set',
        source_learning_file_id: 501,
        generation_status: 'ready_for_review',
        generation_stage: 'completed',
        requested_question_count: 5,
        generation_completed_count: 5,
        published: false,
      },
      {
        id: 102,
        title: 'Generated B',
        file_name: 'generated-b.pdf',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        file_type: 'lesson',
        content_role: 'question_set',
        source_learning_file_id: 502,
        generation_status: 'ready_for_review',
        generation_stage: 'completed',
        requested_question_count: 5,
        generation_completed_count: 5,
        published: false,
      },
    ];

    await act(async () => root.render(<LessonQuestionManager />));
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    const baseFetch = global.fetch;
    const pending = {};
    global.fetch = jest.fn((url, options = {}) => {
      const match = String(url).match(/\/api\/learning-files\/(101|102)\/questions$/);
      if (match) {
        return new Promise((resolve) => {
          pending[Number(match[1])] = resolve;
        });
      }
      return baseFetch(url, options);
    });

    const previewButtons = Array.from(container.querySelectorAll('button')).filter((button) => button.textContent.includes('Preview'));
    expect(previewButtons).toHaveLength(2);
    await act(async () => previewButtons[0].dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => previewButtons[1].dispatchEvent(new MouseEvent('click', { bubbles: true })));

    await act(async () => pending[102](await okJson({
      file: fixtures.files[1],
      validation: { is_valid: true, invalid_question_count: 0 },
      review_fingerprint: 'review-b',
      questions: [{ id: 1021, question: 'Question belonging to B', options: ['1', '2', '3', '4'], correct_answer: '1' }],
    })));
    expect(document.body.textContent).toContain('Question belonging to B');

    await act(async () => pending[101](await okJson({
      file: fixtures.files[0],
      validation: { is_valid: true, invalid_question_count: 0 },
      review_fingerprint: 'review-a',
      questions: [{ id: 1011, question: 'Late question belonging to A', options: ['1', '2', '3', '4'], correct_answer: '1' }],
    })));
    expect(document.body.textContent).toContain('Question belonging to B');
    expect(document.body.textContent).not.toContain('Late question belonging to A');
  });

  test('requires the final question card in the inner Preview scroll container before Approve', async () => {
    fixtures.files = [buildReviewRequiredFile()];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');
    await act(async () => {
      clickByText(container, 'Preview');
    });

    const approveButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Approve');
    const previewBody = document.body.querySelector('.generated-questions-preview-body');
    const finalQuestionCard = Array.from(document.body.querySelectorAll('.generated-question-card')).at(-1);
    expect(previewBody.tabIndex).toBe(0);
    expect(previewBody.getAttribute('role')).toBe('region');
    expect(previewBody.getAttribute('aria-label')).toBe('Questions to review');
    expect(document.activeElement).toBe(previewBody);
    const pageDown = new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true });
    previewBody.dispatchEvent(pageDown);
    expect(pageDown.defaultPrevented).toBe(false);
    expect(approveButton.disabled).toBe(true);
    expect(finalQuestionCard).toBeTruthy();
    expect(previewObservers).toHaveLength(1);
    expect(previewObservers[0].options.root).toBe(previewBody);
    expect(previewObservers[0].target).toBe(finalQuestionCard);
    expect(document.body.querySelector('input[type="checkbox"]')).toBeNull();

    await act(async () => {
      previewObservers[0].callback([{ target: finalQuestionCard, isIntersecting: true }]);
    });
    expect(approveButton.disabled).toBe(false);

    await act(async () => {
      clickByText(document.body, 'Close');
      clickByText(container, 'Preview');
    });
    const reopenedApproveButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Approve');
    expect(reopenedApproveButton.disabled).toBe(true);
  });

  test('shows structured fixed-question validation feedback and disables Push to Game for an invalid set', async () => {
    fixtures.files = [{
      id: 77,
      title: 'three-choice-fixed-document',
      file_name: 'three-choice-fixed-document.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: false,
        invalid_question_count: 1,
        publication_eligibility: { eligible: false, code: 'STRUCTURAL_VALIDATION_FAILED', message: 'Review and correct this question set before Push to Game.' },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    const pushButton = Array.from(container.querySelectorAll('button')).find((button) => (
      button.textContent.includes('Push to Game') || button.textContent.includes('Not Eligible for Game')
    ));
    expect(pushButton.disabled).toBe(true);

    await act(async () => {
      clickByText(container, 'Preview');
    });

    expect(document.body.textContent).toContain('Question Review');
    expect(document.body.textContent).toContain('Needs Correction');
    expect(document.body.textContent).toContain('Exactly four answer choices are required.');
  });

  test('does not turn legacy Topic scope diagnostics into Preview blockers', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-with-subtraction.docx',
      file_name: 'addition-with-subtraction.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: {
          eligible: false,
          code: 'QUESTION_TOPIC_MISMATCH',
          message: 'Question 2 conflicts with selected Topic: Basic Addition.',
        },
      },
      preview_validation: {
        is_valid: true,
        invalid_question_count: 0,
        scope_validation: {
          isValid: false,
          code: 'QUESTION_TOPIC_MISMATCH',
          question_errors: [{
            source_index: 2,
            code: 'QUESTION_TOPIC_MISMATCH',
            message: 'Question 2 conflicts with selected Topic: Basic Addition.',
          }],
        },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');
    await act(async () => {
      clickByText(container, 'Preview');
    });

    const previewCards = document.body.querySelectorAll('.generated-question-card');
    expect(previewCards[1].classList).toContain('valid');
    expect(previewCards[1].textContent).not.toContain('Question 2 conflicts with selected Topic: Basic Addition.');
  });

  test('keeps optional source metadata informational when a Fixed Question source has composite headings', async () => {
    fixtures.files = [{
      id: 77,
      title: 'grade-1-foundations.docx',
      file_name: 'grade-1-foundations.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      document_topic: 'Basic Addition, Subtraction, Shapes, and Place Value',
      math_topic: 'Shapes',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    expect(container.textContent).not.toContain('Unknown topic');
    const pushButton = Array.from(container.querySelectorAll('button')).find((button) => (
      button.textContent.includes('Not Eligible for Game') || button.textContent.includes('Push to Game')
    ));
    expect(pushButton.disabled).toBe(false);
    expect(pushButton.textContent).toContain('Push to Game');

    await act(async () => {
      clickByText(container, 'Preview');
    });

    expect(document.body.textContent).not.toContain('Source topic metadata (optional): Shapes');
    expect(document.body.textContent).not.toContain('Source document topic (informational): Basic Addition, Subtraction, Shapes, and Place Value');
    expect(document.body.textContent).toContain('Game Publication: Eligible — Ready for Game');
    expect(document.body.textContent).not.toContain('Needs Correction');
    expect(document.body.textContent).toContain('ready for manual Push to Game');
    expect(document.body.querySelector('.generated-questions-preview-header')).toBeTruthy();
    expect(document.body.querySelector('.generated-questions-preview-body')).toBeTruthy();
    expect(document.body.querySelector('.generated-questions-preview-footer')).toBeTruthy();
    expect(document.body.querySelector('.generated-questions-preview-footer').textContent).toContain('Download Source');
    expect(document.body.querySelector('.generated-questions-preview-footer').textContent).toContain('Close');
  });

  test('does not expose a legacy deterministic Topic conflict as a publication blocker', async () => {
    fixtures.files = [{
      id: 77,
      title: 'uncontrolled-topic.docx',
      file_name: 'uncontrolled-topic.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: {
          eligible: false,
          code: 'DETERMINISTIC_SCOPE_CONFLICT',
          message: 'Question 4 conflicts with selected Topic: Basic Addition.',
        },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    expect(container.textContent).not.toContain('Question 4 conflicts with selected Topic: Basic Addition.');
    const pushButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Push to Game'));
    expect(pushButton.disabled).toBe(false);
  });

  test('keeps Push to Game available for a valid single-topic Fixed Question document', async () => {
    fixtures.files = [{
      id: 77,
      title: 'basic-addition.docx',
      file_name: 'basic-addition.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      document_topic: 'Basic Addition',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    const pushButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Push to Game'));
    expect(pushButton.disabled).toBe(false);

    await act(async () => {
      clickByText(container, 'Preview');
    });

    expect(document.body.textContent).toContain('Game Publication: Eligible — Ready for Game');
  });

  test('uses an explicit fixed-header, scrollable-body, fixed-footer Preview shell', async () => {
    fixtures.files = [{
      id: 77,
      title: 'preview-layout.docx',
      file_name: 'preview-layout.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      document_topic: 'Basic Addition',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
      file_url: '/uploads/preview-layout.docx',
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');
    await act(async () => {
      clickByText(container, 'Preview');
    });

    const modal = document.body.querySelector('.generated-questions-preview-modal');
    expect(modal.querySelector('.generated-questions-preview-header')).toBeTruthy();
    expect(modal.querySelector('.generated-questions-preview-body')).toBeTruthy();
    expect(modal.querySelector('.generated-questions-preview-footer')).toBeTruthy();
    expect(modal.querySelector('.generated-questions-preview-footer').textContent).toContain('Download Source');
    expect(modal.querySelector('.generated-questions-preview-footer').textContent).toContain('Close');

    const downloadButton = Array.from(modal.querySelectorAll('button')).find((button) => button.textContent.includes('Download Source'));
    const closeButton = Array.from(modal.querySelectorAll('button')).find((button) => button.textContent === 'Close');
    expect(downloadButton.disabled).toBe(false);

    const originalCreateObjectURL = window.URL.createObjectURL;
    const originalRevokeObjectURL = window.URL.revokeObjectURL;
    window.URL.createObjectURL = jest.fn(() => 'blob:pr67-test');
    window.URL.revokeObjectURL = jest.fn();
    const anchorClick = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await act(async () => {
      downloadButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(anchorClick).toHaveBeenCalledTimes(1);
    const downloadCall = global.fetch.mock.calls.find(([url]) => String(url).includes('/download'));
    expect(downloadCall?.[0]).toBe('/api/learning-files/77/download');
    expect(downloadCall?.[1]).toEqual({ headers: { Authorization: 'Bearer lesson-manager-token' } });
    anchorClick.mockRestore();
    window.URL.createObjectURL = originalCreateObjectURL;
    window.URL.revokeObjectURL = originalRevokeObjectURL;

    await act(async () => {
      closeButton.click();
    });
    expect(document.body.querySelector('.generated-questions-preview-modal')).toBeNull();
  });

  test('ports Preview to the viewport and restores the dashboard scroll position after Close', async () => {
    fixtures.files = [{
      id: 77,
      title: 'viewport-preview.docx',
      file_name: 'viewport-preview.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      document_topic: 'Basic Addition',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
      file_url: '/uploads/viewport-preview.docx',
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    const pageContent = container.querySelector('.page-content');
    pageContent.scrollTop = 215;
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    await act(async () => {
      clickByText(container, 'Preview');
    });

    const previewBackdrop = document.body.querySelector('.generated-questions-preview-backdrop');
    const previewBody = document.body.querySelector('.generated-questions-preview-body');
    const firstQuestion = previewBody.querySelector('.generated-question-card');

    expect(previewBackdrop.parentElement).toBe(document.body);
    expect(document.body.classList.contains('modal-scroll-locked')).toBe(true);
    expect(pageContent.classList.contains('modal-scroll-locked')).toBe(true);
    expect(pageContent.scrollTop).toBe(215);
    expect(previewBody.scrollTop).toBe(0);
    expect(firstQuestion.querySelector('strong').textContent).toBe('1. What is 2 + 3?');

    await act(async () => {
      Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Close').click();
    });

    expect(document.body.classList.contains('modal-scroll-locked')).toBe(false);
    expect(pageContent.classList.contains('modal-scroll-locked')).toBe(false);
    expect(pageContent.scrollTop).toBe(215);
  });

  test('resets Preview body scroll position when reopening or switching files', async () => {
    fixtures.files = [
      {
        id: 77,
        title: 'preview-one.docx',
        file_name: 'preview-one.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        document_topic: 'Basic Addition',
        math_topic: 'Basic Addition',
        file_type: 'fixed_questions',
        published: false,
        file_url: '/uploads/preview-one.docx',
      },
      {
        id: 78,
        title: 'preview-two.docx',
        file_name: 'preview-two.docx',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        document_topic: 'Basic Addition',
        math_topic: 'Basic Addition',
        file_type: 'fixed_questions',
        published: false,
        file_url: '/uploads/preview-two.docx',
      },
    ];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    const previewButtons = Array.from(container.querySelectorAll('button')).filter((button) => button.textContent.includes('Preview'));
    expect(previewButtons).toHaveLength(2);

    await act(async () => {
      previewButtons[0].click();
    });

    let previewBody = document.body.querySelector('.generated-questions-preview-body');
    expect(previewBody.scrollTop).toBe(0);
    expect(Array.from(previewBody.querySelectorAll('.generated-question-card strong')).map((heading) => heading.textContent)).toEqual([
      '1. What is 2 + 3?',
      '2. Question 2 for preview 77',
      '3. Question 3 for preview 77',
      '4. Question 4 for preview 77',
      '5. Question 5 for preview 77',
    ]);
    previewBody.scrollTop = 180;

    await act(async () => {
      Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Close').click();
    });
    expect(document.body.querySelector('.generated-questions-preview-modal')).toBeNull();

    await act(async () => {
      previewButtons[0].click();
    });
    previewBody = document.body.querySelector('.generated-questions-preview-body');
    expect(previewBody.scrollTop).toBe(0);
    expect(previewBody.querySelector('.generated-question-card strong').textContent).toBe('1. What is 2 + 3?');
    previewBody.scrollTop = 180;

    await act(async () => {
      Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Close').click();
    });
    expect(document.body.querySelector('.generated-questions-preview-modal')).toBeNull();

    await act(async () => {
      previewButtons[1].click();
    });
    expect(document.body.textContent).toContain('preview-two.docx');
    previewBody = document.body.querySelector('.generated-questions-preview-body');
    expect(previewBody.scrollTop).toBe(0);
    expect(previewBody.querySelector('.generated-question-card strong').textContent).toBe('1. What is 2 + 3?');
  });

  test('Push to Game activates the staged file only after the button is clicked', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-quiz',
      file_name: 'addition-quiz.json',
      file_url: '/uploads/addition-quiz.json',
      grade_level: 'Grade 1',
      difficulty: 'Medium',
      math_topic: 'Addition',
      file_type: 'fixed_questions',
      published: false,
      validation_summary: {
        is_valid: true,
        invalid_question_count: 0,
        publication_eligibility: { eligible: true, code: 'ELIGIBLE', message: 'Eligible for Game publication.' },
      },
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await openQuestionFolder(container, 'Grade 1', 'Normal');

    expect(container.textContent).toContain('Pending');
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/questions/publish/77'), expect.anything());

    await act(async () => {
      clickByText(container, 'Push to Game');
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/questions/publish/77', {
      method: 'POST',
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(container.textContent).toContain('Active in Game');
  });

  test('shows persisted ready-for-review and publish lifecycle states without treating them as active', async () => {
    fixtures.files = [{
      id: 88,
      title: 'fractions-lesson',
      generated_question_set_name: 'fractions-lesson — Generated Questions',
      source_lesson: 'fractions.pdf',
      file_name: 'fractions.pdf',
      grade_level: 'Grade 3',
      difficulty: 'Medium',
      math_topic: 'Fractions',
      file_type: 'lesson',
      question_count: 3,
      generation_status: 'ready_for_review',
      publish_status: 'staged',
      lifecycle: { label: 'Ready for Review', tone: 'review', publishLabel: 'Staged' },
      published: false,
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    const gradeThreeCard = Array.from(container.querySelectorAll('.fixed-question-folder'))
      .find((card) => card.querySelector('.system-grade-button')?.textContent.includes('Grade 3'));
    await act(async () => {
      gradeThreeCard.querySelector('.system-grade-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      Array.from(gradeThreeCard.querySelectorAll('.system-difficulty-button'))
        .find((button) => button.textContent.trim() === 'Normal')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.textContent).toContain('Ready for Review');
    expect(container.textContent).toContain('Pending');
    expect(container.textContent).not.toContain('Staged');
    expect(container.textContent).toContain('Source Lesson: fractions.pdf');
    expect(container.textContent).not.toContain('Active in Game');
  });

  test('renders a failed AI set as not generated with its persistent recovery explanation', async () => {
    fixtures.files = [{
      id: 89,
      title: 'failed-presentation',
      file_name: 'failed-presentation.pptx',
      grade_level: 'Grade 3',
      difficulty: 'Normal',
      file_type: 'lesson',
      question_count: 0,
      generation_status: 'failed',
      generation_error_code: 'QUESTION_AI_GENERATION_FAILED',
      publish_status: 'staged',
      lifecycle: {
        label: 'Failed',
        tone: 'failed',
        publishLabel: 'Not Generated',
        failureLabel: 'Question AI is unavailable. Retry after the service is restored.',
      },
      published: false,
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    const gradeThreeCard = Array.from(container.querySelectorAll('.fixed-question-folder'))
      .find((card) => card.querySelector('.system-grade-button')?.textContent.includes('Grade 3'));
    await act(async () => {
      gradeThreeCard.querySelector('.system-grade-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      Array.from(gradeThreeCard.querySelectorAll('.system-difficulty-button'))
        .find((button) => button.textContent.trim() === 'Normal')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const failedRow = Array.from(container.querySelectorAll('tbody tr'))
      .find((row) => row.textContent.includes('failed-presentation'));
    expect(failedRow).toBeTruthy();
    expect(failedRow.textContent).toContain('Failed');
    expect(failedRow.textContent).toContain('Not Generated');
    expect(failedRow.textContent).toContain('Question AI is unavailable. Retry after the service is restored.');
    expect(failedRow.textContent).not.toContain('Pending');
  });

  test('failed historical lesson retry with no source link asks for re-upload instead of using the question-set ID', async () => {
    fixtures.files = [{
      id: 89,
      title: 'failed-presentation',
      file_name: 'failed-presentation.pptx',
      grade_level: 'Grade 4',
      difficulty: 'Easy',
      file_type: 'lesson',
      question_count: 0,
      requested_question_count: 20,
      generation_status: 'failed',
      generation_error_code: 'QUESTION_AI_GENERATION_FAILED',
      source_learning_file_id: null,
      publish_status: 'staged',
      published: false,
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    const gradeFourCard = Array.from(container.querySelectorAll('.fixed-question-folder'))
      .find((card) => card.querySelector('.system-grade-button')?.textContent.includes('Grade 4'));
    await act(async () => {
      gradeFourCard.querySelector('.system-grade-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      Array.from(gradeFourCard.querySelectorAll('.system-difficulty-button'))
        .find((button) => button.textContent.trim() === 'Easy')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const failedSet = container.querySelector('.file-preview-trigger');
    await act(async () => {
      failedSet.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      clickByText(document.body, 'Re-upload lesson');
    });

    const retryModal = getUploadModal();
    expect(retryModal).toBeTruthy();
    expect(retryModal.querySelector('input[type="file"]')).toBeTruthy();
    expect(retryModal.querySelector('button[type="submit"]').textContent).toContain('Upload File');
    expect(retryModal.textContent).toContain('no linked lesson source');
    expect(getUploadModalSelects()[0].value).toBe('Grade 4');
    expect(getUploadModalSelects()[1].value).toBe('Easy');
    expect(retryModal.querySelector('input[name="expected_question_count"]').value).toBe('20');
    expect(global.fetch.mock.calls.some(([url]) => /lesson-sources\/89\/generate/.test(String(url)))).toBe(false);
  });

  test('failed lesson retry uses only the explicit linked lesson-source ID', async () => {
    fixtures.files = [{
      id: 89,
      title: 'failed-presentation',
      file_name: 'failed-presentation.pptx',
      grade_level: 'Grade 4',
      difficulty: 'Easy',
      file_type: 'lesson',
      question_count: 0,
      requested_question_count: 20,
      generation_status: 'failed',
      source_learning_file_id: 801,
      publish_status: 'staged',
      published: false,
    }];

    await act(async () => root.render(<LessonQuestionManager />));
    const gradeFourCard = Array.from(container.querySelectorAll('.fixed-question-folder'))
      .find((card) => card.querySelector('.system-grade-button')?.textContent.includes('Grade 4'));
    await act(async () => gradeFourCard.querySelector('.system-grade-button').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => {
      Array.from(gradeFourCard.querySelectorAll('.system-difficulty-button'))
        .find((button) => button.textContent.trim() === 'Easy')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const failedSet = container.querySelector('.file-preview-trigger');
    expect(failedSet).toBeTruthy();
    await act(async () => failedSet.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => clickByText(document.body, 'Retry'));

    const retryModal = getUploadModal();
    expect(retryModal).toBeTruthy();
    expect(retryModal.querySelector('input[type="file"]')).toBeNull();
    expect(retryModal.querySelector('input[name="expected_question_count"]').value).toBe('20');
    expect(global.fetch.mock.calls.some(([url]) => /lesson-sources\/\d+\/generate/.test(String(url)))).toBe(false);

    await act(async () => {
      retryModal.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(global.fetch.mock.calls.some(([url, options]) => (
      String(url).endsWith('/api/learning-files/lesson-sources/801/generate') && options.method === 'POST'
    ))).toBe(true);
    expect(global.fetch.mock.calls.some(([url, options]) => (
      String(url).endsWith('/api/learning-files/lesson-sources/89/generate') && options.method === 'POST'
    ))).toBe(false);
  });

  test('partial failed lesson without a source link offers a new upload and preserves the old set', async () => {
    fixtures.files = [{
      id: 90,
      title: 'partial-presentation',
      file_name: 'partial-presentation.pptx',
      grade_level: 'Grade 4',
      difficulty: 'Easy',
      file_type: 'lesson',
      question_count: 5,
      requested_question_count: 20,
      generation_completed_count: 5,
      generation_remaining_count: 15,
      generation_status: 'partial_failed',
      source_learning_file_id: null,
      publish_status: 'staged',
      published: false,
    }];

    await act(async () => root.render(<LessonQuestionManager />));
    const gradeFourCard = Array.from(container.querySelectorAll('.fixed-question-folder'))
      .find((card) => card.querySelector('.system-grade-button')?.textContent.includes('Grade 4'));
    await act(async () => gradeFourCard.querySelector('.system-grade-button').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => {
      Array.from(gradeFourCard.querySelectorAll('.system-difficulty-button'))
        .find((button) => button.textContent.trim() === 'Easy')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const partialSet = container.querySelector('.file-preview-trigger');
    expect(partialSet).toBeTruthy();
    await act(async () => partialSet.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await act(async () => clickByText(document.body, 'Retry remaining questions'));

    const retryModal = getUploadModal();
    expect(retryModal.querySelector('input[type="file"]')).toBeTruthy();
    expect(retryModal.textContent).toContain('no linked lesson source');
    expect(retryModal.textContent).toContain('existing questions remain unchanged');
    expect(fixtures.files.some((file) => file.id === 90 && file.question_count === 5)).toBe(true);
    expect(global.fetch.mock.calls.some(([url]) => /lesson-sources\/90\/generate/.test(String(url)))).toBe(false);
  });

  test('Delete removes a staged upload from the table', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-quiz',
      file_name: 'addition-quiz.json',
      file_url: '/uploads/addition-quiz.json',
      grade_level: 'Grade 1',
      difficulty: 'Medium',
      math_topic: 'Addition',
      file_type: 'fixed_questions',
      published: false,
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await openQuestionFolder(container, 'Grade 1', 'Normal');

    await act(async () => {
      clickByText(container, 'Delete');
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="question-manager-deletion-title"]');
    await act(async () => setFieldValue(dialog.querySelector('textarea[name="deletion-reason"]'), 'Required QA deletion reason.'));
    await act(async () => clickByText(dialog, 'Delete Question Set'));

    const request = global.fetch.mock.calls.find(([url, options]) => String(url).includes('/api/learning-files/77') && options?.method === 'DELETE');
    expect(JSON.parse(request[1].body).reason).toBe('Required QA deletion reason.');

    expect(container.textContent).not.toContain('addition-quiz');
  });

  test('keeps the Lesson Manager mounted while a delete refreshes in place', async () => {
    fixtures.files = [{
      id: 77,
      title: 'addition-quiz',
      file_name: 'addition-quiz.json',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      published: false,
    }];
    const originalFetch = global.fetch;
    let learningFilesRequests = 0;
    let resolveRefresh;
    global.fetch = jest.fn((url, options = {}) => {
      if (String(url).endsWith('/api/learning-files') && !options.method) {
        learningFilesRequests += 1;
        if (learningFilesRequests === 2) {
          return new Promise((resolve) => {
            resolveRefresh = () => resolve(okJson([]));
          });
        }
      }
      return originalFetch(url, options);
    });

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    await act(async () => {
      clickByText(container, 'Delete');
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-labelledby="question-manager-deletion-title"]');
    await act(async () => {
      setFieldValue(dialog.querySelector('textarea[name="deletion-reason"]'), 'Required QA deletion reason.');
      clickByText(dialog, 'Delete Question Set');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resolveRefresh).toBeDefined();
    expect(container.querySelector('.question-folder-panel')).toBeTruthy();
    expect(container.querySelector('.dashboard-inline-loading')).toBeNull();

    await act(async () => {
      resolveRefresh();
    });
  });

  test('shows a truthful empty state without static question rows', async () => {
    fixtures.files = [];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    expect(container.textContent).toContain('No question files available yet.');
    expect(container.querySelectorAll('.drive-table tbody tr')).toHaveLength(1);
    expect(container.textContent).not.toContain('addition-quiz');
  });

  test('fixed system folder cards filter files by grade and difficulty without leaving the structure', async () => {
    fixtures.files = [
      {
        id: 77,
        title: 'addition-quiz',
        file_name: 'addition-quiz.json',
        file_url: '/uploads/addition-quiz.json',
        grade_level: 'Grade 1',
        difficulty: 'Easy',
        math_topic: 'Basic Addition',
        file_type: 'fixed_questions',
        published: false,
        uploaded_at: '2026-06-01T00:00:00.000Z',
      },
      {
        id: 78,
        title: 'medium-quiz',
        file_name: 'medium-quiz.json',
        grade_level: 'Grade 1',
        difficulty: 'Medium',
        math_topic: 'Addition',
        file_type: 'fixed_questions',
        published: true,
      },
      {
        id: 79,
        title: 'grade-two-easy',
        file_name: 'grade-two-easy.json',
        grade_level: 'Grade 2',
        difficulty: 'Easy',
        math_topic: 'Shapes',
        file_type: 'fixed_questions',
        published: false,
      },
    ];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    expect(container.textContent).toContain('Questions');
    expect(container.textContent).toContain('Selected Folder: Questions');
    expect(container.textContent).toContain('Grade 1');
    expect(container.textContent).toContain('Grade 6');
    expect(container.textContent).not.toContain('Grade1');
    expect(container.textContent).toContain('addition-quiz');
    expect(container.textContent).toContain('medium-quiz');
    expect(container.textContent).toContain('grade-two-easy');

    await act(async () => {
      clickByText(container, 'Grade 1');
    });

    expect(container.textContent).toContain('Selected Folder: Questions / Grade 1');
    expect(container.textContent).toContain('Easy');
    expect(container.textContent).toContain('Normal');
    expect(container.textContent).toContain('Difficult');
    expect(container.textContent).toContain('Grade 6');
    expect(container.textContent).toContain('addition-quiz');
    expect(container.textContent).toContain('medium-quiz');
    expect(container.textContent).not.toContain('grade-two-easy');

    await act(async () => {
      clickByText(container, 'Easy');
    });

    expect(container.textContent).toContain('Selected Folder: Questions / Grade 1 / Easy');
    expect(container.textContent).toContain('Currently Viewing: Grade 1 - Easy');
    expect(container.textContent).toContain('Grade 6');
    expect(container.textContent).toContain('addition-quiz');
    expect(container.textContent).not.toContain('Topic Identifier');
    expect(container.textContent).toContain('Fixed Question File');
    expect(container.textContent).toContain('Pending');
    expect(container.textContent).not.toContain('medium-quiz');
    expect(container.textContent).not.toContain('grade-two-easy');
    expect(container.textContent).toContain('Rename');
    expect(container.textContent).toContain('Preview');
    expect(container.textContent).toContain('Delete');
    expect(container.textContent).toContain('Push to Game');

    await act(async () => {
      clickByText(container, 'Difficult');
    });

    expect(container.textContent).toContain('Selected Folder: Questions / Grade 1 / Difficult');
    expect(container.textContent).toContain('No files available in Grade 1 - Difficult.');
  });

  test('paginates the filtered Question Library and offers a print-safe report', async () => {
    fixtures.files = Array.from({ length: 11 }, (_, index) => ({
      id: index + 100,
      title: `grade-one-easy-${index + 1}`,
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Basic Addition',
      file_type: 'fixed_questions',
      question_count: 5,
      published: false,
    }));

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });

    await openQuestionFolder(container, 'Grade 1', 'Easy');

    expect(container.querySelectorAll('.drive-table tbody tr')).toHaveLength(10);
    expect(container.textContent).toContain('Page 1 of 2');
    expect(container.querySelector('button[aria-label="Print Report"]')).not.toBeNull();
    let opened = false;
    act(() => { opened = openPreparedReport(); });
    expect(opened).toBe(true);
    expect(document.querySelectorAll('#print-report-root .printable-table-report tbody tr')).toHaveLength(11);
  });

  test('uses one multi-field search and keeps single-page Question Library pagination visible', async () => {
    fixtures.files = [{
      id: 211,
      title: 'place-value-review',
      file_name: 'place-value-review.docx',
      grade_level: 'Grade 1',
      difficulty: 'Easy',
      math_topic: 'Place Value',
      file_type: 'fixed_questions',
      question_count: 5,
      published: false,
    }];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    expect(container.querySelectorAll('.folder-file-filters input[type="text"]')).toHaveLength(1);
    expect(container.querySelectorAll('.folder-file-filters select')).toHaveLength(0);
    expect(container.textContent).toContain('Page 1 of 1');
    expect(container.textContent).toContain('Showing 1–1 of 1 records');

    const search = container.querySelector('.folder-file-filters input[type="text"]');
    await act(async () => {
      search.value = 'fixed pending place value';
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('place-value-review');
  });

  test('paginates the Trash Bin and prints every filtered trash row', async () => {
    fixtures.trashFiles = Array.from({ length: 11 }, (_, index) => ({
      id: index + 300,
      title: `deleted-question-set-${index + 1}`,
      deleted_at: '2026-05-20T00:00:00.000Z',
    }));

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'Trash Bin');
    });

    expect(container.querySelectorAll('.drive-table tbody tr')).toHaveLength(10);
    expect(container.textContent).toContain('Page 1 of 2');
    expect(container.querySelector('button[aria-label="Print Report"]')).not.toBeNull();
    let opened = false;
    act(() => { opened = openPreparedReport(); });
    expect(opened).toBe(true);
    expect(document.querySelectorAll('#print-report-root .printable-table-report tbody tr')).toHaveLength(11);
  });

  test('searches Trash with one field and keeps empty pagination visible', async () => {
    fixtures.trashFiles = [];
    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await act(async () => {
      clickByText(container, 'Trash Bin');
    });

    expect(container.querySelectorAll('.trash-file-filters input[type="text"]')).toHaveLength(1);
    expect(container.textContent).toContain('Page 1 of 1');
    expect(container.textContent).toContain('0 records');
  });

  test('shows Approve to each authorized Teacher-scope role from the authoritative review status', async () => {
    const authorizedRoles = [
      { id: 1, role: 'admin', name: 'Admin User' },
      { id: 8, role: 'teacher', name: 'Teacher User' },
      { id: 9, role: 'parent_teacher', name: 'Parent Teacher User' },
    ];

    for (const [index, account] of authorizedRoles.entries()) {
      fixtures.files = [buildReviewRequiredFile({
        validation_summary: {
          ...buildReviewRequiredFile().validation_summary,
          publication_eligibility: {
            eligible: false,
            code: 'STALE_PUBLICATION_SUMMARY',
            message: 'Approval is still required before publication.',
          },
        },
      })];
      localStorage.setItem('loggedInUser', JSON.stringify(account));
      localStorage.setItem('rememberToken', 'lesson-manager-token');

      await act(async () => {
        root.render(<LessonQuestionManager />);
      });
      await openQuestionFolder(container, 'Grade 1', 'Easy');
      await act(async () => {
        clickByText(container, 'Preview');
      });

      const approveButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Approve');
      const editQuestionsButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Edit Questions');
      expect(approveButton).toBeTruthy();
      expect(editQuestionsButton).toBeTruthy();
      expect(editQuestionsButton.disabled).toBe(false);
      expect(approveButton.disabled).toBe(true);
      await markPreviewAsReviewed();
      expect(approveButton.disabled).toBe(false);

      if (account.role === 'parent_teacher') {
        expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/91/questions?scope=teacher', {
          headers: { Authorization: 'Bearer lesson-manager-token' },
        });
      }

      await act(async () => {
        Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Close').click();
      });

      if (index < authorizedRoles.length - 1) {
        await act(async () => {
          root.unmount();
        });
        root = createRoot(container);
      }
    }
  });

  test('shows disabled Approve with structural errors and no reviewed-checkbox control', async () => {
    fixtures.files = [buildReviewRequiredFile({
      validation_summary: {
        is_valid: false,
        invalid_question_count: 1,
        review_eligibility: {
          eligible: false,
          code: 'STRUCTURAL_VALIDATION_FAILED',
          message: 'Review and correct the structural question errors before approval.',
        },
        publication_eligibility: {
          eligible: false,
          code: 'STRUCTURAL_VALIDATION_FAILED',
          message: 'Review and correct this question set before Push to Game.',
        },
      },
    })];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');
    await act(async () => {
      clickByText(container, 'Preview');
    });

    const approveButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Approve');
    expect(approveButton).toBeTruthy();
    expect(approveButton.disabled).toBe(true);
    expect(document.body.querySelector('.question-review-confirmation')).toBeNull();
    expect(document.body.textContent).toContain('Needs Correction');
  });

  test('denies Parent and Student roles before any approval UI can render', async () => {
    const deniedRoles = ['parent', 'student'];

    for (const [index, role] of deniedRoles.entries()) {
      mockNavigate.mockClear();
      localStorage.setItem('loggedInUser', JSON.stringify({ id: index + 20, role, name: `${role} user` }));
      localStorage.setItem('rememberToken', 'lesson-manager-token');

      await act(async () => {
        root.render(<LessonQuestionManager />);
      });

      expect(mockNavigate).toHaveBeenCalledWith('/login');
      expect(container.querySelector('.drive-manager-toolbar')).toBeNull();
      expect(document.body.querySelector('.generated-questions-preview-modal')).toBeNull();

      if (index < deniedRoles.length - 1) {
        await act(async () => {
          root.unmount();
        });
        root = createRoot(container);
      }
    }
  });

  test('requires an explicit review approval before a valid question set can be pushed to the game', async () => {
    fixtures.files = [buildReviewRequiredFile()];

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');

    const pushButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Push to Game'));
    expect(pushButton.disabled).toBe(true);

    await act(async () => {
      clickByText(container, 'Preview');
    });

    expect(document.body.textContent).toContain('Review required before Push to Game.');
    const previewModal = document.body.querySelector('.generated-questions-preview-modal');
    const footerControls = Array.from(previewModal.querySelectorAll('.generated-questions-preview-footer button')).map((button) => button.textContent.trim());
    expect(footerControls).toEqual(['Download Source', 'Approve', 'Close']);
    expect(previewModal.querySelector('[aria-label="Close generated questions preview"]')).toBeNull();
    const approveButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Approve');
    expect(approveButton).toBeTruthy();
    expect(approveButton.disabled).toBe(true);
    await markPreviewAsReviewed();
    expect(approveButton.disabled).toBe(false);
    expect(document.body.querySelector('.question-review-confirmation')).toBeNull();
    await act(async () => {
      approveButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(global.fetch).toHaveBeenCalledWith('/api/learning-files/91/approve', {
      method: 'POST',
      headers: { Authorization: 'Bearer lesson-manager-token' },
    });
    expect(document.body.textContent).toContain('Game Publication: Eligible — Ready for Game');
    expect(document.body.querySelector('.generated-questions-preview-footer').textContent).not.toContain('Approve');
    const refreshedPushButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Push to Game'));
    expect(refreshedPushButton.disabled).toBe(false);
  });

  test('keeps a composite source heading informational after approval of its declared scope', async () => {
    fixtures.files = [buildReviewRequiredFile()];
    fixtures.approvalResponse = () => {
      const approvedFile = buildReviewRequiredFile({
        approval_status: 'approved',
        document_topic: 'Basic Addition, Subtraction',
        validation_summary: {
          ...buildReviewRequiredFile().validation_summary,
          publication_eligibility: {
            eligible: true,
            code: 'ELIGIBLE',
            message: 'Eligible for Game publication.',
          },
        },
      });
      fixtures.files = [approvedFile];
      return okJson({ success: true, learningFile: approvedFile, validation: approvedFile.validation_summary });
    };

    await act(async () => {
      root.render(<LessonQuestionManager />);
    });
    await openQuestionFolder(container, 'Grade 1', 'Easy');
    await act(async () => {
      clickByText(container, 'Preview');
    });

    await markPreviewAsReviewed();

    await act(async () => {
      Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent.trim() === 'Approve').click();
    });

    expect(document.body.textContent).not.toContain('Source document topic (informational): Basic Addition, Subtraction');
    expect(document.body.textContent).toContain('Game Publication: Eligible — Ready for Game');
    expect(document.body.querySelector('.generated-questions-preview-footer').textContent).not.toContain('Approve');
    const pushButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent.includes('Push to Game'));
    expect(pushButton.disabled).toBe(false);
  });
});
