'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { Client } = require('pg');
const { startLoopbackRelay } = require('./relay.cjs');

const pgConfig = {
  host: '127.0.0.1',
  user: process.env.TQ_PG_USER,
  password: process.env.TQ_PG_PASSWORD,
  database: process.env.TQ_PG_DATABASE,
  ssl: false,
  connectionTimeoutMillis: 5000,
};

function waitForSocketClose(socket) {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SOCKET_CLOSE_TIMEOUT')), 3000);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
function connectFailure(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('LISTENER_RELEASE_TIMEOUT'));
    }, 3000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error('LISTENER_STILL_OPEN'));
    });
    socket.once('error', error => {
      clearTimeout(timer);
      if (error.code === 'ECONNREFUSED') resolve();
      else reject(new Error('LISTENER_PROBE_FAILED'));
    });
  });
}

async function reserveClosedPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function queryIdentity(port) {
  const client = new Client({ ...pgConfig, port });
  try {
    await client.connect();
    const result = await client.query("SELECT current_user AS role, current_database() AS database, current_setting('server_version_num')::integer AS version_num");
    return result.rows[0];
  } finally {
    await client.end().catch(() => {});
  }
}

test('forwards two PostgreSQL 18 sessions over loopback and completes cleanup', { timeout: 20000 }, async () => {
  const events = [];
  const relay = startLoopbackRelay({
    bindAddress: '127.0.0.1', bindPort: 0,
    targetHost: '127.0.0.1', targetPort: Number(process.env.TQ_PG_PORT),
    maxSessions: 2, connectTimeoutMs: 5000, idleTimeoutMs: 5000,
    lifetimeMs: 15000, onEvent: event => events.push(event),
  });
  const done = relay.done.then(value => ({ kind: 'resolved', value }), error => ({ kind: 'rejected', code: error.code }));
  let relayPort;
  try {
    const ready = await relay.ready;
    assert.equal(ready.host, '127.0.0.1');
    relayPort = ready.port;
    for (let session = 0; session < 2; session += 1) {
      const identity = await queryIdentity(relayPort);
      assert.equal(identity.role, process.env.TQ_PG_USER);
      assert.equal(identity.database, process.env.TQ_PG_DATABASE);
      assert.ok(identity.version_num >= 180000 && identity.version_num < 190000);
    }
    const outcome = await done;
    assert.equal(outcome.kind, 'resolved');
    assert.equal(outcome.value.sessionsCompleted, 2);
    assert.equal(events.filter(event => event === 'UPSTREAM_CONNECTED').length, 2);
    assert.ok(events.includes('SESSION_LIMIT_REACHED'));
    assert.ok(events.includes('CLEANUP_COMPLETE'));
    await connectFailure(relayPort);
  } finally {
    await relay.stop('TEST_CLEANUP').catch(() => {});
    if (relayPort) await connectFailure(relayPort);
  }
});

test('upstream refusal fails closed once and releases sockets and listener', { timeout: 15000 }, async () => {
  const events = [];
  const targetPort = await reserveClosedPort();
  const relay = startLoopbackRelay({
    bindAddress: '127.0.0.1', bindPort: 0,
    targetHost: '127.0.0.1', targetPort,
    maxSessions: 2, connectTimeoutMs: 3000, idleTimeoutMs: 5000,
    lifetimeMs: 10000, onEvent: event => events.push(event),
  });
  const done = relay.done.then(value => ({ kind: 'resolved', value }), error => ({ kind: 'rejected', code: error.code }));
  let relayPort;
  const client = new net.Socket();
  client.on('error', () => {});
  try {
    const ready = await relay.ready;
    relayPort = ready.port;
    client.connect(ready.port, '127.0.0.1');
    const outcome = await done;
    assert.equal(outcome.kind, 'rejected');
    assert.equal(outcome.code, 'RELAY_UPSTREAM_ERROR');
    assert.equal(events.filter(event => event === 'CLIENT_ACCEPTED').length, 1);
    assert.equal(events.filter(event => event === 'RELAY_UPSTREAM_ERROR').length, 1);
    assert.ok(events.includes('CLEANUP_COMPLETE'));
    await waitForSocketClose(client);
    assert.equal(client.destroyed, true);
    await connectFailure(relayPort);
  } finally {
    client.destroy();
    await relay.stop('TEST_CLEANUP').catch(() => {});
    if (relayPort) await connectFailure(relayPort);
  }
});

test('rejects a non-loopback bind before opening any listener', () => {
  assert.throws(() => startLoopbackRelay({
    bindAddress: '0.0.0.0', bindPort: 0,
    targetHost: '127.0.0.1', targetPort: Number(process.env.TQ_PG_PORT),
    maxSessions: 2,
  }), error => error.code === 'RELAY_BIND_MUST_BE_LOOPBACK');
});