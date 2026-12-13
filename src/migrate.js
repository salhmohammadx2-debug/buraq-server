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
import { LEGACY_DEMO_DRIVERS, LEGACY_FEED_POSTS } from './seed-data.js';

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
