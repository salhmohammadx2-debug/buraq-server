// SMS OTP + push/SMS admin status (mock gateway, no real provider):
//  - inactive honesty: no provider + dev OTP off -> 503, nothing faked,
//    status lists exactly what is missing (SMS + FCM)
//  - owner-only gateway config; key stored server-side, masked in every
//    response, absent from the generic admin settings dump
//  - real OTP lifecycle through the mock: random code sent, wrong code
//    refused, correct code verifies once, reuse refused, expiry refused,
//    brute-force burns the code, request throttle caps at 5/10min
//  - provider failure -> sms_send_failed and the undelivered code is dead
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSmsRequest, formatPhoneForProvider, maskKey } from '../src/sms.js';
import { fcmStatus } from '../src/fcm.js';

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- unit ----
console.log('SMS/FCM unit checks');
check('phone formats', formatPhoneForProvider('01012345678', 'intl') === '+201012345678'
  && formatPhoneForProvider('01012345678', 'intl_no_plus') === '201012345678'
  && formatPhoneForProvider('01012345678', 'local') === '01012345678');
check('key masking never shows the key', maskKey('secret-key-9876') === '••••9876' && maskKey('') === '');
const req = buildSmsRequest({ endpoint: 'https://gw.example/send', api_key: 'k1', sender: 'BURAQ',
  key_header: 'X-Api-Key', key_prefix: '', to_format: 'local', body_template: '' },
  '01012345678', 'hello', '123456');
check('generic request shape', req.options.headers['X-Api-Key'] === 'k1'
  && JSON.parse(req.options.body).to === '01012345678'
  && JSON.parse(req.options.body).sender === 'BURAQ');
const req2 = buildSmsRequest({ endpoint: 'https://gw.example/send', api_key: 'k1', sender: 'BURAQ',
  key_header: 'Authorization', key_prefix: 'Bearer ', to_format: 'intl',
  body_template: '{"mobile":"{{to}}","msg":"{{text}}","otp":"{{code}}"}' },
  '01012345678', 'code "x"', '654321');
check('body template fills placeholders safely',
  JSON.parse(req2.options.body).mobile === '+201012345678'
  && JSON.parse(req2.options.body).otp === '654321'
  && JSON.parse(req2.options.body).msg === 'code "x"');
const fs0 = fcmStatus({});
check('fcmStatus unconfigured lists missing, no secrets',
  fs0.configured === false && fs0.missing.includes('firebase_project_id')
  && fs0.missing.includes('service_account') && !JSON.stringify(fs0).includes('private'));
const fs1 = fcmStatus({ FCM_PROJECT_ID: 'buraq-x' });
check('fcmStatus partial: only service account missing',
  fs1.configured === false && fs1.project_id === 'buraq-x'
  && fs1.missing.length === 1 && fs1.missing[0] === 'service_account');

// ---- mock SMS gateway ----
const sent = [];
let gatewayMode = 'ok'; // ok | http500 | reject
const gateway = createServer((rq, rs) => {
  let body = '';
  rq.on('data', (c) => { body += c; });
  rq.on('end', () => {
    let data = {}; try { data = JSON.parse(body); } catch {}
    sent.push({ headers: rq.headers, data });
    if (gatewayMode === 'http500') { rs.writeHead(500); return rs.end('{}'); }
    if (gatewayMode === 'reject') {
      rs.writeHead(200, { 'Content-Type': 'application/json' });
      return rs.end(JSON.stringify({ success: false, error: 'no balance' }));
    }
    rs.writeHead(200, { 'Content-Type': 'application/json' });
    rs.end(JSON.stringify({ success: true, id: 'msg-1' }));
  });
});
await new Promise((r) => gateway.listen(34648, '127.0.0.1', r));
const codeFromLastSms = () => {
  const m = /(\d{6})/.exec(sent[sent.length - 1]?.data?.text || '');
  return m && m[1];
};

// ---- server under test ----
const PORT = 34647;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-sms-test-'));
const dbPath = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH: dbPath,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'sms-test-admin',
  METRO_PRICE_CHECK: 'off' };
for (const k of ['FCM_PROJECT_ID', 'FCM_SERVICE_ACCOUNT_JSON', 'FCM_SERVICE_ACCOUNT_PATH',
  'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY', 'SMS_ENDPOINT', 'SMS_API_KEY', 'SMS_SENDER']) delete env[k];
const ownerH = { Authorization: 'Bearer sms-test-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data, text };
}
const child = spawn('node', ['src/server.js'],
  { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
child.stdout.on('data', (d) => { logs += d; });
child.stderr.on('data', (d) => { logs += d; });
try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try { up = (await fetch(BASE + '/health')).ok; } catch {}
    if (!up) await sleep(200);
  }
  check('server starts', up, logs.slice(-300));

  console.log('Inactive honesty');
  const st0 = await j('GET', '/api/v1/admin/push-sms/status', undefined, ownerH);
  check('status: FCM missing project+service account',
    st0.data.fcm.configured === false && st0.data.fcm.missing.length === 2, st0.text.slice(0, 200));
  check('status: OTP inactive, SMS missing endpoint/key/sender',
    st0.data.otp.mode === 'inactive' && st0.data.otp.sms.active === false
    && st0.data.otp.sms.missing.join(',') === 'endpoint,api_key,sender');
  const noAuth = await j('GET', '/api/v1/admin/push-sms/status');
  check('status requires admin', noAuth.status === 401 || noAuth.status === 403, String(noAuth.status));
  const otpOff = await j('POST', '/api/v1/auth/otp/request', { phone: '01077770001' });
  check('OTP request refused honestly when inactive',
    otpOff.status === 503 && otpOff.data.error === 'otp_provider_not_connected'
    && otpOff.data.sms_sent === false);
  const reg = await j('POST', '/api/v1/auth/register',
    { name: 'راكب رسائل', phone: '01077770001', password: 'rider-pass-123' });
  check('register: account created, phone NOT verified, no SMS claimed',
    reg.status === 201 && reg.data.sms_sent === false
    && reg.data.otp_error === 'otp_provider_not_connected'
    && reg.data.rider.phone_verified === 0, reg.text.slice(0, 200));

  console.log('Owner-only gateway config');
  await j('POST', '/api/v1/admin/accounts/bootstrap',
    { username: 'saleh', name: 'صالح', password: 'owner-pass-123' }, ownerH);
  await j('POST', '/api/v1/admin/accounts',
    { username: 'helper1', name: 'مساعد', password: 'helper-pass-123', role: 'helper' }, ownerH);
  const helperLogin = await j('POST', '/api/v1/auth/admin/login',
    { username: 'helper1', password: 'helper-pass-123' });
  const helperH = bearer(helperLogin.data.token);
  const helperPut = await j('PUT', '/api/v1/admin/push-sms/sms',
    { endpoint: 'http://127.0.0.1:34648/send', api_key: 'x', sender: 'BURAQ' }, helperH);
  check('helper cannot set SMS gateway', helperPut.status === 403
    && helperPut.data.error === 'owner_only');
  const helperTest = await j('POST', '/api/v1/admin/push-sms/sms/test',
    { phone: '01077770001' }, helperH);
  check('helper cannot test-send SMS', helperTest.status === 403);
  const badHttp = await j('PUT', '/api/v1/admin/push-sms/sms',
    { endpoint: 'http://gw.example.com/send', api_key: 'k', sender: 'BURAQ' }, ownerH);
  check('plain-http gateway (non-local) refused',
    badHttp.status === 400 && badHttp.data.error === 'sms_endpoint_must_be_https');
  const KEY = 'gateway-secret-9876';
  const put = await j('PUT', '/api/v1/admin/push-sms/sms',
    { endpoint: 'http://127.0.0.1:34648/send', api_key: KEY, sender: 'BURAQ', enabled: true }, ownerH);
  check('owner configures gateway -> active, key masked only',
    put.status === 200 && put.data.otp.sms.active === true
    && put.data.otp.sms.key_masked === '••••9876' && !put.text.includes(KEY), put.text.slice(0, 200));
  const dump = await j('GET', '/api/v1/admin/settings', undefined, ownerH);
  check('generic settings dump never leaks gateway/key',
    !dump.text.includes('sms_provider') && !dump.text.includes(KEY));
  const testSend = await j('POST', '/api/v1/admin/push-sms/sms/test',
    { phone: '01077770001' }, ownerH);
  check('test send reaches gateway with key header + intl number',
    testSend.status === 200 && testSend.data.sent === true
    && sent[sent.length - 1].headers.authorization === `Bearer ${KEY}`
    && sent[sent.length - 1].data.to === '+201077770001'
    && sent[sent.length - 1].data.sender === 'BURAQ');

  console.log('OTP lifecycle via mock gateway');
  const otpReq = await j('POST', '/api/v1/auth/otp/request', { phone: '01077770001' });
  const code = codeFromLastSms();
  check('OTP request sends real (mock) SMS, stub=false',
    otpReq.status === 200 && otpReq.data.sms_sent === true && otpReq.data.stub === false
    && !!code, otpReq.text.slice(0, 200));
  const wrong = code === '111111' ? '222222' : '111111';
  const badVerify = await j('POST', '/api/v1/auth/otp/verify',
    { phone: '01077770001', code: wrong });
  check('wrong code refused', badVerify.status === 400 && badVerify.data.error === 'wrong_code');
  const okVerify = await j('POST', '/api/v1/auth/otp/verify',
    { phone: '01077770001', code });
  check('correct code verifies, not a dev stub',
    okVerify.status === 200 && okVerify.data.verified === true
    && okVerify.data.dev_stub === false && okVerify.data.rider.phone_verified === 1,
    okVerify.text.slice(0, 200));
  const reuse = await j('POST', '/api/v1/auth/otp/verify',
    { phone: '01077770001', code });
  check('code reuse refused (single-use)', reuse.status === 400);

  console.log('Brute-force cap + expiry + provider failure + throttle');
  await j('POST', '/api/v1/auth/otp/request', { phone: '01077770002' });
  const bruteCode = codeFromLastSms();
  let last;
  for (let i = 0; i < 5; i++) {
    last = await j('POST', '/api/v1/auth/otp/verify',
      { phone: '01077770002', code: bruteCode === '999999' ? '888888' : '999999' });
  }
  const afterBrute = await j('POST', '/api/v1/auth/otp/verify',
    { phone: '01077770002', code: bruteCode });
  check('5 wrong tries burn the code (correct code then refused)',
    last.status >= 400 && afterBrute.status >= 400,
    `${last.status}/${afterBrute.status} ${afterBrute.text.slice(0, 120)}`);

  await j('POST', '/api/v1/auth/otp/request', { phone: '01077770003' });
  const expCode = codeFromLastSms();
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE otp_codes SET expires_at='2000-01-01T00:00:00.000Z' WHERE phone=?")
    .run('01077770003');
  db.close();
  const expired = await j('POST', '/api/v1/auth/otp/verify',
    { phone: '01077770003', code: expCode });
  check('expired code refused', expired.status === 400 && expired.data.error === 'expired');

  gatewayMode = 'http500';
  const failReq = await j('POST', '/api/v1/auth/otp/request', { phone: '01077770004' });
  const deadCode = codeFromLastSms();
  check('provider failure -> sms_send_failed, nothing claimed sent',
    failReq.status === 503 && failReq.data.error === 'sms_send_failed'
    && failReq.data.sms_sent === false);
  const deadVerify = await j('POST', '/api/v1/auth/otp/verify',
    { phone: '01077770004', code: deadCode });
  check('undelivered code is burned', deadVerify.status === 400);
  gatewayMode = 'reject';
  const rejReq = await j('POST', '/api/v1/auth/otp/request', { phone: '01077770005' });
  check('provider success:false body also counts as failure',
    rejReq.status === 503 && rejReq.data.error === 'sms_send_failed');
  gatewayMode = 'ok';

  let throttleLast;
  for (let i = 0; i < 6; i++) {
    throttleLast = await j('POST', '/api/v1/auth/otp/request', { phone: '01077770006' });
  }
  check('request throttle: 6th request in 10min -> 429',
    throttleLast.status === 429 && throttleLast.data.error === 'too_many_requests',
    throttleLast.text.slice(0, 120));

  const off = await j('PUT', '/api/v1/admin/push-sms/sms', { enabled: false }, ownerH);
  check('disabling gateway returns to honest inactive (key kept, masked)',
    off.data.otp.mode === 'inactive' && off.data.otp.sms.key_masked === '••••9876'
    && off.data.otp.sms.missing.includes('enabled'));
  const otpOff2 = await j('POST', '/api/v1/auth/otp/request', { phone: '01077770007' });
  check('OTP refused again after disable', otpOff2.status === 503);
} finally {
  child.kill();
  gateway.close();
}
console.log(`\nResult: ${pass} passed, ${fail} failed.`);
process.exitCode = fail ? 1 : 0;
