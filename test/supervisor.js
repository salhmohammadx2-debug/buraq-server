// Supervisor test: runs src/supervisor.js from a TEMP git clone (with a temp
// bare origin) on spare ports + a temp DB, so the update endpoint is tested
// against a real `git pull --ff-only` and nothing touches the real repo,
// its config, or its database.
// Run:  node test/supervisor.js   (also part of `npm test`)
// Exit code 0 = all checks passed.
import { spawn, execFileSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync,
  symlinkSync, unlinkSync, rmSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidBackupName, needsNpmInstall, GIT_PULL_COMMAND, NPM_INSTALL_COMMAND } from '../src/supervisor.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const basePort = 21000 + (process.pid % 15000);
const PORT = basePort;
const SUP_PORT = basePort + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const SUP = `http://127.0.0.1:${SUP_PORT}`;
const ADMIN_TOKEN = 'test-admin-token-supervisor';
const adminH = { Authorization: `Bearer ${ADMIN_TOKEN}` };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function j(method, url, body, headers = {}) {
  const r = await fetch(url, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data, headers: r.headers };
}
async function waitFor(fn, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await fn()) return true; } catch { /* not up yet */ }
    await sleep(200);
  }
  return false;
}
const healthOk = async (headers = {}) => {
  try { return (await fetch(BASE + '/health', { headers })).ok; } catch { return false; }
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const gitCommit = (cwd, msg) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@test.local', 'commit', '-m', msg);

async function main() {
  console.log('Buraq supervisor test (temp git clone)');

  // Unit checks: fixed commands + name validation (no request input in args).
  check('update uses fixed git pull --ff-only', JSON.stringify(GIT_PULL_COMMAND) === JSON.stringify(['git', ['pull', '--ff-only']]));
  check('npm install command is fixed', NPM_INSTALL_COMMAND[1].join(' ') === 'install --no-audit --no-fund');
  check('npm install needed when package.json changed', needsNpmInstall(['src/server.js', 'package.json']) === true);
  check('npm install needed when package-lock.json changed', needsNpmInstall(['package-lock.json']) === true);
  check('npm install skipped for code-only change', needsNpmInstall(['src/server.js', 'README.md']) === false);
  check('valid backup name accepted', isValidBackupName('buraq-20261213T120000-123.db') === true);
  check('traversal backup names rejected',
    ['../buraq-x.db', 'buraq-../x.db', 'buraq-x/../../y.db', '/etc/passwd', 'buraq-x.txt', 'other.db', 'buraq-.db']
      .every((n) => isValidBackupName(n) === false));

  // Temp bare origin + seed clone + work clone (the supervisor runs in work).
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-supervisor-test-'));
  const origin = join(tmp, 'origin.git');
  const seed = join(tmp, 'seed');
  const work = join(tmp, 'work');
  mkdirSync(origin); git(origin, 'init', '--bare', '-b', 'master', '.');
  mkdirSync(seed); git(seed, 'init', '-b', 'master', '.');
  cpSync(join(REPO, 'src'), join(seed, 'src'), { recursive: true });
  for (const f of ['package.json', 'package-lock.json', 'README.md', '.gitignore']) {
    cpSync(join(REPO, f), join(seed, f));
  }
  git(seed, 'add', '-A'); gitCommit(seed, 'seed');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', 'origin', 'master');
  git(tmp, 'clone', '-b', 'master', origin, work);
  symlinkSync(join(REPO, 'node_modules'), join(work, 'node_modules'), 'junction');
  writeFileSync(join(work, 'buraq.config.json'), JSON.stringify({
    customKey: 'keep-me', requireAuth: false, allowDevOtp: true,
  }, null, 2));

  const env = {
    ...process.env, PORT: String(PORT), SUPERVISOR_PORT: String(SUP_PORT),
    DB_PATH: join(work, 'data', 'test.db'), ADMIN_TOKEN,
    REQUIRE_AUTH: 'false', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false',
  };
  let sup = spawn('node', ['src/supervisor.js'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let supLogs = '';
  sup.stdout.on('data', (d) => { supLogs += d; });
  sup.stderr.on('data', (d) => { supLogs += d; });

  try {
    check('supervisor boots + server auto-starts', await waitFor(async () => {
      const s = await j('GET', SUP + '/supervisor/status', undefined, adminH);
      return s.status === 200 && s.data.running === true && (await healthOk());
    }), supLogs.slice(-500));

    const status = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data;
    check('status shape', status.running === true && status.healthy === true && typeof status.pid === 'number'
      && typeof status.uptime_sec === 'number' && !!status.started_at
      && !!status.server_version && status.node_version === process.version
      && status.db_path.endsWith('test.db') && status.db_size_bytes > 0
      && typeof status.memory_mb === 'number' && !!status.supervisor_version,
      JSON.stringify(status));

    // Auth: every endpoint class rejects missing + wrong token with 403.
    const endpoints = [
      ['GET', '/supervisor/status'], ['POST', '/supervisor/start'], ['POST', '/supervisor/stop'],
      ['POST', '/supervisor/restart'], ['POST', '/supervisor/update'], ['GET', '/supervisor/logs'],
      ['POST', '/supervisor/backup'], ['GET', '/supervisor/backups'],
      ['GET', '/supervisor/backup/buraq-x.db'], ['POST', '/supervisor/config', { require_auth: true }],
    ];
    const noToken = [];
    const wrongToken = [];
    for (const [m, p, b] of endpoints) {
      const a = await j(m, SUP + p, b);
      if (a.status !== 403 || !a.data.error) noToken.push(`${m} ${p} -> ${a.status}`);
      const c = await j(m, SUP + p, b, { Authorization: 'Bearer wrong-token' });
      if (c.status !== 403 || !c.data.error) wrongToken.push(`${m} ${p} -> ${c.status}`);
    }
    check('no token -> 403 on every endpoint', noToken.length === 0, noToken.join('; '));
    check('wrong token -> 403 on every endpoint', wrongToken.length === 0, wrongToken.join('; '));
    check('rejected stop/config did not affect server', await healthOk());

    // Logs
    const logs = await j('GET', SUP + '/supervisor/logs?lines=200', undefined, adminH);
    check('logs tail returns server lines', logs.status === 200 && Array.isArray(logs.data.lines)
      && logs.data.lines.some((l) => l.includes('listening on')), JSON.stringify(logs.data.lines?.slice(-3)));
    const logs5 = await j('GET', SUP + '/supervisor/logs?lines=5', undefined, adminH);
    check('logs lines param respected', logs5.data.lines.length <= 5);
    check('admin token never in logs', !logs.data.lines.some((l) => l.includes(ADMIN_TOKEN))
      && !readFileSync(join(work, 'logs', 'server.log'), 'utf8').includes(ADMIN_TOKEN));

    // Backup create + list + download
    const backup = await j('POST', SUP + '/supervisor/backup', {}, adminH);
    check('backup created', backup.status === 201 && isValidBackupName(backup.data.name)
      && backup.data.size_bytes > 0 && !!backup.data.created_at, JSON.stringify(backup.data));
    const backups = await j('GET', SUP + '/supervisor/backups', undefined, adminH);
    check('backup listed', backups.data.backups.some((b) => b.name === backup.data.name));
    const dl = await fetch(`${SUP}/supervisor/backup/${backup.data.name}`, { headers: adminH });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    check('backup downloads as a real SQLite file', dl.status === 200
      && dlBuf.subarray(0, 15).toString() === 'SQLite format 3'
      && dlBuf.length === backup.data.size_bytes);
    const traversal = await j('GET', SUP + '/supervisor/backup/..%2f..%2fburaq.config.json', undefined, adminH);
    check('backup path traversal rejected', traversal.status === 400, `got ${traversal.status}`);
    const badName = await j('GET', SUP + '/supervisor/backup/evil.txt', undefined, adminH);
    check('non-backup filename rejected', badName.status === 400);

    // Config toggle: unknown key + non-boolean rejected
    const unknownKey = await j('POST', SUP + '/supervisor/config', { port: 9999 }, adminH);
    check('unknown config key rejected', unknownKey.status === 400);
    const nonBool = await j('POST', SUP + '/supervisor/config', { require_auth: 'yes' }, adminH);
    check('non-boolean config value rejected', nonBool.status === 400);

    // Config toggle require_auth=true persists, preserves other keys,
    // restarts the child, and takes effect (unauthenticated /health -> 401).
    const pidBefore = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data.pid;
    const cfgOn = await j('POST', SUP + '/supervisor/config', { require_auth: true }, adminH);
    check('config require_auth=true applied + restarted', cfgOn.status === 200
      && cfgOn.data.require_auth === true && cfgOn.data.restarted === true, JSON.stringify(cfgOn.data));
    const fileCfg = JSON.parse(readFileSync(join(work, 'buraq.config.json'), 'utf8'));
    check('config persisted to buraq.config.json, other keys preserved',
      fileCfg.requireAuth === true && fileCfg.customKey === 'keep-me' && fileCfg.allowDevOtp === true,
      JSON.stringify(fileCfg));
    check('child restarted with new config (pid changed, auth enforced, health public)', await waitFor(async () => {
      const s = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data;
      const prot = await j('GET', BASE + '/api/v1/trips');
      return s.pid && s.pid !== pidBefore && s.healthy === true && (await healthOk())
        && prot.status === 401 && prot.data.error === 'unauthorized';
    }));
    const cfgOff = await j('POST', SUP + '/supervisor/config',
      { require_auth: false, allow_dev_otp: false }, adminH);
    check('config toggled back (require_auth=false, allow_dev_otp=false)',
      cfgOff.status === 200 && cfgOff.data.require_auth === false && cfgOff.data.allow_dev_otp === false
      && (await waitFor(() => healthOk())));
    const otpReq = await j('POST', BASE + '/api/v1/auth/otp/request', { phone: '01000000009' });
    const otpVerify = await j('POST', BASE + '/api/v1/auth/otp/verify', { phone: '01000000009', code: '000000' });
    check('allow_dev_otp=false fails honestly (clear error code, no fake SMS)',
      otpReq.status === 503 && otpReq.data.error === 'otp_provider_not_connected'
      && otpVerify.status === 400 && otpVerify.data.error === 'otp_provider_not_connected',
      JSON.stringify({ otpReq: otpReq.data, otpVerify: otpVerify.data }));

    // Stop / start / restart cycle
    const stop = await j('POST', SUP + '/supervisor/stop', {}, adminH);
    check('stop reports running:false', stop.status === 200 && stop.data.running === false);
    check('server actually stops answering /health', !(await healthOk()));
    await sleep(2600); // longer than the first crash-backoff delay
    const stoppedStatus = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data;
    check('intentional stop does NOT auto-restart', stoppedStatus.running === false
      && stoppedStatus.pid === null && !!stoppedStatus.last_exit && !(await healthOk()));
    const start = await j('POST', SUP + '/supervisor/start', {}, adminH);
    check('start brings server back', start.data.running === true && typeof start.data.pid === 'number'
      && (await waitFor(() => healthOk())));
    const restart = await j('POST', SUP + '/supervisor/restart', {}, adminH);
    check('restart cycles the child (new pid, health ok)', restart.data.running === true
      && restart.data.pid !== start.data.pid && (await waitFor(() => healthOk())));

    // Crash auto-restart
    const crashPid = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data.pid;
    process.kill(crashPid, 'SIGKILL');
    check('unexpected crash auto-restarts (new pid, health back)', await waitFor(async () => {
      const s = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data;
      return s.running && s.pid && s.pid !== crashPid && (await healthOk());
    }, 12000));

    // Update against the temp origin: push a new commit, then pull via API.
    writeFileSync(join(seed, 'README.md'), readFileSync(join(seed, 'README.md'), 'utf8') + '\nUPDATE-MARKER-1\n');
    git(seed, 'add', '-A'); gitCommit(seed, 'update marker');
    git(seed, 'push', 'origin', 'master');
    const pidPreUpdate = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data.pid;
    const update = await j('POST', SUP + '/supervisor/update', {}, adminH);
    check('update pulls new commit + restarts', update.status === 200 && update.data.updated === true
      && update.data.restarted === true && typeof update.data.pull_summary === 'string'
      && readFileSync(join(work, 'README.md'), 'utf8').includes('UPDATE-MARKER-1'),
      JSON.stringify(update.data));
    check('server healthy after update (new pid)', await waitFor(async () => {
      const s = (await j('GET', SUP + '/supervisor/status', undefined, adminH)).data;
      return s.pid && s.pid !== pidPreUpdate && (await healthOk());
    }));
    const updateAgain = await j('POST', SUP + '/supervisor/update', {}, adminH);
    check('update with nothing new is honest (updated:false, no restart)',
      updateAgain.data.updated === false && updateAgain.data.restarted === false && (await healthOk()),
      JSON.stringify(updateAgain.data));
    git(work, 'remote', 'set-url', 'origin', join(tmp, 'does-not-exist.git'));
    const updateBroken = await j('POST', SUP + '/supervisor/update', {}, adminH);
    check('update git failure is honest + server left running',
      updateBroken.data.updated === false && updateBroken.data.restarted === false
      && updateBroken.data.error === 'git_pull_failed' && (await healthOk()),
      JSON.stringify(updateBroken.data));

    // Token generation: with no ADMIN_TOKEN configured, the supervisor mints
    // one via the same auth logic as the server, prints it once to its own
    // console, persists it in the DB, and the child server shares it.
    await j('POST', SUP + '/supervisor/stop', {}, adminH);
    sup.kill('SIGTERM');
    await waitFor(() => sup.exitCode !== null, 4000);
    const envNoToken = { ...env };
    delete envNoToken.ADMIN_TOKEN;
    supLogs = '';
    sup = spawn('node', ['src/supervisor.js'], { cwd: work, env: envNoToken, stdio: ['ignore', 'pipe', 'pipe'] });
    sup.stdout.on('data', (d) => { supLogs += d; });
    sup.stderr.on('data', (d) => { supLogs += d; });
    const minted = await waitFor(async () => /admin token.*: ([a-f0-9]{64})/.test(supLogs) && (await healthOk()));
    const mintedToken = supLogs.match(/admin token.*: ([a-f0-9]{64})/)?.[1];
    check('supervisor mints + prints admin token once when none configured', minted && !!mintedToken);
    const mintedStatus = await j('GET', SUP + '/supervisor/status', undefined,
      { Authorization: `Bearer ${mintedToken}` });
    check('minted token works on supervisor + is shared with server',
      mintedStatus.status === 200 && mintedStatus.data.running === true
      && (await j('GET', BASE + '/api/v1/complaints', undefined,
        { Authorization: `Bearer ${mintedToken}` })).status === 200);
    check('minted token not written to log file',
      !readFileSync(join(work, 'logs', 'server.log'), 'utf8').includes(mintedToken));

    console.log(`\nResult: ${pass} passed, ${fail} failed.`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { await j('POST', SUP + '/supervisor/stop', {}, adminH); } catch { /* already down */ }
    sup.kill('SIGTERM');
    await waitFor(() => sup.exitCode !== null, 4000);
    if (sup.exitCode === null) sup.kill('SIGKILL');
    try { unlinkSync(join(work, 'node_modules')); } catch { /* symlink already gone */ }
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error('SUPERVISOR TEST CRASH', e); process.exit(1); });
