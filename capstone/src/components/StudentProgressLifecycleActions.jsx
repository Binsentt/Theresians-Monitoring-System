import React, { useState } from 'react';
import ModalPortal from './ModalPortal';
import { buildScopedApiUrl } from './analyticsEndpoints';
import { buildAuthHeaders } from './session.utils';

const RESET_REASONS = ['New Lesson', 'Completed Current Lesson', 'New Grading Period', 'Testing Data Cleanup', 'Other'];
const stopModalEvent = (event) => event.stopPropagation();

const requestJson = async (path, role, body) => {
  const response = await fetch(buildScopedApiUrl(path, role), {
    method: 'POST',
    headers: { ...buildAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || 'Unable to reset Student progress.');
  return payload;
};

const LifecycleDialog = ({ children, onClose }) => (
  <ModalPortal onClose={onClose}>
    <div
      className="learning-cycle-reset-overlay"
      onPointerDown={(event) => {
        stopModalEvent(event);
        if (event.target === event.currentTarget) onClose();
      }}
      onMouseDown={stopModalEvent}
      onClick={(event) => {
        stopModalEvent(event);
        if (event.target === event.currentTarget) onClose();
      }}
      onChange={stopModalEvent}
      onSubmit={stopModalEvent}
    >
      <div
        className="learning-cycle-reset-dialog"
        role="dialog"
        aria-modal="true"
        onPointerDown={stopModalEvent}
        onMouseDown={stopModalEvent}
        onClick={stopModalEvent}
        onChange={stopModalEvent}
      >
        {children}
      </div>
    </div>
  </ModalPortal>
);

export const StudentProgressResetAction = ({ role, onComplete, label: labelOverride, warning: warningOverride }) => {
  const [open, setOpen] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [affectedCount, setAffectedCount] = useState(null);
  const [reason, setReason] = useState('');
  const [customReason, setCustomReason] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({ reason: '', customReason: '', confirmation: '' });
  const [submitting, setSubmitting] = useState(false);
  const label = labelOverride || 'Reset All';
  const validateReason = (value) => (value ? '' : 'Select a reason for reset.');
  const validateCustomReason = (selectedReason, value) => (
    selectedReason === 'Other' && !String(value || '').trim() ? 'Provide a reason for Other.' : ''
  );
  const validateConfirmation = (value) => (value === 'RESET' ? '' : 'Type RESET to confirm.');

  const close = (force = false) => {
    if (submitting && !force) return;
    setOpen(false);
    setAffectedCount(null);
    setReason('');
    setCustomReason('');
    setConfirmation('');
    setError('');
    setFieldErrors({ reason: '', customReason: '', confirmation: '' });
  };

  const openDialog = async (event) => {
    event.stopPropagation();
    setOpen(true);
    setSummaryLoading(true);
    setError('');
    setFieldErrors({ reason: '', customReason: '', confirmation: '' });
    try {
      const response = await fetch(buildScopedApiUrl('/api/student-progress/lifecycle-summary?operation=reset', role), {
        headers: buildAuthHeaders(),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload?.error || 'Unable to prepare the reset.');
      setAffectedCount(Number(payload.affected_count || 0));
    } catch (requestError) {
      setError(requestError.message || 'Unable to prepare the reset.');
    } finally {
      setSummaryLoading(false);
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    const errors = {
      reason: validateReason(reason),
      customReason: validateCustomReason(reason, customReason),
      confirmation: validateConfirmation(confirmation),
    };
    setFieldErrors(errors);
    if (Object.values(errors).some(Boolean)) return;
    if (affectedCount === null) return setError('Wait for the affected-student count before confirming.');
    setSubmitting(true);
    setError('');
    try {
      const payload = await requestJson('/api/student-progress/bulk/reset', role, {
        reason,
        custom_reason: customReason.trim(),
        expected_count: affectedCount,
        confirmation,
      });
      close(true);
      onComplete?.(payload);
    } catch (requestError) {
      setError(requestError.message || 'Unable to reset authorized Student progress.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <button type="button" className="table-action-button table-reset-action" onPointerDown={stopModalEvent} onMouseDown={stopModalEvent} onClick={openDialog}>
        {label}
      </button>
      {open && (
        <LifecycleDialog onClose={close}>
          <form onSubmit={submit} onPointerDown={stopModalEvent} onClick={stopModalEvent}>
            <h2>{label}</h2>
            <p>{warningOverride || 'Start a fresh learning cycle for all currently authorized active Students.'}</p>
            <p><strong>{summaryLoading ? 'Preparing affected count…' : `${affectedCount ?? 0} Students will be affected.`}</strong></p>
            <label htmlFor="bulk-reset-reason">Reason</label>
            <select
              id="bulk-reset-reason"
              name="bulk-reset-reason"
              value={reason}
              aria-invalid={Boolean(fieldErrors.reason)}
              aria-describedby={fieldErrors.reason ? 'bulk-reset-reason-error' : undefined}
              onPointerDown={stopModalEvent}
              onMouseDown={stopModalEvent}
              onClick={stopModalEvent}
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
              disabled={submitting || summaryLoading}
            >
              <option value="">Select a reason</option>
              {RESET_REASONS.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
            {fieldErrors.reason && <p id="bulk-reset-reason-error" className="learning-cycle-reset-error" role="alert">{fieldErrors.reason}</p>}
            {reason === 'Other' && (
              <>
                <textarea
                  aria-label="Custom reason"
                  value={customReason}
                  aria-invalid={Boolean(fieldErrors.customReason)}
                  aria-describedby={fieldErrors.customReason ? 'bulk-reset-custom-reason-error' : undefined}
                  onPointerDown={stopModalEvent}
                  onMouseDown={stopModalEvent}
                  onClick={stopModalEvent}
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
                {fieldErrors.customReason && <p id="bulk-reset-custom-reason-error" className="learning-cycle-reset-error" role="alert">{fieldErrors.customReason}</p>}
              </>
            )}
            <label htmlFor="bulk-reset-confirmation">Type RESET to confirm</label>
            <input
              id="bulk-reset-confirmation"
              value={confirmation}
              aria-invalid={Boolean(fieldErrors.confirmation)}
              aria-describedby={fieldErrors.confirmation ? 'bulk-reset-confirmation-error' : undefined}
              onPointerDown={stopModalEvent}
              onMouseDown={stopModalEvent}
              onClick={stopModalEvent}
              onChange={(event) => {
                const value = event.target.value;
                setConfirmation(value);
                setFieldErrors((current) => ({ ...current, confirmation: validateConfirmation(value) }));
                setError('');
              }}
              onBlur={() => setFieldErrors((current) => ({
                ...current,
                confirmation: validateConfirmation(confirmation),
              }))}
              disabled={submitting || summaryLoading}
              autoComplete="off"
            />
            {fieldErrors.confirmation && <p id="bulk-reset-confirmation-error" className="learning-cycle-reset-error" role="alert">{fieldErrors.confirmation}</p>}
            {error && <p className="learning-cycle-reset-error" role="alert">{error}</p>}
            <div className="learning-cycle-reset-actions">
              <button type="button" className="secondary-button" onClick={close} disabled={submitting}>Cancel</button>
              <button type="submit" className="table-action-button table-reset-action" disabled={submitting || summaryLoading || affectedCount === null}>
                {submitting ? 'Saving…' : label}
              </button>
            </div>
          </form>
        </LifecycleDialog>
      )}
    </>
  );
};
