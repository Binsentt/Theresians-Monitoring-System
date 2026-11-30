'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');
const { test } = require('node:test');
const { buildDatabaseConfig } = require('./databaseConfig.utils');
const { buildDatabaseTlsOptions } = require('./databaseTlsConfig.utils');

const opensslCandidates = process.platform === 'win32'
  ? [process.env.OPENSSL_BINARY, 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'openssl'].filter(Boolean)
  : [process.env.OPENSSL_BINARY || 'openssl'];
const opensslPath = opensslCandidates.find(candidate => spawnSync(candidate, ['version'], { stdio: 'ignore' }).status === 0);
const hasOpenSsl = Boolean(opensslPath);

function runOpenSsl(args, cwd) {
  execFileSync(opensslPath, args, { cwd, stdio: 'ignore' });
}

function tlsEnvironment(caPath, expectedName = 'localhost', connectionString = '') {
  return {
    NODE_ENV: 'test',
    DB_SSL: 'true',
    DATABASE_URL: connectionString || undefined,
    PGHOST: '127.0.0.1',
    PGUSER: 'synthetic',
    PGPASSWORD: 'synthetic-only',
    PGDATABASE: 'synthetic',
    DB_SSL_CA_PATH: caPath,
    DB_SSL_CA_SHA256: new X509Certificate(fs.readFileSync(caPath)).fingerprint256,
    DB_SSL_SERVERNAME: expectedName,
  };
}

function buildSyntheticTls(env) {
  return buildDatabaseTlsOptions(env, env.DATABASE_URL || '', {
    caSha256: env.DB_SSL_CA_SHA256.replace(/:/g, '').toUpperCase(),
    servername: env.DB_SSL_SERVERNAME,
  });
}

async function startTlsServer(key, cert) {
  const server = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, socket => socket.end());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

function connectTls(port, options) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ ...options, host: '127.0.0.1', port }, () => {
      socket.end();
      resolve();
    });
    socket.once('error', reject);
  });
}

test('verified database TLS accepts the pinned CA and rejects untrusted CA and hostname mismatch', { skip: !hasOpenSsl && !process.env.CI }, async t => {
  assert.equal(hasOpenSsl, true, 'OpenSSL is required in CI for synthetic certificate verification');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-db-tls-test-'));
  try {
    runOpenSsl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.pem',
      '-days', '2', '-subj', '/CN=Synthetic-Root', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], root);
    runOpenSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr',
      '-subj', '/CN=localhost'], root);
    fs.writeFileSync(path.join(root, 'server.ext'), [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=DNS:localhost',
    ].join('\n'));
    runOpenSsl(['x509', '-req', '-in', 'server.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial',
      '-out', 'server.pem', '-days', '2', '-extfile', 'server.ext'], root);
    runOpenSsl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'other-root.key', '-out', 'other-root.pem',
      '-days', '2', '-subj', '/CN=Other-Synthetic-Root', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], root);

    const server = await startTlsServer(path.join(root, 'server.key'), path.join(root, 'server.pem'));
    const port = server.address().port;
    try {
      const trusted = buildSyntheticTls(tlsEnvironment(path.join(root, 'root.pem')));
      assert.equal(trusted.rejectUnauthorized, true);
      assert.equal(trusted.servername, 'localhost');
      await connectTls(port, trusted);

      const inlineEnv = tlsEnvironment(path.join(root, 'root.pem'));
      delete inlineEnv.DB_SSL_CA_PATH;
      inlineEnv.DB_SSL_CA_PEM_BASE64 = fs.readFileSync(path.join(root, 'root.pem')).toString('base64');
      const inline = buildSyntheticTls(inlineEnv);
      assert.equal(inline.ca, fs.readFileSync(path.join(root, 'root.pem'), 'utf8'));
      assert.equal(inline.rejectUnauthorized, true);
      assert.equal(inline.servername, 'localhost');
      await connectTls(port, inline);

      const untrusted = buildSyntheticTls(tlsEnvironment(path.join(root, 'other-root.pem')));
      await assert.rejects(connectTls(port, untrusted));

      const wrongName = buildSyntheticTls(tlsEnvironment(path.join(root, 'root.pem'), 'wrong.example'));
      await assert.rejects(connectTls(port, wrongName));
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verified database TLS builds pinned options and rejects invalid CA files and pins', { skip: !hasOpenSsl && !process.env.CI }, () => {
  assert.equal(hasOpenSsl, true, 'OpenSSL is required in CI for synthetic certificate validation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-db-ca-test-'));
  try {
    runOpenSsl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.pem',
      '-days', '2', '-subj', '/CN=Synthetic-Root', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], root);
    const valid = tlsEnvironment(path.join(root, 'root.pem'));
    const config = buildSyntheticTls(valid);
    assert.equal(config.rejectUnauthorized, true);
    assert.equal(config.servername, 'localhost');
    assert.equal(config.minVersion, 'TLSv1.2');
    assert.equal(config.ca, fs.readFileSync(path.join(root, 'root.pem'), 'utf8'));
    const encodedCa = fs.readFileSync(path.join(root, 'root.pem')).toString('base64');
    const inlineConfig = buildSyntheticTls({ ...valid, DB_SSL_CA_PATH: '', DB_SSL_CA_PEM_BASE64: encodedCa });
    assert.equal(inlineConfig.ca, config.ca);
    assert.throws(() => buildSyntheticTls({ ...valid, DB_SSL_CA_PEM_BASE64: encodedCa }), /exactly one CA source/i);
    assert.throws(() => buildSyntheticTls({ ...valid, DB_SSL_CA_PATH: '', DB_SSL_CA_PEM_BASE64: '%%%=' }), /invalid CA base64/i);
    assert.throws(() => buildDatabaseConfig(valid), /verified database TLS configuration is incomplete or invalid/i,
      'the production config must reject the synthetic CA pin');
    assert.throws(() => buildSyntheticTls({ ...valid, DB_SSL_CA_SHA256: '0'.repeat(64) }), /CA fingerprint mismatch/i);
    fs.writeFileSync(path.join(root, 'bad.pem'), 'not a certificate');
    assert.throws(() => buildSyntheticTls({ ...valid, DB_SSL_CA_PATH: path.join(root, 'bad.pem') }), /invalid CA certificate|exactly one PEM certificate/i);
    assert.throws(() => buildSyntheticTls({ ...valid, DB_SSL_SERVERNAME: '*.example.com' }), /verified database TLS configuration is incomplete or invalid/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
