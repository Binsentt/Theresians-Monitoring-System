import React, { createContext, useContext, useEffect, useState } from 'react';
import { apiUrl } from '../api';

const DEFAULT_RECOVERY_STATUS = Object.freeze({
  loaded: true,
  available: true,
  mode: 'normal',
  capabilities: null,
  isLimitedMode: false,
});

const UNVERIFIED_RECOVERY_STATUS = Object.freeze({
  loaded: false,
  available: false,
  mode: 'unknown',
  capabilities: null,
  isLimitedMode: false,
});

export const RecoveryModeContext = createContext(DEFAULT_RECOVERY_STATUS);

export function RecoveryModeProvider({ children }) {
  const [status, setStatus] = useState(UNVERIFIED_RECOVERY_STATUS);

  useEffect(() => {
    let active = true;
    fetch(apiUrl('/api/recovery-status'), {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    }).then(async (response) => {
      if (!response.ok) throw new Error('Recovery status is unavailable.');
      const payload = await response.json();
      if (!['normal', 'pre-026-limited'].includes(payload?.mode)
        || !payload?.capabilities || typeof payload.capabilities !== 'object') {
        throw new Error('Recovery status response is invalid.');
      }
      return payload;
    }).then((payload) => {
      if (active) {
        setStatus({
          loaded: true,
          available: true,
          mode: payload.mode,
          capabilities: payload.capabilities,
          isLimitedMode: payload.mode === 'pre-026-limited',
        });
      }
    }).catch(() => {
      if (active) setStatus({ ...UNVERIFIED_RECOVERY_STATUS, loaded: true });
    });

    return () => { active = false; };
  }, []);

  return (
    <RecoveryModeContext.Provider value={status}>
      {children}
    </RecoveryModeContext.Provider>
  );
}

export function useRecoveryMode() {
  return useContext(RecoveryModeContext);
}
