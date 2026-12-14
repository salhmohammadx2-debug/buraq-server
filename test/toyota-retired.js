// Toyota retirement test (Saleh excluded the covered Toyota, 2026-12-13;
// shared is microbus only):
//  - Fresh DB: toyota is never seeded — absent from vehicle-types, fares
//    and availability; not selectable in registration, trip/shared
//    creation, admin driver creation, or admin vehicle-type creation.
//  - Legacy DB (toyota fare rows, captains, trips already inside): boot
//    migration deactivates the fare rows, forces toyota captains offline
//    and ends unaccepted toyota trips as no_driver — while every record
//    stays readable (admin/self/history, legacy capacity 11, stored
//    prices), accepted seats keep riding and re-split, and the captain
//    can sign in and vehicle-change to microbus. Re-boot is idempotent.
// Run via: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = 34781;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-toyota-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH, REQUIRE_AUTH: 'true',
  ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'toyota-test-admin',
  METRO_PRICE_CHECK: 'off', METRO_PRICE_SOURCE_URL: 'http://127.0.0.1:9/none' };
delete env.TICKET_PRICE_SOURCE_URL;
const adminH = { Authorization: 'Bearer toyota-test-admin' };
const QUS = { lat: 25.9157, lng: 32.7630 };
const OLD_SHARED_DESCRIPTION = 'الميكروباص والتويوتا: سعر المركبة الكلي بيتوزع على الركاب، ومحدش يدفع السعر كله لوحده؛ نصيب الراكب بيقل كل ما المقاعد تتملى.';

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let data; try { data = JSON.parse(await r.text()); } catch { data = {}; }
  return { status: r.status, data };
}
async function boot() {
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return { child, logs: () => logs }; } catch { /* up soon */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs);
}
function readDb(sql, ...params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rows = db.prepare(sql).all(...params);
  db.close();
  return rows;
}

// Legacy records exactly as a pre-exclusion database would hold them.
function insertLegacy() {
  const db = new DatabaseSync(DB_PATH);
  const qus = db.prepare("SELECT id FROM regions WHERE kind='markaz' AND name_ar='قوص'").get().id;
  const now = new Date().toISOString();
  const insType = db.prepare(`INSERT INTO vehicle_types
    (id, region_id, key, name_ar, section, flag_fall, per_km, fare_source, active)
    VALUES (?,?,?,?,?,?,?,?,1)`);
  insType.run('vt-toyota-global', null, 'toyota', 'تويوتا', 'shared', 20, 15, 'placeholder');
  insType.run('vt-toyota-qus', qus, 'toyota', 'تويوتا', 'shared', 20, 15, 'admin');
  db.prepare("INSERT INTO app_config (key, value) VALUES ('pricing', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify({ shared: { description: OLD_SHARED_DESCRIPTION } }));
  const insDriver = db.prepare(`INSERT INTO drivers
    (id, name, phone, verified, rating, trips_count, vehicle_type_key, vehicle_model,
     plate, region_id, lat, lng, online, is_demo, tier, status, location_updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,'unverified',?,?)`);
  insDriver.run('toyota-approved', 'كابتن تويوتا قديم', '01011112222', 0, 4.5, 9,
    'toyota', 'تويوتا', 'ق ن أ 1111', qus, QUS.lat, QUS.lng, 1, 'approved', now);
  insDriver.run('toyota-pending', 'كابتن تويوتا منتظر', '01011113333', 0, 5, 0,
    'toyota', 'تويوتا', 'ق ن أ 2222', qus, null, null, 0, 'pending', null);
  insDriver.run('microbus-approved', 'كابتن ميكروباص', '01011114444', 0, 5, 3,
    'microbus', 'ميكروباص', 'ق ن أ 3333', qus, QUS.lat, QUS.lng, 1, 'approved', now);
  db.prepare("INSERT INTO riders (id, name, phone) VALUES ('rider-legacy','راكب قديم','01011115555')").run();
  const insToken = db.prepare('INSERT INTO auth_tokens (token, role, subject_id) VALUES (?,?,?)');
  insToken.run('toyota-token', 'driver', 'toyota-approved');
  insToken.run('microbus-token', 'driver', 'microbus-approved');
  insToken.run('rider-legacy-token', 'rider', 'rider-legacy');
  const insTrip = db.prepare(`INSERT INTO trips
    (id, kind, rider_id, region_id, vehicle_type_key, status, from_lat, from_lng,
     distance_km, fare, total_fare, passenger_count, driver_id,
     offered_driver_ids, current_offer_driver_id, offer_status, offer_expires_at)
    VALUES (?,'shared','rider-legacy',?,'toyota',?,?,?,?,?,?,?,?,?,?,?,?)`);
  insTrip.run('trip-toyota-done', qus, 'completed', QUS.lat, QUS.lng, 5, 47.5, 95, 2,
    'toyota-approved', '["toyota-approved"]', null, 'accepted', null);
  insTrip.run('trip-toyota-offered', qus, 'offered', QUS.lat, QUS.lng, 5, 95, 95, 1,
    null, '["toyota-approved"]', 'toyota-approved', 'pending',
    new Date(Date.now() + 60000).toISOString());
  insTrip.run('trip-toyota-seat-requested', qus, 'requested', QUS.lat, QUS.lng, 5, 47.5, 95, 2,
    'toyota-approved', '[]', null, '', null);
  insTrip.run('trip-toyota-seat-accepted', qus, 'accepted', QUS.lat, QUS.lng, 5, 47.5, 95, 2,
    'toyota-approved', '[]', null, 'accepted', null);
  const insVc = db.prepare(`INSERT INTO vehicle_change_requests
    (id, driver_id, from_vehicle_type_key, to_vehicle_type_key, status)
    VALUES (?,?,?,?,'pending')`);
  insVc.run('vc-to-toyota', 'microbus-approved', 'microbus', 'toyota');
  insVc.run('vc-from-toyota', 'toyota-approved', 'toyota', 'microbus');
  db.close();
}

async function main() {
  console.log('Buraq toyota retirement test (fresh seed + legacy DB migration)');

  // ---------- fresh DB: toyota never seeded or selectable ----------
  let { child } = await boot();
  try {
    const types = (await j('GET', '/api/v1/vehicle-types')).data.vehicle_types;
    check('fresh: exactly 6 vehicle types, no toyota',
      types.length === 6 && !types.some((t) => t.key === 'toyota'),
      types.map((t) => t.key).join(','));
    const shared = types.filter((t) => t.section === 'shared');
    check('fresh: shared is microbus only, capacity 14, split rule',
      shared.length === 1 && shared[0].key === 'microbus' &&
      shared[0].capacity === 14 && shared[0].fare_rule === 'split_among_passengers');
    const fares = (await j('GET', '/api/v1/fares?distance_km=3')).data.fares;
    check('fresh: fares have no toyota row',
      fares.length === 6 && !fares.some((f) => f.key === 'toyota'));
    const avail = (await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`)).data.availability;
    check('fresh: availability has no toyota entry',
      avail.length === 6 && !avail.some((a) => a.type === 'toyota'));
    const cfg = (await j('GET', '/api/v1/app-config')).data.config;
    check('fresh: shared pricing description is microbus-only',
      cfg.pricing.shared.description.includes('الميكروباص') &&
      !cfg.pricing.shared.description.includes('تويوتا'));
    const reg = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن تويوتا', phone: '01022223333', vehicle_type: 'toyota', tier: 'unverified' });
    check('fresh: toyota registration rejected',
      reg.status === 400 && reg.data.error === 'bad_vehicle_type');
    const rider = await j('POST', '/api/v1/auth/register', { name: 'راكب', phone: '01022224444' });
    const riderH = { Authorization: `Bearer ${rider.data.token}` };
    const trip = await j('POST', '/api/v1/trips', {
      rider_id: rider.data.rider.id, kind: 'shared', vehicle_type_key: 'toyota',
      from_lat: QUS.lat, from_lng: QUS.lng, distance_km: 5,
    }, riderH);
    check('fresh: shared trip on toyota rejected',
      trip.status === 400 && trip.data.error === 'bad_vehicle_type');
    const seat = await j('POST', '/api/v1/shared/request', {
      rider_id: rider.data.rider.id, vehicle_type_key: 'toyota',
      from_lat: QUS.lat, from_lng: QUS.lng, distance_km: 5,
    }, riderH);
    check('fresh: shared seat on toyota rejected',
      seat.status === 400 && seat.data.error === 'bad_vehicle_type');
    const adminDriver = await j('POST', '/api/v1/drivers',
      { name: 'سواق تويوتا', vehicle_type_key: 'toyota' }, adminH);
    check('fresh: admin cannot create a toyota driver',
      adminDriver.status === 400 && adminDriver.data.error === 'bad_vehicle_type');
    const adminType = await j('POST', '/api/v1/admin/vehicle-types',
      { key: 'toyota', name_ar: 'تويوتا', section: 'shared', flag_fall: 20, per_km: 15 }, adminH);
    check('fresh: admin cannot (re)create the toyota type',
      adminType.status === 409 && adminType.data.error === 'vehicle_type_retired');
  } finally {
    // Wait for actual exit (WAL checkpoint) before opening the DB file
    // directly — a fixed sleep raced slow shutdowns and saw an empty DB.
    const exited = new Promise((r) => child.on('exit', r));
    child.kill();
    await Promise.race([exited, sleep(10000)]);
  }

  // ---------- legacy DB: migration retires, records preserved ----------
  insertLegacy();
  let logs;
  ({ child, logs } = await boot());
  try {
    check('legacy boot log reports the retirement',
      /retired vehicle type\(s\) toyota: deactivated 2 fare row\(s\), forced 1 captain\(s\) offline, ended 2 unaccepted trip\(s\)/.test(logs()),
      logs());
    const toyotaRows = readDb("SELECT id, active FROM vehicle_types WHERE key='toyota' ORDER BY id");
    check('legacy: toyota fare rows preserved but deactivated',
      toyotaRows.length === 2 && toyotaRows.every((r) => r.active === 0),
      JSON.stringify(toyotaRows));
    const types = (await j('GET', '/api/v1/vehicle-types')).data.vehicle_types;
    check('legacy: vehicle-types exclude toyota',
      types.length === 6 && !types.some((t) => t.key === 'toyota'));
    const fares = (await j('GET', '/api/v1/fares?distance_km=5')).data.fares;
    check('legacy: fares exclude toyota',
      !fares.some((f) => f.key === 'toyota'));
    const avail = (await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`)).data.availability;
    check('legacy: availability excludes toyota, microbus still counted',
      !avail.some((a) => a.type === 'toyota') &&
      avail.find((a) => a.type === 'microbus').online_count === 1,
      JSON.stringify(avail));
    const vehicles = (await j('GET', '/api/v1/shared/vehicles?distance_km=5')).data.vehicles;
    check('legacy: shared vehicles list microbus only',
      vehicles.length === 1 && vehicles[0].driver.id === 'microbus-approved' &&
      vehicles[0].capacity === 14, JSON.stringify(vehicles));
    const cfg = (await j('GET', '/api/v1/app-config')).data.config;
    check('legacy: stored old shared description replaced microbus-only',
      !cfg.pricing.shared.description.includes('تويوتا') &&
      cfg.pricing.shared.description.includes('الميكروباص'));
    const pub = (await j('GET', '/api/v1/drivers')).data.drivers;
    check('legacy: public drivers exclude toyota captains',
      pub.some((d) => d.id === 'microbus-approved') &&
      !pub.some((d) => d.vehicle_type_key === 'toyota'));
    const pubToyota = (await j('GET', '/api/v1/drivers?vehicle_type_key=toyota&online=1')).data.drivers;
    check('legacy: public toyota query is honestly empty', pubToyota.length === 0);
    const adminDrivers = (await j('GET', '/api/v1/admin/drivers', undefined, adminH)).data.drivers;
    const toyApproved = adminDrivers.find((d) => d.id === 'toyota-approved');
    const toyPending = adminDrivers.find((d) => d.id === 'toyota-pending');
    check('legacy: admin still reads toyota captains, approved one forced offline',
      !!toyApproved && toyApproved.status === 'approved' && toyApproved.online === 0 &&
      !!toyPending && toyPending.status === 'pending');
    const toyH = { Authorization: 'Bearer toyota-token' };
    const me = await j('GET', '/api/v1/drivers/me/status', undefined, toyH);
    check('legacy: toyota captain reads his own preserved account',
      me.status === 200 && me.data.driver.vehicle_type_key === 'toyota' &&
      me.data.status === 'approved');
    const online = await j('POST', '/api/v1/drivers/toyota-approved/online',
      { online: true, lat: QUS.lat, lng: QUS.lng }, toyH);
    check('legacy: toyota captain can never go online',
      online.status === 403 && online.data.error === 'vehicle_type_retired');
    const relogin = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن تويوتا قديم', phone: '01011112222', vehicle_type: 'toyota', tier: 'unverified' });
    check('legacy: existing toyota captain keeps sign-in access',
      relogin.status === 200 && relogin.data.existing === true &&
      relogin.data.driver.id === 'toyota-approved');
    const newReg = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن تويوتا جديد', phone: '01099998888', vehicle_type: 'toyota', tier: 'unverified' });
    check('legacy: NEW toyota registration still rejected',
      newReg.status === 400 && newReg.data.error === 'bad_vehicle_type');
    const putType = await j('PUT', '/api/v1/admin/vehicle-types/vt-toyota-qus',
      { active: true }, adminH);
    check('legacy: admin cannot reactivate the toyota fare row',
      putType.status === 409 && putType.data.error === 'vehicle_type_retired' &&
      readDb("SELECT active FROM vehicle_types WHERE id='vt-toyota-qus'")[0].active === 0);

    const riderH = { Authorization: 'Bearer rider-legacy-token' };
    const done = await j('GET', '/api/v1/trips/trip-toyota-done', undefined, adminH);
    check('legacy: completed toyota trip readable, price + legacy capacity 11 kept',
      done.status === 200 && done.data.trip.status === 'completed' &&
      done.data.trip.total === 95 && done.data.trip.per_passenger === 47.5 &&
      done.data.trip.passenger_count === 2 && done.data.trip.capacity === 11,
      JSON.stringify(done.data.trip));
    const offered = await j('GET', '/api/v1/trips/trip-toyota-offered', undefined, riderH);
    check('legacy: offered toyota trip ended no_driver/vehicle_type_retired',
      offered.data.trip.status === 'no_driver' &&
      offered.data.trip.offer_status === 'vehicle_type_retired' &&
      offered.data.trip.current_offer_driver_id === null);
    const seatReq = await j('GET', '/api/v1/trips/trip-toyota-seat-requested', undefined, riderH);
    check('legacy: requested toyota seat ended no_driver',
      seatReq.data.trip.status === 'no_driver' &&
      seatReq.data.trip.offer_status === 'vehicle_type_retired');
    const seatAcc = await j('GET', '/api/v1/trips/trip-toyota-seat-accepted', undefined, riderH);
    check('legacy: accepted toyota seat preserved, re-split among remaining',
      seatAcc.data.trip.status === 'accepted' &&
      seatAcc.data.trip.passenger_count === 1 &&
      seatAcc.data.trip.per_passenger === 95 &&
      seatAcc.data.trip.capacity === 11, JSON.stringify(seatAcc.data.trip));
    const retry = await j('POST', '/api/v1/trips/trip-toyota-offered/retry-offer', {}, riderH);
    check('legacy: retry-offer never re-dispatches a toyota trip',
      retry.status === 200 && retry.data.trip.status === 'no_driver' &&
      retry.data.offer.offered === false &&
      retry.data.offer.reason === 'vehicle_type_retired');
    const newSeat = await j('POST', '/api/v1/shared/request', {
      rider_id: 'rider-legacy', vehicle_type_key: 'toyota', driver_id: 'toyota-approved',
      from_lat: QUS.lat, from_lng: QUS.lng, distance_km: 5,
    }, riderH);
    check('legacy: new toyota seat rejected even naming the old captain',
      newSeat.status === 400 && newSeat.data.error === 'bad_vehicle_type');
    const busSeat = await j('POST', '/api/v1/shared/request', {
      rider_id: 'rider-legacy', vehicle_type_key: 'microbus', driver_id: 'microbus-approved',
      from_lat: QUS.lat, from_lng: QUS.lng, distance_km: 10,
    }, riderH);
    check('legacy: microbus shared still works (total 175, capacity 14)',
      busSeat.status === 201 && busSeat.data.total === 175 &&
      busSeat.data.trip.capacity === 14, JSON.stringify(busSeat.data));
    await j('POST', `/api/v1/trips/${busSeat.data.trip.id}/cancel`, {}, riderH);

    const busH = { Authorization: 'Bearer microbus-token' };
    const changeTo = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'toyota', tier: 'unverified' }, busH);
    check('legacy: vehicle-change TO toyota rejected',
      changeTo.status === 400 && changeTo.data.error === 'bad_vehicle_type');
    const approveTo = await j('POST', '/api/v1/admin/vehicle-changes/vc-to-toyota/approve',
      {}, adminH);
    check('legacy: admin cannot approve a pending change into toyota',
      approveTo.status === 409 && approveTo.data.error === 'vehicle_type_retired');
    const rejectTo = await j('POST', '/api/v1/admin/vehicle-changes/vc-to-toyota/reject',
      { reason: 'التويوتا اتلغت' }, adminH);
    check('legacy: admin can still reject that request (record preserved)',
      rejectTo.status === 200 && rejectTo.data.vehicle_change.status === 'rejected');
    const approveFrom = await j('POST', '/api/v1/admin/vehicle-changes/vc-from-toyota/approve',
      {}, adminH);
    check('legacy: toyota captain vehicle-change to microbus approved',
      approveFrom.status === 200 &&
      approveFrom.data.driver.vehicle_type_key === 'microbus');
    const onlineNow = await j('POST', '/api/v1/drivers/toyota-approved/online',
      { online: true, lat: QUS.lat, lng: QUS.lng }, toyH);
    check('legacy: after changing to microbus he can go online again',
      onlineNow.status === 200 && onlineNow.data.driver.online === 1);
  } finally {
    child.kill();
    await sleep(300);
  }

  // ---------- re-boot: idempotent, nothing else changes ----------
  ({ child, logs } = await boot());
  try {
    check('re-boot: no further retirement changes logged',
      !/retired vehicle type/.test(logs()), logs());
    const types = (await j('GET', '/api/v1/vehicle-types')).data.vehicle_types;
    check('re-boot: still 6 types, no toyota',
      types.length === 6 && !types.some((t) => t.key === 'toyota'));
    check('re-boot: legacy records all preserved',
      readDb("SELECT id FROM vehicle_types WHERE key='toyota'").length === 2 &&
      readDb("SELECT id FROM drivers WHERE vehicle_type_key='toyota'").length === 1 &&
      readDb("SELECT id FROM trips WHERE vehicle_type_key='toyota'").length === 4);
    const done = await j('GET', '/api/v1/trips/trip-toyota-done', undefined, adminH);
    check('re-boot: completed toyota history still readable',
      done.status === 200 && done.data.trip.total === 95 &&
      done.data.trip.capacity === 11);
  } finally {
    child.kill();
    await sleep(300);
  }

  console.log(`\nResult: ${pass} passed, ${fail} failed.`);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error('TOYOTA-RETIRED TEST CRASH', e); process.exit(1); });
