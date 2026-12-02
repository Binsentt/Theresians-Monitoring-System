import React from 'react';
import { useRecoveryMode } from './RecoveryModeContext';

export default function RecoveryAvailabilityGate({ children, unavailableMessage }) {
  const { loaded, available, isLimitedMode } = useRecoveryMode();
  if (!loaded) return <div className="route-loading" role="status">Checking service availability...</div>;
  if (!available) {
    return <div className="route-loading" role="status">This feature is unavailable until service status can be confirmed.</div>;
  }
  if (isLimitedMode) {
    return <main className="route-loading" role="status">{unavailableMessage}</main>;
  }
  return children;
}
