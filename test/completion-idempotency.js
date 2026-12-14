// Completion/payment idempotency + arrival-distance gate (Saleh):
// during the rider's end-of-trip confirmation window a captain hammering
// «انتهت» / collect-fare must settle exactly once — repeats return the
// same result (200 idempotent), never double earnings / trips_count /
// coupon burn / free-trip consumption / penalty credit. «وصلت/ركب/انتهت»
// are server-gated to 30 m raw / 25 m accuracy-aware effective distance
// whenever GPS is supplied. A finished trip is never re-offered or
// re-shown: its offer pointer is cleared and the captain is immediately
// dispatch-eligible for a NEW trip.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const PORT = 34671;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-idem-test-'));
const dbPath = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH: dbPath,
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false',
  ADMIN_TOKEN: 'test-admin-token', METRO_PRICE_CHECK: 'off' };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${String(extra).slice(0, 300)}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data; try { data = await r.json(); } catch { data = {}; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const adminH = bearer('test-admin-token');
// Qus pickup / destination ~1.11 km north; 1 m lat ~= 0.000008983 deg.
const FROM = { lat: 25.915666, lng: 32.762969 };
const TO = { lat: 25.925666, lng: 32.762969 };
const north = (p, m) => ({ lat: p.lat + m * 0.000008983, lng: p.lng });

async function main() {
  console.log('Buraq completion idempotency + arrival gate test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* retry */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const reg = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن', phone: '01077770001', vehicle_type: 'tuk-tuk',
        tier: 'unverified', documents: {} });
    const cap = { id: reg.data.driver.id, h: bearer(reg.data.token) };
    await j('POST', `/api/v1/admin/drivers/${cap.id}/approve`, {}, adminH);
    const rr = await j('POST', '/api/v1/auth/register',
      { name: 'راكب', phone: '01177770001' });
    const rider = { id: rr.data.rider.id, h: bearer(rr.data.token) };
    const regions = await j('GET', '/api/v1/regions');
    const qus = regions.data.regions.find((r) => r.is_pilot && r.kind === 'markaz');
    // Captain online, fresh GPS at the destination.
    await j('POST', `/api/v1/drivers/${cap.id}/online`,
      { online: true, lat: TO.lat, lng: TO.lng }, cap.h);

    const db = new DatabaseSync(dbPath);
    const seedTrip = (status, extra = {}) => {
      const id = randomUUID();
      db.prepare(`INSERT INTO trips (id, kind, rider_id, region_id,
        vehicle_type_key, status, from_name, from_lat, from_lng, to_name,
        to_lat, to_lng, distance_km, fare, driver_id,
        current_offer_driver_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, 'ride', rider.id, qus.id, 'tuk-tuk', status, 'السوق',
          FROM.lat, FROM.lng, 'المحطة', TO.lat, TO.lng, 1.11,
          extra.fare ?? 100, cap.id, cap.id);
      return id;
    };
    const progress = (id, status, gps) => j('POST',
      `/api/v1/trips/${id}/progress`, { status, ...(gps || {}) }, cap.h);

    // ---- arrival gate: far / weak / boundary ----
    const gateTrip = seedTrip('en_route');
    let r = await progress(gateTrip, 'arrived',
      { ...north(FROM, 500), accuracy: 5 });
    check('arrived from 500m rejected too_far (Arabic)',
      r.status === 409 && r.data.error === 'too_far_from_target' &&
      /لسه ما وصلتش/.test(r.data.message || ''), JSON.stringify(r.data));
    r = await progress(gateTrip, 'arrived',
      { ...north(FROM, 65), accuracy: 5 });
    check('arrived from 65m rejected (not the old radius)',
      r.status === 409 && r.data.error === 'too_far_from_target');
    r = await progress(gateTrip, 'arrived',
      { ...north(FROM, 100), accuracy: 90 });
    check('arrived 100m with 90m accuracy rejected weak GPS',
      r.status === 409 && r.data.error === 'gps_too_weak' &&
      /GPS ضعيفة/.test(r.data.message || ''), JSON.stringify(r.data));
    r = await progress(gateTrip, 'arrived',
      { ...north(FROM, 30), accuracy: 0 });
    check('arrived 30m raw / 30m effective rejected (>25 effective)',
      r.status === 409 && r.data.error === 'too_far_from_target');
    r = await progress(gateTrip, 'arrived',
      { ...north(FROM, 30), accuracy: 5 });
    check('arrived 30m raw / 25m effective accepted (boundary)',
      r.status === 200 && r.data.trip.status === 'arrived',
      JSON.stringify(r.data));
    r = await progress(gateTrip, 'boarded',
      { ...north(FROM, 80), accuracy: 5 });
    check('boarded from 80m rejected', r.status === 409 &&
      r.data.error === 'too_far_from_target');
    r = await progress(gateTrip, 'boarded',
      { ...north(FROM, 12), accuracy: 8 });
    check('boarded at 12m accepted as declaration, awaiting rider',
      r.status === 200 && r.data.trip.status === 'boarded' &&
      r.data.trip.sync_state === 'awaiting_rider_boarded' &&
      r.data.trip.directions_unlocked === false &&
      r.data.trip.fare_meter_started === false &&
      r.data.trip.trip_started_at === null);
    r = await progress(gateTrip, 'completed', { ...TO, accuracy: 5 });
    check('ended before rider «ركبت» rejected (trip not started)',
      r.status === 409 && r.data.error === 'awaiting_rider_boarded');
    r = await j('POST', `/api/v1/trips/${gateTrip}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, rider.h);
    check('rider «ركبت» starts trip, directions unlock',
      r.status === 201 && r.data.trip.sync_state === 'in_progress' &&
      r.data.trip.directions_unlocked === true &&
      r.data.trip.fare_meter_started === true &&
      !!r.data.trip.trip_started_at, JSON.stringify(r.data));
    r = await progress(gateTrip, 'completed',
      { ...north(TO, 200), accuracy: 5 });
    check('completed 200m from destination rejected',
      r.status === 409 && r.data.error === 'too_far_from_target');
    // Repeat of current step is idempotent even with far GPS (no re-gate).
    r = await progress(gateTrip, 'boarded',
      { ...north(FROM, 500), accuracy: 5 });
    check('repeat boarded returns same result idempotent',
      r.status === 200 && r.data.idempotent === true &&
      r.data.trip.status === 'boarded' &&
      r.data.trip.sync_state === 'in_progress');
    db.prepare("UPDATE trips SET status='cancelled' WHERE id=?").run(gateTrip);

    // ---- hammer ended + collect + rider confirm: settle once ----
    const tripId = seedTrip('boarded');
    db.prepare("UPDATE trips SET sync_state='in_progress', trip_started_at=? WHERE id=?")
      .run(new Date().toISOString(), tripId);
    const couponId = randomUUID();
    db.prepare(`INSERT INTO coupons (id, code, discount_type, discount_value)
      VALUES (?,?,?,?)`).run(couponId, 'IDEM20', 'percent', 20);
    db.prepare(`UPDATE trips SET coupon_id=?, coupon_code='IDEM20',
      coupon_status='reserved', discount_egp=20, payable_egp=80,
      penalty_egp=25 WHERE id=?`).run(couponId, tripId);
    db.prepare(`INSERT INTO coupon_redemptions (id, coupon_id, code,
      rider_id, trip_id, status, discount_type, discount_value, fare_egp,
      discount_egp, payable_egp) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), couponId, 'IDEM20', rider.id, tripId, 'reserved',
        'percent', 20, 100, 20, 80);
    db.prepare(`INSERT INTO rider_penalties (id, rider_id, source_trip_id,
      attached_trip_id, fare_egp, amount_egp, status, kind)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), rider.id, randomUUID(), tripId, 100, 25,
        'attached', 'scheduled_cancel');
    db.close();

    const complete = () => progress(tripId, 'completed',
      { ...TO, accuracy: 8 });
    const collect = () => j('POST',
      `/api/v1/trips/${tripId}/penalty-collected`, {}, cap.h);
    const riderConfirm = () => j('POST',
      `/api/v1/trips/${tripId}/confirmations`,
      { kind: 'completed', answer: 'yes' }, rider.h);
    // 300 concurrent captain «انتهت»/collect during the rider window:
    // ended flips once to awaiting, collect is refused pre-confirmation,
    // nothing settles yet.
    const conc = await Promise.all(Array.from({ length: 300 },
      (_, i) => (i % 2 ? collect() : complete())));
    const concCompletes = conc.filter((x) => x.data.trip && 'free_trips' in x.data && !x.data.confirmation);
    const concCollects = conc.filter((x) => x.data.error === 'trip_not_completed');
    check('300 concurrent ended/collect: ended once awaiting, collect refused',
      concCompletes.length === 150 &&
      concCompletes.filter((x) => x.data.idempotent === false).length === 1 &&
      concCompletes.every((x) => x.data.trip.status === 'boarded' &&
        x.data.trip.sync_state === 'awaiting_rider_completion') &&
      concCollects.length === 150,
      JSON.stringify(conc.find((x) => x.status >= 500)));
    // Rider confirms once; then 300 sequential ended/collect/confirm
    // repeats all return the same settled result.
    r = await riderConfirm();
    check('rider «نزلت ودفعت» finalizes exactly once',
      r.status === 201 && r.data.trip.status === 'completed' &&
      r.data.trip.current_offer_driver_id === null, JSON.stringify(r.data));
    const seq = [];
    for (let i = 0; i < 300; i++) {
      seq.push(i % 3 === 0 ? await complete()
        : i % 3 === 1 ? await collect() : await riderConfirm());
    }
    const seqCompletes = seq.filter((x) => x.data.trip && 'free_trips' in x.data && !x.data.confirmation);
    const seqCollects = seq.filter((x) => 'collected_egp' in x.data);
    const seqConfirms = seq.filter((x) => x.data.confirmation);
    check('600+ hammer calls: repeats idempotent, same result',
      seq.every((x) => x.status === 200) &&
      seqCompletes.length === 100 &&
      seqCompletes.every((x) => x.data.idempotent === true &&
        x.data.trip.status === 'completed') &&
      seqConfirms.length === 100 &&
      seqConfirms.every((x) => x.data.trip.status === 'completed'),
      JSON.stringify(seq.find((x) => x.status !== 200)));
    check('collect repeats: same collected_egp=25 + balance every time',
      seqCollects.length === 100 &&
      seqCollects.every((x) => x.data.collected_egp === 25 &&
        x.data.subscription_credit_balance_egp === 25) &&
      seqCollects.filter((x) => x.data.idempotent === false).length === 1);
    // Concurrent rider-confirm hammer after settlement stays idempotent.
    const confConc = await Promise.all(Array.from({ length: 100 },
      () => riderConfirm()));
    check('100 concurrent rider-confirm repeats idempotent',
      confConc.every((x) => x.status === 200 &&
        x.data.trip.status === 'completed'));

    const db2 = new DatabaseSync(dbPath);
    const drv = db2.prepare(
      'SELECT trips_count, subscription_credit_egp, online FROM drivers WHERE id=?')
      .get(cap.id);
    check('trips_count +1 once, penalty credit 25 once, still online',
      drv.trips_count === 1 && drv.subscription_credit_egp === 25 &&
      drv.online === 1, JSON.stringify(drv));
    const red = db2.prepare(
      'SELECT status, discount_egp, payable_egp FROM coupon_redemptions WHERE trip_id=?')
      .get(tripId);
    check('coupon redeemed once (80 payable)',
      red.status === 'redeemed' && red.payable_egp === 80);
    const pen = db2.prepare(
      'SELECT status, subscription_credit_egp FROM rider_penalties WHERE attached_trip_id=?')
      .get(tripId);
    check('penalty collected once', pen.status === 'collected' &&
      pen.subscription_credit_egp === 25);
    db2.close();
    const earn = await j('GET', '/api/v1/drivers/me/earnings', undefined, cap.h);
    check('earnings single entry: 1 trip / 80 EGP',
      earn.data.earnings.total.trips === 1 &&
      earn.data.earnings.total.total_egp === 80,
      JSON.stringify(earn.data.earnings));
    const ledger = await j('GET', '/api/v1/drivers/me/ledger', undefined, cap.h);
    const cur = ledger.data.ledger.months[0];
    check('ledger single trip entry + single penalty entry',
      cur.trip_count === 1 && cur.fare_total_egp === 80 &&
      cur.penalty_count === 1 && cur.penalties_collected_egp === 25 &&
      cur.entries.length === 2, JSON.stringify(cur).slice(0, 250));

    // Stranger cannot replay completion; rider neither.
    const stranger = await j('POST', '/api/v1/drivers/register',
      { name: 'غريب', phone: '01077770009', vehicle_type: 'tuk-tuk',
        tier: 'unverified', documents: {} });
    r = await j('POST', `/api/v1/trips/${tripId}/progress`,
      { status: 'completed' }, bearer(stranger.data.token));
    check('stranger repeat complete 403', r.status === 403);
    r = await j('POST', `/api/v1/trips/${tripId}/progress`,
      { status: 'completed' }, rider.h);
    check('rider repeat complete 403', r.status === 403);

    // ---- finished trip never re-offered; NEW trip offered at once ----
    const offered = await j('GET', '/api/v1/trips?status=offered',
      undefined, cap.h);
    check('finished trip not in offered list',
      !(offered.data.trips || []).some((t) => t.id === tripId));
    const fresh = await j('POST', '/api/v1/trips', {
      rider_id: rider.id, region_id: qus.id, kind: 'ride',
      vehicle_type_key: 'tuk-tuk', from_name: 'المحطة',
      from_lat: TO.lat, from_lng: TO.lng, to_name: 'السوق',
      to_lat: FROM.lat, to_lng: FROM.lng, distance_km: 1.11,
      use_free_trip: false }, rider.h);
    check('captain immediately offered the NEW trip after completion',
      fresh.status === 201 && fresh.data.trip.status === 'offered' &&
      fresh.data.trip.current_offer_driver_id === cap.id &&
      fresh.data.trip.id !== tripId, JSON.stringify(fresh.data.trip));
    // Replaying the old completion must not disturb the new offer.
    r = await complete();
    check('old completion replay idempotent, new offer untouched',
      r.status === 200 && r.data.idempotent === true);
    const freshNow = await j('GET', `/api/v1/trips/${fresh.data.trip.id}`,
      undefined, cap.h);
    check('new trip still offered to captain',
      freshNow.data.trip.status === 'offered' &&
      freshNow.data.trip.current_offer_driver_id === cap.id);
    await j('POST', `/api/v1/trips/${fresh.data.trip.id}/cancel`, {}, rider.h);

    // ---- free trip consumed exactly once under hammer ----
    const db3 = new DatabaseSync(dbPath);
    const period = new Date().toISOString();
    db3.prepare(`UPDATE riders SET free_trips_used=0, free_trips_total=3,
      free_trip_period_started_at=? WHERE id=?`).run(period, rider.id);
    const freeId = randomUUID();
    db3.prepare(`INSERT INTO trips (id, kind, rider_id, region_id,
      vehicle_type_key, status, from_name, from_lat, from_lng, to_name,
      to_lat, to_lng, distance_km, fare, original_fare_egp, discount_egp,
      payable_egp, free_trip, free_trip_status,
      free_trip_period_started_at, driver_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(freeId, 'ride', rider.id, qus.id, 'tuk-tuk', 'boarded', 'السوق',
        FROM.lat, FROM.lng, 'المحطة', TO.lat, TO.lng, 1.11, 0, 60, 60, 0,
        1, 'reserved', period, cap.id);
    db3.prepare("UPDATE trips SET sync_state='in_progress', trip_started_at=? WHERE id=?")
      .run(new Date().toISOString(), freeId);
    db3.close();
    const freeEnded = await Promise.all(Array.from({ length: 50 },
      () => progress(freeId, 'completed', { ...TO, accuracy: 8 })));
    const freeConc = await Promise.all(Array.from({ length: 50 },
      () => j('POST', `/api/v1/trips/${freeId}/confirmations`,
        { kind: 'completed', answer: 'yes' }, rider.h)));
    const db4 = new DatabaseSync(dbPath);
    const riderRow = db4.prepare(
      'SELECT free_trips_used FROM riders WHERE id=?').get(rider.id);
    const freeTrip = db4.prepare(
      'SELECT status, free_trip_status FROM trips WHERE id=?').get(freeId);
    const drv2 = db4.prepare(
      'SELECT trips_count FROM drivers WHERE id=?').get(cap.id);
    db4.close();
    check('free trip: 50 ended + 50 confirms, consumed once, used=1',
      freeEnded.every((x) => x.status === 200) &&
      freeConc.every((x) => x.status === 200 || x.status === 201) &&
      freeConc.filter((x) => x.data.idempotent === false).length === 1 &&
      freeTrip.status === 'completed' &&
      freeTrip.free_trip_status === 'consumed' &&
      riderRow.free_trips_used === 1 && drv2.trips_count === 2,
      JSON.stringify({ riderRow, freeTrip, drv2 }));
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
