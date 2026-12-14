// Saleh's approved suggestions (server side), one section each:
//  1. Captain cancel -> rider notified instantly + trip re-dispatches
//     (the trip does NOT die; boarded rider can never be stranded).
//  2. Chat delivered/read receipts (fetch = delivered, explicit read,
//     sender can never receipt his own message).
//  4. Scheduled trips: booked for the future, never offered before the
//     time, dispatched automatically when it comes (also after restart).
//  6. Captain weekly earnings report + subscription expiry reminder data.
//  7. SOS: location reaches admin instantly (WS + stored alert, ack/resolve).
//  8. Rating = rolling average of the most recent 20 rated trips.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const PORT = 34691;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), 'buraq-suggestions-test-'));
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
  throw new Error('server did not start: ' + logs.slice(-500));
}
async function stop(child) { child.kill('SIGKILL'); await sleep(300); }

async function main() {
  console.log('Buraq suggestions test (1 captain-cancel, 2 receipts, 4 scheduled, 6 weekly+subscription, 7 SOS, 8 rolling rating)');
  let { child } = await boot();
  try {
    let phoneSeq = 20000000;
    async function captain(dLat) {
      const phone = `010${phoneSeq++}`;
      const reg = await j('POST', '/api/v1/drivers/register',
        { name: `كابتن ${phone}`, phone, vehicle_type: 'tuk-tuk',
          tier: 'unverified', documents: {} });
      const id = reg.data.driver.id, h = bearer(reg.data.token);
      await j('POST', `/api/v1/admin/drivers/${id}/approve`, {}, adminH);
      await j('POST', `/api/v1/drivers/${id}/online`, { online: true, ...near(dLat) }, h);
      return { id, h, phone };
    }
    async function rider() {
      const phone = `011${phoneSeq++}`;
      const reg = await j('POST', '/api/v1/auth/register', { name: 'راكب', phone });
      return { id: reg.data.rider?.id || reg.data.id, h: bearer(reg.data.token), phone };
    }
    const capA = await captain(0.001);   // nearest
    const capB = await captain(0.004);
    const capD = await captain(0.006);   // rating guinea pig
    const rider1 = await rider();
    const tripBody = (extra = {}) => ({ kind: 'ride', vehicle_type_key: 'tuk-tuk',
      from_name: 'قوص', from_lat: QUS.lat, from_lng: QUS.lng,
      to_name: 'المحطة', to_lat: QUS.lat + 0.01, to_lng: QUS.lng,
      distance_km: 2, ...extra });

    // ---------- 1. captain cancel -> terminal both sides (Saleh) ----------
    const t1 = await j('POST', '/api/v1/trips', tripBody(), rider1.h);
    check('1: trip offered to nearest captain A',
      t1.status === 201 && t1.data.trip.current_offer_driver_id === capA.id,
      JSON.stringify(t1.data).slice(0, 200));
    const t1Id = t1.data.trip.id;
    const notAssigned = await j('POST', `/api/v1/trips/${t1Id}/captain-cancel`,
      { reason: 'مش أنا' }, capB.h);
    check('1: non-assigned captain cannot captain-cancel (409)',
      notAssigned.status === 409 && notAssigned.data.error === 'not_assigned_captain');
    await j('POST', `/api/v1/trips/${t1Id}/offer/respond`,
      { driver_id: capA.id, decision: 'accept' }, capA.h);
    const cancelled = await j('POST', `/api/v1/trips/${t1Id}/captain-cancel`,
      { reason: 'العجلة نامت' }, capA.h);
    check('1: captain cancel cancels terminally on both, no re-dispatch',
      cancelled.status === 200 && cancelled.data.trip.status === 'cancelled' &&
      cancelled.data.trip.cancelled_by === 'driver' &&
      cancelled.data.trip.current_offer_driver_id === null,
      JSON.stringify(cancelled.data).slice(0, 300));
    check('1: cancel recorded with reason + count',
      cancelled.data.captain_cancel.reason === 'العجلة نامت' &&
      cancelled.data.captain_cancel.driver_id === capA.id &&
      cancelled.data.trip.captain_cancel_count === 1);
    const riderNotifs = await j('GET', '/api/v1/notifications', undefined, rider1.h);
    check('1: rider notified of captain cancel',
      riderNotifs.data.notifications.some((n) => n.title.includes('اتلغى')),
      JSON.stringify(riderNotifs.data.notifications.map((n) => n.title)));
    // New trip with captain B completes through rider confirmations.
    const t1b = await j('POST', '/api/v1/trips', tripBody(), rider1.h);
    const t1bId = t1b.data.trip.id;
    const t1bCap = t1b.data.trip.current_offer_driver_id === capB.id ? capB : capA;
    await j('POST', `/api/v1/trips/${t1bId}/offer/respond`,
      { driver_id: t1bCap.id, decision: 'accept' }, t1bCap.h);
    for (const s of ['en_route','arrived','boarded'])
      await j('POST', `/api/v1/trips/${t1bId}/progress`, { status: s }, t1bCap.h);
    await j('POST', `/api/v1/trips/${t1bId}/confirmations`,
      { kind: 'boarded', answer: 'yes' }, rider1.h);
    const done1 = await j('POST', `/api/v1/trips/${t1bId}/progress`,
      { status: 'completed' }, t1bCap.h);
    const fare1 = done1.data.trip.fare;
    await j('POST', `/api/v1/trips/${t1bId}/confirmations`,
      { kind: 'completed', answer: 'yes' }, rider1.h);
    // Boarded captain cancel is also terminal (either side, instantly).
    const t1c = await j('POST', '/api/v1/trips', tripBody(), rider1.h);
    const t1cId = t1c.data.trip.id;
    const t1cCap = t1c.data.trip.current_offer_driver_id === capB.id ? capB : capA;
    await j('POST', `/api/v1/trips/${t1cId}/offer/respond`,
      { driver_id: t1cCap.id, decision: 'accept' }, t1cCap.h);
    for (const s of ['en_route','arrived','boarded'])
      await j('POST', `/api/v1/trips/${t1cId}/progress`, { status: s }, t1cCap.h);
    const boardedCancel = await j('POST', `/api/v1/trips/${t1cId}/captain-cancel`,
      {}, t1cCap.h);
    check('1: boarded captain cancel terminal both sides',
      boardedCancel.status === 200 &&
      boardedCancel.data.trip.status === 'cancelled');

    // ---------- 2. chat receipts ----------
    const t2 = await j('POST', '/api/v1/trips', tripBody(), rider1.h);
    const t2Id = t2.data.trip.id;
    await j('POST', `/api/v1/trips/${t2Id}/offer/respond`,
      { driver_id: capA.id, decision: 'accept' }, capA.h);
    const msg1 = await j('POST', `/api/v1/trips/${t2Id}/messages`,
      { kind: 'text', body: 'أنا عند الباب' }, rider1.h);
    check('2: fresh message is sent (not delivered)',
      msg1.status === 201 && msg1.data.message.status === 'sent' &&
      !msg1.data.message.delivered_at, JSON.stringify(msg1.data));
    const ownReceipt = await j('POST',
      `/api/v1/trips/${t2Id}/messages/${msg1.data.message.id}/read`, {}, rider1.h);
    check('2: sender cannot receipt his own message (409)',
      ownReceipt.status === 409 && ownReceipt.data.error === 'cannot_receipt_own_message');
    const capFetch = await j('GET', `/api/v1/trips/${t2Id}/messages`, undefined, capA.h);
    check('2: captain fetching messages marks them delivered',
      capFetch.data.messages[0].status === 'delivered' &&
      !!capFetch.data.messages[0].delivered_at);
    const read = await j('POST',
      `/api/v1/trips/${t2Id}/messages/${msg1.data.message.id}/read`, {}, capA.h);
    check('2: explicit read receipt stamps read_at',
      read.status === 200 && read.data.message.status === 'read' &&
      !!read.data.message.read_at && read.data.message.receipt_by_role === 'driver');
    const msg2 = await j('POST', `/api/v1/trips/${t2Id}/messages`,
      { kind: 'text', body: 'جاي في الطريق' }, capA.h);
    const bulk = await j('POST', `/api/v1/trips/${t2Id}/messages/delivered`,
      { message_ids: [msg2.data.message.id] }, rider1.h);
    check('2: bulk delivered receipt works for the rider',
      bulk.status === 200 && bulk.data.messages[0].status === 'delivered' &&
      bulk.data.updated_count === 1);
    await j('POST', `/api/v1/trips/${t2Id}/cancel`, {}, rider1.h);

    // ---------- 4. scheduled trips ----------
    const past = await j('POST', '/api/v1/trips/scheduled',
      tripBody({ scheduled_at: new Date(Date.now() - 60000).toISOString() }), rider1.h);
    check('4: booking in the past refused', past.status === 400 &&
      past.data.error === 'scheduled_at_in_past');
    const far = await j('POST', '/api/v1/trips/scheduled',
      tripBody({ scheduled_at: new Date(Date.now() + 31 * 86400000).toISOString() }), rider1.h);
    check('4: booking >30 days ahead refused', far.status === 400 &&
      far.data.error === 'scheduled_at_too_far');
    const when = new Date(Date.now() + 3000).toISOString();
    const booked = await j('POST', '/api/v1/trips/scheduled',
      tripBody({ scheduled_at: when }), rider1.h);
    check('4: future booking stored, NOT offered before its time',
      booked.status === 201 && booked.data.trip.status === 'requested' &&
      booked.data.trip.is_scheduled === true &&
      booked.data.trip.current_offer_driver_id === null &&
      booked.data.offer.reason === 'scheduled',
      JSON.stringify(booked.data).slice(0, 300));
    const bookedId = booked.data.trip.id;
    const mine = await j('GET', '/api/v1/trips/scheduled', undefined, rider1.h);
    check('4: scheduled list shows the booking',
      mine.data.trips.some((t) => t.id === bookedId));
    let dispatched = null;
    for (let i = 0; i < 40 && !dispatched; i++) {
      await sleep(250);
      const got = await j('GET', `/api/v1/trips/${bookedId}`, undefined, rider1.h);
      if (got.data.trip.status === 'offered') dispatched = got.data.trip;
    }
    check('4: dispatched automatically when its time came',
      !!dispatched && dispatched.current_offer_driver_id === capA.id &&
      !!dispatched.dispatched_at, JSON.stringify(dispatched));
    await j('POST', `/api/v1/trips/${bookedId}/cancel`, {}, rider1.h);

    // ---------- 6. weekly report + subscription reminder ----------
    const db = new DatabaseSync(DB_PATH);
    const insertDone = (driverId, kind, fare, daysAgo) => {
      const ts = new Date(Date.now() - daysAgo * 86400000).toISOString();
      db.prepare(`INSERT INTO trips (id, kind, rider_id, vehicle_type_key, status,
          from_lat, from_lng, fare, driver_id, created_at, updated_at)
        VALUES (?,?,?,?, 'completed', ?,?,?,?, ?,?)`)
        .run(randomUUID(), kind, rider1.id, 'tuk-tuk', QUS.lat, QUS.lng,
          fare, driverId, ts, ts);
    };
    insertDone(capB.id, 'ride', 100, 0);
    insertDone(capB.id, 'ride', 50, 1);
    insertDone(capB.id, 'order', 30, 3);
    insertDone(capB.id, 'ride', 999, 10); // previous week
    const weekly = await j('GET', '/api/v1/drivers/me/weekly-report', undefined, capB.h);
    const wr = weekly.data.weekly_report;
    check('6: weekly report totals (this week only, incl. real trip)',
      weekly.status === 200 && wr.trips === 3 &&
      Math.abs(wr.total_egp - 180) < 0.01 &&
      wr.previous_week.total_egp === 999 && wr.days.length === 7,
      JSON.stringify(wr).slice(0, 300));
    check('6: weekly by-kind + best day + averages',
      wr.by_kind.some((k) => k.kind === 'order' && k.total_egp === 30) &&
      wr.best_day.total_egp >= 100 && wr.avg_per_trip_egp > 0);
    const weeklyA = await j('GET', '/api/v1/drivers/me/earnings/weekly', undefined, capA.h);
    check('6: captain-cancel count in his weekly report',
      weeklyA.data.weekly_report.captain_cancels === 2);
    const noSub = await j('GET', '/api/v1/drivers/me/status', undefined, capB.h);
    check('6: no subscription set = honest none, no reminder',
      noSub.data.subscription.status === 'none' &&
      noSub.data.subscription.reminder.needed === false);
    const soon = new Date(Date.now() + 2 * 86400000).toISOString();
    const setSub = await j('POST', `/api/v1/admin/drivers/${capB.id}/subscription`,
      { expires_at: soon, amount_egp: 100 }, adminH);
    check('6: admin sets subscription; expiring-soon reminder data',
      setSub.status === 200 && setSub.data.subscription.status === 'expiring_soon' &&
      setSub.data.subscription.days_left === 2 &&
      setSub.data.subscription.reminder.needed === true &&
      setSub.data.subscription.reminder.message_ar.includes('اشتراكك'),
      JSON.stringify(setSub.data.subscription));
    const expiredAt = new Date(Date.now() - 86400000).toISOString();
    await j('POST', `/api/v1/admin/drivers/${capA.id}/subscription`,
      { expires_at: expiredAt }, adminH);
    const reminders = await j('GET', '/api/v1/admin/subscription-reminders',
      undefined, adminH);
    check('6: admin reminder list has expiring + expired captains',
      reminders.data.reminders.length === 2 &&
      reminders.data.reminders.some((r) => r.subscription.status === 'expired'));
    const extended = await j('POST', `/api/v1/admin/drivers/${capA.id}/subscription`,
      { days: 30 }, adminH);
    check('6: extending by days reactivates the subscription',
      extended.data.subscription.status === 'active' &&
      extended.data.subscription.days_left >= 29);
    const pubDrivers = await j('GET', '/api/v1/drivers');
    check('6: subscription never leaks to rider-facing driver view',
      pubDrivers.data.drivers.every((d) => !('subscription_expires_at' in d) &&
        !('subscription' in d)));

    // ---------- 7. SOS to admin instantly ----------
    const wsEvents = [];
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?role=admin&subject_id=admin&token=test-admin-token`);
    await new Promise((resolve, reject) => {
      ws.on('open', resolve); ws.on('error', reject);
    });
    ws.on('message', (raw) => { try { wsEvents.push(JSON.parse(raw.toString())); } catch {} });
    const sos = await j('POST', '/api/v1/sos',
      { lat: QUS.lat, lng: QUS.lng, message: 'محتاج مساعدة' }, rider1.h);
    check('7: SOS stored active with location',
      sos.status === 201 && sos.data.sos.status === 'active' &&
      sos.data.sos.lat === QUS.lat && sos.data.admin_notified === true,
      JSON.stringify(sos.data).slice(0, 250));
    await sleep(300);
    const sosEvent = wsEvents.find((e) => e.type === 'sos.alert');
    check('7: admin socket got SOS instantly with phone for call-back',
      !!sosEvent && sosEvent.sos.id === sos.data.sos.id &&
      sosEvent.sos.subject_phone === rider1.phone);
    const sosAgain = await j('POST', '/api/v1/sos',
      { lat: QUS.lat + 0.001, lng: QUS.lng }, rider1.h);
    check('7: repeat press within 60s updates same alert (no spam)',
      sosAgain.status === 200 && sosAgain.data.deduped === true &&
      sosAgain.data.sos.id === sos.data.sos.id &&
      sosAgain.data.sos.lat === QUS.lat + 0.001);
    const noLoc = await j('POST', '/api/v1/sos', {}, (await rider()).h);
    check('7: SOS without any location refused honestly',
      noLoc.status === 400 && noLoc.data.error === 'sos_location_required');
    const capSos = await j('POST', '/api/v1/sos', {}, capB.h);
    check('7: captain SOS falls back to his last GPS',
      capSos.status === 201 && Math.abs(capSos.data.sos.lat - near(0.004).lat) < 1e-9);
    const adminSos = await j('GET', '/api/v1/admin/sos?status=active', undefined, adminH);
    check('7: admin SOS list shows active alerts',
      adminSos.data.sos_alerts.length === 2);
    const ack = await j('POST', `/api/v1/admin/sos/${sos.data.sos.id}/ack`, {}, adminH);
    check('7: admin ack', ack.data.sos.status === 'acknowledged' && !!ack.data.sos.acknowledged_at);
    const resolved = await j('POST', `/api/v1/admin/sos/${sos.data.sos.id}/resolve`, {}, adminH);
    check('7: admin resolve', resolved.data.sos.status === 'resolved');
    const reResolve = await j('POST', `/api/v1/admin/sos/${sos.data.sos.id}/resolve`, {}, adminH);
    check('7: resolving twice refused', reResolve.status === 409);
    ws.close();

    // ---------- 8. rolling rating (recent 20) ----------
    // 25 ratings: oldest 5 are 1-star, recent 20 are 5-star.
    // Rolling (recent 20) = 5.00; all-time = 4.20.
    for (let i = 0; i < 25; i++) {
      const tripId = randomUUID();
      const ts = new Date(Date.now() - (25 - i) * 60000).toISOString();
      db.prepare(`INSERT INTO trips (id, kind, rider_id, vehicle_type_key, status,
          from_lat, from_lng, fare, driver_id, created_at, updated_at)
        VALUES (?, 'ride', ?, 'tuk-tuk', 'completed', ?,?, 10, ?, ?,?)`)
        .run(tripId, rider1.id, QUS.lat, QUS.lng, capD.id, ts, ts);
      db.prepare(`INSERT INTO trip_ratings (id, trip_id, rider_id, driver_id, stars, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?)`)
        .run(randomUUID(), tripId, rider1.id, capD.id, i < 5 ? 1 : 5, ts, ts);
    }
    db.close();
    const ratings = await j('GET', `/api/v1/drivers/${capD.id}/ratings`);
    check('8: headline rating is rolling recent-20 average',
      ratings.data.rating === 5 && ratings.data.rating_recent_count === 20 &&
      ratings.data.rating_window === 20, JSON.stringify(ratings.data).slice(0, 250));
    check('8: all-time average still shown honestly',
      ratings.data.rating_all_time === 4.2 && ratings.data.rating_count === 25);

    // ---------- restart: scheduled persistence + stored rolling rating ----------
    const restartWhen = new Date(Date.now() + 4000).toISOString();
    const booked2 = await j('POST', '/api/v1/trips/scheduled',
      tripBody({ scheduled_at: restartWhen }), rider1.h);
    check('4: booking before restart stored scheduled',
      booked2.status === 201 && booked2.data.trip.is_scheduled === true);
    await stop(child);
    ({ child } = await boot());
    const storedRating = await j('GET', '/api/v1/drivers/me/status', undefined, capD.h);
    check('8: stored driver rating recomputed to rolling at boot',
      storedRating.data.driver.rating === 5 && storedRating.data.driver.rating_count === 25,
      JSON.stringify(storedRating.data.driver.rating));
    // Captains' GPS is stale after restart; bring A back online fresh.
    await j('POST', `/api/v1/drivers/${capA.id}/online`,
      { online: true, ...near(0.001) }, capA.h);
    let dispatched2 = null;
    for (let i = 0; i < 40 && !dispatched2; i++) {
      await sleep(250);
      const got = await j('GET', `/api/v1/trips/${booked2.data.trip.id}`,
        undefined, rider1.h);
      if (got.data.trip.status === 'offered') dispatched2 = got.data.trip;
    }
    check('4: scheduled booking survives restart and dispatches at its time',
      !!dispatched2 && dispatched2.current_offer_driver_id === capA.id,
      JSON.stringify(dispatched2));
  } finally {
    await stop(child);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
