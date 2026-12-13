// OTP (SMS verification) — STUBBED provider interface.
// No real SMS is ever sent by this code. No real verification code is
// delivered to any phone. The interface exists so a real provider
// (e.g. Firebase phone auth, or an Egyptian SMS gateway) can be plugged
// in later without changing the API or the apps.
//
// Dev behavior (ALLOW_DEV_OTP=true, local pilot only): request logs a
// "stub" line, and verify accepts ONLY the documented dev code "000000".
// Set ALLOW_DEV_OTP=false before any real deployment.
import { createHash, randomUUID } from 'node:crypto';
import { run, row } from './db.js';
import { config } from './config.js';

export const DEV_CODE = '000000';

function hash(code) { return createHash('sha256').update(code).digest('hex'); }

// Brute-force / spam guards (in-memory; a restart resets them, which is
// acceptable for the pilot — the real SMS provider brings its own limits).
const otpAttempts = new Map(); // phone -> { fails, lockedUntil }
const otpRequests = new Map(); // phone -> [timestamps]
const MAX_FAILS = 10;
const LOCK_MS = 10 * 60 * 1000;
const MAX_REQUESTS = 5;
const REQUEST_WINDOW_MS = 10 * 60 * 1000;

export function requestOtp(phone) {
  const now = Date.now();
  const recent = (otpRequests.get(phone) || [])
    .filter((t) => now - t < REQUEST_WINDOW_MS);
  if (recent.length >= MAX_REQUESTS) {
    return { id: null, expires_at: null, sms_sent: false, stub: true,
      error: 'too_many_requests' };
  }
  recent.push(now);
  otpRequests.set(phone, recent);
  if (!config.allowDevOtp) {
    // No SMS provider is connected and dev codes are off: fail honestly with
    // a clear error code instead of pretending a code was sent.
    console.log(`[otp-stub] OTP requested for ${phone}. REJECTED: provider not connected, dev OTP off.`);
    return { id: null, expires_at: null, sms_sent: false, stub: true, error: 'otp_provider_not_connected' };
  }
  console.log(`[otp-stub] OTP requested for ${phone}. NO SMS SENT — provider not connected.`);
  const id = randomUUID();
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  // Store only a hash of the dev code; never store a real code in plain text.
  // A fresh request invalidates every earlier unused code for this phone.
  run('UPDATE otp_codes SET used=1 WHERE phone=? AND used=0', phone);
  run('INSERT INTO otp_codes (id, phone, code_hash, expires_at) VALUES (?,?,?,?)',
    id, phone, hash(DEV_CODE), expires);
  return { id, expires_at: expires, sms_sent: false, stub: true };
}

export function verifyOtp(phone, code) {
  if (!config.allowDevOtp) {
    return { ok: false, reason: 'otp_provider_not_connected' };
  }
  const attempt = otpAttempts.get(phone);
  if (attempt && attempt.lockedUntil > Date.now()) {
    return { ok: false, reason: 'too_many_attempts' };
  }
  const rec = row('SELECT * FROM otp_codes WHERE phone=? AND used=0 ORDER BY created_at DESC', phone);
  if (!rec) return { ok: false, reason: 'no_code_requested' };
  if (new Date(rec.expires_at) < new Date()) return { ok: false, reason: 'expired' };
  if (hash(String(code)) !== rec.code_hash) {
    const a = otpAttempts.get(phone) || { fails: 0, lockedUntil: 0 };
    a.fails += 1;
    if (a.fails >= MAX_FAILS) {
      a.lockedUntil = Date.now() + LOCK_MS;
      a.fails = 0;
      otpAttempts.set(phone, a);
      return { ok: false, reason: 'too_many_attempts' };
    }
    otpAttempts.set(phone, a);
    return { ok: false, reason: 'wrong_code' };
  }
  otpAttempts.delete(phone);
  run('UPDATE otp_codes SET used=1 WHERE phone=?', phone);
  run('UPDATE riders SET phone_verified=1 WHERE phone=?', phone);
  return { ok: true, dev_stub: true };
}
