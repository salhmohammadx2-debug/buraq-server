// Suggestions 11 / 12 / 14 / 15 (Saleh, 2026-12-13):
//   11 peak-time demand alerts — admin-configurable patterns (Qus defaults
//      seeded once, fully editable) + a REAL live demand snapshot.
//   12 discount coupons — admin CRUD, redemption rules (first-ride,
//      per-rider/total limits, validity window, min fare, kind/vehicle/
//      region scope), applied to the cash fare. The trip's `fare` stays
//      the GROSS price (meter floor intact); discount_egp/payable_egp say
//      what the rider actually pays. A hold is reserved at creation,
//      redeemed on completion, released on cancel/no_driver — a released
//      hold never burns a limit or first-ride eligibility.
//   14 mutual block rider<->captain — either side blocks; dispatch,
//      availability and shared matching exclude the pair BOTH ways.
//   15 admin statistics — demand by Cairo hour/day, place, section/kind,
//      vehicle, region, status, revenue and coupon/block totals.
// Suggestions 9, 10, 13 are EXCLUDED by Saleh and are not implemented here.
import { randomUUID } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';
import { config } from './config.js';
import { createRateLimiter, envLimit } from './rate-limit.js';
// Coupon-code enumeration: validate is an oracle (exists? discount?), so
// guessing codes is rate-limited per rider+IP.
const couponValidateLimiter = createRateLimiter({
  max: envLimit('COUPON_VALIDATE_MAX_PER_MIN', 30), windowMs: 60000 });

export const TRIP_KINDS = ['ride', 'shipping', 'order', 'shared'];
export const SECTION_LABELS_AR = {
  ride: 'مشاوير', order: 'أوردرات', shipping: 'شحن', shared: 'رحلات مشتركة',
};
const round2 = (n) => n == null ? null : +Number(n).toFixed(2);
const parseJsonArr = (v, fallback = []) => {
  try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : fallback; }
  catch { return fallback; }
};
function audit(auth, action, payload) {
  try {
    run('INSERT INTO admin_audit (id, who, action, payload, ts) VALUES (?,?,?,?,?)',
      randomUUID(), (auth && auth.subjectId) || 'admin', action,
      JSON.stringify(payload || {}), nowIso());
  } catch { /* audit must never break the operation */ }
}
// Region scope (same rule as server.js): a governorate covers its
// markazes; a markaz also matches its parent governorate.
export function regionScopeIds(regionId) {
  if (!regionId) return null;
  const ids = [regionId];
  const self = row('SELECT parent_id FROM regions WHERE id=?', regionId);
  if (self && self.parent_id) ids.push(self.parent_id);
  for (const r of all('SELECT id FROM regions WHERE parent_id=?', regionId)) ids.push(r.id);
  return ids;
}
function regionMatches(patternRegionId, tripRegionId) {
  if (!patternRegionId) return true;
  if (!tripRegionId) return false;
  const scope = regionScopeIds(tripRegionId) || [];
  if (scope.includes(patternRegionId)) return true;
  const pScope = regionScopeIds(patternRegionId) || [];
  return pScope.includes(tripRegionId);
}

// ================= 14: mutual blocks =================
export function isBlockedPair(riderId, driverId) {
  if (!riderId || !driverId) return false;
  return !!row(`SELECT id FROM user_blocks WHERE
    (blocker_role='rider' AND blocker_id=? AND blocked_role='driver' AND blocked_id=?)
    OR (blocker_role='driver' AND blocker_id=? AND blocked_role='rider' AND blocked_id=?)`,
    riderId, driverId, driverId, riderId);
}
export function blockedDriverIdsForRider(riderId) {
  if (!riderId) return new Set();
  const ids = new Set();
  for (const r of all(`SELECT blocked_id AS id FROM user_blocks
      WHERE blocker_role='rider' AND blocker_id=? AND blocked_role='driver'`, riderId)) ids.add(r.id);
  for (const r of all(`SELECT blocker_id AS id FROM user_blocks
      WHERE blocker_role='driver' AND blocked_role='rider' AND blocked_id=?`, riderId)) ids.add(r.id);
  return ids;
}
function blockView(b, viewerRole) {
  // Names only — a phone number never crosses a block in either direction.
  let blockedName = '', vehicleTypeKey = null;
  if (b.blocked_role === 'driver') {
    const d = row('SELECT name, vehicle_type_key FROM drivers WHERE id=?', b.blocked_id);
    blockedName = d ? d.name : ''; vehicleTypeKey = d ? d.vehicle_type_key : null;
  } else {
    const r = row('SELECT name FROM riders WHERE id=?', b.blocked_id);
    blockedName = r ? r.name : '';
  }
  return { id: b.id, blocker_role: b.blocker_role, blocker_id: b.blocker_id,
    blocked_role: b.blocked_role, blocked_id: b.blocked_id,
    blocked_name: blockedName, vehicle_type_key: vehicleTypeKey,
    reason: b.reason || '', created_at: b.created_at,
    mine: viewerRole ? b.blocker_role === viewerRole : undefined };
}

// ================= 12: coupons =================
export function normalizeCouponCode(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c))
    .replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c))
    .trim().replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9_\-؀-ۿ]{3,32}$/.test(v) ? v : null;
}
function couponCounts(couponId) {
  const r = row(`SELECT
    SUM(CASE WHEN status IN ('reserved','redeemed') THEN 1 ELSE 0 END) AS used,
    SUM(CASE WHEN status='redeemed' THEN 1 ELSE 0 END) AS redeemed,
    SUM(CASE WHEN status='reserved' THEN 1 ELSE 0 END) AS reserved,
    SUM(CASE WHEN status='released' THEN 1 ELSE 0 END) AS released,
    COALESCE(SUM(CASE WHEN status='redeemed' THEN COALESCE(discount_egp,0) ELSE 0 END),0) AS discount_total
    FROM coupon_redemptions WHERE coupon_id=?`, couponId);
  return { used_count: r.used || 0, redeemed_count: r.redeemed || 0,
    reserved_count: r.reserved || 0, released_count: r.released || 0,
    discount_total_egp: round2(r.discount_total || 0) };
}
export function couponView(c, { admin = false } = {}) {
  if (!c) return null;
  const now = Date.now();
  const state = c.deleted_at ? 'deleted'
    : !c.is_active ? 'inactive'
    : c.starts_at && new Date(c.starts_at).getTime() > now ? 'not_started'
    : c.ends_at && new Date(c.ends_at).getTime() < now ? 'expired' : 'active';
  return { id: c.id, code: c.code, title_ar: c.title_ar || '',
    description_ar: c.description_ar || '',
    discount_type: c.discount_type, discount_value: c.discount_value,
    max_discount_egp: c.max_discount_egp ?? null,
    min_fare_egp: c.min_fare_egp ?? null,
    starts_at: c.starts_at ?? null, ends_at: c.ends_at ?? null,
    is_active: c.is_active ? 1 : 0, state,
    usage_limit_total: c.usage_limit_total ?? null,
    usage_limit_per_rider: c.usage_limit_per_rider,
    first_ride_only: c.first_ride_only ? 1 : 0,
    kinds: parseJsonArr(c.kinds, ['ride', 'order']),
    vehicle_type_keys: parseJsonArr(c.vehicle_type_keys),
    region_id: c.region_id ?? null,
    ...(admin ? { source: c.source || 'admin', deleted_at: c.deleted_at ?? null,
      ...couponCounts(c.id) } : {}),
    created_at: c.created_at, updated_at: c.updated_at };
}
// Discount math on a gross fare. Percent is capped by max_discount_egp;
// fixed never exceeds the fare. Payable never goes below zero.
export function discountFor(rules, fare) {
  if (fare == null || !Number.isFinite(Number(fare))) {
    return { discount_egp: null, payable_egp: null, pending_fare: true };
  }
  const gross = Math.max(0, round2(fare));
  let discount = rules.discount_type === 'percent'
    ? gross * Number(rules.discount_value) / 100
    : Number(rules.discount_value);
  if (rules.max_discount_egp != null) discount = Math.min(discount, Number(rules.max_discount_egp));
  discount = round2(Math.max(0, Math.min(discount, gross)));
  return { fare_before_discount_egp: gross, discount_egp: discount,
    payable_egp: round2(gross - discount), pending_fare: false };
}
// Validate a coupon for one rider/trip shape. Fare may be null (shipping
// owner-quote / shared split not final): min-fare is then deferred and
// re-checked when the fare lands (quote accept / completion).
export function validateCoupon({ code, riderId, kind, vehicleTypeKey, regionId,
    fare = null, excludeTripId = null }) {
  const normalized = normalizeCouponCode(code);
  if (!normalized) return { status: 400, error: 'coupon_code_invalid' };
  if (!riderId) return { status: 400, error: 'coupon_requires_rider',
    message: 'الكوبون يحتاج حساب راكب مسجل' };
  const c = row('SELECT * FROM coupons WHERE code=? AND deleted_at IS NULL', normalized);
  if (!c) return { status: 400, error: 'coupon_not_found', code: normalized };
  const now = Date.now();
  if (!c.is_active) return { status: 400, error: 'coupon_inactive', code: normalized };
  if (c.starts_at && new Date(c.starts_at).getTime() > now) {
    return { status: 400, error: 'coupon_not_started', code: normalized, starts_at: c.starts_at };
  }
  if (c.ends_at && new Date(c.ends_at).getTime() < now) {
    return { status: 400, error: 'coupon_expired', code: normalized, ends_at: c.ends_at };
  }
  const kinds = parseJsonArr(c.kinds, ['ride', 'order']);
  if (kind && kinds.length && !kinds.includes(kind)) {
    return { status: 400, error: 'coupon_kind_not_eligible', code: normalized, kinds };
  }
  const vehicles = parseJsonArr(c.vehicle_type_keys);
  if (vehicleTypeKey && vehicles.length && !vehicles.includes(vehicleTypeKey)) {
    return { status: 400, error: 'coupon_vehicle_not_eligible', code: normalized,
      vehicle_type_keys: vehicles };
  }
  if (c.region_id && regionId && !regionMatches(c.region_id, regionId)) {
    return { status: 400, error: 'coupon_region_not_eligible', code: normalized,
      region_id: c.region_id };
  }
  if (fare != null && c.min_fare_egp != null && Number(fare) < Number(c.min_fare_egp)) {
    return { status: 400, error: 'coupon_min_fare_not_met', code: normalized,
      min_fare_egp: c.min_fare_egp, fare_egp: round2(fare) };
  }
  const counts = couponCounts(c.id);
  if (c.usage_limit_total != null && counts.used_count >= c.usage_limit_total) {
    return { status: 400, error: 'coupon_usage_exhausted', code: normalized };
  }
  const mine = row(`SELECT COUNT(*) AS c FROM coupon_redemptions
    WHERE coupon_id=? AND rider_id=? AND status IN ('reserved','redeemed')
    AND (? IS NULL OR trip_id<>?)`, c.id, riderId, excludeTripId, excludeTripId).c;
  if (mine >= c.usage_limit_per_rider) {
    return { status: 400, error: 'coupon_per_rider_limit', code: normalized,
      usage_limit_per_rider: c.usage_limit_per_rider };
  }
  if (c.first_ride_only) {
    const completed = row(`SELECT COUNT(*) AS c FROM trips
      WHERE rider_id=? AND status='completed' AND (? IS NULL OR id<>?)`,
      riderId, excludeTripId, excludeTripId).c;
    if (completed > 0) {
      return { status: 400, error: 'coupon_first_ride_only', code: normalized,
        completed_trips: completed };
    }
  }
  return { coupon: c, code: normalized, ...discountFor(c, fare),
    min_fare_deferred: fare == null && c.min_fare_egp != null };
}
// The gross fare a coupon discounts on this trip: a shared seat discounts
// ONE passenger's share, never the whole vehicle total.
export function tripCouponBasisFare(t) {
  if (!t) return null;
  if (t.kind === 'shared') {
    if (t.total_fare != null && t.passenger_count > 0) {
      return round2(t.total_fare / t.passenger_count);
    }
    return t.fare ?? null;
  }
  return t.fare ?? null;
}
export function couponViewForTrip(t) {
  if (!t || !t.coupon_code) return null;
  const red = row('SELECT * FROM coupon_redemptions WHERE trip_id=?', t.id);
  const basis = tripCouponBasisFare(t);
  const rules = red || { discount_type: 'fixed', discount_value: 0 };
  const priced = discountFor(rules, basis);
  const belowMin = basis != null && rules.min_fare_egp != null &&
    basis < Number(rules.min_fare_egp);
  const active = ['reserved', 'redeemed'].includes(t.coupon_status);
  return { code: t.coupon_code, coupon_id: t.coupon_id ?? null,
    status: t.coupon_status || '',
    discount_type: rules.discount_type, discount_value: rules.discount_value,
    max_discount_egp: rules.max_discount_egp ?? null,
    min_fare_egp: rules.min_fare_egp ?? null,
    fare_before_discount_egp: basis,
    discount_egp: active && !belowMin ? priced.discount_egp : (basis == null ? null : 0),
    payable_egp: active && !belowMin ? priced.payable_egp : basis,
    fare_after_discount_egp: active && !belowMin ? priced.payable_egp : basis,
    pending_fare: basis == null, below_min_fare: !!belowMin, currency: 'EGP' };
}
// Persist discount/payable columns from the current fare (earnings +
// statistics read them; the trip view recomputes live regardless).
export function refreshTripDiscount(tripId) {
  const t = row('SELECT * FROM trips WHERE id=?', tripId);
  if (!t || !t.coupon_code) return null;
  const view = couponViewForTrip(t);
  run('UPDATE trips SET discount_egp=?, payable_egp=? WHERE id=?',
    view.discount_egp, view.payable_egp, tripId);
  const red = row('SELECT id FROM coupon_redemptions WHERE trip_id=?', tripId);
  if (red) {
    run(`UPDATE coupon_redemptions SET fare_egp=?, discount_egp=?, payable_egp=?
         WHERE id=? AND status='reserved'`,
      view.fare_before_discount_egp, view.discount_egp, view.payable_egp, red.id);
  }
  return view;
}
// Reserve a validated coupon on a just-created trip (snapshot the rules).
export function reserveCouponForTrip(trip, coupon) {
  const basis = tripCouponBasisFare(trip);
  const priced = discountFor(coupon, basis);
  run(`INSERT INTO coupon_redemptions (id, coupon_id, code, rider_id, trip_id,
      status, discount_type, discount_value, max_discount_egp, min_fare_egp,
      fare_egp, discount_egp, payable_egp) VALUES (?,?,?,?,?,'reserved',?,?,?,?,?,?,?)
    ON CONFLICT(trip_id) DO UPDATE SET coupon_id=excluded.coupon_id,
      code=excluded.code, rider_id=excluded.rider_id, status='reserved',
      discount_type=excluded.discount_type, discount_value=excluded.discount_value,
      max_discount_egp=excluded.max_discount_egp, min_fare_egp=excluded.min_fare_egp,
      fare_egp=excluded.fare_egp, discount_egp=excluded.discount_egp,
      payable_egp=excluded.payable_egp, redeemed_at=NULL, released_at=NULL,
      release_reason=''`,
    randomUUID(), coupon.id, coupon.code, trip.rider_id, trip.id,
    coupon.discount_type, coupon.discount_value, coupon.max_discount_egp ?? null,
    coupon.min_fare_egp ?? null, basis, priced.discount_egp, priced.payable_egp);
  run(`UPDATE trips SET coupon_id=?, coupon_code=?, coupon_status='reserved',
      discount_egp=?, payable_egp=? WHERE id=?`,
    coupon.id, coupon.code, priced.discount_egp, priced.payable_egp, trip.id);
  return couponViewForTrip(row('SELECT * FROM trips WHERE id=?', trip.id));
}
// Follow the trip lifecycle: completed -> redeemed (unless the final fare
// fell below the coupon's min fare, then released honestly); cancelled /
// no_driver -> released so the rider keeps his eligibility.
export function syncCouponForTrip(trip) {
  if (!trip || !trip.coupon_code) return null;
  const t = row('SELECT * FROM trips WHERE id=?', trip.id) || trip;
  if (!['reserved'].includes(t.coupon_status)) return couponViewForTrip(t);
  if (t.status === 'completed') {
    refreshTripDiscount(t.id);
    const view = couponViewForTrip(row('SELECT * FROM trips WHERE id=?', t.id));
    if (view.below_min_fare) {
      run(`UPDATE coupon_redemptions SET status='released', released_at=?,
          release_reason='below_min_fare'
          WHERE trip_id=? AND status='reserved'`, nowIso(), t.id);
      run(`UPDATE trips SET coupon_status='released', discount_egp=0,
          payable_egp=? WHERE id=? AND coupon_status='reserved'`,
        view.fare_before_discount_egp, t.id);
    } else {
      // Redeem exactly once: only a still-reserved hold can flip, so
      // hammering completion never re-burns or re-prices the coupon.
      run(`UPDATE coupon_redemptions SET status='redeemed', redeemed_at=?,
          fare_egp=?, discount_egp=?, payable_egp=?
          WHERE trip_id=? AND status='reserved'`,
        nowIso(), view.fare_before_discount_egp, view.discount_egp,
        view.payable_egp, t.id);
      run(`UPDATE trips SET coupon_status='redeemed'
           WHERE id=? AND coupon_status='reserved'`, t.id);
    }
  } else if (['cancelled', 'no_driver'].includes(t.status)) {
    run(`UPDATE coupon_redemptions SET status='released', released_at=?,
        release_reason=? WHERE trip_id=? AND status='reserved'`,
      nowIso(), t.status, t.id);
    run(`UPDATE trips SET coupon_status='released'
         WHERE id=? AND coupon_status='reserved'`, t.id);
  }
  return couponViewForTrip(row('SELECT * FROM trips WHERE id=?', t.id));
}
// Retry-offer after no_driver: re-hold the same coupon if still valid;
// if it no longer is, the trip proceeds at full fare and says so.
export function reactivateCouponForTrip(trip) {
  if (!trip || !trip.coupon_code || trip.coupon_status !== 'released') return null;
  const check = validateCoupon({ code: trip.coupon_code, riderId: trip.rider_id,
    kind: trip.kind, vehicleTypeKey: trip.vehicle_type_key,
    regionId: trip.region_id, fare: tripCouponBasisFare(trip),
    excludeTripId: trip.id });
  if (check.error) {
    run(`UPDATE trips SET coupon_id=NULL, coupon_code='', coupon_status='',
        discount_egp=NULL, payable_egp=NULL WHERE id=?`, trip.id);
    return { reactivated: false, error: check.error, code: trip.coupon_code };
  }
  const view = reserveCouponForTrip(
    row('SELECT * FROM trips WHERE id=?', trip.id), check.coupon);
  return { reactivated: true, coupon: view };
}

// ================= 11: peak-time demand alerts =================
const CAIRO_TZ = 'Africa/Cairo';
const cairoFmt = new Intl.DateTimeFormat('en-GB', { timeZone: CAIRO_TZ,
  weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const WEEKDAY_IDX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export function cairoParts(date = new Date()) {
  const parts = Object.fromEntries(
    cairoFmt.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24, minute = Number(parts.minute);
  return { date: `${parts.year}-${parts.month}-${parts.day}`,
    day_of_week: WEEKDAY_IDX[parts.weekday], hour, minute,
    minutes: hour * 60 + minute,
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}
const parseHHMM = (v) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof v === 'string' ? v.trim() : '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
export function peakPatternView(p) {
  if (!p) return null;
  return { id: p.id, name_ar: p.name_ar, message_ar: p.message_ar || '',
    region_id: p.region_id ?? null, kind: p.kind ?? null,
    vehicle_type_key: p.vehicle_type_key ?? null,
    days_of_week: parseJsonArr(p.days_of_week, [0, 1, 2, 3, 4, 5, 6]),
    start_time: p.start_time, end_time: p.end_time,
    lead_minutes: p.lead_minutes, level: p.level,
    is_active: p.is_active ? 1 : 0, source: p.source || 'admin',
    timezone: CAIRO_TZ, created_at: p.created_at, updated_at: p.updated_at };
}
// Default Qus patterns, seeded ONCE when the table is empty. These are
// editable starting patterns (school/work morning, midday, evening,
// Friday prayer) — NOT measured demand; the live demand snapshot beside
// them is the real data. The admin can edit/disable/delete every one.
let peakSeedChecked = false;
export function ensurePeakSeed(qusRegionId) {
  if (peakSeedChecked) return;
  peakSeedChecked = true;
  // Seeded once EVER: if the admin deletes every pattern, a restart must
  // not resurrect the defaults behind his back.
  if (row("SELECT value FROM admin_settings WHERE key='peak_defaults_seeded'")) return;
  run(`INSERT INTO admin_settings (key, value, updated_at)
       VALUES ('peak_defaults_seeded', '1', ?)
       ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at`,
    nowIso());
  if (row('SELECT COUNT(*) AS c FROM peak_patterns').c) return;
  const qus = qusRegionId || null;
  const defaults = [
    ['ذروة الصبح — مدارس وشغل قوص', 'طلبات كتير متوقعة في قوص الصبح. الكباتن: اتصلوا بدري، والركاب: اطلبوا قبل معادكم بشوية.',
      [0, 1, 2, 3, 4], '06:45', '09:00', 45, 'high'],
    ['ذروة الضهر قوص', 'زحمة طلبات حوالين الضهر في قوص — ممكن الانتظار يطول شوية.',
      [0, 1, 2, 3, 4, 6], '12:00', '14:30', 30, 'info'],
    ['ذروة المسا قوص', 'طلبات المسا في قوص بتزيد — الكباتن المتصلين بيفرقوا جداً دلوقتي.',
      [0, 1, 2, 3, 4, 5, 6], '17:00', '20:30', 45, 'high'],
    ['ذروة صلاة الجمعة قوص', 'حركة كبيرة حوالين صلاة الجمعة في قوص.',
      [5], '11:30', '13:30', 30, 'info'],
  ];
  for (const [name, message, days, start, end, lead, level] of defaults) {
    run(`INSERT INTO peak_patterns (id, name_ar, message_ar, region_id, kind,
        vehicle_type_key, days_of_week, start_time, end_time, lead_minutes,
        level, is_active, source) VALUES (?,?,?,?,NULL,NULL,?,?,?,?,?,1,'default_qus')`,
      randomUUID(), name, message, qus, JSON.stringify(days), start, end, lead, level);
  }
}
// Where a pattern stands right now (Cairo wall clock, week-cycle math so
// overnight windows and lead time wrap correctly).
export function peakPatternState(p, now = new Date()) {
  const cp = cairoParts(now);
  const start = parseHHMM(p.start_time), end = parseHHMM(p.end_time);
  if (start == null || end == null) return null;
  const duration = (end - start + 1440) % 1440 || 1440;
  const lead = Math.max(0, Number(p.lead_minutes) || 0);
  const days = parseJsonArr(p.days_of_week, [0, 1, 2, 3, 4, 5, 6]);
  const nowAbs = cp.day_of_week * 1440 + cp.minutes;
  const WEEK = 7 * 1440;
  let best = null;
  for (const day of days) {
    const startAbs = day * 1440 + start;
    const sinceAlert = ((nowAbs - (startAbs - lead)) % WEEK + WEEK) % WEEK;
    const untilStart = ((startAbs - nowAbs) % WEEK + WEEK) % WEEK;
    const cand = sinceAlert < lead + duration
      ? { phase: sinceAlert < lead ? 'alerting' : 'in_peak',
          starts_in_minutes: sinceAlert < lead ? lead - sinceAlert : 0,
          ends_in_minutes: lead + duration - sinceAlert,
          alert_ends_in_minutes: lead + duration - sinceAlert }
      : { phase: 'upcoming', starts_in_minutes: untilStart,
          ends_in_minutes: untilStart + duration,
          alert_starts_in_minutes: Math.max(0, untilStart - lead) };
    if (!best || (cand.phase !== 'upcoming' && best.phase === 'upcoming') ||
        (cand.phase === 'upcoming' && best.phase === 'upcoming' &&
         cand.starts_in_minutes < best.starts_in_minutes)) best = cand;
  }
  return best;
}
// Real demand right now: recent + waiting trips vs online fresh captains.
export function demandSnapshot({ regionId = null, kind = null,
    vehicleTypeKey = null } = {}) {
  const scope = regionScopeIds(regionId);
  const scopeSql = scope ? ` AND region_id IN (${scope.map(() => '?').join(',')})` : '';
  const scopeParams = scope || [];
  const kindSql = kind ? ' AND kind=?' : '';
  const kindParams = kind ? [kind] : [];
  const vehSql = vehicleTypeKey ? ' AND vehicle_type_key=?' : '';
  const vehParams = vehicleTypeKey ? [vehicleTypeKey] : [];
  const count = (where, ...params) => row(
    `SELECT COUNT(*) AS c FROM trips WHERE 1=1 ${scopeSql} ${kindSql} ${vehSql} ${where}`,
    ...scopeParams, ...kindParams, ...vehParams, ...params).c;
  const last15 = count("AND created_at >= datetime('now','-15 minutes')");
  const last60 = count("AND created_at >= datetime('now','-60 minutes')");
  const waiting = count("AND status IN ('requested','offered')");
  const active = count("AND status IN ('accepted','en_route','arrived','boarded')");
  const freshCutoff = new Date(Date.now() - config.locationFreshMs).toISOString();
  let capSql = `SELECT COUNT(*) AS c FROM drivers WHERE is_demo=0
    AND status='approved' AND online=1 AND lat IS NOT NULL AND lng IS NOT NULL
    AND location_updated_at >= ?`;
  const capParams = [freshCutoff];
  if (scope) { capSql += ` AND region_id IN (${scope.map(() => '?').join(',')})`; capParams.push(...scope); }
  if (vehicleTypeKey) { capSql += ' AND vehicle_type_key=?'; capParams.push(vehicleTypeKey); }
  const captains = row(capSql, ...capParams).c;
  const pressure = waiting + last15;
  const ratio = captains > 0 ? +(pressure / captains).toFixed(2) : null;
  const level = pressure === 0 ? 'quiet'
    : captains === 0 ? 'no_captains'
    : ratio >= 2 ? 'very_high' : ratio >= 1 ? 'high'
    : ratio >= 0.5 ? 'moderate' : 'low';
  const byKind = {};
  for (const k of TRIP_KINDS) {
    byKind[k] = row(`SELECT COUNT(*) AS c FROM trips WHERE kind=?
      AND created_at >= datetime('now','-60 minutes') ${scopeSql}`,
      k, ...scopeParams).c;
  }
  return { region_id: regionId ?? null, kind: kind ?? null,
    vehicle_type_key: vehicleTypeKey ?? null,
    trips_last_15m: last15, trips_last_60m: last60,
    waiting_trips: waiting, active_trips: active,
    online_captains: captains, demand_per_captain: ratio,
    demand_level: level, by_kind_last_60m: byKind,
    generated_at: nowIso() };
}
export function peakAlertsPayload({ regionId = null, kind = null,
    vehicleTypeKey = null, qusRegionId = null, now = new Date() } = {}) {
  ensurePeakSeed(qusRegionId);
  const patterns = all('SELECT * FROM peak_patterns WHERE is_active=1')
    .filter((p) => regionMatches(p.region_id, regionId || qusRegionId))
    .filter((p) => !kind || !p.kind || p.kind === kind)
    .filter((p) => !vehicleTypeKey || !p.vehicle_type_key ||
      p.vehicle_type_key === vehicleTypeKey);
  const demand = demandSnapshot({ regionId: regionId || qusRegionId, kind, vehicleTypeKey });
  const decorated = patterns.map((p) => ({ ...peakPatternView(p),
    state: peakPatternState(p, now) })).filter((p) => p.state);
  const active = decorated.filter((p) => p.state.phase !== 'upcoming')
    .map((p) => ({ ...p, demand }));
  const upcoming = decorated.filter((p) => p.state.phase === 'upcoming' &&
      p.state.starts_in_minutes <= 24 * 60)
    .sort((a, b) => a.state.starts_in_minutes - b.state.starts_in_minutes);
  const cp = cairoParts(now);
  return { timezone: CAIRO_TZ, now_cairo: `${cp.date} ${cp.time}`,
    region_id: regionId || qusRegionId || null,
    active_alerts: active, upcoming_alerts: upcoming, demand };
}
// WS transition watcher: broadcast once when an alert window opens and
// once when the peak itself starts. First check seeds silently so a
// server restart mid-peak does not re-spam every connected app.
const peakSeen = new Set();
let peakWatcherPrimed = false;
export function checkPeakTransitions(broadcastAll, qusRegionId) {
  ensurePeakSeed(qusRegionId);
  const cp = cairoParts();
  const events = [];
  for (const p of all('SELECT * FROM peak_patterns WHERE is_active=1')) {
    const state = peakPatternState(p);
    if (!state || state.phase === 'upcoming') continue;
    const key = `${p.id}:${cp.date}:${p.start_time}:${state.phase}`;
    if (peakSeen.has(key)) continue;
    peakSeen.add(key);
    if (peakWatcherPrimed) {
      events.push({ type: 'peak_alert', phase: state.phase,
        alert: { ...peakPatternView(p), state,
          demand: demandSnapshot({ regionId: p.region_id || qusRegionId,
            kind: p.kind, vehicleTypeKey: p.vehicle_type_key }) } });
    }
  }
  peakWatcherPrimed = true;
  if (peakSeen.size > 500) peakSeen.clear();
  for (const e of events) broadcastAll(e);
  return events.length;
}

// ================= 15: admin statistics =================
function parseTripDate(v) {
  if (!v) return null;
  const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}
// Cairo calendar date -> UTC instant (offset resolved for that date, so
// Egypt's DST months bucket correctly).
function cairoDateToUtc(dateStr, endOfDay = false) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, endOfDay ? 23 : 0, endOfDay ? 59 : 0,
    endOfDay ? 59 : 0);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB',
    { timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1,
    Number(parts.day), Number(parts.hour) % 24, Number(parts.minute),
    Number(parts.second));
  return new Date(guess - (asUtc - guess));
}
// A YYYY-MM-DD string naming a day that exists (leap years included).
export function isRealDateOnly(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d;
}
export function adminStatistics(query = {}, qusRegionId = null) {
  const todayCairo = cairoParts().date;
  const fromRaw = query.from || null, toRaw = query.to || null;
  const dateOnly = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  let from, to;
  if (fromRaw && dateOnly(fromRaw) && !isRealDateOnly(fromRaw)) {
    return { status: 400, error: 'from_invalid' };
  }
  if (fromRaw && dateOnly(fromRaw)) from = cairoDateToUtc(fromRaw);
  else if (fromRaw) { from = parseTripDate(fromRaw); if (!from) return { status: 400, error: 'from_invalid' }; }
  else from = cairoDateToUtc(new Date(Date.now() - 29 * 86400000)
    .toISOString().slice(0, 10));
  if (toRaw && dateOnly(toRaw) && !isRealDateOnly(toRaw)) {
    return { status: 400, error: 'to_invalid' };
  }
  if (toRaw && dateOnly(toRaw)) to = cairoDateToUtc(toRaw, true);
  else if (toRaw) { to = parseTripDate(toRaw); if (!to) return { status: 400, error: 'to_invalid' }; }
  else to = cairoDateToUtc(todayCairo, true);
  if (from > to) return { status: 400, error: 'range_invalid' };
  if (to - from > 366 * 86400000) return { status: 400, error: 'range_too_large', max_days: 366 };
  if (query.kind && !TRIP_KINDS.includes(query.kind)) {
    return { status: 400, error: 'bad_kind', kinds: TRIP_KINDS };
  }
  const regionId = query.region_id || null;
  if (regionId && !row('SELECT id FROM regions WHERE id=?', regionId)) {
    return { status: 400, error: 'region_not_found' };
  }
  const scope = regionScopeIds(regionId);
  let sql = 'SELECT * FROM trips WHERE created_at >= ? AND created_at <= ?';
  const params = [from.toISOString().replace('T', ' ').slice(0, 19),
    to.toISOString().replace('T', ' ').slice(0, 19)];
  // created_at is stored as UTC 'YYYY-MM-DD HH:MM:SS' by default; rows
  // written with ISO timestamps still compare correctly as text here
  // because the date prefix dominates. JS re-filters exactly below.
  if (scope) { sql += ` AND region_id IN (${scope.map(() => '?').join(',')})`; params.push(...scope); }
  if (query.kind) { sql += ' AND kind=?'; params.push(query.kind); }
  if (query.vehicle_type_key) { sql += ' AND vehicle_type_key=?'; params.push(query.vehicle_type_key); }
  const trips = all(sql, ...params).filter((t) => {
    const d = parseTripDate(t.created_at);
    return d && d >= from && d <= to;
  });
  const topLimit = Math.min(50, Math.max(1,
    Number.parseInt(query.top_limit, 10) || 10));
  const blank = () => ({ trips: 0, completed: 0, cancelled: 0, no_driver: 0,
    active: 0, gross_fare_egp: 0, discount_egp: 0, payable_egp: 0 });
  const addTo = (bucket, t) => {
    bucket.trips++;
    if (t.status === 'completed') {
      bucket.completed++;
      const gross = (t.free_trip && t.original_fare_egp != null)
        ? t.original_fare_egp : (tripCouponBasisFare(t) ?? t.fare ?? 0);
      bucket.gross_fare_egp += gross || 0;
      bucket.discount_egp += t.coupon_status === 'redeemed'
        ? (t.discount_egp || 0)
        : (t.free_trip_status === 'consumed' ? (t.discount_egp || 0) : 0);
      bucket.payable_egp += t.payable_egp ?? gross ?? 0;
    } else if (t.status === 'cancelled') bucket.cancelled++;
    else if (t.status === 'no_driver') bucket.no_driver++;
    else bucket.active++;
  };
  const finish = (b) => ({ ...b,
    gross_fare_egp: round2(b.gross_fare_egp),
    discount_egp: round2(b.discount_egp), payable_egp: round2(b.payable_egp),
    completion_rate: b.trips ? +(b.completed / b.trips).toFixed(4) : null,
    no_driver_rate: b.trips ? +(b.no_driver / b.trips).toFixed(4) : null });
  const totals = blank();
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, ...blank() }));
  const byDow = Array.from({ length: 7 }, (_, day) => ({ day_of_week: day, ...blank() }));
  const byDate = new Map(), byKind = new Map(), byVehicle = new Map(),
    byRegion = new Map(), byStatus = new Map();
  const pickups = new Map(), destinations = new Map(), routesMap = new Map();
  const riders = new Set(), drivers = new Set();
  let distanceSum = 0, distanceCount = 0;
  const regionNames = new Map(all('SELECT id, name_ar FROM regions')
    .map((r) => [r.id, r.name_ar]));
  const bump = (map, key, t, extra = {}) => {
    if (!map.has(key)) map.set(key, { ...extra, ...blank() });
    addTo(map.get(key), t);
  };
  for (const t of trips) {
    addTo(totals, t);
    const cp = cairoParts(parseTripDate(t.created_at));
    addTo(byHour[cp.hour], t);
    addTo(byDow[cp.day_of_week], t);
    bump(byDate, cp.date, t, { date: cp.date });
    bump(byKind, t.kind, t, { kind: t.kind, section: t.kind,
      section_label_ar: SECTION_LABELS_AR[t.kind] || t.kind });
    bump(byVehicle, t.vehicle_type_key, t, { vehicle_type_key: t.vehicle_type_key });
    bump(byRegion, t.region_id || '', t, { region_id: t.region_id ?? null,
      region_name_ar: regionNames.get(t.region_id) || '' });
    bump(byStatus, t.status, t, { status: t.status });
    if (t.rider_id) riders.add(t.rider_id);
    if (t.driver_id) drivers.add(t.driver_id);
    if (t.distance_km != null) { distanceSum += t.distance_km; distanceCount++; }
    const fromName = (t.from_name || '').trim(), toName = (t.to_name || '').trim();
    if (fromName) bump(pickups, fromName, t, { place: fromName });
    if (toName) bump(destinations, toName, t, { place: toName });
    if (fromName && toName) {
      bump(routesMap, `${fromName} ← ${toName}`, t,
        { from_name: fromName, to_name: toName });
    }
  }
  const sorted = (map) => [...map.values()].map(finish)
    .sort((a, b) => b.trips - a.trips);
  const couponStats = row(`SELECT
    SUM(CASE WHEN status='redeemed' THEN 1 ELSE 0 END) AS redeemed,
    SUM(CASE WHEN status='reserved' THEN 1 ELSE 0 END) AS reserved,
    SUM(CASE WHEN status='released' THEN 1 ELSE 0 END) AS released,
    COALESCE(SUM(CASE WHEN status='redeemed' THEN COALESCE(discount_egp,0) ELSE 0 END),0) AS discount_total
    FROM coupon_redemptions WHERE created_at >= ? AND created_at <= ?`,
    params[0], params[1]);
  return {
    timezone: CAIRO_TZ,
    range: { from: from.toISOString(), to: to.toISOString(),
      from_cairo_date: cairoParts(from).date, to_cairo_date: cairoParts(to).date },
    filters: { region_id: regionId, kind: query.kind || null,
      vehicle_type_key: query.vehicle_type_key || null },
    totals: { ...finish(totals), unique_riders: riders.size,
      unique_drivers: drivers.size,
      avg_completed_fare_egp: totals.completed
        ? round2(totals.payable_egp / totals.completed) : null,
      avg_distance_km: distanceCount ? round2(distanceSum / distanceCount) : null,
      cancellation_rate: totals.trips
        ? +(totals.cancelled / totals.trips).toFixed(4) : null },
    demand_by_hour: byHour.map(finish),
    peak_hours: byHour.map(finish).sort((a, b) => b.trips - a.trips).slice(0, 5),
    demand_by_day_of_week: byDow.map(finish),
    demand_by_date: [...byDate.values()].map(finish)
      .sort((a, b) => a.date.localeCompare(b.date)),
    by_section: sorted(byKind), by_kind: sorted(byKind),
    by_vehicle_type: sorted(byVehicle),
    by_region: sorted(byRegion),
    by_status: sorted(byStatus),
    top_pickup_places: sorted(pickups).slice(0, topLimit),
    top_destination_places: sorted(destinations).slice(0, topLimit),
    top_routes: sorted(routesMap).slice(0, topLimit),
    coupons: { redeemed: couponStats.redeemed || 0,
      reserved: couponStats.reserved || 0, released: couponStats.released || 0,
      discount_total_egp: round2(couponStats.discount_total || 0),
      active_coupons: row(`SELECT COUNT(*) AS c FROM coupons
        WHERE is_active=1 AND deleted_at IS NULL`).c },
    blocks: { total: row('SELECT COUNT(*) AS c FROM user_blocks').c,
      created_in_range: row(`SELECT COUNT(*) AS c FROM user_blocks
        WHERE created_at >= ? AND created_at <= ?`, params[0], params[1]).c },
    current_demand: demandSnapshot({ regionId: regionId || qusRegionId,
      kind: query.kind || null, vehicleTypeKey: query.vehicle_type_key || null }),
    generated_at: nowIso(),
  };
}

// ================= routes =================
export function registerGrowthRoutes(route, ctx) {
  const { adminOnly, cleanText, cleanLongText, parseMoney, boolField,
    broadcastAll, getTrip, offerNextDriver, refreshSharedGroup, qusRegionId } = ctx;
  const knownVehicleKeys = () => new Set(
    all('SELECT DISTINCT key FROM vehicle_types').map((r) => r.key));

  // ---------- 12: coupon admin CRUD ----------
  function validateCouponFields(body, existing = null) {
    const out = existing ? {
      code: existing.code, title_ar: existing.title_ar,
      description_ar: existing.description_ar,
      discount_type: existing.discount_type,
      discount_value: existing.discount_value,
      max_discount_egp: existing.max_discount_egp ?? null,
      min_fare_egp: existing.min_fare_egp ?? null,
      starts_at: existing.starts_at ?? null, ends_at: existing.ends_at ?? null,
      is_active: existing.is_active,
      usage_limit_total: existing.usage_limit_total ?? null,
      usage_limit_per_rider: existing.usage_limit_per_rider,
      first_ride_only: existing.first_ride_only,
      kinds: parseJsonArr(existing.kinds, ['ride', 'order']),
      vehicle_type_keys: parseJsonArr(existing.vehicle_type_keys),
      region_id: existing.region_id ?? null,
    } : { title_ar: '', description_ar: '', discount_type: 'percent',
      max_discount_egp: null, min_fare_egp: null, starts_at: null,
      ends_at: null, is_active: 1, usage_limit_total: null,
      usage_limit_per_rider: 1, first_ride_only: 0,
      kinds: ['ride', 'order'], vehicle_type_keys: [], region_id: null };
    if (!existing || body.code !== undefined) {
      const code = normalizeCouponCode(body.code);
      if (!code) return { error: 'coupon_code_invalid' };
      out.code = code;
    }
    if (body.title_ar !== undefined) {
      const v = cleanText(body.title_ar, 120);
      if (v === null) return { error: 'title_invalid' };
      out.title_ar = v;
    }
    if (body.description_ar !== undefined) {
      const v = cleanLongText(body.description_ar, 500);
      if (v === null) return { error: 'description_invalid' };
      out.description_ar = v;
    }
    if (body.discount_type !== undefined) {
      if (!['percent', 'fixed'].includes(body.discount_type)) {
        return { error: 'discount_type_invalid' };
      }
      out.discount_type = body.discount_type;
    }
    if (!existing || body.discount_value !== undefined) {
      const v = parseMoney(body.discount_value);
      // 0.001 rounds to a stored 0.00 discount — a coupon that discounts
      // nothing must be refused at creation, not discovered by a rider.
      if (!Number.isFinite(v) || round2(v) <= 0) {
        return { error: 'discount_value_invalid' };
      }
      out.discount_value = round2(v);
    }
    if (out.discount_type === 'percent' && out.discount_value > 100) {
      return { error: 'discount_value_invalid', message: 'percent max 100' };
    }
    if (out.discount_type === 'fixed' && out.discount_value > 100000) {
      return { error: 'discount_value_invalid' };
    }
    for (const key of ['max_discount_egp', 'min_fare_egp']) {
      if (body[key] !== undefined) {
        if (body[key] === null || body[key] === '') out[key] = null;
        else {
          const v = parseMoney(body[key]);
          if (!Number.isFinite(v) || v < 0 || v > 1000000) return { error: `${key}_invalid` };
          out[key] = round2(v);
        }
      }
    }
    for (const key of ['starts_at', 'ends_at']) {
      if (body[key] !== undefined) {
        if (body[key] === null || body[key] === '') out[key] = null;
        else if (typeof body[key] === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(body[key].trim())) {
          // 2026-02-30 must not silently roll over to 2 March.
          if (!isRealDateOnly(body[key].trim())) {
            return { error: `${key}_invalid` };
          }
          out[key] = cairoDateToUtc(body[key].trim(), key === 'ends_at').toISOString();
        } else {
          const d = parseTripDate(body[key]);
          if (!d) return { error: `${key}_invalid` };
          out[key] = d.toISOString();
        }
      }
    }
    if (out.starts_at && out.ends_at &&
        new Date(out.starts_at) > new Date(out.ends_at)) {
      return { error: 'coupon_window_invalid' };
    }
    if (body.is_active !== undefined) {
      const v = boolField(body.is_active);
      if (v === null) return { error: 'invalid_boolean', field: 'is_active' };
      out.is_active = v;
    }
    if (body.first_ride_only !== undefined) {
      const v = boolField(body.first_ride_only);
      if (v === null) return { error: 'invalid_boolean', field: 'first_ride_only' };
      out.first_ride_only = v;
    }
    if (body.usage_limit_total !== undefined) {
      if (body.usage_limit_total === null || body.usage_limit_total === '') {
        out.usage_limit_total = null;
      } else if (!Number.isInteger(body.usage_limit_total) ||
          body.usage_limit_total < 1 || body.usage_limit_total > 10000000) {
        return { error: 'usage_limit_total_invalid' };
      } else out.usage_limit_total = body.usage_limit_total;
    }
    if (body.usage_limit_per_rider !== undefined) {
      if (!Number.isInteger(body.usage_limit_per_rider) ||
          body.usage_limit_per_rider < 1 || body.usage_limit_per_rider > 10000) {
        return { error: 'usage_limit_per_rider_invalid' };
      }
      out.usage_limit_per_rider = body.usage_limit_per_rider;
    }
    if (body.kinds !== undefined) {
      if (!Array.isArray(body.kinds) || !body.kinds.length ||
          !body.kinds.every((k) => TRIP_KINDS.includes(k))) {
        return { error: 'kinds_invalid', kinds: TRIP_KINDS };
      }
      out.kinds = [...new Set(body.kinds)];
    }
    if (body.vehicle_type_keys !== undefined) {
      const known = knownVehicleKeys();
      if (!Array.isArray(body.vehicle_type_keys) ||
          !body.vehicle_type_keys.every((k) => typeof k === 'string' && known.has(k))) {
        return { error: 'vehicle_type_keys_invalid' };
      }
      out.vehicle_type_keys = [...new Set(body.vehicle_type_keys)];
    }
    if (body.region_id !== undefined) {
      if (body.region_id === null || body.region_id === '') out.region_id = null;
      else if (typeof body.region_id !== 'string' ||
          !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
        return { error: 'region_not_found' };
      } else out.region_id = body.region_id;
    }
    return { fields: out };
  }
  const couponRow = (idOrCode) => row(
    'SELECT * FROM coupons WHERE id=? OR code=?', idOrCode,
    normalizeCouponCode(idOrCode) || idOrCode);
  route('GET', '/api/v1/admin/coupons', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const includeDeleted = req.query.include_deleted === '1';
    const rows = all(`SELECT * FROM coupons
      ${includeDeleted ? '' : 'WHERE deleted_at IS NULL'}
      ORDER BY created_at DESC`);
    return { coupons: rows.map((c) => couponView(c, { admin: true })) };
  });
  route('POST', '/api/v1/admin/coupons', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const v = validateCouponFields(body || {});
    if (v.error) return { status: 400, ...v };
    const f = v.fields;
    if (row('SELECT id FROM coupons WHERE code=?', f.code)) {
      return { status: 409, error: 'coupon_code_exists', code: f.code };
    }
    const id = randomUUID();
    run(`INSERT INTO coupons (id, code, title_ar, description_ar, discount_type,
        discount_value, max_discount_egp, min_fare_egp, starts_at, ends_at,
        is_active, usage_limit_total, usage_limit_per_rider, first_ride_only,
        kinds, vehicle_type_keys, region_id, source)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'admin')`,
      id, f.code, f.title_ar, f.description_ar, f.discount_type,
      f.discount_value, f.max_discount_egp, f.min_fare_egp, f.starts_at,
      f.ends_at, f.is_active, f.usage_limit_total, f.usage_limit_per_rider,
      f.first_ride_only, JSON.stringify(f.kinds),
      JSON.stringify(f.vehicle_type_keys), f.region_id);
    const created = couponView(row('SELECT * FROM coupons WHERE id=?', id),
      { admin: true });
    audit(auth, 'coupon.create', { id, code: f.code });
    broadcastAll({ type: 'coupons_updated', coupon: couponView(
      row('SELECT * FROM coupons WHERE id=?', id)) });
    return { status: 201, coupon: created };
  });
  route('GET', '/api/v1/admin/coupons/:id', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const c = couponRow(params.id);
    if (!c) return { status: 404, error: 'coupon_not_found' };
    return { coupon: couponView(c, { admin: true }) };
  });
  route('PATCH', '/api/v1/admin/coupons/:id', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const c = couponRow(params.id);
    if (!c || c.deleted_at) return { status: 404, error: 'coupon_not_found' };
    const v = validateCouponFields(body || {}, c);
    if (v.error) return { status: 400, ...v };
    const f = v.fields;
    if (f.code !== c.code) {
      const used = couponCounts(c.id).used_count;
      if (used > 0) return { status: 409, error: 'coupon_code_locked', used_count: used };
      if (row('SELECT id FROM coupons WHERE code=? AND id<>?', f.code, c.id)) {
        return { status: 409, error: 'coupon_code_exists', code: f.code };
      }
    }
    run(`UPDATE coupons SET code=?, title_ar=?, description_ar=?,
        discount_type=?, discount_value=?, max_discount_egp=?, min_fare_egp=?,
        starts_at=?, ends_at=?, is_active=?, usage_limit_total=?,
        usage_limit_per_rider=?, first_ride_only=?, kinds=?,
        vehicle_type_keys=?, region_id=?, updated_at=? WHERE id=?`,
      f.code, f.title_ar, f.description_ar, f.discount_type, f.discount_value,
      f.max_discount_egp, f.min_fare_egp, f.starts_at, f.ends_at, f.is_active,
      f.usage_limit_total, f.usage_limit_per_rider, f.first_ride_only,
      JSON.stringify(f.kinds), JSON.stringify(f.vehicle_type_keys),
      f.region_id, nowIso(), c.id);
    audit(auth, 'coupon.update', { id: c.id, code: f.code });
    const updated = row('SELECT * FROM coupons WHERE id=?', c.id);
    broadcastAll({ type: 'coupons_updated', coupon: couponView(updated) });
    return { coupon: couponView(updated, { admin: true }) };
  });
  route('DELETE', '/api/v1/admin/coupons/:id', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const c = couponRow(params.id);
    if (!c || c.deleted_at) return { status: 404, error: 'coupon_not_found' };
    // Soft delete: redemption history (and reserved trips' snapshots)
    // stay intact; the code stops validating for new trips.
    run('UPDATE coupons SET deleted_at=?, is_active=0, updated_at=? WHERE id=?',
      nowIso(), nowIso(), c.id);
    audit(auth, 'coupon.delete', { id: c.id, code: c.code });
    broadcastAll({ type: 'coupons_updated', coupon_code: c.code, deleted: true });
    return { deleted: true, coupon: couponView(
      row('SELECT * FROM coupons WHERE id=?', c.id), { admin: true }) };
  });
  route('GET', '/api/v1/admin/coupons/:id/redemptions',
    (req, params, body, auth) => {
      if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
      const c = couponRow(params.id);
      if (!c) return { status: 404, error: 'coupon_not_found' };
      const limit = Math.min(200, Math.max(1,
        Number.parseInt(req.query.limit, 10) || 100));
      return { coupon: couponView(c, { admin: true }),
        redemptions: all(`SELECT * FROM coupon_redemptions
          WHERE coupon_id=? ORDER BY created_at DESC LIMIT ?`, c.id, limit) };
    });
  // Rider-facing: preview a code (never consumes it) + list usable codes.
  function riderIdForCoupon(body, auth) {
    if (auth && auth.role === 'rider') return auth.subjectId;
    if (auth && (auth.role === 'admin' || auth.via === 'permissive-pilot')) {
      return body.rider_id || null;
    }
    return null;
  }
  route('POST', '/api/v1/coupons/validate', (req, params, body, auth) => {
    const rl = couponValidateLimiter.hit(
      `${auth?.subjectId || 'anon'}:${req.ip || ''}`);
    if (!rl.allowed) return { status: 429, error: 'too_many_requests',
      retry_after_seconds: rl.retry_after_seconds };
    if (auth && auth.role === 'driver') {
      return { status: 403, error: 'rider_token_required' };
    }
    const fare = body.fare_egp ?? body.fare ?? null;
    const fareNum = fare === null ? null : parseMoney(fare);
    if (fare !== null && (!Number.isFinite(fareNum) || fareNum < 0)) {
      return { status: 400, error: 'fare_invalid' };
    }
    if (body.kind !== undefined && !TRIP_KINDS.includes(body.kind)) {
      return { status: 400, error: 'bad_kind', kinds: TRIP_KINDS };
    }
    const check = validateCoupon({ code: body.code,
      riderId: riderIdForCoupon(body, auth), kind: body.kind || null,
      vehicleTypeKey: body.vehicle_type_key || null,
      regionId: body.region_id || null, fare: fareNum });
    if (check.error) return { ...check, valid: false };
    return { valid: true, coupon: couponView(check.coupon),
      fare_before_discount_egp: fareNum == null ? null : round2(fareNum),
      discount_egp: check.discount_egp, payable_egp: check.payable_egp,
      fare_after_discount_egp: check.payable_egp,
      pending_fare: !!check.pending_fare,
      min_fare_deferred: !!check.min_fare_deferred, currency: 'EGP' };
  });
  route('GET', '/api/v1/coupons/available', (req, params, body, auth) => {
    if (auth && auth.role === 'driver') {
      return { status: 403, error: 'rider_token_required' };
    }
    const riderId = riderIdForCoupon(req.query, auth);
    if (!riderId) return { status: 400, error: 'coupon_requires_rider' };
    const coupons = all(`SELECT * FROM coupons
      WHERE is_active=1 AND deleted_at IS NULL ORDER BY created_at DESC`)
      .filter((c) => !validateCoupon({ code: c.code, riderId,
        kind: req.query.kind || null,
        vehicleTypeKey: req.query.vehicle_type_key || null,
        regionId: req.query.region_id || null, fare: null }).error)
      .map((c) => couponView(c));
    return { coupons };
  });

  // ---------- 14: mutual blocks ----------
  function resolveBlockPair(body, auth, { adminCreate = false } = {}) {
    let blockerRole, blockerId;
    if (adminCreate || (auth && auth.via === 'permissive-pilot')) {
      blockerRole = body.blocker_role;
      blockerId = body.blocker_id;
      if (!['rider', 'driver'].includes(blockerRole) || !blockerId) {
        return { error: 'blocker_required' };
      }
    } else if (auth && ['rider', 'driver'].includes(auth.role)) {
      blockerRole = auth.role; blockerId = auth.subjectId;
    } else return { error: 'rider_or_driver_token_required', status: 403 };
    const blockedRole = blockerRole === 'rider' ? 'driver' : 'rider';
    if (body.blocked_role && body.blocked_role !== blockedRole) {
      return { error: 'block_must_be_rider_driver_pair' };
    }
    const blockedId = body.blocked_id ||
      (blockedRole === 'driver' ? body.driver_id : body.rider_id);
    if (!blockedId || typeof blockedId !== 'string') {
      return { error: 'blocked_id_required' };
    }
    const blockerExists = blockerRole === 'rider'
      ? row('SELECT id FROM riders WHERE id=?', blockerId)
      : row('SELECT id FROM drivers WHERE id=? AND is_demo=0', blockerId);
    if (!blockerExists) return { error: 'blocker_not_found', status: 404 };
    const blockedExists = blockedRole === 'driver'
      ? row('SELECT id FROM drivers WHERE id=? AND is_demo=0', blockedId)
      : row('SELECT id FROM riders WHERE id=?', blockedId);
    if (!blockedExists) return { error: 'blocked_not_found', status: 404 };
    return { blockerRole, blockerId, blockedRole, blockedId };
  }
  function createBlock(body, auth, opts = {}) {
    const pair = resolveBlockPair(body, auth, opts);
    if (pair.error) return { status: pair.status || 400, error: pair.error };
    const reason = cleanLongText(body.reason, 300);
    if (reason === null) return { status: 400, error: 'reason_invalid' };
    const existing = row(`SELECT * FROM user_blocks WHERE blocker_role=?
      AND blocker_id=? AND blocked_role=? AND blocked_id=?`,
      pair.blockerRole, pair.blockerId, pair.blockedRole, pair.blockedId);
    let block = existing, created = false;
    if (!existing) {
      const id = randomUUID();
      run(`INSERT INTO user_blocks (id, blocker_role, blocker_id, blocked_role,
          blocked_id, reason) VALUES (?,?,?,?,?,?)`,
        id, pair.blockerRole, pair.blockerId, pair.blockedRole,
        pair.blockedId, reason);
      block = row('SELECT * FROM user_blocks WHERE id=?', id);
      created = true;
    }
    // Unmatch anything still pending between this pair, right now: a
    // pending offer passes to the next captain; a not-yet-accepted shared
    // seat is cancelled (coupon hold released, group re-split). A trip
    // already accepted/boarded is left to finish or be cancelled normally.
    const riderId = pair.blockerRole === 'rider' ? pair.blockerId : pair.blockedId;
    const driverId = pair.blockerRole === 'driver' ? pair.blockerId : pair.blockedId;
    let passedOffers = 0, cancelledSharedSeats = 0;
    for (const t of all(`SELECT * FROM trips WHERE rider_id=?
        AND current_offer_driver_id=? AND status='offered'`, riderId, driverId)) {
      run("UPDATE trips SET offer_status='blocked_pair', updated_at=? WHERE id=?",
        nowIso(), t.id);
      offerNextDriver(getTrip(t.id));
      passedOffers++;
    }
    for (const t of all(`SELECT * FROM trips WHERE kind='shared' AND rider_id=?
        AND driver_id=? AND status IN ('requested','offered')`,
        riderId, driverId)) {
      run(`UPDATE trips SET status='cancelled', cancelled_by='block',
          current_offer_driver_id=NULL, offer_expires_at=NULL, updated_at=?
          WHERE id=?`, nowIso(), t.id);
      syncCouponForTrip(getTrip(t.id));
      refreshSharedGroup(driverId);
      cancelledSharedSeats++;
    }
    return { status: created ? 201 : 200, created,
      block: blockView(block, pair.blockerRole),
      passed_offers: passedOffers,
      cancelled_shared_seats: cancelledSharedSeats,
      note: 'never_matched_again_until_unblocked' };
  }
  route('POST', '/api/v1/blocks', (req, params, body, auth) =>
    createBlock(body || {}, auth));
  route('GET', '/api/v1/blocks', (req, params, body, auth) => {
    if (!auth || !['rider', 'driver'].includes(auth.role)) {
      return { status: 403, error: 'rider_or_driver_token_required' };
    }
    const mine = all(`SELECT * FROM user_blocks WHERE blocker_role=?
      AND blocker_id=? ORDER BY created_at DESC`, auth.role, auth.subjectId);
    const blockedByOthers = row(`SELECT COUNT(*) AS c FROM user_blocks
      WHERE blocked_role=? AND blocked_id=?`, auth.role, auth.subjectId).c;
    return { blocks: mine.map((b) => blockView(b, auth.role)),
      blocked_by_others_count: blockedByOthers };
  });
  function deleteBlock(id, auth, { admin = false } = {}) {
    const b = row('SELECT * FROM user_blocks WHERE id=?', id);
    if (!b) return { status: 404, error: 'block_not_found' };
    if (!admin && (!auth || b.blocker_role !== auth.role ||
        b.blocker_id !== auth.subjectId)) {
      return { status: 403, error: 'not_your_block' };
    }
    run('DELETE FROM user_blocks WHERE id=?', id);
    return { deleted: true, unblocked: true, block: blockView(b, b.blocker_role) };
  }
  route('DELETE', '/api/v1/blocks/:id', (req, params, body, auth) =>
    deleteBlock(params.id, auth));
  route('POST', '/api/v1/blocks/unblock', (req, params, body, auth) => {
    if (!auth || !['rider', 'driver'].includes(auth.role)) {
      return { status: 403, error: 'rider_or_driver_token_required' };
    }
    const blockedRole = auth.role === 'rider' ? 'driver' : 'rider';
    const blockedId = body.blocked_id ||
      (blockedRole === 'driver' ? body.driver_id : body.rider_id);
    const b = blockedId && row(`SELECT * FROM user_blocks WHERE blocker_role=?
      AND blocker_id=? AND blocked_role=? AND blocked_id=?`,
      auth.role, auth.subjectId, blockedRole, blockedId);
    if (!b) return { status: 404, error: 'block_not_found' };
    return deleteBlock(b.id, auth);
  });
  route('GET', '/api/v1/admin/blocks', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const blocks = all('SELECT * FROM user_blocks ORDER BY created_at DESC LIMIT 500')
      .map((b) => {
        const blockerName = b.blocker_role === 'driver'
          ? row('SELECT name FROM drivers WHERE id=?', b.blocker_id)?.name
          : row('SELECT name FROM riders WHERE id=?', b.blocker_id)?.name;
        return { ...blockView(b), blocker_name: blockerName || '' };
      });
    return { blocks, total: blocks.length };
  });
  route('POST', '/api/v1/admin/blocks', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const result = createBlock(body || {}, auth, { adminCreate: true });
    if (!result.error) audit(auth, 'block.create', { id: result.block?.id });
    return result;
  });
  route('DELETE', '/api/v1/admin/blocks/:id', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    const result = deleteBlock(params.id, auth, { admin: true });
    if (!result.error) audit(auth, 'block.delete', { id: params.id });
    return result;
  });

  // ---------- 11: peak patterns ----------
  route('GET', '/api/v1/peak-alerts', (req, params, body, auth) => {
    if (req.query.kind && !TRIP_KINDS.includes(req.query.kind)) {
      return { status: 400, error: 'bad_kind', kinds: TRIP_KINDS };
    }
    if (req.query.region_id &&
        !row('SELECT id FROM regions WHERE id=?', req.query.region_id)) {
      return { status: 400, error: 'region_not_found' };
    }
    return peakAlertsPayload({ regionId: req.query.region_id || null,
      kind: req.query.kind || null,
      vehicleTypeKey: req.query.vehicle_type_key || null,
      qusRegionId: qusRegionId() });
  });
  function validatePeakFields(body, existing = null) {
    const out = existing ? { name_ar: existing.name_ar,
      message_ar: existing.message_ar, region_id: existing.region_id ?? null,
      kind: existing.kind ?? null,
      vehicle_type_key: existing.vehicle_type_key ?? null,
      days_of_week: parseJsonArr(existing.days_of_week, [0, 1, 2, 3, 4, 5, 6]),
      start_time: existing.start_time, end_time: existing.end_time,
      lead_minutes: existing.lead_minutes, level: existing.level,
      is_active: existing.is_active }
      : { message_ar: '', region_id: null, kind: null, vehicle_type_key: null,
          days_of_week: [0, 1, 2, 3, 4, 5, 6], lead_minutes: 45,
          level: 'high', is_active: 1 };
    if (!existing || body.name_ar !== undefined) {
      const v = cleanText(body.name_ar, 120);
      if (!v) return { error: 'name_ar_required' };
      out.name_ar = v;
    }
    if (body.message_ar !== undefined) {
      const v = cleanLongText(body.message_ar, 500);
      if (v === null) return { error: 'message_invalid' };
      out.message_ar = v;
    }
    if (body.region_id !== undefined) {
      if (body.region_id === null || body.region_id === '') out.region_id = null;
      else if (typeof body.region_id !== 'string' ||
          !row('SELECT id FROM regions WHERE id=?', body.region_id)) {
        return { error: 'region_not_found' };
      } else out.region_id = body.region_id;
    }
    if (body.kind !== undefined) {
      if (body.kind === null || body.kind === '') out.kind = null;
      else if (!TRIP_KINDS.includes(body.kind)) return { error: 'bad_kind' };
      else out.kind = body.kind;
    }
    if (body.vehicle_type_key !== undefined) {
      if (body.vehicle_type_key === null || body.vehicle_type_key === '') {
        out.vehicle_type_key = null;
      } else if (!knownVehicleKeys().has(body.vehicle_type_key)) {
        return { error: 'vehicle_type_key_invalid' };
      } else out.vehicle_type_key = body.vehicle_type_key;
    }
    if (body.days_of_week !== undefined) {
      if (!Array.isArray(body.days_of_week) || !body.days_of_week.length ||
          !body.days_of_week.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        return { error: 'days_of_week_invalid' };
      }
      out.days_of_week = [...new Set(body.days_of_week)].sort();
    }
    for (const key of ['start_time', 'end_time']) {
      if (!existing || body[key] !== undefined) {
        if (parseHHMM(body[key]) === null) return { error: `${key}_invalid` };
        out[key] = body[key].trim();
      }
    }
    if (out.start_time === out.end_time) return { error: 'peak_window_invalid' };
    if (body.lead_minutes !== undefined) {
      if (!Number.isInteger(body.lead_minutes) || body.lead_minutes < 0 ||
          body.lead_minutes > 720) return { error: 'lead_minutes_invalid' };
      out.lead_minutes = body.lead_minutes;
    }
    if (body.level !== undefined) {
      if (!['info', 'high'].includes(body.level)) return { error: 'level_invalid' };
      out.level = body.level;
    }
    if (body.is_active !== undefined) {
      const v = boolField(body.is_active);
      if (v === null) return { error: 'invalid_boolean', field: 'is_active' };
      out.is_active = v;
    }
    return { fields: out };
  }
  route('GET', '/api/v1/admin/peak-patterns', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    ensurePeakSeed(qusRegionId());
    return { patterns: all('SELECT * FROM peak_patterns ORDER BY start_time, name_ar')
      .map((p) => ({ ...peakPatternView(p), state: peakPatternState(p) })),
      timezone: CAIRO_TZ,
      demand: demandSnapshot({ regionId: qusRegionId() }) };
  });
  route('POST', '/api/v1/admin/peak-patterns', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    ensurePeakSeed(qusRegionId());
    const v = validatePeakFields(body || {});
    if (v.error) return { status: 400, ...v };
    const f = v.fields, id = randomUUID();
    run(`INSERT INTO peak_patterns (id, name_ar, message_ar, region_id, kind,
        vehicle_type_key, days_of_week, start_time, end_time, lead_minutes,
        level, is_active, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'admin')`,
      id, f.name_ar, f.message_ar, f.region_id, f.kind, f.vehicle_type_key,
      JSON.stringify(f.days_of_week), f.start_time, f.end_time,
      f.lead_minutes, f.level, f.is_active);
    audit(auth, 'peak_pattern.create', { id, name_ar: f.name_ar });
    const created = peakPatternView(row('SELECT * FROM peak_patterns WHERE id=?', id));
    broadcastAll({ type: 'peak_patterns_updated', pattern: created });
    return { status: 201, pattern: created };
  });
  route('PATCH', '/api/v1/admin/peak-patterns/:id',
    (req, params, body, auth) => {
      if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
      ensurePeakSeed(qusRegionId());
      const p = row('SELECT * FROM peak_patterns WHERE id=?', params.id);
      if (!p) return { status: 404, error: 'peak_pattern_not_found' };
      const v = validatePeakFields(body || {}, p);
      if (v.error) return { status: 400, ...v };
      const f = v.fields;
      run(`UPDATE peak_patterns SET name_ar=?, message_ar=?, region_id=?,
          kind=?, vehicle_type_key=?, days_of_week=?, start_time=?,
          end_time=?, lead_minutes=?, level=?, is_active=?, updated_at=?
          WHERE id=?`,
        f.name_ar, f.message_ar, f.region_id, f.kind, f.vehicle_type_key,
        JSON.stringify(f.days_of_week), f.start_time, f.end_time,
        f.lead_minutes, f.level, f.is_active, nowIso(), p.id);
      audit(auth, 'peak_pattern.update', { id: p.id });
      const updated = peakPatternView(
        row('SELECT * FROM peak_patterns WHERE id=?', p.id));
      broadcastAll({ type: 'peak_patterns_updated', pattern: updated });
      return { pattern: updated };
    });
  route('DELETE', '/api/v1/admin/peak-patterns/:id',
    (req, params, body, auth) => {
      if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
      ensurePeakSeed(qusRegionId());
      const p = row('SELECT * FROM peak_patterns WHERE id=?', params.id);
      if (!p) return { status: 404, error: 'peak_pattern_not_found' };
      run('DELETE FROM peak_patterns WHERE id=?', p.id);
      audit(auth, 'peak_pattern.delete', { id: p.id, name_ar: p.name_ar });
      broadcastAll({ type: 'peak_patterns_updated', pattern_id: p.id, deleted: true });
      return { deleted: true, pattern: peakPatternView(p) };
    });

  // ---------- 15: admin statistics ----------
  route('GET', '/api/v1/admin/statistics', (req, params, body, auth) => {
    if (!adminOnly(auth)) return { status: 403, error: 'admin_only' };
    ensurePeakSeed(qusRegionId());
    return adminStatistics(req.query, qusRegionId());
  });
}
