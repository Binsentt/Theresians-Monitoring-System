import React, { useEffect, useState } from 'react';
import { apiUrl } from '../api';

export default function RecoveryModeBanner() {
  const [limitedMode, setLimitedMode] = useState(false);

  useEffect(() => {
    let active = true;
    fetch(apiUrl('/api/recovery-status'), {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    }).then(async (response) => {
      if (!response.ok) return null;
      return response.json();
    }).then((payload) => {
      if (active && payload?.mode === 'pre-026-limited') setLimitedMode(true);
    }).catch(() => {
      // An unavailable status endpoint must not claim that a feature is usable.
    });
    return () => { active = false; };
  }, []);

  if (!limitedMode) return null;

  return (
    <aside
      role="status"
      aria-label="Temporary recovery status"
      style={{
        backgroundColor: '#fff4ce',
        borderBottom: '1px solid #e2b93b',
        color: '#332600',
        padding: '0.75rem 1rem',
        textAlign: 'center',
      }}
    >
      <strong>Temporary recovery mode.</strong>{' '}
      Account sign-in and supported monitoring remain available. Progress saving and new AI insights are paused.
      Progress stays queued on the game device until sync is restored. The mobile game leaderboard is unavailable.
    </aside>
  );
}
