// Rider orders (Saleh, 2026-12-14): free-trip toggle is the rider's
// choice (never auto-consumed), percent coupons are single-use and
// consumed only on completion (cancel keeps them valid), and the
// scheduled-cancel penalty (free in the first hour after booking,
    // 25% after it) rides on the
// next trip, is collected by its captain and credits his subscription.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = 34841;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-rider-orders-'));
const env = { ...process.env, PORT: String(PORT),
  DB_PATH: join(tmp, 'test.db'), REQUIRE_AUTH: 'true',
  ALLOW_DEV_OTP: 'true', REQUIRE_PASSWORD: 'false', ADMIN_TOKEN: 'test-admin-token' };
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
async function boot() {
  const child = spawn('node', ['src/server.js'],
    { env, cwd: new URL('..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return child; }
    catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('server did not start: ' + logs.slice(-800));
}

async function main() {
  console.log('Buraq rider-orders test (free toggle, coupon %, penalty)');
  const child = await boot();
  let seq = 41000000;
  const phone = (p) => `${p}${seq++}`;
  async function captain(deviceId, dLat = 0.001, vehicle = 'tuk-tuk', workMode) {
    const reg = await j('POST', '/api/v1/drivers/register',
      { name: 'كابتن', phone: phone('010'), vehicle_type: vehicle,
        tier: 'unverified', documents: {}, device_id: deviceId,
        ...(workMode ? { work_mode: workMode } : {}) });
    const id = reg.data.driver?.id, h = bearer(reg.data.token);
    await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
    await j('POST', `/api/v1/drivers/${id}/online`,
      { online: true, lat: QUS.lat + dLat, lng: QUS.lng,
        device_id: deviceId }, h);
    return { id, h };
  }
  async function rider(deviceId) {
    const reg = await j('POST', '/api/v1/auth/register',
      { name: 'راكب', phone: phone('011'), device_id: deviceId });
    return { id: reg.data.rider?.id, h: bearer(reg.data.token), reg };
  }
  const tripBody = (extra = {}) => ({ kind: 'ride',
    vehicle_type_key: 'tuk-tuk', from_name: 'قوص',
    from_lat: QUS.lat, from_lng: QUS.lng, to_name: 'المحطة',
    to_lat: QUS.lat + 0.01, to_lng: QUS.lng, distance_km: 2, ...extra });
  async function complete(tripId, cap, riderH) {
    await j('POST', `/api/v1/trips/${tripId}/offer/respond`,
      { driver_id: cap.id, decision: 'accept' }, cap.h);
    for (const s of ['en_route', 'arrived', 'boarded']) {
      await j('POST', `/api/v1/trips/${tripId}/progress`,
        { status: s }, cap.h);
    }
    await j('POST', `/api/v1/trips/${tripId}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, riderH);
    await j('POST', `/api/v1/trips/${tripId}/progress`,
      { status: 'completed' }, cap.h);
    return j('POST', `/api/v1/trips/${tripId}/confirmations`,
      { kind: 'completed', answer: 'yes' }, riderH);
  }
  try {
    const cap = await captain('android-id-orders-cap-01');
    const r1 = await rider('android-id-orders-r1-01');
    check('rider starts with 3 free trips',
      r1.reg.data.free_trips?.remaining === 3,
      JSON.stringify(r1.reg.data.free_trips));

    // ---- 2a: free-trip toggle honored, never auto-consumed ----
    const paid = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r1.h);
    check('toggle OFF: pays fare, free balance preserved',
      paid.status === 201 && paid.data.trip.fare > 0 &&
      paid.data.trip.free_trip === 0 &&
      paid.data.free_trips.remaining === 3, JSON.stringify(paid.data.trip));
    await j('POST', `/api/v1/trips/${paid.data.trip.id}/cancel`, {}, r1.h);
    const absent = await j('POST', '/api/v1/trips', tripBody(), r1.h);
    check('toggle absent: still pays (no auto-consume)',
      absent.data.trip.fare > 0 && absent.data.trip.free_trip === 0 &&
      absent.data.free_trips.remaining === 3);
    await j('POST', `/api/v1/trips/${absent.data.trip.id}/cancel`, {}, r1.h);
    const free = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: true }), r1.h);
    check('toggle ON: free trip reserved, fare 0',
      free.data.trip.fare === 0 && free.data.trip.free_trip === 1 &&
      free.data.free_trips.remaining === 2);
    await complete(free.data.trip.id, cap, r1.h);
    const afterFree = await j('GET', '/api/v1/riders/me/status',
      undefined, r1.h);
    check('toggle ON completion consumes exactly one',
      afterFree.data.free_trips.used === 1 &&
      afterFree.data.free_trips.remaining === 2,
      JSON.stringify(afterFree.data.free_trips));

    // ---- 2b: percent coupon, single-use, consume on complete only ----
    const mkCoupon = (code, pct) => j('POST', '/api/v1/admin/coupons',
      { code, discount_type: 'percent', discount_value: pct,
        usage_limit_total: 1, usage_limit_per_rider: 1,
        kinds: ['ride'] }, adminH);
    const c50 = await mkCoupon('HALF50', 50);
    check('admin creates 50% coupon', c50.status === 201 &&
      c50.data.coupon.discount_type === 'percent' &&
      c50.data.coupon.discount_value === 50, JSON.stringify(c50.data));
    const preview = await j('POST', '/api/v1/coupons/validate',
      { code: 'HALF50', kind: 'ride', fare_egp: 40 }, r1.h);
    check('validate previews 50% without consuming',
      preview.data.valid === true && preview.data.discount_egp === 20 &&
      preview.data.payable_egp === 20, JSON.stringify(preview.data));
    const gross = paid.data.trip.fare;
    const withCoupon = await j('POST', '/api/v1/trips',
      tripBody({ coupon_code: 'HALF50', use_free_trip: false }), r1.h);
    check('coupon trip: payable is fare minus 50% (server math)',
      withCoupon.status === 201 &&
      Math.abs(withCoupon.data.trip.payable_egp - gross / 2) < 0.02 &&
      withCoupon.data.trip.coupon.status === 'reserved',
      JSON.stringify(withCoupon.data.trip));
    const r2 = await rider('android-id-orders-r2-01');
    const steal = await j('POST', '/api/v1/trips',
      tripBody({ coupon_code: 'HALF50' }), r2.h);
    check('single-use: second rider blocked while reserved',
      steal.status === 400, JSON.stringify(steal.data));
    const cancelCoupon = await j('POST',
      `/api/v1/trips/${withCoupon.data.trip.id}/cancel`, {}, r1.h);
    check('cancel releases coupon (not consumed)',
      cancelCoupon.data.trip.coupon.status === 'released');
    const reuseAfterCancel = await j('POST', '/api/v1/trips',
      tripBody({ coupon_code: 'HALF50', use_free_trip: false }), r1.h);
    check('cancel keeps code valid: reusable after cancel',
      reuseAfterCancel.status === 201 &&
      reuseAfterCancel.data.trip.coupon.status === 'reserved',
      JSON.stringify(reuseAfterCancel.data));
    await complete(reuseAfterCancel.data.trip.id, cap, r1.h);
    const doneTrip = await j('GET',
      `/api/v1/trips/${reuseAfterCancel.data.trip.id}`, undefined, r1.h);
    check('completion consumes the coupon (redeemed)',
      doneTrip.data.trip.coupon.status === 'redeemed');
    const reuseAfterComplete = await j('POST', '/api/v1/trips',
      tripBody({ coupon_code: 'HALF50' }), r1.h);
    check('reuse after completion blocked',
      reuseAfterComplete.status === 400,
      JSON.stringify(reuseAfterComplete.data));
    const c60 = await mkCoupon('SIXTY60', 60);
    const preview60 = await j('POST', '/api/v1/coupons/validate',
      { code: 'SIXTY60', kind: 'ride', fare_egp: 50 }, r2.h);
    check('60% coupon math', c60.status === 201 &&
      preview60.data.discount_egp === 30 &&
      preview60.data.payable_egp === 20, JSON.stringify(preview60.data));

    // ---- 4: penalty by time SINCE BOOKING (60 free / 61 => 25%) ----
    const sched = () => j('POST', '/api/v1/trips', tripBody({
      use_free_trip: false,
      scheduled_at: new Date(Date.now() + 86400000).toISOString(),
    }), r1.h);
    // Backdate the booking stamp to simulate elapsed time since booking.
    const backdate = (tripId, minutesAgo) => {
      const db = new DatabaseSync(join(tmp, 'test.db'));
      const ts = new Date(Date.now() - minutesAgo * 60000)
        .toISOString().replace('T', ' ').slice(0, 19);
      db.prepare('UPDATE trips SET created_at=? WHERE id=?').run(ts, tripId);
      db.close();
    };
    const at60 = await sched();
    backdate(at60.data.trip.id, 60);
    const cancel60 = await j('POST',
      `/api/v1/trips/${at60.data.trip.id}/cancel`, {}, r1.h);
    check('cancel exactly 60min after booking: free, no penalty',
      cancel60.status === 200 && !cancel60.data.penalty &&
      cancel60.data.pending_penalty_total_egp === 0,
      JSON.stringify(cancel60.data));
    const at61 = await sched();
    backdate(at61.data.trip.id, 61);
    const nearFare = at61.data.trip.fare;
    const unconfirmed = await j('POST',
      `/api/v1/trips/${at61.data.trip.id}/cancel`, {}, r1.h);
    check('cancel 61min after booking unconfirmed: refused, 25% amount',
      unconfirmed.status === 409 &&
      unconfirmed.data.error === 'penalty_confirmation_required' &&
      Math.abs(unconfirmed.data.penalty_egp - nearFare / 4) < 0.02,
      JSON.stringify(unconfirmed.data));
    const stillThere = await j('GET', `/api/v1/trips/${at61.data.trip.id}`,
      undefined, r1.h);
    check('unconfirmed penalty cancel did not cancel the trip',
      stillThere.data.trip.status === 'requested');
    const confirmed = await j('POST',
      `/api/v1/trips/${at61.data.trip.id}/cancel`,
      { confirm_penalty: true }, r1.h);
    const penaltyAmt = confirmed.data.penalty?.amount_egp;
    check('confirmed cancel records pending penalty = 25% fare',
      confirmed.status === 200 &&
      confirmed.data.penalty?.status === 'pending' &&
      Math.abs(penaltyAmt - nearFare / 4) < 0.02 &&
      confirmed.data.pending_penalty_total_egp === penaltyAmt,
      JSON.stringify(confirmed.data.penalty));
    const mine = await j('GET', '/api/v1/penalties/mine', undefined, r1.h);
    check('rider sees his pending penalty',
      mine.data.pending_total_egp === penaltyAmt &&
      mine.data.penalties.length === 1);
    const adminList1 = await j('GET', '/api/v1/admin/penalties',
      undefined, adminH);
    check('admin sees penalty list + summary (pending)',
      adminList1.data.penalties.some((p) => p.id ===
        confirmed.data.penalty.id && p.status === 'pending') &&
      adminList1.data.summary.pending?.count === 1,
      JSON.stringify(adminList1.data.summary));
    const notAdmin = await j('GET', '/api/v1/admin/penalties',
      undefined, r1.h);
    check('penalty list is admin-only', notAdmin.status === 403);

    // Penalty rides on the NEXT trip; cancelling that trip keeps it.
    const next1 = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r1.h);
    check('penalty added to next trip amount due',
      next1.data.trip.penalty_egp === penaltyAmt &&
      Math.abs(next1.data.trip.amount_due_egp -
        (next1.data.trip.payable_egp + penaltyAmt)) < 0.02,
      JSON.stringify(next1.data.trip));
    await j('POST', `/api/v1/trips/${next1.data.trip.id}/cancel`, {}, r1.h);
    const mine2 = await j('GET', '/api/v1/penalties/mine', undefined, r1.h);
    check('cancelling carrying trip returns penalty to pending',
      mine2.data.pending_total_egp === penaltyAmt &&
      mine2.data.penalties[0].status === 'pending');
    const next2 = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r1.h);
    check('penalty re-attaches to the following trip',
      next2.data.trip.penalty_egp === penaltyAmt);
    await j('POST', `/api/v1/trips/${next2.data.trip.id}/offer/respond`,
      { driver_id: cap.id, decision: 'accept' }, cap.h);
    const earlyCollect = await j('POST',
      `/api/v1/trips/${next2.data.trip.id}/penalty-collected`, {}, cap.h);
    check('collection before completion refused',
      earlyCollect.status === 409 &&
      earlyCollect.data.error === 'trip_not_completed');
    await complete(next2.data.trip.id, cap, r1.h);
    const stranger = await captain('android-id-orders-cap-02', 0.003);
    const wrongCap = await j('POST',
      `/api/v1/trips/${next2.data.trip.id}/penalty-collected`, {},
      stranger.h);
    check('only the carrying captain confirms collection',
      wrongCap.status === 403, JSON.stringify(wrongCap.data));
    const collected = await j('POST',
      `/api/v1/trips/${next2.data.trip.id}/penalty-collected`, {}, cap.h);
    check('captain confirms collection, credited to subscription',
      collected.status === 200 &&
      collected.data.collected_egp === penaltyAmt &&
      collected.data.subscription_credit_balance_egp === penaltyAmt &&
      collected.data.trip.penalty_collected === true,
      JSON.stringify(collected.data));
    const again = await j('POST',
      `/api/v1/trips/${next2.data.trip.id}/penalty-collected`, {}, cap.h);
    check('repeat confirmation is idempotent (no double credit)',
      again.data.collected_egp === penaltyAmt && again.data.idempotent === true &&
      again.data.already_collected === true &&
      again.data.subscription_credit_balance_egp === penaltyAmt);
    const capStatus = await j('GET', '/api/v1/drivers/me/status',
      undefined, cap.h);
    check('subscription view shows penalty credit balance',
      capStatus.data.driver?.subscription
        ?.subscription_credit_balance_egp === penaltyAmt,
      JSON.stringify(capStatus.data.driver?.subscription));
    const adminList2 = await j('GET',
      '/api/v1/admin/penalties?status=collected', undefined, adminH);
    check('admin sees collected penalty with collector',
      adminList2.data.penalties.length === 1 &&
      adminList2.data.penalties[0].collected_by_driver_id === cap.id &&
      adminList2.data.penalties[0].subscription_credit_egp === penaltyAmt,
      JSON.stringify(adminList2.data.penalties));

    // Credit is consumed against the monthly subscription renewal.
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: 100 } }, adminH);
    const renew = await j('POST',
      `/api/v1/admin/drivers/${cap.id}/subscription`,
      { months: 1 }, adminH);
    check('renewal consumes penalty credit against subscription',
      renew.data.subscription_credit_applied_egp ===
        Math.min(penaltyAmt, 100) &&
      Math.abs(renew.data.amount_due_egp -
        (100 - Math.min(penaltyAmt, 100))) < 0.02 &&
      renew.data.subscription.subscription_credit_balance_egp ===
        Math.max(0, penaltyAmt - 100),
      JSON.stringify(renew.data));
    // ---- immediate-trip penalty: >10min after captain accepts = 5% ----
    const r3 = await rider('android-id-orders-r3-01');
    const backdateCol = (tripId, col, minutesAgo) => {
      const db = new DatabaseSync(join(tmp, 'test.db'));
      const ts = new Date(Date.now() - minutesAgo * 60000).toISOString();
      db.prepare(`UPDATE trips SET ${col}=? WHERE id=?`).run(ts, tripId);
      db.close();
    };
    const noCap = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r3.h);
    check('immediate: offered, captain not accepted yet',
      noCap.data.trip.status === 'offered' &&
      !noCap.data.trip.accepted_at, JSON.stringify(noCap.data.trip.status));
    backdateCol(noCap.data.trip.id, 'created_at', 30);
    const noCapCancel = await j('POST',
      `/api/v1/trips/${noCap.data.trip.id}/cancel`, {}, r3.h);
    check('immediate: cancel before captain accepts is free',
      noCapCancel.status === 200 && !noCapCancel.data.penalty,
      JSON.stringify(noCapCancel.data.penalty));
    const at10 = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r3.h);
    await j('POST', `/api/v1/trips/${at10.data.trip.id}/offer/respond`,
      { driver_id: cap.id, decision: 'accept' }, cap.h);
    const acceptedView = await j('GET', `/api/v1/trips/${at10.data.trip.id}`,
      undefined, r3.h);
    check('captain acceptance stamps accepted_at',
      !!acceptedView.data.trip.accepted_at);
    backdateCol(at10.data.trip.id, 'accepted_at', 10);
    const cancel10 = await j('POST',
      `/api/v1/trips/${at10.data.trip.id}/cancel`, {}, r3.h);
    check('immediate: cancel exactly 10min after acceptance is free',
      cancel10.status === 200 && !cancel10.data.penalty,
      JSON.stringify(cancel10.data));
    const at11 = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r3.h);
    await j('POST', `/api/v1/trips/${at11.data.trip.id}/offer/respond`,
      { driver_id: cap.id, decision: 'accept' }, cap.h);
    backdateCol(at11.data.trip.id, 'accepted_at', 11);
    const immFare = at11.data.trip.fare;
    const immUnconfirmed = await j('POST',
      `/api/v1/trips/${at11.data.trip.id}/cancel`, {}, r3.h);
    check('immediate: 11min unconfirmed refused with 5% amount',
      immUnconfirmed.status === 409 &&
      immUnconfirmed.data.error === 'penalty_confirmation_required' &&
      immUnconfirmed.data.penalty.kind === 'immediate_cancel' &&
      Math.abs(immUnconfirmed.data.penalty_egp - immFare * 0.05) < 0.02,
      JSON.stringify(immUnconfirmed.data.penalty));
    const immConfirmed = await j('POST',
      `/api/v1/trips/${at11.data.trip.id}/cancel`,
      { confirm_penalty: true }, r3.h);
    check('immediate: confirmed cancel records 5% pending penalty',
      immConfirmed.status === 200 &&
      immConfirmed.data.penalty?.kind === 'immediate_cancel' &&
      Math.abs(immConfirmed.data.penalty.amount_egp -
        immFare * 0.05) < 0.02,
      JSON.stringify(immConfirmed.data.penalty));
    const immNext = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), r3.h);
    check('immediate penalty added to next trip',
      immNext.data.trip.penalty_egp ===
        immConfirmed.data.penalty.amount_egp);
    await complete(immNext.data.trip.id, cap, r3.h);
    const immCollect = await j('POST',
      `/api/v1/trips/${immNext.data.trip.id}/penalty-collected`, {}, cap.h);
    check('next captain collects immediate penalty, subscription credit',
      immCollect.data.collected_egp ===
        immConfirmed.data.penalty.amount_egp &&
      immCollect.data.subscription_credit_balance_egp >=
        immConfirmed.data.penalty.amount_egp,
      JSON.stringify(immCollect.data));
    const adminImm = await j('GET',
      '/api/v1/admin/penalties?status=collected', undefined, adminH);
    check('admin sees immediate penalty kind',
      adminImm.data.penalties.some((x) =>
        x.kind === 'immediate_cancel' &&
        x.id === immConfirmed.data.penalty.id));
    // ---- penalty attaches to ANY next transaction type ----
    const makePenalty = async (r) => {
      const booked = await j('POST', '/api/v1/trips', tripBody({
        use_free_trip: false,
        scheduled_at: new Date(Date.now() + 86400000).toISOString(),
      }), r.h);
      backdateCol(booked.data.trip.id, 'created_at', 61);
      const cancelled = await j('POST',
        `/api/v1/trips/${booked.data.trip.id}/cancel`,
        { confirm_penalty: true }, r.h);
      return cancelled.data.penalty;
    };
    const ledgerOf = async (id) => {
      const list = await j('GET', '/api/v1/admin/penalties', undefined, adminH);
      return list.data.penalties.find((x) => x.id === id);
    };
    // ORDER next: fee 20 (<=1.5km) + penalty 10 = 30 due.
    const motoCap = await captain('android-id-orders-moto-1', 0.0015,
      'motorcycle', 'orders');
    const rOrder = await rider('android-id-orders-rord-1');
    const penOrder = await makePenalty(rOrder);
    check('ledger: penalty starts pending',
      (await ledgerOf(penOrder.id)).status === 'pending' &&
      penOrder.amount_egp === 10, JSON.stringify(penOrder));
    const order = await j('POST', '/api/v1/trips', {
      kind: 'order', vehicle_type_key: 'motorcycle',
      from_name: 'السوق', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'البيت', to_lat: QUS.lat + 0.005, to_lng: QUS.lng,
      distance_km: 1 }, rOrder.h);
    check('order: penalty on top of delivery fee (20+10=30)',
      order.status === 201 && order.data.trip.penalty_egp === 10 &&
      order.data.trip.amount_due_egp === 30,
      JSON.stringify(order.data.trip));
    const ledAttached = await ledgerOf(penOrder.id);
    check('ledger: attached to order transaction',
      ledAttached.status === 'attached' &&
      ledAttached.transaction_type === 'order' &&
      ledAttached.attached_trip_id === order.data.trip.id,
      JSON.stringify(ledAttached));
    await complete(order.data.trip.id, motoCap, rOrder.h);
    const orderCollect = await j('POST',
      `/api/v1/trips/${order.data.trip.id}/penalty-collected`, {},
      motoCap.h);
    const ledCollected = await ledgerOf(penOrder.id);
    check('ledger: collected by order captain, type recorded',
      orderCollect.data.collected_egp === 10 &&
      ledCollected.status === 'collected' &&
      ledCollected.collected_by_driver_id === motoCap.id &&
      ledCollected.collected_transaction_type === 'order' &&
      ledCollected.subscription_credit_egp === 10,
      JSON.stringify(ledCollected));
    // SHIPPING next: owner quote 20 + penalty 10 = 30 due.
    const triCap = await captain('android-id-orders-tri-1', 0.002,
      'tricycle');
    const rShip = await rider('android-id-orders-rship-1');
    const penShip = await makePenalty(rShip);
    const ship = await j('POST', '/api/v1/trips', {
      kind: 'shipping', vehicle_type_key: 'tricycle',
      from_name: 'المحل', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'البيت', to_lat: QUS.lat + 0.01, to_lng: QUS.lng,
      distance_km: 2, cargo_description: 'كرتونة', cargo_type: 'بضاعة',
      weight_kg: 20 }, rShip.h);
    check('shipping: penalty attached before quote priced',
      ship.status === 201 && ship.data.trip.penalty_egp ===
        penShip.amount_egp, JSON.stringify(ship.data.trip));
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/quote`,
      { driver_id: triCap.id, quote_price: 20 }, triCap.h);
    const shipAccept = await j('POST',
      `/api/v1/trips/${ship.data.trip.id}/quote/respond`,
      { decision: 'accept' }, rShip.h);
    check('shipping: quote 20 + penalty 10 = 30 due',
      shipAccept.data.trip.fare === 20 &&
      shipAccept.data.trip.penalty_egp === 10 &&
      shipAccept.data.trip.amount_due_egp === 30,
      JSON.stringify(shipAccept.data.trip));
    for (const st of ['en_route', 'arrived', 'boarded']) {
      await j('POST', `/api/v1/trips/${ship.data.trip.id}/progress`,
        { status: st }, triCap.h);
    }
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/confirmations`,
      { kind: 'loaded', answer: 'yes' }, rShip.h);
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/progress`,
      { status: 'completed' }, triCap.h);
    await j('POST', `/api/v1/trips/${ship.data.trip.id}/confirmations`,
      { kind: 'delivered', answer: 'yes' }, rShip.h);
    const shipCollect = await j('POST',
      `/api/v1/trips/${ship.data.trip.id}/penalty-collected`, {},
      triCap.h);
    const ledShip = await ledgerOf(penShip.id);
    check('ledger: collected by shipping captain, type recorded',
      shipCollect.data.collected_egp === 10 &&
      ledShip.status === 'collected' &&
      ledShip.collected_by_driver_id === triCap.id &&
      ledShip.collected_transaction_type === 'shipping',
      JSON.stringify(ledShip));
    // RIDE ledger type from the earlier scheduled-penalty flow.
    const ledRide = await ledgerOf(confirmed.data.penalty.id);
    check('ledger: ride collection recorded with captain + type',
      ledRide.status === 'collected' &&
      ledRide.collected_transaction_type === 'ride' &&
      ledRide.collected_by_driver_id === cap.id,
      JSON.stringify(ledRide));
  } finally {
    child.kill('SIGKILL');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
