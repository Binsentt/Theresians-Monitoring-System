'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPre026LimitedRouteAllowed,
  getRecoveryCapabilities,
  createPre026LimitedRequestGuard,
} = require('./pre026LimitedAccess');

test('authenticated monitoring and session endpoints are explicitly allowed', () => {
  const allowed = [
    ['GET', '/api/recovery-status'],
    ['GET', '/api/session/validate'],
    ['POST', '/api/session/heartbeat'],
    ['POST', '/api/logout-status'],
    ['POST', '/api/login'],
    ['POST', '/api/login/resend-otp'],
    ['POST', '/api/login/verify-otp'],
    ['POST', '/api/account/initial-password'],
    ['GET', '/api/admin/presence'],
    ['GET', '/api/admin/id-directory'],
    ['GET', '/api/admin/student-accounts?archived=true'],
    ['GET', '/api/accounts'],
    ['GET', '/api/accounts/student-link-eligibility?student_id=91234567'],
    ['GET', '/api/accounts/19/children'],
    ['GET', '/api/user/19'],
    ['GET', '/api/students'],
    ['GET', '/api/students/progress'],
    ['GET', '/api/analytics/overview'],
    ['GET', '/api/analytics/recommendations'],
    ['GET', '/api/students/progress-analysis'],
    ['GET', '/api/student-progress/42'],
    ['GET', '/api/student-progress/lifecycle-summary'],
    ['GET', '/api/parent/children'],
    ['GET', '/api/parent/children/42/quizzes'],
    ['GET', '/api/parent/children/42/topics'],
    ['GET', '/api/top-achievers'],
    ['GET', '/api/leaderboard/top-achievers'],
    ['GET', '/api/activity-logs'],
    ['GET', '/api/playtime/today/42'],
    ['GET', '/api/sections/registry'],
    ['GET', '/api/curriculum/registry'],
    ['GET', '/api/teacher-class-assignments?teacherId=24'],
  ];
  for (const [method, route] of allowed) {
    assert.equal(isPre026LimitedRouteAllowed(method, route), true, method + ' ' + route);
  }
});

test('progress, writes and unreviewed endpoints are denied by default', () => {
  const denied = [
    ['POST', '/api/game/progress'],
    ['POST', '/api/game/progress?legacy=true'],
    ['POST', '/api/game/result'],
    ['POST', '/api/game/result?retry=1'],
    ['POST', '/api/game/activity'],
    ['POST', '/api/activity-logs'],
    ['POST', '/api/playtime/start'],
    ['POST', '/api/playtime/heartbeat'],
    ['POST', '/api/playtime/end'],
    ['POST', '/api/game/leaderboard'],
    ['GET', '/api/game/leaderboard'],
    ['GET', '/api/playtime'],
    ['GET', '/api/playtime/my-children'],
    ['POST', '/api/student-progress/42/ai-insight'],
    ['POST', '/api/accounts'],
    ['POST', '/api/learning-files/4/generate'],
    ['PUT', '/api/accounts/4'],
    ['DELETE', '/api/activity-logs/reset'],
    ['GET', '/api/game/profile/check/not-a-student-id'],
    ['PUT', '/api/user/42'],
    ['PUT', '/api/account/password'],
    ['GET', '/api/parent/children/42/quizzes/extra'],
    ['GET', '/api/announcements'],
    ['GET', '/api/announcements?target_role=admin'],
    ['GET', '/api/game/questions?grade=Grade%204&difficulty=Normal'],
    ['GET', '/api/game/profile/check/123456?parent_id=123456'],
    ['GET', '/api/game/learning-cycle/123456?parent_id=123456'],
    ['POST', '/api/game/parent/validate'],
  ];
  for (const [method, route] of denied) {
    assert.equal(isPre026LimitedRouteAllowed(method, route), false, method + ' ' + route);
  }
});

test('recovery capabilities describe limited and normal mode behavior accurately', () => {
  const limited = getRecoveryCapabilities(true);
  assert.deepEqual(limited, {
    loginAndSessions: true,
    authenticatedMonitoring: true,
    mobileGameOnline: false,
    gameProfileAndQuestionReads: false,
    gameResultAndActivityWrites: false,
    playtimeTracking: false,
    progressSaving: false,
    aiGeneration: false,
    aiCacheWrites: false,
    mobileGameLeaderboard: false,
  });

  const normal = getRecoveryCapabilities(false);
  assert.deepEqual(normal, {
    loginAndSessions: true,
    authenticatedMonitoring: true,
    mobileGameOnline: true,
    gameProfileAndQuestionReads: true,
    gameResultAndActivityWrites: true,
    playtimeTracking: true,
    progressSaving: true,
    aiGeneration: true,
    aiCacheWrites: true,
    mobileGameLeaderboard: true,
  });
});

test('request guard fails closed before parsing blocked API bodies', () => {
  const guard = createPre026LimitedRequestGuard({ enabled: true });
  const events = [];
  const req = { method: 'POST', path: '/api/game/progress', body: undefined };
  const res = {
    headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.code = code; return this; },
    json(value) { this.payload = value; return this; },
  };
  guard(req, res, () => events.push('next'));

  assert.deepEqual(events, []);
  assert.equal(req.body, undefined);
  assert.equal(res.code, 503);
  assert.equal(res.headers['Retry-After'], '60');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.payload.code, 'PRE026_RECOVERY_MAINTENANCE');
});

test('limited mode returns maintenance for unauthenticated announcement reads', () => {
  const guard = createPre026LimitedRequestGuard({ enabled: true });
  const events = [];
  const req = { method: 'GET', path: '/api/announcements?target_role=admin', body: undefined };
  const res = {
    headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.code = code; return this; },
    json(value) { this.payload = value; return this; },
  };
  guard(req, res, () => events.push('next'));

  assert.deepEqual(events, []);
  assert.equal(res.code, 503);
  assert.equal(res.headers['Retry-After'], '60');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.payload.code, 'PRE026_RECOVERY_MAINTENANCE');
});

test('request guard is inert when limited mode is disabled and does not block static routes', () => {
  const disabled = createPre026LimitedRequestGuard({ enabled: false });
  const staticGuard = createPre026LimitedRequestGuard({ enabled: true });
  let calls = 0;
  disabled({ method: 'POST', path: '/api/game/progress' }, {}, () => { calls += 1; });
  disabled({ method: 'GET', path: '/api/announcements?target_role=admin' }, {}, () => { calls += 1; });
  staticGuard({ method: 'GET', path: '/logo192.png' }, {}, () => { calls += 1; });
  assert.equal(calls, 3);
});
