// Suggestions 11/12/14/15: peak-time demand alerts (admin patterns +
// live demand), discount coupons (admin CRUD + redemption rules + fare
// application), mutual rider<->captain blocks (never matched), and admin
// demand statistics by Cairo hour/place/section. REQUIRE_AUTH=true.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 34693;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-growth-test-'));
const env = { ...process.env, PORT: String(PORT), DB_PATH: join(tmp, 'test.db'),
  REQUIRE_AUTH: 'true', ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };
let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function j(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: r.status, data };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const adminH = bearer('test-admin-token');
const QUS = { lat: 25.9157, lng: 32.7630 };
const near = (d) => ({ lat: QUS.lat + d, lng: QUS.lng });
async function boot() {
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return child; } catch {}
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs.slice(-800));
}
let phoneSeq = 20000000;
async function rider(name) {
  const phone = `010${phoneSeq++}`;
  const reg = await j('POST', '/api/v1/auth/register', { name, phone });
  return { id: reg.data.rider.id, h: bearer(reg.data.token), phone };
}
async function captain(vehicle, dLat) {
  const phone = `011${phoneSeq++}`;
  const reg = await j('POST', '/api/v1/drivers/register',
    { name: `كابتن ${vehicle} ${phoneSeq}`, phone, vehicle_type: vehicle,
      tier: 'unverified', documents: {} });
  const id = reg.data.driver.id, h = bearer(reg.data.token);
  await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
  await j('POST', `/api/v1/drivers/${id}/online`, { online: true, ...near(dLat) }, h);
  return { id, h, phone };
}
const tripBody = (kind, vehicle, extra = {}) => ({ kind,
  vehicle_type_key: vehicle, from_name: 'قوص', from_lat: QUS.lat,
  from_lng: QUS.lng, to_name: 'المحطة', to_lat: QUS.lat + 0.01,
  to_lng: QUS.lng, distance_km: 2, ...extra });
function cairoNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB',
    { timeZone: 'Africa/Cairo', weekday: 'short', year: 'numeric',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      hourCycle: 'h23' }).formatToParts(new Date())
    .map((p) => [p.type, p.value]));
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { date: `${parts.year}-${parts.month}-${parts.day}`,
    day: days[parts.weekday],
    minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute) };
}
const hhmm = (mins) => {
  const m = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

async function main() {
  console.log('Buraq growth suggestions 11/12/14/15 test');
  let child = await boot();
  try {
    const tuk = await captain('tuk-tuk', 0.002);
    const tri = await captain('tricycle', 0.002);
    const micro = await captain('microbus', 0.002);
    const r1 = await rider('راكب أول');

    // ---- 12: coupon admin CRUD + validation ----
    const noAdmin = await j('POST', '/api/v1/admin/coupons',
      { code: 'X1X', discount_value: 10 }, r1.h);
    check('coupon create is admin-only', noAdmin.status === 403);
    const badPct = await j('POST', '/api/v1/admin/coupons',
      { code: 'BADPCT', discount_type: 'percent', discount_value: 150 }, adminH);
    check('percent >100 rejected', badPct.status === 400);
    const first = await j('POST', '/api/v1/admin/coupons', {
      code: 'first50', title_ar: 'خصم أول مشوار', discount_type: 'percent',
      discount_value: 50, max_discount_egp: 10, first_ride_only: true,
      usage_limit_per_rider: 5, kinds: ['ride'] }, adminH);
    check('admin creates first-ride coupon (code normalised)',
      first.status === 201 && first.data.coupon.code === 'FIRST50' &&
      first.data.coupon.state === 'active', JSON.stringify(first.data));
    const dup = await j('POST', '/api/v1/admin/coupons',
      { code: 'FIRST50', discount_value: 5 }, adminH);
    check('duplicate code 409', dup.status === 409 && dup.data.error === 'coupon_code_exists');
    const preview = await j('POST', '/api/v1/coupons/validate',
      { code: 'FIRST50', kind: 'ride', vehicle_type_key: 'tuk-tuk', fare_egp: 40 }, r1.h);
    check('validate preview: 50% of 40 capped at 10, payable 30',
      preview.data.valid === true && preview.data.discount_egp === 10 &&
      preview.data.payable_egp === 30, JSON.stringify(preview.data));
    const avail1 = await j('GET', '/api/v1/coupons/available?kind=ride', undefined, r1.h);
    check('available list shows first-ride coupon to new rider',
      avail1.data.coupons.some((c) => c.code === 'FIRST50'));

    // First ride: fare 10 + 15*2 = 40 gross, payable 30, redeemed.
    const t1 = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'FIRST50' }), r1.h);
    check('trip fare stays gross 40, discount 10, payable 30, reserved',
      t1.status === 201 && t1.data.trip.fare === 40 &&
      t1.data.trip.discount_egp === 10 && t1.data.trip.payable_egp === 30 &&
      t1.data.trip.coupon.status === 'reserved' &&
      t1.data.trip.current_offer_driver_id === tuk.id,
      JSON.stringify(t1.data.trip).slice(0, 300));
    await j('POST', `/api/v1/trips/${t1.data.trip.id}/offer/respond`,
      { driver_id: tuk.id, decision: 'accept' }, tuk.h);
    for (const s of ['en_route','arrived','boarded']) await j('POST', `/api/v1/trips/${t1.data.trip.id}/progress`, { status: s }, tuk.h);
    await j('POST', `/api/v1/trips/${t1.data.trip.id}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, r1.h);
    await j('POST', `/api/v1/trips/${t1.data.trip.id}/progress`,
      { status: 'completed' }, tuk.h);
    const done1 = await j('POST', `/api/v1/trips/${t1.data.trip.id}/confirmations`,
      { kind: 'completed', answer: 'yes' }, r1.h);
    check('completion redeems the coupon',
      done1.data.trip.coupon.status === 'redeemed' &&
      done1.data.trip.payable_egp === 30);
    const earn = await j('GET', '/api/v1/drivers/me/earnings', undefined, tuk.h);
    check('captain earnings count cash payable (30, not gross 40)',
      earn.data.earnings.total.total_egp === 30, JSON.stringify(earn.data));
    const second = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'FIRST50' }), r1.h);
    check('first-ride coupon refused after a completed trip',
      second.status === 400 && second.data.error === 'coupon_first_ride_only',
      JSON.stringify(second.data));
    const availAfter = await j('GET', '/api/v1/coupons/available?kind=ride', undefined, r1.h);
    check('available list hides first-ride coupon after first ride',
      !availAfter.data.coupons.some((c) => c.code === 'FIRST50'));

    // Rules: expired / min fare / kind / total limit.
    await j('POST', '/api/v1/admin/coupons', { code: 'OLD10', discount_value: 10,
      ends_at: '2020-01-01' }, adminH);
    const expired = await j('POST', '/api/v1/coupons/validate',
      { code: 'OLD10', kind: 'ride', fare_egp: 50 }, r1.h);
    check('expired coupon refused', expired.data.error === 'coupon_expired');
    await j('POST', '/api/v1/admin/coupons', { code: 'BIGMIN', discount_value: 10,
      min_fare_egp: 100, kinds: ['ride'] }, adminH);
    const minFare = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'BIGMIN' }), r1.h);
    check('min-fare coupon refused on a 40 EGP fare',
      minFare.status === 400 && minFare.data.error === 'coupon_min_fare_not_met');
    await j('POST', '/api/v1/admin/coupons', { code: 'ORDERONLY',
      discount_type: 'fixed', discount_value: 5, kinds: ['order'] }, adminH);
    const kindBad = await j('POST', '/api/v1/coupons/validate',
      { code: 'ORDERONLY', kind: 'ride', fare_egp: 40 }, r1.h);
    check('kind-restricted coupon refused for rides',
      kindBad.data.error === 'coupon_kind_not_eligible');
    await j('POST', '/api/v1/admin/coupons', { code: 'ONLYONE',
      discount_type: 'fixed', discount_value: 5, usage_limit_total: 1,
      usage_limit_per_rider: 5, kinds: ['ride'] }, adminH);
    const rHold = await rider('راكب حاجز');
    const holdTrip = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'ONLYONE' }), rHold.h);
    const exhausted = await j('POST', '/api/v1/coupons/validate',
      { code: 'ONLYONE', kind: 'ride', fare_egp: 40 }, r1.h);
    check('total usage limit counts a live reservation',
      holdTrip.status === 201 && exhausted.data.error === 'coupon_usage_exhausted');
    await j('POST', `/api/v1/trips/${holdTrip.data.trip.id}/cancel`, {}, rHold.h);
    const afterRelease = await j('POST', '/api/v1/coupons/validate',
      { code: 'ONLYONE', kind: 'ride', fare_egp: 40 }, r1.h);
    check('cancelling releases the hold (limit free again)',
      afterRelease.data.valid === true);

    // Cancel release + per-rider limit.
    await j('POST', '/api/v1/admin/coupons', { code: 'FIVEOFF',
      discount_type: 'fixed', discount_value: 5, kinds: ['ride'] }, adminH);
    const r2 = await rider('راكب تاني');
    const cTrip = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'FIVEOFF' }), r2.h);
    await j('POST', `/api/v1/trips/${cTrip.data.trip.id}/cancel`, {}, r2.h);
    const cTrip2 = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'FIVEOFF' }), r2.h);
    check('per-rider limit 1 does not burn on cancel; reuse works',
      cTrip2.status === 201 && cTrip2.data.trip.payable_egp === 35,
      JSON.stringify(cTrip2.data).slice(0, 200));
    await j('POST', `/api/v1/trips/${cTrip2.data.trip.id}/cancel`, {}, r2.h);

    // no_driver release + retry re-hold.
    await j('POST', '/api/v1/admin/coupons', { code: 'RETRY5',
      discount_type: 'fixed', discount_value: 5, kinds: ['ride'] }, adminH);
    const r3 = await rider('راكب ملاكي');
    const noDrv = await j('POST', '/api/v1/trips',
      tripBody('ride', 'private-car', { coupon_code: 'RETRY5' }), r3.h);
    check('no_driver releases the coupon hold',
      noDrv.data.trip.status === 'no_driver' &&
      noDrv.data.trip.coupon.status === 'released',
      JSON.stringify(noDrv.data.trip).slice(0, 250));
    const car = await captain('private-car', 0.002);
    const retry = await j('POST', `/api/v1/trips/${noDrv.data.trip.id}/retry-offer`,
      {}, r3.h);
    check('retry-offer re-holds the coupon and offers the captain',
      retry.data.trip.status === 'offered' &&
      retry.data.trip.current_offer_driver_id === car.id &&
      retry.data.trip.coupon.status === 'reserved' &&
      retry.data.coupon_retry.reactivated === true,
      JSON.stringify(retry.data).slice(0, 300));
    await j('POST', `/api/v1/trips/${noDrv.data.trip.id}/cancel`, {}, r3.h);

    // Shipping coupon applies to the accepted owner quote.
    await j('POST', '/api/v1/admin/coupons', { code: 'SHIP10',
      discount_type: 'percent', discount_value: 10, kinds: ['shipping'] }, adminH);
    const r4 = await rider('راكب شحن');
    const ship = await j('POST', '/api/v1/trips', tripBody('shipping', 'tricycle',
      { cargo_description: 'كرتونة', cargo_type: 'بضاعة', weight_kg: 20,
        coupon_code: 'SHIP10' }), r4.h);
    check('shipping coupon reserved with pending fare',
      ship.status === 201 && ship.data.trip.coupon.status === 'reserved' &&
      ship.data.trip.coupon.pending_fare === true,
      JSON.stringify(ship.data.trip).slice(0, 250));
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/quote`,
      { driver_id: tri.id, quote_price: 100 }, tri.h);
    const shipAccept = await j('POST',
      `/api/v1/trips/${ship.data.trip.id}/quote/respond`,
      { decision: 'accept' }, r4.h);
    check('accepted quote 100 -> discount 10, payable 90',
      shipAccept.data.trip.fare === 100 &&
      shipAccept.data.trip.discount_egp === 10 &&
      shipAccept.data.trip.payable_egp === 90,
      JSON.stringify(shipAccept.data.trip).slice(0, 250));
    for (const s of ['en_route','arrived','boarded']) await j('POST', `/api/v1/trips/${ship.data.trip.id}/progress`, { status: s }, tri.h);
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/confirmations`,
      { kind: 'loaded', answer: 'yes' }, r4.h);
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/progress`,
      { status: 'completed' }, tri.h);
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/confirmations`,
      { kind: 'delivered', answer: 'yes' }, r4.h);

    // Shared coupon discounts one seat's share and re-caps on join.
    await j('POST', '/api/v1/admin/coupons', { code: 'SHARE20',
      discount_type: 'fixed', discount_value: 20, kinds: ['shared'] }, adminH);
    const r5 = await rider('راكب مشترك');
    const seat1 = await j('POST', '/api/v1/shared/request',
      { ...tripBody('shared', 'microbus'), driver_id: micro.id,
        coupon_code: 'SHARE20' }, r5.h);
    check('shared solo share 55 -> payable 35 with fixed 20 coupon',
      seat1.status === 201 && seat1.data.trip.per_passenger === 55 &&
      seat1.data.payable_egp === 35, JSON.stringify(seat1.data).slice(0, 300));
    const r6 = await rider('راكب مشترك تاني');
    await j('POST', '/api/v1/shared/request',
      { ...tripBody('shared', 'microbus'), driver_id: micro.id }, r6.h);
    const seat1After = await j('GET', `/api/v1/trips/${seat1.data.trip.id}`,
      undefined, r5.h);
    check('second seat halves share to 27.5; coupon re-caps payable to 7.5',
      seat1After.data.trip.per_passenger === 27.5 &&
      seat1After.data.trip.discount_egp === 20 &&
      seat1After.data.trip.payable_egp === 7.5,
      JSON.stringify(seat1After.data.trip).slice(0, 300));
    const seats = await j('GET', '/api/v1/trips?status=requested', undefined, adminH);
    for (const t of seats.data.trips.filter((x) => x.kind === 'shared')) {
      await j('POST', `/api/v1/trips/${t.id}/cancel`, {}, adminH);
    }

    // Coupon PATCH + soft DELETE.
    const patch = await j('PATCH', `/api/v1/admin/coupons/${first.data.coupon.id}`,
      { title_ar: 'أول مشوار عندنا' }, adminH);
    check('admin patches coupon', patch.data.coupon.title_ar === 'أول مشوار عندنا');
    const delCoupon = await j('DELETE', '/api/v1/admin/coupons/BIGMIN', undefined, adminH);
    const goneValidate = await j('POST', '/api/v1/coupons/validate',
      { code: 'BIGMIN', kind: 'ride', fare_egp: 200 }, r1.h);
    check('soft-deleted coupon no longer validates',
      delCoupon.data.deleted === true &&
      goneValidate.data.error === 'coupon_not_found');
    const redemptions = await j('GET',
      `/api/v1/admin/coupons/${first.data.coupon.id}/redemptions`, undefined, adminH);
    check('admin sees redemption history',
      redemptions.data.redemptions.length === 1 &&
      redemptions.data.redemptions[0].status === 'redeemed' &&
      redemptions.data.coupon.redeemed_count === 1);

    // ---- 14: mutual blocks ----
    const tukA = await captain('tuk-tuk', 0.0005);
    const tukB = await captain('tuk-tuk', 0.004);
    const r7 = await rider('راكب حظر');
    const blockA = await j('POST', '/api/v1/blocks', { driver_id: tukA.id }, r7.h);
    check('rider blocks nearest captain (no phone in view)',
      blockA.status === 201 && blockA.data.block.blocked_id === tukA.id &&
      !JSON.stringify(blockA.data).includes(tukA.phone));
    const blockAgain = await j('POST', '/api/v1/blocks', { driver_id: tukA.id }, r7.h);
    check('re-block is idempotent', blockAgain.status === 200 &&
      blockAgain.data.created === false);
    const tripBlocked = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk'), r7.h);
    check('dispatch skips blocked nearest captain',
      tripBlocked.data.trip.current_offer_driver_id !== tukA.id &&
      tripBlocked.data.trip.status === 'offered',
      JSON.stringify(tripBlocked.data.trip).slice(0, 200));
    const offeredId = tripBlocked.data.trip.current_offer_driver_id;
    const offeredCaptain = offeredId === tukB.id ? tukB : tuk;
    const capBlock = await j('POST', '/api/v1/blocks', { rider_id: r7.id },
      offeredCaptain.h);
    check('captain blocking rider passes his pending offer on',
      capBlock.status === 201 && capBlock.data.passed_offers === 1,
      JSON.stringify(capBlock.data));
    const afterPass = await j('GET', `/api/v1/trips/${tripBlocked.data.trip.id}`,
      undefined, r7.h);
    check('offer moved to a captain who is not in a blocked pair',
      afterPass.data.trip.current_offer_driver_id !== offeredId &&
      afterPass.data.trip.current_offer_driver_id !== tukA.id);
    await j('POST', `/api/v1/trips/${tripBlocked.data.trip.id}/cancel`, {}, r7.h);
    const availBlocked = await j('GET',
      '/api/v1/availability?kind=ride', undefined, r7.h);
    const tukAvail = availBlocked.data.availability.find((a) => a.type === 'tuk-tuk');
    const availAnon = await j('GET', '/api/v1/availability?kind=ride');
    const tukAvailAnon = availAnon.data.availability.find((a) => a.type === 'tuk-tuk');
    check('availability for blocking rider excludes both blocked captains',
      tukAvail.online_count === tukAvailAnon.online_count - 2,
      `${tukAvail.online_count} vs anon ${tukAvailAnon.online_count}`);
    check('availability carries peak_alerts + demand snapshot',
      Array.isArray(availBlocked.data.peak_alerts) &&
      typeof availBlocked.data.demand.online_captains === 'number');
    const myBlocks = await j('GET', '/api/v1/blocks', undefined, r7.h);
    check('my blocks list + blocked-by-others count (no names of blockers)',
      myBlocks.data.blocks.length === 1 &&
      myBlocks.data.blocked_by_others_count === 1);
    const unblock = await j('POST', '/api/v1/blocks/unblock',
      { driver_id: tukA.id }, r7.h);
    check('rider unblocks captain', unblock.data.unblocked === true);
    const tripAfterUnblock = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk'), r7.h);
    check('after unblock, nearest captain is offered again (other block holds)',
      tripAfterUnblock.data.trip.current_offer_driver_id === tukA.id,
      JSON.stringify(tripAfterUnblock.data.trip).slice(0, 200));
    await j('POST', `/api/v1/trips/${tripAfterUnblock.data.trip.id}/cancel`, {}, r7.h);
    // Shared matching respects blocks too.
    const r8 = await rider('راكب ميكروباص');
    await j('POST', '/api/v1/blocks', { rider_id: r8.id }, micro.h);
    const sharedVehicles = await j('GET', '/api/v1/shared/vehicles', undefined, r8.h);
    check('shared vehicles hide a captain who blocked the rider',
      !sharedVehicles.data.vehicles.some((v) => v.driver.id === micro.id));
    const sharedBlocked = await j('POST', '/api/v1/shared/request',
      { ...tripBody('shared', 'microbus'), driver_id: micro.id }, r8.h);
    check('shared seat with blocked captain refused generically',
      sharedBlocked.status === 400 &&
      sharedBlocked.data.error === 'driver_not_available');
    const adminBlocks = await j('GET', '/api/v1/admin/blocks', undefined, adminH);
    check('admin lists blocks with both names',
      adminBlocks.data.blocks.length >= 2 &&
      adminBlocks.data.blocks.every((b) => b.blocker_name && b.blocked_name));
    const microBlock = adminBlocks.data.blocks.find(
      (b) => b.blocker_id === micro.id && b.blocked_id === r8.id);
    const adminUnblock = await j('DELETE',
      `/api/v1/admin/blocks/${microBlock.id}`, undefined, adminH);
    check('admin can remove a block', adminUnblock.data.deleted === true);

    // ---- 11: peak patterns + alerts ----
    const patterns = await j('GET', '/api/v1/admin/peak-patterns', undefined, adminH);
    const defaults = patterns.data.patterns.filter((p) => p.source === 'default_qus');
    check('Qus default peak patterns seeded (4, editable)',
      defaults.length === 4 && defaults.every((p) => p.region_id),
      JSON.stringify(defaults.map((p) => p.name_ar)));
    const cn = cairoNow();
    const startMins = cn.minutes - 10;
    const startDay = startMins < 0 ? (cn.day + 6) % 7 : cn.day;
    const nowPattern = await j('POST', '/api/v1/admin/peak-patterns', {
      name_ar: 'ذروة دلوقتي للتجربة', message_ar: 'طلبات كتير دلوقتي',
      days_of_week: [startDay], start_time: hhmm(startMins),
      end_time: hhmm(cn.minutes + 50), lead_minutes: 30, level: 'high' }, adminH);
    check('admin creates a peak pattern', nowPattern.status === 201);
    const upcomingPattern = await j('POST', '/api/v1/admin/peak-patterns', {
      name_ar: 'ذروة جاية للتجربة', days_of_week: [cn.day, (cn.day + 1) % 7],
      start_time: hhmm(cn.minutes + 120), end_time: hhmm(cn.minutes + 180),
      lead_minutes: 45 }, adminH);
    const alerts = await j('GET', '/api/v1/peak-alerts', undefined, r1.h);
    const activeNow = alerts.data.active_alerts.find(
      (a) => a.id === nowPattern.data.pattern.id);
    check('peak-alerts: pattern covering now is active in_peak with demand',
      !!activeNow && activeNow.state.phase === 'in_peak' &&
      typeof activeNow.demand.trips_last_60m === 'number' &&
      activeNow.demand.trips_last_60m >= 5,
      JSON.stringify(alerts.data.active_alerts.map((a) => a.name_ar)));
    check('peak-alerts: upcoming pattern listed with starts_in',
      alerts.data.upcoming_alerts.some(
        (a) => a.id === upcomingPattern.data.pattern.id &&
          a.state.starts_in_minutes > 60));
    check('peak-alerts timezone is Africa/Cairo',
      alerts.data.timezone === 'Africa/Cairo' && !!alerts.data.now_cairo);
    const badWindow = await j('POST', '/api/v1/admin/peak-patterns',
      { name_ar: 'غلط', start_time: '10:00', end_time: '10:00' }, adminH);
    check('zero-length peak window rejected', badWindow.status === 400);
    const disable = await j('PATCH',
      `/api/v1/admin/peak-patterns/${nowPattern.data.pattern.id}`,
      { is_active: false }, adminH);
    const alertsAfter = await j('GET', '/api/v1/peak-alerts', undefined, r1.h);
    check('disabled pattern leaves active alerts',
      disable.data.pattern.is_active === 0 &&
      !alertsAfter.data.active_alerts.some(
        (a) => a.id === nowPattern.data.pattern.id));
    const delPattern = await j('DELETE',
      `/api/v1/admin/peak-patterns/${upcomingPattern.data.pattern.id}`,
      undefined, adminH);
    check('admin deletes a peak pattern', delPattern.data.deleted === true);
    const peakNoAdmin = await j('POST', '/api/v1/admin/peak-patterns',
      { name_ar: 'x', start_time: '01:00', end_time: '02:00' }, r1.h);
    check('peak pattern writes are admin-only', peakNoAdmin.status === 403);

    // ---- 15: admin statistics ----
    const stats = await j('GET', '/api/v1/admin/statistics', undefined, adminH);
    const hourSum = stats.data.demand_by_hour.reduce((a, h) => a + h.trips, 0);
    check('statistics totals = sum of Cairo hour buckets',
      stats.data.totals.trips >= 10 && hourSum === stats.data.totals.trips &&
      stats.data.demand_by_hour.length === 24);
    check('statistics by section covers ride/shipping/shared',
      ['ride', 'shipping', 'shared'].every((k) =>
        stats.data.by_section.some((s) => s.kind === k && s.trips > 0)));
    check('statistics top pickup place is قوص with route demand',
      stats.data.top_pickup_places[0]?.place === 'قوص' &&
      stats.data.top_routes.some((r) => r.from_name === 'قوص'));
    check('statistics revenue uses payable + coupon discount totals',
      stats.data.totals.completed >= 2 &&
      stats.data.coupons.redeemed >= 2 &&
      stats.data.coupons.discount_total_egp >= 20 &&
      stats.data.totals.discount_egp >= 20,
      JSON.stringify(stats.data.coupons));
    check('statistics blocks + current demand present',
      stats.data.blocks.total >= 1 &&
      typeof stats.data.current_demand.online_captains === 'number');
    const todayStats = await j('GET',
      `/api/v1/admin/statistics?from=${cn.date}&to=${cn.date}`, undefined, adminH);
    check('statistics Cairo date range includes today trips',
      todayStats.data.totals.trips === stats.data.totals.trips);
    const kindStats = await j('GET', '/api/v1/admin/statistics?kind=shipping',
      undefined, adminH);
    check('statistics kind filter',
      kindStats.data.by_section.length === 1 &&
      kindStats.data.by_section[0].kind === 'shipping');
    const badRange = await j('GET',
      '/api/v1/admin/statistics?from=2026-01-02&to=2026-01-01', undefined, adminH);
    check('statistics reversed range 400', badRange.status === 400);
    const statsNoAdmin = await j('GET', '/api/v1/admin/statistics', undefined, r1.h);
    check('statistics are admin-only', statsNoAdmin.status === 403);

    // Coupon rides along scheduled bookings + captain-cancel re-dispatch.
    const sched = await j('POST', '/api/v1/trips', tripBody('ride', 'tuk-tuk',
      { coupon_code: 'FIVEOFF',
        scheduled_at: new Date(Date.now() + 3600000).toISOString() }), r2.h);
    check('scheduled trip holds coupon while waiting for its time',
      sched.status === 201 && sched.data.trip.status === 'requested' &&
      sched.data.trip.coupon.status === 'reserved' &&
      sched.data.scheduled === true, JSON.stringify(sched.data).slice(0, 250));
    const schedCancel = await j('POST',
      `/api/v1/trips/${sched.data.trip.id}/cancel`,
      { confirm_penalty: true }, r2.h); // inside 1h: penalty confirmed
    check('cancelling a scheduled trip releases its coupon',
      schedCancel.data.trip.coupon.status === 'released');
    const ccTrip = await j('POST', '/api/v1/trips',
      tripBody('ride', 'tuk-tuk', { coupon_code: 'FIVEOFF' }), r2.h);
    const ccOffered = ccTrip.data.trip.current_offer_driver_id;
    const ccCaptain = [tuk, tukA, tukB].find((c) => c.id === ccOffered);
    await j('POST', `/api/v1/trips/${ccTrip.data.trip.id}/offer/respond`,
      { driver_id: ccOffered, decision: 'accept' }, ccCaptain.h);
    const cc = await j('POST', `/api/v1/trips/${ccTrip.data.trip.id}/captain-cancel`,
      { driver_id: ccOffered, reason: 'عطل' }, ccCaptain.h);
    check('captain-cancel terminal both sides releases coupon',
      cc.data.trip.status === 'cancelled' &&
      cc.data.trip.coupon.status === 'released' &&
      cc.data.trip.current_offer_driver_id === null,
      JSON.stringify(cc.data.trip).slice(0, 250));

    // ---- restart persistence ----
    child.kill('SIGKILL'); await sleep(300);
    child = await boot();
    const patterns2 = await j('GET', '/api/v1/admin/peak-patterns', undefined, adminH);
    check('peak defaults not duplicated after restart',
      patterns2.data.patterns.filter((p) => p.source === 'default_qus').length === 4);
    const coupons2 = await j('GET', '/api/v1/admin/coupons', undefined, adminH);
    check('coupons persist after restart with counts',
      coupons2.data.coupons.some((c) => c.code === 'FIRST50' &&
        c.redeemed_count === 1));
    const blocks2 = await j('GET', '/api/v1/admin/blocks', undefined, adminH);
    check('blocks persist after restart', blocks2.data.blocks.length >= 1);
  } finally {
    child.kill('SIGKILL');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
