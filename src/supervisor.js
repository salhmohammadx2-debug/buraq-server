// Buraq supervisor — a tiny always-on process that manages the main server
// (node src/server.js) as a child process, so the admin app can start / stop /
// restart / update the server, view status + logs, take DB backups, and toggle
// two config flags — without going back to Termux.
//
// SECURITY BOUNDARY (absolute): there is NO arbitrary code/command execution
// endpoint here, ever. Only the fixed actions below exist. Every endpoint
// requires the admin token (Authorization: Bearer <token>, the same token the
// main server uses). No user input ever reaches a spawned command: external
// tools run via execFile with fixed argument arrays and no shell. The admin
// token is never written to the log file.
import { createServer, get as httpGet } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, statSync, writeFileSync, createReadStream,
} from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';

export const SUPERVISOR_VERSION = '1.0.0';
const ROOT = config.root;
const SUPERVISOR_PORT = Number(process.env.SUPERVISOR_PORT || 3001);
const SUPERVISOR_HOST = process.env.SUPERVISOR_HOST || '0.0.0.0';
const LOG_DIR = resolve(ROOT, 'logs');
const LOG_FILE = resolve(LOG_DIR, 'server.log');
const LOG_OLD = resolve(LOG_DIR, 'server.log.old');
const LOG_ROTATE_BYTES = 1024 * 1024; // ~1MB, keep one .old
const BACKUP_DIR = resolve(ROOT, 'backups');
const CONFIG_FILE = resolve(ROOT, 'buraq.config.json');
const STOP_TIMEOUT_MS = 5000;
const CRASH_BACKOFF_MS = 2000; // initial, doubles each rapid retry
const CRASH_MAX_RAPID_RETRIES = 5;
const CRASH_RAPID_WINDOW_MS = 30000; // ran longer than this = not a rapid crash

// The ONLY config keys the admin app may toggle (request name -> file key).
export const CONFIG_KEYS = { require_auth: 'requireAuth', allow_dev_otp: 'allowDevOtp' };

// Fixed external commands. Nothing from a request is ever added to these.
export const GIT_PULL_COMMAND = ['git', ['pull', '--ff-only']];
export const NPM_INSTALL_COMMAND = [
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['install', '--no-audit', '--no-fund'],
];
export function needsNpmInstall(changedFiles) {
  return changedFiles.some((f) => f === 'package.json' || f === 'package-lock.json');
}
// Strict backup-name validation: buraq-<timestamp>.db and nothing else.
// Rejects path separators, "..", and anything outside the pattern.
export function isValidBackupName(name) {
  return typeof name === 'string'
    && /^buraq-[A-Za-z0-9][A-Za-z0-9._-]*\.db$/.test(name)
    && !name.includes('..')
    && !name.includes('/')
    && !name.includes('\\');
}

const state = {
  adminToken: '',
  lookupToken: null, // hash-lookup validator (plaintext token unknowable)
  child: null,
  running: false,
  startedAt: null,
  intentionalStop: false,
  crashCount: 0,
  restartTimer: null,
  exitWaiters: [],
  lastExit: null,
  // Effective flag values (env > file > defaults at boot; updated on toggle).
  flags: { requireAuth: config.requireAuth, allowDevOtp: config.allowDevOtp },
  // Set once a flag is toggled via the API, so the child env always matches
  // the file even if REQUIRE_AUTH / ALLOW_DEV_OTP were set in the environment.
  flagOverrides: {},
};

// ---------- logging (child stdout/stderr -> logs/server.log) ----------
function redact(text) {
  let out = String(text);
  if (state.adminToken) out = out.split(state.adminToken).join('[redacted]');
  // The child may mint+print a bootstrap admin token the supervisor does
  // not know (fresh DB): never persist it in the log file / logs endpoint.
  out = out.replace(/(admin token[^:\n]*:)\s*\S+/gi, '$1 [redacted]');
  return out;
}
function writeLog(chunk) {
  const text = redact(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  process.stdout.write(text); // mirror to the Termux console
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try {
      const size = statSync(LOG_FILE).size;
      if (size > 0 && size + Buffer.byteLength(text) > LOG_ROTATE_BYTES) {
        renameSync(LOG_FILE, LOG_OLD); // keep exactly one .old
      }
    } catch { /* no log file yet */ }
    appendFileSync(LOG_FILE, text);
  } catch { /* logging must never crash the supervisor */ }
}
function logEvent(msg) { writeLog(`[supervisor] ${msg}\n`); }

function readLogTail(lines) {
  const read = (p) => {
    try { return readFileSync(p, 'utf8').split('\n'); } catch { return []; }
  };
  let all = read(LOG_FILE);
  if (all.filter((l) => l.length).length < lines) all = [...read(LOG_OLD), ...all];
  return all.filter((l) => l.length > 0).slice(-lines);
}

// ---------- child process management ----------
function childEnv() {
  const env = { ...process.env };
  if (state.flagOverrides.requireAuth !== undefined) env.REQUIRE_AUTH = String(state.flagOverrides.requireAuth);
  if (state.flagOverrides.allowDevOtp !== undefined) env.ALLOW_DEV_OTP = String(state.flagOverrides.allowDevOtp);
  return env;
}

function startChild(reason = 'manual') {
  if (state.running && state.child) return state.child;
  if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = null; }
  state.intentionalStop = false;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  state.child = child;
  state.running = true;
  state.startedAt = new Date();
  logEvent(`starting server (pid ${child.pid}, reason: ${reason})`);
  child.stdout.on('data', writeLog);
  child.stderr.on('data', writeLog);
  child.on('error', (e) => logEvent(`server spawn error: ${e.message}`));
  child.on('exit', (code, signal) => {
    if (state.child !== child) return;
    const uptimeMs = state.startedAt ? Date.now() - state.startedAt.getTime() : 0;
    state.child = null;
    state.running = false;
    state.lastExit = { code, signal, at: new Date().toISOString() };
    const wasIntentional = state.intentionalStop;
    state.intentionalStop = false;
    logEvent(`server exited (code ${code}, signal ${signal}${wasIntentional ? ', intentional' : ''})`);
    for (const resolveWaiter of state.exitWaiters.splice(0)) resolveWaiter();
    if (!wasIntentional) scheduleCrashRestart(uptimeMs);
  });
  return child;
}

function scheduleCrashRestart(uptimeMs) {
  if (uptimeMs > CRASH_RAPID_WINDOW_MS) state.crashCount = 0;
  state.crashCount += 1;
  if (state.crashCount > CRASH_MAX_RAPID_RETRIES) {
    logEvent(`server crashed ${state.crashCount} times rapidly — staying down. Start it from the admin app.`);
    return;
  }
  const delay = Math.min(CRASH_BACKOFF_MS * 2 ** (state.crashCount - 1), 30000);
  logEvent(`auto-restarting server in ${Math.round(delay / 1000)}s (rapid crash ${state.crashCount}/${CRASH_MAX_RAPID_RETRIES})`);
  state.restartTimer = setTimeout(() => {
    state.restartTimer = null;
    withLock(async () => { if (!state.running) startChild('crash-restart'); });
  }, delay);
  state.restartTimer.unref?.();
}

function waitForExit(timeoutMs) {
  if (!state.running) return Promise.resolve(true);
  return new Promise((resolveWaiter) => {
    const timer = setTimeout(() => resolveWaiter(false), timeoutMs);
    state.exitWaiters.push(() => { clearTimeout(timer); resolveWaiter(true); });
  });
}

async function stopChild() {
  if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = null; }
  if (!state.running || !state.child) return false;
  state.intentionalStop = true; // intentional stop never auto-restarts
  const child = state.child;
  child.kill('SIGTERM');
  if (!(await waitForExit(STOP_TIMEOUT_MS))) {
    logEvent('server did not stop on SIGTERM — sending SIGKILL');
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    await waitForExit(2000);
  }
  return true;
}

async function restartChild() {
  await stopChild();
  state.crashCount = 0;
  const child = startChild('restart');
  return child.pid;
}

// Serialize start/stop/restart/update/config so they can never race.
let opChain = Promise.resolve();
function withLock(fn) {
  const run = opChain.then(fn, fn);
  opChain = run.catch(() => {});
  return run;
}

// ---------- helpers ----------
function send(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let data = '', tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      data += c;
      if (data.length > 64 * 1024) { tooLarge = true; data = ''; }
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('body_too_large'));
      if (!data) return resolveBody({});
      let parsed;
      try { parsed = JSON.parse(data); } catch { return reject(new Error('bad_json')); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new Error('invalid_body'));
      }
      resolveBody(parsed);
    });
    req.on('error', reject);
  });
}
function isAuthorized(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers['authorization'] || '');
  if (!m) return false;
  if (state.adminToken) {
    const given = Buffer.from(m[1]);
    const expected = Buffer.from(state.adminToken);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return true;
  }
  // Hashed session/bootstrap tokens: validate by SHA-256 lookup in a
  // short-lived DB connection (never held open — that would block the
  // child server's own writes). Server control (stop/update/backup) is
  // OWNER-only: bootstrap token or an active owner admin account;
  // helpers do not get supervisor access.
  if (state.lookupToken) {
    try { return state.lookupToken(m[1]); } catch { return false; }
  }
  return false;
}
function serverVersion() {
  try { return JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version || null; }
  catch { return null; }
}
// Probe the child's /health (public route) so status can distinguish
// "process spawned" from "actually answering". Without this, the admin app
// showed a stale «المشرف شغّل السيرفر بس لسه ما ردش علينا» warning while the
// status card already said running.
function probeHealth(timeoutMs = 800) {
  return new Promise((resolveProbe) => {
    if (!state.running) return resolveProbe(false);
    const req = httpGet(
      { host: '127.0.0.1', port: config.port, path: '/health', timeout: timeoutMs },
      (res) => { res.resume(); resolveProbe(res.statusCode === 200); },
    );
    req.on('timeout', () => { req.destroy(); resolveProbe(false); });
    req.on('error', () => resolveProbe(false));
  });
}
async function statusPayload() {
  let dbSize = 0;
  try { dbSize = statSync(config.dbPath).size; } catch { /* DB not created yet */ }
  const healthy = await probeHealth();
  return {
    running: state.running,
    healthy,
    pid: state.running && state.child ? state.child.pid : null,
    uptime_sec: state.running && state.startedAt
      ? Math.floor((Date.now() - state.startedAt.getTime()) / 1000) : 0,
    started_at: state.running && state.startedAt ? state.startedAt.toISOString() : null,
    server_version: serverVersion(),
    node_version: process.version,
    db_path: config.dbPath,
    db_size_bytes: dbSize,
    memory_mb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    supervisor_version: SUPERVISOR_VERSION,
    server_port: config.port,
    supervisor_port: SUPERVISOR_PORT,
    require_auth: state.flags.requireAuth,
    allow_dev_otp: state.flags.allowDevOtp,
    last_exit: state.lastExit,
  };
}
// Run one FIXED command (no shell, no request input in args). Never rejects.
function runFixed([file, args], timeoutMs) {
  return new Promise((resolveRun) => {
    execFile(file, args, {
      cwd: ROOT, timeout: timeoutMs, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      resolveRun({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''), stderr: String(stderr || ''),
        error: error ? error.message : null,
      });
    });
  });
}
function sanitizeSummary(text) {
  return redact(String(text || ''))
    .replace(/https?:\/\/[^@\s/]+@/g, 'https://[redacted]@') // strip any credentials in URLs
    .trim()
    .slice(0, 1000);
}

// ---------- actions ----------
async function actionUpdate() {
  const before = await runFixed(['git', ['rev-parse', 'HEAD']], 30000);
  const beforeHead = before.stdout.trim();
  if (before.code !== 0 || !/^[a-f0-9]{40}$/.test(beforeHead)) {
    return { updated: false, restarted: false, error: 'git_unavailable',
      pull_summary: sanitizeSummary(before.stderr || before.error || 'git rev-parse failed') };
  }
  const pull = await runFixed(GIT_PULL_COMMAND, 120000);
  const pullSummary = sanitizeSummary([pull.stdout, pull.stderr].filter(Boolean).join('\n'));
  if (pull.code !== 0) {
    // Honest failure: code unchanged, server left running as it was.
    logEvent(`update failed: git pull exited ${pull.code}`);
    return { updated: false, restarted: false, error: 'git_pull_failed', pull_summary: pullSummary };
  }
  const after = await runFixed(['git', ['rev-parse', 'HEAD']], 30000);
  const afterHead = after.stdout.trim();
  if (afterHead === beforeHead) {
    return { updated: false, restarted: false, already_up_to_date: true, pull_summary: pullSummary };
  }
  let changedFiles = [];
  if (/^[a-f0-9]{40}$/.test(afterHead)) {
    const diff = await runFixed(['git', ['diff', '--name-only', beforeHead, afterHead]], 30000);
    if (diff.code === 0) changedFiles = diff.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }
  if (needsNpmInstall(changedFiles)) {
    logEvent('package files changed in update — running npm install');
    const npm = await runFixed(NPM_INSTALL_COMMAND, 300000);
    if (npm.code !== 0) {
      // New code is pulled but dependencies failed: keep the OLD server
      // process running rather than restarting into a broken install.
      logEvent(`update: npm install failed (exit ${npm.code}) — server left running, not restarted`);
      return { updated: true, restarted: false, error: 'npm_install_failed',
        pull_summary: pullSummary, detail: sanitizeSummary([npm.stdout, npm.stderr].filter(Boolean).join('\n')) };
    }
  }
  let restarted = false;
  if (state.running) { await restartChild(); restarted = true; }
  logEvent(`update applied (${beforeHead.slice(0, 7)} -> ${afterHead.slice(0, 7)}), restarted: ${restarted}`);
  return { updated: true, restarted, pull_summary: pullSummary,
    changed_files: changedFiles.slice(0, 50), head: afterHead.slice(0, 7) };
}

async function actionBackup() {
  if (!existsSync(config.dbPath)) return { status: 404, error: 'db_not_found' };
  mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', 'T').replace(/\..+$/, '')
    + '-' + String(Date.now() % 1000).padStart(3, '0');
  let name = `buraq-${stamp}.db`;
  let dest = resolve(BACKUP_DIR, name);
  for (let i = 1; existsSync(dest); i++) { name = `buraq-${stamp}-${i}.db`; dest = resolve(BACKUP_DIR, name); }
  // VACUUM INTO gives a consistent snapshot even while the server is running
  // (a plain file copy could miss data still in the WAL).
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(config.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  } finally { db.close(); }
  const st = statSync(dest);
  logEvent(`backup created: ${name} (${st.size} bytes)`);
  return { name, size_bytes: st.size, created_at: st.mtime.toISOString() };
}

function listBackups() {
  let names = [];
  try { names = readdirSync(BACKUP_DIR); } catch { return []; }
  return names
    .filter(isValidBackupName)
    .map((name) => {
      try {
        const st = statSync(resolve(BACKUP_DIR, name));
        return { name, size_bytes: st.size, created_at: st.mtime.toISOString() };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

async function actionConfig(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, error: 'invalid_body' };
  }
  const keys = Object.keys(body);
  const unknown = keys.filter((k) => !Object.prototype.hasOwnProperty.call(CONFIG_KEYS, k));
  if (unknown.length) return { status: 400, error: 'unknown_config_key', keys: unknown };
  if (!keys.length) return { status: 400, error: 'no_config_keys' };
  for (const k of keys) {
    if (typeof body[k] !== 'boolean') return { status: 400, error: 'config_values_must_be_boolean', key: k };
  }
  let fileCfg = {};
  if (existsSync(CONFIG_FILE)) {
    try { fileCfg = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')); }
    catch { return { status: 500, error: 'config_file_unreadable' }; }
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) {
      return { status: 500, error: 'config_file_unreadable' };
    }
  }
  // Merge ONLY the two allowed keys (camelCase in the file, as config.js
  // reads them); every other key in the file is preserved untouched.
  for (const k of keys) {
    fileCfg[CONFIG_KEYS[k]] = body[k];
    delete fileCfg[k]; // drop any stray snake_case twin the server would ignore
    state.flags[CONFIG_KEYS[k]] = body[k];
    state.flagOverrides[CONFIG_KEYS[k]] = body[k];
  }
  const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(fileCfg, null, 2) + '\n');
  renameSync(tmp, CONFIG_FILE);
  let restarted = false;
  if (state.running) { await restartChild(); restarted = true; }
  logEvent(`config updated (${keys.map((k) => `${k}=${body[k]}`).join(', ')}), restarted: ${restarted}`);
  return {
    config: { require_auth: state.flags.requireAuth, allow_dev_otp: state.flags.allowDevOtp },
    require_auth: state.flags.requireAuth,
    allow_dev_otp: state.flags.allowDevOtp,
    restarted,
    running: state.running,
    pid: state.running && state.child ? state.child.pid : null,
  };
}

// ---------- HTTP API (every endpoint requires the admin token) ----------
// Online token-guessing against the supervisor is rate-limited per IP:
// 20 failed auths in 15 minutes locks that IP out of the supervisor.
const authFailures = new Map(); // ip -> { count, resetAt }
function supervisorAuthLocked(ip) {
  const b = authFailures.get(ip);
  return !!b && b.resetAt > Date.now() && b.count >= 20;
}
function supervisorAuthFailed(ip) {
  const now = Date.now();
  let b = authFailures.get(ip);
  if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + 15 * 60000 }; authFailures.set(ip, b); }
  b.count++;
}
async function handle(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    });
    return res.end();
  }
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  if (!path.startsWith('/supervisor/')) return send(res, 404, { error: 'not_found', path });
  const ip = req.socket?.remoteAddress || '';
  // Authorized owner is never locked out by someone else's guessing from
  // the same NAT/IP; guessing itself gets 429 once the budget is spent.
  if (!isAuthorized(req)) {
    if (supervisorAuthLocked(ip)) return send(res, 429, { error: 'too_many_requests' });
    supervisorAuthFailed(ip); return send(res, 403, { error: 'admin_only' });
  }

  try {
    if (req.method === 'GET' && path === '/supervisor/status') {
      return send(res, 200, await statusPayload());
    }
    if (req.method === 'GET' && path === '/supervisor/logs') {
      const lines = Math.min(1000, Math.max(1, Number(url.searchParams.get('lines')) || 200));
      return send(res, 200, { lines: readLogTail(lines) });
    }
    if (req.method === 'GET' && path === '/supervisor/backups') {
      return send(res, 200, { backups: listBackups() });
    }
    if (req.method === 'GET' && path.startsWith('/supervisor/backup/')) {
      let name;
      try { name = decodeURIComponent(path.slice('/supervisor/backup/'.length)); }
      catch { return send(res, 400, { error: 'invalid_backup_name' }); }
      if (!isValidBackupName(name)) return send(res, 400, { error: 'invalid_backup_name' });
      const file = resolve(BACKUP_DIR, name);
      if (dirname(file) !== BACKUP_DIR || basename(file) !== name) {
        return send(res, 400, { error: 'invalid_backup_name' });
      }
      if (!existsSync(file)) return send(res, 404, { error: 'backup_not_found' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Content-Length': statSync(file).size,
        'Access-Control-Allow-Origin': '*',
      });
      return createReadStream(file).pipe(res);
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (path === '/supervisor/start') {
        const out = await withLock(async () => {
          state.crashCount = 0;
          const child = startChild('manual');
          return { running: true, pid: child.pid };
        });
        return send(res, 200, out);
      }
      if (path === '/supervisor/stop') {
        const out = await withLock(async () => { await stopChild(); return { running: false }; });
        return send(res, 200, out);
      }
      if (path === '/supervisor/restart') {
        const out = await withLock(async () => ({ running: true, pid: await restartChild() }));
        return send(res, 200, out);
      }
      if (path === '/supervisor/update') {
        return send(res, 200, await withLock(actionUpdate));
      }
      if (path === '/supervisor/backup') {
        const out = await withLock(actionBackup);
        if (out.status) return send(res, out.status, { error: out.error });
        return send(res, 201, out);
      }
      if (path === '/supervisor/config') {
        const out = await withLock(() => actionConfig(body));
        if (out.status) { const { status, ...rest } = out; return send(res, status, rest); }
        return send(res, 200, out);
      }
    }
    return send(res, 404, { error: 'not_found', path });
  } catch (e) {
    if (e.message === 'bad_json') return send(res, 400, { error: 'invalid_json' });
    if (e.message === 'invalid_body') return send(res, 400, { error: 'invalid_body' });
    if (e.message === 'body_too_large') return send(res, 413, { error: 'body_too_large' });
    logEvent(`error handling ${req.method} ${path}: ${e.message}`);
    return send(res, 500, { error: 'internal_error' });
  }
}

// ---------- boot ----------
async function resolveAdminToken() {
  // Validation is by hash lookup: only the SHA-256 of the bootstrap token
  // is stored, so on later boots nobody — including this supervisor — can
  // recover the plaintext. The token Saleh saved keeps working; a fresh
  // one is minted+printed once only when none exists.
  const { ensureAdminToken } = await import('./auth.js');
  const { db } = await import('./db.js');
  const token = config.adminToken || ensureAdminToken() || '';
  try { db.close(); } catch { /* child reopens it */ }
  const { DatabaseSync } = await import('node:sqlite');
  const { createHash } = await import('node:crypto');
  state.lookupToken = (given) => {
    let conn;
    try { conn = new DatabaseSync(config.dbPath, { readOnly: true }); }
    catch { conn = new DatabaseSync(config.dbPath); }
    try {
      const hash = createHash('sha256').update(String(given)).digest('hex');
      const rec = conn.prepare(
        `SELECT role, subject_id FROM auth_tokens WHERE token=? AND kind='access'
           AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>datetime('now'))`)
        .get(hash);
      if (!rec || rec.role !== 'admin') return false;
      if (rec.subject_id === 'admin') return true;
      return !!conn.prepare(
        "SELECT id FROM admin_accounts WHERE id=? AND role='owner' AND status='active'")
        .get(rec.subject_id);
    } finally { try { conn.close(); } catch {} }
  };
  return token;
}

async function main() {
  mkdirSync(LOG_DIR, { recursive: true });
  mkdirSync(BACKUP_DIR, { recursive: true });
  state.adminToken = await resolveAdminToken();
  startChild('supervisor-boot'); // server comes up automatically
  const server = createServer(handle);
  server.listen(SUPERVISOR_PORT, SUPERVISOR_HOST, () => {
    logEvent(`supervisor ${SUPERVISOR_VERSION} listening on http://${SUPERVISOR_HOST}:${SUPERVISOR_PORT} (admin token required)`);
  });
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      logEvent(`received ${signal} — stopping server and supervisor`);
      await withLock(stopChild);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref?.();
    });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((e) => { console.error('[supervisor] fatal', e); process.exit(1); });
}
