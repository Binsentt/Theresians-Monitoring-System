import React, { useState } from 'react';
import ModalPortal from './ModalPortal';
import { buildScopedApiUrl } from './analyticsEndpoints';
import { buildAuthHeaders } from './session.utils';

const RESET_REASONS = [
  'New Lesson',
  'Completed Current Lesson',
  'New Grading Period',
  'Testing Data Cleanup',
  'Other',
];

export const LearningCycleResetAction = ({ studentId, role, onReset, className = 'table-action-button table-reset-action' }) => {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [customReason, setCustomReason] = useState('');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({ reason: '', customReason: '' });
  const [submitting, setSubmitting] = useState(false);

  const validateReason = (value) => (value ? '' : 'Select a reason for reset.');
  const validateCustomReason = (selectedReason, value) => (
    selectedReason === 'Other' && !String(value || '').trim() ? 'Provide a reason for Other.' : ''
  );

  const close = () => {
    if (submitting) return;
    setOpen(false);
    setReason('');
    setCustomReason('');
    setError('');
    setFieldErrors({ reason: '', customReason: '' });
  };

  const submit = async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const errors = {
      reason: validateReason(reason),
      customReason: validateCustomReason(reason, customReason),
    };
    setFieldErrors(errors);
    if (Object.values(errors).some(Boolean)) return;

    setSubmitting(true);
    setError('');
    try {
      const response = await fetch(
        buildScopedApiUrl(`/api/student-progress/${studentId}/reset`, role),
        {
          method: 'POST',
          headers: { ...buildAuthHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason, custom_reason: customReason.trim() }),
        }
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload?.error || 'Unable to start a new learning cycle.');
      setOpen(false);
      setReason('');
      setCustomReason('');
      setFieldErrors({ reason: '', customReason: '' });
      onReset?.(payload);
    } catch (requestError) {
      setError(requestError.message || 'Unable to start a new learning cycle.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className={className}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        Reset Progress
      </button>
      {open && (
        <ModalPortal onClose={close}>
        <div
          className="learning-cycle-reset-overlay"
          onPointerDown={(event) => {
            event.stopPropagation();
            if (event.target === event.currentTarget) close();
          }}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (event.target === event.currentTarget) close();
          }}
          onChange={(event) => event.stopPropagation()}
          onSubmit={(event) => event.stopPropagation()}
        >
          <form
            className="learning-cycle-reset-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="learning-cycle-reset-title"
            onSubmit={submit}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => event.stopPropagation()}
          >
            <h2 id="learning-cycle-reset-title">Start a New Learning Cycle</h2>
            <p>Current learning progress and analytics will restart for this student.</p>
            <p>Historical Screen Time, Activity Log, and gameplay results remain preserved.</p>
            <label htmlFor="learning-cycle-reason">Reason for Reset</label>
            <select
              id="learning-cycle-reason"
              name="learning-cycle-reason"
              value={reason}
              aria-invalid={Boolean(fieldErrors.reason)}
              aria-describedby={fieldErrors.reason ? 'learning-cycle-reason-error' : undefined}
              onPointerDown={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const value = event.target.value;
                setReason(value);
                setFieldErrors((current) => ({
                  ...current,
                  reason: validateReason(value),
                  customReason: validateCustomReason(value, customReason),
                }));
                setError('');
              }}
              onBlur={() => setFieldErrors((current) => ({ ...current, reason: validateReason(reason) }))}
              disabled={submitting}
            >
              <option value="">Select a reason</option>
              {RESET_REASONS.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
            {fieldErrors.reason && <p id="learning-cycle-reason-error" className="learning-cycle-reset-error" role="alert">{fieldErrors.reason}</p>}
            {reason === 'Other' && (
              <>
                <label htmlFor="learning-cycle-custom-reason">Custom reason</label>
                <textarea
                  id="learning-cycle-custom-reason"
                  value={customReason}
                  aria-invalid={Boolean(fieldErrors.customReason)}
                  aria-describedby={fieldErrors.customReason ? 'learning-cycle-custom-reason-error' : undefined}
                  onPointerDown={(event) => event.stopPropagation()}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    const value = event.target.value;
                    setCustomReason(value);
                    setFieldErrors((current) => ({
                      ...current,
                      customReason: validateCustomReason(reason, value),
                    }));
                    setError('');
                  }}
                  onBlur={() => setFieldErrors((current) => ({
                    ...current,
                    customReason: validateCustomReason(reason, customReason),
                  }))}
                  maxLength={1000}
                  disabled={submitting}
                />
                {fieldErrors.customReason && <p id="learning-cycle-custom-reason-error" className="learning-cycle-reset-error" role="alert">{fieldErrors.customReason}</p>}
              </>
            )}
            {error && <p className="learning-cycle-reset-error" role="alert">{error}</p>}
            <div className="learning-cycle-reset-actions">
              <button type="button" className="secondary-button" onClick={close} disabled={submitting}>Cancel</button>
              <button type="submit" className="table-action-button" disabled={submitting} aria-busy={submitting}>
                {submitting ? 'Resetting…' : 'Start New Learning Cycle'}
              </button>
            </div>
          </form>
        </div>
        </ModalPortal>
      )}
    </>
  );
};
