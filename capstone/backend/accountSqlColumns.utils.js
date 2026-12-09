'use strict';

const ACCOUNT_PROFILE_COLUMN_NAMES = Object.freeze([
  'id', 'name', 'first_name', 'last_name', 'middle_initial', 'email', 'mobile_number',
  'role', 'parent_id', 'employee_id', 'grade_level', 'section', 'game_student_id',
  'created_at', 'address', 'birthday', 'gender', 'status', 'is_archived',
  'must_change_password', 'temporary_password_issued_at', 'temporary_password_expires_at',
  'current_learning_cycle_started_at', 'current_learning_cycle_version',
  'progress_archived_at', 'progress_archived_by', 'progress_archive_reason', 'screen_time_reset_at',
]);

const columnList = (...groups) => [...new Set(groups.flat())].join(', ');
const withSession = (...columns) => columnList(ACCOUNT_PROFILE_COLUMN_NAMES, columns, ['session_version']);

const ACCOUNT_PROFILE_COLUMNS = columnList(ACCOUNT_PROFILE_COLUMN_NAMES);
const ACCOUNT_PROFILE_WITH_SESSION_COLUMNS = withSession();
const ACCOUNT_LOGIN_COLUMNS = withSession(['password']);
const ACCOUNT_SESSION_COLUMNS = columnList([
  'id', 'name', 'email', 'password', 'role', 'parent_id', 'is_archived', 'must_change_password',
  'temporary_password_issued_at', 'temporary_password_expires_at', 'session_version',
]);
const ACCOUNT_LOGIN_CHALLENGE_COLUMNS = withSession([
  'otp_code_hash', 'otp_purpose', 'otp_attempts', 'otp_sent_at', 'otp_challenge_id', 'otp_expires_at',
]);
const ACCOUNT_LEGACY_LOGIN_COLUMNS = withSession(['otp_code', 'otp_purpose', 'otp_expires_at']);
const ACCOUNT_RESEND_COLUMNS = columnList([
  'id', 'email', 'role', 'is_archived', 'otp_attempts', 'otp_sent_at', 'otp_purpose', 'otp_challenge_id',
]);
const ACCOUNT_RECOVERY_SEND_COLUMNS = columnList(['id', 'email', 'role', 'is_archived', 'otp_sent_at']);
const ACCOUNT_LEGACY_RECOVERY_COLUMNS = columnList([
  'id', 'otp_code', 'otp_expires_at', 'otp_code_hash', 'otp_purpose',
]);
const ACCOUNT_RECOVERY_CHALLENGE_COLUMNS = columnList([
  'id', 'otp_purpose', 'otp_code_hash', 'otp_challenge_id', 'otp_expires_at', 'otp_attempts',
]);
const ACCOUNT_TEMP_PASSWORD_COLUMNS = columnList(['id', 'role', 'is_archived']);
const ACCOUNT_ADMIN_EDIT_COLUMNS = columnList([
  'id', 'email', 'role', 'is_archived', 'name', 'mobile_number', 'address', 'birthday', 'gender',
  'status', 'employee_id', 'parent_id', 'password',
]);
const ACCOUNT_PROFILE_EDIT_COLUMNS = columnList([
  'id', 'email', 'is_archived', 'birthday', 'mobile_number', 'name', 'address', 'gender', 'status',
]);
const ACCOUNT_RELATION_COLUMNS = columnList(['id', 'role']);
module.exports = {
  ACCOUNT_ADMIN_EDIT_COLUMNS,
  ACCOUNT_LEGACY_LOGIN_COLUMNS,
  ACCOUNT_LEGACY_RECOVERY_COLUMNS,
  ACCOUNT_LOGIN_COLUMNS,
  ACCOUNT_LOGIN_CHALLENGE_COLUMNS,
  ACCOUNT_PROFILE_COLUMNS,
  ACCOUNT_PROFILE_EDIT_COLUMNS,
  ACCOUNT_PROFILE_WITH_SESSION_COLUMNS,
  ACCOUNT_RECOVERY_CHALLENGE_COLUMNS,
  ACCOUNT_RECOVERY_SEND_COLUMNS,
  ACCOUNT_RELATION_COLUMNS,
  ACCOUNT_RESEND_COLUMNS,
  ACCOUNT_SESSION_COLUMNS,
  ACCOUNT_TEMP_PASSWORD_COLUMNS,
};
