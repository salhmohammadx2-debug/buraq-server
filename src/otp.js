// OTP (SMS verification).
//
// Two honest modes, nothing in between:
//  - Real SMS: an owner-configured generic HTTP gateway (src/sms.js).
//    A fresh random 6-digit code is generated per request, stored only as
//    a salted SHA-256 hash, and sent through the provider. sms_sent:true
//    is returned ONLY when the provider accepted the message; a provider
//    failure invalidates the code and returns sms_send_failed.
//  - Dev stub: ALLOW_DEV_OTP=true, explicitly enabled by the owner for a
//    local pilot ONLY. verify accepts ONLY the documented dev code
//    "000000", and every response says stub:true / sms_sent:false.
// With neither configured, requests are refused
// (otp_provider_not_connected) — no code exists and none is pretended.
//
// Guards are PERSISTED (login_attempts + otp_codes.attempts): request
// throttling (5 per phone per 10 min) and verify lockout (5 wrong tries
// burn the code) survive server restarts. Codes expire after 10 minutes
// and are single-use.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { run, row } from './db.js';
import { config } from './config.js';
import { auditAuth, lockState, recordAuthFailure, recordAuthSuccess } from './auth.js';
import { sendSms, smsStatus } from './sms.js';

export const DEV_CODE = '000000';
const MAX_REQUESTS = 5;
const REQUEST_WINDOW_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;

function hashCode(salt, phone, code) {
  return createHash('sha256').update(`${salt}:${phone}:${code}`).digest('hex');
}

export function otpStatus() {
  const sms = smsStatus();
  return {
    active: sms.active || config.allowDevOtp,
    sms,
    dev_otp: config.allowDevOtp,
    mode: sms.active ? 'sms' : (config.allowDevOtp ? 'dev_stub' : 'inactive'),
  };
}

export async function requestOtp(phone, { ip = '', userAgent = '', fetch: fetchImpl } = {}) {
  const lock = lockState('otp_request', phone, ip);
  if (lock.locked) {
    auditAuth('otp_request', { identifier: phone, success: false, reason: 'too_many_requests', ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: !smsStatus().active,
      error: 'too_many_requests', retry_after_seconds: lock.retry_after_seconds };
  }
  const since = new Date(Date.now() - REQUEST_WINDOW_MS).toISOString();
  const recent = row('SELECT COUNT(*) AS c FROM otp_codes WHERE phone=? AND created_at>=?',
    phone, since.replace('T', ' ').slice(0, 19)).c;
  if (recent >= MAX_REQUESTS) {
    recordAuthFailure('otp_request', phone, ip);
    auditAuth('otp_request', { identifier: phone, success: false, reason: 'too_many_requests', ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: !smsStatus().active, error: 'too_many_requests' };
  }
  const sms = smsStatus();
  if (!sms.active && !config.allowDevOtp) {
    console.log(`[otp] OTP requested for ${phone}. REJECTED: no SMS provider configured, dev OTP off.`);
    auditAuth('otp_request', { identifier: phone, success: false, reason: 'otp_provider_not_connected', ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: true, error: 'otp_provider_not_connected' };
  }
  const real = sms.active;
  const code = real ? String(randomInt(0, 1000000)).padStart(6, '0') : DEV_CODE;
  const id = randomUUID();
  const salt = randomBytes(16).toString('hex');
  const expires = new Date(Date.now() + CODE_TTL_MS).toISOString();
  run('UPDATE otp_codes SET used=1 WHERE phone=? AND used=0', phone);
  run('INSERT INTO otp_codes (id, phone, code_hash, salt, expires_at) VALUES (?,?,?,?,?)',
    id, phone, hashCode(salt, phone, code), salt, expires);
  if (!real) {
    console.log(`[otp-stub] OTP requested for ${phone}. NO SMS SENT — dev stub only.`);
    auditAuth('otp_request', { identifier: phone, success: true, reason: 'dev_stub_no_sms', ip, userAgent });
    return { id, expires_at: expires, sms_sent: false, stub: true };
  }
  const text = `رمز التحقق بتاعك في بُراق: ${code} — صالح ١٠ دقايق. ما تشاركهوش مع حد.`;
  const sent = await sendSms(phone, text, { code, fetch: fetchImpl });
  if (!sent.sent) {
    run('UPDATE otp_codes SET used=1 WHERE id=?', id);
    console.log(`[otp] SMS send FAILED for ${phone}: ${sent.reason}`);
    auditAuth('otp_request', { identifier: phone, success: false, reason: sent.reason, ip, userAgent });
    return { id: null, expires_at: null, sms_sent: false, stub: false, error: 'sms_send_failed' };
  }
  auditAuth('otp_request', { identifier: phone, success: true, reason: 'sms_sent', ip, userAgent });
  return { id, expires_at: expires, sms_sent: true, stub: false };
}

export function verifyOtp(phone, code, { ip = '', userAgent = '' } = {}) {
  const sms = smsStatus();
  if (!sms.active && !config.allowDevOtp) {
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
    if (rec2.attempts >= MAX_VERIFY_ATTEMPTS) run('UPDATE otp_codes SET used=1 WHERE id=?', rec.id);
    const f = recordAuthFailure('otp_verify', phone, ip);
    auditAuth('otp_verify', { identifier: phone, success: false, reason: 'wrong_code', ip, userAgent });
    return { ok: false, reason: f.locked ? 'too_many_attempts' : 'wrong_code' };
  }
  recordAuthSuccess('otp_verify', phone, ip);
  run('UPDATE otp_codes SET used=1 WHERE phone=?', phone);
  run('UPDATE riders SET phone_verified=1 WHERE phone=?', phone);
  run('UPDATE drivers SET phone_verified=1 WHERE phone=?', phone);
  const devStub = !sms.active;
  auditAuth('otp_verify', { identifier: phone, success: true, reason: devStub ? 'dev_stub' : 'sms', ip, userAgent });
  return { ok: true, dev_stub: devStub };
}
