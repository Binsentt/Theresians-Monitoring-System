'use strict';

// One TLS-opaque TCP session; the imported relay pins loopback and the Railway proxy.
const { startLoopbackRelay } = require('./relay.cjs');
const relay = startLoopbackRelay({
  maxSessions: 1,
  lifetimeMs: 120000,
  onEvent: event => process.stdout.write(`${event}\n`),
});
const completion = relay.done.then(
  result => ({ ok: true, result }),
  error => ({ ok: false, code: /^[A-Z0-9_]+$/.test(error?.code) ? error.code : 'RELAY_FAILED' }),
);
process.stdin.on('data', data => {
  if (data.includes('STOP')) relay.stop('RELAY_OPERATOR_STOP').catch(() => {});
});
async function main() {
  await relay.ready;
  process.stdout.write('RELAY_READY\n');
  const outcome = await completion;
  if (outcome.ok) process.stdout.write(`RELAY_RESULT=${outcome.result.status}:${outcome.result.sessionsCompleted}\n`);
  else {
    process.stdout.write(`RELAY_RESULT=error:${outcome.code}\n`);
    process.exitCode = 1;
  }
}
main().catch(() => {
  process.stdout.write('RELAY_RESULT=error:RELAY_FAILED\n');
  process.exitCode = 1;
});
