'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'synthetic-hsts-test-secret-value-only';
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
delete process.env.SMTP_FROM;

const mockPool = {
  query: async () => ({ rows: [] }),
  connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
};
const dbPath = require.resolve('./database/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockPool };

const passThrough = () => (_request, _response, next) => next();
const originalLoad = Module._load;
Module._load = function loadWithOfflineServerStubs(request, parent, isMain) {
  if (request === 'bcrypt') return { compare: async () => false, hash: async (value) => `hashed:${value}` };
  if (request === 'cors') return () => passThrough();
  if (request === 'dotenv') return { config: () => ({}) };
  if (request === 'jsonwebtoken') return { sign: () => 'synthetic-token', verify: () => ({ userId: 1, sessionVersion: 0 }) };
  if (request === 'multer') return () => ({ single: passThrough, array: passThrough, fields: passThrough });
  if (request === 'pdf-parse') return async () => ({ text: '' });
  if (request === './lessonTextExtraction') return {
    LessonTextExtractionError: class LessonTextExtractionError extends Error {},
    extractLessonText: async () => '',
    validateLessonDocumentStructure: () => true,
    validateLessonUploadFile: () => true,
  };
  if (request === './emailDelivery.utils') return {
    buildSafeEmailLogDetails: () => ({}),
    getEmailSendTimeoutMs: () => 5,
    sendEmailWithProviders: async () => ({ sent: true, provider: 'test' }),
  };
  if (request === './database/startupSchemaReadiness') return { assertStartupSchemaReady: async () => true };
  if (request === './database/pre026LimitedReadiness') return {
    assertPre026LimitedSchemaReady: async () => true,
    resolvePre026LimitedMode: () => false,
  };
  return originalLoad.call(this, request, parent, isMain);
};

let app;
try {
  ({ app } = require('./server'));
} finally {
  Module._load = originalLoad;
}

test('normal backend responses emit HSTS only for Railway HTTPS requests', async (t) => {
  const server = await new Promise((resolve) => {
    const listeningServer = app.listen(0, '127.0.0.1', () => resolve(listeningServer));
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const url = `http://127.0.0.1:${server.address().port}/__hsts-test-not-found`;
  const secure = await fetch(url, { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(secure.status, 404);
  assert.equal(secure.headers.get('strict-transport-security'), 'max-age=86400');

  const untrustedPlainHttp = await fetch(url);
  assert.equal(untrustedPlainHttp.headers.get('strict-transport-security'), null);

  const ambiguousProto = await fetch(url, { headers: { 'x-forwarded-proto': 'https,http' } });
  assert.equal(ambiguousProto.headers.get('strict-transport-security'), null);
});
