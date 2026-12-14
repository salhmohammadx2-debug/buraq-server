// Availability / presence region (Saleh's self-show bug): a captain who
// registers with no region_id (the app sends none — registration defaults
// to the pilot markaz Qus), is approved, and goes online in Cairo must
// appear in Cairo availability — queried by governorate AND by markaz id
// (the rider app may send either) — and must receive a Cairo trip offer.
// Presence (online/location heartbeat) derives his region from GPS.
// Runs under REQUIRE_AUTH=true (Saleh's phone config).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34571;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-avail-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };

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
const CAIRO = { lat: 30.0444, lng: 31.2357 };
const availCount = (data, type) =>
  (data.availability || []).find((a) => a.type === type)?.online_count;

async function main() {
  console.log('Buraq availability region test');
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

    // Admin activates Cairo governorate (cascade activates its markazes).
    const act = await j('PUT', '/api/v1/admin/regions/gov%3Acairo', { is_active: 1 }, adminH);
    check('Cairo governorate activated with cascade', act.status === 200 && act.data.cascaded > 0,
      JSON.stringify(act.data).slice(0, 200));

    // Captain registers exactly like the app: no region_id at all.
    const cap = await j('POST', '/api/v1/drivers/register', {
      name: 'كابتن القاهرة', phone: '01055556666', vehicle_type: 'tuk-tuk',
      tier: 'unverified', documents: {},
    });
    check('register pending, region defaults to pilot Qus',
      cap.status === 201 && cap.data.driver.status === 'pending' &&
      /^markaz:qena:/.test(cap.data.driver.region_id || ''),
      JSON.stringify(cap.data.driver).slice(0, 250));
    const capId = cap.data.driver.id, capH = bearer(cap.data.token);
    const appr = await j('POST', `/api/v1/admin/drivers/${capId}/approve`, {}, adminH);
    check('admin approves captain', appr.status === 200 && appr.data.driver.status === 'approved');

    // Goes online in Cairo: presence must move his region to Cairo.
    const on = await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, ...CAIRO }, capH);
    check('go online in Cairo sets region from GPS (gov:cairo)',
      on.status === 200 && on.data.driver.online === 1 &&
      on.data.driver.region_id === 'gov:cairo' && !!on.data.driver.location_updated_at,
      JSON.stringify(on.data.driver).slice(0, 300));

    // Rider availability: governorate id AND markaz id both see him.
    const avGov = await j('GET',
      `/api/v1/availability?lat=${CAIRO.lat}&lng=${CAIRO.lng}&region_id=gov%3Acairo`);
    check('availability by governorate shows his type count>=1',
      availCount(avGov.data, 'tuk-tuk') >= 1, JSON.stringify(avGov.data.availability));
    const avMarkaz = await j('GET',
      `/api/v1/availability?lat=${CAIRO.lat}&lng=${CAIRO.lng}&region_id=markaz%3Acairo%3A2`);
    check('availability by Cairo markaz id shows his type count>=1',
      availCount(avMarkaz.data, 'tuk-tuk') >= 1, JSON.stringify(avMarkaz.data.availability));
    const tuk = (avMarkaz.data.availability || []).find((a) => a.type === 'tuk-tuk');
    check('nearest ETA present for the available type',
      tuk && tuk.nearest_eta_min >= 1 && tuk.nearest_distance_km != null,
      JSON.stringify(tuk));

    // Heartbeat location update keeps him present + in region.
    const hb = await j('PUT', `/api/v1/drivers/${capId}/location`,
      { lat: 30.05, lng: 31.24, online: true }, capH);
    check('heartbeat keeps online + Cairo region',
      hb.status === 200 && hb.data.driver.online === 1 &&
      hb.data.driver.region_id === 'gov:cairo');

    // Rider orders in Cairo (markaz region id, like the rider app sends):
    // the offer must reach this captain, and he can accept.
    const rider = await j('POST', '/api/v1/auth/register',
      { name: 'راكب تجربة', phone: '01077778888' });
    check('rider registers', rider.status === 201 && !!rider.data.token,
      JSON.stringify(rider.data).slice(0, 200));
    const trip = await j('POST', '/api/v1/trips', {
      kind: 'ride', vehicle_type_key: 'tuk-tuk', region_id: 'markaz:cairo:2',
      from_name: 'التحرير', from_lat: CAIRO.lat, from_lng: CAIRO.lng,
      to_name: 'رمسيس', to_lat: 30.06, to_lng: 31.25, distance_km: 3,
    }, bearer(rider.data.token));
    check('Cairo trip offered to the online captain (not no_driver)',
      trip.status === 201 && trip.data.trip.status === 'offered' &&
      trip.data.trip.current_offer_driver_id === capId,
      JSON.stringify(trip.data).slice(0, 300));
    const accept = await j('POST', `/api/v1/trips/${trip.data.trip.id}/offer/respond`,
      { driver_id: capId, decision: 'accept' }, capH);
    check('captain accepts the offer',
      accept.status === 200 && accept.data.trip.status === 'accepted' &&
      accept.data.trip.driver_id === capId,
      JSON.stringify(accept.data).slice(0, 300));

    // Stale pilot region_id with Cairo coords (rider app before its GPS
    // region match lands): the point wins, captain still shows.
    const avStale = await j('GET',
      `/api/v1/availability?lat=${CAIRO.lat}&lng=${CAIRO.lng}&region_id=markaz%3Aqena%3A1`);
    check('stale Qus region_id + Cairo point still shows captain',
      availCount(avStale.data, 'tuk-tuk') >= 1 && avStale.data.region_id === 'gov:cairo',
      JSON.stringify(avStale.data).slice(0, 250));

    // Going offline removes him from availability honestly.
    const off = await j('POST', `/api/v1/drivers/${capId}/online`, { online: false }, capH);
    check('go offline recorded', off.status === 200 && off.data.driver.online === 0);
    const avOff = await j('GET',
      `/api/v1/availability?lat=${CAIRO.lat}&lng=${CAIRO.lng}&region_id=gov%3Acairo`);
    check('offline captain no longer counted', availCount(avOff.data, 'tuk-tuk') === 0);

    // Qus pilot still works: presence in Qus lands on the Qus markaz.
    const onQus = await j('POST', `/api/v1/drivers/${capId}/online`,
      { online: true, lat: 25.9157, lng: 32.7630 }, capH);
    check('presence in Qus derives the Qus markaz region',
      onQus.status === 200 && /^markaz:qena:/.test(onQus.data.driver.region_id || ''),
      JSON.stringify(onQus.data.driver).slice(0, 250));
    const avQus = await j('GET',
      `/api/v1/availability?lat=25.9157&lng=32.7630&region_id=${encodeURIComponent(onQus.data.driver.region_id)}`);
    check('Qus availability shows him', availCount(avQus.data, 'tuk-tuk') >= 1);
  } finally {
    child.kill('SIGKILL');
  }
  console.log(`availability-region: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
