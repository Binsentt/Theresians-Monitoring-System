import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import RecoveryModeBanner from './RecoveryModeBanner';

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
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ mode: 'pre-026-limited' }),
    });

    await act(async () => {
      root.render(<RecoveryModeBanner />);
    });

    expect(container.textContent).toContain('Temporary recovery mode');
    expect(container.textContent).toContain('Progress saving and new AI insights are paused');
    expect(container.textContent).toContain('Progress stays queued on the game device');
  });

  test('shows no warning when the server reports normal mode', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ mode: 'normal' }),
    });

    await act(async () => {
      root.render(<RecoveryModeBanner />);
    });

    expect(container.textContent).toBe('');
  });

  test('fails closed by showing no misleading availability claim when status is unavailable', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

    await act(async () => {
      root.render(<RecoveryModeBanner />);
    });

    expect(container.textContent).toBe('');
  });
});
