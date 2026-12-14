// Real accounts security test (Saleh: حسابات وتسجيل دخول حقيقي للأمان):
// scrypt passwords, impersonation blocked, session expiry/rotation/
// revocation, persisted brute-force lockout, admin owner+helpers, audit
// log, server-side earnings/ratings, honest OTP stub.
// Run: node test/real-accounts.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const PORT = 34611;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-accounts-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', ADMIN_TOKEN: 'accounts-test-admin',
  METRO_PRICE_CHECK: 'off' };
const adminH = { Authorization: 'Bearer accounts-test-admin' };
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const QUS = { lat: 25.9157, lng: 32.7630 };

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
async function boot() {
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
async function stop() { if (child) { child.kill('SIGTERM'); await sleep(400); child = null; } }
function readDb(sql, ...params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

async function main() {
  console.log('Buraq real-accounts security test');
  check('server boots', await boot(), logs.slice(-300));
  try {
    // ---- rider password account ----
    const reg = await j('POST', '/api/v1/auth/register',
      { name: 'راكب حقيقي', phone: '01055550001', password: 'rider-pass-9', device_label: 'phone' });
    check('rider register with password -> session pair + expiry',
      reg.status === 201 && !!reg.data.token && !!reg.data.refresh_token &&
      !!reg.data.expires_at && reg.data.rider.has_password === true,
      JSON.stringify(reg.data).slice(0, 250));
    check('no password/hash leaked in register response',
      !JSON.stringify(reg.data).includes('password_hash') &&
      !JSON.stringify(reg.data).includes('rider-pass-9'));
    const riderId = reg.data.rider.id;
    const dbRider = readDb('SELECT password_hash FROM riders WHERE id=?', riderId)[0];
    check('password stored as scrypt hash only',
      /^scrypt\$16384\$8\$1\$/.test(dbRider.password_hash) &&
      !dbRider.password_hash.includes('rider-pass-9'));
    const dbTokens = readDb('SELECT token, kind, expires_at FROM auth_tokens WHERE subject_id=?', riderId);
    check('session tokens stored HASHED with expiry (access+refresh)',
      dbTokens.length === 2 && dbTokens.every((t) => /^[a-f0-9]{64}$/.test(t.token) && t.expires_at) &&
      !dbTokens.some((t) => t.token === reg.data.token || t.token === reg.data.refresh_token) &&
      dbTokens.some((t) => t.token === createHash('sha256').update(reg.data.token).digest('hex')));

    // impersonation: phone number alone no longer enters the account
    const imp1 = await j('POST', '/api/v1/auth/register', { name: 'حرامي', phone: '01055550001' });
    check('re-register without password refused (401 password_required)',
      imp1.status === 401 && imp1.data.error === 'password_required' && !imp1.data.token);
    const imp2 = await j('POST', '/api/v1/auth/register',
      { name: 'حرامي', phone: '01055550001', password: 'guessed-pass' });
    check('re-register with wrong password refused', imp2.status === 401 && !imp2.data.token);
    const weak = await j('POST', '/api/v1/auth/register',
      { name: 'ضعيف', phone: '01055550009', password: '12345678' });
    check('weak/common password rejected', weak.status === 400 && weak.data.error === 'password_too_weak');
    const short = await j('POST', '/api/v1/auth/register',
      { name: 'قصير', phone: '01055550009', password: 'abc' });
    check('short password rejected', short.status === 400 && short.data.error === 'password_too_short');

    // login: wrong vs unknown are indistinguishable
    const wrong = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550001', password: 'nope-nope' });
    const unknown = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055559999', password: 'nope-nope' });
    check('login wrong password = generic 401', wrong.status === 401 && wrong.data.error === 'invalid_credentials');
    check('login unknown phone = same generic 401 (no enumeration)',
      unknown.status === 401 && unknown.data.error === 'invalid_credentials');
    const login = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '+201055550001', password: 'rider-pass-9' });
    check('login with correct password (+20 form) -> session',
      login.status === 200 && !!login.data.token && login.data.rider.id === riderId);
    const riderH = bearer(login.data.token);

    // ---- me / profile ----
    const me = await j('GET', '/api/v1/auth/me', undefined, riderH);
    check('GET /auth/me returns server account data',
      me.status === 200 && me.data.rider.phone === '01055550001' && me.data.stats.trips === 0);
    const patch = await j('PATCH', '/api/v1/auth/me', { name: 'راكب محدث' }, riderH);
    check('PATCH /auth/me renames', patch.status === 200 && patch.data.rider.name === 'راكب محدث');
    const phoneChange = await j('PATCH', '/api/v1/auth/me', { phone: '01055550002' }, riderH);
    check('phone change refused honestly until SMS exists',
      phoneChange.status === 400 && phoneChange.data.error === 'phone_change_requires_sms');
    const meNoTok = await j('GET', '/api/v1/auth/me');
    check('/auth/me without token is 401', meNoTok.status === 401);

    // ---- refresh rotation + reuse detection ----
    const ref1 = await j('POST', '/api/v1/auth/refresh', { refresh_token: login.data.refresh_token });
    check('refresh rotates to a new pair',
      ref1.status === 200 && ref1.data.token !== login.data.token &&
      ref1.data.refresh_token !== login.data.refresh_token);
    const oldAccess = await j('GET', '/api/v1/auth/me', undefined, riderH);
    check('old access token dead after rotation', oldAccess.status === 401);
    const reuse = await j('POST', '/api/v1/auth/refresh', { refresh_token: login.data.refresh_token });
    check('reused (rotated) refresh refused', reuse.status === 401 && reuse.data.error === 'refresh_token_reused');
    const familyDead = await j('GET', '/api/v1/auth/me', undefined, bearer(ref1.data.token));
    check('reuse revokes whole session family', familyDead.status === 401);

    // ---- logout / sessions ----
    const login2 = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550001', password: 'rider-pass-9', device_label: 'tablet' });
    const sessions = await j('GET', '/api/v1/auth/sessions', undefined, bearer(login2.data.token));
    check('sessions list shows current session',
      sessions.status === 200 && sessions.data.sessions.some((s) => s.current));
    const out = await j('POST', '/api/v1/auth/logout', {}, bearer(login2.data.token));
    check('logout ok', out.status === 200 && out.data.logged_out === true);
    const afterOut = await j('GET', '/api/v1/auth/me', undefined, bearer(login2.data.token));
    check('token dead immediately after logout', afterOut.status === 401);
    const refAfterOut = await j('POST', '/api/v1/auth/refresh', { refresh_token: login2.data.refresh_token });
    check('refresh dead after logout', refAfterOut.status === 401);

    // ---- legacy passwordless account: claim hole closed (default ON) ----
    const legacyNoPw = await j('POST', '/api/v1/auth/register', { name: 'قديم', phone: '01055550003' });
    check('new registration without password refused (REQUIRE_PASSWORD default)',
      legacyNoPw.status === 400 && legacyNoPw.data.error === 'password_required');
    const legacy = await j('POST', '/api/v1/auth/register',
      { name: 'قديم', phone: '01055550003', password: 'legacy-pass-1' });
    // Simulate the pre-password account already on the server.
    const dbLegacy = new DatabaseSync(DB_PATH);
    dbLegacy.prepare('UPDATE riders SET password_hash=NULL WHERE id=?').run(legacy.data.rider.id);
    dbLegacy.close();
    const legacyLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550003', password: 'whatever-1' });
    check('login to passwordless account -> 409 password_not_set + Arabic',
      legacyLogin.status === 409 && legacyLogin.data.error === 'password_not_set' &&
      /[\u0600-\u06FF]/.test(legacyLogin.data.message || ''));
    const claim = await j('POST', '/api/v1/auth/register',
      { name: 'حرامي', phone: '01055550003', password: 'claimed-pass-1' });
    check('passwordless account cannot be claimed by phone alone (409)',
      claim.status === 409 && claim.data.error === 'password_claim_requires_admin' &&
      !claim.data.token);
    const ownSet = await j('POST', '/api/v1/auth/password/set',
      { new_password: 'claimed-pass-1' }, bearer(legacy.data.token));
    check('own live session sets the first password', ownSet.status === 200);
    const claimImp = await j('POST', '/api/v1/auth/register', { name: 'حرامي', phone: '01055550003' });
    check('claimed account now password-protected', claimImp.status === 401);

    // ---- OTP stub honesty: never bypasses a password ----
    await j('POST', '/api/v1/auth/otp/request', { phone: '01055550001' });
    const otpVerify = await j('POST', '/api/v1/auth/otp/verify', { phone: '01055550001', code: '000000' });
    check('dev OTP verifies phone but issues NO session for password account',
      otpVerify.status === 200 && otpVerify.data.verified === true &&
      !otpVerify.data.token && otpVerify.data.password_required === true &&
      otpVerify.data.rider.phone_verified === 1);

    // ---- captain account + earnings + rating ----
    const cap = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن حقيقي', phone: '01055550004', vehicle_type: 'tuk-tuk',
        tier: 'unverified', password: 'captain-pass-9' });
    check('captain register with password', cap.status === 201 && cap.data.driver.has_password === true);
    const capId = cap.data.driver.id;
    const capImp = await j('POST', '/api/v1/drivers/register',
      { name: 'حرامي', phone: '01055550004', vehicle_type: 'tuk-tuk', tier: 'unverified' });
    check('captain impersonation by phone refused', capImp.status === 401 && !capImp.data.token);
    await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    const capLogin = await j('POST', '/api/v1/auth/login',
      { role: 'driver', phone: '01055550004', password: 'captain-pass-9' });
    check('captain login by phone+password', capLogin.status === 200 && capLogin.data.driver.id === capId);
    const capH = bearer(capLogin.data.token);
    await j('POST', `/api/v1/drivers/${capId}/online`, { online: true, ...QUS }, capH);
    const riderLogin3 = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550001', password: 'rider-pass-9' });
    const rH3 = bearer(riderLogin3.data.token);
    const trip = await j('POST', '/api/v1/trips', {
      rider_id: riderId, kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_name: 'السوق', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'المحطة', to_lat: 25.92, to_lng: 32.77 }, rH3);
    check('trip offered to captain', trip.status === 201 &&
      trip.data.trip.current_offer_driver_id === capId, JSON.stringify(trip.data).slice(0, 200));
    const tid = trip.data.trip.id;
    await j('POST', `/api/v1/trips/${tid}/offer/respond`, { driver_id: capId, decision: 'accept' }, capH);
    for (const st of ['en_route', 'arrived', 'boarded']) {
      await j('POST', `/api/v1/trips/${tid}/progress`, { status: st }, capH);
    }
    await j('POST', `/api/v1/trips/${tid}/confirmations`, { kind: 'boarded', answer: 'yes' }, rH3);
    await j('POST', `/api/v1/trips/${tid}/progress`, { status: 'completed' }, capH);
    await j('POST', `/api/v1/trips/${tid}/confirmations`, { kind: 'completed', answer: 'yes' }, rH3);
    const fare = trip.data.trip.fare;
    const earn = await j('GET', '/api/v1/drivers/me/earnings', undefined, capH);
    check('captain earnings from server (completed trip, cash)',
      earn.status === 200 && earn.data.earnings.total.trips === 1 &&
      earn.data.earnings.total.total_egp === fare && earn.data.earnings.payment === 'cash',
      JSON.stringify(earn.data));
    const rate = await j('POST', `/api/v1/trips/${tid}/rating`,
      { stars: 5, tags: ['محترم'], comment: 'ممتاز' }, rH3);
    check('rider rates completed trip', rate.status === 200 && rate.data.driver_rating.rating === 5);
    const rateAgain = await j('POST', `/api/v1/trips/${tid}/rating`, { stars: 4 }, rH3);
    check('rating editable, still one rating',
      rateAgain.status === 200 && rateAgain.data.driver_rating.rating === 4 &&
      rateAgain.data.driver_rating.rating_count === 1);
    const pubRatings = await j('GET', `/api/v1/drivers/${capId}/ratings`);
    check('public ratings carry no rider identity/phone',
      pubRatings.status === 200 && pubRatings.data.rating === 4 &&
      !JSON.stringify(pubRatings.data).includes('01055550001'));
    const capMe = await j('GET', '/api/v1/drivers/me', undefined, capH);
    check('captain /drivers/me has profile+earnings+rating',
      capMe.status === 200 && capMe.data.earnings.total.trips === 1 &&
      capMe.data.rating_summary.rating === 4 && !JSON.stringify(capMe.data).includes('password_hash'));

    // ---- password change revokes other sessions ----
    const other = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550001', password: 'rider-pass-9' });
    const badChange = await j('POST', '/api/v1/auth/password/change',
      { current_password: 'wrong-wrong', new_password: 'new-rider-pass-2' }, rH3);
    check('password change with wrong current refused', badChange.status === 401);
    const change = await j('POST', '/api/v1/auth/password/change',
      { current_password: 'rider-pass-9', new_password: 'new-rider-pass-2' }, rH3);
    check('password change ok', change.status === 200 && change.data.password_set === true);
    const otherDead = await j('GET', '/api/v1/auth/me', undefined, bearer(other.data.token));
    check('other sessions revoked on password change', otherDead.status === 401);
    const oldPwLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550001', password: 'rider-pass-9' });
    check('old password no longer logs in', oldPwLogin.status === 401);

    // ---- admin accounts: owner + helper ----
    const boot1 = await j('POST', '/api/v1/admin/accounts/bootstrap',
      { username: 'saleh', name: 'صالح محمد', password: 'owner-pass-123' }, adminH);
    check('bootstrap creates owner account', boot1.status === 201 && boot1.data.admin.role === 'owner',
      JSON.stringify(boot1.data));
    const boot2 = await j('POST', '/api/v1/admin/accounts/bootstrap',
      { username: 'evil', name: 'شرير', password: 'evil-pass-123' }, adminH);
    check('second bootstrap refused', boot2.status === 409);
    const ownerLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'saleh', password: 'owner-pass-123' });
    check('owner login by username+password',
      ownerLogin.status === 200 && ownerLogin.data.admin_role === 'owner' && !!ownerLogin.data.token);
    const ownerH = bearer(ownerLogin.data.token);
    const helperCreate = await j('POST', '/api/v1/admin/accounts',
      { username: 'helper1', name: 'مساعد', password: 'helper-pass-123', role: 'helper' }, ownerH);
    check('owner creates helper', helperCreate.status === 201 && helperCreate.data.admin.role === 'helper');
    const helperId = helperCreate.data.admin.id;
    const helperLogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    const helperH = bearer(helperLogin.data.token);
    check('helper login', helperLogin.status === 200 && helperLogin.data.admin_role === 'helper');
    const helperOps = await j('GET', '/api/v1/admin/drivers', undefined, helperH);
    check('helper has operational admin access', helperOps.status === 200);
    const helperList = await j('GET', '/api/v1/admin/accounts', undefined, helperH);
    check('helper cannot list admin accounts', helperList.status === 403 && helperList.data.error === 'owner_only');
    const helperMake = await j('POST', '/api/v1/admin/accounts',
      { username: 'helper2', name: 'x', password: 'helper-pass-456' }, helperH);
    check('helper cannot create admin accounts', helperMake.status === 403);
    const helperSuspendOwner = await j('POST',
      `/api/v1/admin/accounts/${boot1.data.admin.id}/suspend`, {}, helperH);
    check('helper cannot suspend owner', helperSuspendOwner.status === 403);
    const helperAudit = await j('GET', '/api/v1/admin/auth-audit', undefined, helperH);
    check('helper cannot read auth audit', helperAudit.status === 403);
    const ownerAudit = await j('GET', '/api/v1/admin/auth-audit?limit=200', undefined, ownerH);
    check('owner reads auth audit with login/register events, no secrets',
      ownerAudit.status === 200 && ownerAudit.data.audit.some((a) => a.event === 'login') &&
      ownerAudit.data.audit.some((a) => a.event === 'register') &&
      !JSON.stringify(ownerAudit.data).includes('rider-pass-9') &&
      !JSON.stringify(ownerAudit.data).includes('owner-pass-123'));
    const suspendHelper = await j('POST', `/api/v1/admin/accounts/${helperId}/suspend`, {}, ownerH);
    check('owner suspends helper', suspendHelper.status === 200 && suspendHelper.data.admin.status === 'suspended');
    const helperDead = await j('GET', '/api/v1/admin/drivers', undefined, helperH);
    check('suspended helper session dead immediately', helperDead.status === 401);
    const helperRelogin = await j('POST', '/api/v1/auth/admin/login',
      { username: 'helper1', password: 'helper-pass-123' });
    check('suspended helper cannot log in', helperRelogin.status === 403);
    const ownerSelfSuspend = await j('POST',
      `/api/v1/admin/accounts/${boot1.data.admin.id}/suspend`, {}, ownerH);
    check('owner cannot suspend own/last-owner account', ownerSelfSuspend.status === 403);

    // ---- admin reset rider password (recovery while no SMS) ----
    const reset = await j('POST', `/api/v1/admin/riders/${riderId}/reset-password`,
      { new_password: 'reset-pass-77' }, ownerH);
    check('admin resets rider password', reset.status === 200);
    const afterReset = await j('GET', '/api/v1/auth/me', undefined, rH3);
    check('rider sessions revoked on admin reset', afterReset.status === 401);
    const resetLogin = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550001', password: 'reset-pass-77' });
    check('rider logs in with reset password', resetLogin.status === 200);

    // ---- expired session token ----
    const dbw = new DatabaseSync(DB_PATH);
    dbw.prepare("UPDATE auth_tokens SET expires_at=datetime('now','-1 hour') WHERE subject_id=? AND kind='access'")
      .run(riderId);
    dbw.close();
    const expired = await j('GET', '/api/v1/auth/me', undefined, bearer(resetLogin.data.token));
    check('expired access token refused', expired.status === 401);
    const refreshed = await j('POST', '/api/v1/auth/refresh', { refresh_token: resetLogin.data.refresh_token });
    check('refresh still works after access expiry (login persistence)',
      refreshed.status === 200 && !!refreshed.data.token);

    // ---- WS identity from token ----
    const wsNoTok = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=rider&subject_id=${riderId}`);
      const t = setTimeout(() => resolve(false), 1500);
      ws.on('close', () => { clearTimeout(t); resolve(true); });
      ws.on('error', () => {});
    });
    check('WS without token closed under REQUIRE_AUTH', wsNoTok === true);
    const wsTok = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=rider&subject_id=${riderId}&token=${refreshed.data.token}`);
      const t = setTimeout(() => resolve(false), 1500);
      ws.on('message', (raw) => {
        try { if (JSON.parse(raw.toString()).type === 'connected') { clearTimeout(t); ws.close(); resolve(true); } } catch {}
      });
      ws.on('error', () => {});
    });
    check('WS with session token connects', wsTok === true);

    // ---- brute-force lockout, persisted across restart ----
    let last;
    for (let i = 0; i < 6; i++) {
      last = await j('POST', '/api/v1/auth/login',
        { role: 'rider', phone: '01055550003', password: 'guess-guess' });
    }
    check('repeated wrong logins lock the account (429)', last.status === 429,
      `got ${last.status}`);
    const lockedCorrect = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550003', password: 'claimed-pass-1' });
    check('correct password refused while locked', lockedCorrect.status === 429);
    await stop();
    check('server restarts', await boot(), logs.slice(-300));
    const stillLocked = await j('POST', '/api/v1/auth/login',
      { role: 'rider', phone: '01055550003', password: 'claimed-pass-1' });
    check('lockout survives server restart (persisted)', stillLocked.status === 429);
    const auditRows = readDb("SELECT event, success FROM auth_audit WHERE event='login'");
    check('audit log persisted login successes+failures',
      auditRows.some((a) => a.success === 1) && auditRows.some((a) => a.success === 0));
  } finally {
    await stop();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await stop(); process.exit(1); });
