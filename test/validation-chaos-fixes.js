// Regression test: 7 validation defects from the admin mega chaos audit
// (14 Dec 2026, report buraq-dynamic/audit/results-mega-admin):
//  1. malformed/empty suspend bodies suspended captain+rider instead of 400
//  2. vehicle-type create seats:"many" -> 201
//  3. travel office empty/missing city -> 201
//  4. metro PUT overlapping tiers -> 200 (5. tiers not intact afterwards)
//  6. train price route_from == route_to -> 201
//  7. admin driver create trips_count:-5 -> 201
// REQUIRE_AUTH=true, real server, temp DB.
// Run: node test/validation-chaos-fixes.js (also part of npm test)
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34992;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-validation-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };
const adminH = { Authorization: 'Bearer test-admin-token' };

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined
      : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const adm = (m, p, b) => j(m, p, b, adminH);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('Buraq validation chaos-fixes test');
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
    check('server up', up, logs.slice(-400));
    if (!up) return;

    const cap = await adm('POST', '/api/v1/drivers',
      { name: 'كابتن تحقق', vehicle_type_key: 'tuk-tuk' });
    check('seed captain', cap.status === 201, JSON.stringify(cap.data).slice(0, 160));
    const capId = cap.data.driver.id;
    const rider = await j('POST', '/api/v1/auth/register',
      { name: 'راكب تحقق', phone: '01012345001' });
    check('seed rider', [200, 201].includes(rider.status), JSON.stringify(rider.data).slice(0, 160));
    const riderId = rider.data.rider?.id || rider.data.id;
    const capStatus = async () =>
      (await adm('GET', '/api/v1/admin/drivers')).data.drivers.find((d) => d.id === capId)?.status;
    const riderStatus = async () =>
      (await adm('GET', '/api/v1/admin/riders')).data.riders.find((r) => r.id === riderId)?.status;

    // 1. malformed suspend bodies -> 400, nobody suspended
    for (const [label, raw] of [['empty', ''], ['null', 'null'], ['array', '[1,2]'],
        ['string', '"x"'], ['number', '42'], ['bool', 'true'],
        ['broken', '{oops'], ['form', 'name=x&phone=1']]) {
      const rc = await adm('POST', `/api/v1/admin/drivers/${capId}/suspend`, raw);
      const rr = await adm('POST', `/api/v1/admin/riders/${riderId}/suspend`, raw);
      check(`malformed suspend body=${label} -> 400 captain+rider`,
        rc.status === 400 && rr.status === 400, `${rc.status}/${rr.status}`);
    }
    check('captain not suspended by malformed bodies', (await capStatus()) === 'approved');
    check('rider not suspended by malformed bodies', (await riderStatus()) === 'active');
    for (const [label, body] of [['object', { reason: { x: 1 } }],
        ['number', { reason: 5 }], ['null', { reason: null }],
        ['array', { reason: ['x'] }], ['huge', { reason: 'x'.repeat(501) }]]) {
      const rc = await adm('POST', `/api/v1/admin/drivers/${capId}/suspend`, body);
      const rr = await adm('POST', `/api/v1/admin/riders/${riderId}/suspend`, body);
      check(`suspend reason ${label} -> 400 reason_invalid`,
        rc.status === 400 && rr.status === 400 &&
        rc.data.error === 'reason_invalid' && rr.data.error === 'reason_invalid',
        `${rc.status}/${rr.status}`);
    }
    check('captain still approved after bad reasons', (await capStatus()) === 'approved');
    check('rider still active after bad reasons', (await riderStatus()) === 'active');
    // explicit {} and a real reason remain legitimate suspends
    const suspCap = await adm('POST', `/api/v1/admin/drivers/${capId}/suspend`, {});
    check('explicit {} suspend captain still works',
      suspCap.status === 200 && suspCap.data.driver.status === 'suspended');
    await adm('POST', `/api/v1/admin/drivers/${capId}/activate`, {});
    const suspRider = await adm('POST', `/api/v1/admin/riders/${riderId}/suspend`,
      { reason: 'سبب واضح' });
    check('suspend rider with reason still works',
      suspRider.status === 200 && suspRider.data.rider.status === 'suspended' &&
      suspRider.data.rider.status_reason === 'سبب واضح');
    await adm('POST', `/api/v1/admin/riders/${riderId}/activate`, {});

    // 2. vehicle seats strict
    for (const [label, seats] of [['text', 'many'], ['zero', 0], ['negative', -1],
        ['float', 1.5], ['null', null], ['object', {}], ['huge', 201]]) {
      const r = await adm('POST', '/api/v1/admin/vehicle-types',
        { key: 'val-seats-' + label, name_ar: 'x', section: 'shared', seats });
      check(`vehicle-create seats ${label} -> 400`,
        r.status === 400 && r.data.error === 'seats_invalid', `${r.status} ${JSON.stringify(r.data)}`);
    }
    const vehOk = await adm('POST', '/api/v1/admin/vehicle-types',
      { key: 'val-seats-ok', name_ar: 'مركبة تحقق', section: 'shared', seats: 14 });
    check('vehicle-create seats 14 -> 201', vehOk.status === 201, vehOk.status);
    const vehPut = await adm('PUT', `/api/v1/admin/vehicle-types/${vehOk.data.vehicle_type.id}`,
      { seats: 'many' });
    check('vehicle-update seats text -> 400', vehPut.status === 400 && vehPut.data.error === 'seats_invalid');

    // 3. office city required
    for (const [label, body] of [['empty', { name: 'مكتب', city: '', phones: ['01077770009'] }],
        ['missing', { name: 'مكتب', phones: ['01077770009'] }],
        ['spaces', { name: 'مكتب', city: '   ', phones: ['01077770009'] }]]) {
      const r = await adm('POST', '/api/v1/admin/travel-offices', body);
      check(`office ${label} city -> 400 city_required`,
        r.status === 400 && r.data.error === 'city_required', `${r.status} ${JSON.stringify(r.data)}`);
    }
    const office = await adm('POST', '/api/v1/admin/travel-offices',
      { name: 'مكتب تحقق', city: 'قوص', phones: ['01077770009'] });
    check('office with city -> 201', office.status === 201, office.status);
    const officePatch = await adm('PATCH',
      `/api/v1/admin/travel-offices/${office.data.office.id}`, { city: '' });
    check('office patch empty city -> 400',
      officePatch.status === 400 && officePatch.data.error === 'city_required');

    // 4+5. metro overlap PUT -> 400, tiers intact
    const metroBefore = (await j('GET', '/api/v1/ticket-prices')).data.metro;
    const overlap = await adm('PUT', '/api/v1/admin/ticket-prices/metro', { metro: [
      { label: 'a', stations_from: 1, stations_to: 9, price_egp: 10 },
      { label: 'b', stations_from: 5, stations_to: 12, price_egp: 12 }] });
    check('metro PUT overlap tiers -> 400',
      overlap.status === 400 && overlap.data.error === 'metro_tiers_overlap', overlap.status);
    const metroAfter = (await j('GET', '/api/v1/ticket-prices')).data.metro;
    check('metro tiers intact after overlap PUT',
      JSON.stringify(metroAfter) === JSON.stringify(metroBefore));
    const touch = await adm('PUT', '/api/v1/admin/ticket-prices/metro', { metro: [
      { label: 'a', stations_from: 1, stations_to: 9, price_egp: 10 },
      { label: 'b', stations_from: 9, stations_to: 12, price_egp: 12 }] });
    check('metro PUT touching tiers (9 in both) -> 400', touch.status === 400);
    const adjacent = await adm('PUT', '/api/v1/admin/ticket-prices/metro',
      { metro: [...metroBefore].reverse() });
    check('metro PUT non-overlapping tiers -> 200', adjacent.status === 200, adjacent.status);
    await adm('PUT', '/api/v1/admin/ticket-prices/metro', { metro: metroBefore });
    const singleOverlap = await adm('POST', '/api/v1/admin/ticket-prices/metro',
      { label: 'متداخلة', stations_from: 5, stations_to: 12, price_egp: 11 });
    check('metro single create overlapping existing -> 400',
      singleOverlap.status === 400 && singleOverlap.data.error === 'metro_tiers_overlap');
    const singleOk = await adm('POST', '/api/v1/admin/ticket-prices/metro',
      { label: 'مؤقتة', stations_from: 90, stations_to: 99, price_egp: 33 });
    check('metro single create free range -> 201', singleOk.status === 201, singleOk.status);
    if (singleOk.data.metro_fare?.id) {
      await adm('DELETE', `/api/v1/admin/ticket-prices/metro/${singleOk.data.metro_fare.id}`);
    }
    const tier0 = metroBefore[0];
    const patchOverlap = await adm('PATCH', `/api/v1/admin/ticket-prices/metro/${tier0.id}`,
      { stations_to: metroBefore[1].stations_from });
    check('metro patch range into neighbour -> 400',
      patchOverlap.status === 400 && patchOverlap.data.error === 'metro_tiers_overlap');

    // 6. train same from/to
    for (const [label, body] of [
        ['same', { route_from: 'قوص', route_to: 'قوص', train_class: 'تحقق', price_egp: 100 }],
        ['spaces', { route_from: ' قوص ', route_to: 'قوص', train_class: 'تحقق٢', price_egp: 100 }]]) {
      const r = await adm('POST', '/api/v1/admin/ticket-prices/trains', body);
      check(`train ${label} from/to -> 400`,
        r.status === 400 && r.data.error === 'route_from_to_same', `${r.status} ${JSON.stringify(r.data)}`);
    }
    const train = await adm('POST', '/api/v1/admin/ticket-prices/trains',
      { route_from: 'قوص', route_to: 'القاهرة', train_class: 'تحقق', price_egp: 100 });
    check('train different from/to -> 201', train.status === 201, train.status);
    const trainPatch = await adm('PATCH',
      `/api/v1/admin/ticket-prices/trains/${train.data.train_price.id}`, { route_to: 'قوص' });
    check('train patch route_to = route_from -> 400',
      trainPatch.status === 400 && trainPatch.data.error === 'route_from_to_same');

    // 7. driver trips_count strict
    for (const [label, trips] of [['negative', -5], ['text', 'many'],
        ['float', 1.5], ['null', null], ['object', {}]]) {
      const r = await adm('POST', '/api/v1/drivers',
        { name: 'x', vehicle_type_key: 'tuk-tuk', trips_count: trips });
      check(`admin-create trips_count ${label} -> 400`,
        r.status === 400 && r.data.error === 'trips_count_invalid', `${r.status} ${JSON.stringify(r.data)}`);
    }
    const capTrips = await adm('POST', '/api/v1/drivers',
      { name: 'كابتن رحلات', vehicle_type_key: 'tuk-tuk', trips_count: 25 });
    check('admin-create trips_count 25 -> 201 stored',
      capTrips.status === 201 && capTrips.data.driver.trips_count === 25,
      JSON.stringify(capTrips.data).slice(0, 160));
    const regBad = await j('POST', '/api/v1/drivers/register',
      { name: 'x', phone: '01012345002', vehicle_type: 'tuk-tuk', trips_count: -1 });
    check('captain register trips_count negative -> 400',
      regBad.status === 400 && regBad.data.error === 'trips_count_invalid', regBad.status);
  } finally {
    child.kill('SIGKILL');
  }
  console.log(`\nvalidation-chaos-fixes: ${pass} pass / ${fail} fail`);
  if (fail) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
