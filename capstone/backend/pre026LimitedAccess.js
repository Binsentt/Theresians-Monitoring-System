'use strict';

const ALLOWED_EXACT_ROUTES = new Set([
  'GET /api/recovery-status',
  'GET /api/session/validate',
  'POST /api/session/heartbeat',
  'POST /api/logout-status',
  'POST /api/login',
  'POST /api/login/resend-otp',
  'POST /api/login/verify-otp',
  'POST /api/account/initial-password',
  'GET /api/admin/presence',
  'GET /api/admin/id-directory',
  'GET /api/admin/student-accounts',
  'GET /api/accounts',
  'GET /api/accounts/student-link-eligibility',
  'GET /api/students',
  'GET /api/students/progress',
  'GET /api/analytics/overview',
  'GET /api/analytics/recommendations',
  'GET /api/students/progress-analysis',
  'GET /api/student-progress/lifecycle-summary',
  'GET /api/parent/children',
  'GET /api/top-achievers',
  'GET /api/leaderboard/top-achievers',
  'GET /api/activity-logs',
  'GET /api/sections/registry',
  'GET /api/curriculum/registry',
  'GET /api/teacher-class-assignments',
]);

const DYNAMIC_ALLOWED_ROUTES = Object.freeze([
  { method: 'GET', expression: /^\/api\/user\/\d+$/ },
  { method: 'GET', expression: /^\/api\/accounts\/\d+\/children$/ },
  { method: 'GET', expression: /^\/api\/student-progress\/\d+$/ },
  { method: 'GET', expression: /^\/api\/parent\/children\/\d+\/quizzes$/ },
  { method: 'GET', expression: /^\/api\/parent\/children\/\d+\/topics$/ },
  { method: 'GET', expression: /^\/api\/playtime\/today\/\d+$/ },
]);

function normalizeLimitedPath(value) {
  const pathOnly = String(value || '').split('?', 1)[0];
  const normalized = pathOnly.replace(/\/+$/, '').toLowerCase();
  return normalized || '/';
}

function isPre026LimitedRouteAllowed(method, path) {
  const normalizedMethod = String(method || '').toUpperCase();
  const normalizedPath = normalizeLimitedPath(path);
  if (ALLOWED_EXACT_ROUTES.has(normalizedMethod + ' ' + normalizedPath)) return true;
  return DYNAMIC_ALLOWED_ROUTES.some((route) =>
    route.method === normalizedMethod && route.expression.test(normalizedPath));
}

function getRecoveryCapabilities(pre026LimitedModeEnabled) {
  const normalMode = !pre026LimitedModeEnabled;
  return {
    loginAndSessions: true,
    authenticatedMonitoring: true,
    mobileGameOnline: normalMode,
    gameProfileAndQuestionReads: normalMode,
    gameResultAndActivityWrites: normalMode,
    playtimeTracking: normalMode,
    progressSaving: normalMode,
    aiGeneration: normalMode,
    aiCacheWrites: normalMode,
    mobileGameLeaderboard: normalMode,
  };
}

function createPre026LimitedRequestGuard({ enabled = false } = {}) {
  return (req, res, next) => {
    if (!enabled) return next();
    const pathname = normalizeLimitedPath(req.path || req.url || '');
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return next();
    if (isPre026LimitedRouteAllowed(req.method, pathname)) return next();
    res.set('Retry-After', '60');
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({
      error: 'This operation is temporarily unavailable during pre-026 recovery.',
      code: 'PRE026_RECOVERY_MAINTENANCE',
    });
  };
}

module.exports = {
  isPre026LimitedRouteAllowed,
  getRecoveryCapabilities,
  createPre026LimitedRequestGuard,
};
