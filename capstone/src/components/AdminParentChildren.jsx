import React, { useEffect, useMemo, useRef, useState } from 'react';
import { apiUrl } from '../api';
import { getSectionsForGrade } from '../sectionRegistry';
import {
  PARENT_CHILD_GRADE_OPTIONS,
  validateGameStudentId,
  validateSchoolStudentId,
} from '../utils/validation.utils';
import { createAdminChildDraft, validateAdminParentChildren } from './adminParentChildren.utils';

const ErrorText = ({ children, id }) => children ? <span id={id} className="error-text" role="alert">{children}</span> : null;
const childValidationProps = (rowErrors, field, errorId, additionalError = false, additionalErrorId = '') => {
  const invalid = Boolean(rowErrors[field] || additionalError);
  const descriptions = [rowErrors[field] ? errorId : '', additionalError ? additionalErrorId : ''].filter(Boolean);
  return {
    className: `sts-input${invalid ? ' error' : ''}`,
    'aria-invalid': invalid,
    'aria-describedby': descriptions.length ? descriptions.join(' ') : undefined,
  };
};
const EMPTY_HEADERS = Object.freeze({});

const localIdError = (operation, studentId) => {
  if (!studentId) return '';
  const result = operation === 'existing'
    ? validateSchoolStudentId(studentId)
    : validateGameStudentId(studentId);
  return result.error || '';
};

export default function AdminParentChildren({
  value = [],
  onChange,
  sectionRegistry,
  errors = [],
  formError = '',
  authHeaders = EMPTY_HEADERS,
  onValidationStateChange,
}) {
  const children = Array.isArray(value) ? value : [];
  const [eligibility, setEligibility] = useState({});
  const [studentDirectory, setStudentDirectory] = useState([]);
  const [studentSearch, setStudentSearch] = useState('');
  const [touchedFields, setTouchedFields] = useState({});
  const validationVersion = useRef(0);

  useEffect(() => {
    let active = true;
    const hasLookupRow = children.some((child) => ['existing', 'link'].includes(String(child?.operation || '').toLowerCase()));
    if (!hasLookupRow) {
      setStudentDirectory([]);
      setStudentSearch('');
      return undefined;
    }
    fetch(apiUrl('/api/admin/id-directory?archived=false'), { headers: authHeaders })
      .then((response) => response.json().catch(() => ({})).then((payload) => {
        if (active && response.ok) setStudentDirectory(Array.isArray(payload?.students) ? payload.students : []);
      }))
      .catch(() => {});
    return () => { active = false; };
  }, [children, authHeaders?.Authorization]);

  useEffect(() => {
    const version = ++validationVersion.current;
    let active = true;
    const initial = {};
    const candidates = [];
    children.forEach((child, index) => {
      const key = child.clientId || String(index);
      const operation = ['existing', 'link'].includes(child.operation) ? child.operation : 'create';
      const studentId = String(child.studentId || '').trim();
      const error = localIdError(operation, studentId);
      if (operation === 'create') initial[key] = { status: 'idle', error: '' };
      else if (!studentId) initial[key] = { status: 'error', error: 'Please fill out this field.' };
      else if (error) initial[key] = { status: 'error', error };
      else {
        initial[key] = { status: 'pending', error: '' };
        candidates.push({ key, operation, studentId });
      }
    });
    setEligibility(initial);

    if (candidates.length === 0) return () => { active = false; };
    const timer = setTimeout(async () => {
      const completed = { ...initial };
      await Promise.all(candidates.map(async ({ key, operation, studentId }) => {
        try {
          const params = new URLSearchParams({ student_id: studentId, operation });
          const response = await fetch(apiUrl(`/api/accounts/student-link-eligibility?${params.toString()}`), {
            headers: authHeaders,
          });
          const payload = await response.json().catch(() => ({}));
          completed[key] = response.ok && payload.available
            ? { status: 'valid', error: '' }
            : { status: 'error', error: payload.error || 'This Student ID is not available.' };
        } catch (_error) {
          completed[key] = { status: 'error', error: 'Unable to validate this Student ID. Try again.' };
        }
      }));
      if (active && validationVersion.current === version) setEligibility(completed);
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [children, authHeaders?.Authorization]);

  useEffect(() => {
    if (!onValidationStateChange) return;
    const states = children.map((child, index) => eligibility[child.clientId || String(index)] || { status: 'idle' });
    onValidationStateChange({
      pending: states.some(({ status }) => status === 'pending'),
      isValid: children.length > 0 && states.every(({ status }) => status === 'valid' || status === 'idle'),
    });
  }, [children, eligibility, onValidationStateChange]);
  const filteredStudentDirectory = useMemo(() => {
    const query = String(studentSearch || '').trim().toLowerCase();
    if (!query) return [];
    return studentDirectory.filter((student) => [
      student.student_id,
      student.student_name,
      student.grade_level,
      student.section,
      student.parent_name,
    ].some((value) => String(value || '').toLowerCase().includes(query))).slice(0, 8);
  }, [studentDirectory, studentSearch]);

  const updateChild = (index, updates) => {
    onChange?.(children.map((child, childIndex) => (
      childIndex === index ? { ...child, ...updates } : child
    )));
  };
  const markFieldTouched = (index, field) => {
    const key = `${children[index]?.clientId || index}:${field}`;
    setTouchedFields((current) => (current[key] ? current : { ...current, [key]: true }));
  };
  const addChild = () => onChange?.([...children, createAdminChildDraft()]);
  const removeChild = (index) => {
    if (children.length <= 1) return;
    onChange?.(children.filter((_, childIndex) => childIndex !== index));
  };
  const liveValidationErrors = validateAdminParentChildren(children, sectionRegistry).errors;

  return (
    <section className="admin-parent-children" aria-labelledby="admin-parent-children-title">
      <div className="admin-parent-children-heading">
        <div>
          <h4 id="admin-parent-children-title">Children *</h4>
          <p>Create or link at least one Student in the same account transaction.</p>
        </div>
        <button type="button" className="sts-add-btn semantic-action-add" data-action="add-child" onClick={addChild}>Add Another Child</button>
      </div>
      {formError && <p className="error-text" role="alert">{formError}</p>}

      {children.map((child, index) => {
        const rowErrors = { ...(errors[index] || {}) };
        const liveErrors = liveValidationErrors[index] || {};
        Object.keys({ ...rowErrors, ...liveErrors }).forEach((field) => {
          const key = `${child.clientId || index}:${field}`;
          if (touchedFields[key]) {
            if (liveErrors[field]) rowErrors[field] = liveErrors[field];
            else delete rowErrors[field];
          }
        });
        const childNumber = index + 1;
        const isLink = child.operation === 'link';
        const isExisting = child.operation === 'existing';
        const sections = getSectionsForGrade(sectionRegistry, child.gradeLevel);
        const eligibilityState = eligibility[child.clientId || String(index)] || { status: 'idle', error: '' };
        const errorId = (field) => `admin-child-${index}-${field}-error`;
        const eligibilityErrorId = `admin-child-${index}-student-id-eligibility-error`;
        return (
          <fieldset className="admin-parent-child-card" key={child.clientId || index}>
            <legend>Child {childNumber}</legend>
            {children.length > 1 && (
              <button
                type="button"
                className="admin-parent-child-remove"
                aria-label={`Remove Child ${childNumber}`}
                onClick={() => removeChild(index)}
              >
                Remove
              </button>
            )}

            <div className="form-group">
              <label htmlFor={`admin-child-${index}-operation`}>Student setup *</label>
              <select
                id={`admin-child-${index}-operation`}
                {...childValidationProps(rowErrors, 'operation', errorId('operation'))}
                aria-label={`Child ${childNumber} account action`}
                value={child.operation}
                onBlur={() => markFieldTouched(index, 'operation')}
                onChange={(event) => {
                  const operation = event.target.value;
                  markFieldTouched(index, 'operation');
                  updateChild(index, { operation, ...(operation === 'create' ? { studentId: '' } : {}) });
                }}
              >
                <option value="create">Create New Student</option>
                <option value="existing">Existing Student</option>
                <option value="link">Link Existing Student</option>
              </select>
              <ErrorText id={errorId('operation')}>{rowErrors.operation}</ErrorText>
            </div>

            {!isLink && (
              <>
                <div className="form-group">
                  <label htmlFor={`admin-child-${index}-first-name`}>First Name *</label>
                  <input id={`admin-child-${index}-first-name`} {...childValidationProps(rowErrors, 'firstName', errorId('first-name'))} aria-label={`Child ${childNumber} first name`} value={child.firstName} onBlur={() => markFieldTouched(index, 'firstName')} onChange={(event) => { markFieldTouched(index, 'firstName'); updateChild(index, { firstName: event.target.value }); }} />
                  <ErrorText id={errorId('first-name')}>{rowErrors.firstName}</ErrorText>
                </div>
                <div className="form-group">
                  <label htmlFor={`admin-child-${index}-middle-initial`}>Middle Initial</label>
                  <input id={`admin-child-${index}-middle-initial`} {...childValidationProps(rowErrors, 'middleInitial', errorId('middle-initial'))} aria-label={`Child ${childNumber} middle initial`} maxLength={2} value={child.middleInitial} onBlur={() => markFieldTouched(index, 'middleInitial')} onChange={(event) => { markFieldTouched(index, 'middleInitial'); updateChild(index, { middleInitial: event.target.value }); }} />
                  <ErrorText id={errorId('middle-initial')}>{rowErrors.middleInitial}</ErrorText>
                </div>
                <div className="form-group">
                  <label htmlFor={`admin-child-${index}-last-name`}>Last Name *</label>
                  <input id={`admin-child-${index}-last-name`} {...childValidationProps(rowErrors, 'lastName', errorId('last-name'))} aria-label={`Child ${childNumber} last name`} value={child.lastName} onBlur={() => markFieldTouched(index, 'lastName')} onChange={(event) => { markFieldTouched(index, 'lastName'); updateChild(index, { lastName: event.target.value }); }} />
                  <ErrorText id={errorId('last-name')}>{rowErrors.lastName}</ErrorText>
                </div>
                <div className="form-group">
                  <label htmlFor={`admin-child-${index}-grade`}>Grade *</label>
                  <select id={`admin-child-${index}-grade`} {...childValidationProps(rowErrors, 'gradeLevel', errorId('grade'))} aria-label={`Child ${childNumber} grade`} value={child.gradeLevel} onBlur={() => markFieldTouched(index, 'gradeLevel')} onChange={(event) => { markFieldTouched(index, 'gradeLevel'); updateChild(index, { gradeLevel: event.target.value, section: '' }); }}>
                    <option value="">Select Grade</option>
                    {PARENT_CHILD_GRADE_OPTIONS.map((grade) => <option key={grade} value={grade}>{grade}</option>)}
                  </select>
                  <ErrorText id={errorId('grade')}>{rowErrors.gradeLevel}</ErrorText>
                </div>
                <div className="form-group">
                  <label htmlFor={`admin-child-${index}-section`}>Section *</label>
                  <select id={`admin-child-${index}-section`} {...childValidationProps(rowErrors, 'section', errorId('section'))} aria-label={`Child ${childNumber} section`} value={child.section} disabled={!child.gradeLevel || sections.length === 0} onBlur={() => markFieldTouched(index, 'section')} onChange={(event) => { markFieldTouched(index, 'section'); updateChild(index, { section: event.target.value }); }}>
                    <option value="">Select Section</option>
                    {sections.map((section) => <option key={section} value={section}>{section}</option>)}
                  </select>
                  <ErrorText id={errorId('section')}>{rowErrors.section}</ErrorText>
                </div>
              </>
            )}

            {child.operation === 'create' && (
              <p className="field-help">Student ID will be generated automatically from the school&rsquo;s existing sequence.</p>
            )}
            {child.operation !== 'create' && (
              <div className="form-group admin-parent-child-id">
                <label htmlFor={`admin-child-${index}-student-id`}>Student ID *</label>
                <label htmlFor={`admin-child-${index}-student-search`} className="field-help">Search existing Students</label>
                <input
                  id={`admin-child-${index}-student-search`}
                  className="sts-input"
                  aria-label={`Search existing Students for Child ${childNumber}`}
                  type="search"
                  placeholder="Search name or Student ID..."
                  value={studentSearch}
                  onChange={(event) => setStudentSearch(event.target.value)}
                />
                {filteredStudentDirectory.length > 0 && (
                  <div className="admin-child-search-results" role="listbox" aria-label={`Student search results for Child ${childNumber}`}>
                    {filteredStudentDirectory.map((student) => (
                      <button
                        type="button"
                        className="admin-child-search-result"
                        key={student.id || student.student_id}
                        onClick={() => {
                          updateChild(index, { studentId: String(student.student_id || '').replace(/[^0-9-]/g, '') });
                          setStudentSearch('');
                        }}
                      >
                        <strong>{student.student_name || 'Unknown Student'}</strong>
                        <span>{student.student_id || 'No Student ID'}{student.grade_level ? ` · ${student.grade_level}` : ''}{student.section ? ` · ${student.section}` : ''}</span>
                      </button>
                    ))}
                  </div>
                )}
                <input
                  id={`admin-child-${index}-student-id`}
                  {...childValidationProps(
                    rowErrors,
                    'studentId',
                    errorId('student-id'),
                    eligibilityState.status === 'error',
                    eligibilityErrorId,
                  )}
                  aria-label={`Child ${childNumber} Student ID`}
                  inputMode="text"
                  maxLength={9}
                  placeholder={isExisting ? '17000087 or 17-000087' : '8-digit Student ID'}
                  value={child.studentId}
                  onBlur={() => markFieldTouched(index, 'studentId')}
                  onChange={(event) => {
                    markFieldTouched(index, 'studentId');
                    updateChild(index, { studentId: event.target.value.replace(/[^0-9-]/g, '').slice(0, 9) });
                  }}
                />
                <span className="field-help">
                  {isExisting
                    ? 'Enter the 8-digit school Student ID; the dash is optional.'
                    : 'Only Students without an active Parent relationship can be linked.'}
                </span>
                <ErrorText id={errorId('student-id')}>{rowErrors.studentId}</ErrorText>
                {eligibilityState.status === 'pending' && <span className="field-help" role="status">Checking Student ID...</span>}
                {eligibilityState.status === 'valid' && <span className="field-help admin-child-availability-success" role="status">Student ID is available.</span>}
                {eligibilityState.status === 'error' && <span id={eligibilityErrorId} className="error-text" role="alert">{eligibilityState.error}</span>}
              </div>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}

