'use strict';

const net = require('node:net');

const PRODUCTION_ROUTE = Object.freeze({
  bindAddress: '127.0.0.1',
  bindPort: 55432,
  targetHost: 'ballast.proxy.rlwy.net',
  targetPort: 33969,
  maxSessions: 3,
  connectTimeoutMs: 10_000,
  idleTimeoutMs: 30_000,
  lifetimeMs: 300_000,
});

function safeError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function startLoopbackRelay(options = {}) {
  const bindAddress = options.bindAddress ?? PRODUCTION_ROUTE.bindAddress;
  const bindPort = options.bindPort ?? PRODUCTION_ROUTE.bindPort;
  const targetHost = options.targetHost ?? PRODUCTION_ROUTE.targetHost;
  const targetPort = options.targetPort ?? PRODUCTION_ROUTE.targetPort;
  const maxSessions = options.maxSessions ?? PRODUCTION_ROUTE.maxSessions;
  const connectTimeoutMs = options.connectTimeoutMs ?? PRODUCTION_ROUTE.connectTimeoutMs;
  const idleTimeoutMs = options.idleTimeoutMs ?? PRODUCTION_ROUTE.idleTimeoutMs;
  const lifetimeMs = options.lifetimeMs ?? PRODUCTION_ROUTE.lifetimeMs;
  const onEvent = options.onEvent ?? (event => process.stdout.write(`${event}\n`));

  if (bindAddress !== '127.0.0.1') throw safeError('RELAY_BIND_MUST_BE_LOOPBACK');
  if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) throw safeError('RELAY_BIND_PORT_INVALID');
  if (typeof targetHost !== 'string' || !/^[A-Za-z0-9.-]+$/.test(targetHost)) throw safeError('RELAY_TARGET_INVALID');
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw safeError('RELAY_TARGET_PORT_INVALID');
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > PRODUCTION_ROUTE.maxSessions) {
    throw safeError('RELAY_SESSION_LIMIT_INVALID');
  }
  if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1_000 || connectTimeoutMs > 30_000 ||
      !Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 1_000 || idleTimeoutMs > 120_000 ||
      !Number.isInteger(lifetimeMs) || lifetimeMs < 5_000 || lifetimeMs > 600_000) {
    throw safeError('RELAY_TIMEOUT_CONFIGURATION_INVALID');
  }
  if (typeof onEvent !== 'function') throw safeError('RELAY_LOGGER_INVALID');

  let resolveReady;
  let rejectReady;
  let resolveDone;
  let rejectDone;
  let readySettled = false;
  let doneSettled = false;
  let stopped = false;
  let activeSockets = null;
  let sessionsStarted = 0;
  let sessionsCompleted = 0;
  let lifetimeTimer;
  let listenSettled = false;
  let serverClosePromise = null;
  let cleanupPromise = null;

  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  function emit(event) {
    if (!/^[A-Z0-9_]+$/.test(event)) throw safeError('RELAY_EVENT_INVALID');
    try { onEvent(event); } catch { fail('RELAY_LOGGING_FAILED'); }
  }

  function closeServer() {
    if (serverClosePromise) return serverClosePromise;
    serverClosePromise = new Promise((resolve, reject) => {
      let settled = false;
      const resolveOnce = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const rejectOnce = () => {
        if (settled) return;
        settled = true;
        reject(safeError('RELAY_LISTENER_CLOSE_FAILED'));
      };
      const closeIfListening = () => {
        if (settled) return;
        if (!server.listening) {
          if (listenSettled) resolveOnce();
          return;
        }
        try {
          server.close(error => {
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') rejectOnce();
            else resolveOnce();
          });
        } catch (error) {
          if (error?.code === 'ERR_SERVER_NOT_RUNNING') resolveOnce();
          else rejectOnce();
        }
      };
      const closeAfterListenFailure = () => {
        if (!server.listening && listenSettled) resolveOnce();
        else closeIfListening();
      };

      closeIfListening();
      if (!settled && !listenSettled) {
        server.once('listening', closeIfListening);
        server.once('error', closeAfterListenFailure);
      }
    });
    return serverClosePromise;
  }

  function closeActiveSockets() {
    const sockets = activeSockets;
    activeSockets = null;
    if (!sockets) return Promise.resolve();
    return Promise.all([sockets.client, sockets.upstream].map(socket => {
      if (socket.readyState === 'closed') return Promise.resolve();
      return new Promise(resolve => {
        socket.once('close', resolve);
        if (!socket.destroyed) socket.destroy();
      });
    }));
  }

  function settleAfterCleanup(primaryCode, result = null) {
    cleanupPromise = Promise.allSettled([closeServer(), closeActiveSockets()]).then(outcomes => {
      if (outcomes.some(outcome => outcome.status === 'rejected')) {
        throw safeError('RELAY_CLEANUP_FAILED');
      }
    });
    cleanupPromise.then(() => {
      emit('CLEANUP_COMPLETE');
      if (!readySettled && primaryCode) {
        readySettled = true;
        rejectReady(safeError(primaryCode));
      }
      if (doneSettled) return;
      doneSettled = true;
      if (primaryCode) rejectDone(safeError(primaryCode));
      else resolveDone(result);
    }).catch(() => {
      emit('RELAY_CLEANUP_FAILED');
      if (!readySettled) {
        readySettled = true;
        rejectReady(safeError('RELAY_CLEANUP_FAILED'));
      }
      if (!doneSettled) {
        doneSettled = true;
        rejectDone(safeError('RELAY_CLEANUP_FAILED'));
      }
    });
    return cleanupPromise;
  }

  function fail(code) {
    if (stopped) return;
    stopped = true;
    clearTimeout(lifetimeTimer);
    emit(code);
    settleAfterCleanup(code);
  }

  function finish() {
    if (stopped) return;
    stopped = true;
    clearTimeout(lifetimeTimer);
    emit('SESSION_LIMIT_REACHED');
    settleAfterCleanup(null, { status: 'completed', sessionsCompleted });
  }

  const server = net.createServer({ allowHalfOpen: true }, client => {
    const remoteAddress = client.remoteAddress;
    if (remoteAddress !== '127.0.0.1' && remoteAddress !== '::ffff:127.0.0.1') {
      client.destroy();
      fail('RELAY_NON_LOOPBACK_CLIENT_REJECTED');
      return;
    }
    if (stopped || activeSockets || sessionsStarted >= maxSessions) {
      client.destroy();
      fail('RELAY_UNEXPECTED_CLIENT_REJECTED');
      return;
    }

    sessionsStarted += 1;
    emit('CLIENT_ACCEPTED');
    const upstream = net.createConnection({ host: targetHost, port: targetPort });
    activeSockets = { client, upstream };
    let connectTimer = setTimeout(() => fail('RELAY_UPSTREAM_CONNECT_TIMEOUT'), connectTimeoutMs);
    let closedCount = 0;
    let sessionFinished = false;

    const closeOne = () => {
      closedCount += 1;
      if (closedCount !== 2 || sessionFinished || stopped) return;
      sessionFinished = true;
      clearTimeout(connectTimer);
      client.setTimeout(0);
      upstream.setTimeout(0);
      activeSockets = null;
      sessionsCompleted += 1;
      emit('SESSION_CLOSED');
      if (sessionsCompleted === maxSessions) finish();
    };

    client.once('close', closeOne);
    upstream.once('close', closeOne);
    client.once('error', () => fail('RELAY_CLIENT_SOCKET_ERROR'));
    upstream.once('error', () => fail('RELAY_UPSTREAM_ERROR'));
    client.setTimeout(idleTimeoutMs, () => fail('RELAY_CLIENT_IDLE_TIMEOUT'));
    upstream.setTimeout(idleTimeoutMs, () => fail('RELAY_UPSTREAM_IDLE_TIMEOUT'));

    upstream.once('connect', () => {
      clearTimeout(connectTimer);
      emit('UPSTREAM_CONNECTED');
      client.pipe(upstream);
      upstream.pipe(client);
    });
    client.once('end', () => upstream.end());
    upstream.once('end', () => client.end());
    client.once('close', () => { if (!upstream.destroyed) upstream.destroy(); });
    upstream.once('close', () => { if (!client.destroyed) client.destroy(); });
  });

  server.once('error', () => {
    listenSettled = true;
    fail('RELAY_LISTEN_FAILED');
  });
  server.listen({ host: bindAddress, port: bindPort, exclusive: true }, () => {
    listenSettled = true;
    if (stopped) return;
    readySettled = true;
    const address = server.address();
    resolveReady({ host: address.address, port: address.port });
    emit('LISTEN_READY');
  });

  lifetimeTimer = setTimeout(() => fail('RELAY_LIFETIME_EXPIRED'), lifetimeMs);

  function stop(reason = 'RELAY_OPERATOR_STOP') {
    if (stopped) return cleanupPromise || Promise.resolve();
    stopped = true;
    clearTimeout(lifetimeTimer);
    emit(/^[A-Z0-9_]+$/.test(reason) ? reason : 'RELAY_OPERATOR_STOP');
    const beforeReady = !readySettled;
    return settleAfterCleanup(null, { status: 'stopped', sessionsCompleted }).then(() => {
      if (beforeReady && !readySettled) {
        readySettled = true;
        rejectReady(safeError('RELAY_STOPPED_BEFORE_READY'));
      }
    });
  }

  return { ready, done, stop };
}

async function main() {
  if (process.argv.length !== 2) {
    process.stderr.write('STOP: this relay accepts no command-line overrides.\n');
    process.exitCode = 2;
    return;
  }

  let relay;
  let interrupted = false;
  try {
    relay = startLoopbackRelay(PRODUCTION_ROUTE);
    const doneOutcome = relay.done.then(
      result => ({ result }),
      error => ({ error }),
    );
    const onSignal = () => {
      interrupted = true;
      relay.stop('RELAY_OPERATOR_STOP');
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    await relay.ready;
    process.stdout.write(`RELAY_READY bind=127.0.0.1:55432 target=${PRODUCTION_ROUTE.targetHost}:${PRODUCTION_ROUTE.targetPort} max_sessions=3 lifetime_seconds=300\n`);
    const outcome = await doneOutcome;
    if (outcome.error) throw outcome.error;
    const result = outcome.result;
    if (result.status === 'completed') {
      process.stdout.write('RELAY_CLOSED sessions=3\n');
    } else {
      process.stderr.write(`STOP: relay stopped after ${result.sessionsCompleted}/3 sessions.\n`);
      process.exitCode = 130;
    }
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  } catch (error) {
    process.stderr.write(`STOP: ${/^[A-Z0-9_]+$/.test(error?.code) ? error.code : 'RELAY_FAILED'}\n`);
    process.exitCode = 1;
  }
  if (interrupted) process.exitCode = 130;
}

module.exports = { PRODUCTION_ROUTE, startLoopbackRelay };

if (require.main === module) {
  main().catch(() => {
    process.stderr.write('STOP: RELAY_FAILED\n');
    process.exitCode = 1;
  });
}
