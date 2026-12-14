// Saleh's pricing rules (2026-12-13):
//  1. Shared microbus (only — covered Toyota excluded): vehicle TOTAL split among passengers
//     (total/per_passenger/passenger_count), updating as seats fill/empty;
//     nobody is charged the whole total once others are seated.
//  2. Shipping tricycle/quarter-truck: owner-quote flow — customer cargo
//     type/description + weight + distance, captain quotes, customer
//     accepts (fare = quote) or rejects (next captain quotes fresh).
//     No fixed meter final price, no captain-accept without a quote.
//  3. Orders: 20 EGP up to 1500 m, «كل كيلو زياده فوق الكيلو ونص بـ 10»
//     — extra meter = 0.01 EGP, rounded to the nearest pound,
//     admin-configurable base/included/extra-km in pricing.orders.
// Run via: npm test
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUS = { lat: 25.9157, lng: 32.7630 };

async function boot(port, dbPath) {
  const env = { ...process.env, PORT: String(port), DB_PATH: dbPath,
    REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false',
    ADMIN_TOKEN: 'pricing-test-admin', METRO_PRICE_CHECK: 'off',
    METRO_PRICE_SOURCE_URL: 'http://127.0.0.1:9/none' };
  delete env.TICKET_PRICE_SOURCE_URL;
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) return { child, base, logs: () => logs }; } catch { /* up soon */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs);
}
function client(base) {
  return async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    let data; try { data = JSON.parse(await r.text()); } catch { data = {}; }
    return { status: r.status, data };
  };
}
const adminH = { Authorization: 'Bearer pricing-test-admin' };
let phoneSeq = 0;
const nextPhone = () => '010' + String(20000000 + (++phoneSeq)).slice(-8);

async function main() {
  console.log('Buraq pricing rules test (shared split / shipping quote / orders)');
  const tmp = mkdtempSync(join(tmpdir(), 'buraq-pricing-'));
  const { child, base } = await boot(34577, join(tmp, 'test.db'));
  const j = client(base);

  async function makeRider(name) {
    const r = await j('POST', '/api/v1/auth/register', { name, phone: nextPhone() });
    return { id: r.data.rider.id, token: r.data.token, h: { Authorization: `Bearer ${r.data.token}` } };
  }
  async function makeCaptain(name, vehicle, dLat = 0, workMode) {
    const r = await j('POST', '/api/v1/drivers/register',
      { name, phone: nextPhone(), vehicle_type: vehicle, tier: 'unverified',
        ...(workMode ? { work_mode: workMode } : {}) });
    const id = r.data.driver.id;
    const h = { Authorization: `Bearer ${r.data.token}` };
    await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
    await j('POST', `/api/v1/drivers/${id}/online`,
      { online: true, lat: QUS.lat + dLat, lng: QUS.lng }, h);
    return { id, h };
  }

  try {
    // ---------- app-config pricing defaults ----------
    const cfg = (await j('GET', '/api/v1/app-config')).data.config;
    const ord = cfg.pricing?.orders || {};
    check('config: orders base 20 / included 1500m / extra 10 per km',
      ord.base_egp === 20 && ord.included_distance_m === 1500 &&
      ord.extra_per_km_egp === 10 && ord.extra_per_meter_egp === 0.01 &&
      ord.round_to_egp === 1, JSON.stringify(ord));
    check('config: derived extra per meter = 0.01, descriptions present',
      ord.per_meter_egp === 0.01 && ord.per_km_egp === 10 &&
      ord.description.includes('٣٠٠٠') &&
      cfg.pricing.shared.description.length > 0 &&
      cfg.pricing.shipping.description.length > 0);

    // ---------- fares list ----------
    const fares = (await j('GET', '/api/v1/fares?distance_km=3&passenger_count=4')).data;
    const byKey = Object.fromEntries(fares.fares.map((f) => [f.key, f]));
    check('fares: microbus total 70 split by 4 = 17.5',
      byKey.microbus.total === 70 && byKey.microbus.per_passenger === 17.5 &&
      byKey.microbus.passenger_count === 4 && byKey.microbus.capacity === 14,
      JSON.stringify(byKey.microbus));
    check('fares: toyota excluded — no toyota fare row, shared is microbus only',
      !byKey.toyota &&
      fares.fares.filter((f) => f.section === 'shared').map((f) => f.key).join() === 'microbus');
    check('fares: tricycle/quarter owner-quote, no meter fare',
      byKey.tricycle.fare === null && byKey.tricycle.pricing_mode === 'owner_quote' &&
      byKey.tricycle.requires_owner_quote === true &&
      byKey['quarter-truck'].fare === null &&
      byKey['quarter-truck'].pricing_mode === 'owner_quote');
    check('fares: order fare at 3km = 35 (motorcycle + tricycle + top-level)',
      byKey.motorcycle.order_fare_egp === 35 &&
      byKey.tricycle.order_fare_egp === 35 && fares.order_fare_egp === 35);
    const faresCap = (await j('GET', '/api/v1/fares?distance_km=3')).data;
    const busCap = faresCap.fares.find((f) => f.key === 'microbus');
    check('fares: no passenger_count -> full-vehicle split preview',
      busCap.passenger_count === 14 && busCap.per_passenger === 5 &&
      busCap.passenger_count_basis === 'capacity');
    check('fares: bad passenger_count rejected',
      (await j('GET', '/api/v1/fares?passenger_count=0')).status === 400);

    // Order boundaries straight from Saleh's formula.
    for (const [km, egp] of [[0, 20], [1.499, 20], [1.5, 20], [1.501, 20],
        [2, 25], [2.5, 30], [3, 35], [3.5, 40], [4.5, 50]]) {
      const f = (await j('GET', `/api/v1/fares?distance_km=${km}`)).data;
      check(`order fare ${km * 1000}m = ${egp} EGP`, f.order_fare_egp === egp,
        `got ${f.order_fare_egp}`);
    }

    // ---------- order trips ----------
    const riderO = await makeRider('راكب أوردر');
    // Work modes: an order is only offered to a captain in 'orders' mode.
    const capMoto = await makeCaptain('كابتن موتوسيكل', 'motorcycle', 0, 'orders');
    void capMoto;
    for (const [km, egp] of [[1.5, 20], [2.5, 30], [3, 35], [3.5, 40]]) {
      const t = await j('POST', '/api/v1/trips', {
        rider_id: riderO.id, kind: 'order', vehicle_type_key: 'motorcycle',
        from_name: 'قوص', from_lat: QUS.lat, from_lng: QUS.lng,
        to_name: 'وجهة', to_lat: QUS.lat, to_lng: QUS.lng, distance_km: km,
      }, riderO.h);
      check(`order trip ${km}km fare ${egp}, mode order_fixed`,
        t.status === 201 && t.data.trip.fare === egp &&
        t.data.trip.pricing_mode === 'order_fixed' &&
        t.data.order_pricing.fare_egp === egp, JSON.stringify(t.data.trip));
      await j('POST', `/api/v1/trips/${t.data.trip.id}/cancel`, {}, riderO.h);
    }
    const orderWrong = await j('POST', '/api/v1/trips', {
      rider_id: riderO.id, kind: 'order', vehicle_type_key: 'motorcycle',
      from_lat: QUS.lat, from_lng: QUS.lng, to_lat: QUS.lat, to_lng: QUS.lng,
      distance_km: 3, agreed_price: 25,
    }, riderO.h);
    check('order agreed_price != formula rejected (fixed price)',
      orderWrong.status === 400 && orderWrong.data.error === 'order_price_fixed' &&
      orderWrong.data.order_fare_egp === 35);
    const orderMove = await j('POST', '/api/v1/trips', {
      rider_id: riderO.id, kind: 'order', vehicle_type_key: 'motorcycle',
      from_lat: QUS.lat, from_lng: QUS.lng, to_lat: QUS.lat, to_lng: QUS.lng,
      distance_km: 1.5,
    }, riderO.h);
    check('order motorcycle 1.5km = 20', orderMove.data.trip.fare === 20);
    const moved = await j('POST', `/api/v1/trips/${orderMove.data.trip.id}/set-destination`,
      { to_name: 'بعيد', to_lat: QUS.lat + 0.027, to_lng: QUS.lng }, riderO.h);
    check('order set-destination ~3km reprices to 35',
      moved.status === 200 && moved.data.trip.fare === 35,
      JSON.stringify(moved.data.trip));
    await j('POST', `/api/v1/trips/${orderMove.data.trip.id}/cancel`, {}, riderO.h);

    // Admin tunes base/included/extra-rate; derived per-km follows.
    const cfgPut = await j('PUT', '/api/v1/admin/app-config',
      { pricing: { orders: { base_egp: 30, included_distance_m: 1000,
        extra_per_km_egp: 20 } } }, adminH);
    check('admin sets order base/included/extra-rate',
      cfgPut.status === 200 && cfgPut.data.config.pricing.orders.base_egp === 30 &&
      cfgPut.data.config.pricing.orders.extra_per_km_egp === 20 &&
      cfgPut.data.config.pricing.orders.extra_per_meter_egp === 0.02);
    const faresNew = (await j('GET', '/api/v1/fares?distance_km=2')).data;
    check('order fare follows admin config (30 + 1km*20 = 50)',
      faresNew.order_fare_egp === 50, `got ${faresNew.order_fare_egp}`);
    check('admin config: included 0 rejected',
      (await j('PUT', '/api/v1/admin/app-config',
        { pricing: { orders: { included_distance_m: 0 } } }, adminH)).status === 400);
    check('admin config: negative extra rate rejected',
      (await j('PUT', '/api/v1/admin/app-config',
        { pricing: { orders: { extra_per_km_egp: -1 } } }, adminH)).status === 400);
    check('admin config: derived per-meter not writable',
      (await j('PUT', '/api/v1/admin/app-config',
        { pricing: { orders: { extra_per_meter_egp: 0.01 } } }, adminH)).status === 400);
    await j('PUT', '/api/v1/admin/app-config',
      { pricing: { orders: { base_egp: 20, included_distance_m: 1500,
        extra_per_km_egp: 10 } } }, adminH);
    check('order fare restored to Saleh defaults (3km = 35)',
      (await j('GET', '/api/v1/fares?distance_km=3')).data.order_fare_egp === 35);

    // ---------- shared split ----------
    const events = [];
    const wsRider = await makeRider('راكب متابعة');
    const ws = new WebSocket(`ws://127.0.0.1:34577/ws?role=rider&subject_id=${wsRider.id}&token=${wsRider.token}`);
    ws.on('message', (raw) => { try { events.push(JSON.parse(raw.toString())); } catch { /* ignore */ } });
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    await sleep(150);

    const capBus = await makeCaptain('كابتن ميكروباص', 'microbus');
    const seat = async (rider, driverId, type = 'microbus', km = 10) =>
      j('POST', '/api/v1/shared/request', {
        rider_id: rider.id, vehicle_type_key: type, driver_id: driverId,
        from_name: 'قوص', from_lat: QUS.lat, from_lng: QUS.lng,
        to_name: 'قنا', distance_km: km,
      }, rider.h);
    const s1r = await makeRider('راكب مشترك ١');
    const s2r = await makeRider('راكب مشترك ٢');
    const s3r = await makeRider('راكب مشترك ٣');
    const seat1 = await seat(s1r, capBus.id);
    check('shared seat1: total 175 (25+15*10), count 1',
      seat1.status === 201 && seat1.data.total === 175 &&
      seat1.data.passenger_count === 1 && seat1.data.trip.total_fare === 175,
      JSON.stringify(seat1.data));
    const seat2 = await seat(s2r, capBus.id);
    check('shared seat2: split 175/2 = 87.5 each, nobody pays whole',
      seat2.data.passenger_count === 2 && seat2.data.per_passenger === 87.5 &&
      seat2.data.trip.fare === 87.5 && seat2.data.trip.fare < seat2.data.total);
    const seat1After = await j('GET', `/api/v1/trips/${seat1.data.trip.id}`, undefined, s1r.h);
    check('shared seat1 share updated live to 87.5',
      seat1After.data.trip.fare === 87.5 &&
      seat1After.data.trip.per_passenger === 87.5 &&
      seat1After.data.trip.passenger_count === 2 &&
      seat1After.data.trip.total === 175);
    const seat3 = await seat(s3r, capBus.id);
    check('shared seat3: split 175/3 = 58.33',
      seat3.data.passenger_count === 3 && seat3.data.per_passenger === 58.33);
    const vehicles = (await j('GET', '/api/v1/shared/vehicles?distance_km=10')).data;
    const busView = vehicles.vehicles.find((v) => v.driver.id === capBus.id);
    check('shared vehicles: total/per/count/seats_left live',
      !!busView && busView.total === 175 && busView.per_passenger === 58.33 &&
      busView.passenger_count === 3 && busView.seats_left === 11 &&
      busView.per_passenger_when_full === 12.5, JSON.stringify(busView));
    await j('POST', `/api/v1/trips/${seat3.data.trip.id}/cancel`, {}, s3r.h);
    const seat1AfterCancel = await j('GET', `/api/v1/trips/${seat1.data.trip.id}`, undefined, s1r.h);
    check('shared cancel re-splits remaining (back to 87.5, count 2)',
      seat1AfterCancel.data.trip.per_passenger === 87.5 &&
      seat1AfterCancel.data.trip.passenger_count === 2);
    const seatBelow = await j('POST', '/api/v1/shared/request', {
      rider_id: s3r.id, vehicle_type_key: 'microbus', driver_id: capBus.id,
      from_lat: QUS.lat, from_lng: QUS.lng, distance_km: 10, agreed_price: 100,
    }, s3r.h);
    check('shared agreed TOTAL below meter floor rejected',
      seatBelow.status === 400 &&
      seatBelow.data.error === 'agreed_price_below_meter_floor');

    const toyReg = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن تويوتا', phone: nextPhone(), vehicle_type: 'toyota', tier: 'unverified' });
    check('toyota registration not selectable (400 bad_vehicle_type)',
      toyReg.status === 400 && toyReg.data.error === 'bad_vehicle_type');
    const toySeat = await j('POST', '/api/v1/shared/request', {
      rider_id: s3r.id, vehicle_type_key: 'toyota',
      from_lat: QUS.lat, from_lng: QUS.lng, distance_km: 5,
    }, s3r.h);
    check('toyota shared seat not selectable (400 bad_vehicle_type)',
      toySeat.status === 400 && toySeat.data.error === 'bad_vehicle_type');

    // Shared via POST /trips joins the same vehicle group on accept.
    const s4r = await makeRider('راكب مشترك ٤');
    const sharedTrip = await j('POST', '/api/v1/trips', {
      rider_id: s4r.id, kind: 'shared', vehicle_type_key: 'microbus',
      from_lat: QUS.lat, from_lng: QUS.lng, to_lat: QUS.lat, to_lng: QUS.lng,
      distance_km: 10,
    }, s4r.h);
    check('shared via /trips: total 175 offered to microbus captain',
      sharedTrip.status === 201 && sharedTrip.data.total === 175 &&
      sharedTrip.data.trip.status === 'offered' &&
      sharedTrip.data.trip.current_offer_driver_id === capBus.id,
      JSON.stringify(sharedTrip.data));
    const sharedAccept = await j('POST',
      `/api/v1/trips/${sharedTrip.data.trip.id}/offer/respond`,
      { driver_id: capBus.id, decision: 'accept' }, capBus.h);
    check('shared accept joins group: count 3, share 58.33',
      sharedAccept.data.passenger_count === 3 &&
      sharedAccept.data.per_passenger === 58.33 &&
      sharedAccept.data.trip.fare === 58.33);
    await j('POST', `/api/v1/trips/${sharedTrip.data.trip.id}/cancel`, {}, s4r.h);

    // ---------- shipping owner-quote ----------
    const capTriA = await makeCaptain('كابتن تروسيكل أ', 'tricycle', 0.001);
    const capTriB = await makeCaptain('كابتن تروسيكل ب', 'tricycle', 0.01);
    const riderS = await makeRider('عميل شحن');
    const shipBody = {
      rider_id: riderS.id, kind: 'shipping', vehicle_type_key: 'tricycle',
      from_name: 'بيتي', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'السوق', to_lat: QUS.lat + 0.02, to_lng: QUS.lng,
      cargo_type: 'أثاث', cargo_description: 'كنبة وكرسيين', weight_kg: 80,
    };
    const ship = await j('POST', '/api/v1/trips', shipBody, riderS.h);
    check('shipping created: fare null, owner_quote, cargo stored, offered nearest',
      ship.status === 201 && ship.data.trip.fare === null &&
      ship.data.trip.pricing_mode === 'owner_quote' &&
      ship.data.quote.status === 'awaiting_owner_quote' &&
      ship.data.cargo.type === 'أثاث' && ship.data.cargo.weight_kg === 80 &&
      ship.data.trip.current_offer_driver_id === capTriA.id,
      JSON.stringify(ship.data));
    const shipId = ship.data.trip.id;
    const acceptNoQuote = await j('POST', `/api/v1/trips/${shipId}/offer/respond`,
      { driver_id: capTriA.id, decision: 'accept' }, capTriA.h);
    check('shipping captain-accept without quote refused',
      acceptNoQuote.status === 409 && acceptNoQuote.data.error === 'owner_quote_required');
    const respondNoQuote = await j('POST', `/api/v1/trips/${shipId}/quote/respond`,
      { decision: 'accept' }, riderS.h);
    check('customer respond before any quote refused',
      respondNoQuote.status === 409 && respondNoQuote.data.error === 'no_pending_quote');
    const quoteByOther = await j('POST', `/api/v1/trips/${shipId}/quote`,
      { driver_id: capTriB.id, quote_price: 200 }, capTriB.h);
    check('non-offered captain cannot quote',
      quoteByOther.status === 409 && quoteByOther.data.error === 'no_pending_offer_for_driver');
    const quoteByRider = await j('POST', `/api/v1/trips/${shipId}/quote`,
      { quote_price: 200 }, riderS.h);
    check('rider cannot submit a quote', quoteByRider.status === 403);
    for (const bad of [0, -5, 'كثير']) {
      const r = await j('POST', `/api/v1/trips/${shipId}/quote`,
        { driver_id: capTriA.id, quote_price: bad }, capTriA.h);
      check(`quote price ${JSON.stringify(bad)} rejected`,
        r.status === 400 && r.data.error === 'quote_price_invalid');
    }
    const quote1 = await j('POST', `/api/v1/trips/${shipId}/quote`,
      { driver_id: capTriA.id, quote_price: 300 }, capTriA.h);
    check('captain quote 300 pending customer, fare still null',
      quote1.status === 200 && quote1.data.quote.status === 'pending_customer' &&
      quote1.data.quote.price_egp === 300 && quote1.data.trip.fare === null);
    const captainDecides = await j('POST', `/api/v1/trips/${shipId}/quote/respond`,
      { decision: 'accept' }, capTriA.h);
    check('captain cannot accept his own quote', captainDecides.status === 403);
    const rejected = await j('POST', `/api/v1/trips/${shipId}/quote/respond`,
      { decision: 'reject' }, riderS.h);
    check('customer rejects quote -> next captain offered, quote reset',
      rejected.status === 200 && rejected.data.quote.status === 'rejected' &&
      rejected.data.quote.price_egp === 300 &&
      rejected.data.next_offer.offered === true &&
      rejected.data.trip.current_offer_driver_id === capTriB.id &&
      rejected.data.trip.quote.status === 'awaiting_owner_quote' &&
      rejected.data.trip.fare === null, JSON.stringify(rejected.data));
    const quote2 = await j('POST', `/api/v1/trips/${shipId}/offer/respond`,
      { driver_id: capTriB.id, decision: 'quote', quote_price: 250 }, capTriB.h);
    check('next captain quotes 250 via offer/respond decision=quote',
      quote2.status === 200 && quote2.data.quote.price_egp === 250 &&
      quote2.data.quote.status === 'pending_customer');
    const accepted = await j('POST', `/api/v1/trips/${shipId}/quote/respond`,
      { decision: 'accept' }, riderS.h);
    check('customer accepts quote -> accepted, fare = quote 250 final',
      accepted.status === 200 && accepted.data.trip.status === 'accepted' &&
      accepted.data.trip.driver_id === capTriB.id &&
      accepted.data.trip.fare === 250 && accepted.data.trip.agreed_price === 250 &&
      accepted.data.quote.status === 'accepted');
    const progress = await j('POST', `/api/v1/trips/${shipId}/progress`,
      { status: 'en_route' }, capTriB.h);
    check('accepted shipping progresses normally',
      progress.status === 200 && progress.data.trip.status === 'en_route' &&
      progress.data.trip.fare === 250);

    // Shipping validation: cargo description/weight/distance required,
    // agreed_price refused (owner quotes, not the customer/meter).
    const shipBad = [
      ['agreed_price', { ...shipBody, agreed_price: 100 }, 'shipping_price_by_owner_quote'],
      ['no cargo', { ...shipBody, cargo_type: '', cargo_description: '' }, 'cargo_description_required'],
      ['no weight', { ...shipBody, weight_kg: undefined }, 'cargo_weight_required'],
      ['zero weight', { ...shipBody, weight_kg: 0 }, 'cargo_weight_required'],
      ['no distance', { ...shipBody, to_lat: undefined, to_lng: undefined }, 'cargo_distance_required'],
    ];
    for (const [label, body, error] of shipBad) {
      const r = await j('POST', '/api/v1/trips', body, riderS.h);
      check(`shipping ${label} -> 400 ${error}`,
        r.status === 400 && r.data.error === error, JSON.stringify(r.data));
    }

    // Quarter-truck same flow.
    const capQuarter = await makeCaptain('كابتن ربع نقل', 'quarter-truck');
    const quarter = await j('POST', '/api/v1/trips', {
      ...shipBody, vehicle_type_key: 'quarter-truck',
      cargo_type: 'مواد بناء', cargo_description: 'طن أسمنت', weight_kg: 1000,
    }, riderS.h);
    check('quarter-truck shipping offered, fare null',
      quarter.status === 201 && quarter.data.trip.fare === null &&
      quarter.data.trip.current_offer_driver_id === capQuarter.id);
    await j('POST', `/api/v1/trips/${quarter.data.trip.id}/quote`,
      { driver_id: capQuarter.id, quote_price: 500 }, capQuarter.h);
    const quarterAccepted = await j('POST',
      `/api/v1/trips/${quarter.data.trip.id}/quote/respond`,
      { decision: 'accept' }, riderS.h);
    check('quarter-truck quote accepted -> fare 500',
      quarterAccepted.data.trip.fare === 500 &&
      quarterAccepted.data.trip.status === 'accepted');

    // Moving the destination invalidates a pending quote (priced on the
    // old distance); the captain re-quotes on the new distance.
    const ship2 = await j('POST', '/api/v1/trips',
      { ...shipBody, from_lat: QUS.lat + 0.0005 }, riderS.h);
    check('second shipping offered to free tricycle captain',
      ship2.data.trip.current_offer_driver_id === capTriA.id,
      JSON.stringify(ship2.data.trip));
    await j('POST', `/api/v1/trips/${ship2.data.trip.id}/quote`,
      { driver_id: capTriA.id, quote_price: 200 }, capTriA.h);
    const shipMoved = await j('POST', `/api/v1/trips/${ship2.data.trip.id}/set-destination`,
      { to_name: 'أبعد', to_lat: QUS.lat + 0.05, to_lng: QUS.lng }, riderS.h);
    check('set-destination invalidates pending quote',
      shipMoved.data.trip.quote.status === 'awaiting_owner_quote' &&
      shipMoved.data.trip.fare === null &&
      shipMoved.data.trip.distance_km > ship2.data.trip.distance_km);
    await j('POST', `/api/v1/trips/${ship2.data.trip.id}/quote`,
      { driver_id: capTriA.id, quote_price: 220 }, capTriA.h);
    const ship2Accepted = await j('POST',
      `/api/v1/trips/${ship2.data.trip.id}/quote/respond`,
      { decision: 'accept' }, riderS.h);
    check('re-quote on new distance accepted -> fare 220',
      ship2Accepted.data.trip.fare === 220);

    await sleep(300);
    const types = events.map((e) => e.type);
    check('WS shared.fare_updated broadcast on seat joins',
      types.includes('shared.fare_updated'), types.join(','));
    ws.close();
  } finally {
    child.kill();
    await sleep(300);
  }
  console.log(`\nResult: ${pass} passed, ${fail} failed.`);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error('PRICING-RULES TEST CRASH', e); process.exit(1); });
