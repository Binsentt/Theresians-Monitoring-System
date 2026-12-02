'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runBounded, cleanEnvironment, connectionFileEnvironmentFromAuthorization, assertExecutableReady, formatOperatorDiagnostic } = require('./productionReaderPasswordOperator.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('executable redirection artifacts are rejected before runtime startup', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-operator-redirect-'));
  const exe = path.join(root, 'reviewed.exe'); fs.writeFileSync(exe, 'synthetic placeholder');
  try {
    for (const suffix of ['.config', '.manifest', '.local']) {
      fs.writeFileSync(exe + suffix, 'synthetic unexpected redirection');
      assert.throws(() => assertExecutableReady(exe), /EXECUTABLE_REDIRECTION/);
      fs.unlinkSync(exe + suffix);
    }
    fs.writeFileSync(path.join(root, 'untrusted.dll'), 'synthetic placeholder');
    assert.throws(() => assertExecutableReady(exe), /EXECUTABLE_REDIRECTION/);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('supervisor uses only explicit system environment and never ambient database credentials', () => {
  const env = cleanEnvironment({ SystemRoot: 'system', PATH: 'path', PGPASSWORD: 'never', DATABASE_URL: 'never', TQ_READER_PASSFILE_SOURCE: 'never' });
  assert.deepEqual(env, { SystemRoot: 'system', PATH: 'path' });
});
test('authorized connection paths are extracted once and only from the pinned authorization record', () => {
  const record = [
    'adminServiceFile=C:\\private\\admin-service.conf',
    'adminPassfile=C:\\private\\admin-passfile.conf',
    'readerPassfile=C:\\private\\reader-passfile.conf',
    'native.libcrypto-3-x64.dll=' + 'a'.repeat(64),
    'password=SECRET_SENTINEL',
    ''
  ].join('\n');
  assert.deepEqual(connectionFileEnvironmentFromAuthorization(record), {
    PGSERVICEFILE: 'C:\\private\\admin-service.conf',
    PGPASSFILE: 'C:\\private\\admin-passfile.conf',
    TQ_READER_PASSFILE_SOURCE: 'C:\\private\\reader-passfile.conf'
  });
  for (const invalid of [
    record.replace('adminServiceFile=', 'duplicate=\nadminServiceFile='),
    record + 'adminPassfile=C:\\other\\pass.conf\n',
    record.replace('readerPassfile=C:\\private\\reader-passfile.conf', 'readerPassfile=relative\\reader-passfile.conf'),
    record.replace('adminPassfile=C:\\private\\admin-passfile.conf', 'adminPassfile=C:\\private\\..\\admin-passfile.conf'),
    record.replace('adminPassfile=C:\\private\\admin-passfile.conf', 'adminPassfile=C:\\private\\admin-passfile.conf:stream'),
    record.replace('adminServiceFile=C:\\private\\admin-service.conf', 'adminServiceFile=C:\\private\\admin-service.conf '),
    record.replace('adminServiceFile=C:\\private\\admin-service.conf', 'adminServiceFile=C:\\private\\admin-service.conf\nadminServiceFile=C:\\other\\service.conf')
  ]) assert.throws(() => connectionFileEnvironmentFromAuthorization(invalid), /AUTH_CONNECTION_PATHS/);
});
test('native libpq startup environment accepts only the three validated connection paths', () => {
  const env = cleanEnvironment({ SystemRoot: 'system', PATH: 'path', PGPASSWORD: 'ambient-secret' }, {
    PGSERVICEFILE: 'C:\\private\\admin-service.conf',
    PGPASSFILE: 'C:\\private\\admin-passfile.conf',
    TQ_READER_PASSFILE_SOURCE: 'C:\\private\\reader-passfile.conf'
  });
  assert.deepEqual(env, {
    SystemRoot: 'system', PATH: 'path',
    PGSERVICEFILE: 'C:\\private\\admin-service.conf',
    PGPASSFILE: 'C:\\private\\admin-passfile.conf',
    TQ_READER_PASSFILE_SOURCE: 'C:\\private\\reader-passfile.conf'
  });
  assert.throws(() => cleanEnvironment({}, { PGPASSWORD: 'secret' }), /ENVIRONMENT_OVERRIDE/);
  assert.throws(() => cleanEnvironment({}, { PGPASSFILE: 'relative\\passfile' }), /ENVIRONMENT_OVERRIDE/);
});
test('bounded child receives validated paths in its native startup environment', async () => {
  const envOverrides = {
    PGSERVICEFILE: 'C:\\synthetic\\service.conf',
    PGPASSFILE: 'C:\\synthetic\\pass.conf',
    TQ_READER_PASSFILE_SOURCE: 'C:\\synthetic\\reader-pass.conf'
  };
  const code = 'const e=process.env; if(e.PGSERVICEFILE!=="C:\\\\synthetic\\\\service.conf"||e.PGPASSFILE!=="C:\\\\synthetic\\\\pass.conf"||e.TQ_READER_PASSFILE_SOURCE!=="C:\\\\synthetic\\\\reader-pass.conf")process.exit(4);console.log("SYNC=PASS\\nOPERATOR_RESULT=PASS")';
  const r = await runBounded(process.execPath, ['-e', code], { timeoutMs: 5000, envOverrides });
  assert.equal(r.exitCode, 0);
  assert.equal(r.completed, true);
});
test('supervisor captures completion without forwarding arbitrary child output', async () => {
  const r = await runBounded(process.execPath, ['-e', 'console.log("SYNC=PASS\\nOPERATOR_RESULT=PASS")'], { timeoutMs: 5000 });
  assert.equal(r.exitCode, 0); assert.equal(r.completed, true); assert.equal(r.outputComplete, true);
  assert.equal(Object.hasOwn(r, 'stdout'), false);
});
test('supervisor reports independently observed worker gates when a later operator gate fails', async () => {
  const output = ['TARGET_IDENTITY=PASS', 'PASSWORD_SYNC_OPERATION=PASS',
    'ROLE_PROPERTIES_UNCHANGED=PASS', 'SYNC=PASS', 'OPERATOR_RESULT=UNKNOWN'].join('\n');
  const r = await runBounded(process.execPath, ['-e', `console.log(${JSON.stringify(output)})`], { timeoutMs: 5000 });
  assert.equal(r.completed, false);
  assert.equal(r.identityVerified, true);
  assert.equal(r.passwordSynchronized, true);
  assert.equal(r.rolePropertiesPreserved, true);
  assert.equal(Object.hasOwn(r, 'stdout'), false);
});
test('supervisor exposes only allowlisted operator gate categories and rejects unknown diagnostic text', async () => {
  const known = await runBounded(process.execPath, ['-e', 'console.log("OPERATOR_GATE=FAIL:SOURCE_CLEAN\\nOPERATOR_RESULT=STOP")'], { timeoutMs: 5000 });
  assert.equal(known.outputComplete, true);
  assert.equal(known.completed, false);
  assert.equal(known.operatorGateFailure, 'SOURCE_CLEAN');
  assert.match(formatOperatorDiagnostic(known), /OPERATOR_GATE_FAILURE=SOURCE_CLEAN/);

  const generic = await runBounded(process.execPath, ['-e', 'console.log("OPERATOR_GATE=FAIL:CLOSED\\nOPERATOR_RESULT=STOP")'], { timeoutMs: 5000 });
  assert.equal(generic.outputComplete, true);
  assert.equal(generic.completed, false);
  assert.equal(generic.operatorGateFailure, 'CLOSED');

  const unknown = await runBounded(process.execPath,
    ['-e', 'console.log("OPERATOR_GATE=FAIL:SECRET_SENTINEL\\nOPERATOR_RESULT=STOP")'], { timeoutMs: 5000 });
  assert.equal(unknown.outputComplete, false);
  assert.equal(unknown.completed, false);
  assert.equal(unknown.operatorGateFailure, null);
  assert.equal(formatOperatorDiagnostic(unknown).includes('SECRET_SENTINEL'), false);
});
test('operator diagnostic exposes only fixed status flags and never child output or extra values', () => {
  const diagnostic = formatOperatorDiagnostic({
    exitCode: 0, terminated: true, timedOut: false, outputComplete: true,
    completed: false, identityVerified: true, passwordSynchronized: false,
    rolePropertiesPreserved: true, stdout: 'SECRET_SENTINEL', error: 'PRIVATE_PATH_SENTINEL'
  });
  assert.equal(diagnostic,
    'OPERATOR_EXIT_CODE=0\n' +
    'OPERATOR_TERMINATED=TRUE\n' +
    'OPERATOR_TIMED_OUT=FALSE\n' +
    'OPERATOR_OUTPUT_COMPLETE=TRUE\n' +
    'OPERATOR_COMPLETED=FALSE\n' +
    'OPERATOR_GATE_FAILURE=NONE\n' +
    'OPERATOR_IDENTITY_VERIFIED=TRUE\n' +
    'OPERATOR_PASSWORD_SYNCHRONIZED=FALSE\n' +
    'OPERATOR_ROLE_PROPERTIES_PRESERVED=TRUE');
  assert.equal(diagnostic.includes('SECRET_SENTINEL'), false);
  assert.equal(diagnostic.includes('PRIVATE_PATH_SENTINEL'), false);
  assert.equal(formatOperatorDiagnostic({ exitCode: null, stdout: 'ignored' }).split('\n')[0], 'OPERATOR_EXIT_CODE=NONE');
});
test('supervisor bounds a stuck worker and reports unknown without retry', async () => {
  const r = await runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 150 });
  assert.equal(r.timedOut, true); assert.equal(r.completed, false); assert.equal(r.terminated, true);
});
test('supervisor fails closed on unexpected output and output overflow', async () => {
  const bad = await runBounded(process.execPath, ['-e', 'console.log("sensitive unexpected text")'], { timeoutMs: 5000 });
  assert.equal(bad.outputComplete, false); assert.equal(bad.completed, false);
  const cap = await runBounded(process.execPath, ['-e', 'process.stdout.write("X".repeat(70000));setInterval(()=>{},1000)'], { timeoutMs: 5000 });
  assert.equal(cap.outputComplete, false); assert.equal(cap.terminated, true); assert.equal(cap.completed, false);
});
test('supervisor rejects nonzero exit, missing completion, and stderr', async () => {
  for (const code of ['process.exit(3)', 'console.log("TARGET_IDENTITY=PASS")', 'console.error("unexpected");console.log("SYNC=PASS")']) {
    assert.equal((await runBounded(process.execPath, ['-e', code], { timeoutMs: 5000 })).completed, false);
  }
});
test('supervisor rejects contradictory completion even with a zero exit', async () => {
  const r = await runBounded(process.execPath, ['-e', 'console.log("AUTH_OR_TLS=FAIL\\nSYNC=PASS\\nOPERATOR_RESULT=PASS")'], { timeoutMs: 5000 });
  assert.equal(r.completed, false);
});
test('a POSIX descendant retaining output handles cannot turn incomplete output into success', {
  skip: process.platform === 'win32' ? 'Windows Node stdio does not retain these POSIX-style inherited pipe handles' : false
}, async () => {
  const script = 'const c=require("node:child_process").spawn(process.execPath,["-e",\'process.stdout.write("TARGET_IDENTITY=PASS\\n");process.send("ready");setTimeout(()=>process.stdout.write("X"),1800)\'],{stdio:["ignore",1,2,"ipc"],windowsHide:true});c.once("message",()=>{console.log("SYNC=PASS\\nOPERATOR_RESULT=PASS");c.disconnect();c.unref()})';
  const started = Date.now();
  const r = await runBounded(process.execPath, ['-e', script], { timeoutMs: 5000 });
  assert.equal(r.outputComplete, false); assert.equal(r.completed, false);
  assert.ok(Date.now() - started < 4000);
});
