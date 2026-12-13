// OTP (SMS verification) — HONEST STUB, no real SMS provider connected.
// No SMS is ever sent by this code and no real code reaches any phone.
// The interface exists so a real provider (Firebase phone auth or an
// Egyptian SMS gateway) can plug in without changing the API or the apps.
//
// Dev behavior (ALLOW_DEV_OTP=true, explicitly enabled local pilot ONLY):
// verify accepts ONLY the documented dev code "000000". It is OFF by
// default now — a publicly known code must never verify a real account.
// Even in dev mode, OTP success does not bypass an account password
// (see server.js otp/verify: password accounts get no session from OTP).
//
// Guards are PERSISTED (login_attempts + otp_codes.attempts): request
// throttling and verify lockout survive server restarts. Codes are stored
// as salted SHA-256 hashes, never plaintext.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { run, row } from './db.js';
import { config } from './config.js';
import { auditAuth, lockState, recordAuthFailure, recordAuthSuccess } from './auth.js';

export const DEV_CODE = '000000';
const MAX_REQUESTS = 5;
const REQUEST_WINDOW_MS = 10 * 60 * 1000;

function hashCode(salt, phone, code) {
  return createHash('sha256').update(`${salt}:${phone}:${code}`).digest('hex');
}

export function requestOtp(phone, { ip = '', userAgent = '' } = {}) {
  const lock = lockState('otp_request', phone, ip);
  if (lock.locked) {
    auditAuth('otp_request', { identifier: phone, success: false, reason: 'too_many_requests', ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: true,
      error: 'too_many_requests', retry_after_seconds: lock.retry_after_seconds };
  }
  // Persisted request throttle: count recent codes issued for this phone.
  const since = new Date(Date.now() - REQUEST_WINDOW_MS).toISOString();
  const recent = row('SELECT COUNT(*) AS c FROM otp_codes WHERE phone=? AND created_at>=?',
    phone, since.replace('T', ' ').slice(0, 19)).c;
  if (recent >= MAX_REQUESTS) {
    recordAuthFailure('otp_request', phone, ip);
    auditAuth('otp_request', { identifier: phone, success: false, reason: 'too_many_requests', ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: true, error: 'too_many_requests' };
  }
  if (!config.allowDevOtp) {
    console.log(`[otp-stub] OTP requested for ${phone}. REJECTED: provider not connected, dev OTP off.`);
    auditAuth('otp_request', { identifier: phone, success: false, reason: 'otp_provider_not_connected', ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: true, error: 'otp_provider_not_connected' };
  }
  console.log(`[otp-stub] OTP requested for ${phone}. NO SMS SENT — provider not connected.`);
  const id = randomUUID();
  const salt = randomBytes(16).toString('hex');
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  run('UPDATE otp_codes SET used=1 WHERE phone=? AND used=0', phone);
  run('INSERT INTO otp_codes (id, phone, code_hash, salt, expires_at) VALUES (?,?,?,?,?)',
    id, phone, hashCode(salt, phone, DEV_CODE), salt, expires);
  auditAuth('otp_request', { identifier: phone, success: true, reason: 'dev_stub_no_sms', ip, userAgent });
  return { id, expires_at: expires, sms_sent: false, stub: true };
}

export function verifyOtp(phone, code, { ip = '', userAgent = '' } = {}) {
  if (!config.allowDevOtp) {
    auditAuth('otp_verify', { identifier: phone, success: false, reason: 'otp_provider_not_connected', ip, userAgent });
    return { ok: false, reason: 'otp_provider_not_connected' };
  }
  const lock = lockState('otp_verify', phone, ip);
  if (lock.locked) {
    auditAuth('otp_verify', { identifier: phone, success: false, reason: 'too_many_attempts', ip, userAgent });
    return { ok: false, reason: 'too_many_attempts', retry_after_seconds: lock.retry_after_seconds };
  }
  const rec = row('SELECT * FROM otp_codes WHERE phone=? AND used=0 ORDER BY created_at DESC', phone);
  if (!rec) return { ok: false, reason: 'no_code_requested' };
  if (new Date(rec.expires_at) < new Date()) return { ok: false, reason: 'expired' };
  const expected = Buffer.from(rec.code_hash, 'hex');
  const actual = Buffer.from(hashCode(rec.salt || '', phone, String(code)), 'hex');
  const match = expected.length === actual.length && timingSafeEqual(expected, actual);
  if (!match) {
    run('UPDATE otp_codes SET attempts=attempts+1 WHERE id=?', rec.id);
    const rec2 = row('SELECT attempts FROM otp_codes WHERE id=?', rec.id);
    if (rec2.attempts >= 5) run('UPDATE otp_codes SET used=1 WHERE id=?', rec.id);
    const f = recordAuthFailure('otp_verify', phone, ip);
    auditAuth('otp_verify', { identifier: phone, success: false, reason: 'wrong_code', ip, userAgent });
    return { ok: false, reason: f.locked ? 'too_many_attempts' : 'wrong_code' };
  }
  recordAuthSuccess('otp_verify', phone, ip);
  run('UPDATE otp_codes SET used=1 WHERE phone=?', phone);
  run('UPDATE riders SET phone_verified=1 WHERE phone=?', phone);
  run('UPDATE drivers SET phone_verified=1 WHERE phone=?', phone);
  auditAuth('otp_verify', { identifier: phone, success: true, reason: 'dev_stub', ip, userAgent });
  return { ok: true, dev_stub: true };
}
