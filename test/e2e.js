// End-to-end scripted test for the Buraq backend (real drivers only).
// Starts the server as a child process on a scratch port + scratch DB,
// then drives the full flow over HTTP + WebSocket and prints PASS/FAIL.
// Run:  npm test
// Exit code 0 = all checks passed.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const PORT = 34567;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH, REQUIRE_AUTH: 'false', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false',
  OFFER_TIMEOUT_MS: '1200', OFFER_SWEEP_MS: '200' };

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

    // Fresh seed: NO drivers, NO feed posts (real data only)
    const freshDrivers = await j('GET', '/api/v1/drivers');
    check('fresh seed has zero drivers', freshDrivers.data.drivers.length === 0);
    const freshFeed = await j('GET', '/api/v1/feed/posts');
    check('fresh seed has zero feed posts', freshFeed.data.posts.length === 0);
    const freshAvail = await j('GET', `/api/v1/availability?region_id=${qus.id}&lat=25.9157&lng=32.7630`);
    check('availability lists all 6 types at zero (toyota excluded)', freshAvail.data.availability.length === 6 &&
      !freshAvail.data.availability.some((a) => a.type === 'toyota') &&
      freshAvail.data.availability.every((a) => a.online_count === 0 && a.nearest_eta_min === null),
      JSON.stringify(freshAvail.data.availability));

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

    // Registration + OTP stub (rider)
    const reg = await j('POST', '/api/v1/auth/register', { name: 'راكب حقيقي', phone: '01000000001' });
    check('register returns stub warning', reg.status === 201 && reg.data.otp_stub === true && reg.data.rider.phone_verified === 0);
    const verify = await j('POST', '/api/v1/auth/otp/verify', { phone: '01000000001', code: '000000' });
    check('dev OTP code verifies (stub only)', verify.status === 200 && verify.data.verified === true);
    const riderId = reg.data.rider.id;
    const riderToken = reg.data.token;
    const riderH = { Authorization: `Bearer ${riderToken}` };

    // No online driver -> honest no_driver (never an infinite wait)
    const noDriverTrip = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'ride', vehicle_type_key: 'private-car',
      from_name: 'موقعك الحالي', from_lat: 25.9157, from_lng: 32.7630, to_name: 'المستشفى', to_lat: 25.92, to_lng: 32.77,
    }, riderH);
    check('trip with no online driver is no_driver', noDriverTrip.status === 201 &&
      noDriverTrip.data.trip.status === 'no_driver' && noDriverTrip.data.offer.reason === 'none_available',
      JSON.stringify(noDriverTrip.data.trip?.status));
    const retryNone = await j('POST', `/api/v1/trips/${noDriverTrip.data.trip.id}/retry-offer`, {});
    check('retry with still no driver stays no_driver', retryNone.data.trip.status === 'no_driver');

    // Captain registration (real drivers)
    const cap1 = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن أول', phone: '+20 100 123 4567', vehicle_type: 'tuk-tuk', tier: 'verified',
      documents: { license: 'license.jpg', vehicle_papers: 'papers.jpg' }, plate: 'ق ن أ 1111',
    });
    check('captain registers PENDING approval (201, badge NOT self-granted)', cap1.status === 201 &&
      cap1.data.driver.verified === 0 && cap1.data.driver.tier === 'verified' &&
      cap1.data.driver.status === 'pending' && !!cap1.data.token, JSON.stringify(cap1.data));
    const cap1Id = cap1.data.driver.id, cap1H = { Authorization: `Bearer ${cap1.data.token}` };
    const dup = await j('POST', '/drivers/register', {
      name: 'كابتن أول', phone: '01001234567', vehicle_type: 'tuk-tuk', tier: 'unverified',
    });
    check('duplicate phone+vehicle is re-login, same driver', dup.status === 200 &&
      dup.data.existing === true && dup.data.driver.id === cap1Id && dup.data.driver.tier === 'verified');
    const badPhone = await j('POST', '/api/v1/drivers/register', { name: 'x', phone: '12345', vehicle_type: 'tuk-tuk' });
    check('invalid Egyptian phone rejected', badPhone.status === 400 && badPhone.data.error === 'invalid_phone');
    const badVehicle = await j('POST', '/api/v1/drivers/register', { name: 'x', phone: '01099998888', vehicle_type: 'spaceship' });
    check('unknown vehicle type rejected', badVehicle.status === 400 && badVehicle.data.error === 'bad_vehicle_type');
    const cap2 = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن ثانٍ', phone: '01112345678', vehicle_type: 'tuk-tuk', tier: 'unverified',
    });
    const cap2Id = cap2.data.driver.id, cap2H = { Authorization: `Bearer ${cap2.data.token}` };
    check('unverified captain registers too', cap2.status === 201 && cap2.data.driver.tier === 'unverified');

    // Pending captains cannot go online until admin approves the application
    const pendingOnline = await j('POST', `/api/v1/drivers/${cap1Id}/online`, { online: true, lat: 25.9160, lng: 32.7635 }, cap1H);
    check('pending captain blocked from online (account_pending)',
      pendingOnline.status === 403 && pendingOnline.data.error === 'account_pending', JSON.stringify(pendingOnline.data));
    const apps = await j('GET', '/api/v1/admin/applications', undefined, adminH);
    check('admin applications queue lists both pending captains',
      apps.status === 200 && apps.data.counts.applications === 2 &&
      apps.data.applications.some((d) => d.id === cap1Id), JSON.stringify(apps.data.counts));
    for (const id of [cap1Id, cap2Id]) {
      const ap = await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
      check('admin approves captain application', ap.status === 200 && ap.data.driver.status === 'approved');
    }

    // Going online requires the captain's own token + a location
    const onlineNoAuth = await j('POST', `/api/v1/drivers/${cap1Id}/online`, { online: true, lat: 25.9160, lng: 32.7635 });
    check('online without driver token refused', onlineNoAuth.status === 403);
    const online1 = await j('POST', `/api/v1/drivers/${cap1Id}/online`, { online: true, lat: 25.9160, lng: 32.7635 }, cap1H);
    check('captain1 online with GPS', online1.status === 200 && online1.data.driver.online === 1 &&
      !!online1.data.driver.location_updated_at);
    const online2 = await j('PUT', `/api/v1/drivers/${cap2Id}/location`, { lat: 25.9200, lng: 32.7700, online: true }, cap2H);
    check('captain2 online via location endpoint', online2.status === 200 && online2.data.driver.online === 1);

    // Availability + public driver list (no phone/documents ever)
    const avail = await j('GET', `/availability?region_id=${qus.id}&lat=25.9157&lng=32.7630`);
    const tukAvail = avail.data.availability.find((a) => a.type === 'tuk-tuk');
    const motoAvail = avail.data.availability.find((a) => a.type === 'motorcycle');
    check('availability counts 2 online tuk-tuks with ETA', tukAvail.online_count === 2 && tukAvail.nearest_eta_min >= 1,
      JSON.stringify(tukAvail));
    check('availability motorcycle zero + null ETA', motoAvail.online_count === 0 && motoAvail.nearest_eta_min === null);
    const drivers = await j('GET', `/api/v1/drivers?region_id=${qus.id}&vehicle_type_key=tuk-tuk&online=1`);
    check('real tuk-tuk drivers listed', drivers.data.drivers.length === 2);
    check('no driver phone/documents exposed', drivers.data.drivers.every((d) => !('phone' in d) && !('documents' in d)));

    // Trip lifecycle over HTTP + WebSocket (sequential dispatch to real drivers)
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=rider&subject_id=${riderId}`);
    await new Promise((res) => ws.on('open', res));
    const events = [];
    ws.on('message', (m) => events.push(JSON.parse(m.toString())));
    const tripRes = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_name: 'موقعك الحالي', from_lat: 25.9157, from_lng: 32.7630,
      to_name: 'المستشفى', to_lat: 25.9200, to_lng: 32.7700, distance_km: 3,
    }, riderH);
    check('trip offered to NEAREST real driver', tripRes.status === 201 && tripRes.data.trip.status === 'offered' &&
      tripRes.data.trip.current_offer_driver_id === cap1Id, JSON.stringify(tripRes.data.trip));
    check('rider trip payload contains no driver phone', !JSON.stringify(tripRes.data).includes('01001234567'));
    const tripId = tripRes.data.trip.id;
    ws.send(JSON.stringify({ type: 'subscribe', trip_id: tripId }));
    await sleep(200);
    const rejectNoAuth = await j('POST', `/api/v1/trips/${tripId}/offer/respond`, { driver_id: cap1Id, decision: 'reject' });
    check('offer respond without driver token refused', rejectNoAuth.status === 403);
    const reject = await j('POST', `/api/v1/trips/${tripId}/offer/respond`, { driver_id: cap1Id, decision: 'reject' }, cap1H);
    check('reject passes to NEXT driver (sequential)', reject.data.trip.status === 'offered' &&
      reject.data.trip.current_offer_driver_id === cap2Id, JSON.stringify(reject.data.trip));
    const acceptWrong = await j('POST', `/api/v1/trips/${tripId}/offer/respond`, { driver_id: cap2Id, decision: 'accept' }, cap1H);
    check('another driver token cannot accept', acceptWrong.status === 403);
    const accept = await j('POST', `/api/v1/trips/${tripId}/offer/respond`, { driver_id: cap2Id, decision: 'accept' }, cap2H);
    check('second driver accepts', accept.data.trip.status === 'accepted' && accept.data.trip.driver_id === cap2Id);
    await j('POST', `/api/v1/trips/${tripId}/progress`, { status: 'en_route' }, cap2H);
    await sleep(200);
    check('WebSocket got trip.updated en_route', events.some((e) => e.type === 'trip.updated' && e.trip?.status === 'en_route'));
    const chat = await j('POST', `/api/v1/trips/${tripId}/messages`, { kind: 'text', body: 'أنا عند الباب' }, riderH);
    check('chat message stored', chat.status === 201 && chat.data.message.body === 'أنا عند الباب');
    await sleep(200);
    check('WebSocket got chat.message', events.some((e) => e.type === 'chat.message'));
    for (const s of ['arrived', 'boarded']) {
      const p = await j('POST', `/api/v1/trips/${tripId}/progress`, { status: s }, cap2H);
      check(`progress -> ${s}`, p.data.trip.status === s);
    }
    const boardedConf = await j('POST', `/api/v1/trips/${tripId}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, riderH);
    check('rider «ركبت» starts trip', boardedConf.data.trip.sync_state === 'in_progress');
    const ended = await j('POST', `/api/v1/trips/${tripId}/progress`, { status: 'completed' }, cap2H);
    check('captain «انتهت» awaits rider confirmation',
      ended.data.trip.status === 'boarded' &&
      ended.data.trip.sync_state === 'awaiting_rider_completion');
    const doneConf = await j('POST', `/api/v1/trips/${tripId}/confirmations`,
      { kind: 'completed', answer: 'yes' }, riderH);
    check('progress -> completed after rider «نزلت ودفعت»',
      doneConf.data.trip.status === 'completed');
    const hist = await j('GET', `/api/v1/trips?rider_id=${riderId}`);
    check('trip in rider history', hist.data.trips.some((t) => t.id === tripId && t.status === 'completed'));
    ws.close();

    // Offer timeout: unanswered offer expires -> next / no_driver; retry = new cycle
    const cap3 = await j('POST', '/api/v1/drivers/register', { name: 'كابتن موتوسيكل', phone: '01223456789', vehicle_type: 'motorcycle', tier: 'unverified' });
    const cap3Id = cap3.data.driver.id, cap3H = { Authorization: `Bearer ${cap3.data.token}` };
    await j('POST', `/api/v1/admin/drivers/${cap3Id}/approve`, {}, adminH);
    await j('POST', `/api/v1/drivers/${cap3Id}/online`, { online: true, lat: 25.9160, lng: 32.7635 }, cap3H);
    const motoTrip = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'ride', vehicle_type_key: 'motorcycle',
      from_lat: 25.9157, from_lng: 32.7630, to_lat: 25.92, to_lng: 32.77,
    }, riderH);
    check('motorcycle trip offered', motoTrip.data.trip.status === 'offered' &&
      motoTrip.data.trip.current_offer_driver_id === cap3Id && !!motoTrip.data.trip.offer_expires_at);
    await sleep(1800); // OFFER_TIMEOUT_MS=1200 in this test
    const timedOut = await j('GET', `/api/v1/trips/${motoTrip.data.trip.id}`);
    check('unanswered offer times out to no_driver', timedOut.data.trip.status === 'no_driver' &&
      timedOut.data.trip.current_offer_driver_id === null, JSON.stringify(timedOut.data.trip.status));
    const lateAccept = await j('POST', `/api/v1/trips/${motoTrip.data.trip.id}/offer/respond`,
      { driver_id: cap3Id, decision: 'accept' }, cap3H);
    check('late accept after timeout refused', lateAccept.status === 409);
    const retry = await j('POST', `/api/v1/trips/${motoTrip.data.trip.id}/retry-offer`, {});
    check('retry starts new cycle, driver offered again', retry.data.trip.status === 'offered' &&
      retry.data.trip.current_offer_driver_id === cap3Id);
    const motoAccept = await j('POST', `/api/v1/trips/${motoTrip.data.trip.id}/offer/respond`,
      { driver_id: cap3Id, decision: 'accept' }, cap3H);
    check('driver accepts on retry', motoAccept.data.trip.status === 'accepted');
    await j('POST', `/api/v1/trips/${motoTrip.data.trip.id}/cancel`, {}, riderH);

    // Stale GPS excludes a driver from availability + dispatch
    const cap4 = await j('POST', '/api/v1/drivers/register', { name: 'كابتن تروسيكل', phone: '01555667788', vehicle_type: 'tricycle', tier: 'unverified' });
    const cap4Id = cap4.data.driver.id, cap4H = { Authorization: `Bearer ${cap4.data.token}` };
    await j('POST', `/api/v1/admin/drivers/${cap4Id}/approve`, {}, adminH);
    await j('POST', `/api/v1/drivers/${cap4Id}/online`, { online: true, lat: 25.9160, lng: 32.7635 }, cap4H);
    const db = new DatabaseSync(DB_PATH);
    db.prepare('UPDATE drivers SET location_updated_at=? WHERE id=?')
      .run(new Date(Date.now() - 10 * 60 * 1000).toISOString(), cap4Id);
    db.close();
    const staleAvail = await j('GET', `/api/v1/availability?region_id=${qus.id}&lat=25.9157&lng=32.7630`);
    check('stale-location driver not counted', staleAvail.data.availability.find((a) => a.type === 'tricycle').online_count === 0);

    // Shipping: no fresh driver -> no_driver; fresh location + retry -> offered
    const ship = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'shipping', vehicle_type_key: 'tricycle',
      from_name: 'بيتي', from_lat: 25.9157, from_lng: 32.7630, to_name: 'السوق', to_lat: 25.9180, to_lng: 32.7650,
      weight_kg: 40, cargo_description: 'بضاعة',
    }, riderH);
    check('shipping trip fare by agreement (null), no fresh driver', ship.status === 201 &&
      ship.data.trip.fare === null && ship.data.trip.status === 'no_driver');
    await j('PUT', `/api/v1/drivers/${cap4Id}/location`, { lat: 25.9160, lng: 32.7635, online: true }, cap4H);
    const shipRetry = await j('POST', `/api/v1/trips/${ship.data.trip.id}/retry-offer`, {});
    check('shipping offered after fresh location + retry', shipRetry.data.trip.status === 'offered' &&
      shipRetry.data.trip.current_offer_driver_id === cap4Id);
    // Owner-quote flow: captain quotes, customer accepts -> accepted.
    const shipQuote = await j('POST', `/api/v1/trips/${ship.data.trip.id}/quote`,
      { driver_id: cap4Id, quote_price: 150 }, cap4H);
    check('shipping captain quotes, fare still null',
      shipQuote.data.quote.status === 'pending_customer' &&
      shipQuote.data.trip.fare === null);
    const shipAccept = await j('POST', `/api/v1/trips/${ship.data.trip.id}/quote/respond`,
      { decision: 'accept' }, riderH);
    check('shipping customer accepts quote -> accepted, fare = quote',
      shipAccept.data.trip.status === 'accepted' && shipAccept.data.trip.fare === 150);
    const conf = await j('POST', `/api/v1/trips/${ship.data.trip.id}/confirmations`, { kind: 'loaded', answer: 'yes' }, riderH);
    check('load confirmation before captain arrival rejected too-early',
      conf.status === 409 && conf.data.error === 'confirmation_too_early');
    const shipGet = await j('GET', `/api/v1/trips/${ship.data.trip.id}`);
    check('shipping NOT auto-completed by confirmation', shipGet.data.trip.status === 'accepted');

    // Admin driver management: list / verify / suspend / activate / riders
    const adminDriversDenied = await j('GET', '/api/v1/admin/drivers');
    check('admin drivers list is admin-only', adminDriversDenied.status === 403);
    const adminDrivers = await j('GET', '/admin/drivers', undefined, adminH);
    const cap1Admin = adminDrivers.data.drivers.find((d) => d.id === cap1Id);
    const cap2Admin = adminDrivers.data.drivers.find((d) => d.id === cap2Id);
    check('admin sees real drivers with tier/status/phone', adminDrivers.data.drivers.length === 4 &&
      cap1Admin.tier === 'verified' && cap1Admin.phone === '01001234567' && cap1Admin.status === 'approved');
    check('admin sees completed trips count', cap2Admin.trips_count === 1 && cap2Admin.completed_trips === 1,
      JSON.stringify(cap2Admin));
    const verified = await j('POST', `/api/v1/admin/drivers/${cap1Id}/verify`, {}, adminH);
    check('admin verify grants the badge', verified.data.driver.verified === 1);
    const suspended = await j('POST', `/admin/drivers/${cap1Id}/suspend`, {}, adminH);
    check('admin suspends driver (forced offline)', suspended.data.driver.status === 'suspended' &&
      suspended.data.driver.online === 0);
    const suspOnline = await j('POST', `/api/v1/drivers/${cap1Id}/online`, { online: true, lat: 25.916, lng: 32.7635 }, cap1H);
    check('suspended driver cannot go online', suspOnline.status === 403 && suspOnline.data.error === 'driver_suspended');
    const suspAvail = await j('GET', `/api/v1/availability?region_id=${qus.id}&lat=25.9157&lng=32.7630`);
    check('suspended driver excluded from availability',
      suspAvail.data.availability.find((a) => a.type === 'tuk-tuk').online_count === 1);
    const activated = await j('POST', `/api/v1/admin/drivers/${cap1Id}/activate`, {}, adminH);
    check('admin activates driver', activated.data.driver.status === 'approved');
    const backOnline = await j('POST', `/api/v1/drivers/${cap1Id}/online`, { online: true, lat: 25.916, lng: 32.7635 }, cap1H);
    check('activated driver can go online again', backOnline.status === 200 && backOnline.data.driver.online === 1);
    const adminRiders = await j('GET', '/api/v1/admin/riders', undefined, adminH);
    check('admin lists riders', adminRiders.data.riders.some((r) => r.id === riderId && r.trips_count >= 1));

    // Voice request auto-accepts the nearest real driver
    const voice = await j('POST', '/api/v1/trips', {
      rider_id: riderId, region_id: qus.id, kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_lat: 25.9157, from_lng: 32.7630, voice_request: true,
    }, riderH);
    check('voice request auto-accepted by nearest driver', voice.data.trip.status === 'accepted' &&
      voice.data.trip.driver_id === cap1Id, JSON.stringify(voice.data.trip));
    await j('POST', `/api/v1/trips/${voice.data.trip.id}/cancel`, {}, riderH);

    // Places + favorite star
    const place = await j('POST', '/api/v1/places', { owner_id: riderId, name_ar: 'بيت الحاج', lat: 25.9160, lng: 32.7640 });
    check('place saved', place.status === 201 && place.data.place.name_ar === 'بيت الحاج');
    const fav = await j('POST', `/api/v1/places/${place.data.place.id}/favorite`, { is_favorite: true });
    check('star adds favorite', fav.data.place.is_favorite === 1);
    const unfav = await j('POST', `/api/v1/places/${place.data.place.id}/favorite`, { is_favorite: false });
    check('star again removes favorite', unfav.data.place.is_favorite === 0);

    // Public landmarks (admin-curated): CRUD + bbox + auth + validation.
    const pubEmpty = await j('GET', '/api/v1/places/public');
    check('public landmarks start empty (none invented/seeded)',
      pubEmpty.status === 200 && Array.isArray(pubEmpty.data.places) && pubEmpty.data.places.length === 0,
      JSON.stringify(pubEmpty.data));
    const lmNoAuth = await j('POST', '/api/v1/admin/places', { name_ar: 'معلم اختبار', lat: 25.9157, lng: 32.7630 });
    check('landmark create without admin token refused', lmNoAuth.status === 403 && lmNoAuth.data.error === 'admin_only');
    const lmBadName = await j('POST', '/api/v1/admin/places', { name_ar: '  ', lat: 25.9157, lng: 32.7630 }, adminH);
    check('landmark empty name rejected', lmBadName.status === 400);
    const lmBadCoords = await j('POST', '/api/v1/admin/places', { name_ar: 'بعيد', lat: 48.85, lng: 2.35 }, adminH);
    check('landmark coords outside Egypt rejected', lmBadCoords.status === 400 && lmBadCoords.data.error === 'coords_out_of_range');
    const lmBadRegion = await j('POST', '/api/v1/admin/places',
      { name_ar: 'معلم', lat: 25.9157, lng: 32.7630, region_id: 'no-such-region' }, adminH);
    check('landmark unknown region rejected', lmBadRegion.status === 400 && lmBadRegion.data.error === 'region_not_found');
    const lm = await j('POST', '/api/v1/admin/places',
      { name_ar: 'معلم اختبار قوص', lat: 25.9157, lng: 32.7630, category: 'ميدان', region_id: qus.id }, adminH);
    check('admin creates public landmark', lm.status === 201 && lm.data.place.is_public === 1 &&
      lm.data.place.category === 'ميدان' && lm.data.place.region_id === qus.id, JSON.stringify(lm.data));
    const lmId = lm.data.place.id;
    const pubAll = await j('GET', '/api/v1/places/public');
    check('public list returns the landmark', pubAll.data.places.some((x) => x.id === lmId && x.is_public === 1));
    const pubIn = await j('GET', '/api/v1/places/public?min_lat=25.9&max_lat=25.93&min_lng=32.74&max_lng=32.78');
    check('public bbox containing landmark returns it', pubIn.data.places.some((x) => x.id === lmId));
    const pubOut = await j('GET', '/api/v1/places/public?min_lat=30.0&max_lat=30.1&min_lng=31.2&max_lng=31.3');
    check('public bbox elsewhere excludes it', pubOut.status === 200 && !pubOut.data.places.some((x) => x.id === lmId));
    const pubBadBbox = await j('GET', '/api/v1/places/public?min_lat=25.93&max_lat=25.9&min_lng=32.74&max_lng=32.78');
    check('public bbox reversed order rejected', pubBadBbox.status === 400);
    const pubPartialBbox = await j('GET', '/api/v1/places/public?min_lat=25.9');
    check('public bbox partial rejected', pubPartialBbox.status === 400);
    check('user place never leaks into public list', !pubAll.data.places.some((x) => x.id === place.data.place.id));
    const lmPatchNoAuth = await j('PATCH', `/api/v1/admin/places/${lmId}`, { name_ar: 'اسم جديد' });
    check('landmark patch without admin token refused', lmPatchNoAuth.status === 403);
    const lmPatch = await j('PATCH', `/api/v1/admin/places/${lmId}`,
      { name_ar: 'معلم اختبار معدّل', category: 'محطة', lat: 25.9162, lng: 32.7636 }, adminH);
    check('admin patches landmark name/category/location', lmPatch.status === 200 &&
      lmPatch.data.place.name_ar === 'معلم اختبار معدّل' && lmPatch.data.place.category === 'محطة' &&
      Math.abs(lmPatch.data.place.lat - 25.9162) < 1e-9, JSON.stringify(lmPatch.data));
    const lmPatch404 = await j('PATCH', '/api/v1/admin/places/no-such-id', { name_ar: 'x' }, adminH);
    check('landmark patch unknown id 404', lmPatch404.status === 404);
    const lmPatchUser = await j('PATCH', `/api/v1/admin/places/${place.data.place.id}`, { name_ar: 'سرقة' }, adminH);
    check('admin patch cannot touch a user place', lmPatchUser.status === 404);
    const lmDelUser = await j('DELETE', `/api/v1/admin/places/${place.data.place.id}`, undefined, adminH);
    check('admin delete cannot delete a user place', lmDelUser.status === 404);
    const userPlacesAfter = await j('GET', `/api/v1/places?owner_id=${riderId}`);
    check('user place unaffected by landmark routes',
      userPlacesAfter.data.places.some((x) => x.id === place.data.place.id && x.name_ar === 'بيت الحاج'));
    const lmDelNoAuth = await j('DELETE', `/api/v1/admin/places/${lmId}`);
    check('landmark delete without admin token refused', lmDelNoAuth.status === 403);
    const lmDel = await j('DELETE', `/api/v1/admin/places/${lmId}`, undefined, adminH);
    check('admin deletes landmark', lmDel.status === 200 && lmDel.data.deleted === true);
    const pubAfterDel = await j('GET', '/api/v1/places/public');
    check('deleted landmark gone from public list', !pubAfterDel.data.places.some((x) => x.id === lmId));

    // Private complaint + feed (admin-published only, likes, NO comments)
    const comp = await j('POST', '/api/v1/complaints', { rider_id: riderId, rider_phone: '01000000001', type: 'lost_item', description: 'شنطة ضاعت في توك توك' });
    check('private complaint returns confirmation number', comp.status === 201 && /^BRQ-\d{6}$/.test(comp.data.confirmation_number));
    const compListDenied = await j('GET', '/api/v1/complaints');
    check('complaints list is admin-only', compListDenied.status === 403);
    const compList = await j('GET', '/api/v1/complaints', undefined, adminH);
    check('admin sees complaint', compList.data.complaints.some((c) => c.confirmation_number === comp.data.confirmation_number));
    const feedPost = await j('POST', '/api/v1/feed/posts', { kind: 'news', title: 'خبر حقيقي من الإدارة', body: 'نص الخبر' }, adminH);
    check('admin publishes feed post', feedPost.status === 201);
    const feed = await j('GET', '/api/v1/feed/posts');
    check('feed shows only the admin post', feed.data.posts.length === 1 && feed.data.posts[0].id === feedPost.data.post.id);
    const like = await j('POST', `/api/v1/feed/posts/${feed.data.posts[0].id}/like`, { liker_id: riderId });
    check('feed like works', like.data.liked === true && like.data.likes_count >= 1);

    // Push token stub + notifications log
    const push = await j('POST', '/api/v1/push/tokens', { token: 'fake-fcm-token', platform: 'android' }, riderH);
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
