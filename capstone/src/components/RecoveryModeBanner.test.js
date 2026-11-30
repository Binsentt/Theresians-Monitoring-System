import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import RecoveryModeBanner from './RecoveryModeBanner';
import { RecoveryModeContext, RecoveryModeProvider, useRecoveryMode } from './RecoveryModeContext';

describe('RecoveryModeBanner', () => {
  let container;
  let root;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete global.fetch;
  });

  test('explains the limited mode and disabled capabilities', async () => {
    await act(async () => {
      root.render(
        <RecoveryModeContext.Provider value={{ isLimitedMode: true }}>
          <RecoveryModeBanner />
        </RecoveryModeContext.Provider>,
      );
    });

    expect(container.textContent).toContain('Temporary recovery mode');
    expect(container.textContent).toContain('Mobile Game sign-in, Parent ID validation, Student profile and learning-cycle lookups');
    expect(container.textContent).toContain('Game progress saves, results, activity submissions');
    expect(container.textContent).toContain('cached insights and recorded monitoring history remain viewable');
  });

  test('shows no warning when the server reports normal mode', async () => {
    await act(async () => {
      root.render(
        <RecoveryModeContext.Provider value={{ isLimitedMode: false }}>
          <RecoveryModeBanner />
        </RecoveryModeContext.Provider>,
      );
    });

    expect(container.textContent).toBe('');
  });

  test('fails closed by showing no misleading availability claim when status is unavailable', async () => {
    await act(async () => {
      root.render(<RecoveryModeContext.Provider value={{ isLimitedMode: false }}><RecoveryModeBanner /></RecoveryModeContext.Provider>);
    });

    expect(container.textContent).toBe('');
  });

  test('loads validated limited-mode capabilities from the status endpoint', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        mode: 'pre-026-limited',
        capabilities: { progressSaving: false, gameResultAndActivityWrites: false },
      }),
    });
    const StatusProbe = () => {
      const status = useRecoveryMode();
      return <span>{status.available ? status.mode : 'unavailable'}</span>;
    };

    await act(async () => root.render(
      <RecoveryModeProvider>
        <RecoveryModeBanner />
        <StatusProbe />
      </RecoveryModeProvider>,
    ));

    expect(container.textContent).toContain('pre-026-limited');
    expect(container.textContent).toContain('Mobile Game sign-in, Parent ID validation, Student profile and learning-cycle lookups');
    expect(container.textContent).toContain('Game progress saves, results, activity submissions');
  });

  test('fails closed when the recovery status response is unavailable or invalid', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ mode: 'pre-026-limited' }) });
    const StatusProbe = () => {
      const status = useRecoveryMode();
      return <span>{status.available ? 'available' : 'unavailable'}</span>;
    };

    await act(async () => root.render(
      <RecoveryModeProvider>
        <RecoveryModeBanner />
        <StatusProbe />
      </RecoveryModeProvider>,
    ));

    expect(container.textContent).toContain('unavailable');
    expect(container.textContent).not.toContain('Temporary recovery mode');
  });
});
