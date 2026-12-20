import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiUrl } from '../api';
import AdminParentChildren from './AdminParentChildren';
import {
  createAdminChildDraft,
  toAdminParentChildrenPayload,
  validateAdminParentChildren,
} from './adminParentChildren.utils';
import { matchesTableSearch, paginateTableRows } from './tableReporting.utils';
import { TablePrintButton } from './TablePrintButton';
import { PrintableTableReport } from './PrintableTableReport';

const emptyDrafts = () => [createAdminChildDraft()];

export default function AdminManagedChildrenPanel({ parentId, sectionRegistry, authHeaders = {} }) {
  const [children, setChildren] = useState([]);
  const [drafts, setDrafts] = useState(emptyDrafts);
  const [draftErrors, setDraftErrors] = useState([]);
  const [formError, setFormError] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [pending, setPending] = useState(null);
  const [confirmation, setConfirmation] = useState('');
  const [removalReason, setRemovalReason] = useState('');
  const [dialogFieldErrors, setDialogFieldErrors] = useState({ reason: '', confirmation: '' });
  const [dialogTouched, setDialogTouched] = useState({ reason: false, confirmation: false });
  const [draftValidation, setDraftValidation] = useState({ pending: false, isValid: false });
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);
  const filteredChildren = useMemo(() => children.filter((child) => matchesTableSearch(
    child,
    searchQuery,
    ['student_name', 'game_student_id', 'grade_level', 'section']
  )), [children, searchQuery]);
  const paginatedChildren = paginateTableRows(filteredChildren, page, 10);
  const printColumns = [
    { header: 'Student Name', value: (row) => row.student_name || 'Unknown' },
    { header: 'Student ID', value: (row) => row.game_student_id || 'Not linked' },
    { header: 'Grade', value: (row) => row.grade_level || 'Not assigned' },
    { header: 'Section', value: (row) => row.section || 'Not assigned' },
  ];

  useEffect(() => {
    if (page !== paginatedChildren.currentPage) setPage(paginatedChildren.currentPage);
  }, [page, paginatedChildren.currentPage]);

  const requestHeaders = { 'Content-Type': 'application/json', ...authHeaders };
  const validateDialogField = (field, value, operation = pending?.operation) => {
    if (field === 'reason') {
      const action = operation === 'permanent' ? 'deletion' : 'removal';
      return String(value || '').trim() ? '' : `Provide a reason for ${action}.`;
    }
    if (field === 'confirmation' && operation === 'permanent') {
      return value === 'DELETE' ? '' : 'Type DELETE to confirm.';
    }
    return '';
  };
  const clearDialogValidation = () => {
    setDialogFieldErrors({ reason: '', confirmation: '' });
    setDialogTouched({ reason: false, confirmation: false });
  };
  const loadChildren = useCallback(async () => {
    if (!parentId) return;
    const response = await fetch(apiUrl(`/api/accounts/${parentId}/children`), { headers: authHeaders });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Unable to load children.');
    setChildren(Array.isArray(payload.children) ? payload.children : []);
  }, [parentId]); // authHeaders are stable values supplied by the authenticated Admin screen.

  useEffect(() => {
    let active = true;
    loadChildren().catch((error) => {
      if (active) setMessage(error.message);
    });
    return () => { active = false; };
  }, [loadChildren]);

  const addChildren = async () => {
    const validation = validateAdminParentChildren(drafts, sectionRegistry);
    setDraftErrors(validation.errors);
    setFormError(validation.formError);
    if (!validation.isValid) return;
    setBusy(true);
    try {
      const response = await fetch(apiUrl(`/api/accounts/${parentId}/children`), {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify({ children: toAdminParentChildrenPayload(drafts) }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Unable to add children.');
      setMessage('Children added successfully.');
      setDrafts(emptyDrafts());
      setDraftErrors([]);
      setFormError('');
      setShowAdd(false);
      await loadChildren();
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  };

  const removeChild = async (permanent) => {
    const reason = removalReason.trim();
    const errors = {
      reason: validateDialogField('reason', removalReason, permanent ? 'permanent' : 'unlink'),
      confirmation: permanent ? validateDialogField('confirmation', confirmation, 'permanent') : '',
    };
    if (!pending || errors.reason || errors.confirmation) {
      setDialogFieldErrors(errors);
      setDialogTouched({ reason: true, confirmation: permanent });
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(apiUrl(`/api/accounts/${parentId}/children/${pending.student_id}${permanent ? '?permanent=true' : ''}`), {
        method: 'DELETE',
        headers: requestHeaders,
        body: JSON.stringify(permanent ? { permanent_confirmation: confirmation, reason } : { reason }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Unable to update this child.');
      setMessage(permanent ? 'Student account permanently deleted.' : 'Child removed successfully.');
      setPending(null);
      setConfirmation('');
      setRemovalReason('');
      clearDialogValidation();
      await loadChildren();
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="form-container-card edit-user-teacher-panel admin-managed-children">
      <div className="admin-parent-children-heading">
        <div>
          <h3>Children ({children.length})</h3>
          <p className="edit-user-helper-text">Manage this Parent’s authoritative child relationships.</p>
        </div>
        <button type="button" className="sts-add-btn semantic-action-add" onClick={() => setShowAdd((value) => !value)}>
          {showAdd ? 'Cancel Add Child' : 'Add Child'}
        </button>
      </div>

      {showAdd && (
        <div className="admin-managed-children-add">
          <AdminParentChildren
            value={drafts}
            onChange={setDrafts}
            sectionRegistry={sectionRegistry}
            errors={draftErrors}
            formError={formError}
            authHeaders={authHeaders}
            onValidationStateChange={setDraftValidation}
          />
          <button type="button" className="update-btn semantic-action-add" disabled={busy || draftValidation.pending || !draftValidation.isValid} onClick={addChildren}>Save Children</button>
        </div>
      )}
      {message && <p className="info-text managed-child-status" role="status">{message}</p>}

      <div className="table-report-controls no-print">
        <label>
          Search children
          <input
            type="search"
            value={searchQuery}
            placeholder="Search name, Student ID, grade, or section..."
            onChange={(event) => { setSearchQuery(event.target.value); setPage(1); }}
          />
        </label>
        <TablePrintButton reportTitle="Parent Children" label="Print Children" showPrintHeading={false} />
      </div>

      {filteredChildren.length === 0 ? <p className="empty-table-msg">{children.length ? 'No children match this search.' : 'No linked children yet.'}</p> : (
        <div className="table-container">
          <table className="sts-data-table" aria-label="Managed Parent children">
            <thead><tr><th>STUDENT NAME</th><th>STUDENT ID</th><th>GRADE</th><th>SECTION</th><th>ACTION</th></tr></thead>
            <tbody>
              {paginatedChildren.rows.map((child) => (
                <tr key={child.student_id}>
                  <td>{child.student_name || 'Unknown'}</td>
                  <td>{child.game_student_id || 'Not linked'}</td>
                  <td>{child.grade_level || 'Not assigned'}</td>
                  <td>{child.section || 'Not assigned'}</td>
                  <td className="managed-child-action-cell">
                    <div className="managed-child-action-group">
                      <button type="button" className="delete-action-btn semantic-action-amber" data-action="unlink-child" onClick={() => { setPending({ ...child, operation: 'unlink' }); setConfirmation(''); setRemovalReason(''); clearDialogValidation(); }}>Remove Child</button>
                      <button type="button" className="delete-action-btn" data-action="delete-student-permanently" onClick={() => { setPending({ ...child, operation: 'permanent' }); setConfirmation(''); setRemovalReason(''); clearDialogValidation(); }}>Delete Student Permanently</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="pagination-row no-print" aria-label="Parent children pagination">
        <span>{paginatedChildren.totalItems === 0 ? '0 records' : `Showing ${paginatedChildren.start} - ${paginatedChildren.end} of ${paginatedChildren.totalItems} records`}</span>
        <button type="button" disabled={paginatedChildren.currentPage === 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous</button>
        <span>Page {paginatedChildren.currentPage} of {paginatedChildren.totalPages}</span>
        <button type="button" disabled={paginatedChildren.currentPage === paginatedChildren.totalPages} onClick={() => setPage((current) => Math.min(paginatedChildren.totalPages, current + 1))}>Next</button>
      </div>
      <PrintableTableReport title="Parent Children" context={searchQuery ? `Search: ${searchQuery}` : 'All linked children'} rows={filteredChildren} columns={printColumns} />

      {pending?.operation === 'unlink' && (
        <div className="managed-child-modal-overlay" role="dialog" aria-modal="true" aria-label="Confirm Remove Child">
          <div className="managed-child-confirmation managed-child-confirmation-modal">
            <div className="managed-child-confirmation-header">
              <div>
                <span className="managed-child-confirmation-eyebrow">Child Relationship</span>
                <h4>Remove Child</h4>
              </div>
              <button type="button" className="managed-child-close-btn" aria-label="Close remove child dialog" onClick={() => { setPending(null); setRemovalReason(''); clearDialogValidation(); }}>×</button>
            </div>
            <p>Remove <strong>{pending.student_name}</strong> from this Parent's child list?</p>
            <div className="managed-child-summary">
              <span>Student ID</span><strong>{pending.game_student_id || 'Not linked'}</strong>
            </div>
            <p className="managed-child-confirmation-detail">Only the Parent relationship will be removed. The Student account, gameplay data, Screen Time, and activity history will be preserved.</p>
            <label htmlFor="managed-child-unlink-reason">Reason for removal *</label>
            <textarea
              id="managed-child-unlink-reason"
              aria-label="Reason for removing this child relationship"
              placeholder="Enter the reason for removing this child..."
              value={removalReason}
              onChange={(event) => {
                const value = event.target.value;
                setRemovalReason(value);
                if (dialogTouched.reason) setDialogFieldErrors((current) => ({ ...current, reason: validateDialogField('reason', value, 'unlink') }));
              }}
              onBlur={() => {
                setDialogTouched((current) => ({ ...current, reason: true }));
                setDialogFieldErrors((current) => ({ ...current, reason: validateDialogField('reason', removalReason, 'unlink') }));
              }}
              aria-invalid={Boolean(dialogFieldErrors.reason)}
              aria-describedby={dialogFieldErrors.reason ? 'managed-child-unlink-reason-error' : undefined}
              maxLength={500}
            />
            {dialogFieldErrors.reason && <p id="managed-child-unlink-reason-error" className="error-text" role="alert">{dialogFieldErrors.reason}</p>}
            <div className="managed-child-modal-actions">
              <button type="button" className="cancel-btn" onClick={() => { setPending(null); setRemovalReason(''); clearDialogValidation(); }}>Cancel</button>
              <button type="button" className="confirm-delete-btn" data-action="confirm-unlink-child" disabled={busy || !removalReason.trim()} onClick={() => removeChild(false)}>{busy ? 'Removing...' : 'Confirm Remove Child'}</button>
            </div>
          </div>
        </div>
      )}
      {pending?.operation === 'permanent' && (
        <div className="managed-child-modal-overlay" role="dialog" aria-modal="true" aria-label="Confirm permanent Student deletion">
          <div className="managed-child-confirmation managed-child-confirmation-modal">
            <div className="managed-child-confirmation-header">
              <div>
                <span className="managed-child-confirmation-eyebrow">Permanent Account Deletion</span>
                <h4>Delete Student Permanently</h4>
              </div>
              <button type="button" className="managed-child-close-btn" aria-label="Close permanent deletion dialog" onClick={() => { setPending(null); setConfirmation(''); setRemovalReason(''); clearDialogValidation(); }}>×</button>
            </div>
            <p>This action is irreversible. Type <strong>DELETE</strong> to continue.</p>
            <div className="managed-child-summary">
              <span>Student</span><strong>{pending.student_name}</strong>
              <span>Student ID</span><strong>{pending.game_student_id || 'Not linked'}</strong>
            </div>
            <p className="managed-child-confirmation-detail">The Student account and dependent gameplay records will be deleted. Sibling Students and the Parent account are not affected.</p>
            <label htmlFor="managed-child-delete-reason">Reason for deletion *</label>
            <textarea
              id="managed-child-delete-reason"
              aria-label="Reason for permanently deleting this Student account"
              placeholder="Enter the reason for permanent deletion..."
              value={removalReason}
              onChange={(event) => {
                const value = event.target.value;
                setRemovalReason(value);
                if (dialogTouched.reason) setDialogFieldErrors((current) => ({ ...current, reason: validateDialogField('reason', value, 'permanent') }));
              }}
              onBlur={() => {
                setDialogTouched((current) => ({ ...current, reason: true }));
                setDialogFieldErrors((current) => ({ ...current, reason: validateDialogField('reason', removalReason, 'permanent') }));
              }}
              aria-invalid={Boolean(dialogFieldErrors.reason)}
              aria-describedby={dialogFieldErrors.reason ? 'managed-child-delete-reason-error' : undefined}
              maxLength={500}
            />
            {dialogFieldErrors.reason && <p id="managed-child-delete-reason-error" className="error-text" role="alert">{dialogFieldErrors.reason}</p>}
            <label htmlFor="managed-child-delete-confirmation">Type DELETE to confirm *</label>
            <input
              id="managed-child-delete-confirmation"
              className="delete-confirmation-input"
              aria-label="Type DELETE to confirm Student deletion"
              placeholder="DELETE"
              value={confirmation}
              onChange={(event) => {
                const value = event.target.value;
                setConfirmation(value);
                if (dialogTouched.confirmation) setDialogFieldErrors((current) => ({ ...current, confirmation: validateDialogField('confirmation', value, 'permanent') }));
              }}
              onBlur={() => {
                setDialogTouched((current) => ({ ...current, confirmation: true }));
                setDialogFieldErrors((current) => ({ ...current, confirmation: validateDialogField('confirmation', confirmation, 'permanent') }));
              }}
              aria-invalid={Boolean(dialogFieldErrors.confirmation)}
              aria-describedby={dialogFieldErrors.confirmation ? 'managed-child-delete-confirmation-error' : undefined}
            />
            {dialogFieldErrors.confirmation && <p id="managed-child-delete-confirmation-error" className="error-text" role="alert">{dialogFieldErrors.confirmation}</p>}
            <div className="managed-child-modal-actions">
              <button type="button" className="cancel-btn" onClick={() => { setPending(null); setConfirmation(''); setRemovalReason(''); clearDialogValidation(); }}>Cancel</button>
              <button type="button" className="confirm-delete-btn" data-action="confirm-delete-student" disabled={busy || confirmation !== 'DELETE' || !removalReason.trim()} onClick={() => removeChild(true)}>{busy ? 'Deleting...' : 'Delete Student Permanently'}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

