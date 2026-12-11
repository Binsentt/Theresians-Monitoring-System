import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { StudentInsightsPanel } from './GroundedAiAnalysis';

const selectStudent = async (select, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

const responseFor = (studentId) => {
  const aiInsight = studentId === '13'
    ? { status: 'no_data', data_level: 'no_data', valid_result_count: 0, message: 'No recorded gameplay for this student.' }
    : {
      status: 'generated',
      data_level: 'sufficient_data',
      valid_result_count: 1,
      insight: {
        performance_insight: 'One synthetic result is available.',
        strengths: [],
        weaknesses: [],
        recommendations: [],
        quest_insights: [{
          canonical_task_id: 'tutorial',
          label: `Synthetic student ${studentId} tutorial`,
          quest_type: 'exploration',
          completion_status: 'completed',
          quiz_status: 'not_required',
          requires_graded_questions: false,
          summary: 'Synthetic navigation evidence.',
        }, {
          canonical_task_id: 'quest_02',
          label: `Synthetic student ${studentId} follow-up quest`,
          quest_type: 'exploration',
          completion_status: 'incomplete',
          quiz_status: 'not_required',
          requires_graded_questions: false,
          summary: 'Synthetic follow-up navigation evidence.',
        }],
      },
    };
  return { ok: true, status: 200, json: async () => ({ aiInsight }) };
};

describe('StudentInsightsPanel quest evidence selection', () => {
  let container;
  let root;
  let originalFetch;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 8, role: 'teacher' }));
    localStorage.setItem('rememberToken', 'synthetic-test-token');
    originalFetch = global.fetch;
    global.fetch = jest.fn(async (url) => {
      const match = String(url).match(/student-progress\/(\d+)/);
      return responseFor(match?.[1] || '13');
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    global.fetch = originalFetch;
  });

  test('switching students replaces prior quest evidence and a no-gameplay student shows no quest cards', async () => {
    await act(async () => root.render(<StudentInsightsPanel
      role="teacher"
      students={[
        { student_id: 11, student_name: 'Synthetic One', game_student_id: 'SYN-001' },
        { student_id: 12, student_name: 'Synthetic Two', game_student_id: 'SYN-002' },
        { student_id: 13, student_name: 'Synthetic Three', game_student_id: 'SYN-003' },
      ]}
    />));

    const select = container.querySelector('select[aria-label="Student Insights student selector"]');
    await selectStudent(select, '11');
    expect(container.textContent).toContain('Synthetic student 11 tutorial');
    expect(Array.from(container.querySelectorAll('.grounded-ai-quest-evidence-item')).map((item) => item.textContent))
      .toEqual(expect.arrayContaining([
        expect.stringContaining('Synthetic student 11 tutorial'),
        expect.stringContaining('Synthetic student 11 follow-up quest'),
      ]));
    const orderedQuestLabels = Array.from(container.querySelectorAll('.grounded-ai-quest-evidence-item'))
      .map((item) => item.textContent);
    expect(orderedQuestLabels[0]).toContain('Synthetic student 11 tutorial');
    expect(orderedQuestLabels[1]).toContain('Synthetic student 11 follow-up quest');

    await selectStudent(select, '12');
    expect(container.textContent).toContain('Synthetic student 12 tutorial');
    expect(container.textContent).not.toContain('Synthetic student 11 tutorial');

    await selectStudent(select, '13');
    expect(container.textContent).toContain('No recorded gameplay for this student.');
    expect(container.querySelector('.grounded-ai-quest-insights')).toBeNull();

    await selectStudent(select, '');
    expect(container.textContent).toContain('Select a student to show grounded insight here.');
    expect(global.fetch.mock.calls.map(([url]) => String(url))).toEqual(expect.arrayContaining([
      expect.stringContaining('/api/student-progress/11'),
      expect.stringContaining('/api/student-progress/12'),
      expect.stringContaining('/api/student-progress/13'),
    ]));
  });
});
