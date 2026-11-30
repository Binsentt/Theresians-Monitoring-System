import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import RecoveryAvailabilityGate from './RecoveryAvailabilityGate';
import { RecoveryModeContext } from './RecoveryModeContext';

describe('RecoveryAvailabilityGate', () => {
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
  });

  test('does not mount disabled feature routes in limited mode', async () => {
    await act(async () => root.render(
      <RecoveryModeContext.Provider value={{ loaded: true, available: true, isLimitedMode: true }}>
        <RecoveryAvailabilityGate unavailableMessage="Screen Time is paused.">
          <div data-testid="feature">Protected feature</div>
        </RecoveryAvailabilityGate>
      </RecoveryModeContext.Provider>,
    ));

    expect(container.textContent).toContain('Screen Time is paused.');
    expect(container.querySelector('[data-testid="feature"]')).toBeNull();
  });

  test('does not mount a feature until mode is verified', async () => {
    await act(async () => root.render(
      <RecoveryModeContext.Provider value={{ loaded: true, available: false, isLimitedMode: false }}>
        <RecoveryAvailabilityGate unavailableMessage="Paused.">
          <div data-testid="feature">Protected feature</div>
        </RecoveryAvailabilityGate>
      </RecoveryModeContext.Provider>,
    ));

    expect(container.textContent).toContain('service status can be confirmed');
    expect(container.querySelector('[data-testid="feature"]')).toBeNull();
  });

  test('mounts the feature when normal mode is confirmed', async () => {
    await act(async () => root.render(
      <RecoveryModeContext.Provider value={{ loaded: true, available: true, isLimitedMode: false }}>
        <RecoveryAvailabilityGate unavailableMessage="Paused.">
          <div data-testid="feature">Protected feature</div>
        </RecoveryAvailabilityGate>
      </RecoveryModeContext.Provider>,
    ));

    expect(container.querySelector('[data-testid="feature"]')?.textContent).toBe('Protected feature');
  });
});
