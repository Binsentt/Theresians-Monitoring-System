const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveJwtSecret } = require('./securitySecrets.utils');
const { hashOtpCode } = require('./authChallenge.utils');

test('production rejects a missing JWT secret', () => {
  assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production' }), /JWT_SECRET/);
});

test('production rejects the known placeholder JWT secret', () => {
  assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'change-this-in-production' }), /JWT_SECRET/);
});

test('production rejects a secret shorter than 32 UTF-8 bytes', () => {
  assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'short-test-secret' }), /JWT_SECRET/);
});

test('production accepts a configured synthetic secret with at least 32 UTF-8 bytes', () => {
  const secret = 'synthetic-production-jwt-secret-1234567890';
  assert.equal(resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: secret }), secret);
});

test('non-production keeps the existing local fallback when no secret is configured', () => {
  assert.equal(resolveJwtSecret({ NODE_ENV: 'test' }), 'change-this-in-production');
});
test('default OTP hashing rejects the production development fallback', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalSecret = process.env.JWT_SECRET;
  process.env.NODE_ENV = 'production';
  delete process.env.JWT_SECRET;
  try {
    assert.throws(() => hashOtpCode('123456', 'synthetic-challenge'), /JWT_SECRET/);
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
});