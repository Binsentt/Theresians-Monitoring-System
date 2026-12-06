'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { X509Certificate } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { buildDatabaseTlsOptions } = require('./databaseTlsConfig.utils');

const inputs = {
  databaseUrl: process.env.TQ_TLS_TEST_DATABASE_URL || '',
  caPath: process.env.TQ_TLS_TEST_CA_PATH || '',
  caSha256: process.env.TQ_TLS_TEST_CA_SHA256 || '',
  otherCaPath: process.env.TQ_TLS_TEST_OTHER_CA_PATH || '',
  otherCaSha256: process.env.TQ_TLS_TEST_OTHER_CA_SHA256 || '',
};
const anyInput = Object.values(inputs).some(Boolean);
const completeInputs = Object.values(inputs).every(Boolean);

function createSyntheticPool({ caPath, caSha256, servername }) {
  const identity = { caSha256, servername };
  const env = {
    NODE_ENV: 'test', DB_SSL: 'true', DATABASE_URL: inputs.databaseUrl,
    DB_SSL_CA_PATH: caPath, DB_SSL_CA_SHA256: caSha256, DB_SSL_SERVERNAME: servername,
  };
  const ssl = buildDatabaseTlsOptions(env, inputs.databaseUrl, identity);
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(ssl.servername, servername);
  assert.equal(ssl.minVersion, 'TLSv1.2');
  return new Pool({ connectionString: inputs.databaseUrl, ssl, connectionTimeoutMillis: 5000, max: 1 });
}

async function assertPoolRejects(options) {
  const pool = createSyntheticPool(options);
  try {
    await assert.rejects(pool.query('SELECT 1'));
  } finally {
    await pool.end();
  }
}

test('connection pool verifies a synthetic PostgreSQL CA and hostname and rejects mismatches', {
  skip: !anyInput,
}, async () => {
  assert.equal(completeInputs, true, 'the disposable PostgreSQL TLS test inputs must be complete');
  const parsedUrl = new URL(inputs.databaseUrl);
  assert.equal(parsedUrl.hostname, '127.0.0.1', 'the TLS test may use loopback only');
  assert.equal(parsedUrl.port || '5432', '5432');
  assert.equal(parsedUrl.pathname, '/tq_tls_test_ci');
  assert.equal(inputs.caPath, '/test-ca.pem');
  assert.equal(inputs.otherCaPath, '/test-other-ca.pem');
  const ca = new X509Certificate(fs.readFileSync(inputs.caPath));
  assert.equal(ca.fingerprint256.replace(/:/g, '').toUpperCase(), inputs.caSha256.toUpperCase());
  const otherCa = new X509Certificate(fs.readFileSync(inputs.otherCaPath));
  assert.equal(otherCa.fingerprint256.replace(/:/g, '').toUpperCase(), inputs.otherCaSha256.toUpperCase());

  const pool = createSyntheticPool({ caPath: inputs.caPath, caSha256: inputs.caSha256, servername: 'localhost' });
  try {
    const result = await pool.query([
      'SELECT current_database() AS database_name, ssl, version',
      'FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
    ].join(' '));
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].database_name, 'tq_tls_test_ci');
    assert.equal(result.rows[0].ssl, true);
    assert.match(result.rows[0].version, /^TLSv1\.[23]$/);
    console.log('PASS: node-postgres pool verified the synthetic PostgreSQL certificate, hostname, and TLS protocol.');
  } finally {
    await pool.end();
  }

  await assertPoolRejects({ caPath: inputs.caPath, caSha256: inputs.caSha256, servername: 'wrong.synthetic.invalid' });
  await assertPoolRejects({ caPath: inputs.otherCaPath, caSha256: inputs.otherCaSha256, servername: 'localhost' });
  console.log('PASS: PostgreSQL rejected a hostname mismatch and an untrusted synthetic CA.');
});
