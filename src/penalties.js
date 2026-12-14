// Scheduled-cancellation penalty (Saleh, 2026-12-14, corrected):
// cancelling within 1 hour AFTER BOOKING (exactly 60 min included) is
// FREE; cancelling after that first hour costs a QUARTER (25%) of the
// fare, whenever the ride itself was scheduled for. The amount is added to the rider's NEXT trip fare; that
// trip's captain collects it in cash and confirms collection in the app,
// and the amount is credited against his monthly subscription (the
// admin effectively receives it). Cancelling more than 1 hour before
// is free. Everything is server-enforced: the cancel endpoint refuses
// an unconfirmed penalty cancel, the penalty attaches to the next trip
// at creation (never client-supplied), returns to pending if that trip
// is cancelled / ends no_driver, and only the assigned captain of the
// completed trip can confirm collection (idempotent, credited once).
import { randomUUID } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';

export const PENALTY_WINDOW_MS = 60 * 60 * 1000;
export const PENALTY_RATE = 0.25;
// Immediate trip (Saleh): after the captain accepts and the rider is
// waiting, cancelling more than 10 minutes after acceptance costs 5%
// of the fare. Before acceptance / within 10 minutes is free.
export const IMMEDIATE_FREE_MINUTES = 10;
export const IMMEDIATE_PENALTY_RATE = 0.05;
const round2 = (n) => n == null ? null : +Number(n).toFixed(2);

// Gross fare the penalty is half of: a free trip's original fare, else
// the trip fare (coupon trips keep fare GROSS; shared fare is the seat
// share). Unpriced trips (shipping quote pending) have no fare to halve.
export function penaltyFareBasis(trip) {
  if (!trip) return null;
  if (trip.free_trip && trip.original_fare_egp != null) {
    return round2(trip.original_fare_egp);
  }
  return trip.fare == null ? null : round2(trip.fare);
}

// Would cancelling this trip right now incur the penalty? Only a
// rider-cancelled SCHEDULED booking more than 1 hour after it was
// BOOKED (trip.created_at). Exactly 60 minutes is still free.
export function scheduledCancelPenalty(trip, now = Date.now()) {
  if (!trip || !trip.scheduled_at || !trip.rider_id) return null;
  if (['completed', 'cancelled', 'no_driver', 'boarded'].includes(trip.status)) {
    return null;
  }
  // created_at is SQLite UTC ('YYYY-MM-DD HH:MM:SS') or ISO with Z.
  const raw = String(trip.created_at || '');
  const bookedAt = new Date(/Z$|[+-]\d\d:?\d\d$/.test(raw)
    ? raw : raw.replace(' ', 'T') + 'Z').getTime();
  if (!Number.isFinite(bookedAt)) return null;
  const msSinceBooking = now - bookedAt;
  // Whole minutes: the 60th minute (60:00-60:59) is still free, the
  // 61st is penalized («الساعة بالظبط مجاناً»). created_at is stored
  // to the second, so sub-minute precision would punish unfairly.
  if (Math.floor(msSinceBooking / 60000) <= 60) return null;
  const fare = penaltyFareBasis(trip);
  if (fare == null || fare <= 0) return null;
  const amount = round2(fare * PENALTY_RATE);
  if (!(amount > 0)) return null; // never a 0.00 penalty to confirm/collect
  return { fare_egp: fare, amount_egp: amount,
    rate: PENALTY_RATE, scheduled_at: trip.scheduled_at,
    booked_at: new Date(bookedAt).toISOString(),
    minutes_since_booking: Math.round(msSinceBooking / 60000) };
}

function parseStamp(raw) {
  const v = String(raw || '');
  const ms = new Date(/Z$|[+-]\d\d:?\d\d$/.test(v)
    ? v : v.replace(' ', 'T') + 'Z').getTime();
  return Number.isFinite(ms) ? ms : null;
}
// Immediate-trip quote: captain accepted, rider still waiting
// (accepted/en_route/arrived, not boarded), >10 whole minutes since
// acceptance. No captain yet => null (free).
export function immediateCancelPenalty(trip, now = Date.now()) {
  if (!trip || !trip.rider_id || !trip.driver_id || !trip.accepted_at) {
    return null;
  }
  if (!['accepted', 'en_route', 'arrived'].includes(trip.status)) return null;
  const acceptedAt = parseStamp(trip.accepted_at);
  if (acceptedAt == null) return null;
  const minutes = Math.floor((now - acceptedAt) / 60000);
  if (minutes <= IMMEDIATE_FREE_MINUTES) return null;
  const fare = penaltyFareBasis(trip);
  if (fare == null || fare <= 0) return null;
  const amount = round2(fare * IMMEDIATE_PENALTY_RATE);
  if (!(amount > 0)) return null;
  return { kind: 'immediate_cancel', fare_egp: fare,
    amount_egp: amount,
    rate: IMMEDIATE_PENALTY_RATE, scheduled_at: trip.scheduled_at || null,
    accepted_at: new Date(acceptedAt).toISOString(),
    minutes_since_acceptance: minutes };
}
// The quote that applies to a rider cancel right now: scheduled (25%
// after the first hour since booking) and/or immediate (5% after 10
// minutes since captain acceptance) — the larger one, never both.
export function cancelPenaltyQuote(trip, now = Date.now()) {
  const scheduled = scheduledCancelPenalty(trip, now);
  const immediate = immediateCancelPenalty(trip, now);
  const quotes = [
    scheduled && { kind: 'scheduled_cancel', ...scheduled },
    immediate,
  ].filter(Boolean);
  if (!quotes.length) return null;
  return quotes.sort((a, b) => b.amount_egp - a.amount_egp)[0];
}

export function penaltyView(p) {
  if (!p) return null;
  const rider = p.rider_id
    ? row('SELECT name FROM riders WHERE id=?', p.rider_id) : null;
  const captain = p.collected_by_driver_id
    ? row('SELECT name FROM drivers WHERE id=?', p.collected_by_driver_id) : null;
  // Ledger: which transaction carried/collected this penalty, and who.
  const attachedTrip = p.attached_trip_id
    ? row('SELECT kind FROM trips WHERE id=?', p.attached_trip_id) : null;
  const sourceTrip = p.source_trip_id
    ? row('SELECT kind FROM trips WHERE id=?', p.source_trip_id) : null;
  return { id: p.id, rider_id: p.rider_id,
    rider_name: rider ? rider.name : '',
    source_trip_id: p.source_trip_id,
    attached_trip_id: p.attached_trip_id ?? null,
    attached_trip_kind: attachedTrip ? attachedTrip.kind : null,
    transaction_type: attachedTrip ? attachedTrip.kind : null,
    source_trip_kind: sourceTrip ? sourceTrip.kind : null,
    collected_transaction_type: p.status === 'collected' && attachedTrip
      ? attachedTrip.kind : null,
    kind: p.kind || 'scheduled_cancel',
    fare_egp: p.fare_egp, amount_egp: p.amount_egp,
    rate: p.kind === 'immediate_cancel' ? IMMEDIATE_PENALTY_RATE : PENALTY_RATE,
    scheduled_at: p.scheduled_at, status: p.status,
    collected_by_driver_id: p.collected_by_driver_id ?? null,
    collected_by_name: captain ? captain.name : '',
    collected_at: p.collected_at ?? null,
    subscription_credit_egp: p.subscription_credit_egp ?? null,
    waived_by: p.waived_by || '', waive_reason: p.waive_reason || '',
    created_at: p.created_at, updated_at: p.updated_at };
}

// Record the penalty for a just-cancelled scheduled trip (once per
// source trip, however many times the cancel is retried).
export function createPenaltyForCancelledTrip(trip, quote) {
  if (!quote) return null;
  run(`INSERT OR IGNORE INTO rider_penalties
      (id, rider_id, source_trip_id, fare_egp, amount_egp, scheduled_at,
       status, kind)
      VALUES (?,?,?,?,?,?,'pending',?)`,
    randomUUID(), trip.rider_id, trip.id, quote.fare_egp,
    quote.amount_egp, quote.scheduled_at || null,
    quote.kind || 'scheduled_cancel');
  return penaltyView(row(
    'SELECT * FROM rider_penalties WHERE source_trip_id=?', trip.id));
}

export function pendingPenaltiesForRider(riderId) {
  if (!riderId) return [];
  return all(`SELECT * FROM rider_penalties
    WHERE rider_id=? AND status='pending' ORDER BY created_at`, riderId);
}
export function pendingPenaltyTotal(riderId) {
  return round2(pendingPenaltiesForRider(riderId)
    .reduce((s, p) => s + Number(p.amount_egp || 0), 0));
}

// Attach every pending penalty to the rider's next transaction at
// creation — ANY type: ride, order, shipping (or shared seat). The
// amount rides on top of its price; that captain collects it in cash.
// Returns the total added on top of that transaction's payable price.
export function attachPendingPenalties(trip) {
  if (!trip || !trip.rider_id) return 0;
  // Never park a penalty on a future scheduled booking: it would sit
  // 'attached' for up to 30 days while the rider takes immediate trips
  // penalty-free. It attaches when the booking actually dispatches
  // (sweepScheduledTrips) or to the next immediate transaction.
  if (trip.scheduled_at && !trip.dispatched_at &&
      new Date(trip.scheduled_at).getTime() > Date.now()) return 0;
  const pending = pendingPenaltiesForRider(trip.rider_id);
  if (!pending.length) return 0;
  const total = round2(pending.reduce(
    (s, p) => s + Number(p.amount_egp || 0), 0));
  for (const p of pending) {
    run(`UPDATE rider_penalties SET status='attached', attached_trip_id=?,
        updated_at=? WHERE id=? AND status='pending'`,
      trip.id, nowIso(), p.id);
  }
  run('UPDATE trips SET penalty_egp=?, updated_at=? WHERE id=?',
    total, nowIso(), trip.id);
  return total;
}

// The carrying trip did not complete (cancelled / no_driver): the
// penalty is NOT lost and NOT collected — it goes back to pending for
// the rider's following trip. A retry-offer of the same trip re-attaches
// it via attachPendingPenalties.
export function releaseAttachedPenalties(tripId) {
  const attached = all(`SELECT * FROM rider_penalties
    WHERE attached_trip_id=? AND status='attached'`, tripId);
  if (!attached.length) return 0;
  run(`UPDATE rider_penalties SET status='pending', attached_trip_id=NULL,
      updated_at=? WHERE attached_trip_id=? AND status='attached'`,
    nowIso(), tripId);
  run('UPDATE trips SET penalty_egp=0, updated_at=? WHERE id=?',
    nowIso(), tripId);
  return attached.length;
}

export function penaltiesForTrip(tripId) {
  return all(`SELECT * FROM rider_penalties
    WHERE attached_trip_id=? ORDER BY created_at`, tripId).map(penaltyView);
}
export function penaltyTotalForTrip(trip) {
  if (!trip) return 0;
  const attached = row(`SELECT COALESCE(SUM(amount_egp),0) AS s
    FROM rider_penalties WHERE attached_trip_id=?
      AND status IN ('attached','collected')`, trip.id);
  return round2(attached ? attached.s : 0);
}

// Captain confirms he collected the penalty cash on the completed
// carrying trip: penalties become collected and the amount is credited
// to his subscription balance exactly once (repeat confirm = no-op).
export function collectPenaltiesForTrip(trip, driverId) {
  const attached = all(`SELECT * FROM rider_penalties
    WHERE attached_trip_id=? AND status='attached'`, trip.id);
  const already = all(`SELECT * FROM rider_penalties
    WHERE attached_trip_id=? AND status='collected'`, trip.id);
  const balance = () => round2(row(
    'SELECT subscription_credit_egp FROM drivers WHERE id=?',
    driverId)?.subscription_credit_egp || 0);
  if (!attached.length) {
    // Idempotent repeat: the SAME result as the first confirmation
    // (same collected total, same balance), never a second credit.
    return { collected_egp: round2(already.reduce(
        (s, p) => s + Number(p.amount_egp || 0), 0)),
      already_collected: already.length > 0,
      idempotent: already.length > 0,
      penalties: already.map(penaltyView),
      subscription_credit_balance_egp: balance() };
  }
  const ts = nowIso();
  // Only penalties this call actually flips attached->collected are
  // credited; a concurrent repeat flips none and credits nothing.
  let total = 0;
  for (const p of attached) {
    const flipped = run(`UPDATE rider_penalties SET status='collected',
        collected_by_driver_id=?, collected_at=?,
        subscription_credit_egp=?, updated_at=?
        WHERE id=? AND status='attached'`,
      driverId, ts, p.amount_egp, ts, p.id);
    if (flipped.changes) total = round2(total + Number(p.amount_egp || 0));
  }
  if (total > 0) {
    run(`UPDATE drivers SET
        subscription_credit_egp=COALESCE(subscription_credit_egp,0)+?,
        updated_at=? WHERE id=?`, total, ts, driverId);
  }
  const settled = penaltiesForTrip(trip.id)
    .filter((p) => p.status === 'collected');
  return { collected_egp: round2(settled.reduce(
      (s, p) => s + Number(p.amount_egp || 0), 0)),
    already_collected: total === 0 && settled.length > 0,
    idempotent: total === 0 && settled.length > 0,
    penalties: penaltiesForTrip(trip.id),
    subscription_credit_balance_egp: balance() };
}

export function registerPenaltyRoutes(route, ctx) {
  const { adminOnly, getTrip, publicTrip, authorizeDriverSelf,
    broadcastTrip, emitToAdmins } = ctx;

  // Admin visibility: every penalty with rider, status and collector.
  const adminList = (req) => {
    const status = req.query.status || '';
    const rows = status
      ? all(`SELECT * FROM rider_penalties WHERE status=?
             ORDER BY created_at DESC LIMIT 200`, status)
      : all(`SELECT * FROM rider_penalties
             ORDER BY created_at DESC LIMIT 200`);
    const summary = {};
    for (const r of all(`SELECT status, COUNT(*) AS c,
        COALESCE(SUM(amount_egp),0) AS s FROM rider_penalties
        GROUP BY status`)) {
      summary[r.status] = { count: r.c, total_egp: round2(r.s) };
    }
    return { penalties: rows.map(penaltyView), summary };
  };
  route('GET', '/api/v1/admin/penalties', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    return adminList(req);
  });
  route('GET', '/admin/penalties', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    return adminList(req);
  });
  // Admin may waive a pending/attached penalty (recorded, never silent).
  route('POST', '/api/v1/admin/penalties/:id/waive',
    (req, params, body, auth) => {
      if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
      const p = row('SELECT * FROM rider_penalties WHERE id=?', params.id);
      if (!p) return { status: 404, error: 'penalty_not_found' };
      if (!['pending', 'attached'].includes(p.status)) {
        return { status: 409, error: 'penalty_not_waivable',
          penalty: penaltyView(p) };
      }
      const reason = typeof body?.reason === 'string'
        ? body.reason.trim().slice(0, 500) : '';
      run(`UPDATE rider_penalties SET status='waived', waived_by=?,
          waive_reason=?, updated_at=? WHERE id=?`,
        auth.subjectId || 'admin', reason, nowIso(), p.id);
      if (p.attached_trip_id) {
        const t = getTrip(p.attached_trip_id);
        if (t) {
          run('UPDATE trips SET penalty_egp=?, updated_at=? WHERE id=?',
            penaltyTotalForTrip(t), nowIso(), t.id);
          broadcastTrip(getTrip(t.id));
        }
      }
      return { penalty: penaltyView(
        row('SELECT * FROM rider_penalties WHERE id=?', p.id)) };
    });
  // Rider sees his own penalties (pending total rides on his next trip).
  route('GET', '/api/v1/penalties/mine', (req, params, body, auth) => {
    if (!auth || auth.role !== 'rider') {
      return { status: 403, error: 'rider_token_required' };
    }
    const rows = all(`SELECT * FROM rider_penalties WHERE rider_id=?
      ORDER BY created_at DESC LIMIT 100`, auth.subjectId);
    return { penalties: rows.map(penaltyView),
      pending_total_egp: pendingPenaltyTotal(auth.subjectId) };
  });
  // Captain confirms penalty cash collection on his completed trip.
  const confirmCollection = (req, params, body, auth) => {
    const trip = getTrip(params.id);
    if (!trip) return { status: 404, error: 'trip_not_found' };
    const driverId = auth && auth.role === 'driver' ? auth.subjectId
      : (body?.driver_id || trip.driver_id || null);
    if (!driverId || !authorizeDriverSelf(auth, driverId)) {
      return { status: 403, error: 'driver_token_required' };
    }
    if (trip.driver_id !== driverId) {
      return { status: 403, error: 'not_your_trip', trip: publicTrip(trip) };
    }
    if (trip.status !== 'completed') {
      return { status: 409, error: 'trip_not_completed',
        trip: publicTrip(trip) };
    }
    const result = collectPenaltiesForTrip(trip, driverId);
    const fresh = getTrip(trip.id);
    broadcastTrip(fresh);
    emitToAdmins({ type: 'penalty.collected', trip_id: trip.id,
      driver_id: driverId, collected_egp: result.collected_egp,
      subscription_credit_balance_egp:
        result.subscription_credit_balance_egp });
    return { trip: publicTrip(fresh), ...result };
  };
  route('POST', '/api/v1/trips/:id/penalty-collected', confirmCollection);
  route('POST', '/api/v1/trips/:id/confirm-penalty-collection',
    confirmCollection);
}
