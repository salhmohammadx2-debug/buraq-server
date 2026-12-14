// Offers (Saleh): captain first month FREE, then a monthly subscription at
// the admin-set price (app-config captain.subscription_amount_egp); rider
// 3 free ride trips every 6 months.
//
// Anti-abuse binding (server-side, never trusted to the client): an
// eligibility identity is bound to device_id (app-supplied Android ID) +
// phone + account, stored ONLY as SHA-256 hashes. The identity survives
// account deletion and reinstall, so a new account on the same device or
// phone gets NO new freebie; it inherits the old period/counter (rider) or
// the already-used free month (captain). Every device ever bound stays
// bound (changing phones does not free the old device).
//
// Honest limits: MAC/IP are NOT used (Android randomises MACs, IPs are
// shared/NAT and change). Android ID changes on factory reset / new user
// profile / different signing key, and a rooted/emulator device can spoof
// it — the server cannot verify its authenticity without Play Integrity.
// A genuinely new phone + new SIM is a new identity; only the admin
// controls below (per-person disable/reset, global stop, reset-all) and
// the audit log govern the rest. A shared family device shares ONE
// eligibility — the admin can reset/grant per person when that is wrong.
//
// Controls (admin): per-offer global stop/re-enable (existing periods and
// free months FREEZE while stopped and shift by the stopped duration on
// re-enable; already-reserved free trips are honoured), reset-all (with
// explicit confirm), per-person reset / disable / enable / adjust, and an
// audit log of every grant, reservation, consumption, release, conflict
// and admin action.
import { createHash, randomUUID } from 'node:crypto';
import { row, all, run, nowIso } from './db.js';
import { getAppConfig, logAdminAudit } from './app-config.js';

export const OFFER_KINDS = ['captain_free_month', 'rider_free_trips'];
export const CAPTAIN_FREE_MONTHS = 1;
export const RIDER_FREE_TRIPS_PER_PERIOD = 3;
export const RIDER_FREE_TRIP_PERIOD_MONTHS = 6;
const KIND_BY_ROLE = { driver: 'captain_free_month', rider: 'rider_free_trips' };
const ROLE_BY_KIND = { captain_free_month: 'driver', rider_free_trips: 'rider' };

export function normalizeOfferKind(v) {
  if (v === 'captain' || v === 'captain_free_month' || v === 'free_month') return 'captain_free_month';
  if (v === 'rider' || v === 'rider_free_trips' || v === 'free_trips') return 'rider_free_trips';
  return null;
}
const hash = (domain, value) =>
  createHash('sha256').update(`buraq-offer:${domain}:${value}`).digest('hex');
const phoneHash = (phone) => (phone ? hash('phone', phone) : null);
const deviceHashOf = (deviceId) => (deviceId ? hash('device', deviceId) : null);
const accountHash = (id) => (id ? hash('account', id) : null);

// device_id from the app: body.device_id (alias android_id) or the
// X-Device-Id header. Android ID is 16 hex chars; accept 8-128 chars of a
// conservative charset so other stable install ids also work. Returns
// { deviceId } (null when absent) or { error: 'device_id_invalid' }.
export function parseDeviceId(req, body = {}) {
  let raw = body.device_id ?? body.android_id ?? null;
  if (raw === null || raw === '') raw = req?.headers?.['x-device-id'] ?? null;
  if (raw === null || raw === '') return { deviceId: null };
  if (typeof raw !== 'string') return { error: 'device_id_invalid' };
  const v = raw.trim();
  if (v.length < 8 || v.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(v) ||
      /^(unknown|null|undefined|0+)$/i.test(v)) {
    return { error: 'device_id_invalid' };
  }
  return { deviceId: v };
}

export function addMonths(date, months) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}
const iso = (ms) => new Date(ms).toISOString();
// User-facing Arabic messages use Arabic-Indic digits like the apps,
// with honest 1/2 grammar («يوم واحد/يومين», not «١ أيام»).
const arDigits = (v) => String(v).replace(/[0-9]/g,
  (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);
const arCount = (n, one, two, few, many) => n === 1 ? one
  : n === 2 ? two
  : `${arDigits(n)} ${n >= 3 && n <= 10 ? few : many}`;
const round2 = (n) => (n == null ? null : +Number(n).toFixed(2));

// ---------- audit ----------
export function auditOffer(event, { offerKind = '', role = '', accountId = '',
    identityId = '', tripId = '', actor = 'system', reason = '', details = {} } = {}) {
  run(`INSERT INTO offer_audit (id, event, offer_kind, account_role, account_id,
       identity_id, trip_id, actor, reason, details) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    randomUUID(), event, offerKind, role, accountId || '', identityId || '',
    tripId || '', actor || 'system', String(reason || '').slice(0, 500),
    JSON.stringify(details ?? {}));
  // Admin actions also land in the general admin audit log.
  if (actor && actor !== 'system' && !String(actor).includes(':')) {
    logAdminAudit(actor, `offers.${event}`,
      { offer_kind: offerKind, account_role: role, account_id: accountId || null,
        identity_id: identityId || null, trip_id: tripId || null,
        reason: String(reason || '').slice(0, 500), ...details });
  }
}
export function listOfferAudit({ limit = 50, offerKind = null, accountId = null,
    event = null } = {}) {
  const n = Math.min(500, Math.max(1, Math.floor(Number(limit)) || 50));
  let sql = 'SELECT * FROM offer_audit WHERE 1=1';
  const p = [];
  if (offerKind) { sql += ' AND offer_kind=?'; p.push(offerKind); }
  if (accountId) { sql += ' AND account_id=?'; p.push(accountId); }
  if (event) { sql += ' AND event=?'; p.push(event); }
  sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?';
  p.push(n);
  return all(sql, ...p).map((r) => {
    let details = {};
    try { details = JSON.parse(r.details || '{}'); } catch { details = {}; }
    return { ...r, details };
  });
}

// ---------- global controls ----------
function controlRow(kind) {
  run(`INSERT OR IGNORE INTO offer_controls (offer_kind, enabled) VALUES (?,1)`, kind);
  return row('SELECT * FROM offer_controls WHERE offer_kind=?', kind);
}
export function offerEnabled(kind) { return controlRow(kind).enabled === 1; }
export function getOfferControls({ publicView = false } = {}) {
  const out = {};
  for (const kind of OFFER_KINDS) {
    const c = controlRow(kind);
    out[kind] = {
      enabled: c.enabled === 1,
      stopped_at: c.stopped_at || null,
      // Who stopped an offer and why is admin-internal: the public
      // app-config must not leak admin ids / internal reasons.
      ...(publicView ? {} : { updated_by: c.updated_by || '',
        reason: c.reason || '' }),
      updated_at: c.updated_at,
      ...(kind === 'captain_free_month'
        ? { free_months: CAPTAIN_FREE_MONTHS,
            monthly_amount_egp: monthlyPriceEgp(),
            price_set: monthlyPriceEgp() !== null }
        : { free_trips_per_period: RIDER_FREE_TRIPS_PER_PERIOD,
            period_months: RIDER_FREE_TRIP_PERIOD_MONTHS,
            eligible_kinds: ['ride'] }),
    };
  }
  return out;
}
export function monthlyPriceEgp() {
  const v = getAppConfig().captain?.subscription_amount_egp;
  return v === null || v === undefined ? null : Number(v);
}

// ---------- identity lookup / keys ----------
function identityByKey(kind, keyType, keyHash) {
  if (!keyHash) return null;
  return row(`SELECT i.* FROM offer_identity_keys k
    JOIN offer_identities i ON i.id = k.identity_id
    WHERE k.offer_kind=? AND k.key_type=? AND k.key_hash=?`, kind, keyType, keyHash) || null;
}
const MAX_DEVICE_KEYS_PER_IDENTITY = 5;
function addKey(identity, keyType, keyHash) {
  if (!keyHash) return;
  // Device-key cap: binding unlimited device ids would let one account
  // poison eligibility for every future user of those devices (griefing)
  // and bloat the identity table. A family sharing a few phones fits in 5.
  if (keyType === 'device') {
    const existingKey = row(`SELECT identity_id FROM offer_identity_keys
      WHERE offer_kind=? AND key_type='device' AND key_hash=?`,
      identity.offer_kind, keyHash);
    if (!existingKey) {
      const n = row(`SELECT COUNT(*) AS c FROM offer_identity_keys
        WHERE identity_id=? AND key_type='device'`, identity.id).c;
      if (n >= MAX_DEVICE_KEYS_PER_IDENTITY) return;
    }
  }
  // A key held by ANOTHER identity is never stolen or silently merged.
  const existing = row(`SELECT identity_id FROM offer_identity_keys
    WHERE offer_kind=? AND key_type=? AND key_hash=?`,
    identity.offer_kind, keyType, keyHash);
  if (existing && existing.identity_id !== identity.id) return;
  run(`INSERT INTO offer_identity_keys (id, identity_id, offer_kind, key_type, key_hash)
       VALUES (?,?,?,?,?)
       ON CONFLICT(offer_kind, key_type, key_hash)
       DO UPDATE SET last_seen_at=datetime('now')`,
    randomUUID(), identity.id, identity.offer_kind, keyType, keyHash);
}
function accountExists(role, id) {
  if (!id) return false;
  return !!row(`SELECT id FROM ${role === 'driver' ? 'drivers' : 'riders'} WHERE id=?`, id);
}
function accountRow(role, id) {
  return row(`SELECT * FROM ${role === 'driver' ? 'drivers' : 'riders'} WHERE id=?`, id) || null;
}
// The identity that governs this account, by account key, then phone, then
// device. `owned` = it belongs to this account (or its owner is deleted
// and it can transfer); otherwise another live account owns it.
function findIdentity(role, acct) {
  const kind = KIND_BY_ROLE[role];
  const byAccount = identityByKey(kind, 'account', accountHash(acct.id));
  if (byAccount) return { identity: byAccount, owned: true, via: 'account' };
  for (const [via, keyHash] of [['phone', phoneHash(acct.phone)],
      ['device', acct.device_hash || null]]) {
    const found = identityByKey(kind, via, keyHash);
    if (found) {
      const ownerAlive = found.account_id && found.account_id !== acct.id &&
        accountExists(role, found.account_id);
      return { identity: found, owned: !ownerAlive, via };
    }
  }
  return { identity: null, owned: false, via: null };
}
function createIdentity(role, acct, { status = 'eligible', personDisabled = 0,
    reason = '' } = {}) {
  const kind = KIND_BY_ROLE[role];
  const id = randomUUID();
  const paused = personDisabled || !offerEnabled(kind);
  run(`INSERT INTO offer_identities (id, offer_kind, account_role, account_id,
       phone_hash, device_hash, status, person_disabled, disabled_reason,
       paused_since) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, kind, role, acct.id, phoneHash(acct.phone), acct.device_hash || null,
    status, personDisabled, reason, paused ? nowIso() : null);
  const identity = row('SELECT * FROM offer_identities WHERE id=?', id);
  addKey(identity, 'account', accountHash(acct.id));
  addKey(identity, 'phone', phoneHash(acct.phone));
  addKey(identity, 'device', acct.device_hash || null);
  return row('SELECT * FROM offer_identities WHERE id=?', id);
}
// Link this account (and its phone/device) to an owned identity, taking
// ownership when the previous account was deleted. Restores the rider
// period/counter or the captain free-month state onto the new account.
function claimIdentity(role, acct, identity, actor) {
  const transferred = identity.account_id && identity.account_id !== acct.id;
  run(`UPDATE offer_identities SET account_id=?, phone_hash=COALESCE(phone_hash,?),
       device_hash=COALESCE(device_hash,?), updated_at=? WHERE id=?`,
    acct.id, phoneHash(acct.phone), acct.device_hash || null, nowIso(), identity.id);
  const fresh = row('SELECT * FROM offer_identities WHERE id=?', identity.id);
  addKey(fresh, 'account', accountHash(acct.id));
  addKey(fresh, 'phone', phoneHash(acct.phone));
  addKey(fresh, 'device', acct.device_hash || null);
  if (transferred) {
    auditOffer('identity_transferred', { offerKind: identity.offer_kind, role,
      accountId: acct.id, identityId: identity.id, actor,
      details: { previous_account_id: identity.account_id } });
    if (role === 'rider' && identity.period_started_at) {
      run(`UPDATE riders SET free_trip_period_started_at=?,
           free_trip_period_ends_at=?, free_trips_total=?, free_trips_used=?,
           updated_at=? WHERE id=?`,
        identity.period_started_at, identity.period_ends_at,
        identity.trips_total, identity.trips_used, nowIso(), acct.id);
    }
    if (role === 'driver' && identity.granted_at) {
      run(`UPDATE drivers SET subscription_plan='free_first_month',
           subscription_started_at=?, subscription_expires_at=?,
           subscription_amount_egp=0, updated_at=? WHERE id=?`,
        identity.granted_at, identity.free_expires_at, nowIso(), acct.id);
    }
  }
  return row('SELECT * FROM offer_identities WHERE id=?', identity.id);
}

// Bind a supplied device_id to the account. A clean new device is added to
// the account's identity keys (old devices stay bound); a device owned by
// another live account is a conflict — recorded once, never silently
// merged, and the account stays ineligible until the admin resolves it.
export function bindDevice(role, acct, deviceId, actor = 'system') {
  if (!deviceId || !acct) return acct;
  const dh = deviceHashOf(deviceId);
  const table = role === 'driver' ? 'drivers' : 'riders';
  if (acct.device_hash === dh) return acct;
  const kind = KIND_BY_ROLE[role];
  const owner = identityByKey(kind, 'device', dh);
  const conflict = owner && owner.account_id && owner.account_id !== acct.id &&
    accountExists(role, owner.account_id);
  run(`UPDATE ${table} SET device_hash=?, offer_conflict_identity_id=?, updated_at=?
       WHERE id=?`, dh, conflict ? owner.id : null, nowIso(), acct.id);
  const fresh = accountRow(role, acct.id);
  if (conflict) {
    if (acct.offer_conflict_identity_id !== owner.id) {
      auditOffer('device_conflict', { offerKind: kind, role, accountId: acct.id,
        identityId: owner.id, actor,
        reason: 'device_already_bound_to_another_account' });
    }
    return fresh;
  }
  const { identity, owned } = findIdentity(role, fresh);
  if (identity && owned) {
    const claimed = claimIdentity(role, fresh, identity, actor);
    addKey(claimed, 'device', dh);
    run('UPDATE offer_identities SET device_hash=?, updated_at=? WHERE id=?',
      dh, nowIso(), claimed.id);
    if (acct.device_hash && acct.device_hash !== dh) {
      auditOffer('device_changed', { offerKind: kind, role, accountId: acct.id,
        identityId: claimed.id, actor });
    }
  }
  return accountRow(role, acct.id);
}

// ---------- pause / freeze accounting ----------
// Effective pause = global stop OR per-person disable. paused_since marks
// the transition into pause; on full unpause the rider period end /
// captain free-month expiry shifts by the paused duration, so stopping an
// offer never eats the benefit. Paid subscriptions never shift.
function refreshPause(identity, now = Date.now()) {
  const paused = !offerEnabled(identity.offer_kind) || identity.person_disabled === 1;
  if (paused && !identity.paused_since) {
    run('UPDATE offer_identities SET paused_since=?, updated_at=? WHERE id=?',
      iso(now), nowIso(), identity.id);
  } else if (!paused && identity.paused_since) {
    const shiftMs = Math.max(0, now - new Date(identity.paused_since).getTime());
    if (shiftMs > 0) {
      if (identity.offer_kind === 'rider_free_trips' && identity.period_ends_at &&
          new Date(identity.period_ends_at).getTime() > new Date(identity.paused_since).getTime()) {
        const ends = iso(new Date(identity.period_ends_at).getTime() + shiftMs);
        run('UPDATE offer_identities SET period_ends_at=? WHERE id=?', ends, identity.id);
        if (identity.account_id) {
          run(`UPDATE riders SET free_trip_period_ends_at=?, updated_at=?
               WHERE id=? AND free_trip_period_started_at=?`,
            ends, nowIso(), identity.account_id, identity.period_started_at);
        }
      }
      if (identity.offer_kind === 'captain_free_month' && identity.free_expires_at &&
          new Date(identity.free_expires_at).getTime() > new Date(identity.paused_since).getTime()) {
        const expires = iso(new Date(identity.free_expires_at).getTime() + shiftMs);
        run('UPDATE offer_identities SET free_expires_at=? WHERE id=?', expires, identity.id);
        if (identity.account_id) {
          run(`UPDATE drivers SET subscription_expires_at=?, updated_at=?
               WHERE id=? AND subscription_plan='free_first_month'`,
            expires, nowIso(), identity.account_id);
        }
      }
    }
    run('UPDATE offer_identities SET paused_since=NULL, updated_at=? WHERE id=?',
      nowIso(), identity.id);
  }
  return row('SELECT * FROM offer_identities WHERE id=?', identity.id);
}
function isPaused(identity) {
  return !!identity && (!offerEnabled(identity.offer_kind) ||
    identity.person_disabled === 1);
}

// ---------- rider free trips ----------
function reservedCount(riderId, periodStartedAt) {
  if (!riderId || !periodStartedAt) return 0;
  return row(`SELECT COUNT(*) AS c FROM trips WHERE rider_id=?
    AND free_trip_status='reserved' AND free_trip_period_started_at=?`,
    riderId, periodStartedAt).c;
}
// Lazy period rollover: every 6 months from the original anchor, unused
// trips expire (no accumulation), counter resets. Never rolls while paused.
function rolloverRider(rider, identity) {
  if (!rider.free_trip_period_ends_at || isPaused(identity)) return rider;
  let start = rider.free_trip_period_started_at;
  let end = rider.free_trip_period_ends_at;
  if (new Date(end).getTime() > Date.now()) return rider;
  while (new Date(end).getTime() <= Date.now()) {
    start = end;
    end = addMonths(end, RIDER_FREE_TRIP_PERIOD_MONTHS).toISOString();
  }
  run(`UPDATE riders SET free_trip_period_started_at=?, free_trip_period_ends_at=?,
       free_trips_total=?, free_trips_used=0, updated_at=? WHERE id=?`,
    start, end, RIDER_FREE_TRIPS_PER_PERIOD, nowIso(), rider.id);
  if (identity) {
    run(`UPDATE offer_identities SET period_started_at=?, period_ends_at=?,
         trips_total=?, trips_used=0, updated_at=? WHERE id=?`,
      start, end, RIDER_FREE_TRIPS_PER_PERIOD, nowIso(), identity.id);
  }
  auditOffer('period_renewed', { offerKind: 'rider_free_trips', role: 'rider',
    accountId: rider.id, identityId: identity?.id || '',
    details: { period_started_at: start, period_ends_at: end } });
  return accountRow('rider', rider.id);
}
export function freeTripsView(rider) {
  if (!rider) return null;
  const { identity, owned } = findIdentity('rider', rider);
  const fresh = identity && owned ? rolloverRider(rider, identity) : rider;
  const enabled = offerEnabled('rider_free_trips');
  const personDisabled = !!(identity && owned && identity.person_disabled);
  const hasPeriod = !!fresh.free_trip_period_started_at;
  const reserved = hasPeriod
    ? reservedCount(fresh.id, fresh.free_trip_period_started_at) : 0;
  const total = hasPeriod ? (fresh.free_trips_total || 0) : 0;
  const used = hasPeriod ? (fresh.free_trips_used || 0) : 0;
  const remaining = Math.max(0, total - used - reserved);
  let status, reason = '';
  if (identity && !owned) { status = 'ineligible'; reason = 'device_or_phone_already_used'; }
  else if (!enabled) { status = 'offer_stopped'; reason = 'offer_stopped_by_admin'; }
  else if (personDisabled) { status = 'disabled'; reason = identity.disabled_reason || 'disabled_by_admin'; }
  else if (!hasPeriod && !fresh.device_hash) { status = 'pending_device'; reason = 'device_id_required'; }
  else if (!hasPeriod) { status = 'pending_grant'; reason = 'not_granted_yet'; }
  else if (remaining > 0) { status = 'active'; }
  else { status = 'exhausted'; reason = 'no_free_trips_left_this_period'; }
  return {
    status, reason,
    offer_enabled: enabled,
    person_disabled: personDisabled,
    device_bound: !!fresh.device_hash,
    eligible_kinds: ['ride'],
    free_trips_per_period: RIDER_FREE_TRIPS_PER_PERIOD,
    period_months: RIDER_FREE_TRIP_PERIOD_MONTHS,
    period_started_at: fresh.free_trip_period_started_at || null,
    period_ends_at: fresh.free_trip_period_ends_at || null,
    total, used, reserved, remaining,
    can_use_now: status === 'active' && remaining > 0,
    message_ar: status === 'active'
      ? `عندك ${arCount(remaining, 'مشوار مجاني واحد', 'مشوارين مجانيين', 'مشاوير مجانية', 'مشوار مجاني')} في الفترة دي.`
      : status === 'pending_device'
        ? 'المشاوير المجانية بتتفعّل من التطبيق على تليفونك.'
        : status === 'offer_stopped'
          ? 'عرض المشاوير المجانية واقف دلوقتي من الإدارة.'
          : status === 'disabled'
            ? 'المشاوير المجانية موقوفة لحسابك من الإدارة.'
            : status === 'ineligible'
              ? 'المشاوير المجانية اتاخدت قبل كده على نفس التليفون أو الرقم.'
              : status === 'exhausted'
                ? 'خلصت مشاويرك المجانية في الفترة دي، وهتتجدد في الفترة الجاية.'
                : '',
  };
}
// Grant/claim the rider's free-trip period when he is eligible. Called on
// register / login / status / trip creation (device supplied by the app).
export function ensureRiderOffer(rider, actor = 'system') {
  if (!rider) return null;
  let { identity, owned } = findIdentity('rider', rider);
  if (identity && !owned) return accountRow('rider', rider.id);
  if (identity && owned) {
    identity = claimIdentity('rider', rider, identity, actor);
    identity = refreshPause(identity);
    rider = accountRow('rider', rider.id);
    if (rider.free_trip_period_started_at) return rolloverRider(rider, identity);
    if (isPaused(identity) || !rider.device_hash) return rider;
    return grantRiderPeriod(rider, identity, actor);
  }
  if (!rider.device_hash || !offerEnabled('rider_free_trips')) return rider;
  identity = createIdentity('rider', rider);
  return grantRiderPeriod(accountRow('rider', rider.id), identity, actor);
}
function grantRiderPeriod(rider, identity, actor) {
  const start = nowIso();
  const end = addMonths(start, RIDER_FREE_TRIP_PERIOD_MONTHS).toISOString();
  run(`UPDATE riders SET free_trip_period_started_at=?, free_trip_period_ends_at=?,
       free_trips_total=?, free_trips_used=0, updated_at=? WHERE id=?`,
    start, end, RIDER_FREE_TRIPS_PER_PERIOD, nowIso(), rider.id);
  run(`UPDATE offer_identities SET status='granted', granted_at=COALESCE(granted_at,?),
       period_started_at=?, period_ends_at=?, trips_total=?, trips_used=0,
       updated_at=? WHERE id=?`,
    start, start, end, RIDER_FREE_TRIPS_PER_PERIOD, nowIso(), identity.id);
  auditOffer('granted', { offerKind: 'rider_free_trips', role: 'rider',
    accountId: rider.id, identityId: identity.id, actor,
    details: { period_started_at: start, period_ends_at: end,
      total: RIDER_FREE_TRIPS_PER_PERIOD } });
  return accountRow('rider', rider.id);
}

// Decide whether this trip takes a free trip. Saleh (2026-12-14): the
// rider CHOSES per trip with the «مشوار مجاني» toggle — a free trip is
// NEVER auto-consumed. Only explicit use_free_trip=true applies one
// (with none available that is an honest refusal, the app promised
// 0 EGP); absent/false pays the normal fare and preserves the balance.
export function planFreeTrip(rider, kind, fare, useFreeTrip) {
  const view = rider ? freeTripsView(rider) : null;
  if (useFreeTrip !== true) return { apply: false, view };
  if (kind !== 'ride') {
    return useFreeTrip === true
      ? { apply: false, error: 'free_trip_not_for_kind', view }
      : { apply: false, view };
  }
  if (!rider) {
    return useFreeTrip === true
      ? { apply: false, error: 'free_trip_requires_account', view: null }
      : { apply: false, view: null };
  }
  if (fare == null) {
    return useFreeTrip === true
      ? { apply: false, error: 'free_trip_fare_unknown', view }
      : { apply: false, view };
  }
  if (!view.can_use_now) {
    return useFreeTrip === true
      ? { apply: false, error: 'free_trip_unavailable', reason: view.reason, view }
      : { apply: false, view };
  }
  return { apply: true, view, period_started_at: view.period_started_at };
}
export function markFreeTripReserved(trip, actor = 'system') {
  auditOffer('free_trip_reserved', { offerKind: 'rider_free_trips', role: 'rider',
    accountId: trip.rider_id || '', tripId: trip.id, actor,
    details: { original_fare_egp: trip.original_fare_egp,
      period_started_at: trip.free_trip_period_started_at } });
}
// Completion consumes; cancellation / no_driver releases (counter back).
// A trip reserved in a previous period never eats the new period.
export function settleFreeTrip(trip, outcome, actor = 'system') {
  if (!trip || trip.free_trip_status !== 'reserved') return false;
  const status = outcome === 'consumed' ? 'consumed' : 'released';
  // Atomic flip: only the caller that moves reserved->settled counts
  // the free trip; repeats of completion/cancel settle nothing twice.
  const flipped = run(`UPDATE trips SET free_trip_status=?, updated_at=?
    WHERE id=? AND free_trip_status='reserved'`,
    status, nowIso(), trip.id);
  if (!flipped.changes) return false;
  if (status === 'consumed' && trip.rider_id) {
    const rider = accountRow('rider', trip.rider_id);
    if (rider && rider.free_trip_period_started_at ===
        trip.free_trip_period_started_at) {
      run('UPDATE riders SET free_trips_used=free_trips_used+1, updated_at=? WHERE id=?',
        nowIso(), rider.id);
      const { identity, owned } = findIdentity('rider', rider);
      if (identity && owned &&
          identity.period_started_at === trip.free_trip_period_started_at) {
        run('UPDATE offer_identities SET trips_used=trips_used+1, updated_at=? WHERE id=?',
          nowIso(), identity.id);
      }
    }
  }
  auditOffer(status === 'consumed' ? 'free_trip_consumed' : 'free_trip_released',
    { offerKind: 'rider_free_trips', role: 'rider',
      accountId: trip.rider_id || '', tripId: trip.id, actor,
      details: { original_fare_egp: trip.original_fare_egp,
        period_started_at: trip.free_trip_period_started_at } });
  return true;
}

// ---------- captain subscription ----------
export function subscriptionView(d, now = Date.now()) {
  if (!d) return null;
  const { identity, owned } = findIdentity('driver', d);
  const enabled = offerEnabled('captain_free_month');
  const personDisabled = !!(identity && owned && identity.person_disabled);
  const monthly = monthlyPriceEgp();
  const expiresAt = d.subscription_expires_at || null;
  const plan = d.subscription_plan ||
    (expiresAt ? (d.subscription_amount_egp ? 'paid' : 'admin_grant') : '');
  const pausedByPerson = plan === 'free_first_month' && personDisabled &&
    !!expiresAt && new Date(expiresAt).getTime() > now;
  const paused = plan === 'free_first_month' &&
    (!enabled || personDisabled) && !!expiresAt &&
    new Date(expiresAt).getTime() > now;
  let status, daysLeft = null, reminder = { needed: false, level: 'none', message_ar: '' };
  if (!expiresAt) {
    status = identity && !owned ? 'ineligible'
      : personDisabled ? 'disabled'
      : !enabled && !identity?.granted_at ? 'offer_stopped'
      : 'none';
  } else {
    const msLeft = new Date(expiresAt).getTime() - now;
    daysLeft = Math.ceil(msLeft / 86400000);
    status = paused ? 'paused'
      : msLeft <= 0 ? 'expired' : daysLeft <= 3 ? 'expiring_soon' : 'active';
    const message = status === 'expired'
      ? (monthly === null
          ? 'اشتراكك خلص، وسعر الاشتراك الشهري لسه ما اتحددش من الإدارة.'
          : `اشتراكك خلص. جدّد الاشتراك الشهري (${arDigits(monthly)} جنيه) عشان تكمل شغل على بُراق.`)
      : status === 'expiring_soon'
        ? `اشتراكك هيخلص كمان ${arCount(daysLeft, 'يوم واحد', 'يومين', 'أيام', 'يوم')}. جدّده قبل ما يخلص.`
        : status === 'paused'
          ? 'الشهر المجاني واقف دلوقتي من الإدارة، ومدته محفوظة لما يرجع.'
          : '';
    reminder = { needed: ['expired', 'expiring_soon'].includes(status),
      level: status, message_ar: message };
  }
  const eligibility = {
    device_bound: !!d.device_hash,
    offer_enabled: enabled,
    person_disabled: personDisabled,
    free_month_granted: !!(identity && owned && identity.granted_at) ||
      plan === 'free_first_month',
    free_month_granted_at: identity && owned ? identity.granted_at : null,
    eligible_for_free_month: !identity?.granted_at &&
      !(identity && !owned) && enabled && !personDisabled,
    reason: identity && !owned ? 'device_or_phone_already_used'
      : personDisabled ? (identity.disabled_reason || 'disabled_by_admin')
      : !enabled && !identity?.granted_at ? 'offer_stopped_by_admin'
      : !d.device_hash && !identity?.granted_at ? 'device_id_required'
      : identity?.granted_at ? 'already_granted' : '',
  };
  const view = {
    status,
    plan: plan || 'none',
    is_free: plan === 'free_first_month',
    started_at: d.subscription_started_at || null,
    expires_at: expiresAt,
    amount_egp: d.subscription_amount_egp ?? null,
    // Penalty cash this captain collected for the admin, credited
    // against his monthly subscription (src/penalties.js).
    subscription_credit_balance_egp:
      round2(d.subscription_credit_egp || 0),
    monthly_amount_egp: monthly,
    price_set: monthly !== null,
    days_left: daysLeft,
    reminder,
    eligibility,
    paused_by_person: pausedByPerson,
    paused_by_admin_stop: paused && !personDisabled,
  };
  view.enforcement = subscriptionEnforcement(d, view, now);
  return view;
}
// When does an unpaid/expired subscription stop work? Once the admin set a
// monthly price (>0), a captain needs a live subscription (free month or
// paid) to go online / receive offers. Before a price is set, an expired
// free month is grace (nobody can pay an unset price); an expired PAID or
// admin-granted period still blocks. An in-progress trip always completes.
export function subscriptionEnforcement(d, view = null, now = Date.now()) {
  const v = view || subscriptionView(d, now);
  const monthly = v.monthly_amount_egp;
  const priceActive = monthly !== null && monthly > 0;
  if (v.status === 'active' || v.status === 'expiring_soon') {
    return { blocked: false, reason: '' };
  }
  if (v.status === 'paused') {
    // Per-person disable blocks until he pays or the admin re-enables;
    // a global stop with no price set is grace (nobody can pay yet).
    if (v.paused_by_person) return { blocked: true, reason: 'subscription_disabled_by_admin' };
    return priceActive
      ? { blocked: true, reason: 'subscription_paused' }
      : { blocked: false, reason: 'price_not_set_grace' };
  }
  if (v.status === 'expired') {
    if (priceActive || (v.amount_egp ?? 0) > 0 ||
        ['paid', 'admin_grant'].includes(v.plan)) {
      return { blocked: true, reason: 'subscription_expired' };
    }
    return { blocked: false, reason: 'price_not_set_grace' };
  }
  // none / ineligible / disabled / offer_stopped: no live subscription.
  if (priceActive) return { blocked: true, reason: 'subscription_required' };
  return { blocked: false, reason: 'price_not_set_grace' };
}
export function subscriptionBlocksWork(d) {
  return subscriptionEnforcement(d).blocked;
}
// Grant the free first month when the captain is approved, device-bound,
// eligible and the offer is on. Called on approval / login / online /
// status. A captain who registered before the app sent device_id gets his
// month when the device first binds after approval.
export function ensureCaptainOffer(driver, actor = 'system') {
  if (!driver) return null;
  let { identity, owned } = findIdentity('driver', driver);
  if (identity && !owned) return accountRow('driver', driver.id);
  if (identity && owned) {
    identity = claimIdentity('driver', driver, identity, actor);
    identity = refreshPause(identity);
    driver = accountRow('driver', driver.id);
    if (identity.granted_at || isPaused(identity)) return driver;
  }
  if (driver.status !== 'approved' || !driver.device_hash ||
      !offerEnabled('captain_free_month')) {
    return accountRow('driver', driver.id);
  }
  if (driver.subscription_expires_at &&
      new Date(driver.subscription_expires_at).getTime() > Date.now()) {
    return driver; // already on a live paid/admin period; free month not burned
  }
  if (!identity) identity = createIdentity('driver', driver);
  return grantCaptainFreeMonth(accountRow('driver', driver.id), identity, actor);
}
function grantCaptainFreeMonth(driver, identity, actor) {
  const start = nowIso();
  const expires = addMonths(start, CAPTAIN_FREE_MONTHS).toISOString();
  run(`UPDATE drivers SET subscription_plan='free_first_month',
       subscription_started_at=?, subscription_expires_at=?,
       subscription_amount_egp=0, updated_at=? WHERE id=?`,
    start, expires, nowIso(), driver.id);
  run(`UPDATE offer_identities SET status='granted', granted_at=?,
       free_expires_at=?, updated_at=? WHERE id=?`,
    start, expires, nowIso(), identity.id);
  auditOffer('granted', { offerKind: 'captain_free_month', role: 'driver',
    accountId: driver.id, identityId: identity.id, actor,
    details: { started_at: start, expires_at: expires, amount_egp: 0 } });
  return accountRow('driver', driver.id);
}
// Admin explicitly grants a free month (override): consumes eligibility
// even without a device, so it can never be granted twice by accident.
export function adminGrantCaptainFreeMonth(driver, actor, reason = '') {
  let { identity, owned } = findIdentity('driver', driver);
  if (!identity) identity = createIdentity('driver', driver);
  else if (owned) identity = claimIdentity('driver', driver, identity, actor);
  else {
    // Owned by another live account: admin override still grants THIS
    // captain, bound to his own account/phone keys in a fresh identity
    // only where keys are free; conflicting keys stay with the owner.
    identity = createIdentityForced('driver', driver);
  }
  run(`UPDATE offer_identities SET person_disabled=0, disabled_reason=''
       WHERE id=?`, identity.id);
  identity = refreshPause(row('SELECT * FROM offer_identities WHERE id=?', identity.id));
  const granted = grantCaptainFreeMonth(accountRow('driver', driver.id), identity, actor);
  auditOffer('admin_grant_free_month', { offerKind: 'captain_free_month',
    role: 'driver', accountId: driver.id, identityId: identity.id, actor, reason });
  return granted;
}
function createIdentityForced(role, acct) {
  const kind = KIND_BY_ROLE[role];
  const id = randomUUID();
  run(`INSERT INTO offer_identities (id, offer_kind, account_role, account_id,
       phone_hash, device_hash, status) VALUES (?,?,?,?,?,?,'eligible')`,
    id, kind, role, acct.id, phoneHash(acct.phone), acct.device_hash || null);
  const identity = row('SELECT * FROM offer_identities WHERE id=?', id);
  // Only keys nobody else holds (unique index would reject the rest).
  for (const [keyType, keyHash] of [['account', accountHash(acct.id)],
      ['phone', phoneHash(acct.phone)], ['device', acct.device_hash || null]]) {
    if (keyHash && !identityByKey(kind, keyType, keyHash)) addKey(identity, keyType, keyHash);
  }
  return identity;
}
export function markCaptainPaid(driver, actor, details = {}) {
  const { identity, owned } = findIdentity('driver', driver);
  auditOffer('subscription_renewed', { offerKind: 'captain_free_month',
    role: 'driver', accountId: driver.id,
    identityId: identity && owned ? identity.id : '', actor, details });
}

// ---------- admin controls ----------
function identityForPerson(role, acct, { create = false, actor = 'admin' } = {}) {
  const { identity, owned } = findIdentity(role, acct);
  if (identity && owned) return claimIdentity(role, acct, identity, actor);
  if (identity && !owned) return null; // another live account owns it
  return create ? createIdentity(role, acct) : null;
}
export function setPersonOfferDisabled(role, acct, disabled, actor, reason = '') {
  const kind = KIND_BY_ROLE[role];
  let identity = identityForPerson(role, acct, { create: true, actor });
  if (!identity) {
    // Eligibility is owned by another live account: disabling THIS person
    // is recorded on a forced identity so enable/disable stays per-person.
    identity = createIdentityForced(role, acct);
  }
  run(`UPDATE offer_identities SET person_disabled=?, disabled_reason=?,
       status=CASE WHEN ? THEN 'disabled'
                   WHEN granted_at IS NOT NULL THEN 'granted' ELSE 'eligible' END,
       updated_at=? WHERE id=?`,
    disabled ? 1 : 0, disabled ? reason : '', disabled ? 1 : 0, nowIso(), identity.id);
  identity = refreshPause(row('SELECT * FROM offer_identities WHERE id=?', identity.id));
  auditOffer(disabled ? 'person_disabled' : 'person_enabled',
    { offerKind: kind, role, accountId: acct.id, identityId: identity.id,
      actor, reason });
  // Enabling may immediately grant (device bound + eligible + offer on).
  const fresh = accountRow(role, acct.id);
  return role === 'rider' ? ensureRiderOffer(fresh, actor)
    : ensureCaptainOffer(fresh, actor);
}
export function adjustRiderFreeTrips(rider, { remaining, used, add }, actor, reason = '') {
  let identity = identityForPerson('rider', rider, { create: false, actor });
  if (!rider.free_trip_period_started_at) {
    // No period yet: start one now (admin grant), device or not.
    if (!identity) identity = createIdentity('rider', rider);
    rider = grantRiderPeriod(rider, identity, actor);
    identity = row('SELECT * FROM offer_identities WHERE id=?', identity.id);
  }
  rider = rolloverRider(accountRow('rider', rider.id), identity);
  const reserved = reservedCount(rider.id, rider.free_trip_period_started_at);
  let total = rider.free_trips_total || 0;
  let usedCount = rider.free_trips_used || 0;
  if (remaining !== undefined) total = usedCount + reserved + remaining;
  if (add !== undefined) total += add;
  if (used !== undefined) usedCount = used;
  total = Math.max(0, Math.min(1000, total));
  usedCount = Math.max(0, Math.min(total, usedCount));
  run('UPDATE riders SET free_trips_total=?, free_trips_used=?, updated_at=? WHERE id=?',
    total, usedCount, nowIso(), rider.id);
  if (identity) {
    run('UPDATE offer_identities SET trips_total=?, trips_used=?, updated_at=? WHERE id=?',
      total, usedCount, nowIso(), identity.id);
  }
  auditOffer('free_trips_adjusted', { offerKind: 'rider_free_trips', role: 'rider',
    accountId: rider.id, identityId: identity?.id || '', actor, reason,
    details: { total, used: usedCount, reserved,
      remaining: Math.max(0, total - usedCount - reserved) } });
  return accountRow('rider', rider.id);
}
export function resetRiderPeriod(rider, actor, reason = '') {
  let identity = identityForPerson('rider', rider, { create: true, actor });
  if (!identity) identity = createIdentityForced('rider', rider);
  const fresh = grantRiderPeriod(accountRow('rider', rider.id), identity, actor);
  auditOffer('period_reset', { offerKind: 'rider_free_trips', role: 'rider',
    accountId: rider.id, identityId: identity.id, actor, reason });
  return fresh;
}
// Per-person eligibility reset: forget the binding (device/phone/account),
// clear the current benefit, then grant fresh when possible. Reserved
// free trips are released and their fare restored honestly.
export function resetPersonEligibility(role, acct, actor, reason = '',
    { grant = true } = {}) {
  const kind = KIND_BY_ROLE[role];
  const { identity, owned } = findIdentity(role, acct);
  let released = 0;
  if (role === 'rider') {
    const reservedTrips = all(`SELECT * FROM trips WHERE rider_id=?
      AND free_trip_status='reserved'`, acct.id);
    for (const t of reservedTrips) {
      settleFreeTrip(t, 'released', actor);
      run(`UPDATE trips SET fare=COALESCE(original_fare_egp, fare), discount_egp=0,
           payable_egp=NULL, free_trip=0, free_trip_status='',
           free_trip_period_started_at=NULL,
           updated_at=? WHERE id=?`, nowIso(), t.id);
      released++;
    }
    run(`UPDATE riders SET free_trip_period_started_at=NULL,
         free_trip_period_ends_at=NULL, free_trips_total=0, free_trips_used=0,
         offer_conflict_identity_id=NULL, updated_at=? WHERE id=?`, nowIso(), acct.id);
  } else {
    const d = accountRow('driver', acct.id);
    if (d.subscription_plan === 'free_first_month') {
      run(`UPDATE drivers SET subscription_plan='', subscription_started_at=NULL,
           subscription_expires_at=NULL, subscription_amount_egp=NULL,
           offer_conflict_identity_id=NULL, updated_at=? WHERE id=?`, nowIso(), acct.id);
    } else {
      run('UPDATE drivers SET offer_conflict_identity_id=NULL, updated_at=? WHERE id=?',
        nowIso(), acct.id);
    }
  }
  if (identity && owned) {
    run('DELETE FROM offer_identity_keys WHERE identity_id=?', identity.id);
    run('DELETE FROM offer_identities WHERE id=?', identity.id);
  }
  auditOffer('eligibility_reset', { offerKind: kind, role, accountId: acct.id,
    identityId: identity && owned ? identity.id : '', actor, reason,
    details: { released_reservations: released, grant } });
  const fresh = accountRow(role, acct.id);
  if (!grant) return fresh;
  const after = findIdentity(role, fresh);
  if (after.identity && !after.owned) {
    // Admin reset for a person blocked by a shared device/phone: grant him
    // his own eligibility explicitly (the other person's is untouched).
    const forced = createIdentityForced(role, fresh);
    if (role === 'rider') {
      return offerEnabled(kind) ? grantRiderPeriod(fresh, forced, actor) : fresh;
    }
    return fresh.status === 'approved' && offerEnabled(kind)
      ? grantCaptainFreeMonth(fresh, forced, actor) : fresh;
  }
  return role === 'rider' ? ensureRiderOffer(fresh, actor)
    : ensureCaptainOffer(fresh, actor);
}
// Global stop / re-enable for ONE offer. Freezes/unfreezes every identity.
export function setOfferEnabled(kind, enabled, actor, reason = '') {
  const before = controlRow(kind);
  if ((before.enabled === 1) === enabled) {
    return { kind, enabled, changed: false, controls: getOfferControls() };
  }
  run(`UPDATE offer_controls SET enabled=?, stopped_at=?, updated_by=?,
       reason=?, updated_at=? WHERE offer_kind=?`,
    enabled ? 1 : 0, enabled ? null : nowIso(), actor, reason, nowIso(), kind);
  const identities = all('SELECT * FROM offer_identities WHERE offer_kind=?', kind);
  for (const identity of identities) refreshPause(identity);
  auditOffer(enabled ? 'offer_enabled' : 'offer_stopped',
    { offerKind: kind, actor, reason,
      details: { identities_affected: identities.length } });
  return { kind, enabled, changed: true,
    identities_affected: identities.length, controls: getOfferControls() };
}
// Reset ALL eligibility for one offer (or both): every binding forgotten,
// current benefits cleared, reserved free trips released with fare
// restored, then fresh grants for accounts that can take them now
// (device-bound riders; approved device-bound captains). Paid captain
// subscriptions are untouched. Caller must have confirmed explicitly.
export function resetAllOffers(kindOrAll, actor, reason = '') {
  const kinds = kindOrAll === 'all' ? OFFER_KINDS : [kindOrAll];
  const summary = {};
  for (const kind of kinds) {
    const role = ROLE_BY_KIND[kind];
    const identities = all('SELECT * FROM offer_identities WHERE offer_kind=?', kind);
    let released = 0, cleared = 0, regranted = 0;
    if (kind === 'rider_free_trips') {
      const reservedTrips = all(
        "SELECT * FROM trips WHERE free_trip_status='reserved'");
      for (const t of reservedTrips) {
        settleFreeTrip(t, 'released', actor);
        run(`UPDATE trips SET fare=COALESCE(original_fare_egp, fare), discount_egp=0,
             payable_egp=NULL, free_trip=0, free_trip_status='',
             free_trip_period_started_at=NULL,
             updated_at=? WHERE id=?`, nowIso(), t.id);
        released++;
      }
      cleared = row(`SELECT COUNT(*) AS c FROM riders
        WHERE free_trip_period_started_at IS NOT NULL`).c;
      run(`UPDATE riders SET free_trip_period_started_at=NULL,
           free_trip_period_ends_at=NULL, free_trips_total=0, free_trips_used=0,
           offer_conflict_identity_id=NULL, updated_at=?`, nowIso());
    } else {
      cleared = row(`SELECT COUNT(*) AS c FROM drivers
        WHERE subscription_plan='free_first_month'`).c;
      run(`UPDATE drivers SET subscription_plan='', subscription_started_at=NULL,
           subscription_expires_at=NULL, subscription_amount_egp=NULL,
           updated_at=? WHERE subscription_plan='free_first_month'`, nowIso());
      run('UPDATE drivers SET offer_conflict_identity_id=NULL');
    }
    run('DELETE FROM offer_identity_keys WHERE offer_kind=?', kind);
    run('DELETE FROM offer_identities WHERE offer_kind=?', kind);
    // Fresh grants now for everyone who can take one.
    if (offerEnabled(kind)) {
      const accounts = kind === 'rider_free_trips'
        ? all('SELECT * FROM riders WHERE device_hash IS NOT NULL')
        : all(`SELECT * FROM drivers WHERE device_hash IS NOT NULL
               AND status='approved' AND is_demo=0`);
      for (const acct of accounts) {
        const fresh = role === 'rider' ? ensureRiderOffer(acct, actor)
          : ensureCaptainOffer(acct, actor);
        if (role === 'rider' ? fresh.free_trip_period_started_at
            : fresh.subscription_plan === 'free_first_month') regranted++;
      }
    }
    summary[kind] = { identities_deleted: identities.length,
      benefits_cleared: cleared, reservations_released: released, regranted };
    auditOffer('reset_all', { offerKind: kind, actor, reason,
      details: summary[kind] });
  }
  return summary;
}
// Admin lookup by phone and/or device_id: who holds the eligibility?
export function lookupEligibility({ phone = null, deviceId = null } = {}) {
  const out = [];
  for (const kind of OFFER_KINDS) {
    const found = new Map();
    for (const [keyType, keyHash] of [['phone', phoneHash(phone)],
        ['device', deviceHashOf(deviceId)]]) {
      const identity = identityByKey(kind, keyType, keyHash);
      if (identity) found.set(identity.id, identity);
    }
    for (const identity of found.values()) out.push(adminIdentityView(identity));
  }
  return out;
}
export function adminIdentityView(identity) {
  if (!identity) return null;
  return {
    id: identity.id,
    offer_kind: identity.offer_kind,
    account_role: identity.account_role,
    account_id: identity.account_id,
    account_exists: accountExists(identity.account_role, identity.account_id),
    status: identity.status,
    person_disabled: identity.person_disabled === 1,
    disabled_reason: identity.disabled_reason || '',
    paused: isPaused(identity),
    paused_since: identity.paused_since || null,
    device_bound: !!identity.device_hash,
    device_fingerprint: identity.device_hash
      ? identity.device_hash.slice(0, 12) : null,
    phone_bound: !!identity.phone_hash,
    granted_at: identity.granted_at || null,
    period_started_at: identity.period_started_at || null,
    period_ends_at: identity.period_ends_at || null,
    trips_total: identity.trips_total,
    trips_used: identity.trips_used,
    free_expires_at: identity.free_expires_at || null,
    created_at: identity.created_at,
    updated_at: identity.updated_at,
  };
}
export function adminOfferViewFor(role, acct) {
  const { identity, owned } = findIdentity(role, acct);
  return {
    identity: identity ? adminIdentityView(identity) : null,
    identity_owned_by_this_account: identity ? owned : null,
    device_bound: !!acct.device_hash,
    device_fingerprint: acct.device_hash ? acct.device_hash.slice(0, 12) : null,
  };
}
export function offerCounts() {
  const counts = {};
  for (const kind of OFFER_KINDS) {
    counts[kind] = {
      identities: row('SELECT COUNT(*) AS c FROM offer_identities WHERE offer_kind=?', kind).c,
      granted: row(`SELECT COUNT(*) AS c FROM offer_identities
        WHERE offer_kind=? AND granted_at IS NOT NULL`, kind).c,
      person_disabled: row(`SELECT COUNT(*) AS c FROM offer_identities
        WHERE offer_kind=? AND person_disabled=1`, kind).c,
    };
  }
  counts.rider_free_trips.reserved_trips = row(
    "SELECT COUNT(*) AS c FROM trips WHERE free_trip_status='reserved'").c;
  counts.rider_free_trips.consumed_trips = row(
    "SELECT COUNT(*) AS c FROM trips WHERE free_trip_status='consumed'").c;
  return counts;
}
