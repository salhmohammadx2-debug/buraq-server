// Boot migration: remove the OLD seeded demo records from an existing DB.
//
// Old versions seeded 5 demo drivers + 2 feed posts on first start. Saleh's
// phone already has such a database, so deleting the seed code is not
// enough — the rows themselves must go, without ever touching real records.
//
// Identification is deliberately conservative and exact (see seed-data.js):
//  - Driver = seeded demo ONLY if is_demo=1 AND phone IS NULL AND
//    (name, vehicle_type_key, plate) exactly match a legacy seed entry.
//    Real registered captains have is_demo=0 and a phone, so they can never
//    match. Coordinates/rating are NOT matched because the old captain app
//    bound itself to a demo driver and moved its location.
//  - Feed post = seeded demo ONLY if (kind, title, body) exactly match a
//    legacy seed entry.
// The cleanup runs once, guarded by admin_settings 'demo_cleanup_v1', inside
// one transaction, so a future admin post that happens to reuse the old text
// (or a real driver with a similar name) is never deleted on a later boot.
// It is idempotent: after the first run there is nothing left to remove.
//
// Foreign keys: trips that referenced a demo driver are PRESERVED (a real
// rider's history is not deleted) — driver references are nulled, demo ids
// are stripped from offered_driver_ids, and a trip that was mid-offer /
// mid-ride with a demo driver becomes status='no_driver' honestly.
// Completed/cancelled trips keep their status. Demo drivers' auth tokens and
// push tokens are deleted; feed likes on seeded posts are deleted with them.
import { db, row, all, run, nowIso } from './db.js';
import { LEGACY_DEMO_DRIVERS, LEGACY_FEED_POSTS, RETIRED_VEHICLE_TYPE_KEYS } from './seed-data.js';

export function runDemoCleanup() {
  const done = row("SELECT value FROM admin_settings WHERE key='demo_cleanup_v1'");
  if (done) {
    console.log('[migrate] demo cleanup already applied, nothing to do');
    return { alreadyApplied: true, driversRemoved: 0, feedPostsRemoved: 0 };
  }

  const demoDrivers = [];
  for (const seed of LEGACY_DEMO_DRIVERS) {
    const matches = all(
      `SELECT id FROM drivers
        WHERE is_demo=1 AND phone IS NULL AND name=? AND vehicle_type_key=? AND plate=?`,
      seed.name, seed.vehicle_type_key, seed.plate);
    demoDrivers.push(...matches.map((m) => m.id));
  }
  const demoPosts = [];
  for (const seed of LEGACY_FEED_POSTS) {
    const matches = all(
      'SELECT id FROM feed_posts WHERE kind=? AND title=? AND body=?',
      seed.kind, seed.title, seed.body);
    demoPosts.push(...matches.map((m) => m.id));
  }

  let tripsDetached = 0, tokensRemoved = 0, likesRemoved = 0;
  db.exec('BEGIN');
  try {
    for (const driverId of demoDrivers) {
      // Detach trips (preserve rider history, never delete the trip).
      const trips = all(
        'SELECT id, status, driver_id, current_offer_driver_id, offered_driver_ids, offer_status FROM trips WHERE driver_id=? OR current_offer_driver_id=?',
        driverId, driverId);
      for (const t of trips) {
        const offered = JSON.parse(t.offered_driver_ids || '[]').filter((id) => id !== driverId);
        const wasCurrent = t.current_offer_driver_id === driverId;
        const wasAssigned = t.driver_id === driverId;
        const midFlight = ['requested', 'offered', 'accepted', 'en_route', 'arrived', 'boarded'].includes(t.status);
        run(`UPDATE trips SET
               driver_id = CASE WHEN driver_id=? THEN NULL ELSE driver_id END,
               current_offer_driver_id = CASE WHEN current_offer_driver_id=? THEN NULL ELSE current_offer_driver_id END,
               offered_driver_ids = ?,
               status = ?,
               offer_status = ?,
               offer_expires_at = CASE WHEN current_offer_driver_id=? THEN NULL ELSE offer_expires_at END,
               updated_at = ?
             WHERE id = ?`,
          driverId, driverId, JSON.stringify(offered),
          (wasCurrent || wasAssigned) && midFlight ? 'no_driver' : t.status,
          (wasCurrent || wasAssigned) && midFlight ? 'driver_removed' : (t.offer_status || ''),
          driverId, nowIso(), t.id);
        tripsDetached++;
      }
      // Also strip the id from offered lists of trips not otherwise touched.
      const offeredTrips = all("SELECT id, offered_driver_ids FROM trips WHERE offered_driver_ids LIKE ?", `%"${driverId}"%`);
      for (const t of offeredTrips) {
        const offered = JSON.parse(t.offered_driver_ids || '[]').filter((id) => id !== driverId);
        run('UPDATE trips SET offered_driver_ids=? WHERE id=?', JSON.stringify(offered), t.id);
      }
      tokensRemoved += run("DELETE FROM auth_tokens WHERE role='driver' AND subject_id=?", driverId).changes;
      tokensRemoved += run("DELETE FROM push_tokens WHERE subject_role='driver' AND subject_id=?", driverId).changes;
      run('DELETE FROM drivers WHERE id=?', driverId);
    }
    for (const postId of demoPosts) {
      likesRemoved += run('DELETE FROM feed_likes WHERE post_id=?', postId).changes;
      run('DELETE FROM feed_posts WHERE id=?', postId);
    }
    run(`INSERT INTO admin_settings (key, value, updated_at) VALUES ('demo_cleanup_v1', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      JSON.stringify({ drivers_removed: demoDrivers.length, feed_posts_removed: demoPosts.length, at: nowIso() }),
      nowIso());
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }

  console.log(`[migrate] demo cleanup: removed ${demoDrivers.length} seeded demo driver(s), ` +
    `${demoPosts.length} seeded feed post(s), detached ${tripsDetached} trip(s), ` +
    `deleted ${tokensRemoved} token(s), ${likesRemoved} feed like(s). Real records untouched.`);
  return {
    alreadyApplied: false,
    driversRemoved: demoDrivers.length,
    feedPostsRemoved: demoPosts.length,
    tripsDetached, tokensRemoved, likesRemoved,
  };
}

// Boot migration: retire vehicle types Saleh excluded (covered Toyota,
// 2026-12-13 — shared is microbus only). Unlike the demo cleanup this runs
// on EVERY boot and is idempotent, so a retired type can never quietly
// come back (old DB, restored backup, manual edit): each boot re-asserts
// the retirement and only reports when something actually changed.
//
// Nothing is deleted. What changes, and only this:
//  - vehicle_types rows for a retired key are deactivated (active=0), so
//    they vanish from vehicle-types/fares/availability; the rows (and
//    their fare history) stay in the DB, readable but not selectable.
//  - Captains registered with a retired type are forced offline. Their
//    accounts, status, documents and history are untouched: they can
//    still sign in, read their status, and request a vehicle change to
//    an active type; they simply can never go online or be dispatched
//    on the retired vehicle (also enforced live in src/server.js).
//  - Trips still awaiting a driver on a retired type (requested/offered)
//    end honestly as no_driver / offer_status='vehicle_type_retired',
//    with the pending offer cleared. Trips already accepted or beyond
//    (passenger with the captain) and completed/cancelled history are
//    preserved exactly as they are — nobody is stranded mid-ride.
//  - Remaining active shared seats on a retired vehicle re-split their
//    stored total among the seats that remain (ended seats no longer
//    count toward the divisor).
//  - A stored app-config shared-pricing description that is still the
//    old built-in default (naming the Toyota) is replaced with the
//    microbus-only default; an admin-written custom text is left alone.
const OLD_SHARED_DESCRIPTION = 'الميكروباص والتويوتا: سعر المركبة الكلي بيتوزع على الركاب، ومحدش يدفع السعر كله لوحده؛ نصيب الراكب بيقل كل ما المقاعد تتملى.';
const NEW_SHARED_DESCRIPTION = 'الميكروباص: سعر المركبة الكلي بيتوزع على الركاب، ومحدش يدفع السعر كله لوحده؛ نصيب الراكب بيقل كل ما المقاعد تتملى.';
const SHARED_ACTIVE_STATUSES = ['requested', 'offered', 'accepted', 'en_route', 'arrived', 'boarded'];

export function runRetiredVehicleTypes() {
  const keys = RETIRED_VEHICLE_TYPE_KEYS;
  if (!keys.length) return { typesDeactivated: 0, driversForcedOffline: 0, tripsEnded: 0 };
  const marks = keys.map(() => '?').join(',');
  let typesDeactivated = 0, driversForcedOffline = 0, tripsEnded = 0, seatsResplit = 0;
  db.exec('BEGIN');
  try {
    typesDeactivated = run(
      `UPDATE vehicle_types SET active=0 WHERE key IN (${marks}) AND active<>0`,
      ...keys).changes;
    driversForcedOffline = run(
      `UPDATE drivers SET online=0, updated_at=? WHERE vehicle_type_key IN (${marks}) AND online<>0`,
      nowIso(), ...keys).changes;
    // Shared vehicles whose seat group is about to shrink (for re-split).
    const affectedVehicles = all(
      `SELECT DISTINCT driver_id FROM trips
        WHERE kind='shared' AND vehicle_type_key IN (${marks})
          AND status IN ('requested','offered') AND driver_id IS NOT NULL`,
      ...keys).map((r) => r.driver_id);
    tripsEnded = run(
      `UPDATE trips SET status='no_driver', offer_status='vehicle_type_retired',
         current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=?
       WHERE vehicle_type_key IN (${marks}) AND status IN ('requested','offered')`,
      nowIso(), ...keys).changes;
    for (const driverId of affectedVehicles) {
      const seats = all(
        `SELECT id, total_fare, fare FROM trips WHERE kind='shared' AND driver_id=?
           AND status IN (${SHARED_ACTIVE_STATUSES.map(() => '?').join(',')})
         ORDER BY created_at`,
        driverId, ...SHARED_ACTIVE_STATUSES);
      if (!seats.length) continue;
      for (const seat of seats) {
        const total = seat.total_fare ?? seat.fare ?? null;
        const per = total == null ? null : +(total / seats.length).toFixed(2);
        run('UPDATE trips SET fare=?, passenger_count=?, total_fare=?, updated_at=? WHERE id=?',
          per, seats.length, total, nowIso(), seat.id);
        seatsResplit++;
      }
    }
    const pricingRow = row("SELECT value FROM app_config WHERE key='pricing'");
    if (pricingRow) {
      try {
        const pricing = JSON.parse(pricingRow.value);
        if (pricing && pricing.shared && pricing.shared.description === OLD_SHARED_DESCRIPTION) {
          pricing.shared.description = NEW_SHARED_DESCRIPTION;
          run("UPDATE app_config SET value=?, updated_at=? WHERE key='pricing'",
            JSON.stringify(pricing), nowIso());
        }
      } catch { /* corrupt stored config: defaults win, as in app-config.js */ }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
  if (typesDeactivated || driversForcedOffline || tripsEnded) {
    console.log(`[migrate] retired vehicle type(s) ${keys.join(', ')}: deactivated ` +
      `${typesDeactivated} fare row(s), forced ${driversForcedOffline} captain(s) offline, ` +
      `ended ${tripsEnded} unaccepted trip(s) as no_driver, re-split ${seatsResplit} shared seat(s). ` +
      'Existing records preserved readable, none deleted.');
  }
  return { typesDeactivated, driversForcedOffline, tripsEnded, seatsResplit };
}
