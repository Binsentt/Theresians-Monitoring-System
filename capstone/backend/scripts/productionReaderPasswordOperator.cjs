'use strict';

// Reviewed operator supervisor. Authorization and all protected-input checks run
// in VerifiedReaderPasswordOperator BEFORE libpq connects or reads the secret.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const operatorGateFailures = new Set([
  'AMBIENT_CONNECTION', 'ARGUMENTS', 'ASCII_INPUT', 'AUTH_FORMAT', 'AUTH_KEYS', 'AUTH_SCOPE', 'AUTH_TIME', 'CLOSED',
  'CA_CONSTRAINTS', 'CA_PEM', 'CA_PRODUCTION_PIN', 'CANONICAL_PATH', 'CONNECTION_ENVIRONMENT', 'CREDENTIAL_LOCATION', 'DIRECTORY_LOCK',
  'DISTINCT_INPUTS', 'EXECUTABLE_DIRECTORY', 'FILE_HASH', 'HARD_LINK', 'HASH_FORMAT', 'INDEPENDENT_PIN',
  'INPUT_CHANGED', 'INPUT_READ', 'INPUT_SIZE', 'JOURNAL_IN_SOURCE', 'JOURNAL_LOCATION', 'LINE_ENDING',
  'LOCAL_DRIVE', 'LOCAL_PATH', 'NATIVE_IN_SOURCE', 'NATIVE_LOAD', 'NATIVE_MANIFEST', 'NATIVE_MODULE',
  'NATIVE_SEARCH', 'OPERATION_CONSUMED', 'PASSFILE_ESCAPE', 'PASSFILE_FORMAT', 'PASSFILE_TUPLE',
  'PGPASSFILE', 'PGSERVICEFILE', 'PRIVATE_ACL_COUNT', 'PRIVATE_ACL_INHERITANCE', 'PRIVATE_ACL_OWNER',
  'PRIVATE_ACL_RULE', 'PRIVATE_INPUT_IN_SOURCE', 'PRODUCTION_PATHS', 'PRODUCTION_TARGET', 'REGULAR_FILE',
  'REPARSE_POINT', 'SERVICE_FORMAT', 'SERVICE_KEYS', 'SERVICE_SECTION', 'SERVICE_TARGET_TLS', 'SOURCE_CLEAN',
  'SOURCE_FILE', 'SOURCE_FILTERS', 'SOURCE_GIT', 'SOURCE_HASH', 'SOURCE_OUTPUT_TIMEOUT', 'SOURCE_PIN',
  'SOURCE_SUBMODULE', 'SOURCE_TIMEOUT', 'SOURCE_TRACKED', 'SYNTHETIC_TARGET', 'TARGET_ADDRESS', 'TARGET_PORT',
  'TOOL_ACL', 'TOOL_OWNER', 'TQ_READER_PASSFILE_SOURCE'
]);

function outputRecords(lines) {
  const failures = lines.filter(line => line.startsWith('OPERATOR_GATE=FAIL:'));
  let gateFailure = null;
  if (failures.length > 1) return { valid: false, gateFailure: null };
  if (failures.length === 1) {
    const match = /^OPERATOR_GATE=FAIL:([A-Z0-9_]+)$/.exec(failures[0]);
    if (!match || !operatorGateFailures.has(match[1])) return { valid: false, gateFailure: null };
    gateFailure = match[1];
  }
  const valid = lines.every(line => /^[A-Z_]+=[A-Z0-9_]+$/.test(line) ||
    (gateFailure !== null && line === `OPERATOR_GATE=FAIL:${gateFailure}`));
  return { valid, gateFailure };
}

const connectionEnvironmentNames = ['PGSERVICEFILE', 'PGPASSFILE', 'TQ_READER_PASSFILE_SOURCE'];

function validateConnectionFileEnvironment(overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
      Object.getPrototypeOf(overrides) !== Object.prototype ||
      Object.keys(overrides).sort().join('\n') !== [...connectionEnvironmentNames].sort().join('\n')) {
    throw new Error('ENVIRONMENT_OVERRIDE');
  }
  const values = [];
  for (const name of connectionEnvironmentNames) {
    const value = overrides[name];
    if (typeof value !== 'string' || value.length === 0 || /[\x00-\x1f\x7f"/]/.test(value) ||
        !/^[A-Za-z]:\\/.test(value) || value.indexOf(':', 2) >= 0 ||
        !path.win32.isAbsolute(value) || path.win32.normalize(value) !== value) {
      throw new Error('ENVIRONMENT_OVERRIDE');
    }
    values.push(value.toLowerCase());
  }
  if (new Set(values).size !== values.length) throw new Error('ENVIRONMENT_OVERRIDE');
  return Object.fromEntries(connectionEnvironmentNames.map(name => [name, overrides[name]]));
}

function connectionFileEnvironmentFromAuthorization(record) {
  if (typeof record !== 'string' || Buffer.byteLength(record, 'ascii') > 65536 ||
      !record.endsWith('\n') || /[^\x0a\x0d\x20-\x7e]/.test(record)) {
    throw new Error('AUTH_CONNECTION_PATHS');
  }
  const normalized = record.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) throw new Error('AUTH_CONNECTION_PATHS');
  const fields = new Map();
  for (const line of normalized.slice(0, -1).split('\n')) {
    const split = line.indexOf('=');
    if (split <= 0 || split === line.length - 1) throw new Error('AUTH_CONNECTION_PATHS');
    const key = line.slice(0, split), value = line.slice(split + 1);
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(key) || value.trim() !== value || fields.has(key)) {
      throw new Error('AUTH_CONNECTION_PATHS');
    }
    fields.set(key, value);
  }
  const environment = {
    PGSERVICEFILE: fields.get('adminServiceFile'),
    PGPASSFILE: fields.get('adminPassfile'),
    TQ_READER_PASSFILE_SOURCE: fields.get('readerPassfile')
  };
  try { return validateConnectionFileEnvironment(environment); }
  catch { throw new Error('AUTH_CONNECTION_PATHS'); }
}

function cleanEnvironment(source = process.env, connectionFileEnvironment) {
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'PATHEXT', 'USERPROFILE']) {
    if (source[key]) env[key] = source[key];
  }
  if (connectionFileEnvironment !== undefined) Object.assign(env, validateConnectionFileEnvironment(connectionFileEnvironment));
  return env;
}

function runBounded(executable, args, { timeoutMs = 60000, cwd = path.dirname(executable), envOverrides } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new Error('TIMEOUT_INVALID');
  const childEnvironment = cleanEnvironment(process.env, envOverrides);
  return new Promise(resolve => {
    let child;
    let count = 0; let stdout = ''; let invalid = false; let timedOut = false; let settled = false; let stopping = false;
    let terminationTimer; let deadline;
    const finish = (exitCode, terminated) => {
      if (settled) return; settled = true;
      clearTimeout(deadline); clearTimeout(terminationTimer);
      const lines = stdout.split(/\r?\n/).filter(Boolean);
      const records = outputRecords(lines);
      const outputComplete = !invalid && count <= 16384 && terminated;
      // Keep the overall completion gate strict, while exposing individually
      // observed stage outcomes so a later refusal does not erase earlier passes.
      const stagePassed = name => outputComplete &&
        lines.filter(line => line.startsWith(name + '=')).length === 1 &&
        lines.includes(name + '=PASS');
      // Values and output are never returned to callers or forwarded to logs.
      const completed = outputComplete && !timedOut && exitCode === 0 &&
        lines.filter(line => line === 'SYNC=PASS').length === 1 &&
        lines.filter(line => line === 'OPERATOR_RESULT=PASS').length === 1 &&
        records.gateFailure === null &&
        !lines.some(line => /=(FAIL|STOP|UNKNOWN)$/.test(line));
      resolve({ exitCode, terminated, timedOut, outputComplete, completed,
        operatorGateFailure: records.valid ? records.gateFailure : null,
        identityVerified: stagePassed('TARGET_IDENTITY'),
        passwordSynchronized: stagePassed('PASSWORD_SYNC_OPERATION') && stagePassed('SYNC'),
        rolePropertiesPreserved: stagePassed('ROLE_PROPERTIES_UNCHANGED') });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(terminationTimer);
      try { child.kill('SIGKILL'); } catch {}
      // Never wait indefinitely for inherited output handles after process exit.
      terminationTimer = setTimeout(() => {
        child.stdout?.destroy(); child.stderr?.destroy();
        child.unref(); finish(null, false);
      }, 3000);
    };
    try {
      child = spawn(executable, args, { cwd, env: childEnvironment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', bytes => {
        count += bytes.length;
        if (count > 16384) { invalid = true; stop(); return; }
        stdout += bytes.toString('ascii');
      });
      child.stderr.on('data', bytes => { if (bytes.length) invalid = true; count += bytes.length; if (count > 16384) stop(); });
      child.on('error', () => { invalid = true; if (!child.pid) finish(null, true); else stop(); });
      child.on('exit', code => {
        // Only the finite alphabet of fixed diagnostic records is accepted.
        if (!outputRecords(stdout.split(/\r?\n/).filter(Boolean)).valid) invalid = true;
        // close follows drained pipes normally; a descendant retaining handles
        // cannot extend this collection window beyond one second.
        clearTimeout(terminationTimer);
        terminationTimer = setTimeout(() => { invalid = true; child.stdout.destroy(); child.stderr.destroy(); finish(code, true); }, 1000);
      });
      child.on('close', code => {
        if (!outputRecords(stdout.split(/\r?\n/).filter(Boolean)).valid) invalid = true;
        finish(code, true);
      });
      deadline = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    } catch { invalid = true; finish(null, true); }
  });
}

function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

function formatOperatorDiagnostic(result) {
  const bool = value => value === true ? 'TRUE' : 'FALSE';
  const exitCode = Number.isInteger(result?.exitCode) && result.exitCode >= 0 && result.exitCode <= 255
    ? String(result.exitCode) : 'NONE';
  return [
    `OPERATOR_EXIT_CODE=${exitCode}`,
    `OPERATOR_TERMINATED=${bool(result?.terminated)}`,
    `OPERATOR_TIMED_OUT=${bool(result?.timedOut)}`,
    `OPERATOR_OUTPUT_COMPLETE=${bool(result?.outputComplete)}`,
    `OPERATOR_COMPLETED=${bool(result?.completed)}`,
    `OPERATOR_GATE_FAILURE=${operatorGateFailures.has(result?.operatorGateFailure) ? result.operatorGateFailure : 'NONE'}`,
    `OPERATOR_IDENTITY_VERIFIED=${bool(result?.identityVerified)}`,
    `OPERATOR_PASSWORD_SYNCHRONIZED=${bool(result?.passwordSynchronized)}`,
    `OPERATOR_ROLE_PROPERTIES_PRESERVED=${bool(result?.rolePropertiesPreserved)}`
  ].join('\n');
}

function assertExecutableReady(executable) {
  if (process.platform !== 'win32' || !path.isAbsolute(executable)) throw new Error('EXECUTABLE_PLATFORM');
  const directory = path.dirname(executable);
  if (fs.readdirSync(directory).some(name => /\.dll$/i.test(name)) ||
      ['.config', '.manifest', '.local'].some(suffix => fs.existsSync(executable + suffix))) throw new Error('EXECUTABLE_REDIRECTION');
  // Check the containing directory BEFORE the CLR can consume adjacent config.
  // This subprocess reads ACL metadata only, emits no paths/identities and is
  // bounded independently of the operator. Use .NET, without module autoload.
  const encodedPath = Buffer.from(executable, 'utf8').toString('base64');
  const script = `$ErrorActionPreference='Stop';$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'));$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($sid,'S-1-5-18','S-1-5-32-544');$cursor=$p;while($cursor){if(([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) -ne 0){exit 3};$cursor=[IO.Path]::GetDirectoryName($cursor)};foreach($target in @($p,[IO.Path]::GetDirectoryName($p))){if([IO.Directory]::Exists($target)){$acl=[IO.Directory]::GetAccessControl($target)}else{$acl=[IO.File]::GetAccessControl($target)};if(-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $sid){exit 3};$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));$seen=@{};foreach($r in $rules){$id=$r.IdentityReference.Value;if($r.IsInherited -or $r.AccessControlType -ne 'Allow' -or $r.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $id -notin $allowed -or $seen.ContainsKey($id)){exit 3};$seen[$id]=$true};if($rules.Count -ne 3){exit 3}};[Console]::Out.WriteLine('PASS')`;
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { env: cleanEnvironment(), encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 4096 });
  if (result.error || result.signal || result.status !== 0 || result.stdout.trim() !== 'PASS' || result.stderr) throw new Error('EXECUTABLE_ACL');
}

async function main(args) {
  // No route, role, port, retry, or TLS override is accepted by this command.
  if (process.platform !== 'win32' || args.length !== 7 || args[0] !== '--execute-reviewed-reader-sync') throw new Error('SCOPE_INVALID');
  const [, executable, authorization, authorizationHash, repository, sourceCommit, relayModule] = args;
  if (Object.keys(process.env).some(key => /^PG/i.test(key) || /^(DATABASE_URL|DB_SSL)$/i.test(key))) throw new Error('AMBIENT_CONNECTION_OVERRIDE');
  if (!/^[a-f0-9]{64}$/.test(authorizationHash) || !/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('PIN_INVALID');
  for (const file of [executable, authorization, relayModule]) {
    if (!path.isAbsolute(file) || fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) throw new Error('PATH_INVALID');
  }
  if (sha256(authorization) !== authorizationHash || sha256(relayModule) !== '3fa078e139d29f756f904034f8c970797c80b6d3e185564fedecca55dd3f62aa') throw new Error('ARTIFACT_PIN_INVALID');
  const record = fs.readFileSync(authorization, 'utf8');
  const connectionFileEnvironment = connectionFileEnvironmentFromAuthorization(record);
  const expectedExe = /^executableSha256=([a-f0-9]{64})$/m.exec(record);
  const expectedSupervisor = /^supervisorSourceSha256=([a-f0-9]{64})$/m.exec(record);
  if (!expectedExe || sha256(executable) !== expectedExe[1] || !expectedSupervisor || sha256(__filename) !== expectedSupervisor[1]) throw new Error('EXECUTION_PIN_INVALID');
  assertExecutableReady(executable);
  const { startLoopbackRelay } = require(relayModule);
  let cleaned = false;
  const relay = startLoopbackRelay({ bindAddress: '127.0.0.1', bindPort: 55432,
    targetHost: 'ballast.proxy.rlwy.net', targetPort: 33969, maxSessions: 1,
    lifetimeMs: 90000, onEvent: event => { if (event === 'CLEANUP_COMPLETE') cleaned = true; } });
  // Install failure handlers before startup; no upstream retry is possible.
  const done = relay.done.then(value => value.status === 'completed' && value.sessionsCompleted === 1, () => false);
  let result = null; let cleanup = false; let relaySucceeded = false;
  try {
    await relay.ready;
    result = await runBounded(executable, [authorization, authorizationHash, repository, sourceCommit],
      { envOverrides: connectionFileEnvironment });
  } finally {
    const stopAndDrain = Promise.resolve().then(() => relay.stop('RELAY_OPERATOR_STOP')).catch(() => {}).then(() => done)
      .then(ok => { relaySucceeded = ok; return cleaned; });
    cleanup = await Promise.race([stopAndDrain, new Promise(resolve => setTimeout(() => resolve(false), 4000))]);
  }
  console.log('READER_SYNC=' + (result?.completed && cleanup && relaySucceeded ? 'PASS' : 'UNKNOWN_OR_STOP'));
  console.log('WORKER_TERMINATED=' + String(result?.terminated === true).toUpperCase());
  console.log('RELAY_CLEANUP=' + (cleanup ? 'PASS' : 'FAIL'));
  if (!result?.completed || !cleanup || !relaySucceeded) process.exitCode = 1;
}

module.exports = { runBounded, cleanEnvironment, connectionFileEnvironmentFromAuthorization,
  assertExecutableReady, formatOperatorDiagnostic };
if (require.main === module) main(process.argv.slice(2)).catch(() => {
  console.log('READER_SYNC=STOP'); console.log('NO_AUTOMATIC_RETRY=TRUE'); process.exitCode = 1;
});
