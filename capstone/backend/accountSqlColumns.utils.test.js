'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const columns = require('./accountSqlColumns.utils');

test('account SQL projections are explicit and keep public profile columns free of credential material', () => {
  const profile = columns.ACCOUNT_PROFILE_COLUMNS.split(', ');
  assert.equal(new Set(profile).size, profile.length);
  assert.ok(profile.includes('id'));
  assert.ok(profile.includes('email'));
  assert.ok(profile.includes('role'));
  assert.ok(profile.includes('game_student_id'));
  assert.doesNotMatch(columns.ACCOUNT_PROFILE_COLUMNS, /(^|, )(?:password|otp_[a-z_]+|session_version)(,|$)/i);
  assert.doesNotMatch(Object.values(columns).join('\n'), /SELECT\s+\*/i);
});

test('account query projections include OTP secrets only for OTP verification paths', () => {
  assert.match(columns.ACCOUNT_LOGIN_COLUMNS, /password/);
  assert.doesNotMatch(columns.ACCOUNT_LOGIN_COLUMNS, /otp_/i);
  assert.match(columns.ACCOUNT_LOGIN_CHALLENGE_COLUMNS, /otp_code_hash/);
  assert.match(columns.ACCOUNT_LEGACY_LOGIN_COLUMNS, /otp_code/);
  assert.match(columns.ACCOUNT_RESEND_COLUMNS, /otp_challenge_id/);
  assert.doesNotMatch(columns.ACCOUNT_RECOVERY_SEND_COLUMNS, /password|otp_code|otp_code_hash/i);
});
