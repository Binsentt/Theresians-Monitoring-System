import React from 'react';
import { useRecoveryMode } from './RecoveryModeContext';

export default function RecoveryModeBanner() {
  const { isLimitedMode } = useRecoveryMode();

  if (!isLimitedMode) return null;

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
      Website sign-in and supported monitoring remain available. Mobile Game sign-in, Parent ID validation, Student
      profile and learning-cycle lookups, gameplay, progress saves, results, activity submissions, and playtime tracking
      are paused. Existing game saves remain queued on the device until sync resumes; cached insights and recorded monitoring history remain viewable.
    </aside>
  );
}
