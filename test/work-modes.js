// Captain work modes (Saleh): passengers / orders / shipping /
// microbus_trips. A captain takes ONE kind of work at a time; the mode is
// persisted on his account, vehicle-compatible only, locked mid-trip, and
// dispatch + availability filter on mode + vehicle together:
//   passengers    = tuk-tuk / motorcycle / private-car  (kind ride)
//   orders        = motorcycle / tricycle               (kind order)
//   shipping      = tricycle / quarter-truck            (kind shipping)
//   microbus_trips= microbus                            (kind shared)
// Runs under REQUIRE_AUTH=true (Saleh's phone config), incl. restarts on
// the same DB (persistence + pre-mode DB migration defaults).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = 34677;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-work-modes-test-'));
const DB_PATH = join(tmp, 'test.db');
const env = { ...process.env, PORT: String(PORT), DB_PATH,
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
const QUS = { lat: 25.9157, lng: 32.7630 };
const near = (dLat) => ({ lat: QUS.lat + dLat, lng: QUS.lng });
const availOf = (data, type) => (data.availability || []).find((a) => a.type === type);

async function boot() {
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return { child, logs: () => logs }; }
    catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs.slice(-500));
}
async function stop(child) {
  child.kill('SIGKILL');
  await sleep(300);
}

async function main() {
  console.log('Buraq captain work modes test');
  let { child } = await boot();
  try {
    // ---- registration defaults + validation ----
    let phoneSeq = 10000000;
    async function register(vehicle, workMode) {
      const phone = `010${phoneSeq++}`;
      const body = { name: `كابتن ${vehicle}`, phone, vehicle_type: vehicle,
        tier: 'unverified', documents: {} };
      if (workMode !== undefined) body.work_mode = workMode;
      const reg = await j('POST', '/api/v1/drivers/register', body);
      return { reg, phone };
    }
    async function captain(vehicle, dLat, workMode) {
      const { reg, phone } = await register(vehicle, workMode);
      const id = reg.data.driver.id, h = bearer(reg.data.token);
      await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
      const on = await j('POST', `/api/v1/drivers/${id}/online`,
        { online: true, ...near(dLat) }, h);
      return { id, h, phone, reg, on };
    }

    const badMode = await register('tuk-tuk', 'orders');
    check('register tuk-tuk in orders mode refused',
      badMode.reg.status === 400 && badMode.reg.data.error === 'work_mode_not_for_vehicle' &&
      JSON.stringify(badMode.reg.data.available_work_modes) === '["passengers"]',
      JSON.stringify(badMode.reg.data));
    const bogusMode = await register('motorcycle', 'flying');
    check('register with unknown mode refused (bad_work_mode)',
      bogusMode.reg.status === 400 && bogusMode.reg.data.error === 'bad_work_mode');

    // motoOrders is NEARER the pickup than motoPass: dispatch must still
    // skip him for a passenger ride (mode beats distance).
    const motoPass = await captain('motorcycle', 0.004);
    const motoOrders = await captain('motorcycle', 0.0005);
    const triShip = await captain('tricycle', 0.004);
    const triOrders = await captain('tricycle', 0.0005);
    const quarter = await captain('quarter-truck', 0.002);
    const micro = await captain('microbus', 0.002);
    const tuk = await captain('tuk-tuk', 0.002);
    const car = await captain('private-car', 0.002);

    check('default modes by vehicle (passengers/shipping/microbus_trips)',
      motoPass.reg.data.driver.work_mode === 'passengers' &&
      triShip.reg.data.driver.work_mode === 'shipping' &&
      quarter.reg.data.driver.work_mode === 'shipping' &&
      micro.reg.data.driver.work_mode === 'microbus_trips' &&
      tuk.reg.data.driver.work_mode === 'passengers' &&
      car.reg.data.driver.work_mode === 'passengers',
      JSON.stringify([motoPass, triShip, quarter, micro].map((c) => c.reg.data.driver.work_mode)));
    check('available_work_modes per vehicle in self view',
      JSON.stringify(motoPass.reg.data.driver.available_work_modes) === '["passengers","orders"]' &&
      JSON.stringify(triShip.reg.data.driver.available_work_modes) === '["orders","shipping"]' &&
      JSON.stringify(micro.reg.data.driver.available_work_modes) === '["microbus_trips"]' &&
      JSON.stringify(quarter.reg.data.driver.available_work_modes) === '["shipping"]');

    // ---- setting the mode ----
    const setOrders = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'orders' }, motoOrders.h);
    check('motorcycle captain sets orders mode',
      setOrders.status === 200 && setOrders.data.work_mode === 'orders' &&
      setOrders.data.driver.work_mode === 'orders' && setOrders.data.work_mode_changed === true,
      JSON.stringify(setOrders.data).slice(0, 250));
    const setTriOrders = await j('POST', `/api/v1/drivers/${triOrders.id}/work-mode`,
      { work_mode: 'orders' }, triOrders.h);
    check('tricycle captain sets orders mode (id endpoint)',
      setTriOrders.status === 200 && setTriOrders.data.driver.work_mode === 'orders');
    const sameMode = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'orders' }, motoOrders.h);
    check('re-sending current mode is a no-op success',
      sameMode.status === 200 && sameMode.data.work_mode_changed === false);
    const incompat = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'shipping' }, motoOrders.h);
    check('motorcycle cannot take shipping mode',
      incompat.status === 400 && incompat.data.error === 'work_mode_not_for_vehicle');
    const bogus = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'flying' }, motoOrders.h);
    check('unknown mode refused (bad_work_mode)',
      bogus.status === 400 && bogus.data.error === 'bad_work_mode');
    const missing = await j('PUT', '/api/v1/drivers/me/work-mode', {}, motoOrders.h);
    check('missing mode refused (work_mode_required)',
      missing.status === 400 && missing.data.error === 'work_mode_required');
    const noAuth = await j('PUT', '/api/v1/drivers/me/work-mode', { work_mode: 'passengers' });
    check('mode change without captain token refused',
      noAuth.status === 401 || noAuth.status === 403, `status=${noAuth.status}`);
    const otherAuth = await j('POST', `/api/v1/drivers/${motoOrders.id}/work-mode`,
      { work_mode: 'passengers' }, motoPass.h);
    check("another captain's token cannot change his mode", otherAuth.status === 403);
    const statusView = await j('GET', '/api/v1/drivers/me/status', undefined, motoOrders.h);
    check('me/status carries work_mode + available modes',
      statusView.data.work_mode === 'orders' &&
      JSON.stringify(statusView.data.available_work_modes) === '["passengers","orders"]');

    // ---- availability reflects mode ----
    const avDefault = await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`);
    const motoAv = availOf(avDefault.data, 'motorcycle');
    const triAv = availOf(avDefault.data, 'tricycle');
    check('default availability: motorcycle counts passengers only, breakdown shown',
      motoAv.online_count === 1 && motoAv.online_total_count === 2 &&
      motoAv.work_modes.passengers === 1 && motoAv.work_modes.orders === 1 &&
      motoAv.work_mode === 'passengers', JSON.stringify(motoAv));
    check('default availability: tricycle counts shipping only, breakdown shown',
      triAv.online_count === 1 && triAv.online_total_count === 2 &&
      triAv.work_modes.shipping === 1 && triAv.work_modes.orders === 1 &&
      triAv.work_mode === 'shipping', JSON.stringify(triAv));
    check('default availability: microbus counts microbus_trips',
      availOf(avDefault.data, 'microbus').online_count === 1 &&
      availOf(avDefault.data, 'microbus').work_modes.microbus_trips === 1);
    const avOrders = await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}&kind=order`);
    check('availability kind=order counts orders captains (moto+tri), not tuk',
      avOrders.data.work_mode === 'orders' &&
      availOf(avOrders.data, 'motorcycle').online_count === 1 &&
      availOf(avOrders.data, 'tricycle').online_count === 1 &&
      availOf(avOrders.data, 'tuk-tuk').online_count === 0 &&
      availOf(avOrders.data, 'quarter-truck').online_count === 0,
      JSON.stringify(avOrders.data.availability));
    check('availability kind=order nearest is the nearer orders captain',
      availOf(avOrders.data, 'motorcycle').nearest_distance_km <
      motoAv.nearest_distance_km,
      `${availOf(avOrders.data, 'motorcycle').nearest_distance_km} vs ${motoAv.nearest_distance_km}`);
    const avShip = await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}&work_mode=shipping`);
    check('availability work_mode=shipping counts tricycle+quarter only',
      availOf(avShip.data, 'tricycle').online_count === 1 &&
      availOf(avShip.data, 'quarter-truck').online_count === 1 &&
      availOf(avShip.data, 'motorcycle').online_count === 0);
    const avBad = await j('GET', '/api/v1/availability?kind=flying');
    check('availability bad kind refused', avBad.status === 400 && avBad.data.error === 'bad_work_mode');
    const driversOrders = await j('GET', '/api/v1/drivers?online=1&work_mode=orders');
    check('public drivers list filters by work_mode',
      driversOrders.data.drivers.length === 2 &&
      driversOrders.data.drivers.every((d) => d.work_mode === 'orders'),
      JSON.stringify(driversOrders.data.drivers.map((d) => d.work_mode)));

    // ---- dispatch filtering + mid-trip lock ----
    const rider = await j('POST', '/api/v1/auth/register',
      { name: 'راكب أوضاع', phone: '01099998888' });
    const riderH = bearer(rider.data.token);
    const tripBody = (kind, vehicle, extra = {}) => ({
      kind, vehicle_type_key: vehicle,
      from_name: 'قوص', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'المحطة', to_lat: QUS.lat + 0.01, to_lng: QUS.lng,
      distance_km: 2, ...extra });
    const cancel = (id) => j('POST', `/api/v1/trips/${id}/cancel`, {}, riderH);

    const ride = await j('POST', '/api/v1/trips', tripBody('ride', 'motorcycle'), riderH);
    check('passenger ride offered to passengers-mode motorcycle (not nearer orders one)',
      ride.status === 201 && ride.data.trip.current_offer_driver_id === motoPass.id,
      JSON.stringify(ride.data.trip).slice(0, 250));
    const lockOffer = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'orders' }, motoPass.h);
    check('mode locked while an offer is pending (409)',
      lockOffer.status === 409 && lockOffer.data.error === 'work_mode_locked_active_trip' &&
      lockOffer.data.active_trip.id === ride.data.trip.id,
      JSON.stringify(lockOffer.data).slice(0, 250));
    const sameDuringOffer = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'passengers' }, motoPass.h);
    check('same mode during offer still a no-op success', sameDuringOffer.status === 200);
    const reject = await j('POST', `/api/v1/trips/${ride.data.trip.id}/offer/respond`,
      { driver_id: motoPass.id, decision: 'reject' }, motoPass.h);
    check('after reject, orders captain is NOT offered the ride (no_driver)',
      reject.data.trip.status === 'no_driver', JSON.stringify(reject.data.trip).slice(0, 200));

    const order = await j('POST', '/api/v1/trips', tripBody('order', 'motorcycle'), riderH);
    check('order offered to orders-mode motorcycle',
      order.status === 201 && order.data.trip.current_offer_driver_id === motoOrders.id,
      JSON.stringify(order.data.trip).slice(0, 250));
    const acceptOrder = await j('POST', `/api/v1/trips/${order.data.trip.id}/offer/respond`,
      { driver_id: motoOrders.id, decision: 'accept' }, motoOrders.h);
    check('orders captain accepts', acceptOrder.data.trip.status === 'accepted');
    const lockTrip = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'passengers' }, motoOrders.h);
    check('mode locked mid-trip (accepted)',
      lockTrip.status === 409 && lockTrip.data.error === 'work_mode_locked_active_trip');
    const lockPresence = await j('PUT', `/api/v1/drivers/${motoOrders.id}/location`,
      { ...near(0.0006), online: true, work_mode: 'passengers' }, motoOrders.h);
    check('presence heartbeat cannot switch mode mid-trip either',
      lockPresence.status === 409 && lockPresence.data.error === 'work_mode_locked_active_trip');
    const hbSame = await j('PUT', `/api/v1/drivers/${motoOrders.id}/location`,
      { ...near(0.0006), online: true, work_mode: 'orders' }, motoOrders.h);
    check('heartbeat carrying current mode works mid-trip', hbSame.status === 200);
    for (const s of ['en_route','arrived','boarded','completed']) await j('POST', `/api/v1/trips/${order.data.trip.id}/progress`, { status: s }, motoOrders.h);
    await j('POST', `/api/v1/trips/${order.data.trip.id}/confirmations`, { kind: 'delivered', answer: 'yes' }, riderH);
    const afterTrip = await j('PUT', '/api/v1/drivers/me/work-mode',
      { work_mode: 'passengers' }, motoOrders.h);
    check('mode change allowed again after trip completes',
      afterTrip.status === 200 && afterTrip.data.work_mode === 'passengers');
    await j('PUT', '/api/v1/drivers/me/work-mode', { work_mode: 'orders' }, motoOrders.h);

    const ship = await j('POST', '/api/v1/trips',
      tripBody('shipping', 'tricycle',
        { cargo_description: 'كرتونة', cargo_type: 'بضاعة', weight_kg: 20 }), riderH);
    check('shipping offered to shipping-mode tricycle (not nearer orders one)',
      ship.status === 201 && ship.data.trip.current_offer_driver_id === triShip.id,
      JSON.stringify(ship.data.trip).slice(0, 250));
    await cancel(ship.data.trip.id);
    const triOrder = await j('POST', '/api/v1/trips', tripBody('order', 'tricycle'), riderH);
    check('tricycle order offered to orders-mode tricycle',
      triOrder.data.trip.current_offer_driver_id === triOrders.id);
    await cancel(triOrder.data.trip.id);
    const shipQ = await j('POST', '/api/v1/trips',
      tripBody('shipping', 'quarter-truck',
        { cargo_description: 'عفش', cargo_type: 'أثاث', weight_kg: 200 }), riderH);
    check('quarter-truck shipping offered to quarter captain',
      shipQ.data.trip.current_offer_driver_id === quarter.id);
    await cancel(shipQ.data.trip.id);
    const shared = await j('POST', '/api/v1/trips', tripBody('shared', 'microbus'), riderH);
    check('shared trip offered to microbus_trips captain',
      shared.data.trip.current_offer_driver_id === micro.id,
      JSON.stringify(shared.data.trip).slice(0, 200));
    await cancel(shared.data.trip.id);
    const sharedVehicles = await j('GET', '/api/v1/shared/vehicles');
    check('shared vehicles lists the microbus_trips captain',
      sharedVehicles.data.vehicles.some((v) => v.driver.id === micro.id &&
        v.driver.work_mode === 'microbus_trips'));
    const seat = await j('POST', '/api/v1/shared/request',
      { driver_id: micro.id, from_lat: QUS.lat, from_lng: QUS.lng,
        to_lat: QUS.lat + 0.02, to_lng: QUS.lng, distance_km: 3 }, riderH);
    check('shared seat reserved on microbus captain',
      seat.status === 201 && seat.data.trip.driver_id === micro.id,
      JSON.stringify(seat.data).slice(0, 200));
    await cancel(seat.data.trip.id);

    // Presence carries a mode switch while idle.
    const presenceSwitch = await j('POST', `/api/v1/drivers/${triOrders.id}/online`,
      { online: true, ...near(0.0005), work_mode: 'shipping' }, triOrders.h);
    check('going online with a mode switches it (idle)',
      presenceSwitch.status === 200 && presenceSwitch.data.driver.work_mode === 'shipping');
    await j('POST', `/api/v1/drivers/${triOrders.id}/online`,
      { online: true, ...near(0.0005), work_mode: 'orders' }, triOrders.h);

    // ---- persistence across restart ----
    await stop(child);
    ({ child } = await boot());
    const afterRestart = await j('GET', '/api/v1/drivers/me/status', undefined, motoOrders.h);
    check('work mode persisted across server restart',
      afterRestart.data.work_mode === 'orders' &&
      afterRestart.data.driver.work_mode === 'orders',
      JSON.stringify(afterRestart.data).slice(0, 200));
    const relogin = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن motorcycle', phone: motoOrders.phone,
        vehicle_type: 'motorcycle', tier: 'unverified', documents: {} });
    check('re-register/login returns persisted mode',
      relogin.status === 200 && relogin.data.driver.work_mode === 'orders');

    // Vehicle change: mode kept when compatible, reset when not.
    await j('POST', `/api/v1/drivers/${motoOrders.id}/online`, { online: false }, motoOrders.h);
    const vc1 = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'tricycle', tier: 'unverified', documents: {} }, motoOrders.h);
    const vc1Approve = await j('POST',
      `/api/v1/admin/vehicle-changes/${vc1.data.vehicle_change.id}/approve`, {}, adminH);
    check('vehicle change motorcycle->tricycle keeps orders mode',
      vc1Approve.data.driver.vehicle_type_key === 'tricycle' &&
      vc1Approve.data.driver.work_mode === 'orders',
      JSON.stringify(vc1Approve.data.driver).slice(0, 200));
    const vc2 = await j('POST', '/api/v1/drivers/me/vehicle-change',
      { vehicle_type: 'tuk-tuk', tier: 'unverified', documents: {} }, motoOrders.h);
    const vc2Approve = await j('POST',
      `/api/v1/admin/vehicle-changes/${vc2.data.vehicle_change.id}/approve`, {}, adminH);
    check('vehicle change tricycle->tuk-tuk resets mode to passengers',
      vc2Approve.data.driver.vehicle_type_key === 'tuk-tuk' &&
      vc2Approve.data.driver.work_mode === 'passengers');

    // ---- pre-mode DB migration: no work_mode column at all ----
    await stop(child);
    const raw = new DatabaseSync(DB_PATH);
    raw.exec('ALTER TABLE drivers DROP COLUMN work_mode');
    raw.close();
    ({ child } = await boot());
    const migTri = await j('GET', '/api/v1/drivers/me/status', undefined, triShip.h);
    const migMicro = await j('GET', '/api/v1/drivers/me/status', undefined, micro.h);
    const migMoto = await j('GET', '/api/v1/drivers/me/status', undefined, motoPass.h);
    check('pre-mode DB boots with vehicle default modes',
      migTri.data.work_mode === 'shipping' &&
      migMicro.data.work_mode === 'microbus_trips' &&
      migMoto.data.work_mode === 'passengers',
      JSON.stringify([migTri.data.work_mode, migMicro.data.work_mode, migMoto.data.work_mode]));

    // Incompatible stored mode is corrected on boot; valid choice kept.
    await stop(child);
    const raw2 = new DatabaseSync(DB_PATH);
    raw2.prepare("UPDATE drivers SET work_mode='shipping' WHERE id=?").run(motoPass.id);
    raw2.prepare("UPDATE drivers SET work_mode='orders' WHERE id=?").run(triShip.id);
    raw2.close();
    ({ child } = await boot());
    const fixedMoto = await j('GET', '/api/v1/drivers/me/status', undefined, motoPass.h);
    const keptTri = await j('GET', '/api/v1/drivers/me/status', undefined, triShip.h);
    check('boot migration corrects incompatible mode, keeps valid choice',
      fixedMoto.data.work_mode === 'passengers' && keptTri.data.work_mode === 'orders',
      JSON.stringify([fixedMoto.data.work_mode, keptTri.data.work_mode]));
  } finally {
    await stop(child);
  }
  console.log(`work-modes: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
