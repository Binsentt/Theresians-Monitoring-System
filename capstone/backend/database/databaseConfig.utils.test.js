const assert = require('node:assert/strict');
const { test } = require('node:test');

const { buildDatabaseConfig } = require('./databaseConfig.utils');

test('local database config uses environment-provided credentials', () => {
  const config = buildDatabaseConfig({
    PGHOST: 'db.local',
    PGUSER: 'app_user',
    PGPASSWORD: 'from-env',
    PGDATABASE: 'theresian_local',
    PGPORT: '15432',
  });

  assert.deepEqual(config, {
    host: 'db.local',
    user: 'app_user',
    password: 'from-env',
    database: 'theresian_local',
    port: 15432,
  });
});

test('local database config does not bundle a password fallback', () => {
  const config = buildDatabaseConfig({});

  assert.equal(config.password, '');
});

test('database URL config refuses TLS without a pinned CA and expected server name', () => {
  assert.throws(() => buildDatabaseConfig({
    DATABASE_URL: 'postgres://example.invalid/theresian',
    DB_SSL: 'true',
  }), /verified database TLS configuration is incomplete/i);
});

test('production database config refuses a disabled TLS flag', () => {
  assert.throws(() => buildDatabaseConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://example.invalid/theresian',
    DB_SSL: 'false',
  }), /TLS is required in production/i);
});

test('connection-string TLS options are rejected to avoid node-postgres SSL precedence ambiguity', () => {
  assert.throws(() => buildDatabaseConfig({
    DATABASE_URL: 'postgres://example.invalid/theresian?sslmode=require',
    DB_SSL: 'true',
    DB_SSL_CA_PATH: 'C:\\synthetic\\ca.pem',
    DB_SSL_CA_SHA256: 'A'.repeat(64),
    DB_SSL_SERVERNAME: 'localhost',
  }), /TLS options must not be embedded in DATABASE_URL/i);
});
