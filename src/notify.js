// Push notifications.
// Every notification is recorded in notifications_log first (the apps and
// the admin can see exactly what was meant to go out). Delivery:
//  - FCM configured (FCM_* env, see src/fcm.js) + device tokens stored in
//    push_tokens  -> really sent via FCM HTTP v1 (closed-app push), async.
//  - Otherwise -> honest no-op: logged as NOT SENT, channel 'stub'.
// `sent` in the synchronous return is always false: real delivery is async
// and is only claimed in the [fcm] log line after Google answers.
import { randomUUID } from 'node:crypto';
import { run, all } from './db.js';
import { fcmConfigured, sendFcmToTokens } from './fcm.js';

export function pushTokensFor(subjectRole, subjectId) {
  return all('SELECT token FROM push_tokens WHERE subject_role=? AND subject_id=?',
    subjectRole, subjectId).map((r) => r.token);
}

export function sendPush({ subjectRole, subjectId, tripId = null, title, body }) {
  const id = randomUUID();
  const tokens = subjectId ? pushTokensFor(subjectRole, subjectId) : [];
  const configured = fcmConfigured();
  const channel = configured && tokens.length ? 'fcm' : 'stub';
  run('INSERT INTO notifications_log (id, subject_role, subject_id, trip_id, title, body, channel) VALUES (?,?,?,?,?,?,?)',
    id, subjectRole, subjectId, tripId, title, body, channel);
  if (channel === 'fcm') {
    // Fire-and-forget: dispatch must never wait on Google. Failures are
    // logged by sendFcmToTokens; nothing here claims delivery up front.
    sendFcmToTokens(tokens, { title, body, data: { trip_id: tripId || '', kind: 'trip' } })
      .catch((e) => console.log(`[fcm] send error: ${e.message}`));
    console.log(`[push] queued via FCM to ${subjectRole}:${subjectId} (${tokens.length} device(s)) — ${title}`);
    return { id, sent: false, stub: false, fcm: { configured: true, devices: tokens.length } };
  }
  console.log(`[push-stub] to ${subjectRole}:${subjectId} — ${title} — ${body} ` +
    `(NOT SENT, ${configured ? 'no device token registered' : 'FCM not configured'})`);
  return { id, sent: false, stub: true, fcm: { configured, devices: tokens.length } };
}

export function notifyTripEvent(trip, eventTitle, eventBody) {
  if (!trip) return;
  if (trip.rider_id) sendPush({ subjectRole: 'rider', subjectId: trip.rider_id, tripId: trip.id, title: eventTitle, body: eventBody });
  if (trip.driver_id) sendPush({ subjectRole: 'driver', subjectId: trip.driver_id, tripId: trip.id, title: eventTitle, body: eventBody });
}
