const assert = require('node:assert/strict');
const net = require('node:net');
const { test } = require('node:test');

const { buildDatabaseConfig, buildDatabaseTransportConfig } = require('./databaseConfig.utils');

test('private database transport keeps TLS identity separate from the TCP endpoint', () => {
  const transport = buildDatabaseTransportConfig(
    'postgres://runtime:secret@postgres.railway.internal:5432/railway',
    'localhost',
  );

  assert.match(transport.connectionString, /@localhost:5432\/railway$/);
  assert.equal(typeof transport.stream, 'function');

  const originalConnect = net.Socket.prototype.connect;
  let observed;
  net.Socket.prototype.connect = function (...args) {
    observed = args;
    return this;
  };
  try {
    const socket = transport.stream();
    socket.connect(5432, 'localhost');
    socket.destroy();
  } finally {
    net.Socket.prototype.connect = originalConnect;
  }

  assert.deepEqual(observed, [5432, 'postgres.railway.internal']);
});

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
  }), /exactly one CA source must be configured/i);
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

test('connection-string ssl toggles cannot override the verified TLS object', () => {
  for (const sslOption of ['ssl=false', 'ssl=0', 'ssl=true', 'ssl=no-verify']) {
    assert.throws(() => buildDatabaseConfig({
      DATABASE_URL: `postgres://example.invalid/theresian?${sslOption}`,
      DB_SSL: 'true',
      DB_SSL_CA_PATH: 'C:\\synthetic\\ca.pem',
      DB_SSL_CA_SHA256: '9A84D18ED0BB44450D38DA6F35A3C4E22AD68192A0C91A2C96DD16E5C17C04DF',
      DB_SSL_SERVERNAME: 'localhost',
    }), /TLS options must not be embedded in DATABASE_URL/i, sslOption);
  }
});

test('production database config requires the Railway connection URL', () => {
  assert.throws(() => buildDatabaseConfig({
    NODE_ENV: 'production',
    DB_SSL: 'false',
  }), /DATABASE_URL is required in production/i);
});
