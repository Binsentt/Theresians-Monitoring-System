import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { LearningCycleResetAction } from './LearningCycleResetAction';

const jsonResponse = (body, status = 200) => Promise.resolve({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('LearningCycleResetAction', () => {
  let container;
  let root;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.clear();
    localStorage.setItem('token', 'reset-test-token');
  });

  afterEach(() => {
    act(() => root.unmount());
    document.querySelectorAll('.learning-cycle-reset-overlay').forEach((overlay) => overlay.remove());
    container.remove();
    delete global.fetch;
  });

  test('requires a custom reason only when Other is selected and allows cancel without a request', async () => {
    global.fetch = jest.fn();
    await act(async () => {
      root.render(<LearningCycleResetAction studentId={44} role="teacher" onReset={jest.fn()} />);
    });
    const openButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Progress');
    await act(async () => openButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const reasonSelect = document.body.querySelector('select[name="learning-cycle-reason"]');
    await act(async () => {
      reasonSelect.value = 'Other';
      reasonSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const submitButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Start New Learning Cycle');
    await act(async () => submitButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.body.textContent).toContain('Provide a reason for Other.');
    expect(global.fetch).not.toHaveBeenCalled();

    const cancelButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Cancel');
    await act(async () => cancelButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('shows Start New Learning Cycle field errors on blur and clears them as the values become valid', async () => {
    global.fetch = jest.fn();
    await act(async () => root.render(<LearningCycleResetAction studentId={44} role="teacher" />));
    await act(async () => container.querySelector('button').click());
    const reason = document.body.querySelector('#learning-cycle-reason');
    await act(async () => reason.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.textContent).toContain('Select a reason for reset.');

    await act(async () => {
      reason.value = 'Other';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const customReason = document.body.querySelector('#learning-cycle-custom-reason');
    expect(customReason.getAttribute('aria-invalid')).toBe('true');
    expect(document.body.textContent).toContain('Provide a reason for Other.');

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(customReason, 'New term');
      customReason.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(customReason.getAttribute('aria-invalid')).toBe('false');
    expect(document.body.textContent).not.toContain('Provide a reason for Other.');
  });

  test('does not bubble the reset reason selector click into a clickable Student Progress row', async () => {
    const rowClick = jest.fn();
    await act(async () => {
      root.render(<div onClick={rowClick}><LearningCycleResetAction studentId={44} role="teacher" onReset={jest.fn()} /></div>);
    });
    const openButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Progress');
    await act(async () => openButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(rowClick).not.toHaveBeenCalled();

    const reasonSelect = document.body.querySelector('select[name="learning-cycle-reason"]');
    await act(async () => reasonSelect.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(rowClick).not.toHaveBeenCalled();
  });

  test('renders the reset dialog in a document-level event boundary so every selector interaction stays out of a clickable row', async () => {
    const rowClick = jest.fn();
    await act(async () => {
      root.render(<div onClick={rowClick}><LearningCycleResetAction studentId={44} role="teacher" onReset={jest.fn()} /></div>);
    });

    const openButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Progress');
    await act(async () => openButton.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    const overlay = document.body.querySelector('.learning-cycle-reset-overlay');
    const reasonSelect = overlay?.querySelector('select[name="learning-cycle-reason"]');
    expect(overlay?.parentElement).toBe(document.body);

    await act(async () => {
      reasonSelect.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      reasonSelect.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      reasonSelect.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      reasonSelect.value = 'New Lesson';
      reasonSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(rowClick).not.toHaveBeenCalled();
    expect(reasonSelect.value).toBe('New Lesson');
  });

  test('shows Resetting and prevents duplicate reset submissions while the mutation is pending', async () => {
    let resolveRequest;
    global.fetch = jest.fn(() => new Promise((resolve) => { resolveRequest = resolve; }));
    await act(async () => {
      root.render(<LearningCycleResetAction studentId={44} role="teacher" onReset={jest.fn()} />);
    });
    const openButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Reset Progress');
    await act(async () => openButton.click());
    const reasonSelect = document.body.querySelector('select[name="learning-cycle-reason"]');
    await act(async () => {
      reasonSelect.value = 'New Lesson';
      reasonSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const submitButton = Array.from(document.body.querySelectorAll('button')).find((button) => button.textContent === 'Start New Learning Cycle');
    await act(async () => submitButton.click());
    expect(document.body.textContent).toContain('Resetting');
    expect(submitButton.disabled).toBe(true);
    await act(async () => resolveRequest(jsonResponse({ success: true })));
  });
});
