// End-to-end scripted test for the Buraq pilot backend.
// Starts the server as a child process on a scratch port + scratch DB,
// then drives the full pilot flow over HTTP + WebSocket and prints PASS/FAIL.
// Run:  npm test
// Exit code 0 = all checks passed.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const PORT = 34567;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'), REQUIRE_AUTH: 'false', ALLOW_DEV_OTP: 'true' };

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

async function waitForServer(child) {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return true; } catch { /* not up yet */ }
    await sleep(200);
  }
  console.log(child.stdout);
  return false;
}

async function main() {
  console.log('Buraq backend e2e test');
  const child = spawn('node', ['src/server.js'], { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try {
    check('server starts', await waitForServer(child));

    // Health + regions
    const health = await j('GET', '/health');
    check('GET /health ok', health.status === 200 && health.data.ok === true);
    const regions = await j('GET', '/api/v1/regions?kind=governorate&active=1');
    check('only Qena active at start', regions.data.regions.length === 1 && regions.data.regions[0].name_ar === 'قنا', JSON.stringify(regions.data.regions?.map((r) => r.name_ar)));
    const allRegions = await j('GET', '/api/v1/regions?kind=governorate');
    check('27 governorates seeded', allRegions.data.regions.length === 27, `got ${allRegions.data.regions.length}`);
    const qena = regions.data.regions[0];
    const qenaDetail = await j('GET', `/api/v1/regions/${qena.id}`);
    const qus = qenaDetail.data.markazes.find((m) => m.name_ar === 'قوص');
    check('Qus markaz exists + pilot', !!qus && qus.is_pilot === 1);

    // Admin: activate Sohag, set a fare (admin token from startup log)
    const tokenMatch = logs.match(/admin token.*: ([a-f0-9]{64})/);
    check('admin token printed at startup', !!tokenMatch);
    const adminH = { Authorization: `Bearer ${tokenMatch[1]}` };
    const sohag = allRegions.data.regions.find((r) => r.name_ar === 'سوهاج');
    const activate = await j('PUT', `/api/v1/admin/regions/${sohag.id}`, { is_active: true }, adminH);
    check('admin activates Sohag', activate.status === 200 && activate.data.region.is_active === 1);
    const activeNow = await j('GET', '/api/v1/regions?kind=governorate&active=1');
    check('2 governorates active after admin action', activeNow.data.regions.length === 2);
    const faresBefore = await j('GET', `/api/v1/fares?region_id=${qus.id}&distance_km=5`);
    const tukBefore = faresBefore.data.fares.find((f) => f.key === 'tuk-tuk');
    check('placeholder fare flagged', tukBefore.fare_source === 'placeholder', `fare=${tukBefore.fare}`);
    const vtRow = (await j('GET', `/api/v1/vehicle-types?region_id=${qus.id}`)).data.vehicle_types.find((v) => v.key === 'tuk-tuk');
    const setFare = await j('PUT', `/api/v1/admin/vehicle-types/${vtRow.id}`, { flag_fall: 8, per_km: 12 }, adminH);
    check('admin sets fare (source becomes admin)', setFare.data.vehicle_type.fare_source === 'admin' && setFare.data.vehicle_type.per_km === 12);
    const faresAfter = await j('GET', `/api/v1/fares?region_id=${qus.id}&distance_km=5`);
    check('fare math 8 + 12*5 = 68', faresAfter.data.fares.find((f) => f.key === 'tuk-tuk').fare === 68);

    // Demo drivers (no phone numbers exposed)
    const drivers = await j('GET', `/api/v1/drivers?region_id=${qus.id}&vehicle_type_key=tuk-tuk&online=1`);
    check('demo tuk-tuk drivers listed', drivers.data.drivers.length >= 2);
    check('no driver phone exposed', drivers.data.drivers.every((d) => !('phone' in d) || d.phone === undefined));

    // Registration + OTP stub
    const reg = await j('POST', '/api/v1/auth/register', { name: 'راكب تجريبي', phone: '01000000001' });
    check('register returns stub warning', reg.status === 201 && reg.data.otp_stub === true && reg.data.rider.phone_verified === 0);
    const verify = await j('POST', '/api/v1/auth/otp/verify', { phone: '01000000001', code: '000000' });
    check('dev OTP code verifies (stub only)', verify.status === 200 && verify.data.verified === true);
    const riderId = reg.data.rider.id;
    const riderToken = reg.data.token;

    // Trip lifecycle over HTTP + WebSocket (sequential dispatch)
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=rider&subject_id=${riderId}`);
    await new Promise((res) => ws.on('open', res));
    const events = [];
    ws.on('message', (m) => events.push(JSON.parse(m.toString())));
    const tripRes = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_name: 'موقعك الحالي', from_lat: 25.9157, from_lng: 32.7630,
      to_name: 'المستشفى', to_lat: 25.9200, to_lng: 32.7700, distance_km: 3,
    }, { Authorization: `Bearer ${riderToken}` });
    check('trip created + offered to nearest driver', tripRes.status === 201 && tripRes.data.trip.status === 'offered' && !!tripRes.data.trip.current_offer_driver_id, JSON.stringify(tripRes.data.trip?.status));
    const tripId = tripRes.data.trip.id;
    ws.send(JSON.stringify({ type: 'subscribe', trip_id: tripId }));
    await sleep(200);
    const offeredDriver = tripRes.data.trip.current_offer_driver_id;
    const reject = await j('POST', `/api/v1/trips/${tripId}/offer/respond`, { driver_id: offeredDriver, decision: 'reject' });
    check('reject passes to NEXT driver (sequential)', reject.data.trip.status === 'offered' && reject.data.trip.current_offer_driver_id !== offeredDriver, JSON.stringify(reject.data.trip?.current_offer_driver_id));
    const secondDriver = reject.data.trip.current_offer_driver_id;
    const accept = await j('POST', `/api/v1/trips/${tripId}/offer/respond`, { driver_id: secondDriver, decision: 'accept' });
    check('second driver accepts', accept.data.trip.status === 'accepted' && accept.data.trip.driver_id === secondDriver);
    // WS receives live updates
    await j('POST', `/api/v1/trips/${tripId}/progress`, { status: 'en_route' });
    await sleep(200);
    check('WebSocket got trip.updated en_route', events.some((e) => e.type === 'trip.updated' && e.trip?.status === 'en_route'));
    // Chat over HTTP + WS
    const chat = await j('POST', `/api/v1/trips/${tripId}/messages`, { kind: 'text', body: 'أنا عند الباب' }, { Authorization: `Bearer ${riderToken}` });
    check('chat message stored', chat.status === 201 && chat.data.message.body === 'أنا عند الباب');
    await sleep(200);
    check('WebSocket got chat.message', events.some((e) => e.type === 'chat.message'));
    // Progress to completion
    for (const s of ['arrived', 'boarded', 'completed']) {
      const p = await j('POST', `/api/v1/trips/${tripId}/progress`, { status: s });
      check(`progress -> ${s}`, p.data.trip.status === s);
    }
    const hist = await j('GET', `/api/v1/trips?rider_id=${riderId}`);
    check('trip in rider history', hist.data.trips.some((t) => t.id === tripId && t.status === 'completed'));
    ws.close();

    // Shipping confirmations (no auto-complete)
    const ship = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'shipping', vehicle_type_key: 'tricycle',
      from_name: 'بيتي', from_lat: 25.9157, from_lng: 32.7630, to_name: 'السوق', to_lat: 25.9180, to_lng: 32.7650,
      weight_kg: 40, cargo_description: 'بضاعة',
    });
    check('shipping trip created, fare by agreement (null)', ship.status === 201 && ship.data.trip.fare === null);
    const shipId = ship.data.trip.id;
    const conf = await j('POST', `/api/v1/trips/${shipId}/confirmations`, { kind: 'loaded', answer: 'yes' });
    check('load confirmation logged', conf.status === 201 && conf.data.confirmation.answer === 'yes');
    const shipGet = await j('GET', `/api/v1/trips/${shipId}`);
    check('shipping NOT auto-completed by confirmation', ['offered', 'accepted', 'requested'].includes(shipGet.data.trip.status));

    // Places + favorite star
    const place = await j('POST', '/api/v1/places', { owner_id: riderId, name_ar: 'بيت الحاج', lat: 25.9160, lng: 32.7640 });
    check('place saved', place.status === 201 && place.data.place.name_ar === 'بيت الحاج');
    const fav = await j('POST', `/api/v1/places/${place.data.place.id}/favorite`, { is_favorite: true });
    check('star adds favorite', fav.data.place.is_favorite === 1);
    const unfav = await j('POST', `/api/v1/places/${place.data.place.id}/favorite`, { is_favorite: false });
    check('star again removes favorite', unfav.data.place.is_favorite === 0);

    // Private complaint + feed (likes only)
    const comp = await j('POST', '/api/v1/complaints', { rider_id: riderId, rider_phone: '01000000001', type: 'lost_item', description: 'شنطة ضاعت في توك توك' });
    check('private complaint returns confirmation number', comp.status === 201 && /^BRQ-\d{6}$/.test(comp.data.confirmation_number));
    const compListDenied = await j('GET', '/api/v1/complaints');
    check('complaints list is admin-only', compListDenied.status === 403);
    const compList = await j('GET', '/api/v1/complaints', undefined, adminH);
    check('admin sees complaint', compList.data.complaints.some((c) => c.confirmation_number === comp.data.confirmation_number));
    const feed = await j('GET', '/api/v1/feed/posts');
    check('feed posts seeded', feed.data.posts.length >= 2);
    const like = await j('POST', `/api/v1/feed/posts/${feed.data.posts[0].id}/like`, { liker_id: riderId });
    check('feed like works', like.data.liked === true && like.data.likes_count >= 1);

    // Push token stub + notifications log
    const push = await j('POST', '/api/v1/push/tokens', { subject_id: riderId, token: 'fake-fcm-token' });
    check('push token stored (stub)', push.status === 201);
    const notifs = await j('GET', `/api/v1/notifications?subject_id=${riderId}`);
    check('notification log recorded trip events', notifs.data.notifications.length >= 1);

    console.log(`\nResult: ${pass} passed, ${fail} failed.`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    child.kill();
  }
}

main().catch((e) => { console.error('E2E CRASH', e); process.exit(1); });
