// Full admin account control (Saleh's order): every captain AND rider can
// be activated (تشغيل), suspended (إيقاف), held pending (تعليق), or deleted
// (حذف) per person with an optional reason. Suspended/held captains cannot
// go online or receive offers; suspended/held riders cannot order; activate
// restores; delete removes the account + tokens and preserves trip history
// anonymized (refs nulled). Owner/admin accounts are untouchable.
// Runs under REQUIRE_AUTH=true (Saleh's phone config).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34572;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-acct-test-'));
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

async function makeCaptain(name, phone, vehicle = 'tuk-tuk') {
  const reg = await j('POST', '/api/v1/drivers/register',
    { name, phone, vehicle_type: vehicle, tier: 'unverified', documents: {} });
  const id = reg.data.driver.id;
  await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
  return { id, token: reg.data.token, h: bearer(reg.data.token) };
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
  console.log('Buraq full account control test');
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

    const cap1 = await makeCaptain('كابتن أول', '01011110001');
    const cap2 = await makeCaptain('كابتن تاني', '01011110002');
    const rider1 = await makeRider('راكب أول', '01111110001');
    const rider2 = await makeRider('راكب تاني', '01111110002');

    // Both captains online; a trip is offered to the nearest (cap1).
    await j('POST', `/api/v1/drivers/${cap1.id}/online`, { online: true, ...QUS }, cap1.h);
    await j('POST', `/api/v1/drivers/${cap2.id}/online`,
      { online: true, lat: QUS.lat + 0.01, lng: QUS.lng }, cap2.h);
    const trip1 = await order(rider1);
    check('trip offered to nearest captain', trip1.status === 201 &&
      trip1.data.trip.current_offer_driver_id === cap1.id, JSON.stringify(trip1.data).slice(0, 200));
    const accept = await j('POST', `/api/v1/trips/${trip1.data.trip.id}/offer/respond`,
      { driver_id: cap1.id, decision: 'accept' }, cap1.h);
    check('captain accepts', accept.status === 200 && accept.data.trip.status === 'accepted');
    for (const s of ['en_route','arrived','boarded']) await j('POST', `/api/v1/trips/${trip1.data.trip.id}/progress`, { status: s }, cap1.h);
    await j('POST', `/api/v1/trips/${trip1.data.trip.id}/confirmations`, { kind: 'boarded', answer: 'yes' }, rider1.h);
    await j('POST', `/api/v1/trips/${trip1.data.trip.id}/progress`, { status: 'completed' }, cap1.h);
    await j('POST', `/api/v1/trips/${trip1.data.trip.id}/confirmations`, { kind: 'completed', answer: 'yes' }, rider1.h);

    // --- admin-only + protected accounts ---
    const noAdmin = await j('POST', `/api/v1/admin/drivers/${cap1.id}/suspend`, {}, cap1.h);
    check('captain token cannot suspend (admin only)', noAdmin.status === 403 && noAdmin.data.error === 'admin_only');
    const noAdminRider = await j('POST', `/api/v1/admin/riders/${rider1.id}/delete`, {}, rider1.h);
    check('rider token cannot delete (admin only)', noAdminRider.status === 403 && noAdminRider.data.error === 'admin_only');
    for (const [kind, id] of [['drivers', 'admin'], ['drivers', 'owner'], ['riders', 'admin'], ['riders', 'owner']]) {
      const prot = await j('POST', `/api/v1/admin/${kind}/${id}/delete`, {}, adminH);
      check(`protected ${kind}/${id} untouchable`, prot.status === 403 && prot.data.error === 'protected_account');
    }
    const missing = await j('POST', '/api/v1/admin/riders/nope/suspend', {}, adminH);
    check('unknown rider 404', missing.status === 404 && missing.data.error === 'rider_not_found');

    // --- captain suspend with reason: offline, cannot go online, no offers ---
    const susp = await j('POST', `/api/v1/admin/drivers/${cap1.id}/suspend`,
      { reason: 'شكاوى متكررة' }, adminH);
    check('suspend captain with reason stored', susp.status === 200 &&
      susp.data.driver.status === 'suspended' && susp.data.driver.online === 0 &&
      susp.data.driver.status_reason === 'شكاوى متكررة', JSON.stringify(susp.data).slice(0, 200));
    const suspAgain = await j('POST', `/api/v1/admin/drivers/${cap1.id}/suspend`, {}, adminH);
    check('suspend again is honest 409', suspAgain.status === 409 && suspAgain.data.error === 'already_suspended');
    const onSusp = await j('POST', `/api/v1/drivers/${cap1.id}/online`, { online: true, ...QUS }, cap1.h);
    check('suspended captain cannot go online', onSusp.status === 403 &&
      onSusp.data.error === 'driver_suspended' && onSusp.data.reason === 'شكاوى متكررة');
    const stSusp = await j('GET', '/api/v1/drivers/me/status', undefined, cap1.h);
    check('suspended captain sees status + reason', stSusp.data.status === 'suspended' &&
      stSusp.data.status_reason === 'شكاوى متكررة');
    const avail = await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`);
    check('suspended captain not in availability',
      avail.data.availability.find((a) => a.type === 'tuk-tuk').online_count === 1);
    const trip2 = await order(rider1);
    check('offer skips suspended captain, goes to cap2', trip2.status === 201 &&
      trip2.data.trip.current_offer_driver_id === cap2.id, JSON.stringify(trip2.data).slice(0, 200));

    // --- captain pending (تعليق) from suspended, then activate restores ---
    const held = await j('POST', `/api/v1/admin/drivers/${cap1.id}/pending`,
      { reason: 'مراجعة أوراقه' }, adminH);
    check('hold captain pending with held flag + reason', held.status === 200 &&
      held.data.driver.status === 'pending' && held.data.driver.held === 1 &&
      held.data.driver.status_reason === 'مراجعة أوراقه');
    const queue = await j('GET', '/api/v1/admin/applications', undefined, adminH);
    check('held captain visible in queue marked held',
      queue.data.applications.some((a) => a.id === cap1.id && a.held === 1));
    const onHeld = await j('POST', `/api/v1/drivers/${cap1.id}/online`, { online: true, ...QUS }, cap1.h);
    check('held captain cannot go online (account_held)', onHeld.status === 403 &&
      onHeld.data.error === 'account_held' && onHeld.data.reason === 'مراجعة أوراقه');
    const act = await j('POST', `/api/v1/admin/drivers/${cap1.id}/activate`, {}, adminH);
    check('activate held captain restores approved, reason cleared', act.status === 200 &&
      act.data.driver.status === 'approved' && act.data.driver.held === 0 &&
      act.data.driver.status_reason === '');
    const actAgain = await j('POST', `/api/v1/admin/drivers/${cap1.id}/activate`, {}, adminH);
    check('activate again is honest 409', actAgain.status === 409 && actAgain.data.error === 'already_active');
    const onBack = await j('POST', `/api/v1/drivers/${cap1.id}/online`, { online: true, ...QUS }, cap1.h);
    check('activated captain can go online again', onBack.status === 200 && onBack.data.driver.online === 1);

    // Suspend while an offer is pending: offer passes to the next captain.
    await j('POST', `/api/v1/trips/${trip2.data.trip.id}/cancel`, {}, rider1.h);
    const trip3 = await order(rider2);
    check('new trip offered to cap1 again', trip3.data.trip.current_offer_driver_id === cap1.id);
    await j('POST', `/api/v1/admin/drivers/${cap1.id}/pending`, { reason: 'تعليق مؤقت' }, adminH);
    const trip3After = await j('GET', `/api/v1/trips/${trip3.data.trip.id}`, undefined, rider2.h);
    check('holding offered captain passes offer to cap2',
      trip3After.data.trip.current_offer_driver_id === cap2.id,
      JSON.stringify(trip3After.data.trip).slice(0, 200));
    await j('POST', `/api/v1/admin/drivers/${cap1.id}/activate`, {}, adminH);
    await j('POST', `/api/v1/trips/${trip3.data.trip.id}/cancel`, {}, rider2.h);

    // --- rider suspend/pending block ordering; activate restores ---
    const rSusp = await j('POST', `/api/v1/admin/riders/${rider1.id}/suspend`,
      { reason: 'إساءة متكررة' }, adminH);
    check('suspend rider with reason', rSusp.status === 200 &&
      rSusp.data.rider.status === 'suspended' && rSusp.data.rider.status_reason === 'إساءة متكررة');
    const blocked = await order(rider1);
    check('suspended rider cannot order', blocked.status === 403 &&
      blocked.data.error === 'rider_suspended' && blocked.data.reason === 'إساءة متكررة');
    const blockedShared = await j('POST', '/api/v1/shared/request',
      { rider_id: rider1.id, vehicle_type_key: 'microbus', from_lat: QUS.lat, from_lng: QUS.lng }, rider1.h);
    check('suspended rider cannot shared-request', blockedShared.status === 403 &&
      blockedShared.data.error === 'rider_suspended');
    const reReg = await j('POST', '/api/v1/auth/register', { name: 'راكب أول', phone: '01111110001' });
    check('re-register does not bypass suspension', reReg.data.account_status === 'suspended' &&
      reReg.data.status_reason === 'إساءة متكررة');
    const rHeld = await j('POST', `/api/v1/admin/riders/${rider1.id}/pending`,
      { reason: 'تحقق من الرقم' }, adminH);
    check('hold rider pending', rHeld.status === 200 && rHeld.data.rider.status === 'pending');
    const blockedHeld = await order(rider1);
    check('held rider cannot order (account_pending)', blockedHeld.status === 403 &&
      blockedHeld.data.error === 'account_pending' && blockedHeld.data.reason === 'تحقق من الرقم');
    const rAct = await j('POST', `/api/v1/admin/riders/${rider1.id}/activate`, {}, adminH);
    check('activate rider restores active, reason cleared', rAct.status === 200 &&
      rAct.data.rider.status === 'active' && rAct.data.rider.status_reason === '');
    const orderBack = await order(rider1);
    check('activated rider can order again', orderBack.status === 201);
    await j('POST', `/api/v1/trips/${orderBack.data.trip.id}/cancel`, {}, rider1.h);
    const riderList = await j('GET', '/api/v1/admin/riders', undefined, adminH);
    check('admin rider list carries status', riderList.data.riders.every((r) => typeof r.status === 'string'));

    // --- delete captain: account + tokens gone, history anonymized ---
    const delCap = await j('POST', `/api/v1/admin/drivers/${cap1.id}/delete`, {}, adminH);
    check('delete captain', delCap.status === 200 && delCap.data.deleted === true &&
      delCap.data.anonymized_trips >= 1, JSON.stringify(delCap.data));
    const capList = await j('GET', '/api/v1/admin/drivers', undefined, adminH);
    check('deleted captain gone from admin list', !capList.data.drivers.some((d) => d.id === cap1.id));
    const stDeleted = await j('GET', '/api/v1/drivers/me/status', undefined, cap1.h);
    check('deleted captain token dead', stDeleted.status === 401);
    const hist1 = await j('GET', `/api/v1/trips/${trip1.data.trip.id}`, undefined, rider1.h);
    check('completed trip history preserved, driver anonymized',
      hist1.status === 200 && hist1.data.trip.status === 'completed' &&
      hist1.data.trip.driver_id === null && hist1.data.driver === null,
      JSON.stringify(hist1.data).slice(0, 200));
    check('deleted captain scrubbed from offered list',
      !hist1.data.trip.offered_driver_ids.includes(cap1.id));

    // --- delete rider: account + tokens gone, history anonymized ---
    const tripR2 = await order(rider2);
    check('rider2 trip created before delete', tripR2.status === 201);
    const delRider = await j('POST', `/api/v1/admin/riders/${rider2.id}/delete`, {}, adminH);
    check('delete rider', delRider.status === 200 && delRider.data.deleted === true);
    const orderDeleted = await order(rider2);
    check('deleted rider cannot order (token dead)', orderDeleted.status === 401);
    const histR2 = await j('GET', `/api/v1/trips/${tripR2.data.trip.id}`, undefined, adminH);
    check('deleted rider active trip cancelled + anonymized',
      histR2.data.trip.status === 'cancelled' && histR2.data.trip.rider_id === null,
      JSON.stringify(histR2.data.trip).slice(0, 200));
    const ridersAfter = await j('GET', '/api/v1/admin/riders', undefined, adminH);
    check('deleted rider gone from admin list', !ridersAfter.data.riders.some((r) => r.id === rider2.id));
    const delAgain = await j('POST', `/api/v1/admin/riders/${rider2.id}/delete`, {}, adminH);
    check('delete again is honest 404', delAgain.status === 404);
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
