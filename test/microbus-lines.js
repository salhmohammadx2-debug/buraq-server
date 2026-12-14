// Microbus lines (Saleh's redesign): defined route + stops, per-person
// distance fare from the admin table, atomic seat booking (concurrent
// race), when-full auto-depart + «اتحرك» WS message, live progress,
// arrival, reopen, timed/manual departure, ownership + privacy.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const PORT = 34997;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-microbus-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false',
  ADMIN_TOKEN: 'test-admin-token' };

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

let phoneSeq = 20000000;
async function captain(vehicle, approve = true) {
  const phone = `010${phoneSeq++}`;
  const reg = await j('POST', '/api/v1/drivers/register', {
    name: `كابتن ${vehicle}`, phone, vehicle_type: vehicle,
    tier: 'unverified', documents: {} });
  const id = reg.data.driver.id, h = bearer(reg.data.token);
  if (approve) await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
  return { id, h, phone, token: reg.data.token };
}
async function rider() {
  const phone = `011${phoneSeq++}`;
  const reg = await j('POST', '/api/v1/auth/register', {
    name: 'راكب ميكروباص', phone, password: 'rider-pass-123' });
  return { id: reg.data.rider?.id || reg.data.id, h: bearer(reg.data.token),
    phone, token: reg.data.token };
}
// Stops north of Qus: ~2.21km, ~4.98km, ~6.08km from the start.
const STOPS = [
  { name: 'الموقف', lat: 25.9157, lng: 32.7630 },
  { name: 'المستشفى', lat: 25.9357, lng: 32.7630 },
  { name: 'الجامعة', lat: 25.9607, lng: 32.7630 },
  { name: 'آخر الخط', lat: 25.9707, lng: 32.7630 },
];
const lineBody = (extra = {}) => ({ from_name: 'الموقف', to_name: 'آخر الخط',
  stops: STOPS, capacity: 3, departure_rule: 'when_full', ...extra });

async function main() {
  console.log('Buraq microbus lines test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* not up */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const micro = await captain('microbus');
    const micro2 = await captain('microbus');
    const tuk = await captain('tuk-tuk');
    const pending = await captain('microbus', false);
    const r1 = await rider(), r2 = await rider(), r3 = await rider(),
      r4 = await rider();

    // Fare table: defaults exist, admin replaces, invalid refused.
    const fares0 = await j('GET', '/api/v1/microbus/fares', undefined, r1.h);
    check('default fare bands seeded incl. 4-6km=10',
      fares0.data.fare_bands.some((b) => b.min_km === 4 && b.max_km === 6 &&
        b.fare_egp === 10), JSON.stringify(fares0.data));
    const badBands = await j('PUT', '/api/v1/admin/microbus/fares',
      { bands: [{ min_km: 1, max_km: null, fare_egp: 9 }] }, adminH);
    check('non-contiguous fare bands refused', badBands.status === 400);
    const riderBands = await j('PUT', '/api/v1/admin/microbus/fares',
      { bands: [{ min_km: 0, max_km: null, fare_egp: 9 }] }, r1.h);
    check('rider cannot edit fare table', riderBands.status === 403);
    const setBands = await j('PUT', '/api/v1/admin/microbus/fares', { bands: [
      { min_km: 0, max_km: 2, fare_egp: 5 },
      { min_km: 2, max_km: 4, fare_egp: 7 },
      { min_km: 4, max_km: 6, fare_egp: 10 },
      { min_km: 6, max_km: 10, fare_egp: 15 },
      { min_km: 10, max_km: null, fare_egp: 20 }] }, adminH);
    check('admin fare table saved', setBands.status === 200 &&
      setBands.data.fare_bands.length === 5);

    // Only an approved microbus captain defines a line.
    const tukLine = await j('POST', '/api/v1/microbus/lines', lineBody(), tuk.h);
    check('tuk-tuk captain cannot define microbus line',
      tukLine.status === 403 && tukLine.data.error === 'microbus_captain_only');
    const pendingLine = await j('POST', '/api/v1/microbus/lines',
      lineBody(), pending.h);
    check('pending microbus captain cannot define line yet',
      pendingLine.status === 403 &&
      pendingLine.data.error === 'captain_not_approved');
    const badStops = await j('POST', '/api/v1/microbus/lines',
      lineBody({ stops: [STOPS[0]] }), micro.h);
    check('line with <2 stops refused', badStops.status === 400);
    const created = await j('POST', '/api/v1/microbus/lines', lineBody(), micro.h);
    check('captain creates line: boarding, 3 seats left, route km',
      created.status === 201 && created.data.line.run.status === 'boarding' &&
      created.data.line.seats_left === 3 &&
      created.data.line.seats_left_text_ar.includes('فاضل 3') &&
      created.data.line.route_km > 6 && created.data.line.route_km < 6.2 &&
      created.data.line.stops.length === 4 &&
      created.data.line.departure_text_ar.includes('لما يكمل'),
      JSON.stringify(created.data).slice(0, 300));
    const lineId = created.data.line.id;
    check('line payload has no captain phone',
      !JSON.stringify(created.data).includes(micro.phone));

    // Browse near pickup: nearest passing only.
    const near = await j('GET',
      '/api/v1/microbus/lines?lat=25.9160&lng=32.7635&radius_km=3',
      undefined, r1.h);
    check('rider sees line passing near pickup with nearest stop',
      near.data.lines.length === 1 &&
      near.data.lines[0].nearest_stop.name === 'الموقف' &&
      near.data.lines[0].distance_to_route_km < 0.2,
      JSON.stringify(near.data).slice(0, 300));
    const far = await j('GET',
      '/api/v1/microbus/lines?lat=26.5&lng=32.7630&radius_km=3',
      undefined, r1.h);
    check('line far from rider is not shown', far.data.lines.length === 0);

    // Fare per person by distance (admin table).
    const q1 = await j('GET',
      `/api/v1/microbus/lines/${lineId}/quote?pickup_stop_index=0&dropoff_stop_index=1`,
      undefined, r1.h);
    const q2 = await j('GET',
      `/api/v1/microbus/lines/${lineId}/quote?pickup_stop_index=0&dropoff_stop_index=2`,
      undefined, r1.h);
    const q3 = await j('GET',
      `/api/v1/microbus/lines/${lineId}/quote?pickup_stop_index=0&dropoff_stop_index=3`,
      undefined, r1.h);
    check('fare cases: ~2.2km=7, ~5km=10 (Saleh example), ~6.1km=15',
      q1.data.fare_per_person_egp === 7 && q2.data.fare_per_person_egp === 10 &&
      q3.data.fare_per_person_egp === 15,
      JSON.stringify([q1.data, q2.data, q3.data]));

    // Book / duplicate / cancel / rebook.
    const b1 = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 2 }, r1.h);
    check('rider books seat: fare/person 10, pickup point, seats left 2',
      b1.status === 201 && b1.data.booking.fare_per_person_egp === 10 &&
      b1.data.booking.total_fare_egp === 10 &&
      b1.data.booking.pickup_name === 'الموقف' &&
      b1.data.line.seats_left === 2, JSON.stringify(b1.data).slice(0, 300));
    const dup = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 2 }, r1.h);
    check('duplicate booking refused', dup.status === 409 &&
      dup.data.error === 'already_booked');
    const cancel1 = await j('POST',
      `/api/v1/microbus/bookings/${b1.data.booking.id}/cancel`, {}, r1.h);
    check('rider cancels seat before departure, seat returns',
      cancel1.status === 200 && cancel1.data.line.seats_left === 3);
    const b1b = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 2 }, r1.h);
    check('rider rebooks after cancel', b1b.status === 201);
    const otherCancel = await j('POST',
      `/api/v1/microbus/bookings/${b1b.data.booking.id}/cancel`, {}, r2.h);
    check('stranger cannot cancel my booking', otherCancel.status === 403);

    // Route edit blocked while riders booked; other captain blocked.
    const editBlocked = await j('PUT', `/api/v1/microbus/lines/${lineId}`,
      lineBody({ to_name: 'مكان تاني' }), micro.h);
    check('route edit blocked with booked riders',
      editBlocked.status === 409 && editBlocked.data.error === 'line_has_bookings');
    const editStranger = await j('PUT', `/api/v1/microbus/lines/${lineId}`,
      lineBody({ name: 'خطي' }), micro2.h);
    check('other captain cannot edit my line', editStranger.status === 403);

    // Fill the run -> auto-depart + WS «اتحرك» to booked rider.
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=rider` +
      `&subject_id=${r1.id}&token=${r1.token}`);
    const events = [];
    ws.on('message', (m) => { try { events.push(JSON.parse(m.toString())); } catch {} });
    await new Promise((res) => ws.on('open', res));
    await sleep(150);
    const b2 = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 1, dropoff_stop_index: 3 }, r2.h);
    check('second rider books, one seat left',
      b2.status === 201 && b2.data.line.seats_left === 1 && !b2.data.departed);
    const b3 = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 1 }, r3.h);
    check('last seat fills run -> auto-depart',
      b3.status === 201 && b3.data.departed === true &&
      b3.data.line.run.status === 'departed' &&
      b3.data.message_ar.includes('اتحرك'), JSON.stringify(b3.data).slice(0, 300));
    await sleep(400);
    check('booked rider got WS microbus.departed «اتحرك»',
      events.some((e) => e.type === 'microbus.departed' &&
        (e.message_ar || '').includes('اتحرك')),
      JSON.stringify(events.map((e) => e.type)));
    const late = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 1 }, r4.h);
    check('booking after departure refused', late.status === 409);
    const lateCancel = await j('POST',
      `/api/v1/microbus/bookings/${b1b.data.booking.id}/cancel`, {}, r1.h);
    check('cancel after departure refused', lateCancel.status === 409);

    // Live location + progress; stranger captain cannot move my bus.
    const locStranger = await j('POST',
      `/api/v1/microbus/lines/${lineId}/location`,
      { lat: 25.9357, lng: 32.7630 }, micro2.h);
    check('stranger captain cannot send my line location',
      locStranger.status === 403);
    const loc = await j('POST', `/api/v1/microbus/lines/${lineId}/location`,
      { lat: 25.9357, lng: 32.7630 }, micro.h);
    check('captain live location -> progress ~2.2km, next stop الجامعة',
      loc.status === 200 && loc.data.progress_km > 2 &&
      loc.data.progress_km < 2.4 && loc.data.next_stop.name === 'الجامعة',
      JSON.stringify(loc.data).slice(0, 250));
    await sleep(400);
    check('rider got WS microbus.location with progress',
      events.some((e) => e.type === 'microbus.location' &&
        e.progress_km > 2));
    const mine = await j('GET', '/api/v1/microbus/bookings/mine',
      undefined, r1.h);
    check('my booking shows live progress + expected pickup',
      mine.data.bookings.length === 1 &&
      mine.data.bookings[0].run_status === 'departed' &&
      mine.data.bookings[0].live.progress_km > 2);
    ws.close();

    // Captain view: rider names, never rider phones.
    const capMine = await j('GET', '/api/v1/microbus/lines/mine',
      undefined, micro.h);
    check('captain sees booked riders by name, no rider phone',
      capMine.data.lines[0].bookings.length === 3 &&
      !JSON.stringify(capMine.data).includes(r1.phone));

    // Arrive -> bookings completed -> reopen for the next run.
    const arrive = await j('POST', `/api/v1/microbus/lines/${lineId}/arrive`,
      {}, micro.h);
    check('captain arrives: run arrived, full progress',
      arrive.status === 200 && arrive.data.line.run.status === 'arrived' &&
      arrive.data.line.run.progress_pct === 100);
    const mineAfter = await j('GET', '/api/v1/microbus/bookings/mine',
      undefined, r1.h);
    check('bookings completed after arrival',
      mineAfter.data.bookings.length === 0);
    const reopen = await j('POST', `/api/v1/microbus/lines/${lineId}/reopen`,
      {}, micro.h);
    check('reopen starts a fresh boarding run, all seats back',
      reopen.status === 200 && reopen.data.line.run.status === 'boarding' &&
      reopen.data.line.seats_left === 3);

    // Concurrent race: capacity 2, ten riders at once -> exactly 2 win.
    const shrink = await j('PUT', `/api/v1/microbus/lines/${lineId}`,
      lineBody({ capacity: 2 }), micro.h);
    check('capacity edit with no bookings ok',
      shrink.status === 200 && shrink.data.line.capacity === 2);
    const racers = [];
    for (let i = 0; i < 10; i++) racers.push(await rider());
    const results = await Promise.all(racers.map((r) =>
      j('POST', `/api/v1/microbus/lines/${lineId}/book`,
        { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 3 }, r.h)));
    const wins = results.filter((x) => x.status === 201).length;
    const losses = results.filter((x) => x.status === 409).length;
    check('overbook race: exactly 2 of 10 concurrent bookings win',
      wins === 2 && losses === 8, `wins=${wins} losses=${losses}`);
    const afterRace = await j('GET', `/api/v1/microbus/lines/${lineId}`,
      undefined, r1.h);
    check('race run auto-departed when full, seats_left 0',
      afterRace.data.line.run.status === 'departed' &&
      afterRace.data.line.seats_left === 0 &&
      afterRace.data.line.booked_seats === 2);
    await j('POST', `/api/v1/microbus/lines/${lineId}/arrive`, {}, micro.h);
    await j('POST', `/api/v1/microbus/lines/${lineId}/reopen`, {}, micro.h);

    // Manual depart + cancel-run + admin management.
    const manual = await j('POST', `/api/v1/microbus/lines/${lineId}/depart`,
      {}, micro.h);
    check('captain manual depart before full',
      manual.status === 200 && manual.data.line.run.status === 'departed');
    await j('POST', `/api/v1/microbus/lines/${lineId}/arrive`, {}, micro.h);
    await j('POST', `/api/v1/microbus/lines/${lineId}/reopen`, {}, micro.h);
    const bCancel = await j('POST', `/api/v1/microbus/lines/${lineId}/book`,
      { seats: 1, pickup_stop_index: 0, dropoff_stop_index: 3 }, r4.h);
    check('booking fare = per-person fare for the distance',
      bCancel.status === 201 && bCancel.data.booking.total_fare_egp === 15 &&
      !bCancel.data.departed);
    const cancelRun = await j('POST',
      `/api/v1/microbus/lines/${lineId}/cancel-run`, {}, micro.h);
    check('captain cancels boarding run, bookings cancelled',
      cancelRun.status === 200 &&
      cancelRun.data.line.run.status === 'cancelled');
    const r4Mine = await j('GET', '/api/v1/microbus/bookings/mine',
      undefined, r4.h);
    check('cancelled-run booking gone from rider mine',
      r4Mine.data.bookings.length === 0);

    // Admin creates a timed line for a captain; manual depart works.
    const timed = await j('POST', '/api/v1/microbus/lines',
      lineBody({ captain_id: micro2.id, departure_rule: 'either',
        departure_time: '07:30', capacity: 14 }), adminH);
    check('admin creates timed line for captain (14 seats, next departure set)',
      timed.status === 201 && timed.data.line.capacity === 14 &&
      !!timed.data.line.next_departure_at &&
      timed.data.line.created_by === 'admin',
      JSON.stringify(timed.data).slice(0, 250));
    const badTime = await j('POST', '/api/v1/microbus/lines',
      lineBody({ departure_rule: 'time' }), micro.h);
    check('timed rule without a time refused', badTime.status === 400);
    const adminList = await j('GET', '/api/v1/admin/microbus/lines',
      undefined, adminH);
    check('admin lists all lines + fare bands',
      adminList.data.lines.length >= 2 && adminList.data.fare_bands.length === 5);
    const multi = await j('POST',
      `/api/v1/microbus/lines/${timed.data.line.id}/book`,
      { seats: 2, pickup_stop_index: 0, dropoff_stop_index: 3 }, r4.h);
    check('multi-seat booking total = per-person x seats (15x2=30)',
      multi.status === 201 && multi.data.booking.total_fare_egp === 30 &&
      multi.data.line.seats_left === 12);
    const del = await j('DELETE',
      `/api/v1/microbus/lines/${timed.data.line.id}`, undefined, adminH);
    check('admin deactivates a line', del.status === 200 && del.data.ok);
    const browseAfter = await j('GET',
      '/api/v1/microbus/lines?lat=25.9160&lng=32.7635&radius_km=3',
      undefined, r1.h);
    check('deactivated/cancelled lines not browsable',
      browseAfter.data.lines.every((l) => l.id !== timed.data.line.id));
  } finally {
    child.kill('SIGKILL');
    await sleep(300);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
