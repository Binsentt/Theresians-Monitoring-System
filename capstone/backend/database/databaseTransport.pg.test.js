'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { Client } = require('pg');
const { test } = require('node:test');

const { buildDatabaseTransportConfig } = require('./databaseConfig.utils');

const opensslCandidates = process.platform === 'win32'
  ? [process.env.OPENSSL_BINARY, 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'openssl'].filter(Boolean)
  : [process.env.OPENSSL_BINARY || 'openssl'];
const opensslPath = opensslCandidates.find(candidate => spawnSync(candidate, ['version'], { stdio: 'ignore' }).status === 0);

function runOpenSsl(args, cwd) {
  execFileSync(opensslPath, args, { cwd, stdio: 'ignore' });
}

test('pg keeps the pinned TLS server name while routing TCP to the private endpoint', { skip: !opensslPath }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-pg-transport-test-'));
  let tcpServer;
  let tlsServer;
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

    tlsServer = tls.createServer({
      key: fs.readFileSync(path.join(root, 'server.key')),
      cert: fs.readFileSync(path.join(root, 'server.pem')),
    });
    let secure = false;
    tlsServer.on('secureConnection', socket => {
      secure = true;
      socket.end();
    });
    tcpServer = net.createServer(socket => {
      socket.once('data', data => {
        assert.equal(data.readUInt32BE(4), 80877103);
        socket.write('S');
        tlsServer.emit('connection', socket);
      });
    });
    await new Promise((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(0, '127.0.0.1', resolve);
    });
    const port = tcpServer.address().port;
    const ca = fs.readFileSync(path.join(root, 'root.pem'), 'utf8');
    const transport = buildDatabaseTransportConfig(`postgres://runtime:secret@127.0.0.1:${port}/railway`, 'localhost');
    const client = new Client({
      ...transport,
      user: 'runtime',
      password: 'synthetic',
      database: 'railway',
      ssl: { ca, servername: 'localhost', rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      connectionTimeoutMillis: 2000,
    });
    const sslConnected = new Promise((resolve, reject) => {
      client.connection.once('sslconnect', resolve);
      client.connection.once('error', reject);
    });
    const connectPromise = client.connect().catch(() => undefined);
    await sslConnected;
    await connectPromise;
    await client.end().catch(() => undefined);
    assert.equal(secure, true);
  } finally {
    if (tcpServer) await new Promise(resolve => tcpServer.close(resolve));
    if (tlsServer) tlsServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
