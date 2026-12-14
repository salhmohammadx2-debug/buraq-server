// Offers test (Saleh): captain first month free then admin-set monthly
// price; rider 3 free ride trips every 6 months; anti-abuse binding
// (device_id + phone + account, survives deletion/reinstall); admin
// controls — per-offer global stop/re-enable, reset-all, per-person
// reset/disable/enable/adjust — and the audit log.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = 34817;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-offers-test-'));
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
  throw new Error('server did not start: ' + logs.slice(-800));
}
async function stop(child) { child.kill('SIGKILL'); await sleep(300); }

async function main() {
  console.log('Buraq offers test (free month, free trips, anti-abuse, admin controls, audit)');
  let { child } = await boot();
  let seq = 30000000;
  const nextPhone = (prefix) => `${prefix}${seq++}`;
  async function captain(deviceId, dLat = 0.001, phone = nextPhone('010')) {
    const reg = await j('POST', '/api/v1/drivers/register',
      { name: `كابتن ${phone}`, phone, vehicle_type: 'tuk-tuk',
        tier: 'unverified', documents: {}, device_id: deviceId });
    const id = reg.data.driver?.id, h = bearer(reg.data.token);
    return { id, h, phone, reg, dLat,
      approve: () => j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH),
      online: (extra = {}) => j('POST', `/api/v1/drivers/${id}/online`,
        { online: true, ...near(dLat), device_id: deviceId, ...extra }, h),
      status: () => j('GET', '/api/v1/drivers/me/status', undefined, h) };
  }
  async function rider(deviceId, phone = nextPhone('011')) {
    const body = { name: 'راكب', phone };
    if (deviceId) body.device_id = deviceId;
    const reg = await j('POST', '/api/v1/auth/register', body);
    const id = reg.data.rider?.id, h = bearer(reg.data.token);
    return { id, h, phone, reg,
      status: (headers = {}) => j('GET', '/api/v1/riders/me/status', undefined,
        { ...h, ...headers }) };
  }
  const tripBody = (extra = {}) => ({ kind: 'ride', vehicle_type_key: 'tuk-tuk',
    from_name: 'قوص', from_lat: QUS.lat, from_lng: QUS.lng,
    to_name: 'المحطة', to_lat: QUS.lat + 0.01, to_lng: QUS.lng,
    distance_km: 2, ...extra });
  try {
    // ---------- config / defaults ----------
    const cfg = await j('GET', '/api/v1/app-config');
    check('offers in app-config, both enabled, price unset',
      cfg.data.offers?.captain_free_month?.enabled === true &&
      cfg.data.offers?.rider_free_trips?.enabled === true &&
      cfg.data.offers?.captain_free_month?.monthly_amount_egp === null &&
      cfg.data.offers?.rider_free_trips?.free_trips_per_period === 3 &&
      cfg.data.offers?.rider_free_trips?.period_months === 6,
      JSON.stringify(cfg.data.offers));
    const badDevice = await j('POST', '/api/v1/auth/register',
      { name: 'x', phone: nextPhone('011'), device_id: 'bad id!' });
    check('invalid device_id refused', badDevice.status === 400 &&
      badDevice.data.error === 'device_id_invalid');

    // ---------- captain free first month ----------
    const capA = await captain('android-id-cap-a-0001', 0.001);
    check('pending captain: no free month yet, device bound',
      capA.reg.data.driver.subscription.status === 'none' &&
      capA.reg.data.driver.subscription.eligibility.device_bound === true,
      JSON.stringify(capA.reg.data.driver.subscription));
    const approvedA = await capA.approve();
    const subA = approvedA.data.driver.subscription;
    const freeExpiryA = subA.expires_at;
    check('approval grants free first month (0 EGP, ~1 calendar month)',
      subA.status === 'active' && subA.plan === 'free_first_month' &&
      subA.is_free === true && subA.amount_egp === 0 && subA.days_left >= 28 &&
      subA.days_left <= 31, JSON.stringify(subA));
    const onlineA = await capA.online();
    check('free-month captain goes online', onlineA.status === 200 &&
      onlineA.data.driver.online === 1);

    // Same device, different phone: no second free month.
    const capB = await captain('android-id-cap-a-0001', 0.002);
    const approvedB = await capB.approve();
    check('same device new captain: ineligible, no free month',
      approvedB.data.driver.subscription.status === 'ineligible' &&
      approvedB.data.driver.subscription.eligibility.reason ===
        'device_or_phone_already_used' &&
      !approvedB.data.driver.subscription.expires_at,
      JSON.stringify(approvedB.data.driver.subscription));
    const onlineB0 = await capB.online();
    check('ineligible captain grace while monthly price unset',
      onlineB0.status === 200, JSON.stringify(onlineB0.data).slice(0, 200));

    // Admin sets the monthly price: unpaid captain is now blocked.
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: 100 } }, adminH);
    const onlineB = await capB.online();
    check('price set: unpaid captain blocked from going online',
      onlineB.status === 403 && onlineB.data.error === 'subscription_required',
      JSON.stringify(onlineB.data).slice(0, 250));
    const avail = await j('GET', `/api/v1/availability?lat=${QUS.lat}&lng=${QUS.lng}`);
    const tukAvail = avail.data.availability.find((a) => a.vehicle_type_key === 'tuk-tuk');
    check('availability counts only the subscribed captain',
      tukAvail.online_count === 1, JSON.stringify(tukAvail));
    const pubDrivers = await j('GET', '/api/v1/drivers');
    check('device hash / subscription never leak to rider view',
      pubDrivers.data.drivers.every((d) => !('device_hash' in d) &&
        !('subscription' in d) && !('subscription_plan' in d)) &&
      !JSON.stringify(pubDrivers.data).includes('android-id-cap-a'));

    // ---------- rider 3 free trips ----------
    const rider1 = await rider('android-id-rider-0001');
    const ft1 = rider1.reg.data.free_trips;
    check('rider granted 3 free trips, 6-month period',
      ft1.status === 'active' && ft1.remaining === 3 && ft1.total === 3 &&
      ft1.used === 0 && !!ft1.period_ends_at, JSON.stringify(ft1));
    const periodMs = new Date(ft1.period_ends_at) - new Date(ft1.period_started_at);
    check('period is ~6 calendar months', periodMs > 170 * 86400000 &&
      periodMs < 190 * 86400000, String(periodMs));

    const t1 = await j('POST', '/api/v1/trips', tripBody({ use_free_trip: true }), rider1.h);
    check('free trip: fare honestly 0, original + discount kept, reserved',
      t1.status === 201 && t1.data.trip.fare === 0 &&
      t1.data.trip.amount_due_egp === 0 &&
      t1.data.trip.original_fare_egp > 0 &&
      t1.data.trip.discount_egp === t1.data.trip.original_fare_egp &&
      t1.data.trip.free_trip === 1 &&
      t1.data.trip.free_trip_status === 'reserved' &&
      t1.data.free_trips.remaining === 2 && t1.data.free_trips.reserved === 1,
      JSON.stringify(t1.data.trip));
    check('free trip offered to subscribed captain A',
      t1.data.trip.current_offer_driver_id === capA.id);
    const accept1 = await j('POST', `/api/v1/trips/${t1.data.trip.id}/offer/respond`,
      { driver_id: capA.id, decision: 'accept' }, capA.h);
    check('captain accepts free trip (fare 0 visible)',
      accept1.status === 200 && accept1.data.trip.fare === 0);
    for (const s of ['en_route','arrived','boarded']) await j('POST', `/api/v1/trips/${t1.data.trip.id}/progress`, { status: s }, capA.h);
    await j('POST', `/api/v1/trips/${t1.data.trip.id}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, rider1.h);
    await j('POST', `/api/v1/trips/${t1.data.trip.id}/progress`,
      { status: 'completed' }, capA.h);
    const done1 = await j('POST', `/api/v1/trips/${t1.data.trip.id}/confirmations`,
      { kind: 'completed', answer: 'yes' }, rider1.h);
    check('completion consumes the free trip',
      done1.data.trip.free_trip_status === 'consumed' &&
      done1.data.free_trips.used === 1 && done1.data.free_trips.remaining === 2,
      JSON.stringify(done1.data.free_trips));
    const earningsA = await j('GET', '/api/v1/drivers/me/earnings', undefined, capA.h);
    check('captain earnings: free trip counts, adds 0 EGP honestly',
      earningsA.data.earnings.free_trips_completed === 1 &&
      earningsA.data.earnings.total.total_egp === 0,
      JSON.stringify(earningsA.data.earnings));

    // Opt out + cancel release.
    const t2 = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: false }), rider1.h);
    check('use_free_trip=false pays normal fare, preserves counter',
      t2.data.trip.fare > 0 && t2.data.trip.free_trip === 0 &&
      t2.data.free_trips.remaining === 2, JSON.stringify(t2.data.trip));
    await j('POST', `/api/v1/trips/${t2.data.trip.id}/cancel`, {}, rider1.h);
    const t3 = await j('POST', '/api/v1/trips', tripBody({ use_free_trip: true }), rider1.h);
    check('second free trip reserved', t3.data.trip.fare === 0 &&
      t3.data.free_trips.remaining === 1);
    const cancel3 = await j('POST', `/api/v1/trips/${t3.data.trip.id}/cancel`, {}, rider1.h);
    check('cancel releases the free trip back',
      cancel3.data.trip.free_trip_status === 'released' &&
      cancel3.data.free_trips.remaining === 2 &&
      cancel3.data.free_trips.used === 1, JSON.stringify(cancel3.data.free_trips));

    // Kind restrictions + explicit refusal when exhausted.
    const orderFree = await j('POST', '/api/v1/trips',
      { kind: 'order', vehicle_type_key: 'motorcycle', from_lat: QUS.lat,
        from_lng: QUS.lng, to_lat: QUS.lat + 0.01, to_lng: QUS.lng,
        distance_km: 2, use_free_trip: true }, rider1.h);
    check('free trip refused for orders', orderFree.status === 400 &&
      orderFree.data.error === 'free_trip_not_for_kind');
    const sharedFree = await j('POST', '/api/v1/shared/request',
      { vehicle_type_key: 'microbus', from_lat: QUS.lat, from_lng: QUS.lng,
        use_free_trip: true }, rider1.h);
    check('free trip refused for shared seats', sharedFree.status === 400 &&
      sharedFree.data.error === 'free_trip_not_for_kind');
    const future = new Date(Date.now() + 3600000).toISOString();
    const s1 = await j('POST', '/api/v1/trips',
      tripBody({ scheduled_at: future, use_free_trip: true }), rider1.h);
    const s2 = await j('POST', '/api/v1/trips',
      tripBody({ scheduled_at: new Date(Date.now() + 7200000).toISOString(), use_free_trip: true }), rider1.h);
    check('scheduled free trips reserve at booking',
      s1.data.trip.fare === 0 && s2.data.trip.fare === 0 &&
      s2.data.free_trips.remaining === 0, JSON.stringify(s2.data.free_trips));
    const exhausted = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: true }), rider1.h);
    check('explicit free trip with none left refused honestly',
      exhausted.status === 409 && exhausted.data.error === 'free_trip_unavailable');
    await j('POST', `/api/v1/trips/${s1.data.trip.id}/cancel`, { confirm_penalty: true }, rider1.h); // s1 is inside the 1h penalty window
    const cancelS2 = await j('POST', `/api/v1/trips/${s2.data.trip.id}/cancel`, {}, rider1.h);
    check('scheduled cancels release both reservations',
      cancelS2.data.free_trips.remaining === 2);

    // ---------- anti-abuse: same device / delete + re-register ----------
    const rider2 = await rider('android-id-rider-0001');
    check('same device new rider account: ineligible, no new freebies',
      rider2.reg.data.free_trips.status === 'ineligible' &&
      rider2.reg.data.free_trips.remaining === 0,
      JSON.stringify(rider2.reg.data.free_trips));
    const tR2 = await j('POST', '/api/v1/trips', tripBody(), rider2.h);
    check('ineligible rider pays normal fare', tR2.data.trip.fare > 0 &&
      tR2.data.trip.free_trip === 0);
    await j('POST', `/api/v1/trips/${tR2.data.trip.id}/cancel`, {}, rider2.h);

    const rider3 = await rider(null);
    check('no device_id: pending_device, nothing granted',
      rider3.reg.data.free_trips.status === 'pending_device' &&
      rider3.reg.data.free_trips.remaining === 0);
    const bound3 = await rider3.status({ 'X-Device-Id': 'android-id-rider-0003' });
    check('device binds via header and grants',
      bound3.data.free_trips.status === 'active' &&
      bound3.data.free_trips.remaining === 3, JSON.stringify(bound3.data.free_trips));

    // Delete rider1, re-register same phone+device: inherits, not resets.
    const del1 = await j('DELETE', '/api/v1/riders/me', undefined, rider1.h);
    check('rider self-delete ok', del1.status === 200 && del1.data.deleted === true,
      JSON.stringify(del1.data));
    const rider1b = await rider('android-id-rider-0001', rider1.phone);
    check('delete+re-register same phone/device inherits used counter',
      rider1b.reg.data.free_trips.used === 1 &&
      rider1b.reg.data.free_trips.remaining === 2,
      JSON.stringify(rider1b.reg.data.free_trips));
    await j('DELETE', '/api/v1/riders/me', undefined, rider1b.h);
    const rider1c = await rider('android-id-rider-0001');
    check('delete+new phone same device still inherits (no new freebie)',
      rider1c.reg.data.free_trips.used === 1 &&
      rider1c.reg.data.free_trips.remaining === 2,
      JSON.stringify(rider1c.reg.data.free_trips));

    // Captain delete + re-register: inherits the same free month expiry.
    await capA.online({ online: false });
    const delA = await j('DELETE', '/api/v1/drivers/me', undefined, capA.h);
    check('captain self-delete ok', delA.status === 200, JSON.stringify(delA.data));
    const capA2 = await captain('android-id-cap-a-0001', 0.001, capA.phone);
    const approvedA2 = await capA2.approve();
    check('captain re-register inherits same free month, not a new one',
      approvedA2.data.driver.subscription.plan === 'free_first_month' &&
      approvedA2.data.driver.subscription.expires_at === freeExpiryA,
      JSON.stringify(approvedA2.data.driver.subscription));
    await capA2.online();

    // ---------- per-person disable / enable ----------
    const periodEnd3Before = bound3.data.free_trips.period_ends_at;
    const disabled3 = await j('POST',
      `/api/v1/admin/riders/${rider3.id}/free-trips/disable`,
      { reason: 'تحقيق' }, adminH);
    check('admin disables rider free trips per person',
      disabled3.data.free_trips.status === 'disabled' &&
      disabled3.data.free_trips.can_use_now === false);
    const tDisabled = await j('POST', '/api/v1/trips',
      tripBody({ use_free_trip: true }), rider3.h);
    check('disabled rider explicit free trip refused',
      tDisabled.status === 409);
    await sleep(1100);
    const enabled3 = await j('POST',
      `/api/v1/admin/riders/${rider3.id}/free-trips/enable`, {}, adminH);
    check('re-enable restores remaining and shifts period by disabled time',
      enabled3.data.free_trips.status === 'active' &&
      enabled3.data.free_trips.remaining === 3 &&
      new Date(enabled3.data.free_trips.period_ends_at) >
        new Date(periodEnd3Before),
      JSON.stringify(enabled3.data.free_trips));

    const disabledCap = await j('POST',
      `/api/v1/admin/drivers/${capA2.id}/free-month/disable`,
      { reason: 'مراجعة' }, adminH);
    check('admin disables captain free month per person (paused)',
      disabledCap.data.subscription.status === 'paused' &&
      disabledCap.data.subscription.paused_by_person === true);
    const onlineDisabledCap = await capA2.online();
    check('person-disabled captain blocked from online',
      onlineDisabledCap.status === 403, JSON.stringify(onlineDisabledCap.data).slice(0, 200));
    await sleep(1100);
    const enabledCap = await j('POST',
      `/api/v1/admin/drivers/${capA2.id}/free-month/enable`, {}, adminH);
    check('captain re-enable shifts free expiry by paused time',
      enabledCap.data.subscription.status === 'active' &&
      new Date(enabledCap.data.subscription.expires_at) > new Date(freeExpiryA),
      JSON.stringify(enabledCap.data.subscription));
    await capA2.online();

    // ---------- global stop / re-enable per offer ----------
    const stopRider = await j('POST', '/api/v1/admin/offers/rider_free_trips/stop',
      { reason: 'إيقاف مؤقت' }, adminH);
    check('global stop rider offer', stopRider.data.enabled === false &&
      stopRider.data.offers.rider_free_trips.enabled === false &&
      stopRider.data.offers.captain_free_month.enabled === true);
    const rider4 = await rider('android-id-rider-0004');
    check('no new grant while rider offer stopped',
      rider4.reg.data.free_trips.remaining === 0 &&
      rider4.reg.data.free_trips.status === 'offer_stopped',
      JSON.stringify(rider4.reg.data.free_trips));
    const status3Stopped = await rider3.status();
    check('existing rider frozen while stopped',
      status3Stopped.data.free_trips.status === 'offer_stopped' &&
      status3Stopped.data.free_trips.remaining === 3);
    await sleep(1100);
    const enableRider = await j('POST', '/api/v1/admin/offers/rider_free_trips/enable',
      {}, adminH);
    check('global re-enable rider offer', enableRider.data.enabled === true);
    const status3Back = await rider3.status();
    check('rider period shifted by global stop duration',
      status3Back.data.free_trips.status === 'active' &&
      new Date(status3Back.data.free_trips.period_ends_at) >
        new Date(enabled3.data.free_trips.period_ends_at));
    const status4 = await rider4.status();
    check('grant lands on next contact after re-enable',
      status4.data.free_trips.remaining === 3);

    const stopCap = await j('POST', '/api/v1/admin/offers/captain_free_month/toggle',
      { enabled: false, reason: 'وقف' }, adminH);
    check('global stop captain offer via toggle', stopCap.data.enabled === false);
    const capD = await captain('android-id-cap-d-0004', 0.003);
    const approvedD = await capD.approve();
    check('no free month granted while captain offer stopped',
      !approvedD.data.driver.subscription.expires_at,
      JSON.stringify(approvedD.data.driver.subscription));
    const statusAStopped = await capA2.status();
    check('existing free month frozen while stopped',
      statusAStopped.data.subscription.status === 'paused');
    await sleep(1100);
    await j('POST', '/api/v1/admin/offers/captain_free_month/enable', {}, adminH);
    const statusABack = await capA2.status();
    check('free month resumes shifted after global re-enable',
      statusABack.data.subscription.status === 'active' &&
      new Date(statusABack.data.subscription.expires_at) >
        new Date(enabledCap.data.subscription.expires_at));
    await capA2.online();
    const onlineD = await capD.online();
    check('captain grant lands on online after re-enable',
      onlineD.status === 200 &&
      onlineD.data.driver.subscription.plan === 'free_first_month',
      JSON.stringify(onlineD.data.driver?.subscription));

    // ---------- adjust / reset-period / per-person reset ----------
    const adjusted = await j('POST',
      `/api/v1/admin/riders/${rider3.id}/free-trips/adjust`,
      { remaining: 1 }, adminH);
    check('admin adjusts remaining free trips',
      adjusted.data.free_trips.remaining === 1);
    const resetPeriod = await j('POST',
      `/api/v1/admin/riders/${rider3.id}/free-trips/reset-period`, {}, adminH);
    check('admin resets rider period to 3',
      resetPeriod.data.free_trips.remaining === 3 &&
      resetPeriod.data.free_trips.used === 0);
    const resetRider2 = await j('POST',
      `/api/v1/admin/riders/${rider2.id}/eligibility/reset`,
      { reason: 'تليفون مشترك' }, adminH);
    check('per-person reset grants ineligible rider his own eligibility',
      resetRider2.data.free_trips.status === 'active' &&
      resetRider2.data.free_trips.remaining === 3,
      JSON.stringify(resetRider2.data.free_trips));
    const status1c = await rider1c.status();
    check('other rider identity untouched by per-person reset',
      status1c.data.free_trips.used === 1 &&
      status1c.data.free_trips.remaining === 2);

    // ---------- subscription expiry + monthly renewal ----------
    const expired = await j('POST',
      `/api/v1/admin/drivers/${capA2.id}/subscription`,
      { expires_at: new Date(Date.now() - 86400000).toISOString(), amount_egp: 0 },
      adminH);
    check('admin can expire subscription', expired.data.subscription.status === 'expired');
    const onlineExpired = await capA2.online();
    check('expired captain blocked from online (price set)',
      onlineExpired.status === 403 &&
      onlineExpired.data.error === 'subscription_expired');
    const renewed = await j('POST',
      `/api/v1/admin/drivers/${capA2.id}/subscription`, { months: 1 }, adminH);
    check('monthly renewal snapshots admin price, plan paid, active',
      renewed.data.subscription.status === 'active' &&
      renewed.data.subscription.plan === 'paid' &&
      renewed.data.subscription.amount_egp === 100 &&
      renewed.data.subscription.monthly_amount_egp === 100 &&
      renewed.data.subscription.days_left >= 28,
      JSON.stringify(renewed.data.subscription));
    await capA2.online();
    const reminders = await j('GET', '/api/v1/admin/subscription-reminders',
      undefined, adminH);
    check('reminder list still works', reminders.status === 200 &&
      Array.isArray(reminders.data.reminders));

    // Price unset grace for an expired FREE month (capD), then blocked.
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: null } }, adminH);
    const db = new DatabaseSync(DB_PATH);
    db.prepare(`UPDATE drivers SET subscription_expires_at=? WHERE id=?`)
      .run(new Date(Date.now() - 86400000).toISOString(), capD.id);
    db.prepare(`UPDATE offer_identities SET free_expires_at=?
      WHERE offer_kind='captain_free_month' AND account_id=?`)
      .run(new Date(Date.now() - 86400000).toISOString(), capD.id);
    const graceOnline = await capD.online();
    check('expired free month + price unset = grace, honestly labelled',
      graceOnline.status === 200 &&
      graceOnline.data.driver.subscription.enforcement.reason ===
        'price_not_set_grace', JSON.stringify(graceOnline.data.driver?.subscription));
    await j('PUT', '/api/v1/admin/app-config',
      { captain: { subscription_amount_egp: 100 } }, adminH);
    const blockedD = await capD.online();
    check('expired free month blocked once price is set',
      blockedD.status === 403 && blockedD.data.error === 'subscription_expired');

    // Period rollover: 6 months pass, counter renews, no accumulation.
    db.prepare(`UPDATE riders SET free_trip_period_started_at=?,
      free_trip_period_ends_at=?, free_trips_used=3 WHERE id=?`)
      .run(new Date(Date.now() - 200 * 86400000).toISOString(),
        new Date(Date.now() - 86400000).toISOString(), rider4.id);
    db.prepare(`UPDATE offer_identities SET period_started_at=?,
      period_ends_at=?, trips_used=3
      WHERE offer_kind='rider_free_trips' AND account_id=?`)
      .run(new Date(Date.now() - 200 * 86400000).toISOString(),
        new Date(Date.now() - 86400000).toISOString(), rider4.id);
    db.close();
    const rolled = await rider4.status();
    check('period rollover renews 3, unused do not accumulate',
      rolled.data.free_trips.remaining === 3 &&
      rolled.data.free_trips.used === 0 &&
      new Date(rolled.data.free_trips.period_ends_at) > new Date(),
      JSON.stringify(rolled.data.free_trips));

    // ---------- reset-all ----------
    const noConfirm = await j('POST', '/api/v1/admin/offers/reset-all',
      { offer: 'rider_free_trips' }, adminH);
    check('reset-all requires explicit confirm',
      noConfirm.status === 400 && noConfirm.data.error === 'confirmation_required');
    const resetAllRider = await j('POST', '/api/v1/admin/offers/reset-all',
      { offer: 'rider_free_trips', confirm: true, reason: 'بداية جديدة' }, adminH);
    check('reset-all rider offer regrants device-bound riders fresh',
      resetAllRider.status === 200 &&
      resetAllRider.data.reset.rider_free_trips.identities_deleted >= 3 &&
      resetAllRider.data.reset.rider_free_trips.regranted >= 3,
      JSON.stringify(resetAllRider.data.reset));
    // rider1c and rider2 share one device: after reset-all the first
    // device-bound account regrants, the other is ineligible again —
    // one eligibility per device, never two.
    const status2After = await rider2.status();
    const status1cAfter = await rider1c.status();
    check('after reset-all shared device regrants exactly one account fresh',
      status2After.data.free_trips.used === 0 &&
      status2After.data.free_trips.remaining === 3 &&
      status1cAfter.data.free_trips.status === 'ineligible',
      JSON.stringify(status1cAfter.data.free_trips));
    const resetAllCap = await j('POST', '/api/v1/admin/offers/captain_free_month/reset-all',
      { confirm: true }, adminH);
    check('reset-all captain offer', resetAllCap.status === 200 &&
      resetAllCap.data.reset.captain_free_month.identities_deleted >= 2,
      JSON.stringify(resetAllCap.data.reset));
    const statusAAfterReset = await capA2.status();
    check('paid subscription untouched by captain reset-all',
      statusAAfterReset.data.subscription.plan === 'paid' &&
      statusAAfterReset.data.subscription.status === 'active');
    const statusDAfterReset = await capD.status();
    check('captain free month regranted fresh by reset-all',
      statusDAfterReset.data.subscription.plan === 'free_first_month' &&
      statusDAfterReset.data.subscription.status === 'active',
      JSON.stringify(statusDAfterReset.data.subscription));

    // ---------- coupon + free trip never stack (merge rule) ----------
    const coupon = await j('POST', '/api/v1/admin/coupons', {
      code: 'MERGE5', discount_type: 'fixed', discount_value: 5,
      usage_limit_per_rider: 5, kinds: ['ride'] }, adminH);
    check('admin creates coupon for stacking test', coupon.status === 201,
      JSON.stringify(coupon.data).slice(0, 200));
    const both = await j('POST', '/api/v1/trips',
      tripBody({ coupon_code: 'MERGE5', use_free_trip: true }), rider2.h);
    check('coupon + explicit free trip refused honestly, nothing burned',
      both.status === 400 &&
      both.data.error === 'free_trip_and_coupon_conflict' &&
      both.data.free_trips.remaining === 3, JSON.stringify(both.data));
    const couponTrip = await j('POST', '/api/v1/trips',
      tripBody({ coupon_code: 'MERGE5' }), rider2.h);
    check('coupon alone suppresses auto free trip (preserved, payable=fare-5)',
      couponTrip.status === 201 && couponTrip.data.trip.free_trip === 0 &&
      couponTrip.data.trip.fare > 5 &&
      couponTrip.data.trip.discount_egp === 5 &&
      couponTrip.data.trip.payable_egp === couponTrip.data.trip.fare - 5 &&
      couponTrip.data.trip.amount_due_egp === couponTrip.data.trip.payable_egp &&
      couponTrip.data.free_trips.remaining === 3,
      JSON.stringify(couponTrip.data.trip).slice(0, 300));
    if (couponTrip.data.trip?.id) {
      await j('POST', `/api/v1/trips/${couponTrip.data.trip.id}/cancel`, {}, rider2.h);
    }

    // ---------- lookup + audit ----------
    const lookup = await j('GET',
      `/api/v1/admin/offers/eligibility?device_id=android-id-rider-0001`,
      undefined, adminH);
    check('admin eligibility lookup by device, no raw device id stored/shown',
      lookup.status === 200 && lookup.data.identities.length >= 1 &&
      lookup.data.identities[0].device_bound === true &&
      !JSON.stringify(lookup.data).includes('android-id-rider-0001'),
      JSON.stringify(lookup.data).slice(0, 300));
    const audit = await j('GET', '/api/v1/admin/offers/audit?limit=200',
      undefined, adminH);
    const events = new Set(audit.data.audit.map((a) => a.event));
    check('offer audit log covers grant/reserve/consume/release/conflict/controls',
      ['granted', 'free_trip_reserved', 'free_trip_consumed',
        'free_trip_released', 'device_conflict', 'person_disabled',
        'person_enabled', 'offer_stopped', 'offer_enabled', 'reset_all',
        'eligibility_reset', 'subscription_renewed', 'free_trips_adjusted']
        .every((e) => events.has(e)),
      [...events].join(','));
    const auditFiltered = await j('GET',
      `/api/v1/admin/offers/audit?offer=rider_free_trips&event=reset_all`,
      undefined, adminH);
    check('audit filters work', auditFiltered.data.audit.length >= 1 &&
      auditFiltered.data.audit.every((a) => a.event === 'reset_all' &&
        a.offer_kind === 'rider_free_trips'));
    const adminAudit = await j('GET', '/api/v1/admin/audit?limit=200',
      undefined, adminH);
    check('admin actions mirrored into general admin audit',
      adminAudit.data.audit.some((a) => a.action === 'offers.offer_stopped') &&
      adminAudit.data.audit.some((a) => a.action === 'offers.reset_all'));
    const noAdmin = await j('GET', '/api/v1/admin/offers', undefined, rider3.h);
    check('offer controls are admin-only', noAdmin.status === 403);
    const offersAdmin = await j('GET', '/api/v1/admin/offers', undefined, adminH);
    check('admin offers payload with counts',
      offersAdmin.data.offers.rider_free_trips.enabled === true &&
      offersAdmin.data.counts.rider_free_trips.identities >= 3,
      JSON.stringify(offersAdmin.data.counts));
  } finally {
    await stop(child);
  }
  // Persistence across restart.
  ({ child } = await boot());
  try {
    const cfg = await j('GET', '/api/v1/app-config');
    check('offer controls persist across restart',
      cfg.data.offers.captain_free_month.enabled === true &&
      cfg.data.offers.captain_free_month.monthly_amount_egp === 100);
    const audit = await j('GET', '/api/v1/admin/offers/audit?limit=5',
      undefined, adminH);
    check('offer audit persists across restart', audit.data.audit.length === 5);
  } finally {
    await stop(child);
  }
  console.log(`\nResult: ${pass} passed, ${fail} failed.`);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error('OFFERS TEST CRASH', e); process.exit(1); });
