// Passwordless-account claim hole (Saleh): REQUIRE_PASSWORD is ON by
// default. A legacy account with no password cannot be claimed or
// logged into by phone number alone (register / login / dev-OTP /
// password-reset stub all refuse, with an honest Arabic message);
// only its own live session may set the first password, or the OWNER
// sets/resets it from admin — a helper cannot. Wrong password fails,
// owner reset then login works.
// Run: node test/password-claim.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34621;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-pw-claim-'));
const DB_PATH = join(tmp, 'test.db');
const adminH = { Authorization: 'Bearer claim-test-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const ARABIC = /[\u0600-\u06FF]/;

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child = null, logs = '';
async function boot(extraEnv) {
  const env = { ...process.env, PORT: String(PORT), DB_PATH,
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true',
    ADMIN_TOKEN: 'claim-test-admin', METRO_PRICE_CHECK: 'off', ...extraEnv };
  if (!('REQUIRE_PASSWORD' in extraEnv)) delete env.REQUIRE_PASSWORD; // default ON
  child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return true; } catch {}
    await sleep(200);
  }
  return false;
}
async function stop() { if (child) { child.kill('SIGTERM'); await sleep(500); child = null; } }

async function main() {
  console.log('Buraq passwordless-claim hole test');
  // Phase 1: explicit local-pilot relaxation creates the legacy accounts
  // that already exist on Saleh's server (password_hash NULL).
  check('legacy-phase server boots (REQUIRE_PASSWORD=false, explicit)',
    await boot({ REQUIRE_PASSWORD: 'false' }), logs.slice(-300));
  const legacyRider = await j('POST', '/api/v1/auth/register',
    { name: 'راكب قديم', phone: '01066660001' });
  check('legacy passwordless rider exists',
    legacyRider.status === 201 && legacyRider.data.rider.has_password === false);
  const legacyRider2 = await j('POST', '/api/v1/auth/register',
    { name: 'راكب قديم بجلسة', phone: '01066660002' });
  const legacyCap = await j('POST', '/api/v1/drivers/register',
    { name: 'كابتن قديم', phone: '01066660003', vehicle_type: 'tuk-tuk', tier: 'unverified' });
  check('legacy passwordless captain exists',
    legacyCap.status === 201 && legacyCap.data.driver.has_password === false);
  const legacyRiderId = legacyRider.data.rider.id;
  const legacyCapId = legacyCap.data.driver.id;
  await stop();

  // Phase 2: DEFAULT boot — no REQUIRE_PASSWORD in env at all.
  check('default server boots (REQUIRE_PASSWORD unset = ON)', await boot({}),
    logs.slice(-300));
  try {
    const newNoPw = await j('POST', '/api/v1/auth/register',
      { name: 'جديد', phone: '01066660010' });
    check('new rider registration without password refused (400 + Arabic)',
      newNoPw.status === 400 && newNoPw.data.error === 'password_required' &&
      ARABIC.test(newNoPw.data.message || '') && !newNoPw.data.token);
    const newCapNoPw = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن جديد', phone: '01066660011', vehicle_type: 'tuk-tuk', tier: 'unverified' });
    check('new captain registration without password refused (400 + Arabic)',
      newCapNoPw.status === 400 && newCapNoPw.data.error === 'password_required' &&
      ARABIC.test(newCapNoPw.data.message || '') && !newCapNoPw.data.token);

    // Claim attempts by phone alone — with a chosen password and without.
    for (const [label, body] of [
      ['rider claim phone+chosen password',
        { name: 'حرامي', phone: '01066660001', password: 'attacker-pass-1' }],
      ['rider claim phone alone', { name: 'حرامي', phone: '01066660001' }],
      ['rider claim +20 form',
        { name: 'حرامي', phone: '+201066660001', password: 'attacker-pass-1' }],
    ]) {
      const r = await j('POST', '/api/v1/auth/register', body);
      check(`${label} refused 409 + Arabic owner message, no token`,
        r.status === 409 && r.data.error === 'password_claim_requires_admin' &&
        ARABIC.test(r.data.message || '') && /المالك/.test(r.data.message || '') &&
        !r.data.token, `${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
    }
    for (const [label, body] of [
      ['captain claim phone+chosen password',
        { name: 'حرامي', phone: '01066660003', vehicle_type: 'tuk-tuk',
          tier: 'unverified', password: 'attacker-pass-1' }],
      ['captain claim phone alone',
        { name: 'حرامي', phone: '01066660003', vehicle_type: 'tuk-tuk', tier: 'unverified' }],
    ]) {
      const r = await j('POST', '/api/v1/drivers/register', body);
      check(`${label} refused 409 + Arabic owner message, no token`,
        r.status === 409 && r.data.error === 'password_claim_requires_admin' &&
        ARABIC.test(r.data.message || '') && !r.data.token,
        `${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
    }
    const legacyLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01066660001', password: 'attacker-pass-1' });
    check('login to passwordless rider refused 409 password_not_set + Arabic',
      legacyLogin.status === 409 && legacyLogin.data.error === 'password_not_set' &&
      ARABIC.test(legacyLogin.data.message || '') && !legacyLogin.data.token);
    const legacyCapLogin = await j('POST', '/api/v1/auth/login',
      { role: 'driver', phone: '01066660003', password: 'attacker-pass-1' });
    check('login to passwordless captain refused 409 password_not_set',
      legacyCapLogin.status === 409 && legacyCapLogin.data.error === 'password_not_set' &&
      !legacyCapLogin.data.token);

    // Dev-OTP known code: verifies the phone, never logs in / claims.
    await j('POST', '/api/v1/auth/otp/request', { phone: '01066660001' });
    const otp = await j('POST', '/api/v1/auth/otp/verify',
      { phone: '01066660001', code: '000000' });
    check('dev OTP on passwordless rider issues NO session',
      otp.status === 200 && otp.data.verified === true && !otp.data.token &&
      otp.data.password_required === true && ARABIC.test(otp.data.message || ''));
    await j('POST', '/api/v1/auth/otp/request', { phone: '01066660001' });
    const resetStub = await j('POST', '/api/v1/auth/password/reset/verify',
      { role: 'rider', phone: '01066660001', code: '000000', new_password: 'attacker-pass-1' });
    check('password reset via dev-OTP stub refused 503 + Arabic',
      resetStub.status === 503 && resetStub.data.error === 'otp_provider_not_connected' &&
      ARABIC.test(resetStub.data.message || ''));
    const stillLocked = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01066660001', password: 'attacker-pass-1' });
    check('attacker password from stub reset does not work',
      stillLocked.status === 409 && !stillLocked.data.token);

    // Own live session may set the first password (real user, not locked out).
    const ownSet = await j('POST', '/api/v1/auth/password/set',
      { new_password: 'own-session-pass-1' }, bearer(legacyRider2.data.token));
    check('legacy rider sets first password from own live session',
      ownSet.status === 200 && ownSet.data.password_set === true,
      `${ownSet.status} ${JSON.stringify(ownSet.data).slice(0, 120)}`);
    const ownLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01066660002', password: 'own-session-pass-1' });
    check('own-session password then logs in', ownLogin.status === 200 && !!ownLogin.data.token);

    // Owner + helper.
    const bootOwner = await j('POST', '/api/v1/admin/accounts/bootstrap',
      { username: 'saleh', name: 'صالح محمد', password: 'owner-pass-123' }, adminH);
    check('owner bootstrap', bootOwner.status === 201);
    const ownerLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'saleh', password: 'owner-pass-123' });
    const ownerH = bearer(ownerLogin.data.token);
    await j('POST', '/api/v1/admin/accounts',
      { username: 'helper1', name: 'مساعد', password: 'helper-pass-123', role: 'helper' }, ownerH);
    const helperLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    const helperH = bearer(helperLogin.data.token);
    check('helper login', helperLogin.status === 200);

    const helperResetRider = await j('POST',
      `/api/v1/admin/riders/${legacyRiderId}/reset-password`,
      { new_password: 'helper-set-pass-1' }, helperH);
    check('helper cannot reset rider password (403 owner_only + Arabic)',
      helperResetRider.status === 403 && helperResetRider.data.error === 'owner_only' &&
      ARABIC.test(helperResetRider.data.message || ''));
    const helperResetCap = await j('POST',
      `/api/v1/admin/drivers/${legacyCapId}/reset-password`,
      { new_password: 'helper-set-pass-1' }, helperH);
    check('helper cannot reset captain password (403 owner_only)',
      helperResetCap.status === 403 && helperResetCap.data.error === 'owner_only');
    const helperPwLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01066660001', password: 'helper-set-pass-1' });
    check('helper-chosen password does not work', helperPwLogin.status === 409);

    // Owner reset -> wrong password fails, right password works.
    const ownerReset = await j('POST',
      `/api/v1/admin/riders/${legacyRiderId}/reset-password`,
      { new_password: 'owner-set-pass-1' }, ownerH);
    check('owner sets legacy rider password from admin (200 + Arabic)',
      ownerReset.status === 200 && ownerReset.data.password_reset === true &&
      ARABIC.test(ownerReset.data.message || ''));
    const wrong = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01066660001', password: 'wrong-pass-999' });
    check('wrong password after owner reset fails 401',
      wrong.status === 401 && wrong.data.error === 'invalid_credentials' && !wrong.data.token);
    const right = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01066660001', password: 'owner-set-pass-1' });
    check('owner-reset password logs rider in',
      right.status === 200 && !!right.data.token && right.data.rider.id === legacyRiderId);
    const reRegNoPw = await j('POST', '/api/v1/auth/register',
      { name: 'حرامي', phone: '01066660001' });
    check('re-register reset account by phone alone refused 401',
      reRegNoPw.status === 401 && !reRegNoPw.data.token);
    const reRegWrong = await j('POST', '/api/v1/auth/register',
      { name: 'حرامي', phone: '01066660001', password: 'wrong-pass-999' });
    check('re-register reset account with wrong password refused 401',
      reRegWrong.status === 401 && !reRegWrong.data.token);

    const ownerResetCap = await j('POST',
      `/api/v1/admin/drivers/${legacyCapId}/reset-password`,
      { new_password: 'owner-cap-pass-1' }, ownerH);
    check('owner sets legacy captain password from admin', ownerResetCap.status === 200);
    const capWrong = await j('POST', '/api/v1/auth/login',
      { role: 'driver', phone: '01066660003', password: 'wrong-pass-999' });
    check('captain wrong password fails 401', capWrong.status === 401 && !capWrong.data.token);
    const capRight = await j('POST', '/api/v1/auth/login',
      { role: 'driver', phone: '01066660003', password: 'owner-cap-pass-1' });
    check('owner-reset password logs captain in',
      capRight.status === 200 && !!capRight.data.token && capRight.data.driver.id === legacyCapId);

    // Admin-created captain: with password logs in; without, owner reset path.
    const madeWithPw = await j('POST', '/api/v1/drivers',
      { name: 'سواق الإدارة', phone: '01066660020', vehicle_type_key: 'tuk-tuk',
        password: 'admin-made-pass-1' }, adminH);
    check('admin-created captain with password stored',
      madeWithPw.status === 201 && madeWithPw.data.driver.has_password === true);
    const madeLogin = await j('POST', '/api/v1/auth/login',
      { role: 'driver', phone: '01066660020', password: 'admin-made-pass-1' });
    check('admin-created captain logs in with that password', madeLogin.status === 200);
    const madeNoPw = await j('POST', '/api/v1/drivers',
      { name: 'سواق بلا كلمة سر', phone: '01066660021', vehicle_type_key: 'tuk-tuk' }, adminH);
    check('admin-created captain without password has none',
      madeNoPw.status === 201 && madeNoPw.data.driver.has_password === false);
    const madeClaim = await j('POST', '/api/v1/drivers/register',
      { name: 'حرامي', phone: '01066660021', vehicle_type: 'tuk-tuk',
        tier: 'unverified', password: 'attacker-pass-1' });
    check('admin-created passwordless captain cannot be claimed by phone',
      madeClaim.status === 409 && !madeClaim.data.token);
  } finally {
    await stop();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await stop(); process.exit(1); });
