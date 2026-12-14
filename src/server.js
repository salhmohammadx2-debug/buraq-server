// Buraq backend server — real-driver version (no demo data anywhere).
// Plain Node.js HTTP + WebSocket, SQLite storage. No build step.
// Runs identically on a local PC, a free cloud VM, or a VPS (config only).
//
// Rules enforced here (never trust the client alone):
//  - Sequential dispatch: one driver at a time, nearest first, never broadcast.
//  - Meter floor: ride fares come from vehicle_types (placeholders until
//    the admin sets them). Saleh's pricing rules: shared microbus
//    total split among passengers; shipping tricycle/quarter-truck priced
//    by the owner quoting on cargo type/weight/distance (customer accepts
//    or rejects, no fixed meter); orders 20 EGP up to 1500 m, +10 EGP
//    per extra km (extra meter = 0.01), rounded to the nearest pound.
//  - Privacy: driver phone numbers are NEVER sent to riders.
//  - Cash only: no wallet, no electronic payment anywhere.
//  - A trip ends only by rider cancel (or completion); closing the app never ends it.
//  - Drivers exist only by real captain registration. No seeded/demo drivers,
//    no seeded feed posts (old seeded rows are removed by src/migrate.js).
//  - Dispatch offers only to real, APPROVED (admin-reviewed), online drivers
//    whose GPS location is fresh (<= LOCATION_FRESH_MS, default 5 min —
//    long enough for the captain app to sit in the background on the same
//    phone while the rider orders; the captain heartbeats every ~20s).
//    Each offer expires after the admin-set offer_timeout_seconds
//    (app-config; OFFER_TIMEOUT_MS env until set, default 30s) and passes to
//    the next driver; when nobody is left the trip is honestly 'no_driver'.
//  - Captain work modes: a captain takes ONE kind of work at a time —
//    'passengers' (tuk-tuk/motorcycle/private-car), 'orders'
//    (motorcycle/tricycle), 'shipping' (tricycle/quarter-truck) or
//    'microbus_trips' (microbus). The mode is persisted on his account,
//    cannot change mid-trip (pending offer / active trip / shared seats),
//    and dispatch + availability only ever count/offer captains whose
//    mode matches the trip kind AND whose vehicle fits that mode.
//  - Suggestions 11/12/14/15 (src/growth.js): peak-time demand alerts with
//    admin-configurable Qus patterns + live demand; discount coupons
//    (admin CRUD, first-ride/limits/window rules, fare stays gross and
//    payable_egp is the cash price); mutual rider<->captain blocks that
//    dispatch/availability/shared matching always exclude both ways;
//    admin demand statistics by Cairo hour/day/place/section.
//  - Offers (src/offers.js): captain first month free, then the admin-set
//    monthly price; rider 3 free ride trips every 6 months (fare 0,
//    original fare kept). Eligibility is bound server-side to
//    device_id+phone+account hashes and survives deletion/reinstall.
//    Admin controls: per-offer global stop/re-enable, reset-all,
//    per-person reset/disable/enable/adjust, full audit log. A coupon and
//    a free trip never stack on one ride (see createTrip).
//  - App-config (admin remote controls, fixed fields only — src/app-config.js):
//    maintenance, section toggles, voice order, verified-only dispatch and
//    the offer timeout are ENFORCED here, never trusted to the client.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { db, row, all, run, nowIso } from './db.js';
import { seedIfEmpty, qusRegionId } from './seed.js';
import { runDemoCleanup, runRetiredVehicleTypes } from './migrate.js';
import { RETIRED_VEHICLE_TYPE_KEYS } from './seed-data.js';
import { authenticate, requireRole, ensureAdminToken, issueToken, issueSession, lookupToken,
  hashPassword, verifyPassword, validatePassword, burnPasswordTime, auditAuth,
  lockState, recordAuthFailure, recordAuthSuccess, revokeSession, revokeAllSessions,
  listSessions, rotateRefresh, isOwner, tokenHash as requireHash } from './auth.js';
import { requestOtp, verifyOtp, otpStatus } from './otp.js';
import { gpsAnomalies, recordGpsAlerts, listSecurityAlerts } from './gps-guard.js';
import { setSmsConfig, sendSms } from './sms.js';
import { sendPush, notifyTripEvent } from './notify.js';
import { fcmConfigured, fcmStatus } from './fcm.js';
import { ticketPriceAutoUpdateStatus, fetchMetroFares, METRO_FARE_SOURCE_NAME } from './ticket-price-source.js';
import { getAppConfig, appConfigPayload, updateAppConfig, offerTimeoutMs,
  listAdminAudit, logAdminAudit, MAINTENANCE_DEFAULT_MESSAGE } from './app-config.js';
import { registerGrowthRoutes, isBlockedPair, blockedDriverIdsForRider,
  validateCoupon, reserveCouponForTrip, refreshTripDiscount,
  syncCouponForTrip, reactivateCouponForTrip, couponViewForTrip,
  tripCouponBasisFare, peakAlertsPayload, checkPeakTransitions,
  ensurePeakSeed } from './growth.js';
import { parseDeviceId, bindDevice, ensureRiderOffer, ensureCaptainOffer,
  freeTripsView, subscriptionView as offerSubscriptionView,
  subscriptionBlocksWork, planFreeTrip, markFreeTripReserved, settleFreeTrip,
  getOfferControls, setOfferEnabled, resetAllOffers, setPersonOfferDisabled,
  resetPersonEligibility, adjustRiderFreeTrips, resetRiderPeriod,
  adminGrantCaptainFreeMonth, markCaptainPaid, normalizeOfferKind,
  listOfferAudit, lookupEligibility, adminOfferViewFor, offerCounts,
  auditOffer, addMonths, monthlyPriceEgp } from './offers.js';
import { validAppType, deviceSeen, deviceMigrated, resetMigrationRound,
  migrationStats } from './devices.js';
import { createRateLimiter, envLimit } from './rate-limit.js';
import { cancelPenaltyQuote, createPenaltyForCancelledTrip,
  attachPendingPenalties, releaseAttachedPenalties, penaltiesForTrip,
  penaltyTotalForTrip, pendingPenaltyTotal,
  registerPenaltyRoutes } from './penalties.js';
import { registerLedgerRoutes } from './ledger.js';
import { registerPhotoRoutes, photoMetaList, deletePhotosFor,
  normalizeOwnedPhotoEntries, validateChatPhoto } from './photos.js';
import { registerMicrobusRoutes } from './microbus.js';
import { recordAdminEvent, adminEventView, listAdminEvents,
  adminEventsUnread, markAdminEventRead, markAllAdminEventsRead,
  backfillAdminEvents } from './admin-events.js';
// Flood limiters for surfaces the persisted auth lockout does not cover.
// Generous defaults (real apps never hit them), env-tunable, 429 honest.
const registerLimiter = createRateLimiter({
  max: envLimit('REGISTER_MAX_PER_HOUR', 600), windowMs: 3600000 });
const deviceReportLimiter = createRateLimiter({
  max: envLimit('DEVICE_REPORT_MAX_PER_HOUR', 2000), windowMs: 3600000 });
const chatLimiter = createRateLimiter({
  max: envLimit('CHAT_MAX_PER_MIN', 120), windowMs: 60000 });
const complaintLimiter = createRateLimiter({
  max: envLimit('COMPLAINT_MAX_PER_HOUR', 60), windowMs: 3600000 });
const captainFeedLimiter = createRateLimiter({
  max: envLimit('CAPTAIN_FEED_MAX_PER_HOUR', 5), windowMs: 3600000 });
// Unauthenticated OTP/reset requests: per-phone caps exist in otp.js, but
// SMS pumping rotates victim phones — cap the requesting IP as well.
const otpRequestLimiter = createRateLimiter({
  max: envLimit('OTP_REQUEST_MAX_PER_HOUR_IP', 30), windowMs: 3600000 });
function rateLimited(limiter, key) {
  const r = limiter.hit(key);
  return r.allowed ? null
    : { status: 429, error: 'too_many_requests', retry_after_seconds: r.retry_after_seconds };
}

seedIfEmpty();
runDemoCleanup(); // remove old seeded demo drivers/feed from existing DBs (once, exact-match)
runRetiredVehicleTypes(); // excluded types (covered Toyota) deactivated/offline, records preserved
ensureAdminToken(); // mints+prints once if needed; validation is by hash lookup
try { backfillAdminEvents(); } catch (e) { console.log('[admin-bell] backfill skipped:', e.message); }
function reqMeta(req) {
  return { ip: req?.ip || req?.socket?.remoteAddress || '',
    userAgent: req?.headers?.['user-agent'] || '',
    deviceLabel: '' };
}
// Offer device binding: parse + bind the app's device_id for an account,
// then let the offer engine grant/claim. Returns the fresh account row or
// an error result. Absent device_id is fine (eligibility stays pending).
function bindOfferDevice(role, acct, req, body = {}) {
  const parsed = parseDeviceId(req, body);
  if (parsed.error) return { errorResult: { status: 400, error: parsed.error } };
  let fresh = bindDevice(role, acct, parsed.deviceId);
  fresh = role === 'rider' ? ensureRiderOffer(fresh) : ensureCaptainOffer(fresh);
  return { account: fresh };
}
const VERSION = '0.4.0-real-accounts';

// ---------- captain work modes ----------
// One kind of work at a time, persisted on drivers.work_mode. A mode is
// only ever valid for the vehicles listed here; trip kinds map 1:1 onto
// modes, so dispatch filtering is mode + vehicle compatibility together.
const WORK_MODES = ['passengers', 'orders', 'shipping', 'microbus_trips'];
const WORK_MODE_VEHICLES = {
  passengers: ['tuk-tuk', 'motorcycle', 'private-car'],
  orders: ['motorcycle', 'tricycle'],
  shipping: ['tricycle', 'quarter-truck'],
  microbus_trips: ['microbus'],
};
const WORK_MODE_BY_KIND = {
  ride: 'passengers', order: 'orders',
  shipping: 'shipping', shared: 'microbus_trips',
};
const KIND_BY_WORK_MODE = {
  passengers: 'ride', orders: 'order',
  shipping: 'shipping', microbus_trips: 'shared',
};
const WORK_MODE_LABELS_AR = {
  passengers: 'مشاوير ركاب', orders: 'أوردرات',
  shipping: 'شحن', microbus_trips: 'رحلات ميكروباص',
};
function workModesForVehicle(vehicleTypeKey) {
  return WORK_MODES.filter((m) => WORK_MODE_VEHICLES[m].includes(vehicleTypeKey));
}
function workModeCompatible(mode, vehicleTypeKey) {
  return WORK_MODES.includes(mode) &&
    WORK_MODE_VEHICLES[mode].includes(vehicleTypeKey);
}
// The mode a captain starts in (registration / migration / vehicle change
// into a vehicle his old mode does not fit): his vehicle's usual work, so
// existing captains keep receiving what they received before modes existed.
function defaultWorkModeForVehicle(vehicleTypeKey) {
  if (vehicleTypeKey === 'microbus') return 'microbus_trips';
  if (vehicleTypeKey === 'tricycle' || vehicleTypeKey === 'quarter-truck') return 'shipping';
  return 'passengers';
}
// Effective mode of a driver row: the stored choice when it fits his
// vehicle, else the vehicle default (defense behind the boot migration
// that corrects incompatible rows — a stale row never dispatches wrong).
function driverWorkMode(d) {
  if (!d) return null;
  return workModeCompatible(d.work_mode, d.vehicle_type_key)
    ? d.work_mode : defaultWorkModeForVehicle(d.vehicle_type_key);
}
function workModeView(d) {
  const mode = driverWorkMode(d);
  return { work_mode: mode, work_mode_label_ar: WORK_MODE_LABELS_AR[mode] || '',
    available_work_modes: workModesForVehicle(d.vehicle_type_key),
    work_mode_labels_ar: WORK_MODE_LABELS_AR };
}

// ---------- helpers ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
  res.end(body);
}
const MAX_BODY_BYTES = 2 * 1024 * 1024;
function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    // Byte-accurate cap (string length undercounts multibyte Arabic).
    const chunks = []; let bytes = 0, tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return; // drain without buffering
      bytes += c.length;
      if (bytes > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const data = tooLarge ? '' : Buffer.concat(chunks).toString('utf8');
      if (tooLarge) return reject(new Error('body_too_large'));
      if (!data) {
        // Empty raw body is NOT the same as an explicit {}: destructive
        // admin actions (suspend) require a real JSON object body, so a
        // malformed/empty request can never suspend anyone by accident.
        const empty = {};
        Object.defineProperty(empty, '__empty_body', { value: true });
        return resolve(empty);
      }
      let parsed;
      try { parsed = JSON.parse(data); } catch { return reject(new Error('bad_json')); }
      // Every endpoint takes a JSON object; null/array/string/number bodies
      // are a client error (400), never a handler crash (500).
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new Error('invalid_body'));
      }
      resolve(parsed);
    });
    req.on('error', reject);
  });
}
function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371, dLa = (bLat - aLat) * Math.PI / 180, dLn = (bLng - aLng) * Math.PI / 180;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function publicDriver(d, { location = false } = {}) {
  if (!d) return null;
  // Rider-facing view: phone and documents NEVER leave the server toward
  // riders. Exact live GPS + plate are also private by default: the
  // public driver list must not be a stalking feed of every captain.
  // Only the rider he is offered to / assigned to (and admin) gets
  // location+plate, via { location: true } at those call sites.
  const { phone, documents_meta, is_demo, reject_reason, status_reason, held, password_hash,
    subscription_started_at, subscription_expires_at, subscription_amount_egp,
    subscription_plan, device_hash, offer_conflict_identity_id, password_updated_at,
    lat, lng, plate, location_updated_at, ...rest } = d;
  return { ...rest, work_mode: driverWorkMode(d),
    ...(location ? { lat, lng, plate, location_updated_at } : {}),
    verified: d.verified ? 1 : 0, online: d.online ? 1 : 0 };
}
function selfDriver(d) {
  // The captain's own view (registration / online responses): includes his
  // own phone and submitted-documents metadata.
  if (!d) return null;
  const { documents_meta, is_demo, password_hash, device_hash,
    offer_conflict_identity_id, ...rest } = d;
  let documents = {};
  try { documents = JSON.parse(documents_meta || '{}'); } catch { documents = {}; }
  return { ...rest, ...workModeView(d), documents, has_password: !!d.password_hash,
    subscription: subscriptionView(d) };
}
function adminDriver(d) {
  if (!d) return null;
  const completed = row("SELECT COUNT(*) AS c FROM trips WHERE driver_id=? AND status='completed'", d.id).c;
  return { ...selfDriver(d), completed_trips: completed, has_password: !!d.password_hash,
    photos: photoMetaList('driver', d.id),
    offer: adminOfferViewFor('driver', d) };
}
// Rider views: password_hash NEVER leaves the server in any payload.
function riderView(r) {
  if (!r) return null;
  const { password_hash, device_hash, offer_conflict_identity_id, ...rest } = r;
  return { ...rest, has_password: !!password_hash, free_trips: freeTripsView(r) };
}
function adminAccountView(a) {
  if (!a) return null;
  const { password_hash, ...rest } = a;
  return { ...rest, has_password: !!password_hash };
}
// Africa/Cairo calendar-day start (as a UTC stamp) N days ago. The
// captain's «النهاردة» is his Cairo day: a trip finished at 00:30 Cairo
// (22:30 UTC yesterday) belongs to today, not yesterday — UTC buckets
// silently moved his after-midnight earnings to the wrong day.
function cairoDayStart(daysAgo = 0, now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit',
    day: '2-digit' }).formatToParts(new Date(now - daysAgo * 86400000))
    .map((x) => [x.type, x.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const guess = Date.UTC(+parts.year, +parts.month - 1, +parts.day);
  const seen = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+seen.year, +seen.month - 1, +seen.day,
    +seen.hour % 24, +seen.minute, +seen.second);
  const startMs = guess - (asUtc - guess);
  return { date, ms: startMs,
    stamp: new Date(startMs).toISOString().replace('T', ' ').slice(0, 19) };
}
// Server-side account data: earnings from COMPLETED trips only (cash fares
// actually earned), rating from trip_ratings. Day/week periods are
// Africa/Cairo calendar days (like the monthly ledger).
function driverEarnings(driverId) {
  const sum = (where, ...params) => {
    const r = row(`SELECT COUNT(*) AS trips, COALESCE(SUM(COALESCE(payable_egp, fare, agreed_price, 0)),0) AS total
                   FROM trips WHERE driver_id=? AND status='completed' ${where}`, driverId, ...params);
    return { trips: r.trips, total_egp: +Number(r.total).toFixed(2) };
  };
  const inRange = (fromStamp, toStamp) => sum(
    'AND datetime(updated_at)>=? AND datetime(updated_at)<?',
    fromStamp, toStamp);
  return {
    today: inRange(cairoDayStart(0).stamp, cairoDayStart(-1).stamp),
    week: inRange(cairoDayStart(6).stamp, cairoDayStart(-1).stamp),
    month: sum("AND datetime(updated_at)>=datetime('now','-30 days')"),
    total: sum(''),
    free_trips_completed: row(`SELECT COUNT(*) AS c FROM trips
      WHERE driver_id=? AND status='completed' AND free_trip_status='consumed'`,
      driverId).c,
    currency: 'EGP', payment: 'cash',
  };
}
// Rating = rolling average of the captain's most recent trips (Saleh):
// his CURRENT form, not a lifetime average an old bad month drags forever.
// The all-time average stays available alongside, honestly labelled.
const RATING_WINDOW = 20;
function driverRatingSummary(driverId) {
  const allTime = row('SELECT COUNT(*) AS c, COALESCE(AVG(stars),0) AS avg FROM trip_ratings WHERE driver_id=?', driverId);
  const recent = row(`SELECT COUNT(*) AS c, COALESCE(AVG(stars),0) AS avg FROM
    (SELECT stars FROM trip_ratings WHERE driver_id=?
     ORDER BY updated_at DESC, rowid DESC LIMIT ?)`, driverId, RATING_WINDOW);
  return { rating: recent.c ? +Number(recent.avg).toFixed(2) : null,
    rating_count: allTime.c,
    rating_recent: recent.c ? +Number(recent.avg).toFixed(2) : null,
    rating_recent_count: recent.c, rating_window: RATING_WINDOW,
    rating_all_time: allTime.c ? +Number(allTime.avg).toFixed(2) : null };
}
// Captain subscription state (src/offers.js): free first month, then the
// admin-set monthly price; expiry/reminder/enforcement/eligibility in one
// view. No expiry + no price = honestly 'none' (price never invented).
function subscriptionView(d, now = Date.now()) {
  return offerSubscriptionView(d, now);
}
// Weekly earnings report (Saleh): last 7 Africa/Cairo calendar days,
// day-by-day breakdown, by-kind totals, previous-week comparison, and
// his captain-cancel count for the week.
function driverWeeklyReport(driverId) {
  const dayKey = (offset) => cairoDayStart(offset).date;
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const r = row(`SELECT COUNT(*) AS trips,
        COALESCE(SUM(COALESCE(payable_egp, fare, agreed_price, 0)),0) AS total
      FROM trips WHERE driver_id=? AND status='completed'
        AND datetime(updated_at)>=? AND datetime(updated_at)<?`,
      driverId, cairoDayStart(i).stamp, cairoDayStart(i - 1).stamp);
    days.push({ date: dayKey(i), trips: r.trips,
      total_egp: +Number(r.total).toFixed(2) });
  }
  const sumRange = (fromDaysAgo, toDaysAgo) => {
    const r = row(`SELECT COUNT(*) AS trips,
        COALESCE(SUM(COALESCE(payable_egp, fare, agreed_price, 0)),0) AS total
      FROM trips WHERE driver_id=? AND status='completed'
        AND datetime(updated_at)>=? AND datetime(updated_at)<?`,
      driverId, cairoDayStart(fromDaysAgo).stamp,
      cairoDayStart(toDaysAgo - 1).stamp);
    return { trips: r.trips, total_egp: +Number(r.total).toFixed(2) };
  };
  const week = sumRange(6, 0);
  const prevWeek = sumRange(13, 7);
  const byKind = all(`SELECT kind, COUNT(*) AS trips,
      COALESCE(SUM(COALESCE(payable_egp, fare, agreed_price, 0)),0) AS total
    FROM trips WHERE driver_id=? AND status='completed'
      AND datetime(updated_at)>=? AND datetime(updated_at)<? GROUP BY kind ORDER BY total DESC`,
    driverId, cairoDayStart(6).stamp, cairoDayStart(-1).stamp)
    .map((r) => ({ kind: r.kind, trips: r.trips, total_egp: +Number(r.total).toFixed(2) }));
  const bestDay = days.reduce((best, d) => (d.total_egp > (best?.total_egp ?? -1) ? d : best), null);
  const cancels = row(`SELECT COUNT(*) AS c FROM trip_captain_cancels
    WHERE driver_id=? AND datetime(created_at)>=? AND datetime(created_at)<?`,
    driverId, cairoDayStart(6).stamp, cairoDayStart(-1).stamp).c;
  return { period: 'week', period_start: dayKey(6), period_end: dayKey(0),
    days, trips: week.trips, total_egp: week.total_egp,
    avg_per_trip_egp: week.trips ? +(week.total_egp / week.trips).toFixed(2) : null,
    avg_per_day_egp: +(week.total_egp / 7).toFixed(2),
    by_kind: byKind, best_day: bestDay && bestDay.trips ? bestDay : null,
    previous_week: prevWeek,
    change_egp: +(week.total_egp - prevWeek.total_egp).toFixed(2),
    change_percent: prevWeek.total_egp > 0
      ? +(((week.total_egp - prevWeek.total_egp) / prevWeek.total_egp) * 100).toFixed(1) : null,
    captain_cancels: cancels, currency: 'EGP', payment: 'cash' };
}
function refreshDriverRating(driverId) {
  const s = driverRatingSummary(driverId);
  if (s.rating_count) {
    run('UPDATE drivers SET rating=?, rating_count=?, updated_at=? WHERE id=?',
      s.rating, s.rating_count, nowIso(), driverId);
  }
  return s;
}
// Egyptian mobile: accept Arabic-Indic digits, spaces/dashes, +20 / 0020 / 20
// prefixes. Normalised form is the local 01xxxxxxxxx (11 digits).
function normalizeEgyptianPhone(raw) {
  if (typeof raw !== 'string') return null;
  let v = String(raw).replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c))
    .replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c))
    .replace(/[\s\-()]/g, '');
  if (v.startsWith('+20')) v = '0' + v.slice(3);
  else if (v.startsWith('0020')) v = '0' + v.slice(4);
  else if (/^20\d{10}$/.test(v)) v = '0' + v.slice(2);
  return /^01[0125]\d{8}$/.test(v) ? v : null;
}
// Rider phone ban list (admin delete+ban on a captain complaint): a banned
// normalised phone can never register / log in / OTP as a rider again, even
// though the account row is gone. The ban is rider-role only — the same
// phone registering as a captain is a different role and stays allowed.
// Every blocked attempt is auth-audited; the reason is shown honestly.
function riderPhoneBan(phone) {
  if (!phone) return null;
  return row('SELECT * FROM rider_phone_bans WHERE phone=?', phone) || null;
}
function phoneBannedResult(ban) {
  return { status: 403, error: 'phone_banned', banned: true,
    reason: ban?.reason || '',
    message: 'الرقم ده محظور من التسجيل كراكب في بُراق. تواصل مع الإدارة لو شايف إن ده غلط.' };
}
// Block-pair (admin action on a captain complaint): this captain never
// gets this rider again. Distinct from mutual user_blocks (growth.js):
// that is either side blocking; this is the admin's decision, and
// dispatch excludes BOTH.
function complaintPairBlocked(driverId, riderId) {
  if (!driverId || !riderId) return false;
  return !!row('SELECT 1 AS x FROM captain_rider_blocks WHERE driver_id=? AND rider_id=?',
    driverId, riderId);
}
function complaintBlockedDriverIdsForRider(riderId) {
  if (!riderId) return new Set();
  return new Set(all('SELECT driver_id FROM captain_rider_blocks WHERE rider_id=?', riderId)
    .map((r) => r.driver_id));
}
// Travel-office phone: Egyptian mobile (as above) OR landline (0 + area +
// number, 9-11 digits total) OR a 5-digit hotline. Arabic-Indic digits and
// +20/0020 prefixes are normalised; anything else is rejected, never stored.
function normalizeOfficePhone(raw) {
  const mobile = normalizeEgyptianPhone(raw);
  if (mobile) return mobile;
  if (typeof raw !== 'string') return null;
  let v = String(raw).replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c))
    .replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c))
    .replace(/[\s\-()]/g, '');
  if (v.startsWith('+20')) v = '0' + v.slice(3);
  else if (v.startsWith('0020')) v = '0' + v.slice(4);
  else if (/^20\d{8,10}$/.test(v)) v = '0' + v.slice(2);
  if (/^0\d{8,10}$/.test(v)) return v; // landline
  if (/^\d{5}$/.test(v)) return v; // hotline
  return null;
}
// Money from JSON: finite number (Arabic-Indic digit strings accepted).
function parseMoney(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' && typeof v !== 'string') return NaN;
  const str = String(v).replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c))
    .replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c))
    // «٥٠٫٥» and «١٬٠٠٠» are how Arabic keyboards write 50.5 / 1000.
    .replace(/٫/g, '.').replace(/٬/g, '').trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(str)) return NaN;
  const n = Number(str);
  return Number.isFinite(n) ? n : NaN;
}
// Control / bidi-override / zero-width characters are display-spoofing
// material in names and labels shown to other people — reject, never store.
const SPOOF_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/;
function cleanText(v, max) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (SPOOF_CHARS.test(t)) return null;
  return t.length > max ? null : t;
}
// Long free text (chat, complaint/feed body, cargo, notes) may contain
// newlines/tabs, but never NUL/bidi/zero-width spoofing characters.
function cleanLongText(v, max) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/.test(t)) return null;
  return t.length > max ? null : t;
}
// Strict boolean field: true/false or 1/0 only. A string 'false' must never
// silently mean ON (truthy) for is_active/active/verified toggles.
function boolField(v) {
  if (v === true || v === 1) return 1;
  if (v === false || v === 0) return 0;
  return null;
}
// Documents metadata (names/types/sizes only): bounded size + depth so a
// deeply nested / huge blob cannot bloat the DB or crash admin rendering.
function validDocuments(docs) {
  if (!docs || typeof docs !== 'object' || Array.isArray(docs)) return false;
  let json;
  try { json = JSON.stringify(docs); } catch { return false; }
  if (!json || json.length > 20000) return false;
  const walk = (v, depth) => {
    if (depth > 6) return false;
    if (Array.isArray(v)) return v.length <= 50 && v.every((x) => walk(x, depth + 1));
    if (v && typeof v === 'object') {
      const keys = Object.keys(v);
      return keys.length <= 50 && keys.every((k) => k.length <= 80 && walk(v[k], depth + 1));
    }
    return typeof v !== 'string' || v.length <= 500;
  };
  return walk(docs, 0);
}
// Region scope: a governorate matches itself plus all its markazes; a
// markaz matches itself PLUS its parent governorate. The parent matters:
// a captain's region is derived from his GPS (see regionForCoords) and
// most markazes have no coordinates of their own, so an online captain in
// Cairo carries gov:cairo — while the rider app may query availability /
// create the trip with a Cairo markaz id. Without the parent in scope the
// captain was invisible in his own city (Saleh's self-show bug).
function regionScopeIds(regionId) {
  if (!regionId) return null; // no filtering
  const ids = [regionId];
  const self = row('SELECT parent_id FROM regions WHERE id=?', regionId);
  if (self && self.parent_id) ids.push(self.parent_id);
  for (const r of all('SELECT id FROM regions WHERE parent_id=?', regionId)) ids.push(r.id);
  return ids;
}
// The working region a GPS fix belongs to: nearest ACTIVE region with
// coordinates, within the same radius the apps use to decide "inside"
// (governorate capital 55 km, markaz centre 25 km). Null when the fix is
// outside every activated region — the caller then keeps the old region.
function regionForCoords(lat, lng) {
  let best = null, bestKm = Infinity;
  for (const r of all('SELECT * FROM regions WHERE is_active=1 AND lat IS NOT NULL AND lng IS NOT NULL')) {
    const radiusKm = r.kind === 'governorate' ? 55 : 25;
    const km = haversineKm(lat, lng, r.lat, r.lng);
    if (km <= radiusKm && km < bestKm) { best = r; bestKm = km; }
  }
  return best ? best.id : null;
}
// A client may send a stale region_id (the rider app defaults to the
// pilot markaz until its GPS match lands) while the pickup point itself
// is in another activated region. The point wins when it clearly belongs
// elsewhere; a consistent region_id (markaz of that governorate, etc.)
// is kept as sent.
function resolveRegionForPoint(regionId, lat, lng) {
  if (lat == null || lng == null || !validCoords(lat, lng)) return regionId;
  const pointRegion = regionForCoords(Number(lat), Number(lng));
  if (!pointRegion || pointRegion === regionId) return regionId;
  const scope = regionScopeIds(regionId) || [];
  return scope.includes(pointRegion) ? regionId : pointRegion;
}
function locationFresh(d, now = Date.now()) {
  if (!d || d.lat == null || d.lng == null || !d.location_updated_at) return false;
  return now - new Date(d.location_updated_at).getTime() <= config.locationFreshMs;
}
// Retired vehicle types (Saleh excluded the covered Toyota, 2026-12-13;
// shared is microbus only): never active, selectable or dispatchable
// again, however an old row reached the DB. Existing driver/trip records
// referencing one stay readable (admin/self/history) — see migrate.js.
const RETIRED_KEYS = new Set(RETIRED_VEHICLE_TYPE_KEYS);
const isRetiredVehicleType = (key) => RETIRED_KEYS.has(key);
const RETIRED_MARKS = RETIRED_VEHICLE_TYPE_KEYS.map(() => '?').join(',');
// The active vehicle-type row for a key, or null. A retired key is null
// even if a stale row still says active=1 (defense in depth behind the
// boot migration that deactivates those rows).
function activeVehicleTypeRow(key) {
  if (!key || isRetiredVehicleType(key)) return null;
  return row('SELECT * FROM vehicle_types WHERE key=? AND active=1 LIMIT 1', key) || null;
}

// A driver who may be offered work / counted in availability right now:
// real (never demo), not suspended, online, fresh GPS, in region scope.
// When a trip kind (or explicit work mode) is given, only captains whose
// persisted work mode matches it AND whose vehicle fits that mode count —
// a motorcycle captain in 'orders' mode is never offered a passenger ride
// and never counted in passenger availability (and vice versa).
function eligibleDrivers({ vehicleTypeKey = null, regionId = null, forDispatch = false,
    kind = null, workMode = null, riderId = null } = {}) {
  const cfg = getAppConfig();
  // Captain maintenance: nobody receives offers (availability honestly 0).
  if (cfg.maintenance.captain.enabled) return [];
  let sql = "SELECT * FROM drivers WHERE is_demo=0 AND status='approved' AND online=1 AND lat IS NOT NULL AND lng IS NOT NULL";
  // Retired-type captains are never counted or offered work, even if a
  // stale online flag survived (the migration forces them offline too).
  const params = [...RETIRED_VEHICLE_TYPE_KEYS];
  sql += ` AND vehicle_type_key NOT IN (${RETIRED_MARKS})`;
  // Dispatch only: a captain already carrying a rider (accepted..boarded)
  // is never offered a second trip. Availability still counts him online
  // (the captain seeing himself present is a settled requirement).
  if (forDispatch) {
    sql += ` AND NOT EXISTS (SELECT 1 FROM trips WHERE trips.driver_id = drivers.id
      AND trips.kind <> 'shared'
      AND trips.status IN ('accepted','en_route','arrived','boarded'))`;
    // Sequential dispatch means ONE pending offer per captain too: a
    // captain already deciding on a trip is never offered a second one
    // (he could accept both and double-book). Shared seats are the
    // exception — one microbus fills with many passengers.
    if (kind !== 'shared') {
      sql += ` AND NOT EXISTS (SELECT 1 FROM trips
        WHERE trips.current_offer_driver_id = drivers.id
        AND trips.kind <> 'shared' AND trips.status = 'offered')`;
    }
  }
  // Verified-only dispatch: only badge-verified captains are offered work.
  if (cfg.captain.verified_only_dispatch) sql += ' AND verified=1';
  if (vehicleTypeKey) { sql += ' AND vehicle_type_key=?'; params.push(vehicleTypeKey); }
  // Mutual block (suggestion 14): a blocked pair is never matched, in
  // either direction, whoever created the block.
  if (riderId) {
    sql += ` AND NOT EXISTS (SELECT 1 FROM user_blocks WHERE
      (blocker_role='rider' AND blocker_id=? AND blocked_role='driver' AND blocked_id=drivers.id)
      OR (blocker_role='driver' AND blocker_id=drivers.id AND blocked_role='rider' AND blocked_id=?))`;
    params.push(riderId, riderId);
  }
  const mode = workMode || (kind ? WORK_MODE_BY_KIND[kind] : null);
  if (mode && WORK_MODES.includes(mode)) {
    const vehicles = WORK_MODE_VEHICLES[mode];
    sql += ` AND work_mode=? AND vehicle_type_key IN (${vehicles.map(() => '?').join(',')})`;
    params.push(mode, ...vehicles);
  }
  const scope = regionScopeIds(regionId);
  if (scope) { sql += ` AND region_id IN (${scope.map(() => '?').join(',')})`; params.push(...scope); }
  const now = Date.now();
  // Subscription enforcement: an expired/unpaid captain (once a monthly
  // price is set) is never counted or offered work. See src/offers.js.
  return all(sql, ...params).filter((d) => locationFresh(d, now) &&
    !subscriptionBlocksWork(d));
}
// Maintenance gate (app-config): 403 {error:'maintenance', message} for the
// named app when the admin turned it on. Admin is never blocked. Returns
// null when the app is not in maintenance (or the caller is admin).
function maintenanceGate(app, auth) {
  if (auth && auth.role === 'admin') return null;
  const m = getAppConfig().maintenance[app];
  if (!m || !m.enabled) return null;
  return { status: 403, error: 'maintenance', app,
    message: m.message || MAINTENANCE_DEFAULT_MESSAGE,
    maintenance: { enabled: true, message: m.message || MAINTENANCE_DEFAULT_MESSAGE } };
}
function coordNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function validCoords(lat, lng) {
  const la = coordNum(lat), ln = coordNum(lng);
  return la !== null && ln !== null && Math.abs(la) <= 90 && Math.abs(ln) <= 180;
}
// Rider profile photo as stored/shown: a bounded image data URL or an
// https URL only — never arbitrary markup. '' clears, null = invalid.
function cleanRiderPhoto(v) {
  if (typeof v !== 'string') return null;
  v = v.trim();
  if (v === '') return '';
  if (v.length <= 400000 &&
      /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v)) return v;
  if (v.length <= 500 && /^https:\/\/[^\s"'<>]+$/.test(v)) return v;
  return null;
}
function syncTimeoutMs(kind) {
  const raw = Number(kind === 'boarded'
    ? process.env.BURAQ_BOARDED_CONFIRM_TIMEOUT_MS
    : process.env.BURAQ_COMPLETION_CONFIRM_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return kind === 'boarded' ? 5 * 60 * 1000 : 10 * 60 * 1000;
}
function publicTrip(t) {
  if (!t) return null;
  const out = { ...t, offered_driver_ids: JSON.parse(t.offered_driver_ids || '[]') };
  // Captain rider card: name + photo only. The rider's phone NEVER joins
  // a trip payload (privacy rule — in-app chat only).
  out.rider_name = '';
  out.rider_photo = null;
  if (t.rider_id) {
    const r = row('SELECT name, photo FROM riders WHERE id=?', t.rider_id);
    if (r) {
      out.rider_name = r.name || '';
      out.rider_photo = cleanRiderPhoto(r.photo) || null;
    }
  }
  // Scheduled booking view: status stays 'requested' in storage; these
  // fields tell the apps honestly that dispatch has not started yet.
  out.is_scheduled = !!t.scheduled_at && !t.dispatched_at &&
    ['requested'].includes(t.status);
  out.scheduled_status = !t.scheduled_at ? null
    : t.dispatched_at ? 'dispatched'
    : t.status === 'cancelled' ? 'cancelled' : 'scheduled';
  out.dispatch_at = t.scheduled_at || null;
  // Captain/rider sync (Saleh): who we are waiting on right now.
  out.sync_state = t.sync_state || '';
  out.awaiting_confirmation = out.sync_state === 'awaiting_rider_boarded'
    ? 'boarded' : out.sync_state === 'awaiting_rider_completion'
    ? 'completed' : null;
  out.confirmation_deadline_at = out.awaiting_confirmation &&
      t.sync_awaiting_since
    ? new Date(new Date(t.sync_awaiting_since).getTime() +
        (out.awaiting_confirmation === 'boarded'
          ? syncTimeoutMs('boarded') : syncTimeoutMs('completed')))
        .toISOString() : null;
  out.confirmation_timed_out = !!(out.awaiting_confirmation &&
    (t.sync_alerted_at || (out.confirmation_deadline_at &&
      Date.now() > new Date(out.confirmation_deadline_at).getTime())));
  out.arrived_via = t.arrived_via || '';
  out.arrived_question_at = t.arrived_question_at || null;
  out.boarded_question = out.sync_state === 'awaiting_rider_boarded'
    ? (t.kind === 'shipping'
        ? 'لقد وصل عندك الكابتن، هل تم تحميل الشحنة؟'
        : 'لقد وصل عندك الكابتن، هل ركبت أم لا؟') : null;
  out.trip_started_at = t.trip_started_at || null;
  // Server truth for the captain app lock: no destination directions
  // and no fare meter until the rider pressed «ركبت» and the trip
  // actually started.
  out.directions_unlocked = ['in_progress',
    'awaiting_rider_completion'].includes(out.sync_state) ||
    t.status === 'completed' ||
    (t.status === 'boarded' && !out.sync_state);
  out.fare_meter_started = !!t.trip_started_at ||
    (t.status === 'boarded' && !out.sync_state);
  // Free trip: fare is honestly 0, the original fare and discount are kept
  // visible to rider, captain and admin. amount_due_egp is what is paid.
  out.free_trip = t.free_trip ? 1 : 0;
  out.is_free_trip = !!t.free_trip;
  out.free_trip_status = t.free_trip_status || '';
  out.original_fare_egp = t.original_fare_egp ?? null;
  out.discount_egp = t.discount_egp ?? 0;
  out.amount_due_egp = t.fare ?? null;
  if (t.kind === 'shared') {
    // Saleh: the vehicle price is split among the passengers, nobody pays
    // it alone. `fare` is ONE passenger's share; total/per_passenger/
    // passenger_count are the explicit split fields for the apps.
    const split = sharedSplit(t);
    out.fare = split.per_passenger;
    out.total_fare = split.total;
    out.total = split.total;
    out.total_egp = split.total;
    out.per_passenger = split.per_passenger;
    out.per_passenger_egp = split.per_passenger;
    out.passenger_count = split.passenger_count;
    out.capacity = split.capacity;
    out.seats_left = split.seats_left;
    out.fare_split = split;
  }
  if (t.kind === 'shipping') {
    out.quote = shippingQuoteView(t);
    out.cargo = { type: t.cargo_type || '', description: t.cargo_description || '',
      weight_kg: t.weight_kg ?? null, distance_km: t.distance_km ?? null };
  }
  if (t.kind === 'order') out.order_pricing = orderPricingView(t.distance_km);
  // Coupon (suggestion 12): fare stays GROSS; payable is the cash price.
  // Free trip (offers): fare is 0 and original_fare_egp is the gross. The
  // two never stack on one ride, so exactly one of them prices the trip;
  // amount_due_egp is always the cash actually paid.
  const coupon = couponViewForTrip(t);
  const grossFare = t.kind === 'shared' ? out.fare
    : (t.free_trip && t.original_fare_egp != null
        ? t.original_fare_egp : (t.fare ?? null));
  out.coupon = coupon;
  out.coupon_code = t.coupon_code || '';
  out.coupon_status = t.coupon_status || '';
  out.fare_before_discount_egp = coupon
    ? coupon.fare_before_discount_egp : grossFare;
  out.discount_egp = coupon ? coupon.discount_egp
    : (t.free_trip ? (t.discount_egp ?? grossFare ?? 0) : 0);
  out.payable_egp = coupon ? coupon.payable_egp
    : (t.free_trip ? 0 : grossFare);
  out.fare_after_discount_egp = out.payable_egp;
  // Scheduled-cancel penalty (Saleh): added on top of THIS trip's fare,
  // collected in cash by its captain. amount_due is the full cash due.
  out.penalty_egp = penaltyTotalForTrip(t);
  out.penalties = out.penalty_egp ? penaltiesForTrip(t.id) : [];
  out.penalty_collected = out.penalties.length > 0 &&
    out.penalties.every((x) => x.status === 'collected');
  out.amount_due_egp = out.payable_egp == null
    ? (out.penalty_egp || null)
    : round2(out.payable_egp + out.penalty_egp);
  return out;
}
function vehicleTypeFor(regionId, vehicleKey) {
  if (isRetiredVehicleType(vehicleKey)) return null; // no fares for a retired type
  return row('SELECT * FROM vehicle_types WHERE region_id=? AND key=? AND active=1', regionId, vehicleKey)
    || row('SELECT * FROM vehicle_types WHERE region_id IS NULL AND key=? AND active=1', vehicleKey)
    || null;
}
// Fare by pricing mode:
//  - meter (default): fare = flag_fall + per_km*distance, a FLOOR. An
//    agreed_price above the floor is accepted (higher by agreement is the
//    standing rule); below the floor it is rejected.
//  - conventional (عرفي): NO per-km floor. The quoted fare is the agreed
//    price, which must lie inside [conventional_min_egp,
//    conventional_max_egp] for whichever bounds the admin set; outside is
//    rejected (agreed_price_out_of_range), never silently clamped on a
//    real trip. With bounds set and no agreed price yet, trip creation
//    must ask for one (agreed_price_required); with no bounds and no
//    agreed price the fare stays null (pure agreement, like shipping).
function fareFor(regionId, vehicleKey, distanceKm, agreedPriceRaw = undefined) {
  const vt = vehicleTypeFor(regionId, vehicleKey);
  if (!vt) return { fare: null, vehicleType: null, pricing_mode: 'meter', agreed_price: null };
  const mode = vt.pricing_mode === 'conventional' ? 'conventional' : 'meter';
  const agreed = agreedPriceRaw === undefined || agreedPriceRaw === null || agreedPriceRaw === ''
    ? null : parseMoney(agreedPriceRaw);
  if (agreed !== null && (!Number.isFinite(agreed) || agreed < 0 || agreed > 1000000)) {
    return { error: 'invalid_agreed_price', vehicleType: vt, pricing_mode: mode };
  }
  if (mode === 'conventional') {
    const min = vt.conventional_min_egp ?? null;
    const max = vt.conventional_max_egp ?? null;
    if (agreed === null) {
      if (min !== null || max !== null) {
        return { error: 'agreed_price_required', vehicleType: vt, pricing_mode: mode,
          conventional_min_egp: min, conventional_max_egp: max };
      }
      return { fare: null, vehicleType: vt, pricing_mode: mode, agreed_price: null };
    }
    if ((min !== null && agreed < min) || (max !== null && agreed > max)) {
      return { error: 'agreed_price_out_of_range', vehicleType: vt, pricing_mode: mode,
        conventional_min_egp: min, conventional_max_egp: max };
    }
    return { fare: +agreed.toFixed(2), vehicleType: vt, pricing_mode: mode, agreed_price: +agreed.toFixed(2) };
  }
  const meterFare = distanceKm == null ? null : +(vt.flag_fall + vt.per_km * distanceKm).toFixed(2);
  if (agreed !== null) {
    // No destination yet (voice order): the flag-fall is still a floor —
    // a 0.01 EGP agreed price must never price a real trip.
    const floor = meterFare !== null ? meterFare : Number(vt.flag_fall) || 0;
    if (agreed < floor) {
      return { error: 'agreed_price_below_meter_floor', vehicleType: vt, pricing_mode: mode, meter_fare: meterFare };
    }
    return { fare: +agreed.toFixed(2), vehicleType: vt, pricing_mode: mode, agreed_price: +agreed.toFixed(2) };
  }
  return { fare: meterFare, vehicleType: vt, pricing_mode: mode, agreed_price: null };
}
// ---------- Saleh's pricing rules (2026-12-13) ----------
// Shared microbus (only): total split among passengers. Shipping
// tricycle/quarter-truck: owner quotes on cargo type/weight/distance,
// customer accepts/rejects, no fixed meter final price. Orders: base
// (20 EGP) covers the included distance (1500 m); «كل كيلو زياده فوق
// الكيلو ونص بـ 10», so every extra meter adds 0.01 EGP, nearest pound.
const SHARED_KEYS = ['microbus']; // microbus only — covered Toyota excluded by Saleh
const SHIPPING_KEYS = ['tricycle', 'quarter-truck'];
const ORDER_KEYS = ['motorcycle', 'tricycle'];
const SEAT_CAPACITY = { microbus: 14 };
// Read-only legacy capacities: an old shared trip keeps the capacity it
// ran with when read back from history. Never selectable/dispatchable.
const LEGACY_SEAT_CAPACITY = { toyota: 11 };
const SHARED_ACTIVE = ['requested', 'offered', 'accepted', 'en_route', 'arrived', 'boarded'];
const round2 = (n) => n == null ? null : +Number(n).toFixed(2);

function orderPricing() {
  const o = getAppConfig().pricing?.orders || {};
  const base = Number.isFinite(Number(o.base_egp)) ? Number(o.base_egp) : 20;
  const includedM = Number(o.included_distance_m) > 0 ? Number(o.included_distance_m) : 1500;
  const extraPerKm = Number.isFinite(Number(o.extra_per_km_egp))
    && Number(o.extra_per_km_egp) >= 0
    ? Number(o.extra_per_km_egp) : 10;
  const roundTo = Number(o.round_to_egp) > 0 ? Number(o.round_to_egp) : 1;
  return { base_egp: base, included_distance_m: includedM,
    included_distance_km: includedM / 1000,
    extra_per_km_egp: extraPerKm, per_km_egp: extraPerKm,
    extra_per_meter_egp: extraPerKm / 1000, per_meter_egp: extraPerKm / 1000,
    round_to_egp: roundTo, description: o.description || '' };
}
// price = base + max(0, meters - included) * (extra_per_km/1000), rounded
// to round_to_egp (nearest pound by default). Defaults (Saleh): 20 EGP up
// to 1500 m, +10/km beyond -> 1500 m = 20, 2500 m = 30, 3000 m = 35,
// 3500 m = 40.
function orderFareFor(distanceKm) {
  if (distanceKm == null || !Number.isFinite(Number(distanceKm))) return null;
  const p = orderPricing();
  const meters = Number(distanceKm) * 1000;
  const raw = p.base_egp + Math.max(0, meters - p.included_distance_m) * p.extra_per_meter_egp;
  return +(Math.round(raw / p.round_to_egp) * p.round_to_egp).toFixed(2);
}
function orderPricingView(distanceKm) {
  const p = orderPricing();
  const meters = distanceKm == null ? null : Math.round(Number(distanceKm) * 1000);
  return { ...p, extra_per_meter_egp: +p.extra_per_meter_egp.toFixed(6),
    per_meter_egp: +p.per_meter_egp.toFixed(6),
    extra_per_km_egp: +p.extra_per_km_egp.toFixed(4),
    per_km_egp: +p.per_km_egp.toFixed(4),
    distance_m: meters,
    extra_meters: meters == null ? null : Math.max(0, meters - p.included_distance_m),
    fare_egp: orderFareFor(distanceKm),
    formula: 'base_egp + max(0, distance_m - included_distance_m) * extra_per_meter_egp' };
}

function sharedCapacity(vehicleKey) {
  return SEAT_CAPACITY[vehicleKey] || LEGACY_SEAT_CAPACITY[vehicleKey] || 14;
}
function sharedLiveCount(driverId) {
  if (!driverId) return 0;
  return row(`SELECT COUNT(*) AS c FROM trips WHERE kind='shared' AND driver_id=?
    AND status IN (${SHARED_ACTIVE.map(() => '?').join(',')})`,
    driverId, ...SHARED_ACTIVE).c;
}
// The split for one seat trip. Stored passenger_count is the snapshot
// refreshed on join/cancel; live count can only raise it while active
// (a completed seat must not raise the share of those still riding).
function sharedSplit(t) {
  const capacity = sharedCapacity(t.vehicle_type_key);
  const live = sharedLiveCount(t.driver_id);
  const stored = Number.isInteger(t.passenger_count) && t.passenger_count > 0
    ? t.passenger_count : 0;
  const ended = ['completed', 'cancelled', 'no_driver'].includes(t.status);
  const count = Math.max(1, ended ? (stored || live) : Math.max(stored, live));
  const total = t.total_fare ?? (ended && t.fare != null && stored > 1
    ? round2(t.fare * count) : t.fare ?? null);
  // The stored fare is THIS seat's exact share (refreshSharedGroup
  // distributes the odd piastres so shares sum to the total); only a
  // stale snapshot (count moved since) falls back to plain division.
  const perPassenger = total == null ? null
    : (stored === count && t.fare != null ? round2(t.fare)
      : round2(total / count));
  return { total: round2(total), total_egp: round2(total),
    per_passenger: perPassenger, per_passenger_egp: perPassenger,
    passenger_count: count, capacity,
    seats_left: Math.max(0, capacity - count),
    split_among_passengers: true };
}
// Recompute every active seat's share on one vehicle after a join/cancel/
// accept, persist fare=share + passenger_count snapshot, and push the new
// split to each rider's trip room (their share just changed).
function refreshSharedGroup(driverId) {
  if (!driverId) return null;
  const seats = all(`SELECT * FROM trips WHERE kind='shared' AND driver_id=?
    AND status IN (${SHARED_ACTIVE.map(() => '?').join(',')}) ORDER BY created_at, rowid`,
    driverId, ...SHARED_ACTIVE);
  const count = seats.length;
  // Exact shares: 100 EGP among 3 is 33.34+33.33+33.33, never
  // 33.33x3=99.99 with a piastre vanishing from the captain's cash.
  // Seats sharing one total split its odd piastres among themselves.
  const shareOf = new Map();
  const byTotal = new Map();
  for (const seat of seats) {
    const total = seat.total_fare ?? seat.fare ?? null;
    if (total == null || count === 0) { shareOf.set(seat.id, null); continue; }
    const key = round2(total);
    if (!byTotal.has(key)) byTotal.set(key, []);
    byTotal.get(key).push(seat);
  }
  for (const [total, group] of byTotal) {
    const totalCents = Math.round(total * 100);
    const baseCents = Math.floor(totalCents / count);
    const targetCents = Math.round(group.length * totalCents / count);
    let extra = targetCents - baseCents * group.length;
    for (const seat of group) {
      shareOf.set(seat.id, (baseCents + (extra-- > 0 ? 1 : 0)) / 100);
    }
  }
  for (const seat of seats) {
    const total = seat.total_fare ?? seat.fare ?? null;
    const per = shareOf.get(seat.id) ?? null;
    run('UPDATE trips SET fare=?, passenger_count=?, total_fare=?, updated_at=? WHERE id=?',
      per, count || null, total, nowIso(), seat.id);
    // A seat's coupon discounts its (just changed) share, capped by it.
    if (seat.coupon_code) refreshTripDiscount(seat.id);
  }
  for (const seat of seats) broadcastTrip(getTrip(seat.id));
  if (seats.length) {
    const split = sharedSplit(getTrip(seats[0].id));
    broadcastAll({ type: 'shared.fare_updated', driver_id: driverId,
      vehicle_type_key: seats[0].vehicle_type_key, ...split });
    return split;
  }
  return { total: null, per_passenger: null, passenger_count: 0,
    capacity: null, seats_left: null, split_among_passengers: true };
}
// Whole-vehicle total for a shared seat: an agreed_price is the TOTAL
// (validated against the meter floor / conventional range as a total),
// otherwise the meter total for the distance. Conventional with bounds
// and no agreed total stays null (range exposed, nothing invented).
function sharedTotalFor(regionId, vehicleKey, distanceKm, agreedRaw) {
  if (agreedRaw !== undefined && agreedRaw !== null && agreedRaw !== '') {
    const priced = fareFor(regionId, vehicleKey, distanceKm, agreedRaw);
    return { ...priced, total: priced.fare ?? null };
  }
  const vt = vehicleTypeFor(regionId, vehicleKey);
  const mode = vt && vt.pricing_mode === 'conventional' ? 'conventional' : 'meter';
  if (mode === 'conventional') {
    return { total: null, fare: null, pricing_mode: mode, agreed_price: null,
      conventional_min_egp: vt.conventional_min_egp ?? null,
      conventional_max_egp: vt.conventional_max_egp ?? null };
  }
  const priced = fareFor(regionId, vehicleKey, distanceKm);
  return { ...priced, total: priced.fare ?? null };
}
function shippingQuoteView(t) {
  const status = t.quote_status
    ? t.quote_status
    : (['completed', 'cancelled', 'no_driver'].includes(t.status)
      ? 'none' : 'awaiting_owner_quote');
  return { status, price_egp: t.quote_price ?? null,
    quote_price: t.quote_price ?? null, driver_id: t.quote_driver_id ?? null,
    submitted_at: t.quote_submitted_at ?? null,
    responded_at: t.quote_responded_at ?? null,
    requires_owner_quote: true,
    cargo_type: t.cargo_type || '', cargo_description: t.cargo_description || '',
    weight_kg: t.weight_kg ?? null, distance_km: t.distance_km ?? null };
}

// Quote for the public fares list: conventional mode shows the admin range
// and, when the client passes ?agreed_price=, the clamped quote preview.
// (Trip creation itself rejects out-of-range instead of clamping.)
// Shipping types NEVER show a meter fare here: the owner quotes per cargo.
// Shared types show the vehicle TOTAL plus its split (passenger_count
// query, defaulting to a full vehicle since it departs when full).
function quoteFor(vt, distanceKm, agreedPriceRaw, passengerCountRaw) {
  if (SHIPPING_KEYS.includes(vt.key)) {
    return { fare: null, quoted_price: null, pricing_mode: 'owner_quote',
      fare_rule: 'owner_quote', requires_owner_quote: true,
      requires_agreed_price: false,
      order_fare_egp: ORDER_KEYS.includes(vt.key) ? orderFareFor(distanceKm) : null };
  }
  const mode = vt.pricing_mode === 'conventional' ? 'conventional' : 'meter';
  let base;
  if (mode === 'meter') {
    base = { fare: distanceKm == null ? null : +(vt.flag_fall + vt.per_km * distanceKm).toFixed(2),
      pricing_mode: mode };
  } else {
    const min = vt.conventional_min_egp ?? null;
    const max = vt.conventional_max_egp ?? null;
    const agreed = agreedPriceRaw === undefined || agreedPriceRaw === '' ? null : parseMoney(agreedPriceRaw);
    let quoted = null;
    if (agreed !== null && Number.isFinite(agreed)) {
      quoted = agreed;
      if (min !== null) quoted = Math.max(min, quoted);
      if (max !== null) quoted = Math.min(max, quoted);
      quoted = +quoted.toFixed(2);
    }
    base = { fare: quoted, quoted_price: quoted, pricing_mode: mode,
      conventional_min_egp: min, conventional_max_egp: max,
      requires_agreed_price: true };
  }
  if (ORDER_KEYS.includes(vt.key)) base.order_fare_egp = orderFareFor(distanceKm);
  if (SHARED_KEYS.includes(vt.key)) {
    const capacity = sharedCapacity(vt.key);
    const count = Number.isInteger(passengerCountRaw) && passengerCountRaw > 0
      ? Math.min(passengerCountRaw, capacity) : capacity;
    const total = base.fare ?? null;
    const per = total == null ? null : round2(total / count);
    base = { ...base, fare_rule: 'split_among_passengers', capacity,
      total, total_egp: total, total_fare: total,
      per_passenger: per, per_passenger_egp: per,
      per_passenger_when_full: total == null ? null : round2(total / capacity),
      passenger_count: count,
      passenger_count_basis: Number.isInteger(passengerCountRaw) && passengerCountRaw > 0
        ? 'requested' : 'capacity',
      fare_split: { total, total_egp: total, per_passenger: per,
        per_passenger_egp: per, passenger_count: count, capacity,
        seats_left: Math.max(0, capacity - count),
        split_among_passengers: true } };
  }
  return base;
}

// ---------- WebSocket hub ----------
const tripRooms = new Map(); // tripId -> Set<ws>
const adminSockets = new Set();
const allSockets = new Set(); // every connected app (rider/captain/admin)
function emitToTrip(tripId, event) {
  const room = tripRooms.get(tripId);
  if (!room) return;
  const msg = JSON.stringify(event);
  for (const ws of room) { if (ws.readyState === 1) ws.send(msg); }
}
// ---------- admin bell event feed (Saleh) ----------
// Every emitToAdmins() event is ALSO derived into a persistent bell
// entry (src/admin-events.js): Arabic who-did-what + exact tap target.
// Heartbeats (driver.location) and pure sync noise are excluded; trip
// status transitions are recorded once per real transition (dedupe
// keys), never per broadcast storm.
const tripStatusSeen = new Map(); // tripId -> last status this boot saw
function bellName(table, id) {
  if (!id) return '';
  try { return row(`SELECT name FROM ${table} WHERE id=?`, id)?.name || ''; }
  catch { return ''; }
}
const TRIP_KIND_AR = { ride: 'مشوار', order: 'أوردر', shipping: 'شحنة شحن',
  shared: 'رحلة مشتركة' };
function tripBellBody(t) {
  const parts = [];
  if (t.rider_name || t.rider_id) {
    parts.push(`الراكب ${t.rider_name || bellName('riders', t.rider_id)}`.trim());
  }
  if (t.driver_id) parts.push(`الكابتن ${bellName('drivers', t.driver_id)}`.trim());
  if (t.from_name || t.to_name) {
    parts.push(`من ${t.from_name || 'مكان الركوب'} إلى ${t.to_name || 'الوجهة'}`);
  }
  const fare = t.amount_due_egp ?? t.fare;
  if (fare != null) parts.push(`الأجرة ${fare} جنيه كاش`);
  return parts.filter(Boolean).join(' — ');
}
function tripBellEvent(t, actionAr, kind, dedupeKey, actorRole, actorId, actorName) {
  const kindAr = TRIP_KIND_AR[t.kind] || 'مشوار';
  return recordAdminEvent({
    kind, titleAr: `${actionAr} ${kindAr}${actorName ? ` — ${actorName}` : ''}`,
    bodyAr: tripBellBody(t), actorRole, actorId, actorName,
    targetPage: 'liveTrips', targetKind: 'trip', targetId: t.id,
    meta: { trip_id: t.id, trip_kind: t.kind, status: t.status,
      rider_id: t.rider_id || null, driver_id: t.driver_id || null },
    dedupeKey });
}
function deriveAdminBellEvent(event) {
  try {
    const type = event?.type || '';
    if (!type || type === 'admin.event' || type === 'driver.location') return null;
    // --- trips: creation + real status transitions ---
    if (type === 'trip.created' || type === 'trip.scheduled') {
      const t = event.trip; if (!t?.id) return null;
      tripStatusSeen.set(t.id, t.status);
      return tripBellEvent(t,
        type === 'trip.scheduled' ? 'حجز مجدول جديد:' : 'طلب جديد:',
        type === 'trip.scheduled' ? 'trip.scheduled' : 'trip.created',
        `trip-created:${t.id}`, 'rider', t.rider_id,
        t.rider_name || bellName('riders', t.rider_id));
    }
    if (type === 'trip.updated' && event.trip?.id) {
      const t = event.trip;
      const prev = tripStatusSeen.get(t.id);
      tripStatusSeen.set(t.id, t.status);
      if (prev === t.status) return null;
      // First sighting this boot: only a fresh trip counts as created;
      // an old in-flight trip is seeded silently (no fake event).
      const freshMs = Date.now() - Date.parse(
        String(t.created_at || '').replace(' ', 'T') + 'Z');
      if (prev === undefined && !(freshMs >= 0 && freshMs < 3 * 60000)) return null;
      const riderName = t.rider_name || bellName('riders', t.rider_id);
      const driverName = bellName('drivers', t.driver_id);
      switch (t.status) {
        case 'requested': case 'offered':
          return tripBellEvent(t, 'طلب جديد:', 'trip.created',
            `trip-created:${t.id}`, 'rider', t.rider_id, riderName);
        case 'accepted': case 'en_route':
          return tripBellEvent(t, 'الكابتن قبل', 'trip.accepted',
            `trip-accepted:${t.id}:${t.driver_id || ''}`,
            'captain', t.driver_id, driverName);
        case 'arrived':
          return tripBellEvent(t, 'الكابتن وصل عند الراكب في', 'trip.arrived',
            `trip-arrived:${t.id}`, 'captain', t.driver_id, driverName);
        case 'boarded':
          return tripBellEvent(t, 'بدأ', 'trip.started',
            `trip-started:${t.id}`, 'rider', t.rider_id, riderName);
        case 'completed':
          return tripBellEvent(t, 'اكتمل', 'trip.completed',
            `trip-completed:${t.id}`, 'captain', t.driver_id, driverName);
        case 'cancelled':
          return tripBellEvent(t, 'اتلغى', 'trip.cancelled',
            `trip-cancelled:${t.id}`, '', null, '');
        case 'no_driver':
          return tripBellEvent(t, 'مفيش كابتن متاح لـ', 'trip.no_driver',
            `trip-no-driver:${t.id}`, 'rider', t.rider_id, riderName);
        default: return null;
      }
    }
    if (type === 'trip.cancelled' && event.trip?.id) {
      const t = event.trip;
      tripStatusSeen.set(t.id, 'cancelled');
      const byAr = event.cancelled_by === 'driver' ? 'الكابتن لغى'
        : event.cancelled_by === 'admin' ? 'الإدارة لغت' : 'الراكب لغى';
      const actorName = event.cancelled_by === 'driver'
        ? bellName('drivers', t.driver_id)
        : event.cancelled_by === 'rider'
          ? (t.rider_name || bellName('riders', t.rider_id)) : 'الإدارة';
      return tripBellEvent(t, byAr, 'trip.cancelled',
        `trip-cancelled:${t.id}`,
        event.cancelled_by === 'driver' ? 'captain'
          : event.cancelled_by === 'admin' ? 'admin' : 'rider',
        event.cancelled_by === 'driver' ? t.driver_id : t.rider_id, actorName);
    }
    if (type.startsWith('trip.quote_') && event.trip?.id) {
      const t = event.trip;
      const ar = { 'trip.quote_submitted': 'الكابتن بعت سعر الشحنة',
        'trip.quote_accepted': 'الراكب قبل سعر الشحنة',
        'trip.quote_rejected': 'الراكب رفض سعر الشحنة' }[type];
      return tripBellEvent(t, ar + ' —', type,
        `${type}:${t.id}:${event.quote?.price_egp ?? ''}`,
        type === 'trip.quote_submitted' ? 'captain' : 'rider',
        type === 'trip.quote_submitted' ? t.driver_id : t.rider_id,
        type === 'trip.quote_submitted' ? bellName('drivers', t.driver_id)
          : (t.rider_name || bellName('riders', t.rider_id)));
    }
    if (type === 'trip.confirmation_timeout' && event.trip?.id) {
      return tripBellEvent(event.trip, 'تأكيد راكب متأخر في',
        'trip.confirmation_timeout',
        `trip-confirm-timeout:${event.trip.id}:${event.awaiting_confirmation || ''}`,
        'rider', event.trip.rider_id,
        event.trip.rider_name || bellName('riders', event.trip.rider_id));
    }
    if (type === 'trip.scheduled_dispatched' && event.trip?.id) {
      return tripBellEvent(event.trip, 'بدأ الحجز المجدول:', 'trip.scheduled_dispatched',
        `trip-sched-dispatch:${event.trip.id}`, 'rider', event.trip.rider_id,
        event.trip.rider_name || bellName('riders', event.trip.rider_id));
    }
    // --- complaints ---
    if (type === 'complaint.created' && event.complaint?.id) {
      const c = event.complaint;
      const who = c.source_role === 'captain' ? 'الكابتن' : 'الراكب';
      return recordAdminEvent({
        kind: type, titleAr: `شكوى جديدة من ${who} ${c.source_name || ''}`.trim(),
        bodyAr: `رقم التأكيد ${c.confirmation_number} — ${String(c.description || '').slice(0, 160)}`,
        actorRole: c.source_role, actorId: c.source_id, actorName: c.source_name || '',
        targetPage: 'inbox', targetKind: 'complaint', targetId: c.id,
        meta: { complaint_id: c.id, confirmation_number: c.confirmation_number,
          source_role: c.source_role },
        dedupeKey: `complaint-created:${c.id}` });
    }
    if ((type === 'complaint.resolved' || type === 'complaint.replied' ||
         type === 'complaint.status' || type === 'complaint.deleted') &&
        (event.complaint?.id || event.complaint_id)) {
      const c = event.complaint || {};
      const ar = { 'complaint.resolved': 'اتقفلت شكوى كابتن بقرار إدارة',
        'complaint.replied': 'الإدارة ردت على شكوى',
        'complaint.status': 'اتغيرت حالة شكوى',
        'complaint.deleted': 'الإدارة حذفت شكوى' }[type];
      return recordAdminEvent({
        kind: type, titleAr: ar,
        bodyAr: [c.confirmation_number ? `رقم التأكيد ${c.confirmation_number}` : '',
          event.status_ar || '', event.actor_name ? `بواسطة ${event.actor_name}` : '']
          .filter(Boolean).join(' — '),
        actorRole: 'admin', actorId: event.actor_id || null,
        actorName: event.actor_name || 'الإدارة',
        targetPage: 'inbox', targetKind: 'complaint',
        targetId: c.id || event.complaint_id,
        meta: { complaint_id: c.id || event.complaint_id,
          confirmation_number: c.confirmation_number || null },
        dedupeKey: event.dedupe_key || null });
    }
    // --- SOS + security ---
    if (type === 'sos.alert' && event.sos?.id) {
      const a = event.sos;
      return recordAdminEvent({
        kind: type,
        titleAr: `نداء استغاثة SOS من ${a.subject_role === 'driver' ? 'الكابتن' : 'الراكب'} ${a.subject_name || ''}`.trim(),
        bodyAr: a.message || 'طلب مساعدة عاجلة — الموقع في صفحة تنبيهات الأمان',
        actorRole: a.subject_role === 'driver' ? 'captain' : 'rider',
        actorId: a.subject_id, actorName: a.subject_name || '',
        targetPage: 'alerts', targetKind: 'sos', targetId: a.id,
        meta: { sos_id: a.id, trip_id: a.trip_id || null },
        dedupeKey: `sos:${a.id}` });
    }
    if ((type === 'sos.acknowledged' || type === 'sos.resolved') && event.sos?.id) {
      return recordAdminEvent({
        kind: type,
        titleAr: type === 'sos.acknowledged' ? 'الإدارة استلمت نداء SOS' : 'اتقفل نداء SOS',
        bodyAr: event.sos.subject_name || '', actorRole: 'admin',
        actorName: 'الإدارة', targetPage: 'alerts', targetKind: 'sos',
        targetId: event.sos.id, meta: { sos_id: event.sos.id },
        dedupeKey: `${type}:${event.sos.id}` });
    }
    if (type === 'security.alert' && event.alert) {
      const a = event.alert;
      return recordAdminEvent({
        kind: type, titleAr: `تنبيه أمان: ${a.driver_name || 'كابتن'}`,
        bodyAr: a.detail_ar || a.kind || '', actorRole: 'captain',
        actorId: a.driver_id, actorName: a.driver_name || '',
        targetPage: 'alerts', targetKind: 'security', targetId: a.id || null,
        meta: { security_alert_id: a.id || null, captain_id: a.driver_id },
        dedupeKey: a.id ? `security:${a.id}` : null });
    }
    // --- captain applications / vehicle change / registrations ---
    if (type === 'captain.application' && event.driver?.id) {
      const d = event.driver;
      return recordAdminEvent({
        kind: type, titleAr: `طلب تسجيل كابتن جديد: ${d.name}`,
        bodyAr: 'مستني مراجعة الإدارة والموافقة أو الرفض',
        actorRole: 'captain', actorId: d.id, actorName: d.name,
        targetPage: 'applications', targetKind: 'captain', targetId: d.id,
        meta: { captain_id: d.id, vehicle_type_key: d.vehicle_type_key || null },
        dedupeKey: event.dedupe_key || `captain-application:${d.id}` });
    }
    if (type === 'rider.registered' && event.rider?.id) {
      const r = event.rider;
      return recordAdminEvent({
        kind: type, titleAr: `راكب جديد سجّل: ${r.name}`,
        bodyAr: 'حساب راكب جديد على بُراق', actorRole: 'rider',
        actorId: r.id, actorName: r.name, targetPage: 'liveClients',
        targetKind: 'rider', targetId: r.id, meta: { rider_id: r.id },
        dedupeKey: `rider-registered:${r.id}` });
    }
    if (type === 'vehicle_change.requested' && event.vehicle_change?.id) {
      const vc = event.vehicle_change;
      const name = bellName('drivers', event.driver_id || vc.driver_id);
      return recordAdminEvent({
        kind: type, titleAr: `الكابتن ${name} طلب تغيير مركبة`.trim(),
        bodyAr: 'مستني مراجعة الإدارة والموافقة أو الرفض',
        actorRole: 'captain', actorId: event.driver_id || vc.driver_id,
        actorName: name, targetPage: 'applications',
        targetKind: 'vehicle_change', targetId: vc.id,
        meta: { vehicle_change_id: vc.id,
          captain_id: event.driver_id || vc.driver_id },
        dedupeKey: `vehicle-change:${vc.id}` });
    }
    if ((type === 'vehicle_change.approved' || type === 'vehicle_change.rejected')) {
      const name = bellName('drivers', event.driver_id);
      return recordAdminEvent({
        kind: type,
        titleAr: type === 'vehicle_change.approved'
          ? `الإدارة وافقت على تغيير مركبة الكابتن ${name}`.trim()
          : `الإدارة رفضت تغيير مركبة الكابتن ${name}`.trim(),
        actorRole: 'admin', actorName: 'الإدارة', targetPage: 'applications',
        targetKind: 'vehicle_change', targetId: event.vehicle_change_id || null,
        meta: { vehicle_change_id: event.vehicle_change_id || null,
          captain_id: event.driver_id || null },
        dedupeKey: `${type}:${event.vehicle_change_id || ''}` });
    }
    // --- people actions (admin decisions + captain mode) ---
    const personAr = {
      'driver.approved': 'الإدارة وافقت على الكابتن',
      'driver.rejected': 'الإدارة رفضت طلب الكابتن',
      'driver.suspended': 'الإدارة أوقفت الكابتن',
      'driver.held': 'الإدارة علّقت حساب الكابتن',
      'driver.activated': 'الإدارة فعّلت الكابتن',
      'driver.deleted': 'اتحذف حساب الكابتن',
      'rider.suspended': 'الإدارة أوقفت الراكب',
      'rider.held': 'الإدارة علّقت حساب الراكب',
      'rider.activated': 'الإدارة فعّلت الراكب',
      'rider.deleted': 'اتحذف حساب الراكب',
      'driver.subscription_updated': 'اتحدّث اشتراك الكابتن',
    };
    if (personAr[type]) {
      const isDriver = type.startsWith('driver.');
      const pid = isDriver ? event.driver_id : event.rider_id;
      const name = bellName(isDriver ? 'drivers' : 'riders', pid);
      return recordAdminEvent({
        kind: type, titleAr: `${personAr[type]} ${name}`.trim(),
        actorRole: 'admin', actorName: 'الإدارة',
        targetPage: isDriver ? 'liveCaptains' : 'liveClients',
        targetKind: isDriver ? 'captain' : 'rider', targetId: pid || null,
        meta: isDriver ? { captain_id: pid } : { rider_id: pid } });
    }
    if (type === 'driver.work_mode_changed' && event.driver?.id) {
      const d = event.driver;
      const modeAr = { passengers: 'مشاوير ركاب', orders: 'أوردرات',
        shipping: 'شحن', microbus_trips: 'رحلات ميكروباص' }[d.work_mode] || d.work_mode;
      return recordAdminEvent({
        kind: type, titleAr: `الكابتن ${d.name || ''} غيّر نمط شغله إلى ${modeAr}`.trim(),
        actorRole: 'captain', actorId: d.id, actorName: d.name || '',
        targetPage: 'liveCaptains', targetKind: 'captain', targetId: d.id,
        meta: { captain_id: d.id, work_mode: d.work_mode } });
    }
    // --- microbus ---
    if (type.startsWith('microbus.')) {
      const line = event.line || {};
      const booking = event.booking || {};
      const riderName = booking.rider_name || bellName('riders', booking.rider_id);
      const ar = { 'microbus.booking_created': `الراكب ${riderName} حجز كرسي ميكروباص`,
        'microbus.booking_cancelled': `الراكب ${riderName} لغى حجز ميكروباص`,
        'microbus.departed': 'الميكروباص اتحرك',
        'microbus.arrived': 'الميكروباص وصل لآخر الخط',
        'microbus.cancelled': 'اتلغت رحلة الميكروباص' }[type];
      if (!ar) return null;
      return recordAdminEvent({
        kind: type, titleAr: ar.trim(),
        bodyAr: [line.name ? `خط ${line.name}` : '',
          booking.seats ? `${booking.seats} كرسي` : '',
          booking.pickup_name && booking.dropoff_name
            ? `من ${booking.pickup_name} إلى ${booking.dropoff_name}` : '']
          .filter(Boolean).join(' — '),
        actorRole: booking.rider_id ? 'rider' : 'captain',
        actorId: booking.rider_id || line.captain_id || null,
        actorName: riderName || line.captain_name || '',
        targetPage: 'microbus', targetKind: 'microbus_line',
        targetId: line.id || booking.line_id || null,
        meta: { line_id: line.id || booking.line_id || null,
          booking_id: booking.id || null, run_id: event.run_id || booking.run_id || null },
        dedupeKey: booking.id ? `${type}:${booking.id}`
          : event.run_id ? `${type}:${event.run_id}` : null });
    }
    // --- feed / penalties / misc admin-visible actions ---
    if (type === 'feed.post_created' && event.post?.id) {
      const p = event.post;
      return recordAdminEvent({
        kind: type,
        titleAr: p.author_role === 'captain'
          ? `الكابتن ${p.author_name || ''} نشر في المفقودات`.trim()
          : 'الإدارة نشرت منشور جديد',
        bodyAr: p.title || '', actorRole: p.author_role === 'captain' ? 'captain' : 'admin',
        actorId: p.author_id || null, actorName: p.author_name || 'الإدارة',
        targetPage: 'inbox', targetKind: 'feed_post', targetId: p.id,
        meta: { post_id: p.id }, dedupeKey: `feed-post:${p.id}` });
    }
    if (type === 'penalty.created' || type === 'penalty.collected') {
      const pen = event.penalty || {};
      return recordAdminEvent({
        kind: type,
        titleAr: type === 'penalty.created' ? 'اتسجلت غرامة إلغاء على راكب'
          : 'الكابتن قبض غرامة إلغاء',
        bodyAr: pen.amount_egp != null ? `${pen.amount_egp} جنيه` : '',
        actorRole: type === 'penalty.created' ? 'rider' : 'captain',
        actorId: pen.rider_id || pen.driver_id || null,
        targetPage: 'alerts', targetKind: 'penalty',
        targetId: pen.id || event.trip_id || null,
        meta: { penalty_id: pen.id || null, trip_id: event.trip_id || pen.trip_id || null },
        dedupeKey: pen.id ? `${type}:${pen.id}` : null });
    }
    return null;
  } catch (err) {
    console.log(`[admin-bell] derive failed for ${event?.type}: ${err.message}`);
    return null;
  }
}
function emitToAdmins(event) {
  const bell = deriveAdminBellEvent(event);
  const msg = JSON.stringify(event);
  for (const ws of adminSockets) { if (ws.readyState === 1) ws.send(msg); }
  if (bell) {
    const bellMsg = JSON.stringify({ type: 'admin.event',
      event: adminEventView(bell) });
    for (const ws of adminSockets) { if (ws.readyState === 1) ws.send(bellMsg); }
  }
}
// Live delivery to ONE rider/captain account's sockets (complaint reply).
function emitToUserAccount(role, id, event) {
  const msg = JSON.stringify(event);
  let sent = 0;
  for (const ws of allSockets) {
    const wsRole = ws._role === 'captain' ? 'driver' : ws._role;
    if (wsRole === role && ws._subject === id && ws.readyState === 1) {
      ws.send(msg); sent++;
    }
  }
  return sent;
}
// Private delivery to ONE admin account's sockets only (owner -> one
// helper notification / owner reply). ws._adminId is set from the session
// token at connect time, never from a claimed subject_id.
function emitToAdminAccount(adminId, event) {
  const msg = JSON.stringify(event);
  let sent = 0;
  for (const ws of adminSockets) {
    if (ws._adminId === adminId && ws.readyState === 1) { ws.send(msg); sent++; }
  }
  return sent;
}
// Owner disconnect: kill that helper's live admin-app sockets NOW (token
// revocation alone leaves an open socket receiving events).
function closeAdminSockets(adminId, reason = 'session_revoked') {
  let closed = 0;
  for (const ws of [...adminSockets]) {
    if (ws._adminId === adminId) {
      try { ws.close(4403, reason); } catch { try { ws.terminate(); } catch {} }
      adminSockets.delete(ws); allSockets.delete(ws); closed++;
    }
  }
  return closed;
}
// Sync broadcast: offices/prices/fares changed — every app refreshes in
// seconds instead of waiting for its next poll.
function broadcastAll(event) {
  const msg = JSON.stringify({ ...event, updated_at: event.updated_at || nowIso() });
  for (const ws of allSockets) { if (ws.readyState === 1) ws.send(msg); }
}
function broadcastTrip(trip) {
  const t = publicTrip(getTrip(trip.id));
  emitToTrip(trip.id, { type: 'trip.updated', trip: t });
  emitToAdmins({ type: 'trip.updated', trip: t });
}
function getTrip(id) { return row('SELECT * FROM trips WHERE id=?', id); }

// ---------- sequential dispatch ----------
// One driver at a time, nearest first. Already-offered drivers are excluded
// for the whole search cycle (reject and timeout both move to the next).
// When no eligible driver remains the trip ends honestly as 'no_driver'
// (the rider may retry-offer, which starts a fresh search cycle).
function offerNextDriver(trip) {
  // Scheduled booking (Saleh): NEVER offered before its time, whatever
  // path calls dispatch (create / retry / captain-cancel re-dispatch).
  // The scheduled sweeper sends it when the time comes.
  if (trip.scheduled_at && !trip.dispatched_at &&
      new Date(trip.scheduled_at).getTime() > Date.now()) {
    return { offered: false, reason: 'scheduled', scheduled: true,
      scheduled_at: trip.scheduled_at, dispatch_at: trip.scheduled_at };
  }
  if (trip.scheduled_at && !trip.dispatched_at) {
    run('UPDATE trips SET dispatched_at=?, updated_at=? WHERE id=?',
      nowIso(), nowIso(), trip.id);
    trip = getTrip(trip.id);
  }
  // A trip on a retired vehicle type is never dispatched again (legacy
  // requested/offered rows are ended by the boot migration; this guards
  // retry-offer and any row that appears afterwards).
  if (isRetiredVehicleType(trip.vehicle_type_key)) {
    run(`UPDATE trips SET status='no_driver', offer_status='vehicle_type_retired',
           current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      nowIso(), trip.id);
    syncCouponForTrip(getTrip(trip.id));
    settleFreeTrip(getTrip(trip.id), 'released');
    releaseAttachedPenalties(trip.id);
    const t = getTrip(trip.id);
    broadcastTrip(t);
    notifyTripEvent(t, 'لا يوجد سواق متاح', 'لا يوجد سواق متاح من هذا النوع الآن. حاول مرة أخرى.');
    return { offered: false, reason: 'vehicle_type_retired' };
  }
  const offered = JSON.parse(trip.offered_driver_ids || '[]');
  // Mode + vehicle: only captains currently taking this kind of work.
  const drivers = eligibleDrivers({ vehicleTypeKey: trip.vehicle_type_key,
    regionId: trip.region_id, forDispatch: true, kind: trip.kind,
    riderId: trip.rider_id || null });
  // Admin block-pair (captain complaint): a captain the admin paired-blocked
  // against this rider is never offered his trips again (voice auto-accept
  // shares this path). Mutual user_blocks are already excluded inside
  // eligibleDrivers via riderId above; this is the admin-decision layer.
  const pairBlockedIds = complaintBlockedDriverIdsForRider(trip.rider_id);
  const ranked = drivers
    .filter((d) => !offered.includes(d.id) && !pairBlockedIds.has(d.id))
    .map((d) => ({ d, dist: haversineKm(trip.from_lat, trip.from_lng, d.lat, d.lng) }))
    .sort((a, b) => a.dist - b.dist);
  if (!ranked.length) {
    const noDriverReason = getAppConfig().maintenance.captain.enabled
      ? 'maintenance' : 'none_available';
    run(`UPDATE trips SET status='no_driver', offer_status=?,
           current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      noDriverReason, nowIso(), trip.id);
    syncCouponForTrip(getTrip(trip.id)); // coupon released, never burned
    // No captain took it: the reserved free trip goes back to the rider
    // (retry-offer re-reserves it if still available).
    settleFreeTrip(getTrip(trip.id), 'released');
    releaseAttachedPenalties(trip.id);
    const t = getTrip(trip.id);
    broadcastTrip(t);
    notifyTripEvent(t, 'لا يوجد سواق متاح', 'لا يوجد سواق متاح من هذا النوع الآن. حاول مرة أخرى.');
    return { offered: false, reason: noDriverReason };
  }
  const next = ranked[0].d;
  offered.push(next.id);
  const offeredAt = new Date();
  const timeoutMs = offerTimeoutMs();
  const expiresAt = new Date(offeredAt.getTime() + timeoutMs);
  // A fresh offer means a fresh owner-quote for shipping: any previous
  // captain's quote never carries over to the next captain.
  run(`UPDATE trips SET status='offered', offer_status='pending', current_offer_driver_id=?,
      offered_driver_ids=?, driver_id=NULL, offered_at=?, offer_expires_at=?,
      quote_price=NULL, quote_status='', quote_driver_id=NULL,
      quote_submitted_at=NULL, quote_responded_at=NULL, accepted_at=NULL,
      updated_at=? WHERE id=?`,
    next.id, JSON.stringify(offered), offeredAt.toISOString(), expiresAt.toISOString(), nowIso(), trip.id);
  const t = getTrip(trip.id);
  broadcastTrip(t);
  emitToTrip(trip.id, { type: 'trip.offered', trip: publicTrip(t), driver: publicDriver(next, { location: true }), distance_km: +ranked[0].dist.toFixed(2) });
  sendPush({ subjectRole: 'driver', subjectId: next.id, tripId: trip.id, title: 'طلب جديد', body: `طلب ${trip.kind} في منطقتك` });
  return { offered: true, driver: publicDriver(next, { location: true }), offer_expires_at: expiresAt.toISOString(),
    offer_timeout_seconds: Math.round(timeoutMs / 1000) };
}

// Offer expiry: a driver who does not answer within OFFER_TIMEOUT_MS loses
// the offer to the next driver. Driven by the persisted offer_expires_at
// timestamp (periodic sweeper + lazy check on read/respond), so it survives
// server restarts — an offer that expired while the server was down is
// advanced on the first sweep after boot.
function expireOfferIfNeeded(trip) {
  if (!trip || trip.status !== 'offered' || !trip.offer_expires_at) return trip;
  // A pending shipping quote carries its own bounded decision expiry
  // (set at quote submission); past it the request passes on.
  if (new Date(trip.offer_expires_at).getTime() > Date.now()) return trip;
  run("UPDATE trips SET offer_status='timeout', updated_at=? WHERE id=?", nowIso(), trip.id);
  offerNextDriver(getTrip(trip.id));
  return getTrip(trip.id);
}
function sweepExpiredOffers() {
  const stale = all("SELECT * FROM trips WHERE status='offered' AND offer_expires_at IS NOT NULL AND offer_expires_at <= ?",
    new Date().toISOString());
  for (const t of stale) expireOfferIfNeeded(t);
  return stale.length;
}
// Send a trip to dispatch (create / scheduled time reached / captain
// cancel re-dispatch all share this): sequential offer, and a voice
// request auto-accepts with the nearest captain (except shipping, where
// the owner quotes first, and shared, where seats fill on one vehicle).
function dispatchTrip(trip) {
  const offered = offerNextDriver(trip);
  let t = getTrip(trip.id);
  if (t.voice_request && offered.offered && t.kind !== 'shipping' && t.kind !== 'shared') {
    run(`UPDATE trips SET status='accepted', offer_status='accepted', driver_id=?, accepted_at=?, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      t.current_offer_driver_id, nowIso(), nowIso(), t.id);
    t = getTrip(t.id);
    notifyTripEvent(t, 'السواق قبل طلبك الصوتي', 'السواق في الطريق إليك وسيحدد المكان من التسجيل.');
    broadcastTrip(t);
  }
  return { offered, trip: t };
}
// Scheduled trips whose time has come: dispatch them now (persisted
// scheduled_at => a booking made before a server restart still fires).
function sweepScheduledTrips() {
  const due = all(`SELECT * FROM trips WHERE status='requested'
    AND scheduled_at IS NOT NULL AND dispatched_at IS NULL
    AND scheduled_at <= ? ORDER BY scheduled_at`, new Date().toISOString());
  for (const t of due) {
    attachPendingPenalties(t); // penalty rides it now that it dispatches
    const { trip } = dispatchTrip(getTrip(t.id));
    emitToTrip(trip.id, { type: 'trip.scheduled_dispatched', trip: publicTrip(trip) });
    emitToAdmins({ type: 'trip.scheduled_dispatched', trip: publicTrip(trip) });
    if (trip.rider_id) {
      sendPush({ subjectRole: 'rider', subjectId: trip.rider_id, tripId: trip.id,
        title: 'مشوارك المجدول بدأ', body: 'جه معاد مشوارك المجدول، وبندور لك على أقرب كابتن دلوقتي.' });
    }
  }
  return due.length;
}

// ---------- routes ----------
const routes = [];
function route(method, pattern, handler, opts = {}) { routes.push({ method, pattern: pattern.split('/').filter(Boolean), handler, opts }); }

// Bootstrap / public-read routes: reachable WITHOUT a token even when
// REQUIRE_AUTH=true. Registration must be public — a captain/rider has no
// token until registration issues one, so gating it makes signup impossible
// (the client then misreports the 401 as «السيرفر غير متصل»). Health must be
// public so the admin app / supervisor can tell "up" from "down". The reads
// below expose no phone numbers or private data (publicDriver strips them).
// Everything else requires a valid token when REQUIRE_AUTH=true, and admin
// routes always require the admin token (handler-level requireRole checks).
const PUBLIC_ROUTES = new Set([
  'GET /health',
  'GET /version',
  'GET /api/v1/regions',
  'GET /api/v1/regions/:id',
  'GET /api/v1/vehicle-types',
  'GET /api/v1/fares',
  'GET /api/v1/drivers',
  'GET /api/v1/drivers/:id/ratings',
  'GET /api/v1/availability',
  'GET /availability',
  'GET /api/v1/places/public',
  'GET /api/v1/feed/posts',
  'GET /api/v1/travel-offices',
  'GET /api/v1/ticket-prices',
  'GET /api/v1/app-config',
  'POST /api/v1/devices/seen',
  'POST /api/v1/devices/migrated',
  'GET /api/v1/shared/vehicles',
  'POST /api/v1/drivers/register',
  'POST /drivers/register',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/otp/request',
  'POST /api/v1/auth/otp/verify',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/admin/login',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/password/reset/request',
  'POST /api/v1/auth/password/reset/verify',
]);

function matchRoute(method, path) {
  const parts = path.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.pattern.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      if (r.pattern[i].startsWith(':')) {
        try { params[r.pattern[i].slice(1)] = decodeURIComponent(parts[i]); }
        catch { return { malformed: true }; }
      }
      else if (r.pattern[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { ...r, params };
  }
  return null;
}

// Health / version
route('GET', '/health', () => ({ ok: true, version: VERSION, service: 'buraq-server',
  regions: row('SELECT COUNT(*) AS c FROM regions').c, db: 'sqlite', realtime: 'websocket' }));
route('GET', '/version', () => ({ version: VERSION, api: 'v1', pilot: true,
  note: 'Real drivers only (registration). SMS/push are stubs until providers exist.' }));

// Regions
route('GET', '/api/v1/regions', (req) => {
  const { kind, parent_id, active } = req.query;
  let sql = 'SELECT * FROM regions WHERE 1=1', p = [];
  if (kind) { sql += ' AND kind=?'; p.push(kind); }
  if (parent_id) { sql += ' AND parent_id=?'; p.push(parent_id); }
  if (active === '1') { sql += ' AND is_active=1'; }
  else if (active === '0') { sql += ' AND is_active=0'; }
  sql += ' ORDER BY name_ar';
  return { regions: all(sql, ...p) };
});
route('GET', '/api/v1/regions/:id', (req, params) => {
  const r = row('SELECT * FROM regions WHERE id=?', params.id);
  if (!r) return { status: 404, error: 'region_not_found' };
  return { region: r, markazes: all('SELECT * FROM regions WHERE parent_id=? ORDER BY name_ar', r.id) };
});

// Vehicle types / fares (public read; admin write)
route('GET', '/api/v1/vehicle-types', (req) => {
  const regionId = req.query.region_id || qusRegionId();
  const rows = all(`SELECT * FROM vehicle_types WHERE (region_id=? OR region_id IS NULL) AND active=1
    AND key NOT IN (${RETIRED_MARKS}) ORDER BY section, key`, regionId, ...RETIRED_VEHICLE_TYPE_KEYS);
  // Region-specific rows win over global defaults.
  const byKey = new Map();
  for (const r of rows) { if (!byKey.has(r.key) || r.region_id) byKey.set(r.key, r); } // region row always wins over global
  return { region_id: regionId, pricing: getAppConfig().pricing,
    vehicle_types: [...byKey.values()].map((vt) => ({
    ...vt, pricing_mode: SHIPPING_KEYS.includes(vt.key) ? 'owner_quote'
      : vt.pricing_mode === 'conventional' ? 'conventional' : 'meter',
    fare_rule: SHIPPING_KEYS.includes(vt.key) ? 'owner_quote'
      : SHARED_KEYS.includes(vt.key) ? 'split_among_passengers' : 'meter_or_conventional',
    capacity: SHARED_KEYS.includes(vt.key) ? sharedCapacity(vt.key) : null,
    conventional_min_egp: vt.conventional_min_egp ?? null,
    conventional_max_egp: vt.conventional_max_egp ?? null })) };
});
route('GET', '/api/v1/fares', (req) => {
  const regionId = req.query.region_id || qusRegionId();
  let distanceKm = null;
  if (req.query.distance_km !== undefined && req.query.distance_km !== '') {
    distanceKm = parseMoney(req.query.distance_km);
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 2000) {
      return { status: 400, error: 'distance_invalid' };
    }
  }
  if (req.query.agreed_price !== undefined && req.query.agreed_price !== '') {
    const agreed = parseMoney(req.query.agreed_price);
    if (!Number.isFinite(agreed) || agreed < 0) {
      return { status: 400, error: 'invalid_agreed_price' };
    }
  }
  let passengerCount = null;
  if (req.query.passenger_count !== undefined && req.query.passenger_count !== '') {
    passengerCount = Number(req.query.passenger_count);
    if (!Number.isInteger(passengerCount) || passengerCount < 1 || passengerCount > 100) {
      return { status: 400, error: 'passenger_count_invalid' };
    }
  }
  const rows = all(`SELECT * FROM vehicle_types WHERE (region_id=? OR region_id IS NULL) AND active=1
    AND key NOT IN (${RETIRED_MARKS})`, regionId, ...RETIRED_VEHICLE_TYPE_KEYS);
  const byKey = new Map();
  for (const r of rows) { if (!byKey.has(r.key) || r.region_id) byKey.set(r.key, r); } // region row always wins over global
  const fares = [...byKey.values()].map((vt) => ({
    ...vt,
    pricing_mode: vt.pricing_mode === 'conventional' ? 'conventional' : 'meter',
    conventional_min_egp: vt.conventional_min_egp ?? null,
    conventional_max_egp: vt.conventional_max_egp ?? null,
    ...quoteFor(vt, distanceKm, req.query.agreed_price, passengerCount),
    note: SHIPPING_KEYS.includes(vt.key)
      ? 'Owner quote per cargo type/weight/distance — no fixed meter price'
      : vt.fare_source === 'placeholder' ? 'PLACEHOLDER fare — set by the admin app later' : undefined,
  }));
  return { region_id: regionId, distance_km: distanceKm, fares,
    pricing: getAppConfig().pricing,
    order_fare_egp: orderFareFor(distanceKm),
    order_pricing: orderPricingView(distanceKm) };
});

// Drivers (public view never includes phone numbers or documents)
route('GET', '/api/v1/drivers', (req, params, body, auth) => {
  const { region_id, vehicle_type_key, online } = req.query;
  // Optional work-mode filter (?work_mode=orders or ?kind=order): only
  // captains currently taking that kind of work, vehicle-compatible.
  const modeFilter = req.query.work_mode ||
    (req.query.kind ? WORK_MODE_BY_KIND[req.query.kind] : null);
  if ((req.query.work_mode && !WORK_MODES.includes(req.query.work_mode)) ||
      (req.query.kind && !WORK_MODE_BY_KIND[req.query.kind])) {
    return { status: 400, error: 'bad_work_mode', work_modes: WORK_MODES };
  }
  // Retired-type captains stay readable to admin/themselves, never listed
  // to riders as available vehicles.
  let sql = `SELECT * FROM drivers WHERE is_demo=0 AND status='approved'
    AND vehicle_type_key NOT IN (${RETIRED_MARKS})`, p = [...RETIRED_VEHICLE_TYPE_KEYS];
  const scope = regionScopeIds(region_id || null);
  if (scope) { sql += ` AND region_id IN (${scope.map(() => '?').join(',')})`; p.push(...scope); }
  if (vehicle_type_key) { sql += ' AND vehicle_type_key=?'; p.push(vehicle_type_key); }
  if (modeFilter) {
    const vehicles = WORK_MODE_VEHICLES[modeFilter];
    sql += ` AND work_mode=? AND vehicle_type_key IN (${vehicles.map(() => '?').join(',')})`;
    p.push(modeFilter, ...vehicles);
  }
  if (online === '1') { sql += ' AND online=1'; }
  else if (online === '0') { sql += ' AND online=0'; }
  let drivers = all(sql, ...p);
  // "Online" honestly means online AND fresh GPS (same rule as dispatch).
  if (online === '1') drivers = drivers.filter((d) => locationFresh(d));
  // A rider never sees a captain he blocked (or who blocked him) as an
  // available vehicle — they can never be matched (suggestion 14).
  if (auth && auth.role === 'rider') {
    const blocked = blockedDriverIdsForRider(auth.subjectId);
    for (const id of complaintBlockedDriverIdsForRider(auth.subjectId)) {
      blocked.add(id);
    }
    if (blocked.size) drivers = drivers.filter((d) => !blocked.has(d.id));
  }
  return { drivers: drivers.map(publicDriver) };
});
route('POST', '/api/v1/drivers', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const devParsed = parseDeviceId(req, body);
  if (devParsed.error) return { status: 400, error: devParsed.error };
  const name = cleanText(body.name, 120);
  if (!name) return { status: 400, error: 'name_required' };
  const phone = body.phone ? normalizeEgyptianPhone(body.phone) : null;
  if (body.phone && !phone) return { status: 400, error: 'invalid_phone' };
  if (!activeVehicleTypeRow(body.vehicle_type_key)) {
    return { status: 400, error: 'bad_vehicle_type' };
  }
  if (body.region_id && !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
    return { status: 400, error: 'region_not_found' };
  }
  const model = cleanText(body.vehicle_model, 80);
  const plate = cleanText(body.plate, 30);
  if (model === null || plate === null) return { status: 400, error: 'vehicle_fields_invalid' };
  let rating = 5;
  if (body.rating !== undefined) {
    rating = parseMoney(body.rating);
    if (!Number.isFinite(rating) || rating < 0 || rating > 5) return { status: 400, error: 'rating_invalid' };
  }
  let tripsCount = 0;
  if (body.trips_count !== undefined) {
    tripsCount = parseMoney(body.trips_count);
    if (!Number.isInteger(tripsCount) || tripsCount < 0 || tripsCount > 1000000) {
      return { status: 400, error: 'trips_count_invalid' };
    }
  }
  const hasCoords = body.lat != null || body.lng != null;
  if (hasCoords && !validCoords(body.lat, body.lng)) return { status: 400, error: 'invalid_coordinates' };
  const verified = body.verified === undefined ? 0 : boolField(body.verified);
  const online = body.online === undefined ? 0 : boolField(body.online);
  if (verified === null || online === null) return { status: 400, error: 'invalid_boolean' };
  if (body.tier !== undefined && !['verified', 'unverified'].includes(body.tier)) {
    return { status: 400, error: 'bad_tier' };
  }
  if (body.work_mode !== undefined && !workModeCompatible(body.work_mode, body.vehicle_type_key)) {
    return { status: 400, error: WORK_MODES.includes(body.work_mode)
        ? 'work_mode_not_for_vehicle' : 'bad_work_mode',
      vehicle_type_key: body.vehicle_type_key,
      available_work_modes: workModesForVehicle(body.vehicle_type_key) };
  }
  const documents = body.documents || body.documents_meta || {};
  if (!validDocuments(documents)) return { status: 400, error: 'documents_invalid' };
  if (body.password !== undefined) {
    const badPw = validatePassword(body.password);
    if (badPw) return { status: 400, error: badPw };
  }
  if (phone && row('SELECT id FROM drivers WHERE phone=? AND vehicle_type_key=? AND is_demo=0',
      phone, body.vehicle_type_key)) {
    return { status: 409, error: 'driver_already_exists' };
  }
  const id = randomUUID();
  run(`INSERT INTO drivers (id, name, phone, verified, rating, trips_count, vehicle_type_key, vehicle_model, plate,
       region_id, lat, lng, online, work_mode, is_demo, tier, status, documents_meta, location_updated_at,
       password_hash, password_updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, name, phone, verified, rating, tripsCount,
    body.vehicle_type_key, model, plate, body.region_id || qusRegionId(),
    hasCoords ? Number(body.lat) : null, hasCoords ? Number(body.lng) : null, online,
    body.work_mode || defaultWorkModeForVehicle(body.vehicle_type_key), 0,
    body.tier === 'verified' ? 'verified' : 'unverified',
    body.status === 'suspended' ? 'suspended' : 'approved', // admin-created = approved
    JSON.stringify(documents),
    hasCoords ? nowIso() : null,
    // Without a password here the captain cannot log in by phone alone;
    // the owner sets one from admin (reset-password) — never a claim.
    body.password !== undefined ? hashPassword(body.password) : null,
    body.password !== undefined ? nowIso() : null);
  const createdDriver = bindOfferDevice('driver',
    row('SELECT * FROM drivers WHERE id=?', id), req, body).account;
  return { status: 201, driver: adminDriver(createdDriver) };
});

// Captain registration (real driver) = an APPLICATION pending admin
// approval (Saleh's order): the captain app stays locked on the waiting
// screen until the admin approves in «طلبات الكباتن»; rejection locks it
// with the reason and he may reapply. Duplicate phone+vehicle type is the
// same application (re-login / reapply), never a second row. The verified
// BADGE (verified=1) is separate from approval to work and is granted only
// by the admin verify action, whatever tier was chosen.
// Honest Arabic shown to the person when a legacy passwordless account
// cannot be claimed by phone alone (Saleh: no fake/silent lockout — the
// owner sets the password from admin after verifying the person).
const PASSWORD_CLAIM_MESSAGE =
  'الحساب ده موجود من قبل ولسه ما ليهوش كلمة سر. عشان محدش ياخد حسابك ' +
  'برقم التليفون لوحده، تعيين كلمة السر بيكون من إدارة بُراق (المالك) ' +
  'بعد ما تتأكد منك — تواصل مع الإدارة وهي تعيّن لك كلمة سر تدخل بيها.';
const PASSWORD_REQUIRED_MESSAGE =
  'لازم تكتب كلمة سر (٨ حروف أو أرقام على الأقل) عشان حسابك ما يفتحش ' +
  'برقم التليفون لوحده.';
// Password gate for re-register / re-login of an EXISTING account.
// Returns null when access is allowed, or an error result. An account
// WITH a password can only be re-entered with that password (or its own
// live session token) — knowing the phone number is no longer enough.
// A legacy passwordless account may NOT claim a password here while
// REQUIRE_PASSWORD is on (the default): only its own live session, or
// an owner reset from admin, can set its first password.
function passwordGate(existing, body, auth, role, identifier, meta) {
  if (body.password !== undefined) {
    const bad = validatePassword(body.password);
    if (bad) return { status: 400, error: bad };
  }
  if (!existing) {
    if (config.requirePassword && body.password === undefined) {
      return { status: 400, error: 'password_required',
        message: PASSWORD_REQUIRED_MESSAGE };
    }
    return null;
  }
  if (existing.password_hash) {
    if (auth && auth.role === role && auth.subjectId === existing.id) return null;
    // Same identifier shape as /auth/login: guessing via register and via
    // login share ONE lockout counter (no alternating bypass).
    const lock = lockState('login', `${role}:${identifier}`, meta.ip);
    if (lock.locked) return { status: 429, error: 'too_many_attempts', retry_after_seconds: lock.retry_after_seconds };
    if (body.password === undefined) return { status: 401, error: 'password_required' };
    if (!verifyPassword(body.password, existing.password_hash)) {
      const f = recordAuthFailure('login', `${role}:${identifier}`, meta.ip);
      auditAuth('login', { role, subjectId: existing.id, identifier, success: false,
        reason: 'wrong_password', ...meta });
      return { status: f.locked ? 429 : 401, error: f.locked ? 'too_many_attempts' : 'invalid_credentials' };
    }
    recordAuthSuccess('login', `${role}:${identifier}`, meta.ip);
    return null;
  }
  if (config.requirePassword) {
    // Secure deployment mode: a legacy passwordless account can no longer
    // be claimed by anyone who merely knows the phone number. The owner
    // resets it from admin (or the account's own live session sets one).
    if (auth && auth.role === role && auth.subjectId === existing.id) return null;
    auditAuth('password_claim_refused', { role, subjectId: existing.id,
      identifier, success: false, reason: 'passwordless_claim_by_phone', ...meta });
    return { status: 409, error: 'password_claim_requires_admin',
      message: PASSWORD_CLAIM_MESSAGE,
      note: 'This account has no password yet. The owner must set/reset it from admin.' };
  }
  return null;
}
function applyPasswordClaim(table, existing, body, role, identifier, meta) {
  if (body.password !== undefined && !existing.password_hash) {
    run(`UPDATE ${table} SET password_hash=?, password_updated_at=?, updated_at=? WHERE id=?`,
      hashPassword(body.password), nowIso(), nowIso(), existing.id);
    auditAuth('password_set', { role, subjectId: existing.id, identifier,
      reason: 'claimed_on_register', ...meta });
    return true;
  }
  return false;
}
function registerDriver(req, params, body, auth) {
  const rl = rateLimited(registerLimiter, req.ip || '');
  if (rl) return rl;
  const devParsed = parseDeviceId(req, body);
  if (devParsed.error) return { status: 400, error: devParsed.error };
  const name = cleanText(body.name, 120) || '';
  const phone = normalizeEgyptianPhone(body.phone);
  const vehicleType = body.vehicle_type || body.vehicle_type_key;
  const tier = body.tier === undefined ? 'unverified' : body.tier;
  if (!name) return { status: 400, error: 'name_required' };
  if (!phone) return { status: 400, error: 'invalid_phone' };
  if (!vehicleType) return { status: 400, error: 'vehicle_type_required' };
  if (!['verified', 'unverified'].includes(tier)) return { status: 400, error: 'bad_tier' };
  // A retired type (covered Toyota) is not selectable for a NEW
  // application. An existing captain of that type signing in again with
  // the same phone keeps access to his preserved account (he can then
  // request a vehicle change); he still can never go online on it.
  const existingAccount = row(
    'SELECT * FROM drivers WHERE phone=? AND vehicle_type_key=? AND is_demo=0',
    phone, vehicleType);
  // One phone = one working captain identity: a suspended/rejected (or
  // already approved) captain cannot evade that state by registering the
  // same phone under a different vehicle type and getting a fresh
  // account approved. Vehicle changes go through the admin-reviewed
  // vehicle-change request. (Pending+pending stays allowed: nothing is
  // decided yet and the admin sees the same phone on both.)
  if (!existingAccount) {
    const otherVehicle = row(
      `SELECT status FROM drivers WHERE phone=? AND vehicle_type_key<>?
       AND is_demo=0 AND status IN ('approved','suspended','rejected') LIMIT 1`,
      phone, vehicleType);
    if (otherVehicle) {
      return { status: 409, error: 'phone_registered_other_vehicle',
        account_status: otherVehicle.status,
        message: 'الرقم ده متسجل كابتن بمركبة تانية. تغيير المركبة بيكون بطلب للإدارة من حسابك.' };
    }
  }
  if (!activeVehicleTypeRow(vehicleType) && !existingAccount) {
    return { status: 400, error: 'bad_vehicle_type' };
  }
  const documents = body.documents || body.documents_meta || {};
  if (!validDocuments(documents)) {
    return { status: 400, error: 'documents_invalid' };
  }
  // Optional starting work mode; absent = the vehicle's default mode.
  // (A preserved retired-type account signing in again is never blocked
  // by a mode its vehicle cannot take — the field is ignored for him.)
  if (body.work_mode !== undefined && !isRetiredVehicleType(vehicleType) &&
      !workModeCompatible(body.work_mode, vehicleType)) {
    return { status: 400, error: WORK_MODES.includes(body.work_mode)
        ? 'work_mode_not_for_vehicle' : 'bad_work_mode',
      vehicle_type_key: vehicleType,
      available_work_modes: workModesForVehicle(vehicleType) };
  }
  if (body.trips_count !== undefined) {
    const tc = parseMoney(body.trips_count);
    if (!Number.isInteger(tc) || tc < 0 || tc > 1000000) {
      return { status: 400, error: 'trips_count_invalid' };
    }
  }
  const vehicleModel = body.vehicle_model === undefined ? undefined : cleanText(body.vehicle_model, 80);
  const plate = body.plate === undefined ? undefined : cleanText(body.plate, 30);
  if (vehicleModel === null || plate === null) return { status: 400, error: 'vehicle_fields_invalid' };
  const regionId = body.region_id || qusRegionId();
  if (body.region_id && !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
    return { status: 400, error: 'region_not_found' };
  }
  const meta = { ...reqMeta(req), deviceLabel: cleanText(body.device_label, 120) || '' };
  const existing = existingAccount;
  const gate = passwordGate(existing, body, auth, 'driver', phone, meta);
  if (gate) return gate;
  if (existing) {
    applyPasswordClaim('drivers', existing, body, 'driver', phone, meta);
    // Same application: refresh name/tier/documents. A REJECTED captain who
    // reapplies goes back to 'pending' (reason cleared); a pending captain
    // stays pending; approved/suspended keep their status and badge. Tier
    // may be upgraded; never silently downgraded; badge still needs admin.
    const newTier = existing.tier === 'verified' || tier === 'verified' ? 'verified' : 'unverified';
    const reapplying = existing.status === 'rejected';
    // A work_mode sent on re-register/login applies only when it is a real
    // change the captain is free to make (never mid-trip); otherwise his
    // persisted mode stands and the response shows it honestly.
    const nextWorkMode = body.work_mode !== undefined &&
        workModeCompatible(body.work_mode, existing.vehicle_type_key) &&
        (body.work_mode === driverWorkMode(existing) || !driverActiveTrip(existing.id))
      ? body.work_mode : driverWorkMode(existing);
    run(`UPDATE drivers SET name=?, tier=?, documents_meta=?, vehicle_model=?, plate=?, region_id=?,
           status=?, reject_reason=?, held=CASE WHEN ? THEN 0 ELSE held END,
           status_reason=CASE WHEN ? THEN '' ELSE status_reason END,
           online=CASE WHEN ? THEN 0 ELSE online END, work_mode=?, updated_at=? WHERE id=?`,
      name, newTier,
      JSON.stringify({ ...JSON.parse(existing.documents_meta || '{}'), ...documents }),
      vehicleModel ?? existing.vehicle_model, plate ?? existing.plate,
      body.region_id || existing.region_id,
      reapplying ? 'pending' : existing.status,
      reapplying ? '' : (existing.reject_reason || ''),
      reapplying ? 1 : 0, reapplying ? 1 : 0,
      reapplying ? 1 : 0, nextWorkMode, nowIso(), existing.id);
    run('UPDATE drivers SET last_login_at=? WHERE id=?', nowIso(), existing.id);
    const driver = bindOfferDevice('driver',
      row('SELECT * FROM drivers WHERE id=?', existing.id), req, body).account;
    auditAuth(reapplying ? 'register' : 'login', { role: 'driver', subjectId: driver.id,
      identifier: phone, reason: reapplying ? 'reapply' : 're_register', ...meta });
    if (reapplying) emitToAdmins({ type: 'captain.application',
      dedupe_key: `captain-reapply:${driver.id}:${Date.now()}`,
      driver: { id: driver.id, name: driver.name, vehicle_type_key: driver.vehicle_type_key } });
    return { status: 200, driver: selfDriver(driver),
      ...issueSession('driver', driver.id, meta),
      existing: true, reapplied: reapplying };
  }
  const id = randomUUID();
  run(`INSERT INTO drivers (id, name, phone, verified, rating, trips_count, vehicle_type_key, vehicle_model, plate,
       region_id, lat, lng, online, work_mode, is_demo, tier, status, documents_meta, password_hash, password_updated_at, last_login_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, name, phone, 0, 5.0, 0, vehicleType, vehicleModel || '', plate || '',
    regionId, null, null, 0,
    workModeCompatible(body.work_mode, vehicleType)
      ? body.work_mode : defaultWorkModeForVehicle(vehicleType),
    0, tier, 'pending', JSON.stringify(documents),
    body.password !== undefined ? hashPassword(body.password) : null,
    body.password !== undefined ? nowIso() : null, nowIso());
  const driver = bindOfferDevice('driver',
    row('SELECT * FROM drivers WHERE id=?', id), req, body).account;
  auditAuth('register', { role: 'driver', subjectId: driver.id, identifier: phone, ...meta });
  emitToAdmins({ type: 'captain.application',
    driver: { id: driver.id, name: driver.name, vehicle_type_key: driver.vehicle_type_key } });
  return { status: 201, driver: selfDriver(driver),
    ...issueSession('driver', driver.id, meta), existing: false };
}
route('POST', '/api/v1/drivers/register', registerDriver);
route('POST', '/drivers/register', registerDriver);

// Driver self-service (online / location). Requires the driver's own token
// (Authorization: Bearer <token> from registration) or an admin token.
function authorizeDriverSelf(auth, driverId) {
  // Owner (bootstrap token / owner account) may act for a captain in
  // support/testing; a HELPER may not impersonate one (presence, accept,
  // quote, cancel as the captain = fraud with someone else's identity).
  if (isOwner(auth)) return true;
  return auth && auth.role === 'driver' && auth.subjectId === driverId;
}
// Work the captain is committed to right now: a pending offer (incl. a
// shipping quote waiting on the customer), an accepted/in-progress trip,
// or shared seats already reserved on his vehicle. While any of these
// exists his work mode is LOCKED — switching would strand the rider.
// A captain already carrying a non-shared trip can never accept/quote
// another one (double-booking), whatever stale offer he still holds.
function driverBusyWithOtherTrip(driverId, tripId) {
  return !!row(`SELECT 1 AS x FROM trips WHERE driver_id=? AND id<>?
    AND kind<>'shared' AND status IN ('accepted','en_route','arrived','boarded')
    LIMIT 1`, driverId, tripId);
}
function driverActiveTrip(driverId) {
  return row(`SELECT * FROM trips WHERE
      (current_offer_driver_id=? AND status='offered')
      OR (driver_id=? AND status IN ('accepted','en_route','arrived','boarded'))
      OR (driver_id=? AND kind='shared'
          AND status IN ('requested','offered','accepted','en_route','arrived','boarded'))
    ORDER BY created_at LIMIT 1`, driverId, driverId, driverId) || null;
}
// Validate a requested mode change. Returns { mode, unchanged } or an
// error result. Re-sending the current mode is always a harmless no-op
// (heartbeats may carry it), even mid-trip.
function validateWorkModeChange(d, mode) {
  if (typeof mode !== 'string' || !WORK_MODES.includes(mode)) {
    return { status: 400, error: 'bad_work_mode', work_modes: WORK_MODES,
      available_work_modes: workModesForVehicle(d.vehicle_type_key),
      driver: selfDriver(d) };
  }
  if (!workModeCompatible(mode, d.vehicle_type_key)) {
    return { status: 400, error: 'work_mode_not_for_vehicle',
      vehicle_type_key: d.vehicle_type_key,
      available_work_modes: workModesForVehicle(d.vehicle_type_key),
      driver: selfDriver(d) };
  }
  if (mode === driverWorkMode(d)) return { mode, unchanged: true };
  const active = driverActiveTrip(d.id);
  if (active) {
    return { status: 409, error: 'work_mode_locked_active_trip',
      message: 'لا يمكن تغيير وضع الشغل أثناء رحلة أو طلب قائم. أنهِ الرحلة أولاً.',
      active_trip: { id: active.id, kind: active.kind, status: active.status },
      driver: selfDriver(d) };
  }
  return { mode, unchanged: false };
}
function setDriverWorkMode(d, mode) {
  const v = validateWorkModeChange(d, mode);
  if (v.error) return v;
  if (!v.unchanged) {
    run('UPDATE drivers SET work_mode=?, updated_at=? WHERE id=?', v.mode, nowIso(), d.id);
  }
  const updated = row('SELECT * FROM drivers WHERE id=?', d.id);
  if (!v.unchanged) {
    emitToAdmins({ type: 'driver.work_mode_changed', driver: publicDriver(updated, { location: true }) });
  }
  return { driver: selfDriver(updated), ...workModeView(updated),
    work_mode_changed: !v.unchanged };
}
function updateDriverPresence(params, body, auth, req = null) {
  const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', params.id);
  if (!d) return { status: 404, error: 'driver_not_found' };
  if (!authorizeDriverSelf(auth, d.id)) return { status: 403, error: 'driver_token_required' };
  const devBound = bindOfferDevice('driver', d, req, body);
  if (devBound.errorResult) return devBound.errorResult;
  if (body.online !== undefined && boolField(body.online) === null) {
    return { status: 400, error: 'invalid_boolean', field: 'online' };
  }
  // Presence may carry the captain's work mode (going online in 'orders',
  // switching while idle, heartbeat re-sending the same mode). A real
  // change is validated exactly like the work-mode endpoint — including
  // the mid-trip lock — and applied in the same update; an invalid or
  // locked change rejects the whole presence call, nothing half-applies.
  let nextWorkMode = driverWorkMode(d);
  if (body.work_mode !== undefined) {
    const v = validateWorkModeChange(d, body.work_mode);
    if (v.error) return v;
    nextWorkMode = v.mode;
  }
  const wantOnline = body.online === undefined ? d.online === 1 : boolField(body.online) === 1;
  const hasCoordsEarly = body.lat !== undefined && body.lng !== undefined && body.lat !== null && body.lng !== null;
  if (d.status !== 'approved' && (wantOnline || hasCoordsEarly)) {
    const error = d.status === 'pending' ? (d.held ? 'account_held' : 'account_pending')
      : d.status === 'rejected' ? 'account_rejected' : 'driver_suspended';
    return { status: 403, error, reason: d.status_reason || d.reject_reason || '', driver: selfDriver(d) };
  }
  if (wantOnline && isRetiredVehicleType(d.vehicle_type_key)) {
    // Preserved account, retired vehicle: sign-in/status/vehicle-change
    // stay open, going online (and therefore dispatch) never does.
    return { status: 403, error: 'vehicle_type_retired', driver: selfDriver(d) };
  }
  if (wantOnline && d.online !== 1) {
    const maint = maintenanceGate('captain', auth);
    if (maint) return { ...maint, driver: selfDriver(d) };
  }
  // Subscription enforcement (admin exempt from the refusal, but dispatch
  // still excludes a blocked captain — availability stays honest).
  const freshDriver = row('SELECT * FROM drivers WHERE id=?', d.id);
  if (wantOnline && subscriptionBlocksWork(freshDriver) &&
      !(auth && auth.role === 'admin')) {
    run('UPDATE drivers SET online=0, updated_at=? WHERE id=?', nowIso(), d.id);
    const sub = subscriptionView(freshDriver);
    return { status: 403, error: sub.enforcement.reason,
      message: sub.reminder.message_ar ||
        'اشتراكك مش شغال دلوقتي. جدّد الاشتراك عشان تكمل شغل على بُراق.',
      subscription: sub, driver: selfDriver(freshDriver) };
  }
  const hasCoords = body.lat !== undefined && body.lng !== undefined && body.lat !== null && body.lng !== null;
  if (hasCoords && !validCoords(body.lat, body.lng)) return { status: 400, error: 'invalid_coordinates' };
  const lat = hasCoords ? Number(body.lat) : d.lat;
  const lng = hasCoords ? Number(body.lng) : d.lng;
  if (wantOnline && (lat == null || lng == null)) return { status: 400, error: 'location_required' };
  // Presence carries the captain's REAL region: registration defaults to
  // the pilot markaz (Qus) and the captain app sends no region_id, so
  // without this an approved captain online in Cairo stayed registered
  // to Qus and never appeared in Cairo availability/dispatch.
  const regionId = hasCoords ? (regionForCoords(lat, lng) || d.region_id) : d.region_id;
  // Fake-GPS mitigation: plausibility vs the previous fix. Alerts only
  // (admin review in تنبيهات الأمان) — never reject, never auto-ban.
  if (hasCoords) {
    try {
      const anomalies = gpsAnomalies(
        d.lat != null && d.location_updated_at
          ? { lat: d.lat, lng: d.lng, atMs: Date.parse(d.location_updated_at) }
          : null,
        { lat, lng,
          accuracy: body.accuracy == null ? null : Number(body.accuracy),
          mock: [body.mock, body.mock_location, body.is_mock]
            .some((v) => v === true || v === 1 || v === 'true') });
      for (const alert of recordGpsAlerts(d, anomalies)) {
        emitToAdmins({ type: 'security.alert', alert });
      }
    } catch { /* guard must never break presence */ }
  }
  run('UPDATE drivers SET lat=?, lng=?, online=?, region_id=?, work_mode=?, location_updated_at=?, location_accuracy=?, updated_at=? WHERE id=?',
    lat, lng, wantOnline ? 1 : 0, regionId, nextWorkMode,
    hasCoords ? nowIso() : d.location_updated_at,
    hasCoords ? (body.accuracy == null ? null : Number(body.accuracy))
      : d.location_accuracy,
    nowIso(), d.id);
  if (hasCoords) {
    try { noteCaptainProximity(d.id, lat, lng,
      body.accuracy == null ? null : Number(body.accuracy)); } catch {}
  }
  const updated = row('SELECT * FROM drivers WHERE id=?', d.id);
  emitToAdmins({ type: 'driver.location', driver: publicDriver(updated, { location: true }) });
  if (nextWorkMode !== driverWorkMode(d)) {
    emitToAdmins({ type: 'driver.work_mode_changed', driver: publicDriver(updated, { location: true }) });
  }
  return { driver: selfDriver(updated) };
}
route('PUT', '/api/v1/drivers/:id/location', (req, params, body, auth) => updateDriverPresence(params, body, auth, req));
route('POST', '/api/v1/drivers/:id/online', (req, params, body, auth) => updateDriverPresence(params, body, auth, req));
route('POST', '/drivers/:id/online', (req, params, body, auth) => updateDriverPresence(params, body, auth, req));

// Captain work mode: set which kind of work he takes (persisted; locked
// mid-trip). Body { work_mode } (alias field: mode). Own token or admin.
function updateDriverWorkMode(params, body, auth, selfId = null) {
  const d = selfId
    ? row('SELECT * FROM drivers WHERE id=? AND is_demo=0', selfId)
    : row('SELECT * FROM drivers WHERE id=? AND is_demo=0', params.id);
  if (!d) return { status: 404, error: 'driver_not_found' };
  if (!authorizeDriverSelf(auth, d.id)) return { status: 403, error: 'driver_token_required' };
  const mode = body.work_mode !== undefined ? body.work_mode : body.mode;
  if (mode === undefined) {
    return { status: 400, error: 'work_mode_required', work_modes: WORK_MODES,
      available_work_modes: workModesForVehicle(d.vehicle_type_key),
      driver: selfDriver(d) };
  }
  return setDriverWorkMode(d, mode);
}
route('PUT', '/api/v1/drivers/me/work-mode', (req, params, body, auth) =>
  auth && auth.role === 'driver'
    ? updateDriverWorkMode(params, body, auth, auth.subjectId)
    : { status: 403, error: 'driver_token_required' });
route('POST', '/api/v1/drivers/me/work-mode', (req, params, body, auth) =>
  auth && auth.role === 'driver'
    ? updateDriverWorkMode(params, body, auth, auth.subjectId)
    : { status: 403, error: 'driver_token_required' });
route('PUT', '/drivers/me/work-mode', (req, params, body, auth) =>
  auth && auth.role === 'driver'
    ? updateDriverWorkMode(params, body, auth, auth.subjectId)
    : { status: 403, error: 'driver_token_required' });
route('POST', '/drivers/me/work-mode', (req, params, body, auth) =>
  auth && auth.role === 'driver'
    ? updateDriverWorkMode(params, body, auth, auth.subjectId)
    : { status: 403, error: 'driver_token_required' });
route('PUT', '/api/v1/drivers/:id/work-mode', (req, params, body, auth) =>
  updateDriverWorkMode(params, body, auth));
route('POST', '/api/v1/drivers/:id/work-mode', (req, params, body, auth) =>
  updateDriverWorkMode(params, body, auth));
route('POST', '/drivers/:id/work-mode', (req, params, body, auth) =>
  updateDriverWorkMode(params, body, auth));

// Captain application status + vehicle-change request (captain token).
function driverFromAuth(auth) {
  if (!auth || auth.role !== 'driver') return null;
  return row('SELECT * FROM drivers WHERE id=? AND is_demo=0', auth.subjectId);
}
function vehicleChangeView(v) {
  if (!v) return null;
  let documents = {};
  try { documents = JSON.parse(v.documents_meta || '{}'); } catch { documents = {}; }
  const { documents_meta, ...rest } = v;
  return { ...rest, documents };
}
function pendingVehicleChange(driverId) {
  return row("SELECT * FROM vehicle_change_requests WHERE driver_id=? AND status='pending' ORDER BY rowid DESC LIMIT 1", driverId);
}
function latestVehicleChange(driverId) {
  return row('SELECT * FROM vehicle_change_requests WHERE driver_id=? ORDER BY rowid DESC LIMIT 1', driverId);
}
function driverMeStatus(req, params, body, auth) {
  let d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  const devBound = bindOfferDevice('driver', d, req, body || {});
  if (devBound.errorResult) return devBound.errorResult;
  d = devBound.account;
  return { driver: selfDriver(d), status: d.status, reject_reason: d.reject_reason || '',
    status_reason: d.status_reason || '', held: d.held ? 1 : 0,
    subscription: subscriptionView(d),
    ...workModeView(d),
    vehicle_change: vehicleChangeView(pendingVehicleChange(d.id) || latestVehicleChange(d.id)) };
}
route('GET', '/api/v1/drivers/me/status', driverMeStatus);
route('GET', '/drivers/me/status', driverMeStatus);

function requestVehicleChange(req, params, body, auth) {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  if (!getAppConfig().captain_sections.vehicle_change) {
    return { status: 403, error: 'section_disabled', section: 'vehicle_change' };
  }
  if (d.status === 'pending') return { status: 403, error: d.held ? 'account_held' : 'account_pending', reason: d.status_reason || '', driver: selfDriver(d) };
  if (d.status === 'rejected') return { status: 403, error: 'account_rejected', reason: d.reject_reason || '', driver: selfDriver(d) };
  if (d.status === 'suspended') return { status: 403, error: 'driver_suspended', reason: d.status_reason || '', driver: selfDriver(d) };
  const toType = body.vehicle_type || body.to_vehicle_type_key || body.vehicle_type_key;
  const tier = body.tier === undefined ? 'unverified' : body.tier;
  if (!toType) return { status: 400, error: 'vehicle_type_required' };
  if (!['verified', 'unverified'].includes(tier)) return { status: 400, error: 'bad_tier' };
  if (!activeVehicleTypeRow(toType)) {
    return { status: 400, error: 'bad_vehicle_type' };
  }
  if (toType === d.vehicle_type_key) return { status: 400, error: 'same_vehicle_type' };
  const documents = body.documents || body.documents_meta || {};
  if (!validDocuments(documents)) return { status: 400, error: 'documents_invalid' };
  const rawPhotos = body.photos === undefined ? [] : body.photos;
  if (!Array.isArray(rawPhotos) || rawPhotos.length > 20 ||
      !rawPhotos.every((x) => typeof x === 'string' ? x.length <= 500
        : x && typeof x === 'object' && JSON.stringify(x).length <= 1000)) {
    return { status: 400, error: 'photos_invalid' };
  }
  // Real uploaded photos attach by id and must be THIS captain's own;
  // legacy metadata-only entries stay readable (admin labels them old).
  const photos = normalizeOwnedPhotoEntries('driver', d.id, rawPhotos);
  if (!photos) return { status: 400, error: 'photo_not_owned' };
  const vcModel = cleanText(body.vehicle_model, 80);
  const vcPlate = cleanText(body.plate, 30);
  if (vcModel === null || vcPlate === null) return { status: 400, error: 'vehicle_fields_invalid' };
  if (pendingVehicleChange(d.id)) {
    return { status: 409, error: 'vehicle_change_pending',
      vehicle_change: vehicleChangeView(pendingVehicleChange(d.id)) };
  }
  const id = randomUUID();
  run(`INSERT INTO vehicle_change_requests
       (id, driver_id, from_vehicle_type_key, to_vehicle_type_key, tier, vehicle_model, plate, documents_meta, status)
       VALUES (?,?,?,?,?,?,?,?, 'pending')`,
    id, d.id, d.vehicle_type_key, toType, tier,
    vcModel, vcPlate,
    JSON.stringify({ ...documents, photos }));
  const vc = row('SELECT * FROM vehicle_change_requests WHERE id=?', id);
  emitToAdmins({ type: 'vehicle_change.requested', vehicle_change: vehicleChangeView(vc), driver_id: d.id });
  sendPush({ subjectRole: 'admin', subjectId: 'admin', title: 'طلب تغيير مركبة',
    body: `${d.name} طلب تغيير مركبته إلى ${toType}` });
  // Captain keeps working with his CURRENT vehicle until admin decides.
  return { status: 201, vehicle_change: vehicleChangeView(vc), driver: selfDriver(d) };
}
route('POST', '/api/v1/drivers/me/vehicle-change', requestVehicleChange);
route('POST', '/drivers/me/vehicle-change', requestVehicleChange);

// Availability per vehicle type: only real, active, online drivers with a
// fresh GPS fix (<=5 min). ETA from the nearest such driver at a sensible
// town speed per type; null when nobody is available or no coords are given.
// Work modes: online_count/ETA count only captains whose mode matches the
// requested kind (?kind=ride|order|shipping|shared, or ?work_mode=...).
// Without a kind, each type counts its own section's work (ride types ->
// passengers, shipping types -> shipping, microbus -> microbus_trips), so
// a motorcycle captain in 'orders' mode does not make rides look available.
// Every entry also carries the full per-mode breakdown (work_modes) and
// online_total_count (all modes) so apps can render any section honestly.
const ETA_SPEED_KMH = { 'tuk-tuk': 25, motorcycle: 35, 'private-car': 40, tricycle: 25, 'quarter-truck': 35, microbus: 35 };
function availability(req, params, body, auth) {
  const hasCoords = req.query.lat !== undefined || req.query.lng !== undefined;
  if (hasCoords && !validCoords(req.query.lat, req.query.lng)) return { status: 400, error: 'invalid_coordinates' };
  if ((req.query.work_mode && !WORK_MODES.includes(req.query.work_mode)) ||
      (req.query.kind && !WORK_MODE_BY_KIND[req.query.kind])) {
    return { status: 400, error: 'bad_work_mode', work_modes: WORK_MODES };
  }
  const requestedMode = req.query.work_mode ||
    (req.query.kind ? WORK_MODE_BY_KIND[req.query.kind] : null);
  const lat = hasCoords ? Number(req.query.lat) : null;
  const lng = hasCoords ? Number(req.query.lng) : null;
  const regionId = resolveRegionForPoint(req.query.region_id || qusRegionId(), lat, lng);
  const typeRows = all(`SELECT * FROM vehicle_types WHERE (region_id=? OR region_id IS NULL) AND active=1
    AND key NOT IN (${RETIRED_MARKS}) ORDER BY section, key`, regionId, ...RETIRED_VEHICLE_TYPE_KEYS);
  const byKey = new Map();
  for (const r of typeRows) { if (!byKey.has(r.key) || r.region_id) byKey.set(r.key, r); }
  const availRiderId = auth && auth.role === 'rider' ? auth.subjectId
    : (auth && (auth.role === 'admin' || auth.via === 'permissive-pilot')
      ? (req.query.rider_id || null) : null);
  // Both block layers: mutual user_blocks inside eligibleDrivers, plus the
  // admin complaint pair-block — neither captain is counted for this rider.
  const complaintBlocked = complaintBlockedDriverIdsForRider(availRiderId);
  const drivers = eligibleDrivers({ regionId, riderId: availRiderId })
    .filter((d) => !complaintBlocked.has(d.id));
  const sectionMode = { ride: 'passengers', shipping: 'shipping', shared: 'microbus_trips' };
  const availabilityList = [...byKey.values()].map((vt) => {
    const ofType = drivers.filter((d) => d.vehicle_type_key === vt.key);
    const workModes = { passengers: 0, orders: 0, shipping: 0, microbus_trips: 0 };
    for (const d of ofType) {
      const m = driverWorkMode(d);
      if (workModeCompatible(m, d.vehicle_type_key)) workModes[m]++;
    }
    const countedMode = requestedMode || sectionMode[vt.section] || 'passengers';
    const counted = ofType.filter((d) => driverWorkMode(d) === countedMode &&
      workModeCompatible(countedMode, d.vehicle_type_key));
    let nearestKm = null;
    if (hasCoords && counted.length) {
      nearestKm = Math.min(...counted.map((d) => haversineKm(lat, lng, d.lat, d.lng)));
    }
    const speed = ETA_SPEED_KMH[vt.key] || 30;
    return {
      type: vt.key,
      vehicle_type_key: vt.key,
      name_ar: vt.name_ar,
      section: vt.section,
      work_mode: countedMode,
      kind: KIND_BY_WORK_MODE[countedMode],
      available_work_modes: workModesForVehicle(vt.key),
      work_modes: workModes,
      online_count: counted.length,
      online_total_count: ofType.length,
      nearest_eta_min: nearestKm == null ? null : Math.max(1, Math.round(nearestKm / speed * 60)),
      nearest_distance_km: nearestKm == null ? null : +nearestKm.toFixed(2),
    };
  });
  const peak = peakAlertsPayload({ regionId,
    kind: requestedMode ? KIND_BY_WORK_MODE[requestedMode] : null,
    qusRegionId: qusRegionId() });
  return { region_id: regionId,
    ...(requestedMode ? { work_mode: requestedMode, kind: KIND_BY_WORK_MODE[requestedMode] } : {}),
    availability: availabilityList,
    peak_alerts: peak.active_alerts, demand: peak.demand };
}
route('GET', '/api/v1/availability', availability);
route('GET', '/availability', availability);

// Auth / registration (OTP: real SMS when the owner configured a
// provider, explicit dev stub otherwise — see src/otp.js + src/sms.js)
route('POST', '/api/v1/auth/register', async (req, params, body, auth) => {
  const rl = rateLimited(registerLimiter, req.ip || '');
  if (rl) return rl;
  const devParsed = parseDeviceId(req, body);
  if (devParsed.error) return { status: 400, error: devParsed.error };
  const name = cleanText(body.name, 120);
  const phone = normalizeEgyptianPhone(body.phone);
  if (!name) return { status: 400, error: 'name_required' };
  if (!phone) return { status: 400, error: 'invalid_phone' };
  const photoProvided = body.photo !== undefined || body.photo_url !== undefined;
  const photo = photoProvided
    ? cleanRiderPhoto(body.photo !== undefined ? body.photo : body.photo_url)
    : null;
  if (photoProvided && photo === null) return { status: 400, error: 'photo_invalid' };
  const meta = { ...reqMeta(req), deviceLabel: cleanText(body.device_label, 120) || '' };
  // Phone ban list: a delete+banned rider phone never re-registers, in any
  // written form (+20 / Arabic digits normalise to the banned number).
  const ban = riderPhoneBan(phone);
  if (ban) {
    auditAuth('register', { role: 'rider', identifier: phone, success: false,
      reason: 'phone_banned', ...meta });
    return phoneBannedResult(ban);
  }
  let rider = row('SELECT * FROM riders WHERE phone=?', phone);
  const gate = passwordGate(rider, body, auth, 'rider', phone, meta);
  if (gate) return gate;
  const isNew = !rider;
  if (!rider) {
    const id = randomUUID();
    run('INSERT INTO riders (id, name, phone, photo, password_hash, password_updated_at, last_login_at) VALUES (?,?,?,?,?,?,?)',
      id, name, phone, photo || null,
      body.password !== undefined ? hashPassword(body.password) : null,
      body.password !== undefined ? nowIso() : null, nowIso());
    rider = row('SELECT * FROM riders WHERE id=?', id);
  } else {
    applyPasswordClaim('riders', rider, body, 'rider', phone, meta);
    // Name/photo refresh only after the password gate above has passed.
    if (photoProvided)
      run('UPDATE riders SET name=?, photo=?, last_login_at=? WHERE id=?',
        name, photo || null, nowIso(), rider.id);
    else
      run('UPDATE riders SET name=?, last_login_at=? WHERE id=?',
        name, nowIso(), rider.id);
    rider = row('SELECT * FROM riders WHERE id=?', rider.id);
  }
  rider = bindOfferDevice('rider', rider, req, body).account;
  const otp = isNew ? await requestOtp(phone, meta) : { stub: true, error: undefined };
  const session = issueSession('rider', rider.id, meta);
  auditAuth(isNew ? 'register' : 'login', { role: 'rider', subjectId: rider.id,
    identifier: phone, reason: isNew ? '' : 're_register', ...meta });
  if (isNew) emitToAdmins({ type: 'rider.registered',
    rider: { id: rider.id, name: rider.name } });
  // A suspended/held rider re-registering keeps his status (no bypass):
  // the client can show the honest reason from these fields.
  return { status: isNew ? 201 : 200, rider: riderView(rider),
    free_trips: freeTripsView(rider), ...session,
    existing: !isNew, account_status: rider.status || 'active',
    status_reason: rider.status_reason || '', otp_required: !otp.error, otp_available: !otp.error,
    otp_stub: otp.stub, otp_error: otp.error || undefined,
    sms_sent: otp.sms_sent || false,
    note: otp.error
      ? 'Phone verification unavailable: no SMS provider connected and dev OTP is off. Account created, phone NOT verified.'
      : (otp.sms_sent
        ? 'Verification code sent by SMS.'
        : 'Phone verification is STUBBED: no SMS is sent until a real provider is connected.') };
});
// Rider own account status (own token only): lets the app tell a deleted
// account (401, token dead) from a suspended/held one with its reason,
// without re-registering (which would silently recreate a deleted rider).
function riderFromAuth(auth) {
  if (!auth || auth.role !== 'rider') return null;
  return row('SELECT * FROM riders WHERE id=?', auth.subjectId);
}
function riderMeStatus(req, params, body, auth) {
  let r = riderFromAuth(auth);
  if (!r) return { status: 403, error: 'rider_token_required' };
  const devBound = bindOfferDevice('rider', r, req, body || {});
  if (devBound.errorResult) return devBound.errorResult;
  r = devBound.account;
  return { rider: { id: r.id, name: r.name, phone: r.phone },
    free_trips: freeTripsView(r),
    account_status: r.status || 'active', status_reason: r.status_reason || '' };
}
// Explicit device bind (own token): the app sends its Android ID once;
// eligibility grants/claims from here. Also accepted on register/login/
// status/trip/online as body.device_id or the X-Device-Id header.
function bindOwnDevice(req, params, body, auth) {
  if (!auth || !['rider', 'driver'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const acct = auth.role === 'rider' ? riderFromAuth(auth) : driverFromAuth(auth);
  if (!acct) return { status: 403, error: 'login_required' };
  const parsed = parseDeviceId(req, body);
  if (parsed.error) return { status: 400, error: parsed.error };
  if (!parsed.deviceId) return { status: 400, error: 'device_id_required' };
  const fresh = bindOfferDevice(auth.role, acct, req, body).account;
  return auth.role === 'rider'
    ? { rider: riderView(fresh), free_trips: freeTripsView(fresh) }
    : { driver: selfDriver(fresh), subscription: subscriptionView(fresh) };
}
route('POST', '/api/v1/offers/device', bindOwnDevice);
route('POST', '/api/v1/riders/me/device', bindOwnDevice);
route('POST', '/api/v1/drivers/me/device', bindOwnDevice);
route('GET', '/api/v1/offers/mine', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const acct = auth.role === 'rider' ? riderFromAuth(auth) : driverFromAuth(auth);
  if (!acct) return { status: 403, error: 'login_required' };
  const devBound = bindOfferDevice(auth.role, acct, req, {});
  if (devBound.errorResult) return devBound.errorResult;
  const fresh = devBound.account;
  return { offers: getOfferControls(),
    ...(auth.role === 'rider' ? { free_trips: freeTripsView(fresh) }
      : { subscription: subscriptionView(fresh) }) };
});
route('GET', '/api/v1/riders/me/status', riderMeStatus);
route('GET', '/riders/me/status', riderMeStatus);

route('POST', '/api/v1/auth/otp/request', async (req, params, body) => {
  const rl = rateLimited(otpRequestLimiter, req.ip || '');
  if (rl) return rl;
  const phone = normalizeEgyptianPhone(body.phone);
  if (!phone) return { status: 400, error: 'invalid_phone' };
  const ban = riderPhoneBan(phone);
  if (ban) {
    auditAuth('otp_request', { role: 'rider', identifier: phone, success: false,
      reason: 'phone_banned', ...reqMeta(req) });
    return phoneBannedResult(ban);
  }
  const otp = await requestOtp(phone, reqMeta(req));
  if (otp.error) {
    return { status: otp.error === 'too_many_requests' ? 429 : 503,
      error: otp.error, sms_sent: false, stub: otp.stub, phone };
  }
  return { ...otp, phone };
});
route('POST', '/api/v1/auth/otp/verify', (req, params, body) => {
  const phone = normalizeEgyptianPhone(body.phone);
  if (!phone || body.code === undefined) return { status: 400, error: 'phone_and_code_required' };
  const meta = { ...reqMeta(req), deviceLabel: cleanText(body.device_label, 120) || '' };
  const ban = riderPhoneBan(phone);
  if (ban) {
    auditAuth('otp_verify', { role: 'rider', identifier: phone, success: false,
      reason: 'phone_banned', ...meta });
    return phoneBannedResult(ban);
  }
  const v = verifyOtp(phone, body.code, meta);
  if (!v.ok) {
    return { status: v.reason === 'too_many_attempts' ? 429 : 400, error: v.reason, ...v };
  }
  let rider = row('SELECT * FROM riders WHERE phone=?', phone);
  if (rider) {
    const devBound = bindOfferDevice('rider', rider, req, body);
    if (devBound.errorResult) return devBound.errorResult;
    rider = devBound.account;
  }
  // OTP proves phone possession only. While SMS is a dev stub with a
  // KNOWN code, it must NEVER log anyone in — not a password account
  // (bypass) and not a legacy passwordless account (claim by phone +
  // known code). Verified only; entry is phone + password, and a
  // passwordless account's first password comes from the owner (admin).
  return { verified: true, rider: riderView(rider),
    password_required: rider ? true : undefined,
    message: rider && !rider.password_hash ? PASSWORD_CLAIM_MESSAGE : undefined,
    account_status: rider ? (rider.status || 'active') : undefined,
    status_reason: rider ? (rider.status_reason || '') : undefined, dev_stub: v.dev_stub };
});

// ---------- real accounts: login / logout / refresh / me / passwords ----------
// Login by phone + password (rider/captain) or username + password (admin
// owner/helper). Generic invalid_credentials + dummy scrypt burn for
// unknown identifiers: the response never reveals whether an account
// exists. Lockout is persisted (login_attempts) and audited.
function loginFailure(role, identifier, meta, reason = 'wrong_password') {
  const f = recordAuthFailure('login', identifier, meta.ip);
  auditAuth('login', { role, identifier, success: false, reason, ...meta });
  return { status: f.locked ? 429 : 401,
    error: f.locked ? 'too_many_attempts' : 'invalid_credentials' };
}
function accountPayload(role, acct) {
  if (role === 'rider') return { rider: riderView(acct), free_trips: freeTripsView(acct), account_status: acct.status || 'active', status_reason: acct.status_reason || '' };
  if (role === 'driver') return { driver: selfDriver(acct), subscription: subscriptionView(acct), account_status: acct.status, status_reason: acct.status_reason || '', reject_reason: acct.reject_reason || '' };
  return { admin: adminAccountView(acct), admin_role: acct.role };
}
route('POST', '/api/v1/auth/login', (req, params, body) => {
  const devParsed = parseDeviceId(req, body);
  if (devParsed.error) return { status: 400, error: devParsed.error };
  const role = body.role === 'captain' ? 'driver' : (body.role || 'rider');
  if (!['rider', 'driver'].includes(role)) return { status: 400, error: 'bad_role' };
  const phone = normalizeEgyptianPhone(body.phone);
  if (!phone) return { status: 400, error: 'invalid_phone' };
  if (typeof body.password !== 'string' || !body.password) {
    return { status: 400, error: 'password_required' };
  }
  if (body.password.length > 128) return { status: 401, error: 'invalid_credentials' };
  const meta = { ...reqMeta(req), deviceLabel: cleanText(body.device_label, 120) || '' };
  const identifier = `${role}:${phone}`;
  const lock = lockState('login', identifier, meta.ip);
  if (lock.locked) {
    auditAuth('login', { role, identifier: phone, success: false, reason: 'locked', ...meta });
    return { status: 429, error: 'too_many_attempts', retry_after_seconds: lock.retry_after_seconds };
  }
  // Rider phone ban: enforced at login too (the account is deleted, so
  // without this it would just look like an unknown account). Captain
  // login with the same phone is a different role and is not blocked.
  if (role === 'rider') {
    const ban = riderPhoneBan(phone);
    if (ban) {
      auditAuth('login', { role, identifier: phone, success: false,
        reason: 'phone_banned', ...meta });
      return phoneBannedResult(ban);
    }
  }
  let candidates = role === 'rider'
    ? all('SELECT * FROM riders WHERE phone=?', phone)
    : all('SELECT * FROM drivers WHERE phone=? AND is_demo=0', phone);
  if (role === 'driver' && (body.vehicle_type || body.vehicle_type_key)) {
    candidates = candidates.filter((d) => d.vehicle_type_key === (body.vehicle_type || body.vehicle_type_key));
  }
  if (!candidates.length) { burnPasswordTime(body.password); return loginFailure(role, identifier, meta, 'unknown_account'); }
  const withPassword = candidates.filter((c) => c.password_hash);
  if (!withPassword.length) {
    burnPasswordTime(body.password);
    auditAuth('login', { role, subjectId: candidates[0].id, identifier: phone,
      success: false, reason: 'password_not_set', ...meta });
    return { status: 409, error: 'password_not_set',
      message: PASSWORD_CLAIM_MESSAGE,
      note: 'This account has no password yet. The owner must set/reset it from admin.' };
  }
  const acct = withPassword.find((c) => verifyPassword(body.password, c.password_hash));
  if (!acct) return loginFailure(role, identifier, meta);
  recordAuthSuccess('login', identifier, meta.ip);
  run(`UPDATE ${role === 'rider' ? 'riders' : 'drivers'} SET last_login_at=? WHERE id=?`, nowIso(), acct.id);
  auditAuth('login', { role, subjectId: acct.id, identifier: phone, ...meta });
  const fresh = bindOfferDevice(role,
    row(`SELECT * FROM ${role === 'rider' ? 'riders' : 'drivers'} WHERE id=?`, acct.id),
    req, body).account;
  return { role, ...accountPayload(role, fresh), ...issueSession(role, acct.id, meta) };
});
route('POST', '/api/v1/auth/admin/login', (req, params, body) => {
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  if (!username || username.length > 64 ||
      typeof body.password !== 'string' || !body.password) {
    return { status: 400, error: 'username_and_password_required' };
  }
  if (body.password.length > 128) return { status: 401, error: 'invalid_credentials' };
  const meta = { ...reqMeta(req), deviceLabel: cleanText(body.device_label, 120) || '' };
  const identifier = `admin:${username}`;
  const lock = lockState('login', identifier, meta.ip);
  if (lock.locked) {
    auditAuth('login', { role: 'admin', identifier: username, success: false, reason: 'locked', ...meta });
    return { status: 429, error: 'too_many_attempts', retry_after_seconds: lock.retry_after_seconds };
  }
  const acct = row('SELECT * FROM admin_accounts WHERE username=?', username);
  if (!acct) { burnPasswordTime(body.password); return loginFailure('admin', identifier, meta, 'unknown_account'); }
  if (!verifyPassword(body.password, acct.password_hash)) return loginFailure('admin', identifier, meta);
  if (acct.status !== 'active') {
    auditAuth('login', { role: 'admin', subjectId: acct.id, identifier: username,
      success: false, reason: 'account_suspended', ...meta });
    return { status: 403, error: 'account_suspended' };
  }
  recordAuthSuccess('login', identifier, meta.ip);
  run('UPDATE admin_accounts SET last_login_at=? WHERE id=?', nowIso(), acct.id);
  auditAuth('login', { role: 'admin', subjectId: acct.id, identifier: username, ...meta });
  return { role: 'admin', ...accountPayload('admin', row('SELECT * FROM admin_accounts WHERE id=?', acct.id)),
    ...issueSession('admin', acct.id, meta) };
});
// Refresh rotation (public: the refresh token itself is the credential).
route('POST', '/api/v1/auth/refresh', (req, params, body) => {
  const meta = { ...reqMeta(req), deviceLabel: cleanText(body.device_label, 120) || '' };
  const out = rotateRefresh(body.refresh_token, meta);
  if (out.error) return { status: 401, error: out.error };
  let payload = {};
  if (out.role === 'rider') { const r = row('SELECT * FROM riders WHERE id=?', out.subjectId); if (r) payload = accountPayload('rider', r); }
  if (out.role === 'driver') { const d = row('SELECT * FROM drivers WHERE id=?', out.subjectId); if (d) payload = accountPayload('driver', d); }
  if (out.role === 'admin' && out.subjectId !== 'admin') {
    const a = row('SELECT * FROM admin_accounts WHERE id=?', out.subjectId);
    if (a) payload = accountPayload('admin', a);
  }
  return { role: out.role, ...payload, ...out.session };
});
// Logout revokes THIS session immediately (access + refresh). The env
// bootstrap admin token has no session row — honest no-op for it.
route('POST', '/api/v1/auth/logout', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const meta = reqMeta(req);
  let revoked = 0;
  if (auth.sessionId) revoked = revokeSession(auth.sessionId);
  if (body.refresh_token) {
    const rec = row("SELECT * FROM auth_tokens WHERE token=? AND kind='refresh'",
      requireHash(body.refresh_token));
    if (rec && rec.role === auth.role && rec.subject_id === auth.subjectId) {
      revoked += revokeSession(rec.session_id);
    }
  }
  auditAuth('logout', { role: auth.role, subjectId: auth.subjectId, ...meta });
  return { logged_out: true, revoked };
});
route('POST', '/api/v1/auth/logout-all', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const revoked = revokeAllSessions(auth.role, auth.subjectId);
  auditAuth('logout_all', { role: auth.role, subjectId: auth.subjectId, ...reqMeta(req) });
  return { logged_out: true, revoked };
});
route('GET', '/api/v1/auth/sessions', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  return { sessions: listSessions(auth.role, auth.subjectId)
    .map((s) => ({ ...s, current: s.session_id === auth.sessionId })) };
});
route('DELETE', '/api/v1/auth/sessions/:id', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const rec = row(`SELECT * FROM auth_tokens WHERE session_id=? AND role=? AND subject_id=? LIMIT 1`,
    params.id, auth.role, auth.subjectId);
  if (!rec) return { status: 404, error: 'session_not_found' };
  revokeSession(params.id);
  auditAuth('session_revoke', { role: auth.role, subjectId: auth.subjectId, ...reqMeta(req) });
  return { revoked: true, session_id: params.id };
});
// Own account data from the server (profile + trips/earnings/rating) —
// the apps render this, they do not invent it locally.
function mePayload(auth) {
  if (auth.role === 'rider') {
    const r = riderFromAuth(auth);
    if (!r) return null;
    const stats = row(`SELECT COUNT(*) AS trips,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled
      FROM trips WHERE rider_id=?`, r.id);
    return { role: 'rider', ...accountPayload('rider', r),
      stats: { trips: stats.trips, completed_trips: stats.completed || 0, cancelled_trips: stats.cancelled || 0 },
      recent_trips: all('SELECT * FROM trips WHERE rider_id=? ORDER BY created_at DESC LIMIT 20', r.id).map(publicTrip) };
  }
  if (auth.role === 'driver') {
    const d = driverFromAuth(auth);
    if (!d) return null;
    return { role: 'driver', ...accountPayload('driver', d),
      earnings: driverEarnings(d.id), rating_summary: driverRatingSummary(d.id),
      subscription: subscriptionView(d),
      recent_trips: all('SELECT * FROM trips WHERE driver_id=? ORDER BY created_at DESC LIMIT 20', d.id).map(publicTrip) };
  }
  if (auth.role === 'admin') {
    if (auth.subjectId === 'admin') {
      return { role: 'admin', admin_role: 'owner', bootstrap: true,
        admin: { id: 'admin', username: 'admin', name: 'المالك', role: 'owner', status: 'active' } };
    }
    const a = row('SELECT * FROM admin_accounts WHERE id=?', auth.subjectId);
    if (!a) return null;
    return { role: 'admin', ...accountPayload('admin', a) };
  }
  return null;
}
route('GET', '/api/v1/auth/me', (req, params, body, auth) => {
  const me = auth && mePayload(auth);
  if (!me) return { status: 403, error: 'login_required' };
  return me;
});
route('GET', '/api/v1/riders/me', (req, params, body, auth) => {
  if (!auth || auth.role !== 'rider') return { status: 403, error: 'rider_token_required' };
  return mePayload(auth) || { status: 404, error: 'rider_not_found' };
});
route('GET', '/api/v1/drivers/me', (req, params, body, auth) => {
  if (!auth || auth.role !== 'driver') return { status: 403, error: 'driver_token_required' };
  return mePayload(auth) || { status: 404, error: 'driver_not_found' };
});
route('GET', '/api/v1/drivers/me/earnings', (req, params, body, auth) => {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  return { earnings: driverEarnings(d.id), rating_summary: driverRatingSummary(d.id),
    weekly_report: driverWeeklyReport(d.id), subscription: subscriptionView(d),
    trips_count: d.trips_count };
});
// Weekly earnings report (Saleh) + subscription expiry reminder data in
// one payload for the captain app's weekly summary screen.
function driverWeeklyReportRoute(req, params, body, auth) {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  return { weekly_report: driverWeeklyReport(d.id),
    earnings: driverEarnings(d.id), rating_summary: driverRatingSummary(d.id),
    subscription: subscriptionView(d), trips_count: d.trips_count };
}
route('GET', '/api/v1/drivers/me/earnings/weekly', driverWeeklyReportRoute);
route('GET', '/api/v1/drivers/me/weekly-report', driverWeeklyReportRoute);
route('GET', '/drivers/me/weekly-report', driverWeeklyReportRoute);
// Profile update (own account only). Phone change needs real SMS
// verification, which does not exist yet — refused honestly, never faked.
route('PATCH', '/api/v1/auth/me', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const name = body.name === undefined ? undefined : cleanText(body.name, 120);
  if (name !== undefined && !name) return { status: 400, error: 'name_required' };
  if (body.phone !== undefined) {
    const phone = normalizeEgyptianPhone(body.phone);
    if (!phone) return { status: 400, error: 'invalid_phone' };
    const current = auth.role === 'rider' ? riderFromAuth(auth)?.phone
      : auth.role === 'driver' ? driverFromAuth(auth)?.phone : null;
    if (current && phone !== current) {
      return { status: 400, error: 'phone_change_requires_sms',
        note: 'Phone change needs SMS verification; no SMS provider is connected yet.' };
    }
  }
  if (name !== undefined) {
    const table = auth.role === 'rider' ? 'riders' : auth.role === 'driver' ? 'drivers' : 'admin_accounts';
    if (!(auth.role === 'admin' && auth.subjectId === 'admin')) {
      run(`UPDATE ${table} SET name=?, updated_at=? WHERE id=?`, name, nowIso(), auth.subjectId);
    }
  }
  auditAuth('profile_update', { role: auth.role, subjectId: auth.subjectId, ...reqMeta(req) });
  return mePayload(auth);
});
// Set/change own password. Changing revokes every OTHER session.
function setOwnPassword(req, params, body, auth) {
  if (!auth || !['rider', 'driver', 'admin'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  if (auth.role === 'admin' && auth.subjectId === 'admin') {
    return { status: 400, error: 'bootstrap_token_has_no_password',
      note: 'Create an owner admin account (POST /api/v1/admin/accounts/bootstrap) and log in with it.' };
  }
  const bad = validatePassword(body.new_password || body.password, { admin: auth.role === 'admin' });
  if (bad) return { status: 400, error: bad };
  const table = auth.role === 'rider' ? 'riders' : auth.role === 'driver' ? 'drivers' : 'admin_accounts';
  const acct = row(`SELECT * FROM ${table} WHERE id=?`, auth.subjectId);
  if (!acct) return { status: 404, error: 'account_not_found' };
  const meta = reqMeta(req);
  if (acct.password_hash) {
    const lock = lockState('password_change', `${auth.role}:${auth.subjectId}`, meta.ip);
    if (lock.locked) return { status: 429, error: 'too_many_attempts',
      retry_after_seconds: lock.retry_after_seconds };
    if (!verifyPassword(body.current_password || '', acct.password_hash)) {
      const f = recordAuthFailure('password_change', `${auth.role}:${auth.subjectId}`, meta.ip);
      auditAuth('password_change', { role: auth.role, subjectId: auth.subjectId,
        success: false, reason: 'wrong_current_password', ...meta });
      return { status: f.locked ? 429 : 401, error: f.locked ? 'too_many_attempts' : 'invalid_credentials' };
    }
  }
  run(`UPDATE ${table} SET password_hash=?, password_updated_at=?, updated_at=? WHERE id=?`,
    hashPassword(body.new_password || body.password), nowIso(), nowIso(), auth.subjectId);
  const revoked = revokeAllSessions(auth.role, auth.subjectId, auth.sessionId);
  auditAuth(acct.password_hash ? 'password_change' : 'password_set',
    { role: auth.role, subjectId: auth.subjectId, ...meta });
  return { password_set: true, other_sessions_revoked: revoked };
}
route('POST', '/api/v1/auth/password/set', setOwnPassword);
route('POST', '/api/v1/auth/password/change', setOwnPassword);
// Password reset via OTP: real SMS when a provider is configured,
// explicit dev-OTP mode otherwise (and it says so); the admin reset
// endpoints below are the honest recovery path while neither exists.
route('POST', '/api/v1/auth/password/reset/request', async (req, params, body) => {
  const rl = rateLimited(otpRequestLimiter, req.ip || '');
  if (rl) return rl;
  const phone = normalizeEgyptianPhone(body.phone);
  if (!phone) return { status: 400, error: 'invalid_phone' };
  const otp = await requestOtp(phone, reqMeta(req));
  if (otp.error) {
    return { status: otp.error === 'too_many_requests' ? 429 : 503, error: otp.error,
      sms_sent: false, stub: otp.stub,
      message: PASSWORD_CLAIM_MESSAGE,
      note: 'No SMS provider connected: the owner resets the password from admin.' };
  }
  return { ...otp, phone,
    note: otp.sms_sent ? 'Verification code sent by SMS.' : 'Dev stub: no SMS was sent.' };
});
route('POST', '/api/v1/auth/password/reset/verify', (req, params, body) => {
  // Password reset by SMS code is allowed ONLY with a real provider
  // code (dev_stub:false from verifyOtp). The publicly known dev-stub
  // code must never set a password — anyone who knows a phone number
  // could claim the account. Without real SMS, recovery is the OWNER
  // reset from admin (below), and the refusal says so in Arabic.
  const role = body.role === 'captain' ? 'driver' : (body.role || 'rider');
  if (!['rider', 'driver'].includes(role)) return { status: 400, error: 'bad_role' };
  const phone = normalizeEgyptianPhone(body.phone);
  if (!phone || body.code === undefined) return { status: 400, error: 'phone_and_code_required' };
  const bad = validatePassword(body.new_password);
  if (bad) return { status: 400, error: bad };
  const meta = reqMeta(req);
  const v = verifyOtp(phone, body.code, meta);
  if (!v.ok) {
    const noProvider = v.reason === 'otp_provider_not_connected';
    return { status: v.reason === 'too_many_attempts' ? 429 : noProvider ? 503 : 400,
      error: v.reason, ...(noProvider ? { message: PASSWORD_CLAIM_MESSAGE } : {}), ...v };
  }
  if (v.dev_stub) {
    auditAuth('password_reset', { role, identifier: phone, success: false,
      reason: 'dev_stub_code_refused', ...meta });
    return { status: 503, error: 'otp_provider_not_connected', sms_sent: false,
      stub: true, message: PASSWORD_CLAIM_MESSAGE,
      note: 'Dev-stub code cannot reset a password: the owner resets it from admin.' };
  }
  const table = role === 'rider' ? 'riders' : 'drivers';
  const vehicle = body.vehicle_type || body.vehicle_type_key;
  const acct = role === 'driver' && vehicle
    ? row('SELECT * FROM drivers WHERE phone=? AND vehicle_type_key=? AND is_demo=0', phone, vehicle)
    : row(`SELECT * FROM ${table} WHERE phone=? ORDER BY created_at LIMIT 1`, phone);
  if (!acct) return { status: 404, error: 'account_not_found' };
  run(`UPDATE ${table} SET password_hash=?, password_updated_at=?, updated_at=? WHERE id=?`,
    hashPassword(body.new_password), nowIso(), nowIso(), acct.id);
  revokeAllSessions(role, acct.id);
  auditAuth('password_reset', { role, subjectId: acct.id, identifier: phone,
    reason: 'sms_otp', ...meta });
  return { password_reset: true, dev_stub: false,
    note: 'All sessions revoked; log in with the new password.' };
});
// Rider rates the captain after a completed trip (server-side, one rating
// per trip, editable). Driver rating = average of real ratings.
route('POST', '/api/v1/trips/:id/rating', (req, params, body, auth) => {
  if (!auth || auth.role !== 'rider') return { status: 403, error: 'rider_token_required' };
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (trip.rider_id !== auth.subjectId) return { status: 403, error: 'not_your_trip' };
  if (trip.status !== 'completed' || !trip.driver_id) {
    return { status: 409, error: 'trip_not_completed' };
  }
  const stars = Number(body.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    return { status: 400, error: 'stars_invalid' };
  }
  const tags = body.tags === undefined ? [] : body.tags;
  if (!Array.isArray(tags) || tags.length > 10 ||
      !tags.every((t) => typeof t === 'string' && t.length <= 40 && !SPOOF_CHARS.test(t))) {
    return { status: 400, error: 'tags_invalid' };
  }
  const comment = cleanLongText(body.comment, 500);
  if (comment === null) return { status: 400, error: 'comment_invalid' };
  run(`INSERT INTO trip_ratings (id, trip_id, rider_id, driver_id, stars, tags, comment)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(trip_id, rider_id) DO UPDATE SET stars=excluded.stars,
         tags=excluded.tags, comment=excluded.comment, updated_at=datetime('now')`,
    randomUUID(), trip.id, auth.subjectId, trip.driver_id, stars,
    JSON.stringify(tags), comment);
  const summary = refreshDriverRating(trip.driver_id);
  const rating = row('SELECT * FROM trip_ratings WHERE trip_id=? AND rider_id=?', trip.id, auth.subjectId);
  return { rating: { ...rating, tags: JSON.parse(rating.tags || '[]') }, driver_rating: summary };
});
route('GET', '/api/v1/drivers/:id/ratings', (req, params) => {
  const d = row('SELECT id FROM drivers WHERE id=? AND is_demo=0', params.id);
  if (!d) return { status: 404, error: 'driver_not_found' };
  const ratings = all(`SELECT stars, tags, comment, created_at FROM trip_ratings
                       WHERE driver_id=? ORDER BY created_at DESC LIMIT 50`, params.id)
    .map((r) => ({ ...r, tags: JSON.parse(r.tags || '[]') }));
  return { driver_id: params.id, ...driverRatingSummary(params.id), ratings };
});

// Rider account control gate: a suspended (إيقاف) or held/pending (تعليق)
// rider cannot order — honest 403 with the admin's reason, never a fake
// "server down". Returns {riderId} or an error result object.
function riderOrderGate(body, auth) {
  if (auth && auth.role === 'driver') {
    return { status: 403, error: 'driver_cannot_order' };
  }
  const riderId = (auth && auth.role === 'rider') ? auth.subjectId
    : (body.rider_id && body.rider_id !== 'anonymous' ? body.rider_id : null);
  if (!riderId) return { riderId: null };
  const rider = row('SELECT * FROM riders WHERE id=?', riderId);
  if (!rider) return { status: 404, error: 'rider_not_found' };
  // Defense in depth: a banned phone never orders, even if an account row
  // somehow still exists (delete+ban removes it and kills its sessions).
  const ban = riderPhoneBan(normalizeEgyptianPhone(rider.phone) || rider.phone);
  if (ban) return phoneBannedResult(ban);
  if (rider.status === 'suspended') {
    return { status: 403, error: 'rider_suspended', reason: rider.status_reason || '' };
  }
  if (rider.status === 'pending') {
    return { status: 403, error: 'account_pending', reason: rider.status_reason || '' };
  }
  return { riderId };
}

// Who may act on a trip: its rider, its assigned/offered captain, or admin.
// Authenticated strangers are refused; the anonymous permissive-pilot
// identity (REQUIRE_AUTH=false local pilot only) keeps legacy behaviour.
function tripParticipant(trip, auth) {
  if (!auth) return false;
  if (auth.role === 'admin') return true;
  if (auth.via === 'permissive-pilot') return true;
  if (auth.role === 'rider') return !!trip.rider_id && auth.subjectId === trip.rider_id;
  if (auth.role === 'driver') {
    return auth.subjectId === trip.driver_id ||
      auth.subjectId === trip.current_offer_driver_id;
  }
  return false;
}

// Trips. A scheduled booking is the same creation with scheduled_at in
// the future (POST /trips/scheduled is the explicit alias): the trip is
// stored 'requested' and dispatch starts at that time, never before.
function createTrip(req, params, body, auth) {
  const maint = maintenanceGate('rider', auth);
  if (maint) return maint;
  const gate = riderOrderGate(body, auth);
  if (gate.error) return gate;
  const appCfg = getAppConfig();
  // Voice orders are ride-only: voice_request on order/shipping/shared
  // must never bypass that section's admin toggle (it did — the section
  // check below is skipped for voice trips).
  if (body.voice_request && body.kind !== undefined && body.kind !== 'ride') {
    return { status: 400, error: 'voice_request_not_for_kind', kind: body.kind };
  }
  if (body.voice_request &&
      (!appCfg.rider.voice_order_enabled || !appCfg.rider_sections.voice_order)) {
    return { status: 403, error: 'voice_order_disabled' };
  }
  // Section toggles are enforced, not just hidden in the UI. Voice orders
  // are governed by the voice flags above, not the rides section.
  const sectionByKind = { ride: 'rides', shipping: 'shipping',
    order: 'orders', shared: 'shared' };
  const section = sectionByKind[body.kind || 'ride'];
  if (!body.voice_request && section && appCfg.rider_sections[section] === false &&
      !(auth && auth.role === 'admin')) {
    return { status: 403, error: 'section_disabled', section };
  }
  if (body.region_id !== undefined && body.region_id !== null && body.region_id !== '' &&
      (typeof body.region_id !== 'string' ||
       !row('SELECT id FROM regions WHERE id=?', body.region_id))) {
    return { status: 400, error: 'region_not_found' };
  }
  if (body.voice_request !== undefined && typeof body.voice_request !== 'boolean') {
    return { status: 400, error: 'voice_request_invalid' };
  }
  const regionId = resolveRegionForPoint(body.region_id || qusRegionId(),
    body.from_lat, body.from_lng);
  const kind = body.kind === undefined ? 'ride' : body.kind;
  if (!['ride', 'shipping', 'order', 'shared'].includes(kind)) return { status: 400, error: 'bad_kind' };
  // Scheduled booking time (Saleh): future only, at most 30 days ahead.
  const scheduledRaw = body.scheduled_at ?? body.scheduled_for ??
    body.pickup_at ?? body.dispatch_at ?? null;
  let scheduledAt = null;
  if (scheduledRaw !== null && scheduledRaw !== '') {
    const when = new Date(scheduledRaw);
    if (typeof scheduledRaw !== 'string' || Number.isNaN(when.getTime())) {
      return { status: 400, error: 'scheduled_at_invalid' };
    }
    if (when.getTime() <= Date.now()) {
      return { status: 400, error: 'scheduled_at_in_past', scheduled_at: when.toISOString() };
    }
    if (when.getTime() > Date.now() + 30 * 86400000) {
      return { status: 400, error: 'scheduled_at_too_far', max_days_ahead: 30 };
    }
    scheduledAt = when.toISOString();
  } else if (body.scheduled === true) {
    return { status: 400, error: 'scheduled_at_required' };
  }
  if (body.from_lat === undefined || body.from_lng === undefined) return { status: 400, error: 'from_location_required' };
  if (!validCoords(body.from_lat, body.from_lng)) return { status: 400, error: 'invalid_coordinates' };
  if ((body.to_lat == null) !== (body.to_lng == null) ||
      (body.to_lat != null && !validCoords(body.to_lat, body.to_lng))) {
    return { status: 400, error: 'invalid_coordinates' };
  }
  const vtRow = activeVehicleTypeRow(body.vehicle_type_key);
  if (!vtRow) return { status: 400, error: 'bad_vehicle_type' };
  // Kind x vehicle section must match (tricycle is never a ride, microbus
  // is shared-only, orders ride motorcycle/tricycle only).
  const sectionOk = kind === 'order'
    ? ['motorcycle', 'tricycle'].includes(body.vehicle_type_key)
    : vtRow.section === (kind === 'ride' ? 'ride' : kind);
  if (!sectionOk) return { status: 400, error: 'vehicle_type_not_for_kind' };
  const fromName = cleanText(body.from_name, 200);
  const toName = cleanText(body.to_name, 200);
  const cargo = cleanLongText(body.cargo_description, 500);
  const cargoType = cleanText(body.cargo_type ?? body.cargo_kind, 120);
  if (fromName === null || toName === null || cargo === null || cargoType === null) {
    return { status: 400, error: 'trip_fields_invalid' };
  }
  let weightKg = null;
  if (body.weight_kg != null) {
    weightKg = parseMoney(body.weight_kg);
    if (!Number.isFinite(weightKg) || weightKg < 0 || weightKg > 100000) {
      return { status: 400, error: 'weight_invalid' };
    }
  }
  // The meter floor is computed from the REAL straight-line distance at
  // minimum: a client-supplied distance_km can only raise it (road
  // distance), never undercut the floor by lying small.
  const straightKm = body.to_lat != null
    ? +haversineKm(body.from_lat, body.from_lng, body.to_lat, body.to_lng).toFixed(2) : null;
  const clientKm = body.distance_km != null ? parseMoney(body.distance_km) : null;
  if (clientKm !== null && (!Number.isFinite(clientKm) || clientKm < 0 || clientKm > 2000)) {
    return { status: 400, error: 'distance_invalid' };
  }
  const distanceKm = clientKm === null ? straightKm
    : straightKm === null ? clientKm : Math.max(clientKm, straightKm);
  if (distanceKm !== null && (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 2000)) {
    return { status: 400, error: 'distance_invalid' };
  }
  // A priced trip needs a destination or a distance. Only a voice ride
  // (captain determines the place from the recording) may start without
  // one; otherwise fare=null/tiny-agreed trips slip past the meter floor.
  if (distanceKm === null && kind !== 'shared' && kind !== 'shipping' &&
      !(kind === 'ride' && body.voice_request)) {
    return { status: 400, error: 'destination_required' };
  }
  // Active-trip spam cap: one rider cannot flood every captain with
  // parallel dispatches (orders may run several at once — cap is generous).
  if (gate.riderId && auth && auth.role === 'rider') {
    const activeMax = envLimit('ACTIVE_TRIP_MAX_PER_RIDER', 10);
    const active = row(`SELECT COUNT(*) AS c FROM trips WHERE rider_id=?
      AND status IN ('requested','offered','accepted','en_route','arrived','boarded')
      AND (scheduled_at IS NULL OR dispatched_at IS NOT NULL)`, gate.riderId).c;
    if (active >= activeMax) {
      return { status: 429, error: 'too_many_active_trips', active_trips: active,
        max_active_trips: activeMax };
    }
    // Scheduled bookings are excluded from the active cap above (they do
    // not dispatch yet) — cap pending bookings separately or one rider
    // floods the DB / future dispatch with unlimited reservations.
    if (scheduledAt) {
      const schedMax = envLimit('SCHEDULED_TRIP_MAX_PER_RIDER', 20);
      const pending = row(`SELECT COUNT(*) AS c FROM trips WHERE rider_id=?
        AND status='requested' AND scheduled_at IS NOT NULL
        AND dispatched_at IS NULL`, gate.riderId).c;
      if (pending >= schedMax) {
        return { status: 429, error: 'too_many_scheduled_trips',
          scheduled_trips: pending, max_scheduled_trips: schedMax };
      }
    }
  }
  // Pricing by kind (Saleh 2026-12-13):
  //  - shipping: owner-quote only. The customer describes the cargo
  //    (type/description + weight + distance); the captain quotes; fare
  //    stays null until the customer accepts. No meter, no agreed_price.
  //  - order: fixed per-meter formula from app-config pricing.orders.
  //  - shared: whole-vehicle total, split among passengers (fare column
  //    starts as the solo share and is refreshed as seats fill).
  //  - ride: the type's pricing_mode (meter floor / conventional).
  let priced;
  if (kind === 'shipping') {
    if (body.agreed_price !== undefined && body.agreed_price !== null && body.agreed_price !== '') {
      return { status: 400, error: 'shipping_price_by_owner_quote',
        pricing_mode: 'owner_quote', requires_owner_quote: true };
    }
    if (!cargo && !cargoType) {
      return { status: 400, error: 'cargo_description_required', pricing_mode: 'owner_quote' };
    }
    if (weightKg == null || weightKg <= 0) {
      return { status: 400, error: 'cargo_weight_required', pricing_mode: 'owner_quote' };
    }
    if (distanceKm == null) {
      return { status: 400, error: 'cargo_distance_required', pricing_mode: 'owner_quote' };
    }
    priced = { fare: null, total: null, pricing_mode: 'owner_quote', agreed_price: null };
  } else if (kind === 'order') {
    const orderFare = orderFareFor(distanceKm);
    if (body.agreed_price !== undefined && body.agreed_price !== null && body.agreed_price !== '') {
      const agreed = parseMoney(body.agreed_price);
      if (!Number.isFinite(agreed) || agreed < 0) {
        return { status: 400, error: 'invalid_agreed_price', pricing_mode: 'order_fixed' };
      }
      if (orderFare == null || Math.abs(agreed - orderFare) > 0.01) {
        return { status: 400, error: 'order_price_fixed', pricing_mode: 'order_fixed',
          order_fare_egp: orderFare, order_pricing: orderPricingView(distanceKm) };
      }
    }
    priced = { fare: orderFare, total: null, pricing_mode: 'order_fixed',
      agreed_price: (body.agreed_price === undefined || body.agreed_price === null
        || body.agreed_price === '') ? null : orderFare };
  } else if (kind === 'shared') {
    priced = sharedTotalFor(regionId, body.vehicle_type_key, distanceKm, body.agreed_price);
    if (!priced.error) priced = { ...priced, fare: priced.total };
  } else {
    priced = fareFor(regionId, body.vehicle_type_key, distanceKm, body.agreed_price);
  }
  if (priced.error) {
    return { status: 400, error: priced.error,
      pricing_mode: priced.pricing_mode,
      conventional_min_egp: priced.conventional_min_egp ?? null,
      conventional_max_egp: priced.conventional_max_egp ?? null,
      meter_fare: priced.meter_fare ?? undefined };
  }
  const { fare } = priced;
  const useFreeTrip = body.use_free_trip ?? body.apply_free_trip;
  if (useFreeTrip !== undefined && typeof useFreeTrip !== 'boolean') {
    return { status: 400, error: 'use_free_trip_invalid' };
  }
  const devParsed = parseDeviceId(req, body);
  if (devParsed.error) return { status: 400, error: devParsed.error };
  // Double-tap / retry idempotency: an identical still-active trip by the
  // same rider seconds ago is the same order, never a second dispatch.
  if (gate.riderId) {
    const dup = row(`SELECT * FROM trips WHERE rider_id=? AND kind=?
        AND vehicle_type_key=? AND from_lat=? AND from_lng=?
        AND IFNULL(to_lat,-999)=IFNULL(?,-999) AND IFNULL(to_lng,-999)=IFNULL(?,-999)
        AND voice_request=?
        AND IFNULL(scheduled_at,'')=IFNULL(?,'')
        AND status IN ('requested','offered','accepted','en_route','arrived','boarded')
        AND created_at >= datetime('now','-15 seconds')
        ORDER BY created_at DESC LIMIT 1`,
      gate.riderId, kind, body.vehicle_type_key,
      Number(body.from_lat), Number(body.from_lng),
      body.to_lat == null ? null : Number(body.to_lat),
      body.to_lng == null ? null : Number(body.to_lng),
      body.voice_request ? 1 : 0, scheduledAt);
    if (dup) {
      const t = expireOfferIfNeeded(dup);
      return { status: 200, trip: publicTrip(t), idempotent: true,
        offer: { offered: t.status === 'offered' } };
    }
  }
  // Coupon (suggestion 12): validated against the gross fare (shared =
  // one passenger's starting share; shipping defers min-fare to the
  // accepted quote). An invalid code fails the order honestly — never
  // silently dropped, never silently full-price.
  // Benefits (coupon / free trip) belong to the rider himself: an admin
  // creating a trip for someone else may only spend them as the OWNER,
  // never as a helper burning a rider's balance.
  const benefitActorOk = (auth && auth.role === 'rider' &&
      auth.subjectId === gate.riderId) || isOwner(auth) ||
    (auth && auth.via === 'permissive-pilot');
  let couponCheck = null;
  if (body.coupon_code !== undefined && body.coupon_code !== null &&
      body.coupon_code !== '') {
    if (!benefitActorOk) return { status: 403, error: 'coupon_requires_rider' };
    const basisFare = kind === 'shared' ? (priced.total ?? null) : fare;
    couponCheck = validateCoupon({ code: body.coupon_code,
      riderId: gate.riderId, kind, vehicleTypeKey: body.vehicle_type_key,
      regionId, fare: basisFare });
    if (couponCheck.error) return couponCheck;
  }
  // Rider free trips (Saleh): 3 free RIDE trips per 6-month period,
  // reserved at booking, consumed on completion, released on cancel /
  // no_driver. fare becomes honestly 0; original fare + discount are kept.
  // Default: apply when available; use_free_trip=false pays normally and
  // preserves it; use_free_trip=true with none left is refused honestly.
  let riderAcct = gate.riderId
    ? row('SELECT * FROM riders WHERE id=?', gate.riderId) : null;
  if (riderAcct && auth && auth.role === 'rider' &&
      auth.subjectId === gate.riderId) {
    riderAcct = bindOfferDevice('rider', riderAcct, req, body).account;
  } else if (riderAcct) {
    riderAcct = ensureRiderOffer(riderAcct);
  }
  if (useFreeTrip === true && !benefitActorOk) {
    return { status: 403, error: 'free_trip_requires_rider' };
  }
  let freePlan = benefitActorOk
    ? planFreeTrip(riderAcct, kind, fare, useFreeTrip)
    : { apply: false, view: riderAcct ? freeTripsView(riderAcct) : null };
  if (freePlan.error) {
    return { status: freePlan.error === 'free_trip_unavailable' ? 409 : 400,
      error: freePlan.error, reason: freePlan.reason || '',
      free_trips: freePlan.view };
  }
  // A coupon and a free trip never stack on one ride: both would burn a
  // benefit for the same trip and they share the discount_egp column.
  // Explicitly asking for both is refused honestly so the app can choose;
  // a coupon alone suppresses the automatic free trip (preserved for a
  // later ride, visible in the free_trips view returned below).
  if (couponCheck && freePlan.apply) {
    if (useFreeTrip === true) {
      return { status: 400, error: 'free_trip_and_coupon_conflict',
        message: 'الكوبون والرحلة المجانية ما بيجتمعوش في مشوار واحد. اختار واحد منهم.',
        free_trips: freePlan.view };
    }
    freePlan = { apply: false, view: freePlan.view };
  }
  const finalFare = freePlan.apply ? 0 : fare;
  const id = randomUUID();
  run(`INSERT INTO trips (id, kind, rider_id, region_id, vehicle_type_key, status, from_name, from_lat, from_lng,
      to_name, to_lat, to_lng, distance_km, fare, agreed_price, pricing_mode,
      total_fare, passenger_count, weight_kg, cargo_type, cargo_description, voice_request,
      scheduled_at, original_fare_egp, discount_egp, free_trip, free_trip_status,
      free_trip_period_started_at, payable_egp)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, kind, gate.riderId, regionId, body.vehicle_type_key, 'requested',
    fromName, Number(body.from_lat), Number(body.from_lng), toName,
    body.to_lat == null ? null : Number(body.to_lat),
    body.to_lng == null ? null : Number(body.to_lng),
    distanceKm, finalFare, priced.agreed_price ?? null, priced.pricing_mode || 'meter',
    kind === 'shared' ? (priced.total ?? null) : null,
    kind === 'shared' ? 1 : null,
    weightKg, cargoType, cargo, body.voice_request ? 1 : 0, scheduledAt,
    freePlan.apply ? fare : null, freePlan.apply ? fare : 0,
    freePlan.apply ? 1 : 0, freePlan.apply ? 'reserved' : '',
    freePlan.apply ? freePlan.period_started_at : null,
    freePlan.apply ? 0 : null);
  if (freePlan.apply) markFreeTripReserved(getTrip(id));
  if (couponCheck) reserveCouponForTrip(getTrip(id), couponCheck.coupon);
  // A pending scheduled-cancel penalty rides on this next trip's fare
  // (server-attached; released back to pending if it never completes).
  const penaltyAttachedEgp = attachPendingPenalties(getTrip(id));
  // Dispatch now — or, for a scheduled booking, offerNextDriver honestly
  // holds it until its time and the sweeper dispatches it then. The
  // coupon hold rides along either way (released if it ends no_driver).
  const { offered, trip } = dispatchTrip(getTrip(id));
  if (scheduledAt) {
    emitToAdmins({ type: 'trip.scheduled', trip: publicTrip(trip) });
  } else {
    emitToAdmins({ type: 'trip.created', trip: publicTrip(trip) });
  }
  const view = publicTrip(trip);
  return { status: 201, trip: view, offer: offered,
    coupon: view.coupon, discount_egp: view.discount_egp,
    payable_egp: view.payable_egp, penalty_egp: view.penalty_egp,
    amount_due_egp: view.amount_due_egp,
    peak_alerts: peakAlertsPayload({ regionId, kind,
      vehicleTypeKey: body.vehicle_type_key,
      qusRegionId: qusRegionId() }).active_alerts,
    ...(kind === 'shared' ? { total: view.total, per_passenger: view.per_passenger,
      passenger_count: view.passenger_count, fare_split: view.fare_split } : {}),
    ...(kind === 'shipping' ? { quote: view.quote, cargo: view.cargo } : {}),
    ...(kind === 'order' ? { order_pricing: view.order_pricing } : {}),
    ...(riderAcct ? { free_trips: freeTripsView(
        row('SELECT * FROM riders WHERE id=?', riderAcct.id)) } : {}),
    ...(scheduledAt ? { scheduled: true, scheduled_at: scheduledAt,
      dispatch_at: scheduledAt } : {}) };
}
route('POST', '/api/v1/trips', createTrip);
route('POST', '/api/v1/trips/scheduled', createTrip);
// My upcoming scheduled bookings (rider token; admin sees all upcoming).
route('GET', '/api/v1/trips/scheduled', (req, params, body, auth) => {
  let sql = `SELECT * FROM trips WHERE scheduled_at IS NOT NULL
    AND dispatched_at IS NULL AND status='requested'`, p = [];
  if (auth && auth.role === 'rider') { sql += ' AND rider_id=?'; p.push(auth.subjectId); }
  else if (!auth || auth.role !== 'admin') {
    if (auth && auth.via === 'permissive-pilot') { /* local pilot: all */ }
    else return { status: 403, error: 'rider_token_required' };
  }
  sql += ' ORDER BY scheduled_at LIMIT 100';
  return { trips: all(sql, ...p).map(publicTrip) };
});
// Move a still-scheduled booking to a new future time (rider only, and
// only before dispatch has started).
route('POST', '/api/v1/trips/:id/reschedule', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!tripParticipant(trip, auth) || (auth && auth.role === 'driver')) {
    return { status: 403, error: 'not_your_trip' };
  }
  if (!trip.scheduled_at || trip.dispatched_at || trip.status !== 'requested') {
    return { status: 409, error: 'trip_not_scheduled', trip: publicTrip(trip) };
  }
  const raw = body.scheduled_at ?? body.scheduled_for ?? body.pickup_at ?? body.dispatch_at;
  const when = new Date(raw);
  if (typeof raw !== 'string' || Number.isNaN(when.getTime())) {
    return { status: 400, error: 'scheduled_at_invalid' };
  }
  if (when.getTime() <= Date.now()) return { status: 400, error: 'scheduled_at_in_past' };
  if (when.getTime() > Date.now() + 30 * 86400000) {
    return { status: 400, error: 'scheduled_at_too_far', max_days_ahead: 30 };
  }
  run('UPDATE trips SET scheduled_at=?, updated_at=? WHERE id=?',
    when.toISOString(), nowIso(), trip.id);
  const t = getTrip(trip.id);
  broadcastTrip(t);
  return { trip: publicTrip(t), scheduled: true, scheduled_at: when.toISOString() };
});
route('GET', '/api/v1/trips/:id', (req, params, body, auth) => {
  const t = expireOfferIfNeeded(getTrip(params.id));
  if (!t) return { status: 404, error: 'trip_not_found' };
  if (auth && (auth.role === 'rider' || auth.role === 'driver') &&
      !tripParticipant(t, auth)) {
    return { status: 403, error: 'not_your_trip' };
  }
  const driver = t.driver_id ? publicDriver(row('SELECT * FROM drivers WHERE id=?', t.driver_id), { location: true }) : null;
  const offeredDriver = t.current_offer_driver_id ? publicDriver(row('SELECT * FROM drivers WHERE id=?', t.current_offer_driver_id), { location: true }) : null;
  return { trip: publicTrip(t), driver, offered_driver: offeredDriver,
    confirmations: all('SELECT * FROM trip_confirmations WHERE trip_id=? ORDER BY created_at', t.id) };
});
route('GET', '/api/v1/trips', (req, params, body, auth) => {
  const { rider_id, driver_id, status } = req.query;
  let sql = 'SELECT * FROM trips WHERE 1=1', p = [];
  // Rider/driver tokens only ever list their OWN trips (no enumeration);
  // admin and the permissive local pilot keep the filtered view.
  if (auth && auth.role === 'rider') {
    if ((rider_id && rider_id !== auth.subjectId) || driver_id) {
      return { status: 403, error: 'not_your_trips' };
    }
    sql += ' AND rider_id=?'; p.push(auth.subjectId);
  } else if (auth && auth.role === 'driver') {
    if ((driver_id && driver_id !== auth.subjectId) || rider_id) {
      return { status: 403, error: 'not_your_trips' };
    }
    sql += ' AND (driver_id=? OR current_offer_driver_id=?)';
    p.push(auth.subjectId, auth.subjectId);
  } else {
    if (rider_id) { sql += ' AND rider_id=?'; p.push(rider_id); }
    if (driver_id) { sql += ' AND driver_id=?'; p.push(driver_id); }
  }
  if (status === 'scheduled') {
    sql += " AND status='requested' AND scheduled_at IS NOT NULL AND dispatched_at IS NULL";
  } else if (status) { sql += ' AND status=?'; p.push(status); }
  sql += ' ORDER BY created_at DESC LIMIT 100';
  return { trips: all(sql, ...p).map(publicTrip) };
});
// Shipping owner-quote: the offered captain prices the cargo himself
// (type/weight/distance are on the trip); the customer accepts or rejects.
// Accepting is what makes the price final (fare = quote). Rejecting passes
// the request to the next captain, who quotes fresh. There is no meter
// fallback and no captain-accept without a customer-accepted quote.
function submitShippingQuote(trip, driverId, body, auth) {
  if (trip.kind !== 'shipping') {
    return { status: 400, error: 'quote_only_for_shipping', trip: publicTrip(trip) };
  }
  const maint = maintenanceGate('captain', auth);
  if (maint) return { ...maint, trip: publicTrip(trip) };
  const raw = body.quote_price ?? body.price_egp ?? body.amount_egp ?? body.price;
  const price = parseMoney(raw);
  if (!Number.isFinite(price) || price < 1 || price > 1000000) {
    return { status: 400, error: 'quote_price_invalid', trip: publicTrip(trip) };
  }
  if (trip.quote_status === 'pending_customer') {
    // The customer is deciding on THIS price; the captain cannot
    // bait-switch it under him. A destination move invalidates the
    // quote first (quote_status=''), and only then may he re-quote.
    return { status: 409, error: 'quote_already_submitted', trip: publicTrip(trip),
      quote: shippingQuoteView(trip) };
  }
  const ts = nowIso();
  // Bounded decision window (never held forever): at least the offer
  // timeout, at most 5 minutes for the customer to decide; on expiry
  // the request passes to the next captain like any stale offer.
  const quoteExpires = new Date(Date.now() +
    Math.min(5 * 60 * 1000, Math.max(offerTimeoutMs(), 60 * 1000))).toISOString();
  run(`UPDATE trips SET quote_price=?, quote_status='pending_customer',
      quote_driver_id=?, quote_submitted_at=?, quote_responded_at=NULL,
      offer_status='quote_pending_customer', offer_expires_at=?,
      fare=NULL, pricing_mode='owner_quote', updated_at=? WHERE id=?`,
    round2(price), driverId, ts, quoteExpires, ts, trip.id);
  const t = getTrip(trip.id);
  const view = publicTrip(t);
  emitToTrip(t.id, { type: 'trip.quote_submitted', trip: view, quote: view.quote });
  emitToAdmins({ type: 'trip.quote_submitted', trip: view, quote: view.quote });
  broadcastTrip(t);
  notifyTripEvent(t, 'الكابتن بعت سعر الشحن', `سعر الشحن المعروض: ${round2(price)} جنيه. اقبل أو ارفض من التطبيق.`);
  return { trip: view, quote: view.quote };
}
route('POST', '/api/v1/trips/:id/quote', (req, params, body, auth) => {
  const trip = expireOfferIfNeeded(getTrip(params.id));
  if (!trip) return { status: 404, error: 'trip_not_found' };
  const driverId = body.driver_id
    || (auth && auth.role === 'driver' ? auth.subjectId : null);
  if (!driverId || !authorizeDriverSelf(auth, driverId)) {
    return { status: 403, error: 'driver_token_required' };
  }
  if (trip.status !== 'offered' || trip.current_offer_driver_id !== driverId) {
    return { status: 409, error: 'no_pending_offer_for_driver', trip: publicTrip(trip) };
  }
  const driver = row('SELECT * FROM drivers WHERE id=?', driverId);
  if (!driver || driver.is_demo || driver.status !== 'approved' ||
      isRetiredVehicleType(driver.vehicle_type_key) ||
      isRetiredVehicleType(trip.vehicle_type_key)) {
    return { status: 409, error: 'driver_unavailable', trip: publicTrip(trip) };
  }
  if (driverBusyWithOtherTrip(driverId, trip.id)) {
    run("UPDATE trips SET offer_status='driver_busy', updated_at=? WHERE id=?", nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    return { status: 409, error: 'driver_busy', trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if (driverWorkMode(driver) !== WORK_MODE_BY_KIND[trip.kind]) {
    // Mode is locked while an offer is pending, so this is only a stale/
    // manual row: pass the request on instead of quoting out of mode.
    run("UPDATE trips SET offer_status='work_mode_mismatch', updated_at=? WHERE id=?", nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    return { status: 409, error: 'work_mode_mismatch', trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  return submitShippingQuote(trip, driverId, body, auth);
});
route('POST', '/api/v1/trips/:id/quote/respond', (req, params, body, auth) => {
  const trip = expireOfferIfNeeded(getTrip(params.id));
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (trip.kind !== 'shipping') {
    return { status: 400, error: 'quote_only_for_shipping', trip: publicTrip(trip) };
  }
  // Only the customer (or admin) decides on the quote — never the captain.
  if (auth && auth.role === 'driver') return { status: 403, error: 'not_your_trip' };
  if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  if (trip.status !== 'offered' || trip.quote_status !== 'pending_customer'
      || trip.quote_price == null || !trip.quote_driver_id) {
    return { status: 409, error: 'no_pending_quote', trip: publicTrip(trip),
      quote: shippingQuoteView(trip) };
  }
  const decision = body.decision === 'accepted' ? 'accept'
    : body.decision === 'rejected' ? 'reject' : body.decision;
  if (decision === 'accept') {
    if (driverBusyWithOtherTrip(trip.quote_driver_id, trip.id)) {
      run("UPDATE trips SET offer_status='driver_busy', updated_at=? WHERE id=?", nowIso(), trip.id);
      const next = offerNextDriver(getTrip(trip.id));
      return { status: 409, error: 'driver_busy', trip: publicTrip(getTrip(trip.id)), next_offer: next };
    }
    const ts = nowIso();
    run(`UPDATE trips SET status='accepted', offer_status='accepted',
        driver_id=?, fare=?, agreed_price=?, quote_status='accepted',
        quote_responded_at=?, accepted_at=?, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      trip.quote_driver_id, trip.quote_price, trip.quote_price, ts, ts, ts, trip.id);
    if (trip.coupon_code) refreshTripDiscount(trip.id);
    const t = getTrip(trip.id);
    const view = publicTrip(t);
    emitToTrip(t.id, { type: 'trip.quote_accepted', trip: view, quote: view.quote });
    emitToAdmins({ type: 'trip.quote_accepted', trip: view, quote: view.quote });
    broadcastTrip(t);
    notifyTripEvent(t, 'تم قبول سعر الشحن', `السعر النهائي: ${trip.quote_price} جنيه. الكابتن في الطريق إليك.`);
    return { trip: view, quote: view.quote };
  }
  if (decision === 'reject') {
    const rejectedQuote = shippingQuoteView(trip);
    run(`UPDATE trips SET offer_status='quote_rejected', quote_responded_at=?,
        updated_at=? WHERE id=?`, nowIso(), nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    if (!next.offered) {
      // Nobody left: keep the rejected quote visible on the ended trip.
      run(`UPDATE trips SET quote_status='rejected', updated_at=? WHERE id=?`,
        nowIso(), trip.id);
    }
    const t = getTrip(trip.id);
    const view = publicTrip(t);
    emitToTrip(t.id, { type: 'trip.quote_rejected', trip: view,
      quote: { ...rejectedQuote, status: 'rejected' } });
    emitToAdmins({ type: 'trip.quote_rejected', trip: view,
      quote: { ...rejectedQuote, status: 'rejected' } });
    broadcastTrip(t);
    return { trip: view, quote: { ...rejectedQuote, status: 'rejected' },
      next_offer: next };
  }
  return { status: 400, error: 'decision_must_be_accept_or_reject' };
});
route('POST', '/api/v1/trips/:id/offer/respond', (req, params, body, auth) => {
  const trip = expireOfferIfNeeded(getTrip(params.id));
  if (!trip) return { status: 404, error: 'trip_not_found' };
  // Only the offered driver himself (his registration token) may respond.
  if (!authorizeDriverSelf(auth, body.driver_id)) {
    return { status: 403, error: 'driver_token_required' };
  }
  if (trip.status !== 'offered' || trip.current_offer_driver_id !== body.driver_id) {
    return { status: 409, error: 'no_pending_offer_for_driver', trip: publicTrip(trip) };
  }
  const driver = row('SELECT * FROM drivers WHERE id=?', body.driver_id);
  if (isRetiredVehicleType(trip.vehicle_type_key) ||
      (driver && isRetiredVehicleType(driver.vehicle_type_key))) {
    const next = offerNextDriver(trip); // retired trip ends no_driver; else passes on
    return { status: 409, error: 'vehicle_type_retired',
      trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if (!driver || driver.is_demo || driver.status !== 'approved') {
    run("UPDATE trips SET offer_status='driver_unavailable', updated_at=? WHERE id=?", nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    const error = !driver ? 'driver_not_found'
      : driver.status === 'pending' ? (driver.held ? 'account_held' : 'account_pending')
      : driver.status === 'rejected' ? 'account_rejected' : 'driver_suspended';
    return { status: 409, error, reason: driver ? (driver.status_reason || driver.reject_reason || '') : '',
      trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if ((body.decision === 'accept' || body.decision === 'quote') &&
      complaintPairBlocked(body.driver_id, trip.rider_id)) {
    // Block-pair landed while this offer was pending: he can never accept
    // this rider; the offer passes to the next captain honestly.
    run("UPDATE trips SET offer_status='pair_blocked', updated_at=? WHERE id=?", nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    return { status: 409, error: 'pair_blocked',
      trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if ((body.decision === 'accept' || body.decision === 'quote') &&
      driverWorkMode(driver) !== WORK_MODE_BY_KIND[trip.kind]) {
    // Locked during a pending offer, so only a stale/manual row lands
    // here: never accept work outside the captain's mode; pass it on.
    run("UPDATE trips SET offer_status='work_mode_mismatch', updated_at=? WHERE id=?", nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    return { status: 409, error: 'work_mode_mismatch',
      trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if ((body.decision === 'accept' || body.decision === 'quote') &&
      subscriptionBlocksWork(driver)) {
    run("UPDATE trips SET offer_status='subscription_blocked', updated_at=? WHERE id=?",
      nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    const sub = subscriptionView(driver);
    return { status: 403, error: sub.enforcement.reason, subscription: sub,
      trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if ((body.decision === 'accept' || body.decision === 'quote') &&
      trip.kind !== 'shared' && driverBusyWithOtherTrip(body.driver_id, trip.id)) {
    run("UPDATE trips SET offer_status='driver_busy', updated_at=? WHERE id=?", nowIso(), trip.id);
    const next = offerNextDriver(getTrip(trip.id));
    return { status: 409, error: 'driver_busy', trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  if (body.decision === 'quote') {
    return submitShippingQuote(trip, body.driver_id, body, auth);
  }
  if (body.decision === 'accept') {
    const maint = maintenanceGate('captain', auth);
    if (maint) return { ...maint, trip: publicTrip(trip) };
    // Shipping has no captain-accept: he quotes, the customer decides.
    if (trip.kind === 'shipping') {
      return { status: 409,
        error: trip.quote_status === 'pending_customer'
          ? 'quote_pending_customer' : 'owner_quote_required',
        trip: publicTrip(trip), quote: shippingQuoteView(trip) };
    }
    run(`UPDATE trips SET status='accepted', offer_status='accepted', driver_id=?, accepted_at=?, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      body.driver_id, nowIso(), nowIso(), trip.id);
    const t = getTrip(trip.id);
    notifyTripEvent(t, 'السواق قبل طلبك', 'السواق في الطريق إليك.');
    broadcastTrip(t);
    // A shared seat joining this vehicle re-splits everyone's share.
    if (t.kind === 'shared') refreshSharedGroup(t.driver_id);
    const view = publicTrip(getTrip(trip.id));
    return { trip: view,
      ...(t.kind === 'shared' ? { total: view.total,
        per_passenger: view.per_passenger,
        passenger_count: view.passenger_count, fare_split: view.fare_split } : {}) };
  }
  if (body.decision === 'reject') {
    run('UPDATE trips SET offer_status=?, updated_at=? WHERE id=?', 'rejected', nowIso(), trip.id);
    const t = getTrip(trip.id);
    const next = offerNextDriver(t);
    return { trip: publicTrip(getTrip(trip.id)), next_offer: next };
  }
  return { status: 400, error: 'decision_must_be_accept_or_reject' };
});
route('POST', '/api/v1/trips/:id/retry-offer', (req, params, body, auth) => {
  const trip = expireOfferIfNeeded(getTrip(params.id));
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  if (trip.status === 'offered') return { status: 409, error: 'offer_pending', trip: publicTrip(trip) };
  if (!['requested', 'no_driver'].includes(trip.status)) {
    return { status: 409, error: 'trip_not_offerable', trip: publicTrip(trip) };
  }
  // A retry is a NEW search cycle: previously offered drivers may be offered
  // again (within one cycle they are always excluded).
  // A free trip released by no_driver re-reserves if still available;
  // otherwise the original fare is restored honestly before dispatch.
  if (trip.free_trip && trip.free_trip_status === 'released' && trip.rider_id &&
      !trip.coupon_code) {
    const riderAcct = ensureRiderOffer(row('SELECT * FROM riders WHERE id=?', trip.rider_id));
    const plan = planFreeTrip(riderAcct, trip.kind, trip.original_fare_egp, true); // rider already chose it
    if (plan.apply) {
      run(`UPDATE trips SET fare=0, discount_egp=?, payable_egp=0,
           free_trip_status='reserved',
           free_trip_period_started_at=?, updated_at=? WHERE id=?`,
        trip.original_fare_egp, plan.period_started_at, nowIso(), trip.id);
      markFreeTripReserved(getTrip(trip.id));
    } else {
      run(`UPDATE trips SET fare=COALESCE(original_fare_egp, fare), discount_egp=0,
           payable_egp=NULL, free_trip=0, free_trip_status='',
           free_trip_period_started_at=NULL,
           updated_at=? WHERE id=?`, nowIso(), trip.id);
    }
  }
  run("UPDATE trips SET offered_driver_ids='[]', offer_status='', updated_at=? WHERE id=?", nowIso(), trip.id);
  const afterFree = getTrip(trip.id);
  const couponRetry = afterFree.free_trip_status === 'reserved'
    ? null : reactivateCouponForTrip(afterFree);
  attachPendingPenalties(getTrip(trip.id)); // penalty rides the retry too
  const next = offerNextDriver(getTrip(trip.id));
  const retryRider = trip.rider_id
    ? row('SELECT * FROM riders WHERE id=?', trip.rider_id) : null;
  return { trip: publicTrip(getTrip(trip.id)), offer: next,
    ...(couponRetry ? { coupon_retry: couponRetry } : {}),
    ...(retryRider ? { free_trips: freeTripsView(retryRider) } : {}) };
});
const PROGRESS_ORDER = ['accepted', 'en_route', 'arrived', 'boarded', 'completed'];
// Arrival gate (Saleh): «وصلت/ركب/انتهت» only at the target — raw GPS
// distance at most 30 m, accuracy-aware effective distance
// (dist - min(accuracy, 10 m credit cap)) at most 25 m. A fix claiming
// worse than 50 m accuracy is honestly too weak to prove arrival.
// Enforced server-side whenever the captain supplies GPS with the
// transition (the app always does, snapshotted at tap time so an
// offline-queued step replays with the position where he tapped).
// No GPS supplied (legacy/admin) keeps the old behaviour; a target
// with no coordinates (voice destination not set yet) cannot be gated.
export const ARRIVAL_GATE = { maxRawM: 30, maxEffectiveM: 25,
  accuracyCreditCapM: 10, weakAccuracyM: 50 };
function arrivalGateCheck(trip, status, body) {
  if (!['arrived', 'boarded', 'completed'].includes(status)) return null;
  const hasGps = body && body.lat != null && body.lng != null;
  if (!hasGps) return null;
  if (!validCoords(body.lat, body.lng)) {
    return { status: 400, error: 'invalid_coordinates',
      message: 'إحداثيات موقعك مش مظبوطة — استنى تحديد الموقع وحاول تاني.' };
  }
  const target = status === 'completed'
    ? { lat: trip.to_lat, lng: trip.to_lng }
    : { lat: trip.from_lat, lng: trip.from_lng };
  if (target.lat == null || target.lng == null ||
      !validCoords(target.lat, target.lng)) return null;
  const distM = haversineKm(Number(body.lat), Number(body.lng),
    Number(target.lat), Number(target.lng)) * 1000;
  const accRaw = Number(body.accuracy);
  const acc = Number.isFinite(accRaw) && accRaw > 0 ? accRaw : 0;
  const effectiveM = Math.max(0,
    distM - Math.min(acc, ARRIVAL_GATE.accuracyCreditCapM));
  const view = { distance_m: Math.round(distM),
    effective_distance_m: Math.round(effectiveM),
    accuracy_m: acc ? Math.round(acc) : null,
    max_distance_m: ARRIVAL_GATE.maxRawM, trip: publicTrip(trip) };
  if (acc > ARRIVAL_GATE.weakAccuracyM) {
    return { status: 409, error: 'gps_too_weak', ...view,
      message: 'إشارة GPS ضعيفة دلوقتي — استنى لحظة لحد ما موقعك يتحدد بدقة وحاول تاني.' };
  }
  if (distM > ARRIVAL_GATE.maxRawM ||
      effectiveM > ARRIVAL_GATE.maxEffectiveM) {
    return { status: 409, error: 'too_far_from_target', ...view,
      message: `لسه ما وصلتش للمكان — باقي ${Math.round(distM)} متر. قرّب لحد ٣٠ متر ودوس تاني.` };
  }
  return null;
}
function progressResult(trip, idempotent) {
  const rider = trip.rider_id
    ? row('SELECT * FROM riders WHERE id=?', trip.rider_id) : null;
  return { trip: publicTrip(trip), idempotent: !!idempotent,
    ...(rider ? { free_trips: freeTripsView(rider) } : {}) };
}
// ---- captain/rider sync state machine (Saleh) ----
// Captain is the authority for arrived/boarded/ended declarations;
// the rider routinely confirms «ركبت» then «نزلت ودفعت». The trip
// cannot start (or unlock directions in the captain app) until the
// rider confirms boarded, and it completes exactly once only after
// the rider confirms completion. No confirmation = no fake start /
// no fake completion: the trip stays visibly awaiting, admins are
// alerted after the timeout, and either side may cancel (terminal
// on both apps instantly) or an admin may confirm as fallback.
function recordConfirmation(trip, kind, answer, auth) {
  const id = randomUUID();
  run(`INSERT INTO trip_confirmations
      (id, trip_id, kind, answer, answer_by_role, answer_by_id)
      VALUES (?,?,?,?,?,?)`, id, trip.id, kind, answer,
    auth?.role || '', auth?.subjectId || null);
  return row('SELECT * FROM trip_confirmations WHERE id=?', id);
}
function finalizeTripCompletion(trip, actorRole) {
  const ts = nowIso();
  const flipped = run(`UPDATE trips SET status='completed',
      sync_state='', sync_awaiting_since=NULL, sync_alerted_at=NULL,
      proximity_since=NULL, rider_completed_at=CASE WHEN ? IN ('rider','admin')
        THEN COALESCE(rider_completed_at, ?) ELSE rider_completed_at END,
      current_offer_driver_id=NULL, offer_expires_at=NULL,
      offer_status='completed', updated_at=?
    WHERE id=? AND status='boarded'`,
    actorRole || '', ts, ts, trip.id);
  if (!flipped.changes) {
    const fresh = getTrip(trip.id);
    return { trip: fresh, idempotent: fresh?.status === 'completed' };
  }
  syncCouponForTrip(getTrip(trip.id));
  if (trip.driver_id) {
    run('UPDATE drivers SET trips_count = trips_count + 1, updated_at=? WHERE id=?',
      ts, trip.driver_id);
  }
  settleFreeTrip(getTrip(trip.id), 'consumed');
  const fresh = getTrip(trip.id);
  notifyTripEvent(fresh, 'تمت الرحلة بنجاح', 'مشوارك: تمت الرحلة بنجاح');
  if (fresh.driver_id) {
    sendPush({ subjectRole: 'driver', subjectId: fresh.driver_id,
      tripId: fresh.id, title: 'تمت الرحلة',
      body: 'الراكب أكّد النزول والدفع — انت متاح لطلب جديد.' });
  }
  broadcastTrip(fresh);
  return { trip: fresh, idempotent: false };
}
function cancelTripTerminal(trip, cancelledBy, reason = '') {
  const ts = nowIso();
  const flipped = run(`UPDATE trips SET status='cancelled',
      cancelled_by=?, sync_state='', sync_awaiting_since=NULL,
      sync_alerted_at=NULL, proximity_since=NULL, current_offer_driver_id=NULL,
      offer_expires_at=NULL, offer_status='cancelled', updated_at=?
    WHERE id=? AND status NOT IN ('completed','cancelled','no_driver')`,
    cancelledBy, ts, trip.id);
  if (!flipped.changes) {
    const fresh = getTrip(trip.id);
    return { trip: fresh, idempotent: fresh?.status === 'cancelled' };
  }
  syncCouponForTrip(getTrip(trip.id));
  settleFreeTrip(getTrip(trip.id), 'released');
  releaseAttachedPenalties(trip.id);
  const fresh = getTrip(trip.id);
  const byAr = cancelledBy === 'driver' ? 'الكابتن لغى المشوار'
    : cancelledBy === 'admin' ? 'الإدارة لغت المشوار' : 'الراكب لغى المشوار';
  emitToTrip(fresh.id, { type: 'trip.cancelled', trip_id: fresh.id,
    cancelled_by: cancelledBy, reason, trip: publicTrip(fresh) });
  emitToAdmins({ type: 'trip.cancelled', trip_id: fresh.id,
    cancelled_by: cancelledBy, reason, trip: publicTrip(fresh) });
  if (fresh.rider_id) {
    sendPush({ subjectRole: 'rider', subjectId: fresh.rider_id,
      tripId: fresh.id, title: 'اتلغى المشوار', body: byAr + '.' });
  }
  if (fresh.driver_id) {
    sendPush({ subjectRole: 'driver', subjectId: fresh.driver_id,
      tripId: fresh.id, title: 'اتلغى المشوار',
      body: byAr + ' — انت متاح لطلب جديد.' });
  }
  broadcastTrip(fresh);
  if (fresh.kind === 'shared' && fresh.driver_id) {
    refreshSharedGroup(fresh.driver_id);
  }
  return { trip: getTrip(fresh.id), idempotent: false };
}
// Awaiting-confirmation timeout: admin-visible, never auto-transition.
function sweepAwaitingConfirmations() {
  const waiting = all(`SELECT * FROM trips WHERE status IN ('arrived','boarded')
    AND sync_state IN ('awaiting_rider_boarded','awaiting_rider_completion')
    AND sync_awaiting_since IS NOT NULL AND sync_alerted_at IS NULL`);
  for (const trip of waiting) {
    const kind = trip.sync_state === 'awaiting_rider_boarded'
      ? 'boarded' : 'completed';
    const deadline = new Date(trip.sync_awaiting_since).getTime() +
      syncTimeoutMs(kind);
    if (Date.now() <= deadline) continue;
    const flipped = run(`UPDATE trips SET sync_alerted_at=?, updated_at=?
      WHERE id=? AND sync_state=? AND sync_alerted_at IS NULL`,
      nowIso(), nowIso(), trip.id, trip.sync_state);
    if (!flipped.changes) continue;
    const fresh = getTrip(trip.id);
    emitToAdmins({ type: 'trip.confirmation_timeout', trip_id: trip.id,
      awaiting_confirmation: kind, trip: publicTrip(fresh) });
    sendPush({ subjectRole: 'admin', subjectId: 'admin', tripId: trip.id,
      title: 'تأكيد راكب متأخر',
      body: kind === 'boarded'
        ? 'الراكب لسه ما أكّدش «ركبت» — المشوار واقف ومش هيبدأ من غير تأكيده.'
        : 'الراكب لسه ما أكّدش «نزلت ودفعت» — المشوار مش هيتقفل من غير تأكيده.' });
    broadcastTrip(fresh);
  }
}
const BOARDED_QUESTION_AR = 'لقد وصل عندك الكابتن، هل ركبت أم لا؟';
function proximityArrivedMs() {
  const raw = Number(process.env.BURAQ_PROXIMITY_ARRIVED_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15000;
}
function insideArrivalGate(lat, lng, accuracy, targetLat, targetLng) {
  if (!validCoords(lat, lng) || !validCoords(targetLat, targetLng)) return false;
  const acc = Number.isFinite(Number(accuracy)) && Number(accuracy) > 0
    ? Number(accuracy) : 0;
  if (acc > ARRIVAL_GATE.weakAccuracyM) return false;
  const distM = haversineKm(Number(lat), Number(lng),
    Number(targetLat), Number(targetLng)) * 1000;
  const effectiveM = Math.max(0,
    distM - Math.min(acc, ARRIVAL_GATE.accuracyCreditCapM));
  return distM <= ARRIVAL_GATE.maxRawM &&
    effectiveM <= ARRIVAL_GATE.maxEffectiveM;
}
// Ask the rider «هل ركبت؟» exactly once per arrival episode. Called
// only by the atomic flip that enters awaiting_rider_boarded, so a
// captain press + proximity timer can never double-ask.
function askRiderBoardedQuestion(trip, via) {
  const fresh = getTrip(trip.id);
  const question = fresh.kind === 'shipping'
    ? 'لقد وصل عندك الكابتن، هل تم تحميل الشحنة؟'
    : BOARDED_QUESTION_AR;
  emitToTrip(fresh.id, { type: 'trip.boarded_question',
    trip_id: fresh.id, arrived_via: via,
    question, trip: publicTrip(fresh) });
  emitToAdmins({ type: via === 'proximity'
      ? 'trip.arrived_proximity' : 'trip.boarded_question',
    trip_id: fresh.id, arrived_via: via,
    question, trip: publicTrip(fresh) });
  if (fresh.rider_id) {
    sendPush({ subjectRole: 'rider', subjectId: fresh.rider_id,
      tripId: fresh.id, title: 'لقد وصل عندك الكابتن',
      body: question });
  }
  broadcastTrip(fresh);
  return fresh;
}
function markArrived(trip, via) {
  const ts = nowIso();
  const sync = trip.rider_id && trip.kind !== 'order'
    ? 'awaiting_rider_boarded' : '';
  const flipped = run(`UPDATE trips SET status='arrived', sync_state=?,
      sync_awaiting_since=CASE WHEN ?='' THEN NULL ELSE ? END,
      sync_alerted_at=NULL, arrived_via=?,
      arrived_question_at=CASE WHEN ?='' THEN arrived_question_at ELSE ? END,
      proximity_since=NULL, updated_at=?
    WHERE id=? AND status IN ('accepted','en_route')`,
    sync, sync, ts, via, sync, ts, ts, trip.id);
  if (!flipped.changes) return { trip: getTrip(trip.id), idempotent: true };
  const fresh = sync
    ? askRiderBoardedQuestion(getTrip(trip.id), via)
    : getTrip(trip.id);
  if (!sync) broadcastTrip(fresh);
  return { trip: fresh, idempotent: false };
}
// Captain physically at pickup (<=30 m gate) for 15 s without pressing
// «وصلت»: the server asks the rider the same question automatically,
// marked arrived-by-proximity and visible to admin. Leaving the radius
// (or weak GPS) resets the timer; nothing is faked from stale fixes.
function noteCaptainProximity(driverId, lat, lng, accuracy) {
  const trips = all(`SELECT * FROM trips WHERE driver_id=?
    AND status IN ('accepted','en_route')`, driverId);
  for (const trip of trips) {
    const inside = insideArrivalGate(lat, lng, accuracy,
      trip.from_lat, trip.from_lng);
    if (!inside) {
      if (trip.proximity_since) {
        run('UPDATE trips SET proximity_since=NULL WHERE id=?', trip.id);
      }
      continue;
    }
    if (!trip.proximity_since) {
      run('UPDATE trips SET proximity_since=? WHERE id=? AND proximity_since IS NULL',
        nowIso(), trip.id);
      continue;
    }
    if (Date.now() - new Date(trip.proximity_since).getTime() >=
        proximityArrivedMs()) {
      markArrived(trip, 'proximity');
    }
  }
}
function sweepProximityArrivals() {
  const trips = all(`SELECT * FROM trips
    WHERE status IN ('accepted','en_route')
      AND proximity_since IS NOT NULL`);
  for (const trip of trips) {
    if (Date.now() - new Date(trip.proximity_since).getTime() <
        proximityArrivedMs()) continue;
    const d = trip.driver_id
      ? row('SELECT * FROM drivers WHERE id=?', trip.driver_id) : null;
    const freshFix = d && d.lat != null && d.location_updated_at &&
      Date.now() - new Date(d.location_updated_at).getTime() <= 30000;
    if (freshFix && insideArrivalGate(d.lat, d.lng, d.location_accuracy,
        trip.from_lat, trip.from_lng)) {
      markArrived(trip, 'proximity');
    } else if (!freshFix) {
      run('UPDATE trips SET proximity_since=NULL WHERE id=?', trip.id);
    }
  }
}
route('POST', '/api/v1/trips/:id/progress', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!PROGRESS_ORDER.includes(body.status)) return { status: 400, error: 'bad_status' };
  const isAssignedDriver = auth && auth.role === 'driver' &&
    trip.driver_id && auth.subjectId === trip.driver_id;
  const isAdmin = isOwner(auth) || (auth && auth.role === 'admin');
  if (!isAssignedDriver && !isAdmin &&
      !(auth && auth.via === 'permissive-pilot' && trip.driver_id)) {
    return { status: 403, error: 'not_your_trip' };
  }
  if (!trip.driver_id) return { status: 409, error: 'trip_not_assigned', trip: publicTrip(trip) };
  if (trip.status === 'completed') {
    return body.status === 'completed'
      ? progressResult(trip, true)
      : { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  }
  if (trip.status === 'cancelled' || trip.status === 'no_driver') {
    return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  }
  const sync = trip.sync_state || '';
  // Captain «انتهت»: a declaration, not final completion. Settlement
  // waits for the rider's «نزلت ودفعت» (admin / no-rider trips are
  // the honest fallback and finalize directly).
  if (body.status === 'completed') {
    if (trip.status !== 'boarded') {
      return { status: 409, error: 'progress_skip', trip: publicTrip(trip),
        expected_status: PROGRESS_ORDER[PROGRESS_ORDER.indexOf(trip.status) + 1] || null };
    }
    if (sync === 'awaiting_rider_boarded' || sync === 'rider_boarded') {
      return { status: 409, error: 'awaiting_rider_boarded',
        message: 'المشوار لسه ما بدأش — مستنيين الراكب يأكد «ركبت» الأول.',
        trip: publicTrip(trip) };
    }
    if (sync === 'awaiting_rider_completion') {
      return progressResult(trip, true);
    }
    const gate = arrivalGateCheck(trip, 'completed', body);
    if (gate) return gate;
    if (isAdmin || !trip.rider_id) {
      const done = finalizeTripCompletion(trip, isAdmin ? 'admin' : 'driver');
      return progressResult(done.trip, done.idempotent);
    }
    const ts = nowIso();
    const flipped = run(`UPDATE trips SET
        sync_state='awaiting_rider_completion', sync_awaiting_since=?,
        sync_alerted_at=NULL, captain_ended_at=?, updated_at=?
      WHERE id=? AND status='boarded'
        AND sync_state IN ('in_progress','')`, ts, ts, ts, trip.id);
    if (!flipped.changes) return progressResult(getTrip(trip.id), true);
    const fresh = getTrip(trip.id);
    notifyTripEvent(fresh, 'الكابتن قال وصلنا',
      'نزلت ودفعت؟ أكّد من التطبيق عشان المشوار يتقفل.');
    broadcastTrip(fresh);
    return progressResult(fresh, false);
  }
  if (trip.status === body.status) return progressResult(trip, true);
  const curIdx = PROGRESS_ORDER.indexOf(trip.status);
  const nextIdx = PROGRESS_ORDER.indexOf(body.status);
  if (nextIdx < curIdx) return { status: 409, error: 'progress_backwards', trip: publicTrip(trip) };
  if (nextIdx > curIdx + 1) {
    return { status: 409, error: 'progress_skip', trip: publicTrip(trip),
      expected_status: PROGRESS_ORDER[curIdx + 1] || null };
  }
  const gate = arrivalGateCheck(trip, body.status, body);
  if (gate) return gate;
  const ts = nowIso();
  // Captain «وصلت»: rider is asked «هل ركبت أم لا؟» IMMEDIATELY, once.
  if (body.status === 'arrived') {
    const done = markArrived(trip, 'captain');
    return progressResult(done.trip, done.idempotent);
  }
  // Captain «ركب»: declaration only. The trip does NOT start, no
  // directions, no fare meter, until the rider pressed «ركبت» — in
  // either order. If the rider already pressed, this starts it; if
  // the question is already out, no duplicate question is sent.
  if (body.status === 'boarded') {
    const riderPressed = sync === 'rider_boarded';
    const questionOut = sync === 'awaiting_rider_boarded';
    const startsNow = isAdmin || !trip.rider_id ||
      trip.kind === 'order' || riderPressed;
    const nextSync = startsNow ? 'in_progress' : 'awaiting_rider_boarded';
    const flipped = run(`UPDATE trips SET status='boarded', sync_state=?,
        sync_awaiting_since=CASE WHEN ?='awaiting_rider_boarded'
          THEN COALESCE(sync_awaiting_since, ?) ELSE NULL END,
        sync_alerted_at=CASE WHEN ?='awaiting_rider_boarded'
          THEN sync_alerted_at ELSE NULL END,
        arrived_question_at=CASE WHEN ?='awaiting_rider_boarded' AND ?=''
          THEN ? ELSE arrived_question_at END,
        trip_started_at=CASE WHEN ?='in_progress'
          THEN COALESCE(trip_started_at, ?) ELSE trip_started_at END,
        proximity_since=NULL, updated_at=?
      WHERE id=? AND status='arrived'`,
      nextSync, nextSync, ts, nextSync, nextSync, sync, ts,
      nextSync, ts, ts, trip.id);
    if (!flipped.changes) {
      const fresh = getTrip(trip.id);
      if (fresh && fresh.status === 'boarded') return progressResult(fresh, true);
      return { status: 409, error: 'trip_ended', trip: publicTrip(fresh) };
    }
    let fresh = getTrip(trip.id);
    if (nextSync === 'awaiting_rider_boarded' && !questionOut) {
      fresh = askRiderBoardedQuestion(fresh, fresh.arrived_via || 'captain');
    } else {
      if (startsNow) {
        notifyTripEvent(fresh, 'ركبت — المشوار بدأ',
          'مشوارك: ركبت — المشوار بدأ');
      }
      broadcastTrip(fresh);
    }
    return progressResult(fresh, false);
  }
  const flipped = run(`UPDATE trips SET status=?, updated_at=?
    WHERE id=? AND status=?`, body.status, ts, trip.id, trip.status);
  if (!flipped.changes) {
    const fresh = getTrip(trip.id);
    if (fresh && fresh.status === body.status) return progressResult(fresh, true);
    return { status: 409, error: 'trip_ended', trip: publicTrip(fresh) };
  }
  const fresh = getTrip(trip.id);
  if (body.status === 'en_route') {
    notifyTripEvent(fresh, 'السواق في الطريق إليك', 'مشوارك: السواق في الطريق إليك');
  }
  broadcastTrip(fresh);
  return progressResult(fresh, false);
});
route('POST', '/api/v1/trips/:id/cancel', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  // Cancel by either side instantly cancels on both (Saleh). An
  // offered captain rejecting is offer/respond, not this endpoint.
  if (auth && auth.role === 'driver' && auth.subjectId !== trip.driver_id) {
    return { status: 403, error: 'not_your_trip' };
  }
  if (trip.status === 'completed' || trip.status === 'no_driver') {
    return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  }
  const cancelledBy = auth && auth.role === 'admin' ? 'admin'
    : auth && auth.role === 'driver' ? 'driver' : 'rider';
  if (trip.status === 'cancelled') {
    const cancelRider0 = trip.rider_id
      ? row('SELECT * FROM riders WHERE id=?', trip.rider_id) : null;
    return { trip: publicTrip(trip), idempotent: true, penalty: null,
      penalty_egp: 0,
      pending_penalty_total_egp: cancelRider0
        ? pendingPenaltyTotal(cancelRider0.id) : 0,
      ...(cancelRider0 ? { free_trips: freeTripsView(cancelRider0) } : {}) };
  }
  const penaltyQuote = cancelledBy === 'rider'
    ? cancelPenaltyQuote(trip) : null;
  if (penaltyQuote && body?.confirm_penalty !== true) {
    return { status: 409, error: 'penalty_confirmation_required',
      penalty: penaltyQuote, penalty_egp: penaltyQuote.amount_egp,
      message: penaltyQuote.kind === 'immediate_cancel'
        ? `عدّت ١٠ دقائق على قبول الكابتن وانت مستنيه، فإلغاء المشوار دلوقتي عليه غرامة ${String(penaltyQuote.amount_egp).replace(/[0-9]/g,(d)=>'٠١٢٣٤٥٦٧٨٩'[Number(d)])} جنيه (٥٪ من الأجرة)، هتتضاف على مشوارك الجاي.`
        : `عدّت ساعة على حجزك، فإلغاء الحجز دلوقتي عليه غرامة ${String(penaltyQuote.amount_egp).replace(/[0-9]/g,(d)=>'٠١٢٣٤٥٦٧٨٩'[Number(d)])} جنيه (ربع الأجرة)، هتتضاف على مشوارك الجاي.`,
      trip: publicTrip(trip) };
  }
  const reason = cleanLongText(body?.reason, 500) || '';
  const { trip: fresh } = cancelTripTerminal(trip, cancelledBy, reason);
  const penalty = penaltyQuote
    ? createPenaltyForCancelledTrip(fresh, penaltyQuote) : null;
  if (penalty) {
    emitToAdmins({ type: 'penalty.created', penalty,
      trip: publicTrip(getTrip(trip.id)) });
  }
  const cancelRider = fresh.rider_id
    ? row('SELECT * FROM riders WHERE id=?', fresh.rider_id) : null;
  return { trip: publicTrip(getTrip(trip.id)), penalty,
    penalty_egp: penalty ? penalty.amount_egp : 0,
    pending_penalty_total_egp: cancelRider
      ? pendingPenaltyTotal(cancelRider.id) : 0,
    ...(cancelRider ? { free_trips: freeTripsView(cancelRider) } : {}) };
});
// Captain cancel: recorded, and the trip is cancelled terminally on
// BOTH apps instantly (Saleh sync rule — no silent re-dispatch, no
// boarded rider stranded in a zombie trip). A merely-offered captain
// uses offer/respond reject instead.
function captainCancelTrip(req, params, body, auth) {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  const driverId = auth && auth.role === 'driver' ? auth.subjectId
    : (body.driver_id || null);
  if (!driverId || !authorizeDriverSelf(auth, driverId)) {
    return { status: 403, error: 'driver_token_required' };
  }
  if (trip.driver_id !== driverId ||
      !['accepted', 'en_route', 'arrived', 'boarded'].includes(trip.status)) {
    return { status: 409, error: 'not_assigned_captain', trip: publicTrip(trip) };
  }
  const reason = cleanLongText(body.reason, 500);
  if (reason === null) return { status: 400, error: 'reason_invalid' };
  const cancelId = randomUUID();
  run(`INSERT INTO trip_captain_cancels (id, trip_id, driver_id, reason, from_status)
       VALUES (?,?,?,?,?)`, cancelId, trip.id, driverId, reason, trip.status);
  run(`UPDATE trips SET captain_cancel_count=COALESCE(captain_cancel_count,0)+1
       WHERE id=?`, trip.id);
  const { trip: fresh } = cancelTripTerminal(getTrip(trip.id), 'driver', reason);
  const cancel = row('SELECT * FROM trip_captain_cancels WHERE id=?', cancelId);
  return { trip: publicTrip(fresh), captain_cancel: cancel,
    cancelled_by: 'driver', reason };
}
route('POST', '/api/v1/trips/:id/captain-cancel', captainCancelTrip);
route('POST', '/api/v1/trips/:id/driver-cancel', captainCancelTrip);
route('POST', '/api/v1/trips/:id/set-destination', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  // Only the rider (or admin) moves a normal trip's destination; the
  // captain sets it only on a voice order, where he determines the place.
  if (auth && auth.role === 'driver' && !trip.voice_request) {
    return { status: 403, error: 'not_your_trip' };
  }
  if (['completed', 'cancelled', 'no_driver'].includes(trip.status)) {
    return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  }
  const toName = cleanText(body.to_name, 200);
  if (toName === null) return { status: 400, error: 'destination_invalid' };
  if ((body.to_lat == null) !== (body.to_lng == null) ||
      (body.to_lat != null && !validCoords(body.to_lat, body.to_lng))) {
    return { status: 400, error: 'invalid_coordinates' };
  }
  // Re-price from the new destination by kind:
  //  - ride: meter floor rises with distance; agreed above floor kept.
  //  - order: the fixed per-meter formula on the new distance.
  //  - shared: the vehicle TOTAL re-prices, then re-splits.
  //  - shipping: distance updates for the owner's quote; a pending quote
  //    was priced on the old distance so it is invalidated (captain
  //    re-quotes); an accepted quote stays the final price.
  let newDistance = trip.distance_km, newFare = trip.fare;
  let newTotal = trip.total_fare ?? null, newAgreed = trip.agreed_price ?? null;
  let invalidateQuote = false;
  if (body.to_lat != null) {
    newDistance = +haversineKm(trip.from_lat, trip.from_lng,
      Number(body.to_lat), Number(body.to_lng)).toFixed(2);
    if (trip.kind === 'order') {
      newFare = orderFareFor(newDistance);
      newAgreed = null;
    } else if (isRetiredVehicleType(trip.vehicle_type_key)) {
      // Legacy trip on a retired type: its stored fare/total is the price
      // of record — there is no active fare row to re-price from, and the
      // price is never wiped to null by a destination move.
      newFare = trip.fare; newTotal = trip.total_fare ?? null;
      newAgreed = trip.agreed_price ?? null;
    } else if (trip.kind === 'shared') {
      const repriced = sharedTotalFor(trip.region_id, trip.vehicle_type_key,
        newDistance, trip.agreed_price ?? undefined);
      newTotal = repriced.error
        ? sharedTotalFor(trip.region_id, trip.vehicle_type_key, newDistance).total
        : repriced.total;
      if (repriced.error) newAgreed = null;
      newFare = newTotal;
    } else if (trip.kind === 'shipping') {
      invalidateQuote = trip.quote_status === 'pending_customer';
      newFare = trip.quote_status === 'accepted' ? trip.fare : null;
    } else {
      const repriced = fareFor(trip.region_id, trip.vehicle_type_key,
        newDistance, trip.agreed_price ?? undefined);
      newFare = repriced.error
        ? fareFor(trip.region_id, trip.vehicle_type_key, newDistance).fare
        : repriced.fare;
    }
  }
  if (body.to_lat != null && newDistance > 2000) {
    return { status: 400, error: 'distance_invalid', trip: publicTrip(trip) };
  }
  // Fare-shrink fraud: once a captain is committed (accepted/boarded),
  // moving the destination to the pickup point must not collapse the
  // fare he accepted (160 -> flag-fall). The destination may move and
  // the fare may RISE, never fall below the accepted price. The same
  // floor protects a live cancel-penalty basis (shrink-then-cancel
  // would shrink the 25%/5% penalty). A voice captain setting the
  // destination may price an unpriced trip, but never inflate a price
  // that is already set.
  const committed = ['accepted', 'en_route', 'arrived', 'boarded']
    .includes(trip.status);
  if (body.to_lat != null && (committed || cancelPenaltyQuote(trip))) {
    if (auth && auth.role === 'driver') {
      if (trip.fare != null && newFare != null) {
        newFare = Math.min(newFare, trip.fare);
      }
      if (trip.total_fare != null && newTotal != null) {
        newTotal = Math.min(newTotal, trip.total_fare);
      }
    } else {
      if (trip.fare != null && newFare != null) {
        newFare = Math.max(newFare, trip.fare);
      }
      if (trip.total_fare != null && newTotal != null) {
        newTotal = Math.max(newTotal, trip.total_fare);
        if (trip.kind === 'shared') newFare = newTotal;
      }
    }
  }
  // A reserved free trip stays 0 EGP; the ORIGINAL fare/discount follow
  // the new destination price honestly.
  const freeReserved = trip.free_trip && trip.free_trip_status === 'reserved';
  const storedFare = freeReserved ? 0 : newFare;
  run(`UPDATE trips SET to_name=?, to_lat=?, to_lng=?, distance_km=?, fare=?,
       original_fare_egp=CASE WHEN ? THEN ? ELSE original_fare_egp END,
       discount_egp=CASE WHEN ? THEN ? ELSE discount_egp END,
       payable_egp=CASE WHEN ? THEN 0 ELSE payable_egp END,
       total_fare=?, agreed_price=?,
       quote_price=CASE WHEN ? THEN NULL ELSE quote_price END,
       quote_status=CASE WHEN ? THEN '' ELSE quote_status END,
       quote_driver_id=CASE WHEN ? THEN NULL ELSE quote_driver_id END,
       offer_status=CASE WHEN ? THEN 'pending' ELSE offer_status END,
       offer_expires_at=CASE WHEN ? THEN ? ELSE offer_expires_at END,
       updated_at=? WHERE id=?`,
    toName, body.to_lat == null ? null : Number(body.to_lat),
    body.to_lng == null ? null : Number(body.to_lng),
    newDistance, storedFare,
    freeReserved ? 1 : 0, newFare, freeReserved ? 1 : 0, newFare,
    freeReserved ? 1 : 0,
    newTotal, newAgreed,
    invalidateQuote ? 1 : 0, invalidateQuote ? 1 : 0,
    invalidateQuote ? 1 : 0, invalidateQuote ? 1 : 0,
    invalidateQuote ? 1 : 0,
    new Date(Date.now() + offerTimeoutMs()).toISOString(),
    nowIso(), trip.id);
  if (trip.coupon_code) refreshTripDiscount(trip.id);
  const t = getTrip(trip.id);
  broadcastTrip(t);
  if (t.kind === 'shared' && t.driver_id) refreshSharedGroup(t.driver_id);
  return { trip: publicTrip(getTrip(trip.id)) };
});
route('POST', '/api/v1/trips/:id/confirmations', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  if (auth && auth.role === 'driver' && auth.subjectId !== trip.driver_id) {
    return { status: 403, error: 'not_your_trip' };
  }
  if (!['loaded', 'delivered', 'boarded', 'completed'].includes(body.kind)) return { status: 400, error: 'bad_kind' };
  if (!['yes', 'no'].includes(body.answer)) return { status: 400, error: 'answer_must_be_yes_or_no' };
  const kind = body.kind === 'loaded' ? 'boarded'
    : body.kind === 'delivered' ? 'completed' : body.kind;
  const isAdmin = auth && auth.role === 'admin';
  const isRider = auth && auth.role === 'rider' &&
    trip.rider_id && auth.subjectId === trip.rider_id;
  // The captain declares; he can never confirm his own declaration.
  if (auth && auth.role === 'driver') {
    return { status: 409, error: 'rider_confirmation_required',
      message: 'التأكيد ده من الراكب، مش من الكابتن.',
      trip: publicTrip(trip) };
  }
  if (!isRider && !isAdmin &&
      !(auth && auth.via === 'permissive-pilot')) {
    return { status: 403, error: 'not_your_trip' };
  }
  if (['cancelled', 'no_driver'].includes(trip.status)) {
    return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  }
  const sync = trip.sync_state || '';
  const ts = nowIso();
  const reply = (confirmation, fresh, idempotent, status = 201) => {
    const r = fresh.rider_id
      ? row('SELECT * FROM riders WHERE id=?', fresh.rider_id) : null;
    return { status, confirmation, trip: publicTrip(fresh),
      idempotent: !!idempotent,
      ...(r ? { free_trips: freeTripsView(r) } : {}) };
  };
  if (kind === 'boarded') {
    if (trip.status === 'completed' ||
        (trip.status === 'boarded' &&
          ['in_progress','awaiting_rider_completion'].includes(sync))) {
      if (body.answer === 'no') {
        return { status: 409, error: 'confirmation_conflict',
          trip: publicTrip(trip) };
      }
      const existing = row(`SELECT * FROM trip_confirmations
        WHERE trip_id=? AND kind IN ('boarded','loaded') AND answer='yes'
        ORDER BY created_at DESC`, trip.id);
      return reply(existing || recordConfirmation(trip, body.kind, 'yes', auth),
        trip, true, 200);
    }
    const questionOut = sync === 'awaiting_rider_boarded' &&
      ['arrived','boarded'].includes(trip.status);
    const riderPressed = sync === 'rider_boarded' && trip.status === 'arrived';
    if (!questionOut && !riderPressed) {
      return { status: 409, error: 'confirmation_too_early',
        message: 'الكابتن لسه ما وصلش عندك.',
        trip: publicTrip(trip) };
    }
    if (riderPressed && body.answer === 'yes') {
      const existing = row(`SELECT * FROM trip_confirmations
        WHERE trip_id=? AND kind IN ('boarded','loaded') AND answer='yes'
        ORDER BY created_at DESC`, trip.id);
      return reply(existing || recordConfirmation(trip, body.kind, 'yes', auth),
        trip, true, 200);
    }
    const confirmation = recordConfirmation(trip, body.kind, body.answer, auth);
    if (body.answer === 'yes' && trip.status === 'arrived') {
      // Rider pressed «ركبت — ابدأ المشوار» first: recorded, but the
      // trip still does not start until the captain declares boarded.
      const flipped = run(`UPDATE trips SET sync_state='rider_boarded',
          sync_awaiting_since=NULL, sync_alerted_at=NULL,
          rider_boarded_at=?, updated_at=?
        WHERE id=? AND status='arrived'
          AND sync_state='awaiting_rider_boarded'`, ts, ts, trip.id);
      const fresh = getTrip(trip.id);
      if (flipped.changes) {
        if (fresh.driver_id) sendPush({ subjectRole: 'driver',
          subjectId: fresh.driver_id, tripId: fresh.id,
          title: 'الراكب أكّد «ركبت»',
          body: 'دوس «ركب» عشان المشوار يبدأ والاتجاهات تتفتح.' });
        emitToTrip(fresh.id, { type: 'trip.confirmation',
          trip_id: fresh.id, confirmation });
        broadcastTrip(fresh);
      }
      return reply(confirmation, fresh, !flipped.changes,
        flipped.changes ? 201 : 200);
    }
    if (body.answer === 'yes') {
      const flipped = run(`UPDATE trips SET sync_state='in_progress',
          sync_awaiting_since=NULL, sync_alerted_at=NULL,
          rider_boarded_at=?,
          trip_started_at=COALESCE(trip_started_at, ?), updated_at=?
        WHERE id=? AND status='boarded'
          AND sync_state='awaiting_rider_boarded'`, ts, ts, ts, trip.id);
      const fresh = getTrip(trip.id);
      if (flipped.changes) {
        if (fresh.driver_id) sendPush({ subjectRole: 'driver',
          subjectId: fresh.driver_id, tripId: fresh.id,
          title: 'الراكب أكّد «ركبت»',
          body: 'المشوار بدأ — الاتجاهات اتفتحت.' });
        emitToTrip(fresh.id, { type: 'trip.confirmation',
          trip_id: fresh.id, confirmation });
        broadcastTrip(fresh);
      }
      return reply(confirmation, fresh, !flipped.changes,
        flipped.changes ? 201 : 200);
    }
    // Rider says not boarded yet: question episode closes honestly,
    // captain waits at pickup; a later «ركب» asks again as a new episode.
    const flipped = run(`UPDATE trips SET status='arrived', sync_state='',
        sync_awaiting_since=NULL, sync_alerted_at=NULL, updated_at=?
      WHERE id=? AND status IN ('arrived','boarded')
        AND sync_state IN ('awaiting_rider_boarded','rider_boarded')`,
      ts, trip.id);
    const fresh = getTrip(trip.id);
    if (flipped.changes) {
      if (fresh.driver_id) sendPush({ subjectRole: 'driver',
        subjectId: fresh.driver_id, tripId: fresh.id,
        title: 'الراكب لسه ما ركبش',
        body: 'الراكب قال إنه لسه ما ركبش — استناه عند مكان الركوب.' });
      emitToAdmins({ type: 'trip.confirmation_no', trip_id: fresh.id,
        kind, confirmation, trip: publicTrip(fresh) });
      emitToTrip(fresh.id, { type: 'trip.confirmation',
        trip_id: fresh.id, confirmation });
      broadcastTrip(fresh);
    }
    return reply(confirmation, fresh, !flipped.changes,
      flipped.changes ? 201 : 200);
  }
  // kind === 'completed': rider «نزلت ودفعت» finalizes exactly once.
  if (trip.status === 'completed') {
    if (body.answer === 'no') {
      return { status: 409, error: 'confirmation_conflict',
        trip: publicTrip(trip) };
    }
    const existing = row(`SELECT * FROM trip_confirmations
      WHERE trip_id=? AND kind IN ('completed','delivered') AND answer='yes'
      ORDER BY created_at DESC`, trip.id);
    return reply(existing || recordConfirmation(trip, body.kind, 'yes', auth),
      trip, true, 200);
  }
  if (!(trip.status === 'boarded' &&
        sync === 'awaiting_rider_completion')) {
    return { status: 409, error: 'confirmation_too_early',
      message: 'الكابتن لسه ما قالش إن المشوار انتهى.',
      trip: publicTrip(trip) };
  }
  const confirmation = recordConfirmation(trip, body.kind, body.answer, auth);
  if (body.answer === 'yes') {
    const done = finalizeTripCompletion(trip, isAdmin ? 'admin' : 'rider');
    emitToTrip(trip.id, { type: 'trip.confirmation',
      trip_id: trip.id, confirmation });
    return reply(confirmation, done.trip, done.idempotent,
      done.idempotent ? 200 : 201);
  }
  // Rider says not done: trip continues, admin sees the dispute.
  const flipped = run(`UPDATE trips SET sync_state='in_progress',
      sync_awaiting_since=NULL, sync_alerted_at=NULL,
      captain_ended_at=NULL, updated_at=?
    WHERE id=? AND status='boarded'
      AND sync_state='awaiting_rider_completion'`, ts, trip.id);
  const fresh = getTrip(trip.id);
  if (flipped.changes) {
    if (fresh.driver_id) sendPush({ subjectRole: 'driver',
      subjectId: fresh.driver_id, tripId: fresh.id,
      title: 'الراكب قال لسه ما نزلش',
      body: 'المشوار لسه شغال — كمّل لحد ما ينزل ويدفع.' });
    emitToAdmins({ type: 'trip.confirmation_no', trip_id: fresh.id,
      kind, confirmation, trip: publicTrip(fresh) });
    sendPush({ subjectRole: 'admin', subjectId: 'admin', tripId: fresh.id,
      title: 'الراكب قال لسه ما نزلش',
      body: 'الكابتن قال انتهينا والراكب قال لسه — المشوار رجع شغال.' });
    emitToTrip(fresh.id, { type: 'trip.confirmation',
      trip_id: fresh.id, confirmation });
    broadcastTrip(fresh);
  }
  return reply(confirmation, fresh, !flipped.changes,
    flipped.changes ? 201 : 200);
});
// Chat receipts (Saleh): delivered = the other side's app got it, read =
// opened it. Server-side truth: fetching messages (or subscribing to the
// trip room, or already sitting in it when a message lands) marks the
// other side's messages delivered; explicit receipt endpoints mark
// delivered/read. The sender can never receipt his own message.
function messageView(m) {
  if (!m) return null;
  return { ...m, photo_id: m.photo_id || null,
    status: m.read_at ? 'read' : m.delivered_at ? 'delivered' : 'sent',
    delivered: !!m.delivered_at, read: !!m.read_at };
}
// Trip-chat photo gate (HTTP + WS share it): a photo message MUST carry
// a real photo_id the sender uploaded as kind='chat' — metadata-only
// "photos" are refused honestly instead of pretending the other side
// received a picture. Returns { photoId, mediaMeta } or an error result.
function chatPhotoGate(kind, senderRole, senderId, photoIdRaw, mediaMeta) {
  if (kind !== 'photo') {
    if (photoIdRaw) return { status: 400, error: 'photo_id_only_for_photo' };
    return { photoId: null, mediaMeta };
  }
  let pid = typeof photoIdRaw === 'string' ? photoIdRaw : '';
  if (!pid && mediaMeta) {
    try {
      const parsed = JSON.parse(mediaMeta);
      if (parsed && typeof parsed.photo_id === 'string') pid = parsed.photo_id;
    } catch { /* not JSON: no photo id in there */ }
  }
  if (!pid) return { status: 400, error: 'photo_id_required' };
  const v = validateChatPhoto(senderRole, senderId, pid);
  if (v.error) return { status: v.status, error: v.error };
  // media_meta is rewritten from the stored truth (name/size/type),
  // never trusted from the client.
  return { photoId: pid, mediaMeta: JSON.stringify({
    photo_id: pid, name: v.photo.name, size: v.photo.size, type: v.photo.mime }) };
}
function markChatReceipts(trip, recipientRole, recipientId, { read = false, messageIds = null } = {}) {
  if (!trip || !recipientId) return [];
  let sql = `SELECT * FROM trip_messages WHERE trip_id=? AND sender_id<>?
    AND (delivered_at IS NULL ${read ? 'OR read_at IS NULL' : ''})`;
  const params = [trip.id, recipientId];
  if (messageIds && messageIds.length) {
    sql += ` AND id IN (${messageIds.map(() => '?').join(',')})`;
    params.push(...messageIds);
  }
  const pending = all(sql, ...params);
  if (!pending.length) return [];
  const ts = nowIso();
  for (const m of pending) {
    run(`UPDATE trip_messages SET delivered_at=COALESCE(delivered_at, ?),
         read_at=CASE WHEN ? THEN COALESCE(read_at, ?) ELSE read_at END,
         receipt_by_role=?, receipt_by_id=? WHERE id=?`,
      ts, read ? 1 : 0, ts, recipientRole, recipientId, m.id);
  }
  const updated = pending.map((m) => messageView(row('SELECT * FROM trip_messages WHERE id=?', m.id)));
  emitToTrip(trip.id, { type: 'chat.receipt', trip_id: trip.id,
    receipt: read ? 'read' : 'delivered', by_role: recipientRole,
    by_id: recipientId, messages: updated,
    message_ids: updated.map((m) => m.id) });
  return updated;
}
function counterpartInRoom(tripId, senderId) {
  const room = tripRooms.get(tripId);
  if (!room) return null;
  for (const ws of room) {
    if (ws.readyState === 1 && ws._subject && ws._subject !== senderId &&
        ['rider', 'driver', 'captain'].includes(ws._role)) {
      return { role: ws._role === 'captain' ? 'driver' : ws._role, id: ws._subject };
    }
  }
  return null;
}
route('GET', '/api/v1/trips/:id/messages', (req, params, body, auth) => {
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (auth && (auth.role === 'rider' || auth.role === 'driver') &&
      !tripParticipant(trip, auth)) {
    return { status: 403, error: 'not_your_trip' };
  }
  // Fetching = delivered for the other side's messages (not for admin).
  if (auth && ['rider', 'driver'].includes(auth.role)) {
    markChatReceipts(trip, auth.role, auth.subjectId);
  }
  return { messages: all('SELECT * FROM trip_messages WHERE trip_id=? ORDER BY created_at, rowid', params.id).map(messageView) };
});
// Explicit receipts: bulk { message_ids } (or all pending when omitted)
// and single-message forms. Read implies delivered.
function chatReceiptRoute(read) {
  return (req, params, body, auth) => {
    const trip = getTrip(params.id);
    if (!trip) return { status: 404, error: 'trip_not_found' };
    if (!auth || !['rider', 'driver'].includes(auth.role) ||
        !tripParticipant(trip, auth)) {
      return { status: 403, error: 'not_your_trip' };
    }
    let ids = null;
    if (params.messageId) ids = [params.messageId];
    else if (body.message_ids !== undefined) {
      if (!Array.isArray(body.message_ids) || body.message_ids.length > 200 ||
          !body.message_ids.every((x) => typeof x === 'string')) {
        return { status: 400, error: 'message_ids_invalid' };
      }
      ids = body.message_ids;
    } else if (body.message_id) ids = [body.message_id];
    if (ids) {
      for (const id of ids) {
        const m = row('SELECT * FROM trip_messages WHERE id=? AND trip_id=?', id, trip.id);
        if (!m) return { status: 404, error: 'message_not_found', message_id: id };
        if (m.sender_id === auth.subjectId) {
          return { status: 409, error: 'cannot_receipt_own_message', message_id: id };
        }
      }
    }
    const updated = markChatReceipts(trip, auth.role, auth.subjectId,
      { read, messageIds: ids });
    const messages = (ids
      ? ids.map((id) => messageView(row('SELECT * FROM trip_messages WHERE id=?', id)))
      : updated);
    return { receipt: read ? 'read' : 'delivered', messages,
      message: messages[0] || null, updated_count: updated.length };
  };
}
route('POST', '/api/v1/trips/:id/messages/delivered', chatReceiptRoute(false));
route('POST', '/api/v1/trips/:id/messages/read', chatReceiptRoute(true));
route('POST', '/api/v1/trips/:id/messages/:messageId/delivered', chatReceiptRoute(false));
route('POST', '/api/v1/trips/:id/messages/:messageId/read', chatReceiptRoute(true));
route('POST', '/api/v1/trips/:id/messages', (req, params, body, auth) => {
  const rl = rateLimited(chatLimiter, `${auth?.subjectId || 'anon'}:${req.ip || ''}`);
  if (rl) return rl;
  const trip = getTrip(params.id);
  if (!trip) return { status: 404, error: 'trip_not_found' };
  if (!['text', 'voice', 'photo'].includes(body.kind)) return { status: 400, error: 'bad_kind' };
  // Auth role wins over the body claim (no claiming 'admin' to bypass the
  // chat toggle); anonymous pilot requests fall back to the body role.
  const senderRole = ['rider', 'driver', 'admin'].includes(auth.role)
    ? auth.role : (body.sender_role || 'rider');
  const chatCfg = getAppConfig();
  if ((senderRole === 'rider' && !chatCfg.rider_sections.chat) ||
      (senderRole === 'driver' && !chatCfg.captain_sections.chat)) {
    return { status: 403, error: 'chat_disabled' };
  }
  if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  if (trip.status === 'cancelled') {
    return { status: 409, error: 'trip_ended', trip: publicTrip(trip) };
  }
  const msgBody = cleanLongText(body.body, 2000);
  const mediaMetaRaw = cleanText(body.media_meta, 2000);
  if (msgBody === null || mediaMetaRaw === null) return { status: 400, error: 'message_invalid' };
  const senderId = auth.via === 'permissive-pilot'
    ? (body.sender_id || auth.subjectId) : auth.subjectId;
  const gate = chatPhotoGate(body.kind, senderRole, senderId,
    body.photo_id, mediaMetaRaw);
  if (gate.error) return gate;
  if (!msgBody && !gate.mediaMeta) return { status: 400, error: 'message_empty' };
  const id = randomUUID();
  run('INSERT INTO trip_messages (id, trip_id, sender_role, sender_id, kind, body, media_meta, photo_id) VALUES (?,?,?,?,?,?,?,?)',
    id, trip.id, senderRole, senderId,
    body.kind, msgBody, gate.mediaMeta, gate.photoId);
  let m = row('SELECT * FROM trip_messages WHERE id=?', id);
  emitToTrip(trip.id, { type: 'chat.message', trip_id: trip.id, message: messageView(m) });
  const counterpart = counterpartInRoom(trip.id, m.sender_id);
  if (counterpart) {
    markChatReceipts(trip, counterpart.role, counterpart.id, { messageIds: [id] });
    m = row('SELECT * FROM trip_messages WHERE id=?', id);
  }
  return { status: 201, message: messageView(m) };
});

// Shared trips: demand/count model (vehicle departs when full; the
// vehicle total is split among the passengers as seats fill).
route('GET', '/api/v1/shared/vehicles', (req, params, body, auth) => {
  const regionId = req.query.region_id || qusRegionId();
  let distanceKm = null;
  if (req.query.distance_km !== undefined && req.query.distance_km !== '') {
    distanceKm = parseMoney(req.query.distance_km);
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 2000) {
      return { status: 400, error: 'distance_invalid' };
    }
  }
  // Only microbus captains actually in microbus_trips mode take seats.
  const vehicles = eligibleDrivers({ regionId, kind: 'shared',
      riderId: auth && auth.role === 'rider' ? auth.subjectId : null })
    .filter((v) => SHARED_KEYS.includes(v.vehicle_type_key));
  const out = vehicles.map((v) => {
    const booked = sharedLiveCount(v.id);
    const cap = sharedCapacity(v.vehicle_type_key);
    // With a distance, the vehicle total for that route and its current
    // split; without one, totals stay null (never invented). An existing
    // seat's total wins when the caller sent no distance.
    let total = distanceKm == null ? null
      : sharedTotalFor(regionId, v.vehicle_type_key, distanceKm).total;
    if (total == null && booked > 0) {
      const seat = row(`SELECT total_fare FROM trips WHERE kind='shared'
        AND driver_id=? AND total_fare IS NOT NULL
        AND status IN (${SHARED_ACTIVE.map(() => '?').join(',')})
        ORDER BY created_at LIMIT 1`, v.id, ...SHARED_ACTIVE);
      total = seat ? seat.total_fare : null;
    }
    const per = total == null || booked === 0 ? null : round2(total / booked);
    const split = { total: round2(total), total_egp: round2(total),
      per_passenger: per, per_passenger_egp: per,
      per_passenger_when_full: total == null ? null : round2(total / cap),
      passenger_count: booked, capacity: cap,
      seats_left: Math.max(0, cap - booked), split_among_passengers: true };
    return { driver: publicDriver(v), capacity: cap, requested: booked,
      passenger_count: booked, seats_left: split.seats_left,
      departs_when_full: true, total: split.total, total_egp: split.total,
      total_fare: split.total, per_passenger: per,
      per_passenger_egp: per,
      per_passenger_when_full: split.per_passenger_when_full,
      fare_split: split };
  });
  return { region_id: regionId, distance_km: distanceKm, vehicles: out };
});
route('POST', '/api/v1/shared/request', (req, params, body, auth) => {
  if (body.use_free_trip === true || body.apply_free_trip === true) {
    return { status: 400, error: 'free_trip_not_for_kind',
      note: 'Free trips apply to individual ride trips only, not shared microbus seats.' };
  }
  const maint = maintenanceGate('rider', auth);
  if (maint) return maint;
  const gate = riderOrderGate(body, auth);
  if (gate.error) return gate;
  if (!getAppConfig().rider_sections.shared && !(auth && auth.role === 'admin')) {
    return { status: 403, error: 'section_disabled', section: 'shared' };
  }
  // Seat flood cap (shared seats bypass the trips active cap): one rider
  // cannot hold unlimited live seats / park penalties on dead seats.
  if (gate.riderId && auth && auth.role === 'rider') {
    const seatMax = envLimit('SHARED_SEAT_MAX_PER_RIDER', 10);
    const seats = row(`SELECT COUNT(*) AS c FROM trips WHERE rider_id=?
      AND kind='shared'
      AND status IN ('requested','offered','accepted','en_route','arrived','boarded')`,
      gate.riderId).c;
    if (seats >= seatMax) {
      return { status: 429, error: 'too_many_shared_seats',
        shared_seats: seats, max_shared_seats: seatMax };
    }
  }
  if (body.region_id !== undefined && body.region_id !== null && body.region_id !== '' &&
      (typeof body.region_id !== 'string' ||
       !row('SELECT id FROM regions WHERE id=?', body.region_id))) {
    return { status: 400, error: 'region_not_found' };
  }
  const regionId = body.region_id || qusRegionId();
  const sharedType = body.vehicle_type_key === undefined ? 'microbus' : body.vehicle_type_key;
  const sharedVt = activeVehicleTypeRow(sharedType);
  if (!sharedVt || sharedVt.section !== 'shared') {
    return { status: 400, error: 'bad_vehicle_type' };
  }
  if (!validCoords(body.from_lat, body.from_lng)) {
    return { status: 400, error: 'invalid_coordinates' };
  }
  const sharedFromName = cleanText(body.from_name, 200);
  const sharedToName = cleanText(body.to_name, 200);
  if (sharedFromName === null || sharedToName === null) {
    return { status: 400, error: 'from_name_invalid' };
  }
  if ((body.to_lat == null) !== (body.to_lng == null) ||
      (body.to_lat != null && !validCoords(body.to_lat, body.to_lng))) {
    return { status: 400, error: 'invalid_coordinates' };
  }
  let sharedDriver = null;
  if (body.driver_id !== undefined && body.driver_id !== null && body.driver_id !== '') {
    sharedDriver = typeof body.driver_id === 'string'
      ? row('SELECT * FROM drivers WHERE id=? AND is_demo=0', body.driver_id) : null;
    const sharedEligible = sharedDriver && eligibleDrivers({
      vehicleTypeKey: sharedType, regionId: body.region_id || qusRegionId(),
      kind: 'shared', riderId: gate.riderId })
      .some((d) => d.id === sharedDriver.id);
    if (!sharedDriver || sharedDriver.status !== 'approved' ||
        sharedDriver.vehicle_type_key !== sharedType ||
        driverWorkMode(sharedDriver) !== 'microbus_trips' ||
        complaintPairBlocked(sharedDriver.id, gate.riderId) ||
        isBlockedPair(gate.riderId, sharedDriver.id) ||
        // Offline / stale-GPS / subscription-blocked captains take no
        // seats (subscription bypass via the shared path is closed).
        // Admin-created seat for support stays possible for the owner.
        (!sharedEligible && !isOwner(auth))) {
      // Blocked pair answers exactly like any unavailable captain —
      // neither side learns from this who blocked whom.
      return { status: 400, error: 'driver_not_available' };
    }
    // One seat per rider per vehicle; a full vehicle refuses honestly.
    if (gate.riderId) {
      const dupSeat = row(`SELECT * FROM trips WHERE kind='shared' AND rider_id=?
          AND driver_id=? AND status IN ('requested','offered','accepted')`,
        gate.riderId, sharedDriver.id);
      if (dupSeat) {
        const view = publicTrip(dupSeat);
        return { status: 200, trip: view, idempotent: true,
          total: view.total, per_passenger: view.per_passenger,
          passenger_count: view.passenger_count, fare_split: view.fare_split };
      }
    }
    if (sharedLiveCount(sharedDriver.id) >= sharedCapacity(sharedType)) {
      return { status: 409, error: 'vehicle_full' };
    }
  }
  // Distance from destination coords and/or the client's road distance
  // (client value can only raise the straight-line floor, as on trips).
  const straightKm = body.to_lat != null
    ? +haversineKm(body.from_lat, body.from_lng, body.to_lat, body.to_lng).toFixed(2) : null;
  let clientKm = null;
  if (body.distance_km != null) {
    clientKm = parseMoney(body.distance_km);
    if (!Number.isFinite(clientKm) || clientKm < 0 || clientKm > 2000) {
      return { status: 400, error: 'distance_invalid' };
    }
  }
  const sharedDistance = clientKm === null ? straightKm
    : straightKm === null ? clientKm : Math.max(clientKm, straightKm);
  // Shared seats may start without a destination (route fills later);
  // an agreed total is still floored at flag-fall by fareFor.
  // The vehicle TOTAL: meter total for the distance, or an agreed_price
  // understood as the total (validated as a total). Nobody is charged the
  // total alone — fare is total/passenger_count, refreshed on every join.
  const priced = sharedTotalFor(regionId, sharedType, sharedDistance, body.agreed_price);
  if (priced.error) {
    return { status: 400, error: priced.error, pricing_mode: priced.pricing_mode,
      conventional_min_egp: priced.conventional_min_egp ?? null,
      conventional_max_egp: priced.conventional_max_egp ?? null,
      meter_fare: priced.meter_fare ?? undefined };
  }
  let sharedCouponCheck = null;
  if (body.coupon_code !== undefined && body.coupon_code !== null &&
      body.coupon_code !== '') {
    if (!((auth && auth.role === 'rider' && auth.subjectId === gate.riderId) ||
        isOwner(auth) || (auth && auth.via === 'permissive-pilot'))) {
      return { status: 403, error: 'coupon_requires_rider' };
    }
    sharedCouponCheck = validateCoupon({ code: body.coupon_code,
      riderId: gate.riderId, kind: 'shared', vehicleTypeKey: sharedType,
      regionId, fare: priced.total ?? null });
    if (sharedCouponCheck.error) return sharedCouponCheck;
  }
  const id = randomUUID();
  run(`INSERT INTO trips (id, kind, rider_id, region_id, vehicle_type_key, status,
      from_name, from_lat, from_lng, to_name, to_lat, to_lng, distance_km,
      driver_id, fare, agreed_price, pricing_mode, total_fare, passenger_count)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, 'shared', gate.riderId, regionId,
    sharedType, 'requested', sharedFromName, Number(body.from_lat), Number(body.from_lng),
    sharedToName,
    body.to_lat == null ? null : Number(body.to_lat),
    body.to_lng == null ? null : Number(body.to_lng),
    sharedDistance,
    sharedDriver ? sharedDriver.id : null,
    priced.total, priced.agreed_price ?? null, priced.pricing_mode || 'meter',
    priced.total, 1);
  if (sharedCouponCheck) {
    reserveCouponForTrip(getTrip(id), sharedCouponCheck.coupon);
  }
  attachPendingPenalties(getTrip(id)); // penalty rides any next transaction
  // Joining the vehicle re-splits the total for everyone already seated
  // (and re-caps this seat's coupon discount to its new share).
  if (sharedDriver) refreshSharedGroup(sharedDriver.id);
  emitToAdmins({ type: 'trip.created', trip: publicTrip(getTrip(id)) });
  const view = publicTrip(getTrip(id));
  return { status: 201, trip: view, coupon: view.coupon,
    discount_egp: view.discount_egp, payable_egp: view.payable_egp,
    penalty_egp: view.penalty_egp, amount_due_egp: view.amount_due_egp,
    total: view.total,
    per_passenger: view.per_passenger, passenger_count: view.passenger_count,
    fare_split: view.fare_split };
});

// Places + favorites. Two kinds share the table:
//  - user places (owner_id = rider/driver id, is_public=0): private, unchanged.
//  - public landmarks (owner_id='admin', is_public=1): admin-curated named
//    places shown on every rider/captain map. Never seeded/invented here —
//    a landmark exists only when the admin adds it with real coordinates.
function publicPlace(pl) {
  if (!pl) return null;
  return { id: pl.id, name_ar: pl.name_ar, lat: pl.lat, lng: pl.lng,
    category: pl.category || '', region_id: pl.region_id ?? null,
    is_public: 1, created_at: pl.created_at };
}
function parseCoord(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
}
// Egypt-ish bounds (generous): a landmark outside Egypt is a data-entry error.
function validEgyptCoords(lat, lng) {
  return lat !== null && lng !== null && lat >= 21.5 && lat <= 32.0 && lng >= 24.0 && lng <= 37.0;
}
function validateLandmarkFields(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name_ar !== undefined) {
    const name = typeof body.name_ar === 'string' ? body.name_ar.trim() : '';
    if (!name || name.length > 120) return { error: 'name_ar_required' };
    out.name_ar = name;
  }
  if (!partial || body.lat !== undefined || body.lng !== undefined) {
    // Coordinates move as a pair: a partial move must still land in Egypt.
    if (body.lat === undefined || body.lng === undefined) {
      if (!partial) return { error: 'coords_required' };
      // partial with only one axis is rejected below via null check
    }
    const lat = parseCoord(body.lat), lng = parseCoord(body.lng);
    if (!validEgyptCoords(lat, lng)) return { error: 'coords_out_of_range' };
    out.lat = lat; out.lng = lng;
  }
  if (body.category !== undefined) {
    if (typeof body.category !== 'string' || body.category.trim().length > 60) return { error: 'category_invalid' };
    out.category = body.category.trim();
  }
  if (body.region_id !== undefined) {
    if (body.region_id === null || body.region_id === '') out.region_id = null;
    else if (typeof body.region_id !== 'string' || !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
      return { error: 'region_not_found' };
    } else out.region_id = body.region_id;
  }
  return { fields: out };
}

route('GET', '/api/v1/places', (req, params, body, auth) => {
  const { owner_id } = req.query;
  // Rider/driver tokens read only their own places; admin/permissive pilot
  // name the owner explicitly.
  if (auth && (auth.role === 'rider' || auth.role === 'driver')) {
    if (owner_id && owner_id !== auth.subjectId) {
      return { status: 403, error: 'not_your_places' };
    }
    return { places: all('SELECT * FROM places WHERE owner_id=? AND COALESCE(is_public,0)=0 ORDER BY created_at DESC', auth.subjectId) };
  }
  if (!owner_id) return { status: 400, error: 'owner_id_required' };
  return { places: all('SELECT * FROM places WHERE owner_id=? AND COALESCE(is_public,0)=0 ORDER BY created_at DESC', owner_id) };
});
route('POST', '/api/v1/places', (req, params, body, auth) => {
  const ownerId = auth && (auth.role === 'rider' || auth.role === 'driver')
    ? auth.subjectId : body.owner_id;
  const nameAr = cleanText(body.name_ar, 120);
  if (!ownerId || typeof ownerId !== 'string' || ownerId.length > 80 || !nameAr ||
      !validCoords(body.lat, body.lng)) {
    return { status: 400, error: 'owner_id_name_and_coords_required' };
  }
  const category = cleanText(body.category, 60);
  if (category === null) return { status: 400, error: 'category_invalid' };
  if (body.region_id && !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
    return { status: 400, error: 'region_not_found' };
  }
  const isFavorite = body.is_favorite === undefined ? 0 : boolField(body.is_favorite);
  if (isFavorite === null) return { status: 400, error: 'invalid_boolean' };
  const dup = row(`SELECT * FROM places WHERE owner_id=? AND COALESCE(is_public,0)=0
    AND name_ar=? AND lat=? AND lng=?`, ownerId, nameAr, Number(body.lat), Number(body.lng));
  if (dup) return { status: 200, place: dup, idempotent: true };
  const placeMax = envLimit('PLACES_MAX_PER_OWNER', 200);
  const placeCount = row(`SELECT COUNT(*) AS c FROM places
    WHERE owner_id=? AND COALESCE(is_public,0)=0`, ownerId).c;
  if (placeCount >= placeMax) {
    return { status: 429, error: 'too_many_places', places: placeCount,
      max_places: placeMax };
  }
  const id = randomUUID();
  // is_public is forced 0: only the admin landmark route can publish a place.
  run('INSERT INTO places (id, owner_id, name_ar, lat, lng, is_favorite, category, region_id, is_public) VALUES (?,?,?,?,?,?,?,?,0)',
    id, ownerId, nameAr, Number(body.lat), Number(body.lng), isFavorite,
    category, body.region_id || null);
  return { status: 201, place: row('SELECT * FROM places WHERE id=?', id) };
});
route('DELETE', '/api/v1/places/:id', (req, params, body, auth) => {
  // User route can never delete a public landmark; an authenticated user
  // can only delete their own place.
  const place = row('SELECT * FROM places WHERE id=? AND COALESCE(is_public,0)=0', params.id);
  if (!place) return { status: 404, error: 'place_not_found' };
  if (auth && (auth.role === 'rider' || auth.role === 'driver') &&
      auth.subjectId !== place.owner_id) {
    return { status: 403, error: 'not_your_place' };
  }
  run('DELETE FROM places WHERE id=?', place.id);
  return { deleted: true };
});
route('POST', '/api/v1/places/:id/favorite', (req, params, body, auth) => {
  const place = row('SELECT * FROM places WHERE id=? AND COALESCE(is_public,0)=0', params.id);
  if (!place) return { status: 404, error: 'place_not_found' };
  if (auth && (auth.role === 'rider' || auth.role === 'driver') &&
      auth.subjectId !== place.owner_id) {
    return { status: 403, error: 'not_your_place' };
  }
  const isFavorite = boolField(body.is_favorite);
  if (isFavorite === null) return { status: 400, error: 'invalid_boolean' };
  run('UPDATE places SET is_favorite=? WHERE id=?', isFavorite, place.id);
  return { place: row('SELECT * FROM places WHERE id=?', place.id) };
});

// Public landmarks layer (rider/captain/admin maps). Optional bbox filter:
// all four bounds together, numbers, min<max — anything else is a 400.
route('GET', '/api/v1/places/public', (req) => {
  const keys = ['min_lat', 'max_lat', 'min_lng', 'max_lng'];
  const present = keys.filter((k) => req.query[k] !== undefined);
  let sql = 'SELECT * FROM places WHERE is_public=1';
  const params = [];
  if (present.length) {
    if (present.length !== 4) return { status: 400, error: 'bbox_incomplete' };
    const [minLat, maxLat, minLng, maxLng] = keys.map((k) => parseCoord(req.query[k]));
    if ([minLat, maxLat, minLng, maxLng].some((v) => v === null) ||
        minLat >= maxLat || minLng >= maxLng ||
        Math.abs(minLat) > 90 || Math.abs(maxLat) > 90 || Math.abs(minLng) > 180 || Math.abs(maxLng) > 180) {
      return { status: 400, error: 'bbox_invalid' };
    }
    sql += ' AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?';
    params.push(minLat, maxLat, minLng, maxLng);
  }
  let limit = 500;
  if (req.query.limit !== undefined) {
    const n = Number(req.query.limit);
    if (!Number.isInteger(n) || n < 1) return { status: 400, error: 'limit_invalid' };
    limit = Math.min(n, 1000);
  }
  sql += ' ORDER BY name_ar LIMIT ?';
  params.push(limit);
  return { places: all(sql, ...params).map(publicPlace) };
});

// Admin landmark CRUD (admin token always required).
route('POST', '/api/v1/admin/places', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const v = validateLandmarkFields(body || {});
  if (v.error) return { status: 400, error: v.error };
  const f = v.fields;
  if (row(`SELECT id FROM places WHERE is_public=1 AND owner_id='admin'
      AND name_ar=? AND lat=? AND lng=?`, f.name_ar, f.lat, f.lng)) {
    return { status: 409, error: 'place_already_exists' };
  }
  const id = randomUUID();
  run(`INSERT INTO places (id, owner_id, name_ar, lat, lng, is_favorite, category, region_id, is_public)
       VALUES (?,?,?,?,?,0,?,?,1)`,
    id, 'admin', f.name_ar, f.lat, f.lng, f.category || '', f.region_id ?? null);
  const place = publicPlace(row('SELECT * FROM places WHERE id=?', id));
  emitToAdmins({ type: 'places.public_changed', place });
  return { status: 201, place };
});
route('PATCH', '/api/v1/admin/places/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row("SELECT * FROM places WHERE id=? AND is_public=1 AND owner_id='admin'", params.id);
  if (!existing) return { status: 404, error: 'place_not_found' };
  const v = validateLandmarkFields(body || {}, { partial: true });
  if (v.error) return { status: 400, error: v.error };
  const f = { name_ar: existing.name_ar, lat: existing.lat, lng: existing.lng,
    category: existing.category || '', region_id: existing.region_id ?? null, ...v.fields };
  run('UPDATE places SET name_ar=?, lat=?, lng=?, category=?, region_id=? WHERE id=?',
    f.name_ar, f.lat, f.lng, f.category, f.region_id, existing.id);
  const place = publicPlace(row('SELECT * FROM places WHERE id=?', existing.id));
  emitToAdmins({ type: 'places.public_changed', place });
  return { place };
});
route('DELETE', '/api/v1/admin/places/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  // Only a public admin landmark: a user place id here is a 404, never deleted.
  const existing = row("SELECT id FROM places WHERE id=? AND is_public=1 AND owner_id='admin'", params.id);
  if (!existing) return { status: 404, error: 'place_not_found' };
  run('DELETE FROM places WHERE id=?', existing.id);
  emitToAdmins({ type: 'places.public_changed', deleted_id: existing.id });
  return { deleted: true };
});

// ---------- Travel offices (مكاتب سفر) + ticket prices (مترو/قطارات) ----------
// Offices exist ONLY when the admin adds a real one (zero seeded, no invented
// numbers). Metro tiers were seeded once from the rider app's documented
// values; train prices start empty. Admin edits broadcast sync events so
// rider/captain/admin apps refresh in seconds.
function officeView(o) {
  if (!o) return null;
  let phones = [];
  try { phones = JSON.parse(o.phones || '[]'); } catch { phones = []; }
  return { id: o.id, name: o.name, city: o.city || '', region_id: o.region_id ?? null,
    phones, address: o.address || '', notes: o.notes || '',
    is_active: o.is_active ? 1 : 0, created_at: o.created_at, updated_at: o.updated_at };
}
function validateOfficeFields(body, existing = null) {
  const base = existing ? officeView(existing)
    : { name: '', city: '', region_id: null, phones: [], address: '', notes: '', is_active: 1 };
  const out = { ...base };
  if (body.name !== undefined || !existing) {
    const name = cleanText(body.name, 120);
    if (!name) return { error: 'name_required' };
    out.name = name;
  }
  if (body.city !== undefined) {
    const city = cleanText(body.city, 80);
    if (city === null) return { error: 'city_invalid' };
    out.city = city;
  }
  if (body.region_id !== undefined) {
    if (body.region_id === null || body.region_id === '') out.region_id = null;
    else if (typeof body.region_id !== 'string' || !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
      return { error: 'region_not_found' };
    } else out.region_id = body.region_id;
  }
  if (body.phones !== undefined || body.phone !== undefined) {
    const raw = body.phones !== undefined ? body.phones : [body.phone];
    if (!Array.isArray(raw)) return { error: 'phones_must_be_array' };
    if (raw.length > 10) return { error: 'too_many_phones' };
    const phones = [];
    for (const entry of raw) {
      if (entry === null || entry === undefined || String(entry).trim() === '') continue;
      const normalized = normalizeOfficePhone(entry);
      if (!normalized) return { error: 'invalid_phone', phone: String(entry) };
      if (!phones.includes(normalized)) phones.push(normalized);
    }
    out.phones = phones;
  }
  if (body.address !== undefined) {
    const address = cleanText(body.address, 300);
    if (address === null) return { error: 'address_invalid' };
    out.address = address;
  }
  if (body.notes !== undefined) {
    const notes = cleanLongText(body.notes, 500);
    if (notes === null) return { error: 'notes_invalid' };
    out.notes = notes;
  }
  if (body.is_active !== undefined) {
    const b = boolField(body.is_active);
    if (b === null) return { error: 'invalid_boolean', field: 'is_active' };
    out.is_active = b;
  }
  if (!out.phones.length && !out.address) return { error: 'phone_or_address_required' };
  // City is required: on create always, on edit whenever the field is sent
  // (a legacy empty-city row stays editable until the admin sets a city).
  if (!out.city && (!existing || body.city !== undefined)) {
    return { error: 'city_required' };
  }
  return { fields: out };
}
route('GET', '/api/v1/travel-offices', (req) => {
  let sql = 'SELECT * FROM travel_offices WHERE is_active=1';
  const params = [];
  if (req.query.city) {
    sql += " AND city LIKE ? ESCAPE '\\'";
    params.push('%' + String(req.query.city).replace(/[\\%_]/g, (c) => '\\' + c) + '%');
  }
  if (req.query.region_id) { sql += ' AND region_id=?'; params.push(req.query.region_id); }
  sql += ' ORDER BY city, name';
  return { travel_offices: all(sql, ...params).map(officeView) };
});
route('GET', '/api/v1/admin/travel-offices', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return { travel_offices: all('SELECT * FROM travel_offices ORDER BY city, name').map(officeView) };
});
route('GET', '/api/v1/admin/travel-offices/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const office = officeView(row('SELECT * FROM travel_offices WHERE id=?', params.id));
  if (!office) return { status: 404, error: 'travel_office_not_found' };
  return { travel_office: office, office };
});
function officeDuplicate(f, excludeId = null) {
  const rows = all('SELECT * FROM travel_offices WHERE name=? AND city=?', f.name, f.city);
  return rows.some((o) => o.id !== excludeId &&
    (o.address || '') === f.address &&
    JSON.stringify(JSON.parse(o.phones || '[]')) === JSON.stringify(f.phones));
}
route('POST', '/api/v1/admin/travel-offices', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const v = validateOfficeFields(body || {});
  if (v.error) return { status: 400, ...v };
  const f = v.fields;
  if (officeDuplicate(f)) return { status: 409, error: 'duplicate_office' };
  const id = randomUUID();
  const ts = nowIso();
  run(`INSERT INTO travel_offices (id, name, city, region_id, phones, address, notes, is_active, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, f.name, f.city, f.region_id, JSON.stringify(f.phones), f.address, f.notes, f.is_active, ts, ts);
  const office = officeView(row('SELECT * FROM travel_offices WHERE id=?', id));
  broadcastAll({ type: 'travel_offices_updated', office });
  return { status: 201, travel_office: office, office };
});
route('PATCH', '/api/v1/admin/travel-offices/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row('SELECT * FROM travel_offices WHERE id=?', params.id);
  if (!existing) return { status: 404, error: 'travel_office_not_found' };
  const v = validateOfficeFields(body || {}, existing);
  if (v.error) return { status: 400, ...v };
  const f = v.fields;
  if (officeDuplicate(f, existing.id)) return { status: 409, error: 'duplicate_office' };
  run(`UPDATE travel_offices SET name=?, city=?, region_id=?, phones=?, address=?, notes=?, is_active=?, updated_at=?
       WHERE id=?`,
    f.name, f.city, f.region_id, JSON.stringify(f.phones), f.address, f.notes, f.is_active, nowIso(), existing.id);
  const office = officeView(row('SELECT * FROM travel_offices WHERE id=?', existing.id));
  broadcastAll({ type: 'travel_offices_updated', office });
  return { travel_office: office, office };
});
route('DELETE', '/api/v1/admin/travel-offices/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row('SELECT id FROM travel_offices WHERE id=?', params.id);
  if (!existing) return { status: 404, error: 'travel_office_not_found' };
  run('DELETE FROM travel_offices WHERE id=?', existing.id);
  broadcastAll({ type: 'travel_offices_updated', deleted_id: existing.id });
  return { deleted: true, id: existing.id };
});

// Ticket prices: public read, admin manual edit is the update path (see
// src/ticket-price-source.js for the auto-update research verdict).

// ---------- Metro fare monitor (official source, admin approval) ----------
function settingGet(key) { return row('SELECT value FROM admin_settings WHERE key=?', key)?.value || null; }
function settingSet(key, value) {
  run(`INSERT INTO admin_settings (key, value, updated_at) VALUES (?,?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    key, value, nowIso());
}
function proposalView(p) {
  return { id: p.id, status: p.status, old_tiers: JSON.parse(p.old_tiers || '[]'),
    new_tiers: JSON.parse(p.new_tiers || '[]'), source_url: p.source_url,
    source_name: METRO_FARE_SOURCE_NAME, fetched_at: p.fetched_at,
    created_at: p.created_at, decided_at: p.decided_at };
}
function metroCheckStatus() {
  let last = null;
  try { last = JSON.parse(settingGet('metro_check_last') || 'null'); } catch { last = null; }
  const pending = row("SELECT COUNT(*) AS c FROM metro_price_proposals WHERE status='pending'").c;
  return { ...ticketPriceAutoUpdateStatus(), last_check: last, pending_proposals: pending };
}
let metroCheckRunning = false;
async function checkMetroPrices(trigger = 'daily') {
  if (metroCheckRunning) return { status: 'already_running', ...metroCheckStatus() };
  metroCheckRunning = true;
  const checkedAt = nowIso();
  try {
    const { tiers, source_url, fetched_at } = await fetchMetroFares({});
    const stored = all('SELECT stations_to, price_egp FROM metro_fares ORDER BY stations_to')
      .map((m) => ({ stations_to: m.stations_to, price_egp: m.price_egp }));
    const same = JSON.stringify(stored) === JSON.stringify(tiers);
    let proposal = null;
    if (!same) {
      const existing = row("SELECT * FROM metro_price_proposals WHERE status='pending' AND new_tiers=?",
        JSON.stringify(tiers));
      if (existing) proposal = proposalView(existing);
      else {
        const id = randomUUID();
        run(`INSERT INTO metro_price_proposals (id, status, old_tiers, new_tiers, source_url, fetched_at, created_at)
             VALUES (?,'pending',?,?,?,?,?)`,
          id, JSON.stringify(stored), JSON.stringify(tiers), source_url, fetched_at, checkedAt);
        proposal = proposalView(row('SELECT * FROM metro_price_proposals WHERE id=?', id));
        broadcastAll({ type: 'metro_price_proposal', proposal_id: id });
        console.log(`[metro-check] price change detected -> pending proposal ${id} (NOT published)`);
      }
    }
    const result = { status: same ? 'ok_no_change' : 'change_pending_approval', trigger,
      checked_at: checkedAt, fetched_at, source_url, tiers, proposal };
    settingSet('metro_check_last', JSON.stringify({ status: result.status, checked_at: checkedAt,
      source_url, error: null }));
    return result;
  } catch (e) {
    const error = String(e && e.message || e).slice(0, 200);
    console.log(`[metro-check] fetch/parse failed (${trigger}): ${error} — prices unchanged, retry next check`);
    settingSet('metro_check_last', JSON.stringify({ status: 'error', checked_at: checkedAt, error }));
    return { status: 'error', trigger, checked_at: checkedAt, error };
  } finally { metroCheckRunning = false; }
}
function ticketPricesUpdatedAt() {
  return row("SELECT value FROM admin_settings WHERE key='ticket_prices_updated_at'")?.value || null;
}
function touchTicketPrices() {
  let ts = nowIso();
  const prev = ticketPricesUpdatedAt();
  if (prev && ts <= prev) ts = new Date(new Date(prev).getTime() + 1).toISOString();
  run(`INSERT INTO admin_settings (key, value, updated_at) VALUES ('ticket_prices_updated_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, ts, ts);
  return ts;
}
function metroView(m) {
  return { id: m.id, label: m.label, stations_from: m.stations_from, stations_to: m.stations_to,
    price_egp: m.price_egp, sort: m.sort, source: m.source || 'إدارة بُراق',
    created_at: m.created_at, updated_at: m.updated_at };
}
function trainView(t) {
  return { id: t.id, route_from: t.route_from, route_to: t.route_to,
    train_class: t.train_class || '', price_egp: t.price_egp, notes: t.notes || '',
    source: t.source || 'إدارة بُراق', created_at: t.created_at, updated_at: t.updated_at };
}
function ticketPricesPayload() {
  return {
    metro: all('SELECT * FROM metro_fares ORDER BY sort, stations_from').map(metroView),
    trains: all('SELECT * FROM train_prices ORDER BY route_from, route_to, train_class').map(trainView),
    updated_at: ticketPricesUpdatedAt(),
    source: 'إدارة بُراق',
    auto_update: ticketPriceAutoUpdateStatus(),
  };
}
function broadcastTicketPrices() {
  const payload = ticketPricesPayload();
  broadcastAll({ type: 'ticket_prices_updated', updated_at: payload.updated_at });
  return payload;
}
route('GET', '/api/v1/ticket-prices', () => ticketPricesPayload());
route('GET', '/api/v1/admin/ticket-prices', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return ticketPricesPayload();
});
route('GET', '/api/v1/admin/ticket-prices/auto-update', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return { auto_update: ticketPriceAutoUpdateStatus(), metro_check: metroCheckStatus(),
    proposals: all('SELECT * FROM metro_price_proposals ORDER BY created_at DESC LIMIT 20').map(proposalView) };
});
route('POST', '/api/v1/admin/ticket-prices/auto-update/refresh', async (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return { metro_check: await checkMetroPrices('manual') };
});
route('POST', '/api/v1/admin/ticket-prices/metro-check', async (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return { metro_check: await checkMetroPrices('manual') };
});
route('GET', '/api/v1/admin/ticket-prices/metro-proposals', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  return { metro_check: metroCheckStatus(),
    proposals: all('SELECT * FROM metro_price_proposals ORDER BY created_at DESC LIMIT 20').map(proposalView) };
});
route('POST', '/api/v1/admin/ticket-prices/metro-proposals/:id/approve', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const p = row('SELECT * FROM metro_price_proposals WHERE id=?', params.id);
  if (!p) return { status: 404, error: 'proposal_not_found' };
  if (p.status !== 'pending') return { status: 409, error: 'proposal_already_decided', proposal: proposalView(p) };
  const tiers = JSON.parse(p.new_tiers);
  const ts = nowIso();
  run('BEGIN IMMEDIATE');
  try {
    run('DELETE FROM metro_fares');
    tiers.forEach((t, i) => {
      const from = i === 0 ? 1 : tiers[i - 1].stations_to + 1;
      const label = i === 0 ? `حتى ${t.stations_to} محطة` : `من ${from} إلى ${t.stations_to} محطة`;
      run(`INSERT INTO metro_fares (id, label, stations_from, stations_to, price_egp, sort, source, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        `metro-${from}-${t.stations_to}`, label, from, t.stations_to, t.price_egp, i + 1,
        METRO_FARE_SOURCE_NAME, ts, ts);
    });
    run("UPDATE metro_price_proposals SET status='approved', decided_at=?, decided_by='admin' WHERE id=?", ts, p.id);
    run('INSERT INTO admin_audit (id, who, action, payload, ts) VALUES (?,?,?,?,?)',
      randomUUID(), 'admin', 'metro_price_proposal_approved',
      JSON.stringify({ proposal_id: p.id, old: JSON.parse(p.old_tiers), new: tiers, source_url: p.source_url }), ts);
    run('COMMIT');
  } catch (e) { try { run('ROLLBACK'); } catch {} throw e; }
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { proposal: proposalView(row('SELECT * FROM metro_price_proposals WHERE id=?', p.id)), ...payload };
});
route('POST', '/api/v1/admin/ticket-prices/metro-proposals/:id/reject', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const p = row('SELECT * FROM metro_price_proposals WHERE id=?', params.id);
  if (!p) return { status: 404, error: 'proposal_not_found' };
  if (p.status !== 'pending') return { status: 409, error: 'proposal_already_decided', proposal: proposalView(p) };
  const ts = nowIso();
  run("UPDATE metro_price_proposals SET status='rejected', decided_at=?, decided_by='admin' WHERE id=?", ts, p.id);
  run('INSERT INTO admin_audit (id, who, action, payload, ts) VALUES (?,?,?,?,?)',
    randomUUID(), 'admin', 'metro_price_proposal_rejected',
    JSON.stringify({ proposal_id: p.id, new: JSON.parse(p.new_tiers), source_url: p.source_url }), ts);
  return { proposal: proposalView(row('SELECT * FROM metro_price_proposals WHERE id=?', p.id)) };
});
function validateMetroFields(body, existing = null) {
  const out = existing ? { ...metroView(existing) }
    : { label: '', stations_from: null, stations_to: null, price_egp: null, sort: 0 };
  if (body.label !== undefined || !existing) {
    const label = cleanText(body.label, 80);
    if (!label) return { error: 'label_required' };
    out.label = label;
  }
  for (const key of ['stations_from', 'stations_to']) {
    if (body[key] !== undefined || !existing) {
      const n = parseMoney(body[key]);
      if (!Number.isInteger(n) || n < 1 || n > 200) return { error: `${key}_invalid` };
      out[key] = n;
    }
  }
  if (out.stations_from > out.stations_to) return { error: 'stations_range_invalid' };
  if (body.price_egp !== undefined || !existing) {
    const price = parseMoney(body.price_egp);
    if (!Number.isFinite(price) || price <= 0 || price > 100000) return { error: 'price_egp_invalid' };
    out.price_egp = +price.toFixed(2);
  }
  if (body.sort !== undefined) {
    const sort = parseMoney(body.sort);
    if (!Number.isInteger(sort)) return { error: 'sort_invalid' };
    out.sort = sort;
  }
  return { fields: out };
}
function validateTrainFields(body, existing = null) {
  const out = existing ? { ...trainView(existing) }
    : { route_from: '', route_to: '', train_class: '', price_egp: null, notes: '' };
  for (const key of ['route_from', 'route_to']) {
    if (body[key] !== undefined || !existing) {
      const v = cleanText(body[key], 80);
      if (!v) return { error: `${key}_required` };
      out[key] = v;
    }
  }
  if (body.train_class !== undefined) {
    const v = cleanText(body.train_class, 80);
    if (v === null) return { error: 'train_class_invalid' };
    out.train_class = v;
  }
  if (body.notes !== undefined) {
    const v = cleanLongText(body.notes, 500);
    if (v === null) return { error: 'notes_invalid' };
    out.notes = v;
  }
  if (body.price_egp !== undefined || !existing) {
    const price = parseMoney(body.price_egp);
    if (!Number.isFinite(price) || price <= 0 || price > 100000) return { error: 'price_egp_invalid' };
    out.price_egp = +price.toFixed(2);
  }
  const normPlace = (v) => String(v).replace(/[\u0640\u064B-\u0652]/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  if (normPlace(out.route_from) === normPlace(out.route_to)) {
    return { error: 'route_from_to_same' };
  }
  return { fields: out };
}
// Metro tiers must never overlap: one station count = one price.
function metroTiersOverlap(tiers) {
  const sorted = [...tiers].sort((a, b) =>
    a.stations_from - b.stations_from || a.stations_to - b.stations_to);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].stations_from <= sorted[i - 1].stations_to) return true;
  }
  return false;
}
// Replace all metro tiers in one admin save.
route('PUT', '/api/v1/admin/ticket-prices/metro', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const list = body.metro || body.tiers;
  if (!Array.isArray(list) || !list.length || list.length > 50) return { status: 400, error: 'metro_tiers_required' };
  const validated = [];
  const seenIds = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { status: 400, error: 'metro_tier_invalid' };
    }
    const v = validateMetroFields(item);
    if (v.error) return { status: 400, error: v.error };
    const tierId = typeof item.id === 'string' && item.id ? item.id : randomUUID();
    if (tierId.length > 80) return { status: 400, error: 'metro_tier_id_invalid' };
    if (seenIds.has(tierId)) return { status: 400, error: 'duplicate_metro_tier_id' };
    seenIds.add(tierId);
    validated.push({ id: tierId, ...v.fields });
  }
  if (metroTiersOverlap(validated)) {
    return { status: 400, error: 'metro_tiers_overlap' };
  }
  const ts = nowIso();
  // Atomic replace: a bad list can never wipe the existing tiers.
  run('BEGIN IMMEDIATE');
  try {
    run('DELETE FROM metro_fares');
    validated.forEach((f, i) => {
      run(`INSERT INTO metro_fares (id, label, stations_from, stations_to, price_egp, sort, source, created_at, updated_at)
           VALUES (?,?,?,?,?,?, 'إدارة بُراق', ?, ?)`,
        f.id, f.label, f.stations_from, f.stations_to, f.price_egp,
        f.sort || i + 1, ts, ts);
    });
    run('COMMIT');
  } catch (e) {
    try { run('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  }
  touchTicketPrices();
  return broadcastTicketPrices();
});
route('POST', '/api/v1/admin/ticket-prices/metro', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const v = validateMetroFields(body || {});
  if (v.error) return { status: 400, error: v.error };
  const f = v.fields;
  if (metroTiersOverlap([f, ...all('SELECT stations_from, stations_to FROM metro_fares')])) {
    return { status: 400, error: 'metro_tiers_overlap' };
  }
  const id = randomUUID();
  const ts = nowIso();
  run(`INSERT INTO metro_fares (id, label, stations_from, stations_to, price_egp, sort, source, created_at, updated_at)
       VALUES (?,?,?,?,?,?, 'إدارة بُراق', ?, ?)`,
    id, f.label, f.stations_from, f.stations_to, f.price_egp, f.sort, ts, ts);
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { status: 201, metro_fare: metroView(row('SELECT * FROM metro_fares WHERE id=?', id)), ...payload };
});
route('PATCH', '/api/v1/admin/ticket-prices/metro/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row('SELECT * FROM metro_fares WHERE id=?', params.id);
  if (!existing) return { status: 404, error: 'metro_fare_not_found' };
  const v = validateMetroFields(body || {}, existing);
  if (v.error) return { status: 400, error: v.error };
  const f = v.fields;
  if ((body.stations_from !== undefined || body.stations_to !== undefined) &&
      metroTiersOverlap([f, ...all(
        'SELECT stations_from, stations_to FROM metro_fares WHERE id<>?', existing.id)])) {
    return { status: 400, error: 'metro_tiers_overlap' };
  }
  run(`UPDATE metro_fares SET label=?, stations_from=?, stations_to=?, price_egp=?, sort=?,
       source='إدارة بُراق', updated_at=? WHERE id=?`,
    f.label, f.stations_from, f.stations_to, f.price_egp, f.sort, nowIso(), existing.id);
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { metro_fare: metroView(row('SELECT * FROM metro_fares WHERE id=?', existing.id)), ...payload };
});
route('DELETE', '/api/v1/admin/ticket-prices/metro/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row('SELECT id FROM metro_fares WHERE id=?', params.id);
  if (!existing) return { status: 404, error: 'metro_fare_not_found' };
  run('DELETE FROM metro_fares WHERE id=?', existing.id);
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { deleted: true, id: existing.id, ...payload };
});
route('POST', '/api/v1/admin/ticket-prices/trains', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const v = validateTrainFields(body || {});
  if (v.error) return { status: 400, error: v.error };
  const f = v.fields;
  if (row(`SELECT id FROM train_prices WHERE route_from=? AND route_to=?
      AND train_class=? AND price_egp=?`, f.route_from, f.route_to, f.train_class, f.price_egp)) {
    return { status: 409, error: 'duplicate_train_price' };
  }
  const id = randomUUID();
  const ts = nowIso();
  run(`INSERT INTO train_prices (id, route_from, route_to, train_class, price_egp, notes, source, created_at, updated_at)
       VALUES (?,?,?,?,?,?, 'إدارة بُراق', ?, ?)`,
    id, f.route_from, f.route_to, f.train_class, f.price_egp, f.notes, ts, ts);
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { status: 201, train_price: trainView(row('SELECT * FROM train_prices WHERE id=?', id)), ...payload };
});
route('PATCH', '/api/v1/admin/ticket-prices/trains/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row('SELECT * FROM train_prices WHERE id=?', params.id);
  if (!existing) return { status: 404, error: 'train_price_not_found' };
  const v = validateTrainFields(body || {}, existing);
  if (v.error) return { status: 400, error: v.error };
  const f = v.fields;
  run(`UPDATE train_prices SET route_from=?, route_to=?, train_class=?, price_egp=?, notes=?,
       source='إدارة بُراق', updated_at=? WHERE id=?`,
    f.route_from, f.route_to, f.train_class, f.price_egp, f.notes, nowIso(), existing.id);
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { train_price: trainView(row('SELECT * FROM train_prices WHERE id=?', existing.id)), ...payload };
});
route('DELETE', '/api/v1/admin/ticket-prices/trains/:id', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const existing = row('SELECT id FROM train_prices WHERE id=?', params.id);
  if (!existing) return { status: 404, error: 'train_price_not_found' };
  run('DELETE FROM train_prices WHERE id=?', existing.id);
  touchTicketPrices();
  const payload = broadcastTicketPrices();
  return { deleted: true, id: existing.id, ...payload };
});

// Complaints (private — admin only to list) + feed (likes only, NO comments).
// Two senders, one inbox: a rider complaint (original flow) and a CAPTAIN
// complaint to the admin (captain token; identity name/phone come from his
// account, never from the body). Every complaint carries source_role
// ('rider'|'captain') + source_id/source_name/source_phone so the admin app
// can tell who sent it; captain rows also carry driver_id/captain_id.
// Feed: the admin publishes anything; an APPROVED captain publishes
// lost&found only (found_item = a passenger forgot it in his vehicle,
// lost_item = he lost something). Likes work exactly the same for rider
// and captain tokens (toggle, liker = the authenticated account).
const RIDER_COMPLAINT_TYPES = ['lost_item', 'driver_behavior', 'app_problem', 'other'];
const CAPTAIN_COMPLAINT_TYPES = ['lost_item', 'rider_behavior', 'app_problem', 'other'];
const FEED_KINDS = ['news', 'found_item', 'lost_item', 'announcement'];
const CAPTAIN_FEED_KINDS = ['found_item', 'lost_item'];
// Complaint shape. The ADMIN view carries everything (incl. the reported
// rider's phone snapshot + resolution reason). A captain-facing view NEVER
// carries the reported rider's phone (privacy: no rider numbers to
// captains, exactly like no captain numbers to riders) nor the admin's
// internal resolution reason/reviewer — he sees status + action taken.
function complaintView(c, { admin = false } = {}) {
  if (!c) return null;
  const sourceRole = c.source_role === 'captain' ? 'captain' : 'rider';
  const { target_rider_phone, resolution_reason, reviewed_by,
    admin_reply_by, admin_reply_by_name, ...rest } = c;
  const targetId = c.target_rider_id ?? null;
  const view = { ...rest, source_role: sourceRole,
    source_id: c.source_id ?? (sourceRole === 'captain' ? c.driver_id : c.rider_id) ?? null,
    source_name: c.source_name || '',
    source_phone: c.source_phone || c.rider_phone || '',
    phone: c.source_phone || c.rider_phone || '',
    captain_id: sourceRole === 'captain' ? (c.driver_id ?? c.source_id ?? null) : null,
    driver_id: c.driver_id ?? null, trip_id: c.trip_id ?? null,
    target_rider_id: targetId,
    reported_rider_id: targetId,
    target_rider_name: c.target_rider_name || '',
    status: c.status || 'received',
    status_ar: { received: 'انتظار', in_progress: 'قيد المعالجة',
      resolved: 'تم الحل', dismissed: 'اتقفلت' }[c.status] || 'انتظار',
    admin_reply: c.admin_reply || '',
    reply: c.admin_reply || '',
    admin_reply_at: c.admin_reply_at ?? null,
    resolution_action: c.resolution_action || '',
    reviewed_at: c.reviewed_at ?? null,
    target_rider: targetId ? { id: targetId, name: c.target_rider_name || '' } : null,
    captain: sourceRole === 'captain'
      ? { id: c.driver_id ?? c.source_id ?? null, name: c.source_name || '' } : null };
  if (admin) {
    view.target_rider_phone = target_rider_phone || '';
    view.resolution_reason = resolution_reason || '';
    view.reviewed_by = reviewed_by || '';
    view.admin_reply_by = admin_reply_by || '';
    view.admin_reply_by_name = admin_reply_by_name || '';
    if (view.target_rider) view.target_rider.phone = target_rider_phone || '';
    if (view.captain) view.captain.phone = c.source_phone || '';
  }
  return view;
}
function insertComplaint({ sourceRole, sourceId, sourceName, sourcePhone, riderId, driverId, tripId, targetRider, type, description }) {
  const confirmation = 'BRQ-' + String(Math.floor(100000 + Math.random() * 900000));
  const id = randomUUID();
  run(`INSERT INTO complaints (id, rider_id, rider_phone, source_role, source_id,
       source_name, source_phone, driver_id, trip_id,
       target_rider_id, target_rider_name, target_rider_phone,
       type, description, confirmation_number)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, riderId || null, sourcePhone, sourceRole, sourceId || null,
    sourceName || '', sourcePhone, driverId || null, tripId || null,
    targetRider?.id || null, targetRider?.name || '', targetRider?.phone || '',
    type, description, confirmation);
  const stored = row('SELECT * FROM complaints WHERE id=?', id);
  const complaint = complaintView(stored);
  sendPush({ subjectRole: 'admin', subjectId: 'admin',
    title: sourceRole === 'captain' ? 'شكوى جديدة من كابتن' : 'شكوى جديدة',
    body: `شكوى ${complaint.type} برقم ${confirmation}` });
  emitToAdmins({ type: 'complaint.created', source_role: sourceRole,
    complaint: complaintView(stored, { admin: true }) });
  return { status: 201, complaint, confirmation_number: confirmation,
    note: 'Complaint is private to the admin. It is NEVER published on the public feed.' };
}
// Captain complaint (captain token only). Any captain status may reach the
// admin this way — pending/rejected/suspended included, that is the point
// of the channel. A complaint ABOUT a rider carries the reported rider,
// derived server-side: from trip_id (a trip HE drove — its rider is the
// target) or from target_rider_id/rider_id ONLY when he actually drove
// that rider before (a body claim about a stranger is refused, never
// trusted). No target = a general complaint to the admin (app problem,
// lost item, his own account) — the admin queue actions then honestly
// refuse with complaint_has_no_target_rider. There is NO rider rating:
// stars/rating fields in the body are ignored, never stored.
function captainComplaint(req, params, body, auth) {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  const rl = rateLimited(complaintLimiter, `driver:${d.id}:${req.ip || ''}`);
  if (rl) return rl;
  const type = cleanText(body.type, 40);
  const description = cleanLongText(body.description, 2000);
  if (!CAPTAIN_COMPLAINT_TYPES.includes(type)) {
    return { status: 400, error: 'bad_type', types: CAPTAIN_COMPLAINT_TYPES };
  }
  if (!description) return { status: 400, error: 'description_required' };
  let tripId = null;
  let tripRiderId = null;
  if (body.trip_id !== undefined && body.trip_id !== null && body.trip_id !== '') {
    if (typeof body.trip_id !== 'string' || body.trip_id.length > 80) {
      return { status: 400, error: 'bad_trip_id' };
    }
    const trip = row('SELECT id, driver_id, rider_id FROM trips WHERE id=?', body.trip_id);
    if (!trip) return { status: 404, error: 'trip_not_found' };
    if (trip.driver_id !== d.id) return { status: 403, error: 'not_your_trip' };
    tripId = trip.id;
    tripRiderId = trip.rider_id || null;
  }
  const explicitTarget = body.target_rider_id ?? body.reported_rider_id ?? body.rider_id;
  let targetRider = null;
  if (explicitTarget !== undefined && explicitTarget !== null && explicitTarget !== '') {
    if (typeof explicitTarget !== 'string' || explicitTarget.length > 80) {
      return { status: 400, error: 'bad_target_rider_id' };
    }
    if (tripRiderId && explicitTarget !== tripRiderId) {
      return { status: 400, error: 'target_rider_mismatch', trip_rider_id: tripRiderId };
    }
    const rider = row('SELECT id, name, phone FROM riders WHERE id=?', explicitTarget);
    if (!rider) return { status: 404, error: 'rider_not_found' };
    if (!tripId) {
      // No trip named: he may only report a rider he actually drove; link
      // the most recent such trip so the admin sees the context.
      const shared = row(`SELECT id FROM trips WHERE driver_id=? AND rider_id=?
        ORDER BY created_at DESC LIMIT 1`, d.id, rider.id);
      if (!shared) return { status: 403, error: 'no_shared_trip_with_rider' };
      tripId = shared.id;
    }
    targetRider = rider;
  } else if (tripRiderId) {
    targetRider = row('SELECT id, name, phone FROM riders WHERE id=?', tripRiderId) || null;
  }
  // Retry-safe: the same open complaint (same captain + rider + trip +
  // type) returns the existing queue entry instead of flooding the queue.
  if (targetRider && tripId) {
    const dup = row(`SELECT * FROM complaints WHERE source_role='captain'
      AND driver_id=? AND target_rider_id=? AND trip_id=? AND type=?
      AND status='received' ORDER BY created_at DESC LIMIT 1`,
      d.id, targetRider.id, tripId, type);
    if (dup) {
      return { status: 200, complaint: complaintView(dup), duplicate: true,
        confirmation_number: dup.confirmation_number,
        note: 'نفس الشكوى دي موجودة أصلاً في طابور الإدارة.' };
    }
  }
  return insertComplaint({ sourceRole: 'captain', sourceId: d.id,
    sourceName: d.name || '', sourcePhone: d.phone || '',
    driverId: d.id, tripId, targetRider, type, description });
}
route('POST', '/api/v1/captain/complaints', captainComplaint);
route('GET', '/api/v1/captain/complaints', (req, params, body, auth) => {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  return { complaints: all(`SELECT * FROM complaints
    WHERE source_role='captain' AND driver_id=? ORDER BY created_at DESC LIMIT 100`, d.id)
    .map(complaintView) };
});
route('POST', '/api/v1/complaints', (req, params, body, auth) => {
  // A captain token on the shared endpoint is a captain complaint (same
  // handler as /captain/complaints) — never a rider complaint in disguise.
  if (auth && auth.role === 'driver') return captainComplaint(req, params, body, auth);
  const type = cleanText(body.type, 40);
  const description = cleanLongText(body.description, 2000);
  if (!RIDER_COMPLAINT_TYPES.includes(type)) {
    return { status: 400, error: 'bad_type' };
  }
  const phone = normalizeEgyptianPhone(body.rider_phone);
  if (!type || !description || !phone) {
    return { status: 400, error: 'type_description_and_phone_required' };
  }
  const rl = rateLimited(complaintLimiter,
    `${auth?.role || 'anon'}:${auth?.subjectId || ''}:${req.ip || ''}`);
  if (rl) return rl;
  // An admin filing AS a named rider is impersonation: owner only.
  if (auth && auth.role === 'admin' && body.rider_id && !isOwner(auth)) {
    return { status: 403, error: 'owner_only' };
  }
  const riderId = auth && auth.role === 'rider' ? auth.subjectId
    : (typeof body.rider_id === 'string' && body.rider_id.length <= 80 ? body.rider_id : null);
  const rider = riderId ? row('SELECT id, name, phone FROM riders WHERE id=?', riderId) : null;
  if (riderId && !rider) {
    return { status: 400, error: 'rider_not_found' };
  }
  // Source phone comes from the account, never a body claim: a rider
  // cannot file a complaint under someone else's number.
  const sourcePhone = auth && auth.role === 'rider' && rider
    ? (normalizeEgyptianPhone(rider.phone) || phone) : phone;
  if (auth && auth.role === 'rider' && rider && phone !== sourcePhone) {
    return { status: 400, error: 'phone_mismatch' };
  }
  return insertComplaint({ sourceRole: 'rider', sourceId: riderId,
    sourceName: rider ? rider.name || '' : '', sourcePhone,
    riderId, type, description });
});
route('GET', '/api/v1/complaints', (req, params, body, auth) => {
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const sourceRole = req.query.source_role;
  if (sourceRole !== undefined && !['rider', 'captain'].includes(sourceRole)) {
    return { status: 400, error: 'bad_source_role', source_roles: ['rider', 'captain'] };
  }
  const status = req.query.status;
  if (status !== undefined && !['received', 'in_progress', 'resolved', 'dismissed', 'all'].includes(status)) {
    return { status: 400, error: 'bad_status', statuses: ['received', 'in_progress', 'resolved', 'dismissed', 'all'] };
  }
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(500, Math.floor(limitRaw)) : 100;
  let sql = 'SELECT * FROM complaints WHERE 1=1';
  const p = [];
  if (sourceRole) { sql += ' AND source_role=?'; p.push(sourceRole); }
  if (status && status !== 'all') { sql += ' AND status=?'; p.push(status); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  p.push(limit);
  return { complaints: all(sql, ...p).map((c) => complaintView(c, { admin: true })) };
});
// ---------- admin bell feed + complaints control (Saleh) ----------
// Bell: owner + helpers read the SAME event feed; read state is per
// admin identity (owner bootstrap token and owner account are one
// person, normalised to 'owner'; each helper has his own badge).
function bellAdminId(auth) {
  return isOwner(auth) ? 'owner' : (auth?.subjectId || 'admin');
}
route('GET', '/api/v1/admin/events', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const me = bellAdminId(auth);
  return { events: listAdminEvents(me, {
      limit: req.query.limit, before: req.query.before || null,
      unreadOnly: req.query.unread === '1' || req.query.unread === 'true' }),
    unread: adminEventsUnread(me) };
});
route('GET', '/api/v1/admin/events/unread-count', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return { unread: adminEventsUnread(bellAdminId(auth)) };
});
route('POST', '/api/v1/admin/events/read-all', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const me = bellAdminId(auth);
  const marked = markAllAdminEventsRead(me);
  return { ok: true, marked, unread: adminEventsUnread(me) };
});
route('POST', '/api/v1/admin/events/:id/read', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const me = bellAdminId(auth);
  const event = markAdminEventRead(me, params.id);
  if (!event) return { status: 404, error: 'event_not_found' };
  return { event, unread: adminEventsUnread(me) };
});

// Complaints control: open detail, reply (delivered to the sender's own
// app + notification), set status انتظار/قيد المعالجة/تم الحل, delete.
// Permissions (stated choice): owner AND helpers may reply + set status;
// DELETE is owner-only, so a helper can never erase a complaint record.
// Every action is audited (admin_audit) and lands in the bell feed.
const COMPLAINT_STATUS_AR = { received: 'انتظار', in_progress: 'قيد المعالجة',
  resolved: 'تم الحل', dismissed: 'اتقفلت' };
function parseComplaintStatus(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (COMPLAINT_STATUS_AR[v]) return v;
  const byAr = { 'انتظار': 'received', 'جديدة': 'received',
    'قيد المعالجة': 'in_progress', 'تم الحل': 'resolved',
    'اتقفلت': 'dismissed' };
  return byAr[v] || null;
}
function notifyComplaintSender(c, title, bodyText, eventType) {
  // Sender = rider or captain account from HIS complaint row, never body.
  const role = c.source_role === 'captain' ? 'driver' : 'rider';
  const subjectId = c.source_id || (role === 'driver' ? c.driver_id : c.rider_id);
  let deliveredLive = 0;
  if (subjectId) {
    deliveredLive = emitToUserAccount(role, subjectId, {
      type: eventType, complaint: complaintView(c) });
    sendPush({ subjectRole: role, subjectId, title, body: bodyText });
  }
  return deliveredLive;
}
route('GET', '/api/v1/admin/complaints/:id', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const c = row('SELECT * FROM complaints WHERE id=?', params.id);
  if (!c) return { status: 404, error: 'complaint_not_found' };
  return { complaint: complaintView(c, { admin: true }),
    can_delete: isOwner(auth) };
});
route('POST', '/api/v1/admin/complaints/:id/reply', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const c = row('SELECT * FROM complaints WHERE id=?', params.id);
  if (!c) return { status: 404, error: 'complaint_not_found' };
  const reply = cleanLongText(body.reply ?? body.body ?? body.message, 2000);
  if (!reply) return { status: 400, error: 'reply_required' };
  let status = c.status || 'received';
  if (body.status !== undefined && body.status !== null && body.status !== '') {
    status = parseComplaintStatus(body.status);
    if (!status) return { status: 400, error: 'bad_status',
      statuses: Object.keys(COMPLAINT_STATUS_AR) };
  } else if (status === 'received') {
    status = 'in_progress'; // replied = being handled, unless admin says else
  }
  const who = auth.subjectId || 'admin';
  const whoName = adminDisplayName(auth) || 'الإدارة';
  run(`UPDATE complaints SET admin_reply=?, admin_reply_at=?,
         admin_reply_by=?, admin_reply_by_name=?, status=?,
         reviewed_by=?, reviewed_at=?, updated_at=? WHERE id=?`,
    reply, nowIso(), who, whoName, status, who, nowIso(), nowIso(), c.id);
  const fresh = row('SELECT * FROM complaints WHERE id=?', c.id);
  logAdminAudit(who, 'complaint.reply', { complaint_id: c.id,
    confirmation_number: c.confirmation_number, source_role: c.source_role,
    status, reply: reply.slice(0, 500) });
  const deliveredLive = notifyComplaintSender(fresh, 'رد إدارة بُراق على شكواك',
    reply.slice(0, 300), 'complaint.reply');
  emitToAdmins({ type: 'complaint.replied', complaint: complaintView(fresh, { admin: true }),
    actor_id: who, actor_name: whoName,
    status_ar: `الحالة: ${COMPLAINT_STATUS_AR[status]}` });
  return { complaint: complaintView(fresh, { admin: true }),
    delivered_live: deliveredLive, notified_sender: true };
});
route('POST', '/api/v1/admin/complaints/:id/status', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const c = row('SELECT * FROM complaints WHERE id=?', params.id);
  if (!c) return { status: 404, error: 'complaint_not_found' };
  const status = parseComplaintStatus(body.status);
  if (!status) return { status: 400, error: 'bad_status',
    statuses: Object.keys(COMPLAINT_STATUS_AR),
    statuses_ar: Object.values(COMPLAINT_STATUS_AR) };
  const who = auth.subjectId || 'admin';
  const whoName = adminDisplayName(auth) || 'الإدارة';
  run(`UPDATE complaints SET status=?, reviewed_by=?, reviewed_at=?,
         updated_at=? WHERE id=?`, status, who, nowIso(), nowIso(), c.id);
  const fresh = row('SELECT * FROM complaints WHERE id=?', c.id);
  logAdminAudit(who, 'complaint.status', { complaint_id: c.id,
    confirmation_number: c.confirmation_number, from: c.status, to: status });
  const deliveredLive = notifyComplaintSender(fresh, 'حالة شكواك اتحدثت',
    `شكواك برقم ${c.confirmation_number} بقت: ${COMPLAINT_STATUS_AR[status]}`,
    'complaint.status');
  emitToAdmins({ type: 'complaint.status', complaint: complaintView(fresh, { admin: true }),
    actor_id: who, actor_name: whoName,
    status_ar: `الحالة: ${COMPLAINT_STATUS_AR[status]}` });
  return { complaint: complaintView(fresh, { admin: true }),
    delivered_live: deliveredLive, notified_sender: true };
});
function deleteComplaintAdmin(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  if (!isOwner(auth)) return { status: 403, error: 'owner_only',
    note: 'حذف الشكوى للمالك فقط — المساعد يقدر يرد ويغيّر الحالة بس.' };
  const c = row('SELECT * FROM complaints WHERE id=?', params.id);
  if (!c) return { status: 404, error: 'complaint_not_found' };
  const who = auth.subjectId || 'admin';
  const whoName = adminDisplayName(auth) || 'الإدارة';
  run('DELETE FROM complaints WHERE id=?', c.id);
  logAdminAudit(who, 'complaint.delete', { complaint_id: c.id,
    confirmation_number: c.confirmation_number, source_role: c.source_role,
    source_name: c.source_name || '', description: String(c.description || '').slice(0, 500) });
  emitToAdmins({ type: 'complaint.deleted', complaint_id: c.id,
    complaint: { id: c.id, confirmation_number: c.confirmation_number },
    actor_id: who, actor_name: whoName });
  return { deleted: true, id: c.id, confirmation_number: c.confirmation_number };
}
route('DELETE', '/api/v1/admin/complaints/:id', deleteComplaintAdmin);
route('POST', '/api/v1/admin/complaints/:id/delete', deleteComplaintAdmin);
// Rider's own complaints (reply + status from the admin show here).
route('GET', '/api/v1/complaints/mine', (req, params, body, auth) => {
  const r = riderFromAuth(auth);
  if (!r) return { status: 403, error: 'rider_token_required' };
  return { complaints: all(`SELECT * FROM complaints
    WHERE source_role='rider' AND (source_id=? OR rider_id=?)
    ORDER BY created_at DESC LIMIT 100`, r.id, r.id).map(complaintView) };
});
// Public post shape: author_role/author_name are shown (a captain's
// lost&found post is trusted because it is his), but author_id and any
// phone stay out of the public feed — contact goes through the admin /
// in-app, never a captain number. The admin (and the author himself on
// his own list) sees author_id. liked_by_me follows the caller's token.
function feedPostView(post, auth, likedIds) {
  if (!post) return null;
  const { author_id, ...rest } = post;
  const view = { ...rest, author_role: post.author_role || 'admin',
    author_name: post.author_name || '',
    liked_by_me: likedIds ? likedIds.has(post.id) : false };
  const isAdmin = auth && auth.role === 'admin';
  const isAuthor = auth && auth.role === 'driver' && author_id && auth.subjectId === author_id;
  if (isAdmin || isAuthor) view.author_id = author_id ?? null;
  if (isAdmin) view.captain_id = post.author_role === 'captain' ? (author_id ?? null) : null;
  return view;
}
function likedPostIds(auth) {
  if (!auth || (auth.role !== 'rider' && auth.role !== 'driver')) return null;
  return new Set(all('SELECT post_id FROM feed_likes WHERE liker_id=?', auth.subjectId)
    .map((r) => r.post_id));
}
route('GET', '/api/v1/feed/posts', (req, params, body, auth) => {
  const liked = likedPostIds(auth);
  return { posts: all('SELECT * FROM feed_posts ORDER BY created_at DESC LIMIT 100')
    .map((post) => feedPostView(post, auth, liked)) };
});
function insertFeedPost({ authorRole, authorId, authorName, kind, title, postBody, photoMeta }) {
  if (row('SELECT id FROM feed_posts WHERE kind=? AND title=? AND body=?', kind, title, postBody)) {
    return { status: 409, error: 'duplicate_post' };
  }
  const id = randomUUID();
  run('INSERT INTO feed_posts (id, author_role, author_id, author_name, kind, title, body, photo_meta) VALUES (?,?,?,?,?,?,?,?)',
    id, authorRole, authorId || null, authorName || '', kind, title, postBody, photoMeta);
  const post = row('SELECT * FROM feed_posts WHERE id=?', id);
  emitToAdmins({ type: 'feed.post_created', author_role: authorRole,
    post: feedPostView(post, { role: 'admin', subjectId: 'admin' }, null) });
  return { status: 201, post };
}
// Captain lost&found publish (captain token, APPROVED captains only — a
// public post is a working captain's word; pending/rejected/suspended get
// the same honest account errors as vehicle-change). Kind is found_item
// (passenger forgot it) or lost_item; news/announcement stay admin-only.
function captainFeedPost(req, params, body, auth) {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  if (d.status === 'pending') return { status: 403, error: d.held ? 'account_held' : 'account_pending', reason: d.status_reason || '', driver: selfDriver(d) };
  if (d.status === 'rejected') return { status: 403, error: 'account_rejected', reason: d.reject_reason || '', driver: selfDriver(d) };
  if (d.status === 'suspended') return { status: 403, error: 'driver_suspended', reason: d.status_reason || '', driver: selfDriver(d) };
  const kind = body.kind || 'found_item';
  if (!CAPTAIN_FEED_KINDS.includes(kind)) {
    return { status: 400, error: 'bad_kind', kinds: CAPTAIN_FEED_KINDS };
  }
  const title = cleanText(body.title, 200);
  const postBody = cleanLongText(body.body, 5000);
  const photoMeta = cleanText(body.photo_meta, 500);
  if (!title || !postBody || photoMeta === null) {
    return { status: 400, error: 'title_and_body_required' };
  }
  const rl = rateLimited(captainFeedLimiter, `driver:${d.id}`);
  if (rl) return rl;
  const out = insertFeedPost({ authorRole: 'captain', authorId: d.id,
    authorName: d.name || '', kind, title, postBody, photoMeta });
  if (out.error) return out;
  return { status: 201, post: feedPostView(out.post, auth, null) };
}
route('POST', '/api/v1/captain/feed/posts', captainFeedPost);
route('GET', '/api/v1/captain/feed/posts', (req, params, body, auth) => {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  const liked = likedPostIds(auth);
  return { posts: all(`SELECT * FROM feed_posts
    WHERE author_role='captain' AND author_id=? ORDER BY created_at DESC LIMIT 100`, d.id)
    .map((post) => feedPostView(post, auth, liked)) };
});
route('POST', '/api/v1/feed/posts', (req, params, body, auth) => {
  // A captain token on the shared endpoint publishes lost&found under the
  // captain rules above; everybody else must be admin (unchanged).
  if (auth && auth.role === 'driver') return captainFeedPost(req, params, body, auth);
  if (!requireRole(auth, 'admin')) return { status: 403, error: 'admin_only' };
  const title = cleanText(body.title, 200);
  const postBody = cleanLongText(body.body, 5000);
  const photoMeta = cleanText(body.photo_meta, 500);
  const kind = body.kind || 'news';
  if (!title || !postBody || photoMeta === null) {
    return { status: 400, error: 'title_and_body_required' };
  }
  if (!FEED_KINDS.includes(kind)) {
    return { status: 400, error: 'bad_kind' };
  }
  const out = insertFeedPost({ authorRole: 'admin', authorId: null,
    authorName: '', kind, title, postBody, photoMeta });
  if (out.error) return out;
  return { status: 201, post: feedPostView(out.post, auth, null) };
});
route('POST', '/api/v1/feed/posts/:id/like', (req, params, body, auth) => {
  const post = row('SELECT * FROM feed_posts WHERE id=?', params.id);
  if (!post) return { status: 404, error: 'post_not_found' };
  // Same rules for rider and captain: the liker is the authenticated
  // account, never a body claim (one person cannot inflate/deflate likes
  // by inventing liker ids). The body fallback exists only for the
  // permissive-pilot mode without tokens, exactly as before.
  // Body liker_id is honoured ONLY in permissive-pilot mode: an admin
  // (helper included) naming a rider here could toggle OFF that rider's
  // like — impersonation, not moderation.
  const liker = auth && ['rider', 'driver', 'admin'].includes(auth.role)
    ? auth.subjectId
    : auth && auth.via === 'permissive-pilot' &&
        typeof body.liker_id === 'string' && body.liker_id.length <= 80
      ? body.liker_id : 'anonymous';
  const likerRole = auth && auth.role === 'driver' ? 'captain'
    : auth && auth.role === 'rider' ? 'rider'
    : auth && auth.role === 'admin' ? 'admin' : 'anonymous';
  const existing = row('SELECT * FROM feed_likes WHERE post_id=? AND liker_id=?', post.id, liker);
  if (existing) {
    run('DELETE FROM feed_likes WHERE post_id=? AND liker_id=?', post.id, liker);
    run('UPDATE feed_posts SET likes_count = MAX(0, likes_count - 1) WHERE id=?', post.id);
    return { liked: false, liked_by_me: false, liker_role: likerRole, post_id: post.id,
      likes_count: row('SELECT likes_count FROM feed_posts WHERE id=?', post.id).likes_count };
  }
  run('INSERT INTO feed_likes (post_id, liker_id) VALUES (?,?)', post.id, liker);
  run('UPDATE feed_posts SET likes_count = likes_count + 1 WHERE id=?', post.id);
  return { liked: true, liked_by_me: true, liker_role: likerRole, post_id: post.id,
    likes_count: row('SELECT likes_count FROM feed_posts WHERE id=?', post.id).likes_count };
});

// Push tokens + notifications log.
// Device-token registration requires the captain's/rider's OWN token: the
// subject always comes from the auth token, never from the request body,
// so nobody can register a device onto somebody else's account. A token
// belongs to one account at a time (re-registering moves it). Delivery is
// real only when FCM_* env is configured (src/fcm.js) — fcm_configured in
// the response says which world we are in, honestly.
function pushSubject(auth, body) {
  if (!auth || (auth.role !== 'driver' && auth.role !== 'rider')) return null;
  if (body.subject_id && body.subject_id !== auth.subjectId) return 'mismatch';
  if (body.subject_role && body.subject_role !== auth.role) return 'mismatch';
  return { role: auth.role, id: auth.subjectId };
}
route('POST', '/api/v1/push/tokens', (req, params, body, auth) => {
  if (!body.token) return { status: 400, error: 'token_required' };
  if (typeof body.token !== 'string' || body.token.length > 4096) {
    return { status: 400, error: 'token_invalid' };
  }
  if (body.platform !== undefined &&
      (typeof body.platform !== 'string' || body.platform.length > 50)) {
    return { status: 400, error: 'platform_invalid' };
  }
  const subject = pushSubject(auth, body);
  if (!subject) return { status: 403, error: 'push_token_auth_required' };
  if (subject === 'mismatch') return { status: 403, error: 'push_token_subject_mismatch' };
  run('DELETE FROM push_tokens WHERE token=?', String(body.token));
  run('INSERT INTO push_tokens (id, subject_role, subject_id, token, platform) VALUES (?,?,?,?,?)',
    randomUUID(), subject.role, subject.id, String(body.token), body.platform || '');
  // Per-account device cap: unlimited tokens = DB growth + FCM fan-out
  // amplification on every notification. Keep the newest few devices.
  const pushMax = envLimit('PUSH_TOKENS_MAX_PER_SUBJECT', 10);
  run(`DELETE FROM push_tokens WHERE subject_role=? AND subject_id=?
       AND id NOT IN (SELECT id FROM push_tokens
         WHERE subject_role=? AND subject_id=?
         ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
    subject.role, subject.id, subject.role, subject.id, pushMax);
  return { status: 201, stored: true, fcm_configured: fcmConfigured(),
    note: fcmConfigured()
      ? 'Device token stored; closed-app push will be sent via FCM.'
      : 'Device token stored. FCM is not configured on the server yet, so closed-app push is NOT sent.' };
});
route('DELETE', '/api/v1/push/tokens', (req, params, body, auth) => {
  const subject = pushSubject(auth, body);
  if (!subject) return { status: 403, error: 'push_token_auth_required' };
  if (subject === 'mismatch') return { status: 403, error: 'push_token_subject_mismatch' };
  if (body.token) {
    run('DELETE FROM push_tokens WHERE subject_role=? AND subject_id=? AND token=?',
      subject.role, subject.id, String(body.token));
  } else {
    run('DELETE FROM push_tokens WHERE subject_role=? AND subject_id=?', subject.role, subject.id);
  }
  return { deleted: true };
});
route('GET', '/api/v1/notifications', (req, params, body, auth) => {
  const { subject_id } = req.query;
  let sql = 'SELECT * FROM notifications_log WHERE 1=1', p = [];
  if (auth && (auth.role === 'rider' || auth.role === 'driver')) {
    if (subject_id && subject_id !== auth.subjectId) {
      return { status: 403, error: 'not_your_notifications' };
    }
    sql += ' AND subject_id=? AND subject_role=?';
    p.push(auth.subjectId, auth.role);
  } else if (subject_id) { sql += ' AND subject_id=?'; p.push(subject_id); }
  sql += ' ORDER BY created_at DESC LIMIT 50';
  return { notifications: all(sql, ...p) };
});

// Admin: remote config + regions + fares (admin token required)
function adminOnly(auth) { return requireRole(auth, 'admin'); }

// Admin: real drivers + riders (admin token only; phone is admin-only here,
// it still never reaches rider-facing payloads).
function adminListDrivers(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const drivers = all('SELECT * FROM drivers WHERE is_demo=0 ORDER BY created_at');
  return { drivers: drivers.map(adminDriver) };
}
route('GET', '/api/v1/admin/drivers', adminListDrivers);
route('GET', '/admin/drivers', adminListDrivers);

// ---------- SOS (Saleh): location to admin INSTANTLY ----------
// Rider or captain presses SOS: the alert is stored, pushed to every
// connected admin socket at once (type 'sos.alert'), and logged as an
// admin push. Location comes from the body, falling back to the
// captain's last GPS / the trip pickup — never invented. Repeat presses
// within 60s update the same active alert's location instead of spamming.
function sosView(a) { return a ? { ...a } : null; }
function createSos(req, params, body, auth) {
  if (!auth || !['rider', 'driver'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  const acct = auth.role === 'driver' ? driverFromAuth(auth) : riderFromAuth(auth);
  if (!acct) return { status: 403, error: 'login_required' };
  let trip = null;
  if (body.trip_id !== undefined && body.trip_id !== null && body.trip_id !== '') {
    trip = getTrip(body.trip_id);
    if (!trip) return { status: 404, error: 'trip_not_found' };
    if (!tripParticipant(trip, auth)) return { status: 403, error: 'not_your_trip' };
  }
  let lat = body.lat, lng = body.lng;
  if ((lat == null || lng == null) && auth.role === 'driver') { lat = acct.lat; lng = acct.lng; }
  if ((lat == null || lng == null) && trip) { lat = trip.from_lat; lng = trip.from_lng; }
  if (!validCoords(lat, lng)) return { status: 400, error: 'sos_location_required' };
  const message = cleanLongText(body.message, 500);
  if (message === null) return { status: 400, error: 'message_invalid' };
  const recent = row(`SELECT * FROM sos_alerts WHERE subject_role=? AND subject_id=?
    AND status='active' AND created_at >= datetime('now','-60 seconds')
    ORDER BY created_at DESC LIMIT 1`, auth.role, auth.subjectId);
  let alert;
  if (recent) {
    run('UPDATE sos_alerts SET lat=?, lng=?, trip_id=COALESCE(?,trip_id), message=?, updated_at=? WHERE id=?',
      Number(lat), Number(lng), trip ? trip.id : null,
      message || recent.message, nowIso(), recent.id);
    alert = row('SELECT * FROM sos_alerts WHERE id=?', recent.id);
  } else {
    const id = randomUUID();
    run(`INSERT INTO sos_alerts (id, subject_role, subject_id, subject_name,
         subject_phone, trip_id, lat, lng, message)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      id, auth.role, auth.subjectId, acct.name || '', acct.phone || '',
      trip ? trip.id : null, Number(lat), Number(lng), message);
    alert = row('SELECT * FROM sos_alerts WHERE id=?', id);
  }
  const view = sosView(alert);
  emitToAdmins({ type: 'sos.alert', sos: view });
  sendPush({ subjectRole: 'admin', subjectId: 'admin', tripId: alert.trip_id,
    title: 'نداء استغاثة SOS',
    body: `${alert.subject_role === 'driver' ? 'كابتن' : 'راكب'} ${alert.subject_name} طلب مساعدة عاجلة عند ${alert.lat},${alert.lng}` });
  return { status: recent ? 200 : 201, sos: view, alert: view,
    deduped: !!recent, admin_notified: true };
}
route('POST', '/api/v1/sos', createSos);
route('POST', '/sos', createSos);
route('GET', '/api/v1/sos/mine', (req, params, body, auth) => {
  if (!auth || !['rider', 'driver'].includes(auth.role)) {
    return { status: 403, error: 'login_required' };
  }
  return { sos_alerts: all(`SELECT id, subject_role, subject_id, trip_id, lat, lng,
      message, status, created_at, updated_at FROM sos_alerts
    WHERE subject_role=? AND subject_id=? ORDER BY created_at DESC LIMIT 20`,
    auth.role, auth.subjectId) };
});
route('GET', '/api/v1/admin/sos', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const status = req.query.status;
  let sql = 'SELECT * FROM sos_alerts WHERE 1=1', p = [];
  if (status) {
    if (!['active', 'acknowledged', 'resolved'].includes(status)) {
      return { status: 400, error: 'bad_status' };
    }
    sql += ' AND status=?'; p.push(status);
  }
  sql += ` ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END,
    created_at DESC LIMIT 100`;
  return { sos_alerts: all(sql, ...p).map(sosView) };
});
function adminSosAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const alert = row('SELECT * FROM sos_alerts WHERE id=?', params.id);
    if (!alert) return { status: 404, error: 'sos_not_found' };
    if (alert.status === 'resolved') {
      return { status: 409, error: 'sos_resolved', sos: sosView(alert) };
    }
    const who = auth.subjectId || 'admin';
    if (action === 'ack') {
      run(`UPDATE sos_alerts SET status='acknowledged', acknowledged_by=?,
           acknowledged_at=?, updated_at=? WHERE id=?`, who, nowIso(), nowIso(), alert.id);
    } else {
      run(`UPDATE sos_alerts SET status='resolved', resolved_by=?, resolved_at=?,
           updated_at=? WHERE id=?`, who, nowIso(), nowIso(), alert.id);
    }
    const updated = row('SELECT * FROM sos_alerts WHERE id=?', alert.id);
    emitToAdmins({ type: `sos.${action === 'ack' ? 'acknowledged' : 'resolved'}`, sos: sosView(updated) });
    return { sos: sosView(updated) };
  };
}
route('POST', '/api/v1/admin/sos/:id/ack', adminSosAction('ack'));
route('POST', '/api/v1/admin/sos/:id/resolve', adminSosAction('resolve'));

// Admin sets/extends/renews a captain's subscription (Saleh):
//  { months: 1 }  monthly renewal from max(now, current expiry), amount
//                 defaults to the admin-set monthly price snapshot;
//  { days }       extends by days; { expires_at } sets it directly;
//  { free_month: true } explicit free-month grant (consumes eligibility).
// amount_egp overrides the stored amount. Every change is audited.
function adminSetSubscription(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', params.id);
  if (!d) return { status: 404, error: 'driver_not_found' };
  const actor = auth.subjectId || 'admin';
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (body.free_month === true) {
    const updated = adminGrantCaptainFreeMonth(d, actor, reason);
    emitToAdmins({ type: 'driver.subscription_updated', driver_id: d.id,
      subscription: subscriptionView(updated) });
    return { driver: adminDriver(updated), subscription: subscriptionView(updated) };
  }
  let expiresAt = null;
  const base = Math.max(Date.now(),
    d.subscription_expires_at ? new Date(d.subscription_expires_at).getTime() : 0);
  if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== '') {
    const when = new Date(body.expires_at);
    if (typeof body.expires_at !== 'string' || Number.isNaN(when.getTime())) {
      return { status: 400, error: 'expires_at_invalid' };
    }
    expiresAt = when.toISOString();
  } else if (body.months !== undefined) {
    const months = Number(body.months);
    if (!Number.isInteger(months) || months < 1 || months > 120) {
      return { status: 400, error: 'months_invalid' };
    }
    expiresAt = addMonths(new Date(base), months).toISOString();
  } else if (body.days !== undefined) {
    const days = Number(body.days);
    if (!Number.isInteger(days) || days < 1 || days > 3660) {
      return { status: 400, error: 'days_invalid' };
    }
    expiresAt = new Date(base + days * 86400000).toISOString();
  } else {
    return { status: 400, error: 'subscription_expiry_required' };
  }
  let amount = d.subscription_amount_egp ?? null;
  if (body.amount_egp !== undefined && body.amount_egp !== null && body.amount_egp !== '') {
    amount = parseMoney(body.amount_egp);
    if (!Number.isFinite(amount) || amount < 0) {
      return { status: 400, error: 'amount_invalid' };
    }
    amount = round2(amount);
  } else if (body.months !== undefined && monthlyPriceEgp() !== null) {
    amount = monthlyPriceEgp(); // snapshot of the admin-set monthly price
  }
  // Penalty cash the captain collected for the admin credits his
  // subscription: consume the balance against this renewal's amount.
  const creditBalance = round2(d.subscription_credit_egp || 0);
  const creditApplied = amount && amount > 0
    ? Math.min(creditBalance, amount) : 0;
  if (creditApplied > 0) {
    run(`UPDATE drivers SET subscription_credit_egp=
        COALESCE(subscription_credit_egp,0)-?, updated_at=? WHERE id=?`,
      creditApplied, nowIso(), d.id);
  }
  const plan = amount && amount > 0 ? 'paid' : 'admin_grant';
  const startedAt = d.subscription_expires_at &&
      new Date(d.subscription_expires_at).getTime() > Date.now()
    ? (d.subscription_started_at || nowIso()) : nowIso();
  run(`UPDATE drivers SET subscription_plan=?, subscription_started_at=?,
       subscription_expires_at=?, subscription_amount_egp=?, updated_at=? WHERE id=?`,
    plan, startedAt, expiresAt, amount, nowIso(), d.id);
  const updated = row('SELECT * FROM drivers WHERE id=?', d.id);
  markCaptainPaid(updated, actor, { plan, amount_egp: amount,
    expires_at: expiresAt, months: body.months ?? null,
    days: body.days ?? null, reason });
  emitToAdmins({ type: 'driver.subscription_updated', driver_id: d.id,
    subscription: subscriptionView(updated) });
  return { driver: adminDriver(updated), subscription: subscriptionView(updated),
    subscription_credit_applied_egp: creditApplied,
    amount_due_egp: amount == null ? null : round2(amount - creditApplied) };
}
route('POST', '/api/v1/admin/drivers/:id/subscription', adminSetSubscription);
route('POST', '/admin/drivers/:id/subscription', adminSetSubscription);
route('GET', '/api/v1/admin/drivers/:id/subscription', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', params.id);
  if (!d) return { status: 404, error: 'driver_not_found' };
  return { driver: adminDriver(d), subscription: subscriptionView(d),
    offer: adminOfferViewFor('driver', d) };
});
// Captains whose subscription needs a reminder (expired / <=3 days).
route('GET', '/api/v1/admin/subscription-reminders', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const drivers = all(`SELECT * FROM drivers WHERE is_demo=0
    AND subscription_expires_at IS NOT NULL ORDER BY subscription_expires_at`);
  const reminders = drivers
    .map((d) => ({ driver: adminDriver(d), subscription: subscriptionView(d) }))
    .filter((x) => x.subscription.reminder.needed);
  return { reminders, count: reminders.length };
});
// ---------- offer controls (admin): global stop/re-enable, reset-all,
// per-person reset/disable/enable/adjust, eligibility lookup, audit log.
// Stopping an offer freezes existing periods/free months (they shift by
// the stopped duration on re-enable); reserved free trips are honoured.
function offersPayload() {
  return { offers: getOfferControls(), counts: offerCounts() };
}
route('GET', '/api/v1/admin/offers', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return offersPayload();
});
route('GET', '/admin/offers', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return offersPayload();
});
function adminToggleOffer(enabledWanted) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const kind = normalizeOfferKind(params.offer || body.offer || body.offer_kind);
    if (!kind) return { status: 400, error: 'bad_offer',
      offers: ['captain_free_month', 'rider_free_trips'] };
    let enabled = enabledWanted;
    if (enabled === null) {
      if (typeof body.enabled !== 'boolean') {
        return { status: 400, error: 'enabled_required' };
      }
      enabled = body.enabled;
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    const result = setOfferEnabled(kind, enabled, auth.subjectId || 'admin', reason);
    broadcastAll({ type: 'offers_updated', offers: result.controls });
    emitToAdmins({ type: 'offers_updated', offers: result.controls });
    return { ...result, ...offersPayload() };
  };
}
route('POST', '/api/v1/admin/offers/:offer/toggle', adminToggleOffer(null));
route('POST', '/api/v1/admin/offers/:offer/stop', adminToggleOffer(false));
route('POST', '/api/v1/admin/offers/:offer/disable', adminToggleOffer(false));
route('POST', '/api/v1/admin/offers/:offer/enable', adminToggleOffer(true));
route('POST', '/admin/offers/:offer/toggle', adminToggleOffer(null));
route('POST', '/admin/offers/:offer/stop', adminToggleOffer(false));
route('POST', '/admin/offers/:offer/enable', adminToggleOffer(true));
// Reset ALL eligibility for one offer (or both). Explicit confirm is
// required — this forgets every device/phone binding for that offer.
function adminResetAllOffers(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const raw = body.offer || body.offer_kind || params.offer || 'all';
  const kind = raw === 'all' ? 'all' : normalizeOfferKind(raw);
  if (!kind) return { status: 400, error: 'bad_offer',
    offers: ['captain_free_month', 'rider_free_trips', 'all'] };
  if (body.confirm !== true) {
    return { status: 400, error: 'confirmation_required',
      note: 'Send { confirm: true } to reset all eligibility for this offer.' };
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  const summary = resetAllOffers(kind, auth.subjectId || 'admin', reason);
  broadcastAll({ type: 'offers_updated', offers: getOfferControls() });
  emitToAdmins({ type: 'offers.reset_all', summary });
  return { reset: summary, ...offersPayload() };
}
route('POST', '/api/v1/admin/offers/reset-all', adminResetAllOffers);
route('POST', '/admin/offers/reset-all', adminResetAllOffers);
route('POST', '/api/v1/admin/offers/:offer/reset-all', adminResetAllOffers);
route('GET', '/api/v1/admin/offers/audit', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const kind = req.query.offer || req.query.offer_kind
    ? normalizeOfferKind(req.query.offer || req.query.offer_kind) : null;
  if ((req.query.offer || req.query.offer_kind) && !kind) {
    return { status: 400, error: 'bad_offer' };
  }
  const audit = listOfferAudit({ limit: req.query.limit, offerKind: kind,
    accountId: req.query.account_id || null, event: req.query.event || null });
  return { audit, count: audit.length };
});
route('GET', '/admin/offers/audit', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const audit = listOfferAudit({ limit: req.query.limit });
  return { audit, count: audit.length };
});
route('GET', '/api/v1/admin/offers/eligibility', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const phone = req.query.phone ? normalizeEgyptianPhone(req.query.phone) : null;
  if (req.query.phone && !phone) return { status: 400, error: 'invalid_phone' };
  const parsed = parseDeviceId(req, { device_id: req.query.device_id });
  if (parsed.error) return { status: 400, error: parsed.error };
  if (!phone && !parsed.deviceId) {
    return { status: 400, error: 'phone_or_device_id_required' };
  }
  return { identities: lookupEligibility({ phone, deviceId: parsed.deviceId }) };
});
// Per-person offer controls: rider free trips / captain free month.
function adminRiderOfferAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    if (isProtectedAccount(params.id)) return { status: 403, error: 'protected_account' };
    const r = row('SELECT * FROM riders WHERE id=?', params.id);
    if (!r) return { status: 404, error: 'rider_not_found' };
    const actor = auth.subjectId || 'admin';
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    let fresh = r;
    if (action === 'disable') fresh = setPersonOfferDisabled('rider', r, true, actor, reason);
    else if (action === 'enable') fresh = setPersonOfferDisabled('rider', r, false, actor, reason);
    else if (action === 'reset') {
      fresh = resetPersonEligibility('rider', r, actor, reason,
        { grant: body.grant !== false });
    } else if (action === 'reset-period') fresh = resetRiderPeriod(r, actor, reason);
    else if (action === 'adjust') {
      const fields = {};
      for (const key of ['remaining', 'used', 'add']) {
        if (body[key] !== undefined) {
          const n = Number(body[key]);
          if (!Number.isInteger(n) || n < -1000 || n > 1000 ||
              (key !== 'add' && n < 0)) {
            return { status: 400, error: `${key}_invalid` };
          }
          fields[key] = n;
        }
      }
      if (!Object.keys(fields).length) {
        return { status: 400, error: 'adjustment_required',
          note: 'Send one of { remaining, used, add }.' };
      }
      fresh = adjustRiderFreeTrips(r, fields, actor, reason);
    }
    broadcastAll({ type: 'offers_updated', offers: getOfferControls() });
    return { rider: adminRiderView(fresh), free_trips: freeTripsView(fresh),
      offer: adminOfferViewFor('rider', fresh) };
  };
}
for (const action of ['disable', 'enable', 'reset', 'reset-period', 'adjust']) {
  route('POST', `/api/v1/admin/riders/:id/free-trips/${action}`, adminRiderOfferAction(action));
  route('POST', `/admin/riders/:id/free-trips/${action}`, adminRiderOfferAction(action));
}
route('POST', '/api/v1/admin/riders/:id/eligibility/reset', adminRiderOfferAction('reset'));
route('GET', '/api/v1/admin/riders/:id/free-trips', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const r = row('SELECT * FROM riders WHERE id=?', params.id);
  if (!r) return { status: 404, error: 'rider_not_found' };
  return { rider: adminRiderView(r), free_trips: freeTripsView(r),
    offer: adminOfferViewFor('rider', r) };
});
function adminDriverOfferAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    if (isProtectedAccount(params.id)) return { status: 403, error: 'protected_account' };
    const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', params.id);
    if (!d) return { status: 404, error: 'driver_not_found' };
    const actor = auth.subjectId || 'admin';
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    let fresh = d;
    if (action === 'disable') fresh = setPersonOfferDisabled('driver', d, true, actor, reason);
    else if (action === 'enable') fresh = setPersonOfferDisabled('driver', d, false, actor, reason);
    else if (action === 'reset') {
      fresh = resetPersonEligibility('driver', d, actor, reason,
        { grant: body.grant !== false });
    }
    broadcastAll({ type: 'offers_updated', offers: getOfferControls() });
    return { driver: adminDriver(fresh), subscription: subscriptionView(fresh),
      offer: adminOfferViewFor('driver', fresh) };
  };
}
for (const action of ['disable', 'enable', 'reset']) {
  route('POST', `/api/v1/admin/drivers/:id/free-month/${action}`, adminDriverOfferAction(action));
  route('POST', `/admin/drivers/:id/free-month/${action}`, adminDriverOfferAction(action));
  route('POST', `/api/v1/admin/drivers/:id/eligibility/${action}`, adminDriverOfferAction(action));
}
// ---------- admin accounts: owner (Saleh) + helpers ----------
// Bootstrap: the holder of the bootstrap admin token (env/minted, which
// only Saleh has) creates the FIRST owner account once. After that,
// account management is owner-account-only; helpers keep full operational
// control but can never touch admin accounts (Saleh's settled rule).
function validUsername(u) {
  return typeof u === 'string' && /^[a-z0-9][a-z0-9._-]{2,39}$/.test(u.trim().toLowerCase());
}
function createAdminAccount(body, role, createdBy, meta) {
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  const name = cleanText(body.name, 120);
  if (!validUsername(username)) return { status: 400, error: 'username_invalid' };
  if (!name) return { status: 400, error: 'name_required' };
  const bad = validatePassword(body.password, { admin: true });
  if (bad) return { status: 400, error: bad };
  const phone = body.phone ? normalizeEgyptianPhone(body.phone) : null;
  if (body.phone && !phone) return { status: 400, error: 'invalid_phone' };
  if (row('SELECT id FROM admin_accounts WHERE username=?', username)) {
    return { status: 409, error: 'username_taken' };
  }
  const id = randomUUID();
  run(`INSERT INTO admin_accounts (id, username, name, phone, password_hash, role, status, created_by, password_updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    id, username, name, phone, hashPassword(body.password), role, 'active', createdBy, nowIso());
  auditAuth('admin_account_create', { role: 'admin', subjectId: id, identifier: username,
    reason: `role=${role} by=${createdBy}`, ...meta });
  return { status: 201, admin: adminAccountView(row('SELECT * FROM admin_accounts WHERE id=?', id)) };
}
route('POST', '/api/v1/admin/accounts/bootstrap', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  if (row('SELECT id FROM admin_accounts LIMIT 1')) {
    return { status: 409, error: 'admin_accounts_exist',
      note: 'Bootstrap is one-time. Log in as owner to manage accounts.' };
  }
  return createAdminAccount(body, 'owner', 'bootstrap', reqMeta(req));
});
route('GET', '/api/v1/admin/accounts', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  return { accounts: all('SELECT * FROM admin_accounts ORDER BY created_at').map(adminAccountView) };
});
route('POST', '/api/v1/admin/accounts', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  const role = body.role === undefined ? 'helper' : body.role;
  // One owner only (Saleh): new accounts are helpers; a second owner can
  // never be minted through account management.
  if (role !== 'helper') return { status: 400, error: 'bad_role' };
  return createAdminAccount(body, role, auth.subjectId, reqMeta(req));
});
function adminAccountAction(action) {
  return (req, params, body, auth) => {
    if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
    const acct = row('SELECT * FROM admin_accounts WHERE id=?', params.id);
    if (!acct) return { status: 404, error: 'admin_account_not_found' };
    const meta = reqMeta(req);
    // The owner account is untouchable through account management — by a
    // helper (owner_only above) and by anyone else too: no suspend /
    // delete / kick / reset-password / edit on the owner. He changes his
    // own password through the self-service password route.
    if (acct.role === 'owner') return { status: 403, error: 'owner_protected' };
    if ((action === 'suspend' || action === 'delete') && acct.id === auth.subjectId) {
      return { status: 403, error: 'cannot_touch_own_account' };
    }
    if (action === 'suspend') {
      run("UPDATE admin_accounts SET status='suspended', updated_at=? WHERE id=?", nowIso(), acct.id);
      revokeAllSessions('admin', acct.id); // kick: sessions die now
      closeAdminSockets(acct.id, 'account_suspended');
    } else if (action === 'activate') {
      run("UPDATE admin_accounts SET status='active', updated_at=? WHERE id=?", nowIso(), acct.id);
    } else if (action === 'kick' || action === 'disconnect') {
      // Disconnect his admin app from the server: every session token
      // revoked AND every live socket closed, account itself untouched.
      revokeAllSessions('admin', acct.id);
      closeAdminSockets(acct.id, 'disconnected_by_owner');
    } else if (action === 'edit') {
      const name = body.name === undefined ? acct.name : cleanText(body.name, 120);
      if (!name) return { status: 400, error: 'name_required' };
      let username = acct.username;
      if (body.username !== undefined) {
        username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
        if (!validUsername(username)) return { status: 400, error: 'username_invalid' };
        const taken = row('SELECT id FROM admin_accounts WHERE username=? AND id<>?', username, acct.id);
        if (taken) return { status: 409, error: 'username_taken' };
      }
      let phone = acct.phone;
      if (body.phone !== undefined) {
        phone = body.phone ? normalizeEgyptianPhone(body.phone) : null;
        if (body.phone && !phone) return { status: 400, error: 'invalid_phone' };
      }
      run('UPDATE admin_accounts SET name=?, username=?, phone=?, updated_at=? WHERE id=?',
        name, username, phone, nowIso(), acct.id);
    } else if (action === 'delete') {
      revokeAllSessions('admin', acct.id);
      closeAdminSockets(acct.id, 'account_deleted');
      run('DELETE FROM auth_tokens WHERE role=? AND subject_id=?', 'admin', acct.id);
      run('DELETE FROM admin_accounts WHERE id=?', acct.id);
      auditAuth('admin_account_delete', { role: 'admin', subjectId: acct.id,
        identifier: acct.username, reason: `by=${auth.subjectId}`, ...meta });
      return { deleted: true, id: acct.id };
    } else if (action === 'reset-password') {
      const bad = validatePassword(body.new_password || body.password, { admin: true });
      if (bad) return { status: 400, error: bad };
      run('UPDATE admin_accounts SET password_hash=?, password_updated_at=?, updated_at=? WHERE id=?',
        hashPassword(body.new_password || body.password), nowIso(), nowIso(), acct.id);
      revokeAllSessions('admin', acct.id);
      closeAdminSockets(acct.id, 'password_reset_by_owner');
    }
    auditAuth(`admin_account_${action.replace('-', '_')}`, { role: 'admin',
      subjectId: acct.id, identifier: acct.username, reason: `by=${auth.subjectId}`, ...meta });
    return { admin: adminAccountView(row('SELECT * FROM admin_accounts WHERE id=?', acct.id)) };
  };
}
for (const action of ['suspend', 'activate', 'delete', 'kick', 'disconnect', 'edit', 'reset-password']) {
  route('POST', `/api/v1/admin/accounts/:id/${action}`, adminAccountAction(action));
}
// ---------- owner powers: private notifications + helper<->owner messages ----------
// Rules (Saleh, server-enforced): the owner controls helper accounts and
// may send a private notification to ONE helper individually. Nobody —
// helper or owner — sends a notification TO the owner, and nobody edits /
// disables / deletes / disconnects the owner (adminAccountAction above).
// Helpers reach the owner only through complaints/contact messages; the
// owner replies to that helper. A helper sees only his own notifications
// and his own message thread.
function ownerAdminId() {
  const o = row("SELECT id FROM admin_accounts WHERE role='owner' ORDER BY created_at LIMIT 1");
  return o ? o.id : 'admin'; // bootstrap-token owner identity
}
function adminDisplayName(auth) {
  if (!auth) return '';
  if (auth.subjectId === 'admin') return 'المالك';
  const a = row('SELECT name FROM admin_accounts WHERE id=?', auth.subjectId);
  return a ? a.name : '';
}
function adminNotificationView(n) { return n ? { ...n } : null; }
function adminMessageView(m) { return m ? { ...m } : null; }
// Owner -> ONE helper, private. Targeting the owner (or 'admin') is refused
// for everyone, including the owner himself.
route('POST', '/api/v1/admin/accounts/:id/notify', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  if (params.id === 'admin' || params.id === 'owner') {
    return { status: 403, error: 'owner_protected' };
  }
  const acct = row('SELECT * FROM admin_accounts WHERE id=?', params.id);
  if (!acct) return { status: 404, error: 'admin_account_not_found' };
  if (acct.role === 'owner') return { status: 403, error: 'owner_protected' };
  const title = cleanText(body.title, 160);
  const text = body.body === undefined ? '' : cleanLongText(body.body, 2000);
  if (!title) return { status: 400, error: 'title_required' };
  if (text === null) return { status: 400, error: 'body_invalid' };
  const id = randomUUID();
  run(`INSERT INTO admin_notifications
         (id, recipient_admin_id, sender_admin_id, sender_name, title, body)
       VALUES (?,?,?,?,?,?)`,
    id, acct.id, auth.subjectId, adminDisplayName(auth), title, text);
  const notification = adminNotificationView(
    row('SELECT * FROM admin_notifications WHERE id=?', id));
  const delivered = emitToAdminAccount(acct.id,
    { type: 'admin.notification', notification });
  auditAuth('admin_notification_send', { role: 'admin', subjectId: acct.id,
    identifier: acct.username, reason: `by=${auth.subjectId}`, ...reqMeta(req) });
  return { status: 201, notification, delivered_live: delivered };
});
// Own inbox only: a helper reads notifications addressed to him; the owner
// reads back what he sent (never anything addressed to him — none exists).
route('GET', '/api/v1/admin/security-alerts', (req, params, body, auth) => {
  if (!auth || auth.role !== 'admin') return { status: 403, error: 'admin_required' };
  return { security_alerts: listSecurityAlerts(Number(req.query.limit) || 100) };
});
route('GET', '/api/v1/admin/notifications', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const rows = isOwner(auth)
    ? all(`SELECT * FROM admin_notifications WHERE sender_admin_id IN (?, 'admin')
           ORDER BY created_at DESC, rowid DESC LIMIT ?`, auth.subjectId, limit)
    : all(`SELECT * FROM admin_notifications WHERE recipient_admin_id=?
           ORDER BY created_at DESC, rowid DESC LIMIT ?`, auth.subjectId, limit);
  const unread = isOwner(auth) ? 0
    : row(`SELECT COUNT(*) AS c FROM admin_notifications
           WHERE recipient_admin_id=? AND read_at IS NULL`, auth.subjectId).c;
  return { notifications: rows.map(adminNotificationView), unread };
});
route('POST', '/api/v1/admin/notifications/:id/read', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const n = row('SELECT * FROM admin_notifications WHERE id=?', params.id);
  if (!n || n.recipient_admin_id !== auth.subjectId) {
    return { status: 404, error: 'notification_not_found' };
  }
  if (!n.read_at) {
    run('UPDATE admin_notifications SET read_at=? WHERE id=?', nowIso(), n.id);
  }
  return { notification: adminNotificationView(
    row('SELECT * FROM admin_notifications WHERE id=?', n.id)) };
});
// Helper -> owner complaint/contact. The recipient is ALWAYS the owner,
// derived server-side; a body-supplied recipient is never trusted.
route('POST', '/api/v1/admin/messages', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  if (isOwner(auth)) {
    return { status: 400, error: 'owner_replies_instead',
      note: 'Owner replies to a helper message via /admin/messages/:id/reply.' };
  }
  const kind = body.kind === undefined ? 'contact' : body.kind;
  if (!['complaint', 'contact'].includes(kind)) {
    return { status: 400, error: 'bad_kind' };
  }
  const subject = body.subject === undefined ? '' : cleanText(body.subject, 160);
  const text = cleanLongText(body.body, 4000);
  if (subject === null) return { status: 400, error: 'subject_invalid' };
  if (!text) return { status: 400, error: 'body_required' };
  const to = ownerAdminId();
  const id = randomUUID();
  run(`INSERT INTO admin_messages
         (id, from_admin_id, to_admin_id, from_name, kind, subject, body)
       VALUES (?,?,?,?,?,?,?)`,
    id, auth.subjectId, to, adminDisplayName(auth), kind, subject || '', text);
  const message = adminMessageView(row('SELECT * FROM admin_messages WHERE id=?', id));
  // Live to the owner's sockets (account id and/or bootstrap identity).
  emitToAdminAccount(to, { type: 'admin.message', message });
  if (to !== 'admin') emitToAdminAccount('admin', { type: 'admin.message', message });
  auditAuth('admin_message_send', { role: 'admin', subjectId: auth.subjectId,
    reason: `kind=${kind} to=owner`, ...reqMeta(req) });
  return { status: 201, message };
});
// Owner reply -> that one helper (parent must be a helper->owner message).
route('POST', '/api/v1/admin/messages/:id/reply', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  const parent = row('SELECT * FROM admin_messages WHERE id=?', params.id);
  if (!parent) return { status: 404, error: 'message_not_found' };
  const helper = row('SELECT * FROM admin_accounts WHERE id=?', parent.from_admin_id);
  if (!helper || helper.role === 'owner') {
    return { status: 400, error: 'not_a_helper_message' };
  }
  const text = cleanLongText(body.body, 4000);
  if (!text) return { status: 400, error: 'body_required' };
  const id = randomUUID();
  run(`INSERT INTO admin_messages
         (id, from_admin_id, to_admin_id, from_name, kind, subject, body, parent_id)
       VALUES (?,?,?,?,?,?,?,?)`,
    id, auth.subjectId, helper.id, adminDisplayName(auth), 'reply',
    parent.subject || '', text, parent.id);
  if (!parent.read_at) {
    run('UPDATE admin_messages SET read_at=? WHERE id=?', nowIso(), parent.id);
  }
  const message = adminMessageView(row('SELECT * FROM admin_messages WHERE id=?', id));
  emitToAdminAccount(helper.id, { type: 'admin.message', message });
  auditAuth('admin_message_reply', { role: 'admin', subjectId: helper.id,
    identifier: helper.username, reason: `by=${auth.subjectId}`, ...reqMeta(req) });
  return { status: 201, message };
});
// Inbox: owner sees helper messages + his replies; a helper sees only his
// own sent messages and the owner's replies to him.
route('GET', '/api/v1/admin/messages', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  let rows; let unread = 0;
  if (isOwner(auth)) {
    rows = all(`SELECT * FROM admin_messages
                ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit);
    unread = row(`SELECT COUNT(*) AS c FROM admin_messages
                  WHERE kind IN ('complaint','contact') AND read_at IS NULL`).c;
  } else {
    rows = all(`SELECT * FROM admin_messages
                WHERE from_admin_id=? OR to_admin_id=?
                ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      auth.subjectId, auth.subjectId, limit);
    unread = row(`SELECT COUNT(*) AS c FROM admin_messages
                  WHERE to_admin_id=? AND kind='reply' AND read_at IS NULL`,
      auth.subjectId).c;
  }
  return { messages: rows.map(adminMessageView), unread };
});
route('POST', '/api/v1/admin/messages/:id/read', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const m = row('SELECT * FROM admin_messages WHERE id=?', params.id);
  const mine = m && (isOwner(auth)
    ? ['complaint', 'contact'].includes(m.kind)
    : m.to_admin_id === auth.subjectId);
  if (!mine) return { status: 404, error: 'message_not_found' };
  if (!m.read_at) run('UPDATE admin_messages SET read_at=? WHERE id=?', nowIso(), m.id);
  return { message: adminMessageView(row('SELECT * FROM admin_messages WHERE id=?', m.id)) };
});

// ---------- admin live overview (home stat cards + live map + detail pages) ----------
// One admin-scoped payload: active trips (from/to, amounts, who, progress),
// captains (online/offline/in-trip, location, current request), clients
// (ordered or not, online by live socket / recent session, amounts).
// Client GPS is NOT stored anywhere: a client's map position is his active
// trip's pickup point, labelled as such — never an invented location.
const ACTIVE_TRIP_STATUSES = ['requested', 'offered', 'accepted', 'en_route', 'arrived', 'boarded'];
function tripProgress(t) {
  const steps = { requested: 1, offered: 2, accepted: 3, en_route: 4, arrived: 5, boarded: 6 };
  const step = steps[t.status] || (t.status === 'completed' ? 7 : 0);
  return { step, of: 7, percent: Math.round((step / 7) * 100) };
}
function liveSocketSubjects(role) {
  const out = new Set();
  for (const ws of allSockets) {
    if (ws.readyState === 1 && ws._role === role && ws._subject) out.add(ws._subject);
  }
  return out;
}
route('GET', '/api/v1/admin/live', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const today = "date('now')";
  const activeTrips = all(
    `SELECT * FROM trips WHERE status IN (${ACTIVE_TRIP_STATUSES.map(() => '?').join(',')})
       AND NOT (scheduled_at IS NOT NULL AND dispatched_at IS NULL AND status='requested')
     ORDER BY created_at DESC LIMIT 200`, ...ACTIVE_TRIP_STATUSES);
  const tripByDriver = new Map(); const tripByRider = new Map();
  for (const t of activeTrips) {
    if (t.driver_id && !tripByDriver.has(t.driver_id)) tripByDriver.set(t.driver_id, t);
    if (t.current_offer_driver_id && !tripByDriver.has(t.current_offer_driver_id)) {
      tripByDriver.set(t.current_offer_driver_id, t);
    }
    if (t.rider_id && !tripByRider.has(t.rider_id)) tripByRider.set(t.rider_id, t);
  }
  const trips = activeTrips.map((t) => {
    const v = publicTrip(t);
    const driver = t.driver_id ? row('SELECT id, name, vehicle_type_key, vehicle_model, plate, lat, lng, online FROM drivers WHERE id=?', t.driver_id) : null;
    const offered = t.current_offer_driver_id ? row('SELECT id, name, vehicle_type_key, vehicle_model, plate, lat, lng, online FROM drivers WHERE id=?', t.current_offer_driver_id) : null;
    return { ...v, progress: tripProgress(t),
      driver: driver ? { ...driver, online: !!driver.online } : null,
      offered_driver: offered ? { ...offered, online: !!offered.online } : null };
  });
  const drivers = all('SELECT * FROM drivers WHERE is_demo=0 ORDER BY created_at');
  const captains = drivers.map((d) => {
    const t = tripByDriver.get(d.id) || null;
    const earned = row(`SELECT COUNT(*) AS c,
        COALESCE(SUM(COALESCE(payable_egp, fare, agreed_price, 0)),0) AS total
      FROM trips WHERE driver_id=? AND status='completed' AND date(updated_at)=${today}`, d.id);
    return { ...adminDriver(d),
      in_trip: !!(t && t.driver_id === d.id),
      has_offer: !!(t && t.current_offer_driver_id === d.id && t.driver_id !== d.id),
      current_trip: t ? { id: t.id, kind: t.kind, status: t.status,
        from_name: t.from_name, to_name: t.to_name,
        from_lat: t.from_lat, from_lng: t.from_lng,
        to_lat: t.to_lat, to_lng: t.to_lng,
        amount_due_egp: publicTrip(t).amount_due_egp,
        rider_name: publicTrip(t).rider_name } : null,
      today_completed: earned.c, today_earned_egp: +Number(earned.total).toFixed(2) };
  });
  const riderSockets = liveSocketSubjects('rider');
  const riders = all('SELECT * FROM riders ORDER BY created_at');
  const clients = riders.map((r) => {
    const t = tripByRider.get(r.id) || null;
    const spent = row(`SELECT COUNT(*) AS c,
        COALESCE(SUM(COALESCE(payable_egp, fare, agreed_price, 0)),0) AS total
      FROM trips WHERE rider_id=? AND status='completed' AND date(updated_at)=${today}`, r.id);
    const lastSeen = row(`SELECT MAX(last_seen_at) AS s FROM auth_tokens
      WHERE role='rider' AND subject_id=? AND kind='access' AND revoked_at IS NULL`, r.id)?.s || null;
    const online = riderSockets.has(r.id) ||
      !!(lastSeen && Date.now() - new Date(lastSeen).getTime() < 15 * 60 * 1000);
    return { ...adminRiderView(r), online, last_seen_at: lastSeen,
      has_active_trip: !!t,
      current_trip: t ? { id: t.id, kind: t.kind, status: t.status,
        from_name: t.from_name, to_name: t.to_name,
        from_lat: t.from_lat, from_lng: t.from_lng,
        to_lat: t.to_lat, to_lng: t.to_lng,
        amount_due_egp: publicTrip(t).amount_due_egp,
        driver_id: t.driver_id } : null,
      today_completed: spent.c, today_spent_egp: +Number(spent.total).toFixed(2) };
  });
  const counts = {
    active_trips: trips.length,
    trips_today: row(`SELECT COUNT(*) AS c FROM trips WHERE date(created_at)=${today}`).c,
    completed_today: row(`SELECT COUNT(*) AS c FROM trips WHERE status='completed' AND date(updated_at)=${today}`).c,
    captains_total: captains.length,
    captains_online: captains.filter((c) => c.online).length,
    captains_offline: captains.filter((c) => !c.online).length,
    captains_in_trip: captains.filter((c) => c.in_trip).length,
    captains_available: captains.filter((c) => c.online && !c.in_trip).length,
    clients_total: clients.length,
    clients_online: clients.filter((c) => c.online).length,
    clients_offline: clients.filter((c) => !c.online).length,
    clients_ordered: clients.filter((c) => c.has_active_trip).length,
    clients_new_today: row(`SELECT COUNT(*) AS c FROM riders WHERE date(created_at)=${today}`).c,
    amount_active_egp: +trips.reduce((sum, t) => sum + (Number(t.amount_due_egp) || 0), 0).toFixed(2),
    earned_today_egp: +captains.reduce((sum, c) => sum + c.today_earned_egp, 0).toFixed(2),
  };
  return { counts, trips, captains, clients, server_time: nowIso() };
});

// Auth audit trail (owner only — it contains identifiers).
route('GET', '/api/v1/admin/auth-audit', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  return { audit: all('SELECT * FROM auth_audit ORDER BY created_at DESC, rowid DESC LIMIT ?', limit) };
});
// Admin password reset for rider/captain (honest recovery while SMS does
// not exist). Revokes all their sessions; audited with the admin's id.
function adminResetPassword(role) {
  return (req, params, body, auth) => {
    // Resetting a user's password = taking over their account. Owner only;
    // a helper keeps operational control but not identity takeover.
    if (!isOwner(auth)) {
      auditAuth('password_reset', { role, subjectId: params.id, success: false,
        reason: `owner_only_refused by=${auth?.subjectId || ''}`, ...reqMeta(req) });
      return { status: 403, error: 'owner_only',
        message: 'تعيين أو إعادة تعيين كلمة سر راكب أو كابتن للمالك فقط.' };
    }
    if (isProtectedAccount(params.id)) return { status: 403, error: 'protected_account' };
    const table = role === 'rider' ? 'riders' : 'drivers';
    const acct = row(`SELECT * FROM ${table} WHERE id=?`, params.id);
    if (!acct) return { status: 404, error: role === 'rider' ? 'rider_not_found' : 'driver_not_found' };
    const bad = validatePassword(body.new_password || body.password);
    if (bad) return { status: 400, error: bad };
    run(`UPDATE ${table} SET password_hash=?, password_updated_at=?, updated_at=? WHERE id=?`,
      hashPassword(body.new_password || body.password), nowIso(), nowIso(), acct.id);
    revokeAllSessions(role, acct.id);
    auditAuth('password_reset', { role, subjectId: acct.id, identifier: acct.phone || '',
      reason: `by_admin=${auth.subjectId}`, ...reqMeta(req) });
    return { password_reset: true, id: acct.id,
      message: 'اتعيّنت كلمة السر على السيرفر، وكل جلساته القديمة اتقفلت — يقدر يدخل دلوقتي برقم تليفونه وكلمة السر دي.' };
  };
}
route('POST', '/api/v1/admin/riders/:id/reset-password', adminResetPassword('rider'));
route('POST', '/api/v1/admin/drivers/:id/reset-password', adminResetPassword('driver'));

// Full account control (Saleh's order): every captain AND rider account can
// be activated (تشغيل), suspended (إيقاف), held pending (تعليق), or deleted
// (حذف) by the admin, per person, with an optional reason. Owner/admin
// accounts are untouchable through these endpoints.
function isProtectedAccount(id) {
  if (!id || id === 'admin' || id === 'owner') return true;
  if (row('SELECT id FROM admin_accounts WHERE id=?', id)) return true;
  return !!row("SELECT token FROM auth_tokens WHERE role='admin' AND subject_id=? LIMIT 1", id);
}
function adminReason(body) {
  return typeof body?.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
}
// Strict variant for account actions: a present-but-malformed reason
// (object/number/array, spoofing chars, >500 chars) is a 400, never
// silently dropped while the action still runs. Returns null if invalid.
function strictAdminReason(body) {
  if (!body || body.reason === undefined) return '';
  if (body.reason === null) return null;
  return cleanLongText(body.reason, 500);
}
// A pending offer to a driver who just lost the right to work passes to the
// next driver in the sequential dispatch.
function passPendingOffers(driverId, offerStatus) {
  const pending = all("SELECT * FROM trips WHERE status='offered' AND current_offer_driver_id=?", driverId);
  for (const t of pending) {
    run('UPDATE trips SET offer_status=?, updated_at=? WHERE id=?', offerStatus, nowIso(), t.id);
    offerNextDriver(getTrip(t.id));
  }
  return pending.length;
}
// Captain suspended/held while assigned but rider not yet boarded: end the
// trip honestly as no_driver so the rider can re-order instead of waiting
// for a suspended captain. A boarded trip is left alone — the rider is
// already in the vehicle and that captain may complete that one trip.
function endAssignedNotBoardedTrips(driverId) {
  const stranded = all(`SELECT * FROM trips WHERE driver_id=?
    AND status IN ('accepted','en_route','arrived')`, driverId);
  for (const t of stranded) {
    run(`UPDATE trips SET status='no_driver', driver_id=NULL,
      current_offer_driver_id=NULL, offer_expires_at=NULL,
      offer_status='driver_suspended', updated_at=? WHERE id=?`, nowIso(), t.id);
    syncCouponForTrip(getTrip(t.id));
    settleFreeTrip(getTrip(t.id), 'released');
    releaseAttachedPenalties(t.id);
    const fresh = getTrip(t.id);
    notifyTripEvent(fresh, 'الكابتن غير متاح',
      'الكابتن بقى غير متاح، اطلب تاني وهنوصّلك بأقرب كابتن.');
    broadcastTrip(fresh);
  }
  return stranded.length;
}
// Delete a captain account + his tokens. Trip history is PRESERVED but
// anonymized: driver references are nulled, his id is scrubbed from offer
// lists, chat sender ids become 'deleted'. An active assigned trip ends
// honestly as no_driver (the rider is told, never left hanging on a ghost).
function deleteDriverAccount(d) {
  const offered = all("SELECT id, offered_driver_ids FROM trips WHERE offered_driver_ids LIKE ?", `%"${d.id}"%`);
  for (const t of offered) {
    let ids = [];
    try { ids = JSON.parse(t.offered_driver_ids || '[]'); } catch { ids = []; }
    run('UPDATE trips SET offered_driver_ids=? WHERE id=?',
      JSON.stringify(ids.filter((x) => x !== d.id)), t.id);
  }
  passPendingOffers(d.id, 'driver_deleted');
  const active = all(`SELECT * FROM trips WHERE driver_id=?
    AND status IN ('accepted','en_route','arrived','boarded')`, d.id);
  for (const t of active) {
    run(`UPDATE trips SET status='no_driver', offer_status='driver_deleted',
           driver_id=NULL, current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      nowIso(), t.id);
    syncCouponForTrip(getTrip(t.id));
    settleFreeTrip(getTrip(t.id), 'released');
    releaseAttachedPenalties(t.id);
    const updated = getTrip(t.id);
    broadcastTrip(updated);
    notifyTripEvent(updated, 'السواق ما بقاش متاح', 'حساب السواق اتحذف من الإدارة. اطلب مشوارك تاني وهنوصّلك بأقرب سواق.');
  }
  const anonymized = row('SELECT COUNT(*) AS c FROM trips WHERE driver_id=? OR current_offer_driver_id=?', d.id, d.id).c;
  // Shared seats on the deleted vehicle lose their group: each returns to
  // a solo split snapshot instead of a stale passenger_count.
  run(`UPDATE trips SET fare=total_fare, passenger_count=1, updated_at=?
       WHERE kind='shared' AND driver_id=?
       AND status IN ('requested','offered','accepted','en_route','arrived','boarded')`,
    nowIso(), d.id);
  run('UPDATE trips SET driver_id=NULL WHERE driver_id=?', d.id);
  run('UPDATE trips SET current_offer_driver_id=NULL WHERE current_offer_driver_id=?', d.id);
  run("UPDATE trip_messages SET sender_id='deleted' WHERE sender_role='driver' AND sender_id=?", d.id);
  run("UPDATE sos_alerts SET subject_id='deleted', subject_name='', subject_phone='' WHERE subject_role='driver' AND subject_id=?", d.id);
  run('UPDATE trip_captain_cancels SET driver_id=NULL WHERE driver_id=?', d.id);
  run('DELETE FROM trip_ratings WHERE driver_id=?', d.id);
  run('DELETE FROM vehicle_change_requests WHERE driver_id=?', d.id);
  deletePhotosFor('driver', d.id);
  run('DELETE FROM places WHERE owner_id=? AND COALESCE(is_public,0)=0', d.id);
  run('DELETE FROM feed_likes WHERE liker_id=?', d.id);
  // His complaints stay for the admin record, anonymized; his lost&found
  // posts stay up anonymized (the item may still be claimed via admin).
  run(`UPDATE complaints SET driver_id=NULL, source_id=NULL, source_name='',
       source_phone='', rider_phone='' WHERE source_role='captain' AND driver_id=?`, d.id);
  run('DELETE FROM captain_rider_blocks WHERE driver_id=?', d.id);
  run(`UPDATE feed_posts SET author_id=NULL, author_name=''
       WHERE author_role='captain' AND author_id=?`, d.id);
  run("DELETE FROM push_tokens WHERE subject_role='driver' AND subject_id=?", d.id);
  run("DELETE FROM notifications_log WHERE subject_role='driver' AND subject_id=?", d.id);
  run("DELETE FROM auth_tokens WHERE role='driver' AND subject_id=?", d.id);
  run('DELETE FROM drivers WHERE id=?', d.id);
  // Offer identity (device/phone hashes) is RETAINED: re-registering on
  // the same device/phone gets no second free month.
  auditOffer('account_deleted_identity_retained',
    { offerKind: 'captain_free_month', role: 'driver', accountId: d.id });
  emitToAdmins({ type: 'driver.deleted', driver_id: d.id });
  return { deleted: true, id: d.id, anonymized_trips: anonymized };
}
// Delete a rider account + his tokens, same anonymized-history rule. An
// active trip of his is cancelled by the admin (honest, broadcast).
function deleteRiderAccount(r) {
  const active = all(`SELECT * FROM trips WHERE rider_id=?
    AND status IN ('requested','offered','accepted','en_route','arrived','boarded')`, r.id);
  const sharedDriverIds = new Set();
  for (const t of active) {
    if (t.kind === 'shared' && t.driver_id) sharedDriverIds.add(t.driver_id);
    run(`UPDATE trips SET status='cancelled', cancelled_by='admin',
           current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=? WHERE id=?`, nowIso(), t.id);
    syncCouponForTrip(getTrip(t.id));
    settleFreeTrip(getTrip(t.id), 'released');
    releaseAttachedPenalties(t.id);
    broadcastTrip(getTrip(t.id));
  }
  for (const driverId of sharedDriverIds) refreshSharedGroup(driverId);
  const anonymized = row('SELECT COUNT(*) AS c FROM trips WHERE rider_id=?', r.id).c;
  run('UPDATE trips SET rider_id=NULL WHERE rider_id=?', r.id);
  run("UPDATE trip_messages SET sender_id='deleted' WHERE sender_role='rider' AND sender_id=?", r.id);
  run("UPDATE sos_alerts SET subject_id='deleted', subject_name='', subject_phone='' WHERE subject_role='rider' AND subject_id=?", r.id);
  // His OWN complaints are anonymized. A captain complaint ABOUT him keeps
  // its target snapshot (admin queue/audit evidence + the phone ban) —
  // that record is the admin's, and its phone never leaves admin payloads.
  run(`UPDATE complaints SET rider_id=NULL, rider_phone='', source_id=NULL,
       source_name='', source_phone=''
       WHERE rider_id=? AND source_role='rider'`, r.id);
  run('DELETE FROM captain_rider_blocks WHERE rider_id=?', r.id);
  run("UPDATE trip_ratings SET rider_id='deleted', comment='' WHERE rider_id=?", r.id);
  run('DELETE FROM places WHERE owner_id=? AND COALESCE(is_public,0)=0', r.id);
  run('DELETE FROM feed_likes WHERE liker_id=?', r.id);
  run("DELETE FROM push_tokens WHERE subject_role='rider' AND subject_id=?", r.id);
  run("DELETE FROM notifications_log WHERE subject_role='rider' AND subject_id=?", r.id);
  deletePhotosFor('rider', r.id);
  run("DELETE FROM auth_tokens WHERE role='rider' AND subject_id=?", r.id);
  run('DELETE FROM riders WHERE id=?', r.id);
  auditOffer('account_deleted_identity_retained',
    { offerKind: 'rider_free_trips', role: 'rider', accountId: r.id });
  emitToAdmins({ type: 'rider.deleted', rider_id: r.id });
  return { deleted: true, id: r.id, anonymized_trips: anonymized };
}

// Self-delete (Saleh's order): a captain/rider deletes ONLY his own account
// with his own token — the subject comes from auth, never from the body, so
// nobody can delete somebody else. Reuses the admin anonymization above.
// Guard: an in-progress trip blocks deletion with an honest 409 until the
// trip ends or is cancelled; a merely OFFERED trip is not in progress for
// the captain (the offer passes to the next captain, as on admin delete).
const DRIVER_ACTIVE_TRIP_STATUSES = ['accepted', 'en_route', 'arrived', 'boarded'];
const RIDER_ACTIVE_TRIP_STATUSES =
  ['requested', 'offered', 'accepted', 'en_route', 'arrived', 'boarded'];
function activeTripFor(column, id, statuses) {
  const marks = statuses.map(() => '?').join(',');
  return row(`SELECT id, status FROM trips WHERE ${column}=?
    AND status IN (${marks}) ORDER BY created_at LIMIT 1`, id, ...statuses);
}
function deleteOwnDriverAccount(req, params, body, auth) {
  const d = driverFromAuth(auth);
  if (!d) return { status: 403, error: 'driver_token_required' };
  const active = activeTripFor('driver_id', d.id, DRIVER_ACTIVE_TRIP_STATUSES);
  if (active) {
    return { status: 409, error: 'active_trip_in_progress',
      trip_id: active.id, trip_status: active.status };
  }
  return { ...deleteDriverAccount(d), self_deleted: true };
}
route('DELETE', '/api/v1/drivers/me', deleteOwnDriverAccount);
route('DELETE', '/drivers/me', deleteOwnDriverAccount);
function deleteOwnRiderAccount(req, params, body, auth) {
  const r = riderFromAuth(auth);
  if (!r) return { status: 403, error: 'rider_token_required' };
  const active = activeTripFor('rider_id', r.id, RIDER_ACTIVE_TRIP_STATUSES);
  if (active) {
    return { status: 409, error: 'active_trip_in_progress',
      trip_id: active.id, trip_status: active.status };
  }
  return { ...deleteRiderAccount(r), self_deleted: true };
}
route('DELETE', '/api/v1/riders/me', deleteOwnRiderAccount);
route('DELETE', '/riders/me', deleteOwnRiderAccount);

function adminDriverAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    if (isProtectedAccount(params.id)) return { status: 403, error: 'protected_account' };
    const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', params.id);
    if (!d) return { status: 404, error: 'driver_not_found' };
    if (action === 'suspend' && body?.__empty_body) {
      return { status: 400, error: 'invalid_body' };
    }
    const reason = strictAdminReason(body);
    if (reason === null) return { status: 400, error: 'reason_invalid' };
    if (action === 'verify') {
      const verified = body.verified === false ? 0 : 1;
      run('UPDATE drivers SET verified=?, tier=?, updated_at=? WHERE id=?',
        verified, verified ? 'verified' : d.tier, nowIso(), d.id);
    } else if (action === 'suspend') {
      if (d.status === 'suspended') return { status: 409, error: 'already_suspended', driver: adminDriver(d) };
      run("UPDATE drivers SET status='suspended', held=0, status_reason=?, online=0, updated_at=? WHERE id=?",
        reason, nowIso(), d.id);
      passPendingOffers(d.id, 'driver_suspended');
      endAssignedNotBoardedTrips(d.id);
      emitToAdmins({ type: 'driver.suspended', driver_id: d.id });
    } else if (action === 'pending') {
      // تعليق: back to pending review. held=1 marks it as an admin hold on
      // an existing captain, not a fresh application.
      if (d.status === 'pending' && d.held) return { status: 409, error: 'already_pending', driver: adminDriver(d) };
      if (d.status === 'pending') return { status: 409, error: 'already_pending', driver: adminDriver(d) };
      run("UPDATE drivers SET status='pending', held=1, status_reason=?, online=0, updated_at=? WHERE id=?",
        reason, nowIso(), d.id);
      passPendingOffers(d.id, 'driver_held');
      endAssignedNotBoardedTrips(d.id);
      emitToAdmins({ type: 'driver.held', driver_id: d.id });
    } else if (action === 'approve') {
      if (d.status !== 'pending') return { status: 409, error: 'not_pending', driver: adminDriver(d) };
      run("UPDATE drivers SET status='approved', held=0, status_reason='', reject_reason='', updated_at=? WHERE id=?", nowIso(), d.id);
      // Approval starts the free first month (device-bound captains).
      ensureCaptainOffer(row('SELECT * FROM drivers WHERE id=?', d.id),
        auth.subjectId || 'admin');
      emitToAdmins({ type: 'driver.approved', driver_id: d.id });
    } else if (action === 'reject') {
      if (d.status !== 'pending') return { status: 409, error: 'not_pending', driver: adminDriver(d) };
      run("UPDATE drivers SET status='rejected', held=0, reject_reason=?, online=0, updated_at=? WHERE id=?",
        reason, nowIso(), d.id);
      emitToAdmins({ type: 'driver.rejected', driver_id: d.id });
    } else if (action === 'activate') {
      if (d.status === 'approved') return { status: 409, error: 'already_active', driver: adminDriver(d) };
      run("UPDATE drivers SET status='approved', held=0, status_reason='', reject_reason='', updated_at=? WHERE id=?", nowIso(), d.id);
      ensureCaptainOffer(row('SELECT * FROM drivers WHERE id=?', d.id),
        auth.subjectId || 'admin');
      emitToAdmins({ type: 'driver.activated', driver_id: d.id });
    } else if (action === 'delete') {
      return deleteDriverAccount(d);
    }
    return { driver: adminDriver(row('SELECT * FROM drivers WHERE id=?', d.id)) };
  };
}
for (const action of ['verify', 'suspend', 'pending', 'activate', 'approve', 'reject', 'delete']) {
  route('POST', `/api/v1/admin/drivers/:id/${action}`, adminDriverAction(action));
  route('POST', `/admin/drivers/:id/${action}`, adminDriverAction(action));
}
// Admin applications queue «طلبات الكباتن»: pending captain applications +
// pending vehicle-change requests, each reviewed per person.
function adminApplications(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const applications = all(
    "SELECT * FROM drivers WHERE is_demo=0 AND status='pending' ORDER BY created_at").map(adminDriver);
  const vehicleChanges = all(
    `SELECT v.*, d.name AS driver_name, d.phone AS driver_phone, d.tier AS driver_tier,
            d.verified AS driver_verified, d.vehicle_type_key AS driver_current_vehicle_type_key
       FROM vehicle_change_requests v JOIN drivers d ON d.id = v.driver_id
      WHERE v.status='pending' ORDER BY v.created_at`).map(vehicleChangeView);
  return { applications, vehicle_changes: vehicleChanges,
    counts: { applications: applications.length, vehicle_changes: vehicleChanges.length,
      total: applications.length + vehicleChanges.length } };
}
route('GET', '/api/v1/admin/applications', adminApplications);
route('GET', '/admin/applications', adminApplications);

function adminVehicleChangeAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const vc = row('SELECT * FROM vehicle_change_requests WHERE id=?', params.id);
    if (!vc) return { status: 404, error: 'vehicle_change_not_found' };
    if (vc.status !== 'pending') {
      return { status: 409, error: 'not_pending', vehicle_change: vehicleChangeView(vc) };
    }
    const d = row('SELECT * FROM drivers WHERE id=? AND is_demo=0', vc.driver_id);
    if (!d) return { status: 404, error: 'driver_not_found' };
    if (action === 'approve' && isRetiredVehicleType(vc.to_vehicle_type_key)) {
      // A pending change INTO a retired type can only be rejected now;
      // the request row itself is preserved readable in the queue.
      return { status: 409, error: 'vehicle_type_retired', vehicle_change: vehicleChangeView(vc) };
    }
    if (action === 'reject') {
      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
      run(`UPDATE vehicle_change_requests SET status='rejected', reject_reason=?,
             reviewed_at=?, updated_at=? WHERE id=?`, reason, nowIso(), nowIso(), vc.id);
      emitToAdmins({ type: 'vehicle_change.rejected', vehicle_change_id: vc.id, driver_id: d.id });
      return { vehicle_change: vehicleChangeView(row('SELECT * FROM vehicle_change_requests WHERE id=?', vc.id)),
        driver: adminDriver(d) };
    }
    // Approve: another account of the same phone may already hold the target
    // type (one account per vehicle) — that is a conflict, never a merge.
    const conflict = row(
      'SELECT id FROM drivers WHERE phone=? AND vehicle_type_key=? AND is_demo=0 AND id<>?',
      d.phone, vc.to_vehicle_type_key, d.id);
    if (conflict) return { status: 409, error: 'vehicle_change_conflict', vehicle_change: vehicleChangeView(vc) };
    let vcDocs = {};
    try { vcDocs = JSON.parse(vc.documents_meta || '{}'); } catch { vcDocs = {}; }
    let oldDocs = {};
    try { oldDocs = JSON.parse(d.documents_meta || '{}'); } catch { oldDocs = {}; }
    // Badge: unverified tier never carries it; verified tier gets it only
    // when the admin explicitly grants it in this review (body.verified).
    const verified = vc.tier === 'verified' && body.verified === true ? 1 : 0;
    // Work mode follows the vehicle: kept when it still fits the new type
    // (motorcycle 'orders' -> tricycle 'orders'), else reset to the new
    // vehicle's default — never left incompatible.
    const nextWorkMode = workModeCompatible(driverWorkMode(d), vc.to_vehicle_type_key)
      ? driverWorkMode(d) : defaultWorkModeForVehicle(vc.to_vehicle_type_key);
    run(`UPDATE drivers SET vehicle_type_key=?, tier=?, verified=?, work_mode=?,
           vehicle_model=?, plate=?, documents_meta=?, updated_at=? WHERE id=?`,
      vc.to_vehicle_type_key, vc.tier, verified, nextWorkMode,
      vc.vehicle_model || d.vehicle_model, vc.plate || d.plate,
      JSON.stringify({ ...oldDocs, vehicle_change: vcDocs }), nowIso(), d.id);
    run(`UPDATE vehicle_change_requests SET status='approved', reject_reason='',
           reviewed_at=?, updated_at=? WHERE id=?`, nowIso(), nowIso(), vc.id);
    emitToAdmins({ type: 'vehicle_change.approved', vehicle_change_id: vc.id, driver_id: d.id });
    return { vehicle_change: vehicleChangeView(row('SELECT * FROM vehicle_change_requests WHERE id=?', vc.id)),
      driver: adminDriver(row('SELECT * FROM drivers WHERE id=?', d.id)) };
  };
}
for (const action of ['approve', 'reject']) {
  route('POST', `/api/v1/admin/vehicle-changes/:id/${action}`, adminVehicleChangeAction(action));
  route('POST', `/admin/vehicle-changes/:id/${action}`, adminVehicleChangeAction(action));
}

function adminListRiders(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const riders = all('SELECT * FROM riders ORDER BY created_at').map(adminRiderView);
  return { riders };
}
route('GET', '/api/v1/admin/riders', adminListRiders);
route('GET', '/admin/riders', adminListRiders);
function adminRiderView(r) {
  if (!r) return null;
  return { ...riderView(r), trips_count: row('SELECT COUNT(*) AS c FROM trips WHERE rider_id=?', r.id).c,
    photos: photoMetaList('rider', r.id),
    offer: adminOfferViewFor('rider', r) };
}
function adminRiderAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    if (isProtectedAccount(params.id)) return { status: 403, error: 'protected_account' };
    const r = row('SELECT * FROM riders WHERE id=?', params.id);
    if (!r) return { status: 404, error: 'rider_not_found' };
    if (action === 'suspend' && body?.__empty_body) {
      return { status: 400, error: 'invalid_body' };
    }
    const reason = strictAdminReason(body);
    if (reason === null) return { status: 400, error: 'reason_invalid' };
    if (action === 'suspend') {
      if (r.status === 'suspended') return { status: 409, error: 'already_suspended', rider: adminRiderView(r) };
      run("UPDATE riders SET status='suspended', status_reason=?, updated_at=? WHERE id=?", reason, nowIso(), r.id);
      emitToAdmins({ type: 'rider.suspended', rider_id: r.id });
    } else if (action === 'pending') {
      if (r.status === 'pending') return { status: 409, error: 'already_pending', rider: adminRiderView(r) };
      run("UPDATE riders SET status='pending', status_reason=?, updated_at=? WHERE id=?", reason, nowIso(), r.id);
      emitToAdmins({ type: 'rider.held', rider_id: r.id });
    } else if (action === 'activate') {
      if (r.status === 'active') return { status: 409, error: 'already_active', rider: adminRiderView(r) };
      run("UPDATE riders SET status='active', status_reason='', updated_at=? WHERE id=?", nowIso(), r.id);
      emitToAdmins({ type: 'rider.activated', rider_id: r.id });
    } else if (action === 'delete') {
      return deleteRiderAccount(r);
    }
    return { rider: adminRiderView(row('SELECT * FROM riders WHERE id=?', r.id)) };
  };
}
for (const action of ['suspend', 'pending', 'activate', 'delete']) {
  route('POST', `/api/v1/admin/riders/:id/${action}`, adminRiderAction(action));
  route('POST', `/admin/riders/:id/${action}`, adminRiderAction(action));
}

// ---------- captain complaint about a rider: admin queue + actions ----------
// The queue is captain complaints that report a rider (target derived from
// his trip) plus rider_behavior rows that named no rider (admin can only
// dismiss those — actions refuse honestly). Actions, per complaint:
//   block-pair     — this captain never gets this rider again (dispatch
//                    excludes the pair; a pending offer between them passes
//                    to the next captain). Rider + captain otherwise normal.
//   suspend-rider  — rider status=suspended with reason; ordering blocked;
//                    his pre-boarded active trips are cancelled honestly
//                    (a boarded trip is left to finish). Sessions stay so
//                    he sees the reason in the app.
//   delete-ban-rider — account deleted (anonymized history, sessions dead)
//                    AND his normalised phone goes on rider_phone_bans:
//                    register/login/OTP as a rider are refused phone_banned
//                    forever until an admin unbans. Captain role unaffected.
//   dismiss        — close with no action.   unblock-pair — undo block-pair.
// Every action: complaint status/resolution updated, admin_audit row
// (who/action/payload incl. complaint + captain + rider + reason), WS
// complaint.resolved to admins, push to the captain (no rider phone in it).
// There is NO rider rating in any of this — text complaint, admin decision.
function adminQueueComplaintView(c) {
  const view = complaintView(c, { admin: true });
  const rider = c.target_rider_id
    ? row('SELECT id, name, phone, status, status_reason, created_at FROM riders WHERE id=?',
        c.target_rider_id) : null;
  const captain = c.driver_id
    ? row('SELECT id, name, phone, status, vehicle_type_key FROM drivers WHERE id=? AND is_demo=0',
        c.driver_id) : null;
  const trip = c.trip_id
    ? row(`SELECT id, kind, status, vehicle_type_key, from_name, to_name, fare,
                  created_at FROM trips WHERE id=?`, c.trip_id) : null;
  const phone = rider?.phone || c.target_rider_phone || '';
  return { ...view,
    rider: rider ? { ...rider, exists: true,
        trips_count: row('SELECT COUNT(*) AS c FROM trips WHERE rider_id=?', rider.id).c }
      : (c.target_rider_id ? { id: c.target_rider_id, name: c.target_rider_name || '',
          phone, exists: false, status: 'deleted' } : null),
    captain: captain ? { ...captain, exists: true }
      : (c.driver_id ? { id: c.driver_id, name: c.source_name || '',
          phone: c.source_phone || '', exists: false } : view.captain),
    trip: trip || null,
    pair_blocked: complaintPairBlocked(c.driver_id, c.target_rider_id),
    phone_banned: !!riderPhoneBan(normalizeEgyptianPhone(phone) || phone),
    complaints_about_rider: c.target_rider_id
      ? row(`SELECT COUNT(*) AS c FROM complaints
             WHERE source_role='captain' AND target_rider_id=?`, c.target_rider_id).c : 0 };
}
const CAPTAIN_QUEUE_WHERE =
  "source_role='captain' AND (target_rider_id IS NOT NULL OR type='rider_behavior')";
function adminCaptainComplaintQueue(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const status = req.query.status === undefined ? 'received' : req.query.status;
  if (!['received', 'resolved', 'dismissed', 'all'].includes(status)) {
    return { status: 400, error: 'bad_status', statuses: ['received', 'resolved', 'dismissed', 'all'] };
  }
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(500, Math.floor(limitRaw)) : 100;
  const counts = { received: 0, resolved: 0, dismissed: 0, total: 0 };
  for (const r of all(`SELECT status, COUNT(*) AS c FROM complaints
                       WHERE ${CAPTAIN_QUEUE_WHERE} GROUP BY status`)) {
    if (r.status in counts) counts[r.status] = r.c;
    counts.total += r.c;
  }
  let sql = `SELECT * FROM complaints WHERE ${CAPTAIN_QUEUE_WHERE}`;
  const p = [];
  if (status !== 'all') { sql += ' AND status=?'; p.push(status); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  p.push(limit);
  return { complaints: all(sql, ...p).map(adminQueueComplaintView), counts, status };
}
route('GET', '/api/v1/admin/captain-complaints', adminCaptainComplaintQueue);
route('GET', '/admin/captain-complaints', adminCaptainComplaintQueue);
route('GET', '/api/v1/admin/complaints/queue', adminCaptainComplaintQueue);
route('GET', '/api/v1/admin/captain-complaints/:id', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const c = row('SELECT * FROM complaints WHERE id=?', params.id);
  if (!c) return { status: 404, error: 'complaint_not_found' };
  if (c.source_role !== 'captain') return { status: 400, error: 'not_captain_complaint' };
  return { complaint: adminQueueComplaintView(c) };
});
function resolveCaptainComplaint(c, action, reason, auth, extra = {}) {
  const status = action === 'dismiss' ? 'dismissed' : 'resolved';
  run(`UPDATE complaints SET status=?, resolution_action=?, resolution_reason=?,
       reviewed_by=?, reviewed_at=? WHERE id=?`,
    status, action, reason, auth.subjectId || 'admin', nowIso(), c.id);
  const fresh = row('SELECT * FROM complaints WHERE id=?', c.id);
  logAdminAudit(auth.subjectId || 'admin', `captain_complaint.${action}`, {
    complaint_id: c.id, confirmation_number: c.confirmation_number,
    captain_id: c.driver_id, target_rider_id: c.target_rider_id,
    target_rider_phone: c.target_rider_phone || '', trip_id: c.trip_id,
    reason, ...extra });
  emitToAdmins({ type: 'complaint.resolved', action,
    complaint: adminQueueComplaintView(fresh) });
  if (c.driver_id) {
    const labels = { block_pair: 'اتحظر إن الراكب ده يوصلك تاني',
      unblock_pair: 'اتشال حظر الراكب ده عنك',
      suspend_rider: 'الإدارة وقّفت حساب الراكب',
      delete_ban_rider: 'الإدارة حذفت حساب الراكب وحظرت رقمه',
      dismiss: 'الإدارة راجعت الشكوى وقفلتها' };
    sendPush({ subjectRole: 'driver', subjectId: c.driver_id,
      title: 'شكوتك اتراجعت', body: labels[action] || 'الإدارة راجعت شكوتك' });
  }
  return fresh;
}
function cancelRiderPreBoardedTrips(riderId, offerStatus) {
  const active = all(`SELECT * FROM trips WHERE rider_id=?
    AND status IN ('requested','offered','accepted','en_route','arrived')`, riderId);
  const sharedDriverIds = new Set();
  for (const t of active) {
    if (t.kind === 'shared' && t.driver_id) sharedDriverIds.add(t.driver_id);
    run(`UPDATE trips SET status='cancelled', cancelled_by='admin', offer_status=?,
           current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=? WHERE id=?`,
      offerStatus, nowIso(), t.id);
    syncCouponForTrip(getTrip(t.id));
    settleFreeTrip(getTrip(t.id), 'released');
    releaseAttachedPenalties(t.id);
    const fresh = getTrip(t.id);
    notifyTripEvent(fresh, 'المشوار اتلغى', 'الإدارة لغت المشوار ده. تواصل مع الإدارة لو محتاج مساعدة.');
    broadcastTrip(fresh);
  }
  for (const driverId of sharedDriverIds) refreshSharedGroup(driverId);
  return active.length;
}
function captainComplaintAction(action) {
  return (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const c = row('SELECT * FROM complaints WHERE id=?', params.id);
    if (!c) return { status: 404, error: 'complaint_not_found' };
    if (c.source_role !== 'captain') return { status: 400, error: 'not_captain_complaint' };
    const reason = adminReason(body);
    if (action === 'dismiss') {
      if (c.status !== 'received') {
        return { status: 409, error: 'complaint_already_closed',
          complaint: adminQueueComplaintView(c) };
      }
      const fresh = resolveCaptainComplaint(c, 'dismiss', reason, auth);
      return { action: 'dismiss', complaint: adminQueueComplaintView(fresh) };
    }
    if (!c.target_rider_id) {
      return { status: 409, error: 'complaint_has_no_target_rider',
        complaint: adminQueueComplaintView(c),
        note: 'الشكوى دي مش مربوطة براكب معين، فمفيش إجراء ضد راكب. اقفلها بـ dismiss أو اطلب من الكابتن شكوى مربوطة بالمشوار.' };
    }
    if (isProtectedAccount(c.target_rider_id)) {
      return { status: 403, error: 'protected_account' };
    }
    const rider = row('SELECT * FROM riders WHERE id=?', c.target_rider_id);
    if (action === 'block_pair' || action === 'unblock_pair') {
      if (!c.driver_id || !row('SELECT id FROM drivers WHERE id=? AND is_demo=0', c.driver_id)) {
        return { status: 409, error: 'captain_not_found', complaint: adminQueueComplaintView(c) };
      }
      if (!rider) {
        return { status: 409, error: 'rider_not_found', complaint: adminQueueComplaintView(c) };
      }
      const already = complaintPairBlocked(c.driver_id, rider.id);
      let offersPassed = 0;
      if (action === 'block_pair') {
        run(`INSERT INTO captain_rider_blocks (driver_id, rider_id, reason, complaint_id, created_by)
             VALUES (?,?,?,?,?)
             ON CONFLICT(driver_id, rider_id) DO UPDATE SET
               reason=excluded.reason, complaint_id=excluded.complaint_id,
               created_by=excluded.created_by`,
          c.driver_id, rider.id, reason, c.id, auth.subjectId || 'admin');
        // A pending offer between this exact pair passes on right now.
        const pending = all(`SELECT * FROM trips WHERE status='offered'
          AND current_offer_driver_id=? AND rider_id=?`, c.driver_id, rider.id);
        for (const t of pending) {
          run("UPDATE trips SET offer_status='pair_blocked', updated_at=? WHERE id=?",
            nowIso(), t.id);
          offerNextDriver(getTrip(t.id));
          offersPassed++;
        }
      } else {
        run('DELETE FROM captain_rider_blocks WHERE driver_id=? AND rider_id=?',
          c.driver_id, rider.id);
      }
      const fresh = resolveCaptainComplaint(c, action, reason, auth,
        { already_blocked: already, offers_passed: offersPassed });
      return { action, pair_blocked: action === 'block_pair',
        already_blocked: already, offers_passed: offersPassed,
        complaint: adminQueueComplaintView(fresh) };
    }
    if (action === 'suspend_rider') {
      if (!rider) {
        return { status: 409, error: 'rider_not_found', complaint: adminQueueComplaintView(c) };
      }
      const already = rider.status === 'suspended';
      if (!already) {
        run("UPDATE riders SET status='suspended', status_reason=?, updated_at=? WHERE id=?",
          reason, nowIso(), rider.id);
        emitToAdmins({ type: 'rider.suspended', rider_id: rider.id });
      }
      const cancelled = cancelRiderPreBoardedTrips(rider.id, 'rider_suspended');
      const fresh = resolveCaptainComplaint(c, 'suspend_rider', reason, auth,
        { already_suspended: already, active_trips_cancelled: cancelled });
      return { action, already_suspended: already, active_trips_cancelled: cancelled,
        rider: adminRiderView(row('SELECT * FROM riders WHERE id=?', rider.id)),
        complaint: adminQueueComplaintView(fresh) };
    }
    if (action === 'delete_ban_rider') {
      const phone = normalizeEgyptianPhone(rider?.phone || c.target_rider_phone || '');
      if (!phone) {
        return { status: 409, error: 'rider_phone_unknown', complaint: adminQueueComplaintView(c) };
      }
      const alreadyBanned = !!riderPhoneBan(phone);
      run(`INSERT INTO rider_phone_bans
             (phone, rider_id, rider_name, reason, complaint_id, banned_by, updated_at)
           VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(phone) DO UPDATE SET rider_id=excluded.rider_id,
             rider_name=excluded.rider_name, reason=excluded.reason,
             complaint_id=excluded.complaint_id, banned_by=excluded.banned_by,
             updated_at=excluded.updated_at`,
        phone, c.target_rider_id, rider?.name || c.target_rider_name || '',
        reason, c.id, auth.subjectId || 'admin', nowIso());
      const deleted = rider ? deleteRiderAccount(rider) : null;
      const fresh = resolveCaptainComplaint(c, 'delete_ban_rider', reason, auth,
        { phone, already_banned: alreadyBanned, deleted: !!deleted });
      return { action, deleted: !!deleted, already_deleted: !rider,
        banned: true, already_banned: alreadyBanned, phone,
        ban: row('SELECT * FROM rider_phone_bans WHERE phone=?', phone),
        anonymized_trips: deleted?.anonymized_trips ?? 0,
        complaint: adminQueueComplaintView(fresh) };
    }
    return { status: 400, error: 'bad_action' };
  };
}
const COMPLAINT_ACTION_ROUTES = {
  'block-pair': 'block_pair', 'unblock-pair': 'unblock_pair',
  'suspend-rider': 'suspend_rider', 'delete-ban-rider': 'delete_ban_rider',
  dismiss: 'dismiss',
};
for (const [slug, action] of Object.entries(COMPLAINT_ACTION_ROUTES)) {
  route('POST', `/api/v1/admin/captain-complaints/:id/${slug}`, captainComplaintAction(action));
  route('POST', `/admin/captain-complaints/:id/${slug}`, captainComplaintAction(action));
  route('POST', `/api/v1/admin/complaints/:id/${slug}`, captainComplaintAction(action));
}
route('POST', '/api/v1/admin/captain-complaints/:id/action', (req, params, body, auth) => {
  const wanted = String(body.action || '').replace(/-/g, '_');
  const action = Object.values(COMPLAINT_ACTION_ROUTES).includes(wanted) ? wanted : null;
  if (!action) {
    return { status: 400, error: 'bad_action',
      actions: Object.values(COMPLAINT_ACTION_ROUTES) };
  }
  return captainComplaintAction(action)(req, params, body, auth);
});
// Rider phone ban list: admin can see it and lift a ban (mistake / appeal).
// Unbanning does NOT resurrect the deleted account — the phone may simply
// register fresh as a rider again. Both are audited.
function adminListRiderPhoneBans(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return { bans: all('SELECT * FROM rider_phone_bans ORDER BY created_at DESC LIMIT 500') };
}
route('GET', '/api/v1/admin/rider-phone-bans', adminListRiderPhoneBans);
route('GET', '/admin/rider-phone-bans', adminListRiderPhoneBans);
function adminUnbanRiderPhone(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  let raw = params.phone;
  try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
  const phone = normalizeEgyptianPhone(raw);
  if (!phone) return { status: 400, error: 'invalid_phone' };
  const ban = riderPhoneBan(phone);
  if (!ban) return { status: 404, error: 'phone_not_banned', phone };
  run('DELETE FROM rider_phone_bans WHERE phone=?', phone);
  logAdminAudit(auth.subjectId || 'admin', 'rider_phone.unban',
    { phone, rider_id: ban.rider_id, complaint_id: ban.complaint_id,
      reason: adminReason(body) });
  emitToAdmins({ type: 'rider_phone.unbanned', phone });
  return { unbanned: true, phone,
    note: 'الحظر اتشال. الحساب المحذوف ما بيرجعش، الرقم يقدر يسجل راكب من جديد.' };
}
route('POST', '/api/v1/admin/rider-phone-bans/:phone/unban', adminUnbanRiderPhone);
route('POST', '/admin/rider-phone-bans/:phone/unban', adminUnbanRiderPhone);
route('DELETE', '/api/v1/admin/rider-phone-bans/:phone', adminUnbanRiderPhone);
// App-config (admin remote controls — fixed safe fields only, see
// src/app-config.js). Public read: apps need it before/without login
// (maintenance banner, sections, support contacts, min version), even with
// REQUIRE_AUTH=true. Writes are admin-token only, partial-merge, validated,
// audited, and broadcast to every socket as app_config_updated.
function appConfigWithOffers(publicView = false) {
  const payload = appConfigPayload();
  const offers = getOfferControls({ publicView });
  return { ...payload, config: { ...payload.config, offers }, offers };
}
route('GET', '/api/v1/app-config', () => appConfigWithOffers(true));
function adminGetAppConfig(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return appConfigWithOffers();
}
route('GET', '/api/v1/admin/app-config', adminGetAppConfig);
route('GET', '/admin/app-config', adminGetAppConfig);
function adminPutAppConfig(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  // Announcing a server migration redirects EVERY phone (and its tokens)
  // to a new address: owner-only, a helper must never hijack the fleet.
  if (body && body.server_migration !== undefined && !isOwner(auth)) {
    return { status: 403, error: 'owner_only' };
  }
  const captainMaintWas = getAppConfig().maintenance.captain.enabled;
  const migrationWas = getAppConfig().server_migration.new_address;
  const result = updateAppConfig(body, auth.subjectId || 'admin');
  if (result.error) return { status: 400, ...result };
  // Announcing a different new address starts a fresh migration round:
  // stats must describe this move, not a previous one.
  const migrationNow = result.config.server_migration.new_address;
  if (migrationNow && migrationNow !== migrationWas) resetMigrationRound();
  // Captain maintenance just turned ON: pending offers end honestly now
  // (no_driver) instead of hanging until their timeout — nobody may accept.
  let maintenancePassedOffers = 0;
  if (!captainMaintWas && result.config.maintenance.captain.enabled) {
    const pending = all("SELECT * FROM trips WHERE status='offered'");
    for (const t of pending) {
      run("UPDATE trips SET offer_status='maintenance', updated_at=? WHERE id=?",
        nowIso(), t.id);
      offerNextDriver(getTrip(t.id));
      maintenancePassedOffers++;
    }
  }
  broadcastAll({ type: 'app_config_updated',
    config: { ...result.config, offers: getOfferControls({ publicView: true }) },
    updated_at: result.updated_at });
  if (result.updated.includes('pricing')) {
    broadcastAll({ type: 'fares_updated', pricing: result.config.pricing,
      updated_at: result.updated_at });
  }
  return { config: { ...result.config, offers: getOfferControls() },
    offers: getOfferControls(), updated_at: result.updated_at,
    updated: result.updated, changes: result.changes,
    maintenance_passed_offers: maintenancePassedOffers };
}
route('PUT', '/api/v1/admin/app-config', adminPutAppConfig);
route('PUT', '/admin/app-config', adminPutAppConfig);
// Device registry for migration statistics (Saleh): each device migrates
// independently; rider/captain report "seen" on config fetch (throttled
// app-side) and confirm migration to the OLD server after a successful
// probe, before switching. No address field/UI in rider/captain — these
// are silent reports. Stats are admin-only, counts only.
function deviceReport(req, params, body, migrated) {
  // Public by design (pre-login migration stats): rate-limit per IP so
  // fake-device floods cannot pollute the counts or fill the registry.
  const rl = rateLimited(deviceReportLimiter, req.ip || '');
  if (rl) return rl;
  const parsed = parseDeviceId(req, body || {});
  if (parsed.error) return { status: 400, error: parsed.error };
  if (!parsed.deviceId) return { status: 400, error: 'device_id_required' };
  const appType = validAppType(body?.app);
  if (!appType) return { status: 400, error: 'app_invalid' };
  if (migrated) {
    const announced = getAppConfig().server_migration.new_address;
    if (!announced) return { status: 409, error: 'no_migration_announced' };
    if (body.new_address !== undefined && body.new_address !== announced) {
      return { status: 400, error: 'address_mismatch' };
    }
    deviceMigrated(parsed.deviceId, appType, announced);
  } else {
    deviceSeen(parsed.deviceId, appType);
  }
  return { ok: true };
}
route('POST', '/api/v1/devices/seen',
  (req, params, body) => deviceReport(req, params, body, false));
route('POST', '/api/v1/devices/migrated',
  (req, params, body) => deviceReport(req, params, body, true));
route('GET', '/api/v1/admin/migration-stats', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return { stats: migrationStats(),
    announced_address: getAppConfig().server_migration.new_address };
});
function adminAuditList(req, params, body, auth) {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return { audit: listAdminAudit(req.query.limit) };
}
route('GET', '/api/v1/admin/audit', adminAuditList);
route('GET', '/admin/audit', adminAuditList);
route('GET', '/api/v1/admin/settings', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  // sms_provider holds the owner's gateway API key: never in this dump,
  // only through the owner-only push-sms endpoints (masked) below.
  const rows = all("SELECT * FROM admin_settings WHERE key <> 'sms_provider'");
  return { settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) };
});
route('PUT', '/api/v1/admin/settings', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  // Fixed allowlist: only the two app-appearance configs. Arbitrary keys
  // could overwrite internal settings (e.g. ticket_prices_updated_at).
  const ALLOWED = ['rider.config', 'captain.config'];
  const keys = Object.keys(body);
  if (!keys.length) return { status: 400, error: 'no_settings_keys' };
  for (const k of keys) {
    if (!ALLOWED.includes(k)) return { status: 400, error: 'unknown_settings_key', field: k };
    const v = body[k];
    if (typeof v !== 'string' || v.length > 400000) {
      return { status: 400, error: 'settings_value_invalid', field: k };
    }
    let parsed;
    try { parsed = JSON.parse(v); } catch { return { status: 400, error: 'settings_not_json', field: k }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 400, error: 'settings_not_object', field: k };
    }
  }
  for (const k of keys) {
    run(`INSERT INTO admin_settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, k, body[k], nowIso());
  }
  emitToAdmins({ type: 'admin.settings_changed', keys });
  return { updated: keys };
});
// ---------- Push (FCM) + SMS provider: honest status, owner config ----
// Status is admin-visible and says exactly what is missing; changing the
// SMS gateway (endpoint/key/sender) is OWNER-only, the key is stored
// server-side and only ever returned masked, and a test send reports the
// provider's real answer. FCM credentials come from the server
// environment only (FCM_* — never entered here, never shown).
function pushSmsStatus() {
  const tokens = row('SELECT COUNT(*) AS c FROM push_tokens').c;
  return { fcm: { ...fcmStatus(), registered_devices: tokens }, otp: otpStatus() };
}
route('GET', '/api/v1/admin/push-sms/status', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  return pushSmsStatus();
});
route('PUT', '/api/v1/admin/push-sms/sms', (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  const r = setSmsConfig(body || {});
  if (r.error) return { status: 400, error: r.error };
  logAdminAudit('owner', 'sms_provider.update',
    { endpoint: r.status.endpoint, sender: r.status.sender,
      enabled: r.status.enabled, key_set: r.status.key_set });
  return pushSmsStatus();
});
route('POST', '/api/v1/admin/push-sms/sms/test', async (req, params, body, auth) => {
  if (!isOwner(auth)) return { status: 403, error: 'owner_only' };
  const phone = normalizeEgyptianPhone(body.phone);
  if (!phone) return { status: 400, error: 'invalid_phone' };
  const r = await sendSms(phone, 'رسالة تجربة من بُراق — لو وصلتك، بوابة الرسائل شغالة.');
  logAdminAudit('owner', 'sms_provider.test', { phone, sent: r.sent, reason: r.reason || '' });
  return r.sent ? { sent: true, phone } : { status: 503, error: r.reason, sent: false, phone };
});
route('PUT', '/api/v1/admin/regions/:id', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const r = row('SELECT * FROM regions WHERE id=?', params.id);
  if (!r) return { status: 404, error: 'region_not_found' };
  if (body.cascade !== undefined && typeof body.cascade !== 'boolean') {
    return { status: 400, error: 'invalid_boolean', field: 'cascade' };
  }
  const newActive = body.is_active === undefined ? r.is_active : boolField(body.is_active);
  const newPilot = body.is_pilot === undefined ? r.is_pilot : boolField(body.is_pilot);
  if (newActive === null || newPilot === null) return { status: 400, error: 'invalid_boolean' };
  let nameAr = null;
  if (body.name_ar !== undefined) {
    nameAr = cleanText(body.name_ar, 120);
    if (!nameAr) return { status: 400, error: 'name_required' };
    const dup = row(`SELECT id FROM regions WHERE kind=? AND name_ar=? AND id<>?
      AND IFNULL(parent_id,'')=IFNULL(?,'')`, r.kind, nameAr, r.id, r.parent_id);
    if (dup) return { status: 409, error: 'region_already_exists', region_id: dup.id };
  }
  run('UPDATE regions SET is_active=?, is_pilot=?, name_ar=COALESCE(?, name_ar) WHERE id=?',
    newActive, newPilot, nameAr, r.id);
  // Activating/deactivating a GOVERNORATE cascades to all its markazes in
  // one tap (Saleh's order: «تفعيل القاهرة كلها» must not mean tapping every
  // markaz/village). Individual markaz toggles still work on their own.
  // body.cascade === false opts out (rename/pilot-only edits never cascade).
  let cascaded = 0;
  if (r.kind === 'governorate' && body.is_active !== undefined && body.cascade !== false) {
    const before = row('SELECT COUNT(*) AS c FROM regions WHERE parent_id=? AND is_active<>?', r.id, newActive).c;
    run('UPDATE regions SET is_active=? WHERE parent_id=?', newActive, r.id);
    cascaded = before;
  }
  const region = row('SELECT * FROM regions WHERE id=?', r.id);
  const children = r.kind === 'governorate'
    ? all('SELECT * FROM regions WHERE parent_id=? ORDER BY name_ar', r.id) : [];
  return { region, cascaded, regions: [region, ...children] };
});
route('POST', '/api/v1/admin/regions', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const nameAr = cleanText(body.name_ar, 120);
  if (!nameAr) return { status: 400, error: 'name_required' };
  if (!['governorate', 'markaz'].includes(body.kind)) return { status: 400, error: 'bad_kind' };
  const parentId = body.parent_id || null;
  if (body.kind === 'markaz') {
    const parent = parentId ? row('SELECT * FROM regions WHERE id=?', parentId) : null;
    if (!parent || parent.kind !== 'governorate') return { status: 400, error: 'parent_not_found' };
  } else if (parentId) {
    return { status: 400, error: 'governorate_has_no_parent' };
  }
  if ((body.lat == null) !== (body.lng == null) ||
      (body.lat != null && !validCoords(body.lat, body.lng))) {
    return { status: 400, error: 'invalid_coordinates' };
  }
  const isActive = body.is_active === undefined ? 0 : boolField(body.is_active);
  const isPilot = body.is_pilot === undefined ? 0 : boolField(body.is_pilot);
  if (isActive === null || isPilot === null) return { status: 400, error: 'invalid_boolean' };
  if (body.id !== undefined && (typeof body.id !== 'string' || !/^[\w:.-]{1,80}$/.test(body.id))) {
    return { status: 400, error: 'region_id_invalid' };
  }
  const id = body.id || randomUUID();
  if (row('SELECT id FROM regions WHERE id=?', id)) return { status: 409, error: 'region_id_exists' };
  const dup = row(`SELECT id FROM regions WHERE kind=? AND name_ar=?
    AND IFNULL(parent_id,'')=IFNULL(?,'')`, body.kind, nameAr, parentId);
  if (dup) return { status: 409, error: 'region_already_exists', region_id: dup.id };
  run('INSERT INTO regions (id, kind, parent_id, name_ar, lat, lng, is_active, is_pilot) VALUES (?,?,?,?,?,?,?,?)',
    id, body.kind, parentId, nameAr,
    body.lat == null ? null : Number(body.lat), body.lng == null ? null : Number(body.lng),
    isActive, isPilot);
  return { status: 201, region: row('SELECT * FROM regions WHERE id=?', id) };
});
// Pricing fields shared by vehicle-type create/update. Explicit null clears
// a conventional bound; omitted fields keep their current values on update.
function validatePricingFields(body, existing = null) {
  const out = {
    flag_fall: existing ? existing.flag_fall : 0,
    per_km: existing ? existing.per_km : 0,
    pricing_mode: existing && existing.pricing_mode === 'conventional' ? 'conventional' : 'meter',
    conventional_min_egp: existing ? (existing.conventional_min_egp ?? null) : null,
    conventional_max_egp: existing ? (existing.conventional_max_egp ?? null) : null,
  };
  for (const key of ['flag_fall', 'per_km']) {
    if (body[key] !== undefined) {
      const n = parseMoney(body[key]);
      if (!Number.isFinite(n) || n < 0 || n > 100000) return { error: `${key}_invalid` };
      out[key] = +n.toFixed(2);
    }
  }
  if (body.pricing_mode !== undefined) {
    if (!['meter', 'conventional'].includes(body.pricing_mode)) return { error: 'pricing_mode_invalid' };
    out.pricing_mode = body.pricing_mode;
  }
  for (const key of ['conventional_min_egp', 'conventional_max_egp']) {
    if (body[key] !== undefined) {
      if (body[key] === null || body[key] === '') out[key] = null;
      else {
        const n = parseMoney(body[key]);
        if (!Number.isFinite(n) || n < 0 || n > 1000000) return { error: `${key}_invalid` };
        out[key] = +n.toFixed(2);
      }
    }
  }
  if (out.conventional_min_egp !== null && out.conventional_max_egp !== null &&
      out.conventional_min_egp > out.conventional_max_egp) {
    return { error: 'conventional_range_invalid' };
  }
  return { fields: out };
}
// seats/capacity are not stored columns (shared capacity derives from the
// vehicle key), but a present value must still be a sane integer —
// seats:"many" is a 400, never silently accepted-and-dropped.
function validateSeatsField(body) {
  for (const key of ['seats', 'capacity']) {
    if (body[key] !== undefined) {
      const n = parseMoney(body[key]);
      if (!Number.isInteger(n) || n < 1 || n > 200) return { error: `${key}_invalid` };
    }
  }
  return {};
}
function vehicleTypeView(vt) {
  if (!vt) return null;
  return { ...vt,
    pricing_mode: SHIPPING_KEYS.includes(vt.key) ? 'owner_quote'
      : vt.pricing_mode === 'conventional' ? 'conventional' : 'meter',
    fare_rule: SHIPPING_KEYS.includes(vt.key) ? 'owner_quote'
      : SHARED_KEYS.includes(vt.key) ? 'split_among_passengers' : 'meter_or_conventional',
    capacity: SHARED_KEYS.includes(vt.key) ? sharedCapacity(vt.key) : null,
    conventional_min_egp: vt.conventional_min_egp ?? null,
    conventional_max_egp: vt.conventional_max_egp ?? null };
}
route('PUT', '/api/v1/admin/vehicle-types/:id', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const vt = row('SELECT * FROM vehicle_types WHERE id=?', params.id);
  if (!vt) return { status: 404, error: 'vehicle_type_not_found' };
  if (isRetiredVehicleType(vt.key)) {
    return { status: 409, error: 'vehicle_type_retired', vehicle_type: vehicleTypeView(vt) };
  }
  const v = validatePricingFields(body || {}, vt);
  if (v.error) return { status: 400, error: v.error };
  const seatsV = validateSeatsField(body || {});
  if (seatsV.error) return { status: 400, error: seatsV.error };
  if (body.active !== undefined && boolField(body.active) === null) {
    return { status: 400, error: 'invalid_boolean', field: 'active' };
  }
  const f = v.fields;
  run(`UPDATE vehicle_types SET flag_fall=?, per_km=?, pricing_mode=?,
      conventional_min_egp=?, conventional_max_egp=?,
      active=COALESCE(?, active), fare_source='admin' WHERE id=?`,
    f.flag_fall, f.per_km, f.pricing_mode, f.conventional_min_egp, f.conventional_max_egp,
    body.active === undefined ? null : boolField(body.active), vt.id);
  const updated = vehicleTypeView(row('SELECT * FROM vehicle_types WHERE id=?', vt.id));
  broadcastAll({ type: 'fares_updated', vehicle_type: updated });
  return { vehicle_type: updated };
});
route('POST', '/api/v1/admin/vehicle-types', (req, params, body, auth) => {
  if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
  const key = cleanText(body.key, 40);
  if (!key || !/^[a-z0-9][a-z0-9-]*$/.test(key)) return { status: 400, error: 'vehicle_key_invalid' };
  if (isRetiredVehicleType(key)) return { status: 409, error: 'vehicle_type_retired' };
  const nameAr = cleanText(body.name_ar, 80);
  if (!nameAr) return { status: 400, error: 'name_required' };
  if (!['ride', 'shipping', 'shared'].includes(body.section)) {
    return { status: 400, error: 'bad_section' };
  }
  const regionId = body.region_id || null;
  if (regionId && !row('SELECT id FROM regions WHERE id=?', regionId)) {
    return { status: 400, error: 'region_not_found' };
  }
  const active = body.active === undefined ? 1 : boolField(body.active);
  if (active === null) return { status: 400, error: 'invalid_boolean', field: 'active' };
  const v = validatePricingFields(body || {});
  if (v.error) return { status: 400, error: v.error };
  const seatsV = validateSeatsField(body || {});
  if (seatsV.error) return { status: 400, error: seatsV.error };
  const f = v.fields;
  // UNIQUE(region_id,key) cannot see NULL-region duplicates — check explicitly.
  if (row(`SELECT id FROM vehicle_types WHERE key=?
      AND IFNULL(region_id,'')=IFNULL(?,'')`, key, regionId)) {
    return { status: 409, error: 'vehicle_type_already_exists' };
  }
  const id = randomUUID();
  run(`INSERT INTO vehicle_types (id, region_id, key, name_ar, section, flag_fall, per_km,
       pricing_mode, conventional_min_egp, conventional_max_egp, fare_source, active)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, regionId, key, nameAr, body.section, f.flag_fall, f.per_km,
    f.pricing_mode, f.conventional_min_egp, f.conventional_max_egp, 'admin', active);
  const created = vehicleTypeView(row('SELECT * FROM vehicle_types WHERE id=?', id));
  broadcastAll({ type: 'fares_updated', vehicle_type: created });
  return { status: 201, vehicle_type: created };
});

// Suggestions 11/12/14/15 routes (peak alerts, coupons, blocks, stats).
registerGrowthRoutes(route, { adminOnly, cleanText, cleanLongText, parseMoney,
  boolField, broadcastAll, emitToAdmins, getTrip, offerNextDriver,
  refreshSharedGroup, qusRegionId });
// Scheduled-cancel penalties: admin list/waive, rider's own, captain
// collection confirmation (credits his subscription).
registerPenaltyRoutes(route, { adminOnly, getTrip, publicTrip,
  authorizeDriverSelf, broadcastTrip, emitToAdmins });
// Captain monthly earnings ledger: own token only, archive months +
// fresh current month, penalty lines + subscription offset. No
// delete/reset endpoint — local view hiding never touches this truth.
registerLedgerRoutes(route, { driverFromAuth, subscriptionView });
// Real photos: authenticated upload (own photos only) + admin/uploader
// -only byte serving. Never a public route.
registerPhotoRoutes(route, { cleanText });
// Microbus lines (Saleh's redesign): captain/admin-defined route +
// stops, per-person distance fare, atomic seat booking, departure
// state machine, live location/progress to booked riders.
registerMicrobusRoutes(route, { adminOnly, cleanText, driverFromAuth,
  riderFromAuth, broadcastAll, emitToAdmins,
  emitToUser: (role, id, event) => {
    const msg = JSON.stringify(event);
    for (const ws of allSockets) {
      const wsRole = ws._role === 'captain' ? 'driver' : ws._role;
      if (wsRole === role && ws._subject === id && ws.readyState === 1) {
        ws.send(msg);
      }
    }
  } });

// ---------- HTTP server ----------
const server = createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, x-device-id', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'X-Content-Type-Options': 'nosniff' });
      return res.end();
    }
    const url = new URL(req.url, 'http://x');
    const found = matchRoute(req.method, url.pathname);
    if (found && found.malformed) return send(res, 400, { error: 'malformed_path' });
    if (!found) return send(res, 404, { error: 'not_found', path: url.pathname });
    let auth = authenticate(req);
    if (auth === null && PUBLIC_ROUTES.has(`${req.method} /${found.pattern.join('/')}`)) {
      // Public bootstrap route: no token (or a stale/invalid one) is fine.
      auth = { role: 'anonymous', subjectId: 'anonymous', via: 'public' };
    }
    if (auth === null) return send(res, 401, { error: 'unauthorized' });
    if (auth.via === 'permissive-pilot' && req.method !== 'GET') {
      console.log(`[auth] permissive pilot request: ${req.method} ${url.pathname} (no token)`);
    }
    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      ? await readBody(req, found.opts?.maxBodyBytes || MAX_BODY_BYTES) : {};
    const result = await found.handler({ ...req, headers: req.headers, socket: req.socket,
      ip: req.socket?.remoteAddress || '', query: Object.fromEntries(url.searchParams) },
      found.params, body, auth);
    if (result && result.__binary) {
      res.writeHead(result.status || 200, {
        'Content-Type': result.contentType || 'application/octet-stream',
        'Content-Length': result.__binary.length,
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, no-store',
        'Content-Disposition': 'inline' });
      return res.end(result.__binary);
    }
    if (result && typeof result.status === 'number' && result.error) return send(res, result.status, result);
    if (result && result.status && (result.status === 201 || result.status === 404 || result.status === 400 || result.status === 403 || result.status === 409 || result.status === 413 || result.status === 415)) {
      const { status, ...rest } = result;
      return send(res, status, rest);
    }
    return send(res, 200, result ?? {});
  } catch (e) {
    if (e.message === 'bad_json') return send(res, 400, { error: 'invalid_json' });
    if (e.message === 'invalid_body') return send(res, 400, { error: 'invalid_body' });
    if (e.message === 'body_too_large') return send(res, 413, { error: 'body_too_large' });
    console.error('[server] error', e);
    return send(res, 500, { error: 'internal_error' });
  }
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
// WS flood caps: connections per IP / per subject, messages per socket,
// chat messages per socket. A phone app uses 1 socket and a few msgs/min.
const wsMsgLimiter = createRateLimiter({
  max: envLimit('WS_MAX_MESSAGES_PER_MIN', 300), windowMs: 60000 });
const wsChatLimiter = createRateLimiter({
  max: envLimit('WS_CHAT_MAX_PER_MIN', 60), windowMs: 60000 });
let wsConnSeq = 0;
wss.on('connection', (ws, req) => {
  const wsIp = req.socket?.remoteAddress || '';
  const maxPerIp = envLimit('WS_MAX_CONNECTIONS_PER_IP', 100);
  let sameIp = 0;
  for (const other of allSockets) if (other._ip === wsIp) sameIp++;
  if (sameIp >= maxPerIp) { ws.close(4429, 'too_many_connections'); return; }
  ws._ip = wsIp; ws._connId = ++wsConnSeq;
  const url = new URL(req.url, 'http://x');
  const role = url.searchParams.get('role') || 'rider';
  const subjectId = url.searchParams.get('subject_id') || 'anon';
  ws._role = role; ws._subject = subjectId; ws._trips = new Set();
  // An oversized/malformed frame must kill only this socket, never the
  // whole server (unhandled ws 'error' crashed the process: trivial DoS).
  ws.on('error', () => { try { ws.terminate(); } catch { /* already gone */ } });
  // Unknown roles get nothing: previously any invented role bypassed the
  // rider/driver participant checks below.
  if (!['rider', 'driver', 'captain', 'admin'].includes(role)) {
    ws.close(4403, 'bad_role');
    return;
  }
  // Real accounts: a socket's identity comes from its session token, never
  // from a claimed subject_id. With REQUIRE_AUTH (default) rider/captain
  // sockets MUST present their token (query param — browser WebSocket
  // cannot set headers); the claimed subject must match it. The tokenless
  // legacy path exists only in explicit permissive-pilot mode.
  const given = url.searchParams.get('token') || '';
  if (role !== 'admin') {
    const wantRole = role === 'captain' ? 'driver' : role;
    if (given) {
      const rec = lookupToken(given);
      if (!rec || rec.role !== wantRole || rec.subject_id !== subjectId) {
        ws.close(4403, 'bad_token');
        return;
      }
    } else if (config.requireAuth) {
      ws.close(4403, 'token_required');
      return;
    }
  }
  if (role === 'admin') {
    const rec = given ? lookupToken(given) : null;
    const acctOk = rec && rec.role === 'admin' && (rec.subject_id === 'admin' ||
      row("SELECT id FROM admin_accounts WHERE id=? AND status='active'", rec.subject_id));
    const ok = (config.adminToken && given === config.adminToken) || acctOk;
    if (!ok) { ws.close(4403, 'admin_token_required'); return; }
    // Identity from the token, never the claimed subject_id: private
    // notifications/replies and owner disconnect target this id.
    ws._adminId = acctOk ? rec.subject_id : 'admin';
    ws._subject = ws._adminId;
    adminSockets.add(ws);
  }
  allSockets.add(ws);
  ws.on('message', (raw) => {
    if (!wsMsgLimiter.hit(`conn:${ws._connId}`).allowed) {
      ws.close(4429, 'message_flood'); return;
    }
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.trip_id !== undefined && typeof msg.trip_id !== 'string') return;
    if (msg.type === 'subscribe' && msg.trip_id) {
      const t = getTrip(msg.trip_id);
      if (!t) return;
      // A named rider/captain socket may only follow its own trip.
      if ((role === 'rider' && t.rider_id && subjectId !== t.rider_id) ||
          ((role === 'driver' || role === 'captain') &&
            subjectId !== t.driver_id && subjectId !== t.current_offer_driver_id)) {
        ws.send(JSON.stringify({ type: 'error', error: 'not_your_trip' }));
        return;
      }
      if (ws._trips.size >= 20 && !ws._trips.has(msg.trip_id)) return;
      if (!tripRooms.has(msg.trip_id)) tripRooms.set(msg.trip_id, new Set());
      tripRooms.get(msg.trip_id).add(ws);
      ws._trips.add(msg.trip_id);
      ws.send(JSON.stringify({ type: 'trip.updated', trip: publicTrip(t) }));
      // Joining the room = his app received the other side's messages.
      if (['rider', 'driver', 'captain'].includes(role)) {
        markChatReceipts(t, role === 'captain' ? 'driver' : role, subjectId);
      }
    }
    if ((msg.type === 'chat.delivered' || msg.type === 'chat.read') && msg.trip_id) {
      const t = getTrip(msg.trip_id);
      if (!t || !['rider', 'driver', 'captain'].includes(role)) return;
      if ((role === 'rider' && t.rider_id && subjectId !== t.rider_id) ||
          ((role === 'driver' || role === 'captain') &&
            subjectId !== t.driver_id && subjectId !== t.current_offer_driver_id)) return;
      const ids = Array.isArray(msg.message_ids)
        ? msg.message_ids.filter((x) => typeof x === 'string').slice(0, 200)
        : (typeof msg.message_id === 'string' ? [msg.message_id] : null);
      markChatReceipts(t, role === 'captain' ? 'driver' : role, subjectId,
        { read: msg.type === 'chat.read', messageIds: ids });
    }
    if (msg.type === 'location' && msg.trip_id) {
      // Driver live location: only the trip's own captain, valid coords.
      const locTrip = getTrip(msg.trip_id);
      if (!locTrip || !msg.driver_id || subjectId !== msg.driver_id ||
          (locTrip.driver_id !== msg.driver_id &&
           locTrip.current_offer_driver_id !== msg.driver_id) ||
          !validCoords(msg.lat, msg.lng)) return;
      const locDriver = row('SELECT * FROM drivers WHERE id=? AND is_demo=0',
        msg.driver_id);
      // Suspended/pending captains emit no live location (the UPDATE
      // below already refused to store it; the emit must not lie either).
      if (!locDriver || locDriver.status !== 'approved') return;
      // Same fake-GPS guard as HTTP presence — WS was a silent bypass:
      // teleport/mock fixes stored + emitted with no admin alert.
      try {
        const anomalies = gpsAnomalies(
          locDriver.lat != null && locDriver.location_updated_at
            ? { lat: locDriver.lat, lng: locDriver.lng,
                atMs: Date.parse(locDriver.location_updated_at) }
            : null,
          { lat: Number(msg.lat), lng: Number(msg.lng),
            accuracy: msg.accuracy == null ? null : Number(msg.accuracy),
            mock: [msg.mock, msg.mock_location, msg.is_mock]
              .some((v) => v === true || v === 1 || v === 'true') });
        for (const alert of recordGpsAlerts(locDriver, anomalies)) {
          emitToAdmins({ type: 'security.alert', alert });
        }
      } catch { /* guard must never break live location */ }
      const regionId = regionForCoords(Number(msg.lat), Number(msg.lng));
      run(`UPDATE drivers SET lat=?, lng=?, region_id=COALESCE(?, region_id),
           location_updated_at=?, updated_at=?
           WHERE id=? AND is_demo=0 AND status='approved'`,
        Number(msg.lat), Number(msg.lng), regionId, nowIso(), nowIso(), msg.driver_id);
      run('UPDATE drivers SET location_accuracy=? WHERE id=?',
        msg.accuracy == null ? null : Number(msg.accuracy), msg.driver_id);
      try { noteCaptainProximity(msg.driver_id, Number(msg.lat),
        Number(msg.lng),
        msg.accuracy == null ? null : Number(msg.accuracy)); } catch {}
      emitToTrip(msg.trip_id, { type: 'trip.location', trip_id: msg.trip_id,
        lat: Number(msg.lat), lng: Number(msg.lng), driver_id: msg.driver_id });
    }
    if (msg.type === 'chat' && msg.trip_id && msg.kind) {
      if (!wsChatLimiter.hit(`chat:${ws._connId}`).allowed) return;
      const chatTrip = getTrip(msg.trip_id);
      if (!chatTrip) return;
      if (!['text', 'voice', 'photo'].includes(msg.kind)) return;
      if ((role === 'rider' && chatTrip.rider_id && subjectId !== chatTrip.rider_id) ||
          ((role === 'driver' || role === 'captain') &&
            subjectId !== chatTrip.driver_id &&
            subjectId !== chatTrip.current_offer_driver_id)) {
        ws.send(JSON.stringify({ type: 'error', error: 'not_your_trip' }));
        return;
      }
      const chatBody = cleanLongText(msg.body, 2000);
      const chatMediaRaw = cleanText(msg.media_meta, 2000);
      if (chatBody === null || chatMediaRaw === null) return;
      const gate = chatPhotoGate(msg.kind,
        role === 'captain' ? 'driver' : role, subjectId,
        msg.photo_id, chatMediaRaw);
      if (gate.error) {
        ws.send(JSON.stringify({ type: 'error', error: gate.error }));
        return;
      }
      const chatMedia = gate.mediaMeta;
      const chatCfg = getAppConfig();
      if ((role === 'rider' && !chatCfg.rider_sections.chat) ||
          (role === 'driver' && !chatCfg.captain_sections.chat) ||
          (role === 'captain' && !chatCfg.captain_sections.chat)) {
        ws.send(JSON.stringify({ type: 'error', error: 'chat_disabled' }));
        return;
      }
      const id = randomUUID();
      run('INSERT INTO trip_messages (id, trip_id, sender_role, sender_id, kind, body, media_meta, photo_id) VALUES (?,?,?,?,?,?,?,?)',
        id, msg.trip_id, role === 'captain' ? 'driver' : role, subjectId, msg.kind, chatBody, chatMedia, gate.photoId);
      let m = row('SELECT * FROM trip_messages WHERE id=?', id);
      emitToTrip(msg.trip_id, { type: 'chat.message', trip_id: msg.trip_id, message: messageView(m) });
      const counterpart = counterpartInRoom(msg.trip_id, subjectId);
      if (counterpart) {
        markChatReceipts(chatTrip, counterpart.role, counterpart.id, { messageIds: [id] });
        m = row('SELECT * FROM trip_messages WHERE id=?', id);
      }
    }
  });
  ws.on('close', () => {
    for (const tid of ws._trips) tripRooms.get(tid)?.delete(ws);
    adminSockets.delete(ws);
    allSockets.delete(ws);
  });
  ws.send(JSON.stringify({ type: 'connected', role, version: VERSION }));
});

// Offer-timeout + scheduled-trip sweepers (persisted timestamps =>
// restart-safe: a booking whose time passed while the server was down
// dispatches on the first sweep after boot).
sweepExpiredOffers();
sweepScheduledTrips();
setInterval(() => { sweepExpiredOffers(); sweepScheduledTrips(); sweepAwaitingConfirmations(); sweepProximityArrivals(); },
  config.offerSweepMs).unref();
// Rolling rating (recent trips) is the headline rating now: recompute
// stored driver ratings once at boot so existing captains switch over
// without waiting for their next rating.
for (const d of all('SELECT DISTINCT driver_id FROM trip_ratings')) {
  refreshDriverRating(d.driver_id);
}

// Peak-alert transitions (suggestion 11): one WS broadcast when an alert
// window opens and one when the peak starts; primed silently at boot.
ensurePeakSeed(qusRegionId());
checkPeakTransitions(broadcastAll, qusRegionId());
setInterval(() => checkPeakTransitions(broadcastAll, qusRegionId()),
  60 * 1000).unref();

// Metro fare daily check (admin approval before publish). First check
// shortly after boot only if the last one is >24h old / never ran.
if (process.env.METRO_PRICE_CHECK !== 'off') {
  const DAY = 24 * 60 * 60 * 1000;
  setTimeout(() => {
    let lastAt = 0;
    try { lastAt = Date.parse(JSON.parse(settingGet('metro_check_last') || 'null')?.checked_at || '') || 0; } catch {}
    if (Date.now() - lastAt >= DAY) checkMetroPrices('daily').catch(() => {});
  }, 60 * 1000).unref();
  setInterval(() => { checkMetroPrices('daily').catch(() => {}); }, DAY).unref();
}

// Slow-loris / idle-connection bounds (a phone on weak data still fits).
server.headersTimeout = 15000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;
server.maxConnections = 1000;
server.listen(config.port, config.host, () => {
  console.log(`[buraq] server ${VERSION} listening on http://${config.host}:${config.port}`);
  console.log(`[buraq] public base URL: ${config.publicBaseUrl}`);
  console.log(`[buraq] database: ${config.dbPath}`);
  console.log(`[buraq] auth required: ${config.requireAuth} | dev OTP: ${config.allowDevOtp}`);
  console.log('[buraq] real drivers only (no demo data); placeholder fares until admin sets them; SMS/push stubbed. See README.md.');
});
