// Captain/rider sync state machine (Saleh):
// captain «وصلت» -> rider asked «لقد وصل عندك الكابتن، هل ركبت أم لا؟»
// IMMEDIATELY, once. Captain at pickup <=30m for 15s without pressing
// (1.2s here via env) -> same question automatically, arrived-by-
// proximity, admin-visible, no duplicate. Trip does NOT start, no
// directions, no fare meter until rider presses «ركبت — ابدأ المشوار»
// AND captain declares boarded (either order). Captain «انتهت» ->
// rider «نزلت ودفعت» -> completed once, disappears, captain available.
// Cancel by either side instantly cancels on both (WS). Rider silence
// past the timeout alerts admin, never fakes a transition.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const PORT = 34672;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-sync-test-'));
const env = { ...process.env, PORT: String(PORT),
  DB_PATH: join(tmp, 'test.db'), REQUIRE_AUTH: 'true',
  ALLOW_DEV_OTP: 'false', REQUIRE_PASSWORD: 'false',
  ADMIN_TOKEN: 'test-admin-token',
  BURAQ_PROXIMITY_ARRIVED_MS: '1200',
  BURAQ_BOARDED_CONFIRM_TIMEOUT_MS: '1500',
  BURAQ_COMPLETION_CONFIRM_TIMEOUT_MS: '1500' };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${String(extra).slice(0, 300)}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let data; try { data = await r.json(); } catch { data = {}; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const adminH = bearer('test-admin-token');
const FROM = { lat: 25.915666, lng: 32.762969 };
const TO = { lat: 25.925666, lng: 32.762969 };
const north = (p, m) => ({ lat: p.lat + m * 0.000008983, lng: p.lng });

async function main() {
  console.log('Buraq captain/rider sync confirmations test');
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const sockets = [];
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(BASE + '/health')).ok; } catch { /* retry */ }
      if (!up) await sleep(200);
    }
    check('server starts', up, logs.slice(-300));

    const reg = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن', phone: '01077770002', vehicle_type: 'tuk-tuk',
        tier: 'unverified', documents: {} });
    const cap = { id: reg.data.driver.id, token: reg.data.token,
      h: bearer(reg.data.token) };
    await j('POST', `/api/v1/admin/drivers/${cap.id}/approve`, {}, adminH);
    const rr = await j('POST', '/api/v1/auth/register',
      { name: 'راكب', phone: '01177770002' });
    const rider = { id: rr.data.rider.id, token: rr.data.token,
      h: bearer(rr.data.token) };
    const regions = await j('GET', '/api/v1/regions');
    const qus = regions.data.regions.find((r) => r.is_pilot && r.kind === 'markaz');
    const setLoc = (p, accuracy = 8) => j('POST',
      `/api/v1/drivers/${cap.id}/online`,
      { online: true, lat: p.lat, lng: p.lng, accuracy }, cap.h);
    await setLoc(FROM);

    async function newTrip() {
      const c = await j('POST', '/api/v1/trips', {
        rider_id: rider.id, region_id: qus.id, kind: 'ride',
        vehicle_type_key: 'tuk-tuk', from_name: 'السوق',
        from_lat: FROM.lat, from_lng: FROM.lng, to_name: 'المحطة',
        to_lat: TO.lat, to_lng: TO.lng, distance_km: 1.11,
        use_free_trip: false }, rider.h);
      const id = c.data.trip.id;
      await j('POST', `/api/v1/trips/${id}/offer/respond`,
        { driver_id: cap.id, decision: 'accept' }, cap.h);
      await j('POST', `/api/v1/trips/${id}/progress`,
        { status: 'en_route' }, cap.h);
      return id;
    }
    const progress = (id, status, gps) => j('POST',
      `/api/v1/trips/${id}/progress`, { status, ...(gps || {}) }, cap.h);
    const confirm = (id, kind, answer, h = rider.h) => j('POST',
      `/api/v1/trips/${id}/confirmations`, { kind, answer }, h);
    const getTrip = async (id) =>
      (await j('GET', `/api/v1/trips/${id}`, undefined, rider.h)).data.trip;
    function watch(role, subjectId, token, tripId) {
      const ws = new WebSocket(
        `ws://127.0.0.1:${PORT}/ws?role=${role}&subject_id=${subjectId}&token=${token}`);
      const events = [];
      ws.on('message', (m) => { try { events.push(JSON.parse(m)); } catch {} });
      sockets.push(ws);
      return new Promise((resolve) => {
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'subscribe', trip_id: tripId }));
          setTimeout(() => resolve(events), 150);
        });
        ws.on('error', () => resolve(events));
      });
    }
    const questions = (evs) =>
      evs.filter((e) => e.type === 'trip.boarded_question');

    // ---- 1) captain press: question immediately, once; full flow ----
    let id = await newTrip();
    const riderEv = await watch('rider', rider.id, rider.token, id);
    const capEv = await watch('driver', cap.id, cap.token, id);
    let r = await confirm(id, 'boarded', 'yes');
    check('rider confirm before arrival too early', r.status === 409 &&
      r.data.error === 'confirmation_too_early');
    r = await progress(id, 'arrived', { ...north(FROM, 10), accuracy: 5 });
    check('captain «وصلت» asks rider immediately (exact question)',
      r.status === 200 && r.data.trip.status === 'arrived' &&
      r.data.trip.sync_state === 'awaiting_rider_boarded' &&
      r.data.trip.arrived_via === 'captain' &&
      r.data.trip.boarded_question ===
        'لقد وصل عندك الكابتن، هل ركبت أم لا؟' &&
      r.data.trip.directions_unlocked === false &&
      r.data.trip.trip_started_at === null, JSON.stringify(r.data.trip));
    await sleep(250);
    check('rider WS got boarded question exactly once',
      questions(riderEv).length === 1 &&
      questions(riderEv)[0].question ===
        'لقد وصل عندك الكابتن، هل ركبت أم لا؟');
    r = await progress(id, 'arrived', { ...FROM, accuracy: 5 });
    await sleep(200);
    check('repeat «وصلت» idempotent, no duplicate question',
      r.status === 200 && r.data.idempotent === true &&
      questions(riderEv).length === 1);
    r = await progress(id, 'boarded', { ...north(FROM, 8), accuracy: 5 });
    await sleep(200);
    check('captain «ركب» declaration: still not started, no re-ask',
      r.status === 200 && r.data.trip.sync_state === 'awaiting_rider_boarded' &&
      r.data.trip.directions_unlocked === false &&
      r.data.trip.fare_meter_started === false &&
      questions(riderEv).length === 1);
    r = await progress(id, 'completed', { ...TO, accuracy: 5 });
    check('ended before rider press rejected', r.status === 409 &&
      r.data.error === 'awaiting_rider_boarded');
    r = await confirm(id, 'boarded', 'yes', cap.h);
    check('captain cannot confirm own declaration', r.status === 409 &&
      r.data.error === 'rider_confirmation_required');
    r = await confirm(id, 'boarded', 'no');
    check('rider «لسه ما ركبتش» back to arrived, question closed',
      r.status === 201 && r.data.trip.status === 'arrived' &&
      r.data.trip.sync_state === '');
    r = await progress(id, 'boarded', { ...north(FROM, 8), accuracy: 5 });
    await sleep(200);
    check('captain «ركب» again asks again (new episode)',
      r.data.trip.sync_state === 'awaiting_rider_boarded' &&
      questions(riderEv).length === 2);
    r = await confirm(id, 'boarded', 'yes');
    check('rider «ركبت — ابدأ المشوار» starts + unlocks directions',
      r.status === 201 && r.data.trip.sync_state === 'in_progress' &&
      r.data.trip.directions_unlocked === true &&
      r.data.trip.fare_meter_started === true &&
      !!r.data.trip.trip_started_at);
    r = await progress(id, 'completed', { ...north(TO, 90), accuracy: 5 });
    check('«انتهت» 90m from destination rejected', r.status === 409 &&
      r.data.error === 'too_far_from_target');
    r = await progress(id, 'completed', { ...north(TO, 15), accuracy: 5 });
    check('captain «انتهت» awaits rider, not completed/settled',
      r.status === 200 && r.data.trip.status === 'boarded' &&
      r.data.trip.sync_state === 'awaiting_rider_completion');
    r = await confirm(id, 'completed', 'no');
    check('rider «لسه ما نزلتش» trip continues',
      r.status === 201 && r.data.trip.sync_state === 'in_progress');
    await progress(id, 'completed', { ...TO, accuracy: 5 });
    r = await confirm(id, 'completed', 'yes');
    check('rider «نزلت ودفعت» completes once, offer pointer cleared',
      r.status === 201 && r.data.trip.status === 'completed' &&
      r.data.trip.current_offer_driver_id === null);
    check('both sides saw trip.updated over WS',
      riderEv.some((e) => e.type === 'trip.updated') &&
      capEv.some((e) => e.type === 'trip.updated'));

    // ---- 2) proximity auto-arrival + rider-first press ----
    await setLoc(north(FROM, 400));
    id = await newTrip();
    const riderEv2 = await watch('rider', rider.id, rider.token, id);
    await setLoc(north(FROM, 12));           // inside gate, timer starts
    await sleep(500);
    await setLoc(north(FROM, 300));          // leaves: timer resets
    await sleep(1600);
    let trip = await getTrip(id);
    check('proximity timer resets when captain leaves radius',
      trip.status === 'en_route' && !trip.arrived_via, trip.status);
    await setLoc(north(FROM, 12));
    await sleep(700);
    await setLoc(north(FROM, 10));           // still inside past 1.2s
    await sleep(900);
    trip = await getTrip(id);
    check('15s-at-pickup proximity auto-arrives, admin-visible mark',
      trip.status === 'arrived' && trip.arrived_via === 'proximity' &&
      trip.sync_state === 'awaiting_rider_boarded' &&
      trip.boarded_question === 'لقد وصل عندك الكابتن، هل ركبت أم لا؟',
      JSON.stringify(trip));
    await sleep(200);
    check('proximity question sent exactly once',
      questions(riderEv2).length === 1 &&
      questions(riderEv2)[0].arrived_via === 'proximity');
    r = await progress(id, 'arrived', { ...FROM, accuracy: 5 });
    await sleep(200);
    check('captain press after proximity: no duplicate question',
      r.data.idempotent === true && questions(riderEv2).length === 1);
    r = await confirm(id, 'boarded', 'yes');
    check('rider presses first: recorded, trip NOT started yet',
      r.status === 201 && r.data.trip.sync_state === 'rider_boarded' &&
      r.data.trip.status === 'arrived' &&
      r.data.trip.directions_unlocked === false &&
      r.data.trip.trip_started_at === null);
    r = await progress(id, 'boarded', { ...north(FROM, 9), accuracy: 5 });
    check('captain declaration after rider press starts trip',
      r.status === 200 && r.data.trip.sync_state === 'in_progress' &&
      r.data.trip.directions_unlocked === true &&
      !!r.data.trip.trip_started_at);
    await progress(id, 'completed', { ...TO, accuracy: 5 });
    await confirm(id, 'completed', 'yes');

    // ---- 3) cancel by rider during awaiting: both cancelled ----
    await setLoc(FROM);
    id = await newTrip();
    const capEv3 = await watch('driver', cap.id, cap.token, id);
    await progress(id, 'arrived', { ...FROM, accuracy: 5 });
    r = await j('POST', `/api/v1/trips/${id}/cancel`, {}, rider.h);
    await sleep(250);
    trip = await getTrip(id);
    check('rider cancel instantly terminal + captain WS cancelled',
      r.status === 200 && trip.status === 'cancelled' &&
      trip.cancelled_by === 'rider' &&
      capEv3.some((e) => e.type === 'trip.cancelled'));
    r = await j('POST', `/api/v1/trips/${id}/cancel`, {}, rider.h);
    check('repeat cancel idempotent', r.status === 200 &&
      r.data.idempotent === true);

    // ---- 4) cancel by captain mid-trip: terminal, no re-dispatch ----
    id = await newTrip();
    const riderEv4 = await watch('rider', rider.id, rider.token, id);
    await progress(id, 'arrived', { ...FROM, accuracy: 5 });
    await confirm(id, 'boarded', 'yes');
    await progress(id, 'boarded', { ...FROM, accuracy: 5 });
    r = await j('POST', `/api/v1/trips/${id}/captain-cancel`,
      { reason: 'ظرف طارئ' }, cap.h);
    await sleep(250);
    trip = await getTrip(id);
    check('captain cancel mid-trip terminal both sides, no re-offer',
      r.status === 200 && trip.status === 'cancelled' &&
      trip.cancelled_by === 'driver' &&
      trip.current_offer_driver_id === null &&
      riderEv4.some((e) => e.type === 'trip.cancelled'));

    // ---- 5) rider silence: admin alerted, no fake transition ----
    id = await newTrip();
    await progress(id, 'arrived', { ...FROM, accuracy: 5 });
    await sleep(2200);
    trip = await getTrip(id);
    const live = await j('GET', '/api/v1/admin/live', undefined, adminH);
    const liveTrip = (live.data.trips || live.data.active_trips || [])
      .find((t) => t.id === id);
    check('boarded-confirm timeout: still awaiting, admin-visible',
      trip.status === 'arrived' &&
      trip.sync_state === 'awaiting_rider_boarded' &&
      trip.confirmation_timed_out === true &&
      trip.trip_started_at === null &&
      (!liveTrip || liveTrip.confirmation_timed_out === true),
      JSON.stringify(trip));
    r = await confirm(id, 'boarded', 'yes', adminH);
    check('admin fallback confirmation works after timeout',
      r.status === 201 && r.data.trip.sync_state === 'rider_boarded');
    await j('POST', `/api/v1/trips/${id}/cancel`, {}, rider.h);
  } finally {
    sockets.forEach((ws) => { try { ws.close(); } catch {} });
    child.kill('SIGTERM');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
