// Push notifications — STUBBED provider interface.
// No real push is ever sent by this code. FCM (Firebase Cloud Messaging)
// is free of charge, but it needs a Firebase project + service credentials,
// which do not exist yet. This module records every notification in
// notifications_log (so the apps and the admin can see what WOULD be sent)
// and logs it. Plug in FCM later without changing the API.
import { randomUUID } from 'node:crypto';
import { run } from './db.js';

export function sendPush({ subjectRole, subjectId, tripId = null, title, body }) {
  const id = randomUUID();
  run('INSERT INTO notifications_log (id, subject_role, subject_id, trip_id, title, body, channel) VALUES (?,?,?,?,?,?,?)',
    id, subjectRole, subjectId, tripId, title, body, 'stub');
  console.log(`[push-stub] to ${subjectRole}:${subjectId} — ${title} — ${body} (NOT SENT, provider not connected)`);
  return { id, sent: false, stub: true };
}

export function notifyTripEvent(trip, eventTitle, eventBody) {
  if (!trip) return;
  if (trip.rider_id) sendPush({ subjectRole: 'rider', subjectId: trip.rider_id, tripId: trip.id, title: eventTitle, body: eventBody });
  if (trip.driver_id) sendPush({ subjectRole: 'driver', subjectId: trip.driver_id, tripId: trip.id, title: eventTitle, body: eventBody });
}
