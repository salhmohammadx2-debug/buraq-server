// Self-service account delete (Saleh's order): captain + rider can delete
// ONLY their own account with their own token (DELETE /drivers/me,
// /riders/me), reusing the admin anonymization. An in-progress trip blocks
// deletion with 409 active_trip_in_progress until it ends/is cancelled; a
// merely offered trip passes to the next captain. After deletion the token
// is dead, the account is gone from admin lists, history stays anonymized,
// and registering again (same phone) creates a fresh account — for a
// captain that means pending approval again. Also covers rider me/status.
// Runs under REQUIRE_AUTH=true (Saleh's phone config).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34573;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-self-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };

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
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const adminH = bearer('test-admin-token');
const QUS = { lat: 25.9157, lng: 32.7630 };

async function makeCaptain(name, phone, vehicle = 'tuk-tuk', approve = true) {
  const reg = await j('POST', '/api/v1/drivers/register',
    { name, phone, vehicle_type: vehicle, tier: 'unverified', documents: {} });
  const id = reg.data.driver.id;
  if (approve) await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
  return { id, token: reg.data.token, h: bearer(reg.data.token), status: reg.data.driver.status };
}
async function makeRider(name, phone) {
  const reg = await j('POST', '/api/v1/auth/register', { name, phone });
  return { id: reg.data.rider.id, token: reg.data.token, h: bearer(reg.data.token) };
}
async function order(rider, vehicle = 'tuk-tuk') {
  return j('POST', '/api/v1/trips', {
    rider_id: rider.id, kind: 'ride', vehicle_type_key: vehicle,
    from_name: 'السوق', from_lat: QUS.lat, from_lng: QUS.lng,
    to_name: 'المحطة', to_lat: 25.92, to_lng: 32.77,
  }, rider.h);
}

async function main() {
  console.log('Buraq self-delete account test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* not up yet */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const cap1 = await makeCaptain('كابتن أول', '01022220001');
    const cap2 = await makeCaptain('كابتن تاني', '01022220002');
    const rider1 = await makeRider('راكب أول', '01122220001');
    const rider2 = await makeRider('راكب تاني', '01122220002');

    // --- auth: own token only, nobody deletes anybody else ---
    const noTokD = await j('DELETE', '/api/v1/drivers/me', {});
    check('driver self-delete without token is 401', noTokD.status === 401);
    const noTokR = await j('DELETE', '/api/v1/riders/me', {});
    check('rider self-delete without token is 401', noTokR.status === 401);
    const riderDelDriver = await j('DELETE', '/api/v1/drivers/me', {}, rider1.h);
    check('rider token cannot delete a driver account',
      riderDelDriver.status === 403 && riderDelDriver.data.error === 'driver_token_required');
    const driverDelRider = await j('DELETE', '/api/v1/riders/me', {}, cap1.h);
    check('driver token cannot delete a rider account',
      driverDelRider.status === 403 && driverDelRider.data.error === 'rider_token_required');
    const adminDelDriver = await j('DELETE', '/api/v1/drivers/me', {}, adminH);
    check('admin token cannot use self-delete (own account only)',
      adminDelDriver.status === 403 && adminDelDriver.data.error === 'driver_token_required');
    const adminDelRider = await j('DELETE', '/api/v1/riders/me', {}, adminH);
    check('admin token cannot use rider self-delete',
      adminDelRider.status === 403 && adminDelRider.data.error === 'rider_token_required');

    // --- rider me/status: own status + reason, wrong role refused ---
    const stOk = await j('GET', '/api/v1/riders/me/status', undefined, rider1.h);
    check('rider me/status active', stOk.status === 200 &&
      stOk.data.account_status === 'active' && stOk.data.rider.id === rider1.id);
    const stWrong = await j('GET', '/api/v1/riders/me/status', undefined, cap1.h);
    check('driver token refused on rider me/status', stWrong.status === 403);
    await j('POST', `/api/v1/admin/riders/${rider2.id}/pending`,
      { reason: 'تحقق من الرقم' }, adminH);
    const stHeld = await j('GET', '/api/v1/riders/me/status', undefined, rider2.h);
    check('rider me/status held + reason', stHeld.data.account_status === 'pending' &&
      stHeld.data.status_reason === 'تحقق من الرقم');
    await j('POST', `/api/v1/admin/riders/${rider2.id}/activate`, {}, adminH);

    // --- active trip blocks BOTH sides until it ends ---
    await j('POST', `/api/v1/drivers/${cap1.id}/online`, { online: true, ...QUS }, cap1.h);
    await j('POST', `/api/v1/drivers/${cap2.id}/online`,
      { online: true, lat: QUS.lat + 0.01, lng: QUS.lng }, cap2.h);
    const trip1 = await order(rider1);
    check('trip offered to nearest captain', trip1.status === 201 &&
      trip1.data.trip.current_offer_driver_id === cap1.id,
      JSON.stringify(trip1.data).slice(0, 200));
    const riderDelOffered = await j('DELETE', '/api/v1/riders/me', {}, rider1.h);
    check('rider delete blocked while trip offered (409)',
      riderDelOffered.status === 409 &&
      riderDelOffered.data.error === 'active_trip_in_progress',
      JSON.stringify(riderDelOffered.data));
    const accept = await j('POST', `/api/v1/trips/${trip1.data.trip.id}/offer/respond`,
      { driver_id: cap1.id, decision: 'accept' }, cap1.h);
    check('captain accepts', accept.status === 200 && accept.data.trip.status === 'accepted');
    const capDelActive = await j('DELETE', '/api/v1/drivers/me', {}, cap1.h);
    check('captain delete blocked during accepted trip (409)',
      capDelActive.status === 409 &&
      capDelActive.data.error === 'active_trip_in_progress');
    const riderDelActive = await j('DELETE', '/api/v1/riders/me', {}, rider1.h);
    check('rider delete blocked during accepted trip (409)',
      riderDelActive.status === 409 &&
      riderDelActive.data.error === 'active_trip_in_progress');
    for (const s of ['en_route','arrived','boarded']) await j('POST', `/api/v1/trips/${trip1.data.trip.id}/progress`, { status: s }, cap1.h);
    await j('POST', `/api/v1/trips/${trip1.data.trip.id}/confirmations`, { kind: 'boarded', answer: 'yes' }, rider1.h);
    await j('POST', `/api/v1/trips/${trip1.data.trip.id}/progress`, { status: 'completed' }, cap1.h);
    await j('POST', `/api/v1/trips/${trip1.data.trip.id}/confirmations`, { kind: 'completed', answer: 'yes' }, rider1.h);

    // --- captain self-delete after trip ends: gone, anonymized, re-register fresh ---
    const delCap = await j('DELETE', '/api/v1/drivers/me', { id: cap2.id }, cap1.h);
    check('captain deletes own account (body id ignored)',
      delCap.status === 200 && delCap.data.deleted === true &&
      delCap.data.id === cap1.id && delCap.data.self_deleted === true &&
      delCap.data.anonymized_trips >= 1, JSON.stringify(delCap.data));
    const capList = await j('GET', '/api/v1/admin/drivers', undefined, adminH);
    check('self-deleted captain gone from admin list, other captain untouched',
      !capList.data.drivers.some((d) => d.id === cap1.id) &&
      capList.data.drivers.some((d) => d.id === cap2.id));
    const stDead = await j('GET', '/api/v1/drivers/me/status', undefined, cap1.h);
    check('self-deleted captain token dead', stDead.status === 401);
    const hist1 = await j('GET', `/api/v1/trips/${trip1.data.trip.id}`, undefined, rider1.h);
    check('completed history preserved, driver anonymized',
      hist1.status === 200 && hist1.data.trip.status === 'completed' &&
      hist1.data.trip.driver_id === null && hist1.data.driver === null);
    const delCapAgain = await j('DELETE', '/api/v1/drivers/me', {}, cap1.h);
    check('delete again with dead token is 401', delCapAgain.status === 401);
    const capRe = await makeCaptain('كابتن أول', '01022220001', 'tuk-tuk', false);
    check('captain re-register same phone+vehicle = fresh pending account',
      capRe.id !== cap1.id && capRe.status === 'pending',
      JSON.stringify(capRe));
    const capReMoto = await makeCaptain('كابتن أول', '01022220001', 'motorcycle', false);
    check('captain re-register same phone, fresh vehicle choice = new pending',
      capReMoto.id !== cap1.id && capReMoto.id !== capRe.id &&
      capReMoto.status === 'pending');

    // --- offered (not accepted) captain may delete; offer passes on ---
    const trip2 = await order(rider2);
    check('trip offered to cap2', trip2.status === 201 &&
      trip2.data.trip.current_offer_driver_id === cap2.id,
      JSON.stringify(trip2.data).slice(0, 200));
    const delOffered = await j('DELETE', '/api/v1/drivers/me', {}, cap2.h);
    check('offered-only captain can self-delete',
      delOffered.status === 200 && delOffered.data.deleted === true);
    const trip2After = await j('GET', `/api/v1/trips/${trip2.data.trip.id}`,
      undefined, rider2.h);
    check('offer passed on / no_driver after offered captain deleted',
      trip2After.data.trip.current_offer_driver_id !== cap2.id,
      JSON.stringify(trip2After.data.trip).slice(0, 200));
    await j('POST', `/api/v1/trips/${trip2.data.trip.id}/cancel`, {}, rider2.h);

    // --- rider self-delete: blocked while searching, ok after cancel ---
    const cap3 = await makeCaptain('كابتن تالت', '01022220003');
    await j('POST', `/api/v1/drivers/${cap3.id}/online`, { online: true, ...QUS }, cap3.h);
    const trip3 = await order(rider1);
    check('rider1 new trip created', trip3.status === 201);
    const riderDelSearching = await j('DELETE', '/api/v1/riders/me', {}, rider1.h);
    check('rider delete blocked while trip searching (409)',
      riderDelSearching.status === 409 &&
      riderDelSearching.data.error === 'active_trip_in_progress');
    await j('POST', `/api/v1/trips/${trip3.data.trip.id}/cancel`, {}, rider1.h);
    const delRider = await j('DELETE', '/api/v1/riders/me', { id: rider2.id }, rider1.h);
    check('rider deletes own account (body id ignored)',
      delRider.status === 200 && delRider.data.deleted === true &&
      delRider.data.id === rider1.id && delRider.data.self_deleted === true,
      JSON.stringify(delRider.data));
    const riderList = await j('GET', '/api/v1/admin/riders', undefined, adminH);
    check('self-deleted rider gone from admin list, other rider untouched',
      !riderList.data.riders.some((r) => r.id === rider1.id) &&
      riderList.data.riders.some((r) => r.id === rider2.id));
    const orderDead = await order(rider1);
    check('self-deleted rider token dead (cannot order)', orderDead.status === 401);
    const stRiderDead = await j('GET', '/api/v1/riders/me/status', undefined, rider1.h);
    check('self-deleted rider me/status 401', stRiderDead.status === 401);
    const hist3 = await j('GET', `/api/v1/trips/${trip3.data.trip.id}`, undefined, adminH);
    check('rider history preserved anonymized', hist3.data.trip.rider_id === null);
    const riderRe = await makeRider('راكب أول', '01122220001');
    check('rider re-register same phone = fresh active account',
      riderRe.id !== rider1.id);
    const stRe = await j('GET', '/api/v1/riders/me/status', undefined, riderRe.h);
    check('re-registered rider active', stRe.data.account_status === 'active');
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
