import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import ActivityLog from './ActivityLog';
import { clearPreparedReport, openPreparedReport } from './PrintReportPortal';
import { RecoveryModeContext } from './RecoveryModeContext';

const jsonResponse = (payload) => Promise.resolve({
  ok: true,
  json: async () => payload,
});

const waitForActivityText = async (container, text) => {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (container.textContent.includes(text)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  throw new Error(`Timed out waiting for ${text}`);
};

describe('ActivityLog table', () => {
  let container;
  let root;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.setItem('token', 'activity-log-token');
    jest.spyOn(window, 'print').mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => clearPreparedReport());
    window.print.mockRestore();
    act(() => {
      root.unmount();
    });
    container.remove();
    delete global.fetch;
  });

  test('renders the activity columns with the external Student ID', async () => {
    global.fetch = jest.fn(() => jsonResponse({
      data: [{
        id: 1,
        student_id: 44,
        game_student_id: '001234',
        student_name: 'Ava Santos',
        grade_level: 'Grade 3',
        current_quest: 'Fractions Gate',
        activity_timestamp: '2026-05-27T08:30:00.000Z',
        total_play_time: 125,
        section: 'Section A',
        save_status: 'saved',
      }],
      pagination: { total: 1, pages: 1, current_page: 1 },
    }));

    await act(async () => {
      root.render(<ActivityLog role="admin" limit={10} />);
    });

    const headers = Array.from(container.querySelectorAll('.al-table th')).map((header) => header.textContent.trim());
    expect(headers).toEqual(['Student Name', 'Student ID', 'Grade', 'Time', 'Activity']);
    expect(container.textContent).toContain('Ava Santos');
    expect(container.textContent).toContain('001234');
    expect(container.textContent).toContain('Fractions Gate');
    expect(container.textContent).not.toContain('2m 5s');
    expect(container.querySelector('button[aria-label="Print Filtered Activity Log"]')).not.toBeNull();
    let opened = false;
    act(() => { opened = openPreparedReport(); });
    expect(opened).toBe(true);
    const report = document.querySelector('#print-report-root .printable-table-report');
    expect(report.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(report.textContent).toContain('May 27, 2026');
    expect(report.querySelector('tbody tr td').textContent).toMatch(/^May 27, 2026\s+.+/);
    expect(headers).not.toContain('Section');
    expect(headers).not.toContain('Save Status');
    expect(headers).not.toContain('Progress');
  });

  test('uses a Student Activity print label for an eight-digit Student ID search', async () => {
    global.fetch = jest.fn(() => jsonResponse({
      data: [{
        id: 1,
        student_id: 44,
        game_student_id: '12345678',
        student_name: 'Ava Santos',
        grade_level: 'Grade 3',
        current_quest: 'Fraction Forest',
      }],
      pagination: { total: 1, pages: 1, current_page: 1 },
    }));

    await act(async () => {
      root.render(<ActivityLog role="admin" limit={10} />);
    });
    const search = container.querySelector('#search-input');
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      valueSetter.call(search, '12345678');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    expect(container.querySelector('button[aria-label="Print Student Activity"]')).not.toBeNull();
  });

  test('does not let an older debounced search response overwrite the latest filtered rows', async () => {
    let resolveOlderSearch;
    global.fetch = jest.fn((url) => {
      const value = String(url);
      if (value.includes('search=grade+2')) {
        return jsonResponse({
          data: [{ id: 2, student_name: 'Latest Grade Two', grade_level: 'Grade 2', current_quest: 'Tutorial' }],
          pagination: { total: 1, pages: 1, current_page: 1 },
        });
      }
      if (value.includes('search=grade')) {
        return new Promise((resolve) => { resolveOlderSearch = resolve; });
      }
      return jsonResponse({ data: [], pagination: { total: 0, pages: 1, current_page: 1 } });
    });

    await act(async () => {
      root.render(<ActivityLog role="admin" limit={10} />);
    });
    const search = container.querySelector('#search-input');
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    await act(async () => {
      valueSetter.call(search, 'Grade');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(resolveOlderSearch).toEqual(expect.any(Function));

    await act(async () => {
      valueSetter.call(search, 'Grade 2');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await waitForActivityText(container, 'Latest Grade Two');

    await act(async () => {
      resolveOlderSearch({
        ok: true,
        json: async () => ({
          data: [{ id: 1, student_name: 'Stale Grade One', grade_level: 'Grade 1', current_quest: 'Tutorial' }],
          pagination: { total: 1, pages: 1, current_page: 1 },
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Latest Grade Two');
    expect(container.textContent).not.toContain('Stale Grade One');
  });

  test('renders canonical quest payloads without exposing generic website activity descriptions', async () => {
    global.fetch = jest.fn(() => jsonResponse({
      data: [
        {
          id: 1,
          student_id: 44,
          student_name: 'Ava Santos',
          grade_level: 'Grade 3',
          current_quest: 'Tutorial',
          activity_description: 'New Game',
          activity_timestamp: '2026-05-27T08:30:00.000Z',
        },
        {
          id: 2,
          student_id: 44,
          student_name: 'Ava Santos',
          grade_level: 'Grade 3',
          current_quest: 'Teacher House',
          activity_description: 'Load Game',
          activity_timestamp: '2026-05-27T08:31:00.000Z',
        },
        {
          id: 3,
          student_id: 44,
          student_name: 'Ava Santos',
          grade_level: 'Grade 3',
          current_quest: 'Oakleaf Bandit',
          difficulty_level: 'Easy',
          activity_timestamp: '2026-05-27T08:32:00.000Z',
        },
        {
          id: 4,
          student_id: 44,
          student_name: 'Ava Santos',
          grade_level: 'Grade 3',
          activity_description: 'Viewed https://portal.example/admin',
          activity_timestamp: '2026-05-27T08:33:00.000Z',
        },
      ],
      pagination: { total: 4, pages: 1, current_page: 1 },
    }));

    await act(async () => {
      root.render(<ActivityLog role="admin" limit={10} />);
    });

    await waitForActivityText(container, 'Oakleaf Bandit');
    expect(container.textContent).toContain('Tutorial');
    expect(container.textContent).toContain('Teacher House');
    expect(container.textContent).toContain('Oakleaf Bandit — Easy');
    expect(container.textContent).toContain('No active quest');
    expect(container.textContent).not.toContain('Viewed https://portal.example/admin');
    expect(container.textContent).not.toContain('Load Game');
  });

  test('parent activity logs are fetched for the selected child only', async () => {
    const requestedActivityUrls = [];
    global.fetch = jest.fn((url) => {
      const value = String(url);
      if (value.startsWith('/api/parent/children?')) {
        return jsonResponse({
          children: [
            { student_id: 44, student_name: 'Ava Santos' },
            { student_id: 45, student_name: 'Noah Santos' },
          ],
        });
      }
      if (value.startsWith('/api/activity-logs?')) {
        requestedActivityUrls.push(value);
        return jsonResponse({
          data: [{
            id: 2,
            student_id: 44,
            student_name: 'Ava Santos',
            grade_level: 'Grade 3',
            current_quest: 'Fractions Gate',
            duration_seconds: 60,
          }],
          pagination: { total: 1, pages: 1, current_page: 1 },
        });
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<ActivityLog role="parent" userId={19} limit={10} />);
    });

    expect(container.textContent).toContain('Child');
    expect(container.textContent).toContain('Ava Santos');
    expect(requestedActivityUrls.length).toBeGreaterThan(0);

    // The initial Parent view intentionally includes all linked children. Make
    // an explicit child selection before asserting the child-specific request.
    expect(requestedActivityUrls[0]).not.toContain('student_id=');
    const childFilter = container.querySelector('#child-filter');
    expect(childFilter).not.toBeNull();
    requestedActivityUrls.length = 0;
    await act(async () => {
      childFilter.value = '44';
      childFilter.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(requestedActivityUrls.length).toBeGreaterThan(0);
    expect(requestedActivityUrls.every((url) => url.includes('student_id=44'))).toBe(true);
    expect(requestedActivityUrls.every((url) => url.includes('scope=parent'))).toBe(true);
    expect(requestedActivityUrls.every((url) => !url.includes('parent_id=19'))).toBe(true);
    expect(global.fetch.mock.calls.every(([, options]) => (
      options?.headers?.Authorization === 'Bearer activity-log-token'
    ))).toBe(true);
  });

  test('prints the complete authorised filtered activity dataset without changing the current page', async () => {
    const allRecords = Array.from({ length: 11 }, (_, index) => ({
      id: index + 1,
      student_id: 100 + index,
      game_student_id: String(100000 + index),
      student_name: `Student ${index + 1}`,
      grade_level: 'Grade 3',
      section: 'Section A',
      current_quest: 'Fractions Gate',
      activity_timestamp: `2026-05-${String(index + 1).padStart(2, '0')}T08:30:00.000Z`,
      duration_seconds: 60,
    }));
    global.fetch = jest.fn((url) => jsonResponse({
      data: String(url).includes('limit=200') ? allRecords : allRecords.slice(0, 10),
      pagination: String(url).includes('limit=200')
        ? { total: 11, pages: 1, current_page: 1 }
        : { total: 11, pages: 2, current_page: 1 },
    }));
    await act(async () => {
      root.render(<ActivityLog role="admin" limit={10} />);
    });
    await waitForActivityText(container, 'Student 1');

    await act(async () => {
      container.querySelector('button[aria-label="Print Filtered Activity Log"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitForActivityText(container, 'Student 11');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelectorAll('.al-table tbody tr')).toHaveLength(10);
    expect(document.querySelectorAll('#print-report-root .printable-table-report tbody tr')).toHaveLength(11);
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('limit=200'))).toBe(true);
    // The shared portal regression covers browser invocation; this view test
    // verifies the complete authorized dataset reaches that portal.
    expect(document.querySelector('#print-report-root')).not.toBeNull();
  });

  test('offers the typed RESET action only to the Admin Activity Log and refreshes after a successful reset', async () => {
    let listRequests = 0;
    global.fetch = jest.fn((url, options = {}) => {
      if (String(url) === '/api/activity-logs/reset') {
        expect(options.method).toBe('POST');
        expect(JSON.parse(options.body)).toEqual({ confirmation: 'RESET' });
        return jsonResponse({ success: true, deleted_count: 3 });
      }
      if (String(url).startsWith('/api/activity-logs?')) {
        listRequests += 1;
        return jsonResponse({
          data: [{
            id: listRequests,
            student_id: 44,
            student_name: 'Ava Santos',
            grade_level: 'Grade 3',
            current_quest: 'Tutorial',
            activity_timestamp: '2026-05-27T08:30:00.000Z',
          }],
          pagination: { total: 1, pages: 1, current_page: 1 },
        });
      }
      return jsonResponse({});
    });

    await act(async () => {
      root.render(<ActivityLog role="admin" allowActivityReset limit={10} />);
    });
    await waitForActivityText(container, 'Ava Santos');

    const resetButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Activity Log');
    expect(resetButton).not.toBeNull();
    act(() => resetButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog.parentElement.parentElement).toBe(document.body);
    expect(dialog.textContent).toContain('This will permanently delete all Student quest-activity records across all Students; current filters do not limit this reset.');
    expect(dialog.textContent).toContain('Accounts, Student progress, saves, results, playtime, questions, publications, relationships, assignments, and audit logs are not affected.');
    const confirmation = dialog.querySelector('input[name="activity-log-reset-confirmation"]');
    expect(confirmation).not.toBeNull();
    const confirmButton = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Reset Activity Log');
    expect(confirmButton.disabled).toBe(true);

    const resetRequestCountBeforeInvalidSubmit = global.fetch.mock.calls.filter(([url]) => String(url) === '/api/activity-logs/reset').length;
    await act(async () => {
      dialog.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(global.fetch.mock.calls.filter(([url]) => String(url) === '/api/activity-logs/reset')).toHaveLength(resetRequestCountBeforeInvalidSubmit);
    expect(confirmButton.disabled).toBe(true);

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      valueSetter.call(confirmation, 'RESET');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
      confirmation.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(confirmButton.disabled).toBe(false);

    await act(async () => {
      confirmButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(global.fetch.mock.calls.some(([url]) => String(url) === '/api/activity-logs/reset')).toBe(true);
    expect(listRequests).toBe(2);

    await act(async () => {
      root.render(<ActivityLog role="teacher" userId={77} allowActivityReset limit={10} />);
    });
    await waitForActivityText(container, 'Ava Santos');
    expect(Array.from(container.querySelectorAll('button')).some((button) => button.textContent === 'Reset Activity Log')).toBe(false);
  });

  test('limited mode retains activity reads and hides the activity reset mutation', async () => {
    global.fetch = jest.fn(() => jsonResponse({
      data: [{
        id: 91,
        student_id: 44,
        game_student_id: '001234',
        student_name: 'Ava Santos',
        grade_level: 'Grade 3',
        current_quest: 'Fractions Gate',
        activity_timestamp: '2026-05-27T08:30:00.000Z',
      }],
      pagination: { total: 1, pages: 1, current_page: 1 },
    }));

    await act(async () => root.render(
      <RecoveryModeContext.Provider value={{ available: true, isLimitedMode: true }}>
        <ActivityLog role="admin" allowActivityReset limit={10} />
      </RecoveryModeContext.Provider>,
    ));

    expect(container.querySelector('.al-table')).not.toBeNull();
    expect(container.textContent).toContain('Ava Santos');
    expect(Array.from(container.querySelectorAll('button')).some((button) => button.textContent === 'Reset Activity Log')).toBe(false);
    expect(global.fetch.mock.calls.some(([url]) => String(url) === '/api/activity-logs/reset')).toBe(false);
  });

  test('focuses the reset confirmation, traps keyboard focus, and restores focus to its trigger', async () => {
    global.fetch = jest.fn(() => jsonResponse({
      data: [],
      pagination: { total: 0, pages: 1, current_page: 1 },
    }));

    await act(async () => {
      root.render(<ActivityLog role="admin" allowActivityReset limit={10} />);
    });

    const trigger = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Activity Log');
    trigger.focus();
    act(() => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const dialog = document.body.querySelector('[role="dialog"]');
    const confirmation = dialog.querySelector('input[name="activity-log-reset-confirmation"]');
    const cancel = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Cancel');
    const confirmButton = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Reset Activity Log');

    expect(document.activeElement).toBe(confirmation);
    expect(confirmButton.disabled).toBe(true);
    expect(Array.from(dialog.querySelectorAll('input:not(:disabled), button:not(:disabled)'))).toEqual([confirmation, cancel]);
    act(() => {
      cancel.focus();
      cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(confirmation);

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      valueSetter.call(confirmation, 'RESET');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
      confirmation.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(confirmButton.disabled).toBe(false);
    expect(Array.from(dialog.querySelectorAll('input:not(:disabled), button:not(:disabled)'))).toEqual([confirmation, cancel, confirmButton]);
    act(() => {
      confirmButton.focus();
      confirmButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(document.activeElement).toBe(confirmation);

    act(() => cancel.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test('keeps the reset dialog open and announces a failed reset without disabling its controls', async () => {
    global.fetch = jest.fn((url) => {
      if (String(url) === '/api/activity-logs/reset') {
        return Promise.resolve({
          ok: false,
          json: async () => ({ error: 'The activity reset could not be completed.' }),
        });
      }
      return jsonResponse({ data: [], pagination: { total: 0, pages: 1, current_page: 1 } });
    });

    await act(async () => {
      root.render(<ActivityLog role="admin" allowActivityReset limit={10} />);
    });

    const trigger = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Activity Log');
    act(() => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const dialog = document.body.querySelector('[role="dialog"]');
    const confirmation = dialog.querySelector('input[name="activity-log-reset-confirmation"]');
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      valueSetter.call(confirmation, 'RESET');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
      confirmation.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const confirm = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Reset Activity Log');
    await act(async () => {
      confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('The activity reset could not be completed.');
    expect(confirmation.disabled).toBe(false);
    expect(confirm.disabled).toBe(false);
  });
});
