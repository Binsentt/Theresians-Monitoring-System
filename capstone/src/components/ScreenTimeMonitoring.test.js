import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import ScreenTimeMonitoring from './ScreenTimeMonitoring';
import { clearPreparedReport, openPreparedReport } from './PrintReportPortal';

const mockNavigate = jest.fn();

jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}));

jest.mock('./layout/AppLayout', () => ({
  DashboardContainer: ({ main }) => <div>{main}</div>,
  MainContent: ({ children }) => <div>{children}</div>,
  TopBar: ({ children }) => <div>{children}</div>,
  PageContent: ({ children }) => <div>{children}</div>,
  ContentSection: ({ children }) => <section>{children}</section>,
}));

jest.mock('./layout/AnalyticsSidebar', () => ({ activeItem, role }) => (
  <div data-testid="sidebar">{role}:{activeItem}</div>
));
jest.mock('../assets/images/STS_Logo.png', () => 'logo.png');

const jsonResponse = (payload) => Promise.resolve({
  ok: true,
  status: 200,
  json: async () => payload,
});

const playtimePayload = {
  data: [{
    id: 5,
    student_id: 44,
    parent_id: '123456',
    student_name: 'Ava Santos',
    child_name: 'Ava Santos',
    grade_level: 'Grade 3',
    section: 'Section A',
    date_played: '2026-06-01',
    start_time: '2026-06-01T09:00:00.000Z',
    end_time: '2026-06-01T09:30:00.000Z',
    total_playtime_minutes: 30,
    status: 'Completed',
  }],
  pagination: { page: 1, limit: 20, total: 1, pages: 1 },
};

const waitForContent = async (container, text) => {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (container.textContent.includes(text)) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  throw new Error(`Timed out waiting for ${text}`);
};

describe('ScreenTimeMonitoring', () => {
  let container;
  let root;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockNavigate.mockReset();
    localStorage.clear();
    jest.spyOn(window, 'print').mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => clearPreparedReport());
    act(() => {
      root.unmount();
    });
    container.remove();
    delete global.fetch;
    window.print.mockRestore();
    jest.useRealTimers();
  });

  test('admin all-student view fetches Screen Time Monitoring with parent IDs visible', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse(playtimePayload));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await waitForContent(container, 'Ava Santos');

    expect(global.fetch.mock.calls[0][0]).toContain('/api/playtime?');
    expect(global.fetch.mock.calls[0][0]).toContain('lifecycle=active');
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer remember-token');
    expect(container.textContent).toContain('Screen Time Monitoring');
    expect(container.textContent).toContain('Parent ID');
    expect(container.textContent).toContain('Ava Santos');
    expect(container.textContent).toContain('30 min');
    expect(container.textContent).toContain('Completed');
    expect(container.querySelectorAll('.screen-time-filters input')).toHaveLength(1);
    expect(container.querySelector('.screen-time-filters input').placeholder).toContain('name, ID, grade');
    expect(container.querySelector('button[aria-label="Print Filtered Report"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Print Student Record"]')).not.toBeNull();
    const reportToolbar = container.querySelector('.screen-time-results');
    const tableWrapper = container.querySelector('.screen-time-table-wrap');
    expect(reportToolbar).not.toBeNull();
    expect(tableWrapper).not.toBeNull();
    expect(reportToolbar).not.toBe(tableWrapper);
    expect(reportToolbar.querySelector('button[aria-label="Print Filtered Report"]')).not.toBeNull();
    let opened = false;
    act(() => { opened = openPreparedReport(); });
    expect(opened).toBe(true);
    const report = document.querySelector('#print-report-root .printable-table-report');
    expect(report.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(Array.from(report.querySelectorAll('th')).map((header) => header.textContent)).not.toContain('Parent ID');
  });

  test('keeps filtered printing available and produces a truthful no-data report for an authorised empty scope', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse({
      data: [],
      pagination: { page: 1, limit: 10, total: 0, pages: 1 },
    }));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await waitForContent(container, 'No playtime records available yet.');
    await waitForContent(container, 'Page 1 of 1');

    const emptyPagination = container.querySelector('.pagination-row');
    expect(emptyPagination).not.toBeNull();
    expect(emptyPagination.textContent).toContain('0 records');
    expect(emptyPagination.textContent).toContain('Page 1 of 1');
    expect(Array.from(emptyPagination.querySelectorAll('button')).every((button) => button.disabled)).toBe(true);

    const printButton = container.querySelector('button[aria-label="Print Filtered Report"]');
    expect(printButton.disabled).toBe(false);
    await act(async () => {
      printButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    for (let attempt = 0; attempt < 10 && !document.querySelector('#print-report-root'); attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(document.querySelector('#print-report-root .printable-report-empty')?.textContent)
      .toContain('No data available for the selected authorized scope.');
  });

  test('defaults to active Students and can request archived Screen Time history without changing the authorised endpoint', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse(playtimePayload));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await waitForContent(container, 'Ava Santos');

    const viewSelect = Array.from(container.querySelectorAll('select')).find((select) => select.value === 'active' && select.textContent.includes('Archived History'));
    await act(async () => {
      viewSelect.value = 'archived';
      viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitForContent(container, 'Ava Santos');

    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/api/playtime?') && String(url).includes('lifecycle=archived'))).toBe(true);
    expect(container.querySelector('[data-action="archive-all-completed-playtime"]')).toBeNull();
    expect(container.querySelector('[data-action="archive-playtime-record"]')).toBeNull();
    expect(container.querySelector('[data-action="reset-screen-time"]')).toBeNull();
    expect(container.querySelector('[data-action="permanently-delete-playtime-record"]')).not.toBeNull();
  });

  test('admin permanently deletes exactly one archived Screen Time row with preview token, reason, and typed DELETE', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    let permanentCalls = 0;
    global.fetch = jest.fn((url, options = {}) => {
      if (String(url).includes('/permanent-delete-preview')) {
        return jsonResponse({ record_id: 5, target_fingerprint: 'row-fingerprint', preview_token: 'target-bound-token' });
      }
      if (String(url).includes('/permanent-delete')) {
        permanentCalls += 1;
        expect(options.method).toBe('POST');
        expect(JSON.parse(options.body)).toEqual(expect.objectContaining({
          reason: 'Expired local history', confirmation: 'DELETE',
          target_fingerprint: 'row-fingerprint', preview_token: 'target-bound-token',
        }));
        return jsonResponse({ success: true, deleted_record_id: 5 });
      }
      return jsonResponse(playtimePayload);
    });

    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Ava Santos');
    const viewSelect = Array.from(container.querySelectorAll('select')).find((select) => select.textContent.includes('Archived History'));
    await act(async () => {
      viewSelect.value = 'archived';
      viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitForContent(container, 'Ava Santos');
    await act(async () => container.querySelector('[data-action="permanently-delete-playtime-record"]').click());
    expect(document.body.textContent).toContain('Permanently Delete Archived Screen Time Record');
    const reason = document.querySelector('#screen-time-deletion-reason');
    const confirmation = document.querySelector('#screen-time-deletion-confirmation');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(reason, 'Expired local history');
      reason.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(confirmation, 'DELETE');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector('.screen-time-deletion-dialog').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(permanentCalls).toBe(1);
  });

  test('paginates the authorised Screen Time records after server filtering', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse({
      data: Array.from({ length: 10 }, (_, index) => ({
        ...playtimePayload.data[0],
        id: index + 10,
        student_name: `Student ${index + 1}`,
        game_student_id: index === 0 ? '001234' : String(100000 + index),
      })),
      pagination: { page: 1, limit: 10, total: 11, pages: 2 },
      summary: { total_records: 11, total_playtime_seconds: 19260, playing_count: 4 },
    }));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await waitForContent(container, 'Student 1');

    expect(container.querySelectorAll('.screen-time-table tbody tr')).toHaveLength(10);
    expect(container.textContent).toContain('Page 1 of 2');
    const tableWrapper = container.querySelector('.screen-time-table-wrap');
    const pagination = container.querySelector('.pagination-row');
    expect(Array.from(container.querySelectorAll('.screen-time-table-wrap, .pagination-row'))[0]).toBe(tableWrapper);
    expect(Array.from(container.querySelectorAll('.screen-time-table-wrap, .pagination-row')).at(-1)).toBe(pagination);
    const summaryValues = Object.fromEntries(Array.from(container.querySelectorAll('.screen-time-summary-card')).map((card) => [
      card.querySelector('span').textContent,
      card.querySelector('strong').textContent,
    ]));
    expect(summaryValues).toEqual({
      Records: '11',
      'Total playtime': '5 hr 21 min',
      'Playing now': '4',
    });
  });

  test('uses one effective duration source for rows and summary fallback', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse({
      data: [
        { ...playtimePayload.data[0], id: 41, student_name: 'Seconds First', total_playtime_seconds: 240, total_playtime_minutes: 99 },
        { ...playtimePayload.data[0], id: 42, student_name: 'Two Sessions', total_playtime_seconds: 60, total_playtime_minutes: 1 },
        { ...playtimePayload.data[0], id: 43, student_name: 'Unknown Duration', total_playtime_seconds: null, total_playtime_minutes: null },
      ],
      pagination: { page: 1, limit: 10, total: 3, pages: 1 },
    }));

    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Seconds First');

    const table = container.querySelector('.screen-time-table');
    expect(table.textContent).toContain('4 min');
    expect(table.textContent).toContain('1 min');
    expect(table.textContent).toContain('Unknown');
    const totalPlaytimeCard = Array.from(container.querySelectorAll('.screen-time-summary-card'))
      .find((card) => card.querySelector('span')?.textContent === 'Total playtime');
    expect(totalPlaytimeCard.querySelector('strong').textContent).toBe('5 min');
  });

  test('refreshes active Playing Now session fields from the server while the page remains open', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    jest.useFakeTimers();
    let requestCount = 0;
    global.fetch = jest.fn(() => {
      requestCount += 1;
      const seconds = requestCount === 1 ? 61 : 121;
      return jsonResponse({
        data: [{
          ...playtimePayload.data[0],
          id: 91,
          start_time: '2026-06-01T09:00:00.000Z',
          end_time: null,
          total_playtime_seconds: seconds,
          status: 'Playing',
        }],
        pagination: { page: 1, limit: 10, total: 1, pages: 1 },
        summary: { total_records: 1, total_playtime_seconds: seconds, playing_count: 1 },
      });
    });

    await act(async () => {
      root.render(<ScreenTimeMonitoring mode="all" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    const row = container.querySelector('.screen-time-table tbody tr');
    expect(requestCount).toBe(1);
    expect(row.textContent).toContain('Playing');
    expect(row.textContent).toContain('1 min');
    const headerIndex = (label) => Array.from(container.querySelectorAll('.screen-time-table thead th'))
      .findIndex((header) => header.textContent.trim() === label);
    expect(row.cells[headerIndex('Start Time')].textContent).not.toBe('-');
    expect(row.cells[headerIndex('End Time')].textContent).toBe('-');

    await act(async () => {
      jest.advanceTimersByTime(15000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestCount).toBe(2);
    expect(container.querySelector('.screen-time-table tbody tr').textContent).toContain('2 min');
    expect(Array.from(container.querySelectorAll('.screen-time-summary-card'))
      .find((card) => card.querySelector('span')?.textContent === 'Playing now')
      .querySelector('strong').textContent).toBe('1');
  });

  test('prepares the full authorised filtered dataset without changing the visible page', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    const allRecords = Array.from({ length: 11 }, (_, index) => ({
      ...playtimePayload.data[0],
      id: index + 1,
      student_name: `Student ${index + 1}`,
      game_student_id: String(100000 + index),
    }));
    global.fetch = jest.fn((url) => jsonResponse({
      data: String(url).includes('limit=200') ? allRecords : allRecords.slice(0, 10),
      pagination: String(url).includes('limit=200')
        ? { page: 1, limit: 200, total: 11, pages: 1 }
        : { page: 1, limit: 10, total: 11, pages: 2 },
    }));
    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await waitForContent(container, 'Student 1');

    await act(async () => {
      container.querySelector('button[aria-label="Print Filtered Report"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitForContent(container, 'Student 11');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelectorAll('.screen-time-table tbody tr')).toHaveLength(10);
    expect(document.querySelectorAll('#print-report-root .printable-table-report tbody tr')).toHaveLength(11);
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('limit=200'))).toBe(true);
    expect(document.querySelector('#print-report-root')).not.toBeNull();
  });

  test('parent child-only view fetches My Child Screen Time without exposing parent ID column', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 19, role: 'parent', name: 'Parent User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse(playtimePayload));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="children" />);
    });
    await waitForContent(container, 'Ava Santos');

    expect(global.fetch.mock.calls[0][0]).toContain('/api/playtime/my-children?');
    expect(container.textContent).toContain('My Child Screen Time');
    expect(container.textContent).toContain('Child Name');
    expect(container.textContent).not.toContain('Parent ID');
    expect(container.textContent).toContain('Ava Santos');
  });

  test.each([
    ['parent', 'Parent User'],
    ['parent_teacher', 'Parent/Teacher User'],
  ])('%s child scope hides archive navigation and every destructive Screen Time action', async (role, name) => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 19, role, name }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse(playtimePayload));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="children" />);
    });
    await waitForContent(container, 'Ava Santos');

    expect(container.textContent).not.toContain('Archived History');
    expect(container.querySelector('[data-action="archive-all-completed-playtime"]')).toBeNull();
    expect(container.querySelector('[data-action="archive-playtime-record"]')).toBeNull();
    expect(container.querySelector('[data-action="reset-screen-time"]')).toBeNull();
    expect(container.querySelector('[data-action="permanently-delete-playtime-record"]')).toBeNull();
  });

  test('parent sessions cannot open the all-student screen time view', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 19, role: 'parent', name: 'Parent User' }));
    global.fetch = jest.fn(() => jsonResponse(playtimePayload));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('sorts students by name and does not render Auto Save as a monitoring status', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse({
      data: [
        { ...playtimePayload.data[0], id: 6, student_name: 'Noah Santos', child_name: 'Noah Santos', status: 'Auto Saved' },
        { ...playtimePayload.data[0], id: 7, student_name: 'Ava Santos', child_name: 'Ava Santos', status: 'Playing' },
      ],
      pagination: { page: 1, limit: 20, total: 2, pages: 1 },
    }));

    act(() => {
      root.render(<ScreenTimeMonitoring mode="all" />);
    });
    await waitForContent(container, 'Noah Santos');

    expect(global.fetch.mock.calls[0][0]).toContain('sort_by=student_name');
    expect(global.fetch.mock.calls[0][0]).not.toContain('sort_order=');
    expect(container.textContent).not.toContain('Order');
    expect(container.textContent).not.toContain('Ascending');
    expect(container.textContent).not.toContain('Descending');
    const dataRows = Array.from(container.querySelectorAll('.screen-time-table tbody tr'));
    expect(dataRows.map((row) => row.children[1]?.textContent)).toEqual(['Ava Santos', 'Noah Santos']);
    expect(container.textContent).not.toContain('Auto Saved');
    expect(container.textContent).not.toContain('Auto Save');
    expect(container.textContent).toContain('Completed');
  });

  test('admin can open an Archive reason dialog for one completed record or the filtered completed set', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn((url) => {
      if (String(url).includes('/deletion-summary')) return jsonResponse({ affected_count: 1, target_ids: [5], target_fingerprint: 'fingerprint' });
      return jsonResponse(playtimePayload);
    });

    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Ava Santos');

    expect(container.querySelector('button[data-action="archive-playtime-record"]')).not.toBeNull();
    expect(container.querySelector('button[data-action="archive-all-completed-playtime"]')).not.toBeNull();
    await act(async () => container.querySelector('button[data-action="archive-playtime-record"]').click());
    expect(document.body.textContent).toContain('Archive Screen Time Record');
    expect(document.body.textContent).toContain('This action archives the record from Screen Time history');
  });

  test('bulk Archive All closes the confirmation and refreshes after the server confirms archival', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    let bulkDeleteCalls = 0;
    global.fetch = jest.fn((url, options = {}) => {
      if (String(url).includes('/deletion-summary')) {
        return jsonResponse({ affected_count: 1, target_ids: [5], target_fingerprint: 'fingerprint' });
      }
      if (String(url).includes('/api/playtime/completed/bulk/archive')) {
        bulkDeleteCalls += 1;
        return jsonResponse({ success: true, archived_count: 1 });
      }
      return jsonResponse(playtimePayload);
    });

    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Ava Santos');
    await act(async () => container.querySelector('button[data-action="archive-all-completed-playtime"]').click());
    expect(document.body.textContent).toContain('Archive Completed Screen Time Records');

    const reason = document.querySelector('#screen-time-deletion-reason');
    const confirmation = document.querySelector('#screen-time-deletion-confirmation');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(reason, 'Remove completed QA history');
      reason.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(confirmation, 'ARCHIVE');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector('.screen-time-deletion-dialog').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

    expect(bulkDeleteCalls).toBe(1);
    expect(document.querySelector('.screen-time-deletion-dialog')).toBeNull();
  });

  test('Screen Time archive validation identifies the missing reason and exact ARCHIVE confirmation as fields are edited', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn((url) => (
      String(url).includes('/deletion-summary')
        ? jsonResponse({ affected_count: 1, target_ids: [5], target_fingerprint: 'fingerprint' })
        : jsonResponse(playtimePayload)
    ));
    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Ava Santos');
    await act(async () => container.querySelector('button[data-action="archive-playtime-record"]').click());

    const dialog = document.querySelector('.screen-time-deletion-dialog');
    const reason = dialog.querySelector('#screen-time-deletion-reason');
    const confirmation = dialog.querySelector('#screen-time-deletion-confirmation');
    await act(async () => dialog.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(confirmation.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.textContent).toContain('Provide a reason for archive.');
    expect(dialog.textContent).toContain('Type ARCHIVE to confirm.');

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(reason, 'Reviewed completed record');
      reason.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(confirmation, 'ARCHIVE');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(reason.getAttribute('aria-invalid')).toBe('false');
    expect(confirmation.getAttribute('aria-invalid')).toBe('false');

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(confirmation, 'archive');
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(confirmation.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.textContent).toContain('Type ARCHIVE to confirm.');
    expect(global.fetch.mock.calls.some(([url, options]) => String(url).endsWith('/archive') && options?.method === 'POST')).toBe(false);
  });

  test('bulk Archive All explains a zero-eligible result and does not send an archive mutation', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    let bulkDeleteCalls = 0;
    global.fetch = jest.fn((url) => {
      if (String(url).includes('/deletion-summary')) {
        return jsonResponse({
          visible_count: 2,
          affected_count: 0,
          eligible_count: 0,
          preserved_count: 2,
          target_ids: [],
          target_fingerprint: 'empty',
        });
      }
      if (String(url).includes('/api/playtime/completed/bulk/archive')) {
        bulkDeleteCalls += 1;
        return jsonResponse({ success: true, deleted_count: 0 });
      }
      return jsonResponse(playtimePayload);
    });

    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Ava Santos');
    await act(async () => container.querySelector('button[data-action="archive-all-completed-playtime"]').click());

    expect(document.body.textContent).toContain('2 visible records');
    expect(document.body.textContent).toContain('No eligible completed Screen Time records can be archived.');
    const confirmButton = document.querySelector('.screen-time-deletion-dialog button[type="submit"]');
    expect(confirmButton.disabled).toBe(true);
    await act(async () => document.querySelector('.screen-time-deletion-dialog').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(bulkDeleteCalls).toBe(0);
  });

  test('active enrolled students expose Reset Screen Time instead of Delete', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => jsonResponse({
      ...playtimePayload,
      data: [{ ...playtimePayload.data[0], id: 9, status: 'Completed', student_is_archived: false, student_progress_archived_at: null, screen_time_delete_eligible: false }],
    }));
    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Ava Santos');
    expect(container.querySelector('[data-action="reset-screen-time"]')).not.toBeNull();
    expect(container.querySelector('[data-action="delete-playtime-record"]')).toBeNull();
    await act(async () => container.querySelector('[data-action="reset-screen-time"]').click());
    expect(document.body.textContent).toContain('Reason for reset');
    expect(document.body.textContent).not.toContain('This action archives the record');
  });
  test('failed Screen Time requests show unavailable summaries instead of false zero totals', async () => {
    localStorage.setItem('loggedInUser', JSON.stringify({ id: 1, role: 'admin', name: 'Admin User' }));
    localStorage.setItem('rememberToken', 'remember-token');
    global.fetch = jest.fn(() => Promise.reject(new Error('temporary network failure')));

    act(() => root.render(<ScreenTimeMonitoring mode="all" />));
    await waitForContent(container, 'Unable to load screen time records right now.');

    const summaryValues = [...container.querySelectorAll('.screen-time-summary-card strong')]
      .map((value) => value.textContent);
    expect(summaryValues).toEqual(['Unavailable', 'Unavailable', 'Unavailable']);
    expect(container.textContent).toContain('Screen Time records unavailable; the request failed.');
    expect(container.querySelector('.screen-time-results span').textContent).toBe('Record count unavailable');
    expect(container.textContent).not.toContain('0 records');
    expect(container.textContent).not.toContain('No playtime records available yet.');
  });

});
