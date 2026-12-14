// Real accounts auth for Buraq (Saleh: «نظام حسابات وتسجيل دخول وبيانات
// حسابات حقيقي من أجل المصداقية والأمان»).
//
// - Passwords: scrypt (node:crypto) with per-password salt, stored as
//   scrypt$N$r$p$salt$hash. Plaintext passwords are never stored or logged.
// - Sessions: random 256-bit access + refresh tokens. Only SHA-256 hashes
//   are stored (auth_tokens.token). Access expires (config sessionTtlDays,
//   admin shorter); refresh ROTATES on every use and reuse of an old
//   refresh token revokes the whole session family (theft detection).
//   Logout revokes the session immediately.
// - Brute force: persisted login_attempts counters with lockout — a server
//   restart does not reset an attacker's progress.
// - Audit: every auth event lands in auth_audit (no passwords/tokens/raw IPs).
// - Legacy: accounts created before passwords existed have password_hash
//   NULL. With REQUIRE_PASSWORD on (the default) they cannot be claimed
//   or logged into by phone number alone — only their own live session
//   may set a password, or the owner resets it from admin. The moment a
//   password is set it is enforced everywhere.
import {
  randomBytes, randomUUID, createHash, scryptSync, timingSafeEqual,
} from 'node:crypto';
import { row, all, run } from './db.js';
import { config } from './config.js';

// ---------- passwords (scrypt) ----------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const COMMON_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', 'password', 'password1',
  'qwerty123', '11111111', '00000000', '87654321', 'buraq123',
]);

export function validatePassword(password, { admin = false } = {}) {
  if (typeof password !== 'string') return 'password_required';
  const min = admin ? 10 : 8;
  if (password.length < min) return 'password_too_short';
  if (password.length > 128) return 'password_too_long';
  if (/^(.)\1+$/.test(password)) return 'password_too_weak';
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return 'password_too_weak';
  return null;
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
    salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  // Length cap first: a multi-MB "password" must never reach scrypt
  // (CPU/memory DoS). Real passwords are capped at 128 by validatePassword.
  if (typeof password !== 'string' || password.length > 128 || !stored) return false;
  try {
    const [scheme, N, r, p, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    // Stored-parameter bounds: a tampered hash row must not turn verify
    // into a memory bomb (huge N/r/p).
    const nN = Number(N), nR = Number(r), nP = Number(p);
    if (!Number.isInteger(nN) || nN < 1024 || nN > 65536 || (nN & (nN - 1)) !== 0 ||
        !Number.isInteger(nR) || nR < 1 || nR > 16 ||
        !Number.isInteger(nP) || nP < 1 || nP > 4) return false;
    if (!saltB64 || saltB64.length > 64 || !hashB64 || hashB64.length > 128) return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = scryptSync(password, Buffer.from(saltB64, 'base64'),
      expected.length, { N: nN, r: nR, p: nP, maxmem: SCRYPT.maxmem });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}

// Burn the same scrypt time for unknown accounts so login timing does not
// reveal whether a phone/username exists.
const DUMMY_HASH = hashPassword(randomBytes(18).toString('hex'));
export function burnPasswordTime(password) {
  verifyPassword(typeof password === 'string' ? password : 'x', DUMMY_HASH);
}

// ---------- audit ----------
export function ipHash(ip) {
  if (!ip) return '';
  return createHash('sha256').update(`buraq-ip:${ip}`).digest('hex').slice(0, 32);
}
export function auditAuth(event, { role = '', subjectId = '', identifier = '',
  success = true, reason = '', ip = '', userAgent = '' } = {}) {
  try {
    run(`INSERT INTO auth_audit (id, event, role, subject_id, identifier, success, reason, ip_hash, user_agent)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      randomUUID(), event, role, subjectId || '', String(identifier || '').slice(0, 80),
      success ? 1 : 0, String(reason || '').slice(0, 120), ipHash(ip),
      String(userAgent || '').slice(0, 200));
  } catch { /* audit must never break auth */ }
}

// ---------- brute-force lockout (persisted) ----------
function attemptRow(key) { return row('SELECT * FROM login_attempts WHERE key=?', key); }
const ipFailKey = (ip) => `login:ip:${ipHash(ip)}:all-accounts`;
export function lockState(scope, identifier, ip) {
  const now = Date.now();
  const keys = [`${scope}:${identifier}:ip:${ipHash(ip)}`, `${scope}:${identifier}:all`];
  // Credential stuffing: many DIFFERENT accounts guessed from one IP.
  // Per-account lockout alone never trips; the IP-wide bucket does.
  if (scope === 'login') keys.push(ipFailKey(ip));
  for (const key of keys) {
    const r = attemptRow(key);
    if (r?.locked_until && new Date(r.locked_until).getTime() > now) {
      return { locked: true, retry_after_seconds: Math.ceil((new Date(r.locked_until).getTime() - now) / 1000) };
    }
  }
  return { locked: false };
}
function bumpAttempt(key, scope, identifier, threshold) {
  const r = attemptRow(key);
  const fails = (r?.fails || 0) + 1;
  const lockedUntil = fails >= threshold
    ? new Date(Date.now() + config.authLockMinutes * 60000).toISOString()
    : null;
  run(`INSERT INTO login_attempts (key, scope, identifier, fails, locked_until, window_started_at, updated_at)
       VALUES (?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(key) DO UPDATE SET fails=excluded.fails,
         locked_until=excluded.locked_until, updated_at=datetime('now')`,
    key, scope, identifier, fails, lockedUntil, r?.window_started_at || new Date().toISOString());
  return { fails, locked: !!lockedUntil };
}
export function recordAuthFailure(scope, identifier, ip) {
  const a = bumpAttempt(`${scope}:${identifier}:ip:${ipHash(ip)}`, scope, identifier,
    Math.max(3, config.authMaxFails));
  const b = bumpAttempt(`${scope}:${identifier}:all`, scope, identifier,
    Math.max(10, config.authMaxFails * 3));
  let ipLocked = false;
  if (scope === 'login') {
    const max = Number(process.env.AUTH_IP_MAX_FAILS) > 0
      ? Number(process.env.AUTH_IP_MAX_FAILS) : 100;
    ipLocked = bumpAttempt(ipFailKey(ip), scope, 'ip-wide', max).locked;
  }
  return { locked: a.locked || b.locked || ipLocked, fails: a.fails };
}
export function recordAuthSuccess(scope, identifier, ip) {
  run('DELETE FROM login_attempts WHERE key IN (?,?)',
    `${scope}:${identifier}:ip:${ipHash(ip)}`, `${scope}:${identifier}:all`);
}

// ---------- sessions ----------
export function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}
function ttlMs(role, kind) {
  const days = role === 'admin'
    ? (kind === 'refresh' ? config.adminRefreshTtlDays : config.adminSessionTtlDays)
    : (kind === 'refresh' ? config.refreshTtlDays : config.sessionTtlDays);
  return Math.max(1, Number(days) || 30) * 24 * 3600 * 1000;
}

export function issueSession(role, subjectId, { deviceLabel = '', familyId = null } = {}) {
  const sessionId = randomUUID();
  const family = familyId || sessionId;
  const now = Date.now();
  const access = randomBytes(32).toString('hex');
  const refresh = randomBytes(32).toString('hex');
  const accessExp = new Date(now + ttlMs(role, 'access')).toISOString();
  const refreshExp = new Date(now + ttlMs(role, 'refresh')).toISOString();
  const label = String(deviceLabel || '').slice(0, 120);
  run(`INSERT INTO auth_tokens (token, role, subject_id, kind, session_id, family_id, expires_at, device_label, hashed)
       VALUES (?,?,?,?,?,?,?,?,1)`,
    tokenHash(access), role, subjectId, 'access', sessionId, family, accessExp, label);
  run(`INSERT INTO auth_tokens (token, role, subject_id, kind, session_id, family_id, expires_at, device_label, hashed)
       VALUES (?,?,?,?,?,?,?,?,1)`,
    tokenHash(refresh), role, subjectId, 'refresh', sessionId, family, refreshExp, label);
  return {
    token: access, refresh_token: refresh, token_type: 'Bearer',
    session_id: sessionId, expires_at: accessExp, token_expires_at: accessExp,
    refresh_expires_at: refreshExp,
  };
}

export function issueToken(role, subjectId, opts) {
  return issueSession(role, subjectId, opts).token;
}

export function lookupToken(token, kind = 'access') {
  if (!token || typeof token !== 'string' || token.length > 512) return null;
  let rec = row('SELECT * FROM auth_tokens WHERE token=? AND kind=?', tokenHash(token), kind);
  if (!rec && kind === 'access') {
    // Legacy plaintext row (pre-hashing DB or inserted by an old tool):
    // accept it once, upgrade it to a hash in place with a grace expiry.
    const legacy = row('SELECT * FROM auth_tokens WHERE token=? AND COALESCE(hashed,0)=0', token);
    if (legacy && !legacy.revoked_at) {
      const grace = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
      try {
        run(`UPDATE auth_tokens SET token=?, hashed=1, kind='access',
               session_id=COALESCE(session_id, ?), family_id=COALESCE(family_id, ?),
               expires_at=COALESCE(expires_at, ?) WHERE token=?`,
          tokenHash(token), randomUUID(), randomUUID(), grace, token);
        rec = row('SELECT * FROM auth_tokens WHERE token=? AND kind=?', tokenHash(token), kind);
      } catch { rec = null; }
    }
  }
  if (!rec || rec.revoked_at) return null;
  if (rec.expires_at && new Date(rec.expires_at).getTime() <= Date.now()) return null;
  if (kind === 'access' && (!rec.last_seen_at ||
      Date.now() - new Date(rec.last_seen_at).getTime() > 3600 * 1000)) {
    try { run("UPDATE auth_tokens SET last_seen_at=datetime('now') WHERE token=?", rec.token); } catch {}
  }
  return rec;
}

export function revokeSession(sessionId) {
  if (!sessionId) return 0;
  return run(`UPDATE auth_tokens SET revoked_at=datetime('now')
              WHERE session_id=? AND revoked_at IS NULL`, sessionId).changes;
}
export function revokeAllSessions(role, subjectId, exceptSessionId = null) {
  if (exceptSessionId) {
    return run(`UPDATE auth_tokens SET revoked_at=datetime('now')
                WHERE role=? AND subject_id=? AND revoked_at IS NULL
                  AND COALESCE(session_id,'')<>?`, role, subjectId, exceptSessionId).changes;
  }
  return run(`UPDATE auth_tokens SET revoked_at=datetime('now')
              WHERE role=? AND subject_id=? AND revoked_at IS NULL`, role, subjectId).changes;
}
export function listSessions(role, subjectId) {
  return all(`SELECT session_id, device_label, created_at, expires_at, last_seen_at
              FROM auth_tokens WHERE role=? AND subject_id=? AND kind='access'
                AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>datetime('now'))
              ORDER BY created_at DESC`, role, subjectId);
}

// Refresh rotation: presented refresh dies, fresh pair in same family.
// Presenting an already-rotated refresh = probable theft -> revoke family.
export function rotateRefresh(refreshToken, { ip = '', userAgent = '', deviceLabel = '' } = {}) {
  if (!refreshToken || typeof refreshToken !== 'string') return { error: 'refresh_token_required' };
  const rec = row("SELECT * FROM auth_tokens WHERE token=? AND kind='refresh'", tokenHash(refreshToken));
  if (!rec) return { error: 'invalid_refresh_token' };
  if (rec.revoked_at) {
    run(`UPDATE auth_tokens SET revoked_at=datetime('now')
         WHERE family_id=? AND revoked_at IS NULL`, rec.family_id);
    auditAuth('refresh_reuse_detected', { role: rec.role, subjectId: rec.subject_id,
      success: false, reason: 'rotated_refresh_reused_family_revoked', ip, userAgent });
    return { error: 'refresh_token_reused' };
  }
  if (rec.expires_at && new Date(rec.expires_at).getTime() <= Date.now()) {
    return { error: 'refresh_token_expired' };
  }
  if (rec.role === 'admin' && rec.subject_id !== 'admin') {
    const acct = row('SELECT status FROM admin_accounts WHERE id=?', rec.subject_id);
    if (!acct || acct.status !== 'active') return { error: 'account_suspended' };
  }
  // Deleted rider/captain accounts get no new session from an old refresh.
  if (rec.role === 'rider' && !row('SELECT id FROM riders WHERE id=?', rec.subject_id)) {
    return { error: 'invalid_refresh_token' };
  }
  if (rec.role === 'driver' &&
      !row('SELECT id FROM drivers WHERE id=? AND is_demo=0', rec.subject_id)) {
    return { error: 'invalid_refresh_token' };
  }
  revokeSession(rec.session_id);
  const session = issueSession(rec.role, rec.subject_id,
    { deviceLabel: deviceLabel || rec.device_label, familyId: rec.family_id });
  auditAuth('token_refresh', { role: rec.role, subjectId: rec.subject_id, ip, userAgent });
  return { session, role: rec.role, subjectId: rec.subject_id };
}

// ---------- authenticate ----------
function timingSafeStringEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

export function authenticate(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/.exec(h);
  if (m) {
    if (config.adminToken && timingSafeStringEqual(m[1], config.adminToken)) {
      return { role: 'admin', subjectId: 'admin', adminRole: 'owner', via: 'env-admin-token' };
    }
    const t = lookupToken(m[1]);
    if (t && t.role === 'rider' &&
        !row('SELECT id FROM riders WHERE id=?', t.subject_id)) return null;
    if (t && t.role === 'driver' &&
        !row('SELECT id FROM drivers WHERE id=? AND is_demo=0', t.subject_id)) return null;
    if (t) {
      const auth = { role: t.role, subjectId: t.subject_id, sessionId: t.session_id, via: 'db-token' };
      if (t.role === 'admin') {
        if (t.subject_id === 'admin') {
          auth.adminRole = 'owner';
        } else {
          const acct = row('SELECT * FROM admin_accounts WHERE id=?', t.subject_id);
          if (!acct || acct.status !== 'active') return null;
          auth.adminRole = acct.role;
          auth.adminAccount = acct;
        }
      }
      return auth;
    }
    return null;
  }
  if (config.requireAuth) return null;
  return { role: 'anonymous', subjectId: 'anonymous', via: 'permissive-pilot' };
}

export function requireRole(auth, ...roles) {
  return auth && roles.includes(auth.role);
}
export function isOwner(auth) {
  return !!auth && auth.role === 'admin' && auth.adminRole === 'owner';
}

// Bootstrap admin token: env ADMIN_TOKEN wins. Otherwise mint ONE token,
// print it ONCE, store only its hash. Later boots cannot recover the
// plaintext (by design) — validation is by hash lookup, so the token
// Saleh saved keeps working across restarts.
export function ensureAdminToken() {
  if (config.adminToken) return config.adminToken;
  const existing = row(`SELECT token FROM auth_tokens
                        WHERE role='admin' AND subject_id='admin' AND kind='access'
                          AND revoked_at IS NULL
                          AND (expires_at IS NULL OR expires_at>datetime('now'))`);
  if (existing) return null;
  const session = issueSession('admin', 'admin', { deviceLabel: 'bootstrap' });
  run('UPDATE auth_tokens SET expires_at=? WHERE session_id=? AND kind=?',
    new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(), session.session_id, 'access');
  console.log('[auth] PILOT ONLY: admin token (keep it private, set ADMIN_TOKEN in production):', session.token);
  auditAuth('admin_bootstrap_token_minted', { role: 'admin', subjectId: 'admin' });
  return session.token;
}
