'use strict';
// Creates its own local cluster; accepts no connection URL or production credentials.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { Pool } = require('pg');
const { applySyntheticTestSchema } = require('../../testSupport/applySyntheticTestSchema');
const { RELEASE_MIGRATIONS, migrationChecksum } = require('../../releaseMigrations');
assert.equal(process.platform, 'win32', 'WINDOWS_ONLY');
assert.equal(process.env.CI, 'true', 'CI_ONLY');
assert.equal(process.env.GITHUB_ACTIONS, 'true', 'GITHUB_ACTIONS_ONLY');
const bin = process.env.TQ_PG18_BIN;
assert.ok(bin && path.isAbsolute(bin), 'PG18_BIN_REQUIRED');
// Match the reviewed native launcher: preserve Windows startup dependencies and
// remove all ambient PostgreSQL connection/TLS overrides. This job receives no
// production credentials. Reconstructing a second Windows environment stalled
// Microsoft.PowerShell.Security loading on the hosted runner.
const env = {...process.env};
for(const key of Object.keys(env)) {
  if(/^(PG|DATABASE_URL$|DB_SSL$)/i.test(key)) delete env[key];
}
env.CI = 'true'; env.GITHUB_ACTIONS = 'true'; env.NODE_ENV = 'test';
const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tq-metadata-ci-'));
const finalRoot = path.join(path.dirname(root), 'tq-metadata-ci-' + crypto.randomBytes(8).toString('hex'));
fs.renameSync(root, finalRoot);
const data = path.join(finalRoot, 'data');
const sentinel = crypto.randomBytes(24).toString('hex');
const secret = crypto.randomBytes(36).toString('hex');
const database = 'tq_pre026_limited_test_ci';
const ps = path.join(env.SystemRoot, 'System32','WindowsPowerShell','v1.0','powershell.exe');
let stage = 'setup', started = false, cleaned = false, port = 0, pool;
const run = (file, args, extra = {}) => {
  const r = spawnSync(file, args, { cwd: finalRoot, env, encoding:'utf8', windowsHide:true,
    timeout:30000, maxBuffer:2*1024*1024, ...extra });
  if(r.error || r.signal || r.status !== 0) {
    const safeFailure=(r.stdout || '').match(/FAILURE=([A-Z_]+)/);
    const safeLine=(r.stdout || '').match(/ERROR_LINE=(\d+)/);
    const safeId=(r.stdout || '').match(/ERROR_ID=([A-Za-z0-9_]+)/);
    const safeCommand=(r.stdout || '').match(/ERROR_COMMAND=([A-Za-z0-9_]+)/);
    const safeGate=(r.stdout || '').match(/SQL_GATE=([A-Z_]+)/);
    const safeMarkers=(r.stdout || '').match(/COMPLETION_MARKERS=(ROLLBACK_\d+_OWNER_\d+_SUPPLEMENT_CATALOG_\d+_SUPPLEMENT_\d+_CHARS_\d+)/);
    const safeStages=[...(r.stdout || '').matchAll(/ACL_STAGE=([A-Z_]+)/g)];
    throw new Error('BOUNDED_COMMAND_FAILED_'+stage.replace(/-/g,'_').toUpperCase()+
      '_EXIT_'+(r.status===null?'NULL':r.status)+'_ERROR_'+(r.error?.code||'NONE')+
      (safeFailure?'_'+safeFailure[1]:'')+(safeLine?'_LINE_'+safeLine[1]:'')+
      (safeStages.length?'_LAST_'+safeStages[safeStages.length-1][1]:'')+
      (safeGate?'_SQL_GATE_'+safeGate[1]:'')+
      (safeMarkers?'_'+safeMarkers[1]:'')+
      (safeId?'_ID_'+safeId[1].toUpperCase():'')+(safeCommand?'_COMMAND_'+safeCommand[1].toUpperCase():''));
  }
  assert.ok(!(r.stdout || '').includes(secret) && !(r.stderr || '').includes(secret), 'SECRET_OUTPUT');
  return r.stdout;
};
const protect = (files = false) => {
  const code = [
    "$ErrorActionPreference='Stop'",
    '[Console]::Out.WriteLine("ACL_STAGE=SCRIPT_START")',
    'Import-Module (Join-Path $PSHOME "Modules/Microsoft.PowerShell.Security") -ErrorAction Stop',
    '[Console]::Out.WriteLine("ACL_STAGE=SECURITY_IMPORTED")',
    "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$targets=@(Get-Item -LiteralPath $env:TQ_FIXTURE_ROOT)",
    files ? "$targets=@(Get-ChildItem -LiteralPath $env:TQ_FIXTURE_ROOT -File)" : '',
    'foreach($item in $targets) {',
    '[Console]::Out.WriteLine("ACL_STAGE=GET_ACL_BEGIN")',
    '$a=Get-Acl -LiteralPath $item.FullName',
    '[Console]::Out.WriteLine("ACL_STAGE=GET_ACL_COMPLETE")',
    '$a.SetAccessRuleProtection($true,$false)',
    'foreach($r in @($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))) { [void]$a.RemoveAccessRuleSpecific($r) }',
    '$a.SetOwner($sid)',
    "foreach($s in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) {",
    '$flags=if($item.PSIsContainer) { [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit } else { [Security.AccessControl.InheritanceFlags]::None }',
    '$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($s,[Security.AccessControl.FileSystemRights]::FullControl,$flags,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow))',
    '}',
    'Set-Acl -LiteralPath $item.FullName -AclObject $a',
    '[Console]::Out.WriteLine("ACL_STAGE=SET_ACL_COMPLETE")',
    '}'
  ].join('\n');
  run(ps, ['-NoLogo','-NoProfile','-NonInteractive','-Command',code],
    {env:{...env,TQ_FIXTURE_ROOT:finalRoot}});
};
const write = (name, text) => fs.writeFileSync(path.join(finalRoot, name), text, {flag:'wx',encoding:'utf8'});
async function main() {
  try {
    protect();
    const listener = net.createServer();
    await new Promise((resolve,reject) => {listener.once('error',reject); listener.listen(0,'127.0.0.1',resolve);});
    port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    assert.notEqual(port, 55432);
    stage='version';
    assert.match(run(path.join(bin,'psql.exe'),['--version']), /^psql \(PostgreSQL\) 18\./);
    write('init-password', secret+'\n');
    protect(true);
    stage='initdb';
    run(path.join(bin,'initdb.exe'),['-D',data,'-U','postgres','-A','scram-sha-256','--pwfile='+path.join(finalRoot,'init-password'),'--encoding=UTF8','--locale=C']);
    stage='tls-fixture';
    run('openssl.exe',['req','-new','-x509','-newkey','rsa:2048','-sha256','-nodes','-days','1','-subj','/CN=localhost',
      '-addext','subjectAltName=DNS:localhost','-keyout',path.join(finalRoot,'server.key'),'-out',path.join(finalRoot,'server.crt')]);
    fs.appendFileSync(path.join(data,'postgresql.conf'),
      "\nlisten_addresses='127.0.0.1'\nport="+port+"\nssl=on\nssl_cert_file='"+path.join(finalRoot,'server.crt').replace(/\\/g,'/')+
      "'\nssl_key_file='"+path.join(finalRoot,'server.key').replace(/\\/g,'/')+"'\n");
    stage='server-start'; started=true;
    run(path.join(bin,'pg_ctl.exe'),['-D',data,'-l',path.join(finalRoot,'server.log'),'-w','-t','20','start'],
      {stdio:['ignore','ignore','ignore']});
    const pid = fs.readFileSync(path.join(data,'postmaster.pid'),'utf8').split(/\r?\n/);
    assert.equal(path.resolve(pid[1].replace(/\//g,'\\')).toLowerCase(), path.resolve(data).toLowerCase());
    assert.equal(Number(pid[3]),port); assert.equal(pid[5],'127.0.0.1');
    stage='seed';
    const connection = {host:'127.0.0.1',port,user:'postgres',password:secret,database:'postgres',
      ssl:{ca:fs.readFileSync(path.join(finalRoot,'server.crt'),'utf8'),servername:'localhost',rejectUnauthorized:true},
      connectionTimeoutMillis:5000};
    pool = new Pool(connection);
    await pool.query('CREATE DATABASE '+database);
    await pool.query("COMMENT ON DATABASE "+database+" IS 'tq-disposable-ci:"+sentinel+"'");
    await pool.end();
    pool = new Pool({...connection,database});
    // Existing fixture enforces the independently generated per-run database sentinel.
    process.env.NODE_ENV='test'; process.env.CI='true'; process.env.TQ_DISPOSABLE_DB_SENTINEL=sentinel;
    await applySyntheticTestSchema(pool, 'postgresql://127.0.0.1:'+port+'/'+database, {includeMigration026:false});
    await pool.query('CREATE TABLE public.schema_migrations (version integer PRIMARY KEY, filename varchar(255) NOT NULL, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)');
    for(const m of RELEASE_MIGRATIONS.filter(m => m.version>=18 && m.version<=25)) {
      const repoRoot=path.resolve(__dirname,'../../../..');
      const blob=spawnSync('git.exe',['-C',repoRoot,'show','HEAD:capstone/backend/migrations/'+m.file],
        {cwd:repoRoot,env,encoding:'buffer',windowsHide:true,timeout:10000,maxBuffer:2*1024*1024});
      if(blob.error || blob.signal || blob.status!==0 || !Buffer.isBuffer(blob.stdout)) throw new Error('CANONICAL_MIGRATION_BLOB_UNAVAILABLE');
      const source=blob.stdout.toString('utf8');
      if(!Buffer.from(source,'utf8').equals(blob.stdout)) throw new Error('CANONICAL_MIGRATION_BLOB_ENCODING_INVALID');
      await pool.query('INSERT INTO public.schema_migrations(version,filename,checksum) VALUES($1,$2,$3)',
        [m.version,m.file,migrationChecksum(source)]);
    }
    await pool.query("CREATE ROLE tq_ci_runtime NOLOGIN; CREATE TABLE public.tq_ci_canary(id int, private_value text); INSERT INTO public.tq_ci_canary VALUES(1,'CI_ONLY_PRIVATE_ROW_CANARY')");
    write('service.conf','[tq_synthetic_metadata]\nhost=localhost\nhostaddr=127.0.0.1\nport='+port+
      '\ndbname='+database+'\nuser=postgres\nsslmode=verify-full\nsslrootcert='+path.join(finalRoot,'server.crt').replace(/\\/g,'/')+'\n');
    write('pass.conf','localhost:'+port+':'+database+':postgres:'+secret+'\n');
    write('fixture.json',JSON.stringify({database,address:'127.0.0.1',port,sentinel,psql:path.join(bin,'psql.exe'),
      service:path.join(finalRoot,'service.conf'),passfile:path.join(finalRoot,'pass.conf'),ca:path.join(finalRoot,'server.crt')}));
    protect(true);
    stage='shared-core-integration';
    const output = run(ps,['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(__dirname,'Invoke-SyntheticMetadata.ps1'),
      '-FixturePath',path.join(finalRoot,'fixture.json')],{timeout:120000});
    assert.match(output,/METADATA_PG18_INTEGRATION=PASS; PASSED=10; FAILED=0; SKIPPED=0/);
    process.stdout.write(output);
    const canary = await pool.query("SELECT count(*)=1 AND bool_and(private_value='CI_ONLY_PRIVATE_ROW_CANARY') AS ok FROM public.tq_ci_canary");
    assert.equal(canary.rows[0].ok,true,'CANARY_MUTATED');
    stage='synthetic-target-rejection';
    const cfg=JSON.parse(fs.readFileSync(path.join(finalRoot,'fixture.json'),'utf8'));
    cfg.address='ballast.proxy.rlwy.net'; cfg.database='railway';
    write('bad-fixture.json',JSON.stringify(cfg));
    protect(true);
    const rejected=spawnSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(__dirname,'Invoke-SyntheticMetadata.ps1'),'-FixturePath',path.join(finalRoot,'bad-fixture.json')],{env,encoding:'utf8',timeout:15000,windowsHide:true});
    assert.equal(rejected.status,1);
    assert.match(rejected.stdout,/SYNTHETIC_TARGET_REJECTED/);
    process.stdout.write('SYNTHETIC_PRODUCTION_TARGET_REJECTION=PASS\n');
  } catch(error) {
    error.testStage=stage;
    throw error;
  } finally {
    if(pool) await pool.end().catch(()=>{});
    stage='cleanup';
    if(started) run(path.join(bin,'pg_ctl.exe'),['-D',data,'-m','immediate','-w','-t','15','stop']);
    assert.ok(!fs.existsSync(path.join(data,'postmaster.pid')),'POSTMASTER_REMAINS');
    if(port) {
      const socket=net.connect({host:'127.0.0.1',port});
      const open=await new Promise(resolve => {socket.once('connect',()=>resolve(true));socket.once('error',()=>resolve(false));socket.setTimeout(2000,()=>resolve(true));});
      socket.destroy(); assert.equal(open,false,'LISTENER_REMAINS');
    }
    const expectedParent=fs.realpathSync.native(os.tmpdir());
    assert.equal(path.dirname(finalRoot),expectedParent);
    assert.match(path.basename(finalRoot),/^tq-metadata-ci-[a-f0-9]{16}$/);
    fs.rmSync(finalRoot,{recursive:true,force:false});
    cleaned=true;
  }
}
main().then(()=>process.stdout.write('CLEANUP=PASS; PRODUCTION_CONNECTIONS=0\n')).catch(error=>{
  const code=/^[A-Z][A-Z0-9_]+$/.test(error.message)?error.message:'INTEGRATION_FAILURE';
  process.stderr.write('METADATA_WINDOWS=STOP; STAGE='+(error.testStage||stage)+'; CODE='+code+'; CLEANUP='+cleaned+'\n');
  process.exitCode=1;
});
